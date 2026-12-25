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
import { AuditInput, AuditLog } from "./audit";
import { OWNER_ROLES, OwnerRole, cleanLabel } from "./auth";
import { INVITE_HOURS, OwnerLogin, PasskeyOwner, Reply, Session, peopleAmong, personOf } from "./login";
import { CHALLENGE_APPROVE, b64url, clientDataChallenge } from "./webauthn";
import { ActionWindows, windowRefusal } from "./windows";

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
 * The actions are `owner.invite`, `owner.remove` and `owner.roles`, the
 * harmless `test-noop` (when the config enables it), `update` and
 * `rollback` when an updater is configured, and `config.change` when
 * `configChanges` is set (applied on the host, see configchanges.ts). Who may begin, apply or cancel
 * one is set by ACTION_PERMISSION; only owners with `approve` grant it and
 * count towards its threshold. An update or rollback is not run here: the record, with each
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
/** The shortest cancel window an owner removal or role change has, whatever approvalCancelSeconds says, so the other owners have time to see it and cancel it */
export const OWNER_CANCEL_SECONDS = 10;

/** The approval of a change to the node's config, applied on the host by `activeledger config apply` */
export const CONFIG_CHANGE = "config.change";
/** Applied by a person at the host, so it lives longer than an approval the dashboard runs itself */
export const CONFIG_CHANGE_TTL_MS = 24 * 3600_000;
/** The shortest cancel window of a change to the node's neighbours, even when one owner is enough */
export const NEIGHBOUR_CANCEL_SECONDS = 60;
/** An approved change as the agent hands it over: the change (64 KiB at most) and its approval */
export const MAX_CHANGE_FILE_BYTES = 128 * 1024;

/** Whether a config change touches the nodes of the network, its name for one included */
export const changesNeighbours = (ops: readonly { op: string }[]): boolean => ops.some((o) => o.op !== "set");

/** The most owners any action needs: 2 at least when action windows are set, as break-glass does */
export const highestThreshold = (thresholds: Record<string, number> | undefined, windows: ActionWindows | undefined): number =>
  Math.max(1, ...Object.values(thresholds ?? {}), windows ? 2 : 1);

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

/** Actions that change the passkey owners */
export const OWNER_ACTIONS = ["owner.invite", "owner.remove", "owner.roles"];

/** The role that may begin, apply and cancel each action; an action not listed needs `approve` */
export const ACTION_PERMISSION: Record<string, OwnerRole> = {
  "owner.invite": "owners",
  "owner.remove": "owners",
  "owner.roles": "owners",
  update: "update",
  rollback: "update",
  [CONFIG_CHANGE]: "config",
  "test-noop": "approve",
};

export const actionPermission = (action: string): OwnerRole => ACTION_PERMISSION[action] ?? "approve";

/**
 * Whether a grant by an owner with these roles counts for the action. A
 * config change also needs `config`: only owners with it are shown what the
 * change holds, and nobody approves what they cannot see.
 */
const mayGrant = (roles: OwnerRole[], action: string): boolean => roles.includes("approve") && (action !== CONFIG_CHANGE || roles.includes("config"));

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

/** The shortest cancel window an action has, whatever approvalCancelSeconds says; 0 when one owner's approval may be applied at once */
const leastCancel = (action: string, params: Record<string, unknown>): number =>
  action === "owner.remove" || action === "owner.roles" ? OWNER_CANCEL_SECONDS : action === CONFIG_CHANGE && params.neighbours === true ? NEIGHBOUR_CANCEL_SECONDS : 0;

const error = (status: number, message: string, extra: object = {}): Reply => ({ status, body: { error: message, ...extra } });

/** The plain reason given with a 403 for a missing role */
export const permissionText = (allowed: OwnerRole[]): string =>
  `this owner does not have the ${allowed.join(" or ")} role${allowed.length > 1 ? "s" : ""}`;

