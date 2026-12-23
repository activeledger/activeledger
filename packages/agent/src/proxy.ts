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

import * as http from "http";
import { ContractScope, fillPage } from "@activeledger/activeutilities";

/** The prefix the explorer view's reads go through */
export const PROXY_PREFIX = "/o/db/";

/** Rows a list may ask for: a page of 200 and one more to know there is a next */
export const MAX_LIST_ROWS = 201;
/** Rows a list gets when it does not say */
export const DEFAULT_LIST_ROWS = 51;
/** Largest response passed on from the store */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** A database name: lower-case letters, digits, `_` and `-` (the store's own names; others are refused) */
const DB_NAME = /^[a-z][a-z0-9_\-]{0,127}$/;

/**
 * Names under a database that are routes of the store, not documents:
 * `events` is a live stream, `umids` and `transactions` are listings, and
 * anything starting `_` (`_raw`, `_changes`, `_bulk_docs`, `_backup`, ...)
 * is the store's own.
 */
const RESERVED_IDS = new Set(["events", "umids", "transactions"]);

/**
 * Query keys `_all_docs` may carry, and nothing else: the ones the
 * self-hosted store acts on. It reads `include_docs` and `descending` as
 * any non-empty text, so only "true" is passed on (anything else is left out).
 */
const LIST_KEYS = new Set(["startkey", "endkey", "limit", "include_docs", "descending"]);
const FLAG_KEYS = new Set(["include_docs", "descending"]);

/** `db` is the database a read names (none for `_all_dbs`) */
export type ProxyTarget = { kind: "dbs" | "info" | "list" | "doc"; path: string; db?: string } | { refusal: string };

/** Decodes one path segment once; refuses anything that could be read as more than one segment */
const segment = (raw: string): string | undefined => {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (!s || s === "." || s === ".." || /[\/\\#?\u0000-\u001f\u007f]/.test(s) || /%[0-9a-f]{2}/i.test(s)) return undefined;
  return s;
};

/**
 * Where a read under `/o/db/` goes on the store, or why it is refused. Only
 * these are mounted, all GET (HEAD is answered as GET with no body):
 *
 * - `/o/db/_all_dbs`: the database names;
 * - `/o/db/<db>`: a database's info;
 * - `/o/db/<db>/_all_docs?…`: a page of rows, `limit` capped at
 *   MAX_LIST_ROWS, only the LIST_KEYS query keys;
 * - `/o/db/<db>/<id>`: one document.
 *
 * Nothing else exists: no write, delete, `_bulk_docs`, `_find`, `_raw`,
 * `_changes`, maintenance or event-stream route.
 */
export const proxyTarget = (url: string): ProxyTarget => {
  const q = url.indexOf("?");
  const pathname = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q + 1) : "";
  if (!pathname.startsWith(PROXY_PREFIX)) return { refusal: "not found" };
  const parts = pathname.slice(PROXY_PREFIX.length).split("/");
  if (parts.some((p) => p === "")) return { refusal: "not found" };
  if (parts.length === 1 && parts[0] === "_all_dbs") {
    return query ? { refusal: "no query is accepted here" } : { kind: "dbs", path: "/_all_dbs" };
  }
  const db = segment(parts[0]);
  if (!db || !DB_NAME.test(db)) return { refusal: "not a database name" };
  const dbPath = `/${encodeURIComponent(db)}`;
  if (parts.length === 1) return query ? { refusal: "no query is accepted here" } : { kind: "info", path: dbPath, db };
  if (parts.length !== 2) return { refusal: "not found" };
  if (parts[1] === "_all_docs") {
    const given = new URLSearchParams(query);
    const out = new URLSearchParams();
    for (const [k, v] of given) {
      if (!LIST_KEYS.has(k) || out.has(k)) return { refusal: `query key not accepted: ${k.slice(0, 32)}` };
      if (FLAG_KEYS.has(k) && v !== "true") continue;
      out.set(k, v);
    }
    const limit = Number(out.get("limit") ?? DEFAULT_LIST_ROWS);
    out.set("limit", String(Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIST_ROWS) : DEFAULT_LIST_ROWS));
    return { kind: "list", path: `${dbPath}/_all_docs?${out}`, db };
  }
  const id = segment(parts[1]);
  if (!id || id.startsWith("_") || RESERVED_IDS.has(id)) return { refusal: "not a document id" };
  return query ? { refusal: "no query is accepted here" } : { kind: "doc", path: `${dbPath}/${encodeURIComponent(id)}`, db };
};

/**
 * A request path as the audit log keeps it while volatile data is not
 * exposed: each part, and the query, that names volatile data replaced by
 * "[blocked]", or the whole path when what is left still names it. A path
 * that does not name volatile data is returned as it is.
 */
export const withoutVolatile = (url: string): string => {
  if (!ContractScope.mentionsVolatileSquashed(url)) return url;
  const q = url.indexOf("?");
  const path = q >= 0 ? url.slice(0, q) : url;
  const query = q >= 0 ? url.slice(q + 1) : undefined;
  const out = path
    .split("/")
    .map((seg) => (ContractScope.mentionsVolatileSquashed(seg) ? "[blocked]" : seg))
    .join("/") + (query === undefined ? "" : ContractScope.mentionsVolatileSquashed(query) ? "?[blocked]" : `?${query}`);
  return ContractScope.mentionsVolatileSquashed(out) ? "[path blocked]" : out;
};

/**
 * Field names whose values are left out of every document the explorer view
 * passes on, at any depth, case ignored, whether or not volatile data is
 * shown: the client address a transaction arrived from.
 */
export const REDACT_FIELDS = ["$remoteAddr", "remoteAddr", "remoteAddress", "ip", "clientIp", "xForwardedFor", "x-forwarded-for"];

const NOT_SHOWN = "[not shown]";
const MAX_DEPTH = 64;

/** A copy of `value` with the named fields' values replaced; deeper than MAX_DEPTH is replaced whole */
export const redact = (value: any, names: Set<string>, depth = 0): any => {
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return NOT_SHOWN;
  if (Array.isArray(value)) return value.map((v) => redact(v, names, depth + 1));
  // Defined as own fields, so a key named `__proto__` stays a field and sets no prototype
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, names.has(k.toLowerCase()) ? NOT_SHOWN : redact(v, names, depth + 1)]));
};

