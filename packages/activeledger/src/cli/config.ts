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
import * as readline from "readline";
import { createHash, randomBytes } from "crypto";
import { ActiveChain, Cli } from "@activeledger/activeoptions";
import type { FileAccess } from "@activeledger/activeagent";
import type { ApprovedChange } from "./approved";
import {
  ConfigCheck,
  NeighbourEntry,
  PublicKeyEntry,
  fingerprint,
  isIPv4,
  isObject,
  nodePort,
  readPublicKey,
  validateConfig,
  votesNeeded,
} from "./configcheck";

/**
 * `activeledger config`: the only commands that change a node's config.json,
 * from a file of typed operations, or from a change the node's owners approved
 * in the dashboard (see approved.ts). Run by the node's own user in the node's
 * folder, never by root. Nodes whose key is not known yet are kept in
 * owner/neighbours.json, because the node cannot start with an entry without
 * a key, and names are kept there because every node's list must read the same.
 */

export const NEIGHBOURS_FILE = "owner/neighbours.json";
export const BACKUP_DIR = "config-backups";
const KEEP_BACKUPS = 10;
const MAX_CHANGE_BYTES = 64 * 1024;
const MAX_OPS = 64;

/** How a refusal of an approved change is named in its result, for the dashboard */
export type RefusalCode = "POLICY" | "FILE" | "BASE" | "INVALID" | "CHECK" | "UNFINISHED" | (string & {});

export class ConfigError extends Error {
  constructor(
    message: string,
    public code?: RefusalCode
  ) {
    super(message);
  }
}
const refuse = (message: string, code?: RefusalCode): never => {
  throw new ConfigError(message, code);
};
/** Text that came from a file, fit for one line of a terminal: no control, line-break or bidirectional characters, at most `max` long */
export const plain = (value: unknown, max = 60): string =>
  String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .slice(0, max);
/** The same for a whole message, which may have lines of its own */
const plainLines = (text: string): string => text.split("\n").map((l) => plain(l, 2000)).join("\n");
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// ---------------------------------------------------------------- the change

/** Where a change came from: the first setup, a file made on this host, or the owners' approval in the dashboard */
export type ChangeSource = "setup" | "local" | "approval";

export type ConfigOp =
  | { op: "self"; host: string; port: string }
  | { op: "neighbour.add"; host: string; port: string; name?: string; identity?: PublicKeyEntry; attest?: PublicKeyEntry }
  | { op: "neighbour.key"; host: string; port: string; identity: PublicKeyEntry; attest?: PublicKeyEntry }
  | { op: "neighbour.address"; host: string; port: string; to: { host: string; port: string } }
  | { op: "neighbour.name"; host: string; port: string; name: string }
  | { op: "neighbour.remove"; host: string; port: string }
  | { op: "set"; key: string; value: unknown };

export interface ConfigChange {
  ops: ConfigOp[];
  /** sha256 of the operations alone, so the same setup made twice is known to be the same */
  sha256: string;
  id?: string;
  node?: string;
  base?: string;
}

interface Setting {
  /** Only while a node is first set up */
  setupOnly: boolean;
  check: (value: any) => boolean;
  expects: string;
}

/** The first `build` a generated config.json had. Below it is the format from before `build` existed, which a new node is not set up for */
const FIRST_BUILD = 40000;
/** The `build` this release gives a new node, and the highest it knows */
const defaultBuild = (): number => JSON.parse(fs.readFileSync(path.join(__dirname, "../default.config.json"), "utf8")).build;

