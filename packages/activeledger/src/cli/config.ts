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
 * from a file of typed operations. Run by the node's own user in the node's
 * folder, never by root. Nodes whose key is not known yet are kept in
 * owner/neighbours.json, because the node cannot start with an entry without
 * a key, and names are kept there because every node's list must read the same.
 */

export const NEIGHBOURS_FILE = "owner/neighbours.json";
export const BACKUP_DIR = "config-backups";
const KEEP_BACKUPS = 10;
const MAX_CHANGE_BYTES = 64 * 1024;
const MAX_OPS = 64;

export class ConfigError extends Error {}
const refuse = (message: string): never => {
  throw new ConfigError(message);
};
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// ---------------------------------------------------------------- the change

/** Where a change came from. A dashboard proposal is a later release */
export type ChangeSource = "setup" | "local";

export type ConfigOp =
  | { op: "self"; host: string; port: string }
  | { op: "neighbour.add"; host: string; port: string; name?: string; identity?: PublicKeyEntry; attest?: PublicKeyEntry }
  | { op: "neighbour.key"; host: string; port: string; identity: PublicKeyEntry; attest?: PublicKeyEntry }
  | { op: "neighbour.remove"; host: string; port: string }
  | { op: "set"; key: string; value: unknown };

export interface ConfigChange {
  ops: ConfigOp[];
  /** sha256 of the operations alone, so the same setup made twice is known to be the same */
  sha256: string;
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
  "neighbour.remove": { needs: ["host", "port"], may: [] },
  set: { needs: ["key", "value"], may: [] },
};

