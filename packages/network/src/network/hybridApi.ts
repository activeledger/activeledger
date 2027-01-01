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

import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { AdoptedRows } from "./adoptedRows";
import { readOrFail } from "./readOrFail";
import { RejectedNotices } from "./rejectedNotices";

/** What the registry stream of one hybrid holds, as the API needs it */
export interface RegisteredHybrid {
  /** The hybrid's public key, PEM */
  key: string;
  type: string;
  endpoints: ActiveDefinitions.IHybridEndpoint[];
  label?: string;
  retired?: boolean;
}

export interface HybridRegistry {
  lookup(keyHash: string): Promise<RegisteredHybrid | undefined>;
  list(): Promise<(RegisteredHybrid & { keyHash: string })[]>;
}

/** The slice of a database the hybrid API reads */
export interface HybridDb {
  get(id: string): Promise<any>;
  allDocs(options: {
    startkey?: string;
    endkey?: string;
    limit?: number;
    include_docs?: boolean;
    keys?: string[];
  }): Promise<any>;
}

/** Pages of feed keys one `feedSince` call may walk while looking for an item */
const FEED_SCAN_PAGES = 20;
/** After a walk reached the end, how long until the rows it passed are looked at again */
const FEED_REWALK_MS = 5000;
/** The wait for a row that cannot be read begins again when nothing asked for it this long */
const FAILING_GAP_MS = 30_000;

export interface HybridApiDeps {
  db: HybridDb;
  events: HybridDb;
  registry: HybridRegistry;
  /** On-ledger `hybrid` section, read live so a reassert is noticed */
  ledgerConfig: () => Partial<ActiveDefinitions.IHybridLedgerConfig>;
  /** The setup stream id, `network` option without its revision */
  setupStreamId: () => string;
  /** Key hashes refused on this supernode only */
  banned: () => Set<string>;
  /** Seconds either side of now a signed request may be */
  authWindowSeconds?: number;
  /** Seconds a feed waits for a row it cannot read, or whose item cannot be made yet */
  attestGraceSeconds?: number;
  /**
   * Signs this node's commit attestation from the facts kept at commit.
   * Absent where this node cannot sign.
   */
  attest?: (
    umid: string,
    revs: ActiveDefinitions.LedgerRevs,
    facts: ActiveDefinitions.IAttestFacts
  ) => ActiveDefinitions.ICommitAttestation | undefined;
  /** False while this node keeps no facts of its commits: their rows are then as those of adopted ones */
  attesting?: () => boolean;
  /** Signs with the key this node attests commits with; undefined when it has none */
  sign?: (digest: string) => string | undefined;
  /** What this node refused, for the feeds that ask for it */
  rejected?: RejectedNotices;
  /** Seconds a signed attestation is kept in memory for the next ask */
  attestCacheSeconds?: number;
  now?: () => number;
}

export interface AuthOk {
  ok: true;
  keyHash: string;
  hybrid: RegisteredHybrid;
}
export interface AuthFail {
  ok: false;
  status: number;
  reason: string;
}

/**
 * Parse a document from a `get`, treating the storage engine's error object
 * (which it resolves with instead of throwing) as not found
 */
const found = (doc: any): any | undefined =>
  doc && doc._id && !doc.error ? doc : undefined;

const safeGet = async (db: HybridDb, id: string): Promise<any | undefined> => {
  try {
    return found(await db.get(id));
  } catch {
    return undefined;
  }
};

/** How far the rows after one cursor have been walked without finding an item */
interface FeedWalk {
  /** Every row up to here is final: none written later is looked for */
  settled: string;
  /** Walked up to here */
  at: string;
  /** When the walk first reached the last row, epoch ms; 0 while it has not */
  ended: number;
}

/** `umid:<ms>,<umid>` -> `<ms>,<umid>`; a hybrid can hold an older `fail:` cursor */
export const cursorSuffix = (cursor: string): string =>
  cursor.replace(/^(umid|fail):/, "");

