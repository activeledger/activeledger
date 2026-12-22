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


import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import { randomBytes } from "crypto";
import { ContractScope, StoreViewAuth } from "@activeledger/activeutilities";

/** The store client calls the view uses, and no others: it cannot write */
export interface StoreViewDb {
  info(): Promise<any>;
  allDocs(options?: any): Promise<any>;
  get(id: string): Promise<any>;
}

export interface StoreViewOptions {
  /** The node's own databases by name (ledger, events, errors) */
  dbs: () => Record<string, StoreViewDb>;
  /** dashboard.storeView and dashboard.enabled */
  enabled: () => boolean;
  /** dashboard.exposeVolatile */
  volatile: () => boolean;
  /** The file holding the secret (owner/storeview.key) */
  keyFile: () => string;
  /** The node's API port, for the audience */
  port: () => number | string;
  now?: () => number;
  /** The events database's name (db.event) and the rows held for Live, when the node serves them */
  live?: { db: () => string; rows: StoreViewLive };
}

export interface StoreViewRequest {
  method: string;
  /** The path, from /a/storeview/ on */
  path: string;
  /** The query, without "?" */
  query: string;
  remoteLoopback: boolean;
  /** What says the request came through a proxy (a Forwarded, X-Forwarded-For, X-Real-IP or Via header, or PROXY protocol), if anything */
  forwardedBy?: string;
  time?: string;
  nonce?: string;
  signature?: string;
}

export interface StoreViewAnswer {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export const STOREVIEW_PREFIX = "/a/storeview/";
/** Rows a page may ask for */
export const STOREVIEW_MAX_ROWS = 201;
/** Largest answer sent: the same as the agent takes from the store directly (MAX_RESPONSE_BYTES in the agent's proxy.ts) */
export const STOREVIEW_MAX_BYTES = 2 * 1024 * 1024;
/** Longest id or range bound */
export const STOREVIEW_MAX_KEY = 512;
/** How long one read may take before the answer is 504 */
export const STOREVIEW_READ_MS = 5000;
/** Reads in progress at once; more are answered 503 */
export const STOREVIEW_MAX_INFLIGHT = 8;
/** Documents read from the store at a time for a page with include_docs, so the answer is measured as it grows */
export const STOREVIEW_DOCS_CHUNK = 50;
/**
 * Ids the store answers with something other than a document (GET
 * /<db>/events is its change stream, which never ends), refused like the
 * agent's own explorer refuses them (packages/agent/src/proxy.ts)
 */
export const STOREVIEW_RESERVED_IDS = new Set(["events", "umids", "transactions"]);
/** Kept for more than twice the signature window, so a request cannot outlive its nonce */
const NONCE_MS = 125000;
const MAX_NONCES = 10000;
const RATE_PER_SECOND = 20;
const RATE_BURST = 40;

/**
 * The agent's read-only view of this node's three databases, on the API
 * port: loopback only, off unless dashboard.storeView is true, every request
 * signed with the secret in owner/storeview.key (time, one-time nonce, this
 * node's port as audience) and every answer signed back. Only info, a page
 * of _all_docs and one document; each query value is rebuilt, none passed
 * through. Volatile ids and ranges are refused, and volatile rows dropped,
 * unless dashboard.exposeVolatile is true.
 */
export class StoreView {
  private nonces = new Map<string, number>();
  private tokens = RATE_BURST;
  private filled = 0;
  private key = { file: "", stamp: "", read: 0, secret: null as string | null, problem: "" };
  private inflight = 0;
  /** Requests signed before this (the node's start) are refused: their nonces may have been used before a restart */
  private started: number;

