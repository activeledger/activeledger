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
import { readPlainFile } from "./safefile";
import { ActionWindows, parseActionWindows } from "./windows";
import { TLS_DEFAULTS, TlsConfig, parseTls, tlsOn } from "./tls";
import { STORAGE_DEFAULTS, StorageConfig, parseStorage } from "./storage";

/**
 * The agent's own settings, from `agent/config.json` next to the node. The
 * agent never reads the node's config.json: what it needs from there comes
 * through the public config file the node writes (see publicconfig.ts).
 */
export interface AgentConfig {
  /** Off unless set: the agent refuses to start without it */
  enabled: boolean;
  /** What the page calls this node (see nodeName); "" for the host name, which only a signed-in owner sees. A name set here is seen by anyone who can open the page */
  name: string;
  /** Address to listen on. Loopback unless allowPrivateBind is set */
  host: string;
  port: number;
  /** Allow `host` to be a private (RFC 1918, CGNAT or ULA) address */
  allowPrivateBind: boolean;
  /** Extra Host header values to answer, such as a tunnel's name */
  allowHosts: string[];
  /** The node's working folder: .PID, .STATS and the public config are read from here */
  nodeDir: string;
  /** The node API, on loopback */
  node: string;
  /** How the store is read: directly on its port, or through the node API (see storage.ts) */
  storage: StorageConfig;
  /** Written by the node when `dashboard.enabled` is set */
  publicConfig: string;
  /** Pinned owner keys. In a folder the agent user can read but not write */
  owners: string;
  /** The node's identity file and config: the agent user must not be able to read either. "" says the node has none */
  identity: string;
  nodeConfig: string;
  /** Append-only, hash-chained */
  audit: string;
  /** A log file the supervisor writes the node's output to (optional) */
  log?: string;
  /** How much of the end of the log file a summary reads */
  logTailBytes: number;
  /** How long a signed request stays valid, seconds */
  windowSeconds: number;
  /** Accept the version 1 request signature (sent without `x-owner-signature-version`) */
  acceptSignatureV1: boolean;
  /** The group the agent's user must belong to; "" skips the check (set by a command-line flag only) */
  group: string;
  /** The file this config was read from; the agent's user must not be able to write it */
  configFile?: string;
  /** Passkeys: the WebAuthn relying party id (the public hostname); "" turns passkey login off */
  rpId: string;
  /** Page origins a passkey may be used from, such as "https://node.example"; each host is also answered as a Host value */
  origins: string[];
  /** Loopback addresses of the TLS proxy in front of the agent: only from these is X-Forwarded-For read */
  trustedProxies: string[];
  /** When set, only client addresses or ranges listed here are answered; any other connection is closed before login */
  allowFrom: string[];
  /** When state-changing actions may be approved or applied (host config only) */
  actionWindows?: ActionWindows;
  /** A file next to this config that opens the windows until a time; the agent's user must not be able to write it */
  actionWindowsBreakGlass: string;
  /** Owners whose step-up approval an action needs, by action name; 1 when not listed */
  approvalThresholds: Record<string, number>;
  /** Time after a two-owner approval during which any owner can cancel it before it is applied */
  approvalCancelSeconds: number;
  /** Allows the harmless `test-noop` approval action */
  enableTestNoop: boolean;
  /** sha256 (hex) of the one-time claim secret the install step made; the first passkey is registered with it */
  claimHash: string;
  /** Passkey owners, their credentials and counters, written by the agent (in its own folder) */
  passkeys: string;
  /** The updater's Unix socket path, or its loopback URL (http://127.0.0.1:<port>); "" when there is no updater */
  updater: string;
  /** A copy of the passkey owners' public keys the agent writes for the updater (no counters, no sessions) */
  updaterPasskeys: string;
  /** The folder approved config changes are put in for `activeledger config apply`: `changes`, next to updaterPasskeys; "" turns config changes off */
  configChanges: string;
  /** How long a request to the updater may take */
  updaterTimeoutMs: number;
  /** For an updater on a loopback port: a file holding its shared secret, sent with every request */
  updaterSecretFile: string;
  /** HTTPS served by the agent itself (see tls.ts); off by default */
  tls: TlsConfig;
  /** Connections held at once, from all addresses; more are closed at once */
  maxConnections: number;
  /** Connections (and TLS handshakes) held at once from one client address key (an IPv6 prefix, see ipv6PrefixBits); four times this for an address with a live passkey session; loopback and trusted proxies are bounded by their pools instead */
  maxConnectionsPerAddress: number;
  /** Of maxConnections, kept for loopback and trusted proxies once the rest are taken; nothing else can use them */
  localConnections: number;
  /** IPv6 clients are counted by this prefix (one /64 is usually one site), for the connection and sign-in limits; IPv4 by the whole address */
  ipv6PrefixBits: number;
  /** IPv6 clients are also counted together by this shorter prefix (one /48 is usually one customer), against maxConnectionsPerAggregate */
  ipv6AggregateBits: number;
  /** Connections held at once from one ipv6AggregateBits prefix, except exact addresses with a live passkey session, loopback and trusted proxies */
  maxConnectionsPerAggregate: number;
  /** Requests answered on one connection before it is closed */
  maxRequestsPerSocket: number;
  /** A connection is closed after this long (once its request in hand is answered); Live streams are exempt, bounded by their own limits */
  connectionLifetimeSeconds: number;
  /** As connectionLifetimeSeconds, for an exact address with a live passkey session */
  sessionConnectionLifetimeSeconds: number;
  /** Authenticated requests (signed or with a session) from one client address key a second, on average, checked before the signature or session */
  requestsPerSecond: number;
  /** As many as this at once, before requestsPerSecond applies */
  requestBurst: number;
  /** Signature checks of all keys together a second; past it a signed request is answered 503 unchecked. Requests with an unpinned key, an old timestamp or a used one are refused before and never count */
  signatureChecksPerSecond: number;
  /** Signature checks for one pinned key a second */
  signatureChecksPerKeyPerSecond: number;
  /** When the audit log's segments and current file together pass this many bytes, an `audit.size` entry is written (once a day) and status shows it */
  auditWarnBytes: number;
}