/** The settings `set` may change. Anything not named here is refused */
export const EDITABLE: ReadonlyMap<string, Setting> = new Map<string, Setting>([
  ["debug", { setupOnly: false, check: (v) => typeof v === "boolean", expects: "true or false" }],
  ["autostart.restore", { setupOnly: false, check: (v) => typeof v === "boolean", expects: "true or false" }],
  ["catchUp", { setupOnly: false, check: (v) => typeof v === "boolean", expects: "true or false" }],
  ["chain.id", { setupOnly: true, check: (v) => Number.isInteger(v) && v >= 1 && v <= ActiveChain.MAX, expects: `a whole number from 1 to ${ActiveChain.MAX}` }],
  ["consensus.reached", { setupOnly: true, check: (v) => Number.isInteger(v) && v >= 51 && v <= 100, expects: "a whole number from 51 to 100" }],
  [
    "build",
    {
      setupOnly: true,
      check: (v) => Number.isInteger(v) && v >= FIRST_BUILD && v <= defaultBuild(),
      get expects() {
        return `a whole number from ${FIRST_BUILD} to ${defaultBuild()} (the default of this release)`;
      },
    },
  ],
  ["dashboard.enabled", { setupOnly: true, check: (v) => typeof v === "boolean", expects: "true or false" }],
  [
    "dashboard.agentShare",
    { setupOnly: true, check: (v) => typeof v === "string" && v.length <= 200 && /^(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(v), expects: "an absolute folder" },
  ],
]);

/** Never changed by a change file, whatever its source: named so the refusal can say so */
export const NEVER_EDITABLE: readonly string[] = [
  "identity",
  "chain",
  "network",
  "host",
  "db",
  "security",
  "remote",
  "dashboard",
  "hybrid",
  "CORS",
  "log",
  "consensus",
  "neighbourhood",
  "neighbourhoodRemap",
];

const FIELDS: Record<ConfigOp["op"], { needs: string[]; may: string[]; setupOnly?: boolean }> = {
  self: { needs: ["host", "port"], may: [], setupOnly: true },
  "neighbour.add": { needs: ["host", "port"], may: ["name", "identity", "attest"] },
  "neighbour.key": { needs: ["host", "port", "identity"], may: ["attest"] },
  "neighbour.address": { needs: ["host", "port", "to"], may: [] },
  "neighbour.name": { needs: ["host", "port", "name"], may: [] },
  "neighbour.remove": { needs: ["host", "port"], may: [] },
  set: { needs: ["key", "value"], may: [] },
};

const onlyFields = (value: Record<string, any>, needs: string[], may: string[], where: string): void => {
  for (const k of Object.keys(value)) if (!needs.includes(k) && !may.includes(k)) refuse(`${where}: unknown field "${plain(k, 40)}"`);
  for (const k of needs) if (!Object.prototype.hasOwnProperty.call(value, k)) refuse(`${where}: ${k} is missing`);
};

/** Reads a change file's text. Unknown fields, operations and settings are refused, never dropped */
export const parseChange = (text: string, source: ChangeSource): ConfigChange => {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    refuse("the change file is not JSON");
  }
  if (!isObject(raw)) refuse("the change file must hold one object");
  onlyFields(raw, ["v", "kind", "ops"], ["id", "node", "base"], "the change file");
  if (raw.v !== 1 || raw.kind !== "activeledger.config-change") refuse('the change file must have "v": 1 and "kind": "activeledger.config-change"');
  if (raw.id !== undefined && !(typeof raw.id === "string" && /^cc_[A-Za-z0-9_-]{1,64}$/.test(raw.id))) refuse("id is not a change id (cc_...)");
  for (const k of ["node", "base"]) if (raw[k] !== undefined && !/^[0-9a-f]{64}$/.test(String(raw[k]))) refuse(`${k} must be 64 lower-case hex characters`);
  if (source === "approval") for (const k of ["id", "node", "base"]) if (raw[k] === undefined) refuse(`the change file: ${k} is missing`);
  if (!Array.isArray(raw.ops) || !raw.ops.length || raw.ops.length > MAX_OPS) refuse(`ops must list 1 to ${MAX_OPS} operations`);

  const ops = raw.ops.map((entry: any, i: number): ConfigOp => {
    const where = `operation ${i + 1}`;
    if (!isObject(entry) || typeof entry.op !== "string" || !Object.prototype.hasOwnProperty.call(FIELDS, entry.op)) refuse(`${where}: unknown operation`);
    const spec = FIELDS[entry.op as ConfigOp["op"]];
    onlyFields(entry, ["op", ...spec.needs], spec.may, `${where} (${entry.op})`);
    if (spec.setupOnly && source !== "setup") refuse(`${where}: ${entry.op} is only for the first setup of a node`);
    if (entry.op === "set") {
      const key = String(entry.key);
      const setting = EDITABLE.get(key);
      if (!setting) {
        const never = NEVER_EDITABLE.some((k) => key === k || key.startsWith(`${k}.`));
        return refuse(`${where}: ${plain(key)} ${never ? "is never changed by this command: edit config.json on the host" : "is not a setting this command changes"}`);
      }
      if (setting.setupOnly && source !== "setup") refuse(`${where}: ${key} can only be set while the node is first set up`);
      if (!setting.check(entry.value)) refuse(`${where}: ${key} must be ${setting.expects}`);
      return { op: "set", key, value: entry.value };
    }
    const address = (n: any): { host: string; port: string } => {
      if (!isIPv4(n.host) || n.host === "0.0.0.0") refuse(`${where}: host must be an IPv4 address (names and IPv6 cannot be used for a node yet)`);
      if (nodePort(n.port) === undefined) refuse(`${where}: port must be a whole number from 2 to 65534`);
      return { host: n.host, port: String(n.port) };
    };
    const at = address(entry);
    const name = entry.name;
    if (name !== undefined && !(typeof name === "string" && [...name].length <= 64 && /^[\p{L}\p{N} ._-]+$/u.test(name))) {
      refuse(`${where}: name must be 1 to 64 letters, digits, spaces, dots, dashes or underscores`);
    }
    const readKey = (field: "identity" | "attest"): PublicKeyEntry | undefined => {
      if (entry[field] === undefined || entry[field] === null) return undefined;
      try {
        onlyFields(entry[field], ["type", "public"], [], field);
        return readPublicKey(entry[field]);
      } catch (e: any) {
        return refuse(`${where}: ${field}: ${plain(e.message, 200)}`);
      }
    };
    const identity = readKey("identity");
    const attest = readKey("attest");
    if (attest && !identity) refuse(`${where}: attest needs identity as well`);
    switch (entry.op) {
      case "neighbour.add":
        return { op: "neighbour.add", ...at, ...(name === undefined ? {} : { name }), ...(identity ? { identity } : {}), ...(attest ? { attest } : {}) };
      case "neighbour.address":
        if (!isObject(entry.to)) return refuse(`${where}: to must hold the new host and port`);
        onlyFields(entry.to, ["host", "port"], [], `${where} (to)`);
        return { op: "neighbour.address", ...at, to: address(entry.to) };
      case "neighbour.name":
        return { op: "neighbour.name", ...at, name };
      case "neighbour.key":
        if (!identity) return refuse(`${where}: identity is missing`);
        return { op: "neighbour.key", ...at, identity, ...(attest ? { attest } : {}) };
      case "neighbour.remove":
        return { op: "neighbour.remove", ...at };
      default:
        return { op: "self", ...at };
    }
  });
  if (source === "setup" && ops.filter((o: ConfigOp) => o.op === "self").length !== 1) refuse("a setup file needs exactly one self operation, with this node's address");
  return { ops, sha256: sha256(JSON.stringify(ops)), id: raw.id, node: raw.node, base: raw.base };
};

// ---------------------------------------------------------------- the state

export interface NeighboursFile {
  v: 1;
  /** Names by host:port, for people only */
  names: { [at: string]: string };
  /** Nodes whose public key is not known yet: not in the neighbourhood */
  pending: { host: string; port: string }[];
  /** `waiting` from a first setup until no node is pending: the node does not start */
  setup?: { state: "waiting" | "done"; sha256: string };
  /** The backup of a change to the nodes that has not finished being written */
  writing?: string;
}

const at = (n: { host: string; port: string | number }): string => `${n.host}:${n.port}`;

const parseNeighbours = (text: string | null): NeighboursFile => {
  if (text === null) return { v: 1, names: {}, pending: [] };
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    // Reported below
  }
  if (
    !isObject(raw) ||
    raw.v !== 1 ||
    !isObject(raw.names) ||
    !Array.isArray(raw.pending) ||
    !raw.pending.every((p: any) => isObject(p) && isIPv4(p.host) && nodePort(p.port) !== undefined) ||
    (raw.setup !== undefined && !(isObject(raw.setup) && ["waiting", "done"].includes(raw.setup.state)))
  ) {
    refuse(`${NEIGHBOURS_FILE} cannot be read: restore it with "activeledger config rollback"`);
  }
  return raw;
};

export const readOptional = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e: any) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};

const nameOf = (n: { host: string; port: string | number }, file: NeighboursFile): string => {
  const name = Object.prototype.hasOwnProperty.call(file.names, at(n)) ? file.names[at(n)] : undefined;
  return name ? `${name} (${at(n)})` : at(n);
};

/**
 * Whether the node may start. A node that lists only itself is a complete
 * network and commits transactions alone, so one still waiting for the keys
 * of its other nodes must not run: its ledger would differ from theirs.
 */
