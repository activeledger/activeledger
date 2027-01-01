import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { IEmbeddedStorage, openEmbeddedStorage } from "../packages/storage/src/embedded";
import { SourceLookup, splitRev, writeAtRev } from "../packages/hybrid/src/lookup";
import { docHash } from "../packages/hybrid/src/verify";
import { listDivergences, writeDivergence } from "../packages/hybrid/src/divergence";
import { ContractBuilder, applyExecutionOptions, isContractStream } from "../packages/hybrid/src/contracts";

const clone = (v: any) => JSON.parse(JSON.stringify(v));

/** Serves documents as POST /h/streams does, and records the order of calls */
class FakeUpstream {
  public docs = new Map<string, any>();
  public umids = new Map<string, any>();
  public down = false;
  constructor(public id: string, docs: any[], private log: string[] = []) {
    for (const d of docs) this.docs.set(d._id, clone(d));
  }
  async streams(reqs: { id: string; rev?: string }[]) {
    this.log.push(this.id);
    if (this.down) throw new Error("down");
    const docs: any[] = [];
    const missing: any[] = [];
    for (const r of reqs) {
      const s = this.docs.get(r.id);
      if (!s || (r.rev && s._rev !== r.rev)) {
        missing.push(r);
        continue;
      }
      docs.push(clone(s));
      for (const suffix of [":stream", ":volatile"]) {
        const m = this.docs.get(r.id + suffix);
        if (m) docs.push(clone(m));
      }
    }
    return { docs, missing };
  }
  async umid(umid: string) {
    return this.umids.get(umid);
  }
}

const state = { _id: "st", _rev: "7-net", value: 42 };
const meta = { _id: "st:stream", _rev: "3-meta", umid: "u7", name: "st" };

