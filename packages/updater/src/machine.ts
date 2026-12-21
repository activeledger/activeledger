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
import * as os from "os";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import { createHash, createPublicKey, randomBytes, verify } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ApprovalRecord, AuditEntry, AuditLog, localTime, readPlainFile, windowRefusal } from "@activeledger/activeagent";
import { UpdaterConfig, PROCESS_UPDATER_ACCESS, UpdaterAccess, writableInChain } from "./config";
import { Catalog, CatalogEntry, CatalogError, StoredSequence, availableUpdate, compareVersions, entryRefusal, findEntry, verifyCatalog, entryHash } from "./catalog";
import { FetchError, TARBALL_TYPES, fetchJson, fetchVerified, tarballUrl } from "./fetch";
import { listTarball } from "./tarball";
import { Installed, Releases, installRelease, readPointer, releaseComplete, switchPointer } from "./install";
import { ApprovalError, verifyApproval } from "./approval";
import { HandlerPhase, Profile, loadProfile, runHandler, handlerTimeoutMs, profilePayload } from "./handler";
import { NonceStore, ensurePrivateDir, readJson, takeLock, writeJsonAtomic } from "./store";
import { runCommand, tail } from "./run";
import { ProcReader, checkStatusOwner } from "./owner";

/**
 * The update state machine. One run at a time:
 *
 *   approved -> window-check -> preflight -> stage -> apply -> health -> done
 *   a failure in apply or health -> rolling-back -> rolled-back (or halted)
 *
 * The state is written (fsynced) before each step, and every step is
 * written to the updater's own hash-chained log, which the agent mirrors.
 * After a restart a run that had not reached apply ends as interrupted
 * (nothing was changed); one in apply or health is checked again from the
 * health gate, and one rolling back rolls back again.
 */
export type Phase = "approved" | "window-check" | "preflight" | "stage" | "apply" | "health" | "done" | "rolling-back" | "rolled-back" | "halted" | "refused" | "cancelled" | "interrupted";
export type Outcome = "running" | "done" | "rolled-back" | "halted" | "refused" | "cancelled" | "interrupted";

export interface Step {
  phase: Phase | string;
  at: string;
  ok: boolean;
  detail: string;
}

export interface Run {
  id: string;
  action: "update" | "rollback";
  component: string;
  kind: "npm-package" | "external";
  approvalId: string;
  nonce: string;
  owners: { keyHash: string; label: string }[];
  breakGlass: string | null;
  from: Installed | null;
  to: { version: string; target: string; integrity: string | null; sha256: string | null; dir: string | null; maxBuild?: number; notes: string; entry: CatalogEntry | null; backup?: { sha256: string; id: string } };
  /** External components: the backup the handler answered at apply */
  handlerBackup?: { sha256: string; id: string };
  /** Set when the run entered apply: from then on a failure halts the host */
  reachedApply?: boolean;
  phase: Phase;
  outcome: Outcome;
  steps: Step[];
  startedAt: string;
  endedAt: string | null;
  error: { code: string; message: string } | null;
  /** The pointer was switched to the new release */
  switched: boolean;
  artifact: string | null;
  /** Size of the node's log when the node was started, so the health gate reads only what follows */
  logOffset: number;
  paused: string[];
  cancelRequested: boolean;
  attested: string | null;
}

interface State {
  run: Run | null;
  history: Run[];
}

export class UpdateError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409
  ) {
    super(message);
  }
}

class StepFailure extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
  }
}

const ATTEST_DOMAIN = "activeledger-attest-v0\n";
const HISTORY = 20;

export interface UpdaterOptions {
  now?: () => number;
  /** CA for the registry and catalog (tests and private mirrors) */
  ca?: string;
  /** How the status ownership check reads /proc (tests) */
  proc?: ProcReader;
  /** How the handler executables are checked for writability (tests) */
  access?: UpdaterAccess;
}

/** A line of the engine's JSON log (log.format "json"): ts (ISO), level, pid and msg, as ActiveLogger.jsonLine writes them */
export const engineLogLine = (j: any): boolean =>
  !!j &&
  typeof j === "object" &&
  typeof j.ts === "string" &&
  !Number.isNaN(Date.parse(j.ts)) &&
  ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"].includes(j.level) &&
  Number.isSafeInteger(j.pid) &&
  typeof j.msg === "string";

export class Updater {
  public readonly log: AuditLog;
  private nonces: NonceStore;
  private revoked: NonceStore;
  private seen?: NonceStore;
  /** First sight per nonce, kept by the same rules as used and revoked nonces */
  private seenStore(): NonceStore {
    return (this.seen = this.seen ?? new NonceStore(this.p("first-seen.json"), () => this.now()));
  }
  private releases: Releases;
  private state: State;
  private driving?: Promise<void>;
  private catalogCache?: { at: number; catalog?: Catalog; hash?: string; signers?: string[]; error?: { code: string; message: string } };

  constructor(
    private config: UpdaterConfig,
    private opts: UpdaterOptions = {}
  ) {
    ensurePrivateDir(config.stateDir);
    ensurePrivateDir(this.p("staging"));
    this.log = new AuditLog(this.p("update-log.jsonl"), { lockTimeoutMs: 2000 });
    this.nonces = new NonceStore(this.p("nonces.json"), () => this.now());
    this.revoked = new NonceStore(this.p("revoked.json"), () => this.now());
    this.releases = new Releases(config.stateDir, config.installRoot, config.backupsKeep);
    this.state = readJson<State>(this.p("state.json"), { run: null, history: [] });
  }

