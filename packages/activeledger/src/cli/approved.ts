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
import { ActiveCrypto } from "@activeledger/activecrypto";
import {
  ApprovalError,
  ApprovalRecord,
  CONFIG_CHANGE,
  CONFIG_CHANGE_TTL_MS,
  FileAccess,
  MAX_CHANGE_FILE_BYTES,
  NEIGHBOUR_CANCEL_SECONDS,
  PROCESS_FILE_ACCESS,
  VerifyConfig,
  agentFileRefusal,
  agentPasskeysRefusal,
  changesNeighbours,
  highestThreshold,
  parseActionWindows,
  readPlainFile,
  verifyApproval,
  writableInChain,
} from "@activeledger/activeagent";
import { BACKUP_DIR, CHANGE_ID, ConfigChange, ConfigError, UsedMark, describeOp, parseChange, plain, readOptional, withLock, writeWhole } from "./config";
import { isObject } from "./configcheck";

/**
 * Changes the node's owners approved in the dashboard. The agent puts each
 * one, with its approval, in a folder next to its passkey copy; nothing in it
 * is taken on the agent's word. Every owner's passkey signature is checked
 * here against the credentials pinned in a policy file that only the host's
 * administrator can write. Loaded by the `config` command only when it needs
 * it, so a node starts without the agent package.
 */

/** Owned by root: who may approve a config change on this host, and under what rules */
export const POLICY_FILE = "/etc/activeledger/config-policy.json";
/** In the folder of the agent's passkey copy */
export const CHANGES_FOLDER = "changes";
const USED_FILE = path.join(BACKUP_DIR, "used-approvals.json");
const WHEN_TO_REMOVE = `Remove ${USED_FILE} only when no change was approved in the last 24 hours: it is what stops an approval from being used twice, or after it was cancelled`;
/** A used approval is remembered this long after it has expired */
const KEEP_USED_MS = 30 * 24 * 3600_000;
const CLOCK_BACK_MS = 60_000;
const HOW_TO_PIN =
  "pin each approver in approvals.approvers of that file, as root: activeagent approver-pin prints the line for a passkey (guide: Neighbours and settings)";

const refuse = (message: string, code?: string): never => {
  throw new ConfigError(message, code);
};

interface Policy extends VerifyConfig {
  approvals: VerifyConfig["approvals"] & { agentUser: string };
}