/** Skips the start check asks for; they come from command-line flags, never from the config file the agent can be given */
export interface ConfigSkips {
  identity?: boolean;
  group?: boolean;
  /** The node has no config.json to check */
  config?: boolean;
}

export const AGENT_DEFAULTS: AgentConfig = {
  enabled: false,
  name: "",
  host: "127.0.0.1",
  port: 5265,
  allowPrivateBind: false,
  allowHosts: [],
  nodeDir: ".",
  node: "http://127.0.0.1:5260",
  storage: STORAGE_DEFAULTS,
  publicConfig: "owner/config.public.json",
  owners: "owner/owners.json",
  identity: ".identity",
  nodeConfig: "config.json",
  audit: "agent/audit.jsonl",
  logTailBytes: 256 * 1024,
  windowSeconds: 60,
  acceptSignatureV1: false,
  group: "al-agent",
  rpId: "",
  origins: [],
  trustedProxies: [],
  allowFrom: [],
  actionWindowsBreakGlass: "break-glass.json",
  approvalThresholds: {},
  approvalCancelSeconds: 60,
  enableTestNoop: false,
  claimHash: "",
  passkeys: "agent/passkeys.json",
  updater: "",
  updaterPasskeys: "agent-share/passkeys.json",
  configChanges: "",
  updaterTimeoutMs: 10_000,
  updaterSecretFile: "",
  tls: TLS_DEFAULTS,
  maxConnections: 1024,
  maxConnectionsPerAddress: 32,
  localConnections: 32,
  ipv6PrefixBits: 64,
  ipv6AggregateBits: 48,
  maxConnectionsPerAggregate: 128,
  maxRequestsPerSocket: 100,
  connectionLifetimeSeconds: 60,
  sessionConnectionLifetimeSeconds: 900,
  requestsPerSecond: 20,
  requestBurst: 40,
  signatureChecksPerSecond: 500,
  signatureChecksPerKeyPerSecond: 50,
  auditWarnBytes: 256 * 1024 * 1024,
};

