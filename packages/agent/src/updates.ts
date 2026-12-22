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
import * as http from "http";
import * as path from "path";
import { randomBytes } from "crypto";
import { AgentConfig, nodePath } from "./config";
import { AuditEntry, AuditLog, entryHash } from "./audit";
import { Approvals, UPDATER_ACTIONS } from "./approve";
import { OwnerLogin, PasskeyOwner, Reply } from "./login";
import { readPlainFile } from "./safefile";
import { ROLES_VERSION } from "./auth";

const MAX_ANSWER = 1024 * 1024;

const error = (status: number, message: string, extra: object = {}): Reply => ({ status, body: { error: message, ...extra } });

/**
 * The agent's side of updates. It talks to the updater only over its
 * socket (or loopback port), holds no right to write the node, and passes
 * each approval as granted, with every owner's salt and assertion: the
 * updater verifies the approval again itself. The updater's own log is
 * read, its chain checked, and each new entry mirrored into this audit log
 * as `update.step`.
 */
/**
 * Why the agent may not write in the shared folder: it must be a real folder
 * owned by the agent's user (made as root at install: owner al-agent, 0755),
 * writable by that owner and by no group or other, so the node's user (the
 * updater's) cannot write it.
 */
export const shareRefusal = (dir: string): string | undefined => {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return `${dir} does not exist; make it as root: install -d -o al-agent -g al-agent -m 0755 ${dir}`;
  }
  if (!st.isDirectory()) return `${dir} is not a folder`;
  if (st.uid !== process.getuid?.()) return `${dir} is not owned by the agent's user; make it as root: install -d -o al-agent -g al-agent -m 0755 ${dir}`;
  if (!(st.mode & 0o200)) return `${dir} is not writable by the agent's user`;
  if (st.mode & 0o022) return `${dir} is writable by group or others; make it 0755`;
  return undefined;
};

export class UpdatesClient {
  private shareRefused?: string;
  public static RETRY_MS = 2000;
  private mirrored: { seq: number; hash: string; broken: boolean };
  private copyWritten = "";

  constructor(
    private config: AgentConfig,
    private audit: AuditLog,
    private approvals: Approvals,
    private login: OwnerLogin
  ) {
    this.mirrored = { seq: 0, hash: "0".repeat(64), broken: false };
    try {
      this.mirrored = { ...this.mirrored, ...JSON.parse(fs.readFileSync(this.mirrorFile(), "utf8")) };
    } catch {
      // nothing mirrored yet
    }
  }

  public enabled(): boolean {
    return !!this.config.updater;
  }

  private mirrorFile(): string {
    return path.join(path.dirname(nodePath(this.config, this.config.audit)), "updater-mirror.json");
  }