/**
 * The supernode side of `/h/*`. Transport free: the HTTP layer authenticates
 * with `authenticate`, then calls one method per endpoint.
 */
export class HybridApi {
  /** `key:timestamp` already accepted, until its window closes, so none works twice */
  private used = new Map<string, number>();

  constructor(private deps: HybridApiDeps) {}

  /** What this node took from other nodes, for a feed that asks, after `from` */
  public adopted(from: string): AdoptedRows {
    return new AdoptedRows(this.deps.events, cursorSuffix(from), this.deps.now, this.deps.attesting);
  }

  /** What this node refused; undefined where notices are not kept */
  public get rejected(): RejectedNotices | undefined {
    return this.deps.rejected;
  }

  /**
   * Build level from which this supernode only accepts a request signed for
   * that request: its method, host, path and body as well as the key and
   * timestamp (`x-hybrid-request-signature`, ActiveCrypto.signBoundRequest).
   * Hybrids from 5.13.0 send it along with the older signature. Named after
   * the release that introduced it (5.13.0).
   */
  public static readonly BOUND_REQUEST_BUILD = 51300;

  /**
   * Signed-request auth: headers carry the key hash, a timestamp and a
   * signature over `${keyHash}:${timestamp}` made with the registered key.
   * From BOUND_REQUEST_BUILD the signature that counts is the one over the
   * request as well (`requestSignature`, checked against `request`).
   */
  public async authenticate(
    headers: {
      key?: string;
      timestamp?: string;
      signature?: string;
      requestSignature?: string;
    },
    request?: ActiveCrypto.RequestBinding
  ): Promise<AuthOk | AuthFail> {
    const { key, timestamp } = headers;
    const bound =
      ActiveOptions.get<number>("build", 0) >= HybridApi.BOUND_REQUEST_BUILD;
    const signature = bound ? headers.requestSignature : headers.signature;
    if (!key || !timestamp || !signature || (bound && !request)) {
      return { ok: false, status: 401, reason: "missing auth headers" };
    }
    if (this.deps.banned().has(key)) {
      return { ok: false, status: 403, reason: "key is banned on this node" };
    }
    const hybrid = await this.deps.registry.lookup(key);
    if (!hybrid) {
      return { ok: false, status: 403, reason: "key is not registered" };
    }
    if (hybrid.retired) {
      return { ok: false, status: 403, reason: "key is retired" };
    }
    const verified = bound
      ? ActiveCrypto.verifyBoundRequest(
          hybrid.key,
          hybrid.type,
          { key, timestamp: Number(timestamp), signature },
          request as ActiveCrypto.RequestBinding,
          this.deps.authWindowSeconds ?? 60
        )
      : ActiveCrypto.verifyRequest(
          hybrid.key,
          hybrid.type,
          { key, timestamp: Number(timestamp), signature },
          this.deps.authWindowSeconds ?? 60
        );
    if (!verified) {
      return { ok: false, status: 401, reason: "bad signature or timestamp" };
    }
    // Once only: a captured header replayed inside its window must not
    // authenticate (it could otherwise evict the real owner's feed).
    //
    // Keyed on what was signed, not on the signature: the same signature
    // has more than one valid encoding (base64 variants, ECDSA high-S), so
    // a re-encoded copy would slip past a check on the signature text.
    // That makes one accepted request per key per timestamp, so a client
    // must not sign two requests with the same millisecond.
    //
    // Held one tick past the last instant verifyRequest still accepts. This
    // is per process: a replay sent to a different supernode is not seen
    // here, which is what the timestamp window and TLS are for.
    const now = Date.now();
    const windowMs = (this.deps.authWindowSeconds ?? 60) * 1000;
    for (const [id, expiry] of this.used) {
      if (expiry >= now) break;
      this.used.delete(id);
    }
    const id = `${key}:${Number(timestamp)}`;
    if (this.used.has(id)) {
      return { ok: false, status: 401, reason: "replayed request" };
    }
    this.used.set(id, Math.max(now, Number(timestamp)) + windowMs + 1);
    return { ok: true, keyHash: key, hybrid };
  }