const isLocalHostname = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/**
 * The passkey and proxy settings: an rp id that is a host name, origins on
 * https (http only on localhost) whose host is the rp id or under it,
 * trusted proxies on loopback, allowFrom entries that are addresses or
 * ranges, thresholds from 1 to 5. Returns the reason they cannot be used.
 */
export const loginConfigRefusal = (config: AgentConfig): string | undefined => {
  const rpId = String(config.rpId ?? "");
  if (rpId && !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(rpId)) {
    return `rpId must be a lower-case host name without scheme or port (${rpId})`;
  }
  if (!Array.isArray(config.origins)) return "origins must be a list";
  for (const origin of config.origins) {
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return `origin is not a URL (${origin})`;
    }
    if (u.origin !== origin) return `origin must be scheme, host and port only (${origin})`;
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalHostname(u.hostname))) return `origin must be https (${origin})`;
    if (!rpId || (u.hostname !== rpId && !u.hostname.endsWith(`.${rpId}`))) return `origin ${origin} is not on the rpId (${rpId || "not set"})`;
  }
  if (rpId && !config.origins.length) return "rpId is set but origins is empty";
  if (!Array.isArray(config.trustedProxies) || !config.trustedProxies.every((a) => net.isIP(a) && isLoopbackAddress(a))) {
    return "trustedProxies must list loopback addresses only";
  }
  if (!Array.isArray(config.allowFrom)) return "allowFrom must be a list";
  try {
    addressList(config.allowFrom);
  } catch (e: any) {
    return e.message;
  }
  for (const [action, n] of Object.entries(config.approvalThresholds ?? {})) {
    if (!Number.isInteger(n) || n < 1 || n > 5) return `approvalThresholds.${action} must be a whole number from 1 to 5`;
  }
  const cancel = config.approvalCancelSeconds;
  if (!Number.isInteger(cancel) || cancel < 0 || cancel > 3600) return "approvalCancelSeconds must be a whole number from 0 to 3600";
  if (config.claimHash && !/^[0-9a-f]{64}$/.test(config.claimHash)) return "claimHash must be 64 lower-case hex characters";
  if (!Number.isInteger(config.maxConnections) || config.maxConnections < 1 || config.maxConnections > 10000) return "maxConnections must be a whole number from 1 to 10000";
  if (!Number.isInteger(config.maxConnectionsPerAddress) || config.maxConnectionsPerAddress < 1 || config.maxConnectionsPerAddress > config.maxConnections) {
    return "maxConnectionsPerAddress must be a whole number from 1 to maxConnections";
  }
  if (!Number.isInteger(config.localConnections) || config.localConnections < 0 || config.localConnections >= config.maxConnections) {
    return "localConnections must be a whole number from 0 to less than maxConnections";
  }
  if (!Number.isInteger(config.ipv6PrefixBits) || config.ipv6PrefixBits < 32 || config.ipv6PrefixBits > 128) return "ipv6PrefixBits must be a whole number from 32 to 128";
  if (!Number.isInteger(config.ipv6AggregateBits) || config.ipv6AggregateBits < 16 || config.ipv6AggregateBits > config.ipv6PrefixBits) {
    return "ipv6AggregateBits must be a whole number from 16 to ipv6PrefixBits";
  }
  if (!Number.isInteger(config.maxConnectionsPerAggregate) || config.maxConnectionsPerAggregate < config.maxConnectionsPerAddress || config.maxConnectionsPerAggregate > 10000) {
    return "maxConnectionsPerAggregate must be a whole number from maxConnectionsPerAddress to 10000";
  }
  if (!Number.isInteger(config.maxRequestsPerSocket) || config.maxRequestsPerSocket < 1 || config.maxRequestsPerSocket > 10000) return "maxRequestsPerSocket must be a whole number from 1 to 10000";
  if (!Number.isInteger(config.connectionLifetimeSeconds) || config.connectionLifetimeSeconds < 5 || config.connectionLifetimeSeconds > 3600) {
    return "connectionLifetimeSeconds must be a whole number from 5 to 3600";
  }
  if (!Number.isInteger(config.sessionConnectionLifetimeSeconds) || config.sessionConnectionLifetimeSeconds < config.connectionLifetimeSeconds || config.sessionConnectionLifetimeSeconds > 28800) {
    return "sessionConnectionLifetimeSeconds must be a whole number from connectionLifetimeSeconds to 28800";
  }
  if (!Number.isInteger(config.requestsPerSecond) || config.requestsPerSecond < 1 || config.requestsPerSecond > 1000) return "requestsPerSecond must be a whole number from 1 to 1000";
  if (!Number.isInteger(config.requestBurst) || config.requestBurst < config.requestsPerSecond || config.requestBurst > 10000) return "requestBurst must be a whole number from requestsPerSecond to 10000";
  if (!Number.isInteger(config.signatureChecksPerSecond) || config.signatureChecksPerSecond < 1 || config.signatureChecksPerSecond > 100000) {
    return "signatureChecksPerSecond must be a whole number from 1 to 100000";
  }
  if (!Number.isInteger(config.signatureChecksPerKeyPerSecond) || config.signatureChecksPerKeyPerSecond < 1 || config.signatureChecksPerKeyPerSecond > config.signatureChecksPerSecond) {
    return "signatureChecksPerKeyPerSecond must be a whole number from 1 to signatureChecksPerSecond";
  }
  if (!Number.isInteger(config.auditWarnBytes) || config.auditWarnBytes < 1024 * 1024) return "auditWarnBytes must be a whole number of at least 1048576";
  const updater = String(config.updater ?? "");
  if (updater && !path.isAbsolute(updater) && !/^http:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(updater)) {
    return "updater must be an absolute socket path or http://127.0.0.1:<port>";
  }
  // The command looks for the changes next to the passkey copy its policy names
  if (config.configChanges && path.resolve(nodePath(config, config.configChanges)) !== path.resolve(path.dirname(nodePath(config, config.updaterPasskeys)), "changes")) {
    return "configChanges must be the folder `changes` next to the updaterPasskeys file";
  }
  return undefined;
};

