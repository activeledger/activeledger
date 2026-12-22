/**
 * End to end check of the updater (activeupdate) on a scratch node, with local resources only:
 *
 * - releases: every workspace package of this built tree, packed with `npm pack`, version set in a copy (as
 *   scripts/set-version.mjs does, all packages together: the node reports activenetwork's version), and the engine and
 *   agent given an npm-shrinkwrap.json by scripts/make-shrinkwrap.mjs that points at the registry below;
 * - a local https registry (self-signed certificate from openssl) serving those tarballs, and every third-party
 *   tarball from this machine's npm cache (~/.npm/_cacache, content-addressed by the same sha512 the lockfile pins).
 *   uWebSockets.js is a git dependency pinned to a commit: the shrinkwrap names GitHub's archive of that commit,
 *   https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/<commit>, by sha512, as a release does. The archive
 *   is made here from node_modules/uWebSockets.js (top folder uWebSockets.js-<commit>/, as GitHub names it) and given
 *   to make-shrinkwrap with --git-tarball. npm reaches codeload.github.com through tests/helpers/codeload-proxy.ts:
 *   npm's https-proxy accepts only CONNECT codeload.github.com:443 and tunnels it to the local registry server, whose
 *   certificate names codeload.github.com and is trusted only by the test npmrc's cafile. npm uses and checks the real
 *   URL and host name; nothing leaves the machine. The updater has registryExtraHosts ["codeload.github.com"];
 * - the node runs with log.format "json" and log.file: the updater's health gate and the agent read that file;
 * - one real node (loopback, temp folders) run from the release link by a small service-control script
 *   (bin/ctl.js: start, stop, restart by pid file), which the updater's argument-array commands call;
 * - the real agent and updater as processes of this (non-root) user, with generated configs and a signed catalog
 *   (keys made in the temp folder); approvals by a software passkey (tests/helpers/soft-authenticator.ts) through
 *   the agent's own routes, as the dashboard page would.
 *
 * TEST ONLY: the updater refuses config, catalog and npmrc files not owned by root. It is started with NODE_ENV=test
 * and ACTIVEUPDATE_TEST_HOST_CHECKS (testHostChecksOff in packages/updater/src/config.ts), honoured only when every
 * path in its config is in the OS temp folder. The agent needs no override: its owners file and config are made
 * read-only (0444 in 0555 folders, the temp root too while it runs), and the identity, node-config and group checks
 * are skipped by its own command-line flags.
 *
 * Scenarios: (2) a release that fails its health gate rolls back to vA (its engine is changed to log, through the
 * engine's own logger in JSON mode, an error whose code the gate is told to refuse: the line is engine-made, the fault
 * is injected); (1) vA -> vB, data kept; (3) refused: wrong
 * integrity, replayed approval, outside the action window, revoked entry; (4) return to previous; (5) agent update
 * with the restart command.
 *
 *   npm run test:network:updater      (UPDATER_E2E_KEEP=1 keeps the temp folder)
 */

import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ChildProcess, execFileSync, spawn } from "child_process";
import { createHash, generateKeyPairSync, randomBytes } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AuditLog } from "../../packages/agent/src/audit";
import { TEST_HOST_CHECKS_OFF, installRelease, signCatalog, switchPointer, readPointer } from "../../packages/updater/src/updater";
import { SoftAuthenticator } from "../helpers/soft-authenticator";
import { CODELOAD, startCodeloadProxy } from "../helpers/codeload-proxy";
import { onboard } from "./actions";
import { storageGet } from "./http";

const REPO = path.resolve(__dirname, "../..");
const ENGINE = "@activeledger/activeledger";
const AGENT = "@activeledger/activeagent";
const TARGET = "linux-x64-node24";
const BASE_VERSION: string = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version;
const [major, minor, patch] = BASE_VERSION.split(".").map(Number);
const vA = BASE_VERSION;
const vB = `${major}.${minor}.${patch + 1}`;
const vC = `${major}.${minor}.${patch + 2}`; // fails its health gate
const vD = `${major}.${minor}.${patch + 3}`; // listed with the wrong integrity
// A system error name (disk quota exceeded): a top-level code the engine's JSON lines carry, and one no healthy run logs
const FAIL_CODE = "EDQUOT";
const NODE_PORT = 5960;
const AGENT_PORT = 5965;

const T = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "updater-e2e-"));
const P = (...p: string[]) => path.join(T, ...p);
const INSTALL = P("install");
const SOCK = P("run", "update.sock");
const NODE_DIR = P("node");
const NODE_LOG = P("node", "node.log");
/** The engine's JSON log (log.format "json", log.file); node.log keeps what goes to stdout and stderr */
const NODE_JSONL = P("node", "node.jsonl");
const UWS_COMMIT = "9ec36de7709996c58dce03d63796216c90a17136";
const UWS_ARCHIVE = P("base", `uWebSockets.js-${UWS_COMMIT}.tar.gz`);
const UWS_PATH = `/uNetworking/uWebSockets.js/tar.gz/${UWS_COMMIT}`;
const ORIGIN = `http://localhost:${AGENT_PORT}`;

