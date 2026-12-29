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
import * as net from "net";
import { createHash, createPublicKey, randomBytes } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ConfigView, configView, packageFinder, tooFewNodesSeconds } from "./configview";

/**
 * How a config field is shown. Never the raw list or object: a scalar value,
 * names, a number, or the first 8 hex characters of a sha256.
 */
export type DriftAs =
  | "value"
  | "present"
  | "booleans"
  | "keys"
  | "sorted-names"
  | "length"
  | "count"
  | "length+hash8"
  | "count+hash8";

export interface DriftField {
  path: string;
  as: DriftAs;
}

/** The fields shown when no profile names its own */
export const DEFAULT_DRIFT_FIELDS: DriftField[] = [
  { path: "build", as: "value" },
  { path: "chain.id", as: "value" },
  { path: "security", as: "keys" },
  { path: "security.*", as: "booleans" },
  { path: "security.contractIsolation", as: "value" },
  { path: "security.contractEgress.storage", as: "value" },
  // A count only: a namespace's allowHttp holds addresses, which are never hashed
  { path: "security.namespace", as: "count" },
  { path: "security.deploy.allowlist", as: "length+hash8" },
  { path: "consensus.reached", as: "value" },
  { path: "neighbourhood", as: "length" },
  { path: "tooFewNodesSeconds", as: "value" },
  { path: "p2pStream", as: "value" },
  { path: "p2pStreamServer", as: "value" },
  { path: "remote", as: "value" },
  { path: "debug", as: "value" },
  { path: "hybrid", as: "present" },
  { path: "network", as: "present" },
  { path: "autostart.restore", as: "value" },
];

/**
 * Path segments named like a secret: shown as `present` only, whatever a
 * field list asks for (no value, length or hash).
 */
const SECRET_NAME = /(token|secret|pass|pwd|key|pem|identity|credential|cert|seed|mnemonic|private|auth|signature)/i;

/**
 * Path segments named like an address: never a value or names, and never
 * hashed (an 8-hex hash of an address list can be matched by trying
 * addresses); a length, count, key names or booleans only.
 */
const ADDRESS_WORD = /^(urls?|uris?|hosts?|hostnames?|addr|address(es)?|endpoints?|neighbou?rs?|neighbou?rhood|peers?|ips?)$/;
const addressNamed = (segment: string): boolean =>
  segment.split(/(?=[A-Z])|[_-]/).some((word) => ADDRESS_WORD.test(word.toLowerCase()));

/**
 * The first 8 hex of a sha256. Shown to the node's owners only; if
 * fingerprints are ever sent off the node (slice 3), they must be an HMAC
 * keyed by the network profile instead.
 */
export const hash8 = (value: unknown): string =>
  createHash("sha256").update(ActiveCrypto.canonicalJson(value ?? null)).digest("hex").slice(0, 8);

const at = (config: any, dotted: string): unknown =>
  dotted.split(".").reduce((v: any, k) => (v !== null && typeof v === "object" ? v[k] : undefined), config);

const sizeOf = (v: unknown): number =>
  Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : typeof v === "string" ? v.length : 0;

/** A name that is not an address, a URL or anything long */
const plainName = (n: unknown): n is string =>
  typeof n === "string" &&
  n.length <= 64 &&
  !/[\/@\s]/.test(n) &&
  !/^[\d.]+(:\d+)?$/.test(n) &&
  !/:\d+$/.test(n) &&
  !n.includes("://");

/**
 * One field reduced as asked. Returns undefined when the field is absent
 * (except `present`), and "[not shown]" when the path is named like a
 * secret (anything but `present`) or an address (a value or names).
 */
export const reduceField = (config: any, field: DriftField): unknown => {
  const children = field.path.endsWith(".*");
  const dotted = children ? field.path.slice(0, -2) : field.path;
  // The value the node uses, so one that is not set is the same as its default
  const value = dotted === "tooFewNodesSeconds" ? tooFewNodesSeconds(at(config, dotted)) : at(config, dotted);
  const segments = dotted.split(".");
  const secret = segments.some((seg) => SECRET_NAME.test(seg));
  const sensitive = secret || segments.some(addressNamed);
  if (field.as === "present") return value !== undefined && value !== null && value !== false;
  if (secret) return value === undefined ? undefined : "[not shown]";
  switch (field.as) {
    case "value":
      if (value === undefined) return undefined;
      if (sensitive) return "[not shown]";
      if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
      if (typeof value === "string" && plainName(value)) return value;
      return "[not shown]";
    case "booleans": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const out: Record<string, boolean> = {};
      for (const k of Object.keys(value).sort()) {
        if (typeof (value as any)[k] === "boolean") out[k] = (value as any)[k];
      }
      return out;
    }
    case "keys":
      // Key names under an address-named path can be addresses
      if (value !== undefined && segments.some(addressNamed)) return "[not shown]";
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      return Object.keys(value).filter(plainName).sort();
    case "sorted-names": {
      if (value === undefined) return undefined;
      if (sensitive) return "[not shown]";
      const names = Array.isArray(value) ? value : value && typeof value === "object" ? Object.keys(value) : [];
      return names.filter(plainName).sort();
    }
    case "length":
    case "count":
      return value === undefined ? undefined : sizeOf(value);
    case "length+hash8":
    case "count+hash8": {
      if (value === undefined) return undefined;
      const size = { [field.as.split("+")[0]]: sizeOf(value) };
      return sensitive ? size : { ...size, hash8: hash8(value) };
    }
    default:
      return undefined;
  }
};

