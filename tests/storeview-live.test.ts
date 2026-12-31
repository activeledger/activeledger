import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import {
  LiveOpener,
  STOREVIEW_LIVE_EVENT_BYTES,
  STOREVIEW_LIVE_IDLE_MS,
  STOREVIEW_LIVE_PAGE,
  STOREVIEW_LIVE_ROWS,
  StoreView,
  StoreViewLive,
  liveDoc,
  liveEventReader,
  liveRowVolatile,
  liveSince,
  storeEventStream,
} from "../packages/network/src/network/storeview";
import { StoreViewAuth } from "../packages/utilities/src/storeview";
import { nodeViewGet } from "../packages/agent/src/storage";
import { LIVE_POLLING_NOTE, LiveHub, LiveMessage, Viewer, sseEvents, storageUpstream, viewUpstream } from "../packages/agent/src/live";
import { Storage, killAll, startStorage } from "./cov-storage-harness";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
};

const UMID_A = "a".repeat(64);
const UMID_B = "b".repeat(64);
const UMID_C = "c".repeat(64);
const UMID_D = "d".repeat(64);
const STREAM = "1f".repeat(32);
const STREAM2 = "2e".repeat(32);
/** A value kept in volatile on a node that holds sensitive data: it must never reach the agent with the option off */
const SECRET_VALUE = "PAN-4111111111111111-SECRET";

/** Rows that name volatile data in each place a Live row can: id, labels, resend target, a stream a commit wrote */
const volatileRows = (ms: number) => [
  { _id: `event:${ms}-1,${UMID_C}`, name: `${STREAM}:volatile`, data: { pan: SECRET_VALUE }, phase: "commit", contract: "vault@1" },
  { _id: `event:${ms}-2,${UMID_C}`, name: "stored", data: { pan: SECRET_VALUE }, phase: "commit", contract: `${STREAM}:volatile` },
  { _id: `event:${ms}-3,${UMID_C}`, name: "stored", event: `${STREAM}:volatile`, data: {}, phase: "commit", contract: "vault@1" },
  { _id: `event:${ms}-4,${UMID_C}`, name: "stored", data: {}, phase: `${STREAM}:volatile`, contract: "vault@1" },
  { _id: `umid:${ms + 5},${UMID_C}`, revsOut: { [STREAM]: "2-a", [`${STREAM}:volatile`]: "1-b" }, nodes: { a: { vote: true } } },
  { _id: `resent:${UMID_A}`, to: `${UMID_D}:volatile`, until: ms + 60000 },
];

/** Rows as a node writes them to its events database (see activesync umid.ts, query EventEngine, hybridApi recordFailed, host resend) */
const realistic = (ms: number) => [
  {
    _id: `event:${ms}-1,${UMID_A}`,
    name: "transfer",
    data: { amount: 10, note: "event-data-not-for-output" },
    phase: "commit",
    contract: "token@1.0.0",
  },
  {
    _id: `umid:${ms + 5},${UMID_A}`,
    revsOut: { [STREAM]: "3-abc", [STREAM2]: "1-def" },
    umidDocHash: "hash-not-for-output",
    nodes: { "node-1": { vote: true, sig: "sig-not-for-output" }, "node-2": { vote: true }, "node-3": { vote: false } },
  },
  { _id: `fail:${ms + 7},${UMID_B}` },
  { _id: `resent:${UMID_C}`, to: UMID_D, until: ms + 60000 },
];

const viewer = () => {
  const v = { messages: [] as LiveMessage[], ended: false } as any;
  v.send = (m: LiveMessage) => (v.messages.push(m), true);
  v.end = () => (v.ended = true);
  return v as Viewer & { messages: LiveMessage[]; ended: boolean };
};

/** A fake store stream: records opens, and pushes rows on demand */
const fakeStream = () => {
  const f = { opens: 0, closes: 0, row: (_id: string, _data: string) => {}, state: (_s: "open" | "error", _r?: string) => {} };
  const opener: LiveOpener = (row, state) => {
    f.opens++;
    f.row = row;
    f.state = state;
    return { close: () => void f.closes++ };
  };
  return { f, opener };
};

