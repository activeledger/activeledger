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
import { createHash, randomBytes } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AgentConfig, nodePath } from "./config";
import { AuditLog } from "./audit";
import { ApprovalRecord, Approvals, CONFIG_CHANGE, CONFIG_CHANGE_TTL_MS, changesNeighbours } from "./approve";
import { PasskeyOwner, Reply } from "./login";
import { readPublicPem } from "./publicconfig";
import { readPlainFile, writePlainFile } from "./safefile";
import { shareRefusal } from "./updates";

/**
 * Changes to the node's config proposed in the dashboard. The agent neither
 * reads nor writes config.json: it reads what the node says may change
 * (STATE_FILE), keeps each proposal, and once enough owners approved it puts
 * the change with its approval in the shared folder (`configChanges`), as
 * data. `activeledger config apply`, run by a person as the node's user,
 * verifies the approval again and writes the config; its result is read back
 * from RESULTS_DIR and mirrored once into the audit log. No address of
 * another node goes into the audit log or an approval, only counts.
 */

/** Written by the node and by `activeledger config`: what may change, and the config's `base` */
const STATE_FILE = "owner/config.state.json";
/** Written by `activeledger config`: what happened to each change */
const RESULTS_DIR = "owner/changes";
const STORE_FILE = "config-changes.json";
const MAX_OPEN = 8;
const MAX_OPS = 64;
const MAX_CHANGE_BYTES = 64 * 1024;
const KEEP_ENDED = 20;
const PROPOSALS_PER_OWNER_PER_HOUR = 30;
/** A draft whose page was closed is dropped after this */
export const DRAFT_TTL_MS = 10 * 60_000;
/** Results of changes made on the host that are mirrored in an hour: these files are the node user's, not the agent's */
const HOST_RESULTS_PER_HOUR = 30;
const MAX_RESULTS = 200;
const CHANGE_ID = /^cc_[A-Za-z0-9_-]{1,64}$/;
/** The settings an owner may propose to change; `activeledger config` has the list that counts */
export const PROPOSED_SETTINGS = ["debug", "autostart.restore", "catchUp"];

interface Key {
  type: string;
  public: string;
}
interface Address {
  host: string;
  port: string;
}
type Op =
  | ({ op: "neighbour.add"; name?: string; identity?: Key; attest?: Key } & Address)
  | ({ op: "neighbour.key"; identity: Key; attest?: Key } & Address)
  | ({ op: "neighbour.address"; to: Address } & Address)
  | ({ op: "neighbour.name"; name: string } & Address)
  | ({ op: "neighbour.remove" } & Address)
  | { op: "set"; key: string; value: boolean };

interface ChangeDocument {
  v: 1;
  kind: "activeledger.config-change";
  id: string;
  node: string;
  base: string;
  ops: Op[];
}

interface ConfigState {
  node: string;
  base: string;
  /** The node's last start, and the config it started with */
  started?: { at: string; base: string } | null;
  asserted: boolean;
  writtenAt: string;
  settings: Record<string, unknown>;
  neighbours: (Address & { name?: string; key: { type: string; hash: string } | null; self?: boolean; pending?: boolean })[];
}

interface StoredChange {
  change: ChangeDocument;
  sha256: string;
  by: { label: string; keyHash: string };
  at: string;
  approval: ApprovalRecord | null;
  state: "open" | "applied" | "refused" | "cancelled" | "expired";
  /** Shown to and approved by its proposer only, until they approve it or leave it to the others */
  draft?: true;
  /** Written to the shared folder, and entered in the audit log */
  queued: boolean;
  refusal?: { code: string; reason: string; at: string };
  result?: { at: string; needs: string; after: string };
  inUse?: boolean;
  /** The node started after it with another config than it, or a later change here, left */
  superseded?: boolean;
}

interface Stored {
  v: 1;
  changes: StoredChange[];
  /** Results already in the audit log */
  mirrored: string[];
}

