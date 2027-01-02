import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { ActiveCrypto } from "../packages/crypto/src";
import { defaultConfig } from "../packages/hybrid/src/config";
import { HybridNode } from "../packages/hybrid/src/node";
import { UpstreamError } from "../packages/hybrid/src/http-upstream";
import { ContractBuilder } from "../packages/hybrid/src/contracts";
import { docHash } from "../packages/hybrid/src/verify";
import { BootstrapError } from "../packages/hybrid/src/bootstrap";

const generated = new ActiveCrypto.KeyPair("rsa").generate();
const nodeKeys = [0, 1, 2].map(() => {
  const pair = new ActiveCrypto.KeyPair("rsa");
  return { pair, pem: pair.generate().pub.pkcs8pem };
});
const nodePem = nodeKeys[0].pem;
/** What the nth node of the setup stream says its build is */
const says = (level: number, n = 0) => {
  const time = Date.now();
  return { level, time, sig: ActiveCrypto.signDigest(nodeKeys[n].pair, ActiveCrypto.buildDigest("setup", level, time)) };
};

const setupDoc = {
  _id: "setup",
  _rev: "2-s",
  neighbourhood: [{ host: "h", port: 1, identity: { type: "rsa", public: nodePem } }],
  consensus: { reached: 60 },
};

/** An upstream that serves a script: a bootstrap, and a feed that heartbeats then idles */
const upstream = (over: any = {}) => {
  const feeds: string[] = [];
  const up: any = {
    id: "up1",
    feeds,
    bootstrap: async () => ({ setup: setupDoc, required: [], contracts: [], cursor: "umid:5,u5", minVersion: "5.1.0", ...over.bootstrap }),
    head: async () => ({ cursor: "umid:5,u5", time: Date.now() }),
    feed: async (cursor: string, _onItem: any, signal: AbortSignal, onBeat: any) => {
      feeds.push(cursor);
      onBeat(over.head ?? "umid:5,u5", Date.now());
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    streams: async () => ({ docs: [], missing: [] }),
    umid: async () => undefined,
    attest: async () => undefined,
    peers: async () => [],
    submit: async () => ({}),
    ...over.methods,
  };
  return up;
};

const get = (port: number, p: string, method = "GET") =>
  new Promise<{ status: number; body: any }>((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path: p, method }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(data || "null") }));
    }).on("error", reject).end();
  });

