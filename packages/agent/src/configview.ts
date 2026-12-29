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
import { createHash } from "crypto";
import { builtinModules, createRequire } from "module";
import { ActiveCrypto } from "@activeledger/activecrypto";
import type { NeighbourEntry } from "./publicconfig";

/**
 * The config view: what must be the same on every node of a network, with a
 * code two administrators can read to each other, and the settings of this
 * machine beside it. The node makes it from its settings in effect and puts
 * it in the public config, and the addresses in a file of their own; the
 * agent only checks their shape, and reads the addresses only for an owner
 * who may see them.
 *
 * A code is made of the rows it covers and nothing else, so whatever is in a
 * code is also shown. No secret and no address is ever a row.
 */

/** Raised whenever what the codes cover, or how, changes: codes of two formats are not compared */
export const VIEW_FORMAT = 1;

/** The groups with a code of their own */
export const VIEW_GROUPS = ["network", "security", "nodes", "packages"] as const;
export type ViewGroup = (typeof VIEW_GROUPS)[number];

export type ViewValue = string | number | boolean | null | string[];

export interface ViewRow {
  /** `note`: compared, but in no code */
  group: ViewGroup | "note";
  id: string;
  value: ViewValue;
  /** The value a node has without the setting */
  default?: ViewValue;
  /** A package: where it was found */
  found?: string;
}