  private p(name: string): string {
    return path.join(this.config.stateDir, name);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private save(): void {
    writeJsonAtomic(this.p("state.json"), this.state);
  }

  private write(action: string, result: string, detail: string, run?: Run): AuditEntry {
    return this.log.append({
      owner: { label: "updater", keyHash: null },
      action,
      result,
      detail: detail.slice(0, 500),
      ...(run ? { approval: { runId: run.id, approvalId: run.approvalId, action: run.action, component: run.component, from: run.from?.version ?? null, to: run.to.version, owners: run.owners } } : {}),
    });
  }

  private step(run: Run, phase: Phase, ok: boolean, detail: string): void {
    run.phase = phase;
    run.steps.push({ phase, at: new Date(this.now()).toISOString(), ok, detail: detail.slice(0, 500) });
    this.save();
    this.write(`update.${phase}`, ok ? "ok" : "failed", detail, run);
  }

  // ---- catalog and profile

  private storedSequence(): StoredSequence | undefined {
    return readJson<StoredSequence | undefined>(this.p("catalog-sequence.json"), undefined);
  }

  /** Reads and verifies the catalog (cached for 30 s); a newer accepted sequence is stored */
  public async catalog(force = false): Promise<{ catalog?: Catalog; hash?: string; signers?: string[]; error?: { code: string; message: string } }> {
    if (!force && this.catalogCache && this.now() - this.catalogCache.at < 30_000) return this.catalogCache;
    let raw: unknown;
    try {
      raw = this.config.catalog.url
        ? await fetchJson(this.config.catalog.url, this.p("staging"), { maxBytes: 1024 * 1024, timeoutMs: 15_000, allowHosts: [], ca: this.opts.ca ?? this.ca() })
        : JSON.parse(readPlainFile(this.config.catalog.file, 1024 * 1024));
    } catch (e: any) {
      this.catalogCache = { at: this.now(), error: { code: e instanceof FetchError ? e.code : "READ", message: String(e?.message ?? e).slice(0, 300) } };
      return this.catalogCache;
    }
    try {
      const v = verifyCatalog(raw, { signers: this.config.catalog.signers, threshold: this.config.catalog.threshold, now: this.now(), stored: this.storedSequence() });
      const stored = this.storedSequence();
      if (!stored || v.catalog.sequence > stored.sequence) {
        writeJsonAtomic(this.p("catalog-sequence.json"), { sequence: v.catalog.sequence, hash: v.hash });
        this.write("catalog.accept", "ok", `sequence ${v.catalog.sequence}, signed by ${v.signers.join(", ")}`);
      }
      this.catalogCache = { at: this.now(), catalog: v.catalog, hash: v.hash, signers: v.signers };
      // Kept for revocations when the catalog later cannot be read
      if (!stored || v.catalog.sequence >= stored.sequence) writeJsonAtomic(this.p("last-catalog.json"), raw);
    } catch (e: any) {
      const code = e instanceof CatalogError ? e.code : "INTERNAL";
      if (this.catalogCache?.error?.code !== code) this.write("catalog.refuse", code, String(e?.message ?? e));
      this.catalogCache = { at: this.now(), error: { code, message: String(e?.message ?? e).slice(0, 300) } };
    }
    return this.catalogCache;
  }

  private ca(): string | undefined {
    return this.config.registryCa ? readPlainFile(this.config.registryCa, 1024 * 1024) : undefined;
  }

  private profile(): Profile | undefined {
    if (!this.config.profile.file) return undefined;
    const profile = loadProfile(this.config.profile.file, this.config.profile.signers, this.config.profile.threshold);
    // As with the catalog: a lower sequence is refused, the same sequence only with the same content
    const hash = createHash("sha256").update(profilePayload(profile)).digest("hex");
    const file = this.p("profile-sequence.json");
    const stored = readJson<StoredSequence | undefined>(file, undefined);
    if (stored && profile.sequence < stored.sequence) throw new Error(`the profile's sequence ${profile.sequence} is lower than ${stored.sequence}, already seen`);
    if (stored && profile.sequence === stored.sequence && hash !== stored.hash) throw new Error(`the profile's sequence ${profile.sequence} was seen with other content`);
    if (!stored || profile.sequence > stored.sequence) writeJsonAtomic(file, { sequence: profile.sequence, hash });
    // A handler the updater's user could change, or in a folder it could write, is refused
    for (const [id, comp] of Object.entries(profile.components)) {
      // Every absolute argument: the executable, a script it runs, files it reads
      for (const arg of comp.handler.filter((a) => a.startsWith("/"))) {
        const w = writableInChain(arg, this.opts.access ?? PROCESS_UPDATER_ACCESS);
        if (w) throw new Error(`component ${id}: the handler argument ${arg} or a folder above it (${w}) is writable by the updater's user or not owned by root`);
      }
    }
    return profile;
  }

  /** The components this updater manages: npm packages from its config, external ones from the signed profile */
  public components(): { id: string; kind: "npm-package" | "external" }[] {
    const npm = Object.keys(this.config.components).map((id) => ({ id, kind: "npm-package" as const }));
    let external: { id: string; kind: "external" }[] = [];
    try {
      external = Object.keys(this.profile()?.components ?? {}).map((id) => ({ id, kind: "external" as const }));
    } catch {
      // a profile that does not verify adds nothing
    }
    return [...npm, ...external];
  }

  /**
   * An external component's release needs the catalog signed by at least
   * the profile's threshold of that component's own signers. A component
   * that pins no signers is refused.
   */
  private externalSignerRefusal(component: string, catalogSigners: string[]): string | undefined {
    const comp = this.profile()?.components[component];
    if (!comp) return `${component} is not in the signed profile`;
    if (!comp.signers.length) return `the profile pins no signers for ${component}; its releases are refused`;
    const have = catalogSigners.filter((s) => comp.signers.includes(s)).length;
    if (have < comp.threshold) return `${component} needs ${comp.threshold} of its signers (${comp.signers.join(", ")}); the catalog has ${have}`;
    return undefined;
  }

  public installed(component: string): (Installed & { previous?: Installed }) | undefined {
    const pkg = this.config.components[component]?.package ?? component;
    return this.releases.current(component, pkg);
  }

  // ---- what the agent reads

  public async status(): Promise<any> {
    const c = await this.catalog();
    const build = (await this.nodeStatus().catch(() => undefined))?.node?.build;
    const components = this.components().map(({ id, kind }) => {
      const inst = this.installed(id);
      const avail = c.catalog
        ? availableUpdate(c.catalog, { component: id, target: this.config.target, installed: inst?.version, minVersion: this.config.catalog.minVersions[id], firstInstall: this.config.firstInstall.includes(id), now: this.now(), currentBuild: build })
        : { refused: [] };
      return {
        id,
        kind,
        installed: inst ? { version: inst.version, integrity: inst.integrity, installedAt: inst.installedAt } : null,
        previous: inst?.previous ? { version: inst.previous.version, rollback: this.rollbackRefusal(id, inst.previous, build, c.catalog) ?? "available" } : null,
        available: avail.entry ?? null,
        refused: avail.refused,
      };
    });
    return {
      nodeId: this.config.nodeId,
      target: this.config.target,
      build: build ?? null,
      catalog: c.catalog
        ? { ok: true, sequence: c.catalog.sequence, issuedAt: c.catalog.issuedAt, expiresAt: c.catalog.expiresAt, signers: c.signers, threshold: this.config.catalog.threshold, hash: c.hash }
        : { ok: false, error: c.error },
      components,
      run: this.state.run,
      history: this.state.history.slice(-5),
      backups: this.releases.backups().slice(-5),
    };
  }

  public logAfter(after: number, limit = 200): { entries: AuditEntry[]; chain: { ok: boolean; count: number } } {
    const r = this.log.read(after, limit);
    return { entries: r.entries, chain: { ok: r.chain.ok, count: r.chain.count } };
  }

  /**
   * Why "return to previous" is refused: the previous release is below the
   * pinned minimum, revoked in the last verified catalog, or cannot run at
   * the node's build.
   */
  private rollbackRefusal(component: string, previous: Installed, build: number | undefined, catalog: Catalog | undefined): string | undefined {
    // The last verified catalog, kept signed and verified again here (its expiry aside)
    let known: { revoked: Catalog["revoked"] } | undefined = catalog;
    if (!known) {
      try {
        const raw = readJson<any>(this.p("last-catalog.json"), undefined);
        if (raw) known = verifyCatalog(raw, { signers: this.config.catalog.signers, threshold: this.config.catalog.threshold, now: Date.parse(raw.issuedAt) }).catalog;
      } catch {
        known = undefined;
      }
    }
    if (!known) return "no verified catalog has been seen, so the previous release cannot be checked against revocations";
    if (known.revoked.some((r) => r.component === component && r.version === previous.version)) return `the previous release ${previous.version} is revoked in the signed catalog`;
    const min = this.config.catalog.minVersions[component];
    if (min && compareVersions(previous.version, min) < 0) return `the previous release ${previous.version} is below the pinned minimum ${min}`;
    if (!this.config.refuseIfBuildIncompatible) return undefined;
    if (build === undefined) return "the node's build cannot be read, so the previous release cannot be checked against it";
    if (previous.maxBuild !== undefined && previous.maxBuild < build) return `the previous release runs up to build ${previous.maxBuild}; the node runs ${build}`;
    return undefined;
  }

  /**
   * What an owner approves: the exact component, version, target and hash.
   * `update` takes the newest entry the catalog allows; `rollback` the
   * release recorded as previous.
   */
  public async propose(component: string, action: "update" | "rollback"): Promise<any> {
    if (action === "rollback") {
      const inst = this.installed(component);
      if (!inst?.previous) throw new UpdateError("NO_PREVIOUS", "there is no previous release recorded for this component");
      const build = (await this.nodeStatus().catch(() => undefined))?.node?.build;
      const refusal = this.rollbackRefusal(component, inst.previous, build, (await this.catalog().catch(() => undefined))?.catalog);
      if (refusal) throw new UpdateError("BUILD", refusal);
      return { action, component, version: inst.previous.version, target: this.config.target, integrity: inst.previous.integrity, sha256: null, from: inst.version, notes: "Return to the release that ran before this one." };
    }
    const c = await this.catalog(true);
    if (!c.catalog) throw new UpdateError(c.error?.code ?? "CATALOG", `the catalog is not usable: ${c.error?.message ?? "unknown"}`);
    const kind = this.components().find((x) => x.id === component)?.kind;
    if (!kind) throw new UpdateError("UNKNOWN", `${component} is not a component this updater manages`, 404);
    const inst = this.installed(component);
    const build = (await this.nodeStatus().catch(() => undefined))?.node?.build;
    const avail = availableUpdate(c.catalog, { component, target: this.config.target, installed: inst?.version, minVersion: this.config.catalog.minVersions[component], firstInstall: this.config.firstInstall.includes(component), now: this.now(), currentBuild: build });
    if (!avail.entry) throw new UpdateError("NONE", "no newer release is available for this node", 404);
    const e = avail.entry;
    const signerRefusal = kind === "external" ? this.externalSignerRefusal(component, c.signers ?? []) : undefined;
    if (signerRefusal) throw new UpdateError("SIGNERS", signerRefusal);
    return {
      action,
      component,
      version: e.version,
      target: e.target,
      integrity: e.integrity ?? null,
      sha256: e.sha256 ?? null,
      from: inst?.version ?? null,
      notes: e.notes,
      verification: { signature: `${c.signers!.length} of ${this.config.catalog.threshold} required signers`, sequence: c.catalog.sequence, expiresAt: c.catalog.expiresAt, catalogHash: c.hash },
    };
  }

  // ---- starting a run

  /** Verifies the approval itself and starts the run; returns its id. One run at a time */
  public async start(approval: ApprovalRecord): Promise<{ runId: string }> {
    if (this.state.run && this.state.run.outcome === "running") throw new UpdateError("BUSY", "another update is running", 409);
    const halted = readJson<any>(this.p("halted.json"), null);
    if (halted) throw new UpdateError("HALTED", `run ${halted.runId} halted (${halted.code}); check the node, then run activeupdate clear-halt on the host`, 409);
    const action = approval?.action === "rollback" ? "rollback" : "update";
    const component = String((approval?.params as any)?.component ?? "");
    const kind = this.components().find((x) => x.id === component)?.kind;
    if (!kind) throw new UpdateError("UNKNOWN", `${component || "no component"} is not managed here`, 404);
    const inst = this.installed(component);
    let to: Run["to"];
    if (action === "rollback") {
      if (!inst?.previous) throw new UpdateError("NO_PREVIOUS", "there is no previous release recorded");
      const build = (await this.nodeStatus().catch(() => undefined))?.node?.build;
      const refusal = this.rollbackRefusal(component, inst.previous, build, (await this.catalog().catch(() => undefined))?.catalog);
      if (refusal) throw new UpdateError("BUILD", refusal);
      to = { version: inst.previous.version, target: this.config.target, integrity: inst.previous.integrity, sha256: null, dir: inst.previous.dir || null, maxBuild: inst.previous.maxBuild, notes: "return to previous", entry: null, ...(inst.backup ? { backup: inst.backup } : {}) };
    } else {
      const c = await this.catalog(true);
      if (!c.catalog) throw new UpdateError(c.error?.code ?? "CATALOG", `the catalog is not usable: ${c.error?.message ?? "unknown"}`);
      const params = (approval.params ?? {}) as any;
      const entry = findEntry(c.catalog, { component, version: String(approval.version), target: approval.target, integrity: params.integrity ?? null, sha256: approval.sha256 ?? null });
      if (!entry) throw new UpdateError("NOT_IN_CATALOG", "the approved component, version, target and hash are not an entry of the signed catalog");
      // A deep link's checksum, bound into the approval, must name this entry
      if (params.linkSha256 !== undefined && params.linkSha256 !== entryHash(entry)) throw new UpdateError("URL_CHECKSUM", "the link's sha256 is not the signed entry's hash");
      const signerRefusal = kind === "external" ? this.externalSignerRefusal(component, c.signers ?? []) : undefined;
      if (signerRefusal) throw new UpdateError("SIGNERS", signerRefusal);
      const build = (await this.nodeStatus().catch(() => undefined))?.node?.build;
      const refusal = entryRefusal(c.catalog, entry, { component, target: this.config.target, installed: inst?.version, minVersion: this.config.catalog.minVersions[component], firstInstall: this.config.firstInstall.includes(component), now: this.now(), currentBuild: build });
      if (refusal) throw new UpdateError(refusal.code, refusal.reason);
      to = { version: entry.version, target: entry.target, integrity: entry.integrity ?? null, sha256: entry.sha256 ?? null, dir: null, maxBuild: entry.maxBuild, notes: entry.notes, entry };
    }
    const slotWindow = this.slotWindowRefusal(action);
    if (slotWindow) {
      this.write("update.refuse", "OUTSIDE_WINDOW", slotWindow);
      throw new UpdateError("OUTSIDE_WINDOW", slotWindow);
    }
    // A wall clock below a time these stores have already seen could make a pruned nonce's approval valid again
    const clock = this.nonces.clockRefusal() ?? this.revoked.clockRefusal() ?? this.seenStore().clockRefusal();
    if (clock) {
      this.write("update.refuse", "CLOCK", clock);
      throw new UpdateError("CLOCK", clock);
    }
    let verified: ReturnType<typeof verifyApproval>;
    try {
      verified = verifyApproval(approval, { action, component, version: to.version, target: to.target, integrity: to.integrity, sha256: to.sha256 }, this.config, this.nonces, this.now(), this.revoked, this.firstSeen(approval?.nonce));
    } catch (e: any) {
      this.write("update.refuse", e instanceof ApprovalError ? e.code : "INTERNAL", `${approval?.id ?? "?"}: ${e?.message ?? e}`);
      throw e;
    }
    if (!takeLock(this.p("run.lock"))) throw new UpdateError("BUSY", "another update holds the run lock", 409);
    // Used from here on, whatever happens next
    try {
      this.nonces.add(approval.nonce, Date.parse(String(approval.expiresAt)));
    } catch (e: any) {
      fs.rmSync(this.p("run.lock"), { force: true });
      throw new UpdateError("FULL", String(e?.message ?? e), 503);
    }
    const run: Run = {
      id: `run_${randomBytes(9).toString("base64url")}`,
      action,
      component,
      kind,
      approvalId: approval.id,
      nonce: approval.nonce,
      owners: verified.owners,
      breakGlass: verified.breakGlass,
      from: inst ? { version: inst.version, dir: inst.dir, integrity: inst.integrity, maxBuild: inst.maxBuild, installedAt: inst.installedAt } : null,
      to,
      phase: "approved",
      outcome: "running",
      steps: [],
      startedAt: new Date(this.now()).toISOString(),
      endedAt: null,
      error: null,
      switched: false,
      artifact: null,
      logOffset: 0,
      paused: [],
      cancelRequested: false,
      attested: null,
    };
    this.state.run = run;
    this.step(run, "approved", true, `approved by ${verified.owners.map((o) => o.label).join(", ")}${verified.breakGlass ? `; break-glass: ${verified.breakGlass}` : ""}`);
    this.driving = this.drive(run);
    return { runId: run.id };
  }

  /** Resolves when the current run ends (tests and shutdown) */
  public settled(): Promise<void> {
    return this.driving ?? Promise.resolve();
  }

  /** Cancels a run before it reaches apply */
  public cancel(runId: string): Run {
    const run = this.state.run;
    if (!run || run.id !== runId || run.outcome !== "running") throw new UpdateError("NOT_RUNNING", "no running update has this id", 404);
    if (["apply", "health", "rolling-back"].includes(run.phase)) throw new UpdateError("TOO_LATE", "the update has reached apply; it finishes or rolls back on its own");
    run.cancelRequested = true;
    this.save();
    return run;
  }

  /** An operator attestation for the running update: an Ed25519 signature over the run's binding */
  public attest(body: { runId?: string; signer?: string; sig?: string }): void {
    const run = this.state.run;
    const att = this.config.health.attestation;
    if (!att) throw new UpdateError("NOT_CONFIGURED", "operator attestation is not configured", 404);
    if (!run || run.id !== body.runId || run.outcome !== "running") throw new UpdateError("NOT_RUNNING", "no running update has this id", 404);
    const signer = att.signers.find((s) => s.id === body.signer);
    const ok = !!signer && typeof body.sig === "string" && verify(null, attestPayload(run, this.config.nodeId), createPublicKey(signer.publicPem), Buffer.from(body.sig, "base64"));
    if (!ok) {
      this.write("update.attest", "refused", `signer ${String(body.signer).slice(0, 40)}`, run);
      throw new UpdateError("SIGNATURE", "the attestation does not verify", 401);
    }
    run.attested = signer!.id;
    this.save();
    this.write("update.attest", "ok", `signer ${signer!.id}`, run);
  }

  /**
   * An owner cancelled an approval: its nonce is refused from now on. A
   * revocation can only refuse, so it needs no signature; the agent's audit
   * entry names the owner.
   */
  public revoke(approvalId: string, nonce: string): { used: boolean; runId: string | null; runCancelled: boolean } {
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) throw new UpdateError("BAD_REQUEST", "nonce is required", 400);
    try {
      this.revoked.add(nonce);
    } catch (e: any) {
      throw new UpdateError("FULL", String(e?.message ?? e), 503);
    }
    // A run already started on this approval is cancelled when it has not reached apply
    const used = this.nonces.has(nonce);
    const run = this.state.run;
    let runId: string | null = null;
    let runCancelled = false;
    if (run && run.nonce === nonce && run.outcome === "running") {
      runId = run.id;
      if (!["apply", "health", "rolling-back"].includes(run.phase)) {
        run.cancelRequested = true;
        runCancelled = true;
        this.save();
      }
    }
    this.write("approval.revoke", "ok", `approval ${String(approvalId).slice(0, 40)}${used ? `, already used${runId ? ` by run ${runId}${runCancelled ? ", cancelled" : ", past apply"}` : ""}` : ""}`);
    return { used, runId, runCancelled };
  }

