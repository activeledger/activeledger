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
import { createHash, timingSafeEqual } from "crypto";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import type { FeedClient } from "./hybridRoutes";
import type { HybridRegistry } from "./hybridApi";

/**
 * Local administration of hybrid access, for `activeledger hybrid ...`.
 * Bans are local to this supernode and are not consensus: they exist for
 * dealing with abuse under open admission.
 */
export class HybridBans {
  private hashes = new Set<string>();

  constructor(private file: string = "./hybrid-bans.json") {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(saved)) saved.forEach((h) => this.valid(h) && this.hashes.add(h));
    } catch {
      // No file yet, or unreadable: start empty
    }
  }

  private valid(hash: unknown): hash is string {
    return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
  }

  public set(): Set<string> {
    return this.hashes;
  }

  public ban(hash: string): boolean {
    if (!this.valid(hash)) return false;
    this.hashes.add(hash);
    this.save();
    return true;
  }

  public unban(hash: string): boolean {
    if (!this.valid(hash)) return false;
    // Idempotent: unbanning a key that is not banned is fine
    this.hashes.delete(hash);
    this.save();
    return true;
  }

  private save(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify([...this.hashes], null, 2) + "\n");
    } catch (e) {
      ActiveLogger.error(e, "Could not save hybrid bans");
    }
  }
}

/**
 * Headers a proxy or tunnel adds to a request it passes on. A request with
 * any of them is treated as coming through a proxy (see viaProxy).
 */
export const PROXY_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "via",
];

/** Admin calls come from the machine itself only */
export const isLoopback = (remoteAddress: string | undefined): boolean =>
  !!remoteAddress &&
  (remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1" ||
    remoteAddress.startsWith("127."));

/** The configured admin token, or "" when none is set */
const configuredToken = (): string => {
  const configured = ActiveOptions.get<any>("security", {})?.adminToken;
  return typeof configured === "string" ? configured.trim() : "";
};

/**
 * Whether a request carries a proxy mark: a PROXY protocol header or one of
 * PROXY_HEADERS (the listener records which one as `x-storeview-via`)
 */
export const proxyMarked = (
  headers: { [name: string]: string | string[] | undefined } | undefined
): boolean => !!headers?.["x-storeview-via"];

/**
 * Whether a request may have come through a proxy: it carries a proxy mark,
 * or `security.trustedProxies` lists any proxy. A proxy on this machine
 * connects from loopback, so loopback alone does not say who is asking.
 */
export const viaProxy = (
  headers: { [name: string]: string | string[] | undefined } | undefined
): boolean => {
  if (proxyMarked(headers)) return true;
  const proxies = ActiveOptions.get<any>("security", {})?.trustedProxies;
  return Array.isArray(proxies) ? proxies.length > 0 : !!proxies;
};

/**
 * Whether a request carries the admin token, when `security.adminToken` is
 * set: header `X-Activeledger-Admin` must equal it. With no token set every
 * request passes, unless it may have come through a proxy (see viaProxy):
 * then the token has to be set and sent.
 */
export const adminTokenOk = (
  headers: { [name: string]: string | string[] | undefined } | undefined
): boolean => {
  const token = configuredToken();
  if (!token) return !viaProxy(headers);
  const sent = headers?.["x-activeledger-admin"];
  if (typeof sent !== "string") return false;
  // Equal-length digests, compared in constant time
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(sent.trim()), digest(token));
};

/**
 * For the loopback detail of /a/status and /a/locks: as adminTokenOk, but
 * with no token set only a proxy mark on the request withholds it, so local
 * readers such as the dashboard agent keep it whatever trustedProxies says.
 */
export const adminDetailOk = (
  headers: { [name: string]: string | string[] | undefined } | undefined
): boolean => (configuredToken() || proxyMarked(headers) ? adminTokenOk(headers) : true);

/**
 * The body of a 403 from an admin route: to a loopback caller, names the
 * setting when the route needs `security.adminToken` because the request
 * may have come through a proxy and no token is set. Anyone else gets
 * "Forbidden".
 */
export const adminRefusal = (
  remoteAddress: string | undefined,
  headers: { [name: string]: string | string[] | undefined } | undefined
): string =>
  isLoopback(remoteAddress) && !configuredToken() && viaProxy(headers)
    ? "Forbidden: admin requests through a proxy need security.adminToken set in the node configuration and sent in the X-Activeledger-Admin header"
    : "Forbidden";

/**
 * Logged once at start: with security.trustedProxies set, the admin routes
 * answer only when security.adminToken is set.
 *
 * @returns whether the warning was logged
 */
export const warnAdminTokenNeeded = (): boolean => {
  if (configuredToken() || !viaProxy({})) return false;
  ActiveLogger.warn(
    "security.trustedProxies is set but security.adminToken is not: the admin routes (activeledger hybrid ..., reload) answer 403 until security.adminToken is set"
  );
  return true;
};

/**
 * Admin calls come from the machine itself, with the admin token when one
 * is set (a reverse proxy on the same machine also connects from loopback,
 * so a request that may have come through one needs the token)
 */
export const isLocalAdmin = (
  remoteAddress: string | undefined,
  headers: { [name: string]: string | string[] | undefined } | undefined
): boolean => isLoopback(remoteAddress) && adminTokenOk(headers);

/** `hybrid list`: registered hybrids and whether each has a feed here */
export const listHybrids = async (
  registry: HybridRegistry,
  feeds: Set<FeedClient>,
  bans: Set<string>
) => {
  const connected = new Set([...feeds].map((f) => f.keyHash));
  return (await registry.list()).map((h) => ({
    keyHash: h.keyHash,
    label: h.label,
    endpoints: h.endpoints,
    retired: !!h.retired,
    banned: bans.has(h.keyHash),
    feedConnected: connected.has(h.keyHash),
  }));
};

/** `hybrid feeds`: connected feeds, their cursor lag, and the count against the cap */
export const feedsStatus = (
  feeds: Set<FeedClient>,
  max: number,
  now: number = Date.now()
) => ({
  count: feeds.size,
  max,
  feeds: [...feeds].map((f) => ({
    keyHash: f.keyHash,
    cursor: f.cursor ?? f.since,
    connectedSeconds: Math.round((now - f.connectedAt) / 1000),
  })),
});

/**
 * `hybrid status`: is the network ready for hybrids, and what is this node
 * doing about it. `signing` is the key this node attests with right now.
 */
export const hybridStatus = async (
  registry: HybridRegistry,
  feeds: Set<FeedClient>,
  max: number,
  info: {
    build: number;
    requiredBuild: number;
    section: any;
    signing: "off" | "rsa" | "ed25519";
    attestKeyHeld: boolean;
  }
) => {
  const all = await registry.list();
  const enabled =
    !!info.section && typeof info.section === "object" && !Array.isArray(info.section);
  return {
    enabled,
    build: info.build,
    buildOk: info.build >= info.requiredBuild,
    requiredBuild: info.requiredBuild,
    admission:
      enabled && info.section.admission !== undefined
        ? info.section.admission === "open"
          ? "open"
          : "allowlist"
        : undefined,
    allowed:
      enabled && info.section.admission && typeof info.section.admission === "object"
        ? info.section.admission.allowlist?.length ?? 0
        : undefined,
    minVersion: enabled ? info.section.minVersion : undefined,
    registered: all.filter((h) => !h.retired).length,
    retired: all.filter((h) => h.retired).length,
    feeds: { count: feeds.size, max },
    signing: info.signing,
    attestKeyHeld: info.attestKeyHeld,
  };
};