export interface ConfigView {
  format: number;
  engine: string | null;
  nodejs: string | null;
  /** sha256, hex; the page shows the first 8 characters */
  code: string;
  groups: Record<ViewGroup, string>;
  rows: ViewRow[];
  /** Settings that may differ between nodes: not in a code, and not in a report */
  local: Array<{ id: string; value: ViewValue }>;
  /** For owners with the `config` role only: the entries counted in the rows, and each node's address by its key hash */
  addresses?: { lists: Record<string, string[]>; nodes: Array<{ key: string; address: string }> };
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const section = (v: unknown): Record<string, any> => (isObject(v) ? v : {});
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (list: string[]): string[] => [...new Set(list)].sort(byText);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A setting's or namespace's name; anything else could be an address or a value in the wrong place, and is not repeated */
const plainKey = (k: string): boolean => /^[A-Za-z_$][\w$-]{0,63}$/.test(k);
const PACKAGE = /^(@[a-z0-9~][\w.~-]*\/)?[A-Za-z0-9~_][\w.~-]*(\/[\w.~-]+)*$/;
const DATABASE = /^activeledger[\w$()+-]{1,116}$/;
/** A stream's id, with the prefix it may have */
const STREAM_ID = /^[\w~-]{0,64}[0-9a-f]{64}$/;
/** An address where a package's name should be: always when it is numbers, and with dots when no such package is installed */
const addressLike = (name: string, installed: boolean): boolean => /^\d+(\.\d+)+$/.test(name) || (!installed && !name.startsWith("@") && name.includes("."));

type ReadKey = (key: unknown) => NeighbourEntry["identity"] | undefined;

const sha256 = (value: unknown): string => createHash("sha256").update(ActiveCrypto.canonicalJson(value)).digest("hex");

/** A setting as the node reads it: undefined when the config holds something the code cannot cover */
type Reading = (v: any) => ViewValue | undefined;
const truthy: Reading = (v) => !!v;
const exactly: Reading = (v) => v === true;
const above0 = (fallback: ViewValue): Reading => (v) => (Number(v) > 0 ? (Number.isFinite(Number(v)) ? Number(v) : undefined) : fallback);
/** A number the engine takes as it is, with its default only when the setting is absent */
const given = (fallback: number): Reading => (v) => (v === undefined || v === null ? fallback : Number.isFinite(Number(v)) && typeof v !== "boolean" && v !== "" ? Number(v) : undefined);
const oneOf = (known: string[], fallback: string): Reading => (v) => (known.includes(v) ? v : fallback);

/** The `security` settings that change what a node votes, each read as the engine reads it */
const SECURITY: Record<string, Reading> = {
  signedConsensus: truthy,
  encryptedConsensus: truthy,
  hardenedKeys: truthy,
  signedOutputs: truthy,
  territorial: (v) => v !== false,
  contractIsolation: (v) => (!v ? "inprocess" : v === "inprocess" || v === "isolate" ? v : undefined),
  "contractEgress.storage": oneOf(["allow", "open"], "deny"),
  "contractEgress.verifyTls": exactly,
  "contractEgress.timeoutSeconds": above0(5),
  "contractEgress.maxResponseBytes": above0(2 * 1024 * 1024),
  "deploy.enforceContractOwnership": truthy,
};

/** Settings outside `security` that decide whether a contract finishes, so a vote too; in the same group */
const CONTRACT: Record<string, Reading> = { contractCheckTimeout: given(10000), contractMaxTimeout: given(20) };

/** The `security.namespace.<namespace>.policy` settings, the same */
const POLICY: Record<string, Reading> = {
  allowDynamicAccess: truthy,
  allowRequire: truthy,
  allowEval: truthy,
  allowComputedProperties: truthy,
  allowProcessNextTick: truthy,
  allowLocalLibs: truthy,
  allowLocalhost: exactly,
  allowDatabases: (v) => {
    if (!Array.isArray(v)) return v === true;
    const names = sorted(texts(v));
    if (names.includes("*")) return true;
    return !names.length ? false : names.every((n) => DATABASE.test(n)) ? names : undefined;
  },
  requestTimeoutSeconds: above0(null),
  maxResponseBytes: above0(null),
};

/** A namespace's own limit, by the general one it takes the place of */
const GENERAL: Record<string, string> = { requestTimeoutSeconds: "contractEgress.timeoutSeconds", maxResponseBytes: "contractEgress.maxResponseBytes" };

/** `security` settings about this machine or its limits, which may differ between nodes */
const SECURITY_LOCAL = [
  "maxRequestBytes", "maxDecryptBytes", "maxEncryptedBodyBytes", "maxBatchTransactions",
  "encryptedBlockRate", "encryptedBlockBurst", "helloBurst", "helloRate", "helloGlobalRate",
  "encryptMaxAdac", "encryptMaxNodes", "encryptMaxAdarDepth", "encryptMaxOutputBytes",
  "encryptMaxRoleLength", "encryptMaxRsaBlocks", "encryptMaxKeyBytes", "encryptMaxConcurrent",
];
/** Known, and never in the view */
const SECURITY_LEFT_OUT = ["adminToken", "trustedProxies", "contractEgress.protect"];

/** As the engine reads it: anything that is not a number of 0 or more is the default */
export const tooFewNodesSeconds = (v: unknown): number =>
  (typeof v === "number" || (typeof v === "string" && v.trim())) && Number(v) >= 0 && Number.isFinite(Number(v)) ? Number(v) : 15;

const LOCAL: Array<[string, Reading]> = [
  ["debug", truthy],
  ["autostart.restore", truthy],
  ["remote", truthy],
  ["p2pStream", (v) => v !== false],
  ["p2pStreamServer", (v) => v !== false],
  ["tooFewNodesSeconds", tooFewNodesSeconds],
  ["log.format", oneOf(["json"], "text")],
  ["dashboard.exposeVolatile", exactly],
  ["dashboard.storeView", exactly],
];

const at = (from: any, dotted: string): any => dotted.split(".").reduce((v, k) => (isObject(v) && Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined), from);

/**
 * The hash of a listed node's public key, whatever its type; undefined when it
 * cannot be read. RSA and Ed25519 keys are parsed, so spacing does not count.
 * Of the others only what is a public key by its form is hashed: a PEM public
 * key block, a secp256k1 point (longer than a private key) or an ML-DSA-65
 * public key.
 */
const publicKeyHash = (key: any, readKey: ReadKey): string | undefined => {
  const read = readKey(key);
  if (read) return ActiveCrypto.keyHash(read.public);
  if (!isObject(key) || typeof key.public !== "string" || /PRIVATE/i.test(key.public)) return undefined;
  const lines = key.public.split(/\s*\n\s*/).join("\n").trim();
  const isPublic =
    /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----$/.test(lines) ||
    /^0x0[2-4]([0-9a-f]{64}|[0-9a-f]{128})$/i.test(lines) ||
    (/^[A-Za-z0-9+/]+={0,2}$/.test(lines) && Buffer.from(lines, "base64").length === 1952);
  return isPublic ? ActiveCrypto.keyHash(lines.startsWith("0x") ? lines.toLowerCase() : lines) : undefined;
};

/** How a package a contract may name was found: its version, and where */
export type FindPackage = (namespace: string, name: string) => { version: string; found: string };

/**
 * Finds a package as a contract does (see contractmodules.ts in the engine):
 * from the contract's folder up, then as the engine finds its own. It is
 * looked up, not loaded, and only its package.json is read.
 * `engine`: a file of the engine's package that runs contracts.
 */
export const packageFinder = (engine: string, dir = "."): FindPackage => {
  const real = (p: string): string => {
    try {
      return fs.realpathSync(path.resolve(dir, p));
    } catch {
      return path.resolve(dir, p);
    }
  };
  const contracts = real("contracts");
  const node = real(".");
  const versionOf = (file: string): string => {
    for (let d = path.dirname(file); ; d = path.dirname(d)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8"));
        // One without a name only says how its folder's files are read
        if (typeof pkg?.name === "string") return typeof pkg.version === "string" && /^[\w.+-]{1,64}$/.test(pkg.version) ? pkg.version : "unknown version";
      } catch {
        // Not here: the folder above
      }
      if (path.dirname(d) === d) return "unknown version";
    }
  };
  const inside = (folder: string, file: string): boolean => file.startsWith(folder + path.sep);
  const byEngine = (name: string): string | undefined => {
    try {
      return createRequire(engine).resolve(name);
    } catch {
      return undefined;
    }
  };
  return (namespace, name) => {
    if (name.startsWith("node:") || builtinModules.includes(name)) return { version: "built in", found: "nodejs" };
    try {
      const file = createRequire(path.join(contracts, namespace, "contract.js")).resolve(name);
      return { version: versionOf(file), found: inside(contracts, file) ? "contracts" : inside(node, file) ? "node" : file === byEngine(name) ? "engine" : "other" };
    } catch (e: any) {
      // Found, but not something a contract can load
      if (e?.code !== "MODULE_NOT_FOUND") return { version: "cannot be loaded", found: "" };
    }
    const file = byEngine(name);
    return file ? { version: versionOf(file), found: "engine" } : { version: "not installed", found: "" };
  };
};

