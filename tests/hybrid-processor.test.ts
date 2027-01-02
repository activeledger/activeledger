import { expect } from "chai";
import "mocha";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { IEmbeddedStorage, openEmbeddedStorage } from "../packages/storage/src/embedded";
import { docHash, verifyContext } from "../packages/hybrid/src/verify";
import { Adopted } from "../packages/hybrid/src/adopted";
import { FeedManager } from "../packages/hybrid/src/feed";
import { Processor } from "../packages/hybrid/src/processor";
import { ItemOrderer } from "../packages/hybrid/src/orderer";
import { SourceLookup } from "../packages/hybrid/src/lookup";
import { listDivergences } from "../packages/hybrid/src/divergence";

// Processing a feed item (hybrid design, section 2): verify, prepare inputs,
// committed (match / adopt / SPI repair), failed, failure handling, ordering.

const NETWORK = "setup-stream-id";
const nodes = Array.from({ length: 4 }, (_, i) => {
  const keys = new ActiveCrypto.KeyPair("rsa").generate();
  const host = `10.0.0.${i + 1}`;
  return {
    host,
    port: 5260,
    pair: new ActiveCrypto.KeyPair("rsa", keys.prv.pkcs8pem),
    public: keys.pub.pkcs8pem,
    ref: ActiveCrypto.Hash.getHash(host + 5260 + NETWORK, "sha1"),
  };
});
// 60% of 4: three yes votes, three matching attestations
const setupDoc = {
  _id: NETWORK,
  consensus: { reached: 60 },
  neighbourhood: nodes.map((n) => ({ host: n.host, port: n.port, identity: { type: "rsa", public: n.public } })),
};
const ctx = verifyContext(setupDoc, NETWORK);

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
/** The document LevelMe stores for a write at `pos` (new_edits:true) */
const stored = (doc: any, pos: number) => ({ ...doc, _rev: `${pos}-${md5(JSON.stringify({ ...doc, _rev: null }))}` });
const clone = (v: any) => JSON.parse(JSON.stringify(v));

const S = "s1";
const BEFORE_STATE = { _id: S, _rev: "1-aaa", balance: 1 };
const BEFORE_META = { _id: `${S}:stream`, _rev: "1-mmm", umid: "earlier", name: "s" };
const REVS = { $i: { [S]: "1-mmm:1-aaa" }, $o: {} };

/** What a local execution writes (pre-store _rev, as the dry run returns it) */
const localDocs = (umid: string, balance: number) => ({
  [S]: { ...BEFORE_STATE, balance },
  [`${S}:stream`]: { ...BEFORE_META, umid },
});
/** The documents the supernodes stored for that execution */
const signedDocs = (umid: string, balance: number) => ({
  [S]: stored(localDocs(umid, balance)[S], 2),
  [`${S}:stream`]: stored(localDocs(umid, balance)[`${S}:stream`], 2),
});
const revsOutOf = (docs: any) => {
  const out: any = {};
  for (const id of Object.keys(docs)) out[id] = { rev: docs[id]._rev, sha256: docHash(docs[id]) };
  return out;
};

let seq = 0;
const umidDocFor = (umid: string, revs: any = REVS) => ({
  _id: `${umid}:umid`,
  _rev: "1-0123456789abcdef0123456789abcdef",
  umid: {
    $umid: umid,
    $tx: { $namespace: "default", $contract: "pay", $entry: "run", $i: { [S]: {} }, $o: {} },
    $sigs: {},
    $revs: revs,
    $selfsign: false,
    $datetime: "2026-10-23T10:00:00.000Z",
    $origin: "n1",
    $remoteAddr: "127.0.0.1",
  },
  streams: { new: [], updated: [{ id: S, prev: "earlier" }] },
  events: [{ name: "paid", data: { to: "bob" }, phase: "commit", contract: "pay" }],
});

const attest = (n: (typeof nodes)[number], item: any) => {
  const a: any = {
    node: n.ref,
    umid: item.umid,
    outcome: "committed",
    revsOut: item.revsOut,
    umidDocHash: docHash(item.umidDoc),
  };
  a.sig = ActiveCrypto.signDigest(n.pair, ActiveCrypto.commitDigest(a.umid, a.outcome, item.$revs, a.revsOut, a.umidDocHash));
  return a;
};

const votes = (umid: string, revs: any, yes: number, no = 0) => {
  const out: any = {};
  nodes.slice(0, yes).forEach((n) => {
    out[n.ref] = { vote: true, sig: ActiveCrypto.signDigest(n.pair, ActiveCrypto.voteDigest(umid, true, revs)) };
  });
  nodes.slice(yes, yes + no).forEach((n) => {
    out[n.ref] = { vote: false, sig: ActiveCrypto.signDigest(n.pair, ActiveCrypto.voteDigest(umid, false, revs)) };
  });
  return out;
};

/** A committed item whose attested outputs are signedDocs(umid, balance) */
const committedItem = (balance = 2, opts: { quorum?: boolean } = {}) => {
  const umid = `u${++seq}`;
  const signed = signedDocs(umid, balance);
  const item: any = {
    umid,
    outcome: "committed",
    umidDoc: umidDocFor(umid),
    $revs: REVS,
    revsOut: revsOutOf(signed),
    streams: { new: [], updated: [] },
    nodes: votes(umid, REVS, 3),
  };
  item.attestation = attest(nodes[0], item);
  if (opts.quorum) item.attestations = [attest(nodes[1], item), attest(nodes[2], item)];
  return { item, signed, umid };
};

const failedItem = (yes = 1, no = 2) => {
  const umid = `f${++seq}`;
  const tx = clone(umidDocFor(umid).umid);
  delete tx.$revs;
  return { umid, item: { umid, outcome: "failed", tx, $revs: REVS, nodes: votes(umid, REVS, yes, no) } as any };
};

/** An upstream serving documents as POST /h/streams does */
class FakeUpstream {
  public calls: { [m: string]: number } = {};
  public docs = new Map<string, any>();
  public attestations = new Map<string, any>();
  public umids = new Map<string, any>();
  public down = false;
  constructor(public id: string, docs: any[] = []) {
    for (const d of docs) this.docs.set(d._id, clone(d));
  }
  private hit(m: string) {
    this.calls[m] = (this.calls[m] ?? 0) + 1;
    if (this.down) throw new Error(`${this.id} down`);
  }
  async streams(reqs: { id: string; rev?: string }[]) {
    this.hit("streams");
    const docs: any[] = [];
    const missing: any[] = [];
    for (const r of reqs) {
      const s = this.docs.get(r.id);
      if (!s || (r.rev && s._rev !== r.rev)) {
        missing.push(r);
        continue;
      }
      docs.push(clone(s));
      const m = this.docs.get(`${r.id}:stream`);
      if (m) docs.push(clone(m));
    }
    return { docs, missing };
  }
  async attest(umid: string) {
    this.hit("attest");
    return this.attestations.get(umid);
  }
  async umid(umid: string) {
    this.hit("umid");
    return this.umids.get(umid);
  }
  async bootstrap(): Promise<any> {
    throw new Error("unused");
  }
  async head(): Promise<any> {
    throw new Error("unused");
  }
  async feed(): Promise<void> {}
  async peers() {
    return [];
  }
  async submit() {
    return {};
  }
}

const result = (over: any = {}) => ({
  umid: "x",
  vote: true,
  committed: true,
  documents: {},
  volatile: {},
  events: [],
  supernodeDependent: false,
  dependence: [],
  adopt: [],
  ...over,
});