describe("Live in node mode (the node's store view)", () => {
  describe("the rows the node holds", () => {
    it("starts the cursor now, opens the store's stream on the first ask, and gives later rows reduced", () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        expect(f.opens).to.equal(0);
        const first = live.read(undefined, false);
        expect(first).to.deep.equal({ cursor: `${live.epoch}-0`, rows: [], open: false });
        expect(f.opens).to.equal(1);
        f.state("open");
        const ms = 1_795_000_000_000;
        for (const doc of realistic(ms)) {
          const { _id, ...rest } = doc;
          // The stream sends an event row without its prefix, the others whole
          f.row(_id.startsWith("event:") ? _id.slice(6) : _id, JSON.stringify(_id.startsWith("event:") ? rest : doc));
        }
        const r = live.read(liveSince(`since=${first.cursor}`)!, false) as any;
        expect(r.open).to.equal(true);
        expect(r.cursor).to.equal(`${live.epoch}-4`);
        expect(r.rows.map((x: any) => x.id)).to.deep.equal([`${ms}-1,${UMID_A}`, `umid:${ms + 5},${UMID_A}`, `fail:${ms + 7},${UMID_B}`, `resent:${UMID_C}`]);
        expect(r.rows[0].doc).to.deep.equal({ name: "transfer", phase: "commit", contract: "token@1.0.0" });
        expect(r.rows[1].doc).to.deep.equal({ revsOut: { [STREAM]: 1, [STREAM2]: 1 }, nodes: { 0: { vote: true }, 1: { vote: true }, 2: { vote: false } } });
        expect(r.rows[3].doc).to.deep.equal({ to: UMID_D });
        expect(JSON.stringify(r)).to.not.include("not-for-output");
        expect(live.read(liveSince(`since=${r.cursor}`)!, false)).to.deep.include({ rows: [], cursor: r.cursor });
        // A second ask from the start gets nothing old
        expect(live.read(undefined, false).rows).to.deep.equal([]);
        expect(f.opens).to.equal(1);
      } finally {
        live.close();
      }
    });

    it("pages, counts rows dropped from the ring, and starts again for another node process", () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        const start = live.read(undefined, false).cursor;
        f.state("open");
        for (let i = 0; i < STOREVIEW_LIVE_PAGE + 50; i++) f.row(`umid:${1_795_000_000_000 + i},${UMID_A}`, "{}");
        const one = live.read(liveSince(`since=${start}`)!, false) as any;
        expect(one.rows).to.have.length(STOREVIEW_LIVE_PAGE);
        expect(one.more).to.equal(true);
        const two = live.read(liveSince(`since=${one.cursor}`)!, false) as any;
        expect(two.rows).to.have.length(50);
        expect(two.more).to.equal(undefined);
        for (let i = 0; i < STOREVIEW_LIVE_ROWS + 30; i++) f.row(`fail:${1_795_000_100_000 + i},${UMID_B}`, "{}");
        const late = live.read(liveSince(`since=${two.cursor}`)!, false) as any;
        expect(late.missed).to.equal(30);
        expect(late.rows[0].id).to.equal(`fail:${1_795_000_100_030},${UMID_B}`);
        const other = live.read({ epoch: "0".repeat(16), seq: 3 }, false) as any;
        expect(other).to.deep.include({ rows: [], reset: true });
        expect(other.cursor).to.match(new RegExp(`^${live.epoch}-\\d+$`));
        // A row that is not JSON, or an id too long, is not kept
        const before = live.read(undefined, false).cursor;
        f.row("umid:1,x", "not json");
        f.row(`umid:1,${"x".repeat(600)}`, "{}");
        expect(live.read(liveSince(`since=${before}`)!, false).rows).to.deep.equal([]);
      } finally {
        live.close();
      }
    });

    it("blocks every row that names volatile data unless the node shows volatile data, without a count", () => {
      const { f, opener } = fakeStream();
      // Held while the node shows volatile data; read with it off, still blocked
      const live = new StoreViewLive(opener, undefined, undefined, () => true);
      try {
        const start = live.read(undefined, false).cursor;
        f.state("open");
        const ms = 1_795_000_000_000;
        const rows = volatileRows(ms);
        for (const doc of rows) {
          const { _id, ...rest } = doc;
          f.row(_id.startsWith("event:") ? _id.slice(6) : _id, JSON.stringify(_id.startsWith("event:") ? rest : doc));
        }
        f.row(`umid:${ms + 9},${UMID_B}`, JSON.stringify({ revsOut: { [STREAM2]: "1-a" } }));
        const off = live.read(liveSince(`since=${start}`)!, false) as any;
        expect(off.rows).to.deep.equal([{ id: `umid:${ms + 9},${UMID_B}`, doc: { revsOut: { [STREAM2]: 1 } } }]);
        expect(off).to.not.have.property("hiddenVolatile");
        expect(JSON.stringify(off)).to.not.match(/volatile"|:volatile|PAN-/);
        const on = live.read(liveSince(`since=${start}`)!, true) as any;
        expect(on.rows).to.have.length(rows.length + 1);
        const text = JSON.stringify(on.rows);
        expect(text.split(":volatile").length - 1).to.equal(6);
        // Event data stays on the node either way
        expect(text).to.not.include(SECRET_VALUE);
      } finally {
        live.close();
      }
    });

    it("keeps no row that names volatile data while the node does not show it: no place in the ring, no number, no part in missed", () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        const start = live.read(undefined, false).cursor;
        f.state("open");
        f.row(`fail:1795000000000,${UMID_A}`, "{}");
        // More blocked rows than the ring holds, of every kind, and one too large to check
        for (let i = 0; i < STOREVIEW_LIVE_ROWS + 50; i++) f.row(`umid:${1_795_000_000_001 + i},${UMID_B}`, JSON.stringify({ revsOut: { [`${STREAM}:volatile`]: "1-a" } }));
        for (let i = 0; i < 10; i++) f.row(`${1_795_000_000_000 + i}-1,${UMID_C}`, JSON.stringify({ name: "vo.la.tile" }));
        f.row(`${1_795_000_000_100}-1,${UMID_C}`, null);
        f.row(`fail:1795000000200,${UMID_D}`, "{}");
        const off = live.read(liveSince(`since=${start}`)!, false) as any;
        expect(off.rows.map((r: any) => r.id)).to.deep.equal([`fail:1795000000000,${UMID_A}`, `fail:1795000000200,${UMID_D}`]);
        expect(off).to.not.have.any.keys("missed", "more");
        // The cursor counts the two rows kept, nothing else
        expect(off.cursor).to.equal(`${live.epoch}-2`);
        expect(live.read(liveSince(`since=${start}`)!, true).rows).to.have.length(2);
      } finally {
        live.close();
      }
    });

    it("decides on the whole label, not a cut one, and blocks a commit with a stream name too long to keep", () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener, undefined, undefined, () => true);
      try {
        const start = live.read(undefined, false).cursor;
        f.state("open");
        const late = `${"a".repeat(600)}:volatile`;
        const long = "b".repeat(600);
        // The mark past character 512, in each label
        for (const [i, k] of ["name", "event", "contract", "phase", "to"].entries()) f.row(`${1_795_000_000_000 + i}-1,${UMID_A}`, JSON.stringify({ [k]: late }));
        f.row(`umid:1795000000010,${UMID_B}`, JSON.stringify({ revsOut: { [STREAM]: "1-a", [long]: "1-b" } }));
        f.row(`resent:${UMID_C}`, JSON.stringify({ to: long }));
        // A long label without the mark: the row is sent, the label left out
        f.row(`1795000000020-1,${UMID_D}`, JSON.stringify({ name: long, contract: "c@1" }));
        const off = live.read(liveSince(`since=${start}`)!, false) as any;
        expect(off.rows).to.deep.equal([{ id: `1795000000020-1,${UMID_D}`, doc: { contract: "c@1" } }]);
        expect(JSON.stringify(off)).to.not.include("volatile").and.not.include(long);
        const on = live.read(liveSince(`since=${start}`)!, true) as any;
        expect(on.rows).to.have.length(8);
        // Shown, but never cut: a label over 512 characters is left out
        expect(JSON.stringify(on.rows)).to.not.include("aaaa:volatile").and.not.include(long);
        expect(liveRowVolatile(`umid:1,${UMID_B}`, { revsOut: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i === 99 ? `${STREAM}:volatile` : `s${i}`, "1"])) })).to.equal(true);
      } finally {
        live.close();
      }
    });

    it("holds the transactions this node refused, by id, time and code, only while an agent asks, in the same bounded ring", () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        // Nobody is watching: nothing is kept or numbered
        live.refused(UMID_A, 1505);
        const start = live.read(undefined, false).cursor;
        expect(start).to.equal(`${live.epoch}-0`);
        f.state("open");
        const before = Date.now();
        live.refused(UMID_B, 1505);
        live.refused(UMID_C);
        // Never anything but a whole number the engine could use
        live.refused(UMID_D, "text-not-for-output" as any);
        live.refused("x".repeat(600), 1505);
        const r = live.read(liveSince(`since=${start}`)!, false) as any;
        expect(r.rows.map((x: any) => x.doc)).to.deep.equal([{ code: 1505 }, {}, {}]);
        expect(r.rows.map((x: any) => x.id.split(",")[1])).to.deep.equal([UMID_B, UMID_C, UMID_D]);
        const at = Number(/^fail:(\d+),/.exec(r.rows[0].id)![1]);
        expect(at).to.be.within(before, Date.now());
        for (let i = 0; i < STOREVIEW_LIVE_ROWS + 30; i++) live.refused(UMID_B, 1505);
        expect((live as any).rows).to.have.length(STOREVIEW_LIVE_ROWS);
        expect((live.read(liveSince(`since=${r.cursor}`)!, false) as any).missed).to.equal(30);
        live.close();
        live.refused(UMID_A, 1505);
        expect((live as any).rows).to.have.length(0);
      } finally {
        live.close();
      }
    });

    it("says why the store's stream failed, opens it again while asked, and closes it when told", async () => {
      const { f, opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        live.read(undefined, false);
        f.state("error", "the store answered 500");
        expect(f.closes).to.equal(1);
        expect(live.read(undefined, false)).to.deep.include({ open: false, reason: "the store answered 500" });
        expect(live.streaming).to.equal(true);
        expect(f.opens).to.equal(1);
      } finally {
        live.close();
      }
      expect(live.streaming).to.equal(false);
    });

    /** Timers the test fires by hand */
    const fakeTimers = () => {
      const list: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
      return {
        list,
        live: () => list.filter((t) => !t.cleared),
        set: (fn: () => void, ms: number) => (list.push({ fn, ms, cleared: false }), list[list.length - 1]),
        clear: (t: any) => void (t && (t.cleared = true)),
        fire: (t: { fn: () => void; cleared: boolean }) => ((t.cleared = true), t.fn()),
      };
    };

    it("closes the store's stream 30 s after the agent last asked", () => {
      const { f, opener } = fakeStream();
      const timers = fakeTimers();
      const live = new StoreViewLive(opener, () => "", timers);
      live.read(undefined, false);
      f.state("open");
      expect(timers.live().map((t) => t.ms)).to.deep.equal([STOREVIEW_LIVE_IDLE_MS]);
      // Another ask starts the 30 s again
      live.read(undefined, false);
      expect(timers.live()).to.have.length(1);
      expect(timers.list).to.have.length(2);
      f.row("umid:1795000000000,x", "{}");
      timers.fire(timers.live()[0]);
      expect(live.streaming).to.equal(false);
      expect(f.closes).to.equal(1);
      // The next ask opens it again, with nothing kept from before
      const again = live.read(undefined, false);
      expect(f.opens).to.equal(2);
      expect(again.open).to.equal(false);
      live.close();
    });

    it("waits twice as long each time the store's stream fails, up to 30 s, and from 3 s again once it opened", () => {
      const { f, opener } = fakeStream();
      const timers = fakeTimers();
      const live = new StoreViewLive(opener, () => "", timers);
      live.read(undefined, false);
      const waits: number[] = [];
      for (let i = 0; i < 6; i++) {
        f.state("error", "the store answered 500");
        // The idle timer was set by the ask; the retry is the one set since
        const retry = timers.live().slice(-1)[0];
        waits.push(retry.ms);
        timers.fire(retry);
      }
      expect(waits).to.deep.equal([3000, 6000, 12000, 24000, 30000, 30000]);
      expect(f.opens).to.equal(7);
      f.state("open");
      f.state("error", "the store ended its event stream");
      expect(timers.live().slice(-1)[0].ms).to.equal(3000);
      live.close();
      expect(timers.live()).to.deep.equal([]);
    });

    it("opens the stream again when a reload moves the store or renames the events database", () => {
      const { f, opener } = fakeStream();
      let target = "http://127.0.0.1:5259|activeledgerevents";
      const live = new StoreViewLive(opener, () => target, fakeTimers());
      const start = live.read(undefined, false).cursor;
      f.state("open");
      f.row("umid:1795000000000,old", "{}");
      live.read(undefined, false);
      expect([f.opens, f.closes]).to.deep.equal([1, 0]);
      target = "http://127.0.0.1:5259|eventsrenamed";
      const after = live.read(liveSince(`since=${start}`)!, false) as any;
      expect([f.opens, f.closes]).to.deep.equal([2, 1]);
      // Rows read from the old database are dropped
      expect(after.rows).to.deep.equal([]);
      expect(after.open).to.equal(false);
      live.close();
    });

    it("keeps only what Live shows of a document", () => {
      expect(liveDoc({ _id: "x", name: "n", data: { a: 1 }, $tx: {}, nodes: { a: { vote: true, sig: "s" }, b: {} } })).to.deep.equal({ name: "n", nodes: { 0: { vote: true }, 1: { vote: null } } });
      expect(liveDoc(null)).to.deep.equal({});
      expect(Object.keys((liveDoc({ revsOut: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`s${i}`, "1-a"])) }) as any).revsOut)).to.have.length(64);
      // A name too long to keep whole is left out, not cut (cutting could take off a ":volatile" mark)
      const long = `${"s".repeat(600)}:volatile`;
      expect(liveDoc({ to: long, revsOut: { [long]: "1-a", short: "1-b" } })).to.deep.equal({ revsOut: { short: 1 } });
    });

    it("reads only a cursor it gave", () => {
      expect(liveSince("")).to.equal(undefined);
      expect(liveSince("since=0123456789abcdef-12")).to.deep.equal({ epoch: "0123456789abcdef", seq: 12 });
      for (const q of ["since=", "since=xyz-1", "since=0123456789abcdef-1&limit=5", "limit=5", "since=0123456789abcdef--1", "since=0123456789ABCDEF-1"]) expect(liveSince(q), q).to.equal(null);
    });
  });

  it("discards the rest of a line too long to keep, so its data cannot be read as an id, in both readers", () => {
    const chunks = [`id:${UMID_A}-real\ndata:{"name":"${"x".repeat(150)}`, `x"id:umid:999,made-up"}\n`, `\nid:umid:5,${UMID_B}\ndata:{}\n\n`];
    // The middle chunk is the rest of the over-long line, with an id field in its data
    const tricky = [chunks[0], `id:umid:999,made-up"}\n`, chunks[2]];
    for (const feed of [chunks, tricky]) {
      const node: Array<[string, string | null]> = [];
      const readNode = liveEventReader((id, data) => node.push([id, data]), 100);
      const agent: Array<[string, string]> = [];
      const readAgent = sseEvents((id, data) => agent.push([id, data]), 100);
      for (const c of feed) {
        readNode(c);
        readAgent(c);
      }
      expect(node).to.deep.equal([[`${UMID_A}-real`, null], [`umid:5,${UMID_B}`, "{}"]]);
      expect(agent).to.deep.equal([[`umid:5,${UMID_B}`, "{}"]]);
    }
  });

  describe("the view operation", () => {
    const SECRET = "ab".repeat(32);
    const keyFile = () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "storeview-live-")), "storeview.key");
      fs.writeFileSync(file, SECRET, { mode: 0o640 });
      fs.chmodSync(file, 0o640);
      return file;
    };
    const none = { info: async () => ({}), allDocs: async () => ({ rows: [] }), get: async () => ({}) };
    const make = (live?: StoreViewLive, port: () => number | string = () => 5260) =>
      new StoreView({
        dbs: () => ({ activeledger: none, activeledgerevents: none }),
        enabled: () => true,
        volatile: () => false,
        keyFile: (() => {
          const f = keyFile();
          return () => f;
        })(),
        port,
        ...(live ? { live: { db: () => "activeledgerevents", rows: live } } : {}),
      });
    let n = 0;
    const signed = (pathAndQuery: string, port = 5260) => {
      const [p, q = ""] = pathAndQuery.split("?");
      const time = Date.now();
      const nonce = (++n).toString(16).padStart(32, "0");
      const target = `/a/storeview/${p}${q ? `?${q}` : ""}`;
      return { method: "GET", path: p, query: q, remoteLoopback: true, time: String(time), nonce, signature: StoreViewAuth.signRequest(SECRET, StoreViewAuth.audience(port), time, nonce, "GET", target) };
    };

    it("answers only on the events database, only with a cursor it gave, signed like every answer", async () => {
      const { opener } = fakeStream();
      const live = new StoreViewLive(opener);
      try {
        const view = make(live);
        const req = signed("activeledgerevents/_live");
        const a = await view.handle(req);
        expect(a.status).to.equal(200);
        expect(JSON.parse(a.body)).to.deep.include({ rows: [], open: false });
        expect(a.headers["x-storeview-reply"]).to.equal(StoreViewAuth.signReply(SECRET, req.nonce, 200, a.body));
        const other = await view.handle(signed("activeledger/_live"));
        expect(other.status).to.equal(400);
        expect(JSON.parse(other.body)).to.deep.equal({ error: "Live rows are read from the events database, activeledgerevents", live: "not this database" });
        expect((await view.handle(signed("activeledgerevents/_live?since=nope"))).status).to.equal(400);
        expect((await view.handle(signed("activeledgerevents/_live?limit=5"))).status).to.equal(400);
        expect((await view.handle({ ...signed("activeledgerevents/_live"), remoteLoopback: false })).status).to.equal(404);
        // A node without it (an older release) refuses the id
        expect((await make().handle(signed("activeledgerevents/_live"))).status).to.equal(400);
      } finally {
        live.close();
      }
    });

    describe("against the real storage process, read by the agent", function () {
      this.timeout(60000);
      let s: Storage;
      let server: http.Server;
      let base: string;
      let rows: StoreViewLive;
      let showVolatile = false;
      before(async () => {
        s = await startStorage(["level"]);
        expect((await s.req("PUT", "/activeledgerevents")).status).to.be.oneOf([200, 201]);
        rows = new StoreViewLive(storeEventStream(() => `http://127.0.0.1:${s.port}`, () => "activeledgerevents"), undefined, undefined, () => showVolatile);
        let port = "";
        const file = keyFile();
        const view = new StoreView({
          dbs: () => ({ activeledgerevents: none }),
          enabled: () => true,
          volatile: () => showVolatile,
          keyFile: () => file,
          port: () => port,
          live: { db: () => "activeledgerevents", rows },
        });
        server = http.createServer(async (req, res) => {
          const [p, q = ""] = String(req.url).split("?");
          const a = await view.handle({ method: String(req.method), path: p.slice("/a/storeview/".length), query: q, remoteLoopback: true, time: req.headers["x-storeview-time"] as string, nonce: req.headers["x-storeview-nonce"] as string, signature: req.headers["x-storeview-signature"] as string });
          res.writeHead(a.status, a.headers);
          res.end(a.body);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
        port = String((server.address() as net.AddressInfo).port);
        base = `http://127.0.0.1:${port}`;
      });
      after(async () => {
        rows?.close();
        await new Promise((r) => server?.close(r));
        await s?.stop();
        s?.cleanup();
        killAll();
      });

      const hubs: LiveHub[] = [];
      afterEach(() => hubs.splice(0).forEach((h) => h.shutdown()));

      it("shows the same transactions as direct mode, polled, without event data or volatile streams", async () => {
        const polled = new LiveHub(viewUpstream((p) => nodeViewGet(base, SECRET, p), () => "activeledgerevents", 200), () => false);
        polled.note = LIVE_POLLING_NOTE;
        const direct = new LiveHub(storageUpstream(s.port, "activeledgerevents"), () => false);
        hubs.push(polled, direct);
        const vp = viewer();
        const vd = viewer();
        polled.join(vp, "k");
        direct.join(vd, "k");
        await until(() => vp.messages.some((m) => m.type === "state" && m.state === "live") && vd.messages.some((m) => m.type === "state" && m.state === "live"));
        expect(vp.messages[0]).to.deep.include({ type: "state", note: LIVE_POLLING_NOTE });
        const ms = Date.now();
        for (const doc of realistic(ms)) expect((await s.req("POST", "/activeledgerevents", doc)).status).to.be.oneOf([200, 201]);
        await until(() => polled.trees.size >= 4 && direct.trees.size >= 4);
        const shape = (h: LiveHub) => h.trees.list().map((t) => ({ umid: t.umid, outcome: t.outcome, contract: t.contract, streams: t.streams, kids: t.children.map((c) => [c.kind, c.name ?? null, c.votes ?? null, c.to ?? null, c.note ?? null]) }));
        expect(shape(polled)).to.deep.equal(shape(direct));
        const a = polled.trees.get(UMID_A)!;
        expect(a).to.deep.include({ outcome: "committed", contract: "token@1.0.0", streams: [STREAM, STREAM2] });
        expect(a.children.map((c) => c.kind)).to.deep.equal(["event", "committed"]);
        expect(a.children[1]).to.deep.include({ votes: { yes: 2, no: 1 } });
        expect(polled.trees.get(UMID_B)!.outcome).to.equal("failed");
        expect(polled.trees.get(UMID_D)!.children[0].note).to.equal(`replaces ${UMID_C}`);
        const sent = JSON.stringify(vp.messages);
        expect(sent).to.not.include("not-for-output");
        expect(sent).to.not.include(":volatile");
      });

      it("blocks the same rows in direct mode as the node does, with nothing in their place and no count", async () => {
        showVolatile = false;
        const polled = new LiveHub(viewUpstream((p) => nodeViewGet(base, SECRET, p), () => "activeledgerevents", 200), () => false);
        const direct = new LiveHub(storageUpstream(s.port, "activeledgerevents"), () => false);
        hubs.push(polled, direct);
        const vp = viewer();
        const vd = viewer();
        polled.join(vp, "k");
        direct.join(vd, "k");
        await until(() => vp.messages.some((m) => m.type === "state" && m.state === "live") && vd.messages.some((m) => m.type === "state" && m.state === "live"));
        const ms = Date.now() + 2000000;
        // Volatile rows, then one ordinary row of the same transaction, so both hubs are known to have read past them
        for (const doc of [...volatileRows(ms).filter((d) => !d._id.startsWith("resent:")), { _id: `fail:${ms + 9},${UMID_C}` }]) expect((await s.req("POST", "/activeledgerevents", doc)).status).to.be.oneOf([200, 201]);
        await until(() => !!polled.trees.get(UMID_C) && !!direct.trees.get(UMID_C));
        const kids = (h: LiveHub) => h.trees.get(UMID_C)!.children.map((c) => ({ kind: c.kind, id: c.id, name: c.name ?? null, streams: c.streams ?? null }));
        expect(kids(direct)).to.deep.equal(kids(polled));
        expect(kids(direct)).to.deep.equal([{ kind: "failed", id: `fail:${ms + 9},${UMID_C}`, name: null, streams: null }]);
        for (const v of [vp, vd]) expect(JSON.stringify(v.messages)).to.not.include(":volatile").and.not.include(SECRET_VALUE).and.not.include("hidden");
      });

      it("never lets volatile names leave the node with the option off, and gives them with it on", async () => {
        const ask = async (since: string) => (await nodeViewGet(base, SECRET, `/activeledgerevents/_live${since ? `?since=${since}` : ""}`)).body;
        const start = (await ask("")).cursor;
        await until(() => rows.read(undefined, false).open === true);
        // Held while the node shows volatile data, then read with it off
        showVolatile = true;
        const ms = Date.now();
        for (const doc of volatileRows(ms)) expect((await s.req("POST", "/activeledgerevents", doc)).status).to.be.oneOf([200, 201]);
        let off: any;
        await until(() => rows.read(liveSince(`since=${start}`)!, true).rows.length >= 6);
        showVolatile = false;
        off = await ask(start);
        expect(off.rows).to.deep.equal([]);
        expect(off).to.not.have.property("hiddenVolatile");
        expect(JSON.stringify(off)).to.not.include("volatile\"").and.not.include(":volatile").and.not.include(SECRET_VALUE);
        // And through the agent's hub, as a viewer gets it
        const hub = new LiveHub(viewUpstream((p) => nodeViewGet(base, SECRET, p), () => "activeledgerevents", 100), () => false);
        hubs.push(hub);
        const v = viewer();
        hub.join(v, "k");
        await until(() => v.messages.some((m) => m.type === "state" && m.state === "live"));
        for (const doc of volatileRows(ms + 1000)) expect((await s.req("POST", "/activeledgerevents", { ...doc, _id: doc._id.replace(String(ms), String(ms + 1000)).replace(`resent:${UMID_A}`, `resent:${UMID_B}`) })).status).to.be.oneOf([200, 201]);
        await sleep(600);
        expect(JSON.stringify(v.messages)).to.not.include(":volatile").and.not.include(SECRET_VALUE).and.not.include("[volatile hidden]");
        showVolatile = true;
        try {
          const on = await ask(start);
          expect(on.rows.length).to.be.at.least(6);
          expect(JSON.stringify(on.rows)).to.include(`${STREAM}:volatile`).and.include(`${UMID_D}:volatile`);
          expect(JSON.stringify(on)).to.not.include(SECRET_VALUE);
        } finally {
          showVolatile = false;
        }
      });

      it("tells viewers how many rows the node dropped before they were asked for", async () => {
        let asks = 0;
        const answers = [
          { cursor: "0123456789abcdef-0", rows: [], open: true },
          { cursor: "0123456789abcdef-40", rows: [{ id: `umid:1795000000000,${UMID_A}`, doc: {} }], open: true, missed: 39 },
        ];
        const hub = new LiveHub(viewUpstream(async () => ({ status: 200, body: answers[Math.min(asks++, 1)] }), () => "activeledgerevents", 50), () => false);
        hubs.push(hub);
        const v = viewer();
        hub.join(v, "k");
        await until(() => v.messages.some((m) => m.type === "dropped"));
        expect(v.messages.filter((m) => m.type === "dropped")[0]).to.deep.equal({ type: "dropped", count: 39 });
      });

      it("says why when the view refuses, and waits longer before each new try", async () => {
        const states: Array<[string, string | undefined]> = [];
        const asks: number[] = [];
        const opener = viewUpstream(async (p) => (asks.push(Date.now()), nodeViewGet(base, "cd".repeat(32), p)), () => "activeledgerevents", 100);
        for (let i = 0; i < 3; i++) {
          const up = opener(() => {}, (st, reason) => states.push([st, reason]));
          await until(() => states.length === i + 1);
          up.close();
        }
        expect(states.every(([st, reason]) => st === "error" && /refused this agent's signature/.test(String(reason)))).to.equal(true);
        // The first new feed asks at once, the next after 100 ms, then 200 ms
        expect(asks).to.have.length(3);
        expect(asks[1] - asks[0]).to.be.at.least(95);
        expect(asks[2] - asks[1]).to.be.at.least(195);
        const old = viewUpstream(async () => ({ status: 400, body: { error: "not a document id" } }), () => "activeledgerevents");
        const seen: Array<string | undefined> = [];
        old(() => {}, (_s, reason) => seen.push(reason));
        await until(() => seen.length === 1);
        expect(seen[0]).to.include("update the node");
        const mismatch = viewUpstream(async () => ({ status: 400, body: { error: "Live rows are read from the events database, eventsB", live: "not this database" } }), () => "activeledgerevents");
        const said: Array<string | undefined> = [];
        mismatch(() => {}, (_s, reason) => said.push(reason));
        await until(() => said.length === 1);
        expect(said[0]).to.equal("the node reads Live rows from another events database than activeledgerevents, the one the public config names: Live rows are read from the events database, eventsB");
        expect(said[0]).to.not.include("update the node");
      });

      it("keeps a row too large to parse by its id alone, and only while volatile data is shown (it cannot be checked)", async () => {
        const live = new StoreViewLive(storeEventStream(() => `http://127.0.0.1:${s.port}`, () => "activeledgerevents"), undefined, undefined, () => true);
        try {
          const start = live.read(undefined, false).cursor;
          await until(() => live.read(undefined, false).open === true);
          const ms = Date.now();
          const big = { _id: `event:${ms}-1,${UMID_B}`, name: "bulk", data: { blob: "x".repeat(STOREVIEW_LIVE_EVENT_BYTES + 10) }, phase: "commit", contract: "big@1" };
          const small = { _id: `event:${ms}-2,${UMID_B}`, name: "small", data: {}, phase: "commit", contract: "big@1" };
          for (const doc of [big, small]) expect((await s.req("POST", "/activeledgerevents", doc)).status).to.be.oneOf([200, 201]);
          let got: any[] = [];
          await until(() => (got = (live.read(liveSince(`since=${start}`)!, true) as any).rows).length >= 2);
          expect(got).to.deep.equal([
            { id: `${ms}-1,${UMID_B}`, doc: {} },
            { id: `${ms}-2,${UMID_B}`, doc: { name: "small", phase: "commit", contract: "big@1" } },
          ]);
          expect((live.read(liveSince(`since=${start}`)!, false) as any).rows).to.deep.equal([{ id: `${ms}-2,${UMID_B}`, doc: { name: "small", phase: "commit", contract: "big@1" } }]);
        } finally {
          live.close();
        }
      });

      it("closes the store's stream once the agent stops asking", async () => {
        const live = new StoreViewLive(storeEventStream(() => `http://127.0.0.1:${s.port}`, () => "activeledgerevents"));
        live.read(undefined, false);
        await until(() => live.read(undefined, false).open === true);
        expect(live.streaming).to.equal(true);
        live.close();
        expect(live.streaming).to.equal(false);
        const failing = new StoreViewLive(storeEventStream(() => "unix:/nowhere", () => "activeledgerevents"));
        failing.read(undefined, false);
        await until(() => typeof (failing.read(undefined, false) as any).reason === "string");
        expect((failing.read(undefined, false) as any).reason).to.include("not http or https");
        failing.close();
      });
    });
  });
});
