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
import * as path from "path";
import { randomBytes } from "crypto";
import { readPlainFile } from "./safefile";
import { ActiveCrypto } from "@activeledger/activecrypto";

/**
 * What an owner may do. `read` (shown as "view") is every read route; `entry`
 * copies this node's neighbourhood entry; `update` proposes, starts and
 * cancels updates and rollbacks; `approve` grants approvals and is the only
 * role counted towards a threshold; `owners` begins invites, removals and
 * role changes, and lists owners and invites. Every change still needs the
 * approval threshold of owners with `approve`.
 */
export type OwnerRole = "read" | "entry" | "update" | "config" | "approve" | "owners";
export const OWNER_ROLES: OwnerRole[] = ["read", "entry", "update", "config", "approve", "owners"];

/**
 * The owners and passkeys files carry `rolesVersion: 2` once written with the
 * roles above. A file without it was written when the only roles were `read`
 * and `approve`, when every owner could copy the entry and `approve` could
 * also run updates and invite owners: its roles are read with those rights
 * added, so an existing owner keeps what it could do.
 */
export const ROLES_VERSION = 2;

/** An owner's roles as stored (`legacy`: from a file without ROLES_VERSION), in OWNER_ROLES order */
export const cleanRoles = (raw: unknown, legacy: boolean): OwnerRole[] => {
  const given = new Set<string>((Array.isArray(raw) ? raw : ["read"]).filter((r) => typeof r === "string"));
  if (legacy) {
    for (const r of ["entry", "update", "config", "owners"]) given.delete(r);
    if (given.has("read")) given.add("entry");
    if (given.has("approve")) ["update", "owners"].forEach((r) => given.add(r));
  }
  return OWNER_ROLES.filter((r) => given.has(r));
};

/** An owner key pinned on this node */
export interface Owner {
  label: string;
  keyHash: string;
  type: string;
  publicPem: string;
  roles: OwnerRole[];
}

/** The most owners the agent pins; a longer list is cut here */
export const MAX_OWNERS = 64;
export const MAX_LABEL = 64;

/** A label as shown and logged: no control or bidirectional characters, at most MAX_LABEL long */
export const cleanLabel = (label: unknown): string =>
  String(label ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, MAX_LABEL);

/** PEM text as it is pinned and hashed: LF line ends, no space around it */
export const normalisePem = (pem: string): string => String(pem).replace(/\r\n/g, "\n").trim();

/**
 * The pinned owners. An entry whose keyHash is not the hash of its own key
 * is left out, so the hash a request names always identifies the key that
 * checks it.
 */
export const loadOwners = (file: string): Owner[] => {
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(readPlainFile(file));
  const list: any[] = Array.isArray(raw?.owners) ? raw.owners : [];
  const legacy = raw?.rolesVersion !== ROLES_VERSION;
  return list
    .filter((o) => o && typeof o.publicPem === "string" && typeof o.type === "string")
    .map((o) => ({
      label: cleanLabel(o.label),
      keyHash: String(o.keyHash ?? ""),
      type: o.type,
      publicPem: normalisePem(o.publicPem),
      roles: cleanRoles(o.roles, legacy),
    }))
    .filter((o) => o.keyHash === ActiveCrypto.keyHash(o.publicPem))
    .slice(0, MAX_OWNERS);
};

