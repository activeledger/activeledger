/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { randomBytes } from "crypto";
import { ActiveChain, ActiveOptions, ActiveRequest } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveClone } from "@activeledger/activeutilities";
import { Home } from "./home";
import { Neighbourhood } from "./neighbourhood";
import { P2PClient } from "./p2pClient";
import { Maintain } from "./maintain";

// Seconds a neighbour has to answer a request
const KNOCK_TIMEOUT = 60;

// Seconds a neighbour has to answer a territorial transaction passed to it to
// run: its answer waits for the nodes of the ring, one after the other
const TERRITORIAL_TIMEOUT = 150;

// How often to re-check a neighbour that's been marked unavailable, once
// it's known to be down. Deliberately much tighter than the old routine
// full-mesh interval (~10-25s) since this only ever runs for a neighbour
// already suspected down, not the whole neighbourhood on a schedule.
const RECOVERY_CHECK_INTERVAL = 3 * 1000;

// How long what a neighbour said about itself is shown before a status read
// asks it again (see refreshPeer)
const PEER_REFRESH_INTERVAL = 10 * 1000;

/**
 * Manages Node Connection Information
 *
 * @export
 * @class Neighbour
 */
const P2P_COMPRESSION_THRESHOLD = 16 * 1024;

/**
 * From this build frames between supernodes are written as plain msgpack maps
 * (about 8% more transactions a second than records). Builds before 5.12 read a
 * map as a Map, so it waits until every node's `build` is raised.
 */
export const PLAIN_MAPS_BUILD = 51200;

export type NeighbourState =
  | "unknown"
  | "home"
  | "unreachable"
  | "mismatch"
  | "booting"
  | "refused";

/** See Neighbour.forWorker() */
export interface WorkerNeighbour {
  host: string;
  port: number;
  reference: string;
  isHome: boolean;
  graceStop: boolean;
  identity?: { type: string; pem?: string };
}

export class Neighbour implements ActiveDefinitions.INeighbourBase {
  /** See knock(). Profiling affordance, read once at startup. */
  public static simulatedRttMs: number = Number(
    process.env.AL_SIMULATED_RTT_MS || 0
  );
  private static rttAnnounced = false;

  /**
   * Persistent client for P2P messaging
   *
   * @type {P2PClient}
   */
  public p2pClient: P2PClient;

  /**
   * Holds the reference value of the NodeNeighbour
   *
   * @private
   * @type {string}
   */
  public reference: string;

  /**
   * Controls if this neighbour should slowly be turned off.
   *
   * @type {boolean}
   */
  public graceStop: boolean = false;

  /**
   * True while a recovery poll loop is actively re-checking this
   * neighbour after being marked unavailable. Guards against
   * markUnavailable() spawning a second concurrent poll loop if further
   * knocks to this same down neighbour keep failing while one is already
   * running.
   *
   * @private
   * @type {boolean}
   */
  private recovering: boolean = false;

  /**
   * What this node currently knows about the neighbour, and why. `isHome`
   * stays the flag the rest of the code reads; setState() keeps the two in
   * step so a neighbour that is not home can say why not.
   *
   * - unknown: never contacted yet
   * - home: answered, usable
   * - unreachable: asked and no answer (or it answered and then stopped)
   * - mismatch: answered, but is on another chain
   */
  public state: NeighbourState = "unknown";

  /** Why the neighbour is in its current state, when there is a reason */
  public reason?: string;

  /** When the state last changed (ms since the epoch) */
  public since: number = Date.now();

  /** Status knocks this node has sent to any neighbour since it started */
  public static statusKnocksSent = 0;

  /**
   * Whether to ask for the signed hello. Off only for tests that need a node
   * to behave like one from before it existed (AL_NO_HELLO=1 with
   * NODE_ENV=test, also read by the host, which then does not answer it).
   */
  public static get helloEnabled(): boolean {
    return !(process.env.AL_NO_HELLO === "1" && process.env.NODE_ENV === "test");
  }