/** The fields reduced, keyed by `path` (with `:as` when one path is shown two ways) */
export const reduceConfig = (config: any, fields: DriftField[] = DEFAULT_DRIFT_FIELDS): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const key = out[field.path] === undefined ? field.path : `${field.path}:${field.as}`;
    const reduced = reduceField(config, field);
    if (reduced !== undefined) out[key] = reduced;
  }
  return out;
};

export interface PublicConfig {
  schema: 1;
  writtenAt: string;
  /** First 8 hex of sha256 over the canonical JSON of `fields` (owners only; see hash8) */
  fingerprint: string;
  fields: Record<string, unknown>;
  role: {
    supernode: boolean;
    hybrid: boolean;
    territorial: boolean;
    remote: boolean;
    p2pStream: boolean;
  };
  node: { build: number; chain: number | string | null; port: number | null };
  /** `host`: the address the store listens on when it is one address other than loopback or every interface (db.selfhost.host); absent from files older nodes wrote */
  store: { port: number | null; host?: string | null; databases: string[]; events?: string | null };
  /** `storeView`: the node serves the agent's read-only store view (dashboard.storeView); absent from files older nodes wrote */
  dashboard: { exposeVolatile: boolean; storeView?: boolean };
  /** The node's log format (log.format): the agent reads JSON log lines only when this is "json" */
  log?: { format: "json" | "text" };
  /** This node's own neighbourhood entry: what another node needs to add it */
  self?: NeighbourEntry | null;
  /** The config view (see configview.ts) without its addresses, which are in a file of their own; null while settings kept on the ledger are not read yet, absent from files older nodes wrote */
  view?: ConfigView | null;
}

/** What the node says of its engine: its version, and a file of the package that runs contracts */
export interface EngineInfo {
  version?: string;
  contracts?: string;
}

/** A neighbourhood entry as the node reads one: public keys and its own address only */
export interface NeighbourEntry {
  identity: { type: string; public: string };
  attest?: { type: string; public: string };
  host: string;
  port: string;
}

/**
 * A public key as the entry lists it, parsed and written again as SPKI PEM.
 * Anything naming a private key, not a PEM public key block, not parsing as
 * a public key, of a type other than rsa or ed25519 (the node identity
 * types), or of another type than it says is refused.
 */
export const readPublicPem = (k: any): { type: string; public: string } | undefined => {
  if (!k || typeof k.type !== "string" || typeof k.public !== "string") return undefined;
  const pem = k.public.trim();
  if (/PRIVATE/i.test(pem) || !/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----$/.test(pem)) return undefined;
  try {
    const key = createPublicKey({ key: pem, format: "pem" });
    if (key.type !== "public") return undefined;
    const expected: Record<string, string> = { rsa: "rsa", ed25519: "ed25519" };
    if (!Object.prototype.hasOwnProperty.call(expected, k.type) || key.asymmetricKeyType !== expected[k.type]) return undefined;
    return { type: k.type, public: String(key.export({ type: "spki", format: "pem" })).trim() };
  } catch {
    return undefined;
  }
};

/**
 * This node's own entry in its neighbourhood: the one whose `host:port` is
 * the node's `host` setting. Public keys only (a private key in the entry is
 * never copied), and nothing of any other entry. Null when it is not found.
 */
export const selfEntry = (config: any): NeighbourEntry | null => {
  const list: any[] = Array.isArray(config?.neighbourhood) ? config.neighbourhood : [];
  const own = list.find((n) => n && `${n.host}:${n.port}` === String(config?.host ?? ""));
  const identity = readPublicPem(own?.identity);
  if (!own || !identity) return null;
  const attest = readPublicPem(own.attest);
  return { identity, ...(attest ? { attest } : {}), host: String(own.host), port: String(own.port) };
};

/**
 * The address to reach the store on this machine when it listens on one
 * address the agent's loopback default would miss (db.selfhost.host). Null
 * for 127.0.0.1, every interface ("0.0.0.0", "::") or a value that is not an
 * address or plain host name, so the agent keeps 127.0.0.1.
 */