  constructor(private options: StoreViewOptions) {
    this.started = this.now();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * The secret, read again when the file changes (checked at most once a
   * second). Not used when the file is a link, is not owned by the node's
   * user, or can be read or written by others: problem then says why.
   */
  private secret(): { secret: string | null; problem: string } {
    const file = this.options.keyFile();
    const now = this.now();
    if (file === this.key.file && now - this.key.read < 1000) return this.key;
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const st = fs.fstatSync(fd);
      const stamp = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;
      if (file !== this.key.file || stamp !== this.key.stamp) {
        let problem = "";
        if (!st.isFile()) problem = `${file} is not a plain file`;
        else if (typeof process.getuid === "function" && st.uid !== process.getuid()) problem = `${file} is not owned by the node's user`;
        else if (st.mode & 0o007) problem = `${file} can be read or written by others (mode ${(st.mode & 0o777).toString(8)}); set it to 0640`;
        const text = problem ? "" : fs.readFileSync(fd, "utf8").trim();
        this.key = { file, stamp, read: now, secret: !problem && StoreViewAuth.validSecret(text) ? text : null, problem };
      } else {
        this.key.read = now;
      }
    } catch (e: any) {
      const problem = e?.code === "ELOOP" ? `${file} is a link` : "";
      this.key = { file, stamp: "", read: now, secret: null, problem };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return this.key;
  }

  private rateOk(): boolean {
    const now = this.now();
    this.tokens = Math.min(RATE_BURST, this.tokens + ((now - this.filled) / 1000) * RATE_PER_SECOND);
    this.filled = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }

  /** Accepts a nonce once while it is kept; false when used or the list is full */
  private freshNonce(nonce: string): boolean {
    const now = this.now();
    for (const [n, at] of this.nonces) {
      if (now - at < NONCE_MS) break;
      this.nonces.delete(n);
    }
    if (this.nonces.has(nonce) || this.nonces.size >= MAX_NONCES) return false;
    this.nonces.set(nonce, now);
    return true;
  }

  public async handle(req: StoreViewRequest): Promise<StoreViewAnswer> {
    const plain = (status: number, error: string): StoreViewAnswer => ({ status, body: JSON.stringify({ error }), headers: {} });
    // Like any unknown route to a caller that is not on this machine: nothing is said about the view or its settings
    if (!req.remoteLoopback || !this.options.enabled()) return plain(404, "Not Found");
    // A proxy on this machine would make every caller look local
    if (req.forwardedBy) return plain(403, `the store view does not answer through a proxy (${req.forwardedBy}); the agent must use the node's own loopback address`);
    const { secret, problem } = this.secret();
    if (problem) return plain(503, `the store view key is not used: ${problem}`);
    if (!secret) return plain(503, "the store view has no key; the node writes owner/storeview.key at start");
    const time = Number(req.time);
    const nonce = String(req.nonce ?? "");
    const pathWithQuery = `${STOREVIEW_PREFIX}${req.path}${req.query ? `?${req.query}` : ""}`;
    const audience = StoreViewAuth.audience(this.options.port());
    if (
      !Number.isFinite(time) ||
      Math.abs(this.now() - time) > StoreViewAuth.WINDOW_MS ||
      time < this.started ||
      !/^[0-9a-f]{16,64}$/.test(nonce) ||
      !StoreViewAuth.same(req.signature, StoreViewAuth.signRequest(secret, audience, time, nonce, req.method, pathWithQuery))
    ) {
      return plain(401, "not signed with this node's store view key");
    }
    // Counted after the signature (an HMAC, cheap), so another local process cannot use up the agent's rate
    if (!this.rateOk()) return plain(429, "too many store view requests");
    if (!this.freshNonce(nonce)) return plain(401, "nonce already used");
    const sign = (status: number, body: string): StoreViewAnswer => ({ status, body, headers: { "x-storeview-reply": StoreViewAuth.signReply(secret, nonce, status, body) } });
    // A slow read keeps its place until it ends, even after its caller was answered
    if (this.inflight >= STOREVIEW_MAX_INFLIGHT) return sign(503, JSON.stringify({ error: "the store view is busy; try again in a moment" }));
    this.inflight++;
    const work = this.read(req).finally(() => this.inflight--);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<{ status: number; body: any }>((resolve) => {
      timer = setTimeout(() => resolve({ status: 504, body: { error: "the store did not answer in time" } }), STOREVIEW_READ_MS);
    });
    const answer = await Promise.race([work, late])
      .catch((): { status: number; body: any } => ({ status: 502, body: { error: "the store could not be read" } }))
      .finally(() => clearTimeout(timer));
    let body = JSON.stringify(answer.body);
    let status = answer.status;
    if (Buffer.byteLength(body) > STOREVIEW_MAX_BYTES) {
      status = 502;
      body = JSON.stringify({ error: "answer too large" });
    }
    return sign(status, body);
  }

  private async read(req: StoreViewRequest): Promise<{ status: number; body: any }> {
    if (req.method !== "GET") return { status: 405, body: { error: "read only" } };
    const dbs = this.options.dbs();
    const volatile = this.options.volatile();
    const named = (v: unknown) => !volatile && typeof v === "string" && ContractScope.mentionsVolatileSquashed(v);
    const parts = req.path.split("/");
    let segs: string[];
    try {
      segs = parts.map((p) => decodeURIComponent(p));
    } catch {
      return { status: 400, body: { error: "bad path" } };
    }
    if (segs.length === 1 && segs[0] === "_all_dbs") {
      if (req.query) return { status: 400, body: { error: "no query is accepted here" } };
      return { status: 200, body: Object.keys(dbs) };
    }
    const db = Object.prototype.hasOwnProperty.call(dbs, segs[0]) ? dbs[segs[0]] : undefined;
    if (!db) return { status: 404, body: { error: "not one of this node's databases" } };
    if (segs.length === 1) {
      if (req.query) return { status: 400, body: { error: "no query is accepted here" } };
      const info = await db.info();
      return { status: 200, body: { db_name: segs[0], doc_count: info?.doc_count ?? null, data_size: Number(info?.data_size) || 0 } };
    }
    if (segs.length !== 2 || !segs[1]) return { status: 404, body: { error: "not found" } };
    if (segs[1] === "_live" && this.options.live) {
      // Said in its own field, so the agent can tell it from a node without Live rows
      if (segs[0] !== this.options.live.db()) return { status: 400, body: { error: `Live rows are read from the events database, ${this.options.live.db() || "(none)"}`, live: "not this database" } };
      const since = liveSince(req.query);
      if (since === null) return { status: 400, body: { error: "since must be the cursor the last answer gave" } };
      return { status: 200, body: this.options.live.rows.read(since, volatile) };
    }
    if (segs[1] === "_all_docs") {
      const options = listOptions(req.query);
      if ("error" in options) return { status: 400, body: options };
      if (named(options.startkey) || named(options.endkey)) return { status: 403, body: { error: "volatile data is blocked on this node" } };
      const rows = options.include_docs ? await this.pageOfDocs(db, options) : await db.allDocs(options).then((page: any) => (Array.isArray(page?.rows) ? page.rows : []));
      if (rows === null) return { status: 502, body: { error: "answer too large" } };
      const kept = rows.filter((r: any) => !(named(r?.id) || named(r?.key) || named(r?._id) || named(r?.doc?._id)));
      // Not counted: a count for a narrow range would say whether a volatile document exists
      return { status: 200, body: { rows: kept } };
    }
    if (req.query) return { status: 400, body: { error: "no query is accepted here" } };
    const id = segs[1];
    if (!documentId(id)) return { status: 400, body: { error: "not a document id" } };
    if (named(id)) return { status: 403, body: { error: "volatile data is blocked on this node" } };
    const doc = await db.get(id).catch(() => undefined);
    // The store answers a missing id with a marker ({ notFound: true }), not a document
    if (!doc || typeof doc !== "object" || doc.error || typeof doc._id !== "string") return { status: 404, body: { error: "not_found" } };
    return { status: 200, body: doc };
  }

  /**
   * A page with include_docs, going up, read STOREVIEW_DOCS_CHUNK rows at a
   * time from where the last chunk ended, and measured as it grows: null once
   * it is larger than an answer may be, without reading the rest. Each chunk
   * starts at the last id read (the store's startkey is included) and keeps
   * only the ids after it. (Going down, the store's endkey is not exact, so
   * listOptions allows one chunk only.) The store's rows here are the
   * documents themselves.
   */
  private async pageOfDocs(db: StoreViewDb, options: ListOptions): Promise<any[] | null> {
    const idOf = (row: any): string | undefined => (typeof row?.id === "string" ? row.id : typeof row?._id === "string" ? row._id : undefined);
    const rows: any[] = [];
    let bytes = 0;
    let after: string | undefined;
    while (rows.length < options.limit) {
      const want = Math.min(STOREVIEW_DOCS_CHUNK, options.limit - rows.length);
      const ask = after === undefined ? { ...options, limit: want } : { ...options, startkey: after, limit: want + 1 };
      const page = await db.allDocs(ask);
      const raw: any[] = Array.isArray(page?.rows) ? page.rows : [];
      const from = after;
      const got = (from === undefined ? raw : raw.filter((r) => (idOf(r) ?? "") > from)).slice(0, want);
      for (const row of got) {
        bytes += Buffer.byteLength(JSON.stringify(row) ?? "");
        if (bytes > STOREVIEW_MAX_BYTES) return null;
        rows.push(row);
      }
      const last = idOf(got[got.length - 1]);
      if (raw.length < ask.limit || !got.length || last === undefined || options.descending) break;
      after = last;
    }
    return rows;
  }
}

/**
 * An id the view reads: not a store route (reserved or starting with "_"),
 * not "." or "..", no separator, query or fragment mark, control character
 * or percent escape once decoded, and not too long.
 */
export const documentId = (id: string): boolean =>
  !!id &&
  id.length <= STOREVIEW_MAX_KEY &&
  !id.startsWith("_") &&
  !STOREVIEW_RESERVED_IDS.has(id.toLowerCase()) &&
  id !== "." &&
  id !== ".." &&
  !/[\/\\#?\u0000-\u001f\u007f]/.test(id) &&
  !/%[0-9a-f]{2}/i.test(id);

export type ListOptions = { startkey?: string; endkey?: string; limit: number; include_docs?: true; descending?: true };

/** A page's options, rebuilt from the query: JSON string bounds, a capped limit, two flags; anything else refused */
export const listOptions = (query: string): ListOptions | { error: string } => {
  const out: ListOptions = { limit: 50 };
  for (const [k, v] of new URLSearchParams(query)) {
    if (k === "startkey" || k === "endkey") {
      let bound: unknown;
      try {
        bound = JSON.parse(v);
      } catch {
        return { error: `${k} must be a JSON string` };
      }
      if (typeof bound !== "string" || bound.length > STOREVIEW_MAX_KEY) return { error: `${k} must be a JSON string of at most ${STOREVIEW_MAX_KEY} characters` };
      out[k] = bound;
    } else if (k === "limit") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > STOREVIEW_MAX_ROWS) return { error: `limit must be a whole number from 1 to ${STOREVIEW_MAX_ROWS}` };
      out.limit = n;
    } else if (k === "include_docs" || k === "descending") {
      if (v === "true") out[k] = true;
      else if (v !== "false") return { error: `${k} must be true or false` };
    } else {
      return { error: `${k} is not accepted` };
    }
  }
  if (out.include_docs && out.descending && out.limit > STOREVIEW_DOCS_CHUNK) return { error: `limit must be at most ${STOREVIEW_DOCS_CHUNK} for documents in descending order` };
  return out;
};

/** Rows held for the agent's Live tab; older ones are dropped and counted as missed */
export const STOREVIEW_LIVE_ROWS = 1000;
/** Rows in one answer; the agent asks again at once for the rest */
export const STOREVIEW_LIVE_PAGE = 200;
/** Bytes of rows in one answer, under the answer cap */
export const STOREVIEW_LIVE_PAGE_BYTES = 1024 * 1024;
/** The store's event stream is closed this long after the agent last asked */
export const STOREVIEW_LIVE_IDLE_MS = 30000;
/** Wait before opening the stream again after it failed, doubled each time up to STOREVIEW_LIVE_RETRY_MAX_MS */
export const STOREVIEW_LIVE_RETRY_MS = 3000;
export const STOREVIEW_LIVE_RETRY_MAX_MS = 30000;
/** Longest stream event parsed; a longer one is kept by its id alone, without labels, so the node does not parse large event data */
export const STOREVIEW_LIVE_EVENT_BYTES = 64 * 1024;
const LIVE_TEXT = 512;
const LIVE_STREAMS = 64;
const LIVE_NODES = 256;

/** Opens the store's event stream, calling `row` for each row (data null when it was too large to parse) and `state` when it opens or fails */
export type LiveOpener = (row: (id: string, data: string | null) => void, state: (s: "open" | "error", reason?: string) => void) => { close(): void };

/** `since=<epoch>-<seq>`, or nothing; null when it is anything else */
export const liveSince = (query: string): { epoch: string; seq: number } | undefined | null => {
  if (!query) return undefined;
  const m = /^since=([0-9a-f]{16})-(\d{1,15})$/.exec(query);
  return m ? { epoch: m[1], seq: Number(m[2]) } : null;
};

/**
 * What Live shows of a row, and nothing else: the labels, the streams a
 * commit wrote (names only) and the votes (yes or no only). Event data, the
 * transaction and signatures stay on the node.
 */
export const liveDoc = (doc: any): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!doc || typeof doc !== "object") return out;
  // A label too long is left out, never cut; whether the row names volatile data is decided on the whole text (liveRowVolatile)
  for (const k of ["name", "event", "contract", "phase", "to"]) if (typeof doc[k] === "string" && doc[k].length <= LIVE_TEXT) out[k] = doc[k];
  if (doc.revsOut && typeof doc.revsOut === "object") {
    out.revsOut = Object.fromEntries(
      Object.keys(doc.revsOut)
        .filter((s) => s.length <= LIVE_TEXT)
        .slice(0, LIVE_STREAMS)
        .map((s) => [s, 1])
    );
  }
  if (doc.nodes && typeof doc.nodes === "object") {
    out.nodes = Object.fromEntries(Object.values(doc.nodes).slice(0, LIVE_NODES).map((n: any, i) => [String(i), { vote: n?.vote === true ? true : n?.vote === false ? false : null }]));
  }
  return out;
};