  /**
   * Whether this neighbour answers the hello. Unknown until asked; false after
   * an answer that was not one (a node from before it existed), and then it is
   * asked by status knock, with the hello tried again every ten minutes so a
   * neighbour that is upgraded is noticed.
   */
  public helloSupport?: boolean;
  private helloFallbackAt: number = 0;

  /** The first build that answers the hello (5.9.0) */
  public static readonly HELLO_BUILD = 50900;

  /** What the neighbour said about itself in its last hello */
  public peer?: { version: string | null; build: number | null; features: string[] };
  /** When it was last asked for that by refreshPeer(), or last said it when pairing */
  private peerAskedAt: number = 0;
  private refreshing?: Promise<void>;

  private shouldHello(): boolean {
    // Without the neighbour's key there is nothing to check the answer with
    if (!Neighbour.helloEnabled || !this.identity) return false;
    if (this.helloSupport !== false) return true;
    return Date.now() - this.helloFallbackAt > 10 * 60 * 1000;
  }

  /**
   * Moves the neighbour to a state, keeping isHome in step. Returns true
   * only when something changed, so a caller logs a change once and not on
   * every poll.
   */
  public setState(state: NeighbourState, reason?: string): boolean {
    const wasHome = this.state === "home";
    this.isHome = state === "home";
    if (this.state === state && this.reason === reason) {
      return false;
    }
    this.state = state;
    this.reason = reason;
    this.since = Date.now();
    // Became usable just now (first found, or back after being down)
    if (state === "home" && !wasHome) {
      Neighbour.onHome?.(this.reference);
    }
    return true;
  }

  /**
   * Creates an instance of NodeNeighbour.
   * @param {string} host
   * @param {number} port
   */
  constructor(
    public host: string,
    public port: number,
    public isHome: boolean = false,
    public identity?: ActiveCrypto.KeyPair
  ) {
    if (ActiveOptions.get<boolean>("p2pStream", false)) {
      // The config may hold the port as text
      this.p2pClient = new P2PClient(host, Number(port) + 1);
      this.p2pClient.connect();
    }

    this.reference = ActiveCrypto.Hash.getHash(
      host + port + ActiveOptions.get<string>("network", ""),
      "sha1"
    );

    // Has this address reference been remapped out
    if (
      Neighbourhood.remapedAddr &&
      Neighbourhood.remapedAddr[this.reference]
    ) {
      this.reference = Neighbourhood.remapedAddr[this.reference];
    }

    // A frame the socket accepted but could not write: whoever sent it has to
    // stop counting it as delivered
    this.p2pClient?.on("dropped", () => Neighbour.onDropped?.(this.reference));

    // Its P2P socket just connected: it is up, so look at it now
    this.p2pClient?.on("connected", () => {
      if (!this.isHome && !this.graceStop) Maintain.checkNeighbour(this);
    });

    // Its P2P socket closed, or could not be opened again: it may be down
    this.p2pClient?.on("closed", () => Neighbour.onClosed?.(this));
  }

  /**
   * Told which neighbour's P2P connection closed (set by the host). A worker
   * process has neighbours too, but does not look after who is home.
   */
  public static onClosed?: (neighbour: Neighbour) => void;

  /** Told which neighbour lost a frame after accepting it (set by the host) */
  public static onDropped?: (reference: string) => void;

  /**
   * Called when a neighbour moves into home: first found, or back after being
   * down. The host uses it to send the neighbour what it missed while it was
   * not yet counted.
   */
  public static onHome?: (reference: string) => void;

  /** Neighbours already warned about for being on another chain */
  private static chainWarned = new Set<string>();
  private static identityWarned = new Set<string>();
  /** Neighbours already warned about for answering something other than a hello */
  private static helloWarned = new Set<string>();
  /** Builds last warned about, by reference: static, as a reload makes new neighbours */
  private static buildWarned = new Map<string, string>();

  /**
   * Expose Neighbours address
   *
   * @returns {{host: string, port: number}}
   */
  public getAddress(): { host: string; port: number } {
    return {
      host: this.host,
      port: this.port,
    };
  }

