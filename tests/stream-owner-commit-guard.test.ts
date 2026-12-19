import { expect } from "chai";
import "mocha";
import { EventEmitter } from "events";
import { ActiveOptions } from "@activeledger/activeoptions";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { ReadLock } from "../packages/protocol/src/protocol/readlock";
import { Activity } from "../packages/contracts/src/stream";

// Who owns a stream (an identity's namespace; a contract stream's namespace,
// owner, code and locks) is only changed by a default-namespace transaction.
// The commit compares what is about to be written with the state the stream
// was loaded with.
describe("Commit guard: stream owner fields (Activeprotocol)", () => {
  const IDENTITY = { _id: "s", _rev: "1-a", namespace: "mine", balance: 1 };
  const CONTRACT = {
    _id: "s",
    _rev: "1-a",
    namespace: "mine",
    identity: "owner",
    contract: { "0.0.1": "abc" },
    compiled: { "0.0.1": "abc" },
    locks: { all: false },
  };

  const run = async (loaded: any, written: any, namespace = "other") => {
    const raised: any[] = [];
    const updater: any = Object.create(StreamUpdater.prototype);
    updater.entry = {
      $umid: "u".repeat(64),
      $datetime: "2026-06-01T12:00:00.000Z",
      $tx: { $namespace: namespace },
    };
    updater.streams = [{ state: written, meta: { _id: "s:stream", ...(loaded ? { _rev: "1-a" } : {}) }, volatile: { _id: "s:volatile" } }];
    updater.docs = [];
    updater.refStreams = { new: [], updated: [] };
    updater.shared = {
      raiseLedgerError: (code: number, error: Error) => raised.push({ code, message: error.message }),
      filterPrefix: (id: string) => id,
      assumedVirtualPrefix: "",
    };
    const loadedList = (loaded ? [{ state: loaded, meta: { _id: "s:stream" } }] : []) as any;
    const locks = ReadLock.snapshot(loadedList);
    const owners = ReadLock.owners(loadedList);
    updater.virtualMachine = {
      getEvents: () => [],
      getLoadedLocks: () => locks,
      getLoadedOwners: () => owners,
    };
    updater.detectCollisions = async () => undefined;
    const before = ActiveOptions.get<number>("build", 0);
    ActiveOptions.set("build", ReadLock.BUILD);
    try {
      await updater.processStreams();
    } catch {
      // The fixture is thin; only the guard's verdict matters
    } finally {
      ActiveOptions.set("build", before);
    }
    return raised.filter((r) => r.code === 1239);
  };

  it("refuses an identity whose namespace was changed by a contract outside the default namespace", async () => {
    const raised = await run({ ...IDENTITY }, { ...IDENTITY, namespace: "theirs", touched: true });
    expect(raised).to.have.length(1);
    expect(raised[0].message).to.contain("namespace");
  });

  it("refuses an identity whose namespace was removed", async () => {
    const { namespace, ...rest } = IDENTITY;
    expect(await run({ ...IDENTITY }, rest)).to.have.length(1);
  });

  it("refuses an identity given a namespace it did not have", async () => {
    const { namespace, ...rest } = IDENTITY;
    expect(await run(rest, { ...rest, namespace: "theirs" })).to.have.length(1);
  });

  it("lets other state changes through", async () => {
    expect(await run({ ...IDENTITY }, { ...IDENTITY, balance: 2 })).to.deep.equal([]);
  });

  it("lets the default namespace change an identity's namespace", async () => {
    expect(await run({ ...IDENTITY }, { ...IDENTITY, namespace: "new" }, "default")).to.deep.equal([]);
  });

  it("refuses a contract stream whose owner, code or locks were changed", async () => {
    for (const change of [
      { identity: "someone" },
      { contract: { "0.0.1": "abc", "0.0.2": "def" } },
      { compiled: {} },
      { locks: { all: true } },
    ]) {
      const raised = await run({ ...CONTRACT }, { ...CONTRACT, ...change });
      expect(raised, JSON.stringify(change)).to.have.length(1);
    }
  });

  for (const field of ["namespace", "compiled"]) {
    it(`refuses a stream created in the same transaction with ${field} set`, async () => {
      const raised = await run(null, { _id: "s", [field]: "x", other: 1 });
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain(field);
    });
  }

  for (const field of ["namespace", "compiled"]) {
    it(`refuses a stream created in the same transaction with no id yet and ${field} set`, async () => {
      expect(await run(null, { [field]: "x" })).to.have.length(1);
    });
  }

  it("lets a stream with no id yet through without owner fields", async () => {
    expect(await run(null, { other: 1 })).to.deep.equal([]);
  });

  it("lets a stream created in the same transaction through without owner fields", async () => {
    expect(await run(null, { _id: "s", contract: "x", identity: "y" })).to.deep.equal([]);
  });

  it("lets the default namespace create a stream with a namespace", async () => {
    expect(await run(null, { _id: "s", namespace: "new" }, "default")).to.deep.equal([]);
  });

  it("lets a stream that is not a contract stream change those fields", async () => {
    const plain = { _id: "s", _rev: "1-a", identity: "x", contract: "y" };
    expect(await run({ ...plain }, { ...plain, identity: "z", contract: "w" })).to.deep.equal([]);
  });
});

describe("Activity keeps its own copy of state (Activecontracts)", () => {
  const make = (state: any) =>
    new Activity("u", null, true, new EventEmitter(), { _id: "s:stream", _rev: "1-a" } as any, state, "u", false, "ns");

  it("is not changed through the state object it was loaded with", () => {
    const loaded: any = { _id: "s", _rev: "1-a", namespace: "mine" };
    const activity = make(loaded);
    loaded.namespace = "theirs";
    expect((activity as any).state.namespace).to.equal("mine");
    expect(activity.getState()).to.deep.include({ namespace: "mine" });
  });

  it("is not changed through an object after it was passed to setState", () => {
    const activity = make({ _id: "s", _rev: "1-a", namespace: "mine" });
    const update: any = { nested: { value: 1 } };
    activity.setState(update);
    update.nested.value = 2;
    expect((activity as any).state.nested.value).to.equal(1);
  });

  it("still strips namespace from a setState outside the default namespace", () => {
    const activity = make({ _id: "s", _rev: "1-a", namespace: "mine" });
    activity.setState({ namespace: "theirs", other: true } as any);
    expect((activity as any).state.namespace).to.equal("mine");
    expect((activity as any).state.other).to.equal(true);
  });
});
