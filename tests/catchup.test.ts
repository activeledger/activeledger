import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { Catchup, CatchupDeps, CatchupOptions, catchupLockKeys, repairGivenUp, umidDocStreams } from "../packages/network/src/network/catchup";
import { ActiveDefinitions } from "@activeledger/activedefinitions";

/**
 * The catch-up with fake neighbours: a node that missed commits adopts the tip
 * of each stream once, and only when a majority agrees, it is behind, and the
 * stream is not held by a transaction.
 */
describe("Catchup (a node finds the commits it missed)", () => {
  const options: CatchupOptions = { margin: 1000, cap: 50, owedCap: 20, owedTries: 3, pageSize: 3, maxPages: 100, listMs: 60000, concurrency: 2 };

  /** The network's index (what the one neighbour lists) and the streams it holds */
  let index: { umid: string; at: number }[];
  let networkDocs: { [id: string]: any };
  let umidStreams: { [umid: string]: string[] };
  let held: Set<string>;
  let local: { [id: string]: any };
  let rewrites: any[];
  let history: string[];
  let stored: string[];
  let locked: Set<string>;
  let asked: { from: number; limit: number }[];
  let nodes: number; // neighbours answering the stream request
  let answerList: boolean;
  let failWrite: boolean;

  const deps = (): CatchupDeps => ({
    neighbours: () => ["a"],
    umidsSince: async (_neighbour, from, limit) => {
      asked.push({ from, limit });
      if (!answerList) return null;
      const rows = index.filter((r) => r.at >= from).sort((a, b) => a.at - b.at);
      return {
        rows: rows.slice(0, limit).map((r) => ({ umid: r.umid, timestamp: String(r.at) })),
        more: rows.length > limit,
      };
    },
    held: async (umids) => new Set(umids.filter((umid) => held.has(umid))),
    absent: async () => false,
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
    expect(result.missing).to.equal(7);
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
    expect(result.owed).to.deep.equal([{ umid: "u1", tries: 0 }]);
    // the next run, when it is free: the umid is held now, and still owed
    locked.clear();
    const again = (await new Catchup(deps(), options).run(20000, result.owed))!;
    expect(again.owed).to.deep.equal([]);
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
    const second = (await new Catchup(deps(), options).run(20000, first.owed))!;
    expect(second.settled).to.equal(true);
    expect(local["s1"]._rev).to.equal("4-x");
  });

  it("does not settle when a umid could not be fetched", async () => {
    index.push({ umid: "ghost", at: 10000 });
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.missing).to.equal(1);
    expect(result.settled).to.equal(false);
  });

  it("stops at the cap, and goes on from the same point when only one neighbour has that many", async () => {
    for (let i = 0; i < 10; i++) {
      missed(`u${i}`, 10000 + i, [`s${i}`]);
      stream(`s${i}`, "2-x");
    }
    const c = new Catchup(deps(), { ...options, cap: 4 });
    const r = (await c.run(10000))!;
    expect(r.missing).to.equal(4);
    expect(r.capped).to.equal(false);
    expect(r.listed).to.equal(false);
    await c.run(10000);
    const last = (await c.run(10000))!;
    expect(last.settled).to.equal(true);
    expect(held.size).to.equal(10);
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
      { ...d, umidsSince: async (n, from, limit) => (++pages > 1 ? null : d.umidsSince(n, from, limit)) },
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

  it("keeps a umid owed until every stream it touched is settled", async () => {
    stream("s1", "2-x");
    stream("s2", "2-x");
    missed("u1", 10000, ["s1", "s2"]);
    missed("u2", 10001, ["s1"]);
    locked.add("s2");
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.rewritten).to.equal(1);
    expect(result.listed).to.equal(true);
    expect(result.owed).to.deep.equal([{ umid: "u1", tries: 0 }]);
  });

  it("keeps one owed umid for each stream that is not settled", async () => {
    for (const id of ["s1", "s2"]) {
      stream(id, "5-x");
      locked.add(id);
    }
    for (let i = 0; i < 6; i++) missed(`u${i}`, 10000 + i, [i % 2 ? "s2" : "s1"]);
    const c = new Catchup(deps(), options);
    const result = (await c.run(10000))!;
    expect(result.owed.map((o) => o.umid)).to.deep.equal(["u0", "u1"]);
    locked.clear();
    const again = (await c.run(20000, result.owed))!;
    expect(again.rewritten).to.equal(2);
    expect(again.owed).to.deep.equal([]);
  });

  it("stops waiting for a stream no node has after a number of tries, with a line in the log", async () => {
    const lines: string[] = [];
    const warn = ActiveLogger.warn;
    (ActiveLogger as any).warn = (line: string) => lines.push(line);
    try {
      stream("s1", "2-x");
      missed("u1", 10000, ["s1", "c:data"]);
      const c = new Catchup(deps(), options);
      nodes = 1; // too few answer: not a try
      let owed = (await c.run(10000))!.owed;
      expect(owed).to.deep.equal([{ umid: "u1", tries: 0 }]);
      nodes = 3;
      owed = (await c.run(20000, owed))!.owed;
      expect(owed).to.deep.equal([{ umid: "u1", tries: 1 }]);
      expect(local["s1"]._rev).to.equal("2-x");
      // A stream that is only busy is waited for, whatever else is missing
      stream("s1", "3-x");
      locked.add("s1");
      owed = (await c.run(20000, owed))!.owed;
      expect(owed).to.deep.equal([{ umid: "u1", tries: 1 }]);
      locked.clear();
      owed = (await c.run(20000, owed))!.owed;
      expect(lines).to.have.length(0);
      const last = (await c.run(20000, owed))!;
      expect(last.owed).to.deep.equal([]);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.contain("u1");
    } finally {
      ActiveLogger.warn = warn;
    }
  });

  it("goes on waiting for a stream this node has and the others do not name", async () => {
    local["s1"] = { _id: "s1", _rev: "1-x" };
    local["s1:stream"] = { _id: "s1:stream", _rev: "1-x" };
    missed("u1", 10000, ["s1"]);
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.owed).to.deep.equal([{ umid: "u1", tries: 0 }]);
  });

  it("does not look again for a umid it stopped looking for, while it is still listed", async () => {
    index.push({ umid: "ghost", at: 10000 });
    const d = deps();
    let looked = 0;
    const c = new Catchup({ ...d, absent: async () => true, adopt: async (u) => (looked++, d.adopt(u)) }, options);
    let owed: any[] = [];
    for (let i = 0; i < 3; i++) owed = (await c.run(10000, owed))!.owed;
    expect(owed).to.deep.equal([]);
    expect(looked).to.equal(3);
    const after = (await c.run(10000, owed))!;
    expect(looked).to.equal(3);
    expect(after.owed).to.deep.equal([]);
    expect(after.settled).to.equal(true);
  });

  it("says what is owed before it adopts any of it", async () => {
    stream("s1", "2-x");
    missed("u1", 10000, ["s1"]);
    missed("u2", 10001, ["s1"]);
    const kept: any[] = [];
    await new Catchup(deps(), options).run(10000, [], async (owed) => {
      kept.push(owed.map((o) => o.umid));
      expect(held.size).to.equal(0);
    });
    expect(kept).to.deep.equal([["u1", "u2"]]);
  });

  it("stops looking for a umid the network does not have after a number of tries, with a line in the log", async () => {
    const lines: string[] = [];
    const warn = ActiveLogger.warn;
    (ActiveLogger as any).warn = (line: string) => lines.push(line);
    try {
      let absent = false;
      const c = new Catchup({ ...deps(), absent: async () => absent }, options);
      let owed = [{ umid: "ghost", tries: 0 }];
      // Too few answered: not a try
      for (let i = 0; i < 5; i++) owed = (await c.run(10000, owed))!.owed;
      expect(owed).to.deep.equal([{ umid: "ghost", tries: 0 }]);
      absent = true;
      owed = (await c.run(10000, owed))!.owed;
      owed = (await c.run(10000, owed))!.owed;
      expect(owed).to.deep.equal([{ umid: "ghost", tries: 2 }]);
      expect(lines).to.have.length(0);
      const last = (await c.run(10000, owed))!;
      expect(last.owed).to.deep.equal([]);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.contain("ghost");
    } finally {
      ActiveLogger.warn = warn;
    }
  });

  it("keeps a limited number of owed umids and says so", async () => {
    for (let i = 0; i < 30; i++) index.push({ umid: `g${i}`, at: 10000 + i });
    const result = (await new Catchup(deps(), options).run(10000))!;
    expect(result.owed).to.have.length(20);
    expect(result.dropped).to.equal(true);
  });

  it("keeps an adopted umid before one the network does not have, which can be left out", async () => {
    for (let i = 0; i < 25; i++) index.push({ umid: `g${i}`, at: 10000 + i });
    stream("s1", "2-x");
    locked.add("s1");
    missed("u1", 10100, ["s1"]);
    const result = (await new Catchup({ ...deps(), absent: async () => true }, options).run(10000))!;
    expect(result.owed).to.have.length(20);
    expect(result.owed[0].umid).to.equal("u1");
    expect(result.dropped).to.equal(false);
  });

  it("goes on past a umid whose fetch fails", async () => {
    missed("u1", 10000, []);
    missed("u2", 10001, []);
    const d = deps();
    const result = (await new Catchup(
      { ...d, adopt: async (umid) => (umid === "u1" ? Promise.reject(new Error("no")) : d.adopt(umid)) },
      options
    ).run(10000))!;
    expect(held.has("u2")).to.equal(true);
    expect(result.owed.map((o) => o.umid)).to.deep.equal(["u1"]);
  });

  it("does not settle, and does not say it listed everything, when what is held could not be checked", async () => {
    missed("u1", 10000, []);
    const d = { ...deps(), held: async () => Promise.reject(new Error("no answer")) };
    const result = (await new Catchup(d, options).run(10000))!;
    expect(result.missing).to.equal(0);
    expect(result.listed).to.equal(false);
    expect(result.settled).to.equal(false);
  });

  it("does not settle on a full page of one time, and still lists what is later", async () => {
    for (let i = 0; i < 5; i++) missed(`u${i}`, 10000, []);
    missed("later", 10500, []);
    const result = (await new Catchup(deps(), options).run(11000))!;
    expect(held.has("later")).to.equal(true);
    expect(result.listed).to.equal(false);
    expect(result.settled).to.equal(false);
  });

  describe("two neighbours' lists", () => {
    let lists: { [neighbour: string]: { umid: string; at: number }[] | null };
    const several = (): CatchupDeps => ({
      ...deps(),
      neighbours: () => Object.keys(lists),
      umidsSince: async (neighbour, from, limit) => {
        order.push(neighbour);
        const list = lists[neighbour];
        if (!list) return null;
        const rows = list.filter((r) => r.at >= from).sort((a, b) => a.at - b.at);
        return {
          rows: rows.slice(0, limit).map((r) => ({ umid: r.umid, timestamp: String(r.at) })),
          more: rows.length > limit,
        };
      },
    });
    let order: string[];
    beforeEach(() => {
      order = [];
      umidStreams = { u1: [], u2: [], u3: [] };
    });

    it("adopts what either of them lists, and reaches as far as the lower one", async () => {
      lists = { a: [{ umid: "u1", at: 10000 }, { umid: "u2", at: 10900 }], b: [{ umid: "u1", at: 10001 }, { umid: "u3", at: 10500 }] };
      const result = (await new Catchup(several(), options).run(10000))!;
      expect([...held].sort()).to.deep.equal(["u1", "u2", "u3"]);
      expect(result.missing).to.equal(3);
      expect(result.reached).to.equal(10500);
      expect(result.settled).to.equal(true);
    });

    it("asks another pair each run", async () => {
      const list = [{ umid: "u1", at: 10000 }];
      lists = { a: list, b: list, c: list };
      const c = new Catchup(several(), options);
      for (let i = 0; i < 3; i++) await c.run(10000);
      expect(order.join("")).to.equal("abbcca");
    });

    it("asks the next one for one with no rows, which does not say how far the others reach", async () => {
      lists = { a: [], b: [{ umid: "u1", at: 10000 }], c: [{ umid: "u2", at: 10200 }] };
      const three = (await new Catchup(several(), options).run(10000))!;
      expect(order.join("")).to.equal("abc");
      expect(three.reached).to.equal(10000);
      lists = { a: [], b: [{ umid: "u1", at: 10000 }] };
      const two = (await new Catchup(several(), options).run(10000))!;
      expect(two.reached).to.equal(10000);
      lists = { a: [], b: [] };
      const none = (await new Catchup(several(), options).run(10000))!;
      expect(none.settled).to.equal(true);
      expect(none.reached).to.equal(0);
    });

    it("leaves out a row without a time, and counts it as one of the page", async () => {
      const answers = [
        { rows: [{ umid: "u1", timestamp: "10000" }, { umid: "u3", timestamp: "x1" }, { umid: "u3", timestamp: "" }], more: true },
        { rows: [{ umid: "u2", timestamp: "10001" }], more: false },
      ];
      lists = { a: [] };
      const result = (await new Catchup({ ...several(), umidsSince: async () => answers.shift()! }, options).run(10000))!;
      expect([...held].sort()).to.deep.equal(["u1", "u2"]);
      expect(result.reached).to.equal(10001);
      expect(result.settled).to.equal(true);
    });

    it("takes the next one for one that does not answer", async () => {
      lists = { a: null, b: [{ umid: "u1", at: 10000 }], c: [{ umid: "u2", at: 10000 }] };
      const result = (await new Catchup(several(), options).run(10000))!;
      expect(order.join("")).to.equal("abc");
      expect([...held].sort()).to.deep.equal(["u1", "u2"]);
      expect(result.settled).to.equal(true);
    });

    const many = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => {
        umidStreams[`${prefix}${i}`] = [];
        return { umid: `${prefix}${i}`, at: 10000 + i };
      });

    it("counts the cap for each list, and is over it only when two are", async () => {
      lists = { a: many("a", 10), b: [{ umid: "u1", at: 10500 }], c: [] };
      const one = (await new Catchup(several(), { ...options, cap: 4 }).run(10000))!;
      expect(one.capped).to.equal(false);
      expect(one.settled).to.equal(true);
      expect(order.at(-1)).to.equal("c");

      held.clear();
      lists = { a: many("a", 10), b: many("b", 10), c: [] };
      const two = (await new Catchup(several(), { ...options, cap: 4 }).run(10000))!;
      expect(two.capped).to.equal(true);
      expect(two.listed).to.equal(false);
    });

    it("does not count umids that could not be had towards the cap", async () => {
      const ghosts = (p: string) => Array.from({ length: 10 }, (_, i) => ({ umid: `${p}${i}`, at: 10000 + i }));
      lists = { a: ghosts("x"), b: ghosts("y") };
      const result = (await new Catchup(several(), { ...options, cap: 4 }).run(10000))!;
      expect(result.missing).to.equal(8);
      expect(result.capped).to.equal(false);
      expect(result.listed).to.equal(false);
    });

    it("reads a limited number of pages of one list", async () => {
      lists = { a: many("a", 30), b: [{ umid: "u1", at: 10000 }] };
      const limited = { ...options, maxPages: 3 };
      const result = (await new Catchup(several(), limited).run(10000))!;
      expect(order.join("")).to.equal("aaab");
      expect(result.reached).to.equal(10000);
      // Two such lists: as far as both were read
      lists = { a: many("a", 30), b: many("b", 40) };
      const both = (await new Catchup(several(), limited).run(10000))!;
      expect(both.listed).to.equal(true);
      expect(both.reached).to.equal(10006);
      // and no other is asked
      lists.c = many("c", 30);
      order = [];
      await new Catchup(several(), limited).run(10000);
      expect(order.join("")).to.equal("aaabbb");
      lists = { a: many("a", 30) };
      expect((await new Catchup(several(), limited).run(10000))!.listed).to.equal(false);
      order = [];
      await new Catchup(several(), { ...options, listMs: -1 }).run(10000);
      expect(order).to.have.length(0);
    });

    it("takes an answer that is not a page of what was asked for as no answer", async () => {
      const row = (at: number, umid = "u2") => ({ umid, timestamp: String(at) });
      const answers: { [what: string]: any } = {
        "too many rows": { rows: [1, 2, 3, 4].map((i) => row(10000 + i)), more: false },
        "a row before the start": { rows: [row(8999)], more: false },
        "more after a page that is not full": { rows: [row(10000)], more: true },
        "a row that is not one": { rows: [null], more: false },
      };
      for (const [what, answer] of Object.entries(answers)) {
        lists = { a: [], b: [{ umid: "u1", at: 10000 }] };
        held.clear();
        const d = several();
        const result = (await new Catchup(
          { ...d, umidsSince: async (n, from, limit) => (n === "a" ? answer : d.umidsSince(n, from, limit)) },
          options
        ).run(10000))!;
        expect([...held], what).to.deep.equal(["u1"]);
        expect(result.settled, what).to.equal(true);
      }
    });

    it("goes on with the next one when one fails", async () => {
      lists = { a: [], b: [{ umid: "u1", at: 10000 }] };
      const d = several();
      const result = (await new Catchup(
        { ...d, umidsSince: async (n, f, l) => (n === "a" ? Promise.reject(new Error("away")) : d.umidsSince(n, f, l)) },
        options
      ).run(10000))!;
      expect(result.settled).to.equal(true);
    });

    it("is content with one when no other answers", async () => {
      lists = { a: null, b: [{ umid: "u1", at: 10000 }], c: null };
      const result = (await new Catchup(several(), options).run(10000))!;
      expect(result.reached).to.equal(10000);
      expect(result.settled).to.equal(true);
      expect(result.unavailable).to.equal(false);
    });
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
