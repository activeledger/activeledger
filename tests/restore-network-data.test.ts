import { expect } from "chai";
import "mocha";
import { QuickRestore } from "../packages/restore/src/modules/quick-restore/quick-restore";

// What the neighbours answer for one stream: each node's document, or an empty
// array from a node that does not hold it (this one, in a restore), or an error.
describe("QuickRestore.handleNetworkData - the answers for one stream (Activerestore)", () => {
  const { Provider } = require("../packages/restore/src/modules/provider/provider");
  const saved: any = {};
  beforeEach(() => {
    saved.n = Provider.neighbourCount;
    saved.c = Provider.consensusReachedAmount;
    // Four nodes at 75%: two neighbours have to give the same document
    Provider.neighbourCount = 4;
    Provider.consensusReachedAmount = 75;
  });
  afterEach(() => {
    Provider.neighbourCount = saved.n;
    Provider.consensusReachedAmount = saved.c;
  });
  const handle = (answers: unknown[], stream: string, revision = "1-a") =>
    (QuickRestore as any).prototype.handleNetworkData.call({}, answers, { stream, revision }) as Promise<{
      documents: any[];
      contracts: any[];
      reason?: string;
    }>;

  it("takes an agreed answer and skips an empty one instead of failing the restore", async () => {
    const meta = { _id: "s1:stream", _rev: "1-a" };
    const { documents } = await handle([meta, [], undefined, null, { ...meta }], "s1:stream");
    expect(documents).to.deep.equal([meta]);
    expect((await handle([[]], "s1:stream")).documents).to.deep.equal([]);
  });

  it("skips an answer that is an error", async () => {
    const umid = { _id: "s1:umid", _rev: "1-a" };
    const { documents } = await handle([umid, { ...umid }, { _id: "s1:umid", error: "nope" }], "s1:umid");
    expect(documents.map((d: any) => d._id)).to.deep.equal(["s1:umid"]);
  });

  it("agrees on documents whatever the order of their keys", async () => {
    const { documents } = await handle([{ _id: "s1", _rev: "1-a", a: 1, b: 2 }, { b: 2, a: 1, _rev: "1-a", _id: "s1" }], "s1");
    expect(documents).to.have.length(1);
  });

  it("names why nothing was taken when the answers differ", async () => {
    const r = await handle([{ _id: "s1", _rev: "1-a", v: 1 }, { _id: "s1", _rev: "1-a", v: 2 }], "s1");
    expect(r.documents).to.deep.equal([]);
    expect(r.reason).to.equal("1 neighbour(s) gave the same document, 2 needed");
  });

  describe("with one vote needed (two nodes at 60%)", () => {
    beforeEach(() => {
      Provider.neighbourCount = 2;
      Provider.consensusReachedAmount = 60;
    });
    const one = { _id: "s1", _rev: "1-a", v: 1 };
    const two = { _id: "s1", _rev: "1-a", v: 2 };
    it("takes a single answer", async () => {
      expect((await handle([one], "s1")).documents).to.deep.equal([one]);
    });
    it("takes neither of two different answers", async () => {
      expect((await handle([one, two], "s1")).documents).to.deep.equal([]);
      expect((await handle([two, one], "s1")).documents).to.deep.equal([]);
    });
  });

  it("takes neither of two documents given by as many neighbours each", async () => {
    const one = { _id: "s1", _rev: "1-a", v: 1 };
    const two = { _id: "s1", _rev: "1-a", v: 2 };
    const r = await handle([one, { ...one }, two, { ...two }], "s1");
    expect(r.documents).to.deep.equal([]);
    expect(r.reason).to.contain("another document");
  });

  it("takes the document two neighbours gave over one another gave", async () => {
    const one = { _id: "s1", _rev: "1-a", v: 1 };
    const two = { _id: "s1", _rev: "1-a", v: 2 };
    expect((await handle([one, { ...one }, two], "s1")).documents).to.deep.equal([one]);
  });

  it("never asks for a volatile placeholder, the contract makes it again when it needs one", async () => {
    expect(await handle([{ _id: "s1", _rev: "1-a" }], "s1")).to.not.have.property("volatile");
  });

  it("returns contract streams for a later rebuild rather than rebuilding them as they arrive", async () => {
    const contract = { _id: "c1", _rev: "1-a", namespace: "ns", contract: { "0.0.1": {} }, compiled: "x" };
    const result = await handle([contract, { ...contract }], "c1");
    expect(result.contracts).to.deep.equal([contract]);
    expect(result.documents).to.have.length(1);
  });
});

describe("Helper.majority - volatile (Activerestore)", () => {
  it("leaves volatile documents out of what is synced", () => {
    const { Helper } = require("../packages/restore/src/modules/helper/helper");
    const node = { reference: "n", streams: [{ id: "s1", rev: "1-a" }, { id: "s1:volatile", rev: "1-b" }] };
    const won = Helper.majority([node, node], 1).map((w: any) => w.stream);
    expect(won).to.deep.equal(["s1"]);
  });
});