  /** Is this key still allowed? Checked while a long-lived feed is open. */
  public async stillAllowed(keyHash: string): Promise<boolean> {
    if (this.deps.banned().has(keyHash)) return false;
    const hybrid = await this.deps.registry.lookup(keyHash);
    return !!hybrid && !hybrid.retired;
  }

  /** The on-ledger `hybrid.minVersion`, sent with heartbeats so a running hybrid learns a raised one */
  public minVersion(): string | undefined {
    return this.deps.ledgerConfig().minVersion;
  }

  /** How long one signed statement of this node's build is sent */
  public static readonly BUILD_TTL_MS = 5_000;
  private said?: ActiveDefinitions.IBuildStatement;
  private signFailed = false;

  /**
   * This node's `build`, signed, sent as minVersion is: a hybrid runs
   * contracts by the network's rules. Undefined when this node cannot sign.
   */
  public build(): ActiveDefinitions.IBuildStatement | undefined {
    const level = ActiveOptions.get<number>("build", 0);
    const time = (this.deps.now ?? Date.now)();
    if (this.said?.level !== level || Math.abs(time - this.said.time) >= HybridApi.BUILD_TTL_MS) {
      let sig: string | undefined;
      try {
        sig = this.deps.sign?.(ActiveCrypto.buildDigest(this.deps.setupStreamId(), level, time));
      } catch (e) {
        // The rest of the answer or heartbeat is still good without it
        if (!this.signFailed) ActiveLogger.error(e, "Could not sign this node's build for hybrids; it is not sent");
        this.signFailed = true;
      }
      this.said = sig ? { level, time, sig } : undefined;
    }
    return this.said;
  }

  /** How long one scan for contract ids answers bootstrap requests */
  public static readonly CONTRACTS_TTL_MS = 10_000;

  /** The last scan: the feed cursor read first, then the contract ids */
  private contractScan?: { at: number; value: Promise<{ contracts: string[]; cursor: string }> };

  /**
   * `GET /h/bootstrap`. The contract ids come from a full scan of the
   * ledger, so one scan (and the cursor read just before it, which the
   * hybrid follows the feed from, so a contract written after the scan
   * started still reaches it) answers every bootstrap for CONTRACTS_TTL_MS.
   */
  public async bootstrap(): Promise<any> {
    const cfg = this.deps.ledgerConfig();
    const setup = await safeGet(this.deps.db, this.deps.setupStreamId());
    const now = (this.deps.now ?? Date.now)();
    if (!this.contractScan || now - this.contractScan.at >= HybridApi.CONTRACTS_TTL_MS) {
      const scan = {
        at: now,
        value: (async () => {
          const cursor = await this.head();
          return { contracts: await this.contractIds(), cursor };
        })(),
      };
      this.contractScan = scan;
      // A failed scan is not kept
      scan.value.catch(() => {
        if (this.contractScan === scan) this.contractScan = undefined;
      });
    }
    const { contracts, cursor } = await this.contractScan.value;
    return {
      setup,
      required: cfg.required ?? [],
      window: cfg.window,
      minVersion: cfg.minVersion,
      build: this.build(),
      contracts: contracts.slice(),
      cursor,
    };
  }

  /**
   * The newest feed cursor, or "" on an empty ledger.
   *
   * allDocs only reads forward, so this widens a time window until it finds
   * a key rather than scanning the whole index: the keys start with their
   * millisecond time, so a window is just a start key.
   *
   * With the `cursor` of a feed, that cursor itself once nothing after it is
   * to be sent: the newest row can be one no feed has an item for.
   */
  public async head(now: number = Date.now(), cursor?: string): Promise<string> {
    if (cursor !== undefined) {
      const { items, ended } = await this.walk(cursorSuffix(cursor), 1, 50);
      if (ended && !items.length) return cursor;
    }
    const windows = [3600e3, 86400e3, 30 * 86400e3, now];
    for (const span of windows) {
      let last = "";
      let start = `umid:${Math.max(0, now - span)}`;
      for (;;) {
        const r = await this.deps.events.allDocs({
          startkey: start,
          endkey: "umid:x",
          limit: 1000,
        });
        const ids: string[] = (r?.rows ?? []).map((x: any) => x._id ?? x.id);
        if (!ids.length) break;
        last = ids[ids.length - 1];
        if (ids.length < 1000) break;
        start = last;
      }
      if (last) return last;
    }
    return "";
  }