  /**
   * What a worker process is told of this neighbour: plain values, as a live
   * neighbour also holds its connection, timers and parsed keys, which are not
   * for sending to another process.
   */
  public forWorker(): WorkerNeighbour {
    return {
      host: this.host,
      port: this.port,
      reference: this.reference,
      isHome: this.isHome,
      graceStop: this.graceStop,
      identity: this.identity && { type: this.identity["type"], pem: this.identity.pem },
    };
  }

  /**
   * Verify Signature for & from this neighbour
   *
   * @param {string} signature
   * @param {string} data
   * @returns {boolean}
   */
  public verifySignature(signature: string, data: string): boolean {
    if (this.identity) {
      return this.identity.verify(data, signature);
    }
    return false;
  }

  /**
   * The unsigned GET: the status knock (and any other parameterless endpoint)
   * as nodes before the hello answer it.
   */
  private statusRequest(endpoint: string): Promise<any> {
    if (endpoint === "status") Neighbour.statusKnocksSent++;
    return new Promise((resolve, reject) => {
      ActiveRequest.send(
        `http://${this.host}:${this.port}/a/${endpoint}`,
        "GET",
        [
          "X-Activeledger:" + Home.reference,
          // Which chain this node belongs to, so a node on another chain is
          // refused at pairing instead of voting against this one
          ...(ActiveChain.idHeader(ActiveOptions.get<any>("chain", null))),
        ],
        null,
        false,
        60
      )
        .then((response: any) => {
          // Same reasoning as the bundled branch below - ActiveRequest.send()
          // never rejects, even on a genuine connection failure, resolving
          // { data: null } instead. Without this check, knock("status")
          // against a genuinely down neighbour would resolve "successfully"
          // with null data - which is exactly what checkNeighbourhood() and
          // Neighbour's own recovery poll use to decide a node is home.
          if (response?.data === null) {
            reject(new Error("Request Failed"));
          } else if (
            endpoint === "status" &&
            response?.data?.chainMismatch !== undefined
          ) {
            // The neighbour is on another chain: it is never marked home.
            // Said once per neighbour, so the node that is misconfigured
            // is told why it never becomes ready.
            this.refuseChain(response.data.chainMismatch);
            reject(new Error("Neighbour is on a different chain"));
          } else {
            resolve(response);
          }
        })
        .catch(reject);
    });
  }

  /** The neighbour is on another chain: never home, and said once so the operator is told why */
  private refuseChain(theirs: number | string): void {
    this.setState("mismatch", `chain ${theirs}`);
    if (!Neighbour.chainWarned.has(this.reference)) {
      Neighbour.chainWarned.add(this.reference);
      ActiveLogger.warn(
        `Neighbour ${this.host}:${this.port} is on chain ${theirs}, this node is on chain ${ActiveChain.idOf(ActiveOptions.get<any>("chain", null))}. Not pairing.`
      );
    }
  }

