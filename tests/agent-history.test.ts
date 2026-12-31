import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { AGENT_DEFAULTS, HostAccess } from "../packages/agent/src/config";
import { addOwner } from "../packages/agent/src/auth";
import { HISTORY_FIELDS, History } from "../packages/agent/src/history";
import { AgentServer, HISTORY_FILE } from "../packages/agent/src/server";

const MIN = 60000;
/** 7 s past a whole minute, as the agent reads */
const T0 = 29_900_000 * MIN + 7000;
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

const make = (file = path.join(tmp(), HISTORY_FILE)) => {
  const w = {
    now: T0,
    file,
    status: undefined as any,
    host: host() as any,
    store: { reachable: true, databases: [{ name: "a", dataSize: 100 }, { name: "b", dataSize: 50 }] } as any,
    history: undefined as unknown as History,
    open: () => {
      const get = (v: () => any) => ({ get: async () => { const x = v(); if (!x) throw new Error("down"); return x; } });
      w.history = new History(file, { node: get(() => w.status), store: get(() => w.store), resources: async () => { if (!w.host) throw new Error("no"); return w.host; } } as any, () => w.now);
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
  afterEach(() => { console.error = error; });

  it("reads everything the graphs show, and has nothing for the minutes before", async () => {
    const w = make();
    await w.minute(status(w.now + MIN, { 1: { committed: 5, refused: 2, missed: 1 } }));
    const v = w.hour();
    expect(v.latest).to.deep.equal({ committed: 5, refused: 2, missed: 1, pending: 3, home: 4, needed: 3, configured: 4, db: 150, load: 1.5, cpus: 8, memory: 16e9, node: 600, store: 300, restore: null, diskFree: 40e9, diskTotal: 100e9 });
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
  });

  it("keeps 24 hours in one small file only the agent's user can read, over a restart, with a gap for the time between", async () => {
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
    expect(JSON.parse(fs.readFileSync(w.file, "utf8")).rows).to.have.length(4);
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

  it("goes on when the file cannot be written, and says so once", async () => {
    const w = make(path.join(tmp(), "not-there", HISTORY_FILE));
    for (let i = 0; i < 8; i++) await w.minute();
    w.history.stop();
    expect(said).to.have.length(1);
    expect(w.hour().latest.pending).to.equal(3);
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
        expect(Object.keys(hour.body.series)).to.deep.equal([...HISTORY_FIELDS]);
        expect((await get("/o/history?hours=24", true)).body.points).to.equal(96);
      } finally {
        await agent.close();
      }
      expect(fs.existsSync(path.join(dir, "agent", HISTORY_FILE))).to.equal(true);
    });
  });
});
