import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "../packages/crypto/src";
import { openEmbeddedStorage } from "../packages/storage/src/embedded";
import { FeedManager } from "../packages/hybrid/src/feed";
import { Rejections, SEEN_MS, WAITING_MAX, listRejected, rejectionLines } from "../packages/hybrid/src/rejections";
import { docHash, verifyContext } from "../packages/hybrid/src/verify";

// What a hybrid does with the transactions its supernode refused: it asks the
// other supernodes, and keeps those a quorum of them committed.

const NETWORK = "setup-stream-id";
const nodes = Array.from({ length: 4 }, (_, i) => {
  const pair = new ActiveCrypto.KeyPair("rsa");
  const pem = pair.generate().pub.pkcs8pem;
  const host = `10.0.0.${i + 1}`;
  return { host, pair, pem, id: `${host}:5260:http`, ref: ActiveCrypto.Hash.getHash(host + 5260 + NETWORK, "sha1") };
});
const setup = {
  _id: NETWORK,
  consensus: { reached: 50 },
  neighbourhood: nodes.map((n) => ({ host: n.host, port: 5260, identity: { type: "rsa", public: n.pem } })),
};

const docFor = (umid: string, stream = "s1") => ({
  _id: `${umid}:umid`,
  _rev: "1-a",
  umid: { $umid: umid, $tx: { $contract: "c" }, $revs: { $i: { [stream]: "1-x" }, $o: {} }, $datetime: "2027-01-01T00:00:00.000Z" },
});
const attest = (n: (typeof nodes)[number], umid: string, doc: any = docFor(umid), outcome: any = "committed") => {
  const revsOut = { s1: { rev: "2-x", sha256: "f".repeat(64) } };
  const umidDocHash = docHash(doc);
  const sig = ActiveCrypto.signDigest(n.pair, ActiveCrypto.commitDigest(umid, outcome, doc.umid.$revs, revsOut, umidDocHash));
  return { node: n.ref, umid, outcome, revsOut, umidDocHash, sig };
};

