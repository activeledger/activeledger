import { expect } from "chai";
import "mocha";
import { Catchup, CatchupDeps, CatchupOptions, catchupLockKeys, repairGivenUp, umidDocStreams } from "../packages/network/src/network/catchup";
import { ActiveDefinitions } from "@activeledger/activedefinitions";

/**
 * The catch-up with fake neighbours: a node that missed commits adopts the tip
 * of each stream once, and only when a majority agrees, it is behind, and the
 * stream is not held by a transaction.
 */
describe("Catchup (a node finds the commits it missed)", () => {
  const options: CatchupOptions = { margin: 1000, cap: 50, pageSize: 3, concurrency: 2 };

  /** The network's index (what the one neighbour lists) and the streams it holds */
  let index: { umid: string; at: number }[];
  let networkDocs: { [id: string]: any };
  let umidStreams: { [umid: string]: string[] };
  let held: Set<string>;
  let local: { [id: string]: any };
  let rewrites: any[];
  let history: string[];
  let stored: string[];
  let indexed: Set<string>;
  let locked: Set<string>;
  let asked: { from: number; limit: number }[];
  let nodes: number; // neighbours answering the stream request
  let answerList: boolean;
  let failWrite: boolean;

  const deps = (): CatchupDeps => ({
    umidsSince: async (from, limit) => {
      asked.push({ from, limit });
      if (!answerList) return null;
      const rows = index.filter((r) => r.at >= from).sort((a, b) => a.at - b.at);
      return {
        rows: rows.slice(0, limit).map((r) => ({ umid: r.umid, timestamp: String(r.at) })),
        more: rows.length > limit,
      };
    },
    indexed: async () => indexed,
    holds: async (umid) => held.has(umid),
    adopt: async (umid) => {
      if (!umidStreams[umid]) return null;
      held.add(umid);
      return umidStreams[umid];
    },
    networkStreams: async (ids) =>
      Array.from({ length: nodes }, () => ids.map((id) => networkDocs[id]).filter(Boolean).map((d) => ({ ...d }))),
    consensusNeeded: () => 2,
    local: async (id) => local[id],
    rewrite: async (doc) => {
      if (failWrite) return false;
      rewrites.push(doc);
      local[doc._id] = doc;
      return true;
    },
    lock: (streams) => {
      if (streams.some((s) => locked.has(s))) return false;
      return true;
    },
    unlock: () => undefined,
    repairHistory: async (id, justStored) => {
      history.push(id);
      stored.push(...(justStored || []));
    },
    sleep: async () => undefined,
  });

  const stream = (id: string, rev: string) => {
    networkDocs[id] = { _id: id, _rev: rev };
    networkDocs[`${id}:stream`] = { _id: `${id}:stream`, _rev: rev };
  };

  beforeEach(() => {
    index = [];
    networkDocs = {};
    umidStreams = {};
    held = new Set();
    local = {};
    rewrites = [];
    history = [];
    stored = [];
    indexed = new Set();
    locked = new Set();
    asked = [];
    nodes = 3;
    answerList = true;
    failWrite = false;
  });

  const missed = (umid: string, at: number, streams: string[]) => {
    index.push({ umid, at });
    umidStreams[umid] = streams;
  };

  it("adopts a stream once however many commits it missed on it", async () => {
    stream("s1", "4-aaa");
    local["s1"] = { _id: "s1", _rev: "1-old" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "1-old" };
    missed("u2", 10000, ["s1"]);
    missed("u3", 10100, ["s1"]);
    missed("u4", 10200, ["s1"]);

    const result = (await new Catchup(deps(), options).run(10000))!;

    expect(result.missing).to.equal(3);
    expect(result.streams).to.equal(1);
    expect(result.rewritten).to.equal(1);
    expect(rewrites.map((d) => d._id)).to.deep.equal(["s1", "s1:stream"]);
    expect(history).to.deep.equal(["s1"]);
    expect(result.settled).to.equal(true);
  });

  it("looks from the start point less the margin, and pages through the index", async () => {
    for (let i = 0; i < 7; i++) missed(`u${i}`, 20000 + i, [`s${i}`]);
    for (let i = 0; i < 7; i++) {
      stream(`s${i}`, "2-x");
      local[`s${i}`] = { _id: `s${i}`, _rev: "1-y" };
      local[`s${i}:stream`] = { _id: `s${i}:stream`, _rev: "1-y" };
    }
    const result = (await new Catchup(deps(), options).run(20000))!;
    expect(asked[0].from).to.equal(19000);
    expect(asked.length).to.be.greaterThan(2);
    expect(result.scanned).to.equal(7);
    expect(result.rewritten).to.equal(7);
  });

  it("skips umids it already holds, and does nothing when it is in sync", async () => {
    stream("s1", "2-x");
    local["s1"] = { _id: "s1", _rev: "2-x" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "2-x" };
    missed("u1", 10000, ["s1"]);
    held.add("u1");
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.missing).to.equal(0);
    expect(rewrites).to.have.length(0);
    expect(result.settled).to.equal(true);
  });

  it("leaves a stream that is already at the network's revision alone", async () => {
    stream("s1", "3-x");
    local["s1"] = { _id: "s1", _rev: "3-x" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "3-x" };
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.current).to.equal(1);
    expect(rewrites).to.have.length(0);
    expect(history).to.have.length(0);
  });

  it("never moves a stream backwards", async () => {
    stream("s1", "2-x");
    local["s1"] = { _id: "s1", _rev: "5-z" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "5-z" };
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(rewrites).to.have.length(0);
    expect(result.current).to.equal(1);
  });

  it("leaves a different revision at the same position alone, as a fork", async () => {
    stream("s1", "3-x");
    local["s1"] = { _id: "s1", _rev: "3-other" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "3-other" };
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.forks).to.equal(1);
    expect(rewrites).to.have.length(0);
  });

  it("adopts a stream this node does not have at all", async () => {
    stream("s1", "1-x");
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(rewrites.map((d) => d._id)).to.deep.equal(["s1", "s1:stream"]);
    expect(result.rewritten).to.equal(1);
  });

  it("does not decide on too few answers, and says it is not settled", async () => {
    nodes = 1; // 2 needed
    stream("s1", "4-x");
    local["s1"] = { _id: "s1", _rev: "1-old" };
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(rewrites).to.have.length(0);
    expect(result.undecided).to.equal(1);
    expect(result.settled).to.equal(false);
  });

  it("leaves a stream a transaction holds for the next run", async () => {
    stream("s1", "4-x");
    local["s1"] = { _id: "s1", _rev: "1-old" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "1-old" };
    missed("u1", 10000, ["s1"]);
    locked.add("s1");
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(rewrites).to.have.length(0);
    expect(result.settled).to.equal(false);
    // the next run, when it is free
    locked.clear();
    held.delete("u1");
    const again = (await new Catchup(deps(), options).run(10000))!;
    expect(again.rewritten).to.equal(1);
    expect(again.settled).to.equal(true);
  });

  it("does not settle when a write fails, and a second run finishes it", async () => {
    stream("s1", "4-x");
    local["s1"] = { _id: "s1", _rev: "1-old" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "1-old" };
    missed("u1", 10000, ["s1"]);
    failWrite = true;
    const first = (await new Catchup(deps(), options).run(10000))!;
    expect(first.settled).to.equal(false);
    failWrite = false;
    held.delete("u1");
    const second = (await new Catchup(deps(), options).run(10000))!;
    expect(second.settled).to.equal(true);
    expect(local["s1"]._rev).to.equal("4-x");
  });

  it("does not settle when a umid could not be fetched", async () => {
    index.push({ umid: "ghost", at: 10000 });
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.missing).to.equal(1);
    expect(result.settled).to.equal(false);
  });

  it("stops at the cap and says so, without settling", async () => {
    for (let i = 0; i < 10; i++) {
      missed(`u${i}`, 10000 + i, [`s${i}`]);
      stream(`s${i}`, "2-x");
    }
    const result = (await new Catchup(deps(), { ...options, cap: 4 })).run(10000);
    const r = (await result)!;
    expect(r.capped).to.equal(true);
    expect(r.missing).to.equal(4);
    expect(r.settled).to.equal(false);
  });

  it("does nothing when no neighbour can list its umids", async () => {
    answerList = false;
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.unavailable).to.equal(true);
    expect(result.settled).to.equal(false);
    expect(rewrites).to.have.length(0);
  });

  it("does not settle when a later page could not be listed", async () => {
    for (let i = 0; i < 7; i++) {
      missed(`u${i}`, 10000 + i, [`s${i}`]);
      stream(`s${i}`, "2-x");
    }
    const d = deps();
    let pages = 0;
    const run = (await new Catchup(
      { ...d, umidsSince: async (from, limit) => (++pages > 1 ? null : d.umidsSince(from, limit)) },
      options
    ).run(10000))!;
    expect(run.scanned).to.equal(3);
    expect(run.unavailable).to.equal(false);
    expect(run.settled).to.equal(false);
  });

  it("tells the history walk which umids this run stored itself", async () => {
    stream("s1", "4-aaa");
    missed("u2", 10000, ["s1"]);
    missed("u3", 10100, ["s1"]);
    held.add("u3");
    await new Catchup(deps(), options).run(10000);
    expect(history).to.deep.equal(["s1"]);
    expect(stored).to.deep.equal(["u2"]);
  });

  it("takes an indexed umid as held only for rows older than the point it is given", async () => {
    // Both in this node's index, neither document held
    missed("old", 10000, []);
    missed("new", 20000, []);
    indexed = new Set(["old", "new"]);
    const result = (await new Catchup(deps(), options).run(10000, 20000))!;
    expect(result.scanned).to.equal(2);
    expect(result.missing).to.equal(1);
    expect(held.has("new")).to.equal(true);
    expect(held.has("old")).to.equal(false);
  });

  it("repairs several streams, a few at a time", async () => {
    for (let i = 0; i < 6; i++) {
      missed(`u${i}`, 10000 + i, [`s${i}`]);
      stream(`s${i}`, "2-x");
    }
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.rewritten).to.equal(6);
    expect(history.sort()).to.deep.equal(["s0", "s1", "s2", "s3", "s4", "s5"]);
  });

  it("never runs beside itself", async () => {
    missed("u1", 10000, ["s1"]);
    stream("s1", "2-x");
    const c = new Catchup(deps(), options);
    const first = c.run(10000);
    expect(c.busy).to.equal(true);
    expect(await c.run(10000)).to.equal(null);
    await first;
    expect(c.busy).to.equal(false);
  });

  it("a second run straight after does nothing more", async () => {
    stream("s1", "4-x");
    local["s1"] = { _id: "s1", _rev: "1-old" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "1-old" };
    missed("u1", 10000, ["s1"]);
    const c = new Catchup(deps(), options);
    await c.run(10000);
    const n = rewrites.length;
    const again = (await c.run(10000))!;
    expect(rewrites.length).to.equal(n);
    expect(again.missing).to.equal(0);
    expect(again.settled).to.equal(true);
  });
  describe("repairGivenUp (a node that answered IBL01 on a transaction the others committed)", () => {
    const delays = [1, 1, 1];

    it("adopts the transaction's streams and the contract data document it wrote", async () => {
      stream("w0", "11-new");
      stream("w1", "11-new");
      networkDocs["c:data"] = { _id: "c:data", _rev: "21-new" };
      for (const id of ["w0", "w0:stream", "w1", "w1:stream"]) local[id] = { _id: id, _rev: "10-old" };
      local["c:data"] = { _id: "c:data", _rev: "20-old" };
      umidStreams["u1"] = ["w0", "w1"];
      const result = (await repairGivenUp(deps(), "u1", ["c:data"], delays))!;
      expect(result.settled).to.equal(true);
      expect(rewrites.map((d) => d._id).sort()).to.deep.equal(["c:data", "w0", "w0:stream", "w1", "w1:stream"]);
      expect(held.has("u1")).to.equal(true);
      // the data document has no :stream meta and no history to walk
      expect(history.sort()).to.deep.equal(["w0", "w1"]);
    });

    it("writes nothing when this node ran the transaction itself", async () => {
      stream("w0", "11-new");
      local["w0"] = { _id: "w0", _rev: "11-new" };
      local["w0:stream"] = { _id: "w0:stream", _rev: "11-new" };
      umidStreams["u1"] = ["w0"];
      held.add("u1");
      const result = (await repairGivenUp(deps(), "u1", [], delays))!;
      expect(result.current).to.equal(1);
      expect(rewrites).to.have.length(0);
    });

    it("still adopts the streams when SPI already backfilled the umid but not its streams", async () => {
      stream("w0", "11-new");
      for (const id of ["w0", "w0:stream"]) local[id] = { _id: id, _rev: "10-old" };
      umidStreams["u1"] = ["w0"];
      held.add("u1");
      const result = (await repairGivenUp(deps(), "u1", [], delays))!;
      expect(result.rewritten).to.equal(1);
      expect(local["w0"]._rev).to.equal("11-new");
    });

    it("does nothing when the network never commits it", async () => {
      expect(await repairGivenUp(deps(), "lost", ["c:data"], delays)).to.equal(null);
      expect(rewrites).to.have.length(0);
    });

    it("waits for a stream this node still holds, then adopts it on a later look", async () => {
      stream("w0", "11-new");
      for (const id of ["w0", "w0:stream"]) local[id] = { _id: id, _rev: "10-old" };
      umidStreams["u1"] = ["w0"];
      locked.add("w0");
      let looks = 0;
      const d = deps();
      const result = await repairGivenUp(
        {
          ...d,
          sleep: async (ms) => {
            // the transaction holding it finishes before the second look
            if (ms && ++looks === 2) locked.clear();
          },
        },
        "u1",
        [],
        delays
      );
      expect(result?.settled).to.equal(true);
      expect(local["w0"]._rev).to.equal("11-new");
      expect(looks).to.equal(2);
    });

    it("never moves the contract data document backwards", async () => {
      networkDocs["c:data"] = { _id: "c:data", _rev: "21-net" };
      local["c:data"] = { _id: "c:data", _rev: "22-mine" };
      umidStreams["u1"] = [];
      const result = (await repairGivenUp(deps(), "u1", ["c:data"], delays))!;
      expect(result.current).to.equal(1);
      expect(rewrites).to.have.length(0);
    });
  });
  describe("catchupLockKeys (the catch-up and a live writer exclude each other)", () => {
    const contract = "1b8ceeb716a05f5de7e4883e61ef7ebd21a09511f5fc463057d8b998cd911334";
    it("holds a contract data document under the key a declared writer takes", () => {
      const tx = { $namespace: "wallets", $contract: `${contract}@1.0.0`, $data: true, $i: { a: {} }, $o: { b: {} } };
      const writer = ActiveDefinitions.transactionLockKeys(tx);
      const [key] = catchupLockKeys([ActiveDefinitions.contractDataId(tx.$contract)!]);
      expect(writer).to.include(key);
      expect(key).to.not.equal(`${contract}:data`);
    });
    it("a short contract name too", () => {
      const tx = { $namespace: "wallets", $contract: "wallet", $data: true, $i: { a: {} }, $o: { b: {} } };
      expect(ActiveDefinitions.transactionLockKeys(tx)).to.include(catchupLockKeys(["wallet:data"])[0]);
    });
    it("leaves stream ids as they are", () => {
      expect(catchupLockKeys(["s1", `${contract}`])).to.deep.equal(["s1", contract]);
    });
  });
  describe("umidDocStreams (what the catch-up adopts for a missed umid)", () => {
    const doc = (tx: any) => ({
      _id: "u1:umid",
      umid: { $umid: "u1", $tx: tx },
      streams: { new: [{ id: "n1" }], updated: [{ id: "s1", prev: "u0" }, { id: "s1" }] },
    });
    it("adds the contract data document a declared writer wrote", () => {
      const ids = umidDocStreams(doc({ $namespace: "wallets", $contract: "wallet@1.0.0", $data: true }));
      expect(ids).to.deep.equal(["n1", "s1", "wallet:data"]);
    });
    it("not for a contract that did not declare it, nor in the default namespace", () => {
      expect(umidDocStreams(doc({ $namespace: "wallets", $contract: "wallet" }))).to.deep.equal(["n1", "s1"]);
      expect(umidDocStreams(doc({ $namespace: "default", $contract: "wallet", $data: true }))).to.deep.equal([
        "n1",
        "s1",
      ]);
    });
    it("copes with a document without streams or a transaction", () => {
      expect(umidDocStreams(undefined)).to.deep.equal([]);
      expect(umidDocStreams({ streams: { updated: [{ id: "" }, {}] } })).to.deep.equal([]);
    });
  });
  describe("rewriting under the lock", () => {
    it("does not write over a copy that moved on between the comparison and the lock", async () => {
      stream("s1", "5-net");
      local["s1"] = { _id: "s1", _rev: "4-old" };
      local["s1:stream"] = { _id: "s1:stream", _rev: "4-old" };
      missed("u1", 10000, ["s1"]);
      const d = deps();
      const owners: string[] = [];
      const result = (await new Catchup(
        {
          ...d,
          lock: (streams, owner) => {
            owners.push(owner);
            // a commit lands while the repair waits for the lock
            local["s1"] = { _id: "s1", _rev: "6-live" };
            local["s1:stream"] = { _id: "s1:stream", _rev: "6-live" };
            return true;
          },
        },
        options
      ).run(10000))!;
      expect(rewrites).to.have.length(0);
      expect(local["s1"]._rev).to.equal("6-live");
      expect(result.settled).to.equal(true);
      expect(owners[0]).to.match(/^catchup:/);
    });

    it("takes its locks under an owner naming the given-up transaction", async () => {
      stream("w0", "11-new");
      for (const id of ["w0", "w0:stream"]) local[id] = { _id: id, _rev: "10-old" };
      umidStreams["u9"] = ["w0"];
      const owners: string[] = [];
      const d = deps();
      await repairGivenUp({ ...d, lock: (s, owner) => (owners.push(owner), true) }, "u9", [], [1]);
      expect(owners).to.deep.equal(["given:u9:1"]);
    });
  });
});