export const startCheck = (config: any, dir = "."): { refuse?: string; warn?: string } => {
  // Asserted: the nodes are on the ledger and the file no longer counts
  if (config?.network) return {};
  let file: NeighboursFile;
  try {
    file = parseNeighbours(readOptional(path.join(dir, NEIGHBOURS_FILE)));
  } catch (e: any) {
    return { refuse: e.message };
  }
  if (file.writing) return { refuse: `A change to this node's list of nodes did not finish. Run "activeledger config apply" with the same file again, or "activeledger config rollback".` };
  const names = file.pending.map((p) => nameOf(p, file)).join(", ");
  if (file.pending.length && file.setup?.state === "waiting") {
    return {
      refuse:
        `This node is not set up yet: the public key is missing for ${names}. ` +
        `Started now it would be a network of its own, so it does not start. ` +
        `Add each key, or remove the node, with "activeledger config apply --local <file>".`,
    };
  }
  const alone = Array.isArray(config?.neighbourhood) && config.neighbourhood.length === 1;
  const notes = [
    alone ? "This node lists only itself: it is a complete network of one and commits transactions alone. Add the other nodes before you send it any if it is meant to join them." : "",
    names ? `Not in use until their public keys are added: ${names}.` : "",
  ].filter(Boolean);
  return notes.length ? { warn: notes.join(" ") } : {};
};

interface NodeState {
  config: any;
  neighbours: NeighboursFile;
}

/** Whether a node with this state would start as a network of its own */
const startsAlone = ({ config, neighbours }: NodeState): boolean =>
  !config.network && nodesOf(config).length < 2 && !(neighbours.pending.length && neighbours.setup?.state === "waiting");

/** What a change may touch, in one spelling, for `base`. It holds no secret */
export const editableBase = (state: NodeState): string => {
  const { config, neighbours } = state;
  const entries = nodesOf(config).map((n: any) => [at(n), n.identity?.public ?? null, n.attest?.public ?? null]).sort();
  const settings = [...EDITABLE.keys()].map((k) => [k, getSetting(config, k) ?? null]);
  return sha256(JSON.stringify([config.host, settings, entries, neighbours.pending.map(at).sort()]));
};

/** The nodes in the file that can be read; the validator reports the others */
const nodesOf = (config: any): any[] => (Array.isArray(config?.neighbourhood) ? config.neighbourhood.filter(isObject) : []);

const getSetting = (config: any, key: string): unknown => key.split(".").reduce((o, k) => (isObject(o) ? o[k] : undefined), config);

const setSetting = (config: any, key: string, value: unknown): void => {
  const parts = key.split(".");
  const last = parts.pop() as string;
  let o = config;
  for (const k of parts) o = isObject(o[k]) ? o[k] : (o[k] = {});
  o[last] = value;
};

/** The state after a change. Pure: nothing is written and the arguments are left alone */
export const applyOps = (before: NodeState, change: ConfigChange, source: ChangeSource, own: PublicKeyEntry): NodeState => {
  const config = structuredClone(before.config);
  const file = structuredClone(before.neighbours);
  // A change that did not finish may be half there: applied again, it must end in the same place
  const again = !!file.writing;
  delete file.writing;
  if (!config.network && !Array.isArray(config.neighbourhood)) config.neighbourhood = [];
  const list: NeighbourEntry[] = config.neighbourhood ?? [];
  const entry = (n: { host: string; port: string }, identity: PublicKeyEntry, attest?: PublicKeyEntry): NeighbourEntry => ({
    identity,
    ...(attest ? { attest } : {}),
    host: n.host,
    port: n.port,
  });

  if (source === "setup") {
    const self = change.ops.find((o) => o.op === "self") as Extract<ConfigOp, { op: "self" }>;
    const mine = list.find((n) => isObject(n) && n.attest);
    config.host = at(self);
    // The store sits one port below the node, as on a node started with --port
    if (isObject(config.db?.selfhost)) config.db.selfhost.port = String(Number(self.port) - 1);
    list.splice(0, list.length, entry(self, own, mine?.attest && readPublicKey(mine.attest)));
    file.names = {};
    file.pending = [];
  }

  for (const op of change.ops) {
    if (op.op === "self") continue;
    if (op.op === "set") {
      setSetting(config, op.key, op.value);
      continue;
    }
    if (config.network) refuse("this network's nodes are on the ledger: change them with a default/setup transaction, not in the file");
    const address = at(op);
    if (address === config.host) refuse(`${address} is this node: its own entry cannot be changed here`);
    const listed = list.findIndex((n) => at(n) === address);
    const waiting = file.pending.findIndex((n) => at(n) === address);
    if (op.op === "neighbour.address") {
      const to = at(op.to);
      const taken = list.some((n) => at(n) === to) || file.pending.some((n) => at(n) === to);
      const moved = again && taken && listed < 0 && waiting < 0;
      if (to === config.host) refuse(`${to} is this node`);
      if (taken && !moved) refuse(`${to} is already listed`);
      if (listed < 0 && waiting < 0 && !moved) refuse(`${address} is not listed`);
      if (listed >= 0) list[listed] = { ...list[listed], ...op.to };
      if (waiting >= 0) file.pending[waiting] = { ...op.to };
      if (Object.prototype.hasOwnProperty.call(file.names, address)) {
        file.names[to] = file.names[address];
        delete file.names[address];
      }
      continue;
    }
    if (op.op === "neighbour.add") {
      if ((listed >= 0 && !again) || waiting >= 0) refuse(`${address} is already listed: use neighbour.key to give it a key`);
      if (op.identity) list.splice(listed >= 0 ? listed : list.length, 1, entry(op, op.identity, op.attest));
      else file.pending.push({ host: op.host, port: op.port });
      if (op.name) file.names[address] = op.name;
      continue;
    }
    if (listed < 0 && waiting < 0 && !(again && op.op === "neighbour.remove")) refuse(`${address} is not listed`);
    if (op.op === "neighbour.name") {
      file.names[address] = op.name;
      continue;
    }
    if (waiting >= 0) file.pending.splice(waiting, 1);
    if (op.op === "neighbour.key") {
      if (listed >= 0) list[listed] = entry(op, op.identity, op.attest);
      else list.push(entry(op, op.identity, op.attest));
    } else {
      if (listed >= 0) list.splice(listed, 1);
      delete file.names[address];
    }
  }

  if (source !== "setup" && change.ops.some((o) => o.op === "neighbour.remove") && list.length + file.pending.length < 2) {
    refuse("that would leave only this node, which would then be a network of its own");
  }
  if (source === "setup") file.setup = { state: file.pending.length ? "waiting" : "done", sha256: change.sha256 };
  else if (file.setup && !file.pending.length) file.setup.state = "done";
  return { config, neighbours: file };
};

// ---------------------------------------------------------------- the diff

