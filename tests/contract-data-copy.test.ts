import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { LevelMe } from "../packages/storage/src/levelme";

// A worker keeps one data document per contract and hands it to every
// transaction. Each transaction works on its own copy of it.
describe("Each transaction gets its own copy of the contract's data (Activeprotocol)", () => {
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
  const start = async (vm: VirtualMachine, umid: string, from: string, to: string, writeData: boolean, contractData: any) => {
    await vm.initialise(
      {
        contractLocation: wallet,
        umid,
        date: new Date(0),
        remoteAddress: "127.0.0.1",
        signatures: {},
        readonly: {},
        key: 1,
        contractData,
        transaction: { $namespace: "ns", $contract: "c", $i: { [from]: {} }, $o: { [to]: { op: "transfer", amount: 1, writeData } } },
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

  it("a change to the copy reaches neither the worker's document nor another transaction", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    const before = JSON.stringify(cache);
    await start(vm, "one", "w0", "w1", false, cache);
    await start(vm, "two", "w2", "w3", false, cache);

    // In place, then replaced
    dataOf(vm, "one").data.fee.rate = 2;
    expect(dataOf(vm, "two").data.fee.rate).to.equal(1);
    contract(vm, "one").setContractData({ fee: { rate: 3 } });

    expect(JSON.stringify(cache)).to.equal(before);
    expect(dataOf(vm, "one").data.fee.rate).to.equal(3);
    expect(dataOf(vm, "two")).to.deep.equal(cache);
    await start(vm, "three", "w4", "w5", false, cache);
    expect(dataOf(vm, "three")).to.deep.equal(cache);
  });

  it("the worker's note that a contract has no data yet stays as it is", async () => {
    const vm = newVm();
    const cache = { _id: "", data: {} };
    await start(vm, "one", "w0", "w1", true, cache);
    await vm.commit({} as any, false, "one");
    expect(exported(vm, "one").find((s) => s._id === "c:data").data).to.deep.equal({ transfers: 1 });
    expect(cache).to.deep.equal({ _id: "", data: {} });
  });

  it("the copy is exactly what a read from storage gives", async () => {
    const vm = newVm();
    const db = new LevelMe(dir + path.sep, "data", "level", true);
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
    await start(vm, "reader", "w2", "w3", false, cache);
    const given = dataOf(vm, "reader");
    const fresh = await db.get("c:data");
    expect(given).to.not.equal(cache);
    expect(given).to.deep.equal(fresh);
    // Key order too
    expect(JSON.stringify(given)).to.equal(JSON.stringify(fresh));
    expect(given.data.when).to.equal("1970-01-01T00:00:00.000Z");
  });

  it("a contract with a constructor of its own is not given the worker's document", async () => {
    const vm = newVm();
    const cache = { _id: "c:data", _rev: "5-a", data: { fee: { rate: 1 } } };
    const before = JSON.stringify(cache);
    await start(vm, "first", "w0", "w1", false, cache);
    await vm.initialise(
      {
        contractLocation: path.join(__dirname, "network/contracts/own-constructor-contract.ts"),
        umid: "own", date: new Date(0), remoteAddress: "127.0.0.1", signatures: {}, readonly: {}, key: 1, contractData: cache,
        transaction: { $namespace: "ns", $contract: "c", $i: { w2: {} }, $o: { w3: {} } },
        inputs: [stream("w2")], outputs: [stream("w3")],
      } as any,
      "own"
    );
    await start(vm, "later", "w4", "w5", false, cache);

    // Its changes were made, to its own copy
    expect(dataOf(vm, "own")._rev).to.equal("0-changed");
    expect(dataOf(vm, "own").data).to.deep.equal({ replaced: { fee: { rate: 200 }, added: true } });
    expect(JSON.stringify(cache)).to.equal(before);
    expect(JSON.stringify(dataOf(vm, "first"))).to.equal(before);
    expect(JSON.stringify(dataOf(vm, "later"))).to.equal(before);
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

  it("makes one copy, at first use, of the document the transaction started with", async () => {
    const vm = newVm();
    const db = new LevelMe(dir + path.sep, "lazy", "level", true);
    await db.bulkDocs([{ _id: "c:data", data: { transfers: 5 } }] as any, { new_edits: true } as any);
    const stored = await db.get("c:data");
    const cache = await db.get("c:data");
    const count = counted(cache.data);
    const worker: any = { latest: cache };
    await start(vm, "one", "w0", "w1", false, worker.latest);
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

  it("copies a large document whole", async () => {
    const vm = newVm();
    const data: any = {};
    for (let i = 0; i < 12000; i++) data[i.toString(16).padStart(64, "0")] = { balance: i * 1.5, open: true };
    const cache = { _id: "c:data", _rev: "5-a", data };
    const text = JSON.stringify(cache);
    expect(text.length).to.be.greaterThan(1024 * 1024);
    await start(vm, "one", "w0", "w1", false, cache);
    const given = dataOf(vm, "one");
    expect(JSON.stringify(given)).to.equal(text);
    given.data["0".repeat(64)].balance = -1;
    expect(JSON.stringify(cache)).to.equal(text);
  });
});