  /**
   * When this updater first saw an approval's nonce, recorded on first sight
   * (the agent reports each update or rollback approval when it completes,
   * and every start attempt counts). Kept by the same rules as used and revoked nonces.
   */
  public firstSeen(nonce: unknown): number | undefined {
    if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return undefined;
    const seen = this.seenStore();
    const at = seen.get(nonce);
    if (at !== undefined) return at;
    try {
      seen.add(nonce, undefined, this.now());
    } catch (e: any) {
      throw new UpdateError("FULL", String(e?.message ?? e), 503);
    }
    return seen.get(nonce);
  }

  /** A build raise is never part of an update */
  public buildRaise(): never {
    this.write("build.raise", "refused", "a build raise is its own approved action, performed by the node's own mechanism; the updater does not change build");
    throw new UpdateError("NOT_HERE", "a build raise is its own approved action, performed by the node's own mechanism; the updater does not change build", 400);
  }

  // ---- the run

  private async drive(run: Run): Promise<void> {
    try {
      await this.phases(run);
    } catch (e: any) {
      // Anything not caught by a phase: end the run without changing more
      // Before apply nothing was changed: the run is refused; from apply on the host state is unknown
      if (run.outcome === "running") this.end(run, run.reachedApply ? "halted" : "refused", { code: "INTERNAL", message: String(e?.message ?? e) });
    }
  }