const onlyFields = (value: Record<string, any>, needs: string[], may: string[], where: string): void => {
  for (const k of Object.keys(value)) if (!needs.includes(k) && !may.includes(k)) refuse(`${where}: unknown field "${k.slice(0, 40)}"`);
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
        return refuse(`${where}: ${key.slice(0, 60)} ${never ? "is never changed by this command: edit config.json on the host" : "is not a setting this command changes"}`);
      }
      if (setting.setupOnly && source !== "setup") refuse(`${where}: ${key} can only be set while the node is first set up`);
      if (!setting.check(entry.value)) refuse(`${where}: ${key} must be ${setting.expects}`);
      return { op: "set", key, value: entry.value };
    }
    if (!isIPv4(entry.host) || entry.host === "0.0.0.0") refuse(`${where}: host must be an IPv4 address (names and IPv6 cannot be used for a node yet)`);
    if (nodePort(entry.port) === undefined) refuse(`${where}: port must be a whole number from 2 to 65534`);
    const at = { host: entry.host as string, port: String(entry.port) };
    const readKey = (field: "identity" | "attest"): PublicKeyEntry | undefined => {
      if (entry[field] === undefined || entry[field] === null) return undefined;
      try {
        onlyFields(entry[field], ["type", "public"], [], field);
        return readPublicKey(entry[field]);
      } catch (e: any) {
        return refuse(`${where}: ${field}: ${e.message}`);
      }
    };
    const identity = readKey("identity");
    const attest = readKey("attest");
    if (attest && !identity) refuse(`${where}: attest needs identity as well`);
    switch (entry.op) {
      case "neighbour.add": {
        const name = entry.name;
        if (name !== undefined && !(typeof name === "string" && [...name].length <= 64 && /^[\p{L}\p{N} ._-]+$/u.test(name))) {
          refuse(`${where}: name must be 1 to 64 letters, digits, spaces, dots, dashes or underscores`);
        }
        return { op: "neighbour.add", ...at, ...(name === undefined ? {} : { name }), ...(identity ? { identity } : {}), ...(attest ? { attest } : {}) };
      }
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
  return { ops, sha256: sha256(JSON.stringify(ops)), node: raw.node, base: raw.base };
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

const readOptional = (file: string): string | null => {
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
  if (file.writing) return { refuse: `A change to this node's neighbours did not finish. Run "activeledger config apply" with the same file again, or "activeledger config rollback".` };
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
    if (op.op === "neighbour.add") {
      if ((listed >= 0 && !again) || waiting >= 0) refuse(`${address} is already listed: use neighbour.key to give it a key`);
      if (op.identity) list.splice(listed >= 0 ? listed : list.length, 1, entry(op, op.identity, op.attest));
      else file.pending.push({ host: op.host, port: op.port });
      if (op.name) file.names[address] = op.name;
      continue;
    }
    if (listed < 0 && waiting < 0 && !(again && op.op === "neighbour.remove")) refuse(`${address} is not listed`);
    if (waiting >= 0) file.pending.splice(waiting, 1);
    if (op.op === "neighbour.key") {
      if (listed >= 0) list[listed] = entry(op, op.identity, op.attest);
      else list.push(entry(op, op.identity, op.attest));
    } else {
      if (listed >= 0) list.splice(listed, 1);
      delete file.names[address];
    }
  }

  if (source === "local" && change.ops.some((o) => o.op === "neighbour.remove") && list.length + file.pending.length < 2) {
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
const writeWhole = (file: string, text: string, mode: number, gid?: number): void => {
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
  action: "setup" | "local" | "rollback";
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
const withLock = <T>(dir: string, work: () => T): T => {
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

/** Backs up, then writes both files so that a crash at any point leaves a node that starts as before or says why not */
const store = (dir: string, configFile: string, loaded: Loaded, after: Loaded, action: Backup["action"], of?: string): string =>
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
    for (const old of [...ids, id].slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(dir, BACKUP_DIR, `${old}.json`), { force: true });
    return id;
  });

// ---------------------------------------------------------------- the command

export interface ConfigCommandOptions {
  setup?: unknown;
  local?: unknown;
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
  "usage: activeledger config apply --setup <file> | --local <file>\n" +
  "       activeledger config show-diff --setup <file> | --local <file>\n" +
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
    if (!json) out.log(text);
  };
  // This node's entry as the operation the other nodes apply: public keys and its address
  const ownOp = (config: any): any => ({ op: "neighbour.key", ...nodesOf(config).find((n) => at(n) === config.host) });
  const sayOwn = (config: any): void => {
    if (nodesOf(config).length + parseNeighbours(readOptional(path.join(dir, NEIGHBOURS_FILE))).pending.length < 2) return;
    out.log("For the other nodes: add this to the ops of their change files, so they have this node's public key:");
    out.log(JSON.stringify(ownOp(config)));
  };
  try {
    const action = args[0];
    if (!["apply", "show-diff", "validate", "rollback"].includes(action) || args.length > 2) refuse(USAGE);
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

    // What is there now, and what is wanted
    const configText = fs.readFileSync(configFile, "utf8");
    let before: Loaded;
    let after: Loaded;
    let kind: Backup["action"];
    let wentTo: string | undefined;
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
      if (args[1]) refuse(`changes approved in the dashboard (${args[1].slice(0, 40)}) are not supported by this release: use --setup <file> or --local <file>`);
      if ((options.setup === undefined) === (options.local === undefined)) refuse(USAGE);
      const source: ChangeSource = options.setup !== undefined ? "setup" : "local";
      kind = source;
      const file = options[source];
      if (typeof file !== "string" || !file) return refuse(`--${source} needs a file\n${USAGE}`);
      const change = parseChange(readChangeFile(path.resolve(dir, file), uid), source);
      before = load(configText, neighboursText);
      if (change.node && change.node !== fingerprint(own)) refuse("this change is for another node");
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
      if (change.base && change.base !== editableBase(before)) refuse("the config changed since this change was made: make it again");
      const next = applyOps(before, change, source, own);
      // A file with nothing in it is not made for a change that has nothing to do with nodes
      const nothing = neighboursText === null && !next.neighbours.pending.length && !Object.keys(next.neighbours.names).length && !next.neighbours.setup;
      const same = JSON.stringify(next.config) === JSON.stringify(before.config);
      const sameNodes = JSON.stringify(next.neighbours) === JSON.stringify(before.neighbours);
      after = {
        ...next,
        configText: same ? configText : JSON.stringify(next.config, null, 2) + "\n",
        neighboursText: nothing ? null : sameNodes ? neighboursText : JSON.stringify(next.neighbours, null, 2) + "\n",
      };
      if (after.configText === configText && after.neighboursText === neighboursText) {
        if (json) out.log(JSON.stringify({ applied: false, unchanged: true }));
        else out.log("Nothing to change: the config already says this.");
        return Cli.ExitCode.OK;
      }
    }

    const { errors, warnings } = check(after);
    const diff = [...describeDiff(before, after), ...quorumLines(before, after)];
    const nodesDiffer = !after.config.network && JSON.stringify(quorum(before)) !== JSON.stringify(quorum(after));
    if (kind !== "setup" && nodesDiffer) {
      warnings.push("every other node needs the same change; add or remove one node at a time, and finish on all of them before the next");
      const all = quorum(after).all;
      if (all < 4) warnings.push(`with ${all} nodes the network may stop when one is down; four or more is safer`);
    }
    if (kind === "rollback") {
      // A backup holds the whole file, so it can take back more than a change file can set
      const own = ["host", "neighbourhood", "debug", "dashboard"];
      const differ = [...new Set([...Object.keys(before.config), ...Object.keys(after.config)])].filter(
        (k) => !own.includes(k) && JSON.stringify(before.config[k]) !== JSON.stringify(after.config[k])
      );
      if (differ.length) warnings.push(`this also changes ${differ.join(", ")}: every other node needs the same chain, consensus, build and security settings`);
    }
    for (const line of diff) say(line);
    for (const w of warnings) say(`warning: ${w}`);
    if (errors.length) refuse(`the config would not be valid, so nothing is changed:\n  ${errors.join("\n  ")}`);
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
    const backup = store(dir, configFile, before, after, kind, wentTo);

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
    if (!(e instanceof ConfigError)) e.message = `config: ${e.message}`;
    if (json) out.log(JSON.stringify({ error: e.message }));
    else out.error(e.message);
    return Cli.ExitCode.FAIL;
  }
};