/**
 * Whether a Live row is kept back while volatile data is not exposed,
 * decided on the row as the store sent it, before anything is cut or left
 * out: its id, a label, the resend target or any stream it wrote names
 * volatile data, or a resend target or stream name is too long to keep
 * whole (treated as volatile, so a commit is never sent without one of its
 * streams).
 */
export const liveRowVolatile = (id: string, doc: any): boolean => {
  const names = (v: unknown) => typeof v === "string" && ContractScope.mentionsVolatileSquashed(v);
  if (names(id)) return true;
  if (!doc || typeof doc !== "object") return false;
  if (["name", "event", "contract", "phase", "to"].some((k) => names(doc[k]))) return true;
  if (typeof doc.to === "string" && doc.to.length > LIVE_TEXT) return true;
  const streams = doc.revsOut && typeof doc.revsOut === "object" ? Object.keys(doc.revsOut) : [];
  return streams.some((s) => s.length > LIVE_TEXT || names(s));
};

/**
 * The rows the node's store streams from its events database (the same
 * stream the agent reads in direct mode), reduced by liveDoc and held in a
 * ring of STOREVIEW_LIVE_ROWS for the agent to ask for by cursor. The stream
 * is opened when the agent first asks and closed STOREVIEW_LIVE_IDLE_MS
 * after it last asked, when the rows are dropped. A cursor names this
 * process (epoch) and the last row the agent was given (seq).
 */
