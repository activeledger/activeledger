import { expect } from "chai";
import "mocha";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Locker } from "../packages/network/src/network/locker";
import { ActiveDefinitions } from "@activeledger/activedefinitions";

/**
 * SPI decides from answers gathered seconds before it writes. Seen live: a
 * transfer committed a wallet at 16 in that gap, every node then moved the
 * wallet back to 15 from the old answers, and the transfer was left applied
 * to its other wallet only (the wallets no longer added up).
 */
describe("SPI moving a stream back (Endpoints.spiMayRewrite)", () => {
  // Under 60 characters is a label, which takes no lock
  const ID = "a".repeat(64);
  const doc = (rev: string, id = ID) => ({ _id: id, _rev: rev });
  const host = (local: any, answers: any[][]) => {
    const asked: any[] = [];
    return {
      asked,
      dbConnection: { get: async () => local },
      neighbourhood: {
        knockAll: async (_: string, body: any) => {
          asked.push(body);
          return answers;
        },
      },
    };
  };
  afterEach(() => {
    Locker.release(ID, "spi-back:u1");
    Locker.release(ID, "u1");
    Locker.release(ID, "other");
  });

  it("moves forward without asking again or locking", async () => {
    const h = host(doc("15-a"), []);
    const gate = await Endpoints.spiMayRewrite(h, doc("16-b"), doc("15-a"), "u1", 2);
    expect(gate.ok).to.equal(true);
    expect(h.asked).to.have.length(0);
    expect(Locker.has(ID)).to.equal(false);
  });

  it("does not move back when the network has moved on since it was asked", async () => {
    // The race: answers said 15, a transaction committed 16 everywhere since
    const h = host(doc("16-b"), [[doc("16-b")], [doc("16-b")], [doc("16-b")]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a"), doc("16-b"), "u1", 2);
    expect(gate.ok).to.equal(false);
    expect(h.asked).to.deep.equal([{ $streams: [ID], $umid: "u1" }]);
    expect(Locker.has(ID)).to.equal(false);
  });

  it("does not move back when its own copy moved after the comparison", async () => {
    const h = host(doc("17-c"), [[doc("15-a")], [doc("15-a")], [doc("15-a")]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a"), doc("16-b"), "u1", 2);
    expect(gate.ok).to.equal(false);
    expect(h.asked).to.have.length(0);
    expect(Locker.has(ID)).to.equal(false);
  });

  it("moves a node that is really ahead back, holding the lock until written", async () => {
    const h = host(doc("16-b"), [[doc("15-a")], [doc("15-a")], [doc("15-a")]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a"), doc("16-b"), "u1", 2);
    expect(gate.ok).to.equal(true);
    expect(Locker.holder(ID)).to.equal("spi-back:u1");
    gate.release();
    expect(Locker.has(ID)).to.equal(false);
  });

  it("leaves a stream a live transaction holds for the next check", async () => {
    Locker.hold(ID, "other");
    const h = host(doc("16-b"), [[doc("15-a")], [doc("15-a")], [doc("15-a")]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a"), doc("16-b"), "u1", 2);
    expect(gate.ok).to.equal(false);
    expect(h.asked).to.have.length(0);
    expect(Locker.holder(ID)).to.equal("other");
  });

  it("uses the lock the transaction it runs for already holds, and leaves it held", async () => {
    Locker.hold(ID, "u1");
    const h = host(doc("16-b"), [[doc("15-a")], [doc("15-a")], [doc("15-a")]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a"), doc("16-b"), "u1", 2);
    expect(gate.ok).to.equal(true);
    gate.release();
    expect(Locker.holder(ID)).to.equal("u1");
  });

  it("locks a :stream meta under its stream and a contract data document as a declared writer does", async () => {
    const data = "wallet:data";
    const key = ActiveDefinitions.contractDataLockForm(data);
    const h = host(doc("16-b", data), [[doc("15-a", data)], [doc("15-a", data)]]);
    const gate = await Endpoints.spiMayRewrite(h, doc("15-a", data), doc("16-b", data), "u1", 2);
    expect(gate.ok).to.equal(true);
    expect(Locker.holder(key)).to.equal("spi-back:u1");
    gate.release();
    const m = host(doc("16-b", `${ID}:stream`), [[doc("16-b", `${ID}:stream`)], [doc("16-b", `${ID}:stream`)]]);
    await Endpoints.spiMayRewrite(m, doc("15-a", `${ID}:stream`), doc("16-b", `${ID}:stream`), "u1", 2);
    expect(m.asked).to.deep.equal([{ $streams: [ID, `${ID}:stream`], $umid: "u1" }]);
  });
});
