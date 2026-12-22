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

import { createHash, randomBytes } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AgentConfig } from "./config";
import { AuditLog } from "./audit";
import { OwnerRole, cleanLabel } from "./auth";
import { OwnerLogin, PasskeyOwner, Reply, Session, peopleAmong } from "./login";
import { CHALLENGE_APPROVE, b64url, clientDataChallenge } from "./webauthn";
import { windowRefusal } from "./windows";

/**
 * Step-up approvals. Every state-changing action needs a fresh passkey
 * assertion with user verification, made for that action alone: the
 * challenge is derived from the action, this node, the target (and version
 * and hash) and a nonce, is single-use and expires in under 60 s. An action
 * may need more than one owner; once it has them, any owner with the
 * approve role can cancel it
 * during the cancel window. The action window is checked at begin and at
 * apply, and nothing is approved or applied while the audit chain is broken.
 *
 * The actions are `owner.invite`, the harmless `test-noop` (when the
 * config enables it), and `update` and `rollback` when an updater is
 * configured. An update or rollback is not run here: the record, with each
 * owner's salt and assertion, goes to the updater, which verifies it again.
 */

/** An approval must be applied within this time of its first grant */
export const APPROVAL_TTL_MS = 5 * 60_000;
/** Approvals one owner may begin in an hour */
const BEGINS_PER_OWNER_PER_HOUR = 30;
/** Approvals held at once (open, approved or recently ended) */
const MAX_RECORDS = 64;
/** Ended approvals stay in the list this long */
const ENDED_SHOWN_MS = 10 * 60_000;
const MAX_PARAMS_BYTES = 2048;

export type ApprovalState = "pending" | "approved" | "cancelled" | "used" | "expired";

export interface ApprovalRecord {
  id: string;
  action: string;
  target: string;
  version: string | null;
  sha256: string | null;
  params: Record<string, unknown>;
  /** The node the approval is for */
  node: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  /** Owners the action needs */
  needed: number;
  /** Approved outside the action window by two owners */
  breakGlass: boolean;
  /** The cancel window after the last owner's grant, when more than one owner is needed */
  cancelSeconds: number;
  owners: { keyHash: string; label: string; at: string }[];
  state: ApprovalState;
  /** The end of the cancel window: apply waits until then */
  applyAfter: string | null;
  usedAt: string | null;
  endedBy?: { keyHash: string; label: string };
  /** Each owner's grant: the salt the challenge was made with, and the assertion, so the updater can check it again */
  grants: ApprovalGrant[];
}

export interface ApprovalGrant {
  keyHash: string;
  credentialId: string;
  salt: string;
  /** When the challenge was issued; signed with it, so a grant is tied to the approval's life */
  at: string;
  challenge: string;
  assertion: { authenticatorData: string; clientDataJSON: string; signature: string; userHandle: string | null };
}

/** Actions run by the updater, not by the agent */
export const UPDATER_ACTIONS = ["update", "rollback"];

/**
 * An approval's challenge: the approval prefix and the sha256 of the
 * canonical JSON of {binding, salt, at}.
 */
export const approvalChallenge = (binding: ReturnType<typeof bindingOf>, salt: string, at: string): string =>
  b64url(Buffer.concat([Buffer.from(CHALLENGE_APPROVE), createHash("sha256").update(ActiveCrypto.canonicalJson({ binding, salt, at })).digest()]));

/** What the challenge commits to: every field the updater acts on */
export const bindingOf = (
  r: Pick<ApprovalRecord, "id" | "action" | "node" | "target" | "version" | "sha256" | "params" | "nonce" | "issuedAt" | "expiresAt" | "needed" | "breakGlass" | "cancelSeconds">
) => ({
  issuedAt: r.issuedAt,
  expiresAt: r.expiresAt,
  needed: r.needed,
  breakGlass: r.breakGlass,
  cancelSeconds: r.cancelSeconds,
  id: r.id,
  action: r.action,
  node: r.node,
  target: r.target,
  version: r.version,
  sha256: r.sha256,
  params: r.params,
  nonce: r.nonce,
});

const error = (status: number, message: string, extra: object = {}): Reply => ({ status, body: { error: message, ...extra } });

export interface ApprovalDeps {
  chainBroken: () => boolean;
  /** The node's identity hash, or "unknown" */
  nodeId: () => string;
  /** The host's break-glass file, when it is valid now */
  breakGlass: () => { until: string; reason: string } | undefined;
  now?: () => number;
}

