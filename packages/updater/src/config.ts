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
import * as os from "os";
import * as path from "path";
import { ActionWindows, parseActionWindows, readPlainFile } from "@activeledger/activeagent";

/** An Ed25519 key that may sign a catalog or a profile */
export interface Signer {
  id: string;
  publicPem: string;
}

export interface Approver {
  label: string;
  keyHash: string;
  credentialId: string;
  publicKeyHash: string;
}

export interface NpmComponent {
  /** The npm package name, such as @activeledger/activeledger */
  package: string;
  /** The binary the node's start command runs from the release folder, relative to it */
  bin?: string;
}

export interface StoreAgreement {
  /** Loopback or neighbour URLs; `{stream}` is replaced by each stream id */
  urls: string[];
  streams: string[];
  reads: number;
  intervalSeconds: number;
}

/**
 * The updater's config. It is owned by root and only readable by the node
 * user: the start check refuses a config file (or its folder) the updater
 * can write. Commands are argument arrays, never shell strings.
 */
export interface UpdaterConfig {
  enabled: boolean;
  /** A Unix socket (mode 0660, group `socketGroup`); "" listens on host:port instead */
  socket: string;
  socketGroup: string;
  /** Loopback only, used when `socket` is "" */
  host: string;
  port: number;
  /** Components that may be installed with no installed version recorded (a fresh host); remove them after the first install */
  firstInstall: string[];
  /** The agent's /o/hello on loopback: after an agent update it must answer with the new version */
  agentHello: string;
  /** Required when `socket` is "": every request carries it as `authorization: Bearer <secret>` (32 characters or more) */
  tcpSecret?: string;
  /** The updater's own folder (state, used nonces, catalog sequence, backups, staging, its log), mode 0700 */
  stateDir: string;
  /** Releases go to `<installRoot>/releases/<component>/<version>-<hash>`; `<installRoot>/current/<component>` points at the running one */
  installRoot: string;
  /** Data folders the updater never writes; refused if they overlap installRoot or stateDir */
  dataDirs: string[];
  /** The node's identity hash, as the agent binds approvals to it */
  nodeId: string;
  /** The platform this node runs, as the catalog names it (such as linux-x64-node24) */
  target: string;
  /** npm registry base URL, https only */
  registry: string;
  /**
   * A root-owned npmrc the updater cannot write, with a `registry=` line equal
   * to `registry`. npm ci reads it as both its user and global config.
   */
  npmrc: string;
  /** A CA file for a private registry mirror */
  registryCa: string;
  /**
   * Hosts, apart from the registry, that a shrinkwrap entry may resolve to
   * (each still with a sha512 integrity). Empty by default; the engine's
   * uWebSockets.js is pinned to GitHub's archive of one commit, so engine
   * updates need ["codeload.github.com"] and nothing broader.
   */
  registryExtraHosts: string[];
  /** Hosts a registry redirect may go to, apart from the registry's own */
  allowHosts: string[];
  maxDownloadBytes: number;
  downloadTimeoutMs: number;
  /** The npm command, as an argument array */
  npm: string[];
  components: Record<string, NpmComponent>;
  catalog: {
    /** A local file, or an https URL the updater fetches */
    file: string;
    url: string;
    signers: Signer[];
    threshold: number;
    /** No release below these is ever installed */
    /** Required, x.y.z, for every npm component: no entry below it is installed */
    minVersions: Record<string, string>;
  };
  /** The signed operator profile with external components; "" for none */
  profile: { file: string; signers: Signer[]; threshold: number };
  approvals: {
    /** The read-only copy of the passkey owners the agent provides; the updater cannot write it */
    passkeys: string;
    rpId: string;
    origins: string[];
    /**
     * The credentials whose approvals count, pinned on the host (activeupdate
     * approver-add): the owner's key hash, the credential id and the hash of
     * its public key. Required. Roles in the agent's copy are not read.
     */
    approvers: Approver[];
    /** The agent's user (name or uid): owner, with root, of the passkey copy and its folder */
    agentUser: string;
    thresholds: Record<string, number>;
    /** The least cancel window after the last owner's grant when more than one owner is needed */
    cancelSeconds: number;
    actionWindows?: ActionWindows;
    /** A break-glass file next to this config: `{until, reason}`, at most 24 hours ahead */
    breakGlass: string;
  };
  /** Restarting the agent after an agent update or its rollback: `restart`, or `stop` and `start` (argument arrays, run like node commands) */
  agent: { stop: string[]; start: string[]; restart: string[] };
  node: {
    stop: string[];
    start: string[];
    /** The node's status URL on loopback */
    status: string;
    commandTimeoutMs: number;
    /** The node's log file, read for error codes after a start: the engine's JSON log (log.file) */
    log: string;
    /**
     * "json": the node runs with log.format "json", so its log is read as JSON
     * lines. Required: no other value is read, and text lines are never parsed.
     */
    logFormat: string;
    /** The node's pid file (the node folder's .PID, {"activeledger": pid}, or a plain number): the status must come from that process */
    pidFile: string;
  };
  health: {
    timeoutSeconds: number;
    cleanLogSeconds: number;
    logFailCodes: string[];
    /** The highest failed-transaction count the node may report after its start */
    maxFailed: number;
    pollMs: number;
    /**
     * The status must come from the node's own listening socket, checked in
     * /proc before and after each read (Linux). false turns this off and the
     * gate then trusts whatever answers on the status port.
     */
    ownerCheck?: boolean;
    /** Require a transaction committed since the start, after the clean-log wait (an operator's test transaction on a quiet network) */
    requireCommitted?: boolean;
    storeAgreement?: StoreAgreement;
    /** Operator attestation: a message signed by one of these keys, bound to the run */
    attestation?: { signers: Signer[]; timeoutSeconds: number };
  };
  preflight: { minFreeBytes: number; minFreeMemBytes?: number };
  roll?: { start: string; timezone: string; order: string[]; slotMinutes: number };
  pauseComponents: { id: string; stop: string[]; start: string[] }[];
  backupsKeep: number;
  /** Refuse "return to previous" when the previous release cannot run at the node's current build */
  refuseIfBuildIncompatible: boolean;
  /** Handler limits for external components */
  handler: { maxOutputBytes: number };
  configFile?: string;
}