const error = (status: number, message: string): Reply => ({ status, body: { error: message } });
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const at = (n: Address): string => `${n.host}:${n.port}`;

/** The node names a neighbour by the hash of its address */
const referenceOf = (n: Address): string => ActiveCrypto.Hash.getHash(`${n.host}${n.port}`, "sha1");

/** The least number of yes votes that reaches the percentage, as the node counts it */
export const votesFor = (nodes: number, percent: number): number => {
  for (let votes = 1; votes < nodes; votes++) if ((votes / nodes) * 100 >= percent) return votes;
  return nodes;
};

const FIELDS: Record<string, { needs: string[]; may: string[] }> = {
  "neighbour.add": { needs: ["host", "port"], may: ["name", "identity", "attest"] },
  "neighbour.key": { needs: ["host", "port", "identity"], may: ["attest"] },
  "neighbour.address": { needs: ["host", "port", "to"], may: [] },
  "neighbour.name": { needs: ["host", "port", "name"], may: [] },
  "neighbour.remove": { needs: ["host", "port"], may: [] },
  set: { needs: ["key", "value"], may: [] },
};

/**
 * Reads proposed operations, so an owner hears of a mistake before anyone
 * approves it. `activeledger config` reads them again and decides.
 *
 * @throws Error with the reason
 */
export const readOps = (raw: unknown): Op[] => {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_OPS) throw new Error(`ops must list 1 to ${MAX_OPS} operations`);
  return raw.map((entry, i): Op => {
    const bad = (why: string): never => {
      throw new Error(`operation ${i + 1}: ${why}`);
    };
    if (!isObject(entry) || typeof entry.op !== "string" || !Object.prototype.hasOwnProperty.call(FIELDS, entry.op)) return bad("unknown operation");
    const fields = (v: Record<string, any>, needs: string[], may: string[]): void => {
      for (const k of Object.keys(v)) if (!needs.includes(k) && !may.includes(k)) bad(`unknown field "${k.slice(0, 40)}"`);
      for (const k of needs) if (!Object.prototype.hasOwnProperty.call(v, k)) bad(`${k} is missing`);
    };
    fields(entry, ["op", ...FIELDS[entry.op].needs], FIELDS[entry.op].may);
    if (entry.op === "set") {
      if (!PROPOSED_SETTINGS.includes(entry.key)) bad(`${String(entry.key).slice(0, 60)} cannot be changed from the dashboard`);
      if (typeof entry.value !== "boolean") bad(`${entry.key} must be true or false`);
      return { op: "set", key: entry.key, value: entry.value };
    }
    const address = (n: Record<string, any>): Address => {
      if (typeof n.host !== "string" || !net.isIPv4(n.host) || n.host === "0.0.0.0") bad("host must be an IPv4 address (names and IPv6 cannot be used for a node yet)");
      const port = /^[1-9]\d{0,4}$/.test(String(n.port)) ? Number(n.port) : 0;
      if (port < 2 || port > 65534) bad("port must be a whole number from 2 to 65534");
      return { host: n.host, port: String(port) };
    };
    const where = address(entry);
    const name = entry.name;
    if (name !== undefined && !(typeof name === "string" && [...name].length <= 64 && /^[\p{L}\p{N} ._-]+$/u.test(name))) {
      bad("name must be 1 to 64 letters, digits, spaces, dots, dashes or underscores");
    }
    const key = (field: string): Key | undefined => {
      if (entry[field] === undefined || entry[field] === null) return undefined;
      const read = isObject(entry[field]) && Object.keys(entry[field]).length === 2 ? readPublicPem(entry[field]) : undefined;
      return read ?? bad(`${field} is not an rsa or ed25519 public key, as {type, public}`);
    };
    const identity = key("identity");
    const attest = key("attest");
    if (attest && !identity) bad("attest needs identity as well");
    const keys = { ...(identity ? { identity } : {}), ...(attest ? { attest } : {}) };
    switch (entry.op) {
      case "neighbour.add":
        return { op: "neighbour.add", ...where, ...(name === undefined ? {} : { name }), ...keys };
      case "neighbour.key":
        if (!identity) return bad("identity is missing");
        return { op: "neighbour.key", ...where, ...keys, identity };
      case "neighbour.address":
        if (!isObject(entry.to)) return bad("to must hold the new host and port");
        fields(entry.to, ["host", "port"], []);
        return { op: "neighbour.address", ...where, to: address(entry.to) };
      case "neighbour.name":
        return { op: "neighbour.name", ...where, name };
      default:
        return { op: "neighbour.remove", ...where };
    }
  });
};

