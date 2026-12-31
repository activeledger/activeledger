import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Host } from "../packages/network/src/network/host";

/** What the catch-up reads through the host: an answer that says nothing is never taken for "none" */
describe("Host catch-up reads", () => {
  const realInterval = global.setInterval;
  let events: any;
  let ledger: any;
  let answers: any[];
  let host: any;
  const consensus = ActiveOptions.get<any>("consensus", undefined);

  beforeEach(() => {
    (global as any).setInterval = () => ({ unref: () => undefined });
    ActiveOptions.set("consensus", { reached: 60 });
    answers = [];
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
            a: { reference: "a", isHome: true, knock: async (path: string) => ({ data: { rows: [{ umid: path }], more: true } }) },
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

  it("does not take an unreadable index for an empty one", async () => {
    const { deps } = host.catchupDriver;
    expect(await deps.newestRowBefore(10)).to.equal(0);
    events.allDocs = async () => ({ rows: [{ id: "umid:7,u" }] });
    expect(await deps.newestRowBefore(10)).to.equal(7);
    events.allDocs = async () => null;
    expect(await refused(deps.newestRowBefore(10))).to.equal(true);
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
    expect((await host.catchupDeps.umidsSince("a", 5, 10)).rows[0].umid).to.equal("umids/5?limit=10");
    expect(await host.catchupDeps.umidsSince("c", 5, 10)).to.equal(null);
    expect(host.catchupDriver.options.lateRows).to.equal(Host.CLOCK_DRIFT_MS + 120000);
  });
});
