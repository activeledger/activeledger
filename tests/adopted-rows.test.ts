import { expect } from "chai";
import "mocha";
import { App, us_listen_socket, us_listen_socket_close, us_socket_local_port } from "uWebSockets.js";
import { ActiveCrypto } from "../packages/crypto/src";
import { ADOPTED_MAX, ADOPTED_SETTLE_MS, AdoptedRows } from "../packages/network/src/network/adoptedRows";
import { HybridApi } from "../packages/network/src/network/hybridApi";
import { startHybridP2P } from "../packages/network/src/network/hybridP2P";
import { FEED_HEARTBEAT_MS, FeedSession, registerHybridRoutes, toSse } from "../packages/network/src/network/hybridRoutes";
import { HttpUpstream, identityFrom } from "../packages/hybrid/src/http-upstream";
import { P2PUpstream } from "../packages/hybrid/src/p2p-upstream";

// How a supernode names the transactions it took from other nodes to a hybrid
// that asks: read from the index rows, sent on the feed, resumed by key.

const until = async (cond: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).to.equal(true);
};

/** The store's range reads: ordered, and the last character of `endkey` swapped for a high one */
class Mem {
  public docs = new Map<string, any>();
  public calls = 0;
  public down = false;
  put(doc: any) {
    this.docs.set(doc._id, doc);
    return this;
  }
  async get(id: string): Promise<any> {
    if (this.down) return null;
    return this.docs.get(id) ?? { notFound: true };
  }
  async allDocs(o: any): Promise<any> {
    this.calls++;
    if (this.down) return null;
    const end = o.endkey.slice(0, -1) + "\uffff";
    const ids = [...this.docs.keys()].filter((id) => id >= (o.startkey ?? "") && id < end).sort();
    return { rows: ids.slice(0, o.limit).map((id) => this.docs.get(id)) };
  }
}

describe("AdoptedRows", () => {
  let now: number;
  let events: Mem;
  const adopted = (ms: number, umid: string) => events.put({ _id: `umid:${ms},${umid}` });
  const committed = (ms: number, umid: string) => events.put({ _id: `umid:${ms},${umid}`, revsOut: {}, umidDocHash: "d" });
  const rows = (from = "") => new AdoptedRows(events, from, () => now);

  beforeEach(() => {
    now = 1_800_000_000_000;
    events = new Mem();
  });

  it("names the rows without facts, oldest first, once each", async () => {
    committed(now - 50_000, "c1");
    adopted(now - 40_000, "a1");
    adopted(now - 30_000, "a2");
    // As releases before 5.3.0 kept a commit
    events.put({ _id: `umid:${now - 20_000},old` }).put({ _id: "attest:old" });
    const r = rows();
    expect(await r.next()).to.deep.equal({ cursor: `umid:${now - 20_000},old`, adopted: ["a1", "a2"] });
    expect(await r.next()).to.equal(undefined);
    adopted(now - 15_000, "a3");
    expect(await r.next()).to.deep.equal({ cursor: `umid:${now - 15_000},a3`, adopted: ["a3"] });
  });

  it("names a row once it is 10 seconds old, so one written a little later is not passed", async () => {
    const r = rows();
    adopted(now, "second");
    expect(await r.next()).to.equal(undefined);
    adopted(now - 1000, "first");
    now += 9_000;
    expect((await r.next())?.adopted).to.deep.equal(["first"]);
    now += 1_000;
    expect((await r.next())?.adopted).to.deep.equal(["second"]);
  });

  it("resumes after a cursor", async () => {
    adopted(now - 40_000, "a1");
    adopted(now - 30_000, "a2");
    expect((await rows(`${now - 40_000},a1`).next())?.adopted).to.deep.equal(["a2"]);
    expect(await rows(`${now},x`).next()).to.equal(undefined);
  });

  it("names a fixed number over one connection, says there are more, and the next carries on", async () => {
    for (let i = 0; i < ADOPTED_MAX + 5; i++) adopted(now - 100_000 + i, `a${i}`);
    const r = rows();
    const first = (await r.next())!;
    expect(first.adopted).to.have.length(ADOPTED_MAX);
    expect(first.more).to.equal(true);
    const calls = events.calls;
    expect(await r.next()).to.equal(undefined);
    expect(events.calls).to.equal(calls);
    const rest = (await rows(first.cursor.slice("umid:".length)).next())!;
    expect(rest.adopted).to.have.length(5);
    expect(rest.more).to.equal(undefined);
  });

  it("says where it got to now and then when there is nothing to name", async () => {
    const r = rows();
    committed(now - 20_000, "c1");
    expect(await r.next()).to.equal(undefined);
    now += 60_000;
    expect(await r.next()).to.deep.equal({ cursor: `umid:${now - 80_000},c1`, adopted: [] });
    now += 60_000;
    expect(await r.next()).to.equal(undefined);
  });

  it("names none while this node's attestations are off, and carries on from there after", async () => {
    adopted(now - 40_000, "a1");
    let on = false;
    const r = new AdoptedRows(events, "", () => now, () => on);
    expect(await r.next()).to.equal(undefined);
    now += 60_000;
    expect(await r.next()).to.equal(undefined);
    expect(events.calls).to.equal(0);
    on = true;
    expect((await r.next())?.adopted).to.deep.equal(["a1"]);
  });

  it("is told by the api whether they are on", async () => {
    adopted(now - 40_000, "a1");
    for (const on of [false, true]) {
      const api = new HybridApi({ events, now: () => now, attesting: () => on } as any);
      expect((await api.adopted("").next())?.adopted).to.deep.equal(on ? ["a1"] : undefined);
    }
  });

  it("stays at a row the store gives no answer for", async () => {
    adopted(now - 40_000, "a1");
    adopted(now - 30_000, "a2");
    const r = rows();
    events.down = true;
    expect(await r.next()).to.equal(undefined);
    events.down = false;
    const get = events.get.bind(events);
    events.get = async (id) => (id === "attest:a2" ? null : get(id));
    expect((await r.next())?.adopted).to.deep.equal(["a1"]);
    events.get = get;
    expect((await r.next())?.adopted).to.deep.equal(["a2"]);
  });
});