  /** Contract stream ids: state documents that carry a compiled contract */
  private async contractIds(): Promise<string[]> {
    const ids: string[] = [];
    let start: string | undefined;
    for (;;) {
      const r = await this.deps.db.allDocs({
        ...(start ? { startkey: start } : {}),
        limit: 500,
        include_docs: true,
      });
      const rows: any[] = r?.rows ?? [];
      for (const row of rows) {
        // With include_docs the store answers the documents themselves, whose
        // own fields can be called id or doc
        const d = row.doc?._id && row.doc._id === (row._id ?? row.id) ? row.doc : row;
        if (d._id === start) continue;
        if (d.namespace && d.contract && d.compiled) ids.push(d._id);
      }
      if (rows.length < 500) break;
      const last = rows[rows.length - 1];
      start = last._id ?? last.id;
    }
    return ids;
  }

  /**
   * `POST /h/streams`: state and meta for the requested streams. Volatile is
   * per node and is never served.
   */
  public async streams(
    requests: { id: string; rev?: string }[]
  ): Promise<{ docs: any[]; missing: { id: string; rev?: string }[] }> {
    const docs: any[] = [];
    const missing: { id: string; rev?: string }[] = [];
    for (const req of requests) {
      // A stream id only. A suffix (":volatile", ":stream", ":umid") would
      // read a different document, and a leading "_" reaches the database's
      // own documents.
      // The one suffix allowed is a contract's own data document, which is
      // in revsOut and so has to be fetchable; it has no meta
      const isData = typeof req.id === "string" && req.id.endsWith(":data");
      const base = isData ? req.id.slice(0, -":data".length) : req.id;
      if (!HybridApi.isStreamId(base)) {
        missing.push(req);
        continue;
      }
      const state = await safeGet(this.deps.db, req.id);
      if (!state || (req.rev && state._rev !== req.rev)) {
        missing.push(req);
        continue;
      }
      docs.push(state);
      if (isData) continue;
      const meta = await safeGet(this.deps.db, `${req.id}:stream`);
      if (meta) docs.push(meta);
    }
    return { docs, missing };
  }

  /** Stream ids are hashes or 0x addresses: no ":" suffix, no "_" internals */
  public static isStreamId(id: unknown): id is string {
    return (
      typeof id === "string" &&
      id.length > 0 &&
      id.length <= 128 &&
      /^[A-Za-z0-9.@-][A-Za-z0-9._@-]*$/.test(id)
    );
  }

  /** `GET /h/umid/:umid` */
  public async umid(umid: string): Promise<any | undefined> {
    if (!HybridApi.isStreamId(umid)) return undefined;
    return safeGet(this.deps.db, `${umid}:umid`);
  }

  /** `GET /h/attest/:umid`: this supernode's commit attestation */
  public async attest(umid: string): Promise<any | undefined> {
    if (!HybridApi.isStreamId(umid)) return undefined;
    return (await this.attestationFor(umid))?.attestation;
  }

  /** Signed attestations kept for the hybrids that ask at about the same time */
  private readonly signed = new Map<
    string,
    { at: number; attestation: any; nodes: any }
  >();
  private static readonly SIGNED_MAX = 2000;