export const UPDATER_DEFAULTS: UpdaterConfig = {
  enabled: false,
  socket: "/run/activeledger/update.sock",
  agentHello: "http://127.0.0.1:5265/o/hello",
  firstInstall: [],
  npmrc: "/etc/activeledger/updater.npmrc",
  socketGroup: "al-agent",
  host: "127.0.0.1",
  port: 5266,
  stateDir: "/var/lib/activeledger/update",
  installRoot: "/opt/activeledger",
  dataDirs: [],
  nodeId: "",
  target: "",
  registry: "https://registry.npmjs.org",
  registryCa: "",
  registryExtraHosts: [],
  allowHosts: [],
  maxDownloadBytes: 64 * 1024 * 1024,
  downloadTimeoutMs: 120_000,
  npm: ["npm"],
  components: {
    engine: { package: "@activeledger/activeledger" },
    agent: { package: "@activeledger/activeagent" },
  },
  catalog: { file: "", url: "", signers: [], threshold: 1, minVersions: {} },
  profile: { file: "", signers: [], threshold: 1 },
  approvals: { passkeys: "", rpId: "", origins: [], approvers: [], agentUser: "al-agent", thresholds: {}, cancelSeconds: 60, breakGlass: "break-glass.json" },
  agent: { stop: [], start: [], restart: [] },
  node: { stop: [], start: [], status: "http://127.0.0.1:5260/a/status", commandTimeoutMs: 60_000, log: "", logFormat: "text", pidFile: "" },
  health: { timeoutSeconds: 120, cleanLogSeconds: 60, logFailCodes: [], maxFailed: 0, pollMs: 1000 },
  preflight: { minFreeBytes: 512 * 1024 * 1024 },
  pauseComponents: [],
  backupsKeep: 10,
  refuseIfBuildIncompatible: true,
  handler: { maxOutputBytes: 256 * 1024 },
};