export class StoreViewLive {
  private rows: Array<{ seq: number; id: string; doc: Record<string, unknown>; volatile: boolean }> = [];
  private seq = 0;
  public readonly epoch = randomBytes(8).toString("hex");
  private stream?: { close(): void };
  private open = false;
  private reason = "";
  private failures = 0;
  private retry?: any;
  private idle?: any;
  /** What the stream was opened for (the store's address and the events database) */
  private openedFor = "";

  /**
   * `target` names what the stream reads (db.url and db.event); when it
   * changes (a reload), the stream is closed and opened again for the new
   * one. `timers` is there for tests.
   */
  constructor(
    private opener: LiveOpener,
    private target: () => string = () => "",
    private timers: { set: (fn: () => void, ms: number) => any; clear: (t: any) => void } = { set: setTimeout, clear: clearTimeout }
  ) {}

  /** Whether the store's stream is held open now (for tests and the node's status) */
  public get streaming(): boolean {
    return this.stream !== undefined || this.retry !== undefined;
  }

  /**
   * Rows after `since`, at most STOREVIEW_LIVE_PAGE and about
   * STOREVIEW_LIVE_PAGE_BYTES, with the cursor to ask from next. With no
   * cursor, or one from another node process, nothing is returned (Live
   * shows what arrives after it starts) and the cursor starts now. `missed`
   * counts rows dropped from the ring before they were asked for.
   */
  public read(since: { epoch: string; seq: number } | undefined, volatile: boolean) {
    this.touch();
    const state = { open: this.open, ...(this.open || !this.reason ? {} : { reason: this.reason }) };
    if (!since || since.epoch !== this.epoch || since.seq > this.seq) {
      return { cursor: `${this.epoch}-${this.seq}`, rows: [], ...state, ...(since ? { reset: true } : {}) };
    }
    const after = this.rows.filter((r) => r.seq > since.seq);
    const missed = Math.max(0, (after[0]?.seq ?? this.seq + 1) - since.seq - 1);
    const rows: Array<{ id: string; doc: Record<string, unknown> }> = [];
    let bytes = 0;
    let last = since.seq;
    for (const r of after) {
      if (rows.length >= STOREVIEW_LIVE_PAGE || bytes > STOREVIEW_LIVE_PAGE_BYTES) break;
      last = r.seq;
      // Blocked, not masked: a row that names volatile data anywhere does not leave the node
      if (!volatile && r.volatile) continue;
      const row = { id: r.id, doc: r.doc };
      bytes += Buffer.byteLength(JSON.stringify(row));
      rows.push(row);
    }
    return { cursor: `${this.epoch}-${last}`, rows, ...state, ...(last < this.seq ? { more: true } : {}), ...(missed ? { missed } : {}) };
  }