  /**
   * Asks the neighbour who it is (GET /a/hello) and checks the answer: signed
   * by the key this node has for it, answering this request (nonce), on the
   * same chain, knowing this node, and ready. Resolves only for a neighbour
   * that is all of those; the state and reason say why otherwise.
   *
   * A neighbour from before the hello answers 404 or 403 or something that is
   * not a hello: it is remembered as not having one and asked by status
   * knock, so nodes can be upgraded one at a time. A neighbour that has
   * already answered a signed hello (or reported a build that has it) is not:
   * any other answer from it is a mismatch, and the hello is asked again on
   * the next poll. Only a connection that failed (no HTTP answer at all) is
   * "not there".
   */
  private async hello(): Promise<any> {
    Neighbour.statusKnocksSent++;
    const nonce = randomBytes(8).toString("hex");
    const response = await this.helloRequest(nonce, 60);
    if (response?.data === null && response.status === undefined) {
      // Nothing answered. A neighbour that was refusing or booting is now just gone
      if (this.state === "booting" || this.state === "refused") {
        this.setState("unreachable", "no answer");
      }
      throw new Error("Request Failed");
    }
    const reply = response?.data;
    const hello = reply?.hello;
    if (
      !hello ||
      typeof hello !== "object" ||
      hello.hello !== 1 ||
      typeof reply.signature !== "string"
    ) {
      // A neighbour that has answered a signed hello, or reported a build
      // that has it, answers every hello
      if (this.helloSupport === true || (this.peer?.build ?? 0) >= Neighbour.HELLO_BUILD) {
        // Busy, a gateway in front of it, or an answer with no JSON at all
        // (other than a 404): not there for now, and asked again next poll
        const status = response?.status;
        if (
          status === 429 || status === 502 || status === 503 || status === 504 ||
          (reply === null && status !== 200 && status !== 404)
        ) {
          if (this.state === "booting" || this.state === "refused") {
            this.setState("unreachable", `answered ${status}`);
          }
          throw new Error("Request Failed");
        }
        // A 200 or 404 that is not a signed hello is not from it
        this.setState("mismatch", "answer is not a signed hello");
        if (!Neighbour.helloWarned.has(this.reference)) {
          Neighbour.helloWarned.add(this.reference);
          ActiveLogger.warn(
            `Neighbour ${this.host}:${this.port} answered the hello before but not now. Not pairing until it answers one.`
          );
        }
        throw new Error("Neighbour answer is not a signed hello");
      }
      // From before the hello (or no key to check it with): ask the old way
      this.helloSupport = false;
      this.helloFallbackAt = Date.now();
      // What it said before is out of date if it was replaced by an older build
      this.peer = undefined;
      return this.statusRequest("status");
    }
    if (!this.signedHello(reply, nonce)) {
      this.setState("mismatch", "answer not signed by its key");
      if (!Neighbour.identityWarned.has(this.reference)) {
        Neighbour.identityWarned.add(this.reference);
        ActiveLogger.warn(
          `Neighbour ${this.host}:${this.port} answered the hello but not as the node configured there (bad signature). Not pairing.`
        );
      }
      throw new Error("Neighbour answer is not signed by its key");
    }
    this.helloSupport = true;
    const mismatch = ActiveChain.mismatch(
      ActiveChain.idOf(ActiveOptions.get<any>("chain", null)),
      hello.chain === null || hello.chain === undefined ? undefined : String(hello.chain)
    );
    if (mismatch !== undefined) {
      this.refuseChain(hello.chain);
      throw new Error("Neighbour is on a different chain");
    }
    if (!hello.knows) {
      this.setState("refused", "not in its neighbourhood");
      throw new Error("Neighbour does not know this node");
    }
    if (!hello.ready) {
      this.setState("booting", "its neighbourhood is not loaded yet");
      throw new Error("Neighbour is not ready");
    }
    this.peerAskedAt = Date.now();
    this.setPeer(hello);
    return { data: hello };
  }

  /** The hello request itself; resolves whatever came back (timeout in seconds) */
  private helloRequest(nonce: string, timeout: number): Promise<any> {
    return ActiveRequest.send(
      `http://${this.host}:${this.port}/a/hello`,
      "GET",
      [
        "X-Activeledger:" + Home.reference,
        "X-Activeledger-Nonce:" + nonce,
        ...ActiveChain.idHeader(ActiveOptions.get<any>("chain", null)),
      ],
      null,
      false,
      timeout
    );
  }

  /** Whether a hello answers this nonce, as this neighbour, signed by its key */
  private signedHello(reply: any, nonce: string): boolean {
    return (
      reply.hello.reference === this.reference &&
      reply.hello.nonce === nonce &&
      this.verifySignature(reply.signature, JSON.stringify(reply.hello))
    );
  }

  /** Keeps what the neighbour said about itself */
  private setPeer(hello: any): void {
    this.peer = {
      version: typeof hello.version === "string" ? hello.version : null,
      build: typeof hello.build === "number" ? hello.build : null,
      features: Array.isArray(hello.features) ? hello.features.map(String) : [],
    };
    this.warnBuild(this.peer.build);
  }