describe("Hybrid processor", function () {
  this.timeout(20000);
  let dir: string;
  let store: IEmbeddedStorage;
  let peers: FakeUpstream[];
  let supernodes: FakeUpstream[];
  let events: any[];
  let execute: (entry: any) => Promise<any>;
  let executions: any[];
  let processor: Processor;
  const from = () => supernodes[0] as any;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-processor-"));
    store = await openEmbeddedStorage(dir);
    await store.data.bulkDocs([clone(BEFORE_STATE), clone(BEFORE_META)], { new_edits: false });
    peers = [];
    supernodes = [new FakeUpstream("sn1")];
    events = [];
    executions = [];
    execute = async () => result();
    const sources = () => ({ peers: peers as any[], supernodes: supernodes as any[] });
    processor = new Processor({
      store: store as any,
      sources,
      lookup: new SourceLookup({ store: store as any, sources }),
      events: { emit: async (e) => void events.push(e) },
      context: () => ctx,
      contracts: null,
      execute: async (entry: any) => {
        executions.push(entry);
        return execute(entry);
      },
    });
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const get = async (id: string) => {
    const d = await store.data.get(id);
    return d && d._id ? d : undefined;
  };

  describe("committed, local result matches", () => {
    it("saves the outputs and the received :umid doc byte-for-byte, and votes yes", async () => {
      const { item, signed, umid } = committedItem(2);
      execute = async () => result({ documents: localDocs(umid, 2) });

      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(out.vote).to.equal("yes");
      expect(out.divergence).to.equal(undefined);
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${S}:stream`)).to.deep.equal(signed[`${S}:stream`]);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
      expect(executions[0].$umid).to.equal(umid);
      expect(executions[0].$revs).to.deep.equal(REVS);
      expect(events.map((e) => e.type)).to.deep.equal(["paid", "tx.committed"]);
      expect(events[0]).to.deep.include({ contract: "pay", umid, payload: { to: "bob" } });
      expect(await listDivergences(store as any)).to.deep.equal([]);
    });

    it("settles a duplicate without executing again", async () => {
      const { item, umid } = committedItem(2);
      execute = async () => result({ documents: localDocs(umid, 2) });
      await processor.apply(item, from());
      const again = await processor.apply(clone(item), from());
      expect(again.action).to.equal("settled");
      expect(again.vote).to.equal("yes");
      expect(executions).to.have.length(1);
    });

    it("applies an item that has consensus without a vote that does not verify", async () => {
      const { item, signed, umid } = committedItem(2);
      item.nodes[nodes[3].ref] = { vote: true, sig: "AAAA" };
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action, out.reasons.join()).to.equal("saved");
      expect(out.vote).to.equal("yes");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("brings a copy that is ahead of the network's back to the item's revisions", async () => {
      const { item, signed, umid } = committedItem(2);
      const ahead = { ...BEFORE_STATE, _rev: "4-ddd", balance: 50 };
      await store.data.bulkDocs([clone(ahead)], { new_edits: true, force_rev: ahead._rev });
      supernodes = [new FakeUpstream("sn1", [BEFORE_STATE, BEFORE_META])];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action, out.reasons.join()).to.equal("saved");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("drops an item whose votes that verify are below consensus, without executing", async () => {
      const { item } = committedItem(2);
      item.nodes[nodes[1].ref].sig = item.nodes[nodes[2].ref].sig;
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain("invalid vote signature");
      expect(out.retry).to.equal(undefined);
      expect(executions).to.have.length(0);
      expect((await get(S))._rev).to.equal("1-aaa");
    });
  });

  describe("committed, mismatch and supernode-dependent (adopt mode)", () => {
    it("does not adopt on a single attestation", async () => {
      const { item, signed, umid } = committedItem(5);
      peers = [new FakeUpstream("p1", Object.values(signed))];
      execute = async () => result({ documents: localDocs(umid, 2), supernodeDependent: true, dependence: ["isSupernode"] });

      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.vote).to.equal("no");
      expect(out.reasons.join()).to.contain("matching commit attestations");
      expect(out.retry).to.equal(true);
      // The local result was put back: the stream is still at $revs
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
      expect(await get(`${S}:stream`)).to.deep.equal(BEFORE_META);
      expect(await get(`${umid}:umid`)).to.equal(undefined);
    });

    it("adopts with a quorum (supernode attestations) and warns adopt.undeclared without declarations", async () => {
      const { item, signed, umid } = committedItem(5);
      for (const [i, n] of [nodes[1], nodes[2]].entries()) {
        const sn = new FakeUpstream(`sn${i + 2}`);
        sn.attestations.set(umid, attest(n, item));
        supernodes.push(sn);
      }
      peers = [new FakeUpstream("p1", Object.values(signed))];
      execute = async () => result({ documents: localDocs(umid, 2), supernodeDependent: true, dependence: ["isSupernode"] });

      const out = await processor.apply(item, from());
      expect(out.action).to.equal("adopted");
      expect(out.vote).to.equal("yes");
      expect(out.warnings).to.deep.equal(["adopt.undeclared"]);
      expect(out.divergence).to.equal(undefined);
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${S}:stream`)).to.deep.equal(signed[`${S}:stream`]);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
      expect(events.find((e) => e.type === "adopt.undeclared")).to.deep.include({ umid, contract: "pay" });
      expect(await listDivergences(store as any)).to.deep.equal([]);
    });

    it("adopts a declared change (verified yes, no warning)", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      supernodes = [new FakeUpstream("sn1", Object.values(signed))];
      execute = async () =>
        result({
          documents: localDocs(umid, 2),
          supernodeDependent: true,
          adopt: [{ streams: [S], shape: { balance: "number" } }],
        });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("adopted");
      expect(out.warnings).to.deep.equal([]);
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("treats a change outside the declaration as a divergence and repairs", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      peers = [new FakeUpstream("p1", Object.values(signed))];
      execute = async () =>
        result({
          documents: localDocs(umid, 2),
          supernodeDependent: true,
          adopt: [{ streams: [S], shape: { signature: "string?" } }],
        });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect(out.vote).to.equal("yes");
      expect(out.divergence!.kind).to.equal("adopt-rejected");
      expect(await get(S)).to.deep.equal(signed[S]);
      const records = await listDivergences(store as any);
      expect(records.map((r) => r.kind)).to.deep.equal(["adopt-rejected"]);
      expect(events.some((e) => e.type === "divergence")).to.equal(true);
    });
  });

  describe("committed, mismatch, not supernode-dependent (SPI)", () => {
    it("repairs from a majority of hybrid peers and records the divergence", async () => {
      const { item, signed, umid } = committedItem(5);
      const wrong = signedDocs(umid, 9);
      peers = [
        new FakeUpstream("p1", Object.values(signed)),
        new FakeUpstream("p2", Object.values(signed)),
        new FakeUpstream("p3", [wrong[S], signed[`${S}:stream`]]),
      ];
      execute = async () => result({ documents: localDocs(umid, 2) });

      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect(out.vote).to.equal("yes");
      expect(out.divergence!.kind).to.equal("output-mismatch");
      expect(out.retry).to.equal(undefined);
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
      const [record] = await listDivergences(store as any);
      expect(record).to.deep.include({ umid, kind: "output-mismatch" });
      expect(record.supernodeTally).to.deep.equal({ yes: 3, no: 0 });
      expect(record.revsOut).to.deep.equal(item.revsOut);
      expect((record.localResult as any).outputs[S].rev).to.equal(stored(localDocs(umid, 2)[S], 2)._rev);
    });

    it("escalates to the supernodes' majority when the peers do not agree", async () => {
      const { item, signed, umid } = committedItem(5);
      peers = [new FakeUpstream("p1", Object.values(signed)), new FakeUpstream("p2"), new FakeUpstream("p3")];
      supernodes = [
        new FakeUpstream("sn1", Object.values(signed)),
        new FakeUpstream("sn2", Object.values(signed)),
        new FakeUpstream("sn3", Object.values(signedDocs(umid, 7))),
      ];
      execute = async () => result({ documents: localDocs(umid, 2) });

      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect(supernodes[1].calls.streams).to.equal(1);
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("accepts a single peer when revsOut is quorum-signed", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      peers = [new FakeUpstream("p1", Object.values(signed)), new FakeUpstream("p2"), new FakeUpstream("p3")];
      supernodes = [];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("never adopts a document whose sha256 does not match revsOut", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      const forged = { ...signed[S], balance: 1000 };
      peers = [new FakeUpstream("p1", [forged, signed[`${S}:stream`]])];
      supernodes = [];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.divergence!.kind).to.equal("output-mismatch");
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
    });
  });

  describe("a transaction known from a quorum's attestations alone", () => {
    const agreedOn = (item: any) => Processor.agreedItem(item.umidDoc, [item.attestation, ...item.attestations]);
    const apply = (item: any, over: any = {}) =>
      processor.applyAgreed(agreedOn(item), { ask: async () => undefined, exclusive: (work) => work(), record: true, ...over });
    /** The stream after a later transaction */
    const later = () => ({
      [S]: stored({ _id: S, balance: 9 }, 3),
      [`${S}:stream`]: stored({ _id: `${S}:stream`, umid: "later", name: "s" }, 3),
    });

    it("writes the attested documents, the record and the events, and runs nothing", async () => {
      const { item, signed, umid } = committedItem(2, { quorum: true });
      supernodes = [new FakeUpstream("sn1", Object.values(signed))];
      const out = await apply(item);
      expect(out.action, out.reasons.join()).to.equal("adopted");
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${S}:stream`)).to.deep.equal(signed[`${S}:stream`]);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
      expect(events.map((e) => e.type)).to.deep.equal(["paid", "tx.committed"]);
      expect(executions).to.have.length(0);
      // The feed's item for it, if one comes, changes nothing
      expect((await processor.apply(item, from())).action).to.equal("settled");
      expect((await apply(item)).action).to.equal("settled");
    });

    it("keeps no record and raises no events for one older than the window", async () => {
      const { item, signed, umid } = committedItem(2, { quorum: true });
      supernodes = [new FakeUpstream("sn1", Object.values(signed))];
      expect((await apply(item, { record: false })).action).to.equal("adopted");
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${umid}:umid`)).to.equal(undefined);
      expect(events).to.deep.equal([]);
    });

    it("leaves a later revision as it is, also one that came while it asked", async () => {
      const newer = Object.values(later());
      for (const during of [false, true]) {
        const { item, signed, umid } = committedItem(2, { quorum: true });
        supernodes = [new FakeUpstream("sn1", Object.values(signed))];
        const arrive = async () => {
          for (const d of newer) await store.data.bulkDocs([clone(d)], { new_edits: true, force_rev: d._rev });
        };
        if (!during) await arrive();
        const exclusive = async (work: any) => (during && (await arrive()), work());
        expect((await apply(item, { exclusive })).action).to.equal("adopted");
        expect((await get(S))._rev).to.equal(newer[0]._rev);
        expect((await get(`${S}:stream`))._rev).to.equal(newer[1]._rev);
        expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
        for (const d of [BEFORE_STATE, BEFORE_META]) await store.data.bulkDocs([clone(d)], { new_edits: true, force_rev: d._rev });
      }
    });

    it("takes the present state of a stream that moved on once a quorum attests it", async () => {
      const { item, umid } = committedItem(2, { quorum: true });
      const tip = later();
      supernodes = [new FakeUpstream("sn1", Object.values(tip))];
      const out = await apply(item);
      expect(out).to.deep.include({ action: "dropped", retry: true });
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
      expect(await get(`${umid}:umid`)).to.equal(undefined);

      const asked: string[] = [];
      const ask = (docs: any) => async (u: string) => (asked.push(u), [{ revsOut: revsOutOf(docs) }] as any);
      const other = { ...tip, [S]: { ...tip[S], balance: 10 } };
      expect((await apply(item, { ask: ask(other) })).action).to.equal("dropped");
      expect(await get(S)).to.deep.equal(BEFORE_STATE);

      expect((await apply(item, { ask: ask(tip) })).action).to.equal("adopted");
      expect(asked).to.deep.equal(["later", "later"]);
      expect(await get(S)).to.deep.equal(tip[S]);
      expect(await get(`${S}:stream`)).to.deep.equal(tip[`${S}:stream`]);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
    });

    it("does not take a present state from before the transaction", async () => {
      const { item } = committedItem(2, { quorum: true });
      supernodes = [new FakeUpstream("sn1", [BEFORE_STATE, BEFORE_META])];
      const ask = async () => [{ revsOut: revsOutOf({ [S]: BEFORE_STATE, [`${S}:stream`]: BEFORE_META }) }] as any;
      expect((await apply(item, { ask })).action).to.equal("dropped");
    });

    it("leaves a stream it does not hold for when it is asked for", async () => {
      const { item, umid } = committedItem(2, { quorum: true });
      for (const d of [BEFORE_STATE, BEFORE_META]) await store.data.purge(clone(d));
      supernodes = [new FakeUpstream("sn1")];
      expect((await apply(item)).action).to.equal("adopted");
      expect(await get(S)).to.equal(undefined);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
    });

    it("records other content held at the attested revision", async () => {
      const { item, signed, umid } = committedItem(2, { quorum: true });
      const held = { ...signed[S], balance: 77 };
      await store.data.bulkDocs([clone(held)], { new_edits: true, force_rev: held._rev });
      supernodes = [new FakeUpstream("sn1", Object.values(signed))];
      expect((await apply(item)).action).to.equal("adopted");
      const [record] = await listDivergences(store as any);
      expect(record).to.deep.include({ umid, kind: "output-hash-mismatch" });
    });

    it("says when a contract's data document stays behind, and takes it while it is served", async () => {
      const DATA = "c1:data";
      const held = { _id: DATA, _rev: "1-ddd", n: 1 };
      const next = stored({ _id: DATA, n: 2 }, 2);
      await store.data.bulkDocs([clone(held)], { new_edits: false });
      for (const served of [false, true]) {
        const { item, signed } = committedItem(2, { quorum: true });
        item.revsOut = { ...item.revsOut, ...revsOutOf({ [DATA]: next }) };
        item.attestation = attest(nodes[0], item);
        item.attestations = [attest(nodes[1], item), attest(nodes[2], item)];
        supernodes = [new FakeUpstream("sn1", [...Object.values(signed), ...(served ? [next] : [])])];
        const out = await apply(item);
        expect(out.action).to.equal("adopted");
        expect(out.reasons.some((r) => r.startsWith(`${DATA} stays at 1-ddd`))).to.equal(!served);
        expect(await get(DATA)).to.deep.equal(served ? next : held);
      }
    });

    /** A feed item that changes the stream after `first` did */
    const itemAfter = (first: ReturnType<typeof committedItem>) => {
      const umid = `u${++seq}`;
      const after = {
        [S]: { ...first.signed[S], balance: 3 },
        [`${S}:stream`]: { ...first.signed[`${S}:stream`], umid },
      };
      const signed = { [S]: stored(after[S], 3), [`${S}:stream`]: stored(after[`${S}:stream`], 3) };
      const revs = { $i: { [S]: `${first.signed[`${S}:stream`]._rev}:${first.signed[S]._rev}` }, $o: {} };
      const second: any = { umid, outcome: "committed", umidDoc: umidDocFor(umid, revs), $revs: revs, revsOut: revsOutOf(signed), nodes: votes(umid, revs, 3) };
      second.attestation = attest(nodes[0], second);
      execute = async () => result({ documents: after });
      return { second, signed, umid };
    };

    it("goes before a feed item that waits for it on the same stream", async () => {
      const first = committedItem(2, { quorum: true });
      const { second, signed, umid } = itemAfter(first);
      supernodes = [new FakeUpstream("sn1", Object.values(first.signed))];
      const orderer = new ItemOrderer({ processor, store: store as any, waitMs: 10000 });
      const fed = orderer.submit(second, from());
      const agreed = agreedOn(first.item);
      const out = await processor.applyAgreed(agreed, {
        ask: async () => undefined,
        exclusive: (work) => orderer.exclusive(agreed, work),
        record: true,
      });
      expect(out.action, out.reasons.join()).to.equal("adopted");
      const fedOut = await fed;
      expect(fedOut.action, fedOut.reasons.join()).to.equal("saved");
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(events.filter((e) => e.type === "tx.committed").map((e) => e.umid)).to.deep.equal([first.umid, umid]);
    });

    it("is applied while the feed's item after it waits for it", async () => {
      const first = committedItem(2, { quorum: true });
      const { second, signed, umid } = itemAfter(first);
      const orderer = new ItemOrderer({ processor, store: store as any, waitMs: 10000 });
      const outcomes: string[] = [];
      const followed: any = new FakeUpstream("10.0.0.1:5260:http", Object.values(first.signed));
      followed.feed = async (_from: string, onItem: any, signal: AbortSignal, onBeat: any, _rejected: any, side: any) => {
        onBeat("umid:1,x", 1);
        const done = onItem(`umid:9,${umid}`, second);
        side.heard({ cursor: `umid:5,${first.umid}`, adopted: [first.umid] });
        await done;
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      };
      supernodes = [followed];
      const attesters = [1, 2, 3].map((i) => {
        const up = new FakeUpstream(`10.0.0.${i + 1}:5260:http`);
        up.attestations.set(first.umid, attest(nodes[i], first.item));
        up.umids.set(first.umid, first.item.umidDoc);
        return up as any;
      });
      let feed: FeedManager;
      const adopted = new Adopted({
        store: store as any,
        sources: () => ({ supernodes: supernodes as any[], peers: [], attesters }),
        context: () => ctx,
        setup: () => setupDoc,
        paused: () => !feed.atHead,
        apply: (umidDoc, agreed, ask) => {
          const item = Processor.agreedItem(umidDoc, agreed);
          return processor.applyAgreed(item, { ask, exclusive: (work) => orderer.exclusive(item, work), record: true });
        },
      });
      feed = new FeedManager({
        upstreams: [followed],
        state: { version: "5.1.0", ready: true, cursor: "", headConfirmedAt: 0, upstreams: [] },
        apply: (item, up) => orderer.submit(item, up),
        saveCursor: async () => undefined,
        onOutcome: (o) => outcomes.push(`${o.umid} ${o.action}`),
        adopted,
      });
      const started = Date.now();
      feed.start("umid:1,x");
      try {
        while (!outcomes.length && Date.now() - started < 8000) {
          await adopted.tick();
          await new Promise((r) => setTimeout(r, 10));
        }
      } finally {
        await feed.stop();
        await adopted.stop();
      }
      // Well before the item would have gone without it
      expect(Date.now() - started).to.be.below(8000);
      expect(outcomes).to.deep.equal([`${umid} saved`]);
      expect(adopted.summary()).to.deep.include({ waiting: 0, applied: 1 });
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(events.filter((e) => e.type === "tx.committed").map((e) => e.umid)).to.deep.equal([first.umid, umid]);
    });

    it("tries again after an error", async () => {
      const { item } = committedItem(2, { quorum: true });
      const out = await apply(item, { exclusive: async () => { throw new Error("busy"); } });
      expect(out).to.deep.include({ action: "dropped", retry: true });
    });
  });

  describe("failure handling", () => {
    it("retries an execution error once", async () => {
      const { item, umid } = committedItem(2);
      let n = 0;
      execute = async () => {
        if (n++ === 0) throw new Error("boom");
        return result({ documents: localDocs(umid, 2) });
      };
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(executions).to.have.length(2);
    });

    it("after a second error repairs by SPI and records the divergence", async () => {
      const { item, signed } = committedItem(2, { quorum: true });
      peers = [new FakeUpstream("p1", Object.values(signed))];
      execute = async () => {
        throw new Error("boom");
      };
      const out = await processor.apply(item, from());
      expect(executions).to.have.length(2);
      expect(out.action).to.equal("repaired");
      expect(out.vote).to.equal("yes");
      expect(out.divergence!.kind).to.equal("execution-error");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("when SPI also fails, records the divergence and the next item still applies", async () => {
      const orderer = new ItemOrderer({ processor, store: store as any });
      const broken = committedItem(2);
      execute = async () => {
        throw new Error("boom");
      };
      const out = await orderer.submit(broken.item, from());
      expect(out.action).to.equal("dropped");
      expect(out.divergence!.kind).to.equal("execution-error");
      expect((out.divergence!.localResult as any).error).to.contain("boom");
      expect(await get(S)).to.deep.equal(BEFORE_STATE);

      const next = committedItem(2);
      execute = async () => result({ documents: localDocs(next.umid, 2) });
      const out2 = await orderer.submit(next.item, from());
      expect(out2.action).to.equal("saved");
      expect(await get(S)).to.deep.equal(next.signed[S]);
      expect((await listDivergences(store as any)).map((r) => r.umid)).to.deep.equal([broken.umid]);
    });
  });

  describe("failed items", () => {
    it("records a divergence when a failed item passes locally", async () => {
      const { item, umid } = failedItem();
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("recorded");
      expect(out.divergence!.kind).to.equal("failed-but-passed");
      expect(executions[0].$revs).to.deep.equal(REVS);
      // A dry run: nothing written
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
      expect(events.map((e) => e.type)).to.deep.equal(["tx.failed", "divergence"]);
    });

    it("leaves the streams held here in place", async () => {
      const { signed } = committedItem(2);
      for (const doc of Object.values(signed)) await store.data.bulkDocs([clone(doc)], { new_edits: true, force_rev: doc._rev });
      supernodes = [new FakeUpstream("sn1", [BEFORE_STATE, BEFORE_META])];
      const { item } = failedItem();
      const out = await processor.apply(item, from());
      expect(await get(S)).to.deep.equal(signed[S]);
      expect(await get(`${S}:stream`)).to.deep.equal(signed[`${S}:stream`]);
      expect(out.action).to.equal("dropped");
      expect(out.retry).to.equal(true);
      expect(executions).to.have.length(0);
    });

    it("takes a contract's data document for new only when it is not held here", async () => {
      const revs = { $i: REVS.$i, $o: { "pay:data": "0-context:0-none" } };
      const make = () => {
        const { item, umid } = failedItem();
        return { ...item, $revs: revs, nodes: votes(umid, revs, 1, 2) };
      };
      execute = async () => result({ vote: false, committed: false });
      expect((await processor.apply(make(), from())).action).to.equal("recorded");
      expect(executions).to.have.length(1);

      const held = { _id: "pay:data", _rev: "2-ddd", data: { runs: 2 } };
      await store.data.bulkDocs([clone(held)], { new_edits: false });
      const out = await processor.apply(make(), from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain("pay:data");
      expect(executions).to.have.length(1);
      expect(await get("pay:data")).to.deep.equal(held);
    });

    it("writes nothing for a supernode-dependent pass", async () => {
      const { item } = failedItem();
      execute = async () => result({ supernodeDependent: true });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("recorded");
      expect(out.divergence).to.equal(undefined);
      expect(await listDivergences(store as any)).to.deep.equal([]);
    });

    it("writes nothing when it also fails locally", async () => {
      const { item } = failedItem();
      execute = async () => result({ vote: false, committed: false, error: "no" });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("recorded");
      expect(out.divergence).to.equal(undefined);
    });

    it("does not trust a failed item whose yes votes reach consensus when another upstream shows it committed", async () => {
      const { item, umid } = failedItem(3, 0);
      const other = new FakeUpstream("sn2");
      other.umids.set(umid, umidDocFor(umid));
      supernodes.push(other);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain("shows it committed");
      expect(out.retry).to.equal(undefined);
      expect(executions).to.have.length(0);
      expect(supernodes[0].calls.umid).to.equal(undefined);
    });

    it("asks another upstream when yes votes reach consensus only with those that do not verify", async () => {
      for (const unverified of [{ vote: true, sig: "AAAA" }, { vote: true }]) {
        const { item, umid } = failedItem(2, 0);
        item.nodes[nodes[2].ref] = unverified;
        const other = new FakeUpstream("sn2");
        other.umids.set(umid, umidDocFor(umid));
        supernodes = [supernodes[0], other];
        const out = await processor.apply(item, from());
        expect(out.action).to.equal("dropped");
        expect(out.reasons.join()).to.contain("shows it committed");
        expect(executions).to.have.length(0);
      }
    });

    it("judges a self-contradicting failed item normally when another upstream has no commit", async () => {
      const { item } = failedItem(3, 0);
      supernodes.push(new FakeUpstream("sn2"));
      execute = async () => result({ vote: false, committed: false });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("recorded");
      expect(executions).to.have.length(1);
    });

    it("drops a self-contradicting failed item no other upstream can check", async () => {
      const { item } = failedItem(3, 0);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(executions).to.have.length(0);
    });
  });

  describe("an item that is already here", () => {
    it("settles an item whose :umid doc is stored, without executing", async () => {
      const { item } = committedItem(2);
      await store.data.bulkDocs([clone(item.umidDoc)], { new_edits: false });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("settled");
      expect(out.vote).to.equal("yes");
      expect(out.reasons).to.deep.equal(["already applied"]);
      expect(executions).to.have.length(0);
      expect((await get(S))._rev).to.equal("1-aaa");
    });

    it("saves the received :umid doc and settles when every output is already at its attested revision", async () => {
      const { item, signed, umid } = committedItem(2);
      for (const doc of Object.values(signed)) await store.data.bulkDocs([clone(doc)], { new_edits: true, force_rev: doc._rev });
      const out = await processor.apply(item, from());
      expect(out.action, out.reasons.join()).to.equal("settled");
      expect(out.vote).to.equal("yes");
      expect(out.reasons.join()).to.contain("already at the attested revisions");
      expect(executions).to.have.length(0);
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
    });

    it("does not take outputs at the attested revision but with other content for already applied", async () => {
      const { item, signed, umid } = committedItem(2);
      // Same revision, different content: the sha256 in revsOut is what matches
      for (const doc of [{ ...clone(signed[S]), balance: 999 }, clone(signed[`${S}:stream`])]) {
        await store.data.bulkDocs([doc], { new_edits: true, force_rev: doc._rev });
      }
      supernodes = [new FakeUpstream("sn1", [BEFORE_STATE, BEFORE_META])];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action, out.reasons.join()).to.equal("saved");
      expect(executions).to.have.length(1);
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("drops an item whose :umid doc is not the one the attestation hashes", async () => {
      const { item } = committedItem(2);
      item.umidDoc.events = [{ name: "stolen", data: {}, phase: "commit", contract: "pay" }];
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.vote).to.equal("no");
      expect(executions).to.have.length(0);
      expect(await get(`${item.umid}:umid`)).to.equal(undefined);
    });

    it("answers a failure it did not expect as a retryable drop instead of throwing", async () => {
      const { item } = committedItem(2);
      const sources = () => ({ peers: [] as any[], supernodes: supernodes as any[] });
      const broken = new Processor({
        store: store as any,
        sources,
        lookup: { ensure: async () => { throw new Error("lookup exploded"); }, refreshToTip: async () => ({ absent: [] }) } as any,
        events: { emit: async () => {} },
        context: () => ctx,
        contracts: null,
        execute: async () => result(),
      });
      item.$revs = { $i: { other: "1-a:1-b" }, $o: {} };
      item.nodes = votes(item.umid, item.$revs, 3);
      item.umidDoc = umidDocFor(item.umid, item.$revs);
      item.attestation = attest(nodes[0], item);
      const out = await broken.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.retry).to.equal(true);
      expect(out.reasons.join()).to.contain("apply failed: lookup exploded");
    });
  });

  describe("committed, the received :umid doc against the local execution", () => {
    const localUmidDoc = (item: any, events: any[]) => ({ ...clone(item.umidDoc), events });

    it("saves the received doc, not the local one, and records a divergence when the events differ", async () => {
      const { item, umid } = committedItem(2);
      execute = async () =>
        result({ documents: localDocs(umid, 2), umidDoc: localUmidDoc(item, [{ name: "other", data: {}, phase: "commit", contract: "pay" }]) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(out.vote).to.equal("yes");
      expect(out.reasons.join()).to.contain("differ from the received doc");
      expect(out.divergence!.kind).to.equal("umid-doc-mismatch");
      expect(await get(`${umid}:umid`)).to.deep.equal(item.umidDoc);
      expect((await listDivergences(store as any)).map((r) => r.kind)).to.deep.equal(["umid-doc-mismatch"]);
    });

    it("ignores the emitting node's clock in an event id when comparing", async () => {
      const { item, umid } = committedItem(2);
      item.umidDoc.events = [{ _id: "ev-1", name: "paid", data: { to: "bob" }, phase: "commit", contract: "pay" }];
      item.attestation = attest(nodes[0], item);
      const local = localUmidDoc(item, [{ _id: "ev-2", name: "paid", data: { to: "bob" }, phase: "commit", contract: "pay" }]);
      execute = async () => result({ documents: localDocs(umid, 2), umidDoc: local });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(out.divergence).to.equal(undefined);
    });

    it("does not call a difference a divergence when the execution was supernode-dependent", async () => {
      const { item, umid } = committedItem(2);
      execute = async () =>
        result({
          documents: localDocs(umid, 2),
          supernodeDependent: true,
          umidDoc: localUmidDoc(item, []),
        });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(out.divergence).to.equal(undefined);
    });
  });

  describe("committed, what is written besides the outputs", () => {
    it("keeps the execution's volatile on this node only", async () => {
      const { item, umid } = committedItem(2);
      execute = async () => result({ documents: localDocs(umid, 2), volatile: { [`${S}:volatile`]: { _id: `${S}:volatile`, secret: 1 } } });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect((await get(`${S}:volatile`)).secret).to.equal(1);
    });

    it("keeps a stream that is no contract from the contract builder, and builds for the entry before executing", async () => {
      const { item, signed, umid } = committedItem(2);
      const ensured: any[] = [];
      const written: any[] = [];
      const sources = () => ({ peers: [] as any[], supernodes: supernodes as any[] });
      const withContracts = new Processor({
        store: store as any,
        sources,
        lookup: new SourceLookup({ store: store as any, sources }),
        events: { emit: async () => {} },
        context: () => ctx,
        contracts: {
          ensureFor: async (entry: any) => void ensured.push(entry.$umid),
          onWritten: async (docs: any[]) => void written.push(docs.map((d) => d._id)),
        } as any,
        execute: async () => result({ documents: localDocs(umid, 2) }),
      });
      const out = await withContracts.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(ensured).to.deep.equal([umid]);
      expect(written).to.deep.equal([[]]);
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("emits an event whose data is not an object as {data}, and skips one with no name", async () => {
      const { item, umid } = committedItem(2);
      item.umidDoc.events = [
        { name: "scalar", data: 5, contract: "pay" },
        { name: "list", data: [1, 2] },
        { data: { x: 1 } },
        null,
        { name: "plain", data: { y: 2 }, contract: "other" },
      ];
      item.attestation = attest(nodes[0], item);
      execute = async () => result({ documents: localDocs(umid, 2) });
      await processor.apply(item, from());
      expect(events.map((e) => [e.type, e.contract, e.payload])).to.deep.equal([
        ["scalar", "pay", { data: 5 }],
        ["list", "pay", { data: [1, 2] }],
        ["plain", "other", { y: 2 }],
        ["tx.committed", "pay", undefined],
      ]);
    });

    it("still applies the item when the event sink fails", async () => {
      const { item, signed, umid } = committedItem(2);
      const sources = () => ({ peers: [] as any[], supernodes: supernodes as any[] });
      const noisy = new Processor({
        store: store as any,
        sources,
        lookup: new SourceLookup({ store: store as any, sources }),
        events: { emit: async () => { throw new Error("event store full"); } },
        context: () => ctx,
        contracts: null,
        execute: async () => result({ documents: localDocs(umid, 2) }),
      });
      const out = await noisy.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(await get(S)).to.deep.equal(signed[S]);
    });
  });

  describe("committed, adopt mode failures", () => {
    const dependent = (umid: string, extra: any = {}) => async () =>
      result({ documents: { ...localDocs(umid, 2), ...extra }, supernodeDependent: true, dependence: ["isSupernode"] });

    it("drops, retryably, and puts the local result back when no source has the attested outputs", async () => {
      const { item, umid } = committedItem(5, { quorum: true });
      peers = [];
      supernodes = [new FakeUpstream("sn1")];
      execute = dependent(umid);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.retry).to.equal(true);
      expect(out.reasons.join()).to.contain("attested outputs not available");
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
      expect(await get(`${S}:stream`)).to.deep.equal(BEFORE_META);
      expect(await get(`${umid}:umid`)).to.equal(undefined);
    });

    it("does not take attested outputs from a source that serves other content", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      peers = [new FakeUpstream("p1", [{ ...signed[S], balance: 1000 }, signed[`${S}:stream`]])];
      supernodes = [new FakeUpstream("sn1")];
      execute = dependent(umid);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain(S);
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
    });

    it("carries on past an upstream that is down, for attestations and for outputs", async () => {
      const { item, signed, umid } = committedItem(5);
      const down1 = new FakeUpstream("down-sn");
      down1.down = true;
      const sn2 = new FakeUpstream("sn2");
      sn2.attestations.set(umid, attest(nodes[1], item));
      const sn3 = new FakeUpstream("sn3");
      sn3.attestations.set(umid, attest(nodes[2], item));
      supernodes = [down1, sn2, sn3];
      const downPeer = new FakeUpstream("down-peer");
      downPeer.down = true;
      peers = [downPeer, new FakeUpstream("p1", Object.values(signed))];
      execute = dependent(umid);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("adopted");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("puts back a local write that nothing attests", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      peers = [new FakeUpstream("p1", Object.values(signed))];
      execute = dependent(umid, { stray: { _id: "stray", v: 1 } });
      const out = await processor.apply(item, from());
      expect(out.action).to.not.equal("dropped");
      expect(await get("stray")).to.equal(undefined);
      expect(await get(S)).to.deep.equal(signed[S]);
    });
  });

  describe("committed, SPI sources", () => {
    it("takes one supernode's copy when revsOut is quorum-signed and no peer has it", async () => {
      const { item, signed, umid } = committedItem(5, { quorum: true });
      peers = [];
      supernodes = [new FakeUpstream("sn1"), new FakeUpstream("sn2", Object.values(signed)), new FakeUpstream("sn3")];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("does not take one supernode's copy against the others when revsOut is not quorum-signed", async () => {
      const { item, signed, umid } = committedItem(5);
      peers = [];
      supernodes = [new FakeUpstream("sn1"), new FakeUpstream("sn2", Object.values(signed)), new FakeUpstream("sn3")];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.vote).to.equal("no");
      expect(out.reasons.join()).to.contain("SPI could not repair");
      expect(out.divergence!.kind).to.equal("output-mismatch");
      expect(await get(S)).to.deep.equal(BEFORE_STATE);
    });

    it("takes the supernodes' majority when the network has moved past the attested revision", async () => {
      const { item, umid } = committedItem(5);
      peers = [];
      const newer = [
        { ...clone(BEFORE_STATE), _rev: "3-aaaaaaaaaaaa", balance: 8 },
        { ...clone(BEFORE_META), _rev: "3-bbbbbbbbbbbb", umid: "later" },
      ];
      supernodes = [new FakeUpstream("sn1", newer), new FakeUpstream("sn2", newer), new FakeUpstream("sn3")];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("repaired");
      expect((await get(S))._rev).to.equal("3-aaaaaaaaaaaa");
      expect((await get(`${S}:stream`))._rev).to.equal("3-bbbbbbbbbbbb");
    });

    it("will not move to a majority revision that is older than the attested one", async () => {
      const { item, umid } = committedItem(5);
      peers = [];
      const older = [{ ...clone(BEFORE_STATE), _rev: "1-aaa" }, { ...clone(BEFORE_META), _rev: "1-mmm" }];
      supernodes = [new FakeUpstream("sn1", older), new FakeUpstream("sn2", older), new FakeUpstream("sn3", older)];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect((await get(S))._rev).to.equal("1-aaa");
    });
  });

  describe("failed items, edge cases", () => {
    it("drops a failed item that carries no transaction", async () => {
      const { item } = failedItem();
      delete item.tx;
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons).to.deep.equal(["failed item carries no transaction"]);
      expect(executions).to.have.length(0);
      item.tx = { $umid: "x" };
      expect((await processor.apply(item, from())).reasons).to.deep.equal(["failed item carries no transaction"]);
    });

    it("asks the next upstream when the one it asked about a self-contradicting item is down", async () => {
      const { item, umid } = failedItem(3, 0);
      const down = new FakeUpstream("sn2");
      down.down = true;
      const other = new FakeUpstream("sn3");
      other.umids.set(umid, umidDocFor(umid));
      supernodes.push(down, other);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain("sn3 shows it committed");
    });

    it("drops, retryably, a failed item whose inputs cannot be had", async () => {
      const { item } = failedItem();
      item.$revs = { $i: { unknown: "4-x:4-y" }, $o: {} };
      item.nodes = votes(item.umid, item.$revs, 1, 2);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.retry).to.equal(true);
      expect(out.reasons.join()).to.contain("unknown");
      expect(executions).to.have.length(0);
    });

    it("retries a local execution error once, and then judges the result", async () => {
      const { item } = failedItem();
      let n = 0;
      execute = async () => {
        if (n++ === 0) throw new Error("boom");
        return result({ vote: false, committed: false });
      };
      const out = await processor.apply(item, from());
      expect(executions).to.have.length(2);
      expect(out.action).to.equal("recorded");
      expect(out.vote).to.equal("no");
      expect(out.divergence).to.equal(undefined);
    });

    it("records an execution-error divergence when it fails twice, and still emits tx.failed", async () => {
      const { item } = failedItem();
      execute = async () => {
        throw new Error("boom");
      };
      const out = await processor.apply(item, from());
      expect(executions).to.have.length(2);
      expect(out.action).to.equal("recorded");
      expect(out.vote).to.equal("no");
      expect(out.reasons.join()).to.contain("boom");
      expect(out.divergence!.kind).to.equal("execution-error");
      expect(events.map((e) => e.type)).to.deep.equal(["tx.failed", "divergence"]);
    });
  });

  describe("is this stream state the one the network agreed (contract source check)", () => {
    const attested = (p: Processor, state: any, meta: any) => (p as any).streamAttested(state, meta);

    /** Three supernodes that serve the :umid doc and each sign the attestation */
    const network = (item: any) => {
      supernodes = nodes.slice(0, 3).map((n, i) => {
        const sn = new FakeUpstream(`sn${i + 1}`);
        sn.umids.set(item.umid, item.umidDoc);
        sn.attestations.set(item.umid, attest(n, item));
        return sn;
      });
    };

    it("accepts a state and meta that a quorum signed, by their hashes", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      expect(await attested(processor, signed[S], signed[`${S}:stream`])).to.equal(true);
    });

    it("refuses a state whose content is not the attested one", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      expect(await attested(processor, { ...signed[S], balance: 1000 }, signed[`${S}:stream`])).to.equal(false);
    });

    it("refuses a meta whose content is not the attested one", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      expect(await attested(processor, signed[S], { ...signed[`${S}:stream`], name: "other" })).to.equal(false);
    });

    it("refuses when fewer than a quorum attested, however many serve the :umid doc", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      supernodes[1].attestations.clear();
      supernodes[2].attestations.clear();
      expect(await attested(processor, signed[S], signed[`${S}:stream`])).to.equal(false);
    });

    it("refuses when no upstream can serve the :umid doc", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      for (const sn of supernodes) sn.umids.clear();
      expect(await attested(processor, signed[S], signed[`${S}:stream`])).to.equal(false);
    });

    it("refuses a :umid doc that is not the one the attestations hash", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      for (const sn of supernodes) sn.umids.set(item.umid, { ...item.umidDoc, events: [] });
      expect(await attested(processor, signed[S], signed[`${S}:stream`])).to.equal(false);
    });

    it("counts a supernode that is down as no attestation", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      supernodes[0].down = true;
      supernodes[1].down = true;
      // One of four is below 60%, and the ones that are down could still attest it
      expect(await attested(processor, signed[S], signed[`${S}:stream`])).to.equal(undefined);
    });

    it("refuses a meta with no umid, a state with no id, and any state before bootstrap", async () => {
      const { item, signed } = committedItem(5);
      network(item);
      const { umid: _drop, ...noUmid } = signed[`${S}:stream`];
      expect(await attested(processor, signed[S], noUmid)).to.equal(false);
      expect(await attested(processor, undefined, signed[`${S}:stream`])).to.equal(false);
      const early = new Processor({
        store: store as any,
        sources: () => ({ peers: [], supernodes: supernodes as any[] }),
        lookup: {} as any,
        events: { emit: async () => {} },
        context: () => undefined,
        contracts: null,
      });
      expect(await attested(early, signed[S], signed[`${S}:stream`])).to.equal(false);
    });
  });

  describe("inputs", () => {
    it("fetches a stream that is behind at exactly the item's $revs before executing", async () => {
      const { item, signed, umid } = committedItem(2);
      // The local copy is one transaction behind
      await store.data.bulkDocs([{ ...BEFORE_STATE, _rev: "2-bbb" }], { new_edits: true, force_rev: "0-old" });
      const behind = await get(S);
      expect(behind._rev).to.equal("0-old");
      // No signed hash covers an input, so only a supernode is believed
      supernodes = [new FakeUpstream("sn1", [BEFORE_STATE, BEFORE_META])];
      execute = async () => result({ documents: localDocs(umid, 2) });
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("saved");
      expect(await get(S)).to.deep.equal(signed[S]);
    });

    it("settles an item whose outputs are already past it, instead of dropping it", async () => {
      const { item, signed } = committedItem(2);
      // Learned late: the stream is held at a later revision than the item made, and no
      // upstream can serve the older revision the item needs as its input
      for (const id of Object.keys(signed)) {
        await store.data.bulkDocs([{ ...signed[id] }], { new_edits: true, force_rev: "99-newer" });
      }
      peers = [];
      supernodes = [new FakeUpstream("sn1")];
      const out = await processor.apply(item, from());
      expect(out.action, out.reasons.join()).to.equal("settled");
      expect(out.vote).to.equal("no");
      expect(out.reasons.join()).to.contain("superseded");
      expect(executions).to.have.length(0);
    });

    describe("outputs held when the inputs cannot be had", () => {
      const META = `${S}:stream`;
      /** Hold a document at exactly `rev` (its own _rev is replaced) */
      const hold = async (doc: any, rev: string) => {
        await store.data.bulkDocs([clone(doc)], { new_edits: true, force_rev: rev });
      };
      const noUpstream = () => {
        peers = [];
        supernodes = [new FakeUpstream("sn1")];
      };

      it("settles as superseded when one output is exactly the attested document and another is later", async () => {
        const { item, signed } = committedItem(2);
        await hold(signed[META], signed[META]._rev);
        await hold(signed[S], "99-newer");
        noUpstream();
        const out = await processor.apply(item, from());
        expect(out.action, out.reasons.join()).to.equal("settled");
        expect(out.vote).to.equal("no");
        expect(out.reasons.join()).to.contain("superseded");
        expect(out.divergence).to.equal(undefined);
        expect(await listDivergences(store as any)).to.have.length(0);
      });

      it("records a divergence, not progress, when an output has the attested revision but other content", async () => {
        const { item, signed } = committedItem(2);
        // Same _rev as attested, different body: what an md5 collision would look like
        await hold({ ...signed[META], umid: "someone-else" }, signed[META]._rev);
        await hold(signed[S], "99-newer");
        expect(await get(META)).to.have.property("_rev", signed[META]._rev);
        noUpstream();
        const out = await processor.apply(item, from());
        expect(out.action).to.equal("settled");
        expect(out.vote).to.equal("no");
        expect(out.retry).to.not.equal(true);
        expect(out.reasons.join()).to.not.contain("superseded");
        expect(out.reasons.join()).to.contain(META);
        expect(out.reasons.join()).to.contain("content hash");
        expect(out.divergence!.kind).to.equal("output-hash-mismatch");
        const records = await listDivergences(store as any);
        expect(records.map((r) => r.kind)).to.deep.equal(["output-hash-mismatch"]);
        expect(records[0].umid).to.equal(item.umid);
        expect(events.some((e) => e.type === "divergence")).to.equal(true);
        expect(executions).to.have.length(0);
      });

      it("names only the output whose hash differs when several are held", async () => {
        const { item, signed } = committedItem(2);
        await hold(signed[S], signed[S]._rev);
        await hold({ ...signed[META], umid: "someone-else" }, signed[META]._rev);
        noUpstream();
        const out = await processor.apply(item, from());
        expect(out.divergence!.kind).to.equal("output-hash-mismatch");
        expect(out.reasons.join()).to.contain(META);
        expect(out.reasons.join()).to.not.contain(`${S} `);
        expect(out.reasons.join()).to.not.contain("superseded");
      });

      it("treats an output at a later position as superseded without comparing content", async () => {
        const { item, signed } = committedItem(2);
        await hold({ ...signed[S], balance: 12345 }, "99-newer");
        await hold({ ...signed[META], umid: "later" }, "99-newer");
        noUpstream();
        const out = await processor.apply(item, from());
        expect(out.action).to.equal("settled");
        expect(out.vote).to.equal("no");
        expect(out.reasons.join()).to.contain("superseded");
        expect(out.divergence).to.equal(undefined);
      });

      it("leaves a different revision at the same position alone, to be retried", async () => {
        const { item, signed } = committedItem(2);
        await hold(signed[S], signed[S]._rev);
        await hold(signed[META], "2-forked");
        noUpstream();
        const out = await processor.apply(item, from());
        expect(out.action).to.equal("dropped");
        expect(out.retry).to.equal(true);
        expect(out.divergence).to.equal(undefined);
        expect(await listDivergences(store as any)).to.have.length(0);
      });
    });

    it("drops an item whose inputs cannot be had", async () => {
      const { item } = committedItem(2);
      item.$revs = { $i: { [S]: "1-mmm:1-aaa", unknown: "4-x:4-y" }, $o: {} };
      // Re-sign for the changed $revs
      item.nodes = votes(item.umid, item.$revs, 3);
      item.umidDoc = umidDocFor(item.umid, item.$revs);
      item.attestation = attest(nodes[0], item);
      const out = await processor.apply(item, from());
      expect(out.action).to.equal("dropped");
      expect(out.reasons.join()).to.contain("unknown");
      expect(executions).to.have.length(0);
    });
  });
});

