import { webcrypto } from "node:crypto";
import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import { createRequire } from "module";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { AGENT_DEFAULTS, AgentConfig, HostAccess, PROCESS_ACCESS, bindRefusal, loadAgentConfig, nodePath, nodeRefusal, parseCaps, startRefusal } from "../packages/agent/src/config";
import { CALLER_FAILURES_PER_SECOND, OwnerAuth, SIGNATURE_RESERVE, addOwner, loadOwners } from "../packages/agent/src/auth";
import { AuditBudget, AuditLog, auditSegments, ownersFromLog } from "../packages/agent/src/audit";
import { Collectors, linuxStartMs, pidAlive } from "../packages/agent/src/collect";
import { readPlainFile } from "../packages/agent/src/safefile";
import { execFile, execFileSync } from "child_process";
import { hash8, publicConfig, reduceConfig, reduceField, removePublicConfig, syncPublicConfig, writePublicConfig } from "../packages/agent/src/publicconfig";
import { MAX_CODES, summariseLog } from "../packages/agent/src/logs";
import { AGENT_ID_FILE, AgentServer, agentIdAt, nodeName } from "../packages/agent/src/server";
import { TxCounters } from "../packages/network/src/network/txcounters";
import { withoutVolatile } from "../packages/agent/src/proxy";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-test-"));

/** A host where the agent runs as its own user and cannot read the node's files */
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

const ownerKey = () => {
  const pair = new ActiveCrypto.KeyPair("ed25519");
  const keys = pair.generate();
  const publicPem = keys.pub.pkcs8pem.trim();
  return { pair, publicPem, keyHash: ActiveCrypto.keyHash(publicPem) };
};