/** The nodes after `ops`: how many with a key and how many in all. Throws when the operations do not fit the list */
const nodesAfter = (state: ConfigState, ops: Op[]): { nodes: number; all: number } => {
  const list = state.neighbours.map((n) => ({ ...n }));
  ops.forEach((op, i) => {
    const bad = (why: string): never => {
      throw new Error(`operation ${i + 1}: ${why}`);
    };
    if (op.op === "set") return;
    if (state.asserted) bad("this network's nodes are on the ledger, so they are not changed here");
    const found = list.find((n) => at(n) === at(op));
    if (op.op === "neighbour.add") {
      if (found) return bad(`${at(op)} is already listed`);
      list.push({ host: op.host, port: op.port, key: op.identity ? { type: op.identity.type, hash: "" } : null });
      return;
    }
    if (!found) return bad(`${at(op)} is not listed`);
    if (found.self) return bad(`${at(op)} is this node: its own entry is not changed here`);
    if (op.op === "neighbour.remove") list.splice(list.indexOf(found), 1);
    if (op.op === "neighbour.key") found.key = { type: op.identity.type, hash: "" };
    if (op.op === "neighbour.address") {
      if (list.some((n) => at(n) === at(op.to))) return bad(`${at(op.to)} is already listed`);
      Object.assign(found, op.to);
    }
  });
  if (ops.some((o) => o.op === "neighbour.remove") && list.length < 2) throw new Error("this would leave only this node, which would then be a network of its own");
  return { nodes: list.filter((n) => n.key).length, all: list.length };
};

const countOps = (ops: Op[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const o of ops) counts[o.op] = (counts[o.op] ?? 0) + 1;
  return counts;
};

export class ConfigChanges {
  private stored: Stored = { v: 1, changes: [], mirrored: [] };
  private saved = "";
  private proposals = { hour: 0, owners: new Map<string, number>() };
  private hostResults = { hour: 0, count: 0 };
  /** Why the shared folder cannot be written, as last entered in the audit log */
  private shareRefused?: string;

  constructor(
    private config: AgentConfig,
    private audit: AuditLog,
    private approvals: Approvals,
    private now: () => number = Date.now
  ) {}

  public enabled(): boolean {
    return !!this.config.configChanges;
  }

  private file(): string {
    return path.join(path.dirname(nodePath(this.config, this.config.audit)), STORE_FILE);
  }

  /** At the start: the proposals and approvals held before a restart */
  public load(): void {
    if (!this.enabled()) return;
    try {
      const text = readPlainFile(this.file(), 4 * 1024 * 1024);
      const raw = JSON.parse(text);
      if (raw?.v !== 1 || !Array.isArray(raw.changes) || !Array.isArray(raw.mirrored)) throw new Error("not a list of changes");
      this.stored = raw;
      this.saved = text;
    } catch (e: any) {
      if (e?.code !== "ENOENT") this.audit.append({ owner: { label: "agent", keyHash: null }, action: "config.propose", result: "not read", detail: "the changes held before this start cannot be read; propose them again" });
    }
    this.dropDrafts(() => true);
    for (const c of this.stored.changes) {
      if (c.state !== "open" || !c.approval) continue;
      if (c.queued && c.approval.state === "approved" && !fs.existsSync(path.join(nodePath(this.config, this.config.configChanges), `${c.change.id}.json`))) {
        // Taken back before this start, which could not be saved: the host may have seen it gone, so it is not put there again
        c.approval.state = "cancelled";
        c.refusal = { code: "ENDED", reason: "it was withdrawn before the agent last stopped: propose the change again", at: new Date(this.now()).toISOString() };
      }
      this.approvals.restore(c.approval);
    }
  }

