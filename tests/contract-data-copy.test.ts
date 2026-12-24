import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { LevelMe } from "../packages/storage/src/levelme";

// A worker keeps one data document per contract. Each transaction gets an object
// of its own; the content is shared by one contract's readers, and a transaction that
// declares a write ($tx.$data) gets its own.
describe("The contract's data document each transaction gets (Activeprotocol)", () => {
  const wallet = path.join(__dirname, "network/contracts/race-wallet-contract.ts");
  const saved: any = {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-data-copy-"));

  before(() => {
    saved.build = ActiveOptions.get<any>("build", 0);
    saved.security = ActiveOptions.get<any>("security", {});
    ActiveOptions.set("build", 51300);
    ActiveOptions.set("security", {});
  });
  after(() => {
    ActiveOptions.set("build", saved.build);
    ActiveOptions.set("security", saved.security);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const stream = (id: string) => ({ meta: { _id: `${id}:stream`, _rev: "1-m" }, state: { _id: id, _rev: "1-s", balance: 1000 } });
  const newVm = () => new VirtualMachine("localhost:5259", {} as any, {} as any);
  const start = async (vm: VirtualMachine, umid: string, from: string, to: string, writeData: boolean, contractData: any, declare = writeData, location = wallet) => {
    await vm.initialise(
      {
        contractLocation: location,
        umid,
        date: new Date(0),
        remoteAddress: "127.0.0.1",
        signatures: {},
        readonly: {},
        key: 1,
        contractData,
        transaction: { $namespace: "ns", $contract: "c", $i: { [from]: {} }, $o: { [to]: { op: "transfer", amount: 1, writeData } }, ...(declare ? { $data: true } : {}) },
        inputs: [stream(from)],
        outputs: [stream(to)],
      } as any,
      "race"
    );
    await vm.vote({} as any, umid);
  };
  const contract = (vm: VirtualMachine, umid: string) => (vm as any).smartContracts[umid];
  // The document getContractData() gives inside the contract. A call from out here is answered
  // through the VM's wrapper, which copies what it returns
  const dataOf = (vm: VirtualMachine, umid: string) => contract(vm, umid).contractData;
  const exported = (vm: VirtualMachine, umid: string): any[] => vm.getActivityStreamsFromVM(umid) as any[];

  it("a transaction that reads the data stores the same state whichever order commits run in", async () => {
    const run = async (order: string[]) => {
      const vm = newVm();
      const cache = { _id: "c:data", _rev: "5-a", data: { transfers: 5 } };
      await start(vm, "reader", "w0", "w1", false, cache);
      await start(vm, "writer", "w2", "w3", true, cache);
      for (const umid of order) await vm.commit({} as any, false, umid);
      return {
        reader: exported(vm, "reader").map((s) => s.state).find((s) => s?._id === "w0"),
        written: exported(vm, "writer").find((s) => s._id === "c:data"),
      };
    };
    const first = await run(["reader", "writer"]);
    const last = await run(["writer", "reader"]);
    expect(first.reader.seenTransfers).to.equal(5);
    expect(first.written).to.deep.equal({ _id: "c:data", _rev: "5-a", data: { transfers: 6 } });
    expect(last).to.deep.equal(first);
  });

  it("what a declared writer edits in place reaches neither the worker's document nor another transaction", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    const before = JSON.stringify(cache);
    await start(vm, "reader", "w0", "w1", false, cache);
    await start(vm, "writer", "w2", "w3", true, cache);
    const own = dataOf(vm, "writer");
    own.data.fee.rate = 2;
    contract(vm, "writer").setContractData(own.data);

    expect(dataOf(vm, "writer").data.fee.rate).to.equal(2);
    expect(JSON.stringify(cache)).to.equal(before);
    expect(JSON.stringify(dataOf(vm, "reader"))).to.equal(before);
    expect(exported(vm, "writer").find((s) => s._id === "c:data").data).to.deep.equal({ fee: { rate: 2 } });
  });

  it("what an undeclared transaction replaces stays with that transaction", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    const before = JSON.stringify(cache);
    await start(vm, "one", "w0", "w1", false, cache);
    await start(vm, "two", "w2", "w3", false, cache);
    contract(vm, "one").setContractData({ fee: { rate: 3 } });
    dataOf(vm, "one")._rev = "0-changed";

    // It reads back what it set
    expect(dataOf(vm, "one").data).to.deep.equal({ fee: { rate: 3 } });
    expect(JSON.stringify(cache)).to.equal(before);
    expect(JSON.stringify(dataOf(vm, "two"))).to.equal(before);
  });

  it("LIMIT: what an undeclared transaction edits in place is seen by others in the worker, as before", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    await start(vm, "one", "w0", "w1", false, cache);
    await start(vm, "two", "w2", "w3", false, cache);
    dataOf(vm, "one").data.fee.rate = 2;
    // Stated in the contracts reference: declare $data, or make a deep copy before editing
    expect(dataOf(vm, "two").data.fee.rate).to.equal(2);
    // Not by a declared writer, nor after the worker reads the document again
    await start(vm, "writer", "w4", "w5", true, cache);
    expect(dataOf(vm, "writer").data.fee.rate).to.equal(1);
    expect(cache.data.fee.rate).to.equal(1);
    await start(vm, "next", "w6", "w7", false, JSON.parse(JSON.stringify(cache)));
    expect(dataOf(vm, "next").data.fee.rate).to.equal(1);
  });

  it("LIMIT: editing the shared content and then setting it, undeclared, is an edit in place", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { n: 1, fee: { rate: 1 } } };
    await start(vm, "one", "w0", "w1", false, cache);
    const d = dataOf(vm, "one").data;
    d.n++;
    contract(vm, "one").setContractData(d);
    await start(vm, "two", "w2", "w3", false, cache);
    expect(dataOf(vm, "two").data.n).to.equal(2);

    // A copy of the top level only still shares what is below it, a deep one does not
    await start(vm, "three", "w4", "w5", false, cache);
    const shallow = { ...dataOf(vm, "three").data };
    shallow.n = 9;
    shallow.fee.rate = 2;
    expect(dataOf(vm, "two").data).to.deep.equal({ n: 2, fee: { rate: 2 } });
    const deep = structuredClone(dataOf(vm, "three").data);
    deep.fee.rate = 3;
    contract(vm, "three").setContractData(deep);
    expect(dataOf(vm, "two").data).to.deep.equal({ n: 2, fee: { rate: 2 } });
    expect(cache.data).to.deep.equal({ n: 1, fee: { rate: 1 } });
  });

  it("the document is an ordinary object once used, also when the contract froze it first", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    for (const declare of [false, true]) {
      await start(vm, `plain${declare}`, "w0", "w1", false, cache, declare);
      const doc = dataOf(vm, `plain${declare}`);
      const data = doc.data;
      expect(Object.getOwnPropertyDescriptor(doc, "data")).to.deep.equal({ value: data, configurable: true, enumerable: true, writable: true });
      expect(Object.keys(doc)).to.deep.equal(["_id", "_rev", "data"]);

      await start(vm, `frozen${declare}`, "w2", "w3", false, cache, declare);
      const frozen = Object.freeze(dataOf(vm, `frozen${declare}`));
      expect(frozen.data).to.deep.equal({ fee: { rate: 1 } });
      expect(frozen.data).to.equal(frozen.data);
      expect(() => { frozen.data = {}; }).to.throw(TypeError);
    }
  });

  it("a field a contract stored beside data is given, and kept apart, as data is", async () => {
    const vm = newVm();
    // The whole document is stored, so a field added to it comes back on the next read
    await start(vm, "first", "w0", "w1", true, { _id: "", data: {} });
    dataOf(vm, "first").extra = { list: [1] };
    contract(vm, "first").setContractData({ transfers: 1 });
    const stored = exported(vm, "first").find((s) => s._id === "c:data");
    expect(stored).to.deep.equal({ _id: "c:data", data: { transfers: 1 }, extra: { list: [1] } });

    const cache = { ...stored, _rev: "1-a" };
    const before = JSON.stringify(cache);
    fs.mkdirSync(path.join(dir, "c"), { recursive: true });
    fs.writeFileSync(path.join(dir, "c/other@1.0.0.js"), `module.exports = require(${JSON.stringify(wallet)});`);
    await start(vm, "reader", "w2", "w3", false, cache);
    await start(vm, "writer", "w4", "w5", true, cache);
    await start(vm, "other", "w6", "w7", false, cache, false, path.join(dir, "c/other@1.0.0.js"));
    expect(Object.keys(dataOf(vm, "reader"))).to.deep.equal(Object.keys(cache));
    dataOf(vm, "writer").extra.list.push(2);
    expect(JSON.stringify(dataOf(vm, "reader"))).to.equal(before);
    dataOf(vm, "reader").extra.list.push(3);
    expect(dataOf(vm, "writer").extra.list).to.deep.equal([1, 2]);
    expect(JSON.stringify(dataOf(vm, "other"))).to.equal(before);
    expect(JSON.stringify(cache)).to.equal(before);
  });

  it("an edit in place never reaches another contract that goes by the same name in its namespace", async () => {
    const vm = newVm();
    const cache = { _id: "notebook:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    // One contract per file, whatever its version
    const files = ["a/one@1.0.0.js", "a/one@2.0.0.js", "b/two@1.0.0.js"].map((name) => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `module.exports = require(${JSON.stringify(wallet)});`);
      return file;
    });
    await start(vm, "a1", "w0", "w1", false, cache, false, files[0]);
    await start(vm, "a2", "w2", "w3", false, cache, false, files[1]);
    await start(vm, "b", "w4", "w5", false, cache, false, files[2]);
    dataOf(vm, "a1").data.fee.rate = 2;
    expect(dataOf(vm, "a2").data.fee.rate).to.equal(2);
    expect(dataOf(vm, "b").data.fee.rate).to.equal(1);
    expect(cache.data.fee.rate).to.equal(1);
  });

  it("a declared writer that never commits leaves the next reader the stored data", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { transfers: 5 } };
    await start(vm, "writer", "w0", "w1", true, cache);
    dataOf(vm, "writer").data.transfers = 50;
    await vm.commit({} as any, false, "writer");
    vm.destroy("writer");
    await start(vm, "reader", "w2", "w3", false, cache);
    await vm.commit({} as any, false, "reader");
    expect(exported(vm, "reader").map((s) => s.state).find((s) => s?._id === "w2").seenTransfers).to.equal(5);
    expect(cache).to.deep.equal({ _id: "c:data", _rev: "5-a", data: { transfers: 5 } });
  });

  it("the worker's note that a contract has no data yet stays as it is", async () => {
    const vm = newVm();
    const cache = { _id: "", data: {} };
    await start(vm, "one", "w0", "w1", true, cache);
    await vm.commit({} as any, false, "one");
    expect(exported(vm, "one").find((s) => s._id === "c:data").data).to.deep.equal({ transfers: 1 });
    expect(cache).to.deep.equal({ _id: "", data: {} });
  });

  for (const declare of [false, true]) it(`${declare ? "a declared writer" : "a reader"} gets exactly what a read from storage gives`, async () => {
    const vm = newVm();
    const db = new LevelMe(dir + path.sep, `data${declare}`, "level", true);
    await start(vm, "writer", "w0", "w1", false, { _id: "", data: {} });
    // Values a contract can hand over whose stored form is not the value itself
    contract(vm, "writer").setContractData({
      when: new Date(0),
      missing: undefined,
      nan: NaN,
      zero: -0,
      list: [1, undefined, { deep: [null, true] }],
      call: () => 1,
      text: "\u00e9\u2028\ud83d\ude00\ud800",
      custom: { toJSON: () => ({ amount: "10" }) },
      own: JSON.parse('{"__proto__":{"a":1}}'),
    });
    const doc = exported(vm, "writer").find((s) => s._id === "c:data");
    await db.bulkDocs([doc], { new_edits: true } as any);

    const cache = await db.get("c:data");
    await start(vm, "reader", "w2", "w3", false, cache, declare);
    const given = dataOf(vm, "reader");
    const fresh = await db.get("c:data");
    expect(given).to.not.equal(cache);
    expect(given).to.deep.equal(fresh);
    // Key order too
    expect(JSON.stringify(given)).to.equal(JSON.stringify(fresh));
    expect(given.data.when).to.equal("1970-01-01T00:00:00.000Z");
  });

  for (const declare of [true, false]) it(`a contract with a constructor of its own, ${declare ? "declared" : "undeclared"}, is not given the worker's document itself`, async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } as any };
    const kept = cache.data;
    const before = JSON.stringify(cache);
    await vm.initialise(
      {
        contractLocation: path.join(__dirname, "network/contracts/own-constructor-contract.ts"),
        umid: "own", date: new Date(0), remoteAddress: "127.0.0.1", signatures: {}, readonly: {}, key: 1, contractData: cache,
        transaction: { $namespace: "ns", $contract: "c", $i: { w2: {} }, $o: { w3: {} }, ...(declare ? { $data: true } : {}) },
        inputs: [stream("w2")], outputs: [stream("w3")],
      } as any,
      "own"
    );
    expect(dataOf(vm, "own")._rev).to.equal("0-changed");
    expect(dataOf(vm, "own").data.replaced.added).to.equal(true);

    // The kept document has its id, its revision and its content object
    expect(cache._id).to.equal("c:data");
    expect(cache._rev).to.equal("5-a");
    expect(cache.data).to.equal(kept);
    expect(JSON.stringify(cache)).to.equal(before);
  });

  // Counts the copies made of a document's content (JSON.stringify calls toJSON once each time)
  const counted = (doc: any) => {
    const count = { copies: 0 };
    Object.defineProperty(doc, "toJSON", { enumerable: false, value: function () { count.copies++; return { ...this }; } });
    return count;
  };

  it("makes no copy for a transaction that never uses the data", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { transfers: 5 } };
    const count = counted(cache.data);
    await vm.initialise(
      {
        contractLocation: path.join(__dirname, "network/contracts/returner-contract.ts"),
        umid: "none", date: new Date(0), remoteAddress: "127.0.0.1", signatures: {}, readonly: {}, key: 1, contractData: cache,
        transaction: { $namespace: "ns", $contract: "c", $i: { w0: {} }, $o: { w1: { message: "hello" } } },
        inputs: [stream("w0")], outputs: [stream("w1")],
      } as any,
      "returner"
    );
    await vm.vote({} as any, "none");
    await vm.commit({} as any, false, "none");
    expect(exported(vm, "none").map((s) => s.state.message)).to.deep.equal(["hello"]);
    expect(vm.getNewContractData("none")).to.not.be.ok;
    expect(count.copies).to.equal(0);
  });

  it("a declared writer makes one copy, at first use, of the document it started with", async () => {
    const vm = newVm();
    const db = new LevelMe(dir + path.sep, "lazy", "level", true);
    await db.bulkDocs([{ _id: "c:data", data: { transfers: 5 } }] as any, { new_edits: true } as any);
    const stored = await db.get("c:data");
    const cache = await db.get("c:data");
    const count = counted(cache.data);
    const worker: any = { latest: cache };
    await start(vm, "one", "w0", "w1", false, worker.latest, true);
    expect(count.copies).to.equal(0);
    // The worker's entry is replaced before the first use
    worker.latest = { _id: "c:data", _rev: "9-z", data: { transfers: 9 } };
    await vm.commit({} as any, false, "one");
    expect(count.copies).to.equal(1);
    expect(dataOf(vm, "one")).to.deep.equal(stored);
    expect(dataOf(vm, "one")).to.equal(dataOf(vm, "one"));
    expect(count.copies).to.equal(1);
    expect(exported(vm, "one").map((s) => s.state).find((s) => s?._id === "w0").seenTransfers).to.equal(5);
  });

  it("the readers of a large document share one copy, a declared writer makes its own", async () => {
    const vm = newVm();
    const data: any = {};
    for (let i = 0; i < 12000; i++) data[i.toString(16).padStart(64, "0")] = { balance: i * 1.5, open: true };
    const cache = { _id: "c:data", _rev: "5-a", data };
    const text = JSON.stringify(cache);
    expect(text.length).to.be.greaterThan(1024 * 1024);
    const count = counted(data);
    let first: any;
    for (let i = 0; i < 50; i++) {
      await start(vm, `r${i}`, `a${i}`, `b${i}`, false, cache);
      await vm.commit({} as any, false, `r${i}`);
      first = first || dataOf(vm, "r0").data;
      expect(dataOf(vm, `r${i}`).data).to.equal(first);
    }
    expect(count.copies).to.equal(1);

    await start(vm, "writer", "w0", "w1", true, cache);
    const given = dataOf(vm, "writer");
    expect(JSON.stringify(given)).to.equal(text);
    given.data["0".repeat(64)].balance = -1;
    await vm.commit({} as any, false, "writer");
    expect(count.copies).to.equal(2);
    expect(first["0".repeat(64)].balance).to.equal(0);
  });
});