/** The code of a group's rows: their order in the config does not change it */
const groupCode = (group: string, rows: ViewRow[]): string =>
  sha256({
    format: VIEW_FORMAT,
    group,
    values: rows
      .filter((r) => r.group === group)
      .map((r) => [r.id, r.value])
      .sort((a, b) => byText(JSON.stringify(a), JSON.stringify(b))),
  });

/**
 * The view of a node's settings in effect. Null while a network that keeps
 * its settings on the ledger has not given them to this node yet: without
 * them the codes would be those of another config.
 */
export const configView = (
  config: any,
  readKey: ReadKey,
  engine: { engine?: string; findPackage?: FindPackage } = {}
): ConfigView | null => {
  if (!isObject(config) || (config.network && !Array.isArray(config.neighbourhood))) return null;
  const rows: ViewRow[] = [];
  const lists: Record<string, string[]> = {};
  const note = (id: string, value: ViewValue): void => void rows.push({ group: "note", id, value });
  /** Not covered: named when its name is plain, and its value never */
  const uncovered = (prefix: string, key: string): void => note(`${prefix}.${plainKey(key) ? key : "?"}`, null);
  const counted = (id: string, value: unknown): void => {
    const entries = sorted(texts(value)).map((e) => (e.length > 200 || e.includes("@") ? "[not shown]" : e));
    if (!entries.length) return;
    note(id, entries.length);
    lists[id] = entries;
  };

  const chain = config.chain?.id;
  const percent = Number(section(config.consensus).reached);
  rows.push(
    { group: "network", id: "chain.id", value: Number.isSafeInteger(Number(chain)) && chain !== null && chain !== "" ? Number(chain) : null, default: 1 },
    { group: "network", id: "build", value: Number(config.build) || 0 },
    { group: "network", id: "consensus.reached", value: Number.isFinite(percent) ? percent : null, default: 60 }
  );
  // Hybrid rules (who may register) also decide votes, enabled or not; they are compared by hand
  if (isObject(config.hybrid)) note("hybrid", null);

  const security = section(config.security);
  for (const [id, read] of Object.entries(SECURITY)) {
    const value = read(at(security, id));
    if (value === undefined) note(`security.${id}`, null);
    else rows.push({ group: "security", id: `security.${id}`, value, default: read(undefined)! });
  }
  for (const [id, read] of Object.entries(CONTRACT)) {
    const value = read(config[id]);
    if (value === undefined) note(id, null);
    else rows.push({ group: "security", id, value, default: read(undefined)! });
  }
  // Public stream ids; their number and one hash, since a list can be long. Anything else in it is not hashed
  const allowlist = at(security, "deploy.allowlist");
  const deployers = sorted(texts(allowlist));
  if (allowlist && (!Array.isArray(allowlist) || deployers.length < new Set(allowlist).size || !deployers.every((d) => STREAM_ID.test(d)))) note("security.deploy.allowlist", null);
  else rows.push({ group: "security", id: "security.deploy.allowlist", value: deployers.length ? `${deployers.length}, sha256 ${sha256(deployers).slice(0, 16)}` : null, default: null });

  const egress = section(security.contractEgress);
  for (const [who, entries] of Object.entries(section(egress.allow))) {
    if (who.split("/").every(plainKey)) counted(`security.contractEgress.allow.${who}`, entries);
    else uncovered("security.contractEgress.allow", who);
  }
  const known = [...Object.keys(SECURITY), ...SECURITY_LOCAL, ...SECURITY_LEFT_OUT, "deploy.allowlist", "contractEgress.allow", "namespace"];
  for (const key of Object.keys(security)) {
    if (known.includes(key)) continue;
    if (!known.some((k) => k.startsWith(`${key}.`)) || !isObject(security[key])) uncovered("security", key);
    else for (const child of Object.keys(security[key])) if (!known.includes(`${key}.${child}`)) uncovered(`security.${key}`, child);
  }

  for (const [namespace, settings] of Object.entries(section(security.namespace))) {
    const prefix = `security.namespace.${namespace}`;
    if (!plainKey(namespace)) {
      uncovered("security.namespace", namespace);
      continue;
    }
    const { std, external, policy, allowHttp, ...others } = section(settings);
    for (const name of sorted([...texts(std), ...texts(external)])) {
      if (!PACKAGE.test(name.replace(/^node:/, "")) || name.length > 200) {
        uncovered(`${prefix}.external`, "?");
        continue;
      }
      const { version, found } = engine.findPackage?.(namespace, name) ?? { version: "not looked up", found: "" };
      if (addressLike(name, version !== "not installed" && version !== "not looked up")) uncovered(`${prefix}.external`, "?");
      else rows.push({ group: "packages", id: `${namespace} ${name}`, value: version, found });
    }
    for (const [key, v] of Object.entries(section(policy))) {
      const read = Object.prototype.hasOwnProperty.call(POLICY, key) ? POLICY[key] : undefined;
      const value = read?.(v);
      const general = Object.prototype.hasOwnProperty.call(GENERAL, key) ? SECURITY[GENERAL[key]](at(security, GENERAL[key])) : undefined;
      if (value === undefined) uncovered(`${prefix}.policy`, key);
      // As without the setting: the same as a node that does not name it
      else if (value !== read!(undefined) && value !== general) rows.push({ group: "security", id: `${prefix}.policy.${key}`, value, default: read!(undefined)! });
    }
    counted(`${prefix}.allowHttp`, allowHttp);
    for (const key of Object.keys(others)) uncovered(prefix, key);
  }

  const nodes: Array<{ key: string; address: string }> = [];
  for (const n of Array.isArray(config.neighbourhood) ? config.neighbourhood : []) {
    const hashOf = (k: unknown): string => {
      const hash = publicKeyHash(k, readKey);
      // Two such keys cannot be told apart, so it is also a row in no code
      if (!hash) note("neighbourhood", null);
      return hash ?? "unreadable key";
    };
    const key = hashOf(n?.identity);
    rows.push({ group: "nodes", id: key, value: n?.attest ? hashOf(n.attest) : null });
    nodes.push({ key, address: `${n?.host}:${n?.port}` });
  }

  const local: ConfigView["local"] = LOCAL.map(([id, read]) => ({ id, value: read(at(config, id)) ?? null }));
  for (const key of SECURITY_LOCAL) {
    const value = above0(null)(security[key]);
    if (typeof value === "number") local.push({ id: `security.${key}`, value });
  }

  const groups = Object.fromEntries(VIEW_GROUPS.map((g) => [g, groupCode(g, rows)])) as Record<ViewGroup, string>;
  return {
    format: VIEW_FORMAT,
    engine: engine.engine ?? null,
    nodejs: process.versions.node,
    code: sha256({ format: VIEW_FORMAT, groups }),
    groups,
    rows,
    local,
    addresses: { lists, nodes },
  };
};

