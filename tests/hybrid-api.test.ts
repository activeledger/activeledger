import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "../packages/crypto/src";
import { openEmbeddedStorage } from "../packages/storage/src/embedded";
import { HybridApi, HybridDb, LedgerHybridRegistry, RegisteredHybrid, recordFailed } from "../packages/network/src/network/hybridApi";

// An in-memory store with the allDocs range rules of LevelMe: startkey
// inclusive, endkey exclusive, ordered by key.
class MemDb implements HybridDb {
  docs = new Map<string, any>();
  put(doc: any) {
    this.docs.set(doc._id, doc);
    return this;
  }
  async get(id: string) {
    const d = this.docs.get(id);
    return d ? { ...d } : { notFound: true };
  }
  async allDocs(o: any) {
    // Mirror prepareAllDocs: the endkey's last character becomes a high one
    const end = o.endkey ? o.endkey.slice(0, -1) + "香" : undefined;
    const keys = [...this.docs.keys()]
      .sort()
      .filter((k) => (o.startkey === undefined || k >= o.startkey) && (end === undefined || k < end));
    const rows = keys.slice(0, o.limit ?? keys.length).map((k) => ({ _id: k, id: k, ...(o.include_docs ? { doc: this.docs.get(k) } : {}) }));
    return { rows };
  }
}

const kp = new ActiveCrypto.KeyPair("rsa");
const pem = kp.generate().pub.pkcs8pem;
const keyHash = ActiveCrypto.keyHash(pem);

const make = (over: Partial<RegisteredHybrid> | null = {}, banned: string[] = [], now = () => 4000) => {
  const db = new MemDb();
  const events = new MemDb();
  const registered: RegisteredHybrid | undefined =
    over === null ? undefined : { key: pem, type: "rsa", endpoints: [], ...over };
  const api = new HybridApi({
    db,
    events,
    registry: {
      lookup: async (h) => (h === keyHash ? registered : undefined),
      list: async () => (registered ? [{ ...registered, keyHash }] : []),
    },
    ledgerConfig: () => ({ required: ["req1", { id: "vol1" }], window: { days: 30 }, minVersion: "5.1.0" }),
    sign: (digest) => `signed ${digest}`,
    setupStreamId: () => "setup",
    banned: () => new Set(banned),
    now,
  });
  return { api, db, events };
};

const signed = (when = Date.now()) => {
  const r = ActiveCrypto.signRequest(kp, keyHash, when);
  return { key: r.key, timestamp: String(r.timestamp), signature: r.signature };
};