describe("Node agent (activeagent)", () => {
  describe("config and bind address", () => {
    it("is off unless enabled is true", () => {
      const dir = tmp();
      expect(loadAgentConfig(path.join(dir, "missing.json")).enabled).to.equal(false);
      fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ enabled: "yes" }));
      expect(loadAgentConfig(path.join(dir, "c.json")).enabled).to.equal(false);
      fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ enabled: true }));
      expect(loadAgentConfig(path.join(dir, "c.json")).enabled).to.equal(true);
    });

    it("refuses allowHosts that is not an array of strings", () => {
      const dir = tmp();
      const file = path.join(dir, "c.json");
      for (const allowHosts of ["localhost:9443", [1], { a: "b" }, null]) {
        fs.writeFileSync(file, JSON.stringify({ enabled: true, allowHosts }));
        expect(() => loadAgentConfig(file), JSON.stringify(allowHosts)).to.throw("allowHosts");
      }
      fs.writeFileSync(file, JSON.stringify({ enabled: true, allowHosts: ["nodea.localhost:5265"] }));
      expect(loadAgentConfig(file).allowHosts).to.deep.equal(["nodea.localhost:5265"]);
    });

    it("loads the agent package only inside writeOwnerConfig, so the node starts without it", () => {
      const cli = fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/cli/cli.ts"), "utf8");
      expect(cli).to.not.match(/^import .*@activeledger\/activeagent/m);
      expect(cli).to.match(/try \{\s*const config = ActiveOptions\.fetch\(false\);/);
      const body = cli.slice(cli.indexOf("private static writeOwnerConfig"), cli.indexOf("private static async boot"));
      expect(body.indexOf("enabled !== true")).to.be.greaterThan(-1);
      expect(body.indexOf("enabled !== true")).to.be.lessThan(body.indexOf('require("@activeledger/activeagent")'));
      expect(body).to.include("fs.rmSync(");
    });

    it("stops a start on a bad agent id file before anything is written to the audit log", async () => {
      const nodeDir = tmp();
      fs.mkdirSync(path.join(nodeDir, "owner"));
      fs.mkdirSync(path.join(nodeDir, "agent"));
      fs.writeFileSync(path.join(nodeDir, "agent", AGENT_ID_FILE), "not-hex");
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir, port: 0 }, undefined, SEPARATE_USER);
      let err: any;
      try {
        await agent.listen();
      } catch (e) {
        err = e;
      }
      expect(String(err?.message ?? err)).to.include("hex");
      expect(fs.existsSync(path.join(nodeDir, "agent", "audit.jsonl"))).to.equal(false);
    });

    it("keeps the page from using an empty agent id for browser state", () => {
      const app = fs.readFileSync(path.join(__dirname, "../packages/agent/src/ui/app.js"), "utf8");
      expect(app).to.match(/const stateKey = \(name\) => \{\s*if \(!agentId\) throw/);
      expect(app).to.match(/if \(!agentId\) throw new Error\([^)]*\);\s*await idb\("readwrite", \(s\) => s\.put\(record, stateKey\("owner"\)\)\)/);
      expect(app).to.include("headCheck");
    });

    it("refuses a port of 0, a string port or one out of range in the config file", () => {
      const dir = tmp();
      const file = path.join(dir, "c.json");
      for (const port of [0, "5265", 70000, 1.5, -1, null]) {
        fs.writeFileSync(file, JSON.stringify({ enabled: true, port }));
        expect(() => loadAgentConfig(file), String(port)).to.throw("port");
      }
      fs.writeFileSync(file, JSON.stringify({ enabled: true, port: 5266 }));
      expect(loadAgentConfig(file).port).to.equal(5266);
    });

    it("listens on loopback by default and on a private address only when allowed, and only over HTTPS", () => {
      const tls = { ...AGENT_DEFAULTS.tls, mode: "self-signed" as const, hostnames: ["node.test"] };
      expect(AGENT_DEFAULTS.host).to.equal("127.0.0.1");
      // Off loopback without tls: refused, allowPrivateBind or not
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: true })).to.include("tls is off");
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: true, tls: AGENT_DEFAULTS.tls })).to.include("tls is off");
      expect(bindRefusal({ host: "127.0.0.1", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "::1", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "localhost", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "0.0.0.0", allowPrivateBind: false })).to.be.a("string");
      expect(bindRefusal({ host: "0.0.0.0", allowPrivateBind: true, tls })).to.be.a("string");
      expect(bindRefusal({ host: "::", allowPrivateBind: true, tls })).to.be.a("string");
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: false, tls })).to.be.a("string");
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: true, tls })).to.equal(undefined);
      expect(bindRefusal({ host: "192.168.0.4", allowPrivateBind: true, tls })).to.equal(undefined);
      expect(bindRefusal({ host: "172.20.0.1", allowPrivateBind: true, tls })).to.equal(undefined);
      expect(bindRefusal({ host: "100.100.1.1", allowPrivateBind: true, tls })).to.equal(undefined);
      expect(bindRefusal({ host: "fd12:3456::1", allowPrivateBind: true, tls })).to.equal(undefined);
      expect(bindRefusal({ host: "172.32.0.1", allowPrivateBind: true, tls })).to.be.a("string");
      expect(bindRefusal({ host: "8.8.8.8", allowPrivateBind: true, tls })).to.be.a("string");
    });

    it("reads the node on this machine only", () => {
      expect(nodeRefusal({ node: "http://127.0.0.1:5260" })).to.equal(undefined);
      expect(nodeRefusal({ node: "http://10.0.0.2:5260" })).to.be.a("string");
      expect(nodeRefusal({ node: "http://u:p@127.0.0.1:5260" })).to.be.a("string");
      expect(nodeRefusal({ node: "file:///etc" })).to.be.a("string");
    });

    it("refuses to start on a public address", async () => {
      const dir = tmp();
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, host: "0.0.0.0", port: 0 }, undefined, SEPARATE_USER);
      let caught: any;
      await agent.listen().catch((e) => (caught = e));
      expect(caught).to.be.instanceOf(Error);
    });

    it("listen() refuses when enabled is false, whoever calls it", async () => {
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: false, nodeDir: tmp(), port: 0 }, undefined, SEPARATE_USER);
      let caught: any;
      await agent.listen().catch((e) => (caught = e));
      expect(String(caught?.message)).to.include("off");
    });

    it("refuses to start as root, or where the agent's user can read the node's identity or config or change the owners file", () => {
      const config = { ...AGENT_DEFAULTS, enabled: true, nodeDir: "/node" };
      expect(startRefusal(config, SEPARATE_USER)).to.equal(undefined);
      expect(startRefusal(config, { ...SEPARATE_USER, uid: () => 0 })).to.include("root");
      expect(startRefusal(config, { ...SEPARATE_USER, canRead: (f) => f === "/node/.identity" })).to.include("identity");
      expect(startRefusal(config, { ...SEPARATE_USER, canRead: (f) => f === "/node/config.json" })).to.include("config");
      expect(startRefusal(config, { ...SEPARATE_USER, canWrite: (f) => f === "/node/owner/owners.json" })).to.include("owners");
      expect(startRefusal(config, { ...SEPARATE_USER, canWrite: (f) => f === "/node/owner" })).to.include("owners");
      // With the real file checks: this test's user wrote config.json, so it can read it
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "config.json"), "{}");
      expect(startRefusal({ ...config, nodeDir: dir, identity: "" }, { ...PROCESS_ACCESS, uid: () => 1001, groups: () => ["al-agent"], platform: () => "linux", status: () => "CapEff:\t0\n" })).to.include("config");
    });
  });

  describe("start check", () => {
    const config = { ...AGENT_DEFAULTS, enabled: true, nodeDir: "/node" };
    it("creates no audit folder until a start passes the checks, and names a folder it cannot make", async () => {
      const dir = tmp();
      const asRoot = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, port: 0 }, undefined, { ...SEPARATE_USER, uid: () => 0 });
      let caught: any;
      await asRoot.listen().catch((e) => (caught = e));
      expect(String(caught?.message)).to.include("root");
      expect(fs.readdirSync(dir)).to.deep.equal([]);
      const missing = path.join(dir, "no-such-node");
      const wrong = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: missing, port: 0 }, undefined, { ...SEPARATE_USER, exists: (f) => !f.startsWith(missing) });
      caught = undefined;
      await wrong.listen().catch((e) => (caught = e));
      expect(String(caught?.message)).to.include("was not found");
      expect(fs.existsSync(missing)).to.equal(false);
      fs.writeFileSync(path.join(dir, "a-file"), "");
      const log = new AuditLog(path.join(dir, "a-file", "agent", "audit.jsonl"));
      expect(() => log.append({ owner: { keyHash: null }, action: "x", result: "ok" })).to.throw(/audit folder .* cannot be created/);
    });


    it("refuses when an identity or config path is not found, unless the path is set to empty", () => {
      const missing = { ...SEPARATE_USER, exists: (f: string) => f !== "/node/.identity" };
      expect(startRefusal(config, missing)).to.include("was not found");
      expect(startRefusal({ ...config, identity: "" }, missing)).to.equal(undefined);
      expect(startRefusal({ ...config, nodeDir: "/nowhere" }, { ...SEPARATE_USER, exists: () => false })).to.include("was not found");
    });

    it("refuses when the node folder or its parent is writable, the group is missing, or the public config cannot be read", () => {
      expect(startRefusal(config, { ...SEPARATE_USER, canWrite: (f) => f === "/node" })).to.include("writable");
      expect(startRefusal(config, { ...SEPARATE_USER, canWrite: (f) => f === "/" })).to.include("writable");
      expect(startRefusal(config, { ...SEPARATE_USER, groups: () => ["users"] })).to.include("al-agent");
      expect(startRefusal({ ...config, group: "" }, { ...SEPARATE_USER, groups: () => [] })).to.equal(undefined);
      const unreadable = { ...SEPARATE_USER, canRead: () => false };
      expect(startRefusal(config, unreadable)).to.include("public config");
      // Not yet written by the node: not a refusal
      expect(startRefusal(config, { ...unreadable, exists: (f: string) => f !== "/node/owner/config.public.json" })).to.equal(undefined);
    });
  });

  describe("owner keys and signed requests", () => {
    const binding = { method: "GET", host: "127.0.0.1:5265", path: "/o/status", body: "" };

    it("pins owners by the hash of their key and drops an entry whose hash does not match", () => {
      const dir = tmp();
      const file = path.join(dir, "owners.json");
      const a = ownerKey();
      const entry = addOwner(file, { label: "a", type: "ed25519", publicPem: a.publicPem + "\r\n" });
      expect(entry.keyHash).to.equal(a.keyHash);
      expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      raw.owners.push({ label: "b", keyHash: "0".repeat(64), type: "ed25519", publicPem: ownerKey().publicPem, roles: ["read"] });
      fs.writeFileSync(file, JSON.stringify(raw));
      expect(loadOwners(file).map((o) => o.label)).to.deep.equal(["a"]);
    });

    it("writes the owners file through a new random temporary file, never through a link at a fixed name", () => {
      const dir = tmp();
      const file = path.join(dir, "owners.json");
      const target = path.join(dir, "target.txt");
      fs.writeFileSync(target, "untouched");
      fs.symlinkSync(target, `${file}.tmp`);
      addOwner(file, { label: "a", type: "ed25519", publicPem: ownerKey().publicPem });
      addOwner(file, { label: "b", type: "ed25519", publicPem: ownerKey().publicPem });
      expect(fs.readFileSync(target, "utf8")).to.equal("untouched");
      expect(fs.lstatSync(file).isFile()).to.equal(true);
      expect(loadOwners(file)).to.have.length(2);
      expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp") && n !== "owners.json.tmp")).to.deep.equal([]);
    });

    it("accepts a signed request once, and refuses a changed or replayed one", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      let now = 1_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now, true);
      const ts = now + 10;
      now += 20;
      const signature = ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding);
      const headers = { key: a.keyHash, timestamp: String(ts), signature };

      expect(auth.check(headers, { ...binding, path: "/o/config" }).ok).to.equal(false);
      expect(auth.check(headers, { ...binding, host: "other:5265" }).ok).to.equal(false);
      expect(auth.check(headers, { ...binding, method: "POST" }).ok).to.equal(false);
      expect(auth.check(headers, { ...binding, body: "x" }).ok).to.equal(false);
      expect(auth.check(headers, binding).ok).to.equal(true);
      const again = auth.check(headers, binding);
      expect(again.ok).to.equal(false);
      expect((again as any).reason).to.equal("request already used");
    });

    it("counts only requests that reach the signature check; strangers naming a key cannot stop its owner at a known address", () => {
      const a = ownerKey();
      const owners = [{ label: "o", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      let now = 9_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now, true, { perKey: 12, all: 500 });
      const owner = { address: "198.51.100.10", prefix: "198.51.100.10" };
      const signed = (ts: number) => ({ key: a.keyHash, timestamp: String(ts), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding) });
      // Unpinned keys, old timestamps and garbage headers touch no budget
      const stranger = ownerKey();
      for (let i = 0; i < 1000; i++) {
        auth.check({ key: stranger.keyHash, timestamp: String(now + i), signature: "x" }, binding, "read", { address: "203.0.113.1", prefix: "203.0.113.1" });
        auth.check({ key: a.keyHash, timestamp: String(now - 120_000), signature: "x" }, binding, "read", { address: "203.0.113.1", prefix: "203.0.113.1" });
      }
      expect(auth.check(signed(now + 1), binding, "read", owner).ok).to.equal(true);
      now += 1000;
      // Strangers naming the owner's key: each prefix has CALLER_FAILURES_PER_SECOND failures, together they use the key's general budget
      const strangers = Array.from({ length: 100 }, (_, i) => ({ address: `203.0.113.${i}`, prefix: `203.0.113.${i}` }));
      let checked = 0;
      for (const c of strangers) for (let i = 0; i < 10; i++) if ((auth.check({ key: a.keyHash, timestamp: String(now + i), signature: "x" }, binding, "read", c) as any).status === 401) checked++;
      expect(checked).to.equal(12 - SIGNATURE_RESERVE);
      // A new address is refused, but the owner's address (signed in the last hour) uses the reserve
      expect((auth.check(signed(now + 50), binding, "read", { address: "192.0.2.1", prefix: "192.0.2.1" }) as any).status).to.equal(503);
      expect(auth.check(signed(now + 51), binding, "read", owner).ok).to.equal(true);
      expect(auth.check(signed(now + 52), binding, "read", { address: "192.0.2.2", prefix: "192.0.2.2", known: true }).ok).to.equal(true);
      // One prefix's failures are capped on their own
      const roomy = new OwnerAuth(() => owners, 60, () => now, true, { perKey: 100, all: 500 });
      const one = Array.from({ length: 8 }, (_, i) => (roomy.check({ key: a.keyHash, timestamp: String(now + i), signature: "x" }, binding, "read", strangers[0]) as any).status);
      expect(one.filter((x) => x === 401)).to.have.length(CALLER_FAILURES_PER_SECOND);
      expect(roomy.check(signed(now + 60), binding, "read", strangers[1]).ok).to.equal(true);
    });

    it("refuses a key and time already used before checking the signature", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      const now = 7_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now, true);
      const signature = ActiveCrypto.signBoundRequest(a.pair, a.keyHash, now, binding);
      expect(auth.check({ key: a.keyHash, timestamp: String(now), signature }, binding).ok).to.equal(true);
      // A signature that would not verify is refused as used: the check came first
      expect((auth.check({ key: a.keyHash, timestamp: String(now), signature: "not-a-signature" }, binding) as any).reason).to.equal("request already used");
    });

    it("refuses missing headers, unknown keys, old timestamps and timestamps from before the start", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      let now = 5_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now, true);
      const sign = (ts: number) => ({ key: a.keyHash, timestamp: String(ts), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding) });

      expect((auth.check({}, binding) as any).status).to.equal(401);
      const other = ownerKey();
      expect(
        auth.check({ key: other.keyHash, timestamp: String(now), signature: ActiveCrypto.signBoundRequest(other.pair, other.keyHash, now, binding) }, binding).ok
      ).to.equal(false);
      expect((auth.check(sign(now - 1), binding) as any).reason).to.equal("timestamp before the agent started");
      const late = sign(now + 1);
      now += 61_000;
      expect((auth.check(late, binding) as any).reason).to.equal("bad signature or timestamp");
    });

    it("refuses the version 1 signature unless it is switched on, and any version it does not know", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      const now = 7_000_000;
      const ts = now + 1;
      const v1 = { key: a.keyHash, timestamp: String(ts), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding) };
      const v2 = { key: a.keyHash, timestamp: String(ts + 1), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts + 1, binding, 2), version: "2" };
      const auth = new OwnerAuth(() => owners, 60, () => now);
      expect((auth.check(v1, binding) as any).reason).to.equal("signature version 1 is not accepted");
      const ok = auth.check(v2, binding);
      expect(ok.ok && ok.sigVersion).to.equal(2);
      expect((auth.check({ ...v2, version: "3" }, binding) as any).reason).to.equal("unknown signature version");
      const legacy = new OwnerAuth(() => owners, 60, () => now, true);
      const accepted = legacy.check(v1, binding);
      expect(accepted.ok && accepted.sigVersion).to.equal(1);
      expect((legacy.check({ ...v2, version: "3" }, binding) as any).reason).to.equal("unknown signature version");
    });

    it("needs the role a route asks for", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      const now = 9_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now, true);
      const ts = now + 1;
      const r = auth.check({ key: a.keyHash, timestamp: String(ts), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding) }, binding, "approve");
      expect(r.ok).to.equal(false);
      expect((r as any).status).to.equal(403);
    });
  });

  describe("audit log", () => {
    it("pages back over rotated segments, one file at a time, and ends where the archive begins", () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-audit-page-")), "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 2000 });
      for (let i = 1; i <= 700; i++) log.append({ owner: { label: "a", keyHash: null }, action: i % 10 ? "read" : "event", result: i });
      const walk = (events: boolean, limit: number) => {
        const seqs: number[] = [];
        let before: number | undefined;
        for (let i = 0; i < 2000; i++) {
          const p = log.page(before, limit, events);
          seqs.unshift(...p.entries.map((e) => e.seq));
          if (p.next === null) return seqs;
          expect(p.next).to.be.lessThan(before ?? Infinity);
          before = p.next;
        }
        throw new Error("did not end");
      };
      expect(walk(false, 7)).to.deep.equal(Array.from({ length: 700 }, (_, i) => i + 1));
      expect(walk(true, 100)).to.deep.equal(Array.from({ length: 70 }, (_, i) => (i + 1) * 10));
      const segments = auditSegments(file);
      for (const f of segments.slice(0, 5)) fs.rmSync(f);
      const left = Number(segments[4].slice(-12)) + 1;
      expect(walk(false, 50)[0]).to.equal(left);
    }).timeout(20000);

    it("rebuilds the owners from the chained owners.snapshot forward, reading back only to it, and never from the checkpoint", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 600 });
      const add = (action: string, label: string, c: string) => log.append({ owner: { keyHash: null }, action, result: "ok", subject: { label, keyHash: c.repeat(64) } });
      add("owner.add", "a", "a");
      for (let i = 0; i < 10; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      add("owner.add", "b", "b");
      add("owner.remove", "a", "a");
      const full = ownersFromLog(file);
      expect([...full.logged.keys()]).to.deep.equal(["b".repeat(64)]);
      expect(full.filesRead).to.equal(auditSegments(file).length + 1);
      log.append({ owner: { keyHash: null }, action: "owners.snapshot", result: "ok", summary: { owners: [{ keyHash: "b".repeat(64), label: "b" }], confirms: [] } });
      add("owner.confirm", "b", "b");
      log.read(undefined, 1);
      log.verifyIncremental(`${file}.verified`);
      // A checkpoint someone edited changes nothing: owners are never read from it
      fs.writeFileSync(`${file}.verified`, JSON.stringify({ x: { owners: [{ action: "owner.add", subject: { keyHash: "e".repeat(64), label: "evil" } }] } }));
      const fromSnapshot = ownersFromLog(file);
      expect([...fromSnapshot.logged]).to.deep.equal([...full.logged]);
      expect([...fromSnapshot.confirms]).to.deep.equal(["b".repeat(64)]);
      expect(fromSnapshot.filesRead).to.be.lessThan(full.filesRead);
      expect(log.verifyIncremental(`${file}.verified`).ok).to.equal(AuditLog.verify(file).chain.ok);
    });

    it("writes audit.size once a day when the log passes auditWarnBytes, and shows it in status", () => {
      const d = tmp();
      let now = Date.parse("2026-12-22T10:00:00Z");
      const config = { ...AGENT_DEFAULTS, enabled: true, nodeDir: d, auditWarnBytes: 1024 * 1024 };
      const agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => now });
      const file = nodePath(config, config.audit);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.000000000001`, "x".repeat(1024 * 1024 + 1));
      agent.checkAuditSize();
      expect(agent.auditSize.over).to.equal(true);
      now += 60_000;
      agent.checkAuditSize();
      const warnings = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e: any) => e.action === "audit.size");
      expect(warnings).to.have.length(1);
      expect(warnings[0].detail).to.include("archive verified segments");
    });

    it("carries the checkpoint through its own rotations without walking the segments again", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 600 });
      log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      log.read(undefined, 1);
      const walks: string[] = [];
      const readFrom = (log as any).readFrom.bind(log);
      (log as any).readFrom = (f: string, offset: number, line: number, walker: any) => {
        if (f !== file && offset === 0) walks.push(path.basename(f));
        return readFrom(f, offset, line, walker);
      };
      while (auditSegments(file).length < 36) {
        log.append({ owner: { keyHash: null }, action: "read", result: 200 });
        log.read(undefined, 1);
      }
      const r = log.read(undefined, 1);
      expect(walks).to.deep.equal([]);
      expect(r.chain.ok).to.equal(true);
      expect(r.chain.count).to.equal(AuditLog.verify(file).chain.count);
      // A change made outside still starts a whole walk
      fs.appendFileSync(file, "");
      fs.utimesSync(file, new Date(), new Date(Date.now() - 5000));
      log.read(undefined, 1);
      expect(walks.length).to.be.greaterThan(0);
    });

    it("start checks with the checkpoints, and a segment it cannot read is a broken chain, not an end of the process", () => {
      const dir = tmp();
      const file = path.join(dir, "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 600 });
      for (let i = 0; i < 20; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      expect(log.verifyIncremental(`${file}.verified`).ok).to.equal(true);
      let incremental = 0;
      const again = new AuditLog(file, { maxBytes: 600 }) as any;
      const verifyIncremental = again.verifyIncremental.bind(again);
      again.verifyIncremental = (...a: any[]) => (incremental++, verifyIncremental(...a));
      expect(again.start(new Date(), `${file}.verified`).ok).to.equal(true);
      expect(incremental).to.equal(1);
      // A hard link to a sealed segment: read as a plain file with one link, it is refused
      fs.linkSync(auditSegments(file)[0], path.join(dir, "elsewhere"));
      const chain = new AuditLog(file).start(new Date(), `${file}.verified-2`);
      expect(chain.ok).to.equal(false);
      expect(chain.breaks[0].reason).to.include("not checked");
      const agent = new AgentServer({ ...AGENT_DEFAULTS, nodeDir: dir, audit: "audit.jsonl" });
      expect(agent.runFullVerify().ok).to.equal(false);
      expect(agent.fullVerify!.chain.ok).to.equal(false);
    });

    it("chains entries, continues after a reopen, and reports an edited or removed line", () => {
      const dir = tmp();
      const file = path.join(dir, "audit", "audit.jsonl");
      const log = new AuditLog(file);
      log.append({ owner: { label: "a", keyHash: "h".repeat(64) }, action: "read", request: { method: "GET", path: "/o/status" }, result: 200 });
      log.append({ owner: { label: "a", keyHash: "h".repeat(64) }, action: "read", request: { method: "GET", path: "/o/config" }, result: 200 });
      expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
      const reopened = new AuditLog(file);
      const third = reopened.append({ owner: { keyHash: null }, action: "refused", result: 401 });
      expect(third.seq).to.equal(3);
      const good = AuditLog.verify(file);
      expect(good.chain.ok).to.equal(true);
      expect(good.chain.count).to.equal(3);
      expect(good.entries[0].owner.keyHash).to.equal("h".repeat(64));
      expect(reopened.read(undefined, 1).entries.map((e) => e.seq)).to.deep.equal([3]);
      expect(reopened.read(1, 10).entries.map((e) => e.seq)).to.deep.equal([2, 3]);

      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      fs.writeFileSync(file, [lines[0], lines[1].replace("/o/config", "/o/other"), lines[2]].join("\n") + "\n");
      const edited = AuditLog.verify(file).chain;
      expect(edited.ok).to.equal(false);
      expect(edited.breaks.map((b) => b.line)).to.deep.equal([2]);
      // Still returned, with the entries after the break
      expect(AuditLog.verify(file).entries.map((e) => e.seq)).to.deep.equal([1, 2, 3]);

      fs.writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
      expect(AuditLog.verify(file).chain.ok).to.equal(false);
    });

    it("keeps one chain when two handles append to the same file", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const agentLog = new AuditLog(file);
      const cli = new AuditLog(file);
      agentLog.append({ owner: { keyHash: null }, action: "read", result: 200 });
      cli.append({ owner: { label: "agent", keyHash: null }, action: "owner.add", result: "ok" });
      agentLog.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const { chain, entries } = AuditLog.verify(file);
      expect(chain.ok).to.equal(true);
      expect(entries.map((e) => e.seq)).to.deep.equal([1, 2, 3]);
      expect(fs.existsSync(file + ".lock")).to.equal(false);
    });

    it("keeps one chain with appenders in separate processes that start together", async function () {
      this.timeout(120000);
      const dir = tmp();
      const file = path.join(dir, "audit.jsonl");
      const barrier = path.join(dir, "go");
      const auditSrc = path.join(__dirname, "../packages/agent/src/audit.ts");
      // Each writer waits for the barrier file, then appends 500 entries
      const script = `const fs = require("fs"); const { AuditLog } = require(${JSON.stringify(auditSrc)}); const log = new AuditLog(${JSON.stringify(file)}); while (!fs.existsSync(${JSON.stringify(barrier)})) {} for (let i = 0; i < 500; i++) log.append({ owner: { keyHash: null }, action: "read", result: process.pid });`;
      const run = () =>
        new Promise<void>((resolve, reject) =>
          execFile(process.execPath, ["--import", "tsx", "-e", script], { cwd: path.join(__dirname, "..") }, (e, _o, err) => (e ? reject(new Error(err || String(e))) : resolve()))
        );
      const writers = Promise.all([run(), run()]);
      await new Promise((r) => setTimeout(r, 3000));
      fs.writeFileSync(barrier, "");
      await writers;
      const { chain, entries } = AuditLog.verify(file);
      expect(chain.breaks).to.deep.equal([]);
      expect(entries).to.have.length(1000);
      expect(new Set(entries.map((e) => e.result)).size).to.equal(2);
    });

    it("takes over a lock whose holder has gone or that cannot be read, and fails at once on a live one", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const lock = `${file}.lock`;
      const entry = { owner: { keyHash: null }, action: "read", result: 200 };
      // Held by a process that is not running
      fs.writeFileSync(lock, "4194303");
      expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(1);
      expect(fs.existsSync(lock)).to.equal(false);
      // Old and not readable (as a root-owned 0600 lock is to the agent's user)
      fs.writeFileSync(lock, String(process.pid), { mode: 0o000 });
      const old = new Date(Date.now() - 60000);
      fs.utimesSync(lock, old, old);
      expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(2);
      // Held by a live process and recent: the append throws at once, or after the timeout
      fs.writeFileSync(lock, String(process.ppid));
      const started = Date.now();
      expect(() => new AuditLog(file, { lockTimeoutMs: 0 }).append(entry)).to.throw("locked");
      expect(Date.now() - started).to.be.lessThan(100);
      expect(() => new AuditLog(file, { lockTimeoutMs: 80 }).append(entry)).to.throw("locked");
      expect(Date.now() - started).to.be.lessThan(1000);
      fs.rmSync(lock);
      // Our own pid (a container's pid 1 is reused after a restart): the lock is left over, not held
      fs.writeFileSync(lock, String(process.pid));
      expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(3);
    });

    it("takes over an empty or unreadable lock after a short grace, and another user's lock once it is not recent", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const lock = `${file}.lock`;
      const entry = { owner: { keyHash: null }, action: "read", result: 200 };
      const age = (ms: number) => {
        const t = new Date(Date.now() - ms);
        fs.utimesSync(lock, t, t);
      };
      fs.writeFileSync(lock, "");
      expect(() => new AuditLog(file, { lockTimeoutMs: 0 }).append(entry)).to.throw("locked");
      age(3000);
      expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(1);
      fs.writeFileSync(lock, "not a pid");
      age(3000);
      expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(2);
      // pid 1 belongs to another user here (EPERM) unless the tests run as root
      if (process.getuid?.() !== 0) {
        fs.writeFileSync(lock, "1");
        expect(() => new AuditLog(file, { lockTimeoutMs: 0 }).append(entry)).to.throw("locked");
        age(6000);
        expect(new AuditLog(file, { lockTimeoutMs: 0 }).append(entry).seq).to.equal(3);
      }
    });

    it("does not follow a link or use a file with more than one link, for a write or a cut", () => {
      const dir = tmp();
      const target = path.join(dir, "target.txt");
      const entry = { owner: { keyHash: null }, action: "read", result: 200 };

      fs.writeFileSync(target, "untouched");
      const linked = path.join(dir, "linked.jsonl");
      fs.symlinkSync(target, linked);
      expect(() => new AuditLog(linked).append(entry)).to.throw();
      expect(fs.readFileSync(target, "utf8")).to.equal("untouched");

      // A torn line in the target would be cut through the link
      fs.writeFileSync(target, "torn line without a newline");
      expect(() => new AuditLog(linked).start()).to.throw();
      expect(fs.readFileSync(target, "utf8")).to.equal("torn line without a newline");

      const hard = path.join(dir, "hard.jsonl");
      fs.linkSync(target, hard);
      expect(() => new AuditLog(hard).append(entry)).to.throw("one link");
      expect(fs.readFileSync(target, "utf8")).to.equal("torn line without a newline");

      // A new file is the agent's own: mode 0600, one link, and never chowned
      const fresh = path.join(dir, "fresh.jsonl");
      new AuditLog(fresh).append(entry);
      expect(fs.statSync(fresh).mode & 0o777).to.equal(0o600);
    });

    it("reads entries older than those held without the segments named at or below the start, and stops at the limit", function () {
      this.timeout(30000);
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 20000 });
      for (let i = 0; i < 700; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const segments = auditSegments(file);
      expect(segments.length).to.be.greaterThan(2);
      // A segment whose last seq is at or below `after` is not opened
      fs.writeFileSync(segments[0], "not a log\n");
      expect(log.read(150, 3).entries.map((e) => e.seq)).to.deep.equal([151, 152, 153]);
    });

    it("cuts an incomplete last line at start, writes a recovered entry and the start check", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file);
      log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      fs.appendFileSync(file, '{"seq":3,"time":"2026-12-21T00:00:00.000Z","owner":{"keyH');
      const chain = new AuditLog(file).start();
      expect(chain.ok).to.equal(true);
      const { entries, chain: after } = AuditLog.verify(file);
      expect(after.ok).to.equal(true);
      expect(entries.map((e) => e.action)).to.deep.equal(["read", "read", "recovered", "start"]);
      expect(entries[3].result).to.equal("chain intact");
    });

    it("checks the whole chain again after an edit in place of the same size, and sees it broken before the next write hides it", async () => {
      const nodeDir = tmp();
      fs.mkdirSync(path.join(nodeDir, "owner"));
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir, port: 0 }, undefined, SEPARATE_USER);
      const file = path.join(nodeDir, "agent", "audit.jsonl");
      for (let i = 0; i < 3; i++) agent.audit.append({ owner: { keyHash: null }, action: "read", result: 200, detail: "abc" });
      expect(agent.chainBroken()).to.equal(false);
      expect(agent.audit.changedOutside()).to.equal(false);
      agent.audit.append({ owner: { keyHash: null }, action: "read", result: 200, detail: "abc" });
      expect(agent.audit.changedOutside()).to.equal(false);
      await new Promise((r) => setTimeout(r, 20));
      const text = fs.readFileSync(file, "utf8");
      const edited = text.replace('"detail":"abc"', '"detail":"abd"');
      expect(edited.length).to.equal(text.length);
      const ino = fs.statSync(file).ino;
      fs.writeFileSync(file, edited);
      expect(fs.statSync(file).ino).to.equal(ino);
      expect(agent.audit.changedOutside()).to.equal(true);
      agent.audit.append({ owner: { keyHash: null }, action: "read", result: 200 });
      expect(agent.chainBroken()).to.equal(true);
      expect(agent.audit.check().ok).to.equal(false);
    });

    it("lines cut from the end still verify; the head the page keeps goes backwards", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file);
      for (let i = 0; i < 5; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const before = log.read(undefined, 10).chain.head!;
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      fs.writeFileSync(file, lines.slice(0, 3).join("\n") + "\n");
      const after = new AuditLog(file).read(undefined, 10).chain;
      expect(after.ok).to.equal(true);
      expect(after.head!.seq).to.be.lessThan(before.seq);
    });

    it("rotates to chained segments and reads only what was added since the checkpoint", () => {
      const file = path.join(tmp(), "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 1500 });
      for (let i = 0; i < 30; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const segments = auditSegments(file);
      expect(segments.length).to.be.greaterThan(2);
      const firstOfCurrent = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
      const lastOfSegment = fs.readFileSync(segments[segments.length - 1], "utf8").trim().split("\n").pop()!;
      expect(firstOfCurrent.prev).to.equal(JSON.parse(lastOfSegment).hash);
      expect(AuditLog.verify(file).chain).to.include({ ok: true, count: 30 });

      expect(log.read(undefined, 5).chain.count).to.equal(30);
      // An edit to a sealed segment is found by audit-verify, the start check and the hourly check;
      // the checkpoint read carries on through the agent's own rotations without reading old segments again
      const old = fs.readFileSync(segments[0], "utf8").replace('"result":200', '"result":201');
      fs.writeFileSync(segments[0], old);
      for (let i = 0; i < 30; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const r = log.read(undefined, 5);
      expect(r.chain).to.include({ count: 60 });
      expect(log.verifyIncremental(`${file}.verified`).ok).to.equal(false);
      expect(r.entries.map((e) => e.seq)).to.deep.equal([56, 57, 58, 59, 60]);
      expect(log.read(40, 2).entries.map((e) => e.seq)).to.deep.equal([41, 42]);
      expect(AuditLog.verify(file).chain.ok).to.equal(false);
    });
  });

  describe("public config", () => {
    const config = {
      build: 51300,
      chain: { id: 7 },
      host: "203.0.113.5:5260",
      remote: false,
      debug: false,
      p2pStream: true,
      security: {
        adminToken: "token-value-not-for-output",
        signedConsensus: true,
        hardenedKeys: false,
        contractIsolation: "inprocess",
        contractEgress: { storage: "deny" },
        deploy: { allowlist: ["key-one", "key-two"] },
      },
      db: {
        selfhost: { host: "127.0.0.1", port: "5259" },
        url: "http://user:dbpass-not-for-output@127.0.0.1:5259",
        database: "activeledger",
        event: "activeledgerevents",
        error: "activeledgererrors",
      },
      consensus: { reached: 60 },
      neighbourhood: [{ identity: "ident-not-for-output", host: "198.51.100.7", port: 5260 }],
      identity: "./.identity",
      dashboard: { enabled: true, exposeVolatile: false },
    };

    it("never carries hosts, keys, tokens or credentials", () => {
      const text = JSON.stringify(publicConfig(config));
      for (const secret of ["token-value-not-for-output", "dbpass-not-for-output", "ident-not-for-output", "198.51.100.7", "203.0.113.5", "key-one", ".identity"]) {
        expect(text, secret).to.not.include(secret);
      }
    });

    it("shows values, lengths, counts and 8-hex hashes only", () => {
      const pub = publicConfig(config);
      expect(pub.fingerprint).to.match(/^[0-9a-f]{8}$/);
      expect(pub.fields["build"]).to.equal(51300);
      expect(pub.fields["chain.id"]).to.equal(7);
      expect(pub.fields["security.*"]).to.deep.equal({ hardenedKeys: false, signedConsensus: true });
      expect(pub.fields["security.deploy.allowlist"]).to.deep.equal({ length: 2, hash8: hash8(["key-one", "key-two"]) });
      expect(pub.fields["neighbourhood"]).to.equal(1);
      expect(pub.fields["hybrid"]).to.equal(false);
      expect(pub.node).to.deep.equal({ build: 51300, chain: 7, port: 5260 });
      expect(pub.store).to.deep.equal({ port: 5259, databases: ["activeledger", "activeledgerevents", "activeledgererrors"], events: "activeledgerevents" });
      expect(pub.dashboard.exposeVolatile).to.equal(false);
    });

    it("never shows a secret-named path as a value, whatever the field list asks", () => {
      expect(reduceField(config, { path: "security.adminToken", as: "value" })).to.equal("[not shown]");
      expect(reduceField(config, { path: "db.url", as: "value" })).to.equal("[not shown]");
      expect(reduceField(config, { path: "neighbourhood", as: "sorted-names" })).to.equal("[not shown]");
      expect(reduceField(config, { path: "neighbourhood", as: "count+hash8" })).to.deep.equal({ count: 1 });
      expect(reduceField({ list: ["a", "10.0.0.1", "h:5260", "http://x", "b"] }, { path: "list", as: "sorted-names" })).to.deep.equal(["a", "b"]);
      expect(reduceConfig({ a: { b: 1 } }, [{ path: "a", as: "count" }, { path: "a", as: "keys" }])).to.deep.equal({ a: 1, "a:keys": ["b"] });
    });

    it("shows no key names under an address-named path", () => {
      const cfg = { neighbourhood: { "198.51.100.7": 1 }, security: { a: 1 }, peers: { host_x: 1 } };
      expect(reduceField(cfg, { path: "neighbourhood", as: "keys" })).to.equal("[not shown]");
      expect(reduceField(cfg, { path: "peers", as: "keys" })).to.equal("[not shown]");
      expect(reduceField(cfg, { path: "security", as: "keys" })).to.deep.equal(["a"]);
    });

    it("shows a secret-named path as present only: no length and no hash", () => {
      const c = { security: { adminToken: "abc", hardenedKeys: true }, db: { password: "pw" }, seed: [1, 2], cert: "x", auth: { a: 1 } };
      for (const p of ["security.adminToken", "db.password", "seed", "cert", "auth"]) {
        expect(reduceField(c, { path: p, as: "present" }), p).to.equal(true);
        for (const as of ["value", "length", "count", "length+hash8", "count+hash8", "sorted-names", "keys", "booleans"] as const) {
          const out = JSON.stringify(reduceField(c, { path: p, as }) ?? null);
          expect(out, `${p} ${as}`).to.not.match(/hash8|\d/);
        }
      }
      expect(JSON.stringify(reduceConfig(c, [{ path: "security.adminToken", as: "length+hash8" }]))).to.not.include("hash8");
    });

    it("is written whole, mode 0640", () => {
      const dir = tmp();
      const file = writePublicConfig(config, path.join(dir, "owner", "config.public.json"));
      expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).schema).to.equal(1);
      expect(fs.readdirSync(path.dirname(file))).to.deep.equal(["config.addresses.json", "config.public.json"]);
    });
  });

  describe("files the agent reads from the node's folders", () => {
    it("reads a plain file and refuses a link, a FIFO, a file with two links, or one over the cap", () => {
      const dir = tmp();
      const good = path.join(dir, "owners.json");
      fs.writeFileSync(good, '{"owners":[]}');
      expect(readPlainFile(good)).to.equal('{"owners":[]}');
      const link = path.join(dir, "link.json");
      fs.symlinkSync(good, link);
      expect(() => readPlainFile(link)).to.throw();
      const fifo = path.join(dir, "fifo.json");
      execFileSync("mkfifo", [fifo]);
      expect(() => readPlainFile(fifo)).to.throw("not a plain file");
      const hard = path.join(dir, "hard.json");
      fs.linkSync(good, hard);
      expect(() => readPlainFile(good)).to.throw("one link");
      const big = path.join(dir, "big.json");
      fs.writeFileSync(big, "x".repeat(2048));
      expect(() => readPlainFile(big, 1024)).to.throw("larger");
      expect(() => readPlainFile("/dev/zero")).to.throw();
    });

    it("pins no one from an owners file that is a link, a FIFO or oversized, and the public config reads the same way", () => {
      const dir = tmp();
      const real = path.join(dir, "real.json");
      addOwner(real, { label: "a", type: "ed25519", publicPem: ownerKey().publicPem });
      const link = path.join(dir, "owners.json");
      fs.symlinkSync(real, link);
      expect(() => loadOwners(link)).to.throw();
      const fifo = path.join(dir, "fifo-owners.json");
      execFileSync("mkfifo", [fifo]);
      expect(() => loadOwners(fifo)).to.throw();
      const big = path.join(dir, "big-owners.json");
      fs.writeFileSync(big, JSON.stringify({ owners: [], pad: "x".repeat(2 * 1024 * 1024) }));
      expect(() => loadOwners(big)).to.throw("larger");
      const nodeDir = tmp();
      fs.mkdirSync(path.join(nodeDir, "owner"));
      const target = path.join(nodeDir, "target.json");
      writePublicConfig({ build: 1, dashboard: { enabled: true, exposeVolatile: true } }, target);
      fs.symlinkSync(target, path.join(nodeDir, "owner", "config.public.json"));
      expect(new Collectors({ ...AGENT_DEFAULTS, nodeDir }).publicConfig()).to.equal(undefined);
    });

    it("writes an owners file it cannot use to the audit log once for each reason, not at every read", () => {
      const nodeDir = tmp();
      fs.mkdirSync(path.join(nodeDir, "owner"));
      const real = path.join(nodeDir, "real.json");
      addOwner(real, { label: "a", type: "ed25519", publicPem: ownerKey().publicPem });
      fs.symlinkSync(real, path.join(nodeDir, "owner", "owners.json"));
      const agent: any = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir, port: 0 }, undefined, SEPARATE_USER);
      for (let i = 0; i < 3; i++) {
        agent.ownersRead = 0;
        expect(agent.currentOwners()).to.deep.equal([]);
      }
      const entries = AuditLog.verify(path.join(nodeDir, "agent", "audit.jsonl")).entries.filter((e: any) => e.action === "owners.unreadable");
      expect(entries).to.have.length(1);
      // A missing owners file is written the same way, once
      fs.rmSync(path.join(nodeDir, "owner", "owners.json"));
      for (let i = 0; i < 3; i++) {
        agent.ownersRead = 0;
        agent.currentOwners();
      }
      const missing = AuditLog.verify(path.join(nodeDir, "agent", "audit.jsonl")).entries.filter((e: any) => e.action === "owners.unreadable" && e.detail === "missing");
      expect(missing).to.have.length(1);
      expect(entries[0].result).to.equal("no owners pinned");
    });

    it("limits owners to 64 and a label to 64 characters without control or bidirectional characters", () => {
      const dir = tmp();
      const file = path.join(dir, "owners.json");
      const entry = addOwner(file, { label: "x\u202Ey\u0007" + "n".repeat(100), type: "ed25519", publicPem: ownerKey().publicPem });
      expect(entry.label).to.equal("xy" + "n".repeat(62));
      for (let i = 1; i < 64; i++) addOwner(file, { label: `o${i}`, type: "ed25519", publicPem: ownerKey().publicPem });
      expect(loadOwners(file)).to.have.length(64);
      expect(() => addOwner(file, { label: "one too many", type: "ed25519", publicPem: ownerKey().publicPem })).to.throw("64");
      // A longer list written by hand is cut when read
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const extra = ownerKey();
      raw.owners.push({ label: "l".repeat(500), keyHash: extra.keyHash, type: "ed25519", publicPem: extra.publicPem, roles: ["read"] });
      fs.writeFileSync(file, JSON.stringify(raw));
      expect(loadOwners(file)).to.have.length(64);
    });

    it("enters a key in the audit log by its subject, with a long label cut, and rebuilds what it logged from the subject only", () => {
      const nodeDir = tmp();
      const owners = path.join(nodeDir, "owner", "owners.json");
      const make = () => new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir }, undefined, SEPARATE_USER) as any;
      const first = make();
      const k = addOwner(owners, { label: "a".repeat(300) + "\u202E", type: "ed25519", publicPem: ownerKey().publicPem });
      first.currentOwners();
      const added = first.audit.read(undefined, 10).entries.find((e: any) => e.action === "owner.add");
      expect(added.subject).to.deep.equal({ label: "a".repeat(64), keyHash: k.keyHash });
      expect(added.detail).to.equal("owners file");
      // A detail string that looks like an entry for another key adds nothing to what is logged
      first.audit.append({ owner: { keyHash: null }, action: "owner.add", result: "ok", detail: `forged ${"f".repeat(64)}` });
      const second = make();
      second.currentOwners();
      expect([...second.logged.keys()]).to.deep.equal([k.keyHash]);
    });

    it("writes at most 128 owner changes in one read and the rest at the next", () => {
      const nodeDir = tmp();
      const owners = path.join(nodeDir, "owner", "owners.json");
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir }, undefined, SEPARATE_USER) as any;
      agent.logged = new Map();
      for (let i = 0; i < 200; i++) agent.logged.set(`gone-${i}`, "x");
      agent.currentOwners();
      const count = () => agent.audit.read(undefined, 1000).entries.filter((e: any) => e.action === "owner.remove").length;
      expect(count()).to.equal(128);
      agent.ownersRead = 0;
      agent.currentOwners();
      expect(count()).to.equal(200);
      expect(fs.existsSync(owners)).to.equal(false);
    });

    it("enters a key pinned between requests, from the agent's own 2 s read of the owners file", async function () {
      this.timeout(10000);
      const nodeDir = tmp();
      const owners = path.join(nodeDir, "owner", "owners.json");
      addOwner(owners, { label: "before", type: "ed25519", publicPem: ownerKey().publicPem });
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir, node: "http://127.0.0.1:1" }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      await agent.listen();
      try {
        const k = addOwner(owners, { label: "between", type: "ed25519", publicPem: ownerKey().publicPem });
        await new Promise((r) => setTimeout(r, 2600));
        const subjects = agent.audit.read(undefined, 20).entries.filter((e) => e.action === "owner.add").map((e) => e.subject?.keyHash);
        expect(subjects).to.include(k.keyHash);
      } finally {
        await agent.close();
      }
    });

    it("checks the whole chain by reading only the current file and the segments that changed", () => {
      const dir = tmp();
      const file = path.join(dir, "audit.jsonl");
      const log = new AuditLog(file, { maxBytes: 1500 });
      for (let i = 0; i < 40; i++) log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      const checkpoint = `${file}.verified`;
      expect(log.verifyIncremental(checkpoint)).to.include({ ok: true, count: 40 });
      const segments = auditSegments(file);
      const names = Object.keys(JSON.parse(fs.readFileSync(checkpoint, "utf8")));
      expect(names).to.have.length(segments.length);
      // A sealed segment whose size, times and inode are as recorded is not read again; any change to them is
      const stat = fs.statSync(segments[0]);
      const original = fs.readFileSync(segments[0], "utf8");
      fs.writeFileSync(segments[0], original.replace('"result":200', '"result":201'));
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      // The change time moved, so it is read, and the break found
      expect(log.verifyIncremental(checkpoint).ok).to.equal(false);
      expect(AuditLog.verify(file).chain.ok).to.equal(false);
      // One that changed in size is read, and the break found
      fs.writeFileSync(segments[0], original.replace('"result":200', '"result":2000'));
      expect(log.verifyIncremental(checkpoint).ok).to.equal(false);
      // A segment replaced by another file (new inode and change time) is read, and recorded again
      fs.rmSync(segments[0]);
      fs.writeFileSync(segments[0], original.replace('"result":200', '"result":201'));
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      expect(log.verifyIncremental(checkpoint).ok).to.equal(false);
      fs.rmSync(segments[0]);
      fs.writeFileSync(segments[0], original);
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      expect(log.verifyIncremental(checkpoint)).to.include({ ok: true, count: 40 });
      // Every segment is read again a day after it was checked
      fs.writeFileSync(segments[0], original.replace('"result":200', '"result":201'));
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      const kept = JSON.parse(fs.readFileSync(checkpoint, "utf8"));
      const ctime = fs.statSync(segments[0]).ctimeMs;
      kept[path.basename(segments[0])].ctimeMs = ctime;
      kept[path.basename(segments[0])].ino = fs.statSync(segments[0]).ino;
      fs.writeFileSync(checkpoint, JSON.stringify(kept));
      expect(log.verifyIncremental(checkpoint)).to.include({ ok: true });
      expect(log.verifyIncremental(checkpoint, Date.now() + 25 * 60 * 60 * 1000).ok).to.equal(false);
      fs.writeFileSync(segments[0], original);
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      // New entries are added to the count
      fs.writeFileSync(segments[0], original);
      fs.utimesSync(segments[0], stat.atimeMs / 1000, stat.mtimeMs / 1000);
      log.append({ owner: { keyHash: null }, action: "read", result: 200 });
      expect(log.verifyIncremental(checkpoint)).to.include({ ok: true, count: 41 });
    });
  });

  describe("capabilities and the config file at start", () => {
    const config = { ...AGENT_DEFAULTS, enabled: true, nodeDir: "/node" };

    it("reads CapPrm, CapEff and CapAmb from the status text, and not CapBnd", () => {
      expect(parseCaps("Name:\tx\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\nCapBnd:\tffff\n")).to.deep.equal({ CapPrm: 0n, CapEff: 0n, CapAmb: 0n });
      expect(parseCaps("CapPrm:\t1\nCapEff:\t00000000a80425fb\nCapAmb:\t4\n")).to.deep.equal({ CapPrm: 1n, CapEff: 0xa80425fbn, CapAmb: 4n });
      expect(parseCaps(undefined)).to.deep.equal({ CapPrm: 0n, CapEff: 0n, CapAmb: 0n });
    });

    it("refuses a non-zero CapPrm, CapEff or CapAmb, ignores CapBnd, and refuses an unreadable status on Linux only", () => {
      const status = (line: string) => () => `CapPrm:\t0\nCapEff:\t0\nCapAmb:\t0\nCapBnd:\tffffffffff\n${line}\n`;
      expect(startRefusal(config, { ...SEPARATE_USER, status: status("") })).to.equal(undefined);
      for (const name of ["CapPrm", "CapEff", "CapAmb"]) {
        expect(startRefusal(config, { ...SEPARATE_USER, status: () => `${name}:\t0000000000000400\n` }), name).to.include(name);
      }
      expect(startRefusal(config, { ...SEPARATE_USER, status: () => undefined })).to.include("cannot be read");
      expect(startRefusal(config, { ...SEPARATE_USER, platform: () => "darwin", status: () => undefined })).to.equal(undefined);
    });

    it("refuses any capability, and a config file or an owner folder ancestor the agent can write", () => {
      expect(startRefusal({ ...config, configFile: "/node/agent.json" }, { ...SEPARATE_USER, canWrite: (f) => f === "/node/agent.json" })).to.include("config file");
      expect(startRefusal({ ...config, configFile: "/node/agent.json" }, SEPARATE_USER)).to.equal(undefined);
      // The folder holding it, inside the node folder or not
      expect(startRefusal({ ...config, configFile: "/node/agent.json" }, { ...SEPARATE_USER, canWrite: (f) => f === "/node" })).to.include("folder");
      expect(startRefusal({ ...config, configFile: "/srv/conf/agent.json" }, { ...SEPARATE_USER, canWrite: (f) => f === "/srv/conf" })).to.include("folder");
      const deep = { ...config, owners: "owner/sub/owners.json" };
      expect(startRefusal(deep, { ...SEPARATE_USER, canWrite: (f) => f === "/node/owner/sub" })).to.include("writable");
      expect(startRefusal(deep, { ...SEPARATE_USER, canWrite: (f) => f === "/node/owner" })).to.include("writable");
      // Every ancestor up to /
      expect(startRefusal(deep, { ...SEPARATE_USER, canWrite: (f) => f === "/" })).to.include("writable");
    });

    it("refuses an identity or config path that resolves outside the node folder", () => {
      for (const field of ["identity", "nodeConfig"] as const) {
        for (const value of ["../x", "/etc/passwd", "sub/../../x", "."]) {
          expect(startRefusal({ ...config, [field]: value }, SEPARATE_USER), `${field} ${value}`).to.include("outside the node folder");
        }
        expect(startRefusal({ ...config, [field]: "sub/name" }, SEPARATE_USER)).to.equal(undefined);
      }
    });

    it("does not count a sticky folder owned by another user as writable, with the real file checks", function () {
      // /tmp is world writable and sticky; a folder this user owns is writable
      if (!fs.existsSync("/tmp") || !(fs.statSync("/tmp").mode & 0o1000) || fs.statSync("/tmp").uid === process.getuid?.()) this.skip();
      expect(PROCESS_ACCESS.canWrite("/tmp")).to.equal(false);
      expect(PROCESS_ACCESS.canWrite(tmp())).to.equal(true);
    });

    it("fails when the owner folder is missing, and takes the identity and group skips only from flags", () => {
      expect(startRefusal(config, { ...SEPARATE_USER, exists: (f) => f !== "/node/owner" })).to.include("owner folder");
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "agent.json"), JSON.stringify({ enabled: true, identity: "", nodeConfig: "", group: "" }));
      const fromFile = loadAgentConfig(path.join(dir, "agent.json"));
      expect(fromFile.identity).to.equal(".identity");
      expect(fromFile.group).to.equal("al-agent");
      expect(fromFile.nodeConfig).to.equal("config.json");
      const flagged = loadAgentConfig(path.join(dir, "agent.json"), { identity: true, group: true, config: true });
      expect([flagged.identity, flagged.group, flagged.nodeConfig]).to.deep.equal(["", "", ""]);
      expect(flagged.configFile).to.equal(path.join(dir, "agent.json"));
    });
  });

  describe("the node's public config at start and reload", () => {
    it("removes the file when the dashboard is off, and when writing it fails", () => {
      const dir = tmp();
      const file = path.join(dir, "owner", "config.public.json");
      const on = { build: 1, dashboard: { enabled: true, exposeVolatile: true, publicConfig: file } };
      syncPublicConfig(on);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).dashboard.exposeVolatile).to.equal(true);
      syncPublicConfig({ ...on, dashboard: { ...on.dashboard, exposeVolatile: false } });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).dashboard.exposeVolatile).to.equal(false);
      // A write that fails removes what was there before, and says so
      const failing = { build: 1, dashboard: { enabled: true, publicConfig: file, get exposeVolatile(): boolean { throw new Error("cannot write"); } } };
      expect(() => syncPublicConfig(failing)).to.throw("cannot write");
      expect(fs.existsSync(file)).to.equal(false);
      syncPublicConfig(on);
      syncPublicConfig({ build: 1, dashboard: { enabled: false, publicConfig: file } });
      expect(fs.existsSync(file)).to.equal(false);
    });
  });

  describe("audit head the page keeps", () => {
    const { auditHeadWarning } = createRequire(__filename)("../packages/agent/src/ui/audithead.js");
    const chain = { first: "f1", head: { seq: 5, hash: "h5" } };
    const none = async () => undefined;

    it("says nothing for a head that is the same or has moved on over the entry it kept", async () => {
      expect(await auditHeadWarning(undefined, chain, none)).to.equal("");
      expect(await auditHeadWarning({ first: "f1", seq: 5, hash: "h5" }, chain, none)).to.equal("");
      expect(await auditHeadWarning({ first: "f1", seq: 3, hash: "h3" }, chain, async () => ({ hash: "h3" }))).to.equal("");
    });

    it("warns for a log that is shorter, differs at the kept entry, or starts from another first entry", async () => {
      expect(await auditHeadWarning({ first: "f1", seq: 9, hash: "h9" }, chain, none)).to.include("shorter");
      expect(await auditHeadWarning({ first: "f1", seq: 5, hash: "other" }, chain, none)).to.include("differs");
      expect(await auditHeadWarning({ first: "f1", seq: 3, hash: "h3" }, chain, async () => ({ hash: "x" }))).to.include("differs");
      expect(await auditHeadWarning({ first: "f0", seq: 3, hash: "h3" }, chain, none)).to.include("first entry");
    });

    it("asks before another agent id moves the scope, only when state is kept under the old one", () => {
      const { agentIdChange } = createRequire(__filename)("../packages/agent/src/ui/audithead.js");
      const old = "a".repeat(32);
      const now = "b".repeat(32);
      expect(agentIdChange(undefined, now, false)).to.equal("");
      expect(agentIdChange(old, old, true)).to.equal("");
      expect(agentIdChange(old, now, false)).to.equal("");
      expect(agentIdChange(old, now, true)).to.include("different agent");
    });

    it("is served with the page, which has the acknowledge button", () => {
      const html = fs.readFileSync(path.join(__dirname, "../packages/agent/src/ui/index.html"), "utf8");
      expect(html).to.include("audithead.js");
      expect(html).to.include('id="audit-ack"');
      expect(html).to.include('id="agent-ack"');
    });
  });

  describe("node pid check", () => {
    it("takes a running process that started before .PID was written, and refuses a gone, later or unreadable one", () => {
      expect(pidAlive(process.pid, Date.now())).to.equal(true);
      expect(pidAlive(0, Date.now())).to.equal(false);
      expect(pidAlive("x", Date.now())).to.equal(false);
      expect(pidAlive(process.pid, 1000, "linux", () => 5000)).to.equal(false);
      expect(pidAlive(process.pid, 1000, "linux", () => 2500)).to.equal(true);
      expect(pidAlive(process.pid, 1000, "linux", () => { throw new Error("hidden"); })).to.equal(false);
      expect(pidAlive(process.pid, 1000, "darwin", () => 5000)).to.equal(true);
      const stat = "123 (node (a b)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 500 20";
      expect(linuxStartMs(123, (f) => (f === "/proc/stat" ? "cpu 1\nbtime 1700000000\n" : stat))).to.equal(1700000000 * 1000 + 5000);
    });
  });

  describe("log summary", () => {
    it("counts by level, code and known message, and returns no line text", () => {
      const text = [
        "tail of a cut line",
        "\u001b[90m[1766300000000]\u001b[39m \u001b[92mINFO \u001b[39m [1] Started secret-body-text",
        "[1766300001000] WARN  [1] SPI asked again",
        '[1766300002000] ERROR [1] Failed to save {"code":1510,"tx":"body-not-for-output"}',
        "[1766300003000] FATAL [1] Processor Crashed",
        "[1766300004000] INFO  [1] catch-up done",
        "[1766300005000] ERROR [1] Another",
      ].join("\n");
      const s = summariseLog(text, undefined, true);
      expect(s.lines).to.equal(6);
      expect(s.byLevel).to.deep.equal({ INFO: 2, WARN: 1, ERROR: 2, FATAL: 1 });
      expect(s.byCode).to.deep.equal({ "1510": 1 });
      expect(s.patterns["Failed to save"]).to.equal(1);
      expect(s.patterns["FATAL"]).to.equal(1);
      expect(s.sync).to.deep.equal({ spi: 1, catchUp: 1 });
      expect(s.lastErrorAt).to.equal(1766300005000);
      expect(s.lastFatalAt).to.equal(1766300003000);
      const out = JSON.stringify(s);
      expect(out).to.not.include("body-not-for-output");
      expect(out).to.not.include("secret-body-text");
    });

    it("counts a FATAL line whose time cannot be read, and takes the time of the next line that has one", () => {
      const fatal = ["[1766300000000] FATAL [1] first", "[Invalid Date] FATAL [1] second"];
      const times = (...lines: string[]) => {
        const s = summariseLog(lines.join("\n"), undefined, false, true);
        return [s.byLevel.FATAL, s.lastFatalAt, s.lastErrorAt];
      };
      // Nothing after it says when it was
      expect(times(...fatal)).to.deep.equal([2, null, null]);
      expect(times(...fatal, "[1766300009000] INFO  [1] started")).to.deep.equal([2, 1766300009000, 1766300009000]);
      // An error after that moves only its own time on
      expect(times(...fatal, "[1766300009000] INFO  [1] started", "[1766300010000] ERROR [1] x")).to.deep.equal([2, 1766300009000, 1766300010000]);
      expect(times("[0000000000000] FATAL [1] no clock")).to.deep.equal([1, null, null]);
      expect(times(JSON.stringify({ ts: "x", level: "FATAL", pid: 1, msg: "m" }))).to.deep.equal([1, null, null]);
      // Only a line that starts as the node's own lines do
      expect(times("a contract said [x] FATAL y")).to.deep.equal([undefined, null, null]);
    });

    it("reads JSON log lines (log.format json) by their level, ts and code fields", () => {
      const text = [
        JSON.stringify({ ts: "2025-12-21T07:33:20.000Z", level: "INFO", pid: 1, msg: "Started secret-body-text" }),
        JSON.stringify({ ts: "2025-12-21T07:33:21.000Z", level: "ERROR", pid: 1, msg: "Failed to save", code: "1510", data: { code: 1510, tx: "body-not-for-output" } }),
        JSON.stringify({ ts: "2025-12-21T07:33:22.000Z", level: "ERROR", pid: 1, msg: "P2P socket error", code: "EADDRINUSE" }),
        "{not json",
      ].join("\n");
      const s = summariseLog(text, undefined, false, true);
      expect(s.lines).to.equal(4);
      expect(s.byLevel).to.deep.equal({ INFO: 1, ERROR: 2, OTHER: 1 });
      expect(s.byCode).to.deep.equal({ "1510": 1, EADDRINUSE: 1 });
      expect(s.patterns["Failed to save"]).to.equal(1);
      expect(s.firstAt).to.equal(Date.parse("2025-12-21T07:33:20.000Z"));
      expect(s.lastErrorAt).to.equal(Date.parse("2025-12-21T07:33:22.000Z"));
      expect(JSON.stringify(s)).to.not.include("body-not-for-output");
    });

    it("on a node that logs JSON, counts no code from a line that starts with { but is not the engine's", () => {
      const text = ['{"note":"code: 1510","code":1610', '{"ts":"x","level":"ERROR","pid":1,"msg":"m","code":"1610","data":"code: 1510"}', "[1766300000000] ERROR [1] Failed code: 1510"].join("\n");
      expect(summariseLog(text, undefined, false, true).byCode).to.deep.equal({ "1510": 1 });
      // A text node still reads them as text
      expect(summariseLog(text).byCode).to.deep.equal({ "1510": 3, "1610": 1 });
    });

    it("reads no line as JSON unless the node logs JSON (log.format in its public config)", () => {
      const forged = JSON.stringify({ ts: "2025-12-21T07:33:20.000Z", level: "FATAL", pid: 1, msg: "forged", code: "EADDRINUSE" });
      const s = summariseLog(`[1766300000000] INFO  [1] a contract said:\n${forged}`);
      expect(s.byLevel).to.deep.equal({ INFO: 1, OTHER: 1 });
      expect(s.byCode).to.deep.equal({});
      expect(s.lastErrorAt).to.equal(null);
      expect(summariseLog(forged, undefined, false, true).byCode).to.deep.equal({ EADDRINUSE: 1 });
      // The node says which in its public config; anything but "json" is text
      expect(publicConfig({ log: { format: "json" } }).log).to.deep.equal({ format: "json" });
      expect(publicConfig({ log: { format: "xml" } }).log).to.deep.equal({ format: "text" });
      expect(publicConfig({}).log).to.deep.equal({ format: "text" });
    });

    it("counts no code from a contract's line or from JSON not in the engine's shape, only codes of the engine's form, and at most MAX_CODES of them", () => {
      const ts = "2025-12-21T07:33:20.000Z";
      const text = [
        JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "from a contract", vm: true, data: { code: 1510 } }),
        JSON.stringify({ level: "ERROR", code: "E_FORGED" }),
        JSON.stringify({ ts, level: "ERROR", pid: "1", msg: "pid not a number", code: "1610" }),
        JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "odd code", code: "<script>" }),
        JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "lower", code: "eaddrinuse" }),
        JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "ok", code: "EADDRINUSE" }),
      ].join("\n");
      const s = summariseLog(text, undefined, false, true);
      expect(s.byCode).to.deep.equal({ EADDRINUSE: 1 });
      expect(s.byLevel).to.deep.equal({ ERROR: 4, OTHER: 2 });
      const many = Array.from({ length: MAX_CODES + 20 }, (_, i) => JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "m", code: String(1000 + i) })).join("\n");
      const m = summariseLog(many + "\n" + JSON.stringify({ ts, level: "ERROR", pid: 1, msg: "m", code: "1000" }), undefined, false, true);
      expect(Object.keys(m.byCode)).to.have.length(MAX_CODES);
      expect(m.byCode["1000"]).to.equal(2);
      expect(m.byCode[String(1000 + MAX_CODES)]).to.equal(undefined);
    });
  });

  describe("transaction counters", () => {
    it("keeps the last hour by minute", () => {
      const c = new TxCounters();
      const t0 = Math.floor(1766300000000 / 60000) * 60000;
      c.note("committed", t0);
      c.note("committed", t0 + 1000);
      c.note("failed", t0 + 60_000);
      c.note("refused", t0 + 60_000);
      c.note("missed", t0 + 60_000);
      c.note("committed", t0 + 30 * 60_000);
      const s = c.summary(t0 + 30 * 60_000);
      expect(s.lastHour).to.deep.equal({ committed: 3, failed: 1, refused: 1, missed: 1 });
      expect(s.perMinute.map((m) => m.committed)).to.deep.equal([2, 0, 1]);
      expect(s.perMinute.map((m) => m.refused)).to.deep.equal([0, 1, 0]);
      const later = c.summary(t0 + 61 * 60_000);
      expect(later.lastHour).to.deep.equal({ committed: 1, failed: 0, refused: 0, missed: 0 });
      expect(later.sinceStart).to.deep.equal({ committed: 3, failed: 1, refused: 1, missed: 1 });
    });
  });

  describe("HTTP", () => {
    let dir: string;
    let node: http.Server;
    let agent: AgentServer;
    let port: number;
    let owner: ReturnType<typeof ownerKey>;
    let lastTs = 0;

    const request = (
      urlPath: string,
      opts: {
        method?: string;
        host?: string;
        sign?: boolean;
        ts?: number;
        signature?: string;
        key?: ReturnType<typeof ownerKey>;
        headers?: Record<string, string>;
        body?: string;
        port?: number;
      } = {}
    ): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const method = opts.method ?? "GET";
        const to = opts.port ?? port;
        const host = opts.host ?? `127.0.0.1:${to}`;
        const headers: Record<string, string> = { host, ...(opts.headers ?? {}) };
        if (opts.sign !== false) {
          const k = opts.key ?? owner;
          const ts = opts.ts ?? Math.max(Date.now(), lastTs + 1);
          if (opts.ts === undefined) lastTs = ts;
          headers["x-owner-key"] = k.keyHash;
          headers["x-owner-timestamp"] = String(ts);
          headers["x-owner-signature-version"] = "2";
          headers["x-owner-request-signature"] =
            opts.signature ?? ActiveCrypto.signBoundRequest(k.pair, k.keyHash, ts, { method, host, path: urlPath, body: "", audience: agent.agentId }, 2);
        }
        const req = http.request({ host: "127.0.0.1", port: to, path: urlPath, method, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let body: any = text;
            try {
              body = JSON.parse(text);
            } catch {
              // the page
            }
            resolve({ status: res.statusCode!, body, headers: res.headers });
          });
        });
        req.on("error", reject);
        req.end(opts.body);
      });

    const auditTail = (n = 5) => AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.slice(-n);

    const setVolatile = (on: boolean) =>
      writePublicConfig({ build: 51300, chain: { id: 7 }, dashboard: { enabled: true, exposeVolatile: on } }, path.join(dir, "owner", "config.public.json"));

    // Each test starts with a fresh audit budget, so what one test refuses does not decide what the next writes
    beforeEach(() => {
      (agent as any).auditBudget = new AuditBudget(agent.audit);
      // Nor what one test sends decide another's request rate
      (agent as any).buckets.clear();
      (agent as any).knownBuckets.clear();
      // And signature checks start a new second
      (agent as any).auth.checks.second = -1;
    });

    before(async () => {
      dir = tmp();
      node = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/a/status") {
          res.end(
            JSON.stringify({
              status: 4,
              reference: "ref-self",
              left: "ref-a",
              right: "ref-b",
              pem: "-----BEGIN PUBLIC KEY-----node-pem-not-for-output",
              neighbourhood: { neighbours: { "ref-a": { isHome: true, state: "home", p2p: "connected", peer: { version: "5.13.1", build: 51300, features: [] } } } },
              node: { chain: 7, build: 51300, version: "5.13.1", uptimeSeconds: 100 },
              quorum: { configured: 2, home: 2, needed: 2, reached: true },
              pending: 0,
              transactions: { perMinute: [], lastHour: { committed: 3, failed: 1 }, sinceStart: { committed: 3, failed: 1 } },
            })
          );
        } else if (req.url === "/a/locks") {
          // As the node holds them: whole transactions in the queues
          const $tx = { $namespace: "ns-not-for-output", $contract: "c", $i: { "id-not-for-output": { amount: 1 } }, $sigs: { "id-not-for-output": "sig-not-for-output" } };
          res.end(
            JSON.stringify({
              L: { "stream-not-for-output": "umid-not-for-output" },
              Q: {
                internal: [{ umid: "umid-q-not-for-output", running: true, queuedAt: Date.now() - 2000, tx: { $tx, $umid: "umid-q-not-for-output" } }],
                external: [{ umid: "umid-x-not-for-output", queuedAt: Date.now() - 1000, $tx }],
              },
            })
          );
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      });
      await new Promise<void>((r) => node.listen(0, "127.0.0.1", () => r()));
      owner = ownerKey();
      addOwner(path.join(dir, "owner", "owners.json"), {
        label: "tablet",
        type: "ed25519",
        publicPem: owner.publicPem,
        // The owners role: the audit log with its hashes, as the page checks it
        roles: ["read", "entry", "owners"],
      });
      setVolatile(false);
      fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
      const config: AgentConfig = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port: 0,
        nodeDir: dir,
        node: `http://127.0.0.1:${(node.address() as any).port}`,
        // An SSH tunnel from another local port: ssh -L 9443:127.0.0.1:5265
        allowHosts: ["localhost:9443"],
      };
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      const server = await agent.listen();
      port = (server.address() as any).port;
      expect((server.address() as any).address).to.equal("127.0.0.1");
    });

    after(async () => {
      await agent.close();
      await new Promise((r) => node.close(r));
    });

    it("answers an unsigned request with 401 and nothing more", async () => {
      const r = await request("/o/status", { sign: false });
      expect(r.status).to.equal(401);
      expect(r.body).to.deep.equal({ error: "unauthorised" });
    });

    it("refuses a Host it does not serve", async () => {
      const r = await request("/o/status", { host: `node.example:${port}` });
      expect(r.status).to.equal(421);
    });

    it("refuses a replayed request", async () => {
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      const host = `127.0.0.1:${port}`;
      const signature = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, { method: "GET", host, path: "/o/whoami", body: "", audience: agent.agentId }, 2);
      const first = await request("/o/whoami", { ts, signature });
      expect(first.status).to.equal(200);
      // An owner signed in with a key is told the host's name; an unsigned or replayed request is not
      expect(first.body.nodeName).to.equal(nodeName({ name: "" }));
      const again = await request("/o/whoami", { ts, signature });
      expect(again.status).to.equal(401);
      expect(again.body).to.not.have.property("nodeName");
    });

    it("answers /o/hello unsigned with its id only, unlogged, and refuses a request signed for another agent", async () => {
      expect(agent.agentId).to.match(/^[0-9a-f]{32}$/);
      const before = auditTail(1)[0].seq;
      const hello = await request("/o/hello", { sign: false });
      expect(hello.status).to.equal(200);
      expect(Object.keys(hello.body).sort()).to.deep.equal(["agentId", "time", "version"]);
      expect(hello.body.version).to.equal(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "packages", "agent", "package.json"), "utf8")).version);
      expect(hello.body.agentId).to.equal(agent.agentId);
      expect(hello.headers["x-agent-id"]).to.equal(agent.agentId);
      expect(auditTail(1)[0].seq).to.equal(before);
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      const host = `127.0.0.1:${port}`;
      const other = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, { method: "GET", host, path: "/o/whoami", body: "", audience: "0".repeat(32) }, 2);
      const r = await request("/o/whoami", { ts, signature: other });
      expect(r.status).to.equal(401);
      expect(r.headers["x-agent-id"]).to.equal(agent.agentId);
      const unbound = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts + 1, { method: "GET", host, path: "/o/whoami", body: "" }, 2);
      expect((await request("/o/whoami", { ts: ts + 1, signature: unbound })).status).to.equal(401);
      lastTs = ts + 1;
    });

    it("keeps its agent id in its data folder across restarts, and refuses one that is not hex", () => {
      const file = path.join(dir, "agent", AGENT_ID_FILE);
      expect(agentIdAt(file)).to.equal(agent.agentId);
      const fresh = path.join(tmp(), AGENT_ID_FILE);
      const id = agentIdAt(fresh);
      expect(agentIdAt(fresh)).to.equal(id);
      expect(id).to.not.equal(agent.agentId);
      fs.writeFileSync(fresh, "not-hex");
      expect(() => agentIdAt(fresh)).to.throw("hex");
    });

    it("answers an error before the head is written, and closes the connection after it, without ending the process", async () => {
      const rejections: unknown[] = [];
      const onRejection = (e: unknown) => rejections.push(e);
      process.on("unhandledRejection", onRejection);
      try {
        // A page file that cannot be read
        const missing = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, audit: "agent/audit-ui.jsonl", node: "http://127.0.0.1:1" }, tmp(), SEPARATE_USER);
        const missingPort = ((await missing.listen()).address() as any).port;
        try {
          const page = await request("/app.js", { sign: false, port: missingPort });
          expect(page.status).to.equal(500);
        } finally {
          await missing.close();
        }
        // A busy audit log at the start of a live session: 503, as the entry is written before the head
        const append = agent.audit.append.bind(agent.audit);
        agent.audit.append = ((input: any, now?: Date) => {
          if (input.action === "live.watch") throw new Error("audit log is locked (test)");
          return append(input, now);
        }) as any;
        try {
          expect((await request("/o/live")).status).to.equal(503);
        } finally {
          agent.audit.append = append as any;
        }
        // A failure after the head: the connection is closed, never answered twice
        const join = agent.live.join.bind(agent.live);
        (agent.live as any).join = () => {
          throw new Error("after the head");
        };
        try {
          const outcome = await request("/o/live").then(
            () => "answered",
            () => "closed"
          );
          expect(outcome).to.equal("closed");
        } finally {
          (agent.live as any).join = join;
        }
        expect((await request("/o/whoami")).status).to.equal(200);
        await new Promise((r) => setTimeout(r, 20));
        expect(rejections).to.deep.equal([]);
      } finally {
        process.off("unhandledRejection", onRejection);
      }
    });

    it("ends a removed key's live session even when the audit log is busy", () => {
      const nodeDir = tmp();
      const ownersFile = path.join(nodeDir, "owner", "owners.json");
      const a = addOwner(ownersFile, { label: "a", type: "ed25519", publicPem: ownerKey().publicPem });
      const x = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir }, undefined, SEPARATE_USER, { liveUpstream: () => ({ close: () => {} }) }) as any;
      x.currentOwners();
      let ended = false;
      x.live.join({ send: () => true, end: () => (ended = true) }, a.keyHash);
      fs.writeFileSync(ownersFile, JSON.stringify({ owners: [] }));
      x.audit.append = () => {
        throw new Error("audit log is locked (test)");
      };
      x.ownersRead = 0;
      expect(() => x.currentOwners()).to.throw("locked");
      expect(ended).to.equal(true);
      x.live.shutdown();
    });

    it("is read only", async () => {
      expect((await request("/o/status", { method: "POST" })).status).to.equal(405);
    });

    it("says when each datum was read, and shows the node down once its last good status read is old", async () => {
      const r = await request("/o/status");
      expect(r.body.up).to.equal(true);
      expect(Date.parse(r.body.readAt)).to.be.closeTo(Date.now(), 10000);
      expect(r.body.ageSeconds).to.be.a("number");
      const store = await request("/o/store");
      expect(store.body).to.have.property("readAt");
      expect(store.body).to.have.property("ageSeconds");
      const node = agent.collect.node as any;
      const kept = node.readAt;
      node.readAt = Date.now() - 20000;
      try {
        const old = await request("/o/status");
        expect(old.body.up).to.equal(false);
        expect(old.body.ageSeconds).to.be.at.least(20);
      } finally {
        node.readAt = kept;
      }
    });

    it("reduces the node status and drops the node key", async () => {
      const r = await request("/o/status");
      expect(r.status).to.equal(200);
      expect(r.body.up).to.equal(true);
      expect(r.body.version).to.equal("5.13.1");
      expect(r.body.quorum.reached).to.equal(true);
      expect(r.body.asOf).to.be.a("string");
      expect(JSON.stringify(r.body)).to.not.include("node-pem-not-for-output");
      expect([r.body.homeUnconnected, r.body.sentence]).to.deep.equal([0, "The node is up and 2 of 2 nodes are home, enough for consensus."]);
    });

    it("says when a node that is home has no P2P connection", async () => {
      const node = agent.collect.node as any;
      const s = await node.get();
      const get = node.get;
      const unconnected = {
        ...s,
        quorum: { configured: 4, home: 4, needed: 3, reached: true },
        neighbourhood: {
          neighbours: {
            // This node's own entry, one away, and one with P2P not in use are not counted
            "ref-self": { isHome: true, p2p: "disconnected" }, "ref-a": { isHome: true, p2p: "disconnected" }, "ref-b": { isHome: true, p2p: "connected" },
            "ref-c": { isHome: false, p2p: "disconnected" }, "ref-d": { isHome: true, p2p: "off" },
          },
        },
      };
      node.get = async () => unconnected;
      try {
        const now = Date.now();
        agent.collect.p2pDown.note(unconnected, now - 2000);
        expect((await request("/o/status")).body.homeUnconnected).to.equal(0);
        agent.collect.p2pDown.note({}, now - 30000);
        agent.collect.p2pDown.note(unconnected, now - 20000);
        agent.collect.p2pDown.note(unconnected, now);
        const r = await request("/o/status");
        expect(r.body.homeUnconnected).to.equal(1);
        expect(r.body.sentence).to.include("no P2P connection to 1 of them").and.include("3 are needed").and.include("may not accept P2P connections").and.not.include("down");
      } finally {
        node.get = get;
      }
    });

    it("reports connections, transactions, sync, config and resources", async () => {
      const conn = await request("/o/connections");
      expect(conn.body.neighbours[0]).to.include({ reference: "ref-a", isHome: true, version: "5.13.1" });
      const tx = await request("/o/transactions");
      expect(tx.body.counters.lastHour).to.deep.equal({ committed: 3, failed: 1 });
      const sync = await request("/o/sync");
      expect(sync.body.locks).to.include({ held: 1, running: 1 });
      const cfg = await request("/o/config");
      expect(cfg.body.fingerprint).to.match(/^[0-9a-f]{8}$/);
      const res = await request("/o/resources");
      expect(res.body.memory.totalBytes).to.be.a("number");
      const role = await request("/o/role");
      expect(role.body.known).to.equal(true);
    });

    it("refuses volatile paths in any encoding unless the node config allows them", async () => {
      setVolatile(false);
      for (const p of ["/o/status?id=a:volatile", "/o/status?id=VOL%2561TILE", "/o/status?id=vo%22latile", "/o/x%3Avolatile"]) {
        const r = await request(p);
        expect(r.status, p).to.equal(403);
      }
      setVolatile(true);
      const allowed = await request("/o/status?id=a:volatile");
      expect(allowed.status).to.equal(200);
      setVolatile(false);
      const entries = agent.audit.read(undefined, 50).entries;
      expect(entries.some((e) => e.action === "volatile.read")).to.equal(true);
      expect(entries.some((e) => e.action === "refused" && e.detail === "volatile data is not exposed")).to.equal(true);
    });

    it("never names volatile data in the audit log while the node does not expose it", async () => {
      setVolatile(false);
      const stream = "1f".repeat(32);
      const asked = [`/o/db/activeledger/${stream}%3Avolatile`, `/o/db/activeledger/_all_docs?startkey=%22${stream}%3Avolatile%22`, "/o/status?id=VOL%2561TILE", `/o/x/${stream}:volatile/y`];
      (agent as any).refusals = { minute: Math.floor(Date.now() / 60000), ownerCount: 0, dropped: 0, collapsed: new Map() };
      for (const p of asked) expect((await request(p)).status, p).to.equal(403);
      const refused = agent.audit.read(undefined, 1000).entries.filter((e) => e.detail === "volatile data is not exposed");
      const paths = refused.map((e) => String(e.request?.path));
      expect(paths).to.include.members(["/o/db/activeledger/[blocked]", "/o/db/activeledger/_all_docs?[blocked]", "/o/status?[blocked]", "/o/x/[blocked]/y"]);
      expect(JSON.stringify(refused)).to.not.include(stream).and.not.include("VOL%2561TILE");
    });

    it("leaves a path alone that names no volatile data, and takes out each part that does", () => {
      expect(withoutVolatile("/o/db/activeledger/abc")).to.equal("/o/db/activeledger/abc");
      expect(withoutVolatile("/o/db/activeledger/abc:volatile")).to.equal("/o/db/activeledger/[blocked]");
      expect(withoutVolatile("/o/db/activeledger/_all_docs?startkey=%22a%3Avolatile%22&limit=5")).to.equal("/o/db/activeledger/_all_docs?[blocked]");
      expect(withoutVolatile("/o/vola/tile")).to.equal("/o/vola/tile");
    });

    // Refusal budgets start again each minute: hold the clock so a test cannot straddle two
    const realNow = Date.now;
    const holdClock = () => {
      const at = realNow();
      Date.now = () => at;
    };
    afterEach(() => {
      Date.now = realNow;
    });

    it("keeps a separate refusal budget for owners and summarises what it did not log", () => {
      holdClock();
      const a = agent as any;
      a.auditBudget = new AuditBudget(agent.audit);
      const count = (detail: string) => agent.audit.read(undefined, 1000).entries.filter((e) => e.detail === detail).length;
      const minute = Math.floor(Date.now() / 60000);
      a.refusals = { minute, ownerCount: 0, dropped: 0, collapsed: new Map() };
      // One address, one reason: the first in the hour is written, the rest tallied
      for (let i = 0; i < 35; i++) a.refused({ keyHash: null }, "GET", "/o/x", 401, "budget-anon", "anonymous", "203.0.113.1");
      for (let i = 0; i < 130; i++) a.refused({ keyHash: owner.keyHash }, "POST", "/o/x", 405, "budget-owner", "owner");
      expect(count("budget-anon")).to.equal(1);
      expect(count("budget-owner")).to.equal(120);
      expect(a.refusals.dropped).to.equal(10);
      a.refusals.minute = minute - 1;
      a.flushDropped();
      expect(count("10 refusals not logged")).to.equal(1);
      expect(a.refusals.ownerCount + a.refusals.dropped + a.refusals.collapsed.size).to.equal(0);
      a.flushDropped();
      expect(count("10 refusals not logged")).to.equal(1);
      a.auditBudget.flush(true);
      const summary = agent.audit.read(undefined, 1000).entries.filter((e) => e.action === "refused.summary").at(-1)!;
      expect(summary.result).to.equal(34);
      expect((summary.summary as any).notLogged).to.deep.equal({ "refused 401: budget-anon": 34 });
      expect((summary.summary as any).recentAddresses).to.deep.equal(["203.0.113.1"]);
      expect((summary.summary as any).top[0]).to.include({ count: 35, notLogged: 34, address: "203.0.113.1" });
    });

    it("never lets unauthenticated junk hide a failure naming a pinned key or another reason", () => {
      holdClock();
      const a = agent as any;
      a.auditBudget = new AuditBudget(agent.audit);
      const written = (detail: string) => agent.audit.read(undefined, 5000).entries.filter((e) => e.detail === detail);
      // A flood of one reason from 10,000 addresses: its first, then the minute's backstop for all reasons
      for (let i = 0; i < 10000; i++) a.refused({ keyHash: null, claimed: "unpinned" }, "GET", "/o/x", 401, "flood-anon", "anonymous", `10.${i >> 8}.${i & 255}.1`);
      expect(written("flood-anon")).to.have.length(1 + a.auditBudget.limits.unkeyedPerMinute);
      // Another reason is untouched by it
      a.refused({ keyHash: null }, "GET", "/o/x", 413, "other-reason", "anonymous", "10.0.0.1");
      expect(written("other-reason")).to.have.length(1);
      // A pinned key: one source gets its first few, and cannot use up the key for another source
      for (let i = 0; i < 100; i++) a.refused({ keyHash: owner.keyHash }, "GET", "/o/x", 401, "login-failure", "pinned", "198.51.100.9");
      expect(written("login-failure")).to.have.length(a.auditBudget.limits.perKeyAddressPerHour);
      a.refused({ keyHash: owner.keyHash }, "GET", "/o/x", 401, "login-failure", "pinned", "192.0.2.44");
      const pinned = written("login-failure");
      expect(pinned.at(-1)!.client).to.deep.include({ address: "192.0.2.44" });
      expect(pinned[0].owner.keyHash).to.equal(owner.keyHash);
      expect(a.auditBudget.size.aggregates).to.be.at.most(a.auditBudget.limits.maxAggregates);
      a.auditBudget.flush(true);
      const summary = agent.audit.read(undefined, 5000).entries.filter((e) => e.action === "refused.summary").at(-1)!;
      const s = summary.summary as any;
      expect(s.notLogged["refused 401: flood-anon"]).to.equal(10000 - 1 - a.auditBudget.limits.unkeyedPerMinute);
      expect(s.notLogged["refused 401: login-failure"]).to.equal(100 - a.auditBudget.limits.perKeyAddressPerHour);
      expect(s.recentKeys).to.deep.equal([owner.keyHash]);
      expect(s.recentAddresses[0]).to.equal("192.0.2.44");
      expect(s.evicted).to.equal(10000 + 3 - a.auditBudget.limits.maxAggregates);
    });

    it("collapses repeated volatile refusals to a bounded number of lines whose counts add up", () => {
      holdClock();
      const a = agent as any;
      const lines = () => agent.audit.read(undefined, 1000).entries.filter((e) => String(e.request?.path).startsWith("/o/vol"));
      const minute = Math.floor(Date.now() / 60000);
      a.refusals = { minute, count: 0, ownerCount: 0, dropped: 0, collapsed: new Map() };
      const before = lines().length;
      // 10,000 refusals: two routes for the owner, one for another key
      for (let i = 0; i < 10000; i++) {
        const route = i % 2 ? "/o/vol-a" : "/o/vol-b";
        a.refused({ keyHash: owner.keyHash }, "GET", `${route}?id=${i}:volatile`, 403, "volatile data is not exposed", "collapse");
      }
      for (let i = 0; i < 5; i++) a.refused({ keyHash: "other-key" }, "GET", "/o/vol-a", 403, "volatile data is not exposed", "collapse");
      // Each owner and route is visible at once
      expect(lines().length - before).to.equal(3);
      a.refusals.minute = minute - 1;
      a.flushDropped();
      const written = lines().slice(before);
      expect(written.length).to.equal(6);
      const repeats = written.map((e) => Number(/(\d+) more in the minute/.exec(String(e.detail))?.[1] ?? 0)).reduce((x, y) => x + y, 0);
      expect(3 + repeats).to.equal(10005);
      // Distinct routes past the cap are counted, not written
      a.refusals = { minute: Math.floor(Date.now() / 60000), count: 0, ownerCount: 0, dropped: 0, collapsed: new Map() };
      for (let i = 0; i < 200; i++) a.refused({ keyHash: owner.keyHash }, "GET", `/o/vol-${i}`, 403, "volatile data is not exposed", "collapse");
      expect(a.refusals.collapsed.size).to.equal(120);
      expect(a.refusals.dropped).to.equal(80);
    });

    it("does not expose volatile data from a public config written before the node started", async () => {
      const pid = path.join(dir, ".PID");
      setVolatile(true);
      fs.writeFileSync(pid, JSON.stringify({ activeledger: process.pid }));
      const later = new Date(Date.now() + 10 * 60000);
      fs.utimesSync(pid, later, later);
      expect(agent.collect.publicConfigStale()).to.equal(true);
      expect((await request("/o/status?id=a:volatile")).status).to.equal(403);
      const now = new Date();
      fs.utimesSync(pid, now, now);
      expect(agent.collect.publicConfigStale()).to.equal(false);
      expect((await request("/o/status?id=a:volatile")).status).to.equal(200);
      fs.rmSync(pid);
      expect(agent.collect.publicConfigStale()).to.equal(true);
      expect((await request("/o/status?id=a:volatile")).status).to.equal(403);
      fs.writeFileSync(pid, JSON.stringify({ activeledger: process.pid }));
      setVolatile(false);
    });

    it("does not expose volatile data when the node named in .PID is gone or its pid now names a later process", async () => {
      const pid = path.join(dir, ".PID");
      setVolatile(true);
      try {
        const dead = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).toString();
        fs.writeFileSync(pid, JSON.stringify({ activeledger: Number(dead) }));
        expect(agent.collect.publicConfigStale()).to.equal(true);
        expect((await request("/o/status?id=a:volatile")).status).to.equal(403);
        fs.writeFileSync(pid, "{}");
        expect(agent.collect.publicConfigStale()).to.equal(true);
        fs.writeFileSync(pid, JSON.stringify({ activeledger: process.pid }));
        expect(agent.collect.publicConfigStale()).to.equal(false);
      } finally {
        fs.writeFileSync(pid, JSON.stringify({ activeledger: process.pid }));
        setVolatile(false);
      }
    });

    it("refuses volatile reads while the audit chain is broken, and says so", async () => {
      setVolatile(true);
      try {
        expect((await request("/o/status?id=a:volatile")).status).to.equal(200);
        agent.lastChain = { ok: false, count: 1, breaks: [{ file: "audit.jsonl", line: 1, reason: "edited" }] } as any;
        const r = await request("/o/status?id=a:volatile");
        expect(r.status).to.equal(403);
        expect(r.body.error).to.include("chain is broken");
        expect((await request("/o/whoami")).body.chainBroken).to.equal(true);
      } finally {
        agent.lastChain = undefined;
        setVolatile(false);
      }
      expect((await request("/o/whoami")).body.chainBroken).to.equal(false);
    });

    it("removes the public config when the dashboard is turned off", () => {
      const file = path.join(dir, "owner", "removable.public.json");
      writePublicConfig({ dashboard: { enabled: true, exposeVolatile: true } }, file);
      expect(fs.existsSync(file)).to.equal(true);
      removePublicConfig({}, file);
      expect(fs.existsSync(file)).to.equal(false);
      removePublicConfig({}, file);
    });

    it("writes an owner's first read of a route in the hour, with the owner key hash", async () => {
      await request("/o/version");
      const { entries, chain } = agent.audit.read(undefined, 5);
      expect(chain.ok).to.equal(true);
      const last = entries[entries.length - 1];
      expect(last.owner.keyHash).to.equal(owner.keyHash);
      expect(last.request?.path).to.equal("/o/version");
      const count = agent.audit.read(undefined, 5).chain.count;
      await request("/o/version");
      await request("/o/version?again=1");
      expect(agent.audit.read(undefined, 5).chain.count).to.equal(count);
      const a = await request("/o/audit?limit=3");
      expect(a.body.entries).to.have.length(3);
      expect(a.body.chain.ok).to.equal(true);
      expect(a.body.chain.head.seq).to.equal(a.body.entries[2].seq);
    });

    it("pages the log back, without reads when asked, until its start", async () => {
      const all = AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.length;
      let before: number | null = null;
      const seen: number[] = [];
      for (let i = 0; i < 20; i++) {
        const r: any = await request(`/o/audit?limit=60&events=1${before ? `&before=${before}` : ""}`);
        expect(r.status).to.equal(200);
        expect(r.body.entries.every((e: any) => e.action !== "read")).to.equal(true);
        seen.push(...r.body.entries.map((e: any) => e.seq));
        if (r.body.next === null) break;
        expect(r.body.next).to.be.lessThan(before ?? Infinity);
        before = r.body.next;
      }
      const events = AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.slice(0, all).filter((e) => e.action !== "read").map((e) => e.seq);
      expect([...seen].sort((a, b) => a - b)).to.include.members(events);
      expect(new Set(seen).size).to.equal(seen.length);
    });

    it("wrote the start check to the audit log", () => {
      expect(agent.startChain?.ok).to.equal(true);
      const start = AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.find((e) => e.action === "start");
      expect(start?.result).to.equal("chain intact");
    });

    it("records a refused key's hash only when the key is pinned here", async () => {
      // Pinned key, bad signature
      const bad = await request("/o/role", { signature: ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, 1, { method: "GET", host: "x", path: "/", body: "" }, 2) });
      expect(bad.status).to.equal(401);
      expect(auditTail(1)[0].owner).to.deep.equal({ keyHash: owner.keyHash });
      // A key that is not pinned: its hash, chosen by the caller, is not stored (a fresh budget, so this address's first refusal is written)
      (agent as any).auditBudget = new AuditBudget(agent.audit);
      const other = ownerKey();
      const r = await request("/o/role", { key: other });
      expect(r.status).to.equal(401);
      const entry = auditTail(1)[0];
      expect(entry.owner).to.deep.equal({ keyHash: null, claimed: "unpinned" });
      expect(JSON.stringify(entry)).to.not.include(other.keyHash);
    });

    it("refuses a timestamp ahead of the window", async () => {
      const r = await request("/o/whoami", { ts: Date.now() + 61_000 });
      expect(r.status).to.equal(401);
    });

    it("answers OPTIONS with 204, no CORS headers and nothing in the audit log", async () => {
      const before = auditTail(1)[0].seq;
      const r = await request("/o/status", { method: "OPTIONS", sign: false, headers: { origin: "http://other.example", "access-control-request-method": "GET" } });
      expect(r.status).to.equal(204);
      expect(Object.keys(r.headers).filter((h) => h.startsWith("access-control-"))).to.deep.equal([]);
      expect(auditTail(1)[0].seq).to.equal(before);
    });

    it("refuses a request from another origin without writing it, and accepts its own origin", async () => {
      const before = auditTail(1)[0].seq;
      const r = await request("/o/status", { headers: { origin: "http://other.example" } });
      expect(r.status).to.equal(403);
      expect(Object.keys(r.headers).filter((h) => h.startsWith("access-control-"))).to.deep.equal([]);
      expect(auditTail(1)[0].seq).to.equal(before);
      expect((await request("/o/status", { headers: { origin: `http://127.0.0.1:${port}` } })).status).to.equal(200);
    });

    it("refuses a request body", async () => {
      const r = await request("/o/status", { body: "x".repeat(10), headers: { "content-length": "10" } });
      expect(r.status).to.equal(413);
    });

    it("answers Host [::1]:port and a tunnel's local port named in allowHosts", async () => {
      expect((await request("/o/whoami", { host: `[::1]:${port}` })).status).to.equal(200);
      expect((await request("/o/whoami", { host: "localhost:9443" })).status).to.equal(200);
      expect((await request("/o/whoami", { host: "localhost:9444" })).status).to.equal(421);
    });

    it("keeps counts only from /a/locks: no stream, umid or transaction", async () => {
      const r = await request("/o/sync");
      expect(r.status).to.equal(200);
      expect(r.body.locks).to.include({ held: 1, running: 1 });
      expect(r.body.locks.queued).to.deep.equal({ internal: 1, external: 1 });
      expect(JSON.stringify(r.body)).to.not.include("not-for-output");
    });

    it("logs an owner's 404s under one route key, whatever the path", async () => {
      const a = agent as any;
      a.readsLogged = { hour: Math.floor(Date.now() / 3600000), keys: new Set() };
      for (let i = 0; i < 20; i++) expect((await request(`/o/nothing-${i}`)).status).to.equal(404);
      expect(a.readsLogged.keys.size).to.equal(1);
      expect([...a.readsLogged.keys][0]).to.include("(unknown) 404");
      expect(auditTail(20).filter((e: any) => e.action === "read" && e.result === 404)).to.have.length(1);
    });

    it("caps signature checks of all addresses together a second, before checking", async () => {
      const a = agent as any;
      const limits = a.auth.checkLimits;
      a.auth.checkLimits = { perKey: 1, all: 1 };
      // Not known (loopback is), and no reserve left from an earlier test's signature
      a.knownSource = () => false;
      a.auth.recent.clear();
      try {
        const codes = [];
        for (let i = 0; i < 3; i++) codes.push((await request("/o/whoami")).status);
        expect(codes).to.include(503);
      } finally {
        a.auth.checkLimits = limits;
        delete a.knownSource;
      }
      expect(auditTail(10).some((e: any) => e.detail === "signature checks")).to.equal(true);
    });

    it("refuses the version 1 signature by default, records the version of a signature it accepts, and refuses an unknown version", async () => {
      const host = `127.0.0.1:${port}`;
      const binding = { method: "GET", host, path: "/o/whoami", body: "", audience: agent.agentId };
      const get = (ts: number, signature: string, version?: string, to = port, hostHeader = host) =>
        new Promise<number>((resolve, reject) => {
          const headers: Record<string, string> = { host: hostHeader, "x-owner-key": owner.keyHash, "x-owner-timestamp": String(ts), "x-owner-request-signature": signature };
          if (version) headers["x-owner-signature-version"] = version;
          const req = http.request({ host: "127.0.0.1", port: to, path: "/o/whoami", headers }, (res) => (res.resume(), resolve(res.statusCode!)));
          req.on("error", reject);
          req.end();
        });
      const next = () => (lastTs = Math.max(Date.now(), lastTs + 1));
      let ts = next();
      expect(await get(ts, ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, binding))).to.equal(401);
      expect(auditTail(3).some((e) => e.action === "refused" && e.detail === "signature version 1 is not accepted")).to.equal(true);
      ts = next();
      expect(await get(ts, ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, binding, 2), "3")).to.equal(401);
      expect(auditTail(3).some((e) => e.detail === "unknown signature version")).to.equal(true);

      // Version 2 is recorded in the entry; its signature does not verify as version 1
      ts = next();
      const v2 = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, binding, 2);
      expect(await get(ts, v2, "2")).to.equal(200);
      expect(ActiveCrypto.verifyBoundRequest(owner.publicPem, "ed25519", { key: owner.keyHash, timestamp: ts, signature: v2 }, binding, 60, ts, 1)).to.equal(false);
      const read = agent.audit.read(undefined, 20).entries.filter((e) => e.action === "read" || e.action === "volatile.read" || e.action === "refused");
      expect(read.some((e) => e.owner.sigVersion === 2)).to.equal(true);

      // Switched on in the config, a version 1 signature is accepted and recorded as such
      const legacy = new AgentServer(
        { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, audit: "agent/audit-v1.jsonl", node: "http://127.0.0.1:1", acceptSignatureV1: true },
        path.join(__dirname, "../packages/agent/src"),
        SEPARATE_USER
      );
      const legacyPort = ((await legacy.listen()).address() as any).port;
      try {
        ts = next();
        const lhost = `127.0.0.1:${legacyPort}`;
        const sig = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, { ...binding, host: lhost });
        expect(await get(ts, sig, undefined, legacyPort, lhost)).to.equal(200);
        expect(legacy.audit.read(undefined, 20).entries.some((e) => e.action === "read" && e.owner.sigVersion === 1)).to.equal(true);
      } finally {
        await legacy.close();
      }
    });

    it("enters keys pinned or removed at the node in the audit log, once, and from the log after a restart", () => {
      const nodeDir = tmp();
      const owners = path.join(nodeDir, "owner", "owners.json");
      const make = () => new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir }, undefined, SEPARATE_USER) as any;
      const events = (x: any) => x.audit.read(undefined, 100).entries.filter((e: any) => String(e.action).startsWith("owner."));
      const first = make();
      const a = addOwner(owners, { label: "first", type: "ed25519", publicPem: ownerKey().publicPem });
      first.ownersRead = 0;
      first.currentOwners();
      first.ownersRead = 0;
      first.currentOwners();
      expect(events(first).map((e: any) => [e.action, e.subject, e.owner.label])).to.deep.equal([["owner.add", { label: "first", keyHash: a.keyHash }, "agent"]]);
      // A restart reads the log and adds nothing; a key removed while it was off is entered
      fs.writeFileSync(owners, JSON.stringify({ owners: [] }));
      const second = make();
      second.currentOwners();
      expect(events(second).map((e: any) => e.action)).to.deep.equal(["owner.add", "owner.remove"]);
      second.ownersRead = 0;
      second.currentOwners();
      expect(events(second)).to.have.length(2);
    });

    it("checks the whole audit log at start and reports it on /o/audit", async () => {
      const r = await request("/o/audit?limit=1");
      expect(r.body.fullVerify.chain.ok).to.equal(true);
      expect(r.body.chain.first).to.match(/^[0-9a-f]{64}$/);
      agent.audit.append({ owner: { keyHash: null }, action: "read", result: 200 });
      expect(agent.runFullVerify().ok).to.equal(true);
      expect(agent.fullVerify!.chain.count).to.be.greaterThan(r.body.fullVerify.chain.count);
    });

    it("accepts a request signed the way the page signs it (WebCrypto Ed25519)", async function () {
      this.timeout(10000);
      const subtle = webcrypto.subtle;
      const pair = (await subtle.generateKey({ name: "Ed25519" } as any, false, ["sign", "verify"])) as CryptoKeyPair;
      const spki = Buffer.from(await subtle.exportKey("spki", pair.publicKey));
      const pem = `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
      const entry = addOwner(path.join(dir, "owner", "owners.json"), { label: "browser", type: "ed25519", publicPem: pem });
      expect(entry.keyHash).to.equal(ActiveCrypto.Hash.getHash(pem));
      await new Promise((r) => setTimeout(r, 2100)); // the owners file is read again every 2 s
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      const host = `127.0.0.1:${port}`;
      const empty = ActiveCrypto.Hash.getHash("");
      const fields = [entry.keyHash, String(ts), "GET", host, "/o/whoami", empty, agent.agentId];
      const text = ["bound-request-v2", ...fields.map((f) => `${f.length}:${f}`)].join("\n");
      const sig = Buffer.from(await subtle.sign({ name: "Ed25519" } as any, pair.privateKey, new TextEncoder().encode(text))).toString("base64");
      const r = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: "/o/whoami", headers: { host, "x-owner-key": entry.keyHash, "x-owner-timestamp": String(ts), "x-owner-request-signature": sig, "x-owner-signature-version": "2" } },
          (res) => (res.resume(), resolve(res.statusCode!))
        );
        req.on("error", reject);
        req.end();
      });
      expect(r).to.equal(200);
    });

    it("on a node with security.adminToken set, shows the reduced status the node gives without the token", async () => {
      // What /a/status answers a caller without the admin token: no node, quorum, pending or counters
      const reduced = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ status: 4, reference: "ref-self", left: "ref-a", right: "ref-b", pem: "node-pem-not-for-output", neighbourhood: { neighbours: { "ref-a": { isHome: true, state: "home" } } } }));
      });
      await new Promise<void>((r) => reduced.listen(0, "127.0.0.1", () => r()));
      const other = new AgentServer(
        { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, audit: "agent/audit-token.jsonl", node: `http://127.0.0.1:${(reduced.address() as any).port}` },
        path.join(__dirname, "../packages/agent/src"),
        SEPARATE_USER
      );
      const otherPort = ((await other.listen()).address() as any).port;
      try {
        const st = await request("/o/status", { port: otherPort });
        expect(st.status).to.equal(200);
        expect(st.body).to.include({ up: true, detail: false, version: null });
        expect(st.body.sentence).to.include("local status reads");
        const tx = await request("/o/transactions", { port: otherPort });
        expect(tx.body.counters).to.equal(null);
        expect(tx.body.reason).to.be.a("string");
        expect(JSON.stringify(st.body) + JSON.stringify(tx.body)).to.not.include("node-pem-not-for-output");
      } finally {
        await other.close();
        await new Promise((r) => reduced.close(r));
      }
    });

    it("serves the page without node data and with a strict content policy", async () => {
      const r = await request("/", { sign: false });
      expect(r.status).to.equal(200);
      expect(String(r.headers["content-security-policy"])).to.include("default-src 'none'");
      expect(String(r.body)).to.include("app.js");
    });
  });
});