describe("Hybrid lookup", () => {
  let dir: string;
  let store: IEmbeddedStorage;
  let log: string[];
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-lookup-"));
    store = await openEmbeddedStorage(dir);
    log = [];
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = async (id: string) => {
    const d = await store.data.get(id);
    return d && d._id ? d : undefined;
  };
  const lookup = (peers: FakeUpstream[], supernodes: FakeUpstream[]) =>
    new SourceLookup({ store: store as any, sources: { peers: peers as any[], supernodes: supernodes as any[] } });

  it("splits a $revs value into meta and state revisions", () => {
    expect(splitRev("3-meta:7-net")).to.deep.equal({ meta: "3-meta", state: "7-net" });
    expect(splitRev("7-net")).to.deep.equal({ state: "7-net" });
    expect(splitRev(undefined)).to.deep.equal({});
  });

  it("fetches an unknown stream at its revision, with its meta, keeping the network's revisions", async () => {
    const r = await lookup([new FakeUpstream("p1", [state, meta], log)], []).ensure([
      { id: "st", rev: "3-meta:7-net", sha256: docHash(state), metaSha256: docHash(meta) },
    ]);
    expect(r.missing).to.deep.equal([]);
    expect(await get("st")).to.deep.equal(state);
    expect(await get("st:stream")).to.deep.equal(meta);
  });

  it("never takes a stream from a peer unless state and meta both match signed hashes", async () => {
    const peer = (): FakeUpstream => new FakeUpstream("p1", [state, meta], log);
    // Nothing signed to check against (an input at its $revs): not from a peer
    expect((await lookup([peer()], []).ensure([{ id: "st", rev: "3-meta:7-net" }])).missing).to.deep.equal(["st"]);
    // State hash only: the meta (authorities!) would be unverified
    expect((await lookup([peer()], []).ensure([{ id: "st", rev: "3-meta:7-net", sha256: docHash(state) }])).missing).to.deep.equal(["st"]);
    // A forged meta fails its hash
    const forged = new FakeUpstream("p1", [state, { ...meta, authorities: ["evil"] }], log);
    expect((await lookup([forged], []).ensure([{ id: "st", rev: "3-meta:7-net", sha256: docHash(state), metaSha256: docHash(meta) }])).missing).to.deep.equal(["st"]);
    expect(await get("st")).to.equal(undefined);
    expect(await get("st:stream")).to.equal(undefined);
  });

  it("does not take volatile from a peer", async () => {
    const volatile = { _id: "st:volatile", v: 1 };
    await lookup([new FakeUpstream("p1", [state, meta, volatile], log)], []).ensure([
      { id: "st", rev: "3-meta:7-net", sha256: docHash(state), metaSha256: docHash(meta) },
    ]);
    expect(await get("st")).to.deep.equal(state);
    expect(await get("st:volatile")).to.equal(undefined);
  });

  it("never takes volatile, not even from a supernode", async () => {
    const volatile = { _id: "st:volatile", _rev: "1-v", v: 1 };
    await lookup([], [new FakeUpstream("sn1", [state, meta, volatile], log)]).ensure([{ id: "st", rev: "7-net" }]);
    expect(await get("st:volatile")).to.equal(undefined);
  });

  it("overwrites a present but different copy with the network's revision", async () => {
    await store.data.bulkDocs([{ _id: "st", _rev: "6-old", value: 1 }], { new_edits: false });
    const r = await lookup([], [new FakeUpstream("sn1", [state, meta], log)]).ensure([{ id: "st", rev: "7-net" }]);
    expect(r.missing).to.deep.equal([]);
    expect(await get("st")).to.deep.equal(state);
  });

  it("asks nobody for a stream already held at that revision", async () => {
    await store.data.bulkDocs([clone(state), clone(meta)], { new_edits: false });
    const r = await lookup([new FakeUpstream("p1", [], log)], []).ensure([{ id: "st", rev: "3-meta:7-net" }]);
    expect(r.missing).to.deep.equal([]);
    expect(log).to.deep.equal([]);
  });

  it("never writes a document whose sha256 does not match, and tries the next source", async () => {
    const forged = { ...state, value: 1000 };
    const r = await lookup(
      [new FakeUpstream("p1", [forged, meta], log)],
      [new FakeUpstream("sn1", [forged, meta], log)]
    ).ensure([{ id: "st", rev: "7-net", sha256: docHash(state) }]);
    expect(r.missing).to.deep.equal(["st"]);
    expect(await get("st")).to.equal(undefined);
    expect(await get("st:stream")).to.equal(undefined);

    const r2 = await lookup(
      [new FakeUpstream("p1", [forged, meta], log)],
      [new FakeUpstream("sn1", [state, meta], log)]
    ).ensure([{ id: "st", rev: "7-net", sha256: docHash(state) }]);
    expect(r2.missing).to.deep.equal([]);
    expect(await get("st")).to.deep.equal(state);
  });

  it("asks peers before supernodes for verifiable streams and tolerates a source that fails", async () => {
    const p1 = new FakeUpstream("p1", [state, meta], log);
    p1.down = true;
    const r = await lookup([p1, new FakeUpstream("p2", [], log)], [new FakeUpstream("sn1", [state, meta], log)]).ensure([
      { id: "st", rev: "7-net", sha256: docHash(state), metaSha256: docHash(meta) },
    ]);
    expect(r.missing).to.deep.equal([]);
    expect(log).to.deep.equal(["p1", "p2", "sn1"]);
  });

  it("goes straight to a supernode for a stream no signed hash covers", async () => {
    const r = await lookup([new FakeUpstream("p1", [state, meta], log)], [new FakeUpstream("sn1", [state, meta], log)]).ensure([
      { id: "st", rev: "7-net" },
    ]);
    expect(r.missing).to.deep.equal([]);
    expect(log).to.deep.equal(["sn1"]);
  });

  it("refuses a meta at another revision than $revs names", async () => {
    const r = await lookup([new FakeUpstream("p1", [state, { ...meta, _rev: "4-other" }], log)], []).ensure([
      { id: "st", rev: "3-meta:7-net" },
    ]);
    expect(r.missing).to.deep.equal(["st"]);
    expect(await get("st")).to.equal(undefined);
  });

  describe("a contract's data document", () => {
    const data = (rev: string, runs: number) => ({ _id: "c:data", _rev: rev, data: { runs } });

    it("is taken at the revision $revs names, though it has no meta", async () => {
      await store.data.bulkDocs([data("2-old", 2)], { new_edits: false });
      const r = await lookup([], [new FakeUpstream("sn1", [data("3-net", 3)], log)]).ensure([{ id: "c:data", rev: "0-context:3-net" }]);
      expect(r.missing).to.deep.equal([]);
      expect(await get("c:data")).to.deep.equal(data("3-net", 3));
    });

    it("needs no supernode when held at that revision", async () => {
      await store.data.bulkDocs([data("3-net", 3)], { new_edits: false });
      const r = await lookup([], [new FakeUpstream("sn1", [], log)]).ensure([{ id: "c:data", rev: "0-context:3-net" }]);
      expect(r.missing).to.deep.equal([]);
      expect(log).to.deep.equal([]);
    });

    it("is not asked of the other supernodes on a submit once one has answered, unlike a stream", async () => {
      const wanted: string[][] = [];
      const hung = { id: "hung", streams: async (reqs: any[]) => (wanted.push(reqs.map((r) => r.id)), { docs: [] }) } as any;
      const l = lookup([], [new FakeUpstream("sn1", [], log), hung]);
      const r = await l.refreshToTip(["st", "c:data"], { dataFromFirst: true });
      expect(wanted).to.deep.equal([["st"]]);
      expect(r.missing).to.have.members(["st", "c:data"]);
      // Only one was asked, which does not prove there is none
      expect(r.absent).to.deep.equal(["st"]);
      expect((await l.refreshToTip(["c:data"])).absent).to.deep.equal(["c:data"]);
    });

    it("is kept when it was refreshed while an older copy was on its way", async () => {
      const slow = new FakeUpstream("sn1", [data("3-net", 3)], log);
      const serve = slow.streams.bind(slow);
      slow.streams = async (reqs) => {
        await store.data.bulkDocs([data("5-net", 5)], { new_edits: false });
        return serve(reqs);
      };
      expect((await lookup([], [slow]).ensure([{ id: "c:data", rev: "0-context:3-net" }])).missing).to.deep.equal(["c:data"]);
      expect(await get("c:data")).to.deep.equal(data("5-net", 5));
    });

    it("is never replaced by an older revision a supernode still holds", async () => {
      await store.data.bulkDocs([data("5-net", 5)], { new_edits: false });
      const r = await lookup([], [new FakeUpstream("behind", [data("3-net", 3)], log)]).ensure([{ id: "c:data", rev: "0-context:3-net" }]);
      expect(r.missing).to.deep.equal(["c:data"]);
      expect(await get("c:data")).to.deep.equal(data("5-net", 5));
    });
  });

  describe("with keepHeld", () => {
    const older = [{ _id: "st", _rev: "5-net", value: 5 }, { _id: "st:stream", _rev: "2-meta", umid: "u5", name: "st" }];
    const want = [{ id: "st", rev: "2-meta:5-net" }];

    it("keeps a stream held at a later revision, and asks nobody", async () => {
      await store.data.bulkDocs([clone(state), clone(meta)], { new_edits: false });
      const r = await lookup([], [new FakeUpstream("sn1", older, log)]).ensure(want, { keepHeld: true });
      expect(r.missing).to.deep.equal(["st"]);
      expect(log).to.deep.equal([]);
      expect(await get("st")).to.deep.equal(state);
      expect(await get("st:stream")).to.deep.equal(meta);
    });

    it("keeps a later :stream meta when the state is at the named revision", async () => {
      await store.data.bulkDocs([clone(older[0]), clone(meta)], { new_edits: false });
      const r = await lookup([], [new FakeUpstream("sn1", older, log)]).ensure(want, { keepHeld: true });
      expect(r.missing).to.deep.equal(["st"]);
      expect(await get("st:stream")).to.deep.equal(meta);
    });

    it("keeps a stream that was refreshed while an older copy was on its way", async () => {
      const slow = new FakeUpstream("sn1", older, log);
      const serve = slow.streams.bind(slow);
      slow.streams = async (reqs) => {
        await store.data.bulkDocs([clone(state), clone(meta)], { new_edits: false });
        return serve(reqs);
      };
      expect((await lookup([], [slow]).ensure(want, { keepHeld: true })).missing).to.deep.equal(["st"]);
      expect(await get("st")).to.deep.equal(state);
      expect(await get("st:stream")).to.deep.equal(meta);
    });

    it("keeps a state at the same position with another revision", async () => {
      const own = { ...older[0], _rev: "5-own", value: 50 };
      await store.data.bulkDocs([clone(own), clone(older[1])], { new_edits: false });
      const sn = new FakeUpstream("sn1", older, log);
      expect((await lookup([], [sn]).ensure(want, { keepHeld: true })).missing).to.deep.equal(["st"]);
      expect(await get("st")).to.deep.equal(own);
      // Without it the named revision is taken
      expect((await lookup([], [sn]).ensure(want)).missing).to.deep.equal([]);
      expect(await get("st")).to.deep.equal(older[0]);
    });

    it("keeps a :stream meta at the same position with another revision", async () => {
      const own = { ...older[1], _rev: "2-own", name: "own" };
      await store.data.bulkDocs([clone(older[0]), clone(own)], { new_edits: false });
      const sn = new FakeUpstream("sn1", older, log);
      expect((await lookup([], [sn]).ensure(want, { keepHeld: true })).missing).to.deep.equal(["st"]);
      expect(await get("st:stream")).to.deep.equal(own);
      expect((await lookup([], [sn]).ensure(want)).missing).to.deep.equal([]);
      expect(await get("st:stream")).to.deep.equal(older[1]);
    });

    it("keeps a contract's data document at the same position with another revision", async () => {
      const own = { _id: "c:data", _rev: "3-own", data: { runs: 30 } };
      const net = { _id: "c:data", _rev: "3-net", data: { runs: 3 } };
      await store.data.bulkDocs([clone(own)], { new_edits: false });
      const sn = new FakeUpstream("sn1", [net], log);
      const wanted = [{ id: "c:data", rev: "0-context:3-net" }];
      expect((await lookup([], [sn]).ensure(wanted, { keepHeld: true })).missing).to.deep.equal(["c:data"]);
      expect(await get("c:data")).to.deep.equal(own);
      expect((await lookup([], [sn]).ensure(wanted)).missing).to.deep.equal([]);
      expect(await get("c:data")).to.deep.equal(net);
    });

    it("fetches nothing when one of the streams stays as it is", async () => {
      await store.data.bulkDocs([clone(state), clone(meta)], { new_edits: false });
      const sn = new FakeUpstream("sn1", [{ _id: "other", _rev: "1-o" }], log);
      const r = await lookup([], [sn]).ensure([{ id: "other", rev: "1-o" }, ...want], { keepHeld: true });
      expect(r.missing).to.deep.equal(["st"]);
      expect(log).to.deep.equal([]);
      expect(await get("other")).to.equal(undefined);
    });

    it("still fetches a stream that is unknown or behind", async () => {
      const sn = new FakeUpstream("sn1", [state, meta], log);
      expect((await lookup([], [sn]).ensure([{ id: "st", rev: "3-meta:7-net" }], { keepHeld: true })).missing).to.deep.equal([]);
      expect(await get("st")).to.deep.equal(state);
      const next = [{ ...state, _rev: "8-net" }, { ...meta, _rev: "4-meta" }];
      const r = await lookup([], [new FakeUpstream("sn1", next, log)]).ensure([{ id: "st", rev: "4-meta:8-net" }], { keepHeld: true });
      expect(r.missing).to.deep.equal([]);
      expect((await get("st"))._rev).to.equal("8-net");
    });
  });

  it("refreshes to the tip from supernodes only and never moves a stream backwards", async () => {
    await store.data.bulkDocs([{ _id: "ahead", _rev: "9-local" }], { new_edits: false });
    const r = await lookup(
      [new FakeUpstream("p1", [], log)],
      [new FakeUpstream("sn1", [state, meta, { _id: "ahead", _rev: "8-net" }], log)]
    ).refreshToTip(["st", "ahead", "nowhere"]);
    expect(r.missing).to.deep.equal(["nowhere"]);
    // Peers are never asked for a tip: there is no signed hash to check one against
    expect(log).to.deep.equal(["sn1"]);
    expect(await get("st")).to.deep.equal(state);
    expect((await get("ahead"))._rev).to.equal("9-local");
  });

  it("tells a supernode's 'nothing here' from nobody being reachable", async () => {
    const answers = await lookup([], [new FakeUpstream("sn1", [], log)]).refreshToTip(["nope:data"]);
    expect(answers.missing).to.deep.equal(["nope:data"]);
    expect(answers.absent).to.deep.equal(["nope:data"]);
    const down = new FakeUpstream("sn2", [], log);
    down.down = true;
    const silent = await lookup([], [down]).refreshToTip(["nope:data"]);
    expect(silent.missing).to.deep.equal(["nope:data"]);
    expect(silent.absent).to.deep.equal([]);
  });

  it("writeAtRev keeps the given revision and leaves an identical copy alone", async () => {
    expect(await writeAtRev(store.data as any, clone(state))).to.equal(true);
    expect(await writeAtRev(store.data as any, clone(state))).to.equal(true);
    expect((await get("st"))._rev).to.equal("7-net");
    expect(await writeAtRev(store.data as any, { _id: "norev" })).to.equal(false);
  });

  describe("divergence records", () => {
    it("lists records oldest first, from a time", async () => {
      const rec = (umid: string, at: string): any => ({
        umid,
        kind: "output-mismatch",
        supernodeTally: { yes: 3, no: 0 },
        localResult: {},
        $revs: { $i: {}, $o: {} },
        at,
      });
      await writeDivergence(store as any, rec("b", "2026-10-02T00:00:00.000Z"));
      await writeDivergence(store as any, rec("a", "2026-10-01T00:00:00.000Z"));
      await store.events.post({ _id: "umid:1,x" });
      expect((await listDivergences(store as any)).map((r) => r.umid)).to.deep.equal(["a", "b"]);
      expect((await listDivergences(store as any, "2026-10-01T12:00:00Z")).map((r) => r.umid)).to.deep.equal(["b"]);
      expect((await listDivergences(store as any, new Date("2026-10-03"))).length).to.equal(0);
      const [first] = await listDivergences(store as any);
      expect(first).to.deep.equal(rec("a", "2026-10-01T00:00:00.000Z"));
    });
  });

  describe("contract files", () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-contracts-")) + "/";
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const code = (v: number) => Buffer.from(`export default class C { v(): number { return ${v}; } }`).toString("base64");
    const contractState = (over: any = {}) => ({
      _id: "c0ffee",
      _rev: "1-c",
      name: "token",
      namespace: "acme",
      contract: { "0.0.2": code(2), "0.0.10": code(10) },
      compiled: { "0.0.2": "x", "0.0.10": "y" },
      ...over,
    });

    it("recognises contract streams", () => {
      expect(isContractStream(contractState())).to.equal(true);
      expect(isContractStream({ _id: "x", _rev: "1", value: 1 })).to.equal(false);
      expect(isContractStream({ ...contractState(), _id: "c0ffee:stream" })).to.equal(false);
    });

    it("writes every version, the highest as latest", async () => {
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [] }, verify: async () => true, rootDir: root });
      await store.data.bulkDocs([{ _id: "c0ffee:stream", _rev: "1-m" }], { new_edits: false });
      const r = await builder.rebuild(contractState());
      expect(r.built).to.deep.equal(["0.0.2", "0.0.10"]);
      expect(fs.readFileSync(`${root}acme/c0ffee@0.0.2.js`, "utf8")).to.contain("return 2");
      expect(fs.readFileSync(`${root}acme/c0ffee.js`, "utf8")).to.contain("return 10");
    });

    it("rebuilds a first-seen contract for an entry, recovering umid-referenced source from an upstream", async () => {
      const base64 = code(3);
      const { ContractSource } = await import("@activeledger/activecontracts/lib/source");
      const s = contractState({
        contract: { "1.0.0": { umid: "deploy1", hash: ContractSource.hash(base64) } },
        compiled: { "1.0.0": "z" },
        identity: "idstream",
      });
      const sn = new FakeUpstream("sn1", [s, { _id: "c0ffee:stream", _rev: "1-m", umid: "deploy1" }]);
      sn.umids.set("deploy1", { _id: "deploy1:umid", umid: { $umid: "deploy1", $tx: { $i: { idstream: { contract: base64 } } } } });
      const sources = { peers: [], supernodes: [sn as any] };
      const builder = new ContractBuilder({
        store: store as any,
        sources,
        lookup: new SourceLookup({ store: store as any, sources }),
        verify: async () => true,
        rootDir: root,
      });
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@1.0.0" } });
      expect(fs.readFileSync(`${root}acme/c0ffee@1.0.0.js`, "utf8")).to.contain("return 3");
      // Default contracts ship with the node
      await builder.ensureFor({ $tx: { $namespace: "default", $contract: "onboard" } });
      expect(fs.existsSync(`${root}default`)).to.equal(false);
    });

    it("does not build a local contract stream that was never verified, whatever put it there", async () => {
      await store.data.bulkDocs([contractState(), { _id: "c0ffee:stream", _rev: "1-m" }], { new_edits: false });
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [] }, rootDir: root });
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@0.0.2" } });
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(false);
      // Written from a verified feed item, it is trusted
      await builder.onWritten([contractState()]);
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(true);
    });

    it("does not trust a copy that replaced the one it was told was verified", async () => {
      const replaced = { ...contractState(), _rev: "9-other", name: "other" };
      await store.data.bulkDocs([replaced], { new_edits: false });
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [] }, rootDir: root });
      await builder.onWritten([{ ...contractState(), _rev: "8-checked" }]);
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(false);
    });

    it("refuses a contract stream older than the revision the transaction names, and takes the highest verified one", async () => {
      const newer = { ...contractState(), _rev: "9-new" };
      const older = { ...contractState(), _rev: "2-old" };
      const meta = { _id: "c0ffee:stream", _rev: "1-m" };
      const sources = { peers: [], supernodes: [new FakeUpstream("sn1", [older, meta]) as any, new FakeUpstream("sn2", [newer, meta]) as any] };
      const builder = new ContractBuilder({ store: store as any, sources, verify: async () => true, rootDir: root });
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@0.0.2" }, $revs: { $i: { c0ffee: "1-m:9-new" }, $o: {} } });
      expect((await store.data.get("c0ffee"))._rev).to.equal("9-new");
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(true);

      // Only an older state exists anywhere: a transaction needing a newer one builds nothing
      const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-contracts-"));
      const lone = new ContractBuilder({
        store: { data: { get: async () => ({ error: true }), bulkDocs: async () => ({ ok: true }) } } as any,
        sources: { peers: [], supernodes: [new FakeUpstream("sn1", [older, meta]) as any] },
        verify: async () => true,
        rootDir: root2,
      });
      await lone.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@0.0.2" }, $revs: { $i: { c0ffee: "1-m:9-new" }, $o: {} } });
      expect(fs.existsSync(`${root2}acme/c0ffee.js`)).to.equal(false);
    });

    it("shares the work of submits for one contract, and leaves one that cannot be built alone until its revision changes", async () => {
      const meta = { _id: "c0ffee:stream", _rev: "1-m" };
      const state = { ...contractState(), _rev: "1-c" };
      let checks = 0;
      let good = false;
      const verify = async () => (checks++, good);
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [new FakeUpstream("sn1", [state, meta], log) as any] }, verify, rootDir: root });
      const $tx = { $namespace: "acme", $contract: "c0ffee" };
      await Promise.all([1, 2, 3].map(() => builder.ensureForSubmit($tx)));
      await builder.ensureForSubmit($tx);
      expect(log).to.deep.equal(["sn1"]);
      expect(checks).to.equal(1);

      // The stream arrives: tried again at once, and once
      good = true;
      await store.data.bulkDocs([state, meta], { new_edits: false });
      await builder.ensureForSubmit($tx);
      expect(checks).to.equal(2);
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(true);

      // Names a client makes up do not pile up, and a refusal ends
      for (let i = 0; i < 1005; i++) await builder.ensureForSubmit({ $namespace: "acme", $contract: `label${i}` });
      expect((builder as any).refused.size).to.equal(1000);
      expect((builder as any).preparing.size).to.equal(0);
      log.length = 0;
      const now = Date.now;
      try {
        Date.now = () => now() + ContractBuilder.RETRY_MS + 1;
        await builder.ensureForSubmit({ $namespace: "acme", $contract: "label1004" });
      } finally {
        Date.now = now;
      }
      expect(log).to.deep.equal(["sn1"]);
    });

    it("tries a contract again soon when a node did not answer, which is not a refusal", async () => {
      const $tx = { $namespace: "acme", $contract: "c0ffee" };
      const meta = { _id: "c0ffee:stream", _rev: "1-m" };
      const now = Date.now;
      const down = new FakeUpstream("sn1", [], log);
      down.down = true;
      const up = new FakeUpstream("sn1", [{ ...contractState(), _rev: "1-c" }, meta], log);
      try {
        for (const { source, verdict, soon } of [
          { source: down, verdict: false, soon: true },
          { source: up, verdict: undefined, soon: true },
          { source: up, verdict: false, soon: false },
        ]) {
          let time = now();
          Date.now = () => time;
          log.length = 0;
          const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [source as any] }, verify: async () => verdict, rootDir: root });
          await builder.ensureForSubmit($tx);
          await builder.ensureForSubmit($tx);
          expect(log).to.have.length(1);
          time += ContractBuilder.NO_ANSWER_RETRY_MS + 1;
          await builder.ensureForSubmit($tx);
          expect(log).to.have.length(soon ? 2 : 1);
        }
      } finally {
        Date.now = now;
      }
    });

    it("keeps nothing without limit for names a client makes up, while a node does not answer", async () => {
      const down = new FakeUpstream("sn1", [], log);
      down.down = true;
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [down as any] }, verify: async () => false, rootDir: root });
      for (let i = 0; i < 1005; i++) await builder.ensureForSubmit({ $namespace: "acme", $contract: `made-up-${i}` });
      expect(log).to.have.length(1005);
      const sizes = Object.entries(builder).filter(([, v]) => v instanceof Map || v instanceof Set).map(([k, v]) => [k, (v as any).size]);
      expect(Object.fromEntries(sizes)).to.deep.equal({ built: 0, trustedRev: 0, refused: 1000, preparing: 0 });

      // Longer than any id or namespace there is: neither looked up nor remembered
      log.length = 0;
      (builder as any).refused.clear();
      await builder.ensureForSubmit({ $namespace: "acme", $contract: "a".repeat(129) });
      await builder.ensureForSubmit({ $namespace: "n".repeat(256), $contract: "a" });
      expect(log).to.deep.equal([]);
      expect((builder as any).refused.size).to.equal(0);
      await builder.ensureForSubmit({ $namespace: "n".repeat(255), $contract: "a".repeat(128) });
      expect(log).to.have.length(1);
    });

    it("does not read the store for a contract name that is a path", async () => {
      const read: string[] = [];
      const db = { get: async (id: string) => (read.push(id), undefined), bulkDocs: async () => ({ ok: true }) };
      const builder = new ContractBuilder({ store: { data: db } as any, sources: { peers: [], supernodes: [] }, verify: async () => true, rootDir: root });
      for (const $contract of ["../x", "a/b", "..", "", "@1"]) await builder.ensureForSubmit({ $namespace: "acme", $contract });
      expect(read).to.deep.equal([]);
      await builder.ensureForSubmit({ $namespace: "acme", $contract: "plain" });
      expect(read).to.include("plain");
    });

    it("never replaces the contract it holds with an older one, whatever revision a transaction names", async () => {
      const held = { ...contractState(), _rev: "5-held" };
      const meta = { _id: "c0ffee:stream", _rev: "5-m" };
      await store.data.bulkDocs([held, meta], { new_edits: false });
      const older = [{ ...contractState(), _rev: "2-old" }, { _id: "c0ffee:stream", _rev: "2-m" }];
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [new FakeUpstream("sn1", older) as any] }, verify: async () => true, rootDir: root });
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee" }, $revs: { $i: { c0ffee: "9-m:9-new" }, $o: {} } });
      expect((await store.data.get("c0ffee"))._rev).to.equal("5-held");
      expect((await store.data.get("c0ffee:stream"))._rev).to.equal("5-m");
    });

    it("does not reuse a built older revision for a transaction that needs a newer one, and keys trust on content", async () => {
      await store.data.bulkDocs([{ ...contractState(), _rev: "2-old" }, { _id: "c0ffee:stream", _rev: "1-m" }], { new_edits: false });
      const builder = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [] }, verify: async () => true, rootDir: root });
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@0.0.2" } });
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(true);
      fs.rmSync(`${root}acme/c0ffee.js`);
      // Built at 2-old; a transaction needing 9-new must not be served by the cache
      await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@0.0.2" }, $revs: { $i: { c0ffee: "1-m:9-new" }, $o: {} } });
      expect(fs.existsSync(`${root}acme/c0ffee.js`)).to.equal(false);

      // Same revision string, different content: trust does not carry over
      let verified = 0;
      const b2 = new ContractBuilder({ store: store as any, sources: { peers: [], supernodes: [] }, verify: async () => (verified++, true), rootDir: root });
      const state = contractState();
      await store.data.bulkDocs([{ ...state, _rev: "5-x" }], { new_edits: false });
      await b2.rebuild({ ...state, _rev: "5-x" });
      await b2.rebuild({ ...state, _rev: "5-x" });
      expect(verified).to.equal(1);
      const swapped = { ...state, _rev: "5-x", namespace: "acme", contract: { "0.0.2": Buffer.from("evil").toString("base64") } };
      await b2.rebuild(swapped);
      expect(verified).to.equal(2);
    });

    it("compiles nothing it cannot verify: no verifier, or a verifier that says no", async () => {
      const base64 = code(3);
      const { ContractSource } = await import("@activeledger/activecontracts/lib/source");
      const s = contractState({
        contract: { "1.0.0": { umid: "deploy1", hash: ContractSource.hash(base64) } },
        compiled: { "1.0.0": "z" },
        identity: "idstream",
      });
      const sn = new FakeUpstream("sn1", [s, { _id: "c0ffee:stream", _rev: "1-m", umid: "deploy1" }]);
      sn.umids.set("deploy1", { _id: "deploy1:umid", umid: { $umid: "deploy1", $tx: { $i: { idstream: { contract: base64 } } } } });
      const sources = { peers: [], supernodes: [sn as any] };
      for (const verify of [undefined, async () => false]) {
        const builder = new ContractBuilder({ store: store as any, sources, verify, rootDir: root });
        await builder.ensureFor({ $tx: { $namespace: "acme", $contract: "c0ffee@1.0.0" } });
        expect(fs.existsSync(`${root}acme/c0ffee@1.0.0.js`)).to.equal(false);
        // And nothing unverified was kept in the store either
        expect(await store.data.get("c0ffee")).to.not.have.property("contract");
      }
    });

    it("applies the setup stream's security and at least build 40300", () => {
      const security = ActiveOptions.get("security", null);
      const build = ActiveOptions.get("build", 0);
      try {
        applyExecutionOptions({ security: { namespace: { acme: { std: [] } }, signedOutputs: true, hardenedKeys: false } });
        expect(ActiveOptions.get<any>("security", null).signedOutputs).to.equal(true);
        expect(ActiveOptions.get<number>("build", 0)).to.be.at.least(40300);
      } finally {
        ActiveOptions.set("security", security);
        ActiveOptions.set("build", build);
      }
    });
  });
});
