import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { AGENT_DEFAULTS, AgentConfig, bindRefusal, loadAgentConfig, nodeRefusal } from "../packages/agent/src/config";
import { OwnerAuth, addOwner, loadOwners } from "../packages/agent/src/auth";
import { AuditLog } from "../packages/agent/src/audit";
import { hash8, publicConfig, reduceConfig, reduceField, writePublicConfig } from "../packages/agent/src/publicconfig";
import { summariseLog } from "../packages/agent/src/logs";
import { AgentServer } from "../packages/agent/src/server";
import { TxCounters } from "../packages/network/src/network/txcounters";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-test-"));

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

    it("listens on loopback by default and on a private address only when allowed", () => {
      expect(AGENT_DEFAULTS.host).to.equal("127.0.0.1");
      expect(bindRefusal({ host: "127.0.0.1", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "::1", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "localhost", allowPrivateBind: false })).to.equal(undefined);
      expect(bindRefusal({ host: "0.0.0.0", allowPrivateBind: false })).to.be.a("string");
      expect(bindRefusal({ host: "0.0.0.0", allowPrivateBind: true })).to.be.a("string");
      expect(bindRefusal({ host: "::", allowPrivateBind: true })).to.be.a("string");
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: false })).to.be.a("string");
      expect(bindRefusal({ host: "10.1.2.3", allowPrivateBind: true })).to.equal(undefined);
      expect(bindRefusal({ host: "192.168.0.4", allowPrivateBind: true })).to.equal(undefined);
      expect(bindRefusal({ host: "172.20.0.1", allowPrivateBind: true })).to.equal(undefined);
      expect(bindRefusal({ host: "100.100.1.1", allowPrivateBind: true })).to.equal(undefined);
      expect(bindRefusal({ host: "fd12:3456::1", allowPrivateBind: true })).to.equal(undefined);
      expect(bindRefusal({ host: "172.32.0.1", allowPrivateBind: true })).to.be.a("string");
      expect(bindRefusal({ host: "8.8.8.8", allowPrivateBind: true })).to.be.a("string");
    });

    it("reads the node on this machine only", () => {
      expect(nodeRefusal({ node: "http://127.0.0.1:5260" })).to.equal(undefined);
      expect(nodeRefusal({ node: "http://10.0.0.2:5260" })).to.be.a("string");
      expect(nodeRefusal({ node: "http://u:p@127.0.0.1:5260" })).to.be.a("string");
      expect(nodeRefusal({ node: "file:///etc" })).to.be.a("string");
    });

    it("refuses to start on a public address", async () => {
      const dir = tmp();
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, host: "0.0.0.0", port: 0 });
      let caught: any;
      await agent.listen().catch((e) => (caught = e));
      expect(caught).to.be.instanceOf(Error);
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
      expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      raw.owners.push({ label: "b", keyHash: "0".repeat(64), type: "ed25519", publicPem: ownerKey().publicPem, roles: ["read"] });
      fs.writeFileSync(file, JSON.stringify(raw));
      expect(loadOwners(file).map((o) => o.label)).to.deep.equal(["a"]);
    });

    it("accepts a signed request once, and refuses a changed or replayed one", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      let now = 1_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now);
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

    it("refuses missing headers, unknown keys, old timestamps and timestamps from before the start", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      let now = 5_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now);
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

    it("needs the role a route asks for", () => {
      const a = ownerKey();
      const owners = [{ label: "a", keyHash: a.keyHash, type: "ed25519", publicPem: a.publicPem, roles: ["read" as const] }];
      const now = 9_000_000;
      const auth = new OwnerAuth(() => owners, 60, () => now);
      const ts = now + 1;
      const r = auth.check({ key: a.keyHash, timestamp: String(ts), signature: ActiveCrypto.signBoundRequest(a.pair, a.keyHash, ts, binding) }, binding, "approve");
      expect(r.ok).to.equal(false);
      expect((r as any).status).to.equal(403);
    });
  });

  describe("audit log", () => {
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
      expect(edited.brokenAtLine).to.equal(2);

      fs.writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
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
      expect(pub.fields["neighbourhood"]).to.have.keys(["length", "hash8"]);
      expect(pub.fields["hybrid"]).to.equal(false);
      expect(pub.node).to.deep.equal({ build: 51300, chain: 7, port: 5260 });
      expect(pub.store).to.deep.equal({ port: 5259, databases: ["activeledger", "activeledgerevents", "activeledgererrors"] });
      expect(pub.dashboard.exposeVolatile).to.equal(false);
    });

    it("never shows a secret-named path as a value, whatever the field list asks", () => {
      expect(reduceField(config, { path: "security.adminToken", as: "value" })).to.equal("[not shown]");
      expect(reduceField(config, { path: "db.url", as: "value" })).to.equal("[not shown]");
      expect(reduceField(config, { path: "neighbourhood", as: "sorted-names" })).to.deep.equal([]);
      expect(reduceField(config, { path: "neighbourhood", as: "count+hash8" })).to.have.keys(["count", "hash8"]);
      expect(reduceField({ list: ["a", "10.0.0.1", "h:5260", "http://x", "b"] }, { path: "list", as: "sorted-names" })).to.deep.equal(["a", "b"]);
      expect(reduceConfig({ a: { b: 1 } }, [{ path: "a", as: "count" }, { path: "a", as: "keys" }])).to.deep.equal({ a: 1, "a:keys": ["b"] });
    });

    it("is written whole, mode 0640", () => {
      const dir = tmp();
      const file = writePublicConfig(config, path.join(dir, "owner", "config.public.json"));
      expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).schema).to.equal(1);
      expect(fs.readdirSync(path.dirname(file))).to.deep.equal(["config.public.json"]);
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
      ].join("\n");
      const s = summariseLog(text, undefined, true);
      expect(s.lines).to.equal(5);
      expect(s.byLevel).to.deep.equal({ INFO: 2, WARN: 1, ERROR: 1, FATAL: 1 });
      expect(s.byCode).to.deep.equal({ "1510": 1 });
      expect(s.patterns["Failed to save"]).to.equal(1);
      expect(s.patterns["FATAL"]).to.equal(1);
      expect(s.sync).to.deep.equal({ spi: 1, catchUp: 1 });
      expect(s.lastErrorAt).to.equal(1766300003000);
      const out = JSON.stringify(s);
      expect(out).to.not.include("body-not-for-output");
      expect(out).to.not.include("secret-body-text");
    });
  });

  describe("transaction counters", () => {
    it("keeps the last hour by minute", () => {
      const c = new TxCounters();
      const t0 = Math.floor(1766300000000 / 60000) * 60000;
      c.note("committed", t0);
      c.note("committed", t0 + 1000);
      c.note("failed", t0 + 60_000);
      c.note("committed", t0 + 30 * 60_000);
      const s = c.summary(t0 + 30 * 60_000);
      expect(s.lastHour).to.deep.equal({ committed: 3, failed: 1 });
      expect(s.perMinute.map((m) => m.committed)).to.deep.equal([2, 0, 1]);
      const later = c.summary(t0 + 61 * 60_000);
      expect(later.lastHour).to.deep.equal({ committed: 1, failed: 0 });
      expect(later.sinceStart).to.deep.equal({ committed: 3, failed: 1 });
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
      opts: { method?: string; host?: string; sign?: boolean; ts?: number; signature?: string } = {}
    ): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const method = opts.method ?? "GET";
        const host = opts.host ?? `127.0.0.1:${port}`;
        const headers: Record<string, string> = { host };
        if (opts.sign !== false) {
          const ts = opts.ts ?? Math.max(Date.now(), lastTs + 1);
          lastTs = ts;
          headers["x-owner-key"] = owner.keyHash;
          headers["x-owner-timestamp"] = String(ts);
          headers["x-owner-request-signature"] =
            opts.signature ?? ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, { method, host, path: urlPath, body: "" });
        }
        const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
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
        req.end();
      });

    const setVolatile = (on: boolean) =>
      writePublicConfig({ build: 51300, chain: { id: 7 }, dashboard: { enabled: true, exposeVolatile: on } }, path.join(dir, "owner", "config.public.json"));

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
          res.end(JSON.stringify({ L: { s1: "u1" }, Q: { internal: [{ umid: "u2", running: true, queuedAt: Date.now() - 2000 }], external: [] } }));
        } else {
          res.statusCode = 404;
          res.end("{}");
        }
      });
      await new Promise<void>((r) => node.listen(0, "127.0.0.1", () => r()));
      owner = ownerKey();
      addOwner(path.join(dir, "agent", "owners.json"), {
        label: "tablet",
        type: "ed25519",
        publicPem: owner.publicPem,
      });
      setVolatile(false);
      const config: AgentConfig = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port: 0,
        nodeDir: dir,
        node: `http://127.0.0.1:${(node.address() as any).port}`,
      };
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"));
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
      const signature = ActiveCrypto.signBoundRequest(owner.pair, owner.keyHash, ts, { method: "GET", host, path: "/o/whoami", body: "" });
      expect((await request("/o/whoami", { ts, signature })).status).to.equal(200);
      expect((await request("/o/whoami", { ts, signature })).status).to.equal(401);
    });

    it("is read only", async () => {
      expect((await request("/o/status", { method: "POST" })).status).to.equal(405);
    });

    it("reduces the node status and drops the node key", async () => {
      const r = await request("/o/status");
      expect(r.status).to.equal(200);
      expect(r.body.up).to.equal(true);
      expect(r.body.version).to.equal("5.13.1");
      expect(r.body.quorum.reached).to.equal(true);
      expect(r.body.asOf).to.be.a("string");
      expect(JSON.stringify(r.body)).to.not.include("node-pem-not-for-output");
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

    it("writes every request to the audit log with the owner key hash", async () => {
      await request("/o/version");
      const { entries, chain } = agent.audit.read(undefined, 5);
      expect(chain.ok).to.equal(true);
      const last = entries[entries.length - 1];
      expect(last.owner.keyHash).to.equal(owner.keyHash);
      expect(last.request?.path).to.equal("/o/version");
      const a = await request("/o/audit?limit=3");
      expect(a.body.entries).to.have.length(3);
      expect(a.body.chain.ok).to.equal(true);
    });

    it("accepts a request signed the way the page signs it (WebCrypto Ed25519)", async function () {
      this.timeout(10000);
      const subtle = globalThis.crypto.subtle;
      const pair = (await subtle.generateKey({ name: "Ed25519" } as any, false, ["sign", "verify"])) as CryptoKeyPair;
      const spki = Buffer.from(await subtle.exportKey("spki", pair.publicKey));
      const pem = `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
      const entry = addOwner(path.join(dir, "agent", "owners.json"), { label: "browser", type: "ed25519", publicPem: pem });
      expect(entry.keyHash).to.equal(ActiveCrypto.Hash.getHash(pem));
      await new Promise((r) => setTimeout(r, 2100)); // the owners file is read again every 2 s
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      const host = `127.0.0.1:${port}`;
      const empty = ActiveCrypto.Hash.getHash("");
      const text = [entry.keyHash, ts, "GET", host, "/o/whoami", empty].join(":");
      const sig = Buffer.from(await subtle.sign({ name: "Ed25519" } as any, pair.privateKey, new TextEncoder().encode(text))).toString("base64");
      const r = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: "/o/whoami", headers: { host, "x-owner-key": entry.keyHash, "x-owner-timestamp": String(ts), "x-owner-request-signature": sig } },
          (res) => (res.resume(), resolve(res.statusCode!))
        );
        req.on("error", reject);
        req.end();
      });
      expect(r).to.equal(200);
    });

    it("serves the page without node data and with a strict content policy", async () => {
      const r = await request("/", { sign: false });
      expect(r.status).to.equal(200);
      expect(String(r.headers["content-security-policy"])).to.include("default-src 'none'");
      expect(String(r.body)).to.include("app.js");
    });
  });
});
