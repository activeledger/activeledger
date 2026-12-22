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

export type OwnerRole = "read" | "approve";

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
  return list
    .filter((o) => o && typeof o.publicPem === "string" && typeof o.type === "string")
    .map((o) => ({
      label: cleanLabel(o.label),
      keyHash: String(o.keyHash ?? ""),
      type: o.type,
      publicPem: normalisePem(o.publicPem),
      roles: (Array.isArray(o.roles) ? o.roles : ["read"]).filter(
        (r: string): r is OwnerRole => r === "read" || r === "approve"
      ),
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
    roles: owner.roles ?? ["read"],
  };
  const existing = fs.existsSync(file) ? fs.statSync(file) : undefined;
  const current = existing ? JSON.parse(readPlainFile(file)) : { owners: [] };
  const owners = (Array.isArray(current.owners) ? current.owners : []).filter(
    (o: any) => o?.keyHash !== entry.keyHash
  );
  owners.push(entry);
  if (owners.length > MAX_OWNERS) throw new Error(`at most ${MAX_OWNERS} owners can be pinned`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A name no one can predict, created new (O_EXCL) and never through a link
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  // 0640: the agent reads it through the al-agent group and never writes it
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o640);
  try {
    fs.writeSync(fd, JSON.stringify({ owners }, null, 2));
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
  private checks = { second: 0, all: 0, perKey: new Map<string, number>() };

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

  public check(headers: AuthHeaders, binding: ActiveCrypto.RequestBinding, role: OwnerRole = "read"): AuthResult {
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
    // Only now is the signature checked: each pinned key has its own budget a second, beside one for all
    const second = Math.floor(now / 1000);
    if (this.checks.second !== second) this.checks = { second, all: 0, perKey: new Map() };
    const forKey = (this.checks.perKey.get(key) ?? 0) + 1;
    this.checks.perKey.set(key, forKey);
    if (forKey > this.checkLimits.perKey || ++this.checks.all > this.checkLimits.all) {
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
      return { ok: false, status: 401, reason: "bad signature or timestamp", keyHash: key };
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