  /**
   * Asks a neighbour that is home for its version, build and features again,
   * unless it was asked in the last ten seconds. A neighbour that is home is
   * not polled, so without this `peer` stays as it was when it was paired.
   *
   * Only `peer` changes: no answer, or one that is not a good hello (a
   * neighbour from before it), leaves it as it was, and never touches the
   * state. A neighbour that is not home is already being asked by pairing.
   * Never rejects.
   */
  public refreshPeer(): Promise<void> {
    if (
      !this.refreshing &&
      this.isHome &&
      !this.graceStop &&
      this.identity &&
      Neighbour.helloEnabled &&
      this.reference !== Home.reference &&
      Date.now() - this.peerAskedAt >= PEER_REFRESH_INTERVAL
    ) {
      this.peerAskedAt = Date.now();
      this.refreshing = this.askPeer()
        .catch(() => undefined)
        .finally(() => (this.refreshing = undefined));
    }
    return this.refreshing ?? Promise.resolve();
  }

  private async askPeer(): Promise<void> {
    const nonce = randomBytes(8).toString("hex");
    const reply = (await this.helloRequest(nonce, 5))?.data;
    // Without `knows` it leaves out its version and build
    if (reply?.hello?.hello === 1 && reply.hello.knows && this.signedHello(reply, nonce)) {
      this.setPeer(reply.hello);
    }
  }

  /**
   * Say so when this neighbour runs at another build, once until either
   * changes. It pairs all the same: builds differ while a network is raised.
   */
  private warnBuild(theirs: number | null): void {
    if (theirs === null) return;
    const ours = ActiveOptions.get<number>("build", 0);
    if (theirs === ours) {
      Neighbour.buildWarned.delete(this.reference);
      return;
    }
    const pair = `${ours}:${theirs}`;
    if (Neighbour.buildWarned.get(this.reference) === pair) return;
    Neighbour.buildWarned.set(this.reference, pair);
    ActiveLogger.warn(
      `Neighbour ${this.host}:${this.port} runs at build ${theirs}, this node at ${ours}. Every node of a network must have the same "build" in config.json.`
    );
  }

  /**
   * Holds bundled requests for batch sending.
   *
   * @private
   */
  private bundle: string[] = [];
  private nextSend: NodeJS.Timeout | null;

  /**
   * Serialise params as a P2P frame body (msgpack, gzip over the threshold).
   * A broadcast calls this once and shares the result between its peers.
   *
   * @static
   * @param {*} params
   * @returns {Promise<Buffer>}
   */
  public static serialiseParams(params: any): Promise<Buffer> {
    // Frames go over loopback or a LAN to every peer, each of which must gunzip
    // its copy on the threadpool; below 16 KB that costs more CPU than the
    // bytes it saves (the HTTP path made the same call).
    return ActiveClone.serialize(params, {
      enableCompression: true,
      compressionThreshold: P2P_COMPRESSION_THRESHOLD,
      plainMaps: ActiveOptions.get<number>("build", 0) >= PLAIN_MAPS_BUILD,
    });
  }