export class Approvals {
  private records = new Map<string, ApprovalRecord>();
  private begins = { hour: 0, owners: new Map<string, number>() };

  constructor(
    private config: AgentConfig,
    private audit: AuditLog,
    private login: OwnerLogin,
    private deps: ApprovalDeps
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The actions this agent approves */
  public actions(): string[] {
    return ["owner.invite", ...(this.config.enableTestNoop ? ["test-noop"] : []), ...(this.config.updater ? UPDATER_ACTIONS : [])];
  }

  /**
   * The owners an action needs. An `owner.invite` that gives the `approve`
   * role needs as many as the highest threshold configured for any action
   * (2 for break-glass when action windows are set), up to the number of
   * people with `approve` the node has: one owner cannot make a second
   * approver to stand in for another person.
   */
  public threshold(action: string, params?: Record<string, unknown>): number {
    const own = this.config.approvalThresholds?.[action] ?? 1;
    if (action !== "owner.invite" || !(Array.isArray(params?.roles) && params.roles.includes("approve"))) return own;
    const highest = Math.max(1, ...Object.values(this.config.approvalThresholds ?? {}), this.config.actionWindows ? 2 : 1);
    return Math.max(own, Math.min(highest, this.approvers()));
  }

  /** The different people among the owners who granted `record`: an invited owner the host has not confirmed counts as its inviter */
  private people(record: ApprovalRecord): number {
    return peopleAmong(this.login.owners(), record.owners.map((o) => o.keyHash));
  }

  /** Ends approvals past their time, and forgets those ended long ago */
  private expire(): void {
    const now = this.now();
    for (const r of [...this.records.values()]) {
      if ((r.state === "pending" || r.state === "approved") && Date.parse(r.expiresAt) <= now) {
        r.state = "expired";
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "approval.expire", result: "expired", approval: this.snapshot(r) });
      }
      if (r.state !== "pending" && r.state !== "approved" && now - Date.parse(r.usedAt ?? r.expiresAt) > ENDED_SHOWN_MS) this.records.delete(r.id);
    }
  }

  private snapshot(r: ApprovalRecord): Record<string, unknown> {
    return JSON.parse(JSON.stringify(r));
  }

  /**
   * The window check, at begin and apply. A host break-glass file opens it;
   * so do two owners on an approval that asked for break-glass. Each such
   * use is written to the audit log.
   */
  private windowCheck(action: string, owner: PasskeyOwner, record?: ApprovalRecord, asking = false): { refusal?: { reason: string; next: string | null }; breakGlass: boolean } {
    const refusal = windowRefusal(this.config.actionWindows, action, new Date(this.now()));
    if (!refusal) return { breakGlass: false };
    const glass = this.deps.breakGlass();
    if (glass) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash }, action: "window.break-glass", result: "host", detail: `${action}: ${glass.reason} (until ${glass.until})`.slice(0, 240) });
      return { breakGlass: false };
    }
    if (record?.breakGlass && this.people(record) >= 2) {
      this.audit.append({
        owner: { label: owner.label, keyHash: owner.keyHash },
        action: "window.break-glass",
        result: "two owners",
        detail: `${action}: ${record.owners.map((o) => o.label).join(", ")}`.slice(0, 240),
      });
      return { breakGlass: true };
    }
    if (asking) return { breakGlass: true };
    return { refusal, breakGlass: false };
  }

  /** The different people with the approve role (see people) */
  private approvers(): number {
    const owners = this.login.owners();
    return peopleAmong(owners, owners.filter((o) => o.roles.includes("approve")).map((o) => o.keyHash));
  }

  private readParams(action: string, raw: any): { params: Record<string, unknown>; version: string | null; sha256: string | null } | string {
    const params = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    if (Buffer.byteLength(JSON.stringify(params)) > MAX_PARAMS_BYTES) return "params are too large";
    const version = params.version === undefined ? null : String(params.version).slice(0, 64);
    const sha256 = params.sha256 === undefined ? null : String(params.sha256);
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) return "sha256 must be 64 lower-case hex characters";
    if (action === "owner.invite") {
      const roles = Array.isArray(params.roles) ? params.roles : ["read"];
      if (!roles.every((r: unknown) => r === "read" || r === "approve")) return "roles must be read or approve";
      return { params: { roles: [...new Set(["read", ...roles])] }, version: null, sha256: null };
    }
    if (UPDATER_ACTIONS.includes(action)) {
      const component = String(params.component ?? "");
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(component)) return "params.component is required";
      if (version === null) return "params.version is required";
      const integrity = params.integrity === undefined || params.integrity === null ? null : String(params.integrity);
      if (integrity !== null && !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) return "params.integrity must be sha512-<base64>";
      if (integrity === null && sha256 === null) return "params.integrity or params.sha256 is required";
      // A deep link's checksum is signed with the rest, and the updater checks it against the catalog entry
      if (params.linkSha256 !== undefined && !/^([0-9a-f]{64}|[0-9a-f]{128})$/.test(String(params.linkSha256))) return "params.linkSha256 must be 64 or 128 hex characters";
      return { params: { component, integrity, ...(params.linkSha256 !== undefined ? { linkSha256: String(params.linkSha256) } : {}) }, version, sha256 };
    }
    // test-noop: before and after are shown in the dialog and bound, nothing else is done with them
    const text = (v: unknown) => (v === undefined ? undefined : String(v).slice(0, 200));
    const clean = Object.fromEntries(Object.entries({ before: text(params.before), after: text(params.after) }).filter(([, v]) => v !== undefined));
    return { params: clean, version, sha256 };
  }

  /** The owner's role and rate checks shared by begin and apply */
  private ownerRefusal(owner: PasskeyOwner): Reply | undefined {
    if (!owner.roles.includes("approve")) return error(403, "this owner does not have the approve role");
    return undefined;
  }

  /** POST /o/approve/begin {action, target, params, breakGlass} or {id} to add a second owner's approval */
  public begin(session: Session, owner: PasskeyOwner, body: any): Reply {
    const refused = this.ownerRefusal(owner);
    if (refused) return refused;
    if (this.deps.chainBroken()) return error(423, "no change can be approved while the audit log's chain is broken");
    const hour = Math.floor(this.now() / 3600000);
    if (this.begins.hour !== hour) this.begins = { hour, owners: new Map() };
    const n = (this.begins.owners.get(owner.keyHash) ?? 0) + 1;
    this.begins.owners.set(owner.keyHash, n);
    if (n > BEGINS_PER_OWNER_PER_HOUR) return error(429, "too many approvals begun in an hour");
    this.expire();

    let record: ApprovalRecord;
    const joining = typeof body?.id === "string";
    if (joining) {
      const existing = this.records.get(body.id);
      if (!existing || existing.state !== "pending") return error(404, "no approval waiting for owners has this id");
      if (existing.owners.some((o) => o.keyHash === owner.keyHash)) return error(409, "this owner has already approved it; another owner must");
      record = existing;
    } else {
      const action = String(body?.action ?? "");
      if (!this.actions().includes(action)) return error(400, `action not known here (${this.actions().join(", ")})`);
      const target = cleanLabel(body?.target);
      if (!target) return error(400, "target is required");
      const read = this.readParams(action, body?.params);
      if (typeof read === "string") return error(400, read);
      const now = this.now();
      record = {
        id: `ap_${b64url(randomBytes(12))}`,
        action,
        target,
        version: read.version,
        sha256: read.sha256,
        params: read.params,
        node: this.deps.nodeId(),
        nonce: b64url(randomBytes(16)),
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(),
        needed: this.threshold(action, read.params),
        breakGlass: false,
        cancelSeconds: this.config.approvalCancelSeconds,
        owners: [],
        state: "pending",
        applyAfter: null,
        usedAt: null,
        grants: [],
      };
    }
    const window = this.windowCheck(record.action, owner, joining ? record : undefined, joining ? record.breakGlass : body?.breakGlass === true);
    if (window.refusal) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: ${window.refusal.reason}` });
      return error(409, window.refusal.reason, { next: window.refusal.next });
    }
    if (!joining && window.breakGlass) {
      record.breakGlass = true;
      record.needed = Math.max(record.needed, 2);
    }
    if (record.needed > this.approvers()) {
      return error(409, `${record.action} needs ${record.needed} owners with the approve role; this node has ${this.approvers()} (an invited owner counts as the owner who invited it until the host runs activeagent owner-confirm)`);
    }
    const salt = b64url(randomBytes(16));
    const at = new Date(this.now()).toISOString();
    const challenge = approvalChallenge(bindingOf(record), salt, at);
    const issued = this.login.issue("approve", { record: joining ? undefined : record, id: record.id, sessionHash: session.idHash, ownerKeyHash: owner.keyHash, binding: bindingOf(record), salt, at }, challenge);
    if (!issued) return error(503, "too many approvals in progress; try again in a minute");
    const ownCredentials = owner.credentials.map((c) => ({ type: "public-key", id: c.id }));
    return {
      status: 200,
      body: {
        approval: this.snapshot(record),
        publicKey: { challenge, rpId: this.config.rpId, allowCredentials: ownCredentials, userVerification: "required", timeout: 60000 },
        expiresAt: new Date(issued.expiresAt).toISOString(),
      },
    };
  }

  /** POST /o/approve/finish {credential}: the assertion for the challenge begin issued to this session */
  public finish(session: Session, owner: PasskeyOwner, body: any): Reply {
    const refused = this.ownerRefusal(owner);
    if (refused) return refused;
    const challenge = clientDataChallenge(body?.credential?.response?.clientDataJSON);
    const issued = this.login.take(challenge, "approve");
    if (!issued) return error(400, "the challenge was not issued, was already used or has expired; start again");
    if (issued.bound.sessionHash !== session.idHash || issued.bound.ownerKeyHash !== owner.keyHash) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 403, detail: "challenge issued to another session" });
      return error(403, "the challenge was issued to another session");
    }
    const asserted = this.login.assertOwner(owner, body?.credential, challenge!);
    if ("error" in asserted) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 401, detail: asserted.error });
      return error(401, `the approval was not accepted: ${asserted.error}`);
    }
    if (this.deps.chainBroken()) return error(423, "no change can be approved while the audit log's chain is broken");
    this.expire();
    let record: ApprovalRecord;
    if (issued.bound.record) {
      if (this.records.has(issued.bound.id)) return error(409, "approval already exists");
      if (this.records.size >= MAX_RECORDS) return error(503, "too many approvals held; cancel or wait for one to end");
      record = issued.bound.record;
    } else {
      const existing = this.records.get(issued.bound.id);
      if (!existing || existing.state !== "pending") return error(409, "the approval is no longer waiting for owners");
      if (existing.owners.some((o) => o.keyHash === owner.keyHash)) return error(409, "this owner has already approved it; another owner must");
      if (ActiveCrypto.canonicalJson(bindingOf(existing)) !== ActiveCrypto.canonicalJson(issued.bound.binding)) return error(409, "the approval changed since begin");
      record = existing;
    }
    const nowMs = this.now();
    const c = body.credential.response;
    record.owners.push({ keyHash: owner.keyHash, label: owner.label, at: new Date(nowMs).toISOString() });
    record.grants.push({
      keyHash: owner.keyHash,
      credentialId: asserted.credentialId,
      salt: issued.bound.salt,
      at: issued.bound.at,
      challenge: challenge!,
      assertion: { authenticatorData: String(c.authenticatorData), clientDataJSON: String(c.clientDataJSON), signature: String(c.signature), userHandle: c.userHandle ?? null },
    });
    const window = this.windowCheck(record.action, owner, record, record.breakGlass);
    if (window.refusal) {
      if (!issued.bound.record) {
        record.owners.pop();
        record.grants.pop();
      }
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: ${window.refusal.reason}` });
      return error(409, window.refusal.reason, { next: window.refusal.next });
    }
    // Every owner may sign; only different people count towards the threshold
    const people = this.people(record);
    if (people >= record.needed) {
      record.state = "approved";
      record.applyAfter = new Date(nowMs + (record.needed > 1 ? record.cancelSeconds * 1000 : 0)).toISOString();
    }
    this.records.set(record.id, record);
    this.audit.append({
      owner: { label: owner.label, keyHash: owner.keyHash, via: "session" },
      action: "approval.grant",
      result: record.state,
      approval: {
        ...this.snapshot(record),
        people,
        owner: owner.keyHash,
        assertion: { credentialId: asserted.credentialId, challenge, authenticatorData: c.authenticatorData, clientDataJSON: c.clientDataJSON, signature: c.signature },
      },
    });
    return { status: 200, body: { approval: this.snapshot(record), people } };
  }

  /** POST /o/approve/cancel {id}: any owner with the approve role, while it waits for owners or for its cancel window */
  public cancel(owner: PasskeyOwner, body: any): Reply {
    const refused = this.ownerRefusal(owner);
    if (refused) return refused;
    this.expire();
    const record = typeof body?.id === "string" ? this.records.get(body.id) : undefined;
    if (!record || (record.state !== "pending" && record.state !== "approved")) return error(404, "no open approval has this id");
    record.state = "cancelled";
    record.usedAt = new Date(this.now()).toISOString();
    record.endedBy = { keyHash: owner.keyHash, label: owner.label };
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.cancel", result: "cancelled", approval: this.snapshot(record) });
    return { status: 200, body: { approval: this.snapshot(record) } };
  }

  /** GET /o/approve/pending: open approvals, and those ended in the last minutes */
  public list(): any {
    this.expire();
    return {
      actions: this.actions().map((a) => ({ action: a, needed: this.threshold(a) })),
      cancelSeconds: this.config.approvalCancelSeconds,
      approvals: [...this.records.values()].map((r) => this.snapshot(r)).reverse(),
    };
  }

  /**
   * POST /o/approve/apply {id}: runs an approved action once, after its
   * cancel window, inside the action window, with the chain intact.
   */
  public apply(owner: PasskeyOwner, body: any): Reply {
    const ready = this.ready(owner, body);
    if ("status" in ready) return ready;
    const record = ready.record;
    if (UPDATER_ACTIONS.includes(record.action)) return error(409, `${record.action} is started from the Updates tab, which passes it to the updater`);
    let result: Record<string, unknown> = {};
    if (record.action === "owner.invite") {
      const invite = this.login.createInvite(record.target, record.params.roles as OwnerRole[], record.id, record.owners[0].keyHash);
      if (!invite) return error(503, "too many invites open; wait for one to be used or to expire");
      result = { inviteCode: invite.code, inviteExpiresAt: invite.expiresAt };
    }
    this.markUsed(owner, record);
    return { status: 200, body: { approval: this.snapshot(record), ...result } };
  }

  /** Marks an approval used and writes it to the audit log */
  public markUsed(owner: PasskeyOwner, record: ApprovalRecord, detail = `approval ${record.id}, target ${record.target}`): void {
    // An owner's cancel stands: the record stays cancelled
    if (record.state === "cancelled") return;
    record.state = "used";
    record.usedAt = new Date(this.now()).toISOString();
    record.endedBy = { keyHash: owner.keyHash, label: owner.label };
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.use", result: "used", approval: this.snapshot(record) });
    this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: record.action, result: "ok", detail: detail.slice(0, 240) });
  }

  /**
   * The checks apply makes, shared with the updater routes: approved, past
   * its cancel window, inside the action window, the chain intact. Returns
   * the record (a full copy, for the updater) or the refusal.
   */
  public ready(owner: PasskeyOwner, body: any): { record: ApprovalRecord } | Reply {
    const refused = this.ownerRefusal(owner);
    if (refused) return refused;
    this.expire();
    const record = typeof body?.id === "string" ? this.records.get(body.id) : undefined;
    if (!record) return error(404, "no approval has this id");
    if (record.state === "used") return error(409, "this approval was already used");
    if (record.state !== "approved") return error(409, `this approval is ${record.state}`);
    // An owner removed since it granted (in the cancel window, say) no longer counts: its grant is dropped
    const listed = new Set(this.login.owners().map((o) => o.keyHash));
    if (record.owners.some((o) => !listed.has(o.keyHash))) {
      record.owners = record.owners.filter((o) => listed.has(o.keyHash));
      record.grants = record.grants.filter((g) => listed.has(g.keyHash));
      if (this.people(record) < record.needed) {
        record.state = "pending";
        record.applyAfter = null;
        this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: an owner who granted it was removed`, approval: this.snapshot(record) });
        return error(409, "an owner who approved this was removed; it needs another owner's approval");
      }
    }
    if (this.deps.chainBroken()) return error(423, "no change is applied while the audit log's chain is broken");
    if (Date.parse(record.applyAfter!) > this.now()) return error(409, `the cancel window is open until ${record.applyAfter}`, { applyAfter: record.applyAfter });
    const window = this.windowCheck(record.action, owner, record);
    if (window.refusal) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: ${window.refusal.reason}` });
      return error(409, window.refusal.reason, { next: window.refusal.next });
    }
    return { record };
  }

  /** The record itself (not a copy), for the updater routes */
  public get(id: unknown): ApprovalRecord | undefined {
    return typeof id === "string" ? this.records.get(id) : undefined;
  }
}
