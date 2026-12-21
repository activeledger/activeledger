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

import { randomBytes } from "crypto";
import { readPlainFile } from "@activeledger/activeagent";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { Signer } from "./config";
import { validSigners } from "./catalog";
import { runCommand, tail } from "./run";

/**
 * Handler interface v0: one JSON request on a handler's stdin, one JSON
 * response on its stdout. The handler executable is an argument array
 * from the signed profile; the request is data only. Each phase has a
 * timeout (capped here) and an output cap; at either the handler's whole
 * process group is ended.
 */
export type HandlerPhase = "preflight" | "apply" | "health" | "rollback";

export const PHASE_CAPS_MS: Record<HandlerPhase, number> = { preflight: 120_000, apply: 600_000, health: 300_000, rollback: 600_000 };

export type HandlerCode =
  | "OK"
  | "SCHEMA_UNSUPPORTED"
  | "BAD_REQUEST"
  | "NOT_APPROVED"
  | "SIGNATURE"
  | "HASH_MISMATCH"
  | "OUTSIDE_SLOT"
  | "BUSY"
  | "PRECONDITION"
  | "APPLY_FAILED"
  | "HEALTH_FAILED"
  | "TIMEOUT"
  | "ROLLBACK_FAILED"
  | "INTERNAL";

const CODES = new Set<string>(["OK", "SCHEMA_UNSUPPORTED", "BAD_REQUEST", "NOT_APPROVED", "SIGNATURE", "HASH_MISMATCH", "OUTSIDE_SLOT", "BUSY", "PRECONDITION", "APPLY_FAILED", "HEALTH_FAILED", "TIMEOUT", "ROLLBACK_FAILED", "INTERNAL"]);

export interface HandlerRequest {
  schemaVersion: 0;
  requestId: string;
  phase: HandlerPhase;
  component: { id: string; kind: string };
  currentVersion: string | null;
  targetVersion: string;
  target: string;
  sha256: string | null;
  integrity: string | null;
  entry: unknown;
  approval: { id: string; action: string; component: string; version: string; target: string; sha256: string | null };
  nonce: string;
  slot: { start: string; end: string } | null;
  deadline: string;
  artifact: { path: string; size: number } | null;
  /** The backup the handler answered when it applied the release now being replaced (it holds the release before it) */
  backup: { sha256: string; id: string } | null;
}

export interface HandlerResponse {
  schemaVersion: 0;
  requestId: string;
  phase: HandlerPhase;
  ok: boolean;
  code: HandlerCode;
  result?: Record<string, unknown>;
  backup?: { sha256: string; id: string };
  output?: { sha256?: string; tail?: string[] };
}

export interface ProfileComponent {
  kind: "external";
  /** The handler executable and its fixed arguments */
  handler: string[];
  order: number;
  /** Seconds per phase; capped by PHASE_CAPS_MS */
  timeouts: Partial<Record<HandlerPhase, number>>;
  /** Hosts an approved link for this component may be fetched from */
  allowHosts: string[];
  maxBytes: number;
  /** Catalog signer ids (pinned in the updater's config) whose signatures a release of this component needs */
  signers: string[];
  /** How many of `signers` must have signed the catalog; 1 when not given */
  threshold: number;
}

export interface Profile {
  schemaVersion: 0;
  sequence: number;
  components: Record<string, ProfileComponent>;
  signatures: { signer: string; sig: string }[];
}

export const PROFILE_DOMAIN = "activeledger-profile-v0\n";

export const profilePayload = (p: Omit<Profile, "signatures"> & { signatures?: unknown }): Buffer => {
  const { signatures: _s, ...rest } = p;
  return Buffer.from(PROFILE_DOMAIN + ActiveCrypto.canonicalJson(rest), "utf8");
};