/** What differs, for a person to read before saying yes. Only names of settings outside the editable ones are shown */
export const describeDiff = (before: NodeState, after: NodeState): string[] => {
  const lines: string[] = [];
  const show = (v: unknown): string => (v === undefined ? "not set" : JSON.stringify(v));
  const compare = (key: string, a: unknown, b: unknown): void => {
    if (JSON.stringify(a) !== JSON.stringify(b)) lines.push(`  ${key}: ${show(a)} -> ${show(b)}`);
  };
  compare("host", before.config.host, after.config.host);
  compare("db.selfhost.port", before.config.db?.selfhost?.port, after.config.db?.selfhost?.port);
  for (const key of EDITABLE.keys()) compare(key, getSetting(before.config, key), getSetting(after.config, key));

  // Everything else, by name only: a value may be a password
  const rest = (config: any): any => {
    const copy = structuredClone(config);
    delete copy.host;
    delete copy.neighbourhood;
    if (isObject(copy.db?.selfhost)) delete copy.db.selfhost.port;
    for (const key of EDITABLE.keys()) if (getSetting(copy, key) !== undefined) setSetting(copy, key, undefined);
    return JSON.parse(JSON.stringify(copy));
  };
  const a = rest(before.config);
  const b = rest(after.config);
  const others = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => {
    const empty = (v: unknown): boolean => v === undefined || (isObject(v) && !Object.keys(v).length);
    return JSON.stringify(a[k]) !== JSON.stringify(b[k]) && !(empty(a[k]) && empty(b[k]));
  });
  if (others.length) lines.push(`  other settings that differ: ${others.join(", ")}`);

  type Row = { label: string; key: string };
  const rows = (s: NodeState): Map<string, Row> => {
    const out = new Map<string, Row>();
    for (const n of nodesOf(s.config)) {
      let key = "key cannot be read";
      try {
        key = `${n.identity.type} key ${fingerprint(readPublicKey(n.identity))}`;
        if (n.attest) key += `, attest key ${fingerprint(readPublicKey(n.attest))}`;
      } catch {
        // Said as it is
      }
      out.set(at(n), { label: nameOf(n, s.neighbours) + (at(n) === s.config.host ? " (this node)" : ""), key });
    }
    for (const n of s.neighbours.pending) out.set(at(n), { label: nameOf(n, s.neighbours), key: "key needed, not in use yet" });
    return out;
  };
  const was = rows(before);
  const now = rows(after);
  for (const [k, r] of now) {
    const old = was.get(k);
    if (!old) lines.push(`+ ${r.label}: ${r.key}`);
    else if (old.key !== r.key) lines.push(`~ ${r.label}: ${old.key} -> ${r.key}`);
    else if (old.label !== r.label) lines.push(`~ ${old.label} -> ${r.label}`);
  }
  for (const [k, r] of was) if (!now.has(k)) lines.push(`- ${r.label}: ${r.key}`);
  return lines;
};

/** How many nodes must agree, now and once the nodes still waiting for a key are in */
const quorum = (state: NodeState): { nodes: number; needed: number; all: number; allNeeded: number } => {
  const nodes = nodesOf(state.config).length;
  const all = nodes + state.neighbours.pending.length;
  const percent = Number(state.config.consensus?.reached);
  return { nodes, needed: votesNeeded(nodes, percent), all, allNeeded: votesNeeded(all, percent) };
};

const quorumLines = (before: NodeState, after: NodeState): string[] => {
  if (after.config.network) return [];
  const a = quorum(before);
  const b = quorum(after);
  const lines: string[] = [];
  if (a.nodes !== b.nodes || a.needed !== b.needed) lines.push(`Nodes that must agree: ${a.needed} of ${a.nodes} -> ${b.needed} of ${b.nodes}`);
  if (b.all !== b.nodes) lines.push(`With every key in: ${b.allNeeded} of ${b.all}`);
  return lines;
};

// ---------------------------------------------------------------- the files

