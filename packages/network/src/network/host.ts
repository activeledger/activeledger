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

//import { Server, IncomingMessage, ServerResponse, createServer } from "http";
import { readFileSync } from "fs";
import { fork, ChildProcess } from "child_process";
import * as net from "net";
import {
  ActiveDSConnect,
  ActiveOptions,
  ActiveGZip,
  ActiveClone,
} from "@activeledger/activeoptions";
import { WRITE_TIMEOUT_S, clientAddress, confirmWrite, normaliseAddress } from "@activeledger/activeutilities";
import { IdCheckMode, idCheckMode, writeMissing } from "@activeledger/activesync";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger, ActiveTiming } from "@activeledger/activelogger";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { Home, leaderMarkHolds } from "./home";
import { HybridApi, LedgerHybridRegistry, recordFailed } from "./hybridApi";
import { FeedClient, registerHybridRoutes } from "./hybridRoutes";
import { startHybridP2P } from "./hybridP2P";
import { TxCounters } from "./txcounters";
import {
  PROXY_HEADERS,
  HybridBans,
  adminDetailOk,
  adminRefusal,
  adminTokenOk,
  feedsStatus,
  hybridStatus,
  isLocalAdmin,
  listHybrids,
  proxyMarked,
  warnAdminTokenNeeded,
} from "./hybridAdmin";
import { STOREVIEW_PREFIX, StoreView, StoreViewLive, storeEventStream } from "./storeview";
import { Neighbour, WorkerNeighbour } from "./neighbour";
import { ActiveInterfaces } from "./utils";
import { Endpoints, Maintain } from "./index";
import { Locker } from "./locker";
import { CATCHUP_DRIVER_DEFAULTS, Catchup, CatchupDeps, CatchupDriver, CatchupDriverDeps, CatchupMarker, catchupLockKeys, repairGivenUp, umidDocStreams } from "./catchup";
import { withJsonFallback } from "./ipc";
import { PhysicalCores } from "./cpus";
import { DEFAULT_WORKER_COUNT, workerCount } from "./workercount";
import { workerExecArgv } from "./workerheap";
import { reportedUpdatedStreams } from "./updatedstreams";
import { changedNodes, nodeSignature } from "./nodedelta";
import { NodesHome, tooFewNodesMs, tooFewNodesProblem } from "./nodeshome";
import { releaseHoldMs, releaseStubMs, releaseTailMs } from "./releasetimes";
import { voteOnlyRecord } from "./voteonly";
import { RecentCommits } from "./recentcommits";
import { UnsavedState, hearPeers, hearSent, saysBehind, unsavedLine, unsavedReason, unsavedRecord } from "./unsaved";
import * as process from "process";
import {
  App,
  HttpResponse,
  TemplatedApp,
  us_listen_socket,
  us_listen_socket_close,
} from "uWebSockets.js";
import { promisify } from "util";
import { gunzip } from "zlib";

/**
 * Responses smaller than this are sent uncompressed. Matches ActiveRequest's
 * GZIP_MIN_BYTES for requests - see writeResponse().
 */
const GZIP_MIN_RESPONSE_BYTES = 16384;

const gunzipAsync = promisify(gunzip);

const TIMER_QUEUE_INTERVAL = 2 * 1000;
// A response slower than this is logged at info, a faster one only at debug
const RR_SLOW_MS = 1000;
// How long a transaction with an $expire is held, just after a start, for the list of resent
// transactions to be read before it is told to try again (normally a few milliseconds).
const RESENT_LOAD_WAIT_MS = 5 * 1000;
// How much longer than its $expire and the clock difference allowed a `resent:` row is kept
const RESENT_MARGIN_MS = 60 * 1000;
// How long a `resent:` row is kept when the $expire is not a date. No node takes one from a client
// from build 51370, so this is for one from a node below it, or taken from another with the check at "log"
const NO_DATE_NOTE_MS = 24 * 60 * 60 * 1000;
// The storage saying a document is not there, not that it could not be read
const isMissing = (doc: any): boolean => doc?.notFound === true || doc?.error === "not_found";

/**
 * A number from an environment setting. Unset or empty gives the default; a
 * value that is not a finite number, is negative, or is 0 where 0 has no
 * meaning (zeroAllowed false) gives the default too, with a warning naming
 * the setting.
 */
export function envNumber(name: string, fallback: number, zeroAllowed = false): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && (value > 0 || (zeroAllowed && value === 0))) return value;
  ActiveLogger.warn(
    `${name}=${JSON.stringify(raw)} is not ${zeroAllowed ? "0 or a positive number" : "a positive number"}; using ${fallback}`
  );
  return fallback;
}
/**
 * How far ahead of now a transaction's $expire may be for this node to answer
 * "was it already committed?" from memory (see Host.mayBeStored). 0 turns that off.
 */
const STORED_WINDOW_MS = envNumber("AL_STORED_WINDOW_MS", 5 * 60 * 1000, true);
/** Most umids held for it at once; past this the node asks its storage instead (0: always asks) */
const STORED_MAX = envNumber("AL_STORED_MAX", 200000, true);
/** Most far-off $expire minutes noted at once (numbers, not umids); past it memory says "maybe" to everything until they pass (0: always "maybe") */
const STORED_UNKNOWN_MAX = envNumber("AL_STORED_UNKNOWN_MAX", 10000, true);
const GRACEFUL_PROC_SHUTDOWN = 7 * 60 * 1000;
/** How long after a processor ended it is replaced */
const PROCESSOR_EXIT_WAIT = 1000;
const KILL_PROC_SHUTDOWN = 2.5 * 1000;
// How long a transaction may wait for its streams before it is told the locks
// are busy.
//
// This used to be a retry count (35), but the count was never a measure of
// time: processQueue() runs on every pending() call, so an unrelated
// transaction arriving anywhere on the node burned one of the 35. A quiet node
// therefore waited ~7s before giving up while a busy one gave up in a fraction
// of that - the opposite of what you want, since a busy node is exactly where
// a stream is worth waiting for. The comment above the old check said as much:
// "every new transaction (unrelated) will increase the counter ... so possibly
// a safe timeout should be used".
//
// 7s preserves the old quiet-node budget (35 x the 200ms re-check) and sits
// well inside the 60s broadcast timeouts.
const QUEUE_MAX_WAIT_MS = envNumber("AL_QUEUE_MAX_WAIT_MS", 7_000);

// Passing on a transaction this node does not run, see askNextInRing().
// The time is longer than a connection attempt takes to fail (10 s)
const RING_ATTEMPTS = 3;
const RING_RETRY_WITHIN_MS = 30_000;
/** How long a ring transaction that failed here is left to its contract's reconcile before the store is asked whether it was saved */
const UNSAVED_RING_WAIT_MS = 500;

// How long after a release before the lock queue is re-checked.
//
// Was 200ms. Deliberately not 0/setImmediate, which benchmarks fastest but is
// the least safe: processQueue() scans the whole queue and calls hold() on
// every entry, so each pass is O(queue length), and removing the delay removes
// the only thing throttling those scans. Measured, it pushed one transaction
// to 133 retry passes where the old cap was 35, and left unrelated work
// running at 1.3x its quiet latency during a burst.
//
// 50ms keeps almost all of the benefit - on a quiet single node two writers on
// one stream cost 24ms against setImmediate's 23ms and the old 68ms - while
// still bounding how often that scan can run. 25ms was measurably worse than
// both, reproducibly, which is reason enough not to go lower without
// understanding why.
const QUEUE_RECHECK_MS = envNumber("AL_QUEUE_RECHECK_MS", 50, true);

// The least time between two scans of a non-empty lock queue.
//
// A scan calls hold() on every queued entry, and one was started by every
// pending() call and every release. So the work was (arrivals + releases) per
// second times the queue length, and the queue is as long as the arrival rate
// times the wait (up to QUEUE_MAX_WAIT_MS). Past a certain load that feeds
// itself: the node gets slower, locks are held longer, the queue grows, and
// each scan costs more. A stress run at 800 tx/s reached about 1,700 queued
// transactions and 130,000 hold() attempts a second, each writing a log line,
// and the node stopped answering for 20 s.
//
// With a minimum gap, the scans cost at most queue length x (1000 / gap) a
// second however fast transactions arrive. A new transaction that arrives
// inside the gap still tries its own streams at once (as it already did while
// a scan was running); it just does not trigger another scan of the queue.
// An empty queue is never delayed. 0 turns the limit off.
const QUEUE_SCAN_MIN_MS = envNumber("AL_QUEUE_SCAN_MIN_MS", 20, true);

// The pre-deadline default, kept only so queue_retry keeps meaning what it did
// for anyone who explicitly configured it.
const MAX_RETRIES = 35;

/**
 * Reads the first `n` bytes across the front of a chunk array without
 * concatenating everything buffered so far - almost always just chunks[0]
 * if it's already big enough, only falling back to a (small) concat of the
 * leading chunks that actually make up those n bytes.
 *
 * @param {Buffer[]} chunks
 * @param {number} n
 * @returns {Buffer}
 */
function peekBytes(chunks: Buffer[], n: number): Buffer {
  if (chunks.length > 0 && chunks[0].length >= n) {
    return chunks[0];
  }
  let total = 0;
  let end = 0;
  while (end < chunks.length && total < n) {
    total += chunks[end].length;
    end++;
  }
  return Buffer.concat(chunks.slice(0, end));
}

/**
 * Process object used to manage an individual transaction
 *
 * @interface process
 */
interface process {
  entry: ActiveDefinitions.LedgerEntry;
  resolve: any;
  reject: any;
  pid: number;
  /** When it was given to a worker, by performance.now() */
  dispatched?: number;
  finished: boolean;
  responded: boolean;
  /** Its client was answered before it ended ($instant), so its locks are let go when it does */
  answeredEarly?: boolean;
  /** Another node sent it here while it waited for its streams, see holdQueued() */
  elsewhere?: boolean;
  shutdown?: boolean;
  /** Only this node's answer is kept, see voteonly.ts */
  voteOnly?: boolean;
  /** Set when released, so its timers only act on this record and not a later one under the same umid */
  token?: object;
  broadcasting?: boolean;
  /** signatures of the node responses already forwarded to the worker (see nodedelta.ts) */
  sentNodes?: { [reference: string]: string };
  /** signature of this node's own response as last handed to each neighbour (p2pQuietReplies) */
  sentVote?: { [reference: string]: string };
  /** The nodes that said they refused, and why. Kept apart from the votes, which a broadcast takes out of the entry */
  refusals?: { [reference: string]: string };
  /** This node's result, once it is in txCounters (a processor can report one transaction more than once) */
  counted?: "committed" | "refused";
  /** Why it was refused, as the worker gave it. Never sent to another node */
  reason?: ActiveProtocol.RefusalReason;
  /** What the others said of it, kept only for one that ends unsaved here (see unsaved.ts) */
  heard?: UnsavedState["heard"];
  /** It ended here with an error, see noteUnsaved() */
  unsaved?: UnsavedState["unsaved"];
  /** Leader transaction: nodes not marked home that it was also sent to (once each) */
  leaderExtra?: Set<string>;
}

/**
 * Setup object for a processor process
 *
 * @interface setup
 */
interface setup {
  type: string;
  data: {
    self: string;
    reference: string;
    right: WorkerNeighbour;
    neighbourhood: { [reference: string]: { graceStop: boolean } };
    pubPem: string;
    privPem: any;
    db: any;
    __base: unknown;
    /** The namespaces whose contracts may use native libraries */
    native: string[];
  };
}

/**
 * Extend  ChildProcess and add stoppable flag
 *
 * @interface StoppableChildProcess
 * @extends {ChildProcess}
 */
interface StoppableChildProcess extends ChildProcess {
  stop: boolean;
  /** Has said it finished its setup (until then it holds what it is sent) */
  ready?: boolean;
}

interface BusyLockQueue {
  running: boolean;
  entry: ActiveDefinitions.LedgerEntry;
  retry: number;
  /** When this first failed to get its locks - see hold()'s give-up test. */
  queuedAt: number;
  /** For a client's transaction on its entry node: its $expire (ms), after which it is not started */
  expires?: number;
}

/**
 * The one node a $$noreply=false frame's answer should go to, or undefined
 * when we cannot be sure who asked (the answer then goes to everyone, as it
 * always did).
 *
 * Trusted only when every check holds: the sender reference the frame
 * arrived under (P2P header / X-Activeledger) is a home neighbour other
 * than us, it passes the firewall for the address the frame came from, and
 * it is the one node the payload speaks for (a peer's own broadcast carries
 * exactly its own entry in $nodes).
 */
function replyRecipientsOf(
  host: {
    reference: string;
    neighbourhood: {
      get(ref: string): Neighbour | undefined;
      checkFirewall(remote: string, ref?: string): boolean;
    };
  },
  entry: ActiveDefinitions.LedgerEntry,
  remoteAddr: string,
  requester?: string
): string[] | undefined {
  if (!requester || requester === "NA" || requester === host.reference) {
    return undefined;
  }
  const nodes = entry.$nodes ? Object.keys(entry.$nodes) : [];
  if (nodes.length !== 1 || nodes[0] !== requester) {
    return undefined;
  }
  const neighbour = host.neighbourhood.get(requester);
  if (
    !neighbour ||
    !neighbour.isHome ||
    !host.neighbourhood.checkFirewall(remoteAddr, requester)
  ) {
    return undefined;
  }
  return [requester];
}

/**
 * Hosted process for API and Protocol management
 *
 * @export
 * @class Host
 * @extends {Home}
 */
export class Host extends Home {
  /** Hybrid key hashes refused on this supernode only (`hybrid ban`) */
  public static hybridBans = new HybridBans();

  /** The start-up check that the databases answer is not awaited, so a failure is logged here and not left unhandled */
  public static dbUnreachable(error: unknown): void {
    ActiveLogger.warn(`Database did not answer at start-up: ${(error as Error)?.message ?? error}`);
  }

  /** The registry of hybrids, read from the ledger */
  public hybridRegistry: LedgerHybridRegistry;

  /** Hybrid feeds connected right now */
  public hybridFeeds: Set<FeedClient> = new Set();

  /** `--hybrid-max-feeds`, or `hybridMaxFeeds` in config.json. Local to this supernode. */
  public static hybridMaxFeeds(): number {
    return (
      Number(
        ActiveOptions.get<any>("hybrid-max-feeds", null) ??
          ActiveOptions.get<any>("hybridMaxFeeds", 32)
      ) || 32
    );
  }

  /**
   * Called once the API is listening. Lets the CLI report real progress.
   */
  public static onListening?: () => void;

  /**
   * Called after `/a/admin-reload` has read config.json again, and after the
   * settings a network keeps on the ledger were read again. Lets the CLI
   * rewrite what it derives from the config.
   */
  public static onConfigReload?: () => void;

  /**
   * p2pQuietReplies: do not answer a neighbour's message with our vote when
   * that vote was already handed to it. The resend timer (see armResend)
   * covers a neighbour that never answers.
   */
  private static quietReplies(): boolean {
    return ActiveOptions.get<boolean>("p2pQuietReplies", true) !== false;
  }

  /** How long a neighbour may stay silent before our vote is sent to it again (p2pResendMs), doubling each try */
  private static resendMs(): number {
    const ms = Number(ActiveOptions.get<number>("p2pResendMs", 250));
    return Number.isFinite(ms) && ms >= 10 ? ms : 250;
  }

  private p2pServer: net.Server;

  /**
   * Holds underlying socket
   *
   * @private
   * @type {us_listen_socket}
   */
  private listenSocket: us_listen_socket | null;

  /**
   * All communications done via a single REST server
   * we will need to manage permissions and security to seperate the calls
   *
   * @type {Server}
   */
  public readonly api: TemplatedApp;

  /**
   * Server connection to the couchdb instance for this node
   *
   * @public
   * @type ActiveDSConnect
   */
  public dbConnection: ActiveDSConnect;

  /**
   * Server connection to the couchdb error instance for this node
   *
   * @public
   * @type ActiveDSConnect
   */
  public dbErrorConnection: ActiveDSConnect;

  /**
   * Server connection to the couchdb vent instance for this node
   *
   * @private
   * @type ActiveDSConnect
   */
  public dbEventConnection: ActiveDSConnect;

  // Live in node mode: the store's event stream, read by the node while the agent asks for it, and what this node refused meanwhile
  private live = new StoreViewLive(
    storeEventStream(
      () => ActiveOptions.get<any>("db", {})?.url ?? "",
      () => ActiveOptions.get<any>("db", {})?.event ?? ""
    ),
    () => {
      const db = ActiveOptions.get<any>("db", {});
      return `${db?.url ?? ""}|${db?.event ?? ""}`;
    },
    undefined,
    () => ActiveOptions.get<any>("dashboard", {})?.exposeVolatile === true
  );

  /**
   * The dashboard agent's read-only view of this node's databases
   * (/a/storeview/, off unless dashboard.storeView is true; see storeview.ts)
   */
  private storeView = new StoreView({
    dbs: () => {
      const db = ActiveOptions.get<any>("db", {});
      const out: Record<string, ActiveDSConnect> = {};
      if (db.database && this.dbConnection) out[db.database] = this.dbConnection;
      if (db.event && this.dbEventConnection) out[db.event] = this.dbEventConnection;
      if (db.error && this.dbErrorConnection) out[db.error] = this.dbErrorConnection;
      return out;
    },
    enabled: () => {
      const d = ActiveOptions.get<any>("dashboard", {});
      return d?.enabled === true && d?.storeView === true;
    },
    volatile: () => ActiveOptions.get<any>("dashboard", {})?.exposeVolatile === true,
    keyFile: () => ActiveOptions.get<any>("dashboard", {})?.storeViewKey ?? "owner/storeview.key",
    port: () => /:(\d+)$/.exec(String(ActiveOptions.get<string>("host", "")))?.[1] ?? "",
    live: {
      db: () => ActiveOptions.get<any>("db", {})?.event ?? "",
      rows: this.live,
    },
  });

  /**
   * Has this node already decided it will NOT commit a transaction?
   *
   * Used to answer a peer asking about a stream this node currently holds
   * locked. Normally that is refused - a stream being written cannot be
   * sampled safely - but a node that has voted NO will never write it, so
   * its documents are stable and the read is safe by construction.
   *
   * The three states are deliberately distinct:
   *
   *   early     - voting has not concluded. postVote() deletes this flag
   *               when the node's opinion becomes real, so while it is set
   *               nothing is known and the answer must be no.
   *   vote true - it may still commit, and a commit writes the state and
   *               meta documents together. Reading between those two is
   *               how a node ends up with a mismatched
   *               meta._rev:state._rev pair, which produces position
   *               errors on that stream forever.
   *   vote false- voting concluded against. commit() gates on
   *               nodeResponse.vote, so this node cannot write for this
   *               transaction. Safe.
   *
   * @static
   * @param {ActiveDefinitions.LedgerEntry} [entry]
   * @param {string} reference this node's own reference
   * @returns {boolean}
   */
  public static hasVotedAgainst(
    entry: ActiveDefinitions.LedgerEntry | undefined,
    reference: string
  ): boolean {
    const response = entry?.$nodes?.[reference];
    if (!response || response.early) {
      return false;
    }
    return response.vote === false;
  }

  /**
   * Whether this node has voted against the transaction holding a lock,
   * and so cannot be part-way through writing its streams.
   *
   * @param {string} umid
   * @returns {boolean}
   */
  public willNotCommit(umid: string): boolean {
    const pending = this.processPending[umid];
    return Host.hasVotedAgainst(pending?.entry, Home.reference);
  }

  /**
   * Holds the processPending requests before processing
   *
   * @private
   * @type {*}
   */
  private processPending: {
    [reference: string]: process;
  } = {};

  /** Whether enough nodes are available for consensus, once this node listens (see watchNodes) */
  public nodesHome?: NodesHome;

  /** The catch-up driver, once started (see startCatchup) */
  private catchupDriver?: CatchupDriver;

  /** What the catch-up reads and writes with, once started; also used by repairAfterGivingUp */
  private catchupDeps?: CatchupDeps;

  /** Transactions this node gave up waiting for (IBL01) and is checking the outcome of */
  private givenUp = new Set<string>();

  /** Most given-up transactions checked at once; past this the catch-up is left to find them */
  public static GIVEN_UP_MAX = 200;

  /** Pending looks of the give-up repair, cleared when the host stops */
  private givenUpTimers = new Set<NodeJS.Timeout>();