const MAX_ROWS = 5000;
const text = (v: unknown, max = 200): string | null => (typeof v === "string" ? v.slice(0, max) : null);
const valueOf = (v: unknown): ViewValue =>
  typeof v === "number" || typeof v === "boolean" ? v : Array.isArray(v) ? texts(v).slice(0, 200).map((x) => x.slice(0, 200)) : text(v);

/**
 * The view as the agent gives it out, from the file the node wrote: only the
 * fields above, each of its kind and bounded. `addresses`: what the node
 * wrote in the other file, left out unless it belongs to the same view. Undefined when the node wrote none (an older one, or one still
 * without its settings from the ledger).
 */
export const readConfigView = (raw: any, addresses?: any): ConfigView | undefined => {
  const hex = (h: unknown): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
  if (!isObject(raw) || !Number.isInteger(raw.format) || !hex(raw.code) || !isObject(raw.groups) || !VIEW_GROUPS.every((g) => hex(raw.groups[g])) || !Array.isArray(raw.rows)) return undefined;
  const row = (r: any): Omit<ViewRow, "group"> => ({
    id: text(r.id, 400)!,
    value: valueOf(r.value),
    ...(r.default !== undefined ? { default: valueOf(r.default) } : {}),
    ...(typeof r.found === "string" ? { found: text(r.found, 20)! } : {}),
  });
  const named = (r: any): boolean => isObject(r) && typeof r.id === "string";
  return {
    format: raw.format,
    engine: text(raw.engine, 64),
    nodejs: text(raw.nodejs, 64),
    code: raw.code,
    groups: Object.fromEntries(VIEW_GROUPS.map((g) => [g, raw.groups[g]])) as Record<ViewGroup, string>,
    rows: raw.rows
      .filter((r: any) => named(r) && [...VIEW_GROUPS, "note"].includes(r.group))
      .slice(0, MAX_ROWS)
      .map((r: any) => ({ group: r.group, ...row(r) })),
    local: (Array.isArray(raw.local) ? raw.local : []).filter(named).slice(0, 200).map(row),
    ...(isObject(addresses) && addresses.code === raw.code
      ? {
          addresses: {
            lists: Object.fromEntries(Object.entries(section(addresses.lists)).slice(0, 1000).map(([k, v]) => [k.slice(0, 400), valueOf(Array.isArray(v) ? v : []) as string[]])),
            nodes: (Array.isArray(addresses.nodes) ? addresses.nodes : []).filter(isObject).slice(0, MAX_ROWS).map((n) => ({ key: text(n.key) ?? "", address: text(n.address) ?? "" })),
          },
        }
      : {}),
  };
};