describe("FeedSession and adopted transactions", () => {
  const make = (batches: any[], from: string | undefined, out: any[], ready = () => true, over: any = {}, now = Date.now) => {
    const opened: string[] = [];
    const api: any = {
      adopted: (at: string) => (opened.push(at), { next: async () => batches.shift() }),
      feedSince: async () => [],
      head: async () => "",
      minVersion: () => undefined,
      build: () => undefined,
      ...over,
    };
    const s = new FeedSession(api, (e) => (out.push(e), true), "", 60_000, 60_000, now, async () => true, () => {}, () => {}, ready, undefined, from);
    return { s, opened };
  };

  it("sends them only while nothing waits for the client", async () => {
    const out: any[] = [];
    let ready = false;
    const { s, opened } = make([{ cursor: "umid:5,a", adopted: ["a"] }], "umid:1,x", out, () => ready);
    await s.start();
    await s.tick();
    expect(out.map((e) => e.type)).to.deep.equal(["heartbeat"]);
    ready = true;
    // Read with one poll, sent with the next
    await s.tick();
    await s.tick();
    s.stop();
    expect(opened).to.deep.equal(["umid:1,x"]);
    expect(out[1]).to.deep.equal({ type: "adopted", cursor: "umid:5,a", adopted: ["a"] });
  });

  it("sends them between pages of items, to a hybrid that is still catching up", async () => {
    const out: any[] = [];
    const page = Array.from({ length: 50 }, (_, i) => ({ cursor: `umid:1,${i}`, item: {} }));
    // The client takes two pages, and the socket is full until the next time
    let pages = 0;
    const { s } = make([{ cursor: "umid:5,a", adopted: ["a"] }], "", out, () => pages < 2, { feedSince: async () => (pages++, page) });
    await s.start();
    await s.tick();
    s.stop();
    expect(out.filter((e) => e.type === "item")).to.have.length(100);
    expect(out.filter((e) => e.type === "adopted").map((e) => e.adopted)).to.deep.equal([["a"]]);
  });

  it("tells the head again before it names any, however long the items go on", async () => {
    expect(FEED_HEARTBEAT_MS).to.be.at.most(ADOPTED_SETTLE_MS);
    const out: any[] = [];
    let now = 1_000_000;
    let pages = 0;
    const page = Array.from({ length: 50 }, (_, i) => ({ cursor: `umid:1,${i}`, item: {} }));
    // Each page takes as long as a heartbeat interval
    const over = { feedSince: async () => (pages++, (now += 60_000), page), head: async () => `umid:${now},h` };
    const { s } = make([{ cursor: "umid:5,a", adopted: ["a"] }], "", out, () => pages < 4, over, () => now);
    await s.start();
    await s.tick();
    s.stop();
    const told = out.filter((e) => e.type !== "item");
    expect(told.slice(0, 3).map((e) => e.type)).to.deep.equal(["heartbeat", "heartbeat", "adopted"]);
    expect(told[1].head).to.equal("umid:1060000,h");
  });

  it("reads them once a poll interval, and sends the items without waiting for that", async () => {
    const out: any[] = [];
    let now = 1_000_000;
    let reads = 0;
    let answer: (v: any) => void = () => undefined;
    const next = () => (reads++, new Promise<any>((r) => (answer = r)));
    const page = Array.from({ length: 50 }, (_, i) => ({ cursor: `umid:1,${i}`, item: {} }));
    let pages = 0;
    let most = 3;
    const over = { adopted: () => ({ next }), feedSince: async () => (pages++, page) };
    const { s } = make([], "", out, () => pages < most, over, () => now);
    await s.start();
    await s.tick();
    expect(reads).to.equal(1);
    expect(out.filter((e) => e.type === "item")).to.have.length(150);
    // Still being read: not again, however long it takes
    now += 60_000;
    most += 1;
    await s.tick();
    expect(reads).to.equal(1);
    answer({ cursor: "umid:5,a", adopted: ["a"] });
    await new Promise((r) => setImmediate(r));
    most += 3;
    await s.tick();
    expect(reads).to.equal(2);
    expect(out.filter((e) => e.type === "adopted")).to.have.length(1);
    s.stop();
  });

  it("sends none to a hybrid that did not ask", async () => {
    const out: any[] = [];
    const { s, opened } = make([{ cursor: "umid:5,a", adopted: ["a"] }], undefined, out);
    await s.start();
    await s.tick();
    s.stop();
    expect(opened).to.deep.equal([]);
    expect(out.map((e) => e.type)).to.deep.equal(["heartbeat"]);
  });

  it("is an event of its own, without an id that would move the feed's cursor", () => {
    expect(toSse({ type: "adopted", cursor: "umid:5,a", adopted: ["a"], more: true })).to.equal(
      `event: adopted\ndata: ${JSON.stringify({ cursor: "umid:5,a", adopted: ["a"], more: true })}\n\n`
    );
  });
});