/** Reads the policy, refusing one this user could have written */
export const loadPolicy = (file: string, node: string, access: FileAccess): Policy => {
  const bad = (why: string): never => refuse(`${file}: ${why}`, "POLICY");
  let raw: any;
  if (!access.exists(file)) bad(`not found, so no change from the dashboard can be applied. The installer makes it; then ${HOW_TO_PIN}`);
  const open = writableInChain(file, access);
  if (open) bad(`it, or a folder above it (${open}), is not owned by root or can be written by another user`);
  try {
    raw = JSON.parse(readPlainFile(file));
  } catch (e: any) {
    bad(`cannot be read (${e.message})`);
  }
  const known = ["passkeys", "rpId", "origins", "approvers", "agentUser", "thresholds", "cancelSeconds", "actionWindows", "breakGlass"];
  if (!isObject(raw) || raw.v !== 1 || !isObject(raw.approvals)) bad('it must hold {"v": 1, "approvals": {...}}');
  const a = raw.approvals;
  for (const k of [...Object.keys(raw).filter((k) => !["v", "approvals"].includes(k)), ...Object.keys(a).filter((k) => !known.includes(k))]) bad(`unknown field "${k.slice(0, 40)}"`);
  if (typeof a.passkeys !== "string" || !path.isAbsolute(a.passkeys)) bad("approvals.passkeys must be the absolute path of the agent's passkey copy");
  if (typeof a.rpId !== "string" || !a.rpId || !Array.isArray(a.origins) || !a.origins.length || !a.origins.every((o: unknown) => typeof o === "string")) bad("approvals.rpId and approvals.origins are required");
  const hex = (h: unknown): boolean => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
  if (!Array.isArray(a.approvers) || !a.approvers.every((p: any) => hex(p?.keyHash) && hex(p?.publicKeyHash) && typeof p?.credentialId === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(p.credentialId))) {
    bad("approvals.approvers must be a list of {label, keyHash, credentialId, publicKeyHash}");
  }
  if (!a.approvers.length) bad(`no approver is pinned: ${HOW_TO_PIN}`);
  if (new Set(a.approvers.map((p: any) => p.credentialId)).size !== a.approvers.length || new Set(a.approvers.map((p: any) => p.publicKeyHash)).size !== a.approvers.length) {
    bad("approvals.approvers must not repeat a credential");
  }
  const thresholds = a.thresholds ?? {};
  if (!isObject(thresholds) || !Object.values(thresholds).every((n) => Number.isInteger(n) && n >= 1 && n <= 5)) bad("approvals.thresholds must be whole numbers from 1 to 5");
  const cancelSeconds = a.cancelSeconds ?? NEIGHBOUR_CANCEL_SECONDS;
  if (!Number.isInteger(cancelSeconds) || cancelSeconds < 0 || cancelSeconds > 3600) bad("approvals.cancelSeconds must be a whole number from 0 to 3600");
  let actionWindows: Policy["approvals"]["actionWindows"];
  try {
    actionWindows = parseActionWindows(a.actionWindows);
  } catch (e: any) {
    bad(e.message);
  }
  const agentUser = a.agentUser ?? "al-agent";
  const breakGlass = a.breakGlass ?? "break-glass.json";
  if (typeof agentUser !== "string" || typeof breakGlass !== "string") bad("approvals.agentUser and approvals.breakGlass must be text");
  const copy = agentPasskeysRefusal(a.passkeys, agentUser, access, "the node's");
  if (copy) refuse(copy, "POLICY");
  return { nodeId: node, configFile: file, approvals: { passkeys: a.passkeys, rpId: a.rpId, origins: a.origins, approvers: a.approvers, agentUser, thresholds: thresholds as Record<string, number>, cancelSeconds, actionWindows, breakGlass } };
};

/**
 * What this host knows of approvals: which were used, when each was first
 * seen here, and which were withdrawn after that. The times in an approval
 * are signed by the owners but chosen by the agent, so the cancel window also
 * runs from the first time this command saw it, by this host's clock, as the
 * updater does. Only an approval that verifies is entered, so what the agent
 * writes cannot fill the file.
 */
interface Used {
  v: 1;
  /** The latest time seen, so a clock set back does not bring an expired approval back */
  latest: number;
  /** By nonce: which change, when its approval ends, the backups it began with, and whether it was finished */
  used: { [nonce: string]: { id: string; expires: number; began: string[]; done: boolean } };
  /** By nonce. `withdrawn`: its file was gone at a later look, so it is not taken again */
  seen: { [nonce: string]: { id: string; expires: number; at: number; withdrawn?: true } };
}

const readUsed = (dir: string): Used => {
  const text = readOptional(path.join(dir, USED_FILE));
  if (text === null) return { v: 1, latest: 0, used: {}, seen: {} };
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    // Reported below
  }
  if (!isObject(raw) || !isObject(raw.used) || !isObject(raw.seen) || !Number.isFinite(raw.latest) || !Object.values(raw.used).every((u) => isObject(u) && Number.isFinite(u.expires) && Array.isArray(u.began)) || !Object.values(raw.seen).every((s) => isObject(s) && Number.isFinite(s.expires) && Number.isFinite(s.at))) {
    refuse(`${USED_FILE} cannot be read, so it is not known which approvals were used. ${WHEN_TO_REMOVE}`, "CHECK");
  }
  return raw;
};
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** An approved change whose approval was verified here */
export interface ApprovedChange {
  id: string;
  /** Of the canonical change, as the approval names it */
  sha256: string;
  change: ConfigChange;
  owners: string[];
  /** Backups it began with, when it was stopped before it finished */
  began: string[];
  /** Reads and checks it once more: throws when it was withdrawn or can no longer be applied */
  again(): void;
  used: UsedMark;
}

export interface OpenChange {
  id: string;
  ready: boolean;
  owners: string[];
  reason?: string;
  ops: string[];
}