  /**
   * This node's attestation for a committed umid, and the votes it was made
   * with. Commits from before attestations were made lazily have a stored
   * `attest:` document; every later one is signed here, from the facts the
   * commit kept in its `umid:` row, the first time it is asked for, and then
   * kept in memory for a while (the same umid is asked for by every hybrid
   * within moments). It is deterministic, so nothing is lost if it is made
   * again after the cache forgets it.
   */
  private async attestationFor(
    umid: string,
    rowKey?: string,
    get = safeGet
  ): Promise<{ attestation: any; nodes: any } | undefined> {
    const now = (this.deps.now ?? Date.now)();
    const kept = this.signed.get(umid);
    if (kept && now - kept.at < (this.deps.attestCacheSeconds ?? 120) * 1000) {
      return kept;
    }

    let made: { attestation: any; nodes: any } | undefined;
    const doc = await get(this.deps.events, `attest:${umid}`);
    if (doc) {
      const { _id, _rev, nodes, ...attestation } = doc;
      made = { attestation, nodes: nodes ?? {} };
    } else if (this.deps.attest) {
      const umidDoc = await get(this.deps.db, `${umid}:umid`);
      const ms = new Date(umidDoc?.umid?.$datetime).getTime();
      const row = await get(
        this.deps.events,
        rowKey ?? (Number.isFinite(ms) ? `umid:${ms},${umid}` : "")
      );
      if (umidDoc && row?.revsOut && row.umidDocHash) {
        const attestation = this.deps.attest(umid, umidDoc.umid?.$revs, {
          revsOut: row.revsOut,
          umidDocHash: row.umidDocHash,
          nodes: row.nodes ?? {},
        });
        if (attestation) made = { attestation, nodes: row.nodes ?? {} };
      }
    }
    if (!made) return undefined;

    if (this.signed.size >= HybridApi.SIGNED_MAX) {
      this.signed.delete(this.signed.keys().next().value as string);
    }
    this.signed.set(umid, { at: now, ...made });
    return made;
  }

  /** `GET /h/peers`: the registered, non-retired hybrids */
  public async peers(): Promise<any[]> {
    return (await this.deps.registry.list())
      .filter((h) => !h.retired)
      .map((h) => ({
        keyHash: h.keyHash,
        key: h.key,
        type: h.type,
        endpoints: h.endpoints,
        label: h.label,
      }));
  }

  private readonly walks = new Map<string, FeedWalk>();
  /** When a row could first not be read, and when last, by key */
  private readonly failing = new Map<string, { since: number; last: number }>();

  /**
   * Feed items after a cursor, oldest first: what this node committed, by
   * `<ms>,<umid>`.
   */
  public async feedSince(
    cursor: string,
    limit = 50
  ): Promise<{ cursor: string; item: ActiveDefinitions.IFeedItem }[]> {
    return (await this.walk(cursorSuffix(cursor || ""), limit)).items;
  }