/** Writes a file whole or not at all: a new file, synced, renamed over the old one, and the folder synced */
export const writeWhole = (file: string, text: string, mode: number, gid?: number): void => {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString("hex")}.tmp`);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, text);
    if (gid !== undefined && fs.fstatSync(fd).gid !== gid) fs.fchownSync(fd, -1, gid);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  if (process.platform === "win32") return;
  const dir = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
};

interface Backup {
  v: 1;
  id: string;
  action: ChangeSource | "rollback";
  config: string;
  neighbours: string | null;
  sha256: string;
  /** For a rollback: the backup it went back to, so the next one goes further back */
  of?: string;
}
const backupSum = (b: Pick<Backup, "config" | "neighbours">): string => sha256(JSON.stringify([b.config, b.neighbours]));
const BACKUP_ID = /^\d{8}T\d{9}Z$/;

const backupIds = (dir: string): string[] => {
  try {
    return fs
      .readdirSync(path.join(dir, BACKUP_DIR))
      .filter((f) => f.endsWith(".json") && BACKUP_ID.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
};

const readBackup = (dir: string, id: string): Backup => {
  if (!BACKUP_ID.test(id)) refuse("that is not a backup id");
  const text = readOptional(path.join(dir, BACKUP_DIR, `${id}.json`));
  if (text === null) return refuse(`there is no backup ${id}. There are: ${backupIds(dir).join(", ") || "none"}`);
  let b: any;
  try {
    b = JSON.parse(text);
  } catch {
    // Reported below
  }
  if (!isObject(b) || typeof b.config !== "string" || !(b.neighbours === null || typeof b.neighbours === "string") || b.sha256 !== backupSum(b as Backup)) {
    refuse(`backup ${id} is damaged`);
  }
  return b;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

/** One change at a time. A lock left by a process that is gone is taken over */
export const withLock = <T>(dir: string, work: () => T): T => {
  const folder = path.join(dir, BACKUP_DIR);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(folder).isDirectory()) refuse(`${BACKUP_DIR} is not a folder`);
  fs.chmodSync(folder, 0o700);
  const lock = path.join(folder, "lock");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const holder = Number(readOptional(lock));
      if (attempt || !holder || alive(holder)) refuse(`another config command is running (${path.join(BACKUP_DIR, "lock")}); remove that file if none is`);
      fs.rmSync(lock, { force: true });
    }
  }
  try {
    return work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
};

interface Loaded extends NodeState {
  configText: string;
  neighboursText: string | null;
}

/** Marks an approval as used: `begin` before the first write, `finish` after the last */
export interface UsedMark {
  begin(backup?: string): void;
  finish(): void;
}

/** Backs up, then writes both files so that a crash at any point leaves a node that starts as before or says why not */
const store = (dir: string, configFile: string, loaded: Loaded, after: Loaded, action: Backup["action"], of?: string, used?: UsedMark): string =>
  withLock(dir, () => {
    if (fs.readFileSync(configFile, "utf8") !== loaded.configText || readOptional(path.join(dir, NEIGHBOURS_FILE)) !== loaded.neighboursText) {
      refuse("the config changed while this was waiting for an answer: run it again");
    }
    const ids = backupIds(dir);
    let time = Date.now();
    const idOf = (t: number): string => new Date(t).toISOString().replace(/[-:.]/g, "");
    while (ids.length && idOf(time) <= ids[ids.length - 1]) time++;
    const id = idOf(time);
    const pair = { config: loaded.configText, neighbours: loaded.neighboursText };
    // An approval is recorded as used before anything is written, with the backup that says where it began
    used?.begin(id);
    writeWhole(path.join(dir, BACKUP_DIR, `${id}.json`), JSON.stringify({ v: 1, id, action, ...(of ? { of } : {}), ...pair, sha256: backupSum(pair) }), 0o600);

    const file = path.join(dir, NEIGHBOURS_FILE);
    const nodesChange = after.neighboursText !== loaded.neighboursText;
    if (nodesChange) {
      // The mark keeps the node from starting between the two writes, when it could list only itself
      if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file), { mode: 0o750 });
      let during: any = { v: 1, names: {}, pending: [] };
      try {
        during = parseNeighbours(loaded.neighboursText);
      } catch {
        // A damaged file is being replaced
      }
      writeWhole(file, JSON.stringify({ ...during, writing: id }, null, 2) + "\n", 0o600);
    }
    if (after.configText !== loaded.configText) {
      try {
        const st = fs.statSync(configFile);
        // A first setup closes the file to others: the dashboard agent must not be able to read it
        writeWhole(configFile, after.configText, st.mode & (action === "setup" ? 0o750 : 0o777), st.gid);
      } catch (e) {
        // Not written (no space, not allowed): take the mark off again, or the node could not restart
        if (nodesChange && fs.readFileSync(configFile, "utf8") === loaded.configText) {
          if (loaded.neighboursText === null) fs.rmSync(file);
          else writeWhole(file, loaded.neighboursText, 0o600);
        }
        throw e;
      }
    }
    if (nodesChange) {
      if (after.neighboursText === null) fs.rmSync(file);
      else writeWhole(file, after.neighboursText, 0o600);
    }
    used?.finish();
    for (const old of [...ids, id].slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(dir, BACKUP_DIR, `${old}.json`), { force: true });
    return id;
  });

// ---------------------------------------------------------------- for the dashboard

/** What the agent reads about this node's config: see writeConfigState */
export const STATE_FILE = "owner/config.state.json";
export const RESULTS_DIR = "owner/changes";
const KEEP_RESULTS = 50;
export const CHANGE_ID = /^cc_[A-Za-z0-9_-]{1,64}$/;
/** Refusals after which the change can never be applied */
const FINAL: readonly string[] = ["BASE", "MISMATCH", "EXPIRED", "REPLAY", "REVOKED", "INVALID"];

/** What happened to a change, written by this command and read by the agent */
export interface ChangeResult {
  v: 1;
  id: string;
  source: Backup["action"];
  outcome: "applied" | "rolled-back" | "refused";
  code?: string;
  reason?: string;
  /** A refusal that will not change: the change must be made again */
  final?: boolean;
  /** Of the approved change, as its approval names it */
  sha256?: string;
  base?: { before: string; after: string };
  backup?: string;
  /** Operations by kind; never an address */
  counts?: Record<string, number>;
  needs: "restart" | "none";
  at: string;
}

export const countOps = (change: ConfigChange): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const o of change.ops) counts[o.op] = (counts[o.op] ?? 0) + 1;
  return counts;
};

/** One operation in words, for a person on this host */
export const describeOp = (o: ConfigOp): string => {
  const key = (k?: PublicKeyEntry): string => (k ? `, ${k.type} key ${fingerprint(k)}` : "");
  switch (o.op) {
    case "set":
      return `set ${o.key} to ${JSON.stringify(o.value)}`;
    case "neighbour.add":
      return `add ${o.name ? `${o.name} (${at(o)})` : at(o)}${key(o.identity) || ", key needed"}`;
    case "neighbour.key":
      return `give ${at(o)} a key${key(o.identity)}`;
    case "neighbour.address":
      return `move ${at(o)} to ${at(o.to)}`;
    case "neighbour.name":
      return `name ${at(o)} ${o.name}`;
    case "neighbour.remove":
      return `remove ${at(o)}`;
    default:
      return `this node is ${at(o)}`;
  }
};

/** Makes a folder the agent's group can read when its parent's group is passed on (setgid), whatever this shell's umask */
const sharedDir = (folder: string): void => {
  const was = process.umask(0o027);
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o750 });
  } finally {
    process.umask(was);
  }
};

/** Writes the result of a change for the agent (0640), keeping the last KEEP_RESULTS */
export const writeResult = (dir: string, result: Omit<ChangeResult, "v" | "at">, now = Date.now()): void => {
  if (!CHANGE_ID.test(result.id)) return;
  const folder = path.join(dir, RESULTS_DIR);
  sharedDir(folder);
  writeWhole(path.join(folder, `${result.id}.json`), JSON.stringify({ v: 1, ...result, at: new Date(now).toISOString() }, null, 2) + "\n", 0o640);
  const old = fs
    .readdirSync(folder)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ f, at: fs.lstatSync(path.join(folder, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(KEEP_RESULTS);
  for (const { f } of old) fs.rmSync(path.join(folder, f), { force: true });
};

/**
 * Writes what the agent may know of this node's config (0640): the settings
 * the dashboard can propose to change, the nodes with the hash of each key,
 * and `base`. Written at the node's start and after each change, while the
 * dashboard is on, and removed when it is off. No key, token or path.
 * `starting`: the node is starting with this config, which `started` keeps
 * until its next start, so a change is said to be in use only then.
 */
export const writeConfigState = (configFile: string, identityFile: string, dir = ".", starting = false): void => {
  const file = path.join(dir, STATE_FILE);
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  if (config?.dashboard?.enabled !== true) {
    fs.rmSync(file, { force: true });
    return;
  }
  const state: NodeState = { config, neighbours: parseNeighbours(readOptional(path.join(dir, NEIGHBOURS_FILE))) };
  const own = readPublicKey({ type: "rsa", public: JSON.parse(fs.readFileSync(identityFile, "utf8")).pub.pkcs8pem });
  const names = state.neighbours.names;
  const name = (n: any): { name?: string } => (Object.prototype.hasOwnProperty.call(names, at(n)) ? { name: names[at(n)] } : {});
  const keyOf = (k: unknown): { type: string; hash: string } | null => {
    try {
      const key = readPublicKey(k);
      return { type: key.type, hash: fingerprint(key) };
    } catch {
      return null;
    }
  };
  const settings = Object.fromEntries([...EDITABLE.keys()].filter((k) => !k.startsWith("dashboard.")).map((k) => [k, getSetting(config, k) ?? null]));
  const base = editableBase(state);
  let started: unknown = null;
  try {
    started = starting ? { at: new Date().toISOString(), base } : JSON.parse(fs.readFileSync(file, "utf8")).started ?? null;
  } catch {
    // Not written before: not known until the next start
  }
  sharedDir(path.dirname(file));
  writeWhole(
    file,
    JSON.stringify(
      {
        v: 1,
        writtenAt: new Date().toISOString(),
        node: fingerprint(own),
        base,
        started,
        asserted: !!config.network,
        settings,
        neighbours: [
          ...nodesOf(config).map((n) => ({ host: String(n.host), port: String(n.port), ...name(n), key: keyOf(n.identity), ...(n.attest ? { attest: keyOf(n.attest) } : {}), ...(at(n) === config.host ? { self: true } : {}) })),
          ...state.neighbours.pending.map((n) => ({ host: n.host, port: String(n.port), ...name(n), key: null, pending: true })),
        ],
        quorum: config.network ? null : quorum(state),
        backups: backupIds(dir),
      },
      null,
      2
    ) + "\n",
    0o640
  );
};

// ---------------------------------------------------------------- the command

export interface ConfigCommandOptions {
  setup?: unknown;
  local?: unknown;
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  /** The --config and --identity files */
  config?: string;
  identity?: string;
}

export interface ConfigDeps {
  dir: string;
  uid: () => number | undefined;
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
  out: { log(t: string): void; error(t: string): void };
  /** The policy the host administrator owns, and what is asked of the host about it; seams for tests */
  policyFile?: string;
  access?: FileAccess;
  now?: () => number;
}

export const defaultDeps = (): ConfigDeps => ({
  dir: process.cwd(),
  uid: () => process.geteuid?.(),
  interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
  confirm: (question) =>
    new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.on("close", () => resolve(false));
      rl.question(question, (answer) => {
        resolve(answer.trim() === "yes");
        rl.close();
      });
    }),
  out: console,
});

const USAGE =
  "usage: activeledger config pending\n" +
  "       activeledger config apply [<change id>] | --setup <file> | --local <file> [--dry-run]\n" +
  "       activeledger config show-diff [<change id>] | --setup <file> | --local <file>\n" +
  "       activeledger config validate\n" +
  "       activeledger config rollback [<backup id>]";

/** Reads a change file: a plain file with one link, small, owned by this user or root and not writable by everyone */
const readChangeFile = (file: string, uid: number | undefined): string => {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e: any) {
    return refuse(e.code === "ELOOP" ? `${file} is a link` : `cannot read ${file} (${e.code})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) refuse(`${file} is not a plain file with one link`);
    if (st.size > MAX_CHANGE_BYTES) refuse(`${file} is larger than ${MAX_CHANGE_BYTES} bytes`);
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) refuse(`${file} is owned by another user`);
    if (uid !== undefined && st.mode & 0o022) refuse(`${file} can be written by its group or by everyone: run "chmod go-w" on it first`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
};

