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
import { ContractScope } from "@activeledger/activeutilities";
import { AgentConfig, bindRefusal, nodePath, nodeRefusal } from "./config";
import { Owner, OwnerAuth, loadOwners } from "./auth";
import { AuditLog } from "./audit";
import { Collectors } from "./collect";

const STATUS_NAMES = ["unrecognised", "pairing", "recognised", "unstable", "stable"];

/** Static files of the page, served without auth: they hold no node data */
const UI_FILES: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/app.css": "app.css",
};
const UI_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Refusals written to the audit log per minute, so a flood cannot fill the disk */
const REFUSALS_PER_MINUTE = 30;

/**
 * The read-only agent. Every `/o/*` route needs an owner-signed request
 * (OwnerAuth), answers GET only, and is written to the audit log with the
 * owner's key hash.
 */
export class AgentServer {
  public readonly auth: OwnerAuth;
  public readonly audit: AuditLog;
  public readonly collect: Collectors;
  private server?: http.Server;
  private owners: Owner[] = [];
  private ownersRead = 0;
  private refusals = { minute: 0, count: 0 };

  constructor(private config: AgentConfig, private uiDir: string = __dirname) {
    this.auth = new OwnerAuth(() => this.currentOwners(), config.windowSeconds);
    this.audit = new AuditLog(nodePath(config, config.audit));
    this.collect = new Collectors(config);
  }

  /** The owners file, read again at most every 2 s so a change at the node applies without a restart */
  private currentOwners(): Owner[] {
    const now = Date.now();
    if (now - this.ownersRead > 2000) {
      try {
        this.owners = loadOwners(nodePath(this.config, this.config.owners));
      } catch {
        this.owners = [];
      }
      this.ownersRead = now;
    }
    return this.owners;
  }