  private save(): void {
    const ended = this.stored.changes.filter((c) => c.state !== "open").slice(-KEEP_ENDED);
    this.stored.changes = this.stored.changes.filter((c) => c.state === "open" || ended.includes(c));
    const text = JSON.stringify(this.stored);
    if (text === this.saved) return;
    writePlainFile(this.file(), text, 0o600);
    this.saved = text;
  }

  /** What the node says may change, or why that is not known */
  private state(): ConfigState | string {
    try {
      const s = JSON.parse(readPlainFile(nodePath(this.config, STATE_FILE)));
      if (s?.v === 1 && /^[0-9a-f]{64}$/.test(s.base) && /^[0-9a-f]{64}$/.test(s.node) && Array.isArray(s.neighbours) && isObject(s.settings)) return s;
    } catch {
      // Said below
    }
    return "the node has not written what may be changed: it needs this release or later, dashboard.enabled, and one start";
  }

  /** Why no more changes may be opened. Drafts do not count: nobody else can see or cancel them */
  private full(): string | undefined {
    return this.stored.changes.filter((c) => c.state === "open" && !c.draft).length >= MAX_OPEN ? `${MAX_OPEN} changes are already open; apply or cancel one first` : undefined;
  }

  /** Forgets drafts: no approval was given for one, so nothing else holds it */
  private dropDrafts(which: (c: StoredChange) => boolean): void {
    for (const c of this.stored.changes.filter((x) => x.draft && which(x))) {
      this.stored.changes.splice(this.stored.changes.indexOf(c), 1);
      this.audit.append({ owner: { label: c.by.label, keyHash: c.by.keyHash }, action: "config.propose", result: "cancelled", detail: `${c.change.id}, a draft` });
    }
  }

  /** The nodes the node lists, by the reference its status names each with (the hash of its address); empty when it has not said */
  public listed(): Map<string, { name?: string; address: string; namesAddress: boolean }> {
    const state = this.state();
    if (typeof state === "string") return new Map();
    return new Map(
      state.neighbours.filter(isObject).map((n) => {
        const name = typeof n.name === "string" ? n.name.slice(0, 64) : undefined;
        return [referenceOf(n as Address), { name, address: at(n as Address), namesAddress: !!name && (name.includes(n.host) || /\d+(\.\d+){3}/.test(name)) }];
      })
    );
  }

  /** What an approval by this owner is bound to; a string says why there is none. Counts only: every owner sees it */
  public forApproval(id: string, keyHash: string): { sha256: string; node: string; params: Record<string, unknown> } | string {
    const c = this.stored.changes.find((x) => x.change.id === id);
    if (!c || c.state !== "open" || (c.draft && c.by.keyHash !== keyHash)) return "no open config change has this id";
    // Approving a draft opens it
    const full = c.draft && this.full();
    if (full) return full;
    return { sha256: c.sha256, node: c.change.node, params: { neighbours: changesNeighbours(c.change.ops), counts: countOps(c.change.ops) } };
  }

  /** Called when an approval of a config change was granted or cancelled */
  public approvalChanged(record: ApprovalRecord): void {
    const c = this.stored.changes.find((x) => x.change.id === record.target && x.state === "open");
    if (!c) return;
    c.approval = record;
    delete c.draft;
    this.tick();
  }