const isCommand = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0 && !x.includes("\0"));

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Returns why the config cannot be used */
export const configRefusal = (c: UpdaterConfig): string | undefined => {
  let registry: URL;
  try {
    registry = new URL(c.registry);
  } catch {
    return "registry is not a URL";
  }
  if (registry.protocol !== "https:") return "registry must be https";
  if (!Array.isArray(c.registryExtraHosts) || !c.registryExtraHosts.every((h) => typeof h === "string" && /^(?=.*[a-z])[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h))) {
    return "registryExtraHosts must be a list of host names (such as codeload.github.com), no scheme, port or wildcard";
  }
  if (c.catalog.url && !c.catalog.url.startsWith("https://")) return "catalog.url must be https";
  if (!c.catalog.file && !c.catalog.url) return "catalog.file or catalog.url is required";
  if (!c.catalog.signers.length) return "catalog.signers must pin at least one key";
  if (!Number.isInteger(c.catalog.threshold) || c.catalog.threshold < 1 || c.catalog.threshold > c.catalog.signers.length) {
    return "catalog.threshold must be from 1 to the number of catalog signers";
  }
  if (c.roll && (!Number.isInteger(c.roll.slotMinutes) || c.roll.slotMinutes < 1)) return "roll.slotMinutes must be a whole number from 1";
  if (c.health.attestation && (!Number.isInteger(c.health.attestation.timeoutSeconds) || c.health.attestation.timeoutSeconds < 1)) return "health.attestation.timeoutSeconds must be a whole number from 1";
  if (c.profile.file && (!c.profile.signers.length || !Number.isInteger(c.profile.threshold) || c.profile.threshold < 1 || c.profile.threshold > c.profile.signers.length)) {
    return "profile.signers and profile.threshold are required with profile.file";
  }
  if (!c.target) return "target is required (the platform this node runs, as the catalog names it)";
  if (!c.nodeId) return "nodeId is required (the node's identity hash)";
  if (!c.approvals.passkeys) return "approvals.passkeys is required";
  if (!c.approvals.rpId || !c.approvals.origins.length) return "approvals.rpId and approvals.origins are required";
  const hex = (h: unknown) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
  if (!Array.isArray(c.approvals.approvers) || !c.approvals.approvers.length || !c.approvals.approvers.every((p) => hex(p?.keyHash) && hex(p?.publicKeyHash) && typeof p?.credentialId === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(p.credentialId))) {
    return "approvals.approvers must pin at least one credential ({label, keyHash, credentialId, publicKeyHash}; see activeupdate approver-add)";
  }
  if (!isCommand(c.npm)) return "npm must be an argument array";
  for (const [name, cmd] of [["node.stop", c.node.stop], ["node.start", c.node.start]] as const) {
    if (!isCommand(cmd)) return `${name} must be an argument array`;
  }
  for (const p of c.pauseComponents) {
    if (!p.id || !isCommand(p.stop) || !isCommand(p.start)) return "each pauseComponents entry needs id, stop and start argument arrays";
  }
  let status: URL;
  try {
    status = new URL(c.node.status);
  } catch {
    return "node.status is not a URL";
  }
  if (!/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(status.hostname)) return "node.status must be on loopback";
  if (!c.socket && c.host !== "127.0.0.1" && c.host !== "::1") return "host must be loopback when no socket is set";
  try {
    const u = new URL(c.agentHello);
    if (u.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)) return "agentHello must be an http URL on loopback";
  } catch {
    return "agentHello must be an http URL on loopback";
  }
  if (!path.isAbsolute(c.npmrc)) return "npmrc must be an absolute path";
  if (c.components.agent) {
    const argv = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0) && String(v[0]).startsWith("/");
    if (!c.agent || !(argv(c.agent.restart) || (argv(c.agent.stop) && argv(c.agent.start)))) {
      return "agent updates need agent.restart, or agent.stop and agent.start, as argument arrays starting with an absolute path; or remove components.agent";
    }
  }
  // Numbers are numbers: a string such as "1G" would make every comparison false
  const whole: [string, unknown][] = [
    ["port", c.port],
    ["preflight.minFreeBytes", c.preflight.minFreeBytes],
    ["preflight.minFreeMemBytes", c.preflight.minFreeMemBytes ?? 0],
    ["health.maxFailed", c.health.maxFailed],
    ["health.pollMs", c.health.pollMs],
    ["node.commandTimeoutMs", c.node.commandTimeoutMs],
    ["backupsKeep", c.backupsKeep],
    ["handler.maxOutputBytes", c.handler.maxOutputBytes],
    ["catalog.threshold", c.catalog.threshold],
  ];
  for (const [key, v] of whole) if (!Number.isSafeInteger(v) || (v as number) < 0) return `${key} must be a whole number, 0 or more`;
  for (const [key, v] of [["health.timeoutSeconds", c.health.timeoutSeconds], ["health.cleanLogSeconds", c.health.cleanLogSeconds]] as const) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return `${key} must be a number, 0 or more`;
  }
  for (const id of Object.keys(c.components)) {
    if (!/^\d+\.\d+\.\d+$/.test(String(c.catalog.minVersions?.[id] ?? ""))) return `catalog.minVersions.${id} must be x.y.z`;
  }
  if (!Array.isArray(c.firstInstall) || !c.firstInstall.every((x) => typeof x === "string")) return "firstInstall must be a list of component ids";
  if (!c.socket && (typeof c.tcpSecret !== "string" || c.tcpSecret.length < 32)) return "tcpSecret (32 characters or more) is required when no socket is set";
  for (const dir of c.dataDirs) {
    const d = path.resolve(dir);
    if (inside(d, path.resolve(c.installRoot)) || inside(path.resolve(c.installRoot), d) || inside(d, path.resolve(c.stateDir)) || inside(path.resolve(c.stateDir), d)) {
      return `data folder ${dir} overlaps installRoot or stateDir; the updater never writes data folders`;
    }
  }
  if (c.roll && (!c.roll.order.includes(c.nodeId) || !/^\d\d:\d\d$/.test(c.roll.start) || !(c.roll.slotMinutes > 0))) {
    return "roll needs start (HH:MM), slotMinutes and an order that lists this node's id";
  }
  if (c.health.storeAgreement && !(c.health.storeAgreement.reads >= 1 && c.health.storeAgreement.urls.every((u) => /^https?:\/\//.test(u)))) {
    return "health.storeAgreement needs reads of 1 or more and http(s) urls";
  }
  if (!c.node.log || !c.health.logFailCodes.length) return "node.log and at least one health.logFailCodes entry are required: the health gate reads the node's log";
  if (c.node.logFormat !== "json") return 'node.logFormat must be "json": the health gate reads only the engine\'s JSON log lines (log.format "json" and log.file in the node\'s config), never a text log';
  if (c.health.ownerCheck !== undefined && typeof c.health.ownerCheck !== "boolean") return "health.ownerCheck must be true or false";
  if (!c.node.pidFile && c.health.ownerCheck !== false) return "node.pidFile is required: the health gate checks the status comes from the node's own process";
  const dup = (values: string[]) => new Set(values).size !== values.length;
  const pems = (list: Signer[]) => list.map((x) => String(x.publicPem ?? "").replace(/\s+/g, ""));
  if (dup(c.catalog.signers.map((x) => x.id)) || dup(pems(c.catalog.signers))) return "catalog.signers must not repeat an id or a key";
  if (dup(c.profile.signers.map((x) => x.id)) || dup(pems(c.profile.signers))) return "profile.signers must not repeat an id or a key";
  if (dup(c.approvals.approvers.map((x) => x.credentialId)) || dup(c.approvals.approvers.map((x) => x.publicKeyHash))) {
    return "approvals.approvers must not repeat a credential id or a public key hash";
  }
  const cancelMax = 240;
  if (!Number.isInteger(c.approvals.cancelSeconds) || c.approvals.cancelSeconds < 0 || c.approvals.cancelSeconds > cancelMax) {
    return `approvals.cancelSeconds must be a whole number from 0 to ${cancelMax} (an approval lives 300 seconds)`;
  }
  for (const action of ["update", "rollback"]) {
    if (c.approvals.thresholds[action] === undefined) return `approvals.thresholds.${action} is required (the owners an ${action} needs)`;
  }
  for (const [action, n] of Object.entries(c.approvals.thresholds)) {
    if (!Number.isInteger(n) || n < 1 || n > 5) return `approvals.thresholds.${action} must be a whole number from 1 to 5`;
  }
  if (!Number.isInteger(c.backupsKeep) || c.backupsKeep < 2) return "backupsKeep must be 2 or more";
  return undefined;
};

const merge = (base: any, raw: any): any => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw === undefined ? base : raw;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(raw)) {
    out[k] = base && typeof base[k] === "object" && !Array.isArray(base[k]) && base[k] !== null ? merge(base[k], v) : v;
  }
  return out;
};