  /**
   * The items after `start`, and whether the walk reached the last row.
   *
   * A row without facts has no item and is passed: a transaction this node
   * took from other nodes has one. It is keyed by when it was taken, a commit by
   * its `$datetime`, so a commit written a little later can come before it.
   * So only old rows are passed for good (`settled`). The others are
   * walked again every FEED_REWALK_MS, and before an item after them is sent.
   */
  private async walk(
    start: string,
    limit: number,
    /** Rows read at a time */
    size = limit
  ): Promise<{ items: { cursor: string; item: ActiveDefinitions.IFeedItem }[]; ended: boolean }> {
    const now = (this.deps.now ?? Date.now)();
    const items: { cursor: string; item: ActiveDefinitions.IFeedItem }[] = [];
    const w: FeedWalk = { ...(this.walks.get(start) ?? { settled: start, at: start, ended: 0 }) };
    if (w.ended && Math.abs(now - w.ended) >= FEED_REWALK_MS) {
      w.at = w.settled;
      w.ended = 0;
    }
    // Rows passed by an earlier call, which one written since can be among
    let again = w.ended > 0 && w.at > w.settled;
    let reached = false;
    let waiting = false;

    // Bounded per call, so a long run of rows without an item costs a few
    // pages a poll and is crossed over successive polls rather than all at once
    pages: for (let page = 0; page < FEED_SCAN_PAGES && items.length < limit && !waiting; page++) {
      const r = await this.deps.events.allDocs({
        startkey: `umid:${w.at}`,
        // allDocs swaps the last character for a high one, so this spans the prefix
        endkey: "umid:x",
        limit: size + 1,
        // To see in the page itself which rows have no facts
        include_docs: true,
      });
      // No answer is not the end
      if (!Array.isArray(r?.rows)) break;
      const keys: string[] = [];
      const plain: string[] = [];
      for (const row of r.rows) {
        const id: string = row._id ?? row.id;
        if (!id || cursorSuffix(id) <= w.at) continue;
        keys.push(id);
        // The store answers the documents themselves, or each under `doc`
        const doc = row.doc?._id === id ? row.doc : row;
        if (doc._rev && !doc.revsOut) plain.push(id);
      }
      if (!keys.length) {
        reached = true;
        w.ended ||= now;
        break;
      }

      const bare = await this.bareOf(plain);
      for (const key of keys.slice(0, size)) {
        if (items.length >= limit) break;
        const item = bare.has(key) ? "none" : await this.itemOf(key, now);
        if (item === "wait") {
          waiting = true;
          break;
        }
        if (item !== "none") {
          if (again) {
            again = false;
            w.at = w.settled;
            w.ended = 0;
            continue pages;
          }
          items.push({ cursor: key, item });
        }
        w.at = cursorSuffix(key);
        if (this.isOld(key, now)) w.settled = w.at;
      }
    }

    if (!items.length && w.at > start) {
      if (this.walks.size >= 256 && !this.walks.has(start)) {
        this.walks.delete(this.walks.keys().next().value as string);
      }
      this.walks.set(start, w);
    }
    return { items, ended: reached };
  }

  /**
   * Which of these rows, all without facts, have no item. Releases before 5.3.0
   * kept a commit's attestation in a document of its own: one read tells for all.
   * Without an answer to it none is known, and each is read by itself.
   */
  private async bareOf(keys: string[]): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const attestId = (key: string) => `attest:${cursorSuffix(key).split(",").slice(1).join(",")}`;
    const r = await this.deps.events.allDocs({ keys: keys.map(attestId), include_docs: false });
    if (!Array.isArray(r?.rows)) return new Set();
    const held = new Set(r.rows.map((row: any) => row._id ?? row.id));
    return new Set(keys.filter((key) => !held.has(attestId(key))));
  }

  private get graceMs(): number {
    return (this.deps.attestGraceSeconds ?? 120) * 1000;
  }

  /** True once no row is written before this one any more */
  private isOld(key: string, now: number): boolean {
    const ms = Number(cursorSuffix(key).split(",")[0]);
    return Number.isFinite(ms) && now - ms > this.graceMs;
  }

  /**
   * The item of a row; "none" when it has none and never will; "wait" when it
   * cannot be told yet. Waited for no longer than the grace, rather than
   * hold every hybrid behind it for good.
   */
  private async itemOf(key: string, now: number): Promise<ActiveDefinitions.IFeedItem | "none" | "wait"> {
    let item: ActiveDefinitions.IFeedItem | "none" | "later";
    try {
      item = await this.buildItem(key);
      this.failing.delete(key);
    } catch (e) {
      const before = this.failing.get(key);
      // With no feed asking in between, it is not known to have failed all along
      const since = before && now - before.last <= FAILING_GAP_MS ? before.since : now;
      if (now - since <= this.graceMs) {
        if (this.failing.size >= 256 && !this.failing.has(key)) {
          this.failing.delete(this.failing.keys().next().value as string);
        }
        this.failing.set(key, { since, last: now });
        return "wait";
      }
      this.failing.delete(key);
      ActiveLogger.warn(`Hybrid feed: ${key} passed, it could not be read: ${(e as Error)?.message ?? e}`);
      return "none";
    }
    if (item !== "later") return item;
    return this.isOld(key, now) ? "none" : "wait";
  }

  /** "none": the row was read and has no facts. "later": it has, but an item cannot be made of them */
  private async buildItem(
    key: string
  ): Promise<ActiveDefinitions.IFeedItem | "none" | "later"> {
    const umid = cursorSuffix(key).split(",").slice(1).join(",");
    const umidDoc = await readOrFail(this.deps.db, `${umid}:umid`);
    const attest = await this.attestationFor(umid, key, readOrFail);
    if (!umidDoc || !attest) {
      return attest || (await readOrFail(this.deps.events, key))?.revsOut ? "later" : "none";
    }
    const a = attest.attestation;
    return {
      umid,
      outcome: "committed",
      umidDoc,
      $revs: umidDoc.umid?.$revs,
      revsOut: a.revsOut,
      streams: umidDoc.streams,
      nodes: attest.nodes ?? {},
      attestation: {
        node: a.node,
        umid,
        outcome: a.outcome,
        revsOut: a.revsOut,
        umidDocHash: a.umidDocHash,
        sig: a.sig,
      },
    };
  }
}

