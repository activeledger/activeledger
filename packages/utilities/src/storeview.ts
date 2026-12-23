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


import { createHash, createHmac, timingSafeEqual } from "crypto";
import { ContractScope } from "./contractscope";

/**
 * The agent's read-only view of the node's store (docs/design/2026-12-22-node-store-view.md):
 * how a request to `/a/storeview/...` and the node's answer are signed. The
 * secret is the hex in the node's `owner/storeview.key`; both sides hold it.
 */
export class StoreViewAuth {
  /** How far a request's time may be from the node's clock */
  public static readonly WINDOW_MS = 30000;

  /** The audience a node on API port `port` accepts */
  public static audience(port: number | string): string {
    return `activeledger-node:${port}`;
  }

  /** Hex HMAC-SHA256 of a request: method, path with query, audience, time and nonce */
  public static signRequest(secret: string, audience: string, time: number | string, nonce: string, method: string, pathWithQuery: string): string {
    return createHmac("sha256", Buffer.from(secret, "hex"))
      .update(["storeview-v1", audience, String(time), nonce, method.toUpperCase(), pathWithQuery].join("\n"))
      .digest("hex");
  }

  /** Hex HMAC-SHA256 of an answer: the request's nonce, the status and the body's sha256 */
  public static signReply(secret: string, nonce: string, status: number, body: string | Buffer): string {
    const digest = createHash("sha256").update(body).digest("hex");
    return createHmac("sha256", Buffer.from(secret, "hex"))
      .update(["storeview-reply-v1", nonce, String(status), digest].join("\n"))
      .digest("hex");
  }

  /** Constant-time comparison of two hex signatures */
  public static same(a: unknown, b: string): boolean {
    if (typeof a !== "string" || !/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  }

  /** A secret as the node writes it: 64 hex characters */
  public static validSecret(secret: unknown): secret is string {
    return typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret);
  }
}

/** Most rows read from the store for one page of the Explorer while volatile rows are dropped */
export const PAGE_FILL_MAX_READ = 1000;

/** What a page's next read changes: its row count and, when going on from a row, where it starts (up) or ends (down) */
export interface PageRead {
  limit: number;
  startkey?: string;
  endkey?: string;
}

const pageRowId = (row: any): string | undefined => (typeof row?.id === "string" ? row.id : typeof row?._id === "string" ? row._id : undefined);

/**
 * A page of up to `limit` rows from the store with the `drop`ped rows left
 * out and the page filled from the rows after them, so the answer is the
 * same whether or not dropped rows lie in the range. Read `chunk` rows at a
 * time, each read going on from the last row taken: going up, from that row
 * (the store's startkey is included, so only later ids are kept); going down,
 * to that row plus one character (the store's endkey keeps all but its last
 * character as a prefix, so ids from that row up come back first and are
 * passed over, asking for twice as many when a whole read was passed over, up
 * to `chunk` + 1 rows). Stops when the range ends, the page is full, or
 * `maxRead` rows were read; a page is also short going down when more than a
 * chunk of ids start with the last row taken. Null once the rows kept are larger
 * than `maxBytes`, without reading the rest.
 */
export const fillPage = async (
  read: (change: PageRead) => Promise<any[]>,
  options: { limit: number; descending?: boolean; chunk: number; maxRead?: number; maxBytes?: number },
  drop: (row: any) => boolean
): Promise<any[] | null> => {
  const maxRead = options.maxRead ?? PAGE_FILL_MAX_READ;
  const rows: any[] = [];
  let bytes = 0;
  let rowsRead = 0;
  let after: string | undefined;
  let over = 1;
  while (rows.length < options.limit && rowsRead < maxRead) {
    const want = Math.min(options.chunk, options.limit - rows.length);
    // A read is never more than a chunk and one row, so a page's reads stay the size they are measured for
    const change: PageRead =
      after === undefined ? { limit: want } : options.descending ? { limit: Math.min(want + over, options.chunk + 1), endkey: `${after}~` } : { limit: want + 1, startkey: after };
    const raw = await read(change);
    rowsRead += raw.length;
    const from = after;
    const got = (from === undefined ? raw : raw.filter((r) => (options.descending ? (pageRowId(r) ?? "") < from : (pageRowId(r) ?? "") > from))).slice(0, want);
    for (const row of got) {
      if (drop(row)) continue;
      if (options.maxBytes !== undefined) {
        bytes += Buffer.byteLength(JSON.stringify(row) ?? "");
        if (bytes > options.maxBytes) return null;
      }
      rows.push(row);
    }
    // The range ended
    if (raw.length < change.limit) break;
    if (!got.length) {
      // Going down, a whole read of ids from the last row up: ask for twice as many, up to a chunk and one
      // row; more ids than that from the last row up end the page short
      if (from === undefined || change.limit >= options.chunk + 1) break;
      over *= 2;
      continue;
    }
    const last = pageRowId(got[got.length - 1]);
    if (last === undefined) break;
    after = last;
    over = 1;
  }
  return rows;
};

/** Longest Live label, resend target or stream name kept whole */
export const LIVE_ROW_TEXT = 512;

/**
 * Whether a Live row is kept back while volatile data is not exposed,
 * decided on the row as the store sent it, before anything is cut or left
 * out: its id, a label, the resend target or any stream it wrote names
 * volatile data, or a resend target or stream name is too long to keep
 * whole (treated as volatile, so a commit is never sent without one of its
 * streams). The same check on the node (store view) and in the agent's
 * direct mode, so a row is blocked the same way in both.
 */
export const liveRowVolatile = (id: string, doc: any): boolean => {
  const names = (v: unknown) => typeof v === "string" && ContractScope.mentionsVolatileSquashed(v);
  if (names(id)) return true;
  if (!doc || typeof doc !== "object") return false;
  if (["name", "event", "contract", "phase", "to"].some((k) => names(doc[k]))) return true;
  if (typeof doc.to === "string" && doc.to.length > LIVE_ROW_TEXT) return true;
  const streams = doc.revsOut && typeof doc.revsOut === "object" ? Object.keys(doc.revsOut) : [];
  return streams.some((s) => s.length > LIVE_ROW_TEXT || names(s));
};
