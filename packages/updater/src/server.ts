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
import { timingSafeEqual } from "crypto";
import { UpdaterConfig } from "./config";
import { ApprovalError } from "./approval";
import { UpdateError, Updater } from "./machine";

const MAX_BODY = 128 * 1024;

const groupId = (name: string): number | undefined => {
  try {
    const line = fs
      .readFileSync("/etc/group", "utf8")
      .split("\n")
      .find((l) => l.split(":")[0] === name);
    const gid = line ? Number(line.split(":")[2]) : NaN;
    return Number.isInteger(gid) ? gid : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The updater's local API, for the agent only: a Unix socket (mode 0660,
 * group of the agent) or a loopback port. Reads answer the state; every
 * change carries an approval the updater verifies itself, so the socket
 * holds no secret.
 *
 *   GET  /status            installed, available, catalog, the run
 *   GET  /log?after=<seq>   the updater's own hash-chained log
 *   POST /propose           {component, action}: what an owner approves
 *   POST /start             {approval}: verified here, then run
 *   POST /revoke            {approvalId, nonce}: an owner cancelled it; refused from now on
 *   POST /cancel            {runId}: before apply only
 *   POST /attest            {runId, signer, sig}: operator attestation
 *   POST /build-raise       always refused: never part of an update
 */
export class UpdaterServer {
  private server?: http.Server;
  private rate: Record<string, { minute: number; count: number }> = {};
  public static RATE_PER_MINUTE = 120;

  /** One bucket per route, so a flood of /seen never holds back an owner's /revoke */
  private overRate(route: string): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (this.rate[route]?.minute !== minute) this.rate[route] = { minute, count: 0 };
    return ++this.rate[route].count > UpdaterServer.RATE_PER_MINUTE;
  }

  constructor(
    private config: UpdaterConfig,
    public readonly updater: Updater
  ) {}

  public listen(): Promise<string> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => send(res, 500, { error: String(e?.message ?? e).slice(0, 300) }));
    });
    this.server.headersTimeout = 5000;
    this.server.requestTimeout = 15000;
    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      if (this.config.socket) {
        if (fs.existsSync(this.config.socket)) {
          if (!fs.lstatSync(this.config.socket).isSocket()) return reject(new Error(`${this.config.socket} exists and is not a socket`));
          fs.rmSync(this.config.socket);
        }
        const old = process.umask(0o117);
        this.server!.listen(this.config.socket, () => {
          process.umask(old);
          const gid = groupId(this.config.socketGroup);
          if (gid !== undefined) fs.chownSync(this.config.socket, -1, gid);
          fs.chmodSync(this.config.socket, 0o660);
          resolve(this.config.socket);
        });
      } else {
        this.server!.listen(this.config.port, this.config.host, () => {
          const a = this.server!.address() as any;
          resolve(`${this.config.host}:${a.port}`);
        });
      }
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://updater");
    const method = req.method ?? "GET";
    if (!this.config.socket) {
      // On a TCP port every request carries the shared secret from the root-owned config
      const given = Buffer.from(String(req.headers.authorization ?? ""));
      const want = Buffer.from(`Bearer ${this.config.tcpSecret ?? ""}`);
      if (!this.config.tcpSecret || given.length !== want.length || !timingSafeEqual(given, want)) return send(res, 401, { error: "the updater's shared secret is required", code: "UNAUTHORISED" });
    }
    if (method === "GET") {
      if (url.pathname === "/status") return send(res, 200, await this.updater.status());
      if (url.pathname === "/log") {
        const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
        return send(res, 200, this.updater.logAfter(after, Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200))));
      }
      return send(res, 404, { error: "not found" });
    }
    if (method !== "POST") return send(res, 405, { error: "GET or POST" });
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch (e: any) {
      return send(res, e?.message === "too large" ? 413 : 400, { error: e?.message === "too large" ? "body too large" : "the body is not JSON" });
    }
    // /seen and /revoke take no owner proof: a member of the socket group may send them, at a bounded rate
    if ((url.pathname === "/seen" || url.pathname === "/revoke") && this.overRate(url.pathname)) return send(res, 429, { error: "too many requests; try again in a minute", code: "RATE" });
    try {
      switch (url.pathname) {
        case "/propose":
          return send(res, 200, await this.updater.propose(String(body?.component ?? ""), body?.action === "rollback" ? "rollback" : "update"));
        case "/start":
          return send(res, 202, await this.updater.start(body?.approval));
        case "/seen": {
          const at = this.updater.firstSeen(body?.nonce);
          if (at === undefined) return send(res, 400, { error: "nonce is required", code: "BAD_REQUEST" });
          return send(res, 200, { firstSeen: new Date(at).toISOString() });
        }
        case "/revoke":
          return send(res, 200, { ok: true, ...this.updater.revoke(String(body?.approvalId ?? ""), body?.nonce) });
        case "/cancel":
          return send(res, 200, { run: this.updater.cancel(String(body?.runId ?? "")) });
        case "/attest":
          this.updater.attest(body ?? {});
          return send(res, 200, { ok: true });
        case "/build-raise":
          return this.updater.buildRaise();
        default:
          return send(res, 404, { error: "not found" });
      }
    } catch (e: any) {
      if (e instanceof ApprovalError) return send(res, 403, { error: e.message, code: e.code, next: e.next });
      if (e instanceof UpdateError) return send(res, e.status, { error: e.message, code: e.code });
      throw e;
    }
  }
}

const send = (res: http.ServerResponse, status: number, body: unknown): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  res.end(text);
};

const readBody = (req: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      parts.push(b);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