  /** Closes the stream and drops the rows */
  public close(): void {
    if (this.idle) this.timers.clear(this.idle);
    this.idle = undefined;
    this.closeStream();
  }

  /** Closes the store's stream (and any retry) and drops the rows; the idle timer is left alone */
  private closeStream(): void {
    if (this.retry) this.timers.clear(this.retry);
    this.retry = undefined;
    this.stream?.close();
    this.stream = undefined;
    this.open = false;
    this.reason = "";
    this.failures = 0;
    this.rows = [];
  }

  private touch(): void {
    if (this.idle) this.timers.clear(this.idle);
    this.idle = this.timers.set(() => this.close(), STOREVIEW_LIVE_IDLE_MS);
    this.idle?.unref?.();
    // After a reload that moved the store or renamed the events database, the old stream reads the wrong one
    if ((this.stream || this.retry) && this.target() !== this.openedFor) this.closeStream();
    if (!this.stream && !this.retry) this.connect();
  }

  private connect(): void {
    this.retry = undefined;
    this.openedFor = this.target();
    const stream = this.opener(
      (id, data) => {
        if (this.stream !== stream || !id || id.length > LIVE_TEXT) return;
        let doc: any = {};
        if (data !== null) {
          try {
            doc = JSON.parse(data);
          } catch {
            return;
          }
        }
        // A row too large to parse cannot be checked, so it is kept back like a volatile one
        this.rows.push({ seq: ++this.seq, id, doc: liveDoc(doc), volatile: data === null || liveRowVolatile(id, doc) });
        if (this.rows.length > STOREVIEW_LIVE_ROWS) this.rows.splice(0, this.rows.length - STOREVIEW_LIVE_ROWS);
      },
      (s, reason) => {
        if (this.stream !== stream) return;
        if (s === "open") {
          this.open = true;
          this.reason = "";
          this.failures = 0;
          return;
        }
        stream.close();
        this.stream = undefined;
        this.open = false;
        this.reason = reason || "the store ended its event stream";
        // Opened again while the agent keeps asking; the idle timer stops this
        const wait = Math.min(STOREVIEW_LIVE_RETRY_MAX_MS, STOREVIEW_LIVE_RETRY_MS * 2 ** this.failures++);
        this.retry = this.timers.set(() => this.connect(), wait);
        this.retry?.unref?.();
      }
    );
    this.stream = stream;
  }
}