describe("Hybrid item orderer", () => {
  let dir: string;
  let store: IEmbeddedStorage;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-orderer-"));
    store = await openEmbeddedStorage(dir);
    await store.data.bulkDocs([{ _id: "a", _rev: "1-a" }], { new_edits: false });
  });
  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const item = (umid: string, revs: any, revsOut: any = {}) =>
    ({ umid, outcome: "committed", $revs: revs, attestation: { revsOut } }) as any;

  /** Applies by moving each $revs stream to the next position */
  const advancing = (log: string[]) => ({
    apply: async (it: any) => {
      log.push(it.umid);
      for (const id of Object.keys(it.$revs.$i)) {
        const at = parseInt(it.$revs.$i[id].split("-")[0], 10);
        await store.data.bulkDocs([{ _id: id, _rev: `${at}-${id}` }], { new_edits: true, force_rev: `${at + 1}-${id}` });
      }
      return { umid: it.umid, action: "saved", vote: "yes", warnings: [], reasons: [] } as any;
    },
  });

  it("holds an out-of-order item until the item before it applies", async () => {
    const log: string[] = [];
    const orderer = new ItemOrderer({ processor: advancing(log), store: store as any, waitMs: 10000 });
    const second = orderer.submit(item("second", { $i: { a: "2-a" }, $o: {} }), {} as any);
    await new Promise((r) => setTimeout(r, 30));
    expect(log).to.deep.equal([]);
    expect(orderer.pending).to.equal(1);
    const first = orderer.submit(item("first", { $i: { a: "1-a" }, $o: {} }), {} as any);
    await Promise.all([first, second]);
    expect(log).to.deep.equal(["first", "second"]);
  });

  it("runs a waiting item after the timeout, so lookup can fetch what it lacks", async () => {
    const log: string[] = [];
    const orderer = new ItemOrderer({ processor: advancing(log), store: store as any, waitMs: 50 });
    const started = Date.now();
    await orderer.submit(item("late", { $i: { a: "5-a" }, $o: {} }), {} as any);
    expect(log).to.deep.equal(["late"]);
    expect(Date.now() - started).to.be.at.least(45);
  });

  it("runs items that share no streams concurrently, and items that share one in turn", async () => {
    let running = 0;
    let max = 0;
    const order: string[] = [];
    const processor = {
      apply: async (it: any) => {
        running++;
        max = Math.max(max, running);
        order.push(`start ${it.umid}`);
        await new Promise((r) => setTimeout(r, 30));
        order.push(`end ${it.umid}`);
        running--;
        return { umid: it.umid, action: "saved", vote: "yes", warnings: [], reasons: [] } as any;
      },
    };
    const orderer = new ItemOrderer({ processor, store: store as any });
    await Promise.all([
      orderer.submit(item("x", { $i: { x: "1-x" }, $o: {} }), {} as any),
      orderer.submit(item("y", { $i: { y: "1-y" }, $o: {} }), {} as any),
    ]);
    expect(max).to.equal(2);

    order.length = 0;
    max = 0;
    await Promise.all([
      orderer.submit(item("p", { $i: { x: "1-x" }, $o: {} }), {} as any),
      orderer.submit(item("q", { $i: {}, $o: {} }, { "x:stream": { rev: "1", sha256: "" } }), {} as any),
    ]);
    expect(max).to.equal(1);
    expect(order).to.deep.equal(["start p", "end p", "start q", "end q"]);
  });

  it("runs other work on an item's streams in turn with the items, without waiting for those before it", async () => {
    const log: string[] = [];
    const slow = async (name: string) => {
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 30));
      log.push(`end ${name}`);
      return { umid: name, action: "saved", vote: "yes", warnings: [], reasons: [] } as any;
    };
    const orderer = new ItemOrderer({ processor: { apply: (it: any) => slow(it.umid) }, store: store as any, waitMs: 10000 });
    await store.data.bulkDocs([{ _id: "z", _rev: "1-a" }], { new_edits: false });
    const first = orderer.submit(item("x", { $i: { x: "1-x" }, $o: {} }), {} as any);
    const work = orderer.exclusive(item("y", { $i: { x: "9-x", z: "9-z" }, $o: {} }), () => slow("y"));
    await Promise.all([first, work]);
    expect(log).to.deep.equal(["start x", "end x", "start y", "end y"]);
    const failed = await orderer.exclusive(item("w", { $i: {}, $o: {} }), async () => { throw new Error("no"); });
    expect(failed).to.deep.include({ action: "dropped", reasons: ["apply failed: no"] });
  });

  it("respects the concurrency cap and gives a duplicate the same outcome", async () => {
    let running = 0;
    let max = 0;
    let calls = 0;
    const processor = {
      apply: async (it: any) => {
        calls++;
        running++;
        max = Math.max(max, running);
        await new Promise((r) => setTimeout(r, 20));
        running--;
        return { umid: it.umid, action: "saved", vote: "yes", warnings: [], reasons: [] } as any;
      },
    };
    const orderer = new ItemOrderer({ processor, store: store as any, concurrency: 2 });
    const all = ["m1", "m2", "m3", "m4"].map((u) => orderer.submit(item(u, { $i: { [u]: "1-x" }, $o: {} }), {} as any));
    const dup = orderer.submit(item("m1", { $i: { m1: "1-x" }, $o: {} }), {} as any);
    expect(dup).to.equal(all[0]);
    await Promise.all(all);
    expect(max).to.equal(2);
    expect(calls).to.equal(4);
    await orderer.idle();
  });
});