export interface ApprovalDeps {
  chainBroken: () => boolean;
  /** The node's identity hash, or "unknown" */
  nodeId: () => string;
  /** The host's break-glass file, when it is valid now */
  breakGlass: () => { until: string; reason: string } | undefined;
  /** What an approval of a config change is bound to, or why it cannot be approved */
  configChange?: (id: string, keyHash: string) => { sha256: string; node: string; params: Record<string, unknown> } | string;
  now?: () => number;
}

export class Approvals {
  private records = new Map<string, ApprovalRecord>();
  /** keyHash of the owner who began each record: its own grant is dropped from the record when that owner is removed */
  private beganBy = new WeakMap<ApprovalRecord, string>();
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
    return [...OWNER_ACTIONS, ...(this.config.enableTestNoop ? ["test-noop"] : []), ...(this.config.updater ? UPDATER_ACTIONS : []), ...(this.config.configChanges ? [CONFIG_CHANGE] : [])];
  }

  /**
   * The owners an action needs. An `owner.invite` or `owner.roles` that gives
   * the `approve` role needs as many as the highest threshold configured for
   * any action (2 for break-glass when action windows are set), up to the
   * number of people with `approve` the node has: one owner cannot make a
   * second approver to stand in for another person. An `owner.remove` or
   * `owner.roles` that takes `approve` from an owner needs the same, counting
   * that owner among the people (their own grant counts as their consent),
   * so no fewer approvals than configured can take an approver out. An
   * approver who is lost and cannot be outvoted is removed on the host. A
   * `config.change` of the neighbours, which decide who votes, needs the
   * highest threshold in the same way.
   */
  public threshold(action: string, params?: Record<string, unknown>): number {
    const own = this.config.approvalThresholds?.[action] ?? 1;
    const highest = highestThreshold(this.config.approvalThresholds, this.config.actionWindows);
    const roles = Array.isArray(params?.roles) ? params.roles : [];
    const target = typeof params?.keyHash === "string" ? this.login.owners().find((o) => o.keyHash === params.keyHash) : undefined;
    const gives = roles.includes("approve") && (action === "owner.invite" || (action === "owner.roles" && !target?.roles.includes("approve")));
    const nodes = action === CONFIG_CHANGE && params?.neighbours === true;
    const takes = !!target?.roles.includes("approve") && (action === "owner.remove" || (action === "owner.roles" && !roles.includes("approve")));
    if (gives || takes || nodes) return Math.max(own, Math.min(highest, this.approvers()));
    return own;
  }

  /**
   * The different people among the owners who granted `record` and may
   * grant it now (see mayGrant): an invited owner the host has not confirmed
   * counts as its inviter. A grant by an owner without `approve` (who began
   * an action its role allows) is kept in the record but counts for no one.
   */
  private people(record: ApprovalRecord): number {
    const owners = this.login.owners();
    const approvers = new Set(owners.filter((o) => mayGrant(o.roles, record.action)).map((o) => o.keyHash));
    return peopleAmong(owners, record.owners.map((o) => o.keyHash).filter((k) => approvers.has(k)));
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

  /** The different people with the approve role (see people), or of them those who may grant `action` */
  private approvers(action = ""): number {
    const owners = this.login.owners();
    return peopleAmong(owners, owners.filter((o) => mayGrant(o.roles, action)).map((o) => o.keyHash));
  }

  /**
   * Why an owner change cannot be made to the owners as they are now: the
   * target must be a passkey owner, and at least one owner must keep
   * `approve` and one `owners`, so the node is never left with no one who
   * can approve or manage owners from the dashboard; nor may it leave fewer
   * people with `approve` than the highest threshold set for an owner
   * change (unless there were fewer already).
   */
  public ownerChangeRefusal(action: string, params: Record<string, unknown>): string | undefined {
    if (action !== "owner.remove" && action !== "owner.roles") return undefined;
    const owners = this.login.owners();
    const target = owners.find((o) => o.keyHash === params.keyHash);
    if (!target) return "no passkey owner has this key hash";
    const after = owners.filter((o) => o.keyHash !== target.keyHash).map((o) => o.roles);
    if (action === "owner.roles") after.push(params.roles as OwnerRole[]);
    if (!after.some((r) => r.includes("approve"))) return "this would leave no owner with the approve role";
    if (!after.some((r) => r.includes("owners"))) return "this would leave no owner with the owners role";
    // Nor with fewer people holding approve than an owner change needs, so the dashboard can still invite and change owners
    const needed = Math.max(1, ...OWNER_ACTIONS.map((a) => this.config.approvalThresholds?.[a] ?? 1));
    const left = owners
      .filter((o) => o.keyHash !== target.keyHash)
      .map((o) => ({ ...o, invitedBy: o.invitedBy === target.keyHash && !o.confirmedAt ? personOf(owners, target.keyHash) : o.invitedBy }));
    if (action === "owner.roles") left.push({ ...target, roles: params.roles as OwnerRole[] });
    const people = peopleAmong(left, left.filter((o) => o.roles.includes("approve")).map((o) => o.keyHash));
    if (people < needed && people < this.approvers()) return `this would leave ${people} ${people === 1 ? "person" : "people"} with the approve role, and an owner change needs ${needed}`;
    return undefined;
  }

  /**
   * Why an approved owner change no longer fits the owners as they are now:
   * the target's roles are not those the approval showed (`params.from`), or
   * the change would now need more approvals than it was given, or the owner
   * who began an invite no longer holds `owners`.
   */
  private staleOwnerChange(record: ApprovalRecord): string | undefined {
    if (record.action === "owner.roles") {
      const target = this.login.owners().find((o) => o.keyHash === record.params.keyHash);
      if ((target?.roles ?? []).join() !== (record.params.from as OwnerRole[]).join()) return "the owner's roles changed since this was approved";
    }
    if (record.action === "owner.invite" && !this.login.owners().some((o) => o.keyHash === this.beganBy.get(record) && o.roles.includes("owners"))) return "the owner who began this invite no longer has the owners role";
    if (this.threshold(record.action, record.params) > record.needed) return "the owners changed since this was approved, and it now needs more approvals";
    return undefined;
  }

  /**
   * The roles any one of which lets an owner use an approval route with this
   * body: beginning or applying an action needs the action's own permission
   * (ACTION_PERMISSION); joining one, `approve` (a config change, `config`,
   * and begin asks for `approve` as well); cancelling, either.
   */
  public permission(route: string, body: any): OwnerRole[] {
    const record = typeof body?.id === "string" ? this.records.get(body.id) : undefined;
    switch (route) {
      case "/o/approve/begin":
        return typeof body?.id === "string" ? [record?.action === CONFIG_CHANGE ? "config" : "approve"] : [actionPermission(String(body?.action ?? ""))];
      case "/o/approve/finish": {
        const issued = this.login.peek(clientDataChallenge(body?.credential?.response?.clientDataJSON), "approve");
        return issued?.bound.record ? [actionPermission(issued.bound.record.action)] : ["approve"];
      }
      case "/o/approve/cancel":
        return record ? [...new Set<OwnerRole>(["approve", actionPermission(record.action)])] : ["approve"];
      default:
        return [record ? actionPermission(record.action) : "approve"];
    }
  }

  private readParams(action: string, raw: any, id: unknown, owner: PasskeyOwner): { params: Record<string, unknown>; version: string | null; sha256: string | null; target?: string; node?: string } | string {
    if (action === CONFIG_CHANGE) {
      // Bound to the change the agent holds, whatever the page sent
      const change = this.deps.configChange?.(String(id), owner.keyHash) ?? "no open config change has this id";
      return typeof change === "string" ? change : { ...change, version: null, target: String(id) };
    }
    const params = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    if (Buffer.byteLength(JSON.stringify(params)) > MAX_PARAMS_BYTES) return "params are too large";
    const version = params.version === undefined ? null : String(params.version).slice(0, 64);
    const sha256 = params.sha256 === undefined ? null : String(params.sha256);
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) return "sha256 must be 64 lower-case hex characters";
    const readRoles = (v: unknown): OwnerRole[] | string => {
      const roles = Array.isArray(v) ? v : ["read"];
      if (!roles.every((r: unknown) => OWNER_ROLES.includes(r as OwnerRole))) return `roles must be from ${OWNER_ROLES.join(", ")}`;
      // `read` (view) always; in OWNER_ROLES order, so the same roles bind the same way
      return OWNER_ROLES.filter((r) => r === "read" || roles.includes(r));
    };
    if (action === "owner.invite") {
      const roles = readRoles(params.roles);
      if (typeof roles === "string") return roles;
      const hours = params.hours === undefined ? INVITE_HOURS.default : Number(params.hours);
      if (!Number.isInteger(hours) || hours < INVITE_HOURS.min || hours > INVITE_HOURS.max) return `params.hours must be a whole number from ${INVITE_HOURS.min} to ${INVITE_HOURS.max}`;
      return { params: { roles, hours }, version: null, sha256: null };
    }
    if (action === "owner.remove" || action === "owner.roles") {
      const keyHash = String(params.keyHash ?? "");
      const target = this.login.owners().find((o) => o.keyHash === keyHash);
      if (!target) return "params.keyHash must name a passkey owner of this node";
      if (action === "owner.remove") return { params: { keyHash }, version: null, sha256: null, target: target.label || "owner" };
      const roles = readRoles(params.roles);
      if (typeof roles === "string") return roles;
      if (roles.join() === target.roles.join()) return "the owner already has these roles";
      return { params: { keyHash, roles, from: target.roles }, version: null, sha256: null, target: target.label || "owner" };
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

  /** The role check for a route (see permission); the agent's gate makes the same check first, and audits it */
  private ownerRefusal(owner: PasskeyOwner, route: string, body: any): Reply | undefined {
    const allowed = this.permission(route, body);
    if (!allowed.some((r) => owner.roles.includes(r))) return error(403, permissionText(allowed), { permission: allowed });
    return undefined;
  }

  /** POST /o/approve/begin {action, target, params, breakGlass} or {id} to add a second owner's approval */
  public begin(session: Session, owner: PasskeyOwner, body: any): Reply {
    const refused = this.ownerRefusal(owner, "/o/approve/begin", body);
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
      if (!mayGrant(owner.roles, existing.action)) return error(403, permissionText(["approve"]), { permission: ["approve"] });
      if (existing.owners.some((o) => o.keyHash === owner.keyHash)) return error(409, "this owner has already approved it; another owner must");
      record = existing;
    } else {
      const action = String(body?.action ?? "");
      if (!this.actions().includes(action)) return error(400, `action not known here (${this.actions().join(", ")})`);
      const read = this.readParams(action, body?.params, body?.target, owner);
      if (typeof read === "string") return error(400, read);
      const changeRefused = this.ownerChangeRefusal(action, read.params);
      if (changeRefused) return error(409, changeRefused);
      if (action === CONFIG_CHANGE && this.openFor(read.target!)) return error(409, "this change already has an open approval; approve that one");
      const target = read.target ?? cleanLabel(body?.target);
      if (!target) return error(400, "target is required");
      const now = this.now();
      record = {
        id: `ap_${b64url(randomBytes(12))}`,
        action,
        target,
        version: read.version,
        sha256: read.sha256,
        params: read.params,
        node: read.node ?? this.deps.nodeId(),
        nonce: b64url(randomBytes(16)),
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (action === CONFIG_CHANGE ? CONFIG_CHANGE_TTL_MS : APPROVAL_TTL_MS)).toISOString(),
        needed: this.threshold(action, read.params),
        breakGlass: false,
        cancelSeconds: Math.max(leastCancel(action, read.params), this.config.approvalCancelSeconds),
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
    const approvers = this.approvers(record.action);
    if (record.needed > approvers) {
      return error(409, `${record.action} needs ${record.needed} owners with the ${record.action === CONFIG_CHANGE ? "approve and config roles" : "approve role"}; this node has ${approvers} (an invited owner counts as the owner who invited it until the host runs activeagent owner-confirm)`);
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
    const refused = this.ownerRefusal(owner, "/o/approve/finish", body);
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
      this.beganBy.set(record, owner.keyHash);
      if (record.action === CONFIG_CHANGE) {
        const change = this.deps.configChange?.(record.target, owner.keyHash);
        if (typeof change !== "object") return error(409, change ?? "no open config change has this id");
        if (this.openFor(record.target)) return error(409, "this change already has an open approval; approve that one");
      }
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
      // A removal or role change always has the cancel window, so the owner it is about can see it and object; so has a change of the neighbours
      const windowed = record.needed > 1 || leastCancel(record.action, record.params) > 0;
      record.applyAfter = new Date(nowMs + (windowed ? record.cancelSeconds * 1000 : 0)).toISOString();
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
    const refused = this.ownerRefusal(owner, "/o/approve/cancel", body);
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
      approvals: [...this.records.values()].map((r) => ({ ...this.snapshot(r), people: this.people(r) })).reverse(),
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
    if (record.action === CONFIG_CHANGE) return error(409, `a config change is applied on the host, as the node's user: activeledger config apply ${record.target}`);
    if (UPDATER_ACTIONS.includes(record.action)) return error(409, `${record.action} is started from the Updates tab, which passes it to the updater`);
    let result: Record<string, unknown> = {};
    if (OWNER_ACTIONS.includes(record.action)) {
      const stale = this.ownerChangeRefusal(record.action, record.params) ?? this.staleOwnerChange(record);
      if (stale) {
        this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: ${stale}`.slice(0, 240) });
        return error(409, `${stale}; begin a new approval`);
      }
    }
    if (record.action === "owner.invite") {
      const invite = this.login.createInvite(record.target, record.params.roles as OwnerRole[], record.id, personOf(this.login.owners(), record.owners[0].keyHash), [this.beganBy.get(record)!, owner.keyHash], Number(record.params.hours ?? INVITE_HOURS.default));
      if (!invite) return error(503, "too many invites open; wait for one to be used or to expire");
      result = { inviteCode: invite.code, inviteExpiresAt: invite.expiresAt };
    }
    if (record.action === "owner.remove" || record.action === "owner.roles") {
      const keyHash = String(record.params.keyHash);
      if (record.action === "owner.remove") this.login.removeOwner(keyHash);
      else this.login.setRoles(keyHash, record.params.roles as OwnerRole[]);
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
   * the record, with a copy to pass on that keeps only the grants of
   * owners who hold approve now, or the refusal.
   */
  public ready(owner: PasskeyOwner, body: any): { record: ApprovalRecord; approval: ApprovalRecord } | Reply {
    const refused = this.ownerRefusal(owner, "/o/approve/apply", body);
    if (refused) return refused;
    this.expire();
    const record = typeof body?.id === "string" ? this.records.get(body.id) : undefined;
    if (!record) return error(404, "no approval has this id");
    if (record.state === "used") return error(409, "this approval was already used");
    if (record.state !== "approved") return error(409, `this approval is ${record.state}`);
    const why = this.lostOwner(record, { label: owner.label, keyHash: owner.keyHash, via: "session" });
    if (why) return error(409, `${why}; it needs another owner's approval`);
    if (this.deps.chainBroken()) return error(423, "no change is applied while the audit log's chain is broken");
    if (Date.parse(record.applyAfter!) > this.now()) return error(409, `the cancel window is open until ${record.applyAfter}`, { applyAfter: record.applyAfter });
    const window = this.windowCheck(record.action, owner, record);
    if (window.refusal) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "approval.refused", result: 409, detail: `${record.action}: ${window.refusal.reason}` });
      return error(409, window.refusal.reason, { next: window.refusal.next });
    }
    return { record, approval: this.passOn(record) };
  }

  /** What is passed on (to the updater or the config command): the grants of owners who may grant it now, and no others */
  public passOn(record: ApprovalRecord): ApprovalRecord {
    const approvers = new Set(this.login.owners().filter((o) => mayGrant(o.roles, record.action)).map((o) => o.keyHash));
    return { ...this.snapshot(record), owners: record.owners.filter((o) => approvers.has(o.keyHash)), grants: record.grants.filter((g) => approvers.has(g.keyHash)) } as ApprovalRecord;
  }

  /** Returns an approved record to `pending`, with the reason, when the owners who granted it no longer reach what it needs */
  private lostOwner(record: ApprovalRecord, by: AuditInput["owner"]): string | undefined {
    // An owner removed since it granted (in the cancel window, say) no longer counts: its grant is dropped. One whose
    // approve role was taken away stays in the record but no longer counts (see people)
    const listed = new Set(this.login.owners().map((o) => o.keyHash));
    const removed = record.owners.some((o) => !listed.has(o.keyHash));
    record.owners = record.owners.filter((o) => listed.has(o.keyHash));
    record.grants = record.grants.filter((g) => listed.has(g.keyHash));
    if (this.people(record) >= record.needed) return undefined;
    record.state = "pending";
    record.applyAfter = null;
    const why = removed ? "an owner who granted it was removed" : `an owner who granted it no longer has the ${record.action === CONFIG_CHANGE ? "approve or config" : "approve"} role`;
    this.audit.append({ owner: by, action: "approval.refused", result: 409, detail: `${record.action}: ${why}`, approval: this.snapshot(record) });
    return why;
  }

  /** The open approval of a config change */
  private openFor(change: string): ApprovalRecord | undefined {
    return [...this.records.values()].find((r) => r.action === CONFIG_CHANGE && r.target === change && (r.state === "pending" || r.state === "approved"));
  }

  /** Takes back a config change's approval kept over a restart of the agent */
  public restore(record: ApprovalRecord): void {
    this.records.set(record.id, record);
  }

  /**
   * A config change's approval as it is now. One that was approved and lost
   * an owner it needs ends, with the reason: the host may have seen it, and
   * takes an approval that was withdrawn once as withdrawn for good. So does
   * one that is approved while the audit log's chain is broken, as nothing
   * is applied then. It ends even when that cannot be written to the log.
   */
  public recheck(record: ApprovalRecord): { record: ApprovalRecord; why?: string } {
    this.expire();
    const held = this.records.get(record.id) ?? record;
    if (held.state !== "approved") return { record: held };
    const broken = this.deps.chainBroken() ? "the audit log's chain is broken" : undefined;
    let why = broken;
    try {
      why ??= this.lostOwner(held, { label: "agent", keyHash: null });
    } finally {
      if (broken || held.state !== "approved") this.end(held, "cancelled");
    }
    if (broken) this.audit.append({ owner: { label: "agent", keyHash: null }, action: "approval.cancel", result: "cancelled", detail: broken, approval: this.snapshot(held) });
    return { record: held, why };
  }

  /** Whether a config change's approval may be acted on now. Changes and writes nothing, so it answers when the log cannot be written */
  public stands(record: ApprovalRecord): boolean {
    const held = this.records.get(record.id) ?? record;
    return held.state === "approved" && Date.parse(held.expiresAt) > this.now() && this.people(held) >= held.needed && !this.deps.chainBroken();
  }

  /** The owners whose grant counts now, and how many people they are (see people) */
  public counted(record: ApprovalRecord): { owners: ApprovalRecord["owners"]; people: number } {
    return { owners: this.passOn(record).owners, people: this.people(record) };
  }

  /** Marks a config change's approval used: the host reported that it was applied */
  public close(record: ApprovalRecord): ApprovalRecord {
    const held = this.records.get(record.id) ?? record;
    this.end(held, "used");
    this.audit.append({ owner: { label: "activeledger config", keyHash: null }, action: "approval.use", result: "used", approval: this.snapshot(held) });
    return held;
  }

  private end(record: ApprovalRecord, state: "used" | "cancelled"): void {
    record.state = state;
    record.usedAt = new Date(this.now()).toISOString();
  }

  /** The record itself (not a copy), for the updater routes */
  public get(id: unknown): ApprovalRecord | undefined {
    return typeof id === "string" ? this.records.get(id) : undefined;
  }
}