/**
 * Reads server-sent events chunk by chunk, calling `row` with each event's
 * id and data, or with null data when the event was over `max` (kept by its
 * id alone). After a line too long to keep, the rest of that line is
 * discarded up to its end, so its data cannot be read as a field.
 */
export const liveEventReader = (row: (id: string, data: string | null) => void, max = STOREVIEW_LIVE_EVENT_BYTES): ((chunk: string) => void) => {
  let buffer = "";
  let id = "";
  let data = "";
  let skipping = false;
  let resync = false;
  return (chunk: string) => {
    buffer += chunk;
    if (resync) {
      const end = buffer.indexOf("\n");
      if (end < 0) return void (buffer = "");
      buffer = buffer.slice(end + 1);
      resync = false;
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        if (skipping && id) row(id, null);
        else if (!skipping && data) row(id, data);
        id = data = "";
        skipping = false;
      } else if (line.startsWith("id:")) id = line.slice(3).trim().slice(0, LIVE_TEXT + 1);
      else if (line.startsWith("data:") && !skipping) {
        data += line.slice(5);
        if (data.length > max) {
          data = "";
          skipping = true;
        }
      }
    }
    if (buffer.length > max) {
      buffer = data = "";
      skipping = true;
      resync = true;
    }
  };
};

/**
 * The store's event stream (`GET /<events db>/events?also=umid,fail,resent`,
 * server-sent events, live only) at the node's own store address, as the
 * agent reads it in direct mode. A store that has not answered within
 * `connectMs` is reported as an error.
 */