describe("HybridNode", () => {
  let dir: string;
  let node: HybridNode | undefined;
  let steps: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-node-"));
    fs.writeFileSync(path.join(dir, ".identity"), JSON.stringify(generated));
    steps = [];
    node = undefined;
  });
  afterEach(async () => node?.stop());

  const make = (up: any, over: any = {}) => {
    const config = { ...defaultConfig(), port: 0, upstreams: [{ host: "h", port: 1, transport: "http" as const }], ...over.config };
    node = new HybridNode({
      config,
      dataDir: path.join(dir, "data"),
      identityPath: path.join(dir, ".identity"),
      version: "5.1.0",
      onStep: (s, e) => steps.push(`${s}:${e}`),
      makeUpstream: () => up,
      progressMs: 5,
      prepareWorkspace: false,
      ...over,
    });
    return node;
  };

  it("runs the steps in order and becomes ready once the head is confirmed", async () => {
    const n = make(upstream());
    await n.start();
    expect(steps).to.deep.equal([
      "config:begin", "config:done", "identity:begin", "identity:done", "store:begin", "store:done",
      "bootstrap:begin", "bootstrap:done", "catching up:begin", "catching up:done", "ready:begin", "ready:done",
    ]);
    expect(n.state.ready).to.equal(true);
    expect(n.state.reason).to.equal(undefined);
    expect(n.state.cursor).to.equal("umid:5,u5");
  });

  it("serves /health: 503 starting during bootstrap, 200 ready after", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let seen: { status: number; body: any } | undefined;
    const up = upstream({ methods: {} });
    const realBootstrap = up.bootstrap;
    let n!: HybridNode;
    up.bootstrap = async () => {
      seen = await get(n.port!, "/health");
      await gate;
      return realBootstrap();
    };
    n = make(up);
    const started = n.start();
    for (let i = 0; i < 200 && !seen; i++) await new Promise((r) => setTimeout(r, 5));
    release();
    await started;
    expect(seen!.status).to.equal(503);
    expect(seen!.body).to.include({ ready: false, reason: "starting" });
    const after = await get(n.port!, "/health");
    expect(after.status).to.equal(200);
    expect(after.body).to.include({ ready: true, cursor: "umid:5,u5" });
  });

  it("resumes from the stored cursor instead of the bootstrap's", async () => {
    const first = make(upstream());
    await first.start();
    await first.stop();
    // Pretend it applied more before it stopped
    const { openEmbeddedStorage } = await import("../packages/storage/src/embedded");
    const store = await openEmbeddedStorage(path.join(dir, "data"));
    const { saveCursor } = await import("../packages/hybrid/src/bootstrap");
    await saveCursor(store, "umid:9,u9");
    await store.close();

    const up = upstream({ head: "umid:9,u9" });
    const second = make(up);
    await second.start();
    expect(up.feeds[0]).to.equal("umid:9,u9");
    expect(second.state.cursor).to.equal("umid:9,u9");
  });

  it("an outdated release stays up, not ready, and applies nothing", async () => {
    const up = upstream({ bootstrap: { minVersion: "6.0.0" } });
    const n = make(up);
    await n.start();
    expect(n.state.ready).to.equal(false);
    expect(n.state.reason).to.equal("outdated");
    expect(n.state.minVersion).to.equal("6.0.0");
    expect(steps).to.not.include("catching up:begin");
    const h = await get(n.port!, "/health");
    expect(h.status).to.equal(503);
    expect(h.body).to.include({ reason: "outdated", minVersion: "6.0.0" });
    expect(up.feeds).to.deep.equal([]);
  });

  it("fails start with the reason when no upstream bootstraps, and reports the step", async () => {
    const up = upstream({ methods: { bootstrap: async () => { throw new UpstreamError("refused", "refused", 403); } } });
    const n = make(up);
    let err: any;
    try { await n.start(); } catch (e) { err = e; }
    expect(err).to.be.instanceOf(BootstrapError);
    expect(err.refused).to.equal(true);
    expect(steps).to.include("bootstrap:fail");
    expect(n.state.ready).to.equal(false);
  });

  it("fails at the identity step for a missing identity file", async () => {
    fs.rmSync(path.join(dir, ".identity"));
    const n = make(upstream());
    let err: any;
    try { await n.start(); } catch (e) { err = e; }
    expect(err).to.be.instanceOf(Error);
    expect(steps).to.include("identity:fail");
  });

  it("reports catching-up progress while behind", async () => {
    const progress: number[] = [];
    const up = upstream({ head: "umid:9000,u9" });
    const n = make(up, { onProgress: (lag: number) => progress.push(lag), maxStartLagSeconds: 10_000 });
    await n.start();
    expect(progress.length).to.be.greaterThan(0);
  });

  it("shows what its supernode adopted in /health, and carries on from the same place after a restart", async () => {
    const given: any[] = [];
    const up = upstream();
    const feed = up.feed;
    up.feed = async (cursor: string, onItem: any, signal: AbortSignal, onBeat: any, _rejected: any, adopted: any) => {
      given.push(adopted.from);
      adopted.heard({ cursor: "umid:3000,u1", adopted: ["u1"] });
      return feed(cursor, onItem, signal, onBeat);
    };
    const n = make(up);
    await n.start();
    const { status, body } = await get(n.port!, "/health");
    expect(status).to.equal(200);
    expect(body.adopted).to.deep.include({ waiting: 1, more: false, applied: 0, unresolved: 0 });
    await n.stop();
    const m = make(up);
    await m.start();
    expect(given[given.length - 1]).to.equal("umid:3000,u1");
    expect((await get(m.port!, "/health")).body.adopted.waiting).to.equal(1);
  });

  it("takes what its supernode refused, shows the counts in /health and lists it with the divergences", async () => {
    const given: any[] = [];
    const up = upstream();
    const feed = up.feed;
    up.feed = async (cursor: string, onItem: any, signal: AbortSignal, onBeat: any, rejected: any) => {
      given.push(rejected.from);
      rejected.heard({ cursor: "ab-1", rejected: [{ umid: "u1", time: 3000, class: "contract" }] });
      return feed(cursor, onItem, signal, onBeat);
    };
    const n = make(up);
    await n.start();
    const { body } = await get(n.port!, "/health");
    expect(body.rejected).to.have.length(1);
    expect(body.rejected[0]).to.deep.include({ supernode: "up1", notices: 1, waiting: 1, committed: {}, behind: false });

    const store = (n as any).store;
    const { writeDivergence } = await import("../packages/hybrid/src/divergence");
    await writeDivergence(store, { umid: "u2", kind: "output-mismatch", at: new Date(2000).toISOString() } as any);
    const record = { umid: "u1", kind: "rejected-but-committed", supernode: "up1", class: "contract", at: new Date(3000).toISOString(), attestations: [{ node: "n2" }], umidDoc: { x: 1 } };
    await store.events.post({ _id: "rejected:0000000003000,u1,up1", ...record });
    const all = (await get(n.port!, "/divergences")).body;
    expect(all.map((d: any) => d.umid)).to.deep.equal(["u2", "u1"]);
    expect(all[1]).to.deep.include({ attestedBy: ["n2"] }).and.not.to.have.property("umidDoc");
    expect((await get(n.port!, "/divergences?umid=u1")).body).to.deep.equal([record]);
    expect((await get(n.port!, "/divergences?umid=a:b")).status).to.equal(400);

    // Carries on from the same place
    await n.stop();
    const again = make(up);
    await again.start();
    expect(given).to.deep.equal(["", "ab-1"]);
  });

  it("answers the CLI's divergences and prune requests from loopback", async () => {
    const n = make(upstream());
    await n.start();
    const { writeDivergence } = await import("../packages/hybrid/src/divergence");
    const store = (n as any).store;
    await writeDivergence(store, { umid: "u1", kind: "output-mismatch", supernodeTally: { yes: 3, no: 0 }, localResult: {}, $revs: { $i: {}, $o: {} }, at: new Date(2000).toISOString() } as any);
    await writeDivergence(store, { umid: "u2", kind: "output-mismatch", supernodeTally: { yes: 3, no: 0 }, localResult: {}, $revs: { $i: {}, $o: {} }, at: new Date(9000).toISOString() } as any);
    const all = await get(n.port!, "/divergences");
    expect(all.status).to.equal(200);
    expect(all.body.map((d: any) => d.umid)).to.deep.equal(["u1", "u2"]);
    const since = await get(n.port!, `/divergences?since=${new Date(5000).toISOString()}`);
    expect(since.body.map((d: any) => d.umid)).to.deep.equal(["u2"]);
    expect((await get(n.port!, "/divergences?since=nonsense")).status).to.equal(400);

    const dry = await get(n.port!, "/prune?dryRun=true", "POST");
    expect(dry.status).to.equal(200);
    expect(dry.body.dryRun).to.equal(true);
    expect((await get(n.port!, "/prune", "POST")).body.dryRun).to.equal(false);
    expect((await get(n.port!, "/prune")).status).to.equal(405);
  });

  /** An upstream whose heartbeats and items the test sends itself */
  const driven = (over: any = {}) => {
    const hooks: { beat?: (head: string, time: number, minVersion?: string) => void; item?: (cursor: string, item: any) => Promise<void> } = {};
    const up = upstream({
      ...over,
      methods: {
        feed: async (_cursor: string, onItem: any, signal: AbortSignal, onBeat: any) => {
          hooks.beat = onBeat;
          hooks.item = onItem;
          onBeat("umid:5,u5", Date.now());
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
        ...over.methods,
      },
    });
    return { up, hooks };
  };

  describe("a minimum version named by a heartbeat", () => {
    it("stops a ready node applying items, and reports it outdated", async () => {
      const { up, hooks } = driven();
      const n = make(up);
      await n.start();
      expect(n.state.ready).to.equal(true);
      hooks.beat!("umid:5,u5", Date.now(), "6.0.0");
      expect(n.state.ready).to.equal(false);
      expect(n.state.reason).to.equal("outdated");
      expect(n.state.minVersion).to.equal("6.0.0");
      const h = await get(n.port!, "/health");
      expect(h.status).to.equal(503);
      expect(h.body).to.include({ ready: false, reason: "outdated", minVersion: "6.0.0" });
    });

    it("applies nothing while outdated: an item is refused before it reaches the processor", async () => {
      const { up, hooks } = driven();
      const n = make(up);
      await n.start();
      hooks.beat!("umid:5,u5", Date.now(), "6.0.0");
      let thrown: any;
      try {
        await hooks.item!("umid:6,u6", { umid: "u6", outcome: "committed" });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).to.be.instanceOf(Error);
      // The cursor did not move past what was applied
      expect(n.state.cursor).to.equal("umid:5,u5");
    });

    it("resumes, ready again, when the minimum is lowered to this release", async () => {
      const { up, hooks } = driven();
      const n = make(up);
      await n.start();
      hooks.beat!("umid:5,u5", Date.now(), "6.0.0");
      hooks.beat!("umid:5,u5", Date.now(), "5.1.0");
      expect(n.state.ready).to.equal(true);
      expect(n.state.reason).to.equal(undefined);
      expect(n.state.minVersion).to.equal("5.1.0");
      expect((await get(n.port!, "/health")).status).to.equal(200);
    });

    it("stays down after a lowered minimum when it started outdated, which needs a restart", async () => {
      // An outdated node opens no feed to carry a heartbeat: it asks for the head
      const up = upstream({
        bootstrap: { minVersion: "6.0.0" },
        methods: { head: async () => ({ cursor: "umid:5,u5", time: Date.now(), minVersion: "5.1.0" }) },
      });
      const n = make(up);
      await n.start();
      for (let i = 0; i < 200 && n.state.minVersion !== "5.1.0"; i++) await new Promise((r) => setTimeout(r, 5));
      expect(n.state.minVersion).to.equal("5.1.0");
      expect(n.state.ready).to.equal(false);
      expect(n.state.reason).to.equal("outdated");
      expect(up.feeds).to.deep.equal([]);
    });

    it("ignores the same minimum, one that is not a version, and one this release meets", async () => {
      const { up, hooks } = driven();
      const n = make(up);
      await n.start();
      hooks.beat!("umid:5,u5", Date.now(), "5.1.0");
      hooks.beat!("umid:5,u5", Date.now(), "latest");
      hooks.beat!("umid:5,u5", Date.now(), "");
      expect(n.state.ready).to.equal(true);
      expect(n.state.minVersion).to.equal("5.1.0");
      hooks.beat!("umid:5,u5", Date.now(), "5.0.0");
      expect(n.state.ready).to.equal(true);
      expect(n.state.reason).to.equal(undefined);
      expect(n.state.minVersion).to.equal("5.0.0");
    });
  });

  describe("the network's build", () => {
    const before = ActiveOptions.get<number>("build", 0);
    afterEach(() => ActiveOptions.set("build", before));
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
      expect(ok()).to.equal(true);
    };

    it("is taken from the bootstrap before the feed starts, shown in /health, and followed when a heartbeat raises it", async () => {
      const { up, hooks } = driven();
      const bootstrap = up.bootstrap;
      let build = 51300;
      up.bootstrap = async () => ({ ...(await bootstrap()), build: says(build) });
      up.head = async () => ({ cursor: "umid:5,u5", time: Date.now(), build: says(build) });
      const feed = up.feed;
      let atFeed = 0;
      up.feed = (...args: any[]) => {
        atFeed ||= ActiveOptions.get<number>("build", 0);
        return feed(...args);
      };
      const n = make(up);
      await n.start();
      expect(atFeed).to.equal(51300);
      expect((await get(n.port!, "/health")).body.build).to.equal(51300);
      build = 51370;
      (hooks.beat as any)("umid:5,u5", Date.now(), undefined, says(build));
      await until(() => ActiveOptions.get<number>("build", 0) === 51370);
      expect((await get(n.port!, "/health")).body.build).to.equal(51370);
    });

    /** Hold what the node executes open, send a raise, and see it applied only once that ends */
    const heldWhile = async (execute: (n: HybridNode, hooks: any) => Promise<unknown>) => {
      let build = 51300;
      const { up, hooks } = driven({ methods: { head: async () => ({ cursor: "umid:5,u5", time: Date.now(), build: says(build) }) } });
      const n = make(up);
      const P: any = ActiveProtocol.Process;
      const original = P.dryRunHybrid;
      let finish: (() => void) | undefined;
      P.dryRunHybrid = () =>
        new Promise((resolve) => {
          finish = () => resolve({ umid: "", vote: false, committed: false, error: "no", documents: {}, volatile: {}, events: [], supernodeDependent: false, dependence: [], adopt: [] });
        });
      try {
        await n.start();
        expect(n.state.build).to.equal(51300);
        const executing = execute(n, hooks);
        await until(() => !!finish);
        build = 51370;
        (hooks.beat as any)("umid:5,u5", Date.now(), undefined, says(build));
        await new Promise((r) => setTimeout(r, 50));
        expect(ActiveOptions.get<number>("build", 0), "while it executes").to.equal(51300);
        finish!();
        await executing;
        await until(() => ActiveOptions.get<number>("build", 0) === 51370);
      } finally {
        finish?.();
        P.dryRunHybrid = original;
      }
    };

    it("does not change while a feed item executes", () =>
      heldWhile((_n, hooks) => {
        const $revs = { $i: {}, $o: {} };
        const ref = ActiveCrypto.Hash.getHash("h1setup@2-s", "sha1");
        const sig = ActiveCrypto.signDigest(nodeKeys[0].pair, ActiveCrypto.voteDigest("u6", false, $revs));
        const tx = { $umid: "u6", $tx: { $namespace: "n", $contract: "c", $i: {} }, $sigs: {}, $datetime: new Date().toISOString() };
        return hooks.item("umid:6,u6", { umid: "u6", outcome: "failed", tx, $revs, nodes: { [ref]: { vote: false, sig } } });
      }));

    it("does not change while a submitted transaction is voted on", () =>
      heldWhile(
        (n) =>
          new Promise((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port: n.port, path: "/", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
              res.resume();
              res.on("end", () => resolve(undefined));
            });
            req.on("error", reject);
            req.end(JSON.stringify({ $tx: { $namespace: "n", $contract: "c", $i: {}, $expire: new Date(Date.now() + 60000).toISOString() }, $sigs: {} }));
          })
      ));

    it("is hybrid.json's with supernodes that do not name one, and 40300 without either", async () => {
      ActiveOptions.set("build", 0);
      let n = make(upstream(), { config: { ...defaultConfig(), port: 0, upstreams: [{ host: "h", port: 1, transport: "http" }], build: 51360 } });
      await n.start();
      expect(ActiveOptions.get<number>("build", 0)).to.equal(51360);
      await n.stop();
      fs.rmSync(path.join(dir, "data"), { recursive: true, force: true });
      n = make(upstream());
      await n.start();
      expect(ActiveOptions.get<number>("build", 0)).to.equal(40300);
    });

    it("is what most nodes of the setup stream name, when the one it follows differs", async () => {
      const setup = { ...setupDoc, neighbourhood: [...setupDoc.neighbourhood, { host: "b", port: 1, identity: { type: "rsa", public: nodeKeys[1].pem } }, { host: "c", port: 1, identity: { type: "rsa", public: nodeKeys[2].pem } }] };
      const up = upstream({ bootstrap: { setup, build: says(40300) } });
      const n = make(up, {
        makeUpstream: (e: any) => ({
          ...up,
          id: `${e.host}:${e.port}`,
          head: async () => ({ cursor: "umid:5,u5", time: Date.now(), build: says(e.host === "h" ? 40300 : 51360, ["h", "b", "c"].indexOf(e.host)) }),
        }),
      });
      await n.start();
      expect(n.state.build).to.equal(51360);
    });
  });

  it("verifies the contracts it pulls at start with every supernode, and makes sure of a contract before it votes", async () => {
    const hosts = ["h", "b", "c"];
    const setup = { ...setupDoc, neighbourhood: hosts.map((host, i) => ({ host, port: 1, identity: { type: "rsa", public: nodeKeys[i].pem } })) };
    const contract = { _id: "c1", _rev: "1-c", namespace: "n", contract: { "0.0.1": "x" }, compiled: { "0.0.1": "y" } };
    const meta = { _id: "c1:stream", _rev: "1-m", umid: "deploy" };
    const $revs = { $i: {}, $o: {} };
    const umidDoc = { _id: "deploy:umid", _rev: "1-u", umid: { $umid: "deploy", $revs } };
    const revsOut = { c1: { rev: "1-c", sha256: docHash(contract) }, "c1:stream": { rev: "1-m", sha256: docHash(meta) } };
    const attest = (i: number) => ({
      node: ActiveCrypto.Hash.getHash(`${hosts[i]}1setup@2-s`, "sha1"), umid: "deploy", outcome: "committed", revsOut, umidDocHash: docHash(umidDoc),
      sig: ActiveCrypto.signDigest(nodeKeys[i].pair, ActiveCrypto.commitDigest("deploy", "committed", $revs as any, revsOut, docHash(umidDoc))),
    });
    const up = upstream({ bootstrap: { setup, contracts: ["c1"] } });
    const makeUpstream = (e: any) => ({
      ...up,
      id: `${e.host}:${e.port}`,
      streams: async (reqs: any[]) => ({ docs: reqs.some((r) => r.id === "c1") ? [contract, meta] : [], missing: [] }),
      umid: async () => umidDoc,
      attest: async () => (asked.push(e.host), attest(hosts.indexOf(e.host))),
    });
    const proto: any = ContractBuilder.prototype;
    const P: any = ActiveProtocol.Process;
    const { rebuild, ensureForSubmit } = proto;
    const { dryRunHybrid } = P;
    const order: string[] = [];
    const asked: string[] = [];
    proto.rebuild = async function (state: any) {
      order.push(`${state._id} verified ${await this.trusted(state, { silent: false })}`);
      return { built: [], failed: [] };
    };
    proto.ensureForSubmit = async ($tx: any) => void order.push(`ensure ${$tx.$contract}`);
    P.dryRunHybrid = async (entry: any) => {
      order.push(`run ${entry.$tx.$contract}`);
      return { vote: false, committed: false, error: "no" };
    };
    try {
      const n = make(up, { makeUpstream });
      await n.start();
      expect(order).to.deep.equal(["c1 verified true"]);
      // Two of three are enough: the third is not waited for
      expect(asked).to.deep.equal(["h", "b"]);
      await new Promise<void>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: n.port, path: "/", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        });
        req.on("error", reject);
        req.end(JSON.stringify({ $tx: { $namespace: "n", $contract: "c1", $i: {}, $expire: new Date(Date.now() + 60000).toISOString() }, $sigs: {} }));
      });
      expect(order.slice(1)).to.deep.equal(["ensure c1", "run c1"]);
    } finally {
      Object.assign(proto, { rebuild, ensureForSubmit });
      P.dryRunHybrid = dryRunHybrid;
    }
  });

  it("does not ask a source that timed out again while it bootstraps, and does afterwards", async () => {
    const asked: string[] = [];
    let answer = false;
    const contracts = ["c1", "c2", "c3", "c4", "c5", "c6"];
    const n = make(undefined, {
      config: { ...defaultConfig(), port: 0, upstreams: ["h", "hung"].map((host) => ({ host, port: 1, transport: "http" as const })) },
      makeUpstream: (e: any) => ({
        ...upstream({ bootstrap: { contracts } }),
        id: `${e.host}:${e.port}`,
        streams: async (reqs: any[]) => {
          if (e.host === "hung") {
            asked.push(reqs[0].id);
            await new Promise((r) => setTimeout(r, 20));
            if (!answer) throw new UpstreamError("timed out", "timeout");
          }
          return { docs: [], missing: [] };
        },
      }),
    });
    const { warn } = ActiveLogger;
    const warned: string[] = [];
    (ActiveLogger as any).warn = (m: any) => void warned.push(String(m));
    try {
      await n.start();
    } finally {
      (ActiveLogger as any).warn = warn;
    }
    // The four workers' first requests were on their way together
    expect(asked.length).to.be.lessThan(contracts.length);
    expect(warned.filter((m) => m.startsWith("Bootstrap: hung:1"))).to.deep.equal([
      `Bootstrap: hung:1 timed out; ${contracts.length - asked.length} more request(s) to it were skipped`,
    ]);
    asked.length = 0;
    answer = true;
    await get(n.port!, `/stream/${"a".repeat(64)}`);
    expect(asked).to.have.length(1);
  });

  it("makes a source for each supernode the setup stream names, skipping malformed entries", async () => {
    const made: string[] = [];
    const setup = {
      ...setupDoc,
      neighbourhood: [
        { host: "h", port: 1, identity: { type: "rsa", public: nodePem } },
        { host: "other", port: 5260 },
        { host: "other", port: "5260" },
        { host: "noport" },
        { host: "badport", port: "x" },
        { port: 5261 },
        null,
      ],
    };
    const up = upstream({ bootstrap: { setup } });
    make(up, {
      makeUpstream: (e: any) => {
        made.push(`${e.host}:${e.port}:${e.transport}`);
        return { ...up, id: `${e.host}:${e.port}` };
      },
    });
    await node!.start();
    // A well-formed neighbour, whether its port is a number or a numeric string, gets a source
    expect(made).to.include("other:5260:http");
    // Entries without a host or a whole-number port are not turned into endpoints
    expect(made.filter((m) => !/^(h:1|other:5260):http$/.test(m))).to.deep.equal([]);
  });

  describe("logging what the feed does with an item", () => {
    let lines: string[];
    let saved: { warn: any; debug: any };
    beforeEach(() => {
      lines = [];
      const { ActiveLogger } = require("@activeledger/activelogger");
      saved = { warn: ActiveLogger.warn, debug: ActiveLogger.debug };
      ActiveLogger.warn = (m: any) => lines.push(`warn ${m}`);
      ActiveLogger.debug = (m: any) => lines.push(`debug ${m}`);
    });
    afterEach(() => {
      const { ActiveLogger } = require("@activeledger/activelogger");
      ActiveLogger.warn = saved.warn;
      ActiveLogger.debug = saved.debug;
    });

    it("warns, with the shortened umid and the reasons, about an item that was dropped", async () => {
      const { up, hooks } = driven();
      const n = make(up);
      await n.start();
      await hooks.item!("umid:6,abcdefghijklmnopqrst", { umid: "abcdefghijklmnopqrst", outcome: "committed", nodes: {} });
      const line = lines.find((l) => l.includes("abcdefghijkl dropped"));
      expect(line, lines.join("\n")).to.match(/^warn abcdefghijkl dropped \(no\): .+/);
      expect(line).to.not.contain("abcdefghijklm");
    });
  });
});