const results: { name: string; ok: boolean; notes: string[] }[] = [];
let current: { name: string; ok: boolean; notes: string[] } | undefined;
const check = (ok: boolean, what: string) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  current?.notes.push(`${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok && current) current.ok = false;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const integrityOf = (b: Buffer) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const tail = (file: string, lines = 15) => {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no file)";
  }
};

// ---- the workspace and the releases

const WORKSPACE = new Map<string, string>();
for (const d of fs.readdirSync(path.join(REPO, "packages"))) {
  const f = path.join(REPO, "packages", d, "package.json");
  if (!fs.existsSync(f)) continue;
  const p = readJson(f);
  if (p.name && !p.private) WORKSPACE.set(p.name, d);
}

const bump = (m: any, v: string) => {
  m.version = v;
  for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) for (const n of Object.keys(m[k] ?? {})) if (WORKSPACE.has(n)) m[k][n] = v;
  return m;
};

const pack = (dir: string, dest: string) => execFileSync("npm", ["pack", dir, "--pack-destination", dest, "--ignore-scripts"], { stdio: ["ignore", "ignore", "pipe"], cwd: T });

interface Release {
  version: string;
  packed: string;
  engine: { file: string; integrity: string; shrinkwrap: string };
  agent: { file: string; integrity: string; shrinkwrap: string };
}

let mk: any;
let REGISTRY = "";
const shrinkwrapIntegrity = new Map<string, string>(); // registry path -> sha512 integrity

/** Packs every workspace package at `v` (a copy of the built tree), with shrinkwraps for the agent and the engine */
const buildRelease = async (v: string, bad: boolean): Promise<Release> => {
  const ws = P(`ws-${v}`);
  const x = P(`x-${v}`);
  const packed = P(`packed-${v}`);
  for (const d of [ws, x, packed]) fs.mkdirSync(d, { recursive: true });
  const lock = readJson(path.join(REPO, "package-lock.json"));
  for (const [, dir] of WORKSPACE) {
    if (lock.packages[`packages/${dir}`]) bump(lock.packages[`packages/${dir}`], v);
    fs.mkdirSync(path.join(ws, "packages", dir), { recursive: true });
    fs.writeFileSync(path.join(ws, "packages", dir, "package.json"), JSON.stringify(bump(readJson(path.join(REPO, "packages", dir, "package.json")), v), null, 2));
  }
  fs.writeFileSync(path.join(ws, "package-lock.json"), JSON.stringify(lock, null, 2));
  for (const [name, dir] of WORKSPACE) {
    const out = path.join(x, dir);
    fs.mkdirSync(out, { recursive: true });
    execFileSync("tar", ["xzf", P("base", mk.packedName(name, BASE_VERSION)), "-C", out]);
    const pj = path.join(out, "package", "package.json");
    fs.writeFileSync(pj, JSON.stringify(bump(readJson(pj), v), null, 2) + "\n");
    if (bad && name === ENGINE) {
      // A release built to fail: it starts and serves, and every 2 s logs through the engine's own logger (JSON mode by
      // then, from the node's config) an error whose code the health gate is told to refuse
      const main = path.join(out, "package", "lib", "index.js");
      const src = fs.readFileSync(main, "utf8");
      const line = `setInterval(() => require("@activeledger/activelogger").ActiveLogger.error(Object.assign(new Error("injected by the end to end test"), { code: "${FAIL_CODE}" }), "this release is built to fail its health gate"), 2000).unref();\n`;
      fs.writeFileSync(main, src.startsWith("#!") ? src.replace(/\n/, `\n${line}`) : line + src);
    }
    if (name !== ENGINE && name !== AGENT) pack(path.join(out, "package"), packed);
  }
  const made: any = {};
  for (const [name, dir, key] of [[AGENT, "agent", "agent"], [ENGINE, "activeledger", "engine"]]) {
    const r = await mk.makeShrinkwrapFetching({
      root: ws,
      packageDir: path.join(ws, "packages", dir),
      packed,
      registry: REGISTRY,
      gitTarballs: [{ pin: `uNetworking/uWebSockets.js#${UWS_COMMIT}`, file: UWS_ARCHIVE }],
      fetchBytes: async (u: string) => {
        throw new Error(`no download in this test (${u})`);
      },
    });
    fs.writeFileSync(path.join(x, dir, "package", "npm-shrinkwrap.json"), r.json);
    for (const [at, e] of Object.entries<any>(JSON.parse(r.json).packages)) if (at && !e.dev) shrinkwrapIntegrity.set(new URL(e.resolved).pathname, e.integrity);
    pack(path.join(x, dir, "package"), packed);
    const file = path.join(packed, mk.packedName(name, v));
    made[key] = { file, integrity: integrityOf(fs.readFileSync(file)), shrinkwrap: r.sha256 };
  }
  return { version: v, packed, ...made };
};

// ---- the local registry