  /**
   * Send authenticated request to this neighbour (Knock on their door)
   * wrapping http request promise so we can easily log errors and throw whole object
   * without having to always string / parse.
   *
   * @param {string} endpoint
   * @param {*} [params]
   * @param {boolean} [external]
   * @returns {Promise<any>}
   */
  public async knock(
    endpoint: string,
    params?: any,
    external?: boolean, // Is this an external-facing endpoint?
    resend?: number, // Max retry attempts for connection resets
    bundle?: boolean, // Should this request be bundled?
    serialised?: () => Promise<Buffer> // Pre-serialised params, shared by a broadcast
  ): Promise<any> {
    // Profiling only: pretend this neighbour is far away.
    //
    // Every multi-node measurement is otherwise taken on loopback, where a
    // node is ~0.3ms away and consensus looks almost free. Real deployments
    // put nodes in different regions, where one round trip costs more than an
    // entire local transaction - which changes which costs are worth chasing.
    // Half the configured round trip is applied per knock, so a request and
    // its matching reply knock together cost AL_SIMULATED_RTT_MS.
    //
    // Inert unless set, and never to be set in production.
    if (Neighbour.simulatedRttMs > 0) {
      if (!Neighbour.rttAnnounced) {
        Neighbour.rttAnnounced = true;
        ActiveLogger.warn(
          `SIMULATED RTT ACTIVE: ${Neighbour.simulatedRttMs}ms - profiling only`
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Neighbour.simulatedRttMs / 2)
      );
    }
    let ring = false;
    // Persistent P2P Broadcast Path.
    //
    // Only when the HTTP path would have sent an UNSIGNED, UNENCRYPTED
    // payload. The p2p frame carries the raw entry, not the $neighbour /
    // $packet envelope, and the p2p receive path does not run the
    // signature/decrypt checks in endpoints.ts. So using it while
    // signedConsensus or encryptedConsensus (or a per-message $signed /
    // $encrypt) is in force would silently bypass that protection. In those
    // configurations consensus falls back to the signed/encrypted HTTP path;
    // the speed-up applies to the default (firewall-gated) posture.
    const security = ActiveOptions.get<any>("security", {}) || {};
    const secured =
      params?.$signed ||
      params?.$encrypt ||
      security.signedConsensus ||
      security.encryptedConsensus;
    if (
      params &&
      !external &&
      !secured &&
      this.p2pClient &&
      this.p2pClient.ready &&
      ActiveOptions.get<boolean>("p2pStream", false) &&
      endpoint === 'init' // Other end only calls init
    ) {
      // P2P Messaging
      // A broadcast hands every peer the same already-serialised frame body
      const sent = this.p2pClient.send(
        await (serialised ? serialised() : Neighbour.serialiseParams(params)),
        Home.reference
      );
      // The frame never reached a writable socket. Reject, as a failed HTTP
      // knock does, so the caller (Host.broadcast) can rebroadcast. The
      // neighbour is not marked unavailable: the P2P socket reconnects by
      // itself, and the neighbour may be perfectly reachable over HTTP.
      if (sent === false) {
        throw new Error(
          `P2P frame not sent to ${this.host}:${Number(this.port) + 1}, socket not writable`
        );
      }
      return { ok: 1 };
    } else {
      // Allow us to force http mostly for knock right non broadcast
      ring = endpoint === 'init-legacy';
      if (ring) {
        endpoint = 'init'
      }
    }

    // Legacy HTTP/2 Fallback
    if (!params) {
      // Not Params, Sent Get without signature. A status knock asks for the
      // signed hello first, and falls back to the old status answer for a
      // neighbour that does not have it
      if (endpoint === "status" && this.shouldHello()) {
        return this.hello();
      }
      return this.statusRequest(endpoint);
    } else {
      // Default vars for request
      let url: string;
      let post: any; // Can be the raw params or a signed/encrypted wrapper

      // Does the request need to be marshed externally
      if (external) {
        // External
        url = `http://${this.host}:${this.port}/${endpoint}`;

        // No changes
        post = params;
      } else {
        url = `http://${this.host}:${this.port}/a/${endpoint}`;

        // Sign Request into params
        post = {
          $neighbour: {
            reference: Home.reference,
            signature: Home.sign(params, params.$signed),
          },
          $packet: this.encryptKnock(params, params.$encrypt),
          $enc: params.$encrypt ? true : false,
        };
      }
      // TODO
      // Why sending as buffer here with errors "data that sent error"
      // Fix this will give performance. Maybe tx could be lost?
      // Currently this boosted performance by about 4x

      // Send SignedFor Post Request
      const sender = (postData: Buffer, extraHeader: string) =>
        new Promise<any>((resolve, reject) => {
          const started = Date.now();
          // The longer wait is for a node that is up
          const limit =
            external && params.$territoriality && this.isHome
              ? TERRITORIAL_TIMEOUT
              : KNOCK_TIMEOUT;
          let attempt = (attempts: number) => {
            ActiveRequest.send( // This is an async operation
              url,
              "POST",
              [
                "X-Activeledger:" + Home.reference,
                "content-type: application/json",
                extraHeader,
              ],
              postData,
              ActiveOptions.get<boolean>("gzip", true),
              limit
            )
              .then((response: any) => {
                if (bundle) {
                  // ActiveRequest.send() never rejects, even on a genuine
                  // connection failure (ECONNREFUSED, timeout, etc.) - it
                  // resolves { data: null } instead (see
                  // packages/utilities/src/request.ts). That's the only
                  // failure signal available here. This branch previously
                  // never called resolve()/reject() at all regardless of
                  // outcome, so a bundled knock's returned promise just
                  // hung forever - silently swallowing every bundled-
                  // broadcast failure rather than surfacing it.
                  if (response?.data === null) {
                    this.markUnavailable();
                    reject(new Error("Bundled Request Failed"));
                  } else {
                    resolve({ ok: 1 });
                  }
                  return;
                }
                // Same failure signal for the unbundled path: ActiveRequest
                // resolves { data: null } when the neighbour is unreachable.
                if (response?.data === null) {
                  const taken =
                    (ring || external) && Date.now() - started > (limit * 1000) / 2;
                  if (taken && this.isHome) {
                    // It took the request, and its answer waits for other
                    // nodes: only down if it does not answer for itself. One
                    // already marked has its own recovery checks
                    this.statusRequest("status").catch(() => this.markUnavailable());
                  } else {
                    this.markUnavailable();
                  }
                  reject(
                    new Error(
                      taken && external
                        ? "Result not confirmed, check the streams before sending this transaction again"
                        : "Request Failed"
                    )
                  );
                  return;
                }
                if (response.data?.$enc && response.data.$packet) {
                  // A reply to our own request: the neighbour limit
                  response.data = JSON.parse(
                    Buffer.from(
                      Home.identity.decrypt(
                        response.data.$packet,
                        "base64",
                        ActiveCrypto.KeyPair.maxDecryptBytes
                      ),
                      "base64"
                    ).toString()
                  );
                }
                resolve(response);
              })
              .catch((error: any) => {
                // In practice unreachable while ActiveRequest.send() never
                // rejects (see above) - kept as a defensive fallback in
                // case that ever changes, or for a genuinely synchronous
                // throw elsewhere in this chain.
                if (error && error.response && error.response.data) {
                  reject(error.response.data);
                } else {
                  if (
                    resend &&
                    resend >= attempts &&
                    error.code == "ECONNRESET"
                  ) {
                    // Resend Attempt
                    ActiveLogger.warn(
                      "Network Issue : Resending due to unexpected closed socket"
                    );
                    attempt(++attempts);
                  } else {
                    ActiveLogger.fatal(
                      error,
                      `Network Error - ${this.host}:${this.port}/${endpoint}`
                    );
                    // Retries (if any) are exhausted - a genuine,
                    // unrecoverable-for-now connection failure to this
                    // specific neighbour. This is the reactive signal
                    // that replaces routine health polling: mark it down
                    // and start re-checking just this one node until it
                    // comes back, instead of blind-knocking the whole
                    // neighbourhood on a timer.
                    this.markUnavailable();
                    if (extraHeader !== "X-Bundle: 1") {
                      reject("Network Communication Error");
                    } else {
                      resolve({ ok: 1 });
                    }
                  }
                }
              });
          };
          // Start
          attempt(0);
        });

      // Now can we detect "response broadcast, not waiting maybe faster?"
      // or possibly waiting less

      // Another idea is dynamic settimeout keep changing it? Such as "wait 10ms +10ms if sending again"
      // TODO make better!
      if (bundle) {
        this.bundle.push(JSON.stringify(post));

        if (this.bundle.length >= 100) {
          // Cancel & Just Send
          if (this.nextSend) {
            clearTimeout(this.nextSend);
            this.nextSend = null;
          }

          const bundled = Buffer.from(this.bundle.join(":$ALB:"));
          this.bundle = [];
          sender(bundled, "X-Bundle: 1").catch(() => {
            ActiveLogger.warn("X-Bundle Error");
          });
        } else {
          if (!this.nextSend) {
            this.nextSend = setTimeout(() => {
              if (this.bundle.length > 0) {
                this.nextSend = null;
                const bundled = Buffer.from(this.bundle.join(":$ALB:"));
                // Clear the bundle for the next batch
                this.bundle = [];

                sender(bundled, "X-Bundle: 1").catch(() => {
                  ActiveLogger.warn("X-Bundle Error");
                });
              }
            }, 5);
          }

          // maybe a/b bundles?
        }
        return Promise.resolve();
      } else {
        return sender(Buffer.from(JSON.stringify(post)), "X-Null: 0");
      }
    }
  }

