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
import { ActiveCrypto } from "@activeledger/activecrypto";
import { APPROVAL_TTL_MS, ApprovalRecord, approvalChallenge, bindingOf } from "./approve";
import { PasskeyStore } from "./login";
import { readPlainFile } from "./safefile";
import { WebAuthnError, verifyAssertion } from "./webauthn";
import { ActionWindows, windowRefusal } from "./windows";

/** A credential whose approvals count, pinned on the host */
export interface Approver {
  label: string;
  keyHash: string;
  credentialId: string;
  publicKeyHash: string;
}

/** What an approval is checked against, from a config only the host administrator can write */
export interface VerifyConfig {
  /** The node's identity hash */
  nodeId: string;
  approvals: {
    /** The copy of the passkey owners' public keys the agent provides */
    passkeys: string;
    rpId: string;
    origins: string[];
    approvers: Approver[];
    thresholds: Record<string, number>;
    cancelSeconds: number;
    actionWindows?: ActionWindows;
    /** A break-glass file next to configFile; "" for none */
    breakGlass: string;
  };
  configFile?: string;
}

/** The nonces already used, or cancelled */
export interface NonceSet {
  has(nonce: string): boolean;
}

export type ApprovalCode = "NOT_APPROVED" | "EXPIRED" | "REPLAY" | "OUTSIDE_WINDOW" | "THRESHOLD" | "MISMATCH" | "CANCEL_WINDOW" | "REVOKED";

export class ApprovalError extends Error {
  constructor(
    public code: ApprovalCode,
    message: string,
    public next: string | null = null
  ) {
    super(message);
  }
}

/** What the run is: an approval must name exactly this */
export interface ApprovalExpect {
  action: string;
  component?: string;
  version: string | null;
  target: string;
  integrity: string | null;
  sha256: string | null;
  /** How long this action's approvals may live; APPROVAL_TTL_MS when not given */
  ttlMs?: number;
  /** The least owners this change needs, above the action's own threshold */
  needed?: number;
  /** A cancel window of at least this long, even when one owner is enough */
  minCancelSeconds?: number;
}

const SKEW_MS = 60_000;
const BREAK_GLASS_MAX_MS = 24 * 3600_000;

/**
 * Checks an approval the agent passes (to the updater, or to
 * `activeledger config apply`), without trusting the agent: each
 * owner's WebAuthn assertion is verified again against the passkey public
 * keys (the read-only copy, used only for credentials pinned in this config
 * when it lists any), the challenge is derived again from the approval's
 * binding and the salt, and the approval must be for this node, this
 * action, component, version, target and hash, unexpired, unused, inside
 * the action window (or break-glass), and granted by enough distinct
 * owners. Returns the owners counted.
 */