  /**
   * POST /o/config/propose {base, ops, draft}, or {id} to leave a draft to
   * the other owners. A draft is held here from the start, as an approval is
   * bound to its id and sha256, but only its proposer sees it.
   */
  public propose(owner: PasskeyOwner, body: any): Reply {
    if (!this.enabled()) return error(404, "config changes are not set up on this node (agent config `configChanges`)");
    if (typeof body?.id === "string") {
      const c = this.stored.changes.find((x) => x.change.id === body.id && x.draft && x.by.keyHash === owner.keyHash);
      if (!c) return error(404, "no draft of yours has this id");
      const full = this.full();
      if (full) return error(409, full);
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "config.propose", result: "ok", detail: `${c.change.id}, left to the other owners` });
      delete c.draft;
      this.save();
      return { status: 200, body: { id: c.change.id, sha256: c.sha256 } };
    }
    const hour = Math.floor(this.now() / 3600_000);
    if (this.proposals.hour !== hour) this.proposals = { hour, owners: new Map() };
    const n = (this.proposals.owners.get(owner.keyHash) ?? 0) + 1;
    this.proposals.owners.set(owner.keyHash, n);
    if (n > PROPOSALS_PER_OWNER_PER_HOUR) return error(429, "too many changes proposed in an hour");
    const state = this.state();
    if (typeof state === "string") return error(409, state);
    if (body?.base !== state.base) return error(409, "the config changed since this page was read; look at it again");
    let ops: Op[];
    try {
      ops = readOps(body?.ops);
      nodesAfter(state, ops);
    } catch (e: any) {
      return error(400, e.message);
    }
    this.dropDrafts((c) => c.by.keyHash === owner.keyHash);
    const full = this.full();
    if (full) return error(409, full);
    const change: ChangeDocument = { v: 1, kind: "activeledger.config-change", id: `cc_${randomBytes(9).toString("base64url")}`, node: state.node, base: state.base, ops };
    const text = ActiveCrypto.canonicalJson(change);
    if (Buffer.byteLength(text) > MAX_CHANGE_BYTES) return error(413, `a change holds at most ${MAX_CHANGE_BYTES} bytes`);
    const sha256 = createHash("sha256").update(text).digest("hex");
    const counts = Object.entries(countOps(ops)).map(([k, n]) => `${k} ${n}`);
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "config.propose", result: body.draft === true ? "draft" : "ok", detail: `${change.id} ${sha256}: ${counts.join(", ")}`.slice(0, 240) });
    this.stored.changes.push({ change, sha256, by: { label: owner.label, keyHash: owner.keyHash }, at: new Date(this.now()).toISOString(), approval: null, state: "open", queued: false, ...(body.draft === true ? { draft: true as const } : {}) });
    this.save();
    return { status: 200, body: { id: change.id, sha256 } };
  }

  /** POST /o/config/cancel {id}: ends a proposal, and its approval if there is one */
  public cancel(owner: PasskeyOwner, body: any): Reply {
    const c = this.stored.changes.find((x) => x.change.id === body?.id);
    if (!c || c.state !== "open" || (c.draft && c.by.keyHash !== owner.keyHash)) return error(404, "no open config change has this id");
    if (c.draft) {
      this.dropDrafts((x) => x === c);
      this.save();
      return { status: 200, body: { id: c.change.id, state: "cancelled" } };
    }
    try {
      this.readResults();
    } catch {
      // The log cannot be written: a change is still taken back
    }
    if ((c.state as StoredChange["state"]) !== "open") return error(409, `the host already reported this change as ${c.state}`);
    if (c.approval && ["pending", "approved"].includes(c.approval.state)) {
      try {
        const r = this.approvals.cancel(owner, { id: c.approval.id });
        if (r.status !== 200) return r;
      } finally {
        this.withdraw();
      }
    }
    c.state = "cancelled";
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "config.propose", result: "cancelled", detail: c.change.id });
    this.tick();
    return { status: 200, body: { id: c.change.id, state: c.state } };
  }

  /**
   * Run every two seconds and after each approval: takes up the host's
   * results, then expired and cancelled approvals, then makes the shared
   * folder hold exactly the approved changes that are still open. What may
   * no longer be applied is removed first, as the rest can fail (a full disk).
   */
  public tick(): void {
    if (!this.enabled()) return;
    this.withdraw();
    this.readResults();
    this.dropDrafts((c) => this.now() - Date.parse(c.at) > DRAFT_TTL_MS);
    for (const c of this.stored.changes) {
      if (c.state !== "open") continue;
      if (!c.approval) {
        if (this.now() - Date.parse(c.at) > CONFIG_CHANGE_TTL_MS) c.state = "expired";
        continue;
      }
      const { record, why } = this.approvals.recheck(c.approval);
      c.approval = record;
      if (why) c.refusal = { code: "ENDED", reason: `${why}: propose the change again`, at: new Date(this.now()).toISOString() };
      if (record.state === "cancelled" || record.state === "expired") c.state = record.state;
    }
    this.checkInUse();
    this.save();
    this.writeFiles();
    this.save();
  }

  /** Takes up what `activeledger config` wrote, each result entered in the audit log once */
  private readResults(): void {
    const folder = nodePath(this.config, RESULTS_DIR);
    let names: string[];
    try {
      names = fs.readdirSync(folder).filter((f) => f.endsWith(".json") && CHANGE_ID.test(f.slice(0, -5))).sort();
    } catch {
      return;
    }
    const present: string[] = [];
    for (const name of names.slice(-MAX_RESULTS)) {
      let r: any;
      try {
        r = JSON.parse(readPlainFile(path.join(folder, name), 16 * 1024));
      } catch {
        continue;
      }
      if (r?.v !== 1 || r.id !== name.slice(0, -5) || !["applied", "refused", "rolled-back"].includes(r.outcome) || Number.isNaN(Date.parse(r.at))) continue;
      const c = this.stored.changes.find((x) => x.change.id === r.id);
      const code = /^[A-Z_]{1,32}$/.test(r.code) ? r.code : "REFUSED";
      const refused = r.outcome === "refused";
      if (c && refused && c.state === "open") {
        c.refusal = { code, reason: String(r.reason ?? "").slice(0, 1000), at: String(r.at) };
        if (r.final === true) c.state = "refused";
      }
      // A command run again and refused for the same reason is one entry, however often it is run
      const key = `${r.id} ${refused ? code : r.outcome}`;
      if (!this.stored.mirrored.includes(key)) {
        if (!c && (refused || !this.hostResultAllowed())) continue;
        const base = isObject(r.base) ? `, base ${String(r.base.before).slice(0, 12)} to ${String(r.base.after).slice(0, 12)}` : "";
        const backup = typeof r.backup === "string" ? `, backup ${r.backup.replace(/[^\w.-]/g, "").slice(0, 40)}` : "";
        const source = ["approval", "setup", "local", "rollback"].includes(r.source) ? r.source : "unknown";
        this.audit.append({
          owner: { label: "activeledger config", keyHash: null },
          action: `config.${r.outcome}`,
          result: refused ? code : "ok",
          detail: `${r.id}, source ${source}${refused ? "" : base + backup}`.slice(0, 240),
        });
        this.stored.mirrored.push(key);
      }
      present.push(key);
      // What the host did stands, also when the change was cancelled or expired here before its result was read
      if (c && c.state !== "applied" && r.outcome === "applied" && r.sha256 === c.sha256) {
        c.state = "applied";
        c.refusal = undefined;
        c.result = { at: String(r.at), needs: r.needs === "none" ? "none" : "restart", after: String(r.base?.after ?? "") };
        if (c.approval) c.approval = this.approvals.close(c.approval);
      }
    }
    // Forgotten with the file the command removed
    this.stored.mirrored = this.stored.mirrored.filter((k) => present.includes(k));
  }

  /** Whether one more result of a change made on the host may be entered in the audit log in this hour; the rest follow later */
  private hostResultAllowed(): boolean {
    const hour = Math.floor(this.now() / 3600_000);
    if (this.hostResults.hour !== hour) this.hostResults = { hour, count: 0 };
    return ++this.hostResults.count <= HOST_RESULTS_PER_HOUR;
  }

  /**
   * An applied change is in use once the node says it started after it, with
   * the config it left or the one left by later applied changes made on top of
   * it. When the node started after it with any other config (one changed or
   * rolled back on the host), it was superseded: no restart is waiting for it.
   */
  private checkInUse(): void {
    const applied = this.stored.changes.filter((c) => c.state === "applied" && c.result);
    const waiting = applied.filter((c) => !c.inUse && !c.superseded);
    if (!waiting.length) return;
    const state = this.state();
    if (typeof state === "string") return;
    const time = (c: StoredChange) => Date.parse(c.result!.at);
    const started = Date.parse(state.started?.at ?? "");
    for (const c of waiting) {
      const none = c.result!.needs === "none";
      if (!none && !(started > time(c))) continue;
      const base = none ? state.base : state.started!.base;
      const later = applied.filter((x) => x !== c && time(x) >= time(c) && (none || started > time(x))).sort((a, b) => time(a) - time(b));
      let left = c.result!.after;
      let there = left === base;
      for (const x of later) {
        if (x.change.base !== left) continue;
        left = x.result!.after;
        there ||= left === base;
      }
      if (none && !there) continue;
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "config.in-use", result: there ? "ok" : "superseded", detail: c.change.id });
      if (there) c.inUse = true;
      else c.superseded = true;
    }
  }

  /**
   * Removes from the shared folder every change that may not be applied now.
   * It writes nothing else and does not throw, so a cancelled change is taken
   * back also when the audit log or the store cannot be written.
   */
  public withdraw(): void {
    if (!this.enabled()) return;
    try {
      const folder = nodePath(this.config, this.config.configChanges);
      if (!fs.existsSync(folder) || shareRefusal(path.dirname(folder)) || shareRefusal(folder)) return;
      const stay = new Set(this.stored.changes.filter((c) => c.state === "open" && c.approval && this.approvals.stands(c.approval)).map((c) => `${c.change.id}.json`));
      for (const name of fs.readdirSync(folder)) if (!stay.has(name)) fs.rmSync(path.join(folder, name), { force: true });
    } catch {
      // Tried again at the next tick
    }
  }

  private writeFiles(): void {
    const folder = nodePath(this.config, this.config.configChanges);
    const wanted = new Map(this.stored.changes.filter((c) => c.state === "open" && c.approval?.state === "approved").map((c) => [`${c.change.id}.json`, c]));
    if (!wanted.size && !fs.existsSync(folder)) return;
    const refusal = shareRefusal(path.dirname(folder)) ?? (fs.existsSync(folder) ? shareRefusal(folder) : undefined);
    if (refusal) {
      if (refusal !== this.shareRefused) this.audit.append({ owner: { label: "agent", keyHash: null }, action: "config.queued", result: "refused", detail: refusal.slice(0, 240) });
      this.shareRefused = refusal;
      return;
    }
    this.shareRefused = undefined;
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { mode: 0o755 });
      // Whatever the service's umask: the node's user reads it
      fs.chmodSync(folder, 0o755);
    }
    this.withdraw();
    for (const [name, c] of wanted) {
      const file = path.join(folder, name);
      const text = JSON.stringify({ change: c.change, approval: this.approvals.passOn(c.approval!) });
      let there: string | undefined;
      try {
        there = fs.readFileSync(file, "utf8");
      } catch {
        // Written below
      }
      if (there !== text) {
        writePlainFile(file, text, 0o644);
        fs.chmodSync(file, 0o644);
      }
      if (!c.queued) {
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "config.queued", result: "ok", detail: `${c.change.id} ${c.sha256}` });
        c.queued = true;
      }
    }
  }

  private stage(c: StoredChange): string {
    if (c.state === "applied") return c.inUse ? "in use" : c.superseded ? "superseded" : c.result?.needs === "none" ? "applied" : "restart needed";
    if (c.state !== "open") return c.state;
    if (!c.approval) return "proposed";
    if (c.approval.state !== "approved") return "waiting for owners";
    return Date.parse(c.approval.applyAfter ?? "") > this.now() ? "cancel window" : "ready to apply";
  }

  /** GET /o/neighbours, for owners with the config role: the node's list with addresses, the settings and the changes, with this owner's own draft */
  public async view(status: () => Promise<any>, keyHash: string, p2pDown: (reference: string) => boolean): Promise<any> {
    if (!this.enabled()) return { enabled: false, reason: "config changes are not set up on this node (agent config `configChanges`)" };
    this.tick();
    const state = this.state();
    if (typeof state === "string") return { enabled: true, reason: state, changes: [] };
    const live = await status().catch(() => undefined);
    const known = isObject(live?.neighbourhood?.neighbours) ? live.neighbourhood.neighbours : undefined;
    const percent = Number(state.settings["consensus.reached"]);
    const votes = (n: { nodes: number; all: number }) => ({ ...n, needed: votesFor(n.nodes, percent) });
    const key = (k?: Key) => (k ? { type: k.type, hash: ActiveCrypto.keyHash(k.public) } : undefined);
    return {
      enabled: true,
      writtenAt: state.writtenAt,
      base: state.base,
      asserted: state.asserted,
      settings: Object.fromEntries(PROPOSED_SETTINGS.map((k) => [k, state.settings[k] ?? null])),
      quorum: state.asserted ? null : votes(nodesAfter(state, [])),
      neighbours: state.neighbours.map((n) => {
        const reference = referenceOf(n);
        const connection = known?.[reference];
        return { ...n, home: n.self || !connection ? null : !!connection.isHome, connection: connection?.state ?? null, p2p: connection?.p2p ?? null, p2pDown: !!connection && p2pDown(reference) };
      }),
      nodeDir: path.resolve(this.config.nodeDir),
      problem: this.shareRefused ?? null,
      changes: this.stored.changes.filter((c) => !c.draft || c.by.keyHash === keyHash).reverse().map((c) => {
        let after: ReturnType<typeof votes> | null = null;
        try {
          if (!state.asserted && c.state === "open") after = votes(nodesAfter(state, c.change.ops));
        } catch {
          // Made for another list: `outdated` says so
        }
        const neighbours = changesNeighbours(c.change.ops);
        // While it is open only the grants that count; afterwards, everyone who approved it
        const counted = c.approval && this.approvals.counted(c.approval);
        return {
          id: c.change.id,
          sha256: c.sha256,
          by: c.by.label,
          at: c.at,
          stage: this.stage(c),
          draft: !!c.draft,
          outdated: c.state === "open" && c.change.base !== state.base,
          neighbours,
          ops: c.change.ops.map((o) => ("identity" in o ? { ...o, identity: key(o.identity), attest: key(o.attest) } : o)),
          after,
          approvalId: c.approval?.id ?? null,
          owners: ((c.state === "open" ? counted?.owners : c.approval?.owners) ?? []).map((o) => ({ label: o.label, keyHash: o.keyHash })),
          approved: counted?.people ?? 0,
          needed: c.approval?.needed ?? this.approvals.threshold(CONFIG_CHANGE, { neighbours }),
          applyAfter: c.approval?.applyAfter ?? null,
          expiresAt: c.approval?.expiresAt ?? new Date(Date.parse(c.at) + CONFIG_CHANGE_TTL_MS).toISOString(),
          refusal: c.refusal ?? null,
        };
      }),
    };
  }
}