/** Addresses and CIDR ranges as a BlockList; throws on an entry it cannot read */
export const addressList = (entries: string[]): net.BlockList => {
  const list = new net.BlockList();
  for (const entry of entries) {
    const [address, bits, extra] = String(entry).split("/");
    const type = net.isIPv4(address) ? "ipv4" : net.isIPv6(address) ? "ipv6" : undefined;
    const prefix = Number(bits);
    if (!type || extra !== undefined || (bits !== undefined && !(Number.isInteger(prefix) && prefix >= 0 && prefix <= (type === "ipv4" ? 32 : 128)))) {
      throw new Error(`allowFrom entry is not an address or range (${entry})`);
    }
    if (bits === undefined) list.addAddress(address, type);
    else list.addSubnet(address, prefix, type);
  }
  return list;
};

/**
 * Reads the agent config. A missing file gives the defaults, which are off.
 * An empty `identity`, `nodeConfig` or `group` in the file is ignored: those
 * checks are skipped only by `skips`.
 */
export const loadAgentConfig = (file: string, skips: ConfigSkips = {}): AgentConfig => {
  let raw: any = {};
  if (fs.existsSync(file)) {
    raw = JSON.parse(readPlainFile(file));
  }
  // A number from 1 to 65535: not 0 (any free port), not a string
  if (raw.port !== undefined && !(typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535)) {
    throw new Error(`port in ${file} must be a number from 1 to 65535`);
  }
  if (raw.allowHosts !== undefined && !(Array.isArray(raw.allowHosts) && raw.allowHosts.every((h: unknown) => typeof h === "string"))) {
    throw new Error(`allowHosts in ${file} must be an array of strings`);
  }
  if (raw.name !== undefined && !(typeof raw.name === "string" && /^[\p{L}\p{N} ._-]{0,64}$/u.test(raw.name))) {
    throw new Error(`name in ${file} must be at most 64 letters, digits, spaces, dots, dashes or underscores`);
  }
  const config: AgentConfig = { ...AGENT_DEFAULTS, ...raw };
  config.identity = skips.identity ? "" : raw.identity || AGENT_DEFAULTS.identity;
  config.nodeConfig = skips.config ? "" : raw.nodeConfig || AGENT_DEFAULTS.nodeConfig;
  config.group = skips.group ? "" : raw.group || AGENT_DEFAULTS.group;
  config.configFile = path.resolve(file);
  config.enabled = raw.enabled === true;
  config.allowPrivateBind = raw.allowPrivateBind === true;
  config.acceptSignatureV1 = raw.acceptSignatureV1 === true;
  config.enableTestNoop = raw.enableTestNoop === true;
  config.actionWindows = parseActionWindows(raw.actionWindows);
  try {
    config.storage = parseStorage(raw.storage);
  } catch (e: any) {
    throw new Error(`${e.message} in ${file}`);
  }
  try {
    config.tls = parseTls(raw.tls);
  } catch (e: any) {
    throw new Error(`${e.message} in ${file}`);
  }
  const refusal = loginConfigRefusal(config);
  if (refusal) throw new Error(`${refusal} in ${file}`);
  return config;
};

