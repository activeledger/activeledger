import { expect } from "chai";
import "mocha";
import { EventEmitter } from "events";
import { ActiveOptions } from "@activeledger/activeoptions";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { ReadLock } from "../packages/protocol/src/protocol/readlock";
import { Shared } from "../packages/protocol/src/protocol/shared";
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

  const run = async (
    loaded: any,
    written: any,
    namespace = "other",
    opts: { metaId?: string; build?: number; meta?: any; all?: boolean; shared?: Shared } = {}
  ) => {
    const raised: any[] = [];
    const updater: any = Object.create(StreamUpdater.prototype);
    updater.entry = {
      $umid: "u".repeat(64),
      $datetime: "2026-06-01T12:00:00.000Z",
      $tx: { $namespace: namespace },
    };
    const meta =
      "meta" in opts
        ? opts.meta
        : { _id: opts.metaId ?? `${loaded?._id ?? "s"}:stream`, ...(loaded ? { _rev: "1-a" } : {}) };
    updater.streams = [{ state: written, ...(meta ? { meta } : {}), volatile: { _id: "s:volatile" } }];
    updater.docs = [];
    updater.refStreams = { new: [], updated: [] };
    updater.shared = {
      raiseLedgerError: (code: number, error: Error) => raised.push({ code, message: error.message }),
      // As Shared.filterPrefix: no suffix, and an id longer than 64 loses its prefix
      filterPrefix: opts.shared
        ? opts.shared.filterPrefix.bind(opts.shared)
        : (id: string) => {
            const stream = id.split(":")[0];
            return stream.length > 64 ? stream.slice(-64) : stream;
          },
      assumedVirtualPrefix: "",
    };
    const loadedList = (loaded ? [{ state: loaded, meta: { _id: `${loaded._id}:stream` } }] : []) as any;
    const locks = ReadLock.snapshot(loadedList);
    const owners = ReadLock.owners(loadedList);
    updater.virtualMachine = {
      getEvents: () => [],
      getLoadedLocks: () => locks,
      getLoadedOwners: () => owners,
    };
    updater.detectCollisions = async () => undefined;
    const before = ActiveOptions.get<number>("build", 0);
    ActiveOptions.set("build", opts.build ?? ReadLock.BUILD);
    try {
      await updater.processStreams();
    } catch {
      // The fixture is thin; only the guard's verdict matters
    } finally {
      ActiveOptions.set("build", before);
    }
    return opts.all ? raised : raised.filter((r) => r.code === 1239);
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

  // A 64 character stream id, and the same id with a virtual prefix
  const ID = "a".repeat(64);
  const PREFIXED = `zz${ID}`;
  const BELOW = ReadLock.BUILD - 1;

  for (const build of [ReadLock.BUILD, BELOW]) {
    describe(`a state id written in prefixed form (build ${build})`, () => {
      it("refuses an identity that also loses its namespace", async () => {
        const { namespace, ...rest } = IDENTITY;
        const raised = await run({ ...IDENTITY, _id: ID }, { ...rest, _id: PREFIXED }, "other", { build });
        expect(raised).to.have.length(1);
        expect(raised[0].message).to.contain("namespace");
      });

      it("refuses a contract stream that loses namespace or compiled, or changes identity", async () => {
        for (const change of [{ namespace: undefined }, { compiled: undefined }, { identity: "someone" }]) {
          const raised = await run(
            { ...CONTRACT, _id: ID },
            { ...CONTRACT, ...change, _id: PREFIXED },
            "other",
            { build }
          );
          expect(raised, JSON.stringify(change)).to.have.length(1);
        }
      });

      it("lets an ordinary change through", async () => {
        expect(
          await run({ ...IDENTITY, _id: ID }, { ...IDENTITY, _id: ID, balance: 2 }, "other", { build })
        ).to.deep.equal([]);
      });

      it("lets the default namespace change it", async () => {
        const { namespace, ...rest } = IDENTITY;
        expect(
          await run({ ...IDENTITY, _id: ID }, { ...rest, _id: PREFIXED }, "default", { build })
        ).to.deep.equal([]);
      });
    });
  }

  it("lets a stream through whose meta id is prefixed after the prefix map has both forms", async () => {
    const shared = new Shared(false, {} as any, {} as any, null as any);
    shared.filterPrefix(PREFIXED);
    const raised = await run({ ...IDENTITY, _id: ID }, { ...IDENTITY, _id: ID, balance: 2 }, "other", {
      build: BELOW,
      metaId: `${PREFIXED}:stream`,
      shared,
    });
    expect(raised).to.deep.equal([]);
  });

  // At the read lock build level the lock check refuses this first (1238)
  it("refuses a prefixed state id when the meta id is prefixed too, below the read lock build", async () => {
    const { namespace, ...rest } = IDENTITY;
    const raised = await run({ ...IDENTITY, _id: ID }, { ...rest, _id: PREFIXED }, "other", {
      build: BELOW,
      metaId: `${PREFIXED}:stream`,
    });
    expect(raised).to.have.length(1);
  });

  it("refuses a stream that existed but whose ids match no loaded stream", async () => {
    const raised = await run({ ...IDENTITY }, { _id: "elsewhere", balance: 1 }, "other", {
      build: BELOW,
      metaId: "elsewhere:stream",
    });
    expect(raised).to.have.length(1);
    expect(raised[0].message).to.contain("was not loaded");
  });

  describe("a stream the transaction did not load", () => {
    const { namespace, ...plain } = IDENTITY;

    it("refuses a loaded identity whose meta revision was dropped and namespace removed", async () => {
      const raised = await run({ ...IDENTITY }, { ...plain, _id: "elsewhere" }, "other", {
        build: BELOW,
        meta: { _id: "elsewhere:stream" },
      });
      // The state still carries the loaded revision
      expect(raised).to.have.length(1);
    });

    it("refuses one whose state carries a revision, with no meta revision", async () => {
      const raised = await run(null, { _id: "elsewhere", _rev: "3-c", balance: 1 }, "other", {
        build: BELOW,
        meta: { _id: "elsewhere:stream" },
      });
      expect(raised).to.have.length(1);
    });

    it("refuses one exported without its meta", async () => {
      const raised = await run({ ...IDENTITY }, { _id: "elsewhere", balance: 1 }, "other", {
        build: BELOW,
        meta: undefined,
      });
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain("was not loaded");
    });

    it("lets a loaded stream exported without its meta through", async () => {
      expect(
        await run({ ...IDENTITY }, { ...IDENTITY, balance: 5 }, "other", { meta: undefined })
      ).to.deep.equal([]);
    });

    it("lets a stream created by this transaction without owner fields through", async () => {
      expect(
        await run(null, { _id: "fresh", balance: 1 }, "other", { meta: { _id: "fresh:stream" } })
      ).to.deep.equal([]);
    });

    it("refuses a stream created by this transaction with a namespace", async () => {
      expect(
        await run(null, { _id: "fresh", namespace: "x" }, "other", { meta: { _id: "fresh:stream" } })
      ).to.have.length(1);
    });

    it("lets the default namespace write it", async () => {
      expect(
        await run({ ...IDENTITY }, { _id: "elsewhere", _rev: "3-c" }, "default", { meta: undefined })
      ).to.deep.equal([]);
    });
  });

  for (const build of [ReadLock.BUILD, ReadLock.BUILD - 1]) {
    it(`refuses a loaded identity given contract and compiled (build ${build})`, async () => {
      const raised = await run(
        { ...IDENTITY },
        { ...IDENTITY, contract: { "0.0.1": "abc" }, compiled: { "0.0.1": "abc" } },
        "mine",
        { build }
      );
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain("compiled");
    });
  }

  for (const build of [ReadLock.BUILD, ReadLock.BUILD - 1]) {
    it(`refuses a state written under another stream's id and revision (build ${build})`, async () => {
      const raised = await run({ ...IDENTITY }, { ...IDENTITY, _id: "b", _rev: "5-b" }, "other", {
        build,
        meta: { _id: "s:stream", _rev: "1-a" },
        all: true,
      });
      expect(raised).to.have.length(1);
      expect(raised[0].message).to.contain("must name the same stream");
    });
  }

  it("refuses contract added to a loaded stream with namespace and compiled", async () => {
    const partial = { _id: "s", _rev: "1-a", namespace: "mine", compiled: { "0.0.1": "abc" } };
    const raised = await run({ ...partial }, { ...partial, contract: { "0.0.1": "abc" } });
    expect(raised).to.have.length(1);
    expect(raised[0].message).to.contain("contract");
  });

  it("refuses identity or locks added to a loaded identity", async () => {
    for (const change of [{ identity: "someone" }, { locks: { all: true } }]) {
      expect(await run({ ...IDENTITY }, { ...IDENTITY, ...change }), JSON.stringify(change)).to.have.length(1);
    }
  });

  it("lets a loaded stream keep a plain contract data field", async () => {
    const plain = { _id: "s", _rev: "1-a", contract: "agreement-1" };
    expect(await run({ ...plain }, { ...plain, contract: "agreement-2" })).to.deep.equal([]);
  });

  it("lets the default namespace give a loaded stream compiled", async () => {
    expect(
      await run({ ...IDENTITY }, { ...IDENTITY, contract: { a: 1 }, compiled: { a: 1 } }, "default")
    ).to.deep.equal([]);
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
