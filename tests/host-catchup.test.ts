import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Host } from "../packages/network/src/network/host";

/** What the catch-up reads through the host: an answer that says nothing is never taken for "none" */
describe("Host catch-up reads", () => {
  const U = "a1".repeat(32);
  const realInterval = global.setInterval;
  let events: any;
  let ledger: any;
  let answers: any[];
  let asked: string[];
  let listed: any;
  let host: any;
  const consensus = ActiveOptions.get<any>("consensus", undefined);

  beforeEach(() => {
    (global as any).setInterval = () => ({ unref: () => undefined });
    ActiveOptions.set("consensus", { reached: 60 });
    answers = [];
    asked = [];
    listed = { rows: [{ umid: U, timestamp: "5" }], more: true };
    events = { get: async () => ({ notFound: true }), allDocs: async () => ({ rows: [] }) };
    ledger = { allDocs: async () => ({ rows: [] }) };
    host = Object.create(Host.prototype);
    Object.assign(host, {
      reference: "me",
      dbEventConnection: events,
      dbConnection: ledger,
      neighbourhood: {
        get: (ref?: string) => {
          const all: any = {
            me: { reference: "me", isHome: true },
            a: { reference: "a", isHome: true, knock: async (path: string) => (asked.push(path), { data: listed }) },
            b: { reference: "b", isHome: false },
            c: { reference: "c", isHome: true, knock: async () => Promise.reject(new Error("away")) },
          };
          return ref ? all[ref] : all;
        },
        count: () => 4,
        knockAll: async () => answers,
      },
    });
    host.startCatchup();
  });
  afterEach(() => {
    global.setInterval = realInterval;
    ActiveOptions.set("consensus", consensus);
  });

  const refused = async (promise: Promise<unknown>) => promise.then(() => false, () => true);

  it("reads no marker only when the store says there is none", async () => {
    const { deps } = host.catchupDriver;
    expect(await deps.readMarker()).to.equal(undefined);
    events.get = async () => ({ _id: "catchup:since", since: 5 });
    expect((await deps.readMarker()).since).to.equal(5);
    for (const answer of [null, { error: "down" }, {}]) {
      events.get = async () => answer;
      expect(await refused(deps.readMarker()), JSON.stringify(answer)).to.equal(true);
    }
  });

  it("counts the marker as written only when the store says so", async () => {
    const { deps } = host.catchupDriver;
    const puts: any[] = [];
    let answer: any = { ok: true };
    events.put = async (doc: any) => (puts.push(doc), answer);
    await deps.writeMarker({ since: 5 });
    expect(puts[0]).to.deep.equal({ since: 5, _id: "catchup:since" });
    for (answer of [null, undefined, {}, { ok: false }, { ok: "true" }, { error: "disk" }]) {
      expect(await refused(deps.writeMarker({ since: 5 })), JSON.stringify(answer)).to.equal(true);
    }
  });

  it("does not take an unreadable index for an empty one", async () => {
    const { deps } = host.catchupDriver;
    expect(await deps.newestRowBefore(10)).to.equal(0);
    events.allDocs = async () => ({ rows: [{ id: "umid:7,u" }] });
    expect(await deps.newestRowBefore(10)).to.equal(7);
    events.allDocs = async () => null;
    expect(await refused(deps.newestRowBefore(10))).to.equal(true);
  });

  it("takes a list with a row that is not a umid and a time as no answer", async () => {
    const good = { umid: U, timestamp: "5" };
    for (const bad of [null, "x", {}, { ...good, umid: `${U}/` }, { ...good, umid: U.toUpperCase() }, { ...good, timestamp: "5x" }]) {
      listed = { rows: [good, bad], more: false };
      expect(await host.catchupDeps.umidsSince("a", 5, 10), JSON.stringify(bad)).to.equal(null);
    }
  });

  it("reads back as owed only umids", async () => {
    events.get = async () => ({ _id: "catchup:since", owed: [{ umid: U, tries: 2 }, { umid: U, tries: "x" }, { umid: "../x" }, null] });
    expect((await host.catchupDriver.deps.readMarker()).owed).to.deep.equal([{ umid: U, tries: 2 }, { umid: U, tries: 0 }]);
    events.get = async () => ({ _id: "catchup:since", owed: "x" });
    expect((await host.catchupDriver.deps.readMarker()).owed).to.deep.equal([]);
  });

  it("does not count a umid as adopted until its document can be read", async () => {
    const backfill = Endpoints.backfillUmid;
    Endpoints.backfillUmid = async () => true;
    try {
      ledger.get = async () => ({ error: "down" });
      expect(await host.catchupDeps.adopt(U)).to.equal(null);
      ledger.get = async () => ({ _id: `${U}:umid`, streams: { updated: [{ id: "s1" }] } });
      expect(await host.catchupDeps.adopt(U)).to.deep.equal(["s1"]);
    } finally {
      Endpoints.backfillUmid = backfill;
    }
  });

  it("asks the store which of a page's umid documents it holds, once", async () => {
    const asked: any[] = [];
    ledger.allDocs = async (options: any) => (asked.push(options), { rows: [{ id: "u2:umid" }] });
    expect([...(await host.catchupDeps.held(["u1", "u2"]))]).to.deep.equal(["u2"]);
    expect(asked).to.deep.equal([{ keys: ["u1:umid", "u2:umid"], include_docs: false }]);
    ledger.allDocs = async () => null;
    expect(await refused(host.catchupDeps.held(["u1"]))).to.equal(true);
  });

  it("calls a umid absent only when enough nodes say so and none has it", async () => {
    const none = { notFound: true };
    answers = [none, none];
    expect(await host.catchupDeps.absent("u")).to.equal(true); // 60% of 4, less this node
    answers = [none, { error: true, from: "b" }, null];
    expect(await host.catchupDeps.absent("u")).to.equal(false);
    answers = [none, none, { _id: "u:umid" }];
    expect(await host.catchupDeps.absent("u")).to.equal(false);
  });

  it("lists from the neighbours that are home, and allows for clocks that differ", async () => {
    expect(host.catchupDeps.neighbours()).to.deep.equal(["a", "c"]);
    expect(await host.catchupDeps.umidsSince("a", 5, 10)).to.deep.equal(listed);
    expect(asked).to.deep.equal(["umids/5?limit=10"]);
    expect(await host.catchupDeps.umidsSince("c", 5, 10)).to.equal(null);
    expect(host.catchupDriver.options.lateRows).to.equal(Host.CLOCK_DRIFT_MS + 120000);
  });
});
