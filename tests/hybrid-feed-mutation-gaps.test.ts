import { expect } from "chai";
import "mocha";
import { HybridApi } from "../packages/network/src/network/hybridApi";

/**
 * Edges a mutation pass over HybridApi.feedSince found nothing checking: how
 * many items one call returns, how long the feed waits for a commit's
 * attestation before stepping past it, and how far one call scans.
 */
class Mem {
  docs = new Map<string, any>();
  calls = 0;
  put(d: any) {
    this.docs.set(d._id, d);
    return this;
  }
  async get(id: string) {
    const d = this.docs.get(id);
    return d ? { ...d } : { notFound: true };
  }
  async allDocs(o: any) {
    this.calls++;
    const end = o.endkey ? o.endkey.slice(0, -1) + "香" : undefined;
    const keys = [...this.docs.keys()].sort().filter((k) => (o.startkey === undefined || k >= o.startkey) && (end === undefined || k < end));
    return { rows: keys.slice(0, o.limit ?? keys.length).map((k) => ({ _id: k, id: k })) };
  }
}

describe("HybridApi.feedSince - edges the tests did not pin (Activenetwork)", () => {
  let clock: number;
  const setup = (over: any = {}) => {
    const db = new Mem();
    const events = new Mem();
    clock = 10_000_000;
    const api = new HybridApi({
      db: db as any,
      events: events as any,
      registry: { lookup: async () => undefined, list: async () => [] },
      ledgerConfig: () => ({}),
      setupStreamId: () => "setup",
      banned: () => new Set(),
      now: () => clock,
      attestGraceSeconds: 100,
      ...over,
    });
    /** A commit with everything a feed item needs */
    const ready = (ms: number, umid: string) => {
      events.put({ _id: `umid:${ms},${umid}` });
      db.put({ _id: `${umid}:umid`, umid: { $umid: umid, $revs: {} }, streams: {} });
      events.put({ _id: `attest:${umid}`, node: "n", umid, outcome: "committed", revsOut: {}, umidDocHash: "d", sig: "s", nodes: {} });
    };
    /** A feed key whose documents never came */
    const dead = (ms: number, umid: string) => events.put({ _id: `umid:${ms},${umid}` });
    return { api, db, events, ready, dead };
  };

  it("returns every ready item of a page, in order, and stops at the limit", async () => {
    const { api, ready } = setup();
    for (const [i, u] of ["a", "b", "c"].entries()) ready(1000 + i, u);
    expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["a", "b", "c"]);
    expect((await api.feedSince("", 2)).map((x) => x.item.umid)).to.deep.equal(["a", "b"]);
  });

  describe("a row without the facts an attestation is made from", () => {
    it("is passed at once, also when it is recent", async () => {
      const { api, ready, dead } = setup();
      dead(clock - 10, "recent");
      ready(clock - 5, "next");
      expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["next"]);
    });

    it("does not hide a commit written later with an earlier time", async () => {
      const { api, ready, dead } = setup();
      dead(clock - 10, "recent");
      expect(await api.feedSince("", 10)).to.deep.equal([]);
      expect(await api.feedSince("", 10)).to.deep.equal([]);
      ready(clock - 20, "late");
      clock += 5000;
      expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["late"]);
    });

    it("lets that commit go before a newer one, without waiting to look again", async () => {
      const { api, ready, dead } = setup();
      dead(clock - 10, "recent");
      await api.feedSince("", 10);
      ready(clock - 20, "late");
      ready(clock - 5, "next");
      expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["late", "next"]);
    });

    it("is read once, however often the feed passes it", async () => {
      const { api, events, dead } = setup();
      dead(clock - 10, "recent");
      let reads = 0;
      const get = events.get.bind(events);
      events.get = async (id: string) => (reads++, get(id));
      await api.feedSince("", 10);
      const first = reads;
      clock += 5000;
      await api.feedSince("", 10);
      expect(reads).to.equal(first);
    });

    it("gets past more recent rows than one call walks", async () => {
      const { api, ready, dead } = setup();
      for (let i = 0; i < 90; i++) dead(clock - 200 + i, `d${i}`);
      ready(clock - 5, "next");
      const found: string[] = [];
      for (let i = 0; i < 6 && !found.length; i++) found.push(...(await api.feedSince("", 1)).map((x) => x.item.umid));
      expect(found).to.deep.equal(["next"]);
    });
  });

  describe("a row that cannot be read", () => {
    /** What the store answers for a dropped connection, and for an error of its own */
    for (const [what, answer] of [["no answer", null], ["an error", { error: "busy" }]] as const) {
      it(`is waited for while the store gives ${what}, for the grace and no longer`, async () => {
        const { api, events, ready } = setup();
        // An old row: its age does not shorten the wait
        ready(1000, "a");
        ready(2000, "b");
        const get = events.get.bind(events);
        let down = true;
        events.get = async (id: string) => (down && id === "attest:a" ? (answer as any) : get(id));
        expect(await api.feedSince("", 10)).to.deep.equal([]);
        down = false;
        expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["a", "b"]);
        down = true;
        (api as any).signed.clear();
        expect(await api.feedSince("", 10)).to.deep.equal([]);
        for (let i = 0; i < 10; i++) {
          clock += 10_000;
          expect(await api.feedSince("", 10)).to.deep.equal([]);
        }
        clock += 1;
        expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["b"]);
      });
    }

    it("is waited for anew when nothing asked for it in between", async () => {
      const { api, events, ready } = setup();
      ready(1000, "a");
      const get = events.get.bind(events);
      events.get = async (id: string) => (id === "attest:a" ? (null as any) : get(id));
      expect(await api.feedSince("", 10)).to.deep.equal([]);
      clock += 200_000;
      expect(await api.feedSince("", 10)).to.deep.equal([]);
      events.get = get;
      expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["a"]);
    });
  });

  it("waits for an item that cannot be made of a row's facts yet, until the row is past the grace", async () => {
    const { api, events, ready } = setup();
    const ms = clock - 100_000;
    events.put({ _id: `umid:${ms},facts`, revsOut: {}, umidDocHash: "d" });
    ready(ms + 1, "next");
    expect(await api.feedSince("", 10)).to.deep.equal([]);
    clock += 1;
    expect((await api.feedSince("", 10)).map((x) => x.item.umid)).to.deep.equal(["next"]);
  });

  describe("the head for a feed", () => {
    it("is the feed's own cursor when only rows without an item follow it", async () => {
      const { api, ready, dead } = setup();
      ready(1000, "a");
      dead(clock - 10, "recent");
      expect(await api.head(clock)).to.equal(`umid:${clock - 10},recent`);
      expect(await api.head(clock, "umid:1000,a")).to.equal("umid:1000,a");
      expect(await api.head(clock, "fail:1000,a")).to.equal("fail:1000,a");
      expect(await api.head(clock, "")).to.equal(`umid:${clock - 10},recent`);
      expect(await setup().api.head(clock, "")).to.equal("");
    });

    it("looks no further than the first item that follows", async () => {
      const { api, db, ready } = setup();
      for (let i = 0; i < 5; i++) ready(1000 + i, `u${i}`);
      const read: string[] = [];
      const get = db.get.bind(db);
      db.get = async (id: string) => (read.push(id), get(id));
      expect(await api.head(clock, "")).to.equal("umid:1004,u4");
      expect(read).to.deep.equal(["u0:umid"]);
    });

    it("is the newest row while an item follows, or it cannot be told", async () => {
      const { api, events, ready } = setup();
      ready(1000, "a");
      ready(2000, "b");
      expect(await api.head(clock, "umid:1000,a")).to.equal("umid:2000,b");
      const { allDocs, get } = events;
      events.get = async () => null;
      expect(await api.head(clock, "umid:1000,a")).to.equal("umid:2000,b");
      events.get = get;
      // The pages of the walk get no answer, the last look for the newest does
      let calls = 0;
      events.allDocs = async (o: any) => (calls++ ? allDocs.call(events, o) : (null as any));
      expect(await api.head(clock, "umid:2000,b")).to.equal("umid:2000,b");
      expect(calls).to.be.greaterThan(1);
    });
  });

  it("scans 20 pages of keys that will never have an item and then gives up for this call", async () => {
    const { api, events, dead, ready } = setup();
    for (let i = 0; i < 25; i++) dead(1000 + i, `d${String(i).padStart(2, "0")}`);
    ready(5000, "live");
    events.calls = 0;
    expect(await api.feedSince("", 1)).to.deep.equal([]);
    expect(events.calls).to.equal(20);
    // The next call carries on from where this one got to and finds the item
    expect((await api.feedSince("", 1)).map((x) => x.item.umid)).to.deep.equal(["live"]);
  });
});
