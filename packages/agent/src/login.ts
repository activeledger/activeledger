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
import * as net from "net";
import * as path from "path";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AgentConfig, isLoopbackAddress, nodePath } from "./config";
import { AuditBudget, AuditLog } from "./audit";
import { MAX_OWNERS, OWNER_ROLES, Owner, OwnerRole, ROLES_VERSION, cleanLabel, cleanRoles } from "./auth";
import { readPlainFile } from "./safefile";
import {
  ACCEPTED_ALGS,
  AssertionResponse,
  RegistrationResponse,
  WebAuthnError,
  b64url,
  clientDataChallenge,
  loginChallenge,
  verifyAssertion,
  verifyRegistration,
} from "./webauthn";

/**
 * Passkey login for the owner page: the agent's own store of passkey
 * owners, single-use challenges, sessions held by an HttpOnly cookie, the
 * first-owner claim and invites, and per-address rate limits.
 */

export const SESSION_COOKIE = "__Host-al-session";
/** A challenge is used once and only within this time */
export const CHALLENGE_MS = 60_000;
/** A session ends after this long without a request the page marks as the owner's own (`x-owner-activity: 1`), or a POST */
export const SESSION_IDLE_MS = 15 * 60_000;
/** A session ends this long after login, whatever its use */
export const SESSION_MAX_MS = 8 * 3600_000;
/** An invite code is valid this long after the approval that made it */
export const INVITE_MS = 24 * 3600_000;
/** The validity an approved invite may ask for, in hours: at most INVITE_MS */
/** How long a dashboard invite is valid: 8 hours unless the owner chooses, from 1 to 24 */
export const INVITE_HOURS = { min: 1, max: INVITE_MS / 3600_000, default: 8 };
/** Login, claim and invite begins, and finishes, each, from one client address (an IPv6 client by its ipv6PrefixBits prefix) in a minute */
export const AUTH_ATTEMPTS_PER_MINUTE = 10;
/** Sign-in finishes of all addresses together in a minute, counting only those within each address's own limit; exact addresses with a live passkey session, and loopback, have another of the same size */
export const AUTH_ATTEMPTS_ALL_PER_MINUTE = 120;
/** Failed logins, claims or invites from one address in an hour; past it the address is refused until the hour ends */
export const AUTH_FAILURES_PER_HOUR = 20;
/** Begins from addresses that are not known (see limited) of all such addresses together in a minute: well below UNKNOWN_CHALLENGES, as a challenge lives CHALLENGE_MS */
export const AUTH_BEGINS_ALL_PER_MINUTE = 240;
const MAX_CHALLENGES = 1024;
/**
 * The failure reasons the audit log names (see boundedReason): the sign-in code's own, and the WebAuthn checks an
 * owner may need to tell apart. Any other is written as "passkey not accepted".
 */
const LOGGED_REASONS = new Set([
  "claim secret not valid or claim closed",
  "challenge not issued, already used or expired",
  "invite code not valid or expired",
  "passkey not registered on this node",
  "registration not readable",
  "assertion not readable",
  "passkey not accepted",
  "signature does not verify",
  "signature counter did not increase",
  "user verification flag not set",
  "user presence flag not set",
  "user handle does not match",
  "credential id does not match",
  "challenge does not match",
  "origin not allowed",
  "rp id hash does not match",
  "client data type is wrong",
  "cross-origin request",
  "top origin set",
  "attestation format not accepted (none only)",
  "key type or algorithm not accepted (ES256, EdDSA or RS256)",
]);
/** Of MAX_CHALLENGES, at most this many outstanding for addresses that are not known, so the rest are always there for known ones */
const UNKNOWN_CHALLENGES = 512;
const MAX_SESSIONS = 256;
const MAX_INVITES = 32;
const MAX_TRACKED_ADDRESSES = 4096;
const MAX_SEEN_ADDRESSES = 256;
/** An address not signed in from for this long counts as new again in the audit log */
const SEEN_ADDRESS_MAX_AGE_MS = 90 * 24 * 3600_000;
const MAX_CREDENTIALS = 8;

export interface PasskeyCredential {
  /** base64url credential id */
  id: string;
  publicPem: string;
  alg: number;
  signCount: number;
  label: string;
  created: string;
  lastUsed: string | null;
  backupEligible: boolean;
  backedUp: boolean;
}

export interface PasskeyOwner {
  label: string;
  /** keyHash of the first credential's public key: the owner as the audit log names it */
  keyHash: string;
  /** base64url WebAuthn user handle */
  userId: string;
  roles: OwnerRole[];
  created: string;
  credentials: PasskeyCredential[];
  /** keyHash of the owner who began the `owner.invite` that made this one; null for the claim */
  invitedBy: string | null;
  /** When the host confirmed an invited owner as another person (`activeagent owner-confirm`); null until then */
  confirmedAt: string | null;
}

interface StoreData {
  /** ROLES_VERSION; a file without it is read with the rights its roles had before (see cleanRoles) */
  rolesVersion: number;
  owners: PasskeyOwner[];
  /** Claim hashes already used: a claim works once */
  claimUsed: string[];
  /** sha256 of client addresses an owner signed in from, and when last: for the audit log's `newAddress` only, never a privilege */
  seenAddresses: { hash: string; at: string }[];
}

const emptyStore = (): StoreData => ({ rolesVersion: ROLES_VERSION, owners: [], claimUsed: [], seenAddresses: [] });