export const openChanges = (given: { dir: string; policyFile?: string; access?: FileAccess; node: string; now: () => number }) => {
  const access = given.access ?? PROCESS_FILE_ACCESS;
  const { dir, now } = given;
  let read: Policy | undefined;
  const policy = (): Policy => (read ??= loadPolicy(given.policyFile ?? POLICY_FILE, given.node, access));
  const folder = (): string => path.join(path.dirname(policy().approvals.passkeys), CHANGES_FOLDER);
  const find = (used: Used, id: string) => Object.values(used.used).find((u) => u.id === id);

  const ids = (): string[] => {
    try {
      return fs.readdirSync(folder()).filter((f) => f.endsWith(".json") && CHANGE_ID.test(f.slice(0, -5))).map((f) => f.slice(0, -5)).sort();
    } catch (e: any) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  };

  /** The change and its approval as the agent wrote them, with nothing verified but the shape and the hash */
  const readFile = (id: string): { text: string; change: ConfigChange; approval: ApprovalRecord; sha256: string } => {
    const file = path.join(folder(), `${id}.json`);
    let text: string;
    if (!access.exists(file)) return refuse(`there is no approved change ${id}: it may have been cancelled`);
    const unsafe = agentFileRefusal(file, "the approved change", policy().approvals.agentUser, access, "the node's");
    if (unsafe) refuse(unsafe, "FILE");
    let raw: any;
    try {
      text = readPlainFile(file, MAX_CHANGE_FILE_BYTES);
      raw = JSON.parse(text);
    } catch (e: any) {
      return refuse(`the approved change ${id} cannot be read (${plain(e.message, 200)})`, "FILE");
    }
    if (!isObject(raw) || !isObject(raw.change) || !isObject(raw.approval) || Object.keys(raw).length !== 2) refuse(`the approved change ${id} is not {change, approval}`, "FILE");
    let change: ConfigChange;
    try {
      change = parseChange(JSON.stringify(raw.change), "approval");
    } catch (e: any) {
      return refuse(e.message, "INVALID");
    }
    // Kept as a key in the record: a name every object has would be found there
    if (String(raw.approval.nonce) in {}) refuse(`the approved change ${id} has an approval whose nonce is a reserved name`, "FILE");
    if (change.id !== id) refuse(`the file of change ${id} holds another change`, "MISMATCH");
    if (change.node !== given.node) refuse("this change is for another node", "MISMATCH");
    return { text, change, approval: raw.approval as ApprovalRecord, sha256: createHash("sha256").update(ActiveCrypto.canonicalJson(raw.change)).digest("hex") };
  };

  /** Edits the record under the lock, reading it again first */
  const save = (edit: (u: Used) => void): void => {
    const used = readUsed(dir);
    const time = now();
    for (const kept of [used.used, used.seen]) for (const [n, u] of Object.entries(kept)) if (time > u.expires + KEEP_USED_MS) delete kept[n];
    used.latest = Math.max(used.latest, time);
    edit(used);
    writeWhole(path.join(dir, USED_FILE), JSON.stringify(used, null, 1) + "\n", 0o600);
  };

  /** The record, once every approval seen before whose file is gone is marked as withdrawn, unless its change was applied in full */
  const look = (): Used => {
    policy();
    const used = readUsed(dir);
    const here = new Set(ids());
    const gone = Object.entries(used.seen).filter(([n, s]) => !s.withdrawn && !(own(used.used, n) && used.used[n].done) && !here.has(s.id));
    if (!gone.length) return used;
    withLock(dir, () => save((u) => gone.forEach(([n]) => own(u.seen, n) && (u.seen[n].withdrawn = true))));
    return readUsed(dir);
  };

  /** Verifies, and enters an approval that is good but for its cancel window as seen: the window runs from then */
  const verify = (id: string, doc: ReturnType<typeof readFile>, used: Used): string[] => {
    const nonce = doc.approval.nonce;
    const seen = typeof nonce === "string" && own(used.seen, nonce);
    try {
      const owners = verifyAt(id, doc, used);
      if (seen) return owners;
    } catch (e: any) {
      if (seen || !(e instanceof ConfigError) || e.code !== "CANCEL_WINDOW") throw e;
    }
    withLock(dir, () => save((u) => void (u.seen[nonce] ??= { id, expires: Date.parse(doc.approval.expiresAt), at: now() })));
    return verifyAt(id, doc, readUsed(dir));
  };

  const verifyAt = (id: string, doc: ReturnType<typeof readFile>, used: Used): string[] => {
    const time = now();
    if (time < used.latest - CLOCK_BACK_MS) refuse(`the clock reads ${new Date(time).toISOString()}, before ${new Date(used.latest).toISOString()} already seen in ${USED_FILE}: set the clock right. If it is right now and was ahead before, that time is wrong. ${WHEN_TO_REMOVE}`, "CHECK");
    const p = policy();
    const nodes = changesNeighbours(doc.change.ops);
    const approvers = new Set(p.approvals.approvers.map((a) => a.keyHash)).size;
    try {
      const { owners } = verifyApproval(
        doc.approval,
        {
          action: CONFIG_CHANGE,
          target: id,
          version: null,
          integrity: null,
          sha256: doc.sha256,
          ttlMs: CONFIG_CHANGE_TTL_MS,
          // The nodes that vote are changed only by as many owners as the strictest action needs
          ...(nodes ? { needed: Math.min(highestThreshold(p.approvals.thresholds, p.approvals.actionWindows), approvers), minCancelSeconds: NEIGHBOUR_CANCEL_SECONDS } : {}),
        },
        p,
        // One that was stopped before it finished may go on
        { has: (nonce) => own(used.used, nonce) && (used.used[nonce].done || used.used[nonce].id !== id) },
        time,
        { has: (nonce) => own(used.seen, nonce) && !!used.seen[nonce].withdrawn },
        own(used.seen, doc.approval.nonce) ? used.seen[doc.approval.nonce].at : undefined
      );
      // The name the administrator gave, not the one in the agent's file
      return owners.map((o) => plain(p.approvals.approvers.find((a) => a.keyHash === o.keyHash)?.label || o.keyHash, 64));
    } catch (e: any) {
      if (e instanceof ApprovalError) return refuse(plain(e.message, 300), e.code);
      throw e;
    }
  };

  return {
    /** Every change in the folder, and whether it could be applied to a config with this base now */
    list(base: string): OpenChange[] {
      const used = look();
      return ids()
        .filter((id) => !find(used, id)?.done)
        .map((id) => {
          let ops: string[] = [];
          try {
            const doc = readFile(id);
            ops = doc.change.ops.map(describeOp);
            const owners = verify(id, doc, used);
            if (doc.change.base !== base && !find(used, id)) refuse("the config changed since this change was made: make it again");
            return { id, ready: true, owners, ops };
          } catch (e: any) {
            return { id, ready: false, owners: [], reason: plain(e.message, 1000), ops };
          }
        });
    },
    /** The one change that is waiting, when no id is given */
    only(usage: string): string {
      let open: string[];
      try {
        const used = look();
        open = ids().filter((id) => !find(used, id)?.done);
      } catch (e: any) {
        return refuse(`${e.message}\n${usage}`);
      }
      if (!open.length) return refuse(`no approved change is waiting\n${usage}`);
      if (open.length > 1) return refuse(`more than one approved change is waiting, so name one: ${open.join(", ")}`);
      return open[0];
    },
    open(id: string): ApprovedChange {
      if (!CHANGE_ID.test(id)) refuse("that is not a change id (cc_...)");
      const before = look();
      const earlier = find(before, id);
      if (earlier?.done) refuse(`change ${id} was already applied`);
      const doc = readFile(id);
      const owners = verify(id, doc, before);
      const nonce = doc.approval.nonce;
      return {
        id,
        sha256: doc.sha256,
        change: doc.change,
        owners,
        began: earlier?.began ?? [],
        again: () => {
          const used = look();
          const latest = readFile(id);
          if (latest.text !== doc.text) refuse(`change ${id} was replaced while this was waiting for an answer: run it again`);
          verify(id, latest, used);
        },
        used: {
          begin: (backup) =>
            save((u) => {
              if (own(u.used, nonce) && u.used[nonce].done) refuse("this approval was already used", "REPLAY");
              const e = (u.used[nonce] ??= { id, expires: Date.parse(doc.approval.expiresAt), began: [], done: false });
              if (backup) e.began.push(backup);
            }),
          finish: () => save((u) => void (u.used[nonce].done = true)),
        },
      };
    },
  };
};