  private checkCancel(run: Run): void {
    if (run.cancelRequested) throw new StepFailure("CANCELLED", "cancelled by an owner");
  }

  private async phases(run: Run): Promise<void> {
    try {
      this.checkCancel(run);
      const slot = this.slotRefusal();
      if (slot) throw new StepFailure("OUTSIDE_SLOT", slot);
      this.step(run, "window-check", true, this.config.roll ? "inside this node's roll slot" : "no roll slots configured");

      this.checkCancel(run);
      await this.preflight(run);
      this.checkCancel(run);
      await this.stage(run);
      this.checkCancel(run);
    } catch (e: any) {
      const code = e instanceof StepFailure ? e.code : e instanceof FetchError ? e.code : "INTERNAL";
      this.step(run, run.phase, false, `${code}: ${e?.message ?? e}`);
      return this.end(run, code === "CANCELLED" ? "cancelled" : "refused", { code, message: String(e?.message ?? e) });
    }
    try {
      await this.apply(run);
      await this.health(run);
    } catch (e: any) {
      const code = e instanceof StepFailure ? e.code : "INTERNAL";
      this.step(run, run.phase, false, `${code}: ${e?.message ?? e}`);
      run.error = { code, message: String(e?.message ?? e).slice(0, 500) };
      return this.rollback(run);
    }
    await this.finish(run);
  }