  /** One JSON request to the updater */
  public call(method: "GET" | "POST", route: string, body?: unknown): Promise<{ status: number; body: any }> {
    const target = this.config.updater;
    const data = body === undefined ? undefined : JSON.stringify(body);
    const where = target.startsWith("http://") ? (() => {
      const u = new URL(target);
      return { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) };
    })() : { socketPath: target };
    let secret = "";
    if ("host" in where && this.config.updaterSecretFile) {
      try {
        secret = readPlainFile(nodePath(this.config, this.config.updaterSecretFile), 4096).trim();
      } catch {
        return Promise.reject(new Error("the updater's secret file cannot be read"));
      }
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...where, method, path: route, timeout: this.config.updaterTimeoutMs, agent: false, headers: { "content-type": "application/json", ...(data ? { "content-length": Buffer.byteLength(data) } : {}), ...(secret ? { authorization: `Bearer ${secret}` } : {}) } },
        (res) => {
          const parts: Buffer[] = [];
          let size = 0;
          res.on("data", (b: Buffer) => {
            size += b.length;
            if (size > MAX_ANSWER) return req.destroy(new Error("the updater's answer is too large"));
            parts.push(b);
          });
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode ?? 502, body: JSON.parse(Buffer.concat(parts).toString("utf8") || "{}") });
            } catch {
              reject(new Error("the updater's answer is not JSON"));
            }
          });
          res.on("error", reject);
        }
      );
      req.on("timeout", () => req.destroy(new Error("the updater did not answer in time")));
      req.on("error", reject);
      req.end(data);
    });
  }

  /**
   * The passkey owners' public keys for the updater, in a file it can read
   * but not write: labels, key hashes, user handles, roles and credentials
   * without counters. Written when its content changes.
   */
  public writePasskeyCopy(): void {
    if (!this.config.updaterPasskeys) return;
    const owners = this.login.owners().map((o: PasskeyOwner) => ({
      label: o.label,
      keyHash: o.keyHash,
      userId: o.userId,
      roles: o.roles,
      created: o.created,
      credentials: o.credentials.map((c) => ({ id: c.id, publicPem: c.publicPem, alg: c.alg, signCount: 0, label: c.label, created: c.created, lastUsed: null, backupEligible: c.backupEligible, backedUp: c.backedUp })),
    }));
    const text = JSON.stringify({ rolesVersion: ROLES_VERSION, owners, claimUsed: [], seenAddresses: [] }, null, 2);
    if (text === this.copyWritten) return;
    const file = nodePath(this.config, this.config.updaterPasskeys);
    // The node makes this folder (group of the agent, 2770); the agent does not make it
    const refusal = shareRefusal(path.dirname(file));
    if (refusal) {
      if (refusal !== this.shareRefused) this.audit.append({ owner: { label: "agent", keyHash: "", via: "agent" } as any, action: "update.passkey-copy", result: "refused", detail: refusal.slice(0, 240) });
      this.shareRefused = refusal;
      return;
    }
    this.shareRefused = undefined;
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    try {
      fs.writeSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    this.copyWritten = text;
  }

  /** Mirrors new updater log entries, checking their chain; returns the entries read */
  public async mirror(): Promise<AuditEntry[]> {
    if (this.mirrored.broken) return [];
    const r = await this.call("GET", `/log?after=${this.mirrored.seq}&limit=200`);
    const entries: AuditEntry[] = Array.isArray(r.body?.entries) ? r.body.entries : [];
    for (const e of entries) {
      const ok = e.seq === this.mirrored.seq + 1 && e.prev === this.mirrored.hash && entryHash(e) === e.hash;
      if (!ok) {
        this.mirrored.broken = true;
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "update.log", result: "chain broken", detail: `updater log entry ${e.seq} does not follow ${this.mirrored.seq}` });
        break;
      }
      this.audit.append({ owner: { label: "updater", keyHash: null }, action: "update.step", result: String(e.result), detail: `${e.action} #${e.seq} ${e.hash.slice(0, 16)}: ${String(e.detail ?? "")}`.slice(0, 240) });
      this.mirrored.seq = e.seq;
      this.mirrored.hash = e.hash;
    }
    if (entries.length) fs.writeFileSync(this.mirrorFile(), JSON.stringify(this.mirrored));
    return entries;
  }

  /** GET /o/updates: the updater's status and its recent log, mirrored */
  public async view(): Promise<any> {
    if (!this.enabled()) return { enabled: false, reason: "no updater is configured (agent config `updater`)" };
    try {
      const status = await this.call("GET", "/status");
      await this.mirror().catch(() => undefined);
      const log = await this.call("GET", "/log?limit=30");
      return { enabled: true, ...status.body, log: log.body?.entries ?? [], logChain: { ...(log.body?.chain ?? {}), mirrorBroken: this.mirrored.broken } };
    } catch (e: any) {
      return { enabled: true, reachable: false, reason: String(e?.message ?? e).slice(0, 200) };
    }
  }

  /** Shows the updater a completed update or rollback approval, so its cancel window starts now */
  public async seen(record: { nonce: string; action: string }): Promise<void> {
    if (!this.enabled() || !UPDATER_ACTIONS.includes(record.action)) return;
    await this.call("POST", "/seen", { nonce: record.nonce }).catch(() => undefined);
  }

  /** Tells the updater that an owner cancelled an update or rollback approval */
  public async revoke(record: { id: string; nonce: string; action: string }, owner: PasskeyOwner): Promise<boolean | { notified: true; used: boolean; runId: string | null; runCancelled: boolean }> {
    if (!this.enabled() || !UPDATER_ACTIONS.includes(record.action)) return true;
    try {
      let r = await this.call("POST", "/revoke", { approvalId: record.id, nonce: record.nonce });
      // Rate limited: try again, a cancel must reach the updater
      for (let i = 0; r.status === 429 && i < 5; i++) {
        await new Promise((ok) => setTimeout(ok, UpdatesClient.RETRY_MS));
        r = await this.call("POST", "/revoke", { approvalId: record.id, nonce: record.nonce });
      }
      const b = (r.body ?? {}) as any;
      const detail = `${record.id}${b.used ? `, already used${b.runId ? ` by run ${b.runId}${b.runCancelled ? ", cancelled" : ", past apply"}` : ""}` : ""}`;
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "update.revoke", result: r.status, detail });
      if (r.status !== 200) return false;
      return { notified: true, used: b.used === true, runId: typeof b.runId === "string" ? b.runId : null, runCancelled: b.runCancelled === true };
    } catch (e: any) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "update.revoke", result: "unreachable", detail: `${record.id}: ${String(e?.message ?? e)}`.slice(0, 240) });
      return false;
    }
  }

  /** POST /o/updates/propose, /start and /cancel, for a passkey session */
  public async post(route: string, owner: PasskeyOwner, body: any): Promise<Reply> {
    if (!this.enabled()) return error(404, "no updater is configured");
    // Proposing, starting and cancelling are for owners with the update role; the approval itself needs owners with approve
    if (!owner.roles.includes("update")) {
      this.audit.append({ owner: { label: owner.label, keyHash: owner.keyHash, via: "session" }, action: "update.refused", result: 403, detail: `${route}: no update role` });
      return error(403, "this owner does not have the update role");
    }
    const who = { label: owner.label, keyHash: owner.keyHash, via: "session" as const };
    try {
      if (route === "/o/updates/propose") {
        const r = await this.call("POST", "/propose", { component: String(body?.component ?? ""), action: body?.action === "rollback" ? "rollback" : "update" });
        this.audit.append({ owner: who, action: "update.propose", result: r.status, detail: `${body?.action ?? "update"} ${String(body?.component ?? "").slice(0, 40)}: ${r.body?.version ?? r.body?.error ?? ""}`.slice(0, 240) });
        return { status: r.status, body: r.body };
      }
      if (route === "/o/updates/link") {
        // A release link: ?component=<id>#sha256=<hex> (or sha256 in the query): the entry's sha256, or for an npm
        // release the hex of its sha512 integrity. It must be the hash of the entry the signed catalog offers
        let link: URL;
        try {
          link = new URL(String(body?.url ?? ""));
        } catch {
          return { status: 400, body: { error: "the link is not a URL", code: "URL_CHECKSUM" } };
        }
        const sha = (new URLSearchParams(link.hash.replace(/^#/, "")).get("sha256") ?? link.searchParams.get("sha256") ?? "").toLowerCase();
        if (!/^([0-9a-f]{64}|[0-9a-f]{128})$/.test(sha)) return { status: 400, body: { error: "the link carries no sha256", code: "URL_CHECKSUM" } };
        const component = link.searchParams.get("component") ?? "engine";
        const r = await this.call("POST", "/propose", { component, action: "update" });
        if (r.status !== 200) return { status: r.status, body: r.body };
        const hash = r.body.sha256 ?? Buffer.from(String(r.body.integrity ?? "").replace(/^sha512-/, ""), "base64").toString("hex");
        const match = hash === sha;
        this.audit.append({ owner: who, action: "update.link", result: match ? 200 : 409, detail: `${component.slice(0, 40)} ${r.body.version ?? ""}` });
        if (!match) return { status: 409, body: { error: "the link's sha256 is not the hash of the release the signed catalog offers", code: "URL_CHECKSUM" } };
        return { status: 200, body: { ...r.body, linkSha256: sha } };
      }
      if (route === "/o/updates/start") {
        const ready = this.approvals.ready(owner, body);
        if ("status" in ready) return ready;
        if (!UPDATER_ACTIONS.includes(ready.record.action)) return error(409, `${ready.record.action} is not run by the updater`);
        this.writePasskeyCopy();
        const r = await this.call("POST", "/start", { approval: ready.approval });
        if (r.status === 202) {
          this.approvals.markUsed(owner, ready.record, `updater run ${r.body?.runId}, ${ready.record.action} ${(ready.record.params as any).component} ${ready.record.version}`);
        } else {
          this.audit.append({ owner: who, action: "update.refused", result: r.status, detail: `${ready.record.id}: ${r.body?.code ?? ""} ${r.body?.error ?? ""}`.slice(0, 240) });
        }
        await this.mirror().catch(() => undefined);
        return { status: r.status, body: r.body };
      }
      const r = await this.call("POST", "/cancel", { runId: String(body?.runId ?? "") });
      this.audit.append({ owner: who, action: "update.cancel", result: r.status, detail: String(body?.runId ?? "").slice(0, 60) });
      return { status: r.status, body: r.body };
    } catch (e: any) {
      return error(502, `the updater cannot be reached: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }
}
