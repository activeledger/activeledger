import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { openEmbeddedStorage } from "../packages/storage/src/embedded";
import { ADOPTED_WAITING_MAX, Adopted, UNRESOLVED_MAX, adoptedLines } from "../packages/hybrid/src/adopted";
import { docHash, verifyContext } from "../packages/hybrid/src/verify";

// What a hybrid does with the transactions its supernode took from other
// nodes: it asks the other supernodes, and applies those a quorum attests.

const NETWORK = "setup-stream-id";
const nodes = Array.from({ length: 4 }, (_, i) => {
  const pair = new ActiveCrypto.KeyPair("rsa");
  const pem = pair.generate().pub.pkcs8pem;
  const host = `10.0.0.${i + 1}`;
  return { host, pair, pem, id: `${host}:5260:http`, ref: ActiveCrypto.Hash.getHash(host + 5260 + NETWORK, "sha1") };
});
// 50% of 4: two matching attestations
const setup = {
  _id: NETWORK,
  consensus: { reached: 50 },
  neighbourhood: nodes.map((n) => ({ host: n.host, port: 5260, identity: { type: "rsa", public: n.pem } })),
};
const docFor = (umid: string) => ({
  _id: `${umid}:umid`,
  _rev: "1-a",
  umid: { $umid: umid, $tx: { $contract: "c" }, $revs: { $i: { s1: "1-x" }, $o: {} }, $datetime: "2027-01-01T00:00:00.000Z" },
});
const attest = (n: (typeof nodes)[number], umid: string) => {
  const doc = docFor(umid);
  const revsOut = { s1: { rev: "2-x", sha256: "f".repeat(64) } };
  const umidDocHash = docHash(doc);
  const sig = ActiveCrypto.signDigest(n.pair, ActiveCrypto.commitDigest(umid, "committed", doc.umid.$revs, revsOut, umidDocHash));
  return { node: n.ref, umid, outcome: "committed", revsOut, umidDocHash, sig };
};
const MINUTE = 60_000;