  /** Inside this node's roll slot today, in the roll's timezone; undefined when no roll is configured */
  /** This node's roll slot that contains now, or the next one; null when no roll is configured */
  public slot(): { start: string; end: string } | null {
    const roll = this.config.roll;
    if (!roll) return null;
    const index = roll.order.indexOf(this.config.nodeId);
    const [h, m] = roll.start.split(":").map(Number);
    const start = h * 60 + m + index * roll.slotMinutes;
    const now = this.now();
    const minute = localTime(roll.timezone || "UTC", new Date(now)).minute;
    const since = ((minute - start) % 1440 + 1440) % 1440;
    const startMs = Math.floor(now / 60_000) * 60_000 - (since < roll.slotMinutes ? since : since - 1440) * 60_000;
    return { start: new Date(startMs).toISOString(), end: new Date(startMs + roll.slotMinutes * 60_000).toISOString() };
  }

  /** Why the slot cannot be used for this action: no minute of it is inside the action windows */
  private slotWindowRefusal(action: string): string | undefined {
    const slot = this.slot();
    if (!slot || !this.config.approvals.actionWindows) return undefined;
    for (let t = Date.parse(slot.start); t < Date.parse(slot.end); t += 60_000) {
      if (!windowRefusal(this.config.approvals.actionWindows, action, new Date(t))) return undefined;
    }
    return `this node's roll slot (${slot.start} to ${slot.end}) falls outside every ${action} action window`;
  }

  private slotRefusal(): string | undefined {
    const roll = this.config.roll;
    if (!roll) return undefined;
    const index = roll.order.indexOf(this.config.nodeId);
    const [h, m] = roll.start.split(":").map(Number);
    const start = h * 60 + m + index * roll.slotMinutes;
    const minute = localTime(roll.timezone || "UTC", new Date(this.now())).minute;
    const dayMinute = ((minute - start) % 1440 + 1440) % 1440;
    if (dayMinute < roll.slotMinutes) return undefined;
    const hh = String(Math.floor((start % 1440) / 60)).padStart(2, "0");
    const mm = String(start % 60).padStart(2, "0");
    return `outside this node's roll slot (${hh}:${mm} for ${roll.slotMinutes} minutes, ${roll.timezone || "UTC"})`;
  }

  private async preflight(run: Run): Promise<void> {
    run.phase = "preflight";
    const checks: string[] = [];
    const st = fs.statfsSync(this.config.installRoot);
    const free = Number(st.bavail) * Number(st.bsize);
    if (free < this.config.preflight.minFreeBytes) throw new StepFailure("PRECONDITION", `${free} bytes free in the install folder; ${this.config.preflight.minFreeBytes} needed`);
    // Memory the host can give (cgroup-aware where node offers it)
    const mem = typeof (process as any).availableMemory === "function" ? Number((process as any).availableMemory()) : os.freemem();
    if (mem < (this.config.preflight.minFreeMemBytes ?? 0)) throw new StepFailure("PRECONDITION", `${mem} bytes of memory free; ${this.config.preflight.minFreeMemBytes} needed`);
    checks.push("disk space");
    // A first install has no running node to check
    if (run.kind === "npm-package" && run.component === "engine" && run.from) {
      const s = await this.nodeStatus().catch((e) => {
        throw new StepFailure("PRECONDITION", `the node status cannot be read: ${e.message}`);
      });
      if (run.from && s?.node?.version && s.node.version !== run.from.version) {
        throw new StepFailure("PRECONDITION", `the node reports ${s.node.version}; the installed release is ${run.from.version}`);
      }
      checks.push("node healthy");
    }
    if (this.config.health.storeAgreement) {
      await this.storeAgreement(1);
      checks.push("store agreement");
    }
    if (run.kind === "external") {
      const r = await this.handlerPhase(run, "preflight");
      if (!r.ok) throw new StepFailure("PRECONDITION", `handler preflight: ${r.code} ${JSON.stringify(r.result ?? {}).slice(0, 200)}`);
      checks.push("handler preflight");
    }
    checks.push("no other run (lock held)");
    this.step(run, "preflight", true, checks.join(", "));
  }

  private async stage(run: Run): Promise<void> {
    run.phase = "stage";
    if (run.action === "rollback") {
      if (run.kind === "external") {
        // There is no folder: the handler returns to the previous release in its own apply, given action rollback and the backup
        this.step(run, "stage", true, `the handler returns to ${run.to.version}${run.to.backup ? ` (backup ${run.to.backup.id})` : ""}`);
        return;
      }
      if (!run.to.dir || !releaseComplete(run.to.dir)) throw new StepFailure("PRECONDITION", "the previous release folder is not complete");
      this.step(run, "stage", true, `previous release ${run.to.version} is in place`);
      return;
    }
    const staging = this.p("staging");
    if (run.kind === "external") {
      const comp = this.profile()?.components[run.component];
      if (run.to.entry?.url && comp) {
        const got = await fetchVerified(run.to.entry.url, staging, {
          maxBytes: comp.maxBytes,
          timeoutMs: this.config.downloadTimeoutMs,
          allowHosts: comp.allowHosts,
          contentTypes: TARBALL_TYPES,
          ca: this.opts.ca ?? this.ca(),
          sha256: run.to.sha256!,
        });
        run.artifact = got.file;
      }
      this.step(run, "stage", true, run.artifact ? "artifact fetched, sha256 matches the approval" : "no artifact");
      return;
    }
    const pkg = this.config.components[run.component].package;
    const url = tarballUrl(this.config.registry, pkg, run.to.version);
    const got = await fetchVerified(url, staging, {
      maxBytes: this.config.maxDownloadBytes,
      timeoutMs: this.config.downloadTimeoutMs,
      allowHosts: this.config.allowHosts,
      contentTypes: TARBALL_TYPES,
      ca: this.opts.ca ?? this.ca(),
      integrity: run.to.integrity!,
    });
    run.artifact = got.file;
    this.save();
    try {
      const members = listTarball(got.file);
      const installed = await installRelease({
        npm: this.config.npm,
        installRoot: this.config.installRoot,
        component: run.component,
        packageName: pkg,
        version: run.to.version,
        integrity: run.to.integrity!,
        shrinkwrap: String(run.to.entry?.shrinkwrap ?? ""),
        registry: this.config.registry,
        npmrc: this.config.npmrc,
        registryExtraHosts: this.config.registryExtraHosts,
        tarball: got.file,
        timeoutMs: 10 * 60_000,
      });
      run.to.dir = installed.dir;
      this.step(run, "stage", true, `fetched ${got.size} bytes, integrity matches, ${members.length} members checked, installed ${installed.already ? "(already present) " : ""}in ${path.basename(installed.dir)}`);
    } catch (e: any) {
      throw new StepFailure(e?.constructor?.name === "TarballError" ? "TARBALL" : "INSTALL", `${e.message}${e.output ? `: ${e.output.slice(-3).join(" | ")}` : ""}`);
    } finally {
      fs.rmSync(got.file, { force: true });
      run.artifact = null;
    }
  }