/** Reads the updater config; a missing file gives the defaults, which are off */
export const loadUpdaterConfig = (file: string): UpdaterConfig => {
  const raw = fs.existsSync(file) ? JSON.parse(readPlainFile(file)) : {};
  const config: UpdaterConfig = merge(UPDATER_DEFAULTS, raw);
  if (raw.components) config.components = raw.components;
  config.enabled = raw.enabled === true;
  config.configFile = path.resolve(file);
  config.approvals.actionWindows = parseActionWindows(raw.approvals?.actionWindows);
  const base = path.dirname(config.configFile);
  for (const signer of [...config.catalog.signers, ...config.profile.signers, ...(config.health.attestation?.signers ?? [])]) {
    // A signer may name a PEM file next to the config instead of holding the key
    if (!signer.publicPem && (signer as any).pemFile) signer.publicPem = readPlainFile(path.resolve(base, (signer as any).pemFile), 16 * 1024);
  }
  const refusal = config.enabled ? configRefusal(config) : undefined;
  if (refusal) throw new Error(`${refusal} in ${file}`);
  return config;
};

/** What the start check needs from the host; a seam for tests */
export interface UpdaterAccess {
  uid: () => number | undefined;
  canWrite: (file: string) => boolean;
  exists: (file: string) => boolean;
  /** Owner, mode and kind; leave out to check writability only */
  stat?: (file: string) => { uid: number; mode: number; dir: boolean } | undefined;
  realpath?: (file: string) => string;
  /** A user's id from its name (or a number), undefined when unknown */
  uidOf?: (user: string) => number | undefined;
  /** Like stat, without following a symbolic link: undefined when missing, throws when it cannot be examined */
  lstat?: (file: string) => { uid: number; mode: number; dir: boolean; link: boolean } | undefined;
}

