import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import { createRequire } from "module";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { AGENT_DEFAULTS, HostAccess } from "../packages/agent/src/config";
import { addOwner } from "../packages/agent/src/auth";
import { Cached, Collectors, P2pDown, treeMemory } from "../packages/agent/src/collect";
import { HISTORY_FIELDS, History, REASON_FIELDS } from "../packages/agent/src/history";
import { AgentServer, HISTORY_FILE } from "../packages/agent/src/server";

const MIN = 60000;
/** 7 s past a whole minute, as the agent reads */
const T0 = 29_900_010 * MIN + 7000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-history-"));

const host = (over: any = {}) => ({ load: [1.5, 1, 1], cpus: 8, memory: { totalBytes: 16e9, freeBytes: 1, availableBytes: 1 }, disk: { freeBytes: 40e9, totalBytes: 100e9 }, rss: { node: 600, store: 300, restore: null }, restarts: null, uptimeSeconds: 1, ...over });
/** A status as the node gives it: `counts` by minutes before now */
const status = (now: number, counts: Record<number, any> = {}, over: any = {}) => ({
  node: { uptimeSeconds: 7200 },
  pending: 3,
  quorum: { configured: 4, home: 4, needed: 3, reached: true },
  transactions: { perMinute: Object.entries(counts).map(([back, c]) => ({ at: (Math.floor(now / MIN) - Number(back)) * MIN, committed: 0, failed: 0, refused: 0, missed: 0, ...c })), lastHour: { committed: 0, failed: 0, refused: 0, missed: 0 } },
  ...over,
});

/** A node from before it gave the reasons */
const NO_REASONS = Object.fromEntries(REASON_FIELDS.map((f) => [f, null]));
/** A status with the counts and the reasons, each by minutes before now */
const withReasons = (now: number, counts: Record<number, any>, why: Record<number, any>) => {
  const s: any = status(now, counts);
  const zero = Object.fromEntries(REASON_FIELDS.map((f) => [f, 0]));
  s.transactions.reasons = { perMinute: Object.entries(why).map(([back, w]) => ({ at: (Math.floor(now / MIN) - Number(back)) * MIN, ...zero, ...w })), lastHour: zero };
  return s;
};

/** Those started and not stopped: their timers are real, and would go off about a minute later, in another file's test */
const started: History[] = [];
const make = (file = path.join(tmp(), HISTORY_FILE)) => {
  const w = {
    now: T0,
    file,
    status: undefined as any,
    host: host() as any,
    store: { reachable: true, databases: [{ name: "a", dataSize: 100 }, { name: "b", dataSize: 50 }] } as any,
    slow: undefined as any,
    history: undefined as unknown as History,
    open: () => {
      const get = (v: () => any) => ({ get: async () => { const x = v(); if (!x) throw new Error("down"); return x; } });
      w.history = new History(file, { node: get(() => w.status), store: { get: async () => w.slow ?? w.store }, resources: async () => { if (!w.host) throw new Error("no"); return w.host; } } as any, () => w.now);
      started.push(w.history);
      w.history.start();
    },
    /** Goes on by a minute and takes its reading */
    minute: async (s: any = status(w.now + MIN)) => {
      w.now += MIN;
      w.status = s;
      await w.history.sample();
    },
    /** The hour as it is shown a little later */
    hour: () => { w.now += 20000; const v = w.history.view(1); w.now -= 20000; return v; },
    day: () => { w.now += 20000; const v = w.history.view(24); w.now -= 20000; return v; },
  };
  w.open();
  return w;
};
const said: string[] = [];