export const storeEventStream = (url: () => string, database: () => string, connectMs = 10000): LiveOpener => (row, state) => {
  let closed = false;
  let failed = false;
  const fail = (reason: string) => {
    if (closed || failed) return;
    failed = true;
    clearTimeout(timer);
    state("error", reason);
  };
  let req: http.ClientRequest | undefined;
  const timer = setTimeout(() => {
    fail("the store did not answer in time");
    req?.destroy();
  }, connectMs);
  timer.unref?.();
  try {
    const base = new URL(url());
    if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error(`db.url is not http or https`);
    const target = new URL(`${base.pathname.replace(/\/$/, "")}/${encodeURIComponent(database())}/events?also=umid,fail,resent`, base);
    req = (base.protocol === "https:" ? https : http).get(target, { headers: { accept: "text/event-stream" } }, (res) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        res.resume();
        return fail(`the store answered ${res.statusCode}`);
      }
      state("open");
      res.setEncoding("utf8");
      const read = liveEventReader((id, data) => closed || row(id, data));
      res.on("data", read);
      res.on("end", () => fail("the store ended its event stream"));
      res.on("error", (e) => fail(`the store's event stream failed: ${e.message}`));
    });
    req.on("error", (e: any) => fail(`the store's event stream could not be opened (${e?.code ?? e?.message})`));
  } catch (e: any) {
    setImmediate(() => fail(`the store's event stream could not be opened: ${e?.message}`));
  }
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      req?.destroy();
    },
  };
};
