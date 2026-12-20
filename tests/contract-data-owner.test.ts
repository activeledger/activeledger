import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";

// From CONTRACT_DATA_BUILD a contract's data document is only written under
// its own contract id.
describe("Commit guard: contract data document (Activeprotocol)", () => {
  const CONTRACT = "c".repeat(64);
  const OTHER = "d".repeat(64);

  const run = async (dataId: any, opts: { build: number; contractId?: string | null; namespace?: string; $contract?: string; tx?: any; code?: number }) => {
    const raised: any[] = [];
    const updater: any = Object.create(StreamUpdater.prototype);
    updater.entry = {
      $umid: "u".repeat(64),
      $datetime: "2026-06-01T12:00:00.000Z",
      // Declared unless a test says otherwise (see the $data tests below)
      $tx: { $namespace: opts.namespace ?? "mine", $contract: opts.$contract ?? opts.contractId ?? CONTRACT, $data: true, ...(opts.tx ?? {}) },
    };
    updater.contractId = opts.contractId === null ? undefined : opts.contractId ?? CONTRACT;
    updater.streams = [{ _id: dataId, _rev: "1-a", data: { total: "10" } }];
    updater.docs = [];
    updater.refStreams = { new: [], updated: [] };
    updater.shared = {
      raiseLedgerError: (code: number, error: Error) => raised.push({ code, message: error.message }),
      filterPrefix: (id: string) => id,
      assumedVirtualPrefix: "",
    };
    updater.virtualMachine = { getEvents: () => [] };
    updater.detectCollisions = async () => undefined;
    const before = ActiveOptions.get<number>("build", 0);
    ActiveOptions.set("build", opts.build);
    try {
      await updater.processStreams();
    } catch {
      // The fixture is thin; only the guard's verdict matters
    } finally {
      ActiveOptions.set("build", before);
    }
    return { raised: raised.filter((r) => r.code === (opts.code ?? 1240)), docs: updater.docs.filter((d: any) => !String(d._id).endsWith(":umid")) };
  };

  describe(`from build ${StreamUpdater.CONTRACT_DATA_BUILD}`, () => {
    const build = StreamUpdater.CONTRACT_DATA_BUILD;

    it("writes the contract's own data document", async () => {
      const { raised, docs } = await run(`${CONTRACT}:data`, { build });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${CONTRACT}:data`]);
    });

    it("writes the data of a contract named by label under its id", async () => {
      const { raised, docs } = await run("CryptoTransfer:data", { build, contractId: "CryptoTransfer" });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal(["CryptoTransfer:data"]);
    });

    it("writes a label's data document under the contract id", async () => {
      const { raised, docs } = await run("label:data", { build });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${CONTRACT}:data`]);
    });

    it("refuses a data document under another contract's id", async () => {
      const { raised, docs } = await run(`${OTHER}:data`, { build });
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain("own data document");
      expect(docs).to.have.length(0);
    });

    it("refuses a data document under another contract's prefixed id", async () => {
      const { raised } = await run(`AL${OTHER}:data`, { build });
      expect(raised).to.have.length(1);
    });

    it("refuses a data document with another suffix", async () => {
      const { raised } = await run(`label:database`, { build });
      expect(raised).to.have.length(1);
    });
  });

  describe(`how setContractData names it, from build ${StreamUpdater.CONTRACT_DATA_BUILD}`, () => {
    const build = StreamUpdater.CONTRACT_DATA_BUILD;

    it("accepts a label longer than 64 characters, named by its first 64, and writes it under the label", async () => {
      const label = "L".repeat(70);
      const { raised, docs } = await run(`${label.substring(0, 64)}:data`, { build, contractId: label });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${label}:data`]);
    });

    it("accepts a contract id given with its version", async () => {
      const { raised, docs } = await run(`${CONTRACT}:data`, { build, contractId: CONTRACT, $contract: `${CONTRACT}@1.0.2` });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${CONTRACT}:data`]);
    });

    it("accepts a default namespace contract, named by its label", async () => {
      const { raised } = await run("setup:data", { build, contractId: null, $contract: "setup", namespace: "default" });
      expect(raised).to.have.length(0);
    });

    it("still refuses another contract's id from a long label", async () => {
      const label = "L".repeat(70);
      const { raised } = await run(`${OTHER}:data`, { build, contractId: label });
      expect(raised).to.have.length(1);
    });
  });

  describe(`ids that are not strings, from build ${StreamUpdater.CONTRACT_DATA_BUILD}`, () => {
    const build = StreamUpdater.CONTRACT_DATA_BUILD;

    it("refuses an object whose text is another contract's data id", async () => {
      const id = { toString: () => `${OTHER}:data`, indexOf: () => 64, split: () => [OTHER, "data"] };
      const { raised, docs } = await run(id, { build });
      expect(raised).to.have.length(1);
      expect(docs).to.have.length(0);
    });

    it("refuses an array", async () => {
      const { raised, docs } = await run([`${OTHER}:data`], { build });
      expect(raised).to.have.length(1);
      expect(docs).to.have.length(0);
    });

    it("refuses a number", async () => {
      const { raised, docs } = await run(42, { build });
      expect(raised).to.have.length(1);
      expect(docs).to.have.length(0);
    });

    it("refuses an empty id", async () => {
      const { raised } = await run("", { build });
      expect(raised).to.have.length(1);
    });
  });

  describe(`a write the transaction did not declare, from build ${StreamUpdater.CONTRACT_DATA_BUILD}`, () => {
    const build = StreamUpdater.CONTRACT_DATA_BUILD;
    const id = `${CONTRACT}:data`;

    it("is refused with 1241 and nothing is written", async () => {
      const { raised, docs } = await run(id, { build, tx: { $data: undefined }, code: 1241 });
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain("$tx.$data");
      expect(docs).to.have.length(0);
    });

    it("is refused when $data is anything but true", async () => {
      for (const $data of [false, "true", 1, {}]) {
        const { raised } = await run(id, { build, tx: { $data }, code: 1241 });
        expect(raised, String($data)).to.have.length(1);
      }
    });

    it("is written when the transaction names the data document in $o instead", async () => {
      const { raised, docs } = await run(id, { build, tx: { $data: undefined, $o: { [id]: {} } }, code: 1241 });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([id]);
    });

    it("is not excused by a $sigOnly entry for the data document, which takes no lock", async () => {
      const { raised } = await run(id, { build, tx: { $data: undefined, $o: { [id]: { $sigOnly: true } } }, code: 1241 });
      expect(raised).to.have.length(1);
    });

    it("is written when the data document is named in $o by a $stream alias or a prefixed id", async () => {
      for (const $o of [{ wallet: { $stream: id } }, { [`AL${id}`]: {} }]) {
        const { raised } = await run(id, { build, tx: { $data: undefined, $o }, code: 1241 });
        expect(raised, JSON.stringify($o)).to.have.length(0);
      }
    });

    it("is not excused by naming another contract's data document in $o", async () => {
      const { raised } = await run(id, { build, tx: { $data: undefined, $o: { [`${OTHER}:data`]: {} } }, code: 1241 });
      expect(raised).to.have.length(1);
    });

    it("is written below the build level, as 5.12 nodes do", async () => {
      const { raised, docs } = await run(id, { build: build - 99, tx: { $data: undefined }, code: 1241 });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([id]);
    });
  });

  describe("below the build level", () => {
    const build = StreamUpdater.CONTRACT_DATA_BUILD - 99;

    it("writes a label's document under the contract id with its suffix, as 5.12 nodes do", async () => {
      const { raised, docs } = await run("label:data", { build });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${CONTRACT}:data`]);
    });

    it("writes the document under the id given, as 5.12 nodes do", async () => {
      const { raised, docs } = await run(`${OTHER}:data`, { build });
      expect(raised).to.have.length(0);
      expect(docs.map((d: any) => d._id)).to.deep.equal([`${OTHER}:data`]);
    });
  });
});
