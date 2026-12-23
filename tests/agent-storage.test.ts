import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { AGENT_DEFAULTS, loadAgentConfig } from "../packages/agent/src/config";
import { Collectors } from "../packages/agent/src/collect";
import { nodeVolatileLine, publicConfig, writePublicConfig } from "../packages/agent/src/publicconfig";
import { NODE_MODE_HINT, StoreErrorLog, agentVolatileLine, nodeViewGet, parseStorage, storeAddress, storeErrorText } from "../packages/agent/src/storage";
import { StoreView, StoreViewDb } from "../packages/network/src/network/storeview";
import { StoreViewAuth } from "../packages/utilities/src/storeview";
import { storageUpstream } from "../packages/agent/src/live";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-storage-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A port nothing listens on: opened, then closed */
const closedPort = async (): Promise<number> => {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
};

describe("Node agent, store access", () => {
  describe("the storage setting", () => {
    it("defaults to direct and takes node, a host and a port", () => {
      expect(parseStorage(undefined)).to.deep.equal({ mode: "direct", host: "", port: 0 });
      expect(parseStorage({ mode: "node" })).to.deep.equal({ mode: "node", host: "", port: 0 });
      expect(parseStorage({ host: "[::1]", port: 5259 })).to.deep.equal({ mode: "direct", host: "::1", port: 5259 });
      expect(parseStorage({ host: "store.internal" }).host).to.equal("store.internal");
    });

    it("refuses what it cannot use, and the agent will not start with it", () => {
      for (const bad of [[], "node", { mode: "socket" }, { host: "http://x" }, { host: "a:5259" }, { port: "5259" }, { port: 70000 }]) {
        expect(() => parseStorage(bad), JSON.stringify(bad)).to.throw();
      }
      const file = path.join(tmp(), "config.json");
      fs.writeFileSync(file, JSON.stringify({ storage: { mode: "proxy" } }));
      expect(() => loadAgentConfig(file)).to.throw(/storage.mode .* in /);
    });

    it("picks the address: node mode, then the setting, then the store's own address, then loopback", () => {
      const direct = parseStorage(undefined);
      expect(storeAddress(parseStorage({ mode: "node", port: 1 }), { port: 5259 })).to.deep.equal({ mode: "node" });
      expect(storeAddress(direct, { port: 5259 })).to.deep.include({ mode: "direct", host: "127.0.0.1", port: 5259, address: "127.0.0.1:5259" });
      expect(storeAddress(direct, { port: 5259, host: "10.1.2.3" })).to.deep.include({ address: "10.1.2.3:5259" });
      expect(storeAddress(parseStorage({ host: "::1", port: 6000 }), { port: 5259, host: "10.1.2.3" })).to.deep.include({ address: "[::1]:6000" });
      const none = storeAddress(direct, { port: null });
      expect(none.mode).to.equal("none");
      expect((none as any).reason).to.include("storage.port");
    });
  });

  describe("the start-up lines about volatile data", () => {
    it("say whether volatile data is exposed, and in node mode that the node keeps it back", () => {
      expect(nodeVolatileLine({ dashboard: { enabled: true } })).to.include("blocked from the dashboard");
      expect(nodeVolatileLine({ dashboard: { enabled: true, exposeVolatile: true } })).to.include("exposed to the dashboard's owners");
      expect(agentVolatileLine(false, "node")).to.include("the node keeps it back");
      expect(agentVolatileLine(false, "direct")).to.include("blocked by this agent");
      expect(agentVolatileLine(true, "direct")).to.include("exposed to owners");
    });
  });

  describe("the public config", () => {
    it("names the store's address only when it listens on one address loopback would miss", () => {
      const host = (h: unknown) => publicConfig({ db: { selfhost: { port: "5259", host: h }, database: "activeledger" } }).store.host;
      expect(host("127.0.0.1")).to.equal(undefined);
      expect(host("0.0.0.0")).to.equal(undefined);
      expect(host("::")).to.equal(undefined);
      expect(host(undefined)).to.equal(undefined);
      expect(host("10.0.0.5")).to.equal("10.0.0.5");
      expect(host("[::1]")).to.equal("::1");
      expect(host("localhost")).to.equal("localhost");
      expect(host("bad host/name")).to.equal(undefined);
    });
  });

  describe("errors", () => {
    it("names the address tried and what to set when the connection is refused or reset", () => {
      for (const code of ["ECONNREFUSED", "ECONNRESET"]) {
        const t = storeErrorText(Object.assign(new Error(`connect ${code} 127.0.0.1:5259`), { code }), "127.0.0.1:5259");
        expect(t.error).to.equal(`the store at 127.0.0.1:5259 refused the agent's connection (${code})`);
        expect(t.hint).to.equal(NODE_MODE_HINT);
        expect(t.hint).to.include('"mode": "node"');
      }
      expect(storeErrorText(new Error("timeout"), "a:1").error).to.equal("the store at a:1 did not answer in time");
      expect(storeErrorText(new Error("status 500"), "a:1")).to.deep.equal({ error: "the store at a:1 could not be read: status 500" });
    });

    it("writes the first failure at once, then at most one line an interval, and one when the store answers again", () => {
      const lines: string[] = [];
      let now = 0;
      const log = new StoreErrorLog(1000, (l) => lines.push(l), () => now);
      log.ok("a:1");
      log.failed({ error: "e1", hint: "h" });
      log.failed({ error: "e1" });
      now = 500;
      log.failed({ error: "e1" });
      expect(lines).to.deep.equal(["store not readable: e1. h"]);
      now = 1500;
      log.failed({ error: "e2" });
      expect(lines[1]).to.equal("store not readable: e2 (2 more since the last line)");
      log.ok("a:1");
      log.ok("a:1");
      expect(lines.slice(2)).to.deep.equal(["store readable again at a:1"]);
    });

    it("reports a refused store once for every database, with the address and the hint, and writes it to the output", async () => {
      const dir = tmp();
      const port = await closedPort();
      writePublicConfig({ db: { selfhost: { port }, database: "activeledger", event: "activeledgerevents", error: "activeledgererrors" }, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      const collect = new Collectors({ ...AGENT_DEFAULTS, nodeDir: dir });
      const lines: string[] = [];
      (collect as any).storeLog = new StoreErrorLog(60000, (l) => lines.push(l));
      const report = await collect.store.get();
      expect(report).to.deep.include({ reachable: false, mode: "direct", address: `127.0.0.1:${port}`, error: `the store at 127.0.0.1:${port} refused the agent's connection (ECONNREFUSED)`, hint: NODE_MODE_HINT });
      expect(report.databases).to.deep.equal([{ name: "activeledger" }, { name: "activeledgerevents" }, { name: "activeledgererrors" }]);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include(`127.0.0.1:${port}`).and.include("storage");
    });

    it("gives Live the reason the event stream failed", async () => {
      const port = await closedPort();
      const seen: Array<[string, string | undefined]> = [];
      storageUpstream(port, "activeledgerevents")(() => {}, (s, reason) => seen.push([s, reason]));
      await sleep(100);
      expect(seen).to.deep.equal([["error", `the store at 127.0.0.1:${port} refused the agent's connection (ECONNREFUSED)`]]);
    });
  });

  describe("the node's store view", () => {
    const SECRET = "ab".repeat(32);
    const rows = [
      { id: "s1", key: "s1", value: { rev: "1-a" }, doc: { _id: "s1", _rev: "1-a", balance: 5 } },
      { id: "s1:stream", key: "s1:stream", value: { rev: "1-b" } },
      { id: "s1:volatile", key: "s1:volatile", value: { rev: "1-c" }, doc: { _id: "s1:volatile", secret: "local" } },
    ];
    const asked: any[] = [];
    const db = (name: string): StoreViewDb => ({
      info: async () => ({ db_name: name, doc_count: 3, data_size: 100, extra: "not passed on" }),
      allDocs: async (o: any) => (asked.push(o), { total_rows: 3, rows: o.descending ? rows.slice().reverse() : rows }),
      get: async (id: string) => rows.find((r) => r.id === id)?.doc ?? (id === "marker" ? { notFound: true, code: "LEVEL_NOT_FOUND" } : Promise.reject(new Error("missing"))),
    });
    let clock = 1_800_000_000_000;
    const make = (over: Partial<{ enabled: boolean; volatile: boolean; keyFile: string }> = {}) => {
      const dir = tmp();
      const keyFile = path.join(dir, "storeview.key");
      fs.writeFileSync(keyFile, SECRET, { mode: 0o640 });
      fs.chmodSync(keyFile, 0o640);
      return new StoreView({
        dbs: () => ({ activeledger: db("activeledger"), activeledgerevents: db("activeledgerevents") }),
        enabled: () => over.enabled ?? true,
        volatile: () => over.volatile ?? false,
        keyFile: () => over.keyFile ?? keyFile,
        port: () => 5260,
        now: () => clock,
      });
    };
    let n = 0;
    const signed = (pathAndQuery: string, opts: { secret?: string; port?: number; time?: number; nonce?: string; loopback?: boolean } = {}) => {
      const [p, q = ""] = pathAndQuery.split("?");
      const time = opts.time ?? clock;
      const nonce = opts.nonce ?? (++n).toString(16).padStart(32, "0");
      const target = `/a/storeview/${p}${q ? `?${q}` : ""}`;
      return { method: "GET", path: p, query: q, remoteLoopback: opts.loopback ?? true, time: String(time), nonce, signature: StoreViewAuth.signRequest(opts.secret ?? SECRET, StoreViewAuth.audience(opts.port ?? 5260), time, nonce, "GET", target) };
    };
    const body = (a: { body: string }) => JSON.parse(a.body);

    describe("read by the agent over HTTP", () => {
      let server: http.Server;
      let base: string;
      let view: StoreView;
      let tamper = false;
      before(async () => {
        clock = Date.now();
        view = make();
        server = http.createServer(async (req, res) => {
          const [p, q = ""] = String(req.url).split("?");
          const a = await view.handle({ method: String(req.method), path: p.slice("/a/storeview/".length), query: q, remoteLoopback: true, time: req.headers["x-storeview-time"] as string, nonce: req.headers["x-storeview-nonce"] as string, signature: req.headers["x-storeview-signature"] as string });
          res.writeHead(a.status, a.headers);
          res.end(tamper ? a.body.replace("balance", "Balance") : a.body);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
        base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
      });
      after(() => new Promise((r) => server.close(r)));

      it("signs for the node's port, checks the node's signature, and fails closed on an answer it did not sign", async () => {
        clock = Date.now();
        (view as any).options.port = () => new URL(base).port;
        const r = await nodeViewGet(base, SECRET, "/activeledger/s1");
        expect(r).to.deep.equal({ status: 200, body: { _id: "s1", _rev: "1-a", balance: 5 } });
        tamper = true;
        try {
          let err: any;
          await nodeViewGet(base, SECRET, "/activeledger/s1").catch((e) => (err = e));
          expect(String(err?.message)).to.include("not signed with this agent's key");
        } finally {
          tamper = false;
        }
        const wrong = await nodeViewGet(base, "cd".repeat(32), "/activeledger/s1");
        expect(wrong.status).to.equal(502);
        expect(wrong.body.error).to.include("refused this agent's signature");
      });

      it("explains a refusal the node gives before it checks the signature", async () => {
        const said: Array<[number, string]> = [
          [403, "the store view does not answer through a proxy (x-forwarded-for); the agent must use the node's own loopback address"],
          [503, "the store view key is not used: owner/storeview.key can be read or written by others (mode 644); set it to 0640"],
        ];
        for (const [status, error] of said) {
          const plain = http.createServer((_req, res) => (res.writeHead(status), res.end(JSON.stringify({ error }))));
          await new Promise<void>((r) => plain.listen(0, "127.0.0.1", () => r()));
          try {
            const r = await nodeViewGet(`http://127.0.0.1:${(plain.address() as net.AddressInfo).port}`, SECRET, "/_all_dbs");
            expect(r.status).to.equal(status === 403 ? 502 : 503);
            expect(r.body.error).to.include(status === 403 ? "came through a proxy" : "can be read or written by others");
          } finally {
            await new Promise((r) => plain.close(r));
          }
        }
      });

      it("reads the Store panel through the view in node mode, with counts", async () => {
        clock = Date.now();
        const dir = tmp();
        writePublicConfig({ db: { selfhost: { port: 1 }, database: "activeledger", event: "activeledgerevents" }, dashboard: { enabled: true, storeView: true } }, path.join(dir, "owner", "config.public.json"));
        fs.writeFileSync(path.join(dir, "owner", "storeview.key"), SECRET);
        const report = await new Collectors({ ...AGENT_DEFAULTS, nodeDir: dir, node: base, storage: { mode: "node", host: "", port: 0 } }).store.get();
        expect(report).to.deep.include({ reachable: true, mode: "node" });
        expect(report.databases).to.deep.equal([
          { name: "activeledger", docCount: 3, dataSize: 100 },
          { name: "activeledgerevents", docCount: 3, dataSize: 100 },
        ]);
        fs.rmSync(path.join(dir, "owner", "storeview.key"));
        const none = await new Collectors({ ...AGENT_DEFAULTS, nodeDir: dir, node: base, storage: { mode: "node", host: "", port: 0 } }).store.get();
        expect(none.error).to.include("cannot read owner/storeview.key");
      });
    });
  });
});