/** A path in the config, relative to the node folder */
export const nodePath = (config: AgentConfig, file: string): string =>
  path.resolve(config.nodeDir, file);

export const isLoopbackAddress = (host: string): boolean => {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1" || (net.isIPv4(h) && h.startsWith("127."));
};

/** RFC 1918, CGNAT (100.64/10, used by VPNs) and IPv6 unique local addresses */
export const isPrivateAddress = (host: string): boolean => {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return net.isIPv6(h) && /^f[cd][0-9a-f]{2}:/.test(h);
};

/**
 * Where the agent may listen: loopback, or a private address when the
 * config says so and the agent serves HTTPS itself. Never every interface.
 * Returns the reason it may not.
 */
export const bindRefusal = (config: Pick<AgentConfig, "host" | "allowPrivateBind"> & { tls?: TlsConfig }): string | undefined => {
  const host = String(config.host ?? "");
  if (isLoopbackAddress(host)) return undefined;
  if (!tlsOn(config.tls)) {
    return `host ${host} is not loopback and tls is off; the agent listens off loopback only over HTTPS (set tls.mode)`;
  }
  if (!config.allowPrivateBind) {
    return `host ${host} is not loopback; set allowPrivateBind to listen on a private address`;
  }
  if (!isPrivateAddress(host)) {
    return `host ${host} is not a private address`;
  }
  return undefined;
};

/** The node API must be on this machine */
export const nodeRefusal = (config: Pick<AgentConfig, "node">): string | undefined => {
  try {
    const url = new URL(config.node);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "node must be http or https";
    if (!isLoopbackAddress(url.hostname)) return "node must be a loopback address";
    if (url.username || url.password) return "node must not carry credentials";
    return undefined;
  } catch {
    return "node is not a URL";
  }
};

/** What the start check asks of the host; injectable so it can be tested */
export interface HostAccess {
  uid: () => number | undefined;
  exists: (file: string) => boolean;
  canRead: (file: string) => boolean;
  canWrite: (file: string) => boolean;
  /** Names of the groups the process belongs to */
  groups: () => string[];
  /** The text of /proc/self/status, or undefined when it cannot be read */
  status: () => string | undefined;
  /** The platform name (`process.platform`): the capability check is made on "linux" only */
  platform: () => string;
}

/**
 * The permitted, effective and ambient capability sets from the text of
 * /proc/self/status (the bounding set is not read). An absent line is 0.
 */
export const parseCaps = (status: string | undefined): { CapPrm: bigint; CapEff: bigint; CapAmb: bigint } => {
  const get = (name: string): bigint => {
    const m = new RegExp(`^${name}:\\s*([0-9a-fA-F]+)\\s*$`, "m").exec(status ?? "");
    return m ? BigInt(`0x${m[1]}`) : 0n;
  };
  return { CapPrm: get("CapPrm"), CapEff: get("CapEff"), CapAmb: get("CapAmb") };
};

/**
 * Writable by this process. A sticky folder owned by another user does not
 * count: entries made by others there cannot be replaced or removed.
 */
const accessible = (file: string, mode: number): boolean => {
  try {
    fs.accessSync(file, mode);
    if (mode & fs.constants.W_OK) {
      const st = fs.statSync(file);
      if (st.isDirectory() && st.mode & 0o1000 && st.uid !== process.getuid?.()) return false;
    }
    return true;
  } catch {
    return false;
  }
};