const sha256hex = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** Keeps only well-formed entries; an owner whose keyHash is not its first key's hash is left out */
const cleanStore = (raw: any): StoreData => {
  const legacy = raw?.rolesVersion !== ROLES_VERSION;
  const owners: PasskeyOwner[] = (Array.isArray(raw?.owners) ? raw.owners : [])
    .map((o: any) => ({
      label: cleanLabel(o?.label),
      keyHash: String(o?.keyHash ?? ""),
      userId: String(o?.userId ?? ""),
      roles: cleanRoles(o?.roles, legacy),
      created: String(o?.created ?? ""),
      credentials: (Array.isArray(o?.credentials) ? o.credentials : [])
        .filter((c: any) => c && typeof c.id === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(c.id) && typeof c.publicPem === "string" && ACCEPTED_ALGS.includes(c.alg))
        .slice(0, MAX_CREDENTIALS)
        .map((c: any) => ({
          id: c.id,
          publicPem: c.publicPem.trim(),
          alg: c.alg,
          signCount: Number.isInteger(c.signCount) && c.signCount >= 0 ? c.signCount : 0,
          label: cleanLabel(c.label),
          created: String(c.created ?? ""),
          lastUsed: typeof c.lastUsed === "string" ? c.lastUsed : null,
          backupEligible: c.backupEligible === true,
          backedUp: c.backedUp === true,
        })),
      invitedBy: typeof o?.invitedBy === "string" && o.invitedBy.length <= 256 ? o.invitedBy : null,
      confirmedAt: typeof o?.confirmedAt === "string" && o.confirmedAt.length <= 64 ? o.confirmedAt : null,
    }))
    .filter((o: PasskeyOwner) => o.credentials.length > 0 && o.userId && o.keyHash === ActiveCrypto.keyHash(o.credentials[0].publicPem))
    .slice(0, MAX_OWNERS);
  const strings = (v: any, max: number) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)).slice(-max) : []);
  const seenAddresses = (Array.isArray(raw?.seenAddresses) ? raw.seenAddresses : [])
    .filter((x: any) => x && typeof x.hash === "string" && /^[0-9a-f]{64}$/.test(x.hash) && typeof x.at === "string" && x.at.length <= 64)
    .slice(-MAX_SEEN_ADDRESSES)
    .map((x: any) => ({ hash: x.hash, at: x.at }));
  return { rolesVersion: ROLES_VERSION, owners, claimUsed: strings(raw?.claimUsed, 16), seenAddresses };
};

/**
 * Passkey owners in the agent's own folder (written by the agent alone,
 * 0600, a new file renamed over the old). Read again whenever the file
 * changes, so an owner removed at the host loses its sessions.
 */
/** The lock beside the store: created exclusively, holding the writer's pid and time */
export const STORE_LOCK_SUFFIX = ".lock";
/** A lock older than this, or whose pid is not running, is taken as left behind */
export const STORE_LOCK_STALE_MS = 30_000;
const STORE_LOCK_WAIT_MS = 5_000;

const pidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
};

/**
 * Takes the store's lock, waiting up to `waitMs` (the CLI: STORE_LOCK_WAIT_MS; the agent: 0, so its event loop never
 * waits); returns its release. A stale lock is removed, only if it is still the same file (inode and content) that was
 * judged: a file system such as ext4 can give a lock created after the judged one was removed the same inode.
 */
export const lockStore = (file: string, now: () => number = Date.now, waitMs = STORE_LOCK_WAIT_MS): (() => void) => {
  const lock = file + STORE_LOCK_SUFFIX;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const started = now();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeSync(fd, `${process.pid} ${now()}`);
      fs.closeSync(fd);
      return () => fs.rmSync(lock, { force: true });
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
    let holder: { pid: number; at: number; ino: number; text: string } | undefined;
    try {
      const ino = fs.statSync(lock).ino;
      const text = fs.readFileSync(lock, "utf8");
      const [pid, at] = text.split(" ").map(Number);
      holder = { pid, at, ino, text };
    } catch {
      continue; // Released while it was read
    }
    if (!Number.isInteger(holder.pid) || !pidRunning(holder.pid) || !(now() - holder.at < STORE_LOCK_STALE_MS)) {
      try {
        // Only the lock that was judged stale: another writer may have replaced it since
        if (fs.statSync(lock).ino === holder.ino && fs.readFileSync(lock, "utf8") === holder.text) fs.rmSync(lock, { force: true });
      } catch {
        // Already gone
      }
      continue;
    }
    if (now() - started >= waitMs) throw new Error(`passkey store is locked by pid ${holder.pid}; try again`);
    Atomics.wait(pause, 0, 0, 20);
  }
};

/** Beside passkeys.json: the claim was used, with which hash; kept apart so deleting passkeys.json does not open the claim again */
export const CLAIM_MARKER = "claim.used";
/** Left by `activeagent claim-reset` for the agent to enter in its audit log at its next start */
export const CLAIM_RESET = "claim.reset";

export const readClaimMarker = (storeFile: string): { claimHash: string; at: string } | undefined => {
  try {
    const raw = JSON.parse(readPlainFile(path.join(path.dirname(storeFile), CLAIM_MARKER)));
    return { claimHash: String(raw?.claimHash ?? ""), at: String(raw?.at ?? "") };
  } catch (e: any) {
    // Present but unreadable still closes the claim
    return e?.code === "ENOENT" ? undefined : { claimHash: "", at: "" };
  }
};

