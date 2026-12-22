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
    if (segs[1] === "_all_docs") {
      const options = listOptions(req.query);
      if ("error" in options) return { status: 400, body: options };
      if (named(options.startkey) || named(options.endkey)) return { status: 403, body: { error: "volatile data is hidden on this node" } };
      const rows = options.include_docs ? await this.pageOfDocs(db, options) : await db.allDocs(options).then((page: any) => (Array.isArray(page?.rows) ? page.rows : []));
      if (rows === null) return { status: 502, body: { error: "answer too large" } };
      const kept = rows.filter((r: any) => !(named(r?.id) || named(r?.key) || named(r?._id) || named(r?.doc?._id)));
      return { status: 200, body: { rows: kept, ...(volatile ? {} : { hiddenVolatile: rows.length - kept.length }) } };
    }
    if (req.query) return { status: 400, body: { error: "no query is accepted here" } };
    const id = segs[1];
    if (!documentId(id)) return { status: 400, body: { error: "not a document id" } };
    if (named(id)) return { status: 403, body: { error: "volatile data is hidden on this node" } };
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