/** Group names for the process's group ids, from /etc/group */
const processGroups = (): string[] => {
  const ids = new Set([process.getgid?.(), process.getegid?.(), ...(process.getgroups?.() ?? [])]);
  try {
    return fs
      .readFileSync("/etc/group", "utf8")
      .split("\n")
      .map((l) => l.split(":"))
      .filter((f) => f.length > 2 && ids.has(Number(f[2])))
      .map((f) => f[0]);
  } catch {
    return [];
  }
};

export const PROCESS_ACCESS: HostAccess = {
  uid: () => process.getuid?.(),
  exists: (file) => fs.existsSync(file),
  canRead: (file) => accessible(file, fs.constants.R_OK),
  canWrite: (file) => accessible(file, fs.constants.W_OK),
  groups: processGroups,
  platform: () => process.platform,
  status: () => {
    try {
      return fs.readFileSync("/proc/self/status", "utf8");
    } catch {
      return undefined;
    }
  },
};

/**
 * The agent runs as its own user (al-agent), apart from the node's: not
 * root, in the agent group, unable to read the node's identity or
 * config.json, unable to change the owners file, its folder or the node
 * folder, and able to read the public config when there is one. It also
 * holds no capabilities (CapPrm, CapEff and CapAmb in /proc/self/status; on
 * Linux a status that cannot be read is a refusal, elsewhere the check is
 * skipped), cannot write its own config file or its folder, and finds the owner folder. An identity or
 * config file that is not found is a refusal, so a wrong `nodeDir` does not
 * pass the check; the identity and group checks are skipped only by the
 * command-line flags. Returns the reason it may not start.
 */
export const startRefusal = (config: AgentConfig, access: HostAccess = PROCESS_ACCESS): string | undefined => {
  if (access.uid() === 0) return "the agent must not run as root; run it as its own user (al-agent)";
  if (access.platform() === "linux") {
    const status = access.status();
    if (status === undefined) return "the agent's capabilities cannot be read from /proc/self/status, so they cannot be checked";
    for (const [name, value] of Object.entries(parseCaps(status))) {
      if (value !== 0n) return `the agent holds capabilities (${name} ${value.toString(16)}); it must hold none`;
    }
  }
  if (config.configFile && (access.canWrite(config.configFile) || access.canWrite(path.dirname(config.configFile)))) {
    return `the agent's config file (${config.configFile}) or its folder is writable by the agent's user; they must be read only to it`;
  }
  if (config.group && !access.groups().includes(config.group)) {
    return `the agent's user is not in the ${config.group} group; the node's owner folder is read through it`;
  }
  for (const [name, file] of [
    ["identity", config.identity],
    ["config", config.nodeConfig],
  ]) {
    if (!file) continue;
    const full = nodePath(config, file);
    const inside = path.relative(nodePath(config, "."), full);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) {
      return `the node's ${name} path (${file}) is outside the node folder (${config.nodeDir}); it must name a file inside it`;
    }
    if (!access.exists(full)) {
      return `the node's ${name} file (${file}) was not found, so it cannot be checked; check nodeDir`;
    }
    if (access.canRead(full)) {
      return `the node's ${name} file (${file}) is readable by the agent's user; it must not be`;
    }
  }
  const owners = nodePath(config, config.owners);
  if (!access.exists(path.dirname(owners))) {
    return `the owner folder (${path.dirname(config.owners)}) was not found; check nodeDir`;
  }
  // The owners file, and every folder from its own up to /
  const folders: string[] = [];
  for (let dir = path.dirname(owners); ; dir = path.dirname(dir)) {
    folders.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  if (access.canWrite(owners) || folders.some((dir) => access.canWrite(dir))) {
    return `the owners file (${config.owners}), or a folder above it (up to /) is writable by the agent's user; they must be read only to it`;
  }
  const publicConfig = nodePath(config, config.publicConfig);
  if (access.exists(publicConfig) && !access.canRead(publicConfig)) {
    return `the public config (${config.publicConfig}) is not readable by the agent's user; check the owner folder's group and mode`;
  }
  return undefined;
};