  /** True while checkStillHome() waits for an answer */
  private checkingHome: boolean = false;

  /**
   * Its P2P connection closed: it is down only if it does not answer over HTTP
   * either. Without this a node that stops stays home until something is sent to it.
   */
  public checkStillHome(): void {
    if (!this.isHome || this.graceStop || this.checkingHome) return;
    this.checkingHome = true;
    const since = this.since;
    this.statusRequest("status")
      .catch(() => {
        if (!this.isHome) {
          // It answered for another chain, and is no longer home for that
          Maintain.pairNow();
          this.ensureMonitored();
        } else if (this.since === since) {
          // Otherwise it went down and came back while this waited
          this.markUnavailable();
        }
      })
      .finally(() => (this.checkingHome = false));
  }

  /**
   * Marks this neighbour as unavailable (it was previously home, a real
   * knock to it just failed, or its P2P connection closed and it does not
   * answer) and starts monitoring it for recovery. A
   * no-op if it's already known down or is intentionally leaving the
   * network (graceStop).
   *
   * @private
   */
  private markUnavailable(): void {
    if (!this.isHome || this.graceStop) {
      return;
    }
    this.setState("unreachable", "stopped answering");
    ActiveLogger.warn(
      `Neighbour unavailable, starting recovery checks: ${this.host}:${this.port}`
    );
    // Left/right may need to route around this neighbour right away,
    // rather than waiting on the next scheduled check (which no longer
    // routinely runs once Stable - see Maintain.healthTimer()).
    Maintain.pairNow();
    this.ensureMonitored();
  }