describe("Adopted", function () {
  this.timeout(20_000);
  let dir: string;
  let store: any;
  let now: number;
  let asked: string[];
  let applied: string[];
  /** Which nodes committed it; "down" does not answer */
  let network: (n: number, umid: string) => boolean | "down";
  let result: (umid: string, ask: (umid: string) => Promise<any>) => Promise<any>;
  let sources: any[];
  let made: Adopted[];
  let n = 0;

  const make = (over: any = {}) => {
    const a = new Adopted({
      store,
      sources: () => ({ supernodes: sources.slice(0, 1), peers: [], attesters: sources.slice(1) }),
      context: () => verifyContext(setup, NETWORK),
      setup: () => setup,
      apply: async (doc, agreed, ask) => {
        applied.push(`${doc.umid.$umid} ${agreed.length}`);
        return result(doc.umid.$umid, ask);
      },
      now: () => now,
      ...over,
    });
    made.push(a);
    return a;
  };
  let seq = 0;
  const tell = (a: Adopted, umids: unknown[], over: any = {}, from: any = sources[0]) =>
    a.heard(from, { cursor: `umid:${1000 + seq++},x`, adopted: umids, ...over });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-adopted-"));
  });
  beforeEach(async () => {
    store = await openEmbeddedStorage(path.join(dir, String(n++)));
    now = Date.parse("2027-01-01T12:00:00.000Z");
    asked = [];
    applied = [];
    made = [];
    network = () => true;
    result = async (umid) => ({ umid, action: "adopted", vote: "conditional", warnings: [], reasons: [] });
    sources = nodes.map((node, i) => ({
      id: node.id,
      attest: async (umid: string) => {
        asked.push(`${i} ${umid}`);
        const a = network(i, umid);
        if (a === "down") throw new Error("down");
        return a ? attest(node, umid) : undefined;
      },
      umid: async (umid: string) => docFor(umid),
    }));
  });
  afterEach(async () => {
    for (const a of made) await a.stop();
    await store.close();
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("applies one a quorum of the others attests, and never asks the sender", async () => {
    const a = make();
    tell(a, ["u1"]);
    expect(a.summary()).to.deep.equal({ waiting: 1, oldestSeconds: 0, more: false, applied: 0, held: 0, unresolved: 0 });
    await a.tick();
    expect(asked).to.deep.equal(["1 u1", "2 u1"]);
    expect(applied).to.deep.equal(["u1 2"]);
    expect(a.summary()).to.deep.equal({ waiting: 0, oldestSeconds: null, more: false, applied: 1, held: 0, unresolved: 0 });
  });

  it("applies nothing while only the sender and one other attest it", async () => {
    network = (i) => i < 2;
    const a = make();
    tell(a, ["u1"]);
    await a.tick();
    expect(applied).to.deep.equal([]);
    expect(a.summary().waiting).to.equal(1);
  });

  it("needs one more when it cannot tell which node the sender is", async () => {
    const from = { id: "proxy:80:http" };
    network = (i) => i < 2;
    const a = make();
    tell(a, ["u1"], {}, from);
    await a.tick();
    expect(applied).to.deep.equal([]);
    network = (i) => i < 3;
    now += MINUTE;
    await a.tick();
    expect(applied).to.deep.equal(["u1 3"]);
  });

  it("settles those held here already without asking anyone", async () => {
    await store.data.bulkDocs([docFor("u1"), docFor("u2")], { new_edits: false });
    const a = make();
    tell(a, ["u1", "u2"]);
    await a.tick();
    expect(asked).to.deep.equal([]);
    expect(a.summary()).to.deep.include({ waiting: 0, held: 2, applied: 0 });
  });

  it("asks again later each time, then gives up, says so, and lists it", async () => {
    network = () => false;
    const a = make();
    tell(a, ["u1"]);
    await a.tick();
    const first = asked.length;
    now += 9_999;
    await a.tick();
    expect(asked.length).to.equal(first);
    for (let i = 0; i < 4; i++) {
      now += 10 * MINUTE;
      await a.tick();
    }
    expect(a.summary()).to.deep.include({ waiting: 0, unresolved: 1 });
    expect(a.listUnresolved()).to.deep.equal([
      { umid: "u1", kind: "adopted-unresolved", supernode: nodes[0].id, at: new Date(now).toISOString(), reason: "no other supernode attests it" },
    ]);
    expect(a.listUnresolved({ since: now + 1 })).to.deep.equal([]);
    expect(a.listUnresolved({ umid: "u2" })).to.deep.equal([]);
    // Told again by the same supernode: known. By another: asked again
    tell(a, ["u1"]);
    expect(a.summary().waiting).to.equal(0);
    network = () => true;
    tell(a, ["u1"], {}, sources[1]);
    await a.tick();
    expect(a.summary()).to.deep.include({ waiting: 0, applied: 1, unresolved: 0 });
  });

  it("goes on for longer while supernodes do not answer", async () => {
    network = () => "down";
    const a = make();
    tell(a, ["u1"]);
    for (let i = 0; i < 20; i++) {
      await a.tick();
      now += 10 * MINUTE;
    }
    expect(a.summary()).to.deep.include({ waiting: 1, unresolved: 0 });
  });

  it("counts the asks that were not answered apart from the others", async () => {
    network = () => "down";
    const a = make();
    tell(a, ["u1"]);
    const ask = async (times: number) => {
      for (let i = 0; i < times; i++) {
        await a.tick();
        now += 10 * MINUTE;
      }
    };
    await ask(20);
    network = () => false;
    await ask(4);
    expect(a.summary()).to.deep.include({ waiting: 1, unresolved: 0 });
    await ask(1);
    expect(a.summary()).to.deep.include({ waiting: 0, unresolved: 1 });
  });

  it("does not wait for one that is silent when its answer could not make a quorum", async () => {
    network = (i) => (i === 1 ? "down" : false);
    const a = make();
    tell(a, ["u1"]);
    for (let i = 0; i < 5; i++) {
      await a.tick();
      now += 10 * MINUTE;
    }
    expect(a.listUnresolved()[0].reason).to.equal("no other supernode attests it");
    // With one that has it, the silent one could
    network = (i) => (i === 1 ? "down" : i === 2);
    tell(a, ["u2"]);
    for (let i = 0; i < 13; i++) {
      await a.tick();
      now += 10 * MINUTE;
    }
    expect(a.summary()).to.deep.include({ waiting: 1, unresolved: 1 });
  });

  it("does not apply one when the feed fell behind while the others were asked", async () => {
    let behind = false;
    network = () => (behind = true);
    const a = make({ paused: () => behind });
    tell(a, ["u1"]);
    await a.tick();
    expect(applied).to.deep.equal([]);
    behind = false;
    network = () => true;
    await a.tick();
    expect(applied).to.deep.equal(["u1 2"]);
  });

  it("tries again when it could not be applied, and gives the last reason", async () => {
    result = async (umid, ask) => {
      expect(await ask("other")).to.have.length(2);
      return { umid, action: "dropped", vote: "no", warnings: [], reasons: ["not served"], retry: true };
    };
    const a = make();
    tell(a, ["u1"]);
    for (let i = 0; i < 12; i++) {
      await a.tick();
      now += 10 * MINUTE;
    }
    expect(applied).to.have.length(12);
    expect(a.listUnresolved()[0].reason).to.equal("not served");
  });

  it("asks nobody while the node applies nothing, or has no keys to check with", async () => {
    const paused = make({ paused: () => true });
    tell(paused, ["u1"]);
    await paused.tick();
    const early = make({ context: () => undefined });
    tell(early, ["u1"]);
    await early.tick();
    expect(asked).to.deep.equal([]);
    expect([paused.summary().waiting, early.summary().waiting]).to.deep.equal([1, 1]);
  });

  it("takes umids only, and nothing from what is no event", () => {
    const a = make();
    for (const e of [undefined, null, 1, "x", {}, { adopted: "u" }]) a.heard(sources[0], e);
    tell(a, ["u1", "u1", 5, null, "", "a:b", "x".repeat(129)]);
    expect(a.summary().waiting).to.equal(1);
  });

  it("starts a little before the feed, resumes from the last event, by supernode", () => {
    const a = make();
    const again = () => undefined;
    const at = now - MINUTE;
    expect(a.follow("s1", `umid:${at},u`, again)).to.equal(`umid:${at - 10 * MINUTE},`);
    expect(a.follow("s2", "", again)).to.equal("");
    a.heard({ id: "s1" }, { cursor: `umid:${at},z`, adopted: [] });
    a.heard({ id: "s1" }, { cursor: "elsewhere", adopted: [] });
    expect(a.follow("s1", "umid:1,u", again)).to.equal(`umid:${at},z`);
  });

  it("takes no more than it has room for, and connects again from there once it has", async () => {
    await store.data.bulkDocs(Array.from({ length: 1900 }, (_, i) => docFor(`a${i}`)), { new_edits: false });
    const a = make();
    let again = 0;
    a.follow(nodes[0].id, "", () => again++);
    tell(a, Array.from({ length: 1900 }, (_, i) => `a${i}`), { cursor: "umid:5,a" });
    tell(a, Array.from({ length: ADOPTED_WAITING_MAX }, (_, i) => `b${i}`), { cursor: "umid:6,b" });
    // After one that was not taken none is, or the place would pass it
    tell(a, ["c"], { cursor: "umid:7,c" });
    expect(a.summary()).to.deep.include({ waiting: 1900, more: true });
    for (let i = 0; i < 8; i++) await a.tick();
    expect(again).to.equal(0);
    await a.tick();
    await a.tick();
    expect(again).to.equal(1);
    expect(a.follow(nodes[0].id, "", () => again++)).to.equal("umid:5,a");
    expect(a.summary().more).to.equal(false);
    tell(a, ["c"], { cursor: "umid:7,c" });
    expect(a.follow(nodes[0].id, "", () => again++)).to.equal("umid:7,c");
  });

  it("asks for the rest when the supernode has more", async () => {
    const a = make();
    let again = 0;
    a.follow(nodes[0].id, "", () => again++);
    tell(a, ["u1"], { more: true });
    expect(a.summary().more).to.equal(true);
    await a.tick();
    await a.tick();
    expect(again).to.equal(1);
  });

  it("keeps the place, what waits and what was given up over a restart", async () => {
    const a = make();
    a.follow(nodes[0].id, "", () => undefined);
    network = (_i, umid) => umid !== "lost";
    tell(a, ["lost"]);
    for (let i = 0; i < 5; i++) {
      await a.tick();
      now += 10 * MINUTE;
    }
    tell(a, ["u1"], { cursor: "umid:9,u1" });
    await a.stop();
    const b = make();
    await b.load();
    expect(b.summary()).to.deep.include({ waiting: 1, unresolved: 1 });
    expect(b.listUnresolved().map((u) => u.umid)).to.deep.equal(["lost"]);
    expect(b.follow(nodes[0].id, "umid:100,x", () => undefined)).to.equal("umid:9,u1");
    await b.tick();
    expect(applied).to.deep.equal(["u1 2"]);
  });

  it("keeps and counts the latest given up", async () => {
    network = () => false;
    const a = make();
    tell(a, Array.from({ length: UNRESOLVED_MAX + 2 }, (_, i) => `u${i}`));
    for (const w of (a as any).waiting.values()) w.attempts = { none: 4 };
    for (let i = 0; i < UNRESOLVED_MAX + 2; i++) await a.tick();
    expect(a.summary().unresolved).to.equal(UNRESOLVED_MAX);
    const listed = a.listUnresolved();
    expect(listed).to.have.length(UNRESOLVED_MAX);
    expect(listed[0].umid).to.equal("u2");
  });

  it("is a line in status only while there is something to say", () => {
    const s = { waiting: 0, oldestSeconds: null, more: false, applied: 3, held: 1, unresolved: 0 };
    expect(adoptedLines(undefined)).to.deep.equal([]);
    expect(adoptedLines(s)).to.deep.equal([]);
    expect(adoptedLines({ ...s, waiting: 2, oldestSeconds: 40, more: true, unresolved: 1 })).to.deep.equal([
      "adopted by the supernode: 2 waiting (the oldest 40s), more to come; 1 not confirmed (see divergences)",
    ]);
  });
});
