import { expect } from "chai";
import "mocha";
import {
  Catchup,
  CatchupDriver,
  CatchupDriverDeps,
  CatchupMarker,
  CatchupResult,
  OwedUmid,
  CATCHUP_DRIVER_DEFAULTS,
} from "../packages/network/src/network/catchup";

/**
 * When the catch-up runs and where it starts, with a fake clock and a fake
 * events database. Every run starts at the marker with what is owed, and one
 * that listed everything moves it on.
 */
describe("CatchupDriver (when, and from where)", () => {
  let now: number;
  let reached: boolean;
  let peers: number;
  let marker: CatchupMarker | undefined;
  let writes: number[];
  let runs: number[];
  let owedRuns: OwedUmid[][];
  let outcome: Partial<CatchupResult>;
  let rowsBefore: number;
  const { lookBack, lateRows, backstop } = CATCHUP_DRIVER_DEFAULTS;
  let beforeAsked: number[];
  let identity: { chain: unknown; network: string };

  const result = (over: Partial<CatchupResult> = {}): CatchupResult => ({
    scanned: 0, reached: 0, listed: true, owed: [], dropped: false, missing: 0, streams: 0, rewritten: 0, current: 0, undecided: 0, forks: 0,
    capped: false, unavailable: false, settled: true, ...over,
  });

  const deps = (): CatchupDriverDeps => ({
    run: async (since, owed) => {
      runs.push(since);
      owedRuns.push(owed);
      return result(outcome);
    },
    readMarker: async () => marker,
    writeMarker: async (m) => {
      writes.push(m.since);
      marker = m;
    },
    newestRowBefore: async (t) => {
      beforeAsked.push(t);
      return rowsBefore;
    },
    peers: () => peers,
    quorumReached: () => reached,
    now: () => now,
    identity: () => identity,
  });

  beforeEach(() => {
    now = 10_000_000;
    reached = true;
    peers = 3;
    marker = undefined;
    writes = [];
    runs = [];
    owedRuns = [];
    outcome = {};
    rowsBefore = 9_900_000;
    beforeAsked = [];
    identity = { chain: { id: 1 }, network: "net" };
  });

  it("waits for the quorum before doing anything", async () => {
    reached = false;
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(runs).to.have.length(0);
    expect(d.wanted).to.equal(true);
  });

  it("without a marker, looks a bounded way back from the newest row before the process started", async () => {
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(beforeAsked).to.deep.equal([10_000_000]);
    expect(runs).to.deep.equal([9_900_000 - lookBack]);
    expect(writes).to.deep.equal([9_900_000 - lookBack]);
    expect(d.wanted).to.equal(false);
    await d.tick();
    expect(runs).to.have.length(1);
  });

  it("writes the marker before the run, so a crash during it resumes from the same point", async () => {
    let seenDuring: CatchupMarker | undefined;
    const base = deps();
    const d = new CatchupDriver({ ...base, run: async (s) => { seenDuring = marker; throw new Error("crash"); } });
    await d.tick().catch(() => undefined);
    expect(seenDuring?.since).to.equal(9_900_000 - lookBack);
    expect(marker?.since).to.equal(9_900_000 - lookBack);
    // The next process finds the marker and starts from it, not from rows its own repair wrote
    rowsBefore = 9_999_999;
    const second = new CatchupDriver(deps());
    await second.tick();
    expect(runs).to.deep.equal([9_900_000 - lookBack]);
  });

  it("does nothing on a node with no neighbours", async () => {
    peers = 0;
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(runs).to.have.length(0);
    expect(writes).to.have.length(0);
    expect(d.wanted).to.equal(false);
  });

  it("tries again with growing waits while a list could not be read, keeping the marker", async () => {
    outcome = { settled: false, listed: false };
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(runs).to.have.length(1);
    expect(marker?.since).to.equal(runs[0]);
    now += CATCHUP_DRIVER_DEFAULTS.retryFirst - 1;
    await d.tick();
    expect(runs).to.have.length(1);
    now += 1;
    await d.tick();
    expect(runs).to.have.length(2);
    expect(runs[1]).to.equal(runs[0]); // same point, from the marker
    // the wait doubles
    now += CATCHUP_DRIVER_DEFAULTS.retryFirst * 2 - 1;
    await d.tick();
    expect(runs).to.have.length(2);
    now += 1;
    await d.tick();
    expect(runs).to.have.length(3);
    outcome = { reached: 9_550_000 };
    now += CATCHUP_DRIVER_DEFAULTS.retryMax;
    await d.tick();
    expect(marker?.since).to.equal(9_550_000);
    expect(d.wanted).to.equal(false);
  });

  it("goes on from this node's newest row when the gap is over the cap, and keeps what a restore has to bring", async () => {
    outcome = { capped: true, settled: false, listed: false };
    rowsBefore = 9_700_000;
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(marker?.since).to.equal(9_700_000);
    expect(marker?.restoreNeeded).to.deep.equal({ from: runs[0], at: now });
    expect(d.wanted).to.equal(false);
    // Kept by the runs after it, from the earliest point
    const from = runs[0];
    outcome = { reached: 10_000_000 };
    now += backstop;
    await d.tick();
    expect(marker?.restoreNeeded?.from).to.equal(from);
    outcome = { capped: true, settled: false, listed: false };
    rowsBefore = now;
    now += backstop;
    await d.tick();
    expect(marker?.restoreNeeded).to.deep.equal({ from, at: now });
  });

  it("over the cap too, stays as far behind now as a row can appear", async () => {
    outcome = { capped: true, settled: false, listed: false };
    rowsBefore = now - 1;
    await new CatchupDriver(deps()).tick();
    expect(marker?.since).to.equal(now - lateRows);
  });

  it("runs again when the quorum is regained, from where the last run reached", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    now += 60_000;
    reached = false;
    await d.tick();
    expect(d.wanted).to.equal(true);
    now += 120_000;
    reached = true;
    await d.tick();
    expect(runs[1]).to.equal(9_800_000);
  });

  it("ignores a marker that is too old, or written for another chain or network", async () => {
    marker = { since: 1, chain: { id: 1 }, network: "net", written: now - CATCHUP_DRIVER_DEFAULTS.markerMaxAge - 1 };
    await new CatchupDriver(deps()).tick();
    expect(runs[0]).to.equal(9_900_000 - lookBack);

    marker = { since: 5, chain: { id: 2 }, network: "net", written: now };
    runs = [];
    await new CatchupDriver(deps()).tick();
    expect(runs[0]).to.equal(9_900_000 - lookBack);

    marker = { since: 5, chain: { id: 1 }, network: "other", written: now };
    runs = [];
    await new CatchupDriver(deps()).tick();
    expect(runs[0]).to.equal(9_900_000 - lookBack);
  });

  it("does a quiet check now and then while in sync, from the last one, and writes nothing when nothing is new", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    writes = [];
    runs = [];
    now += backstop - 1;
    await d.tick();
    expect(runs).to.have.length(0);
    now += 1;
    await d.tick();
    expect(runs).to.deep.equal([9_800_000]);
    expect(writes).to.have.length(0);
    expect(d.wanted).to.equal(false);
  });

  it("never moves the marker closer to now than a row can take to appear", async () => {
    outcome = { reached: 99_000_000 }; // a neighbour's clock far ahead
    await new CatchupDriver(deps()).tick();
    expect(marker?.since).to.equal(now - lateRows);
  });

  it("does not move the marker when no list was read to its end", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    outcome = { reached: 10_400_000, listed: false, unavailable: true, settled: false };
    now += backstop;
    await d.tick();
    expect(marker?.since).to.equal(9_800_000);
    expect(d.wanted).to.equal(false);
  });

  it("moves the marker on when some are owed, and hands them to the next run", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    const owed = [{ umid: "u1", tries: 1 }];
    outcome = { reached: 10_300_000, settled: false, undecided: 1, owed };
    now += backstop;
    await d.tick();
    expect(marker?.since).to.be.greaterThan(9_800_000);
    expect(marker?.owed).to.deep.equal(owed);
    expect(d.wanted).to.equal(true);
    outcome = { reached: 10_300_000 };
    now += CATCHUP_DRIVER_DEFAULTS.retryFirst;
    await d.tick();
    expect(owedRuns[2]).to.deep.equal(owed);
    expect(marker?.owed).to.deep.equal([]);
    expect(d.wanted).to.equal(false);
  });

  it("does not move the marker when some of what is owed was left out", async () => {
    outcome = { reached: 9_800_000, dropped: true, owed: [{ umid: "u1", tries: 0 }], settled: false };
    await new CatchupDriver(deps()).tick();
    expect(marker?.since).to.equal(9_900_000 - lookBack);
    expect(marker?.owed).to.have.length(1);
    expect(marker?.restoreNeeded).to.equal(undefined);
  });

  it("keeps what is owed as the run finds it, so a restart finishes it", async () => {
    const owed = [{ umid: "u1", tries: 0 }];
    const d = new CatchupDriver({
      ...deps(),
      run: async (_since, _owed, keep) => {
        await keep(owed);
        throw new Error("stopped");
      },
    });
    await d.tick().catch(() => undefined);
    await new CatchupDriver(deps()).tick();
    expect(owedRuns[0]).to.deep.equal(owed);
  });

  it("does not use a time that is not a number or is later than now, and keeps what is owed", async () => {
    const owed = [{ umid: "u1", tries: 0 }];
    const good = { since: 5_000, chain: { id: 1 }, network: "net", written: now, owed };
    for (const bad of [{ since: now + 1 }, { since: NaN }, { since: "5" }, { written: now + 1 }, { written: undefined }]) {
      marker = { ...good, ...bad } as any;
      runs = [];
      owedRuns = [];
      await new CatchupDriver(deps()).tick();
      expect(runs, JSON.stringify(bad)).to.deep.equal([9_900_000 - lookBack]);
      expect(owedRuns[0]).to.deep.equal(owed);
    }
    marker = good;
    runs = [];
    await new CatchupDriver(deps()).tick();
    expect(runs).to.deep.equal([5_000]);
  });

  it("goes on at the next tick when the marker could not be written, before, during or after the run", async () => {
    const owed = [{ umid: "u1", tries: 0 }];
    let failing = 1;
    const base = deps();
    const d = new CatchupDriver({
      ...base,
      run: async (since, before, keep) => {
        await keep(owed);
        return base.run(since, before, keep);
      },
      writeMarker: async (m) => {
        if (failing-- === 1) throw new Error("not written");
        await base.writeMarker(m);
      },
    });
    outcome = { reached: 9_500_000 };
    await d.tick(); // the start point
    expect(marker).to.equal(undefined);
    failing = 2;
    await d.tick(); // what is owed
    expect(runs).to.have.length(0);
    expect(marker?.owed).to.equal(undefined);
    failing = 2;
    await d.tick(); // where it reached
    expect(runs).to.have.length(1);
    expect(marker?.owed).to.deep.equal(owed);
    expect(d.wanted).to.equal(true);
    await d.tick();
    expect(marker?.since).to.equal(9_500_000);
    expect(d.wanted).to.equal(false);
    // and in sync
    outcome = { reached: 9_600_000 };
    failing = 2;
    now += backstop;
    await d.tick();
    expect(marker?.since).to.equal(9_500_000);
    await d.tick();
    expect(marker?.since).to.equal(9_600_000);
  });

  it("does nothing while the marker, or the newest row, cannot be read, and looks again at the next tick", async () => {
    let fails = "marker";
    const base = deps();
    const d = new CatchupDriver({
      ...base,
      readMarker: async () => {
        if (fails === "marker") throw new Error("no answer");
        return marker;
      },
      newestRowBefore: async (t) => {
        if (fails === "row") throw new Error("no answer");
        return base.newestRowBefore(t);
      },
    });
    await d.tick();
    fails = "row";
    await d.tick();
    expect(runs).to.have.length(0);
    expect(writes).to.have.length(0);
    expect(d.wanted).to.equal(true);
    fails = "";
    await d.tick();
    expect(runs).to.have.length(1);
    // and in sync
    fails = "marker";
    now += backstop;
    await d.tick();
    expect(runs).to.have.length(1);
    fails = "";
    await d.tick();
    expect(runs).to.have.length(2);
  });

  it("treats a quiet check that finds an unfinished gap as out of sync", async () => {
    const d = new CatchupDriver(deps());
    await d.tick();
    outcome = { settled: false, undecided: 2, owed: [{ umid: "u1", tries: 0 }] };
    now += CATCHUP_DRIVER_DEFAULTS.backstop;
    await d.tick();
    expect(d.wanted).to.equal(true);
  });

  it("does not start a second tick beside one still running", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const base = deps();
    const d = new CatchupDriver({ ...base, run: async (s) => { runs.push(s); await slow; return result(); } });
    const first = d.tick();
    await new Promise((r) => setImmediate(r)); // the first is now inside run()
    await d.tick();
    expect(runs).to.have.length(1);
    release();
    await first;
  });

  describe("with the real Catchup and a neighbour's index", () => {
    let network: { umid: string; at: number }[];
    let own: Map<string, number>;
    let checks: number;
    let listed: number[];
    let adopted: string[];

    const node = () => {
      const catchup = new Catchup({
        neighbours: () => ["a"],
        umidsSince: async (_neighbour, from, limit) => {
          listed.push(from);
          const rows = network.filter((r) => r.at >= from).sort((a, b) => a.at - b.at);
          return {
            rows: rows.slice(0, limit).map((r) => ({ umid: r.umid, timestamp: String(r.at) })),
            more: rows.length > limit,
          };
        },
        held: async (umids) => {
          checks++;
          return new Set(umids.filter((umid) => own.has(umid)));
        },
        absent: async () => false,
        adopt: async (umid) => {
          adopted.push(umid);
          own.set(umid, now);
          return [];
        },
        networkStreams: async () => [],
        consensusNeeded: () => 1,
        local: async () => undefined,
        rewrite: async () => true,
        lock: () => true,
        unlock: () => undefined,
        repairHistory: async () => undefined,
        sleep: async () => undefined,
      });
      return new CatchupDriver({
        ...deps(),
        run: (since, owed, keep) => catchup.run(since, owed, keep),
        newestRowBefore: async (before) => Math.max(0, ...[...own.values()].filter((at) => at < before)),
      });
    };
    const commit = (umid: string, missed = false) => {
      network.push({ umid, at: now });
      if (!missed) own.set(umid, now);
    };

    beforeEach(() => {
      network = [];
      own = new Map();
      checks = 0;
      listed = [];
      adopted = [];
    });

    it("finds a transaction missed while in sync and followed by later ones, at the next check", async () => {
      commit("before");
      now += 1000;
      const d = node();
      await d.tick();
      now += 60_000;
      commit("missed", true);
      now += 400_000;
      commit("later");
      now += backstop;
      await d.tick();
      expect(adopted).to.deep.equal(["missed"]);
    });

    it("finds it after a restart too", async () => {
      commit("before");
      now += 1000;
      await node().tick();
      now += 60_000;
      commit("missed", true);
      now += 400_000;
      commit("later");
      now += 1000;
      await node().tick();
      expect(adopted).to.deep.equal(["missed"]);
    });

    it("finds one whose row appeared after the check that passed its time", async () => {
      commit("before");
      now += 200_000;
      const received = now - 60_000; // the votes took a minute
      commit("later");
      const d = node();
      await d.tick();
      network.push({ umid: "slow", at: received });
      now += backstop;
      await d.tick();
      expect(adopted).to.deep.equal(["slow"]);
    });

    it("the first start after an upgrade looks back an hour, not through the whole history", async () => {
      const start = now;
      commit("ancient", true);
      now = start + 2 * lookBack;
      commit("recent", true);
      now += 1000;
      commit("later");
      now += 1000;
      await node().tick();
      expect(adopted).to.deep.equal(["recent"]);
      expect(Math.min(...listed)).to.be.greaterThan(start);
    });

    it("a check of a busy interval checks what is held a page at a time", async () => {
      commit("before");
      now += 1000;
      const d = node();
      await d.tick();
      listed = [];
      checks = 0;
      for (let i = 0; i < 6000; i++) {
        now += 100;
        commit(`u${i}`);
      }
      await d.tick();
      expect(listed.length).to.be.within(12, 14); // 6000 rows, 500 a page
      expect(checks).to.be.at.most(listed.length);
      // and the next check does not read them again
      listed = [];
      now += backstop;
      await d.tick();
      expect(listed.length).to.be.at.most(4);
    });
  });
});