describe("adopted transactions from a supernode to a hybrid", () => {
  const identity = identityFrom(new ActiveCrypto.KeyPair("rsa").generate() as any);
  const supernode = new ActiveCrypto.KeyPair("rsa").generate();
  let events: Mem;
  let api: HybridApi;
  let stops: (() => unknown)[];

  beforeEach(() => {
    stops = [];
    events = new Mem();
    api = new HybridApi({
      db: new Mem(),
      events,
      registry: { lookup: async () => ({ key: identity.publicPem, type: "rsa", endpoints: [] }), list: async () => [] },
      ledgerConfig: () => ({}),
      setupStreamId: () => "setup",
      banned: () => new Set(),
    } as any);
  });
  afterEach(async () => {
    for (const stop of stops.reverse()) await stop();
  });

  const overHttp = async () => {
    const app = App();
    registerHybridRoutes(app, api, { maxFeeds: () => 4 });
    const socket = await new Promise<us_listen_socket>((r) => app.listen("127.0.0.1", 0, (s) => r(s as us_listen_socket)));
    stops.push(() => us_listen_socket_close(socket));
    return new HttpUpstream({ host: "127.0.0.1", port: us_socket_local_port(socket), identity });
  };
  const overP2P = async () => {
    const server = await startHybridP2P(api, new Set(), {
      port: 0,
      host: "127.0.0.1",
      identity: { type: "rsa", publicKey: supernode.pub.pkcs8pem, privateKey: supernode.prv.pkcs8pem },
      maxFeeds: () => 4,
    });
    stops.push(() => server.close());
    const up = new P2PUpstream({ host: "127.0.0.1", port: server.port, identity, expectedPeerKey: supernode.pub.pkcs8pem });
    stops.push(() => up.close());
    return up;
  };

  for (const [name, connect] of [["HTTP", overHttp], ["P2P", overP2P]] as const) {
    it(`arrive over ${name}, and not again from the place they gave`, async function () {
      this.timeout(10_000);
      const up = await connect();
      const got: any[] = [];
      const follow = (from?: string) => {
        const abort = new AbortController();
        let beats = 0;
        const adopted = from === undefined ? undefined : { from, heard: (e: any) => void got.push(e) };
        const done = up.feed("", async () => undefined, abort.signal, () => void beats++, undefined, adopted);
        return { beats: () => beats, end: async () => (abort.abort(), done) };
      };
      const at = Date.now() - 60_000;
      events.put({ _id: `umid:${at},a1` });
      const plain = follow();
      await until(() => plain.beats() > 0);
      await plain.end();
      expect(got).to.deep.equal([]);

      const first = follow("");
      await until(() => got.length === 1);
      await first.end();
      expect(got[0]).to.deep.include({ cursor: `umid:${at},a1`, adopted: ["a1"] });

      events.put({ _id: `umid:${at + 1},a2` });
      const second = follow(got[0].cursor);
      await until(() => got.length === 2);
      await second.end();
      expect(got[1].adopted).to.deep.equal(["a2"]);
    });

    it(`arrive over ${name} at a hybrid that is never given the last item`, async function () {
      this.timeout(10_000);
      let n = 0;
      api.feedSince = async () => {
        await new Promise((r) => setTimeout(r, 5));
        return Array.from({ length: 50 }, () => ({ cursor: `umid:1,${String(n++).padStart(9, "0")}`, item: { umid: "i" } as any }));
      };
      events.put({ _id: `umid:${Date.now() - 60_000},a1` });
      const up = await connect();
      const abort = new AbortController();
      const got: any[] = [];
      let items = 0;
      const done = up.feed("", async () => void items++, abort.signal, undefined, undefined, { from: "", heard: (e: any) => void got.push(e) });
      await until(() => got.length === 1);
      abort.abort();
      await done;
      expect(got[0].adopted).to.deep.equal(["a1"]);
      expect(items).to.be.greaterThan(0);
    });
  }
});
