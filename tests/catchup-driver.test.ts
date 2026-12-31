import { expect } from "chai";
import "mocha";
import {
  Catchup,
  CatchupDriver,
  CatchupDriverDeps,
  CatchupMarker,
  CatchupResult,
  CATCHUP_DRIVER_DEFAULTS,
} from "../packages/network/src/network/catchup";

/**
 * When the catch-up runs and where it starts, with a fake clock and a fake
 * events database. Every run starts at the marker, and only a settled one moves
 * it on.
 */
describe("CatchupDriver (when, and from where)", () => {
  let now: number;
  let reached: boolean;
  let peers: number;
  let marker: CatchupMarker | undefined;
  let writes: number[];
  let runs: number[];
  let outcome: Partial<CatchupResult>;
  let rowsBefore: number;
  const { lookBack, lateRows, backstop } = CATCHUP_DRIVER_DEFAULTS;
  let beforeAsked: number[];
  let identity: { chain: unknown; network: string };

  const result = (over: Partial<CatchupResult> = {}): CatchupResult => ({
    scanned: 0, reached: 0, missing: 0, streams: 0, rewritten: 0, current: 0, undecided: 0, forks: 0,
    capped: false, unavailable: false, settled: true, ...over,
  });

  const deps = (): CatchupDriverDeps => ({
    run: async (since) => {
      runs.push(since);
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

  it("tries again with growing waits while a run does not settle, keeping the marker", async () => {
    outcome = { settled: false, undecided: 1 };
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
    outcome = { reached: 9_950_000 };
    now += CATCHUP_DRIVER_DEFAULTS.retryMax;
    await d.tick();
    expect(marker?.since).to.equal(9_950_000);
    expect(d.wanted).to.equal(false);
  });

  it("goes on from this node's newest row when the gap is over the cap (a restore's job)", async () => {
    outcome = { capped: true, settled: false };
    const d = new CatchupDriver(deps());
    await d.tick();
    expect(marker?.since).to.equal(9_900_000);
    expect(d.wanted).to.equal(false);
  });

  it("runs again when the quorum is regained, from where the last settled run reached", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    now += 60_000;
    reached = false;
    await d.tick();
    expect(d.wanted).to.equal(true);
    const lostAt = now;
    now += 120_000;
    reached = true;
    rowsBefore = 10_050_000;
    await d.tick();
    expect(beforeAsked[1]).to.equal(lostAt);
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

  it("does not move the marker when a quiet check did not settle", async () => {
    outcome = { reached: 9_800_000 };
    const d = new CatchupDriver(deps());
    await d.tick();
    outcome = { reached: 10_400_000, settled: false, undecided: 1 };
    now += backstop;
    await d.tick();
    expect(marker?.since).to.equal(9_800_000);
    outcome = { reached: 10_400_000, unavailable: true, settled: false };
    now += backstop;
    await d.tick();
    expect(runs[2]).to.equal(9_800_000);
    expect(marker?.since).to.equal(9_800_000);
  });

  it("treats a quiet check that finds an unfinished gap as out of sync", async () => {
    const d = new CatchupDriver(deps());
    await d.tick();
    outcome = { settled: false, undecided: 2 };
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
    let documentReads: number;
    let listed: number[];
    let adopted: string[];

    const node = () => {
      const catchup = new Catchup({
        umidsSince: async (from, limit) => {
          listed.push(from);
          const rows = network.filter((r) => r.at >= from).sort((a, b) => a.at - b.at);
          return {
            rows: rows.slice(0, limit).map((r) => ({ umid: r.umid, timestamp: String(r.at) })),
            more: rows.length > limit,
          };
        },
        indexed: async (from, to) =>
          new Set([...own].filter(([, at]) => at >= from && at <= to).map(([umid]) => umid)),
        holds: async (umid) => {
          documentReads++;
          return own.has(umid);
        },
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
        run: (since, verifyFrom) => catchup.run(since, verifyFrom),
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
      documentReads = 0;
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

    it("a check of a busy interval reads the index by the page and no document", async () => {
      commit("before");
      now += 1000;
      const d = node();
      await d.tick();
      listed = [];
      documentReads = 0;
      for (let i = 0; i < 6000; i++) {
        now += 100;
        commit(`u${i}`);
      }
      await d.tick();
      expect(listed.length).to.be.within(12, 14); // 6000 rows, 500 a page
      expect(documentReads).to.equal(0);
      // and the next check does not read them again
      listed = [];
      now += backstop;
      await d.tick();
      expect(listed.length).to.be.at.most(4);
    });
  });
});