  /**
   * Starts recovery polling if this neighbour isn't home and isn't
   * already being checked - a no-op otherwise.
   *
   * @private
   */
  private ensureMonitored(): void {
    if (this.isHome || this.recovering || this.graceStop) {
      return;
    }
    this.recovering = true;
    this.recoveryCheck();
  }

  /**
   * Recovery poll loop for a neighbour marked unavailable. Re-knocks just
   * this node every RECOVERY_CHECK_INTERVAL until it responds, then marks
   * it home again and stops. Bails out without resolving if the neighbour
   * starts gracefully stopping while still down.
   *
   * @private
   */
  private recoveryCheck(): void {
    setTimeout(() => {
      if (this.graceStop) {
        this.recovering = false;
        return;
      }
      this.knock("status")
        .then(() => {
          this.setState("home");
          this.recovering = false;
          ActiveLogger.info(
            `Neighbour recovered: ${this.host}:${this.port}`
          );
          // Reconsider left/right now this neighbour is available again.
          Maintain.pairNow();
        })
        .catch(() => {
          // Still down - keep checking.
          this.recoveryCheck();
        });
    }, RECOVERY_CHECK_INTERVAL);
  }

  /**
   * Encrypt transaction if configration is setup for encrypted consensus
   *
   * @private
   * @param {*} data
   * @param {boolean} [encrypted=false]
   * @returns {*}
   */
  public encryptKnock(data: any, encrypted: boolean = false): any {
    // Don't encrypt to self
    // Make sure we have an idenity to encrypt
    // Is the network encrypt protected?
    if (
      this.reference !== Home.reference &&
      this.identity &&
      (encrypted || ActiveOptions.get<any>("security", {}).encryptedConsensus)
    ) {
      return this.identity.encrypt(data);
    }
    return data;
  }
}