const writable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

export const PROCESS_UPDATER_ACCESS: UpdaterAccess = {
  uid: () => process.getuid?.(),
  canWrite: writable,
  exists: (file) => fs.existsSync(file),
  stat: (file) => {
    try {
      const st = fs.statSync(file);
      return { uid: st.uid, mode: st.mode, dir: st.isDirectory() };
    } catch {
      return undefined;
    }
  },
  realpath: (file) => fs.realpathSync(file),
  uidOf: (user) => {
    if (/^\d+$/.test(user)) return Number(user);
    try {
      for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
        const f = line.split(":");
        if (f[0] === user && /^\d+$/.test(f[2] ?? "")) return Number(f[2]);
      }
    } catch {
      // no passwd file
    }
    return undefined;
  },
  lstat: (file) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch (e: any) {
      // Missing is an answer; anything else (no permission, a loop) is thrown and refused by the caller
      if (e?.code === "ENOENT") return undefined;
      throw e;
    }
    return { uid: st.uid, mode: st.mode, dir: st.isDirectory(), link: st.isSymbolicLink() };
  },
};

/** One chain from a path up to /: the first entry that is writable by the updater's user, not root-owned, or group/other writable (sticky folders allowed), or cannot be examined */
const unsafeInChain = (start: string, access: UpdaterAccess, named: boolean): string | undefined => {
  let p = start;
  for (;;) {
    let st: { uid: number; mode: number; dir: boolean; link?: boolean } | undefined;
    let present: boolean;
    try {
      // On the path as named a symbolic link is judged as itself (lstat): it must be root-owned, in folders checked the same way
      if (named && access.lstat) {
        st = access.lstat(p);
        present = st !== undefined;
      } else {
        present = access.exists(p);
        st = present ? access.stat?.(p) : undefined;
      }
    } catch {
      return p;
    }
    if (present) {
      if (!(st?.link && st.uid === 0) && access.canWrite(p)) return p;
      if (st && (st.uid !== 0 || (!st.link && st.mode & 0o022 && !(st.dir && st.mode & 0o1000)))) return p;
    }
    const up = path.dirname(p);
    if (up === p) return undefined;
    p = up;
  }
};

