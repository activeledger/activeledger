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
/** Largest answer sent */
export const STOREVIEW_MAX_BYTES = 4 * 1024 * 1024;
/** Longest id or range bound */
export const STOREVIEW_MAX_KEY = 512;
const NONCE_MS = 60000;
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
  private key = { file: "", mtime: -1, read: 0, secret: null as string | null };

  constructor(private options: StoreViewOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The secret, read again when the file changes (checked at most once a second) */
  private secret(): string | null {
    const file = this.options.keyFile();
    const now = this.now();
    if (file === this.key.file && now - this.key.read < 1000) return this.key.secret;
    this.key.read = now;
    try {
      const st = fs.statSync(file);
      if (file !== this.key.file || st.mtimeMs !== this.key.mtime) {
        const text = fs.readFileSync(file, "utf8").trim();
        this.key = { file, mtime: st.mtimeMs, read: now, secret: StoreViewAuth.validSecret(text) ? text : null };
      }
    } catch {
      this.key = { file, mtime: -1, read: now, secret: null };
    }
    return this.key.secret;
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
    // Nothing is said about the secret or the settings to a caller that is not on this machine
    if (!req.remoteLoopback) return plain(403, "Forbidden");
    if (!this.options.enabled()) return plain(404, "Not Found");
    const secret = this.secret();
    if (!secret) return plain(503, "the store view has no key; the node writes owner/storeview.key at start");
    const time = Number(req.time);
    const nonce = String(req.nonce ?? "");
    const pathWithQuery = `${STOREVIEW_PREFIX}${req.path}${req.query ? `?${req.query}` : ""}`;
    const audience = StoreViewAuth.audience(this.options.port());
    if (
      !Number.isFinite(time) ||
      Math.abs(this.now() - time) > StoreViewAuth.WINDOW_MS ||
      !/^[0-9a-f]{16,64}$/.test(nonce) ||
      !StoreViewAuth.same(req.signature, StoreViewAuth.signRequest(secret, audience, time, nonce, req.method, pathWithQuery))
    ) {
      return plain(401, "not signed with this node's store view key");
    }
    // Counted after the signature (an HMAC, cheap), so another local process cannot use up the agent's rate
    if (!this.rateOk()) return plain(429, "too many store view requests");
    if (!this.freshNonce(nonce)) return plain(401, "nonce already used");
    const answer = await this.read(req).catch((): { status: number; body: any } => ({ status: 502, body: { error: "the store could not be read" } }));
    let body = JSON.stringify(answer.body);
    let status = answer.status;
    if (Buffer.byteLength(body) > STOREVIEW_MAX_BYTES) {
      status = 502;
      body = JSON.stringify({ error: "answer too large" });
    }
    return { status, body, headers: { "x-storeview-reply": StoreViewAuth.signReply(secret, nonce, status, body) } };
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
      const page = await db.allDocs(options);
      const rows = Array.isArray(page?.rows) ? page.rows : [];
      const kept = rows.filter((r: any) => !(named(r?.id) || named(r?.key) || named(r?._id) || named(r?.doc?._id)));
      return { status: 200, body: { rows: kept, ...(volatile ? {} : { hiddenVolatile: rows.length - kept.length }) } };
    }
    if (req.query) return { status: 400, body: { error: "no query is accepted here" } };
    const id = segs[1];
    if (id.length > STOREVIEW_MAX_KEY || id.startsWith("_")) return { status: 400, body: { error: "not a document id" } };
    if (named(id)) return { status: 403, body: { error: "volatile data is hidden on this node" } };
    const doc = await db.get(id).catch(() => undefined);
    // The store answers a missing id with a marker ({ notFound: true }), not a document
    if (!doc || typeof doc !== "object" || doc.error || typeof doc._id !== "string") return { status: 404, body: { error: "not_found" } };
    return { status: 200, body: doc };
  }
}

/** A page's options, rebuilt from the query: JSON string bounds, a capped limit, two flags; anything else refused */
export const listOptions = (query: string): { startkey?: string; endkey?: string; limit: number; include_docs?: true; descending?: true } | { error: string } => {
  const out: { startkey?: string; endkey?: string; limit: number; include_docs?: true; descending?: true } = { limit: 50 };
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
  return out;
};