/** Adds or replaces an owner (by key hash). Used at the node only */
export const addOwner = (
  file: string,
  owner: { label: string; type: string; publicPem: string; roles?: OwnerRole[] }
): Owner => {
  const publicPem = normalisePem(owner.publicPem);
  // Fails here, at the node, rather than on the first request
  new ActiveCrypto.KeyPair(owner.type, publicPem);
  const entry: Owner = {
    label: cleanLabel(owner.label),
    keyHash: ActiveCrypto.keyHash(publicPem),
    type: owner.type,
    publicPem,
    roles: cleanRoles(owner.roles ?? ["read", "entry"], false),
  };
  const existing = fs.existsSync(file) ? fs.statSync(file) : undefined;
  const current = existing ? JSON.parse(readPlainFile(file)) : { owners: [] };
  // Written with ROLES_VERSION: the entries already there are given the roles they had under the older format
  const legacy = current?.rolesVersion !== ROLES_VERSION;
  const owners = (Array.isArray(current.owners) ? current.owners : [])
    .filter((o: any) => o?.keyHash !== entry.keyHash)
    .map((o: any) => (o && typeof o === "object" ? { ...o, roles: cleanRoles(o.roles, legacy) } : o));
  owners.push(entry);
  if (owners.length > MAX_OWNERS) throw new Error(`at most ${MAX_OWNERS} owners can be pinned`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A name no one can predict, created new (O_EXCL) and never through a link
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  // 0640: the agent reads it through the al-agent group and never writes it
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640);
  try {
    fs.writeSync(fd, JSON.stringify({ rolesVersion: ROLES_VERSION, owners }, null, 2));
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
  return entry;
};

export interface AuthHeaders {
  key?: string;
  timestamp?: string;
  signature?: string;
  /** `x-owner-signature-version`: "2" for the length-prefixed text; absent for version 1 */
  version?: string;
}

/** `keyHash` is set only when the request names a pinned key; `unpinned` when it names any other */
/** Failed signature checks a second for one key from one caller prefix; past it, refused unchecked */
export const CALLER_FAILURES_PER_SECOND = 5;
/** Of a key's signature checks a second, kept for known callers and addresses that signed for it in the last hour */
export const SIGNATURE_RESERVE = 10;
const RECENT_PER_KEY = 16;
const MAX_FAILURE_ENTRIES = 4096;

export type AuthResult =
  | { ok: true; owner: Owner; sigVersion: number }
  | { ok: false; status: number; reason: string; keyHash?: string; unpinned?: boolean };

/**
 * Owner-signed requests. The headers carry the key hash, a timestamp and a
 * signature over the request (ActiveCrypto.signBoundRequest, version 2 when
 * `x-owner-signature-version: 2` is sent; version 1 only when `acceptSignatureV1` is set): its method,
 * Host, path with query, and body hash, with the key and timestamp. As in
 * HybridApi.authenticate, a signature is valid inside the window and is
 * accepted once.
 */
export class OwnerAuth {
  /** `key:timestamp` already accepted, until its window closes */
  private used = new Map<string, number>();
  /** Signature checks in the current second, by pinned key and in all (only requests that pass the cheap checks count) */
  private checks = { second: 0, all: 0, perKey: new Map<string, number>(), reserve: new Map<string, number>(), failures: new Map<string, number>() };
  /** Exact addresses that signed for each pinned key, until when they may use its reserve */
  private recent = new Map<string, Map<string, number>>();

  /** Timestamps before this are refused: the used map starts empty here */
  public readonly startedAt: number;

  constructor(
    private owners: () => Owner[],
    private windowSeconds = 60,
    private now: () => number = Date.now,
    /** Accept the version 1 signature text (no `x-owner-signature-version` header) */
    private acceptV1 = false,
    /** Signature checks a second for one pinned key, and for all together; past either the request is refused 503 unchecked */
    private checkLimits: { perKey: number; all: number } = { perKey: Infinity, all: Infinity }
  ) {
    this.startedAt = this.now();
  }

  /** True when this exact address signed for the key in the last hour */
  public signedFrom(key: string, address: string): boolean {
    return (this.recent.get(key)?.get(address) ?? 0) > this.now();
  }

  /**
   * `caller` is the client: its exact address, its address key (an IPv6
   * client by its prefix) and whether it is known (loopback, a trusted
   * proxy or a live passkey session). Signature checks are limited a second:
   * failed ones per key and caller prefix (CALLER_FAILURES_PER_SECOND);
   * per key, all but SIGNATURE_RESERVE of `perKey`; the reserve only for a
   * known caller or an exact address that signed for that key in the last
   * hour (bounded by keys, so it is outside the backstop); and `all` for
   * every key together.
   */
  public check(headers: AuthHeaders, binding: ActiveCrypto.RequestBinding, role: OwnerRole = "read", caller?: { address: string; prefix: string; known?: boolean }): AuthResult {
    const { key, timestamp, signature } = headers;
    if (!key || !timestamp || !signature) {
      return { ok: false, status: 401, reason: "missing auth headers" };
    }
    const owner = this.owners().find((o) => o.keyHash === key);
    if (!owner) {
      return { ok: false, status: 401, reason: "key is not pinned on this node", unpinned: true };
    }
    const version = headers.version === undefined ? 1 : headers.version === "2" ? 2 : undefined;
    if (!version) {
      return { ok: false, status: 401, reason: "unknown signature version", keyHash: key };
    }
    if (version === 1 && !this.acceptV1) {
      return { ok: false, status: 401, reason: "signature version 1 is not accepted", keyHash: key };
    }
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts < this.startedAt) {
      return { ok: false, status: 401, reason: "timestamp before the agent started", keyHash: key };
    }
    const now = this.now();
    // Cheap refusals before the signature is checked: outside the window, or a key and time already used
    if (Math.abs(now - ts) > this.windowSeconds * 1000) {
      return { ok: false, status: 401, reason: "bad signature or timestamp", keyHash: key };
    }
    if ((this.used.get(`${key}:${ts}`) ?? 0) >= now) {
      return { ok: false, status: 401, reason: "request already used", keyHash: key };
    }
    // Only now is the signature checked, within the second's budgets (see above)
    const second = Math.floor(now / 1000);
    if (this.checks.second !== second) this.checks = { second, all: 0, perKey: new Map(), reserve: new Map(), failures: new Map() };
    const c = this.checks;
    const failKey = `${key}\u0000${caller?.prefix ?? ""}`;
    const trusted = !!caller && (caller.known === true || (this.recent.get(key)?.get(caller.address) ?? 0) > now);
    const failures = c.failures.get(failKey) ?? (c.failures.size >= MAX_FAILURE_ENTRIES && !trusted ? Infinity : 0);
    if (failures >= CALLER_FAILURES_PER_SECOND) return { ok: false, status: 503, reason: "signature checks", keyHash: key };
    const general = Math.max(0, this.checkLimits.perKey - SIGNATURE_RESERVE);
    if ((c.perKey.get(key) ?? 0) < general && c.all < this.checkLimits.all) {
      c.perKey.set(key, (c.perKey.get(key) ?? 0) + 1);
      c.all++;
    } else if (trusted && (c.reserve.get(key) ?? 0) < SIGNATURE_RESERVE) {
      c.reserve.set(key, (c.reserve.get(key) ?? 0) + 1);
    } else {
      return { ok: false, status: 503, reason: "signature checks", keyHash: key };
    }
    const verified = ActiveCrypto.verifyBoundRequest(
      owner.publicPem,
      owner.type,
      { key, timestamp: ts, signature },
      binding,
      this.windowSeconds,
      now,
      version
    );
    if (!verified) {
      if (c.failures.has(failKey) || c.failures.size < MAX_FAILURE_ENTRIES) c.failures.set(failKey, (c.failures.get(failKey) ?? 0) + 1);
      return { ok: false, status: 401, reason: "bad signature or timestamp", keyHash: key };
    }
    if (caller) {
      // This exact address may use the key's reserve for the next hour (at most RECENT_PER_KEY addresses a key)
      const recent = this.recent.get(key) ?? new Map<string, number>();
      recent.delete(caller.address);
      recent.set(caller.address, now + 3600_000);
      if (recent.size > RECENT_PER_KEY) recent.delete(recent.keys().next().value!);
      this.recent.set(key, recent);
    }
    // Once only, keyed on what was signed rather than the signature text
    // (one signature can have more than one encoding)
    const windowMs = this.windowSeconds * 1000;
    for (const [id, expiry] of this.used) {
      if (expiry >= now) break;
      this.used.delete(id);
    }
    const id = `${key}:${ts}`;
    if (this.used.has(id)) {
      return { ok: false, status: 401, reason: "request already used", keyHash: key };
    }
    this.used.set(id, Math.max(now, ts) + windowMs + 1);
    if (!owner.roles.includes(role)) {
      return { ok: false, status: 403, reason: `key does not have the ${role} role`, keyHash: key };
    }
    return { ok: true, owner, sigVersion: version };
  }
}