/**
 * Where a trusted file is not safe, or undefined. Both chains are checked:
 * every entry above the path as named (symbolic links not followed, each
 * link root-owned) and every folder above the target the links resolve to.
 * Unsafe means writable by the updater's user, or (where the host can stat)
 * not owned by root or writable by group or others; a sticky folder may be.
 * Anything that cannot be examined or resolved (a dangling link, a loop, no
 * permission) is unsafe. A file that does not exist yet is judged by the
 * deepest folder above it that does.
 */
export const writableInChain = (file: string, access: UpdaterAccess): string | undefined => {
  const named = path.resolve(file);
  const bad = unsafeInChain(named, access, true);
  if (bad) return bad;
  if (!access.realpath) return undefined;
  // The deepest entry that exists, as named
  let existing = named;
  for (;;) {
    let here: boolean;
    try {
      here = access.lstat ? access.lstat(existing) !== undefined : access.exists(existing);
    } catch {
      return existing;
    }
    if (here) break;
    const up = path.dirname(existing);
    if (up === existing) return named;
    existing = up;
  }
  let real: string;
  try {
    real = access.realpath(existing);
  } catch {
    return existing;
  }
  return real === existing ? undefined : unsafeInChain(real, access, false);
};

/**
 * The passkey copy and its folder are the agent's: each owned by root or the
 * agent's user (`approvals.agentUser`), never by the updater's user, not
 * writable by the updater, group or others; a link on the way must be
 * root-owned, and every folder above is checked as for other trusted files.
 */
export const passkeyCopyRefusal = (c: UpdaterConfig, access: UpdaterAccess): string | undefined => {
  const agentUid = access.uidOf?.(c.approvals.agentUser);
  if (agentUid === undefined) return `approvals.agentUser (${c.approvals.agentUser || "not set"}) is not a known user on this host`;
  const me = access.uid();
  const check = (p: string, what: string): string | undefined => {
    let st: { uid: number; mode: number; dir: boolean; link?: boolean } | undefined;
    try {
      st = access.lstat ? access.lstat(p) : access.stat?.(p);
    } catch {
      return `${what} (${p}) cannot be examined`;
    }
    if (st?.link) {
      if (st.uid !== 0) return `${what} (${p}) is a link not owned by root`;
      let real: string;
      try {
        real = access.realpath ? access.realpath(p) : p;
      } catch {
        return `${what} (${p}) is a link that does not resolve`;
      }
      return check(real, what) ?? writableInChain(path.dirname(real), access);
    }
    if (access.canWrite(p)) return `${what} (${p}) is writable by the updater's user`;
    if (st && (st.uid === me || (st.uid !== 0 && st.uid !== agentUid))) return `${what} (${p}) must be owned by the agent's user or root, not the updater's`;
    if (st && st.mode & 0o022) return `${what} (${p}) is writable by group or others`;
    return undefined;
  };
  const share = path.dirname(c.approvals.passkeys);
  const bad = check(c.approvals.passkeys, "the passkey copy") ?? check(share, "the passkey copy's folder");
  if (bad) return bad;
  const above = writableInChain(path.dirname(share), access);
  return above ? `a folder above the passkey copy (${above}) is not root-owned or is writable by the updater's user, group or others` : undefined;
};