/** Whether the node has ever kept a ledger. One in a separate database cannot be seen from here, so a node that has started counts */
const hasLedger = (dir: string, config: any): boolean => {
  if (!config.db?.selfhost) return fs.existsSync(path.join(dir, ".chain"));
  const given = config.db?.selfhost?.dir || ".ds";
  return [path.resolve(dir, given), path.join(dir, given)].some((folder) => {
    try {
      return fs.readdirSync(folder).length > 0;
    } catch {
      return false;
    }
  });
};

const nodeRunning = (dir: string): boolean => {
  try {
    const pid = JSON.parse(fs.readFileSync(path.join(dir, ".PID"), "utf8")).activeledger;
    return !!pid && alive(pid);
  } catch {
    return false;
  }
};

export const configCommand = async (args: string[], options: ConfigCommandOptions, deps: ConfigDeps = defaultDeps()): Promise<number> => {
  const { dir, out } = deps;
  const json = !!options.json;
  const say = (text: string): void => {
    if (!json) out.log(plainLines(text));
  };
  // This node's entry as the operation the other nodes apply: public keys and its address
  const ownOp = (config: any): any => ({ op: "neighbour.key", ...nodesOf(config).find((n) => at(n) === config.host) });
  const sayOwn = (config: any): void => {
    if (nodesOf(config).length + parseNeighbours(readOptional(path.join(dir, NEIGHBOURS_FILE))).pending.length < 2) return;
    out.log("For the other nodes: add this to the ops of their change files, so they have this node's public key:");
    out.log(JSON.stringify(ownOp(config)));
  };
  // Set once a change approved in the dashboard is being handled: a refusal is then written for the dashboard
  let approved: ApprovedChange | undefined;
  let refusals: ((e: ConfigError) => void) | undefined;
  // Once the config can be read: writes what the dashboard proposes changes against
  let restate: (() => void) | undefined;
  try {
    // What apply would change, with every check, and nothing written
    if (options.dryRun && args[0] !== "apply") refuse(`--dry-run is for apply\n${USAGE}`);
    const action = options.dryRun ? "show-diff" : args[0];
    if (!["pending", "apply", "show-diff", "validate", "rollback"].includes(action) || args.length > 2) refuse(USAGE);
    const uid = deps.uid();
    if (uid === 0) refuse("do not run this as root: run it as the node's own user, in the node's folder");

    const configFile = path.resolve(dir, options.config ?? "config.json");
    const identityFile = path.resolve(dir, options.identity ?? ".identity");
    let st: fs.Stats;
    try {
      st = fs.lstatSync(configFile);
    } catch {
      return refuse(`${configFile} not found: run this in the node's folder, after "activeledger --setup-only"`);
    }
    if (!st.isFile()) refuse(`${configFile} is not a plain file`);
    if (uid !== undefined && st.uid !== uid) refuse(`${configFile} belongs to another user: run this as the node's own user`);
    let own: PublicKeyEntry;
    let ownFile: any;
    try {
      ownFile = JSON.parse(fs.readFileSync(identityFile, "utf8"));
      own = readPublicKey({ type: "rsa", public: ownFile.pub.pkcs8pem });
    } catch {
      return refuse(`${identityFile} cannot be read: run "activeledger --setup-only" first`);
    }

    restate = () => writeConfigState(configFile, identityFile, dir);

    const load = (configText: string, neighboursText: string | null): Loaded => {
      let config: any;
      try {
        config = JSON.parse(configText);
      } catch {
        refuse(`${configFile} is not JSON`);
      }
      if (!isObject(config)) refuse(`${configFile} is not a JSON object`);
      return { config, neighbours: parseNeighbours(neighboursText), configText, neighboursText };
    };
    const neighboursText = readOptional(path.join(dir, NEIGHBOURS_FILE));
    const check = (state: NodeState): ConfigCheck => {
      const result = validateConfig(state.config, own.public);
      const recorded = Number.parseInt(readOptional(path.join(path.dirname(identityFile), ".chain")) ?? "", 10);
      const id = ActiveChain.idOf(state.config.chain);
      if (!Number.isNaN(recorded) && id !== undefined && id !== recorded) {
        result.errors.push(`chain.id is ${id}, but this node was started as chain ${recorded}`);
      }
      const listed = new Set(nodesOf(state.config).map(at as any));
      for (const p of state.neighbours.pending) if (listed.has(at(p))) result.errors.push(`${at(p)} is listed both with a key and as waiting for one`);
      return result;
    };

    if (action === "validate") {
      if (args.length > 1) refuse(USAGE);
      const state = load(fs.readFileSync(configFile, "utf8"), neighboursText);
      const { errors, warnings } = check(state);
      const start = startCheck(state.config, dir);
      if (start.refuse) warnings.push(start.refuse);
      if (json) out.log(JSON.stringify({ valid: !errors.length, errors, warnings, base: editableBase(state) }));
      else {
        out.log(errors.length ? "The config is not valid:" : "The config is valid.");
        for (const e of errors) out.log(`  ${e}`);
        for (const w of warnings) out.log(`  warning: ${w}`);
      }
      return errors.length ? Cli.ExitCode.STATE : Cli.ExitCode.OK;
    }

    // Only what the dashboard's approvals need loads the agent package: the node starts without it
    const dashboard = (): typeof import("./approved") => require("./approved");
    const now = deps.now ?? Date.now;
    const waitingChanges = () => dashboard().openChanges({ dir, policyFile: deps.policyFile, access: deps.access, node: fingerprint(own), now });
    if (action === "pending") {
      if (args.length > 1 || options.setup !== undefined || options.local !== undefined) refuse(USAGE);
      const base = editableBase(load(fs.readFileSync(configFile, "utf8"), neighboursText));
      const list = waitingChanges().list(base);
      if (json) out.log(JSON.stringify({ changes: list }));
      else if (!list.length) out.log("No approved change is waiting.");
      else {
        for (const c of list) {
          say(`${c.id}  ${c.ready ? `ready to apply, approved by ${c.owners.join(", ")}` : `cannot be applied: ${c.reason}`}`);
          for (const line of c.ops) say(`    ${line}`);
        }
        if (list.some((c) => c.ready)) out.log("Apply one with: activeledger config apply <change id>");
      }
      return Cli.ExitCode.OK;
    }

    // What is there now, and what is wanted
    const configText = fs.readFileSync(configFile, "utf8");
    let before: Loaded;
    let after: Loaded;
    let kind: Backup["action"];
    let wentTo: string | undefined;
    let counts: Record<string, number> = {};
    // For the dashboard, when it is on. What was written stands whether or not this works
    const recorded = (state: NodeState, result: Omit<ChangeResult, "v" | "at">): void => {
      if (state.config.dashboard?.enabled !== true) return;
      try {
        writeResult(dir, result, now());
        writeConfigState(configFile, identityFile, dir);
      } catch (e: any) {
        out.error(`warning: the dashboard was not told: ${e.message}`);
      }
    };
    if (action === "rollback") {
      if (options.setup !== undefined || options.local !== undefined) refuse(USAGE);
      kind = "rollback";
      // The files may be damaged: that is when a rollback is wanted
      try {
        before = load(configText, neighboursText);
      } catch (e: any) {
        say(`warning: ${e.message}`);
        // What can still be read of them
        let config: any = {};
        let neighbours: NeighboursFile = { v: 1, names: {}, pending: [] };
        try {
          config = load(configText, null).config;
        } catch {
          // Said above
        }
        try {
          neighbours = parseNeighbours(neighboursText);
        } catch {
          // Said above
        }
        before = { config, neighbours, configText, neighboursText };
      }
      let backup: Backup | undefined;
      if (args[1]) backup = readBackup(dir, args[1]);
      else {
        let newest = true;
        let reached: string | undefined;
        for (const id of backupIds(dir).reverse()) {
          if (reached && id >= reached) continue;
          let b: Backup;
          let unfinished: boolean;
          try {
            b = readBackup(dir, id);
            unfinished = !!parseNeighbours(b.neighbours).writing;
          } catch {
            say(`warning: backup ${id} is damaged and is skipped`);
            continue;
          }
          if (newest) reached = b.of;
          newest = false;
          if (reached && id >= reached) continue;
          // One taken while an earlier change was unfinished is not a config to go back to
          if (b.action !== "rollback" && !unfinished && (b.config !== configText || b.neighbours !== neighboursText)) {
            backup = b;
            break;
          }
        }
      }
      if (!backup) return refuse("there is no earlier config to go back to");
      after = load(backup.config, backup.neighbours);
      if (before.config.host && (before.config.network ?? "") !== (after.config.network ?? "")) {
        refuse("that backup is from before (or after) this network's settings moved to the ledger, so it is not restored");
      }
      if (startsAlone(after) && !startsAlone(before)) {
        refuse(
          `backup ${backup.id} lists only this node, which would then start as a network of its own, so it is not restored. ` +
            `Change the nodes with "activeledger config apply --local <file>", or correct a first setup with "activeledger config apply --setup <file>".`
        );
      }
      wentTo = backup.id;
      say(`Going back to backup ${backup.id}.`);
    } else {
      if (options.setup !== undefined && options.local !== undefined) refuse(USAGE);
      const file = options.setup ?? options.local;
      if (file !== undefined && args[1]) refuse(USAGE);
      const source: ChangeSource = file === undefined ? "approval" : options.setup !== undefined ? "setup" : "local";
      kind = source;
      let change: ConfigChange;
      if (source === "approval") {
        const waiting = waitingChanges();
        const id = args[1] ?? waiting.only(USAGE);
        if (action === "apply") {
          refusals = (e) => writeResult(dir, { id, source, outcome: "refused", code: e.code, final: FINAL.includes(e.code ?? ""), reason: e.message.slice(0, 1000), needs: "none" }, now());
        }
        approved = waiting.open(id);
        change = approved.change;
        say(`Change ${id}, approved by ${approved.owners.join(", ")}.`);
      } else {
        if (typeof file !== "string" || !file) return refuse(`--${source} needs a file\n${USAGE}`);
        change = parseChange(readChangeFile(path.resolve(dir, file), uid), source);
      }
      before = load(configText, neighboursText);
      if (change.node && change.node !== fingerprint(own)) refuse("this change is for another node", "MISMATCH");
      // One that was stopped halfway goes on from the config it began with
      const began = approved?.began.find((b) => backupIds(dir).includes(b));
      const begun = began ? readBackup(dir, began) : undefined;
      const from: NodeState = begun ? load(begun.config, begun.neighbours) : before;
      if (approved && before.neighbours.writing && !approved.began.includes(before.neighbours.writing)) {
        refuse(`another change to this node's list of nodes did not finish: finish it, or run "activeledger config rollback" first`, "UNFINISHED");
      }
      if (source === "setup") {
        if (before.neighbours.setup?.sha256 === change.sha256 && !before.neighbours.writing) {
          if (json) out.log(JSON.stringify({ applied: false, unchanged: true, entry: ownOp(before.config) }));
          else {
            out.log("This setup is already applied: nothing changed.");
            sayOwn(before.config);
          }
          return Cli.ExitCode.OK;
        }
        if (before.config.network) refuse("this node's network is on the ledger, so it cannot be set up again");
        if (hasLedger(dir, before.config)) refuse("this node already has ledger data, so it cannot be set up again: change it with --local instead");
        if (!before.neighbours.writing && nodesOf(before.config).length > 1) refuse("this node already lists other nodes: change it with --local instead");
      }
      if (change.base && change.base !== editableBase(from)) refuse("the config changed since this change was made: make it again", "BASE");
      counts = countOps(change);
      let next: NodeState;
      try {
        next = applyOps(from, change, source, own);
      } catch (e: any) {
        return refuse(e.message, "INVALID");
      }
      // A file with nothing in it is not made for a change that has nothing to do with nodes
      const nothing = neighboursText === null && !next.neighbours.pending.length && !Object.keys(next.neighbours.names).length && !next.neighbours.setup;
      const same = JSON.stringify(next.config) === JSON.stringify(before.config);
      const sameNodes = JSON.stringify(next.neighbours) === JSON.stringify(before.neighbours);
      after = {
        ...next,
        configText: same ? configText : JSON.stringify(next.config, null, 2) + "\n",
        neighboursText: nothing ? null : sameNodes ? neighboursText : JSON.stringify(next.neighbours, null, 2) + "\n",
      };
      if (begun) {
        const parts = (s: NodeState): string[] => [JSON.stringify(s.config), JSON.stringify({ ...s.neighbours, writing: undefined })];
        const [now, was, will] = [parts(before), parts(from), parts(next)];
        if (!now.every((p, i) => p === was[i] || p === will[i])) refuse("the config changed since this change was begun: make it again", "BASE");
      }
      if (after.configText === configText && after.neighboursText === neighboursText) {
        if (approved && action === "apply") {
          const mark = approved.used;
          withLock(dir, () => {
            mark.begin();
            mark.finish();
          });
          recorded(after, {
            id: approved.id,
            source,
            outcome: "applied",
            sha256: approved.sha256,
            base: { before: editableBase(from), after: editableBase(after) },
            counts,
            needs: JSON.stringify(from.config) !== JSON.stringify(after.config) ? "restart" : "none",
          });
        }
        if (json) out.log(JSON.stringify({ applied: false, unchanged: true }));
        else out.log("Nothing to change: the config already says this.");
        return Cli.ExitCode.OK;
      }
    }

    const { errors, warnings } = check(after);
    const diff = [...describeDiff(before, after), ...quorumLines(before, after)];
    const countDiffers = JSON.stringify(quorum(before)) !== JSON.stringify(quorum(after));
    const nodesDiffer = countDiffers || JSON.stringify(before.config.neighbourhood) !== JSON.stringify(after.config.neighbourhood);
    if (kind !== "setup" && !after.config.network && nodesDiffer) {
      warnings.push("every other node needs the same change; add or remove one node at a time, and finish on all of them before the next");
      const all = quorum(after).all;
      if (countDiffers && all < 4) warnings.push(`with ${all} nodes the network may stop when one is down; four or more is safer`);
    }
    if (kind === "rollback") {
      // A backup holds the whole file, so it can take back more than a change file can set
      const own = ["host", "neighbourhood", "debug", "dashboard", "autostart", "catchUp"];
      const differ = [...new Set([...Object.keys(before.config), ...Object.keys(after.config)])].filter(
        (k) => !own.includes(k) && JSON.stringify(before.config[k]) !== JSON.stringify(after.config[k])
      );
      if (differ.length) warnings.push(`this also changes ${differ.join(", ")}: every other node needs the same chain, consensus, build and security settings`);
    }
    for (const line of diff) say(line);
    for (const w of warnings) say(`warning: ${w}`);
    if (errors.length) refuse(`the config would not be valid, so nothing is changed:\n  ${errors.join("\n  ")}`, "CHECK");
    if (action === "show-diff") {
      if (json) out.log(JSON.stringify({ diff, warnings }));
      return Cli.ExitCode.OK;
    }

    if (!options.yes) {
      if (!deps.interactive || json) refuse("say --yes to apply this without being asked");
      if (!(await deps.confirm('Type "yes" to write this: '))) {
        out.log("Nothing changed.");
        return Cli.ExitCode.FAIL;
      }
    }
    // Cancelled, expired or outside the action window while the question waited: looked at again
    approved?.again();
    const backup = store(dir, configFile, before, after, kind, wentTo, approved?.used);
    recorded(after, {
      id: approved?.id ?? `cc_host-${backup}`,
      source: kind,
      outcome: kind === "rollback" ? "rolled-back" : "applied",
      sha256: approved?.sha256,
      base: { before: editableBase(before), after: editableBase(after) },
      backup,
      counts,
      needs: after.configText !== configText ? "restart" : "none",
    });

    const running = nodeRunning(dir);
    const start = startCheck(after.config, dir);
    if (json) out.log(JSON.stringify({ applied: true, backup, needs: running ? "restart" : "none", diff, warnings, waiting: start.refuse, ...(kind === "setup" ? { entry: ownOp(after.config) } : {}) }));
    else {
      out.log(`Written. The config from before is backup ${backup}.`);
      if (running) out.log('Restart needed: the running node still uses the old config. Run "activeledger restart".');
      if (start.refuse) out.log(start.refuse);
      if (kind === "setup") sayOwn(after.config);
    }
    return Cli.ExitCode.OK;
  } catch (e: any) {
    // Whatever file a part of it came from
    e.message = plainLines(String(e.message));
    if (e instanceof ConfigError && e.code) {
      try {
        refusals?.(e);
      } catch {
        // The refusal itself is still said here
      }
      try {
        // The config was edited since the state was written: without this the next proposal would name the old one again
        if (e.code === "BASE") restate?.();
      } catch {
        // The next start of the node writes it
      }
    }
    if (!(e instanceof ConfigError)) e.message = `config: ${e.message}`;
    if (json) out.log(JSON.stringify({ error: e.message }));
    else out.error(e.message);
    return Cli.ExitCode.FAIL;
  }
};