/** Reads and verifies the signed profile: schemaVersion 0, the threshold of pinned profile signers, well-formed components */
export const loadProfile = (file: string, signers: Signer[], threshold: number): Profile => {
  if (!Number.isInteger(threshold) || threshold < 1) throw new Error("the profile threshold must be a whole number from 1");
  const raw = JSON.parse(readPlainFile(file, 256 * 1024));
  if (!raw || raw.schemaVersion !== 0) throw new Error("the profile's schemaVersion must be 0");
  if (!Number.isSafeInteger(raw.sequence) || raw.sequence < 1) throw new Error("the profile's sequence must be a whole number from 1");
  if (!Array.isArray(raw.signatures)) throw new Error("the profile has no signatures");
  const ok = validSigners(profilePayload(raw), raw.signatures, signers);
  if (ok.length < threshold) throw new Error(`the profile has ${ok.length} valid signatures; ${threshold} are required`);
  if (!raw.components || typeof raw.components !== "object") throw new Error("the profile has no components");
  for (const [id, c] of Object.entries<any>(raw.components)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error(`component id ${id} is not valid`);
    if (c?.kind !== "external") throw new Error(`component ${id}: only kind external is run by the updater (compose-image is built against the same interface by the operator)`);
    if (!Array.isArray(c.handler) || !c.handler.length || !c.handler.every((a: unknown) => typeof a === "string" && a.length > 0) || !c.handler[0].startsWith("/")) {
      throw new Error(`component ${id}: handler must be an argument array starting with an absolute path`);
    }
    c.timeouts = c.timeouts ?? {};
    for (const [phase, sec] of Object.entries<any>(c.timeouts)) {
      const cap = PHASE_CAPS_MS[phase as HandlerPhase];
      if (!cap || !Number.isInteger(sec) || sec < 1 || sec * 1000 > cap) throw new Error(`component ${id}: timeouts.${phase} must be a whole number of seconds from 1 to ${cap ? cap / 1000 : "the phase cap"}`);
    }
    c.allowHosts = Array.isArray(c.allowHosts) ? c.allowHosts : [];
    c.maxBytes = Number.isSafeInteger(c.maxBytes) && c.maxBytes > 0 ? c.maxBytes : 256 * 1024 * 1024;
    c.signers = Array.isArray(c.signers) ? c.signers.filter((x: unknown) => typeof x === "string") : [];
    c.threshold = c.threshold === undefined ? 1 : c.threshold;
    if (!Number.isInteger(c.threshold) || c.threshold < 1) throw new Error(`component ${id}: threshold must be a whole number from 1`);
    c.order = Number(c.order) || 0;
  }
  return raw as Profile;
};

/** The one timeout of a phase: the profile's seconds, capped by PHASE_CAPS_MS; the request's deadline and the kill both use it */
export const handlerTimeoutMs = (phase: HandlerPhase, seconds?: number): number => {
  const cap = PHASE_CAPS_MS[phase];
  return Math.min(cap, Math.max(1, (seconds ?? cap / 1000) * 1000));
};

/** Runs one phase of a handler and returns its checked response; a failure to answer is a response with a code too */
export const runHandler = async (
  handler: string[],
  request: Omit<HandlerRequest, "schemaVersion" | "requestId">,
  opts: { timeoutSeconds?: number; maxOutputBytes: number }
): Promise<HandlerResponse> => {
  const requestId = randomBytes(12).toString("hex");
  const full: HandlerRequest = { schemaVersion: 0, requestId, ...request };
  const timeoutMs = handlerTimeoutMs(request.phase, opts.timeoutSeconds);
  const fail = (code: HandlerCode, why: string, lines: string[] = []): HandlerResponse => ({
    schemaVersion: 0,
    requestId,
    phase: request.phase,
    ok: false,
    code,
    result: { reason: why },
    output: { tail: lines },
  });
  const r = await runCommand(handler, { timeoutMs, maxOutputBytes: opts.maxOutputBytes, input: JSON.stringify(full) + "\n", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  const lines = tail(r.stderr);
  if (r.timedOut) return fail("TIMEOUT", `the handler ran past ${timeoutMs} ms`, lines);
  if (r.overflow) return fail("INTERNAL", `the handler's output passed ${opts.maxOutputBytes} bytes`, lines);
  const first = r.stdout.split("\n").find((l) => l.trim());
  let res: any;
  try {
    res = JSON.parse(first ?? "");
  } catch {
    return fail("INTERNAL", "the handler's answer is not JSON", lines);
  }
  if (!res || typeof res !== "object" || res.schemaVersion !== 0) return fail("SCHEMA_UNSUPPORTED", "the handler answered another schemaVersion", lines);
  if (res.requestId !== requestId || res.phase !== request.phase || typeof res.ok !== "boolean" || !CODES.has(res.code)) {
    return fail("INTERNAL", "the handler's answer does not match the request", lines);
  }
  if (res.ok !== (res.code === "OK")) return fail("INTERNAL", "the handler's ok and code disagree", lines);
  if (r.code !== 0 && res.ok) return fail("INTERNAL", `the handler said OK but exited with ${r.code}`, lines);
  // The backup is kept in the updater's state: only {sha256: 64 hex, id: up to 256 characters}
  if (res.backup !== undefined && !(res.backup && typeof res.backup === "object" && /^[0-9a-f]{64}$/.test(res.backup.sha256) && typeof res.backup.id === "string" && res.backup.id.length > 0 && res.backup.id.length <= 256)) {
    return fail("INTERNAL", "the handler's backup must be {sha256: 64 hex, id: up to 256 characters}", lines);
  }
  if (res.backup) res.backup = { sha256: res.backup.sha256, id: res.backup.id };
  return { ...res, output: { ...(res.output ?? {}), tail: Array.isArray(res.output?.tail) ? res.output.tail.slice(-50).map((l: unknown) => String(l).slice(0, 500)) : lines } };
};