/** The value ACTIVEUPDATE_TEST_HOST_CHECKS must have for testHostChecksOff */
export const TEST_HOST_CHECKS_OFF = "off-for-a-test-in-the-temp-folder";

/**
 * TEST ONLY, for tests/network/updater-e2e.ts. The start check needs files
 * owned by root, which a test run as a normal user cannot make, so the end
 * to end test runs the updater with updaterStartRefusal skipped (the
 * not-root check stays). That happens only when NODE_ENV is "test",
 * ACTIVEUPDATE_TEST_HOST_CHECKS is TEST_HOST_CHECKS_OFF, and the config
 * file and every path the config names for state, install, npmrc, catalog
 * and passkeys are inside the OS temp folder. A production host meets none
 * of these.
 */
export const testHostChecksOff = (c: UpdaterConfig, env: NodeJS.ProcessEnv = process.env, tmp: string = os.tmpdir()): boolean => {
  if (env.NODE_ENV !== "test" || env.ACTIVEUPDATE_TEST_HOST_CHECKS !== TEST_HOST_CHECKS_OFF) return false;
  let base: string;
  try {
    base = fs.realpathSync(tmp);
  } catch {
    return false;
  }
  const paths = [c.configFile ?? "", c.stateDir, c.installRoot, c.npmrc, c.approvals.passkeys, c.catalog.file || path.join(base, "none")];
  return paths.every((p) => {
    if (!p || !path.isAbsolute(p)) return false;
    const rel = path.relative(base, path.resolve(p));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
};

/**
 * The updater runs as the node user, the owner of the install folder: not
 * root, unable to write its own config or the folder holding it, or the
 * passkey copy the agent provides, and able to write the install folder and
 * its state folder. Returns the reason it may not start.
 */
export const updaterStartRefusal = (c: UpdaterConfig, access: UpdaterAccess = PROCESS_UPDATER_ACCESS): string | undefined => {
  if (access.uid() === 0) return "the updater must not run as root; run it as the node user, the owner of the install folder";
  if (c.configFile && writableInChain(c.configFile, access)) {
    return `the updater's config file (${c.configFile}) or a folder above it (${writableInChain(c.configFile, access)}) is writable by the updater's user; they must be owned by root and read only to it`;
  }
  // Every other file the updater trusts, and every folder above it
  for (const [what, file] of [
    ["the profile", c.profile.file],
    ["the catalog file", c.catalog.file],
    ["the registry CA", c.registryCa],
  ] as const) {
    const w = file ? writableInChain(file, access) : undefined;
    if (w) return `${what} (${file}) or a folder above it (${w}) is writable by the updater's user; they must be owned by root`;
  }
  if (!access.exists(c.approvals.passkeys)) return `the passkey copy (${c.approvals.passkeys}) was not found; the agent writes it`;
  if (access.canWrite(c.approvals.passkeys)) return `the passkey copy (${c.approvals.passkeys}) is writable by the updater's user; it must be read only to it`;
  const copy = passkeyCopyRefusal(c, access);
  if (copy) return copy;
  if (!access.exists(c.installRoot) || !access.canWrite(c.installRoot)) return `the install folder (${c.installRoot}) must exist and be writable by the updater's user`;
  if (Object.keys(c.components).length) {
    if (!access.exists(c.npmrc)) return `the npmrc (${c.npmrc}) was not found; it pins the registry for npm ci`;
    if (writableInChain(c.npmrc, access)) return `the npmrc (${c.npmrc}) or a folder above it (${writableInChain(c.npmrc, access)}) is writable by the updater's user; they must be owned by root`;
    let lines: string[] = [];
    try {
      lines = fs.readFileSync(c.npmrc, "utf8").split(/\r?\n/).map((l) => l.trim());
    } catch {
      return `the npmrc (${c.npmrc}) cannot be read`;
    }
    const want = c.registry.replace(/\/+$/, "");
    if (!lines.some((l) => /^registry\s*=/.test(l) && l.replace(/^registry\s*=\s*/, "").replace(/\/+$/, "") === want)) return `the npmrc (${c.npmrc}) must set registry=${c.registry}`;
  }
  return undefined;
};