const NPM_CACHE = path.join(os.homedir(), ".npm", "_cacache", "content-v2", "sha512");
const fromCache = (integrity: string) => {
  const hex = Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
  return path.join(NPM_CACHE, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
};
const registryLog: string[] = [];
/** Registry paths served from another file than their own (the wrong-integrity case) */
const servedAs = new Map<string, string>();

const registryFile = (pathname: string, host: string): string | undefined => {
  // GitHub's archive, asked of codeload.github.com through the proxy; the registry's own host does not serve it
  if (pathname === UWS_PATH) return host === CODELOAD ? UWS_ARCHIVE : undefined;
  if (servedAs.has(pathname)) return servedAs.get(pathname);
  const m = /^\/((?:@[^/]+\/)?[^/]+)\/-\/[^/]+-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.tgz$/.exec(pathname);
  if (!m) return undefined;
  const [, name, version] = m;
  if (WORKSPACE.has(name)) {
    const f = path.join(P(`packed-${version}`), mk.packedName(name, version));
    return fs.existsSync(f) ? f : undefined;
  }
  const integrity = shrinkwrapIntegrity.get(pathname);
  return integrity && fs.existsSync(fromCache(integrity)) ? fromCache(integrity) : undefined;
};

const startRegistry = async (): Promise<https.Server> => {
  const key = P("etc", "registry-key.pem");
  const cert = P("etc", "registry-ca.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:" + CODELOAD], { stdio: "ignore" });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "https://registry").pathname);
    const host = String(req.headers.host ?? "");
    const file = req.method === "GET" ? registryFile(pathname, host) : undefined;
    registryLog.push(`${req.method} ${host === CODELOAD ? CODELOAD : ""}${pathname} ${file ? 200 : 404}`);
    if (!file) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"error":"not found"}');
    }
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fs.statSync(file).size) });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  REGISTRY = `https://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return server;
};

// ---- the service control script the updater's commands call

const CTL = `
// Fake service control for the updater end to end test: <service> <start|stop|restart|status>, by pid file
const fs = require("fs"), path = require("path"), { spawn } = require("child_process");
const [which, cmd] = process.argv.slice(2);
const svc = JSON.parse(fs.readFileSync(path.join(__dirname, "services.json"), "utf8"))[which];
if (!svc) { console.error("unknown service " + which); process.exit(2); }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readPid = () => { try { return Number(fs.readFileSync(svc.pidFile, "utf8")) || 0; } catch { return 0; } };
const children = (pid) => { const out = [], stack = [pid]; while (stack.length) { const p = stack.pop(); let kids = []; try { kids = fs.readFileSync("/proc/" + p + "/task/" + p + "/children", "utf8").trim().split(/\\s+/).filter(Boolean).map(Number); } catch {} for (const k of kids) { out.push(k); stack.push(k); } } return out; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function stop() {
  const pid = readPid();
  if (!pid || !alive(pid)) return fs.rmSync(svc.pidFile, { force: true });
  const all = [pid, ...children(pid)];
  for (const p of all) { try { process.kill(p, "SIGTERM"); } catch {} }
  for (let i = 0; i < 150 && all.some(alive); i++) await sleep(100);
  for (const p of all) if (alive(p)) { try { process.kill(p, "SIGKILL"); } catch {} }
  for (let i = 0; i < 50 && all.some(alive); i++) await sleep(100);
  fs.rmSync(svc.pidFile, { force: true });
}
async function start() {
  const pid = readPid();
  if (pid && alive(pid)) return;
  const fd = fs.openSync(svc.log, "a");
  const child = spawn(svc.argv[0], svc.argv.slice(1), { cwd: svc.cwd, detached: true, stdio: ["ignore", fd, fd], env: svc.env });
  fs.writeFileSync(svc.pidFile, String(child.pid));
  child.unref();
  await sleep(1500);
  if (!alive(child.pid)) { console.error(which + " exited at start; see " + svc.log); process.exit(1); }
}
(async () => {
  if (cmd === "start") await start();
  else if (cmd === "stop") await stop();
  else if (cmd === "restart") { await stop(); await start(); }
  else if (cmd === "status") process.exit(readPid() && alive(readPid()) ? 0 : 3);
  else { console.error("usage: ctl.js <service> <start|stop|restart|status>"); process.exit(2); }
  process.exit(0);
})();
`;

const ctl = (service: string, cmd: string) => execFileSync(process.execPath, [P("bin", "ctl.js"), service, cmd], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });

// ---- talking to the node, the agent and the updater

const getJson = (url: string, timeoutMs = 3000): Promise<any> =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

const nodeStatus = () => getJson(`http://127.0.0.1:${NODE_PORT}/a/status`);

let calls = 0;
const agentCall = (urlPath: string, opts: { body?: any; cookie?: string } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
  new Promise((resolve, reject) => {
    const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    // Through the "proxy" on loopback, each call from its own address so the per-address limits are not what is tested
    const headers: Record<string, string> = { host: `localhost:${AGENT_PORT}`, origin: ORIGIN, "x-forwarded-for": `198.51.100.${(++calls % 250) + 1}` };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (text !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(text));
    }
    const req = http.request({ host: "127.0.0.1", port: AGENT_PORT, path: urlPath, method: text === undefined ? "GET" : "POST", headers, timeout: 30_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        const t = Buffer.concat(parts).toString("utf8");
        let body: any = t;
        try {
          body = JSON.parse(t);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode!, body, headers: res.headers });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(text);
  });

const updaterCall = (method: "GET" | "POST", route: string, body?: any): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ socketPath: SOCK, path: route, method, headers: { host: "updater", ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) }, timeout: 30_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString("utf8") || "{}") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(text);
  });