  /** Sleeps for the give-up repair: unref'd, and cancelled by stopGivenUpRepairs */
  private givenUpSleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.givenUpTimers.delete(timer);
        resolve();
      }, ms);
      timer.unref?.();
      (timer as any).cancel = () => reject(new Error("stopped"));
      this.givenUpTimers.add(timer);
    });
  }

  /** Stops every pending give-up repair (on shutdown) */
  public stopGivenUpRepairs(): void {
    if (!this.givenUpTimers) return;
    for (const timer of this.givenUpTimers) {
      clearTimeout(timer);
      (timer as any).cancel?.();
    }
    this.givenUpTimers.clear();
  }

  /**
   * After this node gave up waiting for a lock on a transaction another node
   * sent it (IBL01), or, as the entry node, could not tell from the votes how
   * one it did not commit ended (Endpoints.outcome; `how` is for the log), adopt
   * the transaction if the others commit it, see repairGivenUp. Does nothing
   * when `catchUp` is false. Without this the node stayed behind on its streams until a
   * later transaction touched them: two declared writers of one contract's data
   * entering at different nodes each hold the lock on half the nodes, both wait
   * out QUEUE_MAX_WAIT_MS, and the one that wins commits without the nodes that
   * timed out on it. Purely local: reads what SPI and the catch-up read.
   */
  public repairAfterGivingUp(entry: ActiveDefinitions.LedgerEntry, how = "waiting for its locks (IBL01)"): void {
    const deps = this.catchupDeps;
    if (!deps || !entry?.$umid || !entry.$tx || this.givenUp.has(entry.$umid)) return;
    if (this.givenUp.size >= Host.GIVEN_UP_MAX) {
      ActiveLogger.debug(`Given up ${entry.$umid}: ${Host.GIVEN_UP_MAX} already being checked, left to the catch-up`);
      return;
    }
    this.givenUp.add(entry.$umid);
    ActiveLogger.info(`Given up ${entry.$umid} ${how}, checking whether the network commits it`);
    const extra = ActiveDefinitions.declaresContractData(entry.$tx)
      ? [ActiveDefinitions.contractDataId(entry.$tx.$contract)!]
      : [];
    repairGivenUp({ ...deps, sleep: (ms) => this.givenUpSleep(ms) }, entry.$umid, extra)
      .catch((error) => {
        if (error?.message !== "stopped") ActiveLogger.warn(error, `Given up ${entry.$umid}: repair failed`);
      })
      .finally(() => this.givenUp.delete(entry.$umid));
  }

  /**
   * Keeps watch on whether enough nodes are available. When too few have been
   * for `tooFewNodesSeconds`, a transaction sent to this node is refused before
   * it is sent on (Endpoints.ExternalInitalise), and the workers end the wait
   * for votes of those under way.
   */
  private watchNodes(): void {
    const nodes = (this.nodesHome = new NodesHome((heard) => this.quorum(heard)));
    let few = false;
    setInterval(() => {
      if (nodes.tooFew() !== few) {
        few = !few;
        const { home, configured, needed } = nodes.available();
        const now = `${home} of ${configured} nodes are available, consensus needs ${needed}`;
        if (few) ActiveLogger.warn(`${now}: transactions are refused`);
        else if (home >= needed) ActiveLogger.info(`${now}: transactions are accepted`);
        else if (!tooFewNodesMs()) ActiveLogger.info(`${now}, tooFewNodesSeconds is 0: transactions are accepted`);
        // The list of nodes was replaced, or the time was made longer
        else ActiveLogger.info(`${now}, but not for long enough yet: transactions are sent and wait for votes`);
      }
      this.endVoteWaits(nodes);
    }, 1000).unref();
  }

  /**
   * Tells the workers which transactions no longer need to wait for votes: those
   * that have waited for tooFewNodesSeconds. Again each time: one may not be
   * waiting yet
   */
  private endVoteWaits(nodes: NodesHome): void {
    const few = nodes.away();
    // Too few for consensus is too few for every node as well
    if (!few && !nodes.away(true)) return;
    const hood = this.neighbourhood.get();
    const home = this.neighbourhood.keys().filter((ref) => hood[ref].isHome && !hood[ref].graceStop);
    for (const umid of Object.keys(this.processPending)) {
      const { finished, voteOnly, pid, entry, dispatched } = this.processPending[umid];
      if (finished || voteOnly || !pid || !entry?.$broadcast || !(few || entry.$unanimous)) continue;
      const since = dispatched ?? 0;
      if (performance.now() - since < tooFewNodesMs()) continue;
      for (const ref of this.neighbourhood.keys()) {
        if (!this.heardFrom(this.processPending[umid], ref)) nodes.forget(ref, since);
      }
      this.findProcessor(pid)?.send({ type: "tooFewNodes", data: { umid, home } });
    }
  }

  /**
   * Starts the catch-up (docs/design/2026-11-20-catch-up.md) unless `catchUp` is
   * set to false: every few seconds the driver looks at whether this node is in sync and,
   * after a start or a loss of the quorum, asks a neighbour what it committed
   * that this node did not.
   */
  private startCatchup(): void {
    if (this.catchupDriver || ActiveOptions.get<boolean>("catchUp", true) === false) return;
    const events = this.dbEventConnection;
    const markerId = "catchup:since";
    const network = () => ActiveOptions.get<string>("network", "");
    const others = () =>
      Object.values(this.neighbourhood.get() as { [ref: string]: Neighbour }).filter(
        (n) => n.reference !== this.reference && !n.graceStop
      );

    const newestRowBefore = async (before: number): Promise<number> => {
      const response = await events.allDocs({ startkey: "umid:", endkey: `umid:${before}`, descending: true, limit: 1 });
      if (!Array.isArray(response?.rows)) throw new Error("the umid index could not be read");
      const id: string = response.rows[0]?.id ?? response.rows[0]?._id ?? "";
      const at = parseInt(id.replace("umid:", "").split(",")[0], 10);
      return Number.isFinite(at) ? at : 0;
    };

    const consensusNeeded = () =>
      Math.max(
        1,
        Math.ceil((ActiveOptions.get<any>("consensus", {}).reached / 100) * this.neighbourhood.count() - 1)
      );

    const catchupDeps: CatchupDeps = {
      neighbours: () =>
        others()
          .filter((neighbour) => neighbour.isHome)
          .map((neighbour) => neighbour.reference),
      umidsSince: async (reference, from, limit) => {
        try {
          const answer = await this.neighbourhood.get(reference)?.knock(`umids/${from}?limit=${limit}`);
          const body = answer?.data;
          if (!Array.isArray(body?.rows)) return null;
          return body.rows.every((row: any) => Host.isUmid(row?.umid)) ? { rows: body.rows, more: body.more === true } : null;
        } catch {
          // An older node, or one that did not answer
          return null;
        }
      },
      held: async (umids) => {
        const response = await this.dbConnection.allDocs({ keys: umids.map((umid) => `${umid}:umid`), include_docs: false });
        if (!Array.isArray(response?.rows)) throw new Error("the umid documents held could not be read");
        return new Set<string>(response.rows.map((row: any) => String(row.id ?? "").replace(/:umid$/, "")));
      },
      absent: async (umid) => {
        const answers: any[] = await this.neighbourhood.knockAll(`umid/${encodeURIComponent(umid)}`, null, true);
        return !answers.some((answer) => answer?._id) && answers.filter(isMissing).length >= consensusNeeded();
      },
      adopt: async (umid) => {
        if (!(await Endpoints.backfillUmid(this, umid))) return null;
        const doc: any = await this.dbConnection.get(`${umid}:umid`).catch(() => undefined);
        // Without the document its streams are not known: not adopted yet
        return doc?._id ? umidDocStreams(doc) : null;
      },
      networkStreams: (streams, umid) =>
        this.neighbourhood.knockAll("stream", { $streams: streams, $umid: umid }),
      consensusNeeded,
      local: async (id) => {
        try {
          const doc = await this.dbConnection.get(id);
          return doc && doc._id ? doc : undefined;
        } catch {
          return undefined;
        }
      },
      rewrite: async (doc) => {
        try {
          // As SPI does: the document at exactly its revision
          const current = await this.dbConnection.get(doc._id);
          if (!current) return false;
          if (!current._rev) {
            // Not held: created at the network's revision
            await writeMissing(this.dbConnection, doc);
            return true;
          }
          const written = await this.dbConnection.bulkDocs([doc], {
            new_edits: true,
            force_rev: doc._rev,
          });
          return !Endpoints.bulkWriteFailed(written);
        } catch (error) {
          ActiveLogger.error(error, `Catch-up could not write ${doc?._id}`);
          return false;
        }
      },
      lock: (streams, owner) => Locker.hold(catchupLockKeys(streams), owner),
      unlock: (streams, owner) => void Locker.release(catchupLockKeys(streams), owner),
      repairHistory: (streamId, justStored) =>
        Endpoints.repairHistoryNow(this, streamId, "catch-up", justStored),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    };
    this.catchupDeps = catchupDeps;
    const catchup = new Catchup(catchupDeps);

    const deps: CatchupDriverDeps = {
      run: async (since, owed, keep) => {
        const result = await catchup.run(since, owed, keep);
        if (result && (result.missing || result.rewritten || result.undecided)) {
          ActiveLogger.info(
            `Catch-up: ${result.missing} umid(s) missing, ${result.streams} stream(s): ${result.rewritten} rewritten, ${result.current} current, ${result.undecided} undecided, ${result.forks} fork(s), ${result.owed.length} owed${result.settled ? ", settled" : ""}`
          );
        }
        return result;
      },
      readMarker: async () => {
        const doc: any = await events.get(markerId);
        if (doc?._id) {
          const owed = (Array.isArray(doc.owed) ? doc.owed : [])
            .filter((entry: any) => Host.isUmid(entry?.umid))
            .map(({ umid, tries }: any) => ({ umid, tries: Number.isSafeInteger(tries) && tries > 0 ? tries : 0 }));
          return { ...doc, owed } as CatchupMarker;
        }
        if (isMissing(doc)) return undefined;
        throw new Error("the catch-up marker could not be read");
      },
      writeMarker: async (marker) => {
        const existing: any = await events.get(markerId).catch(() => undefined);
        const answer: any = await events.put({ ...marker, _id: markerId, ...(existing?._rev ? { _rev: existing._rev } : {}) } as any);
        // A write that failed resolves too, as null or as the store's error
        if (answer?.ok !== true) throw new Error(answer?.error || "no answer from the store");
      },
      newestRowBefore,
      peers: () => others().length,
      quorumReached: () => this.quorum().reached,
      now: () => Date.now(),
      identity: () => ({ chain: ActiveOptions.get<any>("chain", null), network: network() }),
    };

    this.catchupDriver = new CatchupDriver(deps, {
      ...CATCHUP_DRIVER_DEFAULTS,
      lateRows: Host.CLOCK_DRIFT_MS + CATCHUP_DRIVER_DEFAULTS.lateRows,
    });
    const timer = setInterval(() => {
      this.catchupDriver?.tick().catch((error) => ActiveLogger.error(error, "Catch-up tick failed"));
    }, 5000);
    timer.unref?.();
    ActiveLogger.info("Catch-up on");
  }

  /**
   * Whether a node's error says that it holds the transaction under another of
   * its ids (committedAs, committedMeanwhile). The others may commit this one,
   * so it calls for the same self repair check as a position error.
   */
  public static heldUnderAnotherId(error: string, umid: string): boolean {
    const id = /^Transaction Exists : ([0-9a-f]{64})$/.exec(error)?.[1];
    return id !== undefined && id !== umid;
  }

  /** Transactions the self repair check was already started for (umid, when), so each runs it once */
  private spiStarted = new Map<string, number>();

  /**
   * Starts the self repair check (SPI, in Endpoints.InternalInitalise) from this
   * node's own failure, for a transaction another node originated that this
   * node voted no on because it holds an older revision (or none).
   *
   * That check used to run only when a later frame from a peer for the same
   * transaction arrived after this node's error was on the pending entry: the
   * first frame is answered at once with { ok: true } (so the worker's own result
   * is not delivered to it), and each later frame gets the entry as it is when it
   * arrives. If every peer's frame came before this node finished failing, the
   * check never ran and the stream stayed behind. This asks the same question once,
   * when the failure is known, with the entry as a peer's frame would have found it.
   *
   * No reply is broadcast ($$noreply) and nothing is added to the entry.
   */
  public spiFromOwnFailure(entry: ActiveDefinitions.LedgerEntry): void {
    if (!entry || !entry.$broadcast || !entry.$tx || entry.$origin === this.reference) return;
    const error = entry.$nodes?.[this.reference]?.error;
    if (
      typeof error !== "string" ||
      (error.indexOf("Position Incorrect") === -1 &&
        error.indexOf("Stream(s) not found") === -1 &&
        !Host.heldUnderAnotherId(error, entry.$umid))
    ) {
      return;
    }
    const now = Date.now();
    if (this.spiStarted.has(entry.$umid)) return;
    if (this.spiStarted.size > 500) {
      for (const [umid, at] of this.spiStarted) {
        if (now - at > 60000) this.spiStarted.delete(umid);
      }
    }
    this.spiStarted.set(entry.$umid, now);
    ActiveLogger.debug(`SPI from own failure : ${entry.$umid}`);
    Endpoints.InternalInitalise(
      this,
      { ...entry, $nodes: {}, $$noreply: true } as ActiveDefinitions.LedgerEntry,
      this.host,
      false,
      true
    ).catch((error) => ActiveLogger.warn(error, `SPI from own failure failed : ${entry.$umid}`));
  }

  /** Home neighbours against what consensus needs, see Endpoints.quorum */
  public quorum(heard?: ReadonlyMap<string, number>): { configured: number; home: number; needed: number; reached: boolean } {
    return Endpoints.quorum(this.neighbourhood.get(), this.neighbourhood.keys(), heard);
  }

  /** Committed and refused per minute over the last hour (for the local status view) */
  public readonly txCounters = new TxCounters();

  /** An $expire in ms, or NaN when there is none or it is not a string or number */
  public static expireMs(expire: unknown): number {
    return expire && (typeof expire === "string" || typeof expire === "number")
      ? new Date(expire).getTime()
      : NaN;
  }

  /** Unhandled rejections in the host process itself, since the node started */
  public unhandledRejections = 0;

  /**
   * Log and count what is left unhandled in the host process, which then
   * carries on. An uncaught exception is logged and still ends the process.
   */
  public watchUnhandled(): void {
    // The process itself: the module imported above is a copy, which cannot be listened to
    const host = globalThis.process;
    host.on("unhandledRejection", (reason) => {
      this.unhandledRejections++;
      ActiveLogger.error(reason as any, `UnhandledRejection in the host - ${this.unhandledRejections} since start`);
    });
    host.on("uncaughtExceptionMonitor", (error) => {
      ActiveLogger.fatal(error, "Uncaught exception, the node is stopping");
    });
  }

  /** Unhandled rejections a worker put down to no transaction in flight, since the node started */
  public unattributedRejections = 0;

  /** How many transactions this node is holding in flight (for the local status view); finished ones are held a while longer and not counted */
  public pendingCount(): number {
    return Object.values(this.processPending).filter((entry) => !entry.finished).length;
  }

  /**
   * How many cpu processors have said they're ready
   *
   * @private
   */
  private cpuReady = 0;

  /**
   * Holds transactions to be run as locks released.
   * Basic formation of a tx memory pool.
   *
   * @private
   * @type {[]}
   */
  private busyLocksQueue: {
    internal: BusyLockQueue[];
    external: BusyLockQueue[];
  } = { internal: [], external: [] };

  /**
   * How many queued transactions are waiting for each stream. A transaction that arrives for a stream someone
   * is already waiting for must wait behind them, not take the lock the moment it happens to be free (see hold()).
   */
  private queuedStreamCounts?: Map<string, number>;

  private get queuedStreams(): Map<string, number> {
    return (this.queuedStreamCounts ||= new Map<string, number>());
  }

  private queuedAdd(streams: string[] | undefined): void {
    for (const s of streams || []) this.queuedStreams.set(s, (this.queuedStreams.get(s) || 0) + 1);
  }

  private queuedRemove(streams: string[] | undefined): void {
    for (const s of streams || []) {
      const left = (this.queuedStreams.get(s) || 0) - 1;
      if (left > 0) this.queuedStreams.set(s, left);
      else this.queuedStreams.delete(s);
    }
  }

  // A second request to shut down is the same shut down
  private shuttingDown = false;

  public shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    Host.prototype.stopGivenUpRepairs.call(this);

    // Not listening yet (the workers are still starting, or the port was
    // refused) is when someone is most likely to press Ctrl+C, and the exit
    // below must not depend on there being a socket to close.
    if (this.listenSocket) {
      // Close the listen socket
      us_listen_socket_close(this.listenSocket);
      this.listenSocket = null;
    }

    // Only have a a short while before sigkill
    // Lets try let them finish up then close the app before sigkill can happen
    setTimeout(() => {
      try {
        ActiveLogger.info("Stopping HTTP Server");
        this.api.close();
      } catch (e) {
        // Still on the way out
      }
      ActiveLogger.info("Shutting down...");
      process.exit(0);
    }, 1300);
  }

  /**
   * Add process into pending
   *
   */
  public pending(
    entry: ActiveDefinitions.LedgerEntry,
    remoteAddr: string,
    internal = false,
    forceRestart = false,
    isP2P = false,
    requester?: string
  ): Promise<any> {
    return new Promise<any>(async (resolve, reject) => {
      // An async executor turns a throw into an unhandled rejection, and an
      // unhandled rejection exits the host. Reject instead, callers catch it.
      try {
        // An entry from another node without $broadcast travels the ring
        // (territorial mode). With security.territorial: false this node
        // does not take part in it.
        if (
          internal &&
          !entry.$broadcast &&
          ActiveOptions.get<any>("security", {})?.territorial === false
        ) {
          return reject("Territorial mode is turned off on this node");
        }

        // This node marks a transaction it may lead only on its own client
        // path, so an entry from another node naming this node as its origin
        // does not carry the mark
        if (
          entry.$leaderOk === true &&
          internal &&
          entry.$origin === this.reference
        ) {
          ActiveLogger.warn(`${entry.$umid} leader mark dropped: it came from another node naming this node as the origin`);
          delete entry.$leaderOk;
        }

        // The entry node marks a transaction it may lead ($leaderOk). Not taken
        // on trust: this node works out the owner from its own list of nodes,
        // and if it is not the entry node the mark is dropped and this node
        // votes like any other
        if (
          entry.$leaderOk === true &&
          entry.$origin !== this.reference &&
          !leaderMarkHolds(entry, entry.$origin, this.tMap)
        ) {
          // This node does not agree the entry node owns these streams (a
          // different view of which nodes are up, or a false claim). It votes
          // as a normal transaction instead; say so, because the entry node
          // has committed alone and this node will not follow.
          ActiveLogger.warn(`${entry.$umid} leader mark dropped: this node does not see ${entry.$origin} as the owner of the streams it writes`);
          delete entry.$leaderOk;
        }

        // Who asked, worked out before the merge below edits entry.$nodes
        const replyRecipients =
          entry.$broadcast && !entry.$$noreply
            ? replyRecipientsOf(this, entry, remoteAddr, requester)
            : undefined;

        // This should only matter to broadcast
        // non-broadcast are direct posts. May still need to add checks there
        // but that occurs at a different location
        //
        // $nodes is what tells a peer broadcast from a client entry below: the
        // endpoint sets $broadcast on client entries too, but only peers send
        // $nodes. A client putting $nodes in its body gains nothing: the
        // endpoint takes it off, and it arrives with remoteAddr = Home.host
        // ("host:port"), which the firewall (bare host <-> reference) never
        // ties to a node, so this check rejects it.
        if (entry.$broadcast && entry.$nodes) {
          // Even though IP is checked, Nothing prevents them sending multiple payloads
          const nodeSpoofCheck = Object.keys(entry.$nodes);
          if (nodeSpoofCheck.length) {
            for (let i = nodeSpoofCheck.length; i--;) {
              const nodeCheck = nodeSpoofCheck[i];
              if (!this.neighbourhood.checkFirewall(remoteAddr, nodeCheck)) {
                return reject("Bad Neighbour Payload");
              }
            }
            // What the check above lets through is from these nodes
            for (const ref of this.nodesHome ? nodeSpoofCheck : []) {
              if (!this.neighbourhood.get(ref)?.isHome) this.nodesHome!.hear(ref);
            }
          }
        } else if (entry.$nodes && typeof entry.$nodes === "object") {
          // Any other $nodes from a neighbour keeps only the entries of nodes
          // in the neighbourhood
          for (const ref of Object.keys(entry.$nodes)) {
            if (ref !== this.reference && !this.neighbourhood.isMember(ref)) {
              ActiveLogger.warn(`${entry.$umid}: dropped a vote from ${ref}, not a node in the neighbourhood`);
              delete entry.$nodes[ref];
            }
          }
        }

        // Before a record is made (or replaced) for another node's transaction:
        // the id is the one of this content
        if (internal && entry.$tx && (forceRestart || !this.processPending[entry.$umid])) {
          const refused = Host.prototype.checkTransactionId.call(this, entry, forceRestart);
          if (refused) {
            const no = { vote: false, commit: false, error: refused };
            let data: any = { ok: true };
            if (entry.$broadcast) {
              // The node that asked for a vote gets this node's no
              if (replyRecipients) {
                this.neighbourhood
                  .get(replyRecipients[0])
                  .knock("init", { $umid: entry.$umid, $broadcast: true, $nodes: { [this.reference]: no }, $$noreply: true }, false, 0, true)
                  .catch(() => undefined);
              }
            } else {
              // On the ring the sender takes the votes from the answer
              data = await Host.prototype.passOn.call(this, entry, no);
            }
            return resolve({ status: 200, data, dontRelease: true });
          }
        }

        if (forceRestart && this.processPending[entry.$umid]) {
          this.destroy(entry.$umid, true);
          delete this.processPending[entry.$umid];
        }

        // A client's transaction that waits here for its streams, and is under way at
        // another node too. Not told by $nodes: an early broadcast has none in it
        const waiting = internal && this.processPending[entry.$umid];
        if (waiting && !waiting.pid) waiting.elsewhere = true;

        // Broadcasting or Territoriality Mode
        if (entry.$broadcast) {
          // We may already have the $umid in memory
          if (this.processPending[entry.$umid]) {
            for (const ref of Object.keys(entry.$nodes ?? {})) {
              const refused = entry.$nodes[ref]?.refused;
              if (typeof refused === "string" && ref !== this.reference && this.neighbourhood.isMember(ref)) {
                (this.processPending[entry.$umid].refusals ||= {})[ref] = refused;
              }
            }
            // ActiveLogger.debug(
            //   this.processPending[entry.$umid],
            //   "Broadcast Recieved : " + entry.$umid
            // );
            // Process Assigned?
            if (
              !this.processPending[entry.$umid]?.finished &&
              this.processPending[entry.$umid]?.pid &&
              // If a lead/er we don't need to let sub processor know. This node's
              // own key may not exist in $nodes yet (we haven't voted/committed
              // in this entry), which optional-chains to undefined here and
              // correctly falls through to "let the sub processor know".
              !this.processPending[entry.$umid]?.entry?.$nodes?.[this.reference]
                ?.leader
            ) {
              //here needs to output inbound
              ActiveLogger.debug(
                //this.processPending[entry.$umid],
                //entry,
                `Broadcast Recieved [${isP2P ? "P2P" : "HTTP"}] : ` + entry.$umid
              );
              // Find Processor to send in the broadcast message
              const processor = this.findProcessor(
                this.processPending[entry.$umid].pid
              );
              // A client resubmission has no $nodes, it isn't a peer broadcast
              if (processor && entry.$nodes) {
                // Only what the worker has not been told already (and nothing
                // at all for a repeat of the last vote)
                const news = changedNodes(
                  entry.$nodes,
                  (this.processPending[entry.$umid].sentNodes ||= {})
                );
                if (news) {
                  processor.send({
                    type: "broadcast",
                    data: {
                      umid: entry.$umid,
                      nodes: news,
                    },
                  });
                }
              } else {
                // Not found, Lets just return the umid anyway it may confirm or will timeout
              }
            } else {
              const held = this.processPending[entry.$umid];
              if (held.unsaved) Host.prototype.reportUnsaved.call(this, entry.$umid, entry.$nodes);
              // Add Vote information into current object!
              const pendingEntry = this.processPending[entry.$umid]?.entry;
              // A client resubmitting the same bytes also lands here (it has
              // $broadcast set by the endpoint) but carries no $nodes to merge.
              if (
                pendingEntry &&
                entry.$nodes &&
                !this.processPending[entry.$umid].voteOnly
              ) {
                // Don't overwrite self from a broadcast
                delete entry.$nodes[this.reference];
                // Merge new node data into existing entry
                pendingEntry.$nodes = { ...pendingEntry.$nodes, ...entry.$nodes };
              }

            }
            if (
              !entry.$$noreply &&
              !(Host.quietReplies() && (Host.prototype as any).quietReply.call(this, entry.$umid, replyRecipients, entry))
            ) {
              // Only the node that asked can use our answer, so send it to
              // that node alone when we can tell who it is, else to everyone.
              this.broadcast(entry.$umid, false, true, replyRecipients);
            }
            // maybe pass something so the data isn't sent twice?
            return resolve({
              status: 200,
              //data: { ok: true },
              // SPI uses this to know if the non sending entry node needs fixing
              data: this.processPending[entry.$umid].entry,
              dontRelease: true,
            });
          }
        }

        // A peer's answer for a transaction we no longer hold carries no
        // transaction to run (only the vote is kept), so there is nothing to do
        if (entry.$broadcast && !entry.$tx && !this.processPending[entry.$umid]) {
          return resolve({
            status: 200,
            data: { ok: true },
            dontRelease: true,
          });
        }

        // Check we don't have it, Process finding may have failed.
        if (!this.processPending[entry.$umid]) {
          ActiveTiming.mark(entry.$umid, "host.pending");
          // Add to pending (Using Promises instead of http request)
          this.processPending[entry.$umid] = {
            entry,
            resolve: (response: any, early = false) => {
              //this.release(entry);

              // The client's answer ($instant) and no more: the votes are still
              // passed on, and the locks held, until the transaction has ended
              if (early) {
                const held = this.processPending[entry.$umid];
                if (held && !held.responded) {
                  held.responded = held.answeredEarly = true;
                  resolve({ ...response, dontRelease: true, early });
                }
                return;
              }

              // Internal transaction if well replies early so need to release
              // if it has SPI error it should return via here anyway
              if (
                (internal || this.processPending[entry.$umid]?.answeredEarly) &&
                this.processPending[entry.$umid]?.responded
              ) {
                this.release(entry.$umid);
              }

              if (this.processPending[entry.$umid]) {
                this.processPending[entry.$umid].finished = true;
              }
              if (!this.processPending[entry.$umid]?.responded) {
                ActiveTiming.mark(entry.$umid, "host.resolve");
                resolve(response);

                try {
                  this.processPending[entry.$umid].responded = true;
                  ActiveLogger.debug("Client Response TX : " + entry.$umid);
                } catch { }
              }

              const failed = response?.data?.$nodes?.[this.reference]?.error;
              if (failed) Host.prototype.noteUnsaved.call(this, entry.$umid, failed, response.data.$nodes);
            },
            reject: (response: any) => {
              //setTimeout(() => {
              // The caller has its answer already, so nobody else lets go of the locks
              if (this.processPending[entry.$umid]?.answeredEarly) {
                this.release(entry.$umid);
              }
              if (this.processPending[entry.$umid]) {
                this.processPending[entry.$umid].finished = true;
              }
              if (!this.processPending[entry.$umid]?.responded) {
                reject(response);
                try {
                  this.processPending[entry.$umid].responded = true;
                } catch { }
              }
              Host.prototype.noteUnsaved.call(this, entry.$umid, response?.error ?? response);
              //}, 10);
            },
            pid: 0,
            finished: false,
            responded: false,
          };
          // Need to check it doesn't exist
          // If this was the entry node it already chhecked so filter
          // (from TransactionId.DERIVED_BUILD committedAs() below asks it for other nodes' entries)
          const byId = internal && !!idCheckMode(ActiveOptions.get<number>("build", 0), undefined);
          if (!byId && entry.$tx.$expire && remoteAddr !== this.host) {
            if (await this.dbConnection.exists(`${entry.$umid}:umid`)) {
              if (entry.$nodes) {
                entry.$nodes[this.reference] = {
                  vote: false,
                  commit: false,
                  error: `Transaction Exists : ${entry.$umid}`,
                };
              } else {
                entry.$nodes = {
                  [this.reference]: {
                    vote: false,
                    commit: false,
                    error: `Transaction Exists : ${entry.$umid}`,
                  },
                };
              }
              return this.processPending[entry.$umid].resolve({
                status: 200,
                data: entry,
              });
            }
          }

          // The same transaction, under this id or another of its ids: looked up for
          // every entry from another node that has an $expire, or that says which id
          // it replaces. No other can have come before
          if (byId && (entry.$replaces || entry.$tx.$expire)) {
            const error = await Host.prototype.committedAs.call(this, entry);
            if (error) {
              const no = { vote: false, commit: false, error };
              if (!entry.$broadcast) {
                const data = await Host.prototype.passOn.call(this, entry, no);
                return this.processPending[entry.$umid].resolve({ status: 200, data });
              }
              entry.$nodes = { ...entry.$nodes, [this.reference]: no };
              if (!entry.$$noreply) this.broadcast(entry.$umid, false, true, replyRecipients);
              return this.processPending[entry.$umid].resolve({ status: 200, data: entry });
            }
          }

          this.processQueue(entry, internal);

          // If this is internal and broadcast should just resolve? Why hold it open for the first one.
          if (internal && entry.$broadcast) {
            this.processPending[entry.$umid].responded = true;
            return resolve({
              status: 200,
              data: { ok: true },
              dontRelease: true,
            });
          }
        } else {
          // If we have it and didn't find it, Lets return this request, However
          // do we need to manage the existing one? Possibly stuck? play safe
          // resolve with what we know
          return resolve({
            status: 200,
            data: this.processPending[entry.$umid].entry,
            dontRelease: true,
          });
        }
      } catch (error) {
        ActiveLogger.error(
          error as any,
          `Host pending failed : ${typeof entry?.$umid === "string" ? entry.$umid : "no umid"}`
        );
        reject(error);
      }
    });
  }

  /** The id of a transaction is a sha256 in hex (ActiveCrypto.TransactionId) */
  private static isUmid(id: unknown): id is string {
    return typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
  }

  /** How far a transaction's $datetime may be from this node's clock unless security.clockDriftMs says */
  public static readonly CLOCK_DRIFT_MS = 300_000;

  /** For each reason, one log line per this long for transactions that do not pass checkTransactionId, with how many there were */
  private static readonly ID_LOG_EVERY_MS = 10_000;
  private idLogged?: Map<string, { at: number; more: number }>;

  /** What another node sent, short enough for a log line */
  private static brief(value: unknown): string {
    return typeof value === "string" ? value.slice(0, 64).replace(/[^\x20-\x7e]/g, "?") : `(${typeof value})`;
  }

  private static clockDriftMs(security: any): number {
    const drift = security?.clockDriftMs;
    return typeof drift === "number" && drift > 0 ? drift : Host.CLOCK_DRIFT_MS;
  }

  /**
   * Does the database hold this umid document? Unlike exists(), throws when that
   * could not be read: only the storage saying it is not there is a no.
   */
  private static async isStored(db: Pick<ActiveDSConnect, "get">, umid: string): Promise<boolean> {
    const doc = await db.get(`${umid}:umid`).catch(() => null);
    if (doc?._id) return true;
    if (isMissing(doc)) return false;
    throw new Error("could not read whether it was committed");
  }

  /**
   * Is a transaction from another node under the id of its content, and was it
   * submitted before its $expire and at about this time? From
   * TransactionId.DERIVED_BUILD, by `security.transactionIdCheck`.
   *
   * A transaction can wait on its entry node (for a lock, or while it is
   * resent), so its $expire is held against the time it was submitted, never
   * against this node's clock.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @param {boolean} restart It has been here already, only its id is checked
   * @returns {string | undefined} why it is refused, only when set to "enforce"
   */
  private checkTransactionId(entry: ActiveDefinitions.LedgerEntry, restart: boolean): string | undefined {
    const security = ActiveOptions.get<any>("security", {});
    const mode = idCheckMode(ActiveOptions.get<number>("build", 0), security);
    if (!mode) return undefined;

    let problem = ActiveCrypto.TransactionId.problem(entry);
    if (!problem && !restart && entry.$tx.$expire) {
      const submitted = new Date(entry.$datetime).getTime();
      const drift = Host.clockDriftMs(security);
      const expires = Host.expireMs(entry.$tx.$expire);
      if (!Number.isFinite(expires)) {
        problem = "its $expire is not a date";
      } else if (expires <= submitted) {
        problem = "it was submitted after its $expire";
      } else if (!(Math.abs(Date.now() - submitted) <= drift)) {
        problem = `its $datetime is more than ${drift} ms from this node's clock`;
      }
    }
    return problem ? this.idRefusal(entry, mode, problem) : undefined;
  }

  /**
   * Logs a transaction that does not pass the check, and gives the reason to
   * refuse it with when it is to be refused.
   *
   * @private
   */
  private idRefusal(entry: ActiveDefinitions.LedgerEntry, mode: IdCheckMode, problem: string): string | undefined {
    const now = Date.now();
    const reason = problem.replace(/[0-9a-f]{40,}/g, "");
    const logged = (this.idLogged ??= new Map());
    const last = logged.get(reason);
    if (!last || now - last.at >= Host.ID_LOG_EVERY_MS) {
      const more = last?.more ? ` (${last.more} more since the last such line)` : "";
      ActiveLogger.warn(
        `Transaction id check: ${Host.brief(entry.$umid)} from ${Host.brief(entry.$origin)} ${mode === "enforce" ? "refused" : "would be refused"}, ${problem}${more}`
      );
      logged.set(reason, { at: now, more: 0 });
    } else {
      last.more++;
    }
    return mode === "enforce" ? `Transaction id not accepted, ${problem}` : undefined;
  }

  /**
   * Why a transaction from another node is not taken when this node holds it
   * committed under this id, or another of its ids: its first one ($replaces), or
   * one it was resent under. A resend that did not commit does not count. When this
   * node cannot read what it holds it does not vote yes. With
   * security.transactionIdCheck "log" all but the first (as below the level) is
   * only logged.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @returns {Promise<string | undefined>}
   */
  private async committedAs(entry: ActiveDefinitions.LedgerEntry): Promise<string | undefined> {
    const mode = idCheckMode(ActiveOptions.get<number>("build", 0), ActiveOptions.get<any>("security", {}));
    if (!mode) return undefined;
    const seen = new Set<string>();
    let id: string | undefined = entry.$replaces ?? entry.$umid;
    try {
      // Its own id first, as below the level: with an $expire it can come again
      if (entry.$tx.$expire && (await Host.isStored(this.dbConnection, entry.$umid))) {
        return `Transaction Exists : ${entry.$umid}`;
      }
      // The entry node notes each resend from the one before it, so there can be several
      while (id) {
        if (id !== entry.$umid && (await Host.isStored(this.dbConnection, id))) {
          return this.idRefusal(entry, mode, `it was committed as ${id}`) && `Transaction Exists : ${id}`;
        }
        seen.add(id);
        id = await this.resentAs(id);
        if (id && seen.has(id)) id = undefined;
      }
    } catch (error) {
      return this.idRefusal(entry, mode, (error as Error)?.message ?? String(error));
    }
    return undefined;
  }

  /**
   * On the ring a node that does not take a transaction still passes it on with
   * its no, so the nodes after it are asked too. Gives the answer for the sender.
   *
   * @private
   */
  private async passOn(entry: ActiveDefinitions.LedgerEntry, no: any): Promise<any> {
    entry.$nodes = { ...entry.$nodes, [this.reference]: no };
    // To the end of the ring, or to a node that has answered
    if (!Home.right || entry.$nodes[Home.right.reference]) return entry;
    return Host.prototype.ringAnswer.call(this, entry, await Host.prototype.askNextInRing.call(this, entry));
  }

  private recentCommitsHeld?: { short: RecentCommits; long: RecentCommits };
  /** One with another id than its first is held longer: without an $expire nothing else ties its resends together */
  private get recentCommits(): { short: RecentCommits; long: RecentCommits } {
    return (this.recentCommitsHeld ??= {
      short: new RecentCommits(Math.max(30_000, QUEUE_MAX_WAIT_MS + 10_000), 100_000),
      long: new RecentCommits(15 * 60_000, 10_000),
    });
  }

  /**
   * Notes under which id this node has just committed (or adopted) a
   * transaction. At every build, so it is there when the level is raised.
   *
   * @param {ActiveDefinitions.LedgerEntry} entry
   */
  public noteCommitted(entry: ActiveDefinitions.LedgerEntry): void {
    let first = entry.$umid;
    if (entry.$replaces) {
      const derived = ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD;
      if (derived ? !ActiveCrypto.TransactionId.problem(entry) : this.firstIdHolds(entry)) first = entry.$replaces;
    }
    const waitingSince = Math.min(
      this.busyLocksQueue?.internal[0]?.queuedAt ?? Infinity,
      this.busyLocksQueue?.external[0]?.queuedAt ?? Infinity
    );
    this.recentCommits[entry.$replaces ? "long" : "short"].note(first, entry.$umid, waitingSince);
  }

  /**
   * Looks at what this node has just committed once a transaction has its
   * locks: it may have been committed under another of its ids while this one
   * waited. Answers for it, and says so, when it is not to run.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} v A transaction that has just taken its locks
   * @returns {boolean} true when it was answered here
   */
  private committedMeanwhile(v: ActiveDefinitions.LedgerEntry): boolean {
    const id = this.committedAsOther(v);
    if (!id) return false;

    const streams = v.$$labelOrKey || [];
    Locker.release(streams, v.$umid);
    // For the next one waiting for them, as in release()
    setImmediate(() => this.handOff(streams));
    this.scheduleQueueRecheck(QUEUE_RECHECK_MS);

    const pending = this.processPending[v.$umid];
    const no = { vote: false, commit: false, error: `Transaction Exists : ${id}` };
    if (v.$broadcast) {
      hearPeers(pending, pending.entry.$nodes, this.reference);
      pending.entry.$nodes = { ...pending.entry.$nodes, [this.reference]: no };
      this.broadcast(v.$umid, false, true);
      this.spiFromOwnFailure(pending.entry);
      pending.resolve({ status: 200, data: pending.entry });
    } else {
      void this.passOn(pending.entry, no).then((data) => pending.resolve({ status: 200, data }));
    }
    return true;
  }

  /** The other id this node has just committed a transaction under, when it is to be refused for that */
  private committedAsOther(v: ActiveDefinitions.LedgerEntry): string | undefined {
    const first = v.$replaces ?? v.$umid;
    const id = this.recentCommits.long.get(first) ?? this.recentCommits.short.get(first);
    if (!id || id === v.$umid) return undefined;
    const mode = idCheckMode(ActiveOptions.get<number>("build", 0), ActiveOptions.get<any>("security", {}));
    return mode && this.idRefusal(v, mode, `it was committed as ${id}`) ? id : undefined;
  }

  /** Peers already reported for a PROXY header that was not used */
  private static proxyWarned = new Set<string>();

  /**
   * A request carried a PROXY protocol header. When its address was not
   * used (the peer is not in security.trustedProxies), say so once per peer.
   *
   * @private
   * @static
   */
  private static proxyHeaderSeen(peer: string, proxied: string, used: string): void {
    const from = normaliseAddress(peer);
    if (used !== from || normaliseAddress(proxied) === from) return;
    if (Host.proxyWarned.has(from) || Host.proxyWarned.size >= 1024) return;
    Host.proxyWarned.add(from);
    ActiveLogger.warn(
      `PROXY protocol header from ${from} ignored: it is not listed in security.trustedProxies`
    );
  }

  /**
   * Warns about security.trustedProxies entries that are not an IP address:
   * entries are compared as exact addresses, so a range or a host name
   * matches nothing.
   *
   * @private
   * @static
   * @returns {string[]} the entries that are not used
   */
  private static checkTrustedProxies(): string[] {
    const list = ActiveOptions.get<any>("security", {})?.trustedProxies;
    if (list === undefined) return [];
    const entries = Array.isArray(list) ? list : [list];
    const unused = entries.filter(
      (entry: unknown) => typeof entry !== "string" || !net.isIP(normaliseAddress(entry))
    );
    for (const entry of unused) {
      ActiveLogger.warn(
        `security.trustedProxies entry ${JSON.stringify(entry)} is not an IP address and is not used (ranges and host names are not supported)`
      );
    }
    if (!Array.isArray(list)) {
      ActiveLogger.warn("security.trustedProxies must be a list of IP addresses; it is not used");
    }
    return unused;
  }

  /**
   * The start-up notice for a node whose build is below the level this
   * release expects (TransactionId.BUILD), or "" when it is at or above it.
   *
   * @static
   * @param {number} build the configured build
   * @returns {string}
   */
  public static transactionIdBuildNotice(build: number): string {
    const needed = ActiveCrypto.TransactionId.BUILD;
    if (Number(build) >= needed) return "";
    return (
      `build ${build} is below ${needed}: raise build to ${needed} or later on every node ` +
      `once every node runs 5.11.3 or later (see "Builds" and "Upgrading" in the operator guide)`
    );
  }

  /**
   * Should this node run the P2P TCP server (`p2pStreamServer`)
   *
   * @private
   * @static
   */
  private static p2pServerWanted(): boolean {
    return ActiveOptions.get<boolean>("p2pStreamServer", false);
  }

  /**
   * Most connections the P2P TCP server holds at once (`p2pMaxConnections`).
   * Only neighbours are kept, so the default leaves plenty of room.
   *
   * @private
   * @static
   */
  private static p2pMaxConnections(): number {
    const value = ActiveOptions.get<number>("p2pMaxConnections", 1024);
    return Number.isInteger(value) && value > 0 ? value : 1024;
  }

  /**
   * How long a P2P connection may send nothing before it is closed
   * (`p2pIdleTimeoutSeconds`, 0 for never). The P2P stream has no keepalive
   * of its own, so this is long: a neighbour whose connection is closed
   * reconnects within seconds and sends over HTTP until it has.
   *
   * @private
   * @static
   */
  private static p2pIdleTimeoutMs(): number {
    const value = ActiveOptions.get<number>("p2pIdleTimeoutSeconds", 300);
    return typeof value === "number" && value >= 0 ? value * 1000 : 300000;
  }

  /**
   * One P2P connection: frames of [SenderRef (40)][Length (4)][Payload] are
   * read off the socket as they arrive and each is handed to the endpoints
   *
   * @private
   * @param {net.Socket} socket
   */
  private p2pConnection(socket: net.Socket): void {
    // See P2PClient: without this every framed reply waits on Nagle.
    socket.setNoDelay(true);
    // Only a neighbour may use this socket: the same address check as
    // /a/init over HTTP, made before anything is read
    const remote = clientAddress(socket.remoteAddress || "");
    if (!remote || !this.neighbourhood.checkFirewall(remote)) {
      ActiveLogger.warn(`P2P TCP connection refused from ${socket.remoteAddress}`);
      socket.destroy();
      return;
    }
    ActiveLogger.info(`P2P TCP connection accepted from ${socket.remoteAddress}`);
    const idle = Host.p2pIdleTimeoutMs();
    if (idle) {
      socket.setTimeout(idle);
      socket.on("timeout", () => {
        ActiveLogger.info(`P2P TCP connection from ${socket.remoteAddress} idle, closing`);
        socket.destroy();
      });
    }
    let chunks: Buffer[] = [];
    let bufferLength = 0;

    const onData = async (data: Buffer) => {
      chunks.push(data);
      bufferLength += data.length;

      // Frame: [SenderRef (40)][Length (4)][Payload]
      while (bufferLength >= 44) {
        // Peek just the 44-byte header without concatenating the whole
        // buffered backlog - almost always already in chunks[0] alone.
        // A multi-chunk message (e.g. a large contract deploy) used to
        // pay a full Buffer.concat() of everything received so far on
        // every single TCP segment while still waiting for the rest of
        // the frame to arrive - O(n^2) for an n-segment message.
        const header = peekBytes(chunks, 44);
        const length = header.readUInt32BE(40);

        // A frame holds at least its encoding byte, and no more than an
        // HTTP request body may. The stream cannot be resynchronised
        // after a bad length, so the connection is closed.
        if (length === 0 || length > Host.maxRequestBytes) {
          ActiveLogger.warn(
            `P2P frame length ${length} refused from ${socket.remoteAddress}, closing`
          );
          chunks = [];
          bufferLength = 0;
          socket.destroy();
          return;
        }

        if (bufferLength >= 44 + length) {
          // Frame complete - now it's safe/necessary to do the one
          // full concat needed to slice out the item.
          // (a single chunk, the usual case, needs no copy at all)
          const fullBuffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          const senderRef = fullBuffer.slice(0, 40).toString().trim();
          const item = fullBuffer.slice(44, 44 + length);

          // Clean up consumed data
          const remaining = fullBuffer.slice(44 + length);
          chunks = remaining.length > 0 ? [remaining] : [];
          bufferLength = remaining.length;

          // The frame is already consumed above, so a body that cannot
          // be decoded is dropped here without desyncing the stream or
          // becoming an unhandled rejection from this async handler.
          let tx: any;
          try {
            // msgpack, optionally gzip bounded by the request limit; never V8
            tx = await ActiveClone.deserialize(item, {
              trusted: false,
              maxOutputLength: Host.maxRequestBytes,
            });
          } catch (error) {
            ActiveLogger.warn(
              error,
              `P2P dropped malformed frame from ${socket.remoteAddress} (sender ${senderRef})`
            );
            continue;
          }
          this.processEndpoints(
            {
              headers: { "X-Activeledger": senderRef },
              method: "POST",
              url: "/a/init",
              connection: { remoteAddress: remote },
            },
            null as any,
            tx,
            senderRef,
            true
          );
        } else {
          break;
        }
      }
    };
    socket.on("data", (data: Buffer) => {
      onData(data).catch((error) =>
        ActiveLogger.error(error, `P2P data not handled from ${socket.remoteAddress}`)
      );
    });
    socket.on("error", (err: Error) => {
      ActiveLogger.error(err, "P2P socket error");
    });

  }

  /**
   * Creates an instance of Host.
   */
  constructor() {
    super();

    // A neighbour lost a frame it had accepted: what we sent it is not delivered
    Neighbour.onDropped = (reference) => this.peerDropped(reference);

    // The P2P connection to a neighbour closed: is it still up?
    Neighbour.onClosed = (neighbour) => this.peerClosed(neighbour);

    // A neighbour just became home: send it the transactions still in flight
    Neighbour.onHome = (reference) => this.peerHome(reference);

    Host.checkTrustedProxies();
    warnAdminTokenNeeded();
    Host.checkCors();
    const tooFewNodes = tooFewNodesProblem();
    if (tooFewNodes) ActiveLogger.warn(tooFewNodes);
    const buildNotice = Host.transactionIdBuildNotice(ActiveOptions.get<number>("build", 0));
    if (buildNotice) ActiveLogger.warn(buildNotice);

    if (Host.p2pServerWanted()) {
      // Start P2P TCP Server
      this.p2pServer = net.createServer((socket: net.Socket) =>
        this.p2pConnection(socket)
      );
      this.p2pServer.maxConnections = Host.p2pMaxConnections();

      // P2P port is main port + 1
      const p2pPort = parseInt(ActiveInterfaces.getBindingDetails("port")) + 1;
      this.p2pServer.listen(p2pPort, () => {
        ActiveLogger.info(`P2P TCP server listening on port ${p2pPort}`);
      });
    }

    // Cache db from options
    let db = ActiveOptions.get<any>("db", {});

    // Create connection string
    this.dbConnection = new ActiveDSConnect(db.url + "/" + db.database);
    this.dbConnection.info().catch(Host.dbUnreachable);

    // Create connection string
    this.dbErrorConnection = new ActiveDSConnect(db.url + "/" + db.error);
    this.dbErrorConnection.info().catch(Host.dbUnreachable);

    // Create connection string
    this.dbEventConnection = new ActiveDSConnect(db.url + "/" + db.event);
    this.dbEventConnection.info().catch(Host.dbUnreachable);
    // A transaction resent before a restart can still be reposted
    void this.loadResentGuard();
    void this.loadStoredMarker();

    this.api = App();

    // Hybrid nodes follow the ledger through /h/* (build 40300 and later)
    this.hybridRegistry = new LedgerHybridRegistry(this.dbConnection);
    const hybridApi = new HybridApi({
      db: this.dbConnection,
      events: this.dbEventConnection,
      registry: this.hybridRegistry,
      ledgerConfig: () => {
        const section = ActiveOptions.get<any>("hybrid", {});
        return section && typeof section === "object" && !Array.isArray(section)
          ? section
          : {};
      },
      setupStreamId: () =>
        ActiveOptions.get<string>("network", "").split("@")[0],
      banned: () => Host.hybridBans.set(),
      // Commit attestations are signed when a hybrid asks (the commit only
      // keeps what they are made from), so this process needs the keys
      attest: (umid, revs, facts) =>
        ActiveProtocol.Attestation.attestation(this.reference, umid, revs, facts),
      sign: (digest) => {
        const signer = ActiveProtocol.Attestation.signer();
        return signer && ActiveCrypto.signDigest(signer, digest);
      },
    });
    ActiveProtocol.Attestation.key = Home.identity;
    ActiveProtocol.Attestation.useIdentityFile(
      ActiveOptions.get("identity", "./.identity")
    );
    this.hybridFeeds = registerHybridRoutes(this.api, hybridApi, {
      maxFeeds: () => Host.hybridMaxFeeds(),
    });

    // The same messages over P2P, when the operator opens a port for them
    const hybridListen = Number(ActiveOptions.get<any>("hybrid-listen", 0));
    if (hybridListen) {
      const file = JSON.parse(
        readFileSync(ActiveOptions.get("identity", "./.identity"), "utf8")
      );
      startHybridP2P(hybridApi, this.hybridFeeds, {
        port: hybridListen,
        host: ActiveInterfaces.getBindingDetails("host") as string,
        identity: {
          type: "rsa",
          publicKey: file.pub.pkcs8pem,
          privateKey: file.prv.pkcs8pem,
        },
        maxFeeds: () => Host.hybridMaxFeeds(),
        forward: async (tx, relayer) => {
          const r = await Endpoints.ExternalInitalise(
            this,
            tx,
            `hybrid:${relayer.slice(0, 12)}`,
            this.dbConnection
          );
          return r.content;
        },
      })
        .then(() =>
          ActiveLogger.info(`Hybrid P2P listener on port ${hybridListen}`)
        )
        .catch((e) => ActiveLogger.error(e, "Hybrid P2P listener failed"));
    }

    this.api.any("/*", async (res, req) => {
      /* Can't return or yield from here without responding or attaching an abort handler */
      res.onAborted(() => {
        res.writable = false;
      });
      res.writable = true;
      // For the CORS answer (see corsOrigin); req is only readable here
      res.origin = req.getHeader("origin");

      const headers = {
        "Accept-Encoding": req.getHeader("accept-encoding"),
        "X-Activeledger": req.getHeader("x-activeledger"),
        "x-activeledger-chain": req.getHeader("x-activeledger-chain"),
        "x-activeledger-nonce": req.getHeader("x-activeledger-nonce"),
        "x-activeledger-encrypt": req.getHeader("x-activeledger-encrypt"),
        "x-activeledger-admin": req.getHeader("x-activeledger-admin"),
        "content-encoding": req.getHeader("content-encoding"),
        "X-Bundle": req.getHeader("x-bundle"),
        // Read only for /a/storeview/: its signature covers the query
        "x-storeview-time": req.getHeader("x-storeview-time"),
        "x-storeview-nonce": req.getHeader("x-storeview-nonce"),
        "x-storeview-signature": req.getHeader("x-storeview-signature"),
        "x-storeview-query": req.getQuery() || "",
        // Not a header: which proxy mark the request carried, for /a/storeview/ to refuse it (set below)
        "x-storeview-via": PROXY_HEADERS.find((h) => req.getHeader(h) !== "") ?? "",
      };

      const method = req.getMethod().toUpperCase();
      const url = req.getUrl();

      // The socket's own address; a PROXY protocol address only from a trusted proxy
      const peer = Buffer.from(res.getRemoteAddressAsText()).toString();
      const proxied = Buffer.from(res.getProxiedRemoteAddressAsText()).toString();
      const ipFrom = clientAddress(
        peer,
        proxied,
        ActiveOptions.get<any>("security", {})?.trustedProxies
      );
      if (proxied) Host.proxyHeaderSeen(peer, proxied, ipFrom);
      if (proxied) headers["x-storeview-via"] = "PROXY protocol";

      if (method === "POST") {
        // Read from Buffer - bounded, so one request cannot exhaust memory.
        let body: Buffer;
        try {
          body = await this.readBuffer(res, Host.maxRequestBytes);
        } catch {
          // readBuffer has already answered 413, or the client went away.
          return;
        }

        // res.onAborted(()=>{
        //   ActiveLogger.fatal("ABORTED?!?!?");
        // })

        //if (body.length >= contentLength) {
        // gzipped?
        // Sometimes internal transactions fail to be decompressed
        // the header shouldn't be missing but added magic number check as a back
        // all internal transactions are supposed to be compressed failsafe check for when header isn't available?
        if (
          headers["content-encoding"] == "gzip" ||
          (body[0] == 0x1f && body[1] == 0x8b)
        ) {
          try {
            // Bounded by the same limit as the raw body: a few KB of gzip
            // can inflate to gigabytes, and zlib would allocate all of it.
            body = await gunzipAsync(body, {
              maxOutputLength: Host.maxRequestBytes,
            });
          } catch (e: any) {
            if (e?.code === "ERR_BUFFER_TOO_LARGE") {
              return this.rejectTooLarge(res);
            }
            // A body announced as gzip, without the magic number, carries on
            // as it is. One that has the magic number but will not inflate
            // can never be read, so say so rather than leave it unanswered.
            if (body[0] == 0x1f && body[1] == 0x8b) {
              return this.rejectBadBody(res);
            }
          }
        }

        // TODO
        // Fix this makesurenot buffer mess I think it is the sending client

        //const bodyString = body.toString();
        let bodyString: any;
        try {
          bodyString = await this.makeSureNotBuffer(body);
        } catch (e: any) {
          // Inflating or parsing a wrapped body failed: answer, never throw
          // out of the async handler (unhandled rejection, request left open)
          if (e?.code === "ERR_BUFFER_TOO_LARGE") {
            return this.rejectTooLarge(res);
          }
          return this.rejectBadBody(res);
        }

        // could make this nicer
        let bundles: any[]; // = [];

        // TODO we could have the double buffer problem here?
        // unless this has been solved
        if (headers["X-Bundle"]) {
          bundles = bodyString.split(":$ALB:");

          res.cork(() => {
            res.writeStatus("200");
            res.writeHeader("Content-Type", "application/json");
            res.end("{}");
          });
          res.writable = false;
        } else {
          bundles = [bodyString];
        }
        for (let i = bundles.length; i--;) {
          // An empty single body still needs an answer (rejected by the
          // parser); empty bundle parts were already answered above
          if (bundles[i] || !headers["X-Bundle"]) {
            // All posted data should be JSON
            // Convert data for potential encryption
            Endpoints.postConvertor(
              this,
              bundles[i],
              (headers["x-activeledger-encrypt"] as unknown as boolean) || false,
              ipFrom
            )
              .then((body) => {
                // Post Converted, Continue processing
                this.processEndpoints(
                  {
                    headers,
                    method,
                    url,
                    connection: {
                      remoteAddress: ipFrom,
                    },
                  },
                  res,
                  body.body,
                  body.from
                );
              })
              .catch((error) => {
                // Failed to convery respond;
                ActiveLogger.error(error, "Server POST Parser 500");
                this.writeResponse(
                  res,
                  error?.statusCode || 500,
                  JSON.stringify(error?.content || { error: 1 }),
                  headers["Accept-Encoding"] as string
                );
              })
              .finally(() => {
                // reuse if not closed
                // dBuf = [];
                // headersEnded = 0;
                // method = path = httpVersion = "";
                // (socket as any).bundled = false;
              });
          }
        }
        //}
      } else {
        if (method === "OPTIONS") {
          await this.writeResponse(res, 200, "{}", "", true);
        } else {
          // Simple get, Continue Processing
          // should be safe to await here to capture undefined and promises to clear below
          // TODO actually make this flow better as when undefined its an internal then
          // process which *could* still be running. Although even if it is resetting below
          // should still be safe.
          try {
            await this.processEndpoints(
              {
                headers,
                method,
                url,
                connection: {
                  remoteAddress: ipFrom,
                },
              },
              res
            );
          } catch (error) {
            ActiveLogger.error(error, "GET request failed, sent 500 response");
            await this.writeResponse(res, 500, JSON.stringify("Something has gone wrong"), "");
          }
        }

        // // reuse if not closed
        // dBuf = [];
        // headersEnded = 0;
        // method = path = httpVersion = "";
      }
    });

    // How many threads (Cache so we can check on ready)
    const physicalCores = PhysicalCores.count();
    const cpuTotal = workerCount(
      ActiveOptions.get<string | number>("cpus", 0),
      physicalCores,
      DEFAULT_WORKER_COUNT(physicalCores)
    );

    // Setup Processors
    const latestSetupMsg = this.getLatestSetup();
    for (let i = 0; i < cpuTotal; i++) {
      // Add process into array
      const processor = this.createProcessor(cpuTotal);
      // Add to list
      this.processors.push(processor);
      // Setup
      processor.send(latestSetupMsg);
    }

    // Create temporary ready to swap out (So it is already set up)
    this.standbyProcess = this.createProcessor(cpuTotal);
    this.standbyProcess.send(latestSetupMsg);

    // Setup Iterator
    this.processorIterator = this.processors[Symbol.iterator]();

    // Start queue failsafe
    this.timerQueue();
  }

  /**
   * The largest request body, compressed or inflated, this node accepts:
   * `security.maxRequestBytes`, 16MB by default. Generous for contract
   * deploys, which are the largest legitimate transactions.
   */
  private static get maxRequestBytes(): number {
    const limit = Number(
      ActiveOptions.get<any>("security", {})?.maxRequestBytes ?? 16 * 1024 * 1024
    );
    return Number.isFinite(limit) && limit > 0 ? limit : 16 * 1024 * 1024;
  }

  /** Answers 413 and closes, for a request over maxRequestBytes. */
  private rejectTooLarge(res: HttpResponse): void {
    if (!res.writable) return;
    res.writable = false;
    res.cork(() => {
      res.writeStatus("413 Payload Too Large");
      res.writeHeader("Content-Type", "application/json");
      res.writeHeader("Connection", "close");
      res.end(JSON.stringify({ error: "Request too large" }), true);
    });
  }

  private rejectBadBody(res: HttpResponse): void {
    if (!res.writable) return;
    res.writable = false;
    res.cork(() => {
      res.writeStatus("400 Bad Request");
      res.writeHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Request body could not be read" }));
    });
  }

  private readBuffer(res: HttpResponse, maxBytes = Infinity): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let received = 0;
      let refused = false;

      res.onData((ab, isLast) => {
        if (refused) {
          return;
        }
        if (res.aborted) {
          reject(new Error("Request aborted"));
          return;
        }

        received += ab.byteLength;
        if (received > maxBytes) {
          // Stop buffering at once rather than after the whole body has
          // been held in memory.
          refused = true;
          chunks.length = 0;
          this.rejectTooLarge(res);
          reject(new Error("Request too large"));
          return;
        }

        // CRITICAL: Copy the data synchronously now, every return of onData neuters the ArrayBuffer
        if (ab.byteLength > 0) {
          const buffer = Buffer.allocUnsafe(ab.byteLength);
          buffer.set(new Uint8Array(ab));
          chunks.push(buffer);
        }

        if (isLast) {
          resolve(
            chunks.length === 0
              ? Buffer.alloc(0)
              : chunks.length === 1
              ? chunks[0]
              : Buffer.concat(chunks)
          );
        }
      });
    });
  }
  private async makeSureNotBuffer(obj: unknown): Promise<unknown>;
  private async makeSureNotBuffer(obj: {
    type: string;
    data: number[];
  }): Promise<unknown> {
    if (obj.type === "Buffer" && Array.isArray(obj.data) && obj.data.length) {
      // This shouldn't be like that
      // Question is why and where this happens. This solution comes across in research
      // as a global coverage as so far "$i undefined" has has a Buffer with $i instead!
      // Appears to be compressed then turned into a buffer string that gets parsed
      // so probably writer converting but It isn't everytime?
      //ActiveLogger.error(tmp, "Buffer Found");
      if (obj.data[0] == 0x1f && obj.data[1] == 0x8b) {
        return (await gunzipAsync(Buffer.from(obj.data), { maxOutputLength: Host.maxRequestBytes })).toString();
      }
      return Buffer.from(obj.data).toString();
    }

    if (Buffer.isBuffer(obj)) {
      if (obj[0] == 0x1f && obj[1] == 0x8b) {
        return (await gunzipAsync(obj, { maxOutputLength: Host.maxRequestBytes })).toString();
      }
      const tmp = obj.toString();

      if (tmp.startsWith('{"type":"Buffer"')) {
        const asBufferObj = JSON.parse(tmp);

        // Anything but a list of bytes is a body of its own
        if (!Array.isArray(asBufferObj.data)) return tmp;

        if (asBufferObj.data[0] == 0x1f && asBufferObj.data[1] == 0x8b) {
          return (
            await gunzipAsync(Buffer.from(asBufferObj.data), { maxOutputLength: Host.maxRequestBytes })
          ).toString();
        }
        return Buffer.from(asBufferObj.data).toString();
      }
      return obj.toString();
    }

    // It should be normal just return!
    return obj;
  }

  /**
   * What a worker is told of the network: its right neighbour, and which nodes
   * are in the neighbourhood (one removed by a reload stays, with graceStop set)
   */
  private networkForWorker(): Pick<setup["data"], "reference" | "right" | "neighbourhood"> {
    const neighbourhood: setup["data"]["neighbourhood"] = {};
    for (const [reference, { graceStop }] of Object.entries(this.neighbourhood.get())) {
      neighbourhood[reference] = { graceStop };
    }
    return { reference: Home.reference, right: Home.right.forWorker(), neighbourhood };
  }

  /**
   * The namespaces whose contracts may use native libraries. Worked out as the
   * first worker is set up, with the config complete (the ledger's settings
   * included), and the same for every worker this host ever makes: one that
   * starts after a reload decides as those that were running.
   */
  private native?: string[];

  /**
   * Retuns latest setup for a subprocess
   *
   * @private
   * @returns {setup}
   */
  private getLatestSetup(): setup {
    return {
      type: "setup",
      data: {
        self: Home.host,
        ...this.networkForWorker(),
        pubPem: Home.publicPem,
        privPem: Home.identity.pem,
        db: ActiveOptions.get<any>("db", {}),
        __base: ActiveOptions.get("__base", __dirname),
        native: (this.native ??= ActiveProtocol.namespacesWithNative(ActiveOptions.get<any>("security", {}))),
      },
    };
  }

  /**
   * Creator a processor thread (by process)
   *
   * @private
   * @returns {ChildProcess}
   */
  /**
   * How messages between the host and its workers are encoded. JSON is the
   * default. "advanced" is cheaper to encode and decode, but it keeps what JSON
   * drops (a key set to undefined, a Date as a Date) so it is a switch to try,
   * not yet the default.
   *
   * @private
   * @static
   */
  private static ipcSerialization(): "json" | "advanced" {
    return ActiveOptions.get<string>("ipcSerialization", "json") === "advanced"
      ? "advanced"
      : "json";
  }

  /**
   * Peers' broadcasts reach a worker in runs: several nodes' votes for one
   * transaction arrive in the same event loop turn, and each was its own IPC
   * message (a write, a frame, a parse). Consecutive broadcasts for one worker
   * are held to the end of the turn and sent as one `batch` message, which
   * the worker unpacks in order.
   *
   * The order the worker sees is unchanged: any other message to the same
   * worker sends what is waiting first. Experimental: off unless `ipcBatching: true` is set.
   *
   * @private
   * @param {ChildProcess} child
   */
  private batchBroadcasts(child: ChildProcess): void {
    if (ActiveOptions.get<boolean>("ipcBatching", false) !== true) return;
    const rawSend = child.send.bind(child) as (...a: any[]) => boolean;
    let queued: any[] = [];
    let scheduled = false;

    const flush = (): boolean => {
      scheduled = false;
      if (!queued.length) return true;
      const out = queued;
      queued = [];
      try {
        return out.length === 1
          ? rawSend(out[0])
          : rawSend({ type: "batch", data: { messages: out } });
      } catch (error) {
        // A worker that is going away: the same as a send to one that is gone
        ActiveLogger.warn(error, "Worker message not sent");
        return false;
      }
    };

    (child as any).send = (message: any, ...rest: any[]): boolean => {
      if (message && message.type === "broadcast" && !rest.length) {
        queued.push(message);
        if (!scheduled) {
          scheduled = true;
          setImmediate(flush);
        }
        return true;
      }
      flush();
      return rawSend(message, ...rest);
    };
  }

  private createProcessor(cpuTotal?: number): ChildProcess {
    // Create Process
    const pFork = fork(`${__dirname}/process.js`, [], {
      cwd: process.cwd(),
      // V8 flags (worker_semi_space) belong to workers only
      execArgv: workerExecArgv(),
      stdio: "inherit",
      // "advanced" sends messages by V8's binary structured clone instead of
      // JSON text (opt-in, see ipcSerialization in the configuration guide)
      serialization: Host.ipcSerialization(),
    }) as StoppableChildProcess;

    // Set useful default
    pFork.stop = false;

    // A message the binary encoding cannot carry goes as JSON would have sent it
    if (Host.ipcSerialization() === "advanced") withJsonFallback(pFork);

    // Runs of peer broadcasts for this worker travel as one message
    this.batchBroadcasts(pFork);

    // Prevent multiple runs, Could overwrite method instead
    let unloadHandled = false;

    // Answer the transactions this processor was given and has not finished.
    // Other nodes most likely have the same conclusion
    const answerPending = () => {
      for (const key of Object.keys(this.processPending)) {
        const pending = this.processPending[key];
        if (pending?.pid !== pFork.pid || pending.finished || pending.voteOnly) continue;
        const nodes = pending.entry.$nodes || {};
        pending.entry.$nodes = {
          ...nodes,
          [this.reference]: {
            ...(nodes[this.reference] || { vote: false, commit: false }),
            error: "(Contract Thread Error) Unknown - Try Again",
          },
        };
        pending.resolve({
          status: 200,
          data: pending.entry,
        });
      }
    };

    // Reusable restart process from error with current scope
    const unloadProcessorSafely = (...error: any[]) => {
      if (unloadHandled || !this.listenSocket) {
        //ActiveLogger.fatal(error, "Processor Crashed - Already Shutting Down");
      } else {
        pFork.stop = unloadHandled = true;
        ActiveLogger.fatal(error, "Processor Crashed");

        // Push standby process
        this.processors.push(this.standbyProcess);

        // We should now create a new standby processor
        const standby = this.createProcessor();
        this.standbyProcess = standby;

        // Each new process gets its set-up, even if it has stopped being the standby by then
        setTimeout(() => {
          standby.send(this.getLatestSetup(), (e) => {
            if (e) {
              ActiveLogger.fatal(e as any, "Issue with new Standby Process");
              // Send it again?
            }
          });
        }, 1000);

        ActiveLogger.fatal(
          pFork,
          "Will Gracefully Shutdown in " + GRACEFUL_PROC_SHUTDOWN
        );
        // Wait for current tansactions to finish (Destroy can take up to 5 minutes)
        setTimeout(() => {
          // Look for any transactions which are in this processor
          ActiveLogger.fatal(pFork, "Starting Graceful Shutdown");
          answerPending();

          // Instruct child to terminate. (Clears memory)
          // Even though we should be clear timeout to act as a buffer and
          // push to the end of the event loop
          ActiveLogger.fatal(pFork, "Will Kill in " + KILL_PROC_SHUTDOWN);
          setTimeout(() => {
            ActiveLogger.fatal(pFork, "Sending Kill Signal");
            //Find the bad process
            for (let i = this.processors.length; i--;) {
              if (this.processors[i].pid === pFork.pid) {
                this.processors.splice(i, 1);
                break;
              }
            }
            // const pos = this.processors.findIndex((processor) => {
            //   return processor.pid === pFork.pid;
            // });

            // // Remove from processors list and create new
            // if (pos !== -1) {
            //   this.processors.splice(pos, 1, this.standbyProcess);
            // }
            pFork.kill();
          }, KILL_PROC_SHUTDOWN);
          // Contracts which extend timeout will still be at risk hence the above
        }, GRACEFUL_PROC_SHUTDOWN);
      }
    };

    // Listen for message to respond to waiting http
    const onMessage = (m: any) => {
      // Cache Pending Reference
      const pending = this.processPending[m.data.umid];

      // Process may have been cleared by unhandleded process crashing
      if (pending) {
        // Check data for self to update
        // if its early to spread the transaction we don't know its value yet? (will default to false)
        if (m.data.nodes && !m.data.early) {
          pending.entry.$nodes = {
            ...pending.entry.$nodes,
            ...m.data.nodes,
          };
        }

        // Check for revisions if they have been added
        if (m.data.revs && !pending.entry.$revs) {
          pending.entry.$revs = {
            $i: m.data.revs.$i || {},
            $o: m.data.revs.$o || {},
          };
        }
      }

      // Switch on type of messages from processors
      switch (m.type) {
        case "failed":
          if (!pending) return; // Fail safe, May happen when process being closed
          this.txCounters.note("failed");
          // So if we send as resolve it should still work (Will it keep our error?)
          pending.resolve({
            status: 200,
            data: m.data.entry
              ? { ...pending.entry, ...m.data.entry }
              : pending.entry,
          });

          this.spiFromOwnFailure(pending.entry);

          // Keep it for hybrids when a supernode voted yes (build 40300)
          recordFailed(
            this.dbEventConnection,
            this.dbConnection,
            pending.entry,
            ActiveOptions.get<number>("build", 0)
          );

          break;
        case "answered":
          pending?.resolve({ status: 200, data: { ...pending.entry } }, true);
          break;
        case "commited":
          // The worker sends the broadcast of its own commit in this message
          // when it can, rather than as a message of its own. First, as before.
          if (m.data.broadcast) {
            this.broadcast(m.data.umid, false);
          }
          if (!pending) return; // Fail safe, May happen when process being closed
          this.noteStored(pending.entry.$umid, pending.entry.$tx?.$expire);
          // Only a commit of its own: "commited" is also how a no is reported
          const own = pending.entry.$nodes?.[this.reference];
          // Once, by the first result: a commit of its own, or an error
          if (!pending.counted && (own?.error || own?.commit === true)) {
            pending.counted = own.error ? "refused" : "committed";
            this.txCounters.note(pending.counted);
            if (own.error) {
              this.txCounters.noteReason((pending.reason = m.data.reason));
              this.live.refused(m.data.umid, m.data.code);
            }
          }
          if (own?.commit === true && !own.error) this.noteCommitted(pending.entry);
          // Under its first id too, on every node that commits it
          if (pending.entry.$replaces && this.firstIdHolds(pending.entry)) {
            this.rememberResent(pending.entry.$replaces, pending.entry.$umid, pending.entry.$tx?.$expire, true);
          }
          // A node that voted no on a position error still reports "commited"
          // here (Process.failed), with its error on its own entry
          this.spiFromOwnFailure(pending.entry);
          // Process response back into entry for previous neighbours to know the results
          pending.resolve({
            status: 200,
            data: { ...pending.entry, ...m.data.entry },
          });
          // The client has its answer (resolve above), so this costs it
          // nothing. A node that was behind can adopt the network's state
          // through an ordinary commit without SPI ever running - correct,
          // and wanted - but it then holds one umid and none of the history
          // behind it. Check for that gap here rather than only on the SPI
          // path, which this case never touches.
          Endpoints.repairHistoryAfterCommit(
            this,
            pending.entry.$umid,
            // The worker reports which streams this commit updated, so the
            // repair need not read the umid document back to find out. Only
            // when it said so: a reply without streams is unknown, not
            // "none" (a node that is behind replies that way too, and it is
            // the one that needs the repair).
            reportedUpdatedStreams(pending.entry.$nodes?.[this.reference])
          );
          break;
        case "broadcast":
          this.broadcast(m.data.umid, m.data.early);
          break;
        case "refused":
          this.tellRefused(m.data.umid, m.data.record);
          break;
        case "reload":
          this.reload();
          break;
        case "ready":
          pFork.ready = true;
          // Check that we should be counting
          if (cpuTotal) {
            // Increase Ready Counter
            this.cpuReady++;
            // If not listening and have enough cpu returns (Covers crashes)
            if (!this.listeing && this.cpuReady >= cpuTotal) {
              // Listen to the Neighbourhood
              this.listeing = true;
              this.api.listen(
                ActiveInterfaces.getBindingDetails("port") as unknown as number,
                (token: us_listen_socket) => {
                  this.listenSocket = token;
                  ActiveLogger.info(
                    "Activeledger listening on port " +
                    ActiveInterfaces.getBindingDetails("port")
                  );
                  Host.onListening?.();
                  this.startCatchup();
                  this.watchNodes();
                }
              );
              Maintain.healthTimer(true);
            }
          }
          break;
        case "unhandledrejection":
          if (pending) {
            pending.resolve({
              status: 200,
              data: { ...pending.entry, ...m.data.entry },
            });

            // setTimeout(() => {
            //   // Remove Locks
            //   this.release(pending);
            // }, 500);
          }
          if (!m.data.recoverable) {
            // End process and create new subprocess
            unloadProcessorSafely(
              "unhandledrejection - Already Handled, Tidying up processes"
            );
          }
          break;
        case "contractData":
        case "contractLatestVersion":
          // Let other processes know of new version
          this.processors.forEach((processor) => {
            processor.send(m);
          });
          // No need to send to standby it hasn't processed the transaction
          break;
        case "unattributedRejection":
          // Logged by the worker; counted here for the node's status
          this.unattributedRejections++;
          break;
        case "memory":
          // End process and create new subprocess
          unloadProcessorSafely(
            `High Memory Load (${m.data.rss / 1024 / 1024}mb)`
          );
          break;
        default:
          ActiveLogger.fatal(m, "Unknown IPC Call");
          break;
      }
    };
    pFork.on("message", (m: any) => {
      try {
        onMessage(m);
      } catch (error) {
        ActiveLogger.error(error, `Processor message not handled : ${m?.type}`);
      }
    });

    // Recreate a new subprocessor
    pFork.on("error", unloadProcessorSafely);

    // One that ended is replaced too, unless this node is stopping (a moment
    // later, as a stop signal reaches both at about the same time)
    pFork.on("exit", (code, signal) => {
      setTimeout(() => {
        if (this.shuttingDown) return;
        if (pFork === this.standbyProcess) {
          ActiveLogger.fatal({ code, signal }, "Standby Processor Ended");
          this.standbyProcess = this.createProcessor();
          this.standbyProcess.send(this.getLatestSetup());
          return;
        }
        unloadProcessorSafely({ code, signal }, "Processor Ended");
        answerPending();
      }, PROCESSOR_EXIT_WAIT);
    });

    return pFork;
  }

  private listeing = false;

  /**
   * Reload the configuration
   *
   * @private
   */
  private reload() {
    // Reload Neighbourhood
    ActiveOptions.extendConfig()
      .then((config: any) => {
        ActiveLogger.info(
          `Configuration reloaded (network ${ActiveOptions.get<string>("network", "")}, hybrid minVersion ${ActiveOptions.get<any>("hybrid", {})?.minVersion})`
        );
        // The file alone does not have these settings
        if (config && ActiveOptions.get<string>("network", "")) Host.onConfigReload?.();
        if (config.neighbourhood) {
          ActiveLogger.debug(config.neighbourhood, "Reset Request");

          // Reference would have changed
          Home.reference = this.reference = ActiveCrypto.Hash.getHash(
            this.host + this.port + ActiveOptions.get<string>("network", ""),
            "sha1"
          );

          // Prepare self for reset
          Home.left = new Neighbour(this.host, this.port);
          Home.right = new Neighbour(this.host, this.port);

          // Reset Network
          this.neighbourhood.reset(config.neighbourhood);

          // Rebuild Network Territory Map
          this.terriBuildMap();

          // The new neighbours start as not home: find them again
          this.nodesHome?.restart();
          Maintain.restart();
        }

        // Now to make sure all other processors reload
        const reloadMsg = {
          type: "reload",
          data: this.networkForWorker(),
        };
        this.processors.forEach((processor) => {
          processor.send(reloadMsg);
        });
        this.standbyProcess.send(reloadMsg);
      })
      .catch((e: any) => {
        ActiveLogger.info(e, "Failed to reload Neighbourhood");
      });
  }

  /**
   * A transaction ended here with an error. Kept on its record for as long as
   * that is held, so that when another node is heard to have committed it, now
   * or later, that is logged with the reason (reportUnsaved). A transaction the
   * whole network refused leaves nothing. Never throws: the caller is answering.
   *
   * @private
   * @param {string} umid
   * @param {unknown} error This node's reason
   * @param {*} [nodes] The votes in its answer
   */
  private noteUnsaved(umid: string, error: unknown, nodes?: any): void {
    try {
      const held = this.processPending[umid];
      // The first result stands, and one this node holds already is not missing
      if (!held || held.unsaved || held.counted === "committed" || error === `Transaction Exists : ${umid}`) return;
      hearPeers(held, held.entry?.$nodes, this.reference);
      hearPeers(held, nodes, this.reference);
      hearSent(held, held.sentNodes, this.reference);
      held.unsaved = unsavedRecord(String((error as Error)?.message ?? error), held.entry, held.heard);
      // Now, and not when the others are heard: its locks are let go of after
      // this or just before it, and the one that waits for them starts later
      held.unsaved.origin =
        held.entry?.$origin === this.reference && !held.entry.$$labelOrKey?.some((s) => this.queuedStreams.has(s));
      Host.prototype.reportUnsaved.call(this, umid);
    } catch (problem) {
      ActiveLogger.error(problem as any, `${umid}: could not record why it is not saved here`);
    }
  }

  /**
   * Logs and counts, once, a transaction that ended unsaved here and that
   * another node reported it committed. This node's own store is asked first,
   * except where the failure settles that nothing was written and the save was
   * known by then: later on, a repair can have stored it. Never throws.
   *
   * @private
   * @param {string} umid
   * @param {*} [nodes] What another node has just said of it
   */
  private reportUnsaved(umid: string, nodes?: any): void {
    const failed = (problem: unknown) =>
      ActiveLogger.error(problem as any, `${umid}: could not record that it is not saved here`);
    try {
      const held = this.processPending[umid];
      hearPeers(held, nodes, this.reference);
      const { unsaved, heard } = held;
      if (unsaved && !unsaved.behind && saysBehind(held.reason, !!unsaved.origin, heard, () => this.neighbourhood.count() - 1)) {
        unsaved.behind = true;
        this.txCounters.noteBehind();
      }
      if (!unsaved || unsaved.done || !heard?.saved.size) return;
      unsaved.done = true;
      const report = () => {
        const count = this.neighbourhood.count();
        const percent = unsaved.unanimous ? 100 : ActiveOptions.get<any>("consensus", {})?.reached;
        ActiveLogger.warn(unsavedLine(umid, unsaved, heard, Endpoints.votesNeeded(count, percent), count));
        this.txCounters.note("missed");
      };
      if (unsaved.certain && unsaved.before) return report();
      (async () => {
        // A contract's reconcile may be saving it
        if (unsaved.ring) await new Promise<void>((resolve) => setTimeout(resolve, UNSAVED_RING_WAIT_MS).unref?.());
        const stored = await Host.isStored(this.dbConnection, umid).catch((): undefined => undefined);
        if (stored === false) report();
        else if (stored === undefined) {
          ActiveLogger.warn(`${umid}: committed by other nodes, could not read whether this node saved it. ${unsavedReason(unsaved)}`);
        }
      })().catch(failed);
    } catch (problem) {
      failed(problem);
    }
  }

  /**
   * Let go of everything about a finished transaction except this node's
   * answer (see voteonly.ts). Safe to call more than once.
   *
   * @private
   * @param {string} umid
   */
  private keepVoteOnly(umid: string): void {
    const pending = this.processPending[umid];
    if (pending && !pending.voteOnly) {
      this.processPending[umid] = voteOnlyRecord(
        umid,
        pending.entry,
        this.reference,
        pending.pid
      );
      this.processPending[umid].token = pending.token;
      this.processPending[umid].counted = pending.counted;
      this.processPending[umid].reason = pending.reason;
      this.processPending[umid].heard = pending.heard;
      this.processPending[umid].unsaved = pending.unsaved;
    }
  }

  /**
   * Attempt to clear memory for GV
   *
   * @private
   * @param {*} umid
   */
  private destroy(umid: string, skipTimeout = false): void {
    // Make sure it hasn't ben removed already
    if (this.processPending[umid]) {
      // Set to shutdown so broadcast can stop
      this.processPending[umid].shutdown = true;

      // Pass destory message to processor
      this.findProcessor(this.processPending[umid].pid)?.send({
        type: "destory",
        data: {
          umid,
          skipTimeout,
        },
      });

      if (!skipTimeout) {
        // Keep in memory to manage inbound broadcasts, but only this node's
        // answer: a late peer needs nothing else
        this.keepVoteOnly(umid);
        setTimeout(() => {
          delete this.processPending[umid];
        }, releaseTailMs());
      }
    }
  }

  /**
   * Broadcast Transaction to the network
   *
   * @private
   * @param {string} umid
   */
  private broadcast(
    umid: string,
    early = false,
    noreply = false,
    only?: string[]
  ): void {
    // Prevent duplicate broadcast loops
    if (this.processPending[umid] && this.processPending[umid].broadcasting) {
      return;
    }

    // Final check object exists
    if (
      this.processPending[umid]?.entry &&
      this.processPending[umid].entry.$broadcast &&
      this.processPending[umid].entry.$nodes &&
      //this.processPending[umid].entry.$nodes[this.reference] && // early wont have this now
      (early ||
        (this.processPending[umid].entry.$nodes[this.reference] &&
          "vote" in this.processPending[umid].entry.$nodes[this.reference])) // only return if there is a vote or early
      //(!noreply && !this.processPending[umid].finished) // Only send if not finished, if finished we have no real interest
    ) {
      // A reply to one node does not take the in-flight flag (see below)
      if (!only) {
        this.processPending[umid].broadcasting = true;
      }
      ActiveLogger.debug(`Broadcasting TX ($$NR ${noreply}) : ` + umid);

      // Get all the neighbour nodes
      let neighbourhood = this.neighbourhood.get();
      let nodes = this.neighbourhood.keys();
      let promises: any[] = [];

      // Skip sending if leader
      // TODO detect leader!
      //this.processPending[umid].entry.$nodes

      // We only want to send our value, and only once it's resolved - an
      // unresolved early placeholder must never be sent as if it were a
      // real vote, regardless of why broadcast() was called (early flag
      // here only affects $$noreply, not whether our own data is ready).
      // Note: when early=true the outer if above allows entry even when
      // $nodes[this.reference] doesn't exist yet (see the commented-out
      // check above), so this must not assume it's set.
      const selfEntry = this.processPending[umid].entry.$nodes[this.reference];
      const data = selfEntry && !selfEntry.early
        ? Object.assign(this.processPending[umid].entry, {
            $nodes: {
              [this.reference]: selfEntry,
            },
          })
        : Object.assign(this.processPending[umid].entry, {
          $nodes: {},
        });

      // We need a proper copy to modify that way we still keep the original in memory for the tx
      // const data = ActiveClone.clone(this.processPending[umid].entry);
      // if (!early) {
      //   data.$nodes = {
      //     [this.reference]:
      //       this.processPending[umid].entry.$nodes[this.reference],
      //   };
      // } else {
      //   data.$nodes = {};
      // }

      // Experienced a blank target from above assign, Double check to prevent bad loop
      if (data) {
        data.$$noreply = noreply;
        if (early) {
          // If early we don't need a response
          data.$$noreply = true;
        }
        // Only this node answers the client early. A neighbour on an earlier
        // release that is told of it stops counting votes once it has voted
        const outgoing = data.$instant ? { ...data, $instant: false } : data;
        // Every peer gets the same data, so serialise it once (on the first
        // peer that takes the P2P path; HTTP peers never ask) and share the
        // buffer rather than encoding it per peer.
        //
        // A reply to the one node that just sent us this transaction goes
        // out as the vote alone: that node holds the transaction, and for one
        // it holds a peer's frame is only read for its $nodes, so the
        // $tx / $revs / $sigs it would carry again are about 70% of the
        // bytes. Only on the P2P path and only when asked for (the HTTP and
        // secured paths send `data` as before).
        const slim =
          only &&
          data.$$noreply &&
          ActiveOptions.get<boolean>("p2pSlimReplies", true) !== false
            ? {
                $umid: data.$umid,
                $broadcast: data.$broadcast,
                $nodes: data.$nodes,
                $$noreply: data.$$noreply,
              }
            : undefined;
        let serialised: Promise<Buffer> | undefined;
        const serialiseOnce = () =>
          serialised || (serialised = Neighbour.serialiseParams(slim ?? outgoing));

        // What this node's own response looks like now, to tell later whether a
        // neighbour already has it
        const ourSignature =
          selfEntry && !selfEntry.early && Host.quietReplies()
            ? nodeSignature(selfEntry)
            : undefined;

        // Loop them all and broadcast the transaction
        for (let i = nodes.length; i--;) {
          let node = neighbourhood[nodes[i]];
          // TODO the entry.$nodes check only valid for leader? It can probably be reduced for non leaders

          // Make sure they're home and not us
          if (
            node.isHome &&
            node.reference !==
            this
              .reference /*&& !this.processPending[umid].entry.$nodes[node.reference]*/ &&
            (!only || only.includes(node.reference))
          ) {
            // Need to detect if we have already sent and got response for nodes for performance
            promises.push(
              node.knock("init", outgoing, false, 0, true, serialiseOnce).then((answer: any) => {
                if (ourSignature !== undefined) {
                  const held = this.processPending[umid];
                  if (held) (held.sentVote ||= {})[node.reference] = ourSignature;
                }
                return answer;
              })
            );
          } else if (
            !only &&
            node.reference !== this.reference &&
            this.processPending[umid].entry.$leaderOk === true &&
            this.processPending[umid].entry.$origin === this.reference
          ) {
            // A leader transaction is committed here without waiting for the
            // others, and nothing later asks whether a node got it. A node
            // this one has marked unreachable (a link that stalled under load
            // and is already answering again) would skip it for good and fall
            // behind until its stream is next written. So it is also sent
            // there, once, without waiting: a node that is really down fails
            // the send and nothing else changes.
            const held = this.processPending[umid];
            const sent = (held.leaderExtra ||= new Set<string>());
            if (!sent.has(node.reference)) {
              sent.add(node.reference);
              ActiveLogger.warn(`${umid} leader transaction also sent to ${node.reference}, which is not marked home`);
              node.knock("init", outgoing, false, 0, true, serialiseOnce).catch(() => undefined);
            }
          }
        }

        // Listen for promises
        //
        // A reply to a single requester (only) never set the broadcasting
        // flag, so it must not clear it either: a full broadcast may have
        // started since, and its flag is not ours to drop. Its failure path
        // is unchanged.
        Promise.all(promises)
          .then(() => {
            if (!only) {
              this.processPending[umid].broadcasting = false;
              // Our vote is out: give a neighbour that never answers a nudge
              if (ourSignature !== undefined) this.armResend(umid, 0);
            }
            // As it is bundled we don't get a response. We need to trigger rebroadcast
          })
          .catch(() => {
            if (!only) {
              this.processPending[umid].broadcasting = false;
            }
            // Keep broadcasting until promises fully resolve
            // Could be down nodes (So they can have 5 minute window to get back up)
            // Or connection issues. This doesn't stop commit phase as they will eventually call us.
            setTimeout(() => {
              this.broadcastResolver(umid);
            }, 250);
          });
      }
    }
  }

  /**
   * Whether to leave a reply unsent: p2pQuietReplies is on, the neighbour that
   * asked is known, our current response (vote, or commit data) was already
   * handed to it, and the transaction does not use inter node comms, whose
   * data travels in these responses and is always answered as before.
   */
  private quietReply(
    umid: string,
    recipients: string[] | undefined,
    incoming: ActiveDefinitions.LedgerEntry
  ): boolean {
    if (!Host.quietReplies() || !recipients || recipients.length !== 1) return false;
    const held = this.processPending[umid];
    const own = held?.entry?.$nodes?.[this.reference];
    if (!held || !own || own.early) return false;
    if (Host.usesInterNodeComms(held.entry) || Host.usesInterNodeComms(incoming)) {
      return false;
    }
    return held.sentVote?.[recipients[0]] === nodeSignature(own);
  }

  /** Does any response in this entry carry inter node comms data */
  private static usesInterNodeComms(entry?: ActiveDefinitions.LedgerEntry): boolean {
    const nodes: any = entry?.$nodes;
    if (!nodes) return false;
    for (const reference of Object.keys(nodes)) {
      if (nodes[reference]?.incomms) return true;
    }
    return false;
  }

  /** Has this node heard from the neighbour about the transaction (its vote, held here or already passed to the worker) */
  private heardFrom(held: process, reference: string): boolean {
    const node: any = held.entry?.$nodes?.[reference];
    return (node && node.vote !== undefined) || held.sentNodes?.[reference] !== undefined;
  }

  /**
   * The backup for the fast lane. When a neighbour has not sent its vote a
   * while after ours went out, send ours to it again (it answers with its
   * own), then again after twice the wait, up to five times. In a healthy
   * network every vote arrives within milliseconds and this does nothing.
   */
  private armResend(umid: string, attempt: number): void {
    if (!Host.quietReplies() || attempt > 4) return;
    const held = this.processPending[umid];
    const token = held?.token;
    const timer = setTimeout(() => {
      const now = this.processPending[umid];
      if (!now || now.finished || now.token !== token) return;
      const hood = this.neighbourhood.get();
      const silent = this.neighbourhood
        .keys()
        .filter((ref: string) => hood[ref].isHome && ref !== this.reference && !this.heardFrom(now, ref));
      if (!silent.length) return;
      // Whatever we thought they had, they have not answered it
      for (const ref of silent) if (now.sentVote) delete now.sentVote[ref];
      this.broadcast(umid, false, false, silent);
      this.armResend(umid, attempt + 1);
    }, Host.resendMs() * 2 ** attempt);
    timer.unref?.();
  }

  /**
   * The P2P connection to a neighbour closed: ask it whether it is still up. Not
   * this node itself, nor a neighbour object that a reload made and did not keep.
   */
  private peerClosed(neighbour: Neighbour): void {
    const { reference } = neighbour;
    if (reference === this.reference || this.neighbourhood.get(reference) !== neighbour) return;
    neighbour.checkStillHome();
  }

  /**
   * A neighbour has just become home (first found, or back after being down).
   * A broadcast only goes to neighbours already counted as home, so a
   * transaction that was voted on while this one was up but not yet noticed
   * never reached it, and nothing else would send it (the resend timer only
   * chases neighbours that were home and went quiet). Send it every
   * transaction still in flight.
   *
   * Finished transactions are not sent: that neighbour catches up on them the
   * way a node that was down does (SPI, restore).
   */
  private peerHome(reference: string): void {
    if (reference === this.reference) return;
    for (const umid of Object.keys(this.processPending)) {
      const held = this.processPending[umid];
      if (!held || held.finished) continue;
      // Whatever we thought it had, it has not got it
      if (held.sentVote) delete held.sentVote[reference];
      this.replayTo(umid, reference, 0);
    }
  }

  /**
   * Sends one in-flight transaction to one neighbour. A full broadcast that is
   * still going out skipped this neighbour (it was not home when that one
   * began), so wait for it to finish rather than be dropped by its flag.
   */
  private replayTo(umid: string, reference: string, attempt: number): void {
    const held = this.processPending[umid];
    if (!held || held.finished) return;
    if (held.broadcasting) {
      if (attempt < 20) {
        const timer = setTimeout(() => this.replayTo(umid, reference, attempt + 1), 50);
        timer.unref?.();
      }
      return;
    }
    // Only a neighbour that is still home; broadcast() sends nothing before
    // this node has voted, and sends to everyone once it has
    if (!this.neighbourhood.get(reference)?.isHome) return;
    this.broadcast(umid, false, false, [reference]);
  }

  /** A neighbour accepted frames it could not write: nothing sent to it recently counts as delivered */
  private peerDropped(reference: string): void {
    for (const umid of Object.keys(this.processPending)) {
      const held = this.processPending[umid];
      if (held.sentVote) delete held.sentVote[reference];
    }
  }

  /**
   * Resolves broadcasted results
   *
   * @private
   * @param {string} umid
   */
  private broadcastResolver(umid: string): void {
    // Check access to the protocol
    if (this.processPending[umid] && this.processPending[umid].entry) {
      // Recast as connection errors found.
      ActiveLogger.warn("Rebroadcasting : " + umid);
      this.broadcast(umid);
    } else {
      // No longer in memory. Create a new error document outside protocol
      // We could have comitted but no idea we may have needed a rebroadcast back.
      const doc = {
        _id: `${umid}:${Date.now()}`,
        code: 1610,
        processed: false,
        umid: umid,
        // simulate tx for restore
        transaction: {
          $broadcast: true,
          $tx: {},
          $revs: {},
        },
        reason: "Failed to rebroadcast while in memory",
      };

      // Nothing waits for it. The id is made here, so a retry is the same document
      confirmWrite(() => this.dbErrorConnection.post(doc, WRITE_TIMEOUT_S), { what: `Error document ${doc._id}` }).catch(
        (error: Error) => ActiveLogger.error(`Rebroadcast failure not recorded: ${error.message}`)
      );
    }
  }

  /**
   * TODO: Need to merge with labelOrKey@protocol/process.ts
   *
   * @private
   * @param {*} txIO
   * @param {boolean} [outputs=false]
   * @returns {string[]}
   */
  private labelOrKey(txIO: any): string[] {
    // Shared with the commit's checks (ActiveDefinitions.ioLockKeys), so what
    // is locked here is what they look at: no $sigOnly entry (multisig need
    // not lock the same stream), $stream or the key, the last 64 characters
    return ActiveDefinitions.ioLockKeys(txIO);
  }

  /**
   * Filters Prefix for labelorkey locking
   *
   * @private
   * @param {string} streamId
   * @returns {string}
   */
  private filterPrefix(streamId: string): string {
    // If id length more than 64 trim the start
    if (streamId.length > 64) {
      streamId = streamId.slice(-64);
    }

    // Return just the id
    return streamId;
  }

  /**
   * Trigger a hold of the stream locks that the process wants to own
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} v
   * @param {number} retries
   */
  private hold(v: ActiveDefinitions.LedgerEntry, retries = 0, queuedAt = 0): boolean {
    // Build a list of streams to lock
    // Would be good to cache this
    // let input = Object.keys(v.$tx.$i || {});
    // let output = Object.keys(v.$tx.$o || {});

    // Ask for locks
    // Use set to filter unique then back to array (or in loop)

    // Reuse the list only when it is a list of stream names; otherwise work
    // it out from the transaction
    if (
      !Array.isArray(v.$$labelOrKey) ||
      !v.$$labelOrKey.every((s: unknown) => typeof s === "string")
    ) {
      v.$$labelOrKey = ActiveDefinitions.transactionLockKeys(v.$tx, !!v.$selfsign);
    }
    // That includes a contract data document the transaction declares it
    // writes ($tx.$data, or the document in $o): never named in $i/$o by its
    // id, two writers through one contract would otherwise run side by side
    // and be decided by storage after consensus. A reader takes no lock.
    // Added to a list a peer sent too.
    const dataKey = ActiveDefinitions.contractDataLockKey(v.$tx);
    if (dataKey && !v.$$labelOrKey!.includes(dataKey)) {
      v.$$labelOrKey = [...v.$$labelOrKey!, dataKey];
    }

    // A transaction that has only just arrived waits behind the ones already queued for the same streams. Without
    // that it could take a lock in the instant between one holder letting go and the queue's next scan, and run
    // before an earlier transaction on the stream that is still waiting. A node where that happens runs a later
    // revision of the stream before an earlier one: it votes "position incorrect" on it, falls a revision behind
    // the nodes that kept the order, and has to be repaired by SPI, which under load never catches up.
    const behindQueued = retries === 0 && !v.$nolock && (v.$$labelOrKey || []).some((s) => this.queuedStreams.has(s));
    if (
      // Selfsigning and can lock on output if any
      // don't need to use set for unique
      !behindQueued &&
      Locker.hold(v.$$labelOrKey, v.$umid)
    ) {
      if (this.committedMeanwhile(v)) return true;

      // Get next process from the array
      const robin = this.getRobin();
      // Make sure we have the response object
      if (!this.processPending[v.$umid].entry.$nodes)
        // Make sure it exists
        if (!this.processPending[v.$umid].entry.$nodes) {
          this.processPending[v.$umid].entry.$nodes = {};
        }

      // Setup this node response
      this.processPending[v.$umid].entry.$nodes[Home.reference] = {
        vote: false,
        commit: false,
        early: true
      };

      // Remember who got selected
      this.processPending[v.$umid].pid = robin.pid || 0;
      this.processPending[v.$umid].dispatched = performance.now();

      //setTimeout(() => {
      // Pass transaction to sub processor
      ActiveTiming.mark(v.$umid, "host.dispatch");
      robin.send({
        type: "tx",
        entry: this.processPending[v.$umid].entry,
      });
      // small scaling delay to put to back of stack
      //}, retries * 1);

      return true;
    } else {
      if (v.$nolock) {
        if (v.$broadcast) {
          // Other nodes will hang, posibly just defautl to vote no
          hearPeers(this.processPending[v.$umid], v.$nodes, this.reference);
          this.processPending[v.$umid].entry.$nodes = {
            [this.reference]: {
              vote: false,
              commit: false,
              error: "Busy Locks",
            },
          };
          this.broadcast(v.$umid, false, true);
          // How long does it stay in memory I wonder
          ActiveLogger.warn(
            this.processPending[v.$umid],
            `${v.$umid} busy lock broadcasting that fact`
          );
        }
        this.processPending[v.$umid].reject({
          status: 100,
          error: "Busy Locks",
        });
      } else {
        if (retries === 0) {
          // Push to the end of the queue
          this.queuedAdd(v.$$labelOrKey);
          (v.$revs
            ? this.busyLocksQueue.internal
            : this.busyLocksQueue.external
          ).push({
            running: false,
            entry: v,
            retry: 1,
            queuedAt: Date.now(),
            // Only the entry node goes by the date. One another node sent is under way there
            expires: !v.$revs && v.$origin === this.reference ? Host.expireMs(v.$tx.$expire) : undefined,
          });
        } else {
          // Detect internal transaction read below for more information
          const internal = v.$revs ? true : false;
          // const maxRetries = internal
          //   ? 2
          //   : ActiveOptions.get<number>("queue_retry", 5);

          // We could set this really high as every new transaction (unrelated) will increase
          // the counter. So it will eventually send (unless crashed) no matter how high
          // so possibly a safe timeout should be used.
          // queue_retry, if someone explicitly set it, still means what it
          // always did. Left unset, how long this has waited decides - see
          // QUEUE_MAX_WAIT_MS.
          const configuredRetryCap = ActiveOptions.get<number>("queue_retry", 0);
          const waited = queuedAt ? Date.now() - queuedAt : 0;
          const giveUp = configuredRetryCap
            ? retries > configuredRetryCap
            : waited > QUEUE_MAX_WAIT_MS;
          if (giveUp) {
            // $origin check will mean if this is the entry node and is locked it will
            // still send around the network. Broadcast will fail. So for now if entry is locked
            // defaulting to queue attempt to unlock. Otherwise busy locks could be spammed. Doesn't mean
            // in the future we can enable it. For now if entry node isn't locked then it will continue regardless
            if (/*v.$origin || */ internal) {
              // Internal Request (So need to respond as expected + forward on if not broadcast)
              // Some network conditions wont have this set
              if (!v.$nodes) {
                v.$nodes = {};
              }
              // The broadcast below takes the others' votes out of it
              hearPeers(this.processPending[v.$umid], v.$nodes, this.reference);
              v.$nodes[this.reference] = {
                vote: false,
                commit: false,
                error: "IBL01",
              };
              this.repairAfterGivingUp(v);

              // Internal Busy Locks, Safe to track
              // const doc = {
              //   code: 1100,
              //   processed: false,
              //   umid: v.$umid,
              //   transaction: v,
              //   locker: Locker.getLocks(),
              //   reason: "Internal Busy Locks",
              // };

              // // Return
              // this.dbErrorConnection.post(doc);

              // Not Broadcast & Not Last
              if (!v.$broadcast && Home.right.reference != v.$origin) {
                // Forward on to the next node and compile responses back
                (async () => {
                  const next = await this.askNextInRing(v);
                  this.processPending[v.$umid]?.resolve({
                    status: 200,
                    data: this.ringAnswer(v, next),
                  });
                })();
              } else {
                this.broadcast(v.$umid, false, true);
                // Respond back with our failure
                this.processPending[v.$umid].resolve({
                  status: 200,
                  data: v,
                });
              }
            } else {
              // External Request
              this.processPending[v.$umid].reject({
                status: 100,
                error: "Busy Locks",
              });
            }

            // Not always safe but i/o position incorrect will help
            //this.release(this.processPending[v.$umid]);
            // True so it is "handled" and removed from the queue in a single location
            return true;
          }
        }
      }
      return false;
    }
  }

  /**
   * Gets next processor in the list (Doesn't account for load)
   *
   * @private
   * @returns {ChildProcess}
   */
  private getRobin(): ChildProcess {
    // Get next processes in queue
    let robin = this.processorIterator.next().value;

    // Do we need to reset?
    if (!robin) {
      this.processorIterator = this.processors[Symbol.iterator]();
      return this.getRobin();
    }

    // Has this processor been told to stop
    if (robin.stop) {
      return this.getRobin();
    }

    // One that is still setting up only holds what it is sent, so give the
    // work to one that is ready, when there is one
    if (
      !(robin as StoppableChildProcess).ready &&
      this.processors.some((p) => {
        const worker = p as StoppableChildProcess;
        return worker.ready && !worker.stop;
      })
    ) {
      return this.getRobin();
    }

    return robin;
  }

  /**
   * Committed umids whose $expire has not passed, kept as one set per minute of
   * $expire, so "was this transaction already committed?" (asked for every
   * transaction with an $expire) can be answered without a call to the storage.
   * A whole minute is dropped at once when it has passed. See mayBeStored().
   */
  private storedByMinute = new Map<number, Set<string>>();
  private storedCount = 0;
  /**
   * Minutes of $expire for which memory cannot say "no": a commit whose $expire was
   * too far ahead to hold, or that did not fit. Only a transaction with an $expire
   * in one of these minutes is looked up (the same bytes are the same $expire).
   * Numbers only, never umids.
   */
  private storedUnknown = new Set<number>();
  /** Past STORED_UNKNOWN_MAX minutes: until this time memory cannot say "no" to anything */
  private storedUnknownAllUntil = 0;
  /** After a start memory knows nothing of what was committed before it */
  private storedColdUntil = Date.now() + STORED_WINDOW_MS;
  private storedSwept = 0;
  /** Has the `storedfar:` list been read since this node started? Until it has memory cannot say "no" */
  private storedMarkerLoaded = false;
  private storedMarkerLoading?: Promise<void>;
  private storedMarkerTried = 0;
  /** Minutes already on disk as a `storedfar:` row, so a second commit in one writes nothing */
  private storedMarkerWritten = new Set<number>();

  private static minuteOf(ms: number): number {
    return Math.floor(ms / 60000);
  }

  /**
   * Called for every transaction this node commits (and every umid it adopts). A
   * committed transaction can only be reposted until its $expire (after that it is
   * refused as expired), so the umid is held until then and no longer: memory holds
   * only the live ones, not the history. One too far ahead, or past the cap, is
   * not held; only its minute of $expire is noted, and a `storedfar:` row keeps
   * that over a restart.
   *
   * @param {string} umid
   * @param {unknown} expire The transaction's $expire
   */
  public noteStored(umid: string, expire: unknown): void {
    if (STORED_WINDOW_MS <= 0) return;
    const until = Host.expireMs(expire);
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now) return;
    const minute = Host.minuteOf(until);
    // Swept before the early return below, or a node whose commits are all far-off (or whose count has
    // reached the cap) would never clean up
    if (now - this.storedSwept > 1000) {
      this.storedSwept = now;
      const current = Host.minuteOf(now);
      for (const [m, set] of this.storedByMinute) {
        if (m < current) {
          this.storedCount -= set.size;
          this.storedByMinute.delete(m);
        }
      }
      for (const m of this.storedUnknown) if (m < current) this.storedUnknown.delete(m);
      // A minute that has passed is never written again (only a minute still to come is asked for)
      for (const m of this.storedMarkerWritten) if (m < current) this.storedMarkerWritten.delete(m);
    }
    if (until > now + STORED_WINDOW_MS || this.storedCount >= STORED_MAX) {
      this.markUnknown(minute, until);
      return;
    }
    let set = this.storedByMinute.get(minute);
    if (!set) this.storedByMinute.set(minute, (set = new Set()));
    if (!set.has(umid)) {
      set.add(umid);
      this.storedCount++;
    }
  }

  private markUnknown(minute: number, until: number): void {
    // The row first, whether or not memory has room: it is what a restart reads,
    // and a minute that did not fit must not be forgotten by one
    this.writeStoredMarker(minute);
    if (this.storedUnknown.size >= STORED_UNKNOWN_MAX && !this.storedUnknown.has(minute)) {
      this.storedUnknownAllUntil = Math.max(this.storedUnknownAllUntil, until);
      return;
    }
    this.storedUnknown.add(minute);
  }

  /** One `storedfar:<minute>` row per such minute, so a restart does not forget it */
  private writeStoredMarker(minute: number): void {
    if (this.storedMarkerWritten.has(minute)) return;
    this.storedMarkerWritten.add(minute);
    const row = { _id: `storedfar:${minute}`, minute, until: (minute + 1) * 60000 };
    confirmWrite(() => this.dbEventConnection.post(row, WRITE_TIMEOUT_S), { what: row._id })
      .catch((error: unknown) => {
        this.storedMarkerWritten.delete(minute);
        ActiveLogger.error({ error: (error as Error)?.message ?? error }, "Could not record a far-off $expire commit; a restart would forget it");
      });
  }

  /**
   * Reads the rows once at start. If the storage cannot answer, memory simply says
   * "maybe" to everything (the storage is asked, as before) and tries again later.
   */
  public loadStoredMarker(): Promise<void> {
    if (STORED_WINDOW_MS <= 0 || this.storedMarkerLoaded) return Promise.resolve();
    if (this.storedMarkerLoading) return this.storedMarkerLoading;
    if (Date.now() - this.storedMarkerTried < 5000) return Promise.resolve();
    this.storedMarkerTried = Date.now();
    this.storedMarkerLoading = (async () => {
      try {
        const list = await this.dbEventConnection.allDocs({ startkey: "storedfar:", endkey: "storedfar:x", include_docs: true });
        if (!list || !Array.isArray(list.rows)) throw new Error("no answer");
        const now = Date.now();
        for (const row of list.rows as any[]) {
          const doc = row?.doc ?? row;
          if (!doc?._id) continue;
          if (Number(doc.until) > now) {
            this.storedMarkerWritten.add(Number(doc.minute));
            if (this.storedUnknown.size < STORED_UNKNOWN_MAX) this.storedUnknown.add(Number(doc.minute));
            else this.storedUnknownAllUntil = Math.max(this.storedUnknownAllUntil, Number(doc.until));
          } else await this.dbEventConnection.purge(doc).catch(() => undefined);
        }
        this.storedMarkerLoaded = true;
      } catch (error) {
        ActiveLogger.warn(`Could not read the far-off $expire rows, asking the storage meanwhile: ${(error as Error)?.message ?? error}`);
      } finally {
        this.storedMarkerLoading = undefined;
      }
    })();
    return this.storedMarkerLoading;
  }

  /**
   * Might this transaction already be committed on this node, so that the
   * storage has to be asked? false is a definite "no" and is only given when
   * memory can know: not just after a start, not before the far-off rows have
   * been read, not for an $expire in a minute memory could not hold a commit
   * for, and only for an $expire inside the window (a later one may have been
   * committed before this process started, or so long ago it is no longer held).
   *
   * @param {string} umid
   * @param {number} expire The transaction's $expire in ms
   * @returns {boolean}
   */
  public mayBeStored(umid: string, expire: number): boolean {
    if (STORED_WINDOW_MS <= 0) return true;
    if (!this.storedMarkerLoaded) {
      // Not read yet (the storage can come up after the host): ask the storage, and try again
      void this.loadStoredMarker();
      return true;
    }
    const now = Date.now();
    if (now < this.storedColdUntil || now < this.storedUnknownAllUntil) return true;
    if (!(expire <= now + STORED_WINDOW_MS)) return true;
    const minute = Host.minuteOf(expire);
    if (this.storedUnknown.has(minute)) return true;
    return this.storedByMinute.get(minute)?.has(umid) === true;
  }

  /**
   * Until when a repost of a transaction this node resent must be refused. Zero
   * (the usual state, always, on a network that never resends) means there is
   * nothing to look up and the check costs one comparison. See rememberResent().
   */
  private resentGuardUntil = 0;
  /** Rows being written right now, so a repost in the same instant is still caught. Empty within milliseconds. */
  private resentInFlight = new Map<string, string>();
  /** Ids noted as resent, until when, so each is written once */
  private resentRecordedMap?: Map<string, number>;
  private get resentRecorded(): Map<string, number> {
    return (this.resentRecordedMap ||= new Map<string, number>());
  }
  private resentTimer?: NodeJS.Timeout;
  /** Has the `resent:` list been read since this node started? Until it has, a lookup waits for it. */
  private resentLoaded = false;
  private resentLoading?: Promise<void>;

  /**
   * The entry node resends a transaction under a new umid when it fails on every
   * node and it then repairs its own streams (SPI). The replaced umid is never
   * stored, so "Transaction Exists" cannot see it, and the same signed bytes
   * reposted before their $expire would run a second time under it.
   *
   * It is this node's own record, as everything outside consensus is: the
   * other nodes are not told, and a repost entering one of them is not caught
   * by it.
   *
   * So the umid being replaced is recorded: a `resent:<umid>` row in the events
   * database (disk, not memory), and one timestamp here, the latest $expire of
   * any live row. Nothing is held per transaction: with no resend the guard is
   * zero and a transaction is never looked up. Only a transaction with an
   * $expire is recorded, since without one the node stamps the time into the
   * umid and the same bytes can never produce it again.
   *
   * From TransactionId.DERIVED_BUILD other nodes' transactions are looked up here
   * too (committedAs), and those are taken for as long after their $expire as the
   * clocks may differ, so the row is kept that much longer. From that level the id
   * that committed also takes the place of a resend noted before it.
   *
   * @param {string} replaced The umid being given up
   * @param {string} replacement The umid the transaction is resent under
   * @param {unknown} expire The transaction's $expire
   * @param {boolean} committed This node committed it as `replacement`
   */
  public rememberResent(replaced: string, replacement: string, expire: unknown, committed = false): void {
    const derived = ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD;
    const settles = committed && derived;
    let expires = Host.expireMs(expire);
    // One that is not a date never passes, see NO_DATE_NOTE_MS
    if (derived && expire && !Number.isFinite(expires)) expires = Date.now() + NO_DATE_NOTE_MS;
    const until =
      expires + (derived ? Host.clockDriftMs(ActiveOptions.get<any>("security", {})) + RESENT_MARGIN_MS : 0);
    if (!Number.isFinite(until) || until <= Date.now()) return;
    // Noted once: the entry node notes it when it resends and again when it commits
    if (!settles && (this.resentRecorded.get(replaced) ?? 0) > Date.now()) return;
    this.resentRecorded.set(replaced, until);
    if (this.resentRecorded.size > 1000) {
      for (const [id, end] of this.resentRecorded) if (end <= Date.now()) this.resentRecorded.delete(id);
    }
    this.resentGuardUntil = Math.max(this.resentGuardUntil, until);
    this.resentInFlight.set(replaced, replacement);
    // Two may be on their way for one id: each ends its own only
    const written = () => {
      if (this.resentInFlight.get(replaced) === replacement) this.resentInFlight.delete(replaced);
    };
    const _id = `resent:${replaced}`;
    const conflict = (error: any) => error?.status === 409 || error?.error === "conflict";
    const write = async () => {
      // Another replacement was noted while this waited to try again: its row is the one to keep
      if (this.resentInFlight.get(replaced) !== replacement) return { ok: true };
      const answer = await this.dbEventConnection
        .post({ _id, to: replacement, until }, WRITE_TIMEOUT_S)
        .catch((error: unknown) => {
          if (!conflict(error)) throw error;
          return error;
        });
      if (!conflict(answer)) return answer;
      // Already there (the entry node notes it when it resends, and again when it commits)
      if (!settles) return { ok: true };
      const row = await this.dbEventConnection.get(_id);
      if (row?.to === replacement) return { ok: true };
      return this.dbEventConnection.post({ _id, _rev: row?._rev, to: replacement, until }, WRITE_TIMEOUT_S);
    };
    // A timer cannot be set for longer than this many ms; one that is fires at once
    const longest = 2 ** 31 - 1;
    const forgetIn = (ms: number): void =>
      void setTimeout(ms > longest ? () => forgetIn(ms - longest) : written, Math.min(ms, longest)).unref();
    confirmWrite(write, { what: _id }).then(written, (error: unknown) => {
      // The row did not get written, so memory is all there is: keep it until the transaction expires
      ActiveLogger.error({ replaced, error: (error as Error)?.message ?? error }, "Could not record a resent transaction; refusing a repost from memory only");
      forgetIn(Math.max(0, until - Date.now()));
    });
    this.startResentHousekeeping();
  }

  /**
   * The umid a transaction was resent under, if this node resent it and the
   * transaction has not expired; otherwise undefined.
   *
   * @param {string} umid
   * @returns {Promise<string | undefined>}
   */
  public async resentAs(umid: string): Promise<string | undefined> {
    // Just after a start the list may not be read yet (the storage can come up
    // after the host), and "nothing was resent" must not be answered before it is.
    // Holds the request for up to five seconds for it, then refuses to answer: the
    // caller tells the client to try again
    if (this.resentLoading && !this.resentLoaded) await this.waitForResentList();
    if (Date.now() >= this.resentGuardUntil) return undefined;
    const inFlight = this.resentInFlight.get(umid);
    if (inFlight) return inFlight;
    const row = await this.dbEventConnection.get(`resent:${umid}`).catch(() => null);
    // An answer that is not a row is a definite "not resent". No answer at all (the
    // call failed) is not: while a resend is live it must not be taken as one
    const failed =
      ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD && !row?._id && !isMissing(row);
    if (row === null || row === undefined || failed) throw new Error("could not check whether the transaction was resent");
    return typeof row.to === "string" && Number(row.until) > Date.now() ? row.to : undefined;
  }

  /**
   * Reads the list once at start, so a restart does not forget what was resent.
   * There is no loop in the background: if the storage is not up yet, a
   * transaction with an $expire that arrives before the list has been read does the
   * retrying itself (waitForResentList), and is told to try again if it cannot.
   */
  public loadResentGuard(): Promise<void> {
    this.resentLoading = this.refreshResentGuard(false).then(() => undefined);
    return this.resentLoading;
  }

  private resentWaiting?: Promise<void>;

  /**
   * Holds a request while the list is read, trying every half second for up to
   * RESENT_LOAD_WAIT_MS, shared by every request waiting at once. Throws if it
   * cannot be read, because "nothing was resent" cannot be said without it.
   */
  private waitForResentList(): Promise<void> {
    this.resentWaiting ??= (async () => {
      try {
        await this.resentLoading;
        for (let attempt = 0; !this.resentLoaded && attempt < RESENT_LOAD_WAIT_MS / 500; attempt++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 500).unref());
          await this.refreshResentGuard(false);
        }
      } finally {
        this.resentWaiting = undefined;
      }
      if (!this.resentLoaded) throw new Error("the list of resent transactions has not been read yet");
    })();
    return this.resentWaiting;
  }

  /**
   * Reads the `resent:` rows: removes the ones whose transaction has expired and
   * sets the guard to the latest of the rest. Runs at start (loadResentGuard) and
   * about hourly. A failed read is tried again in 30 s unless the caller does its
   * own retrying; until it succeeds the guard from before stays. Says whether it
   * read the list.
   */
  public async refreshResentGuard(retryLater = true): Promise<boolean> {
    let latest = 0;
    const before = this.resentGuardUntil;
    const writing = this.resentInFlight.size > 0;
    try {
      const list = await this.dbEventConnection.allDocs({ startkey: "resent:", endkey: "resent:x", include_docs: true });
      if (!list || !Array.isArray(list.rows)) throw new Error("no answer");
      const now = Date.now();
      // With include_docs the storage answers each row as the document itself
      for (const row of list.rows as any[]) {
        const doc: { _id: string; _rev?: string; until?: number } | undefined = row?.doc ?? row;
        if (!doc?._id) continue;
        if (Number(doc.until) > now) latest = Math.max(latest, Number(doc.until));
        else await this.dbEventConnection.purge(doc).catch(() => undefined);
      }
    } catch (error) {
      if (retryLater) {
        ActiveLogger.warn(`Could not read the resent transactions, trying again in 30s: ${(error as Error)?.message ?? error}`);
        setTimeout(() => void this.refreshResentGuard(), 30_000).unref();
      }
      return false;
    }
    // One noted, or still being written, while the list was read may not be in it
    const noted = writing || this.resentInFlight.size > 0 || this.resentGuardUntil !== before;
    this.resentGuardUntil = Math.max(latest, noted ? this.resentGuardUntil : 0);
    this.resentLoaded = true;
    // Housekeeping only exists where there is something to look after
    if (latest > 0) this.startResentHousekeeping();
    return true;
  }

  private startResentHousekeeping(): void {
    if (this.resentTimer) return;
    this.resentTimer = setInterval(() => void this.refreshResentGuard(), 60 * 60 * 1000);
    this.resentTimer.unref();
  }

  /**
   * Trigger a release of the stream locks the process owns
   *
   * @private
   * @param {string} v
   * @param {boolean} noWait Don't wait to release
   */
  //private release(entry: ActiveDefinitions.LedgerEntry) {
  public release(umid: string, owner?: ActiveDefinitions.LedgerEntry) {
    // A caller cleaning up after its own failed pending() passes the entry it
    // submitted. If the pending entry under this umid isn't that object, it
    // belongs to another submission (e.g. the original a replay collided with,
    // possibly mid-commit) and its locks aren't ours to free.
    if (owner && this.processPending[umid] && this.processPending[umid].entry !== owner) {
      ActiveLogger.warn(umid, "Not releasing, pending entry belongs to another submission");
      return;
    }
    // Already down to the vote, there are no locks left to free
    if (this.processPending[umid]?.voteOnly) {
      return;
    }
    if (this.processPending[umid]) {
      const entry = this.processPending[umid].entry;
      // Ask for releases - hold() already computed and cached this on the
      // entry, no need to redo the $i/$o walk here (recomputing ignored the
      // $selfsign/dedupe logic hold() applies too, which is harmless for
      // release - Locker.release() is idempotent per key - but still wasted
      // work on every single transaction completion).
      Locker.release(
        // No list: hold() never got as far as taking a lock
        entry.$$labelOrKey || [],
        entry.$umid
      );

      // Keep the transaction in memory for a while (releaseHoldSeconds, 1 minute by
      // default) so a late peer vote still finds it
      //
      // Only the umid is captured, the timers must not keep the entry alive.
      // A little after the transaction finishes (releaseStubSeconds, once the
      // worker has had time to send everything it is going to) only this
      // node's answer is kept for the rest of the hold.
      const hold = releaseHoldMs();
      const stub = releaseStubMs();
      // A forced restart can put a new record under this umid before these
      // fire, they must leave it alone
      const token = (this.processPending[umid].token ||= {});
      const mine = () => this.processPending[umid]?.token === token;
      if (stub < hold) {
        setTimeout(() => mine() && this.keepVoteOnly(umid), stub);
      }
      setTimeout(() => {
        if (mine()) {
          this.destroy(umid);
        }
      }, hold);

      // Re-check the queue now that these locks are free.
      //
      // Locker.release() above is synchronous, so by this point nobody holds
      // them - this only has to escape the current call stack, which is what
      // setImmediate does. The 200ms timer this replaces made a queued writer
      // wait a fifth of a second for a lock that was already available, which
      // on a quiet node (where nothing else drives the queue) was most of its
      // latency: two writers on one stream cost 68ms instead of 23ms, and
      // eight cost 153ms instead of 46ms.
      //
      // Only safe alongside the deadline above. On its own, against the old
      // retry count, the faster passes burned all 35 retries before the queue
      // drained and rejected roughly half of 80 contending writers in one run
      // out of three.
      // 0 means next tick; anything else waits. Overridable without a
      // redeploy, so a deployment that dislikes either end can move.
      this.scheduleQueueRecheck(QUEUE_RECHECK_MS);

      // And do not wait for that scan to serve the one queued for these
      // streams: hand them over now (see handOff()).
      const freed = entry.$$labelOrKey;
      if (freed?.some((s) => this.queuedStreams.has(s))) {
        setImmediate(() => this.handOff(freed));
      }
    } else {
      ActiveLogger.warn(umid, "Trying to release unknown umid");
    }
  }
  /**
   * Tells the others that this node refused a transaction they may hold. Only
   * its record goes out, with no answer asked for, and not through broadcast():
   * its vote may still be on the way there, and must not be replaced.
   *
   * @private
   */
  private tellRefused(umid: string, record: ActiveDefinitions.INodeResponse): void {
    const message = { $umid: umid, $broadcast: true, $nodes: { [this.reference]: record }, $$noreply: true };
    for (const ref of this.neighbourhood.keys()) {
      const neighbour = this.neighbourhood.get(ref);
      if (ref === this.reference || !neighbour?.isHome) continue;
      // One that does not get it asks the others itself, see Endpoints.outcome
      neighbour.knock("init", message, false, 0, true).catch(() => undefined);
    }
  }

  /** The other nodes that said they refused a transaction, and why */
  public refusals(umid: string): { [reference: string]: string } {
    return this.processPending[umid]?.refusals ?? {};
  }

  /**
   * The entry this node holds for a umid that is still being processed, if any.
   *
   * @param {string} umid
   * @returns {ActiveDefinitions.LedgerEntry | undefined}
   */
  public inFlight(umid: string): ActiveDefinitions.LedgerEntry | undefined {
    return this.processPending[umid]?.entry;
  }

  /**
   * May the first id a neighbour sent with a committed transaction ($replaces)
   * be noted? Only an id in the right form, and only for a transaction this
   * node committed itself. Where the id is the hash of $tx alone it must also
   * be the hash of this transaction's $tx, so a neighbour cannot name another
   * transaction's id.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @returns {boolean}
   */
  private firstIdHolds(entry: ActiveDefinitions.LedgerEntry): boolean {
    const first = entry.$replaces;
    if (typeof first !== "string" || !/^[0-9a-f]{64}$/.test(first)) return false;
    const own = entry.$nodes?.[this.reference];
    if (!own || own.commit !== true || own.error) return false;
    const build = ActiveOptions.get<number>("build", 0);
    return build < ActiveCrypto.TransactionId.BUILD || first === ActiveCrypto.TransactionId.of(entry, build);
  }

  private processingBLQ = false;
  private lastQueueScan = 0;

  /**
   * Passes a transaction this node gave up waiting for, or does not take, on to the
   * next node in the ring, and gives that node's answer. As a request (init-legacy, as in Process),
   * so the answer is waited for: over p2pStream "init" only says that it was sent.
   * One that fails is tried again, like Process.initRightKnock, but not after
   * RING_RETRY_WITHIN_MS: by then the nodes before this one may have stopped waiting.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @returns {Promise<any>} undefined when there is no answer
   */
  private async askNextInRing(entry: ActiveDefinitions.LedgerEntry): Promise<any> {
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        // Read each time, a node that stops answering is routed around
        const right = Home.right;
        if (right.reference === entry.$origin) return undefined;
        const answer = await right.knock("init-legacy", entry);
        if (!answer?.data?.$nodes) {
          ActiveLogger.warn(`${entry.$umid}: the next node in the ring (${right.reference}) answered without votes`);
        }
        return answer?.data;
      } catch (error) {
        ActiveLogger.warn(
          error as any,
          `${entry.$umid}: no answer from the next node in the ring, attempt ${attempt} of ${RING_ATTEMPTS}`
        );
        if (attempt >= RING_ATTEMPTS || Date.now() - started > RING_RETRY_WITHIN_MS) return undefined;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    }
  }

  /**
   * The answer to the node before this one: the transaction as this node holds
   * it, with the next node's answer adding what Process.ringNodes takes from one,
   * the votes of neighbourhood nodes not held yet, and its $territoriality.
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @param {*} next The next node's answer, if there is one
   * @returns {ActiveDefinitions.LedgerEntry}
   */
  private ringAnswer(entry: ActiveDefinitions.LedgerEntry, next: any): ActiveDefinitions.LedgerEntry {
    // Without votes in it, our failure alone
    if (!next?.$nodes || typeof next.$nodes !== "object") return entry;
    const $nodes = { ...entry.$nodes };
    for (const ref of Object.keys(next.$nodes)) {
      if (!$nodes[ref] && this.neighbourhood.isMember(ref)) $nodes[ref] = next.$nodes[ref];
    }
    return { ...entry, $nodes, $territoriality: next.$territoriality ?? entry.$territoriality };
  }

  /**
   * hold() for a queued transaction. One that fails is answered and leaves the
   * queue, so the others are still looked at. So does a client's transaction once
   * its $expire has passed: it holds no lock and this node has sent it to no other.
   * Not when another node has sent it here (the client gave it to both): it is under
   * way there, so it keeps its turn and this node votes on it.
   *
   * @private
   * @param {BusyLockQueue} item
   * @returns {boolean} true when it leaves the queue
   */
  private holdQueued(item: BusyLockQueue): boolean {
    try {
      if (item.expires! <= Date.now() && !this.processPending[item.entry.$umid]?.elsewhere) {
        const committed = this.committedAsOther(item.entry);
        this.processPending[item.entry.$umid]?.reject({
          status: 100,
          error: committed ? `Transaction Exists : ${committed}` : `Transaction Expired : ${item.entry.$tx.$expire}`,
        });
        return true;
      }
      return this.hold(item.entry, item.retry++, item.queuedAt);
    } catch (error) {
      const umid = item.entry.$umid;
      ActiveLogger.error(error as any, `Queued transaction could not be started : ${umid}`);
      Locker.release(item.entry.$$labelOrKey || [], umid);
      this.processPending[umid]?.reject({ status: 100, error: "Transaction could not be started" });
      return true;
    }
  }

  /**
   * Gives streams that have just been released to the first transaction
   * queued for them, without waiting for the next scan.
   *
   * The scan serves one transaction per stream and runs at most every
   * QUEUE_SCAN_MIN_MS, which caps a contended stream at about 50 a second.
   * Clients on a busy stream send faster than that, so once a node queued,
   * its queue only grew, until entries waited out QUEUE_MAX_WAIT_MS and the
   * node fell behind the others. Here the pace is how fast transactions
   * commit. Order is kept: an entry is passed over if one ahead of it
   * is waiting for any of the same streams. The scan stays as the backstop,
   * for everything this does not reach.
   *
   * @private
   * @param {string[]} freed streams that were released
   */
  private handOff(freed: string[]) {
    if (this.processingBLQ) return;
    this.processingBLQ = true;
    try {
      const wanted = new Set(freed);
      for (const kind of ["internal", "external"] as const) {
        const queue = this.busyLocksQueue[kind];
        const ahead: Set<string> = new Set();
        for (let i = 0; i < queue.length; i++) {
          const streams = queue[i].entry.$$labelOrKey || [];
          const blocked = streams.some((s) => ahead.has(s));
          streams.forEach((s) => ahead.add(s));
          if (blocked || !streams.some((s) => wanted.has(s))) continue;
          if (this.holdQueued(queue[i])) {
            this.queuedRemove(streams);
            queue.splice(i--, 1);
            // These streams are handled for this release
            streams.forEach((s) => wanted.delete(s));
            if (!wanted.size) return;
          }
        }
      }
    } finally {
      this.processingBLQ = false;
    }
  }
  private queueRecheckPending = false;

  /**
   * Looks at the lock queue again after `ms`, unless a look is already
   * waiting. One waiting scan covers every release that came before it runs,
   * so a burst of releases costs one scan, not one each.
   *
   * @private
   * @param {number} ms 0 means the next tick
   */
  private scheduleQueueRecheck(ms: number) {
    if (this.queueRecheckPending) return;
    this.queueRecheckPending = true;
    const run = () => {
      this.queueRecheckPending = false;
      this.processQueue();
    };
    if (ms > 0) {
      setTimeout(run, ms);
    } else {
      setImmediate(run);
    }
  }

  /**
   * Manages the busy lock queue
   *
   * @private
   * @param {ActiveDefinitions.LedgerEntry} [next]
   */
  private processQueue(next?: ActiveDefinitions.LedgerEntry, internal = false) {
    // If Internal and not broadcast let it skip the queue
    // let skipped = false;
    // if (next && internal /* && !next.$broadcast */) {
    //   this.hold(next);
    //   skipped = true;
    // }

    // Run through the queue in order to process
    if (!this.processingBLQ) {
      // See QUEUE_SCAN_MIN_MS. Too soon after the last scan: let a new
      // transaction try its own streams and leave the queue for a scan
      // that is due; with nothing new, make sure that scan happens.
      const queued = this.busyLocksQueue.internal.length + this.busyLocksQueue.external.length;
      // Nothing waiting, which is nearly always (this runs for every new
      // transaction): there is nothing to scan, so no scan state to set up.
      if (!queued) {
        if (next) this.hold(next);
        return;
      }
      const since = Date.now() - this.lastQueueScan;
      if (QUEUE_SCAN_MIN_MS > 0 && since < QUEUE_SCAN_MIN_MS) {
        if (next) {
          this.hold(next);
        } else {
          this.scheduleQueueRecheck(QUEUE_SCAN_MIN_MS - since);
        }
        return;
      }
      this.lastQueueScan = Date.now();
      this.processingBLQ = true;

      try {
        // Checked identities. This prevents trying to lock the same stream multiple times in one queue run.
        const checked: Set<string> = new Set();

        // Process internal queue first
        if (this.busyLocksQueue.internal.length) {
          const stillPending: BusyLockQueue[] = [];
          busyQueueInternal: for (let i = 0; i < this.busyLocksQueue.internal.length; i++) {
            const labelOrKey = this.busyLocksQueue.internal[i].entry.$$labelOrKey;
            if (labelOrKey?.length) {
              if (labelOrKey.some((io) => checked.has(io))) {
                // Not tried this pass (an earlier entry owns the stream), but
                // still waiting: keep it, in order, for the next pass.
                stillPending.push(this.busyLocksQueue.internal[i]);
                continue busyQueueInternal;
              }
              labelOrKey.forEach((io) => checked.add(io));
            }

            if (!this.holdQueued(this.busyLocksQueue.internal[i])) {
              // If hold fails, add it to the list of items to keep for the next run.
              stillPending.push(this.busyLocksQueue.internal[i]);
            } else {
              this.queuedRemove(this.busyLocksQueue.internal[i].entry.$$labelOrKey);
            }
          }
          this.busyLocksQueue.internal = stillPending;
        }

        if (next && internal) {
          this.hold(next);
        }

        // Process external queue
        if (this.busyLocksQueue.external.length) {
          const stillPending: BusyLockQueue[] = [];
          for (let i = 0; i < this.busyLocksQueue.external.length; i++) {
            if (!this.holdQueued(this.busyLocksQueue.external[i])) {
              stillPending.push(this.busyLocksQueue.external[i]);
            } else {
              this.queuedRemove(this.busyLocksQueue.external[i].entry.$$labelOrKey);
            }
          }
          this.busyLocksQueue.external = stillPending;
        }

        if (next && !internal) {
          this.hold(next);
        }
      } finally {
        this.processingBLQ = false;
      }
    } else {
      if (next) {
        this.hold(next);
      }
    }
  }

  /**
   * Checks the queue periodically to prevent timeouts
   * better to return as a busy lock
   *
   * @private
   */
  private timerQueue() {
    setTimeout(() => {
      try {
        this.processQueue();
      } catch (error) {
        ActiveLogger.error(error as any, "Lock queue check failed");
      }
      this.timerQueue();
    }, TIMER_QUEUE_INTERVAL);
  }

  /**
   * Process Activeledger request endpoints
   *
   * @private
   * @param {IncomingMessage} req
   * @param {ServerResponse} res
   * @param {*} [body]
   */
  private processEndpoints(
    req: {
      headers: {
        [index: string]: string;
      };
      method: string;
      url: string;
      connection: {
        remoteAddress: string;
      };
    },
    res: HttpResponse,
    body?: any,
    from?: string,
    isP2P = false,
  ) {
    // Internal or External Request
    let requester = (req.headers["X-Activeledger"] as string) || "NA";

    // Promise Response
    let response: Promise<any>;

    const started = Date.now();

    // Can we return compressed data?
    let gzipAccepted = req.headers["Accept-Encoding"] as string;

    // Diffrent endpoints VERB
    switch (req.method) {
      case "GET":
        // Different endpoints switched on calling path
        switch (req.url) {
          case "/a/locks": {
            // Network Status Request. This machine and neighbours see the
            // queued entries whole; anyone else sees each one's umid only.
            const full =
              (this.isLoopback(req.connection.remoteAddress) && adminDetailOk(req.headers)) ||
              this.firewallCheck(requester, req.connection.remoteAddress);
            const brief = (q: BusyLockQueue[]) =>
              q.map((v) => ({
                umid: v.entry?.$umid,
                running: v.running,
                retry: v.retry,
                queuedAt: v.queuedAt,
              }));
            return this.writeResponse(
              res,
              200,
              JSON.stringify({
                L: Locker.getLocks(),
                Q: full
                  ? this.busyLocksQueue
                  : {
                      internal: brief(this.busyLocksQueue.internal),
                      external: brief(this.busyLocksQueue.external),
                    },
              }),
              gzipAccepted
            );
          }
          case "/a/locks/check": // Network Status Request
            Locker.checkLocks();
            return this.writeResponse(
              res,
              200,
              JSON.stringify({ checked: true }),
              gzipAccepted
            );
          case "/a/status": // Network Status Request
            response = Endpoints.status(
              this,
              requester,
              req.headers["x-activeledger-chain"] as string,
              req.connection.remoteAddress,
              adminDetailOk(req.headers)
            );
            break;
          case "/a/hello": // Signed neighbour hello
            if (!Neighbour.helloEnabled) {
              // Behaving as a node from before the hello (tests only)
              return this.writeResponse(res, 404, "Not Found", gzipAccepted);
            }
            response = Endpoints.hello(
              this,
              requester,
              req.headers["x-activeledger-chain"] as string,
              req.headers["x-activeledger-nonce"] as string,
              req.connection.remoteAddress
            );
            break;
          case "/a/hybrid/status": // activeledger hybrid status
          case "/a/hybrid/list": // activeledger hybrid list
          case "/a/hybrid/feeds": // activeledger hybrid feeds
            if (!isLocalAdmin(req.connection.remoteAddress, req.headers)) {
              return this.writeResponse(res, 403, adminRefusal(req.connection.remoteAddress, req.headers), gzipAccepted);
            }
            if (req.url === "/a/hybrid/status") {
              const attest = ActiveProtocol.Attestation;
              response = hybridStatus(
                this.hybridRegistry,
                this.hybridFeeds,
                Host.hybridMaxFeeds(),
                {
                  build: ActiveOptions.get<number>("build", 0),
                  requiredBuild: attest.BUILD,
                  section: ActiveOptions.get<any>("hybrid", undefined),
                  signing: !attest.enabled()
                    ? "off"
                    : attest.signer() === attest.attestKey
                      ? "ed25519"
                      : "rsa",
                  attestKeyHeld: !!attest.attestKey,
                }
              ).then((content) => ({ statusCode: 200, content }));
              break;
            }
            response =
              req.url === "/a/hybrid/list"
                ? listHybrids(
                    this.hybridRegistry,
                    this.hybridFeeds,
                    Host.hybridBans.set()
                  ).then((content) => ({ statusCode: 200, content }))
                : Promise.resolve({
                    statusCode: 200,
                    content: feedsStatus(this.hybridFeeds, Host.hybridMaxFeeds()),
                  });
            break;
          case "/a/all": // All Stream Management
            if (this.firewallCheck(requester, req.connection.remoteAddress)) {
              response = Endpoints.all(this.dbConnection);
            } else {
              return this.writeResponse(res, 403, "Forbidden", gzipAccepted);
            }
            break;
          case "/a/admin-reload":
            // Enabling "remote" allows the reload; it does not make the
            // endpoint public. Only this node's own host or a neighbour in
            // the network may trigger it.
            if (
              ActiveOptions.get<boolean>("remote", false) &&
              !(this.isLoopback(req.connection.remoteAddress) && adminTokenOk(req.headers)) &&
              !this.firewallCheck(requester, req.connection.remoteAddress)
            ) {
              return this.writeResponse(res, 403, adminRefusal(req.connection.remoteAddress, req.headers), gzipAccepted);
            }
            if(!ActiveOptions.get<boolean>("remote", false)) {
              return this.writeResponse(
                res,
                200,
                JSON.stringify({
                  status: "failed",
                  message: "remote disabled"
                }),
                gzipAccepted
              );
            }

            try {
              // 1. Reload the host/master's config.json
              ActiveOptions.parseConfig();
              ActiveLogger.enableDebug = ActiveOptions.get<boolean>("debug", false);
              Host.onConfigReload?.();

              // 2. Broadcast the reload signal to all child processes
              this.reload();

              ActiveLogger.info(
                "Host and child processes config.json reloaded successfully via admin API"
              );

              return this.writeResponse(
                res,
                200,
                JSON.stringify({
                  status: "success",
                  build: ActiveOptions.get("build", 0),
                }),
                gzipAccepted
              );
            } catch (error: any) {
              ActiveLogger.error(error, "Admin reload error");
              return this.writeResponse(
                res,
                200,
                JSON.stringify({
                  status: "failed",
                  message: error.message || "Internal Error"
                }),
                gzipAccepted
              );
            }          
          default:
            // The dashboard agent's store view: loopback and its own signature, never the neighbour firewall
            if (req.url && req.url.startsWith(STOREVIEW_PREFIX)) {
              return this.storeView
                .handle({
                  method: "GET",
                  path: req.url.slice(STOREVIEW_PREFIX.length),
                  query: String(req.headers["x-storeview-query"] || ""),
                  remoteLoopback: this.isLoopback(req.connection.remoteAddress),
                  forwardedBy: String(req.headers["x-storeview-via"] || "") || undefined,
                  time: req.headers["x-storeview-time"],
                  nonce: req.headers["x-storeview-nonce"],
                  signature: req.headers["x-storeview-signature"],
                })
                .then((a) => this.writeResponse(res, a.status, a.body, "", false, a.headers));
            }
            // All Stream Management with start point
            if (this.firewallCheck(requester, req.connection.remoteAddress)) {
              if (req.url) {
                // The umid index for a neighbour catching up: /a/umids/<ms>?limit=<n>
                if (req.url.startsWith("/a/umids/")) {
                  const [fromPart, query = ""] = req.url.substr(9).split("?");
                  const limit = new URLSearchParams(query).get("limit");
                  response = Endpoints.umids(
                    this.dbEventConnection,
                    fromPart,
                    limit ? Number(limit) : undefined
                  );
                  break;
                }
                let match = req.url.substr(0, 7);
                switch (match) {
                  case "/a/all/":
                    response = Endpoints.all(
                      this.dbConnection,
                      req.url.substr(7)
                    );
                    break;
                  case "/a/umid":
                    response = Endpoints.umid(
                      this.dbConnection,
                      req.url.substr(8)
                    );
                    break;
                  default:
                    // 404 Not Found
                    return this.writeResponse(
                      res,
                      404,
                      "Not Found",
                      gzipAccepted
                    );
                }
              } else {
                return this.writeResponse(res, 404, "Not Found", gzipAccepted);
              }
            } else {
              return this.writeResponse(res, 403, "Forbidden", gzipAccepted);
            }
        }
        break;
      case "POST":
        // Different endpoints switched on calling path
        switch (req.url) {
          case "/": // Setup for accepting external transactions
            response = Endpoints.ExternalInitalise(
              this,
              body,
              req.connection.remoteAddress || "unknown",
              this.dbConnection
            );
            break;
          case "/a/encrypt":
            // @deprecated Kept for compatibility, encrypt client side instead
            // Make sure it was encrypted here
            response = Endpoints.ExternalEncrypt(
              this,
              body,
              (req.headers["x-activeledger-encrypt"] as unknown as boolean) ||
              false,
              this.dbConnection
            );
            // Pass db conntection
            break;
          case "/a/init": // Internal transactions
            if (this.firewallCheck(requester, req.connection.remoteAddress)) {
              response = Endpoints.InternalInitalise(this, body, req.connection.remoteAddress, false, isP2P, requester);
            } else {
              return this.writeResponse(res, 403, "Forbidden", gzipAccepted);
            }
            break;
          case "/a/hybrid/ban": // activeledger hybrid ban|unban <keyhash>
          case "/a/hybrid/unban": {
            if (!isLocalAdmin(req.connection.remoteAddress, req.headers)) {
              return this.writeResponse(res, 403, adminRefusal(req.connection.remoteAddress, req.headers), gzipAccepted);
            }
            const hash = body?.keyHash;
            const changed =
              req.url === "/a/hybrid/ban"
                ? Host.hybridBans.ban(hash)
                : Host.hybridBans.unban(hash);
            // A banned key's open feed ends now, not at its next heartbeat
            if (changed && req.url === "/a/hybrid/ban") {
              for (const feed of [...this.hybridFeeds]) {
                if (feed.keyHash === hash) feed.close?.();
              }
            }
            response = Promise.resolve({
              statusCode: changed ? 200 : 400,
              content: changed ? { ok: true } : { error: "unknown or invalid key hash" },
            });
            break;
          }
          case "/a/stream": // Stream Data Management (Activerestore)
            // This machine and neighbours read any document, as for /a/locks
            // (a request with proxy headers, only with the admin token)
            response = Endpoints.streams(
              this.dbConnection,
              body,
              this,
              !(
                (this.isLoopback(req.connection.remoteAddress) &&
                  (!proxyMarked(req.headers) || adminTokenOk(req.headers))) ||
                this.firewallCheck(requester, req.connection.remoteAddress)
              )
            );
            break;
          default:
            return this.writeResponse(res, 404, "Not Found", gzipAccepted);
        }
        break;
      default:
        return this.writeResponse(res, 404, "Not Found", gzipAccepted);
    }

    // Wait for promise to get the response
    response
      .then((response: any) => {
        let data = response.content || {};
        // Response should be encrypted?
        if (response.content && response.content.$encrypt && from) {
          data = {
            $packet: this.neighbourhood
              .get(from)
              .encryptKnock(JSON.stringify(response.content), true),
            $enc: true,
          };
        }

        // Write Header 
        // All outputs are JSON and
        // The client's answer goes first; the timing line is only a log and
        // is written (a synchronous console write) once it has been sent.
        let logRR: (() => void) | undefined;
        if (data.$umid) {
          ActiveTiming.mark(data.$umid, "http.out");
          const TT = Date.now() - started;
          if (TT > 5 && (TT > RR_SLOW_MS || ActiveLogger.enableDebug)) {
            // Only output if umid reduce internal 0ms spam (brtoadcast has to respond now for SPI)
            // A synchronous console write for most responses under load, so an
            // ordinary one is a debug line; a slow one (over a second) is still
            // info, which is the one worth seeing.
            logRR = () =>
              (TT > RR_SLOW_MS ? ActiveLogger.info : ActiveLogger.debug).call(
                ActiveLogger,
                `[RR] ${data.$umid ? data.$umid : "No Umid"
                } : S=${started}, TT=${TT}ms ${TT > 30000 ? "TTLR" : " OK"
                }`
              );
          }
        }

        // writeResponse() returns immediately for a missing or already
        // finished response (a P2P frame has none; an X-Bundle request is
        // answered early with "{}" and marked unwritable) and would discard
        // the body, so don't pay to stringify it. Keep this condition
        // identical to writeResponse()'s own guard. The $encrypt branch, the
        // http.out mark and the [RR] log still run.
        if (!res || !res.writable) {
          logRR?.();
          return;
        }

        this.writeResponse(
          res,
          response.statusCode,
          JSON.stringify(data),
          gzipAccepted
        );
        logRR?.();
      })
      .catch((error: any) => {
        // Write Header
        // Basic error handling for now. As a lot of errors will still be sent as ok responses.
        ActiveLogger.error(error, "Failed to send response back");
        ActiveLogger.info(
          `[RR] ERROR : S=${started}, TT=${Date.now() - started}ms`
        );
        this.writeResponse(
          res,
          error?.statusCode || 500,
          JSON.stringify(error?.content || "Something has gone wrong"),
          gzipAccepted
        );
      });
  }

  /**
   * Write the response to the brwoser
   *
   * @private
   * @param {ServerResponse} res
   * @param {number} statusCode
   * @param {(string | Buffer)} content
   * @param {string} encoding
   */
  private async writeResponse(
    res: HttpResponse | null,
    statusCode: number,
    content: string | Buffer,
    encoding: string,
    cors = false,
    extraHeaders: Record<string, string> = {}
  ) {
    if (!res || !res.writable) {
      // Most likely P2P, Need to make knockright use http
      return;
    }

    // Small responses go out uncompressed even when gzip is accepted. Async
    // zlib runs on libuv's thread pool, shared with LevelDB, so compressing
    // a 1-2KB consensus reply cost more in queueing than it saved on the
    // wire - and the receiving node then paid the same again to inflate it.
    // Clients read Content-Encoding, so either form is understood.
    if (content && encoding == "gzip" && content.length < GZIP_MIN_RESPONSE_BYTES) {
      encoding = "";
    }

    if (content) {
      if (encoding == "gzip") {
        content = await ActiveGZip.gzip(content);
        // The client may have gone away while this was compressed
        if (!res.writable) return;
      }
    }

    res.cork(() => {
      res.writeStatus(`${statusCode}`);
      const allowOrigin = Host.corsOrigin(res.origin);
      if (allowOrigin) res.writeHeader("Access-Control-Allow-Origin", allowOrigin);
      if (allowOrigin !== "*") res.writeHeader("Vary", "Origin");
      res.writeHeader("X-Content-Type-Options", "nosniff");
      res.writeHeader("X-Frame-Options", "DENY");
      res.writeHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
      res.writeHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none';");

      for (const [name, value] of Object.entries(extraHeaders)) res.writeHeader(name, value);
      if (cors && allowOrigin) {
        res.writeHeader("Access-Control-Allow-Methods", "GET, POST");
        res.writeHeader("Access-Control-Allow-Headers", "*");
      }

      if (content) {
        res.writeHeader("Content-Type", "application/json");
        if (encoding == "gzip") {
          res.writeHeader("Content-Encoding", "gzip");
        }
        res.end(content);
        res.writable = false;
      }
    });
  }

  /**
   * The usable origins of the `CORS` list in the configuration, normalised
   * (trimmed, lower case, no trailing "/"). A missing or null key counts as
   * ["*"]; entries that are not text are not used, and a list with no usable
   * entry allows no origin.
   *
   * @private
   * @static
   * @returns {{ allowed: string[]; unused: unknown[]; empty: boolean }}
   */
  private static corsList(): { allowed: string[]; unused: unknown[]; empty: boolean } {
    const configured = ActiveOptions.get<any>("CORS", null) ?? ["*"];
    const entries: unknown[] = Array.isArray(configured) ? configured : [configured];
    const usable = entries.filter((o): o is string => typeof o === "string" && o.trim() !== "");
    const unused = entries.filter((o) => !usable.includes(o as string));
    const allowed = usable.map((o) => o.trim().replace(/\/+$/, "").toLowerCase());
    return { allowed, unused, empty: allowed.length === 0 };
  }

  /**
   * Warns at start about `CORS` entries that are not used, and about a list
   * with no usable entry (which allows no origin).
   *
   * @static
   * @returns {string[]} the warnings logged
   */
  public static checkCors(): string[] {
    const { unused, empty } = Host.corsList();
    const warnings = unused.map(
      (entry) => `CORS entry ${JSON.stringify(entry)} is not an origin and is not used`
    );
    if (empty) warnings.push('CORS lists no origin, so no origin is allowed cross-origin; list the origins to allow, or ["*"] for every origin');
    for (const warning of warnings) ActiveLogger.warn(warning);
    return warnings;
  }

  /**
   * The Access-Control-Allow-Origin to answer with, from the `CORS` list in
   * the configuration: "*" while the list holds "*" (the default, and a
   * missing or null key), else the request's Origin when it is listed, else
   * "" (no header).
   *
   * @param {string} [origin] the request's Origin header
   * @returns {string}
   */
  public static corsOrigin(origin?: string): string {
    const { allowed } = Host.corsList();
    if (allowed.includes("*")) return "*";
    return origin && allowed.includes(origin.trim().replace(/\/+$/, "").toLowerCase()) ? origin : "";
  }

  /**
   * Checks the local paramters to see if connection is allowed
   *
   * @private
   * @param {string} requester
   * @param {IncomingMessage} req
   * @returns {boolean}
   */
  private isLoopback(remoteAddr?: string): boolean {
    if (!remoteAddr) return false;
    const addr = remoteAddr.startsWith("::ffff:") ? remoteAddr.slice(7) : remoteAddr;
    // The listener folds only IPv4-mapped addresses into dotted form, so
    // IPv6 loopback arrives as "::1".
    return addr === "::1" || addr.startsWith("127.");
  }

  private firewallCheck(requester: string, remoteAddr: string): boolean {
    // x-forward coulkd be spoofed for now lets not support
    return this.neighbourhood.checkFirewall(remoteAddr, requester)
  }
}