describe("HybridApi", () => {
  describe("authenticate", () => {
    it("accepts a registered key with a fresh signature", async () => {
      const r = await make().api.authenticate(signed());
      expect(r.ok).to.equal(true);
    });

    it("accepts a signature once and refuses its replay", async () => {
      const { api } = make();
      const headers = signed();
      expect((await api.authenticate(headers)).ok).to.equal(true);
      const again: any = await api.authenticate(headers);
      expect(again.ok).to.equal(false);
      expect(again.reason).to.match(/replayed/);
      // The same request signed again for the same instant is a replay too
      const sameInstant = signed(Number(headers.timestamp));
      expect(((await api.authenticate(sameInstant)) as any).reason).to.match(/replayed/);
      // A fresh signature is fine
      expect((await api.authenticate(signed(Date.now() + 1))).ok).to.equal(true);
    });

    it("refuses each failure with its own status", async () => {
      const cases: [any, number, RegExp][] = [
        [{}, 401, /missing/],
        [signed(), 403, /not registered/],
        [signed(Date.now() - 600000), 401, /bad signature or timestamp/],
        [{ ...signed(), signature: "zz" }, 401, /bad signature/],
      ];
      for (const [headers, status, reason] of cases) {
        const { api } = make(headers === cases[1][0] ? null : {});
        const r: any = await api.authenticate(headers);
        expect(r.ok).to.equal(false);
        expect(r.status).to.equal(status);
        expect(r.reason).to.match(reason);
      }
      const retired: any = await make({ retired: true }).api.authenticate(signed());
      expect(retired.reason).to.match(/retired/);
      const banned: any = await make({}, [keyHash]).api.authenticate(signed());
      expect(banned.status).to.equal(403);
      expect(banned.reason).to.match(/banned/);
    });
  });

  describe("streams", () => {
    it("returns state and meta, and reports a wrong or missing revision", async () => {
      const { api, db } = make();
      db.put({ _id: "a", _rev: "2-x" }).put({ _id: "a:stream", _rev: "1-y", authorities: [] });
      const r = await api.streams([{ id: "a", rev: "2-x" }, { id: "a", rev: "9-z" }, { id: "nope" }]);
      expect(r.docs.map((d) => d._id)).to.deep.equal(["a", "a:stream"]);
      expect(r.missing).to.deep.equal([{ id: "a", rev: "9-z" }, { id: "nope" }]);
    });

    it("refuses ids that name another document of the stream or an internal one", async () => {
      const { api, db } = make();
      db.put({ _id: "vol1", _rev: "1-a" }).put({ _id: "vol1:volatile", v: 1, _rev: "1-b" });
      db.put({ _id: "_design/x", _rev: "1-c" }).put({ _id: "u1:umid", _rev: "1-d" });
      const ids = ["vol1:volatile", "vol1:stream", "u1:umid", "_design/x", "", "a".repeat(129), "x/y"];
      const r = await api.streams(ids.map((id) => ({ id })));
      expect(r.docs).to.deep.equal([]);
      expect(r.missing).to.have.length(ids.length);
      expect(await api.umid("vol1:volatile")).to.equal(undefined);
      expect(await api.attest("../x")).to.equal(undefined);
    });

    it("serves a contract's :data document by id and revision, and nothing else with a suffix", async () => {
      const { api, db } = make();
      db.put({ _id: "c1:data", _rev: "3-d", v: 1 }).put({ _id: "c1:data:volatile", _rev: "1-x" });
      const ok = await api.streams([{ id: "c1:data", rev: "3-d" }, { id: "c1:data", rev: "9-z" }, { id: "c1:data:volatile" }, { id: "c1:umid" }]);
      expect(ok.docs.map((d) => d._id)).to.deep.equal(["c1:data"]);
      expect(ok.missing).to.have.length(3);
    });

    it("never serves volatile, however the stream is listed or marked", async () => {
      const { api, db } = make();
      db.put({ _id: "vol1", _rev: "1-a" }).put({ _id: "vol1:stream" }).put({ _id: "vol1:volatile", v: 1 });
      expect((await api.streams([{ id: "vol1" }])).docs.map((d) => d._id)).to.not.include("vol1:volatile");
      expect((await api.streams([{ id: "vol1:volatile" }])).missing).to.have.length(1);
    });
  });

  describe("feed", () => {
    const seed = (events: MemDb, db: MemDb) => {
      // Two commits and a failure, interleaved in time
      for (const [ms, umid] of [[1000, "u1"], [3000, "u3"]] as const) {
        events.put({ _id: `umid:${ms},${umid}` });
        events.put({ _id: `attest:${umid}`, node: "n1", umid, outcome: "committed", revsOut: { s: { rev: "1-a", sha256: "h" } }, umidDocHash: "d", sig: "sg", nodes: { n1: { vote: true, sig: "v" } } });
        db.put({ _id: `${umid}:umid`, umid: { $revs: { $i: {}, $o: { s: "1-a" } } }, streams: { new: [], updated: [] } });
      }
      events.put({ _id: "fail:2000,u2" });
      events.put({ _id: "failed:u2", tx: { $tx: 1 }, $revs: { $i: {}, $o: {} }, nodes: { n1: { vote: true } } });
    };

    it("orders committed and failed items by time under one cursor", async () => {
      const { api, db, events } = make();
      seed(events, db);
      const items = await api.feedSince("");
      expect(items.map((i) => i.item.umid)).to.deep.equal(["u1", "u2", "u3"]);
      expect(items.map((i) => i.item.outcome)).to.deep.equal(["committed", "failed", "committed"]);
      expect(items[1].item.tx).to.deep.equal({ $tx: 1 });
    });

    it("resumes strictly after a cursor of either kind", async () => {
      const { api, db, events } = make();
      seed(events, db);
      expect((await api.feedSince("umid:1000,u1")).map((i) => i.item.umid)).to.deep.equal(["u2", "u3"]);
      expect((await api.feedSince("fail:2000,u2")).map((i) => i.item.umid)).to.deep.equal(["u3"]);
      expect(await api.feedSince("umid:3000,u3")).to.deep.equal([]);
    });

    it("carries the umid doc, tally and attestation of a committed item", async () => {
      const { api, db, events } = make();
      seed(events, db);
      const [first] = await api.feedSince("", 1);
      expect(first.cursor).to.equal("umid:1000,u1");
      expect(first.item.nodes).to.deep.equal({ n1: { vote: true, sig: "v" } });
      expect(first.item.attestation).to.include({ node: "n1", umidDocHash: "d", sig: "sg" });
      expect(first.item.$revs.$o).to.deep.equal({ s: "1-a" });
    });

    it("stops at an item whose documents are not written yet", async () => {
      const { api, db, events } = make();
      seed(events, db);
      events.docs.delete("attest:u3");
      expect((await api.feedSince("")).map((i) => i.item.umid)).to.deep.equal(["u1", "u2"]);
    });

    it("steps past a key that never gets its documents, once it is old enough", async () => {
      let clock = 4000;
      const { api, db, events } = make({}, [], () => clock);
      seed(events, db);
      events.docs.delete("attest:u2");
      events.docs.delete("failed:u2");
      events.docs.delete("attest:u3");
      // Still inside the grace: held behind the first missing item
      expect((await api.feedSince("")).map((i) => i.item.umid)).to.deep.equal(["u1"]);
      clock = 3000 + 121_000;
      expect(await api.feedSince("")).to.have.length(1);
      events.put({ _id: "attest:u3", _rev: "1-a", node: "n1", umid: "u3", outcome: "committed", revsOut: {}, umidDocHash: "d", sig: "sg", nodes: {} });
      expect((await api.feedSince("")).map((i) => i.item.umid)).to.deep.equal(["u1", "u3"]);
    });

    it("walks past a run of unattestable keys longer than a page", async () => {
      const { api, db, events } = make({}, [], () => 10_000_000);
      seed(events, db);
      for (const n of [1, 2, 3]) events.docs.delete(`attest:u${n}`);
      events.docs.delete("failed:u2");
      events.put({ _id: "umid:4000,u4" });
      expect(await api.feedSince("", 2)).to.deep.equal([]);
    });

    it("crosses a long run of dead keys over several polls without rescanning it", async () => {
      const { api, events } = make({}, [], () => 10_000_000);
      const keys = 20 * 2 * 3 + 5;
      for (let i = 0; i < keys; i++) events.put({ _id: `umid:${String(1000 + i).padStart(6, "0")},d${i}` });
      events.put({ _id: "umid:999999,live" });
      events.put({ _id: "attest:live", node: "n1", umid: "live", outcome: "committed", revsOut: {}, umidDocHash: "d", sig: "sg", nodes: {} });
      (api as any).deps.db.put({ _id: "live:umid", umid: { $revs: { $i: {}, $o: {} } }, streams: {} });
      let found: string[] = [];
      let polls = 0;
      while (!found.length && polls < 10) {
        polls++;
        found = (await api.feedSince("", 2)).map((i) => i.item.umid);
      }
      expect(found).to.deep.equal(["live"]);
      expect(polls).to.be.greaterThan(1);
      // The same cursor again starts where the dead run ended
      expect((await api.feedSince("", 2)).map((i) => i.item.umid)).to.deep.equal(["live"]);
    });

    it("honours the limit", async () => {
      const { api, db, events } = make();
      seed(events, db);
      expect(await api.feedSince("", 2)).to.have.length(2);
    });

    it("finds the head by widening the window", async () => {
      const { api, db, events } = make();
      seed(events, db);
      expect(await api.head(5000)).to.equal("umid:3000,u3");
      events.put({ _id: "fail:4000,u4" });
      expect(await api.head(5000)).to.equal("fail:4000,u4");
      expect(await make().api.head()).to.equal("");
    });
  });

  describe("attest / umid / peers / bootstrap", () => {
    it("serves an attestation without the internal fields or the tally", async () => {
      const { api, events } = make();
      events.put({ _id: "attest:u1", _rev: "1-a", node: "n", umid: "u1", sig: "s", nodes: { n: { vote: true } } });
      expect(await api.attest("u1")).to.deep.equal({ node: "n", umid: "u1", sig: "s" });
      expect(await api.attest("nope")).to.equal(undefined);
    });

    it("lists only non-retired hybrids", async () => {
      expect(await make({ retired: true }).api.peers()).to.deep.equal([]);
      const peers = await make({ label: "x" }).api.peers();
      expect(peers[0]).to.include({ keyHash, label: "x" });
    });

    it("bootstraps with setup, required, contracts and the cursor", async () => {
      const { api, db, events } = make();
      db.put({ _id: "setup", network: true });
      db.put({ _id: "c1", namespace: "ns", contract: {}, compiled: {} });
      db.put({ _id: "plain", x: 1 });
      events.put({ _id: "umid:1000,u1" });
      const b = await api.bootstrap();
      expect(b.setup._id).to.equal("setup");
      expect(b.required).to.have.length(2);
      expect(b.minVersion).to.equal("5.1.0");
      expect(b.contracts).to.deep.equal(["c1"]);
      expect(b.cursor).to.equal("umid:1000,u1");
    });

    it("lists the contracts of a real store, on every page", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-api-"));
      const store = await openEmbeddedStorage(dir);
      try {
        const contract = (_id: string) => ({ _id, namespace: "ns", contract: { "0.0.1": "x" }, compiled: { "0.0.1": "y" } });
        // A stream's own fields can be called id and doc
        const plain = Array.from({ length: 1100 }, (_, i) => ({ _id: `b${String(i).padStart(4, "0")}`, id: "zzzz", doc: { x: i } }));
        await store.data.bulkDocs([contract("a1"), ...plain, contract("b0700x"), { ...contract("c1"), id: "c1", doc: { x: 1 } }, { ...contract("c2"), doc: { x: 1 } }], { new_edits: true });
        const { api } = make();
        (api as any).deps.db = store.data;
        expect((await api.bootstrap()).contracts).to.deep.equal(["a1", "b0700x", "c1", "c2"]);
      } finally {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("bootstraps with the build this node runs at when asked", async () => {
      const { api } = make();
      const before = ActiveOptions.get<number>("build", 0);
      try {
        for (const build of [40300, 51360]) {
          ActiveOptions.set("build", build);
          expect((await api.bootstrap()).build.level).to.equal(build);
        }
      } finally {
        ActiveOptions.set("build", before);
      }
    });

    it("still bootstraps when signing its build fails, without one, and logs that once", async () => {
      const { api } = make();
      (api as any).deps.sign = () => {
        throw new Error("bad key");
      };
      const error = ActiveLogger.error;
      const logged: string[] = [];
      (ActiveLogger as any).error = (_e: any, m: any) => void logged.push(String(m));
      try {
        for (let i = 0; i < 2; i++) {
          const b = await api.bootstrap();
          expect(b.build).to.equal(undefined);
          expect(b.contracts).to.be.an("array");
        }
      } finally {
        (ActiveLogger as any).error = error;
      }
      expect(logged).to.have.length(1);
      expect(logged[0]).to.contain("sign this node's build");
    });

    it("signs its build over the setup stream, the level and the time, and names none without a key", () => {
      const { api } = make();
      const deps = (api as any).deps;
      let now = 1_000_000;
      const signed: string[] = [];
      deps.now = () => now;
      deps.sign = (digest: string) => (signed.push(digest), `sig${signed.length}`);
      const before = ActiveOptions.get<number>("build", 0);
      try {
        ActiveOptions.set("build", 51360);
        expect(api.build()).to.deep.equal({ level: 51360, time: now, sig: "sig1" });
        expect(signed[0]).to.equal(ActiveCrypto.buildDigest("setup", 51360, now));
        now += HybridApi.BUILD_TTL_MS - 1;
        expect(api.build()!.sig, "one signature serves for a while").to.equal("sig1");
        ActiveOptions.set("build", 51370);
        expect(api.build(), "not past a raise").to.deep.equal({ level: 51370, time: now, sig: "sig2" });
        now += HybridApi.BUILD_TTL_MS;
        expect(api.build()!.time).to.equal(now);
        now -= 60 * 60_000;
        expect(api.build()!.time, "a clock set back does not keep the old one").to.equal(now);
        deps.sign = undefined;
        now += HybridApi.BUILD_TTL_MS;
        expect(api.build()).to.equal(undefined);
      } finally {
        ActiveOptions.set("build", before);
      }
    });

    it("answers bootstraps within CONTRACTS_TTL_MS from one scan, with the cursor read before it", async () => {
      let clock = 10_000;
      const { api, db, events } = make({}, [], () => clock);
      db.put({ _id: "setup", network: true });
      db.put({ _id: "c1", namespace: "ns", contract: {}, compiled: {} });
      events.put({ _id: "umid:1000,u1" });
      let scans = 0;
      const allDocs = db.allDocs.bind(db);
      db.allDocs = async (o: any) => {
        if (o.include_docs) scans++;
        return allDocs(o);
      };
      const [a, b] = await Promise.all([api.bootstrap(), api.bootstrap()]);
      expect(scans).to.equal(1);
      expect(a.contracts).to.deep.equal(["c1"]);
      expect(b.contracts).to.deep.equal(["c1"]);
      // A contract written now is in the next scan; until then the cursor
      // given is the one read before the scan, so the feed carries it
      db.put({ _id: "c2", namespace: "ns", contract: {}, compiled: {} });
      events.put({ _id: "umid:2000,u2" });
      clock += HybridApi.CONTRACTS_TTL_MS - 1;
      const cached = await api.bootstrap();
      expect(cached.contracts).to.deep.equal(["c1"]);
      expect(cached.cursor).to.equal("umid:1000,u1");
      expect(scans).to.equal(1);
      clock += 1;
      const fresh = await api.bootstrap();
      expect(fresh.contracts).to.deep.equal(["c1", "c2"]);
      expect(fresh.cursor).to.equal("umid:2000,u2");
      expect(scans).to.equal(2);
      // The setup document is read every time
      db.put({ _id: "setup", network: "changed" });
      expect((await api.bootstrap()).setup.network).to.equal("changed");
    });

    it("does not keep a scan that failed", async () => {
      let clock = 10_000;
      const { api, db } = make({}, [], () => clock);
      db.put({ _id: "c1", namespace: "ns", contract: {}, compiled: {} });
      const allDocs = db.allDocs.bind(db);
      let fail = true;
      db.allDocs = async (o: any) => {
        if (o.include_docs && fail) throw new Error("store busy");
        return allDocs(o);
      };
      let err: any;
      await api.bootstrap().catch((e) => (err = e));
      expect(err?.message).to.equal("store busy");
      fail = false;
      expect((await api.bootstrap()).contracts).to.deep.equal(["c1"]);
    });
  });
});

describe("recordFailed", () => {
  const entry = (nodes: any): any => ({
    $umid: "u9",
    $tx: { $contract: "c" },
    $sigs: {},
    $datetime: new Date(5000).toISOString(),
    $revs: { $i: {}, $o: {} },
    $nodes: nodes,
  });
  const store = (committed = false) => {
    const events = new MemDb();
    const posts: any[] = [];
    return {
      posts,
      events: { post: async (d: any) => (posts.push(d), events.put(d), { ok: true }) },
      db: { exists: async () => committed },
    };
  };

  it("keeps a failure with a true vote under the fail index", async () => {
    const s = store();
    const ok = await recordFailed(s.events, s.db, entry({ a: { vote: true, sig: "x" }, b: { vote: false } }), 40300);
    expect(ok).to.equal(true);
    expect(s.posts.map((p) => p._id)).to.deep.equal(["failed:u9", "fail:5000,u9"]);
    expect(s.posts[0].nodes).to.deep.equal({ a: { vote: true, sig: "x" }, b: { vote: false } });
    expect(s.posts[0].tx.$tx).to.deep.equal({ $contract: "c" });
  });

  it("keeps nothing for no true vote, below the build, or a committed umid", async () => {
    const none = store();
    expect(await recordFailed(none.events, none.db, entry({ a: { vote: false } }), 40300)).to.equal(false);
    const old = store();
    expect(await recordFailed(old.events, old.db, entry({ a: { vote: true } }), 40299)).to.equal(false);
    const done = store(true);
    expect(await recordFailed(done.events, done.db, entry({ a: { vote: true } }), 40300)).to.equal(false);
    expect([...none.posts, ...old.posts, ...done.posts]).to.deep.equal([]);
  });

  it("never throws when the events database does", async () => {
    const s = store();
    const bad = { post: async () => { throw new Error("down"); } };
    expect(await recordFailed(bad, s.db, entry({ a: { vote: true } }), 40300)).to.equal(false);
  });
});

describe("LedgerHybridRegistry", () => {
  const stateFor = (publicPem: string, over: any = {}) => ({
    _id: ActiveCrypto.hybridStreamId(publicPem),
    type: "default.activeledger.hybrid",
    key: publicPem,
    keyType: "rsa",
    endpoints: [{ transport: "http", host: "h", port: 1 }],
    ...over,
  });

  /** A registry stream as `default/hybrid` leaves it: state, meta and the deploying umid doc */
  const registered = (db: MemDb, publicPem: string, over: any = {}, tx: any = { $namespace: "default", $contract: "hybrid" }) => {
    const id = ActiveCrypto.hybridStreamId(publicPem);
    return db
      .put(stateFor(publicPem, over))
      .put({ _id: `${id}:stream`, origin: `reg-${id}` })
      .put({ _id: `reg-${id}:umid`, umid: { $tx: tx } });
  };

  it("finds a hybrid by the hash of its key", async () => {
    const db = registered(new MemDb(), pem, { label: "mine" });
    const found = await new LedgerHybridRegistry(db).lookup(keyHash);
    expect(found).to.include({ key: pem, type: "rsa", label: "mine", retired: false });
  });

  it("reports retired, and refuses anything that is not a registry stream for that hash", async () => {
    const reg = (db: MemDb) => new LedgerHybridRegistry(db);
    expect((await reg(registered(new MemDb(), pem, { retired: true })).lookup(keyHash))?.retired).to.equal(true);
    expect(await reg(registered(new MemDb(), pem, { type: "other" })).lookup(keyHash)).to.equal(undefined);
    // A document at the right id that holds a different key
    const other = new ActiveCrypto.KeyPair("rsa");
    const otherPem = other.generate().pub.pkcs8pem;
    const wrongKey = new MemDb().put({ ...stateFor(otherPem), _id: ActiveCrypto.hybridStreamId(pem) });
    expect(await reg(wrongKey).lookup(keyHash)).to.equal(undefined);
    expect(await reg(new MemDb()).lookup(keyHash)).to.equal(undefined);
    expect(await reg(new MemDb()).lookup("not-a-hash")).to.equal(undefined);
  });

  it("refuses a stream another contract created at the derived id", async () => {
    // Any contract can seed a stream with this id and write the state it likes
    const squatted = registered(new MemDb(), pem, {}, { $namespace: "evil", $contract: "hybrid" });
    expect(await new LedgerHybridRegistry(squatted).lookup(keyHash)).to.equal(undefined);
    const wrongContract = registered(new MemDb(), pem, {}, { $namespace: "default", $contract: "namespace" });
    expect(await new LedgerHybridRegistry(wrongContract).lookup(keyHash)).to.equal(undefined);
    // No meta or no origin umid doc held: not provable, so refused
    const noMeta = new MemDb().put(stateFor(pem));
    expect(await new LedgerHybridRegistry(noMeta).lookup(keyHash)).to.equal(undefined);
    const id = ActiveCrypto.hybridStreamId(pem);
    const noOrigin = new MemDb().put(stateFor(pem)).put({ _id: `${id}:stream`, origin: "gone" });
    expect(await new LedgerHybridRegistry(noOrigin).lookup(keyHash)).to.equal(undefined);
  });

  it("lists registry streams and nothing else, and caches the scan", async () => {
    const db = registered(new MemDb(), pem).put({ _id: "plain", x: 1 }).put({ ...stateFor(pem), _id: "forged" });
    const other = new ActiveCrypto.KeyPair("rsa");
    registered(db, other.generate().pub.pkcs8pem, {}, { $namespace: "evil", $contract: "hybrid" });
    const reg = new LedgerHybridRegistry(db, 60_000);
    const list = await reg.list();
    expect(list.map((h) => h.keyHash)).to.deep.equal([keyHash]);
    db.docs.clear();
    expect(await reg.list()).to.have.length(1);
  });
});