const until = async <V>(what: string, fn: () => Promise<V | undefined>, timeoutMs: number, everyMs = 500): Promise<V> => {
  const deadline = Date.now() + timeoutMs;
  let last: any;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined && v !== null && (v as any) !== false) return v;
    } catch (e: any) {
      last = e?.message;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? ` (${last})` : ""}`);
    await sleep(everyMs);
  }
};

// ---- the owner's passkey

const owner = new SoftAuthenticator("es256", ORIGIN, "localhost");
let cookie = "";
const cookieOf = (r: { headers: http.IncomingHttpHeaders }) => String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0];

const login = async () => {
  const begin = await agentCall("/o/auth/login/begin", { body: {} });
  const finish = await agentCall("/o/auth/login/finish", { body: { credential: owner.get(begin.body.publicKey) } });
  if (finish.status !== 200) throw new Error(`login: ${finish.status} ${JSON.stringify(finish.body)}`);
  cookie = cookieOf(finish);
};

/** Proposes, approves with the passkey and returns the approval record the agent made */
const approve = async (component: string, action: "update" | "rollback" = "update", expectVersion?: string) => {
  const proposal = await agentCall("/o/updates/propose", { body: { component, action }, cookie });
  if (proposal.status !== 200) throw new Error(`propose ${action} ${component}: ${proposal.status} ${JSON.stringify(proposal.body)}`);
  if (expectVersion && proposal.body.version !== expectVersion) throw new Error(`propose offered ${proposal.body.version}, not ${expectVersion}`);
  const body = { action, target: proposal.body.target, params: { component, version: proposal.body.version, integrity: proposal.body.integrity } };
  const begin = await agentCall("/o/approve/begin", { body, cookie });
  if (begin.status !== 200) throw new Error(`approve begin: ${begin.status} ${JSON.stringify(begin.body)}`);
  const finish = await agentCall("/o/approve/finish", { body: { credential: owner.get(begin.body.publicKey) }, cookie });
  if (finish.status !== 200 || finish.body.approval?.state !== "approved") throw new Error(`approve finish: ${finish.status} ${JSON.stringify(finish.body)}`);
  return { proposal: proposal.body, approval: finish.body.approval };
};

const startRun = (approvalId: string) => agentCall("/o/updates/start", { body: { id: approvalId }, cookie });

/** Waits for the run to end, from the updater's own status */
const runEnd = (runId: string, timeoutMs = 6 * 60_000) =>
  until(
    `run ${runId} to end`,
    async () => {
      const s = (await updaterCall("GET", "/status")).body;
      return s.run?.id === runId && s.run.outcome !== "running" ? s.run : undefined;
    },
    timeoutMs,
    1000
  );

const runSteps = (run: any) => run.steps.map((s: any) => `${s.phase}:${s.ok ? "ok" : "failed"} ${String(s.detail).slice(0, 160)}`);

// ---- catalog

const signer = generateKeyPairSync("ed25519");
let sequence = 0;
const releases: Record<string, Release> = {};
const entry = (component: "engine" | "agent", r: Release, notes: string) => ({ component, kind: "npm-package", version: r.version, target: TARGET, integrity: r[component].integrity, shrinkwrap: r[component].shrinkwrap, notes });
const publishCatalog = (entries: any[], revoked: { component: string; version: string }[] = []) => {
  const catalog = signCatalog(
    { schemaVersion: 0, sequence: ++sequence, issuedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), revoked, entries, signatures: [] } as any,
    "r1",
    signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  );
  fs.writeFileSync(P("etc", "catalog.json"), JSON.stringify(catalog, null, 2));
};

// ---- processes this test started, stopped by pid

let updater: ChildProcess | undefined;
const updaterConfig: any = {};

const startUpdater = async () => {
  fs.chmodSync(P("etc", "update.json"), 0o644);
  fs.writeFileSync(P("etc", "update.json"), JSON.stringify(updaterConfig, null, 2));
  fs.chmodSync(P("etc", "update.json"), 0o444);
  const log = fs.openSync(P("logs", "updater.log"), "a");
  updater = spawn(process.execPath, [path.join(REPO, "packages", "updater", "lib", "index.js"), "start", "--config", P("etc", "update.json")], {
    cwd: T,
    stdio: ["ignore", log, log],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test", ACTIVEUPDATE_TEST_HOST_CHECKS: TEST_HOST_CHECKS_OFF },
  });
  await until("the updater's socket", async () => (updater!.exitCode === null ? fs.existsSync(SOCK) && (await updaterCall("GET", "/status")).status === 200 : Promise.reject(new Error(`the updater exited: ${tail(P("logs", "updater.log"), 5)}`))), 20_000);
};

const stopUpdater = async () => {
  if (!updater || updater.exitCode !== null) return;
  const gone = new Promise((r) => updater!.once("exit", r));
  updater.kill("SIGTERM");
  await Promise.race([gone, sleep(10_000)]);
  if (updater.exitCode === null) updater.kill("SIGKILL");
};

const chains = () => {
  const agent = AuditLog.verify(P("node", "agent", "audit.jsonl")).chain;
  const upd = AuditLog.verify(P("state", "update-log.jsonl")).chain;
  return { agent, upd, ok: agent.ok && upd.ok };
};

const scenario = async (name: string, fn: () => Promise<void>) => {
  current = { name, ok: true, notes: [] };
  results.push(current);
  console.log(`\n== ${name}`);
  try {
    await fn();
  } catch (e: any) {
    check(false, `error: ${e?.message ?? e}`);
  }
  console.log(`-- ${current.ok ? "PASS" : "FAIL"}: ${name}`);
};

// ---- setup

async function setup(): Promise<{ streamId: string }> {
  for (const d of ["base", "etc", "bin", "logs", "run", "state", "install", "node", "node/agent-share", "agent-etc", "ro/owner"]) fs.mkdirSync(P(d), { recursive: true });
  fs.chmodSync(P("state"), 0o700);
  for (const port of [NODE_PORT, NODE_PORT - 1, AGENT_PORT]) {
    const inUse = await new Promise<boolean>((r) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.destroy();
        r(true);
      });
      s.on("error", () => r(false));
    });
    if (inUse) throw new Error(`port ${port} is in use; this test needs ${NODE_PORT - 1}, ${NODE_PORT} and ${AGENT_PORT} free`);
  }
  mk = await import(path.join(REPO, "scripts", "make-shrinkwrap.mjs"));

  console.log("packing the workspace, and GitHub's archive form of uWebSockets.js");
  execFileSync("npm", ["pack", "--workspaces", "--pack-destination", P("base"), "--ignore-scripts"], { cwd: REPO, stdio: ["ignore", "ignore", "pipe"] });
  execFileSync("tar", ["czf", UWS_ARCHIVE, "-C", path.join(REPO, "node_modules"), "--transform", `s,^uWebSockets.js,uWebSockets.js-${UWS_COMMIT},`, "uWebSockets.js"]);
  const server = await startRegistry();
  registryServer = server;
  const proxy = await startCodeloadProxy((server.address() as net.AddressInfo).port);
  codeloadProxy = proxy;
  for (const [v, bad] of [[vA, false], [vB, false], [vC, true]] as const) {
    console.log(`building release ${v}${bad ? " (fails its health gate)" : ""}`);
    releases[v] = await buildRelease(v, bad);
  }
  const uws = JSON.parse(fs.readFileSync(path.join(P(`x-${vA}`), "activeledger", "package", "npm-shrinkwrap.json"), "utf8")).packages["node_modules/uWebSockets.js"];
  if (uws?.resolved !== `https://${CODELOAD}${UWS_PATH}`) throw new Error(`the engine's shrinkwrap does not pin GitHub's archive of uWebSockets.js (${uws?.resolved})`);
  console.log(`the engine's shrinkwrap pins ${uws.resolved} ${uws.integrity.slice(0, 24)}...`);
  // Every third-party package npm ci will fetch on this platform must be in the local npm cache
  const missing = [...shrinkwrapIntegrity].filter(([p, i]) => !p.includes("/@activeledger/") && p !== UWS_PATH && !fs.existsSync(fromCache(i)));
  const lockEntries = Object.values<any>(readJson(path.join(REPO, "package-lock.json")).packages);
  const platformMissing = missing.filter(([, i]) => {
    const e = lockEntries.find((x) => x.integrity === i);
    return (!e?.os || e.os.includes(process.platform)) && (!e?.cpu || e.cpu.includes(process.arch));
  });
  if (platformMissing.length) throw new Error(`not in the local npm cache (run npm ci in the repository first): ${platformMissing.map(([p]) => p).join(", ")}`);
  // The wrong-integrity release: the registry serves vB's bytes where vD should be
  servedAs.set(`/${ENGINE}/-/activeledger-${vD}.tgz`, releases[vB].engine.file);

  // npm ci reads only this npmrc: the registry and its CA (registryCa in update.json is for the updater's own fetches).
  // TEST ONLY: https-proxy routes codeload.github.com to the local server (see the top); the registry is reached directly.
  fs.writeFileSync(P("etc", "updater.npmrc"), `registry=${REGISTRY}/\ncafile=${P("etc", "registry-ca.pem")}\nhttps-proxy=${proxy.url}\nnoproxy=127.0.0.1,localhost\n`);

  console.log("installing vA of the engine and the agent from the local registry");
  for (const [component, pkg] of [["engine", ENGINE], ["agent", AGENT]] as const) {
    const rel = releases[vA][component];
    const r = await installRelease({ npm: ["npm"], installRoot: INSTALL, component, packageName: pkg, version: vA, integrity: rel.integrity, shrinkwrap: rel.shrinkwrap, registry: REGISTRY, npmrc: P("etc", "updater.npmrc"), registryExtraHosts: [CODELOAD], tarball: rel.file, timeoutMs: 10 * 60_000 });
    switchPointer(INSTALL, component, r.dir);
  }

  // The services
  const engineMain = path.join(INSTALL, "current", "engine", "node_modules", "@activeledger", "activeledger", "lib", "index.js");
  const agentMain = path.join(INSTALL, "current", "agent", "node_modules", "@activeledger", "activeagent", "lib", "index.js");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  fs.writeFileSync(
    P("bin", "services.json"),
    JSON.stringify({
      node: { argv: [process.execPath, engineMain, "--port", String(NODE_PORT)], cwd: NODE_DIR, log: NODE_LOG, pidFile: P("run", "node.pid"), env },
      agent: { argv: [process.execPath, agentMain, "start", "--config", P("agent-etc", "agent.json"), "--skip-identity-check", "--skip-config-check", "--skip-group-check"], cwd: NODE_DIR, log: P("logs", "agent.log"), pidFile: P("run", "agent.pid"), env },
    })
  );
  fs.writeFileSync(P("bin", "ctl.js"), CTL);

  console.log("setting up and starting the node");
  execFileSync(process.execPath, [engineMain, "--setup-only", "--port", String(NODE_PORT), "--data-dir", ".ds"], { cwd: NODE_DIR, stdio: "ignore", env, timeout: 60_000 });
  const config = readJson(P("node", "config.json"));
  config.dashboard = { ...(config.dashboard ?? {}), enabled: true };
  config.log = { format: "json", file: NODE_JSONL };
  fs.writeFileSync(P("node", "config.json"), JSON.stringify(config, null, 2));
  ctl("node", "start");
  await until("the node to be stable", async () => (await nodeStatus()).status === 4, 90_000);
  {
    // The engine writes its log as JSON lines to log.file, created 0640
    const lines = fs.readFileSync(NODE_JSONL, "utf8").trim().split("\n");
    const parsed = lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    });
    const pids = new Set(parsed.map((j) => j?.pid));
    if (parsed.some((j) => !j || !/^\d{4}-\d\d-\d\dT/.test(j.ts) || !["INFO", "WARN", "ERROR", "DEBUG", "TRACE", "FATAL"].includes(j.level) || typeof j.msg !== "string")) throw new Error(`${NODE_JSONL} has a line that is not an engine JSON line`);
    if ((fs.statSync(NODE_JSONL).mode & 0o777) !== 0o640) throw new Error(`${NODE_JSONL} is not 0640`);
    console.log(`node log: ${lines.length} JSON lines from ${pids.size} process(es) in ${NODE_JSONL} (0640)`);
  }
  const identity = await onboard(`http://127.0.0.1:${NODE_PORT}`);
  console.log(`node up at ${vA}, stream ${identity.streamId} written`);

  // The agent: config and owners read-only to it (0444 in 0555 folders up to the sticky /tmp)
  const secret = randomBytes(24).toString("base64url");
  fs.writeFileSync(
    P("agent-etc", "agent.json"),
    JSON.stringify({ enabled: true, port: AGENT_PORT, nodeDir: NODE_DIR, node: `http://127.0.0.1:${NODE_PORT}`, owners: P("ro", "owner", "owners.json"), log: NODE_JSONL, rpId: "localhost", origins: [ORIGIN], trustedProxies: ["127.0.0.1"], claimHash: sha256(secret), updater: SOCK }, null, 2)
  );
  fs.chmodSync(P("agent-etc", "agent.json"), 0o444);
  for (const d of [P("agent-etc"), P("ro", "owner"), P("ro"), T]) fs.chmodSync(d, 0o555);
  ctl("agent", "start");
  await until("the agent", async () => (await getJson(`http://127.0.0.1:${AGENT_PORT}/o/hello`)).version === vA, 30_000);

  // The owner claims the node with the install secret and a passkey
  const begin = await agentCall("/o/auth/claim/begin", { body: { secret, label: "e2e owner" } });
  const finish = await agentCall("/o/auth/claim/finish", { body: { secret, credential: owner.create(begin.body.publicKey) } });
  if (finish.status !== 200) throw new Error(`claim: ${finish.status} ${JSON.stringify(finish.body)}`);
  cookie = cookieOf(finish);
  const copyFile = P("node", "agent-share", "passkeys.json");
  const hasCredential = () => fs.existsSync(copyFile) && fs.readFileSync(copyFile, "utf8").includes(Buffer.from(owner.id).toString("base64url"));
  // Written when the passkey is registered, so the host operator can pin it at once
  if (!hasCredential()) throw new Error("the agent did not write the new credential to the passkey copy after the claim");

  // The host operator pins the credential with the real CLI
  const pin = JSON.parse(execFileSync(process.execPath, [path.join(REPO, "packages", "updater", "lib", "index.js"), "approver-add", "--passkeys", copyFile, "--credential", Buffer.from(owner.id).toString("base64url")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const pub = readJson(P("node", "owner", "config.public.json"));
  const nodeId = ActiveCrypto.keyHash(pub.self.identity.public);

  publishCatalog([entry("engine", releases[vC], "built to fail its health gate")]);
  Object.assign(updaterConfig, {
    enabled: true,
    socket: SOCK,
    socketGroup: "",
    stateDir: P("state"),
    installRoot: INSTALL,
    dataDirs: [NODE_DIR],
    nodeId,
    target: TARGET,
    registry: REGISTRY,
    registryCa: P("etc", "registry-ca.pem"),
    registryExtraHosts: [CODELOAD],
    npmrc: P("etc", "updater.npmrc"),
    npm: ["npm"],
    components: { engine: { package: ENGINE }, agent: { package: AGENT } },
    catalog: { file: P("etc", "catalog.json"), signers: [{ id: "r1", publicPem: signer.publicKey.export({ type: "spki", format: "pem" }).toString() }], threshold: 1, minVersions: { engine: vA, agent: vA } },
    approvals: { passkeys: copyFile, rpId: "localhost", origins: [ORIGIN], approvers: [pin], agentUser: String(os.userInfo().uid), thresholds: { update: 1, rollback: 1 }, cancelSeconds: 0 },
    agent: { restart: [process.execPath, P("bin", "ctl.js"), "agent", "restart"] },
    agentHello: `http://127.0.0.1:${AGENT_PORT}/o/hello`,
    node: { stop: [process.execPath, P("bin", "ctl.js"), "node", "stop"], start: [process.execPath, P("bin", "ctl.js"), "node", "start"], status: `http://127.0.0.1:${NODE_PORT}/a/status`, commandTimeoutMs: 60_000, log: NODE_JSONL, logFormat: "json", pidFile: P("node", ".PID") },
    health: { timeoutSeconds: 120, cleanLogSeconds: 8, logFailCodes: [FAIL_CODE], maxFailed: 0, pollMs: 500 },
    preflight: { minFreeBytes: 1 },
    backupsKeep: 10,
  });
  fs.writeFileSync(P("etc", "update.json"), "{}");
  await startUpdater();
  console.log(`updater up: ${tail(P("logs", "updater.log"), 2).replace(/\n/g, " | ")}`);
  return { streamId: identity.streamId };
}

let registryServer: https.Server | undefined;
let codeloadProxy: { server: http.Server; log: string[] } | undefined;

async function cleanup() {
  await stopUpdater().catch(() => undefined);
  for (const s of ["agent", "node"]) {
    try {
      ctl(s, "stop");
    } catch {
      // not running
    }
  }
  registryServer?.close();
  codeloadProxy?.server.close();
  for (const d of [T, P("ro"), P("ro", "owner"), P("agent-etc")]) {
    try {
      fs.chmodSync(d, 0o755);
    } catch {
      // gone
    }
  }
  if (process.env.UPDATER_E2E_KEEP === "1") console.log(`kept ${T}`);
  else fs.rmSync(T, { recursive: true, force: true });
}

// ---- scenarios

async function main(): Promise<number> {
  let streamId = "";
  try {
    try {
      ({ streamId } = await setup());
    } catch (e: any) {
      console.error(`setup failed: ${e?.stack ?? e}`);
      console.error(`node log:\n${tail(NODE_LOG)}\n${tail(NODE_JSONL)}\nagent log:\n${tail(P("logs", "agent.log"))}\nupdater log:\n${tail(P("logs", "updater.log"))}\nregistry:\n${registryLog.slice(-10).join("\n")}`);
      return 1;
    }
    const dataKept = async () => {
      const doc = await storageGet(`http://127.0.0.1:${NODE_PORT - 1}`, streamId);
      return doc?._id === streamId;
    };
    const engineDir = (v: string) => readPointer(INSTALL, "engine")?.includes(`/${v}-`) ?? false;

    let s1Approval: any;

    await scenario(`(2) ${vA} -> ${vC}, which fails its health gate: automatic rollback to ${vA}`, async () => {
      const { approval } = await approve("engine", "update", vC);
      const started = await startRun(approval.id);
      check(started.status === 202, `the agent passes the approval to the updater (${started.status} ${JSON.stringify(started.body).slice(0, 120)})`);
      const run = await runEnd(started.body.runId);
      for (const s of runSteps(run)) console.log(`     ${s}`);
      check(run.outcome === "rolled-back", `the run ends rolled-back (${run.outcome}, ${run.error?.code}: ${String(run.error?.message).slice(0, 120)})`);
      check(run.error?.code === "HEALTH_FAILED" && String(run.error?.message).includes(FAIL_CODE), "the health gate refused the release for the logged error code");
      const failLine = fs.readFileSync(NODE_JSONL, "utf8").split("\n").find((l) => l.includes(FAIL_CODE));
      const j = failLine ? JSON.parse(failLine) : undefined;
      check(j?.level === "ERROR" && j?.code === FAIL_CODE && Number.isInteger(j?.pid) && !Number.isNaN(Date.parse(j?.ts)), `the line is the engine logger's JSON form (${String(failLine).slice(0, 160)})`);
      const st = await nodeStatus();
      check(st.node?.version === vA, `the node reports ${vA} again (${st.node?.version})`);
      check(engineDir(vA), "current/engine points at the vA release again");
      check(await dataKept(), "the stream written before is still there");
      check((await onboard(`http://127.0.0.1:${NODE_PORT}`)).streamId.length > 0, "a new transaction commits on the rolled-back node");
      const c = chains();
      check(c.ok, `audit chains intact: agent ${c.agent.count} entries, updater ${c.upd.count}`);
      const view = await agentCall("/o/updates", { cookie });
      check(view.body.logChain?.ok === true && view.body.logChain?.mirrorBroken === false, "the agent's mirror of the updater's log is intact");
    });

    await scenario(`(1) ${vA} -> ${vB}: propose, approve, apply, health gate, done; data kept`, async () => {
      publishCatalog([entry("engine", releases[vC], "built to fail"), entry("engine", releases[vB], "the good release")], [{ component: "engine", version: vC }]);
      const { approval } = await approve("engine", "update", vB);
      s1Approval = approval;
      const started = await startRun(approval.id);
      check(started.status === 202, `started (${started.status})`);
      const run = await runEnd(started.body.runId);
      for (const s of runSteps(run)) console.log(`     ${s}`);
      check(run.outcome === "done", `the run ends done (${run.outcome}${run.error ? `, ${run.error.code}: ${run.error.message}` : ""})`);
      const st = await nodeStatus();
      check(st.node?.version === vB, `the node reports ${vB} (${st.node?.version})`);
      check(engineDir(vB), "current/engine points at the vB release");
      check(await dataKept(), "the stream written at vA is still there");
      check((await onboard(`http://127.0.0.1:${NODE_PORT}`)).streamId.length > 0, "a new transaction commits on vB");
      const installed = readJson(P("state", "installed.json")).engine;
      check(installed?.version === vB && installed?.previous?.version === vA, `installed.json: ${installed?.version}, previous ${installed?.previous?.version}`);
      const c = chains();
      check(c.ok, `audit chains intact: agent ${c.agent.count}, updater ${c.upd.count}`);
    });

    await scenario("(3) refused end to end: wrong integrity, replayed approval, outside the action window, revoked entry", async () => {
      const pointer = readPointer(INSTALL, "engine");
      // Wrong integrity: the catalog lists vD with an integrity the registry's bytes do not have
      const wrong = { ...entry("engine", releases[vB], "listed with the wrong integrity"), version: vD, integrity: releases[vA].engine.integrity };
      publishCatalog([entry("engine", releases[vB], "the good release"), wrong], [{ component: "engine", version: vC }]);
      let usedOnRefusedRun: any;
      {
        const { approval } = await approve("engine", "update", vD);
        usedOnRefusedRun = approval;
        const started = await startRun(approval.id);
        const run = await runEnd(started.body.runId);
        for (const s of runSteps(run)) console.log(`     ${s}`);
        check(run.outcome === "refused" && run.error?.code === "INTEGRITY", `wrong integrity: refused at stage (${run.outcome}, ${run.error?.code}: ${String(run.error?.message).slice(0, 100)})`);
        check(readPointer(INSTALL, "engine") === pointer && (await nodeStatus()).node?.version === vB, "nothing changed: the node runs vB from the same folder");
      }
      // Replayed approvals, straight to the updater's socket (the agent's own check is passed by)
      {
        const again = await startRun(s1Approval.id);
        check(again.status === 409, `the agent refuses to start a used approval again (${again.status} ${String(again.body?.error).slice(0, 80)})`);
        // Scenario 1's record: vB is installed now, so the entry check refuses it before the nonce is looked at
        const old = await updaterCall("POST", "/start", { approval: s1Approval });
        check(old.status === 409, `the updater refuses scenario 1's record (${old.status} ${old.body.code}: ${old.body.error})`);
        // The record of the refused vD run: its entry is still offered, so only the used nonce stops it
        const direct = await updaterCall("POST", "/start", { approval: usedOnRefusedRun });
        check(direct.status !== 202 && direct.body.code === "REPLAY", `the updater refuses the replayed record of the refused run as a replay (${direct.status} ${direct.body.code}: ${direct.body.error})`);
      }
      // Outside the action window: the updater's own windows (the agent has none) are closed now
      {
        const { approval } = await approve("engine", "update", vD);
        await stopUpdater();
        const today = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(new Date());
        const other = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].filter((d) => d !== today);
        updaterConfig.approvals.actionWindows = { timezone: "UTC", windows: [{ days: other, hours: "00:00-23:59" }], actions: ["update", "rollback"] };
        await startUpdater();
        const started = await startRun(approval.id);
        check(started.status !== 202 && started.body.code === "OUTSIDE_WINDOW", `outside the window: refused (${started.status} ${started.body.code}: ${String(started.body.error).slice(0, 100)})`);
        const logged = AuditLog.verify(P("state", "update-log.jsonl")).entries.filter((e: any) => e.action === "update.refuse" && e.result === "OUTSIDE_WINDOW");
        check(logged.length === 1, "the refusal is the updater's own (its log has update.refuse OUTSIDE_WINDOW); the agent has no action windows");
        await stopUpdater();
        delete updaterConfig.approvals.actionWindows;
        await startUpdater();
      }
      // Revoked: approved while offered, revoked in a newer catalog before the start
      {
        const { approval } = await approve("engine", "update", vD);
        publishCatalog([entry("engine", releases[vB], "the good release"), wrong], [{ component: "engine", version: vC }, { component: "engine", version: vD }]);
        const started = await startRun(approval.id);
        check(started.status === 409 && started.body.code === "REVOKED", `revoked entry: refused (${started.status} ${started.body.code}: ${String(started.body.error).slice(0, 100)})`);
      }
      check(readPointer(INSTALL, "engine") === pointer && (await nodeStatus()).node?.version === vB, "after all four the node still runs vB from the same folder");
      const c = chains();
      check(c.ok, `audit chains intact: agent ${c.agent.count}, updater ${c.upd.count}`);
      const refusals = AuditLog.verify(P("node", "agent", "audit.jsonl")).entries.filter((e: any) => e.action === "update.refused").map((e: any) => String(e.detail).split(": ")[0].split(" ").pop());
      check(refusals.length >= 2, `the agent audited the refusals (${refusals.join(", ")})`);
    });

    await scenario(`(4) return to previous: ${vB} -> ${vA}`, async () => {
      const { proposal, approval } = await approve("engine", "rollback", vA);
      check(proposal.from === vB, `the proposal is from ${proposal.from} to ${proposal.version}`);
      const started = await startRun(approval.id);
      check(started.status === 202, `started (${started.status} ${JSON.stringify(started.body).slice(0, 120)})`);
      const run = await runEnd(started.body.runId);
      for (const s of runSteps(run)) console.log(`     ${s}`);
      check(run.outcome === "done" && run.action === "rollback", `the run ends done (${run.outcome}${run.error ? `, ${run.error.code}: ${run.error.message}` : ""})`);
      check((await nodeStatus()).node?.version === vA, "the node reports vA");
      check(engineDir(vA), "current/engine points at the vA release");
      check(await dataKept(), "the first stream is still there");
      const c = chains();
      check(c.ok, `audit chains intact: agent ${c.agent.count}, updater ${c.upd.count}`);
    });

    await scenario(`(5) agent ${vA} -> ${vB} with the restart command`, async () => {
      publishCatalog([entry("engine", releases[vB], "the good release"), entry("agent", releases[vB], "agent update")], [{ component: "engine", version: vC }, { component: "engine", version: vD }]);
      const before = (await getJson(`http://127.0.0.1:${AGENT_PORT}/o/hello`)).agentId;
      const { approval } = await approve("agent", "update", vB);
      const started = await startRun(approval.id);
      check(started.status === 202, `started (${started.status})`);
      const run = await runEnd(started.body.runId);
      for (const s of runSteps(run)) console.log(`     ${s}`);
      check(run.outcome === "done", `the run ends done (${run.outcome}${run.error ? `, ${run.error.code}: ${run.error.message}` : ""})`);
      const hello = await until("the agent after its update", async () => getJson(`http://127.0.0.1:${AGENT_PORT}/o/hello`), 30_000);
      check(hello.version === vB && hello.agentId === before, `the agent answers ${hello.version}, same agent id`);
      check(readPointer(INSTALL, "agent")?.includes(`/${vB}-`) ?? false, "current/agent points at the vB release");
      await login();
      const view = await agentCall("/o/updates", { cookie });
      const agentRow = view.body.components?.find((c: any) => c.id === "agent");
      check(agentRow?.installed?.version === vB, `the dashboard view shows the agent at ${agentRow?.installed?.version}`);
      check((await nodeStatus()).node?.version === vA, "the node was not touched (vA)");
      const c = chains();
      check(c.ok, `audit chains intact: agent ${c.agent.count}, updater ${c.upd.count}`);
    });
  } finally {
    console.log(`\nregistry: ${registryLog.length} requests, ${registryLog.filter((l) => l.endsWith(" 404")).length} not found; ${registryLog.filter((l) => l.includes(`${CODELOAD}/`)).length} archive fetches from ${CODELOAD} through the proxy (${codeloadProxy?.log.length ?? 0} tunnels)`);
    for (const l of registryLog.filter((l) => l.endsWith(" 404")).slice(0, 10)) console.log(`  ${l}`);
    if (results.some((r) => !r.ok)) {
      console.log(`\nnode log (end):\n${tail(NODE_LOG, 10)}\n${tail(NODE_JSONL, 20)}\n\nagent log (end):\n${tail(P("logs", "agent.log"), 20)}\n\nupdater log (end):\n${tail(P("logs", "updater.log"), 20)}`);
    }
    await cleanup();
  }
  console.log("\nresults:");
  for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  return results.length === 5 && results.every((r) => r.ok) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