export const verifyApproval = (
  record: ApprovalRecord,
  expect: ApprovalExpect,
  config: VerifyConfig,
  nonces: NonceSet,
  now: number,
  revoked?: NonceSet,
  /** When the caller first saw the approval: the cancel window also runs from then */
  firstSeen?: number
): { owners: { keyHash: string; label: string }[]; breakGlass: string | null } => {
  if (!record || typeof record !== "object" || typeof record.nonce !== "string" || !Array.isArray(record.grants)) throw new ApprovalError("NOT_APPROVED", "not an approval");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(record.nonce)) throw new ApprovalError("NOT_APPROVED", "the approval's nonce is not 8 to 64 characters of A-Z, a-z, 0-9, _ or -");
  if (record.node !== config.nodeId) throw new ApprovalError("MISMATCH", "the approval is for another node");
  if (record.action !== expect.action) throw new ApprovalError("MISMATCH", `the approval is for ${record.action}, not ${expect.action}`);
  const params = (record.params ?? {}) as Record<string, unknown>;
  if (record.target !== expect.target || record.version !== expect.version || params.component !== expect.component) {
    throw new ApprovalError("MISMATCH", "the approval names another component, version or target");
  }
  if ((params.integrity ?? null) !== expect.integrity || (record.sha256 ?? null) !== expect.sha256) throw new ApprovalError("MISMATCH", "the approval names another hash");
  const issued = Date.parse(record.issuedAt);
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > now + SKEW_MS || expires - issued > (expect.ttlMs ?? APPROVAL_TTL_MS)) throw new ApprovalError("NOT_APPROVED", "the approval's times are not valid");
  if (expires <= now) throw new ApprovalError("EXPIRED", `the approval expired at ${record.expiresAt}`);
  if (nonces.has(record.nonce)) throw new ApprovalError("REPLAY", "this approval was already used");
  if (revoked?.has(record.nonce)) throw new ApprovalError("REVOKED", "an owner cancelled this approval");
  if (record.state !== "approved") throw new ApprovalError("NOT_APPROVED", `the approval is ${String(record.state).slice(0, 20)}`);

  const store = new PasskeyStore(config.approvals.passkeys);
  store.reload();
  // Only credentials pinned in this root-owned config count, whatever roles or credentials the agent's copy lists
  const pins = config.approvals.approvers;
  const binding = bindingOf(record);
  const counted = new Map<string, string>();
  let lastGrant = 0;
  for (const g of record.grants) {
    const pin = pins.find((p) => p.keyHash === g?.keyHash && p.credentialId === g?.credentialId);
    const owner = pin && store.owners().find((o) => o.keyHash === pin.keyHash);
    const credential = owner?.credentials.find((c) => c.id === pin!.credentialId);
    if (!pin || !owner || !credential || counted.has(owner.keyHash)) continue;
    if (ActiveCrypto.keyHash(credential.publicPem) !== pin.publicKeyHash) continue;
    // The grant's time is signed with it and must fall inside the approval's signed life
    const at = Date.parse(String(g.at));
    if (!Number.isFinite(at) || at < issued - SKEW_MS || at > expires) continue;
    const challenge = approvalChallenge(binding, String(g.salt), String(g.at));
    if (challenge !== g.challenge) continue;
    try {
      // The counter was raised by the agent when it checked the same assertion; the nonce store stops a replay here
      verifyAssertion(
        { id: credential.id, type: "public-key", response: { ...g.assertion, userHandle: g.assertion?.userHandle ?? null } } as any,
        { challenge, rpId: config.approvals.rpId, origins: config.approvals.origins },
        { credentialId: credential.id, publicPem: credential.publicPem, alg: credential.alg, signCount: 0, userHandle: owner.userId }
      );
    } catch (e) {
      if (e instanceof WebAuthnError) continue;
      throw e;
    }
    counted.set(owner.keyHash, owner.label);
    lastGrant = Math.max(lastGrant, at);
  }
  const needed = Math.max(config.approvals.thresholds[expect.action] ?? 1, expect.needed ?? 1, Number(record.needed) || 1);
  let breakGlass: string | null = null;
  const refusal = windowRefusal(config.approvals.actionWindows, expect.action, new Date(now));
  if (refusal) {
    const glass = hostBreakGlass(config, now);
    if (glass) breakGlass = `host: ${glass}`;
    else if (record.breakGlass && counted.size >= 2) breakGlass = "two owners";
    else throw new ApprovalError("OUTSIDE_WINDOW", refusal.reason, refusal.next);
  }
  if (counted.size < Math.max(needed, breakGlass === "two owners" ? 2 : 1)) {
    throw new ApprovalError("THRESHOLD", `${counted.size} owner approvals verify here; ${needed} are required`);
  }
  // The cancel window, from the signed grant times and the signed cancelSeconds
  const needs = Math.max(needed, breakGlass === "two owners" ? 2 : 1);
  const least = expect.minCancelSeconds ?? 0;
  const cancelMs = needs > 1 || least > 0 ? Math.max(Number(record.cancelSeconds) || 0, config.approvals.cancelSeconds ?? 0, least) * 1000 : 0;
  const from = Math.max(lastGrant, Math.min(firstSeen ?? 0, now));
  if (now < from + cancelMs) throw new ApprovalError("CANCEL_WINDOW", `owners can cancel until ${new Date(from + cancelMs).toISOString()}`);
  return { owners: [...counted].map(([keyHash, label]) => ({ keyHash, label })), breakGlass };
};

/** The host's break-glass file next to the config, when it is valid now and this user cannot write it */
const hostBreakGlass = (config: VerifyConfig, now: number): string | undefined => {
  if (!config.configFile || !config.approvals.breakGlass) return undefined;
  const file = path.resolve(path.dirname(config.configFile), config.approvals.breakGlass);
  try {
    if (!fs.existsSync(file)) return undefined;
    try {
      fs.accessSync(file, fs.constants.W_OK);
      return undefined;
    } catch {
      // not writable by this user: honoured
    }
    const raw = JSON.parse(readPlainFile(file, 4096));
    const until = Date.parse(String(raw?.until));
    if (!Number.isFinite(until) || until <= now || until - now > BREAK_GLASS_MAX_MS) return undefined;
    return `${String(raw?.reason ?? "no reason given").slice(0, 200)} (until ${new Date(until).toISOString()})`;
  } catch {
    return undefined;
  }
};
