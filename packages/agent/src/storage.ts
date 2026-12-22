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
import * as https from "https";
import * as net from "net";
import { randomBytes } from "crypto";
import { StoreViewAuth } from "@activeledger/activeutilities";
import { MAX_RESPONSE_BYTES } from "./proxy";

/**
 * How the agent reads the node's data (agent config `storage`):
 * - "direct" (the default): from the store's own HTTP port on this machine,
 *   as the node's CLI tools do. The address is `host` and `port` when set,
 *   otherwise the port the node publishes (db.selfhost.port) on 127.0.0.1,
 *   or on db.selfhost.host when the store listens on one other address.
 * - "node": through the node's read-only store view on its API (agent
 *   config `node`, node config dashboard.storeView), for a store that accepts
 *   only the node's own user (a firewall rule by uid, or the agent in a
 *   container of its own). See docs/design/2026-12-22-node-store-view.md.
 *   Live asks the node for new rows every few seconds in this mode (see
 *   viewUpstream in live.ts).
 */
export type StorageMode = "direct" | "node";
export interface StorageConfig {
  mode: StorageMode;
  /** Overrides the store's address in direct mode; "" uses the public config */
  host: string;
  /** Overrides the store's port in direct mode; 0 uses the public config */
  port: number;
}

export const STORAGE_DEFAULTS: StorageConfig = { mode: "direct", host: "", port: 0 };

/** Reads the `storage` section of the agent config; throws with the reason it cannot be used */
export const parseStorage = (raw: unknown): StorageConfig => {
  if (raw === undefined) return { ...STORAGE_DEFAULTS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("storage must be an object");
  const r = raw as Record<string, unknown>;
  const mode = r.mode ?? "direct";
  if (mode !== "direct" && mode !== "node") throw new Error(`storage.mode must be "direct" or "node"`);
  const host = r.host ?? "";
  const bare = typeof host === "string" ? host.replace(/^\[(.*)\]$/, "$1") : "";
  if (typeof host !== "string" || (host && !(net.isIP(bare) || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)))) {
    throw new Error("storage.host must be an address or host name, without scheme or port");
  }
  const port = r.port ?? 0;
  if (!(typeof port === "number" && Number.isInteger(port) && port >= 0 && port <= 65535)) throw new Error("storage.port must be a number from 1 to 65535");
  return { mode, host: host.replace(/^\[|\]$/g, ""), port };
};

/** `host:port`, an IPv6 address in brackets */
export const hostPort = (host: string, port: number): string => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

export type StoreAddress = { mode: "node" } | { mode: "direct"; host: string; port: number; address: string } | { mode: "none"; reason: string };

/** Where the agent reads the store, from its own setting and the public config the node writes */
export const storeAddress = (storage: StorageConfig, store?: { port?: number | null; host?: string | null }): StoreAddress => {
  if (storage.mode === "node") return { mode: "node" };
  const port = storage.port || Number(store?.port) || 0;
  if (!port) return { mode: "none", reason: "no self-hosted store in the public config; set storage.port in the agent config, or storage.mode \"node\"" };
  const host = storage.host || (typeof store?.host === "string" && store.host) || "127.0.0.1";
  return { mode: "direct", host, port, address: hostPort(host, port) };
};

/** The agent's line at start saying whether volatile data is shown, and who keeps it back */
export const agentVolatileLine = (exposed: boolean, mode: StoreAddress["mode"]): string => {
  if (exposed) return "volatile data: exposed to owners (the node's dashboard.exposeVolatile is true)";
  if (mode === "node") return "volatile data: blocked; the node keeps it back (storage.mode \"node\", the node's dashboard.exposeVolatile is off)";
  if (mode === "direct") return "volatile data: blocked by this agent (direct mode reads the store itself; the node's dashboard.exposeVolatile is off or not yet known)";
  return "volatile data: blocked (no store to read)";
};

/** What to set when the store refuses or resets the agent's connection */
export const NODE_MODE_HINT =
  'If the store accepts only the node\'s own user (a firewall rule by uid, or the agent in a container of its own), set "storage": { "mode": "node" } in the agent config and "dashboard": { "storeView": true } in the node config. If it listens elsewhere, set storage.host and storage.port.';

/** A failed store read as one line naming the address tried, and what to set when that can help */
export const storeErrorText = (e: unknown, address: string): { error: string; code?: string; hint?: string } => {
  const err = e as { code?: string; message?: string } | undefined;
  const code = typeof err?.code === "string" ? err.code : undefined;
  const message = String(err?.message ?? e ?? "");
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") {
    return { error: `the store at ${address} refused the agent's connection (${code})`, code, hint: NODE_MODE_HINT };
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ENOTFOUND" || code === "EADDRNOTAVAIL") {
    return { error: `the store at ${address} cannot be reached (${code})`, code, hint: "Set storage.host and storage.port in the agent config to where the store listens." };
  }
  if (code === "ETIMEDOUT" || message === "timeout") return { error: `the store at ${address} did not answer in time`, code: code ?? "timeout" };
  return { error: `the store at ${address} could not be read: ${message.slice(0, 160)}`, ...(code ? { code } : {}) };
};