const storeHost = (host: unknown): string | null => {
  const h = typeof host === "string" ? host.trim().replace(/^\[|\]$/g, "") : "";
  if (!h || h === "0.0.0.0" || h === "::" || h === "127.0.0.1") return null;
  return net.isIP(h) || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(h) ? h : null;
};

const portOf = (hostPort: unknown): number | null => {
  const m = /:(\d+)$/.exec(String(hostPort ?? ""));
  return m ? Number(m[1]) : null;
};

/**
 * What the node publishes for the agent: role, ports on this machine,
 * database names and the reduced fields. Never a token, URL, credential or
 * private key, and no neighbour's host. The one address and the public keys
 * it carries are this node's own neighbourhood entry (`self`), which the
 * owner hands to other nodes so they can add this one.
 */
export const publicConfig = (config: any, fields: DriftField[] = DEFAULT_DRIFT_FIELDS, now = new Date(), view = configView(config, readPublicPem)): PublicConfig => {
  const reduced = reduceConfig(config, fields);
  const db = config?.db ?? {};
  const selfhost = db.selfhost && typeof db.selfhost === "object" ? db.selfhost : undefined;
  const hybrid = !!config?.hybrid && config.hybrid.enabled !== false;
  const chain = config?.chain?.id;
  return {
    schema: 1,
    writtenAt: now.toISOString(),
    // Without the count, which older nodes do not publish: the same settings give one fingerprint on both
    fingerprint: hash8({ ...reduced, "security.namespace": undefined }),
    fields: reduced,
    role: {
      supernode: hybrid,
      hybrid,
      territorial: config?.security?.territorial !== false,
      remote: config?.remote === true,
      p2pStream: config?.p2pStream !== false,
    },
    node: {
      build: Number(config?.build) || 0,
      chain: typeof chain === "number" || (typeof chain === "string" && plainName(chain)) ? chain : null,
      port: portOf(config?.host),
    },
    store: {
      port: selfhost && Number(selfhost.port) ? Number(selfhost.port) : null,
      ...(storeHost(selfhost?.host) ? { host: storeHost(selfhost?.host) } : {}),
      databases: [db.database, db.event, db.error].filter(plainName),
      events: plainName(db.event) ? db.event : null,
    },
    dashboard: { exposeVolatile: config?.dashboard?.exposeVolatile === true, storeView: config?.dashboard?.storeView === true },
    log: { format: config?.log?.format === "json" ? "json" : "text" },
    self: selfEntry(config),
    view: view && { ...view, addresses: undefined },
  };
};

/** Where the node writes the public config, relative to its folder */
export const PUBLIC_CONFIG_FILE = "owner/config.public.json";

/** The addresses of the config view, beside the public config: the agent gives them only to owners with the `config` role */
export const addressesFile = (publicFile: string): string => path.join(path.dirname(publicFile), "config.addresses.json");

/**
 * Written by the node at start and on admin-reload when `dashboard.enabled`
 * is set: to a temporary file, then renamed, so the agent never reads half
 * of one. Mode 0640, for the agent user through the al-agent group. The
 * addresses are written first, with the code of the view they belong to.
 */