describe("Node agent, readings for the graphs", () => {
  const error = console.error;
  beforeEach(() => { said.length = 0; console.error = (m: any) => void said.push(String(m)); });
  afterEach(() => {
    for (const h of started.splice(0)) h.stop();
    console.error = error;
  });

  it("reads everything the graphs show, and has nothing for the minutes before", async () => {
    const w = make();
    await w.minute(status(w.now + MIN, { 1: { committed: 5, refused: 2, missed: 1 } }));
    const v = w.hour();
    expect(v.latest).to.deep.equal({ committed: 5, refused: 2, missed: 1, pending: 3, home: 4, needed: 3, configured: 4, db: 150, load: 1.5, cpus: 8, memory: 16e9, node: 600, store: 300, restore: null, diskFree: 40e9, diskTotal: 100e9, ...NO_REASONS });
    expect([v.points, v.stepMinutes, v.to - v.from]).to.deep.equal([60, 1, 60 * MIN]);
    expect(v.to).to.equal(Math.floor(w.now / MIN) * MIN);
    for (const f of HISTORY_FIELDS) {
      expect(v.series[f].slice(0, 59), f).to.deep.equal(new Array(59).fill(null));
      expect(v.series[f][59], f).to.equal(v.latest[f]);
    }
    expect(v.partial).to.deep.equal({});
  });

  it("counts a minute the node does not list as 0 only when the node was up for all of it", async () => {
    const w = make();
    await w.minute();
    expect(w.hour().latest.committed).to.equal(0);
    // Restarted 20 s ago: the minute that ended is not whole, though the node lists one in it
    await w.minute(status(w.now + MIN, { 1: { committed: 9 } }, { node: { uptimeSeconds: 20 } }));
    expect(w.hour().series.committed.slice(-2)).to.deep.equal([0, null]);
    expect(w.hour().latest.pending).to.equal(3);
    // Without an uptime only what is listed is known
    await w.minute(status(w.now + MIN, { 1: { committed: 4 } }, { node: undefined }));
    await w.minute(status(w.now + MIN, {}, { node: undefined }));
    expect(w.hour().series.committed.slice(-3)).to.deep.equal([null, 4, null]);
  });

  it("shows a gap while the node does not answer, and fills in only the counts it still has", async () => {
    const w = make();
    await w.minute();
    await w.minute(null);
    const down = w.hour().latest;
    for (const f of ["committed", "refused", "missed", "pending", "home", "db"] as const) expect(down[f], f).to.equal(null);
    expect([down.load, down.diskFree]).to.deep.equal([1.5, 40e9]);
    await w.minute(status(w.now + MIN, { 1: { committed: 1 }, 2: { committed: 7 }, 30: { committed: 99 } }));
    const v = w.hour();
    expect(v.series.committed.slice(-4)).to.deep.equal([null, 0, 7, 1]);
    expect(v.series.pending.slice(-3)).to.deep.equal([3, null, 3]);
    // Counted by the node before this agent ran: a gap, as in every other graph
    expect(v.series.committed.filter((x) => x === 99)).to.deep.equal([]);
  });

  it("leaves unknown what an older node, a reduced status or this machine does not give", async () => {
    const w = make();
    w.host = null;
    w.store = { reachable: null, databases: [] };
    await w.minute(status(w.now + MIN, {}, { transactions: { perMinute: [{ at: (Math.floor((w.now + MIN) / MIN) - 1) * MIN, committed: 2, failed: 0 }], lastHour: { committed: 2, failed: 0 } } }));
    let { latest } = w.hour();
    expect([latest.committed, latest.refused, latest.missed, latest.db, latest.load, latest.diskFree]).to.deep.equal([2, null, null, null, null, null]);
    await w.minute({ status: 4 });
    ({ latest } = w.hour());
    expect(Object.values(latest).filter((x) => x !== null)).to.deep.equal([]);
    // One database that cannot be read: the total would be too low
    w.store = { reachable: true, databases: [{ name: "a", dataSize: 100 }, { name: "b", error: "x" }] };
    await w.minute();
    expect(w.hour().latest.db).to.equal(null);
  });

  describe("why transactions were refused", () => {
    it("is read by the minute, 0 where the node lists none, and added up over 24 hours", async () => {
      const w = make();
      await w.minute(withReasons(w.now + MIN, { 1: { refused: 3 } }, { 1: { state: 2, contract: 1 } }));
      await w.minute(withReasons(w.now + MIN, { 1: { committed: 1 } }, {}));
      await w.minute(withReasons(w.now + MIN, { 1: { refused: 1 } }, { 1: { state: 1, behind: 1 } }));
      const { series } = w.hour();
      expect([series.state.slice(-4), series.contract.slice(-4), series.behind.slice(-4)]).to.deep.equal([[null, 2, 0, 1], [null, 1, 0, 0], [null, 0, 0, 1]]);
      const day = w.day().series;
      expect([day.state, day.contract].map((v) => v.reduce((a, b) => (a ?? 0) + (b ?? 0), 0))).to.deep.equal([3, 1]);
    });

    it("is kept over a restart, in a list an agent from before it does not read", async () => {
      const w = make();
      await w.minute();
      await w.minute(withReasons(w.now + MIN, { 1: { refused: 3 } }, { 1: { signature: 3 } }));
      w.history.stop();
      const { version, rows, reasons } = JSON.parse(fs.readFileSync(w.file, "utf8"));
      // That agent takes rows of this length alone
      expect([version, rows.map((r: any) => r.length), reasons]).to.deep.equal([1, [HISTORY_FIELDS.length + 1, HISTORY_FIELDS.length + 1], [[rows[0][0], 0, 0, 0, 0, 0, 0, 0], [rows[1][0], 0, 3, 0, 0, 0, 0, 0]]]);
      w.open();
      expect(w.hour().series.signature.slice(-2)).to.deep.equal([0, 3]);
      w.history.stop();
      // What is not a list of them, and what an agent from before wrote
      for (const bad of ["x", [[1], null, "x", [rows[1][0], 1], [5, 0, 1, 0, 0, 0, 0, 0]], undefined]) {
        fs.writeFileSync(w.file, JSON.stringify({ version, rows, reasons: bad }));
        w.open();
        expect(w.hour().series.signature.every((v) => v === null)).to.equal(true);
        expect(w.hour().latest.refused).to.equal(3);
        w.history.stop();
      }
      expect(said).to.deep.equal([]);
    });
  });

  describe("a node that looks behind", () => {
    /** Goes on by these minutes, each with this many refused that other nodes committed, and committed ones beside them */
    const run = async (w: ReturnType<typeof make>, behind: number[], committed = 0) => {
      for (const n of behind) await w.minute(withReasons(w.now + MIN, { 1: { committed, refused: n } }, { 1: { state: n, behind: n } }));
      return w.hour().behind;
    };

    it("is one that goes on refusing what the others commit, until that stops", async () => {
      const w = make();
      expect(await run(w, [8, 0])).to.equal(null);
      expect(await run(w, [1])).to.equal(null);
      expect(await run(w, [0, 2])).to.deep.equal({ transactions: 11, minutes: 15 });
      expect(w.day().behind).to.deep.equal({ transactions: 11, minutes: 15 });
      expect(await run(w, new Array(10).fill(0))).to.deep.equal({ transactions: 11, minutes: 15 });
      expect(await run(w, [0])).to.equal(null);
    });

    it("is not one with many in a single minute, or a few among many it committed", async () => {
      expect(await run(make(), [500, 20])).to.equal(null);
      expect(await run(make(), [5, 5, 5, 5], 1000)).to.equal(null);
      expect(await run(make(), [50, 60, 50, 60], 1000)).to.not.equal(null);
    });

    it("is not one with only a few in all, however large a part they are of what it processed", async () => {
      const w = make();
      expect(await run(w, [1, 2, 1, 2, 1, 2])).to.equal(null);
      expect(await run(w, [1])).to.deep.equal({ transactions: 10, minutes: 15 });
    });

    it("is not one whose refusals for state no other node committed, or a node that does not say", async () => {
      const w = make();
      for (let i = 0; i < 5; i++) await w.minute(withReasons(w.now + MIN, { 1: { refused: 9 } }, { 1: { state: 9 } }));
      expect(w.hour().behind).to.equal(null);
      const older = make();
      for (let i = 0; i < 5; i++) await older.minute(status(older.now + MIN, { 1: { refused: 9, missed: 9 } }));
      expect(older.hour().behind).to.equal(null);
    });
  });

  it("joins 15 minutes to a point of the 24 hours, and marks one that was read in part", async () => {
    const w = make();
    for (let i = 0; i < 15; i++) {
      w.host = host({ load: [i === 7 ? 6 : 1], disk: { freeBytes: 50 - i, totalBytes: 100 } });
      await w.minute(i === 3 ? null : status(w.now + MIN, { 1: { committed: 2 } }, { quorum: { configured: 4, home: i === 9 ? 2 : 4, needed: 3 } }));
    }
    const v = w.day();
    expect([v.points, v.stepMinutes]).to.deep.equal([96, 15]);
    const last = Object.fromEntries(HISTORY_FIELDS.map((f) => [f, v.series[f][95]]));
    // The minute the status was not read is filled in as 0: the later lists do not have it
    expect(last).to.include({ committed: 28, load: 6, diskFree: 36, home: 2, configured: 4 });
    expect(v.partial.home).to.deep.equal([95]);
    expect(v.partial.load).to.equal(undefined);
    expect(v.latest.load).to.equal(1);
    expect(v.from % (15 * MIN)).to.equal(0);
    // The next quarter of an hour begins: its point is so far, not read in part, and the ones before stay as they were
    await w.minute();
    const next = w.day();
    expect([next.to, next.from]).to.deep.equal([v.to + MIN, v.from + 15 * MIN]);
    expect([next.series.load[95], next.series.load[94], next.partial.load]).to.deep.equal([1, 6, undefined]);
  });

  it("keeps 24 hours in one small file only the agent's user can read, over a restart, with a gap for the time between", async function () {
    // 1500 readings, each written to disk: a slow machine needs more than the usual 2 s
    this.timeout(20000);
    const w = make();
    for (let i = 0; i < 1500; i++) await w.minute(status(w.now + MIN, { 1: { committed: 123456, refused: 1234, missed: 12 } }));
    w.history.stop();
    const st = fs.statSync(w.file);
    expect(st.mode & 0o777).to.equal(0o600);
    expect(st.size).to.be.lessThan(300 * 1024);
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows.length).to.be.within(1440, 1442);
    expect(fs.readdirSync(path.dirname(w.file))).to.deep.equal([HISTORY_FILE]);
    w.now += 10 * MIN;
    w.open();
    await w.minute(status(w.now + MIN, { 1: { committed: 1 }, 5: { committed: 50 } }));
    const { committed } = w.hour().series;
    expect(committed.slice(-12)).to.deep.equal([123456, ...new Array(10).fill(null), 1]);
    expect(said).to.deep.equal([]);
  });

  it("starts again from a damaged file, ignores rows it cannot use, and says so once", async () => {
    const w = make();
    const m = Math.floor(T0 / MIN);
    const row = (at: any, v: any = 1) => [at, ...HISTORY_FIELDS.map(() => v)];
    for (const bad of ["", "{", "null", '{"version":2,"rows":[]}', '{"version":1}', "x".repeat(1024 * 1024 + 1)]) {
      fs.writeFileSync(w.file, bad);
      said.length = 0;
      w.open();
      expect(said, bad.slice(0, 20)).to.have.length(1);
      expect(w.hour().series.load.every((x) => x === null)).to.equal(true);
    }
    fs.writeFileSync(w.file, JSON.stringify({ version: 1, rows: [row(m - 2), row(m - 3, "<b>"), row(m - 4, -1), [m - 5, 1], row("x"), null, row(m + 500), row(m - 5000)] }));
    w.open();
    expect(w.day().series.load.filter((x) => x !== null)).to.deep.equal([1]);
    await w.minute();
    w.history.stop();
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows).to.have.length(6);
    // A link is not read, and is replaced, not written through
    const elsewhere = path.join(tmp(), "other");
    fs.writeFileSync(elsewhere, "kept");
    fs.rmSync(w.file);
    fs.symlinkSync(elsewhere, w.file);
    w.open();
    await w.minute();
    w.history.stop();
    expect(fs.readFileSync(elsewhere, "utf8")).to.equal("kept");
    expect(fs.lstatSync(w.file).isFile()).to.equal(true);
  });

  it("keeps the readings when the clock is behind at the start, and drops what stays in the future", async () => {
    const w = make();
    for (let i = 0; i < 5; i++) await w.minute();
    w.history.stop();
    const right = w.now;
    w.now -= 300 * 24 * 60 * MIN;
    w.open();
    await w.minute();
    // The network sets the clock
    w.now = right + 2 * MIN;
    await w.minute();
    expect(w.hour().series.load.filter((x) => x !== null)).to.have.length(6);
    w.history.stop();
    w.now -= 300 * 24 * 60 * MIN;
    w.open();
    for (let i = 0; i < 60; i++) await w.minute();
    w.history.stop();
    // The hour just read, and the one reading of the same day from the start before
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows).to.have.length(61);
  });

  it("keeps the readings when the clock is far ahead at the start, and no more rows than the file may have", async () => {
    const w = make();
    for (let i = 0; i < 5; i++) await w.minute();
    w.history.stop();
    const right = w.now;
    w.now += 300 * 24 * 60 * MIN;
    w.open();
    await w.minute();
    w.now = right + 2 * MIN;
    await w.minute();
    expect(w.hour().series.load.filter((x) => x !== null)).to.have.length(6);
    w.history.stop();
    // A clock that is wrong at every start
    const m = Math.floor(w.now / MIN);
    fs.writeFileSync(w.file, JSON.stringify({ version: 1, rows: Array.from({ length: 2000 }, (_, i) => [m - 5000 + i, ...HISTORY_FIELDS.map(() => 1)]) }));
    w.open();
    await w.minute();
    w.history.stop();
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows).to.have.length(1502);
  });

  it("goes on counting when the clock is set back while it runs", async () => {
    const w = make();
    await w.minute();
    w.now -= 120 * MIN;
    for (let i = 0; i < 3; i++) await w.minute(status(w.now + MIN, { 1: { committed: 4 } }));
    expect(w.hour().series.committed.slice(-4)).to.deep.equal([null, 4, 4, 4]);
  });

  it("does not call a minute without a reading 0, though the node was up", async () => {
    const w = make();
    await w.minute();
    w.now += 3 * MIN;
    await w.minute(status(w.now + MIN, { 1: { committed: 1 }, 3: { committed: 8 } }));
    expect(w.hour().series.committed.slice(-5)).to.deep.equal([0, null, 8, null, 1]);
  });

  it("does not hold back the minute's other values for a store that is slow to answer", async () => {
    const w = make();
    let answer: any;
    w.now += MIN;
    w.status = status(w.now, { 1: { committed: 2 } });
    const store = w.store;
    w.slow = new Promise((r) => (answer = () => r(store)));
    const reading = w.history.sample();
    await new Promise((r) => setTimeout(r, 5));
    let { latest } = w.hour();
    expect([latest.committed, latest.load, latest.home, latest.db]).to.deep.equal([2, 1.5, 4, null]);
    answer();
    await reading;
    ({ latest } = w.hour());
    expect(latest.db).to.equal(150);
    w.history.stop();
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows[0]).to.include(150);
  });

  it("removes what a write that was cut off left, and nothing else", () => {
    const file = path.join(tmp(), HISTORY_FILE);
    const dir = path.dirname(file);
    for (const f of [`${HISTORY_FILE}.0123456789abcdef.tmp`, `${HISTORY_FILE}.old`, "passkeys.json.0123456789abcdef.tmp"]) fs.writeFileSync(path.join(dir, f), "x");
    make(file);
    expect(fs.readdirSync(dir).sort()).to.deep.equal([`${HISTORY_FILE}.old`, "passkeys.json.0123456789abcdef.tmp"]);
  });

  it("goes on when the file cannot be written, and says so once", async () => {
    const w = make(path.join(tmp(), "not-there", HISTORY_FILE));
    for (let i = 0; i < 8; i++) await w.minute();
    w.history.stop();
    expect(said).to.have.length(1);
    expect(w.hour().latest.pending).to.equal(3);
  });

  describe("the memory of a process and those under it", () => {
    /** A /proc with these processes: [pid, parent, KiB], KiB undefined for one that has ended but is still listed */
    const proc = (list: Array<[number, number, number?]>) => {
      const dir = tmp();
      fs.mkdirSync(path.join(dir, "sys"));
      for (const [pid, parent, kib] of list) {
        fs.mkdirSync(path.join(dir, String(pid)));
        fs.writeFileSync(path.join(dir, String(pid), "stat"), `${pid} (a) b (c) S ${parent} 1 1`);
        fs.writeFileSync(path.join(dir, String(pid), "status"), `Name:\tx\n${kib === undefined ? "" : `VmRSS:\t  ${kib} kB\n`}`);
      }
      return dir;
    };
    const tree: Array<[number, number, number?]> = [[10, 1, 100], [11, 10, 20], [12, 10, 30], [13, 12, 5], [20, 10, 200], [21, 20, 7], [30, 10, 50], [99, 1, 9999], [14, 10]];

    it("adds the workers, and keeps the store and restore the node started apart", () => {
      expect(treeMemory([10, 20, 30], proc(tree))).to.deep.equal([155 * 1024, 207 * 1024, 50 * 1024]);
      expect(treeMemory([10, undefined, 0], proc(tree))).to.deep.equal([412 * 1024, null, null]);
    });

    it("is unknown, not a part, when a process is gone or one of them cannot be read", () => {
      expect(treeMemory([10, 77, 14], proc(tree))).to.deep.equal([412 * 1024, null, null]);
      const dir = proc(tree);
      // Read as a file, a folder fails otherwise than a process that ended
      fs.rmSync(path.join(dir, "13", "status"));
      fs.mkdirSync(path.join(dir, "13", "status"));
      expect(treeMemory([10, 20, 30], dir)).to.deep.equal([null, 207 * 1024, 50 * 1024]);
      fs.rmSync(path.join(dir, "99", "stat"));
      fs.mkdirSync(path.join(dir, "99", "stat"));
      expect(treeMemory([10, 20, 30], dir)).to.deep.equal([null, null, null]);
      expect(treeMemory([10], path.join(dir, "not-there"))).to.deep.equal([null]);
    });
  });

  it("leaves out a process this user may not look at, and says nothing of one it can look at in part", function () {
    // The module itself: the import here is a copy that cannot be changed
    const real = createRequire(__filename)("fs");
    const read = real.readFileSync;
    const dir = tmp();
    for (const [pid, parent] of [[10, 1], [11, 10], [99, 1]]) {
      fs.mkdirSync(path.join(dir, String(pid)));
      fs.writeFileSync(path.join(dir, String(pid), "stat"), `${pid} (a) S ${parent} 1 1`);
      fs.writeFileSync(path.join(dir, String(pid), "status"), "VmRSS:\t 10 kB\n");
    }
    const denied = (file: string, code: string) => {
      real.readFileSync = (f: any, ...rest: any[]) => {
        if (String(f) === path.join(dir, file)) throw Object.assign(new Error(code), { code });
        return read(f, ...rest);
      };
      try {
        return treeMemory([10], dir);
      } finally {
        real.readFileSync = read;
      }
    };
    for (const code of ["EACCES", "EPERM"]) expect(denied("99/stat", code)).to.deep.equal([20 * 1024]);
    expect(denied("99/stat", "EIO")).to.deep.equal([null]);
    expect(denied("11/status", "EACCES")).to.deep.equal([null]);
  });

  it("says a P2P connection is missing only after it stayed down, not for the seconds an idle one takes to come back", () => {
    const down = new P2pDown();
    const read = (at: number, p2p: string) => {
      down.note({ neighbourhood: { neighbours: { a: { isHome: true, p2p }, b: { isHome: true, p2p: "connected" } } } }, at);
      return down.long("a");
    };
    expect(read(1_000_000, "disconnected")).to.equal(false);
    expect(read(1_005_000, "disconnected")).to.equal(false);
    expect(read(1_010_000, "disconnected")).to.equal(true);
    expect(down.long("b")).to.equal(false);
    expect(read(1_040_000, "connected")).to.equal(false);
    expect(read(1_070_000, "disconnected")).to.equal(false);
    // Nothing was read for minutes: this may be another short break
    expect(read(1_370_000, "disconnected")).to.equal(false);
    expect(read(1_430_000, "disconnected")).to.equal(true);
    // The clock was set back
    expect(read(500_000, "disconnected")).to.equal(false);
  });

  it("counts memory only for a process that started before .PID was written", async function () {
    if (process.platform !== "linux") this.skip();
    const nodeDir = tmp();
    const file = path.join(nodeDir, ".PID");
    fs.writeFileSync(file, JSON.stringify({ activeledger: process.pid }));
    const rss = async () => (await new Collectors({ ...AGENT_DEFAULTS, nodeDir }).resources()).rss.node;
    expect(await rss()).to.be.greaterThan(0);
    // A file from before this process started names another one
    const old = new Date(Date.now() - process.uptime() * 1000 - 3600_000);
    fs.utimesSync(file, old, old);
    expect(await rss()).to.equal(null);
    fs.rmSync(nodeDir, { recursive: true, force: true });
  });

  it("reads a cached value again when the clock was set back", async () => {
    let reads = 0;
    const c = new Cached(5000, async () => ++reads);
    await c.get(100_000);
    await c.get(102_000);
    expect(reads).to.equal(1);
    expect(await c.get(50_000)).to.equal(2);
    expect(await c.get(54_000)).to.equal(2);
  });

  describe("on the agent", () => {
    const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

    it("answers signed-in owners only, any of them, and names no database", async () => {
      const dir = tmp();
      const pair = new ActiveCrypto.KeyPair("ed25519");
      const publicPem = pair.generate().pub.pkcs8pem.trim();
      const { keyHash } = addOwner(path.join(dir, "owner", "owners.json"), { label: "o", type: "ed25519", publicPem });
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1" }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      const { port } = (await agent.listen()).address() as any;
      const get = (url: string, sign: boolean) =>
        new Promise<{ status: number; body: any }>((resolve, reject) => {
          const at = `127.0.0.1:${port}`;
          const ts = Date.now();
          const signature = ActiveCrypto.signBoundRequest(pair, keyHash, ts, { method: "GET", host: at, path: url, body: "", audience: agent.agentId }, 2);
          http.get({ host: "127.0.0.1", port, path: url, headers: { host: at, ...(sign ? { "x-owner-key": keyHash, "x-owner-timestamp": String(ts), "x-owner-signature-version": "2", "x-owner-request-signature": signature } : {}) } }, (res) => {
            let text = "";
            res.on("data", (c) => (text += c)).on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
          }).on("error", reject);
        });
      try {
        await agent.history.sample();
        const refused = await get("/o/history?hours=1", false);
        expect(refused.status).to.equal(401);
        expect(refused.body).to.have.keys("error");
        const hour = await get("/o/history?hours=1", true);
        expect(hour.status).to.equal(200);
        expect(hour.body.points).to.equal(60);
        expect(Object.keys(hour.body.series)).to.deep.equal([...HISTORY_FIELDS, ...REASON_FIELDS]);
        expect((await get("/o/history?hours=24", true)).body.points).to.equal(96);
      } finally {
        await agent.close();
      }
      expect(fs.existsSync(path.join(dir, "agent", HISTORY_FILE))).to.equal(true);
    });
  });
});