  private async command(argv: string[], what: string): Promise<void> {
    const r = await runCommand(argv, { timeoutMs: this.config.node.commandTimeoutMs, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    if (r.code !== 0) throw new StepFailure("COMMAND", `${what} ended with ${r.timedOut ? "a timeout" : `code ${r.code}`}: ${tail(r.stderr || r.stdout, 3).join(" | ")}`);
  }

  /** The agent's own unit, from the root-owned config: restart, or stop then start */
  private async restartAgent(): Promise<void> {
    const a = this.config.agent;
    if (a.restart.length) return this.command(a.restart, "agent restart");
    await this.command(a.stop, "agent stop");
    await this.command(a.start, "agent start");
  }

  private logSize(): number {
    try {
      return this.config.node.log ? fs.statSync(this.config.node.log).size : 0;
    } catch {
      return 0;
    }
  }

  private async apply(run: Run): Promise<void> {
    // Staging can take long: the slot is checked again before anything changes
    const late = this.slotRefusal();
    if (late) throw new StepFailure("OUTSIDE_SLOT", late);
    run.phase = "apply";
    run.reachedApply = true;
    this.save();
    const backup = this.releases.backup(run.component, run.from ?? undefined, run.action, run.approvalId);
    this.write("update.backup", "ok", `${backup.version ?? "none"} recorded (${backup.sha256.slice(0, 16)})`, run);
    if (run.kind === "external") {
      const r = await this.handlerPhase(run, "apply");
      if (!r.ok) throw new StepFailure(r.code === "TIMEOUT" ? "TIMEOUT" : "APPLY_FAILED", `handler apply: ${r.code}`);
      if (r.backup) {
        run.handlerBackup = r.backup;
        this.save();
      }
      this.step(run, "apply", true, "handler applied");
      return;
    }
    for (const p of this.config.pauseComponents) {
      // Recorded before the stop, so a restart in between starts it again
      run.paused.push(p.id);
      this.save();
      await this.command(p.stop, `pause ${p.id}`);
    }
    const isEngine = run.component === "engine";
    if (isEngine) await this.command(this.config.node.stop, "node stop");
    switchPointer(this.config.installRoot, run.component, run.to.dir!);
    run.switched = true;
    run.logOffset = this.logSize();
    this.save();
    if (isEngine) await this.command(this.config.node.start, "node start");
    if (run.component === "agent") await this.restartAgent();
    this.step(run, "apply", true, `current/${run.component} now points at ${path.basename(run.to.dir!)}${isEngine ? "; node restarted" : run.component === "agent" ? "; agent restarted" : ""}`);
  }

  private async health(run: Run): Promise<void> {
    run.phase = "health";
    this.save();
    if (run.kind === "external") {
      const r = await this.handlerPhase(run, "health");
      if (!r.ok) throw new StepFailure(r.code === "TIMEOUT" ? "TIMEOUT" : "HEALTH_FAILED", `handler health: ${r.code}`);
      this.step(run, "health", true, "handler health passed");
      return;
    }
    const h = this.config.health;
    if (run.component !== "engine" && run.component !== "agent") {
      this.step(run, "health", true, "pointer switched");
      return;
    }
    if (run.component === "agent") {
      // The agent is restarted by its own unit; its /o/hello must answer with the new version
      const deadline = this.now() + h.timeoutSeconds * 1000;
      let seen = "no answer";
      for (;;) {
        const hello = await getJson(this.config.agentHello, 5000).catch(() => undefined);
        if (hello?.version === run.to.version) break;
        if (hello) seen = `version ${String(hello.version ?? "none").slice(0, 40)}`;
        if (this.now() >= deadline) throw new StepFailure("HEALTH_FAILED", `the agent's /o/hello gave ${seen}, not ${run.to.version}`);
        await sleep(h.pollMs);
      }
      this.step(run, "health", true, `the agent answers with ${run.to.version}`);
      return;
    }
    const deadline = this.now() + h.timeoutSeconds * 1000;
    let s: any;
    const ownerCheck = h.ownerCheck !== false;
    let ownerNote = "";
    for (;;) {
      // The status counts only when the node owns the listening socket before and after the read, the same socket both times
      const before = ownerCheck ? checkStatusOwner(this.config.node.status, this.config.node.pidFile, this.opts.proc) : undefined;
      s = before && !before.ok ? undefined : await this.nodeStatus().catch(() => undefined);
      const after = s && ownerCheck ? checkStatusOwner(this.config.node.status, this.config.node.pidFile, this.opts.proc) : undefined;
      if (before && !before.ok) ownerNote = before.reason;
      else if (after && !after.ok) ownerNote = after.reason;
      else if (before?.ok && after?.ok && before.inode !== after.inode) ownerNote = "the node's listening socket changed during the status read";
      else ownerNote = "";
      if (ownerNote) s = undefined;
      if (s?.node?.version === run.to.version) break;
      if (ownerNote && this.now() >= deadline) throw new StepFailure("HEALTH_FAILED", ownerNote);
      if (this.now() >= deadline) throw new StepFailure("HEALTH_FAILED", s ? `the node reports ${s?.node?.version ?? "no version"}, not ${run.to.version}` : "the node status cannot be read");
      await sleep(h.pollMs);
    }
    const checks = [`node reports ${run.to.version}`, ownerCheck ? "served by the node's own process" : "ownership check off (health.ownerCheck: false)"];
    const counters = s?.transactions?.sinceStart;
    if (!counters) throw new StepFailure("HEALTH_FAILED", "the node's status has no transactions.sinceStart counters");
    {
      const n = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
      if (!n(counters.committed) || !n(counters.failed)) throw new StepFailure("HEALTH_FAILED", "the node's transaction counters are not whole numbers");
      if (counters.failed > h.maxFailed) throw new StepFailure("HEALTH_FAILED", `${counters.failed} failed transactions since start; at most ${h.maxFailed}`);
      checks.push("counters sane");
    }
    // The log stays clean of the listed error codes for cleanLogSeconds
    const clean = this.now() + h.cleanLogSeconds * 1000;
    for (;;) {
      const bad = this.logErrorCodes(run.logOffset);
      if (bad) throw new StepFailure("HEALTH_FAILED", `the node logged error code ${bad}`);
      if (this.now() >= clean) break;
      await sleep(Math.min(h.pollMs, Math.max(10, clean - this.now())));
    }
    checks.push(`log clean for ${h.cleanLogSeconds} s`);
    // A committed transaction since the start (an operator's test transaction on a quiet network), when required
    if (h.requireCommitted) {
      const after = await this.nodeStatus().catch(() => undefined);
      const committed = after?.transactions?.sinceStart?.committed;
      if (!Number.isSafeInteger(committed) || committed < 1) throw new StepFailure("HEALTH_FAILED", "no transaction has committed since the start (health.requireCommitted)");
      checks.push(`${committed} committed since start`);
    }
    if (h.storeAgreement) {
      await this.storeAgreement(h.storeAgreement.reads);
      checks.push(`store agreement (${h.storeAgreement.reads} reads)`);
    }
    if (h.attestation) {
      const until = this.now() + h.attestation.timeoutSeconds * 1000;
      while (!run.attested) {
        if (this.now() >= until) throw new StepFailure("HEALTH_FAILED", "no operator attestation arrived in time");
        await sleep(h.pollMs);
      }
      checks.push(`attested by ${run.attested}`);
    }
    this.step(run, "health", true, checks.join(", "));
  }

  /** The first listed error code in the node's log after `offset`, read as the `code` field of the engine's JSON lines */
  private logErrorCodes(offset: number): string | undefined {
    const codes = new Set(this.config.health.logFailCodes);
    if (!codes.size || !this.config.node.log || this.config.node.logFormat !== "json") return undefined;
    let text: string;
    try {
      const fd = fs.openSync(this.config.node.log, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const from = size < offset ? 0 : offset;
        const len = Math.min(size - from, 4 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, from);
        text = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return undefined;
    }
    for (const line of text.split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const j = JSON.parse(line);
        // Only the engine's own JSON lines (log.format "json": ts, level, pid, msg), never one marked as a contract's
        if (!engineLogLine(j) || j.vm === true) continue;
        if (typeof j.code === "string" && codes.has(j.code)) return j.code;
      } catch {
        // not a JSON line
      }
    }
    return undefined;
  }

  /** Every configured stream has the same _rev at every URL, `reads` times, intervalSeconds apart */
  private async storeAgreement(reads: number): Promise<void> {
    const a = this.config.health.storeAgreement!;
    for (let i = 0; i < reads; i++) {
      if (i) await sleep(a.intervalSeconds * 1000);
      for (const stream of a.streams) {
        const revs = await Promise.all(
          a.urls.map((u) =>
            getJson(u.replace("{stream}", encodeURIComponent(stream)), 5000, this.opts.ca)
              .then((j: any) => j?._rev ?? j?.stream?._rev ?? (Array.isArray(j?.streams) ? j.streams[0]?._rev : undefined))
              .catch(() => undefined)
          )
        );
        if (revs.some((r) => typeof r !== "string") || new Set(revs).size !== 1) throw new StepFailure("STORE_AGREEMENT", `stream ${stream} does not agree across nodes (read ${i + 1})`);
      }
    }
  }

  public nodeStatus(): Promise<any> {
    return getJson(this.config.node.status, 5000);
  }

  private async handlerPhase(run: Run, phase: HandlerPhase) {
    const comp = this.profile()?.components[run.component];
    if (!comp) throw new StepFailure("PRECONDITION", `${run.component} is not in the signed profile`);
    const r = await runHandler(
      comp.handler,
      {
        phase,
        component: { id: run.component, kind: "external" },
        currentVersion: run.from?.version ?? null,
        targetVersion: run.to.version,
        target: run.to.target,
        sha256: run.to.sha256,
        integrity: run.to.integrity,
        entry: run.to.entry,
        approval: { id: run.approvalId, action: run.action, component: run.component, version: run.to.version, target: run.to.target, sha256: run.to.sha256 },
        nonce: run.nonce,
        slot: this.slot(),
        deadline: new Date(this.now() + handlerTimeoutMs(phase, comp.timeouts[phase])).toISOString(),
        artifact: run.artifact ? { path: run.artifact, size: fs.statSync(run.artifact).size } : null,
        // Apply of a return to previous gets the previous release's backup; a rollback inside a run gets the one its apply answered
        backup: (phase === "rollback" ? run.handlerBackup : run.action === "rollback" ? run.to.backup : null) ?? null,
      },
      { timeoutSeconds: comp.timeouts[phase], maxOutputBytes: this.config.handler.maxOutputBytes }
    );
    this.write(`handler.${phase}`, r.code, `${run.component}: ${(r.output?.tail ?? []).slice(-3).join(" | ")}`, run);
    return r;
  }

  private async rollback(run: Run): Promise<void> {
    run.phase = "rolling-back";
    this.step(run, "rolling-back", true, `rolling back after ${run.error?.code ?? "a failure"}`);
    try {
      if (run.kind === "npm-package" && !run.from && run.switched) {
        // A first install has nothing to go back to: the node is stopped, never started on the failed release
        if (run.component === "engine") await this.command(this.config.node.stop, "node stop").catch(() => undefined);
        await this.resumePaused(run).catch(() => undefined);
        const why = `there is no previous release; the failed release ${run.to.version} is not run (${run.error?.code ?? "failure"})`;
        this.step(run, "halted", false, `${why}; the node is stopped`);
        this.end(run, "halted", { code: "NO_PREVIOUS", message: why });
        return;
      }
      if (run.kind === "external") {
        const r = await this.handlerPhase(run, "rollback");
        if (!r.ok) throw new StepFailure("ROLLBACK_FAILED", `handler rollback: ${r.code}`);
      } else if (run.switched && run.from) {
        const isEngine = run.component === "engine";
        if (isEngine) await this.command(this.config.node.stop, "node stop").catch(() => undefined);
        switchPointer(this.config.installRoot, run.component, run.from.dir);
        run.switched = false;
        this.save();
        if (run.component === "agent") await this.restartAgent();
        if (isEngine) {
          await this.command(this.config.node.start, "node start");
          const deadline = this.now() + this.config.health.timeoutSeconds * 1000;
          for (;;) {
            const s = await this.nodeStatus().catch(() => undefined);
            if (s?.node?.version === run.from.version) {
              // The same ownership check as the health gate: the answer comes from the node's own process
              if (this.config.health.ownerCheck === false) break;
              const owner = checkStatusOwner(this.config.node.status, this.config.node.pidFile, this.opts.proc);
              if (owner.ok) break;
              if (this.now() >= deadline) throw new StepFailure("ROLLBACK_FAILED", `after rollback: ${owner.reason}`);
            }
            if (this.now() >= deadline) throw new StepFailure("ROLLBACK_FAILED", `after rollback the node does not report ${run.from.version}`);
            await sleep(this.config.health.pollMs);
          }
        }
      } else if (run.component === "engine") {
        // The pointer was not switched; make sure the node runs
        await this.command(this.config.node.start, "node start");
      }
      await this.resumePaused(run);
      this.step(run, "rolled-back", true, `${run.from?.version ?? "the previous release"} runs again`);
      this.end(run, "rolled-back", run.error);
    } catch (e: any) {
      this.step(run, "halted", false, `${e?.message ?? e}; no further automatic step`);
      this.end(run, "halted", { code: "ROLLBACK_FAILED", message: String(e?.message ?? e) });
    }
  }

  private async resumePaused(run: Run): Promise<void> {
    for (const id of [...run.paused]) {
      const p = this.config.pauseComponents.find((x) => x.id === id);
      if (p) await this.command(p.start, `start ${p.id}`);
      run.paused = run.paused.filter((x) => x !== id);
      this.save();
    }
  }

  private async finish(run: Run): Promise<void> {
    const previous = run.from ?? undefined;
    this.releases.record(run.component, {
      version: run.to.version,
      dir: run.to.dir ?? "",
      integrity: run.to.integrity,
      ...(run.handlerBackup ? { backup: run.handlerBackup } : {}),
      maxBuild: run.to.maxBuild,
      installedAt: new Date(this.now()).toISOString(),
      previous,
    });
    const removed = this.releases.prune(run.component);
    await this.resumePaused(run).catch((e) => this.write("update.resume-paused", "failed", String(e?.message ?? e), run));
    this.step(run, "done", true, `${run.component} ${run.to.version} runs${removed.length ? `; removed ${removed.length} old release folders` : ""}`);
    this.end(run, "done", null);
  }

  private end(run: Run, outcome: Outcome, error: Run["error"]): void {
    // Written before the state, so a crash in between still leaves the host halted
    if (outcome === "halted" && run.reachedApply) writeJsonAtomic(this.p("halted.json"), { runId: run.id, at: new Date(this.now()).toISOString(), code: error?.code ?? "HALTED", message: error?.message ?? "" });
    run.outcome = outcome;
    run.endedAt = new Date(this.now()).toISOString();
    run.error = error;
    if (outcome !== "done" && outcome !== "rolled-back" && outcome !== "halted") run.phase = outcome as Phase;
    this.state.history = [...this.state.history, run].slice(-HISTORY);
    this.save();
    this.write("update.end", outcome, error ? `${error.code}: ${error.message}` : "", run);
    // A halted host takes no new run until someone on the host clears it
    fs.rmSync(this.p("run.lock"), { force: true });
  }

  /**
   * After a restart: a run before apply ends as interrupted; one in apply
   * or health starts the node and runs the health gate again (rolling back
   * if it fails); one rolling back rolls back again.
   */
  public resume(): void {
    const run = this.state.run;
    if (!run || run.outcome !== "running") {
      fs.rmSync(this.p("run.lock"), { force: true });
      return;
    }
    this.write("update.resume", "ok", `resuming in ${run.phase}`, run);
    if (["approved", "window-check", "preflight", "stage"].includes(run.phase)) {
      void this.resumePaused(run).catch(() => undefined);
      this.step(run, run.phase, false, "the updater restarted before apply; nothing was changed");
      this.end(run, "interrupted", { code: "INTERRUPTED", message: "the updater restarted before apply" });
      return;
    }
    this.driving = (async () => {
      try {
        if (run.phase === "rolling-back") return await this.rollback(run);
        if (run.kind === "external") {
          // The handler's own record decides: health is sent again, and rollback when it fails
          const r = await this.handlerPhase(run, "health");
          if (!r.ok) {
            this.step(run, "health", false, `handler health after restart: ${r.code}`);
            run.error = { code: r.code === "TIMEOUT" ? "TIMEOUT" : "HEALTH_FAILED", message: `handler health: ${r.code}` };
            return await this.rollback(run);
          }
          this.step(run, "health", true, "handler health passed after restart");
          return await this.finish(run);
        }
        const pointed = readPointer(this.config.installRoot, run.component);
        const onTarget = !!run.to.dir && pointed === path.resolve(run.to.dir);
        run.switched = onTarget;
        if (!onTarget) {
          // Stopped before the switch: start the node on what it had
          if (run.component === "engine") await this.command(this.config.node.start, "node start").catch(() => undefined);
          await this.resumePaused(run).catch(() => undefined);
          this.step(run, run.phase, false, "the updater restarted before the switch; the previous release still runs");
          return this.end(run, "interrupted", { code: "INTERRUPTED", message: "the updater restarted before the switch" });
        }
        if (run.component === "engine") await this.command(this.config.node.start, "node start").catch(() => undefined);
        try {
          await this.health(run);
        } catch (e: any) {
          this.step(run, "health", false, `${e?.code ?? "INTERNAL"}: ${e?.message ?? e}`);
          run.error = { code: e?.code ?? "INTERNAL", message: String(e?.message ?? e) };
          return await this.rollback(run);
        }
        await this.finish(run);
      } catch (e: any) {
        // Before apply nothing was changed: the run is refused; from apply on the host state is unknown
      if (run.outcome === "running") this.end(run, run.reachedApply ? "halted" : "refused", { code: "INTERNAL", message: String(e?.message ?? e) });
      }
    })();
  }
}

export const attestPayload = (run: Pick<Run, "id" | "component" | "to" | "nonce">, nodeId: string): Buffer =>
  Buffer.from(
    ATTEST_DOMAIN + ActiveCrypto.canonicalJson({ runId: run.id, nodeId, component: run.component, version: run.to.version, integrity: run.to.integrity, sha256: run.to.sha256, nonce: run.nonce }),
    "utf8"
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET a small JSON document (1 MiB cap) */
export const getJson = (url: string, timeoutMs: number, ca?: string): Promise<any> =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, { timeout: timeoutMs, agent: false, ...(u.protocol === "https:" && ca ? { ca } : {}) }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`answered ${res.statusCode}`));
      }
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size > 1024 * 1024) return req.destroy(new Error("answer too large"));
        parts.push(b);
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
        } catch {
          reject(new Error("answer is not JSON"));
        }
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
  });

export const sha256hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