/**
 * A store answer made safe to pass on. The `redactFields` values are always
 * left out of documents. With volatile data hidden, rows and database names
 * that name volatile data are also taken out (volatile documents are
 * `<stream>:volatile`; the request path was checked before the read).
 */
export const filterProxied = (kind: "dbs" | "info" | "list" | "doc", body: any, volatile: boolean, redactFields: string[] = REDACT_FIELDS): any => {
  const named = (v: unknown) => !volatile && typeof v === "string" && ContractScope.mentionsVolatileSquashed(v);
  const names = new Set(redactFields.map((n) => n.toLowerCase()));
  if (kind === "dbs" && Array.isArray(body)) return body.filter((n) => !named(n));
  if (kind === "list" && body && Array.isArray(body.rows)) {
    const rows = body.rows.filter((r: any) => !(named(r?._id) || named(r?.id) || named(r?.key)));
    // Volatile rows are not counted (a count for a narrow range would say whether one exists): the store's own
    // totals for the range go too while volatile data is not shown, and a count from an older node is dropped
    const { hiddenVolatile: _count, total_rows, offset, ...rest } = body;
    return { ...rest, ...(volatile && total_rows !== undefined ? { total_rows } : {}), ...(volatile && offset !== undefined ? { offset } : {}), rows: redact(rows, names) };
  }
  if (kind === "doc") return redact(body, names);
  return body;
};

/**
 * A list page read from the store on loopback while volatile data is not
 * shown: volatile rows are dropped and the page filled from the rows after
 * them (fillPage), so neither its length nor its rows say whether a volatile
 * document is in the range. `path` is a list path from proxyTarget. A read
 * the store does not answer with rows is passed on as it is; rows larger
 * than MAX_RESPONSE_BYTES are a 502, as from the node's view.
 */
export const storeList = async (port: number, path: string, host?: string): Promise<{ status: number; body: any; tooLarge?: true }> => {
  const q = path.indexOf("?");
  const base = path.slice(0, q);
  const given = new URLSearchParams(path.slice(q + 1));
  const named = (v: unknown) => typeof v === "string" && ContractScope.mentionsVolatileSquashed(v);
  let failed: { status: number; body: any } | undefined;
  const rows = await fillPage(
    async (change) => {
      const p = new URLSearchParams(given);
      p.set("limit", String(change.limit));
      if (change.startkey !== undefined) p.set("startkey", JSON.stringify(change.startkey));
      if (change.endkey !== undefined) p.set("endkey", JSON.stringify(change.endkey));
      const r = await storeGet(port, `${base}?${p}`, undefined, host);
      if (r.status !== 200 || !Array.isArray(r.body?.rows)) {
        failed = r;
        return [];
      }
      return r.body.rows;
    },
    { limit: Number(given.get("limit")), descending: given.get("descending") === "true", chunk: MAX_LIST_ROWS, maxBytes: MAX_RESPONSE_BYTES },
    (r: any) => named(r?._id) || named(r?.id) || named(r?.key) || named(r?.doc?._id)
  );
  if (failed) return failed;
  // Larger than a direct read may be, as in node mode
  return rows === null ? { status: 502, body: { error: "answer too large" }, tooLarge: true } : { status: 200, body: { rows } };
};

/** GET from the store on loopback: status and parsed JSON, refused past MAX_RESPONSE_BYTES */
export const storeGet = (port: number, path: string, timeoutMs = 10000, host = "127.0.0.1"): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const req = http.get({ host, port, path, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) return void req.destroy(new Error("response too large"));
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 502, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch {
          reject(new Error("not JSON"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