  public listen(): Promise<http.Server> {
    const refusal = bindRefusal(this.config) ?? nodeRefusal(this.config);
    if (refusal) return Promise.reject(new Error(refusal));
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => this.send(res, 500, { error: "internal error" }));
    });
    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.port, this.config.host, () => resolve(this.server!));
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Host header values this agent answers (DNS names that resolve here are not enough) */
  private allowedHosts(): Set<string> {
    const port = (this.server?.address() as any)?.port ?? this.config.port;
    const host = this.config.host.includes(":") ? `[${this.config.host}]` : this.config.host;
    return new Set(
      [`${host}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, ...this.config.allowHosts].map((h) =>
        h.toLowerCase()
      )
    );
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  private refused(keyHash: string | undefined, method: string, url: string, status: number, reason: string): void {
    const minute = Math.floor(Date.now() / 60000);
    if (this.refusals.minute !== minute) this.refusals = { minute, count: 0 };
    if (++this.refusals.count > REFUSALS_PER_MINUTE) return;
    this.audit.append({
      owner: { keyHash: typeof keyHash === "string" ? keyHash.slice(0, 64) : null },
      action: "refused",
      request: { method, path: url.slice(0, 256) },
      result: status,
      detail: reason,
    });
  }

  /** Volatile data is shown only when the node's own config says so */
  public volatileExposed(): boolean {
    return this.collect.publicConfig()?.dashboard?.exposeVolatile === true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = String(req.method ?? "GET").toUpperCase();
    const url = String(req.url ?? "/");
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!this.allowedHosts().has(host)) {
      return this.send(res, 421, { error: "unknown host" });
    }

    const pathname = url.split("?")[0];
    const ui = UI_FILES[pathname];
    if (ui && method === "GET") {
      const file = path.join(this.uiDir, "ui", ui);
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": UI_TYPES[path.extname(file)] });
      res.end(fs.readFileSync(file));
      return;
    }
    if (!pathname.startsWith("/o/")) {
      return this.send(res, 404, { error: "not found" });
    }

    // Authenticate before anything else, so an unsigned caller learns nothing
    const body = await readBody(req);
    const result = this.auth.check(
      {
        key: header(req, "x-owner-key"),
        timestamp: header(req, "x-owner-timestamp"),
        signature: header(req, "x-owner-request-signature"),
      },
      { method, host, path: url, body }
    );
    if (!result.ok) {
      this.refused(result.keyHash, method, url, result.status, result.reason);
      res.setHeader("x-agent-time", String(Date.now()));
      return this.send(res, result.status, { error: result.status === 403 ? "forbidden" : "unauthorised" });
    }
    const owner = { label: result.owner.label, keyHash: result.owner.keyHash };

    if (method !== "GET") {
      this.audit.append({ owner, action: "refused", request: { method, path: url }, result: 405, detail: "read only" });
      return this.send(res, 405, { error: "read only" });
    }

    if (ContractScope.mentionsVolatileSquashed(url)) {
      if (!this.volatileExposed()) {
        this.audit.append({ owner, action: "refused", request: { method, path: url }, result: 403, detail: "volatile data is not exposed" });
        return this.send(res, 403, { error: "volatile data is not exposed on this node" });
      }
      this.audit.append({ owner, action: "volatile.read", request: { method, path: url }, result: "allowed" });
    }

    const query = new URL(url, "http://agent").searchParams;
    const route = ROUTES[pathname];
    if (!route) {
      this.audit.append({ owner, action: "read", request: { method, path: url }, result: 404 });
      return this.send(res, 404, { error: "not found" });
    }
    let status = 200;
    let content: any;
    try {
      content = await route(this, query, result.owner);
    } catch (e: any) {
      status = 502;
      content = { error: "source not readable", detail: String(e?.message ?? e).slice(0, 120) };
    }
    this.audit.append({ owner, action: "read", request: { method, path: url }, result: status });
    this.send(res, status, { asOf: new Date().toISOString(), ...content });
  }

  /** `/a/status` reduced: never the node's key, only what the page shows */
  public async status(): Promise<any> {
    let s: any;
    try {
      s = await this.collect.node.get();
    } catch (e: any) {
      return { up: false, reason: String(e?.message ?? e), sentence: "The node is not answering on this machine." };
    }
    const pub = this.collect.publicConfig();
    const detail = !!s.node;
    const quorum = s.quorum ?? null;
    const statusName = STATUS_NAMES[s.status] ?? "unknown";
    return {
      up: true,
      status: s.status,
      statusName,
      reference: s.reference,
      version: s.node?.version ?? null,
      build: s.node?.build ?? pub?.node?.build ?? null,
      chain: s.node?.chain ?? pub?.node?.chain ?? null,
      uptimeSeconds: s.node?.uptimeSeconds ?? null,
      quorum,
      pending: s.pending ?? null,
      detail,
      sentence: !detail
        ? "The node is up. Details need the node to allow local status reads."
        : quorum?.reached
          ? `The node is up and ${quorum.home} of ${quorum.configured} nodes are home, enough for consensus.`
          : `The node is up but only ${quorum?.home ?? 0} of ${quorum?.configured ?? 0} nodes are home; ${quorum?.needed ?? "?"} are needed. Transactions wait until more are found.`,
    };
  }
}

const header = (req: http.IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
};

/** Reads a small body (signed requests bind its hash); GET routes expect none */
const readBody = (req: http.IncomingMessage, max = 64 * 1024): Promise<string> =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

type Route = (agent: AgentServer, query: URLSearchParams, owner: Owner) => Promise<any>;

/** What each route reads is documented on Collectors and in the package README */
const ROUTES: Record<string, Route> = {
  "/o/whoami": async (agent, _q, owner) => ({
    label: owner.label,
    keyHash: owner.keyHash,
    roles: owner.roles,
    serverTime: Date.now(),
    volatileExposed: agent.volatileExposed(),
  }),

  "/o/status": async (agent) => agent.status(),

  "/o/version": async (agent) => {
    const s = await agent.status();
    const pub = agent.collect.publicConfig();
    return {
      version: s.version ?? null,
      build: s.build ?? null,
      configBuild: pub?.node?.build ?? null,
      chain: s.chain ?? null,
    };
  },

  "/o/role": async (agent) => {
    const pub = agent.collect.publicConfig();
    if (!pub) return { known: false, reason: "no public config; set dashboard.enabled in the node config" };
    return { known: true, ...pub.role, consensusReached: pub.fields["consensus.reached"] ?? null };
  },

  "/o/connections": async (agent) => {
    const s = await agent.collect.node.get();
    const neighbours = Object.entries(s.neighbourhood?.neighbours ?? {}).map(([reference, n]: [string, any]) => ({
      reference,
      isHome: !!n.isHome,
      state: n.state ?? null,
      reason: n.reason ?? null,
      since: n.since ?? null,
      p2p: n.p2p ?? null,
      version: n.peer?.version ?? null,
      build: n.peer?.build ?? null,
    }));
    return {
      left: s.left ?? null,
      right: s.right ?? null,
      home: neighbours.filter((n) => n.isHome).length,
      configured: neighbours.length,
      neighbours,
      knocks: s.neighbourhood?.knocks ?? null,
    };
  },

  "/o/sync": async (agent) => {
    let locks: any = null;
    try {
      const l = await agent.collect.locks.get();
      const queue = (q: any) => (Array.isArray(q) ? q : []);
      const internal = queue(l.Q?.internal);
      const external = queue(l.Q?.external);
      const now = Date.now();
      const oldest = [...internal, ...external]
        .map((e: any) => Number(e.queuedAt))
        .filter((n) => Number.isFinite(n) && n > 0)
        .reduce((a, b) => Math.min(a, b), Infinity);
      locks = {
        held: l.L && typeof l.L === "object" ? Object.keys(l.L).length : 0,
        queued: { internal: internal.length, external: external.length },
        running: [...internal, ...external].filter((e: any) => e.running).length,
        oldestQueuedSeconds: Number.isFinite(oldest) ? Math.round((now - oldest) / 1000) : null,
      };
    } catch (e: any) {
      locks = { error: String(e?.message ?? e) };
    }
    const log = await agent.collect.log.get();
    return { locks, logMentions: log.sync, logSource: log.source };
  },

  "/o/store": async (agent) => agent.collect.store.get(),

  "/o/resources": async (agent) => agent.collect.resources(),

  "/o/transactions": async (agent) => {
    const s = await agent.collect.node.get();
    return {
      pending: s.pending ?? null,
      counters: s.transactions ?? null,
      reason: s.transactions ? undefined : "the node does not report transaction counters to this caller",
    };
  },

  "/o/config": async (agent) => {
    const pub = agent.collect.publicConfig();
    if (!pub) return { known: false, reason: "no public config; set dashboard.enabled in the node config" };
    return {
      known: true,
      writtenAt: pub.writtenAt,
      fingerprint: pub.fingerprint,
      fields: pub.fields,
      role: pub.role,
      node: pub.node,
      store: pub.store,
      volatileExposed: pub.dashboard?.exposeVolatile === true,
    };
  },

  "/o/logs/summary": async (agent) => agent.collect.log.get(),

  "/o/audit": async (agent, q) => {
    const after = q.has("after") ? Math.max(0, Number(q.get("after")) || 0) : undefined;
    const limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 100));
    return agent.audit.read(after, limit);
  },
};

export const ROUTE_NAMES = Object.keys(ROUTES);