export const writePublicConfig = (config: any, file: string = config?.dashboard?.publicConfig ?? PUBLIC_CONFIG_FILE, engine?: EngineInfo): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const view = configView(config, readPublicPem, { engine: engine?.version, findPackage: engine?.contracts ? packageFinder(engine.contracts) : undefined });
  const write = (to: string, content: unknown): void => {
    const tmp = `${to}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(content, null, 2), { mode: 0o640 });
    fs.renameSync(tmp, to);
  };
  if (view) write(addressesFile(file), { v: 1, code: view.code, ...view.addresses });
  else fs.rmSync(addressesFile(file), { force: true });
  write(file, publicConfig(config, undefined, undefined, view));
  return file;
};

/** Removes the public config (a missing file is fine), so a stale one is not read after the dashboard is turned off */
export const removePublicConfig = (config: any, file: string = config?.dashboard?.publicConfig ?? PUBLIC_CONFIG_FILE): void => {
  fs.rmSync(file, { force: true });
  fs.rmSync(addressesFile(file), { force: true });
};

/**
 * What the node does at start and at each reload: removes the public config
 * when the dashboard is off, writes it when on, and removes it when the
 * write fails (then throws), so a file from before is never left to be trusted.
 */
/**
 * The state of the folder the agent writes for the updater (its passkey
 * copy), checked by the node without changing it: it is made at install
 * time as root (`install -d -o al-agent -g al-agent -m 0755 agent-share`).
 * Returns a warning, or undefined when it is in place.
 */
export const agentShareWarning = (config: any): string | undefined => {
  const dir = config?.dashboard?.agentShare ?? "agent-share";
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return `${dir} is missing; make it as root: install -d -o al-agent -g al-agent -m 0755 ${dir}`;
  }
  if (!st.isDirectory()) return `${dir} is not a folder`;
  if (st.uid === process.getuid?.()) return `${dir} is owned by the node's user; it must be owned by the agent's user (or root) so the updater cannot write it`;
  if (st.mode & 0o022) return `${dir} is writable by group or others; make it 0755`;
  return undefined;
};

/** Where the node keeps the store view's secret, relative to its folder */
export const STOREVIEW_KEY_FILE = "owner/storeview.key";

/** A group named by number or by name (read from /etc/group); undefined when it is not known */
const groupId = (group: unknown): number | undefined => {
  if (typeof group === "number" && Number.isInteger(group) && group >= 0) return group;
  if (typeof group !== "string" || !group) return undefined;
  if (/^\d+$/.test(group)) return Number(group);
  try {
    const line = fs.readFileSync("/etc/group", "utf8").split("\n").find((l) => l.split(":")[0] === group);
    const gid = line ? Number(line.split(":")[2]) : NaN;
    return Number.isInteger(gid) ? gid : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The secret the agent signs store view requests with (see
 * docs/design/2026-12-22-node-store-view.md): 32 random bytes as hex, made
 * once when dashboard.enabled and dashboard.storeView are both true and kept
 * after, mode 0640 (set again at every sync) so the agent reads it through
 * its group; dashboard.storeViewGroup, when set, is given the file. Removed
 * when the view is off, so an old key is never left usable. A file that is
 * not plain, or not the node's user's, is left alone and a warning returned:
 * the node does not use it either. To change the key, delete the file and
 * restart or reload the node.
 */
export const syncStoreViewKey = (config: any, file: string = config?.dashboard?.storeViewKey ?? STOREVIEW_KEY_FILE): string | undefined => {
  if (config?.dashboard?.enabled !== true || config?.dashboard?.storeView !== true) {
    fs.rmSync(file, { force: true });
    return undefined;
  }
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(file);
  } catch {
    // None yet: made below
  }
  if (st && !st.isFile()) return `${file} is not a plain file; the store view stays off until it is removed`;
  if (st && typeof process.getuid === "function" && st.uid !== process.getuid()) return `${file} is not owned by the node's user; the store view stays off until it is removed`;
  let valid = false;
  if (st) {
    fs.chmodSync(file, 0o640);
    valid = /^[0-9a-f]{64}$/.test(fs.readFileSync(file, "utf8").trim());
  }
  if (!valid) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, `${randomBytes(32).toString("hex")}\n`, { mode: 0o640, flag: "wx" });
    fs.chmodSync(tmp, 0o640);
    fs.renameSync(tmp, file);
  }
  const group = config?.dashboard?.storeViewGroup;
  if (group === undefined || group === null || group === "") return undefined;
  const gid = groupId(group);
  if (gid === undefined) return `dashboard.storeViewGroup ${JSON.stringify(group)} is not a known group; ${file} keeps its group`;
  try {
    fs.chownSync(file, -1, gid);
  } catch (e: any) {
    return `${file} could not be given group ${group} (${e?.code ?? e?.message ?? e}); it keeps its group`;
  }
  return undefined;
};

/** The node's line at start and reload saying whether the dashboard may show volatile data */
export const nodeVolatileLine = (config: any): string =>
  config?.dashboard?.exposeVolatile === true
    ? "Dashboard: volatile data is exposed to the dashboard's owners (dashboard.exposeVolatile is true in this node's config)"
    : "Dashboard: volatile data is blocked from the dashboard (dashboard.exposeVolatile is off in this node's config)";

/** Writes (or removes) the public config and the store view key, then checks agent-share without touching it; returns a warning to log, if any */
export const syncPublicConfig = (config: any, file?: string, engine?: EngineInfo): string | undefined => {
  const keyWarning = syncStoreViewKey(config);
  if (config?.dashboard?.enabled !== true) {
    removePublicConfig(config, file);
    return keyWarning;
  }
  try {
    writePublicConfig(config, file, engine);
  } catch (e) {
    try {
      removePublicConfig(config, file);
    } catch {
      // The write error is the one to report
    }
    throw e;
  }
  // Only a check, after the write, and never fatal
  let shareWarning: string | undefined;
  try {
    shareWarning = agentShareWarning(config);
  } catch (e: any) {
    shareWarning = `agent-share could not be checked: ${e?.message ?? e}`;
  }
  return [keyWarning, shareWarning].filter(Boolean).join("; ") || undefined;
};