/**
 * Store read failures, written to the agent's output: the first at once,
 * then at most one every `intervalMs` while they go on (with how many were
 * not written), and one line when the store answers again.
 */
export class StoreErrorLog {
  private lastAt = 0;
  private quiet = 0;
  private failing = false;
  constructor(private intervalMs = 5 * 60 * 1000, private write: (line: string) => void = (l) => console.error(l), private clock: () => number = Date.now) {}

  public failed(text: { error: string; hint?: string }): void {
    const now = this.clock();
    if (this.failing && now - this.lastAt < this.intervalMs) {
      this.quiet++;
      return;
    }
    const more = this.quiet ? ` (${this.quiet} more since the last line)` : "";
    this.write(`store not readable: ${text.error}${more}${text.hint ? `. ${text.hint}` : ""}`);
    this.failing = true;
    this.lastAt = now;
    this.quiet = 0;
  }

  public ok(address: string): void {
    if (!this.failing) return;
    this.failing = false;
    this.quiet = 0;
    this.write(`store readable again at ${address}`);
  }
}

/** Where the agent reads the store view's secret, relative to the node folder (the node writes it) */
export const STOREVIEW_KEY = "owner/storeview.key";

/** What each refusal of the node's store view means, and what to set */
const VIEW_STATUS: Record<number, string> = {
  403: "the node refused a request that came through a proxy: set the agent's node to the node's own loopback address, such as http://127.0.0.1:5260",
  401: "the node refused this agent's signature: owner/storeview.key may have changed (the agent reads it again on the next request)",
  404: "the node's store view is off: set \"dashboard\": { \"storeView\": true } in the node config and restart or reload the node",
  429: "the node's store view is busy; try again in a moment",
  503: "the node's store view has no key yet: the node writes owner/storeview.key at start when dashboard.storeView is true",
};

/**
 * A GET of `path` (a path proxyTarget built: `/_all_dbs`, `/<db>`,
 * `/<db>/_all_docs?...`, `/<db>/<id>`) through the node's read-only store
 * view, signed with `secret` for the node's API port, with a new nonce. The
 * node's answer must carry its signature over that nonce, status and body,
 * or it is not used: the agent then knows it reads its own node.
 */
export const nodeViewGet = (node: string, secret: string, path: string, timeoutMs = 10000, maxBytes = MAX_RESPONSE_BYTES): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const base = new URL(node);
    const port = base.port || (base.protocol === "https:" ? "443" : "80");
    const target = `/a/storeview/${path.replace(/^\//, "")}`;
    const time = Date.now();
    const nonce = randomBytes(16).toString("hex");
    const signature = StoreViewAuth.signRequest(secret, StoreViewAuth.audience(port), time, nonce, "GET", target);
    const req = (base.protocol === "https:" ? https : http).get(
      { host: base.hostname.replace(/^\[|\]$/g, ""), port, path: target, timeout: timeoutMs, headers: { "x-storeview-time": String(time), "x-storeview-nonce": nonce, "x-storeview-signature": signature } },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) return void req.destroy(new Error("response too large"));
          chunks.push(c);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 502;
          const raw = Buffer.concat(chunks);
          if (!StoreViewAuth.same(res.headers["x-storeview-reply"], StoreViewAuth.signReply(secret, nonce, status, raw))) {
            let why = VIEW_STATUS[status];
            // The node's own words for a key it will not use (shown, never trusted for anything else)
            if (status === 503) {
              try {
                const said = JSON.parse(raw.toString("utf8"))?.error;
                if (typeof said === "string" && said.startsWith("the store view key is not used:")) why = `the node ${said.slice(0, 300)}`;
              } catch {
                // The usual explanation
              }
            }
            if (why) return resolve({ status: status === 404 || status === 503 ? 503 : status === 429 ? 429 : 502, body: { error: why } });
            return reject(new Error("the node's answer is not signed with this agent's key"));
          }
          try {
            resolve({ status, body: JSON.parse(raw.toString("utf8")) });
          } catch {
            reject(new Error("not JSON"));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

/** A failed read through the node as one line naming the node's address */
export const nodeErrorText = (e: unknown, node: string): { error: string; code?: string } => {
  const err = e as { code?: string; message?: string } | undefined;
  const code = typeof err?.code === "string" ? err.code : undefined;
  if (code === "ENOENT" || code === "EACCES") return { error: `the agent cannot read ${STOREVIEW_KEY} (${code}): the node writes it when dashboard.storeView is true, readable by the agent's group`, code };
  if (code) return { error: `the node API at ${node} cannot be reached (${code})`, code };
  return { error: `the node API at ${node} could not be read: ${String(err?.message ?? e).slice(0, 160)}` };
};