const writeClaimMarker = (storeFile: string, claimHash: string, at: Date): void => {
  const dir = path.dirname(storeFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `${CLAIM_MARKER}.${randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ claimHash, at: at.toISOString() }), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, path.join(dir, CLAIM_MARKER));
};

/**
 * `activeagent claim-reset`: the host opens the claim again after the
 * passkey owners were lost. Refused while any owner is stored, or unless the
 * config's claimHash is new (not the one the marker or the store records).
 * Leaves CLAIM_RESET for the agent to enter in its audit log at its next start.
 */
export const resetClaim = (storeFile: string, claimHash: string, now: Date): { oldHash: string } => {
  const store = new PasskeyStore(storeFile);
  store.reload();
  if (store.owners().length) throw new Error("passkey owners are stored; claim-reset is only for a node whose owners were lost");
  const marker = readClaimMarker(storeFile);
  if (!marker) throw new Error("the claim was not used; nothing to reset");
  if (!/^[0-9a-f]{64}$/.test(claimHash) || claimHash === marker.claimHash || store.claimUsed(claimHash)) {
    throw new Error("set a new claimHash in the agent config first (the sha256 of a new claim secret); the old one cannot be used again");
  }
  const dir = path.dirname(storeFile);
  fs.writeFileSync(path.join(dir, CLAIM_RESET), JSON.stringify({ oldHash: marker.claimHash, newHash: claimHash, at: now.toISOString(), uid: process.getuid?.() ?? null }), { mode: 0o600 });
  fs.rmSync(path.join(dir, CLAIM_MARKER));
  return { oldHash: marker.claimHash };
};

export class PasskeyStore {
  private data: StoreData = emptyStore();
  private stamp = "";

  /** `lockWaitMs`: how long update waits for another writer's lock (see lockStore) */
  constructor(
    public readonly file: string,
    private lockWaitMs = STORE_LOCK_WAIT_MS
  ) {}

  /** Reads the file again when it changed; true when it did. Throws when it cannot be used */
  public reload(): boolean {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      if (this.stamp === "none") return false;
      this.data = emptyStore();
      this.stamp = "none";
      return true;
    }
    const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (stamp === this.stamp) return false;
    this.data = cleanStore(JSON.parse(readPlainFile(this.file)));
    this.stamp = stamp;
    return true;
  }

  public owners(): PasskeyOwner[] {
    return this.data.owners;
  }

  /** Pins no one until the file can be read again */
  public clear(): void {
    this.data = emptyStore();
    this.stamp = "";
  }

  public claimUsed(hash: string): boolean {
    return this.data.claimUsed.includes(hash);
  }

  /** When an owner last signed in from this address hash, in ms; 0 for never */
  public seenAt(addressHash: string): number {
    return Date.parse(this.data.seenAddresses.find((a) => a.hash === addressHash)?.at ?? "") || 0;
  }

  public find(credentialId: string): { owner: PasskeyOwner; credential: PasskeyCredential } | undefined {
    for (const owner of this.data.owners) {
      const credential = owner.credentials.find((c) => c.id === credentialId);
      if (credential) return { owner, credential };
    }
    return undefined;
  }

  /**
   * Under the store's lock (STORE_LOCK_SUFFIX, shared by the agent and the
   * CLI), reads the current file, applies `change` and writes it back, so
   * neither writer overwrites the other's change.
   */
  public update(change: (data: StoreData) => void): void {
    const release = lockStore(this.file, Date.now, this.lockWaitMs);
    try {
      // Read again under the lock, whatever the stamp says
      this.stamp = "";
      this.reload();
      this.write(change);
    } finally {
      release();
    }
  }

  private write(change: (data: StoreData) => void): void {
    const data = cleanStore(JSON.parse(JSON.stringify(this.data)));
    change(data);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2));
      fs.fsyncSync(fd);
    } catch (e) {
      fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    fs.closeSync(fd);
    fs.renameSync(tmp, this.file);
    this.stamp = "";
    this.reload();
  }
}

export interface Session {
  /** sha256 of the cookie value: the value itself is never kept */
  idHash: string;
  ownerKeyHash: string;
  credentialId: string;
  label: string;
  createdAt: number;
  lastSeen: number;
  address: string;
}

export interface Reply {
  status: number;
  body: any;
  /** A Set-Cookie value */
  cookie?: string;
}

interface Issued {
  kind: "claim" | "invite" | "login" | "approve";
  expiresAt: number;
  bound: any;
  /** Issued to an address that is not known (see limited); these may hold at most UNKNOWN_CHALLENGES */
  unknown?: boolean;
}

interface Invite {
  /** The approval that made it: names the invite in the list and for revoke, never the code */
  id: string;
  label: string;
  roles: OwnerRole[];
  approvalId: string;
  /** keyHash of the person the owner who began the invite's approval counts as (see personOf) */
  invitedBy: string;
  /** keyHash of the owner who began the approval, and of the one who ran it and was shown the code: the invite needs both to hold `owners` */
  makers: string[];
  createdAt: number;
  expiresAt: number;
}

/**
 * A client address as the Owners list shows it: an IPv4 address with its
 * last two parts hidden, an IPv6 address by its first 32 bits only.
 */
export const redactAddress = (address: string): string => {
  const a = address.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (net.isIPv4(a)) return `${a.split(".").slice(0, 2).join(".")}.x.x`;
  if (net.isIPv6(a)) return `${addressKey(a, 32).split(":").slice(0, 2).join(":")}::/32`;
  return "unknown";
};

/**
 * The client address of a request: the socket's, or, when the socket is a
 * trusted proxy on loopback, the right-most X-Forwarded-For entry that is
 * not itself a trusted proxy. "unknown" when that entry is not an address.
 */
export const clientAddress = (socketAddress: string | undefined, forwarded: string | undefined, trustedProxies: string[]): string => {
  const plain = (a: string) => a.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  const socket = plain(socketAddress ?? "");
  const trusted = trustedProxies.map(plain);
  if (forwarded === undefined || !trusted.includes(socket)) return socket || "unknown";
  const hops = forwarded.split(",").map(plain).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (trusted.includes(hops[i])) continue;
    return net.isIP(hops[i]) ? hops[i] : "unknown";
  }
  return socket;
};

/**
 * The key a client address is counted under for limits: an IPv4 address
 * (an IPv4-mapped IPv6 address as IPv4) as it is, an IPv6 address by its
 * first `ipv6PrefixBits` bits, as one client usually holds a whole /64.
 * Anything else as it is.
 */
export const addressKey = (address: string, ipv6PrefixBits: number): string => {
  const a = address.trim().replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (!net.isIPv6(a)) return a;
  let text = a;
  // A trailing dotted IPv4 part is two words
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [, b0, b1, b2, b3] = v4.map(Number);
    text = text.slice(0, v4.index) + `${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const part = (p: string | undefined) => (p ? p.split(":").map((w) => parseInt(w, 16)) : []);
  const h = part(head);
  const t = part(tail);
  const words = tail === undefined ? h : [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
  const bits = Math.max(0, Math.min(128, ipv6PrefixBits));
  const masked = words.map((w, i) => {
    const keep = Math.max(0, Math.min(16, bits - i * 16));
    return keep === 0 ? 0 : w & (0xffff << (16 - keep)) & 0xffff;
  });
  return `${masked.map((w) => w.toString(16)).join(":")}/${bits}`;
};

export const sessionCookie = (value: string, maxAgeSeconds: number) =>
  `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;

/** The session cookie's value from a Cookie header, when it is well formed */
export const readSessionCookie = (header: string | undefined): string | undefined => {
  for (const part of String(header ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    const value = rest.join("=");
    if (name === SESSION_COOKIE && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return undefined;
};

const error = (status: number, message: string, extra: object = {}): Reply => ({ status, body: { error: message, ...extra } });

export class OwnerLogin {
  public readonly store: PasskeyStore;
  private challenges = new Map<string, Issued>();
  private sessions = new Map<string, Session>();
  private invites = new Map<string, Invite>();
  /** The last sign-in of each owner since the agent started: kept in memory only, shown redacted */
  private lastSignIn = new Map<string, { address: string; at: number }>();
  private attempts = { minute: 0, all: 0, known: 0, begins: 0, begin: new Map<string, number>(), finish: new Map<string, number>() };
  private failures = { hour: 0, perAddress: new Map<string, number>() };
  private storeError = "";
  /** The daily budget for failures in the audit log, shared with the agent's refusals */
  public readonly budget: AuditBudget;

  constructor(
    private config: AgentConfig,
    private audit: AuditLog,
    private hooks: {
      ownersChanged: (enrolled?: { keyHash: string; how: string }) => void;
      now?: () => number;
      sessionEnded?: (idHash: string) => void;
      budget?: AuditBudget;
      /** The agent's one test of a known address (an exact address with a live passkey session); loopback and trusted proxies are known here too */
      knownSource?: (address: string) => boolean;
    } = { ownersChanged: () => {} }
  ) {
    // Never waits for the lock: a busy store answers 503 at once (see AgentServer.listen)
    this.store = new PasskeyStore(nodePath(config, config.passkeys), 0);
    this.budget = hooks.budget ?? new AuditBudget(audit, () => this.now());
  }

  private now(): number {
    return (this.hooks.now ?? Date.now)();
  }

  /** Passkeys are on when the agent config names the rp id and its origins */
  public enabled(): boolean {
    return !!this.config.rpId && this.config.origins.length > 0;
  }

  private expected(challenge: string) {
    return { challenge, rpId: this.config.rpId, origins: this.config.origins };
  }

  /** The passkey owners, from the store as last read; none when it cannot be read */
  public owners(): PasskeyOwner[] {
    this.refresh();
    return this.store.owners();
  }

  /** Reads the store again when it changed. A store that cannot be used pins no one, written to the audit log once per reason */
  private refresh(): void {
    try {
      this.store.reload();
      this.storeError = "";
    } catch (e: any) {
      const reason = String(e?.code ?? e?.message ?? e).slice(0, 120);
      this.store.clear();
      if (reason !== this.storeError) {
        this.storeError = reason;
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "passkeys.unreadable", result: "no passkey owners", detail: reason });
      }
    }
  }

  /** As the routes take an owner */
  public static asOwner(owner: PasskeyOwner): Owner {
    return { label: owner.label, keyHash: owner.keyHash, type: "passkey", publicPem: "", roles: owner.roles };
  }

  // ---- challenges

  /** A single-use challenge for `kind`, expiring in CHALLENGE_MS; `challenge` is given when it is derived from what it binds */
  public issue(kind: Issued["kind"], bound: any, challenge = b64url(randomBytes(32)), unknown = false): { challenge: string; expiresAt: number } | undefined {
    const now = this.now();
    let unknownHeld = 0;
    for (const [c, i] of this.challenges) {
      if (i.expiresAt <= now) this.challenges.delete(c);
      else if (i.unknown) unknownHeld++;
    }
    if (this.challenges.size >= MAX_CHALLENGES || (unknown && unknownHeld >= UNKNOWN_CHALLENGES)) return undefined;
    const expiresAt = now + CHALLENGE_MS;
    this.challenges.set(challenge, { kind, expiresAt, bound, unknown });
    return { challenge, expiresAt };
  }

  /** A challenge still held for `kind`, without taking it */
  public peek(challenge: string | undefined, kind: Issued["kind"]): Issued | undefined {
    const issued = challenge ? this.challenges.get(challenge) : undefined;
    return issued && issued.kind === kind && issued.expiresAt > this.now() ? issued : undefined;
  }

  /** Takes a challenge: it is gone after this, whether it was still valid or not */
  public take(challenge: string | undefined, kind: Issued["kind"]): Issued | undefined {
    if (!challenge) return undefined;
    const issued = this.challenges.get(challenge);
    if (!issued) return undefined;
    this.challenges.delete(challenge);
    return issued.kind === kind && issued.expiresAt > this.now() ? issued : undefined;
  }

  // ---- rate limits

  /** A failure's reason as logged: one of LOGGED_REASONS, so no client's text can reach the log or the budget's keys */
  private boundedReason(reason: string): string {
    return LOGGED_REASONS.has(reason) ? reason : "passkey not accepted";
  }

  /** Loopback, a trusted proxy, or an exact address with a live passkey session (the agent's knownSource) */
  private knownSource(client: string): boolean {
    return isLoopbackAddress(client) || this.config.trustedProxies.includes(client) || this.hooks.knownSource?.(client) === true;
  }

  /**
   * Counts a sign-in step from `client` (by addressKey: an IPv6 client by
   * its prefix); the reason it is refused, if it is. Begin and finish each
   * have AUTH_ATTEMPTS_PER_MINUTE per address. Known sources (knownSource)
   * have budgets of their own that nothing else uses: AUTH_ATTEMPTS_ALL_PER_MINUTE
   * finishes, and challenges beyond UNKNOWN_CHALLENGES. Other addresses
   * together have AUTH_BEGINS_ALL_PER_MINUTE begins and
   * AUTH_ATTEMPTS_ALL_PER_MINUTE finishes, which also bound how fast new
   * addresses enter the failure table. No address is refused
   * because a table is full: the failure table evicts its oldest entry, and
   * the per-address counts stop taking new addresses, bounded by the shared
   * budgets instead.
   */
  private limited(client: string, step: "begin" | "finish"): string | undefined {
    const address = addressKey(client, this.config.ipv6PrefixBits);
    const now = this.now();
    const minute = Math.floor(now / 60000);
    if (this.attempts.minute !== minute) this.attempts = { minute, all: 0, known: 0, begins: 0, begin: new Map(), finish: new Map() };
    const hour = Math.floor(now / 3600000);
    if (this.failures.hour !== hour) this.failures = { hour, perAddress: new Map() };
    const known = this.knownSource(client);
    const failures = this.failures.perAddress;
    if ((failures.get(address) ?? 0) >= AUTH_FAILURES_PER_HOUR) return "too many failed attempts from this address; try again next hour";
    const counts = this.attempts[step];
    if (counts.size < MAX_TRACKED_ADDRESSES || counts.has(address)) {
      const n = (counts.get(address) ?? 0) + 1;
      counts.set(address, n);
      if (n > AUTH_ATTEMPTS_PER_MINUTE) return "too many sign-in attempts from this address; try again in a minute";
    }
    if (known) return step === "finish" && ++this.attempts.known > AUTH_ATTEMPTS_ALL_PER_MINUTE ? "too many sign-in attempts; try again in a minute" : undefined;
    if (step === "begin" ? ++this.attempts.begins > AUTH_BEGINS_ALL_PER_MINUTE : ++this.attempts.all > AUTH_ATTEMPTS_ALL_PER_MINUTE) return "too many sign-in attempts; try again in a minute";
    return undefined;
  }

  /**
   * A failed login, claim or invite: counted against the address, and
   * written to the audit log with whether the address has signed in before.
   * What is written in full is the AuditBudget's choice (by reason, owner
   * and address); the rest are in its minute's `refused.summary`.
   */
  private failed(action: string, address: string, why: string, owner?: PasskeyOwner): void {
    const reason = this.boundedReason(why);
    const key = addressKey(address, this.config.ipv6PrefixBits);
    this.budget.flush();
    // Most recent last. When full, a new address takes the place of the entry with the fewest failures (the oldest
    // of those), counted; an address at AUTH_FAILURES_PER_HOUR is never evicted, so a flood cannot lift a lockout.
    // A table full of lockouts takes no new address: it is still held to the shared begin and finish budgets.
    const table = this.failures.perAddress;
    const n = table.get(key);
    if (n === undefined && table.size >= MAX_TRACKED_ADDRESSES) {
      let victim: string | undefined;
      let fewest = AUTH_FAILURES_PER_HOUR;
      for (const [k, c] of table) {
        if (c < fewest) {
          victim = k;
          fewest = c;
          if (c === 1) break;
        }
      }
      if (victim !== undefined) {
        table.delete(victim);
        this.budget.evictedFailures++;
      }
    }
    if (n !== undefined || table.size < MAX_TRACKED_ADDRESSES) {
      table.delete(key);
      table.set(key, (n ?? 0) + 1);
    }
    // One naming a real owner is judged within that owner's own allowance (AuditBudget)
    if (!this.budget.take(`${action}: ${reason.slice(0, 120)}`, { key: owner?.keyHash, address: key })) return;
    const newAddress = !this.seenBefore(address);
    this.audit.append({
      owner: owner ? { label: owner.label, keyHash: owner.keyHash } : { keyHash: null },
      action,
      result: "refused",
      detail: reason.slice(0, 160),
      client: { address, newAddress },
    });
  }

  // ---- sessions

  private startSession(owner: PasskeyOwner, credentialId: string, address: string, action: string): Reply["cookie"] {
    const now = this.now();
    if (this.sessions.size >= MAX_SESSIONS) {
      // The session idle longest makes room
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
      this.end(oldest, "too many sessions");
    }
    const value = b64url(randomBytes(32));
    const session: Session = { idHash: sha256hex(value), ownerKeyHash: owner.keyHash, credentialId, label: owner.label, createdAt: now, lastSeen: now, address };
    this.sessions.set(session.idHash, session);
    this.lastSignIn.set(owner.keyHash, { address, at: now });
    if (this.lastSignIn.size > MAX_SESSIONS) this.lastSignIn.delete(this.lastSignIn.keys().next().value!);
    const addressHash = sha256hex(address);
    const newAddress = !this.seenBefore(address);
    // Written again at most once a day for an address, so a sign-in does not always write the store
    if (now - this.store.seenAt(addressHash) > 24 * 3600_000) {
      const at = new Date(now).toISOString();
      this.store.update((d) => void (d.seenAddresses = [...d.seenAddresses.filter((a) => a.hash !== addressHash), { hash: addressHash, at }].slice(-MAX_SEEN_ADDRESSES)));
    }
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash }, action, result: "ok", client: { address, newAddress } });
    return sessionCookie(value, SESSION_MAX_MS / 1000);
  }

  private end(session: Session, reason: string): void {
    this.sessions.delete(session.idHash);
    this.hooks.sessionEnded?.(session.idHash);
    this.audit.append({ owner: { label: session.label, keyHash: session.ownerKeyHash }, action: "session.end", result: "ended", detail: reason });
  }

  /** Why a session can no longer be used, if it cannot */
  private endReason(s: Session, now: number): string | undefined {
    if (now - s.createdAt >= SESSION_MAX_MS) return "8 hours since login";
    if (now - s.lastSeen >= SESSION_IDLE_MS) return "15 minutes idle";
    const found = this.store.find(s.credentialId);
    if (!found || found.owner.keyHash !== s.ownerKeyHash) return "owner or passkey removed";
    return undefined;
  }

  /**
   * The session a request's cookie names, while it is valid. Its idle time
   * starts again only for `active` requests: a POST, or a GET the page
   * marks as following a click, key or touch, so a page that only polls
   * does not keep a session open.
   */
  public session(cookieHeader: string | undefined, active = false): { session: Session; owner: PasskeyOwner } | undefined {
    const value = readSessionCookie(cookieHeader);
    if (!value || !this.enabled()) return undefined;
    const session = this.sessions.get(sha256hex(value));
    if (!session) return undefined;
    this.refresh();
    const reason = this.endReason(session, this.now());
    if (reason) {
      this.end(session, reason);
      return undefined;
    }
    if (active) session.lastSeen = this.now();
    return { session, owner: this.store.find(session.credentialId)!.owner };
  }

  /** Ends sessions past their time or whose owner was removed, drops old challenges and invites, and revokes invites whose makers no longer hold `owners`; run on the agent's 2 s timer */
  public sweep(): void {
    this.refresh();
    const now = this.now();
    for (const s of [...this.sessions.values()]) {
      const reason = this.endReason(s, now);
      if (reason) this.end(s, reason);
    }
    for (const [c, i] of this.challenges) if (i.expiresAt <= now) this.challenges.delete(c);
    for (const [h, i] of this.invites) if (i.expiresAt <= now) this.invites.delete(h);
    // An owner removed, or a role taken away, on the host
    this.revokeUnheld();
  }

  public sessionCount(): number {
    return this.sessions.size;
  }

  /** True when an owner signed in from this exact address in the last 90 days: shown in the audit log as `newAddress`, never a privilege */
  public seenBefore(address: string): boolean {
    return this.now() - this.store.seenAt(sha256hex(address)) < SEEN_ADDRESS_MAX_AGE_MS;
  }

  /** True while the session with this id hash is held (it may still be past its time until the next sweep) */
  public hasSession(idHash: string): boolean {
    return this.sessions.has(idHash);
  }

  public logout(session: Session): Reply {
    this.sessions.delete(session.idHash);
    this.hooks.sessionEnded?.(session.idHash);
    this.audit.append({ owner: { label: session.label, keyHash: session.ownerKeyHash }, action: "logout", result: "ok" });
    return { status: 200, body: { signedOut: true }, cookie: sessionCookie("", 0) };
  }

  // ---- state for the page (no session needed)

  public claimOpen(): boolean {
    return this.enabled() && !!this.config.claimHash && !this.store.claimUsed(this.config.claimHash) && this.owners().length === 0 && readClaimMarker(this.store.file) === undefined;
  }

  /** The node was claimed (agent/claim.used) but no passkey owner is left: only `activeagent claim-reset` with a new claimHash opens the claim again */
  public ownersLost(): boolean {
    return this.enabled() && this.owners().length === 0 && readClaimMarker(this.store.file) !== undefined;
  }

  public state(cookieHeader: string | undefined, active = false): Reply {
    const s = this.session(cookieHeader, active);
    return {
      status: 200,
      body: {
        passkeys: this.enabled(),
        claimOpen: this.claimOpen(),
        ownersLost: this.ownersLost(),
        signedIn: !!s,
        session: s
          ? {
              label: s.owner.label,
              keyHash: s.owner.keyHash,
              roles: s.owner.roles,
              expiresAt: new Date(s.session.createdAt + SESSION_MAX_MS).toISOString(),
              idleMinutes: SESSION_IDLE_MS / 60000,
              idleEndsAt: new Date(s.session.lastSeen + SESSION_IDLE_MS).toISOString(),
            }
          : null,
      },
    };
  }

  // ---- registration (claim and invite)

  private creationOptions(challenge: string, userId: string, label: string) {
    return {
      challenge,
      rp: { id: this.config.rpId, name: "Activeledger node" },
      user: { id: userId, name: label, displayName: label },
      pubKeyCredParams: [-8, -7, -257].map((alg) => ({ type: "public-key", alg })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      timeout: CHALLENGE_MS,
      excludeCredentials: this.owners().flatMap((o) => o.credentials.map((c) => ({ type: "public-key", id: c.id }))),
    };
  }

  /**
   * The claim secret matches the configured hash and the claim is still open. The install wizard's code (six groups of
   * four from its alphabet) may be typed in lower case, or without its dashes: the hash is of the code as it was shown
   */
  private claimMatches(secret: unknown): boolean {
    if (typeof secret !== "string" || secret.length < 16 || secret.length > 256 || !this.claimOpen()) return false;
    const code = secret.replace(/[\s-]/g, "").toUpperCase();
    const shown = /^[0-9A-HJKMNP-TV-Z]{24}$/.test(code) ? code.match(/.{4}/g)!.join("-") : secret;
    return [secret, shown].some((s) => timingSafeEqual(Buffer.from(sha256hex(s)), Buffer.from(this.config.claimHash)));
  }

  private inviteFor(code: unknown): { hash: string; invite: Invite } | undefined {
    if (typeof code !== "string" || code.length < 16 || code.length > 128) return undefined;
    // Compared with every held hash in constant time (at most MAX_INVITES), not looked up
    const given = Buffer.from(sha256hex(code));
    let found: { hash: string; invite: Invite } | undefined;
    for (const [hash, invite] of this.invites) if (timingSafeEqual(given, Buffer.from(hash))) found = { hash, invite };
    return found && found.invite.expiresAt > this.now() && this.held(found.invite) ? found : undefined;
  }

  /** True while every maker of the invite is an owner with the `owners` role */
  private held(invite: Invite): boolean {
    const owners = this.owners();
    return invite.makers.every((k) => owners.some((o) => o.keyHash === k && o.roles.includes("owners")));
  }

  /** Revokes the open invites whose makers are no longer owners with the `owners` role */
  private revokeUnheld(): void {
    for (const [h, i] of this.invites) {
      // While the store cannot be read no invite is accepted (see held), and none is ended
      if (this.held(i) || this.storeError) continue;
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "invite.revoke", result: "ok", detail: `invite ${i.id} for ${i.label}: an owner who made it no longer has the owners role` });
      this.invites.delete(h);
    }
  }

  /** The first owner: the install step's claim secret, then a new passkey */
  public claimBegin(body: any, address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "begin");
    if (limit) return error(429, limit);
    if (!this.claimMatches(body?.secret)) {
      this.failed("claim.failed", address, "claim secret not valid or claim closed");
      return error(403, "the claim code is not valid, or this node is already claimed");
    }
    const label = cleanLabel(body?.label) || "owner";
    const userId = b64url(randomBytes(16));
    const issued = this.issue("claim", { userId, label }, undefined, !this.knownSource(address));
    if (!issued) return error(503, "too many sign-ins in progress; try again in a minute");
    return { status: 200, body: { publicKey: this.creationOptions(issued.challenge, userId, label), expiresAt: new Date(issued.expiresAt).toISOString() } };
  }

  public claimFinish(body: any, address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "finish");
    if (limit) return error(429, limit);
    const issued = this.take(clientDataChallenge(body?.credential?.response?.clientDataJSON), "claim");
    if (!issued) {
      this.failed("claim.failed", address, "challenge not issued, already used or expired");
      return error(400, "the challenge was not issued, was already used or has expired; start again");
    }
    if (!this.claimMatches(body?.secret)) {
      this.failed("claim.failed", address, "claim secret not valid or claim closed");
      return error(403, "the claim code is not valid, or this node is already claimed");
    }
    return this.enrol(
      body,
      address,
      issued,
      // Every role, config included, on purpose: there is no other owner yet to give one
      [...OWNER_ROLES],
      null,
      "claim",
      () => {
        this.store.update((d) => void d.claimUsed.push(this.config.claimHash));
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "claim.used", result: "ok", detail: "the claim secret cannot be used again" });
      },
      // Written before the owner is stored: losing passkeys.json does not open the claim again. Removed again if
      // the owner cannot be stored, so a failed write does not leave a claimed node with no owner
      () => {
        writeClaimMarker(this.store.file, this.config.claimHash, new Date(this.now()));
        return () => {
          if (readClaimMarker(this.store.file)?.claimHash === this.config.claimHash) fs.rmSync(path.join(path.dirname(this.store.file), CLAIM_MARKER), { force: true });
        };
      }
    );
  }

  /** An owner invited by an approved `owner.invite`: the one-time code, then a new passkey */
  public inviteBegin(body: any, address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "begin");
    if (limit) return error(429, limit);
    const found = this.inviteFor(body?.code);
    if (!found) {
      this.failed("invite.failed", address, "invite code not valid or expired");
      return error(403, "the invite code is not valid or has expired");
    }
    const userId = b64url(randomBytes(16));
    const issued = this.issue("invite", { userId, label: found.invite.label, inviteHash: found.hash }, undefined, !this.knownSource(address));
    if (!issued) return error(503, "too many sign-ins in progress; try again in a minute");
    return { status: 200, body: { publicKey: this.creationOptions(issued.challenge, userId, found.invite.label), expiresAt: new Date(issued.expiresAt).toISOString() } };
  }

  public inviteFinish(body: any, address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "finish");
    if (limit) return error(429, limit);
    const issued = this.take(clientDataChallenge(body?.credential?.response?.clientDataJSON), "invite");
    const found = this.inviteFor(body?.code);
    if (!issued || !found || found.hash !== issued.bound.inviteHash) {
      this.failed("invite.failed", address, issued ? "invite code not valid or expired" : "challenge not issued, already used or expired");
      return error(issued ? 403 : 400, issued ? "the invite code is not valid or has expired" : "the challenge was not issued, was already used or has expired; start again");
    }
    return this.enrol(body, address, issued, found.invite.roles, found.invite.invitedBy, `invite ${found.invite.approvalId}`, () => this.invites.delete(found.hash));
  }

  /** Verifies the new credential, stores the owner, starts a session */
  private enrol(body: any, address: string, issued: Issued, roles: OwnerRole[], invitedBy: string | null, how: string, done: () => void, before?: () => () => void): Reply {
    let cred;
    try {
      cred = verifyRegistration(body?.credential as RegistrationResponse, this.expected(this.challengeOf(body)));
    } catch (e: any) {
      this.failed(how === "claim" ? "claim.failed" : "invite.failed", address, e instanceof WebAuthnError ? e.message : "registration not readable");
      return error(400, `the passkey was not accepted: ${e instanceof WebAuthnError ? e.message : "not readable"}`);
    }
    if (this.store.find(cred.credentialId)) return error(409, "this passkey is already registered");
    if (this.owners().length >= MAX_OWNERS) return error(409, `at most ${MAX_OWNERS} owners can be pinned`);
    const now = new Date(this.now()).toISOString();
    const owner: PasskeyOwner = {
      label: issued.bound.label,
      keyHash: ActiveCrypto.keyHash(cred.publicPem),
      userId: issued.bound.userId,
      roles,
      created: now,
      credentials: [
        {
          id: cred.credentialId,
          publicPem: cred.publicPem,
          alg: cred.alg,
          signCount: cred.signCount,
          label: issued.bound.label,
          created: now,
          lastUsed: now,
          backupEligible: cred.backupEligible,
          backedUp: cred.backedUp,
        },
      ],
      invitedBy,
      confirmedAt: null,
    };
    const undo = before?.();
    try {
      this.store.update((d) => void d.owners.push(owner));
    } catch (e) {
      undo?.();
      throw e;
    }
    done();
    // The agent enters owner.add from the difference with its log, as for the owners file, marked as enrolled here
    this.hooks.ownersChanged({ keyHash: owner.keyHash, how });
    const cookie = this.startSession(owner, cred.credentialId, address, "login.ok");
    return { status: 200, body: { registered: true, label: owner.label, keyHash: owner.keyHash, roles, via: how.split(" ")[0] }, cookie };
  }

  private challengeOf(body: any): string {
    return clientDataChallenge(body?.credential?.response?.clientDataJSON) ?? "";
  }

  // ---- login

  public loginBegin(address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "begin");
    if (limit) return error(429, limit);
    const issued = this.issue("login", {}, loginChallenge(), !this.knownSource(address));
    if (!issued) return error(503, "too many sign-ins in progress; try again in a minute");
    return {
      status: 200,
      body: {
        publicKey: { challenge: issued.challenge, rpId: this.config.rpId, userVerification: "required", timeout: CHALLENGE_MS, allowCredentials: [] },
        expiresAt: new Date(issued.expiresAt).toISOString(),
      },
    };
  }

  public loginFinish(body: any, address: string): Reply {
    if (!this.enabled()) return error(404, "passkeys are not set up in the agent config");
    const limit = this.limited(address, "finish");
    if (limit) return error(429, limit);
    const challenge = this.challengeOf(body);
    const issued = this.take(challenge, "login");
    this.refresh();
    const found = typeof body?.credential?.id === "string" ? this.store.find(body.credential.id) : undefined;
    if (!issued) {
      this.failed("login.failed", address, "challenge not issued, already used or expired", found?.owner);
      return error(401, "the sign-in was not accepted; start again");
    }
    if (!found) {
      this.failed("login.failed", address, "passkey not registered on this node");
      return error(401, "the sign-in was not accepted; start again");
    }
    const result = this.assertWith(found.owner, found.credential, body.credential, challenge);
    if ("error" in result) {
      this.failed("login.failed", address, result.error, found.owner);
      return error(401, "the sign-in was not accepted; start again");
    }
    const cookie = this.startSession(found.owner, found.credential.id, address, "login.ok");
    return { status: 200, body: { signedIn: true, label: found.owner.label, keyHash: found.owner.keyHash, roles: found.owner.roles }, cookie };
  }

  /** Verifies an assertion by one of `owner`'s passkeys for `challenge` and stores its new counter */
  public assertOwner(owner: PasskeyOwner, credential: any, challenge: string): { ok: true; credentialId: string } | { error: string } {
    const found = typeof credential?.id === "string" ? this.store.find(credential.id) : undefined;
    if (!found || found.owner.keyHash !== owner.keyHash) return { error: "passkey does not belong to this owner" };
    const r = this.assertWith(found.owner, found.credential, credential, challenge);
    return "error" in r ? r : { ok: true, credentialId: found.credential.id };
  }

  private assertWith(owner: PasskeyOwner, stored: PasskeyCredential, credential: any, challenge: string): { ok: true } | { error: string } {
    let r;
    try {
      r = verifyAssertion(credential as AssertionResponse, this.expected(challenge), {
        credentialId: stored.id,
        publicPem: stored.publicPem,
        alg: stored.alg,
        signCount: stored.signCount,
        userHandle: owner.userId,
      });
    } catch (e: any) {
      return { error: e instanceof WebAuthnError ? e.message : "assertion not readable" };
    }
    const now = new Date(this.now()).toISOString();
    this.store.update((d) => {
      const c = d.owners.find((o) => o.keyHash === owner.keyHash)?.credentials.find((x) => x.id === stored.id);
      if (c) Object.assign(c, { signCount: r.signCount, backedUp: r.backedUp, lastUsed: now });
    });
    return { ok: true };
  }

  // ---- invites

  /**
   * A one-time invite code for a new owner, made by an applied `owner.invite`
   * approval, valid `hours` (at most INVITE_MS). Only its sha256 is kept, in
   * memory; the code is returned this once. It works while every one of
   * `makers` is an owner with the `owners` role.
   */
  public createInvite(label: string, roles: OwnerRole[], approvalId: string, invitedBy: string, makers: string[], hours = INVITE_HOURS.default): { code: string; expiresAt: string } | undefined {
    const now = this.now();
    for (const [h, i] of this.invites) if (i.expiresAt <= now) this.invites.delete(h);
    if (this.invites.size >= MAX_INVITES) return undefined;
    const code = b64url(randomBytes(18));
    const expiresAt = now + Math.min(INVITE_MS, Math.max(INVITE_HOURS.min, hours) * 3600_000);
    this.invites.set(sha256hex(code), { id: approvalId, label: cleanLabel(label) || "owner", roles, approvalId, invitedBy, makers, createdAt: now, expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Invites not yet used or expired, without their codes or hashes */
  public pendingInvites(): { id: string; label: string; roles: OwnerRole[]; invitedBy: string; createdAt: string; expiresAt: string }[] {
    const now = this.now();
    return [...this.invites.values()]
      .filter((i) => i.expiresAt > now && this.held(i))
      .map((i) => ({ id: i.id, label: i.label, roles: i.roles, invitedBy: i.invitedBy, createdAt: new Date(i.createdAt).toISOString(), expiresAt: new Date(i.expiresAt).toISOString() }));
  }

  /** Ends an unused invite by its id (the approval that made it); its code no longer works */
  public revokeInvite(id: unknown): Invite | undefined {
    for (const [h, i] of this.invites) {
      if (i.id === id) {
        this.invites.delete(h);
        return i;
      }
    }
    return undefined;
  }

  /** Removes a passkey owner (an applied `owner.remove`): its sessions end at once, the invites it made are revoked, and the agent logs `owner.remove` */
  public removeOwner(keyHash: string): void {
    this.store.update((d) => {
      // Who the removed owner counted as goes on counting for those it invited: an
      // unconfirmed invitee, or an invite not used yet, would otherwise count as a
      // person of its own once its inviter is gone
      const person = personOf(d.owners, keyHash);
      for (const o of d.owners) if (o.invitedBy === keyHash && !o.confirmedAt) o.invitedBy = person;
      for (const i of this.invites.values()) if (i.invitedBy === keyHash) i.invitedBy = person;
      d.owners = d.owners.filter((o) => o.keyHash !== keyHash);
    });
    for (const s of [...this.sessions.values()]) if (s.ownerKeyHash === keyHash) this.end(s, "owner or passkey removed");
    this.lastSignIn.delete(keyHash);
    this.hooks.ownersChanged();
    this.revokeUnheld();
  }

  /** Sets a passkey owner's roles (an applied `owner.roles`); its sessions keep going with the new roles from the next request. Without `owners`, the invites it made are revoked */
  public setRoles(keyHash: string, roles: OwnerRole[]): void {
    this.store.update((d) => {
      const o = d.owners.find((x) => x.keyHash === keyHash);
      if (o) o.roles = OWNER_ROLES.filter((r) => roles.includes(r));
    });
    this.hooks.ownersChanged();
    this.revokeUnheld();
  }

  /** The owner's last sign-in since the agent started, its address redacted */
  public lastSeen(keyHash: string): { address: string; at: string } | null {
    const s = this.lastSignIn.get(keyHash);
    return s ? { address: redactAddress(s.address), at: new Date(s.at).toISOString() } : null;
  }
}

/**
 * The person an owner counts as when owners are counted for a threshold:
 * itself, unless an invite made it and the host has not confirmed it, when
 * it counts as the owner who began the invite (followed back to a claimed
 * or confirmed owner, or to an inviter no longer listed, which is then the
 * root of the chain).
 */
export const personOf = (owners: PasskeyOwner[], keyHash: string): string => {
  const seen = new Set<string>();
  let k = keyHash;
  while (!seen.has(k)) {
    seen.add(k);
    const o = owners.find((x) => x.keyHash === k);
    if (!o || !o.invitedBy || o.confirmedAt) return k;
    k = o.invitedBy;
  }
  return k;
};

/** How many different people `keyHashes` are, by personOf */
export const peopleAmong = (owners: PasskeyOwner[], keyHashes: string[]): number => new Set(keyHashes.map((k) => personOf(owners, k))).size;

/**
 * `activeagent owner-confirm`: marks the invited owner with `label` (or with
 * `keyHash`, when two share the label) as confirmed by the host to be
 * another person, so it counts on its own for thresholds. Run on the host
 * as the agent's user. Returns the owner confirmed, or throws why not.
 */
export const confirmOwner = (store: PasskeyStore, label: string, keyHash: string | undefined, now: Date): PasskeyOwner => {
  store.reload();
  const matches = store.owners().filter((o) => o.label === label && (keyHash === undefined || o.keyHash === keyHash));
  if (matches.length === 0) throw new Error(`no passkey owner is labelled ${JSON.stringify(label)}${keyHash ? ` with key hash ${keyHash}` : ""}`);
  if (matches.length > 1) throw new Error(`${matches.length} owners are labelled ${JSON.stringify(label)}; name one with --key-hash (${matches.map((o) => o.keyHash).join(", ")})`);
  const owner = matches[0];
  if (!owner.invitedBy) throw new Error(`${label} claimed the node; only an invited owner needs confirming`);
  if (owner.confirmedAt) throw new Error(`${label} was already confirmed at ${owner.confirmedAt}`);
  store.update((d) => {
    const o = d.owners.find((x) => x.keyHash === owner.keyHash);
    if (o) o.confirmedAt = now.toISOString();
  });
  const confirmed = store.owners().find((o) => o.keyHash === owner.keyHash);
  if (!confirmed?.confirmedAt) throw new Error(`${label} could not be marked; check agent/passkeys.json`);
  return confirmed;
};