describe("Rejections", () => {
  let dir: string;
  let store: any;
  let now: number;
  let events: any[];
  let asked: string[];
  /** Which nodes committed it, by umid; "down" does not answer */
  let network: (n: number, umid: string) => any;
  let sources: any[];
  let made: Rejections[];

  const source = (i: number, over: any = {}) => ({
    id: nodes[i].id,
    attest: async (umid: string) => {
      asked.push(`${i} ${umid}`);
      const a = network(i, umid);
      if (a === "down") throw new Error("down");
      return a === true ? attest(nodes[i], umid) : a || undefined;
    },
    umid: async (umid: string) => docFor(umid),
    ...over,
  });
  const make = (over: any = {}) => {
    const r = new Rejections({
      store,
      sources: () => ({ supernodes: sources.slice(0, 1), peers: [], attesters: sources.slice(1) }),
      context: () => verifyContext(setup, NETWORK),
      setup: () => setup,
      events: { emit: async (e) => void events.push(e) },
      now: () => now,
      ...over,
    });
    made.push(r);
    return r;
  };
  let seq = 0;
  const tell = (r: Rejections, list: [string, string][], from: any = sources[0], over: any = {}) =>
    r.heard(from, { cursor: `ab-${(seq += list.length)}`, rejected: list.map(([umid, c]) => ({ umid, time: now, class: c })), ...over });
  /** Tell, wait out the delay and check every one */
  const through = async (r: Rejections, list: [string, string][]) => {
    tell(r, list);
    now += 30_000;
    for (let i = 0; i < list.length; i++) await r.tick();
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-rejections-"));
  });
  let n = 0;
  beforeEach(async () => {
    store = await openEmbeddedStorage(path.join(dir, String(n++)));
    now = Date.parse("2027-01-01T12:00:00.000Z");
    events = [];
    asked = [];
    made = [];
    network = () => true;
    sources = [0, 1, 2, 3].map((i) => source(i));
  });
  afterEach(async () => {
    for (const r of made) await r.stop();
    await store.close();
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("waits before it asks, never asks the sender, and keeps one a quorum of the others committed", async () => {
    const r = make();
    tell(r, [["u1", "contract"]]);
    now += 29_999;
    await r.tick();
    expect(asked).to.deep.equal([]);
    now += 1;
    await r.tick();
    expect(asked).to.deep.equal(["1 u1", "2 u1"]);
    const [record] = await listRejected(store, { umid: "u1" });
    expect(record).to.deep.include({ kind: "rejected-but-committed", supernode: nodes[0].id, class: "contract", at: "2027-01-01T12:00:00.000Z" });
    expect(record.umidDoc).to.deep.equal(docFor("u1"));
    expect(record.attestations.map((a: any) => a.node)).to.deep.equal([nodes[1].ref, nodes[2].ref]);
    expect(events).to.deep.equal([
      { type: "tx.rejected", umid: "u1", payload: { supernode: nodes[0].id, class: "contract", time: now - 30_000 } },
    ]);
    expect(r.summary()[0]).to.deep.include({ notices: 1, checked: 1, waiting: 0, committed: { contract: 1 } });
  });

  it("checks one at a time, the oldest first", async () => {
    const r = make();
    tell(r, [["u1", "contract"], ["u2", "contract"]]);
    now += 30_000;
    await Promise.all([r.tick(), r.tick()]);
    expect(asked.every((a) => a.endsWith("u1"))).to.equal(true);
  });

  it("drops one nobody committed, and keeps its count only", async () => {
    network = () => undefined;
    const r = make();
    await through(r, [["u1", "contract"]]);
    expect(await listRejected(store)).to.deep.equal([]);
    expect(events).to.deep.equal([]);
    expect(r.summary()[0]).to.deep.include({ notices: 1, checked: 1, waiting: 0, committed: {} });
  });

  it("counts an answer only when it is signed, for this transaction and a commit", async () => {
    const answers: { [what: string]: (i: number, umid: string) => any } = {
      unsigned: (i, umid) => ({ ...attest(nodes[i], umid), sig: "" }),
      "signed by another": (i, umid) => ({ ...attest(nodes[i], umid), sig: attest(nodes[0], umid).sig }),
      "another transaction": (i) => attest(nodes[i], "other"),
      "not a commit": (i, umid) => attest(nodes[i], umid, docFor(umid), "failed"),
      "one node for all": (_i, umid) => attest(nodes[1], umid),
      "other documents": (i, umid) => attest(nodes[i], umid, docFor(umid, `s${i}`)),
      "the sender's own": (i, umid) => (i === 1 ? true : i === 2 ? attest(nodes[0], umid) : undefined),
    };
    for (const what of Object.keys(answers)) {
      network = answers[what];
      const r = make();
      await through(r, [["u1", "contract"]]);
      expect(await listRejected(store), what).to.deep.equal([]);
    }
  });

  it("asks again when some committed it and a quorum does not yet agree", async () => {
    network = (i) => i === 1;
    const r = make();
    await through(r, [["u1", "contract"]]);
    expect(r.summary()[0]).to.include({ checked: 0, waiting: 1 });
    network = () => true;
    now += 60_000;
    await r.tick();
    expect(await listRejected(store)).to.have.length(1);
  });

  it("gives that up after some tries", async () => {
    network = (i) => i === 1;
    const r = make();
    tell(r, [["u1", "contract"]]);
    for (let i = 0; i < 5; i++) {
      now += 600_000;
      await r.tick();
    }
    expect(r.summary()[0]).to.deep.include({ checked: 0, undecided: 1, waiting: 0, committed: {} });
  });

  it("keeps one it cannot check, does not ask a silent node for a while, and asks again later", async () => {
    network = () => "down";
    const r = make();
    tell(r, [["u1", "contract"], ["u2", "contract"]]);
    now += 30_000;
    await r.tick();
    const first = asked.length;
    expect(first).to.equal(3);
    await r.tick();
    expect(asked).to.have.length(first);
    expect(r.summary()[0]).to.include({ checked: 0, waiting: 2 });
    network = () => true;
    now += 60_000;
    await r.tick();
    await r.tick();
    expect(await listRejected(store)).to.have.length(2);
  });

  it("settles one without the nodes that are down, when they could not make a quorum", async () => {
    network = (i) => (i === 1 ? "down" : undefined);
    const r = make();
    await through(r, [["u1", "contract"]]);
    expect(r.summary()[0]).to.include({ checked: 1, waiting: 0 });
  });

  it("gives up one that some committed, when the node that is down could not make a quorum", async () => {
    // Three of four have to agree, and one of the three asked has not committed it
    network = (i) => (i === 1 ? true : i === 2 ? "down" : undefined);
    const r = make({ context: () => verifyContext({ ...setup, consensus: { reached: 75 } }, NETWORK) });
    tell(r, [["u1", "contract"]]);
    for (let i = 0; i < 5; i++) {
      now += 3600_000;
      await r.tick();
    }
    expect(r.summary()[0]).to.deep.include({ undecided: 1, waiting: 0, committed: {} });
  });

  it("knows the sender by its key when it follows it over P2P", async () => {
    const r = make();
    tell(r, [["u1", "contract"]], { id: "10.0.0.1:5999:p2p", peerKey: nodes[0].pem });
    now += 30_000;
    await r.tick();
    expect(asked.some((a) => a.startsWith("0 "))).to.equal(false);
    expect(await listRejected(store)).to.have.length(1);
  });

  it("keeps every contract and signature one, and the first and last ten per stream of the others", async function () {
    this.timeout(20_000);
    const r = make();
    const many = (c: string) => Array.from({ length: 25 }, (_, i) => [`${c}${i}`, c] as [string, string]);
    for (const c of ["contract", "signature", "state"]) await through(r, many(c));
    const kept = await listRejected(store);
    const of = (c: string) => kept.filter((k) => k.class === c).map((k) => k.umid);
    expect(of("contract")).to.have.length(25);
    expect(of("signature")).to.have.length(25);
    expect(of("state").sort()).to.deep.equal(
      many("state").map(([u]) => u).filter((_, i) => i < 10 || i >= 15).sort()
    );
    expect(kept.find((k) => k.class === "state")).to.include({ stream: "s1" });
    expect((await store.events.get(`rejections-stream:${nodes[0].id},s1`)).count).to.equal(25);
    expect(r.summary()[0].committed).to.deep.equal({ contract: 25, signature: 25, state: 25 });
  });

  it("carries on after a restart: the counts, the place in the feed and what was still to check", async () => {
    const first = make();
    await through(first, [["u1", "contract"]]);
    tell(first, [["u2", "signature"]], sources[0], { cursor: "ab-77" });
    await first.stop();
    const second = make();
    await second.load();
    expect(second.cursor(nodes[0].id)).to.equal("ab-77");
    expect(second.cursor("another")).to.equal("");
    expect(second.summary()[0]).to.deep.include({ notices: 2, checked: 1, waiting: 1, committed: { contract: 1 } });
    now += 30_000;
    await second.tick();
    expect((await listRejected(store)).map((k) => k.umid)).to.deep.equal(["u1", "u2"]);
  });

  it("stops without waiting for a node that does not answer, and keeps that one to check", async function () {
    this.timeout(5000);
    let answer!: (a: any) => void;
    sources[1].attest = () => new Promise((r) => (answer = r));
    const first = make();
    tell(first, [["u1", "contract"]]);
    now += 30_000;
    const check = first.tick();
    await first.stop();
    const second = make();
    await second.load();
    expect(second.summary()[0]).to.include({ checked: 0, waiting: 1 });
    answer(undefined);
    await check;
    expect(await listRejected(store)).to.deep.equal([]);
  });

  for (const c of ["contract", "state"]) {
    it(`keeps one record and one count of a ${c} one, whatever time it is told with, also after a restart`, async () => {
      let r = make();
      await through(r, [["u1", c]]);
      const lookups = asked.length;
      const again = async (time: number) => {
        r.heard(sources[0], { cursor: "cd-1", rejected: [{ umid: "u1", time, class: c }] });
        now += 30_000;
        await r.tick();
      };
      await again(now - 5000);
      await r.stop();
      r = make();
      await r.load();
      await again(now - 7000);
      // Also when it is long forgotten in memory
      now += 7_200_000;
      await again(now - 9000);
      expect(asked).to.have.length(lookups);
      expect(await listRejected(store)).to.have.length(1);
      expect(events).to.have.length(1);
      expect(r.summary()[0]).to.deep.include({ notices: 1, checked: 1, waiting: 0, committed: { [c]: 1 } });
      if (c === "state") expect((await store.events.get(`rejections-stream:${nodes[0].id},s1`)).count).to.equal(1);
    });
  }

  it("does not count one again whose record has made room for later ones", async function () {
    this.timeout(20_000);
    const r = make();
    await through(r, Array.from({ length: 25 }, (_, i) => [`u${i}`, "state"] as [string, string]));
    now += 7_200_000;
    await through(r, [["u12", "state"]]);
    expect((await store.events.get(`rejections-stream:${nodes[0].id},s1`)).count).to.equal(25);
    expect(r.summary()[0].committed).to.deep.equal({ state: 25 });
    expect((await listRejected(store)).some((k) => k.umid === "u12")).to.equal(false);
  });

  it("writes a record and its count together, and checks it again when that was not written", async () => {
    const r = make();
    const bulkDocs = store.events.bulkDocs;
    store.events.bulkDocs = async () => ({ ok: false });
    await through(r, [["u1", "state"]]);
    store.events.bulkDocs = bulkDocs;
    expect(r.summary()[0]).to.deep.include({ checked: 0, waiting: 1, committed: {} });
    expect(await listRejected(store)).to.deep.equal([]);
    now += 600_000;
    await r.tick();
    expect(await listRejected(store)).to.have.length(1);
    // Nothing else is saved: a start after a break here has the count as well
    const next = make();
    await next.load();
    expect(next.summary()[0]).to.deep.include({ notices: 1, checked: 1, waiting: 0, committed: { state: 1 } });
  });

  it("removes a record that made room also when it stopped before that", async function () {
    this.timeout(20_000);
    const r = make();
    const many = Array.from({ length: 21 }, (_, i) => [`u${i}`, "state"] as [string, string]);
    await through(r, many.slice(0, 20));
    const { level } = store.events;
    const del = level.del;
    level.del = async () => { throw new Error("stopped"); };
    await through(r, many.slice(20));
    level.del = del;
    expect(await listRejected(store)).to.have.length(21);
    const next = make();
    await next.load();
    await next.tick();
    const kept = (await listRejected(store)).map((k) => k.umid);
    expect(kept).to.have.length(20).and.not.include("u10");
  });

  it("forgets after a time that one was counted, except for contract and signature", async () => {
    const r = make();
    await through(r, [["u1", "state"], ["u2", "contract"]]);
    const seen = async () => (await store.events.allDocs({ startkey: "rejections-seen:", endkey: "rejections-seen:x" })).rows.length;
    const due = async () => (await store.events.allDocs({ startkey: "rejections-expire:", endkey: "rejections-expire:x" })).rows.length;
    now += SEEN_MS - 60_000;
    await r.tick();
    expect([await seen(), await due()]).to.deep.equal([2, 1]);
    now += 3_600_000;
    await r.tick();
    expect([await seen(), await due()]).to.deep.equal([1, 0]);
    expect(await listRejected(store)).to.have.length(2);
    // One whose record is still here is known by it
    await through(r, [["u1", "state"]]);
    expect(r.summary()[0]).to.deep.include({ notices: 2, committed: { state: 1, contract: 1 } });
    expect(await listRejected(store)).to.have.length(2);
  });

  it("does not give up the one being checked for a newer one", async () => {
    let answer!: (a: any) => void;
    sources[1].attest = () => new Promise((r) => (answer = r));
    const r = make();
    tell(r, [["u1", "contract"]]);
    now += 30_000;
    const check = r.tick();
    for (let i = 0; !answer && i < 100; i++) await new Promise((done) => setTimeout(done, 5));
    for (let i = 0; i < 4; i++) tell(r, Array.from({ length: 500 }, (_, j) => [`v${i}x${j}`, "network"] as [string, string]));
    expect(r.summary()[0]).to.include({ waiting: WAITING_MAX, unchecked: 1 });
    answer(attest(nodes[1], "u1"));
    await check;
    expect(r.summary()[0]).to.deep.include({ notices: 2001, checked: 1, unchecked: 1, waiting: WAITING_MAX - 1, committed: { contract: 1 } });
  });

  describe("a supernode followed at another address than its setup entry's", () => {
    let alias: any;
    beforeEach(() => {
      alias = { ...sources[0], id: "supernode.example.com:5260:http" };
    });
    // As the node has it: every node of the setup is added beside the one followed
    const following = () => make({ sources: () => ({ supernodes: [alias], peers: [], attesters: sources }) });
    const check = async (r: Rejections) => {
      now += 30_000;
      await r.tick();
      return listRejected(store);
    };

    it("needs the quorum to hold without any one node, as one may be its own", async () => {
      network = (i) => i < 2;
      const r = following();
      tell(r, [["u1", "contract"]], alias);
      expect(await check(r)).to.deep.equal([]);
      expect(r.summary()[0]).to.include({ waiting: 1, undecided: 0 });
      network = (i) => i < 3;
      now += 600_000;
      const [kept] = await check(r);
      expect(kept.attestedBy).to.have.length(3);
    });

    it("counts it as without agreement when that does not come", async () => {
      network = (i) => i < 2;
      const r = following();
      tell(r, [["u1", "contract"]], alias);
      for (let i = 0; i < 5; i++) {
        now += 600_000;
        await r.tick();
      }
      expect(await listRejected(store)).to.deep.equal([]);
      expect(r.summary()[0]).to.include({ waiting: 0, checked: 0, undecided: 1 });
    });

    it("a build another node signed does not say who the sender is", async () => {
      network = (i) => i < 2;
      const level = 52800;
      const build = { level, time: now, sig: ActiveCrypto.signDigest(nodes[2].pair, ActiveCrypto.buildDigest(NETWORK, level, now)) };
      const r = following();
      const passesOn = {
        ...alias,
        feed: async (_c: string, _i: any, signal: AbortSignal, onBeat: any, rejected: any) => {
          onBeat("", now, undefined, build);
          rejected.heard({ cursor: "ab-1", rejected: [{ umid: "u1", time: now, class: "contract" }] });
          await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        },
      };
      const manager = new FeedManager({
        upstreams: [passesOn],
        state: { version: "1", ready: true, cursor: "", headConfirmedAt: 0, upstreams: [] },
        apply: async () => { throw new Error("no items"); },
        saveCursor: async () => undefined,
        rejections: r,
      });
      manager.start("");
      for (let i = 0; !r.summary().length && i < 200; i++) await new Promise((done) => setTimeout(done, 5));
      await manager.stop();
      expect(await check(r)).to.deep.equal([]);
      // Nobody is left out for it: the node that signed counts as any other
      network = (i) => i < 3;
      now += 600_000;
      const [kept] = await check(r);
      expect(kept.attestedBy).to.include(nodes[2].ref);
    });

    it("is said once in the log, and in status with what to change", () => {
      const said: string[] = [];
      const warn = ActiveLogger.warn;
      (ActiveLogger as any).warn = (text: string) => said.push(text);
      const r = following();
      try {
        tell(r, [["u1", "contract"]], alias);
        tell(r, [["u2", "contract"]], alias);
        tell(r, [["u3", "contract"]], sources[1]);
      } finally {
        ActiveLogger.warn = warn;
      }
      expect(said).to.have.length(1);
      expect(said[0]).to.include(alias.id).and.include("use its address in the network's setup, or P2P");
      expect(r.summary().map((s) => s.known)).to.deep.equal([false, true]);
      const lines = rejectionLines(r.summary());
      expect(lines).to.have.length(3);
      expect(lines[1]).to.include("use its address in the network's setup, or P2P");
    });
  });

  it("asks once about one nobody committed, however often it is told again, also after a restart", async () => {
    network = () => undefined;
    let r = make();
    await through(r, [["u1", "contract"]]);
    const lookups = asked.length;
    for (let i = 0; i < 5; i++) {
      await r.stop();
      r = make();
      await r.load();
      r.heard(sources[0], { cursor: `e${i}-1`, rejected: [{ umid: "u1", time: now - i, class: "contract" }] });
      now += 30_000;
      await r.tick();
    }
    expect(asked).to.have.length(lookups);
    expect(r.summary()[0]).to.include({ notices: 1, checked: 1, waiting: 0 });
    // Later it can have been sent again and committed
    now += 3_600_000;
    network = () => true;
    await through(r, [["u1", "contract"]]);
    expect(await listRejected(store)).to.have.length(1);
  });

  it("uses a notice's time only when it is near the clock here", async () => {
    const r = make();
    const told = now;
    const times: [string, any, number][] = [
      ["old", told - 86_400_000, told - 86_400_000], ["older", told - 86_400_001, told],
      ["ahead", told + 300_000, told + 300_000], ["further", told + 300_001, told], ["text", "x", told], ["none", undefined, told],
    ];
    r.heard(sources[0], { cursor: "ab-9", rejected: times.map(([umid, time]) => ({ umid, time, class: "contract" })) });
    now += 30_000;
    for (let i = 0; i < times.length; i++) await r.tick();
    const at = Object.fromEntries((await listRejected(store)).map((k) => [k.umid, Date.parse(k.at)]));
    expect(at).to.deep.equal(Object.fromEntries(times.map(([umid, , expected]) => [umid, expected])));
  });

  it("holds so many to check and no more, the oldest given up", () => {
    const r = make();
    for (let i = 0; i < 5; i++) tell(r, Array.from({ length: 500 }, (_, j) => [`u${i}x${j}`, "network"] as [string, string]));
    expect(r.summary()[0]).to.include({ notices: 2500, waiting: WAITING_MAX, unchecked: 2500 - WAITING_MAX });
  });

  it("takes any event without an error", () => {
    const r = make();
    for (const e of [undefined, null, 1, "x", {}, { rejected: {} }, { cursor: 5, rejected: [null, 1, {}, { umid: "a:b" }, { umid: "x".repeat(200) }] }]) {
      r.heard(sources[0], e);
    }
    expect(r.summary()).to.deep.equal([]);
    r.heard(sources[0], { cursor: "not a place", rejected: [{ umid: "u1", time: "x", class: "__proto__" }, { umid: "u1", class: "state" }] });
    expect(r.summary()[0]).to.include({ notices: 1 });
    expect(r.cursor(nodes[0].id)).to.equal("");
  });

  it("shows a supernode as behind while state ones keep coming, and no longer once they stop", async () => {
    const said: string[] = [];
    const real = { warn: ActiveLogger.warn, info: ActiveLogger.info };
    (ActiveLogger as any).warn = (...a: any[]) => said.push(`warn ${a[0]}`);
    (ActiveLogger as any).info = (...a: any[]) => said.push(`info ${a[0]}`);
    try {
      const r = make();
      await through(r, [["u1", "state"], ["u2", "state"]]);
      expect(r.summary()[0].behind).to.equal(false);
      await through(r, [["u3", "state"]]);
      expect(r.summary()[0].behind).to.equal(true);
      now += 600_000;
      await r.tick();
      expect(r.summary()[0].behind).to.equal(false);
      expect(said.filter((s) => s.includes("behind")).map((s) => s.split(" ")[0])).to.deep.equal(["warn", "info"]);
    } finally {
      Object.assign(ActiveLogger, real);
    }
  });

  it("lists by time and by transaction, and writes the counts as text", async () => {
    const r = make();
    await through(r, [["u1", "contract"], ["u2", "state"]]);
    const all = await listRejected(store);
    expect(all.every((k) => !("umidDoc" in k) && k.attestedBy.length === 2)).to.equal(true);
    expect(await listRejected(store, { since: now })).to.deep.equal([]);
    expect(rejectionLines(r.summary())).to.deep.equal([
      `${nodes[0].id}: refused 2 (2 an hour), checked 2; rejected but committed: contract 1 (look at these); state 1`,
    ]);
    expect(rejectionLines([{ ...r.summary()[0], committed: {}, unchecked: 3, undecided: 2, behind: true }])[0]).to.match(/ \(behind\): .*, no agreement 2, not checked 3; rejected but committed: none$/);
  });
});