/**
 * Registered hybrids, read from their registry streams (`default/hybrid`).
 * There is no shared index stream, so `list` scans for registry-typed state
 * documents and keeps the answer briefly.
 */
export class LedgerHybridRegistry implements HybridRegistry {
  private cached?: { at: number; list: (RegisteredHybrid & { keyHash: string })[] };

  constructor(
    private db: HybridDb,
    private listTtlMs = 30_000
  ) {}

  private static fromState(state: any): RegisteredHybrid | undefined {
    if (state?.type !== "default.activeledger.hybrid" || !state.key) return undefined;
    return {
      key: state.key,
      type: state.keyType ?? "rsa",
      endpoints: state.endpoints ?? [],
      label: state.label,
      retired: !!state.retired,
    };
  }

  /**
   * Was this stream created by `default/hybrid`? Any contract can create a
   * stream with this deterministic id and write whatever state it likes, so
   * the state alone proves nothing: the transaction that created the stream
   * (named by its meta) must be a `default/hybrid` one.
   */
  private async createdByRegistry(id: string): Promise<boolean> {
    const meta = await safeGet(this.db, `${id}:stream`);
    if (!meta?.origin) return false;
    const origin = await safeGet(this.db, `${meta.origin}:umid`);
    const tx = origin?.umid?.$tx;
    return tx?.$namespace === "default" && tx?.$contract === "hybrid";
  }

  public async lookup(hash: string): Promise<RegisteredHybrid | undefined> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    const id = ActiveCrypto.hybridStreamIdFromKeyHash(hash);
    const entry = LedgerHybridRegistry.fromState(await safeGet(this.db, id));
    // The stream id is derived from the hash, so it must hold that key
    if (!entry || ActiveCrypto.keyHash(entry.key) !== hash) return undefined;
    return (await this.createdByRegistry(id)) ? entry : undefined;
  }

  public async list(): Promise<(RegisteredHybrid & { keyHash: string })[]> {
    if (this.cached && Date.now() - this.cached.at < this.listTtlMs) {
      return this.cached.list;
    }
    const list: (RegisteredHybrid & { keyHash: string })[] = [];
    let start: string | undefined;
    for (;;) {
      const r = await this.db.allDocs({
        ...(start ? { startkey: start } : {}),
        limit: 500,
        include_docs: true,
      });
      const rows: any[] = r?.rows ?? [];
      for (const row of rows) {
        const doc = row.doc ?? row;
        if (doc?._id === start) continue;
        const entry = LedgerHybridRegistry.fromState(doc);
        if (
          entry &&
          ActiveCrypto.hybridStreamId(entry.key) === doc._id &&
          (await this.createdByRegistry(doc._id))
        ) {
          list.push({ ...entry, keyHash: ActiveCrypto.keyHash(entry.key) });
        }
      }
      if (rows.length < 500) break;
      start = rows[rows.length - 1]._id ?? rows[rows.length - 1].id;
    }
    this.cached = { at: Date.now(), list };
    return list;
  }
}
