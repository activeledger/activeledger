import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveDSConnect } from "../packages/options/src";
import { STOREVIEW_DOCS_CHUNK, STOREVIEW_MAX_INFLIGHT, STOREVIEW_READ_MS, StoreView, StoreViewDb, documentId } from "../packages/network/src/network/storeview";
import { PAGE_FILL_MAX_READ, StoreViewAuth, fillPage } from "../packages/utilities/src/storeview";
import { syncStoreViewKey } from "../packages/agent/src/publicconfig";
import { Storage, killAll, openStream, startStorage } from "./cov-storage-harness";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "storeview-"));

describe("Node store view for the dashboard agent", () => {
  const SECRET = "ab".repeat(32);
  const rows = [
    { id: "s1", key: "s1", value: { rev: "1-a" }, doc: { _id: "s1", _rev: "1-a", balance: 5 } },
    { id: "s1:stream", key: "s1:stream", value: { rev: "1-b" } },
    { id: "s1:volatile", key: "s1:volatile", value: { rev: "1-c" }, doc: { _id: "s1:volatile", secret: "local" } },
  ];
  const asked: any[] = [];
  const db = (name: string): StoreViewDb => ({
    info: async () => ({ db_name: name, doc_count: 3, data_size: 100, extra: "not passed on" }),
    allDocs: async (o: any) => (asked.push(o), { total_rows: 3, rows: o.descending ? rows.slice().reverse() : rows }),
    get: async (id: string) => rows.find((r) => r.id === id)?.doc ?? (id === "marker" ? { notFound: true, code: "LEVEL_NOT_FOUND" } : Promise.reject(new Error("missing"))),
  });
  let clock = 1_800_000_000_000;
  const make = (over: Partial<{ enabled: boolean; volatile: boolean; keyFile: string; db: StoreViewDb }> = {}) => {
    const dir = tmp();
    const keyFile = path.join(dir, "storeview.key");
    fs.writeFileSync(keyFile, SECRET, { mode: 0o640 });
    fs.chmodSync(keyFile, 0o640);
    return new StoreView({
      dbs: () => ({ activeledger: over.db ?? db("activeledger"), activeledgerevents: db("activeledgerevents") }),
      enabled: () => over.enabled ?? true,
      volatile: () => over.volatile ?? false,
      keyFile: () => over.keyFile ?? keyFile,
      port: () => 5260,
      now: () => clock,
    });
  };
  let n = 0;
  const signed = (pathAndQuery: string, opts: { secret?: string; port?: number; time?: number; nonce?: string; loopback?: boolean; forwardedBy?: string } = {}) => {
    const [p, q = ""] = pathAndQuery.split("?");
    const time = opts.time ?? clock;
    const nonce = opts.nonce ?? (++n).toString(16).padStart(32, "0");
    const target = `/a/storeview/${p}${q ? `?${q}` : ""}`;
    return { method: "GET", path: p, query: q, remoteLoopback: opts.loopback ?? true, forwardedBy: opts.forwardedBy, time: String(time), nonce, signature: StoreViewAuth.signRequest(opts.secret ?? SECRET, StoreViewAuth.audience(opts.port ?? 5260), time, nonce, "GET", target) };
  };
  const body = (a: { body: string }) => JSON.parse(a.body);

  it("answers only loopback, only when on, only with a key, and signs its answer over the nonce", async () => {
    // Off this machine, and when off, it is any unknown route
    for (const a of [await make().handle(signed("_all_dbs", { loopback: false })), await make({ enabled: false }).handle(signed("_all_dbs")), await make({ enabled: false }).handle(signed("_all_dbs", { loopback: false }))]) {
      expect(a.status).to.equal(404);
      expect(body(a)).to.deep.equal({ error: "Not Found" });
    }
    expect((await make({ keyFile: "/nonexistent/storeview.key" }).handle(signed("_all_dbs"))).status).to.equal(503);
    const req = signed("_all_dbs");
    const a = await make().handle(req);
    expect(a.status).to.equal(200);
    expect(body(a)).to.deep.equal(["activeledger", "activeledgerevents"]);
    expect(a.headers["x-storeview-reply"]).to.equal(StoreViewAuth.signReply(SECRET, req.nonce, 200, a.body));
  });

  it("refuses another key, another node's audience, an old time, a changed path and a used nonce", async () => {
    const view = make();
    expect((await view.handle(signed("_all_dbs", { secret: "cd".repeat(32) }))).status).to.equal(401);
    expect((await view.handle(signed("_all_dbs", { port: 5261 }))).status).to.equal(401);
    expect((await view.handle(signed("_all_dbs", { time: clock - 31000 }))).status).to.equal(401);
    const moved = signed("activeledger");
    expect((await view.handle({ ...moved, path: "activeledgerevents" })).status).to.equal(401);
    const once = signed("activeledger");
    expect((await view.handle(once)).status).to.equal(200);
    const again = await view.handle(once);
    expect(again.status).to.equal(401);
    expect(body(again).error).to.equal("nonce already used");
    expect(again.headers).to.deep.equal({});
  });

  it("rebuilds every query value, caps the page, and refuses anything else", async () => {
    const view = make();
    asked.length = 0;
    const ok = await view.handle(signed(`activeledger/_all_docs?startkey=${encodeURIComponent('"s"')}&endkey=${encodeURIComponent('"s~"')}&limit=201&include_docs=true&descending=false`));
    expect(ok.status).to.equal(200);
    // With documents, read a chunk at a time
    expect(asked[0]).to.deep.equal({ startkey: "s", endkey: "s~", limit: STOREVIEW_DOCS_CHUNK, include_docs: true });
    asked.length = 0;
    await view.handle(signed(`activeledger/_all_docs?limit=201`));
    expect(asked[0]).to.deep.equal({ limit: 201 });
    for (const q of ["limit=202", "limit=0", "startkey=s", `startkey=${encodeURIComponent("[1]")}`, `startkey=${encodeURIComponent(JSON.stringify("x".repeat(513)))}`, "keys=%5B%5D", "include_docs=yes", "update_seq=true"]) {
      expect((await view.handle(signed(`activeledger/_all_docs?${q}`))).status, q).to.equal(400);
    }
    expect((await view.handle(signed("activeledger?x=1"))).status).to.equal(400);
    expect((await view.handle(signed("activeledger/s1?rev=1"))).status).to.equal(400);
    expect((await view.handle(signed("otherdb"))).status).to.equal(404);
    expect((await view.handle(signed("activeledger/_design%2Fx"))).status).to.equal(400);
    expect((await view.handle(signed("activeledger/a/b"))).status).to.equal(404);
    expect(body(await view.handle(signed("activeledger")))).to.deep.equal({ db_name: "activeledger", doc_count: 3, data_size: 100 });
    expect(body(await view.handle(signed("activeledger/s1")))).to.deep.equal({ _id: "s1", _rev: "1-a", balance: 5 });
    expect((await view.handle(signed("activeledger/nope"))).status).to.equal(404);
    expect((await view.handle(signed("activeledger/marker"))).status).to.equal(404);
  });

  it("hides volatile documents and ranges unless the node shows volatile data", async () => {
    const view = make();
    for (const p of ["activeledger/s1%3Avolatile", `activeledger/_all_docs?startkey=${encodeURIComponent('"s1:volatile"')}`, `activeledger/_all_docs?endkey=${encodeURIComponent(JSON.stringify('s1:vo"latile'))}`]) {
      const a = await view.handle(signed(p));
      expect(a.status, p).to.equal(403);
      expect(body(a).error).to.equal("volatile data is blocked on this node");
    }
    const page = body(await view.handle(signed("activeledger/_all_docs?include_docs=true")));
    expect(page.rows.map((r: any) => r.id)).to.deep.equal(["s1", "s1:stream"]);
    expect(page).to.not.have.property("hiddenVolatile");
    expect(JSON.stringify(page)).to.not.include("local");
    const shown = make({ volatile: true });
    expect((await shown.handle(signed("activeledger/s1%3Avolatile"))).status).to.equal(200);
    expect(body(await shown.handle(signed("activeledger/_all_docs"))).rows).to.have.length(3);
  });

  it("limits how often it answers", async () => {
    const view = make();
    const statuses: number[] = [];
    for (let i = 0; i < 45; i++) statuses.push((await view.handle(signed("_all_dbs"))).status);
    expect(statuses.filter((s) => s === 429).length).to.be.at.least(4);
    clock += 1000;
    expect((await view.handle(signed("_all_dbs"))).status).to.equal(200);
  });

  it("refuses a request that came through a proxy, saying which mark it carried", async () => {
    for (const via of ["forwarded", "x-forwarded-for", "x-real-ip", "via", "PROXY protocol"]) {
      const a = await make().handle(signed("_all_dbs", { forwardedBy: via }));
      expect(a.status, via).to.equal(403);
      expect(body(a).error).to.include(`through a proxy (${via})`);
      expect(a.headers).to.deep.equal({});
    }
  });

  it("refuses a request signed before the node started, whose nonce it cannot know", async () => {
    const view = make();
    expect((await view.handle(signed("_all_dbs", { time: clock - 1000 }))).status).to.equal(401);
    clock += 20000;
    expect((await view.handle(signed("_all_dbs", { time: clock - 15000 }))).status).to.equal(200);
  });

  it("refuses ids that name a store route, or carry separators, marks, control characters or escapes", async () => {
    const got: string[] = [];
    const watched: StoreViewDb = { ...db("activeledger"), get: async (id: string) => (got.push(id), { _id: id }) };
    const view = make({ db: watched });
    const raw = ["events", "umids", "transactions", "Events", "_changes", "_design", ".", "..", "%2E%2E", "a%2Fb", "%2Fevents", "a%5Cb", "a%23b", "a%3Fb", "a%00b", "a%0Ab", "a%7Fb", "a%252Fb", "a%2541", "x".repeat(513)];
    for (const id of raw) {
      const a = await view.handle(signed(`activeledger/${id}`));
      expect(a.status, id).to.equal(400);
      expect(body(a).error, id).to.equal("not a document id");
    }
    expect(got).to.deep.equal([]);
    expect(documentId("s1:stream")).to.equal(true);
    expect((await view.handle(signed("activeledger/s1%3Astream"))).status).to.equal(200);
    expect(got).to.deep.equal(["s1:stream"]);
  });

  it("answers 504 for a read that takes too long, and 503 past the reads it runs at once", async function () {
    this.timeout(STOREVIEW_READ_MS + 5000);
    clock = Date.now();
    const waiting: Array<() => void> = [];
    const slow: StoreViewDb = { ...db("activeledger"), get: (id: string) => new Promise((r) => waiting.push(() => r({ _id: id }))) };
    const view = make({ db: slow });
    const started = Date.now();
    const running = Array.from({ length: STOREVIEW_MAX_INFLIGHT }, () => view.handle(signed("activeledger/s1")));
    const busy = await view.handle(signed("activeledger/s1"));
    expect(busy.status).to.equal(503);
    expect(body(busy).error).to.include("busy");
    expect(busy.headers["x-storeview-reply"]).to.be.a("string");
    const late = await Promise.all(running);
    expect(late.map((a) => a.status)).to.deep.equal(Array(STOREVIEW_MAX_INFLIGHT).fill(504));
    expect(Date.now() - started).to.be.at.least(STOREVIEW_READ_MS - 100);
    // A read that timed out keeps its place until the store answers
    expect((await view.handle(signed("activeledger/s1"))).status).to.equal(503);
    waiting.forEach((w) => w());
    await new Promise((r) => setImmediate(r));
    expect((await view.handle(signed("activeledger"))).status).to.equal(200);
  });

  it("reads a page with documents a chunk at a time, and stops once it is too large", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `s${String(i).padStart(3, "0")}`, pad: "" }));
    let pad = "";
    const limits: number[] = [];
    const paged: StoreViewDb = {
      ...db("activeledger"),
      allDocs: async (o: any) => {
        limits.push(o.limit);
        const from = o.startkey === undefined ? 0 : many.findIndex((r) => r.id >= o.startkey);
        return { rows: many.slice(from, from + o.limit).map((r) => ({ ...r, pad })) };
      },
    };
    const view = make({ db: paged });
    const page = body(await view.handle(signed("activeledger/_all_docs?include_docs=true&limit=120")));
    expect(page.rows.map((r: any) => r.id)).to.deep.equal(many.map((r) => r.id));
    expect(limits).to.deep.equal([50, 51, 21]);
    pad = "x".repeat(100 * 1024);
    limits.length = 0;
    const big = await view.handle(signed("activeledger/_all_docs?include_docs=true&limit=120"));
    expect(big.status).to.equal(502);
    expect(body(big).error).to.equal("answer too large");
    expect(limits).to.deep.equal([50]);
  });

  it("does not use a key file others can read, or a link", async () => {
    if (process.platform === "win32") return;
    const dir = tmp();
    const file = path.join(dir, "storeview.key");
    fs.writeFileSync(file, SECRET);
    fs.chmodSync(file, 0o644);
    const open = await make({ keyFile: file }).handle(signed("_all_dbs"));
    expect(open.status).to.equal(503);
    expect(body(open).error).to.include("can be read or written by others (mode 644)");
    const link = path.join(dir, "link.key");
    fs.chmodSync(file, 0o640);
    fs.symlinkSync(file, link);
    const linked = await make({ keyFile: link }).handle(signed("_all_dbs"));
    expect(linked.status).to.equal(503);
    expect(body(linked).error).to.include("is a link");
    expect((await make({ keyFile: file }).handle(signed("_all_dbs"))).status).to.equal(200);
  });

  it("has its key written by the node only while the view is on, readable by the agent's group", () => {
    const dir = tmp();
    const file = path.join(dir, "owner", "storeview.key");
    const on = { dashboard: { enabled: true, storeView: true, storeViewKey: file } };
    syncStoreViewKey(on);
    const key = fs.readFileSync(file, "utf8").trim();
    expect(StoreViewAuth.validSecret(key)).to.equal(true);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
    syncStoreViewKey(on);
    expect(fs.readFileSync(file, "utf8").trim()).to.equal(key);
    syncStoreViewKey({ dashboard: { enabled: true, storeView: false, storeViewKey: file } });
    expect(fs.existsSync(file)).to.equal(false);
  });

  it("sets the key's mode again at every sync, gives it the configured group, and leaves a link alone", () => {
    if (process.platform === "win32") return;
    const dir = tmp();
    const file = path.join(dir, "owner", "storeview.key");
    const on = { dashboard: { enabled: true, storeView: true, storeViewKey: file } };
    expect(syncStoreViewKey(on)).to.equal(undefined);
    fs.chmodSync(file, 0o666);
    syncStoreViewKey(on);
    expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
    expect(syncStoreViewKey({ dashboard: { ...on.dashboard, storeViewGroup: process.getgid!() } })).to.equal(undefined);
    expect(fs.statSync(file).gid).to.equal(process.getgid!());
    expect(syncStoreViewKey({ dashboard: { ...on.dashboard, storeViewGroup: "no-such-group-here" } })).to.include("is not a known group");
    const link = path.join(dir, "owner", "link.key");
    fs.symlinkSync(file, link);
    expect(syncStoreViewKey({ dashboard: { ...on.dashboard, storeViewKey: link } })).to.include("is not a plain file");
    expect(fs.lstatSync(link).isSymbolicLink()).to.equal(true);
  });

  describe("against the real storage process", function () {
    this.timeout(60000);
    let s: Storage;
    before(async () => {
      s = await startStorage(["level"]);
      await s.req("PUT", "/activeledgersv");
      const put = await s.req("POST", "/activeledgersv", { _id: "doc1", n: 1 });
      expect(put.status, put.text).to.be.oneOf([200, 201]);
    });
    after(async () => {
      await s?.stop();
      s?.cleanup();
      killAll();
    });

    it("never reaches the store's events stream or other routes through an id", async () => {
      clock = Date.now();
      const real = new ActiveDSConnect(`http://127.0.0.1:${s.port}/activeledgersv`);
      const asks: string[] = [];
      const watched: StoreViewDb = { info: () => real.info(), allDocs: (o: any) => real.allDocs(o), get: (id: string) => (asks.push(id), real.get(id)) };
      const view = make({ db: watched });
      // The route the ids would reach exists and never ends: a read of it would hang
      const stream = await openStream(s.port, "/activeledgersv/events");
      expect(stream.status).to.equal(200);
      stream.close();
      for (const id of ["events", "umids", "transactions", "_changes", "..", "%2Fevents", "a%2F..%2Fevents"]) {
        const started = Date.now();
        const a = await view.handle(signed(`activeledger/${id}`));
        expect(a.status, id).to.equal(400);
        expect(Date.now() - started, id).to.be.below(1000);
      }
      expect(asks).to.deep.equal([]);
      const doc = await view.handle(signed("activeledger/doc1"));
      expect(doc.status).to.equal(200);
      expect(body(doc)).to.include({ _id: "doc1", n: 1 });
      expect((await view.handle(signed("activeledger/nothing-here"))).status).to.equal(404);
      const page = body(await view.handle(signed("activeledger/_all_docs?include_docs=true")));
      expect(page.rows.map((r: any) => r._id)).to.deep.equal(["doc1"]);
    });

    it("reads a long page with documents in chunks, the same as one read of the store", async () => {
      clock = Date.now();
      const ids = Array.from({ length: 130 }, (_, i) => `c${String(i).padStart(3, "0")}`);
      const bulk = await s.req("POST", "/activeledgersv/_bulk_docs", { docs: ids.map((id) => ({ _id: id, n: id })) });
      expect(bulk.status).to.equal(200);
      const real = new ActiveDSConnect(`http://127.0.0.1:${s.port}/activeledgersv`);
      const view = make({ db: { info: () => real.info(), allDocs: (o: any) => real.allDocs(o), get: (id: string) => real.get(id) } });
      for (const q of ["", `&startkey=${encodeURIComponent('"c010"')}&endkey=${encodeURIComponent('"c120"')}`]) {
        const opts: any = { include_docs: true, limit: 120, ...(q.includes("descending") ? { descending: true } : {}), ...(q.includes("startkey") ? { startkey: "c010", endkey: "c120" } : { startkey: "c", endkey: "c~" }) };
        const whole = ((await real.allDocs(opts)) as any).rows.map((r: any) => r._id);
        const range = q.includes("startkey") ? "" : `&startkey=${encodeURIComponent('"c"')}&endkey=${encodeURIComponent('"c~"')}`;
        const page = body(await view.handle(signed(`activeledger/_all_docs?include_docs=true&limit=120${q}${range}`)));
        expect(page.rows.map((r: any) => r._id), q).to.deep.equal(whole);
        expect(whole.length, q).to.be.at.least(100);
      }
      // Going down, the store's endkey is not exact: one chunk only
      expect((await view.handle(signed("activeledger/_all_docs?include_docs=true&descending=true&limit=51"))).status).to.equal(400);
      const down = body(await view.handle(signed(`activeledger/_all_docs?include_docs=true&descending=true&limit=50&startkey=${encodeURIComponent('"c"')}&endkey=${encodeURIComponent('"c~"')}`)));
      expect(down.rows.map((r: any) => r._id)).to.deep.equal(ids.slice().reverse().slice(0, 50));
    });
  });
});

describe("A page filled past dropped rows (fillPage)", () => {
  /** The self-hosted store's range: from startkey (included) to endkey with its last character made the largest, newest first when descending */
  const store = (ids: string[], reads: number[] = []) => (base: { startkey?: string; endkey?: string; descending?: boolean }) => async (change: { limit: number; startkey?: string; endkey?: string }) => {
    const o = { ...base, ...change };
    const top = o.endkey === undefined ? undefined : o.endkey.slice(0, -1) + "\u9999";
    let inRange = ids.slice().sort().filter((id) => (o.startkey === undefined || id >= o.startkey) && (top === undefined || id < top));
    if (o.descending) inRange = inRange.reverse();
    reads.push(o.limit);
    return inRange.slice(0, o.limit).map((id) => ({ id, key: id }));
  };
  const named = (r: any) => /volatile/.test(r.id);
  const plain = Array.from({ length: 40 }, (_, i) => `s${String(i).padStart(2, "0")}`);
  // Volatile ids next to plain ones, and a plain id with ids that start with it
  const volatile = ["s00:volatile", "s05:volatile", "s06:volatile", "s07:volatile", "s39:volatile", "s20:volatile"];
  const prefixed = ["s10", "s10:a", "s10:b", "s10:c", "s10:volatile"];

  it("gives the same rows whether or not volatile ids are in the range, going up and down, at every start and size", async () => {
    for (const descending of [false, true]) {
      for (const startkey of [undefined, "s00", "s04", "s05", "s05:", "s07", "s10", "s38"]) {
        for (const endkey of [undefined, "s07~", "s10~", "s40"]) {
          for (const limit of [1, 2, 3, 5, 12, 50]) {
            // Chunks larger than the most ids that start with one id here (5); see the next test for fewer
            for (const chunk of [5, 6, 50]) {
              const base = { startkey, endkey, descending };
              const ask = { limit, descending, chunk };
              const a = await fillPage(store([...plain, ...prefixed.slice(1, 4)])(base), ask, named);
              const b = await fillPage(store([...plain, ...prefixed.slice(1), ...volatile])(base), ask, named);
              expect(b, JSON.stringify({ base, ask })).to.deep.equal(a);
              expect(a!.length).to.be.at.most(limit);
            }
          }
        }
      }
    }
  });

  it("going down, passes over the ids that start with the last row taken, asking for twice as many up to a chunk and one row", async () => {
    const ids = ["a", "b", ...Array.from({ length: 9 }, (_, i) => `b:${i}`), "c"];
    const all = ids.slice().sort().reverse();
    const reads: number[] = [];
    const rows = await fillPage(store(ids, reads)({ descending: true }), { limit: 20, descending: true, chunk: 11 }, () => false);
    expect(rows!.map((r) => r.id)).to.deep.equal(all);
    // After "b", the nine "b:" ids and "b" itself come back before "a": 10 rows asked for, then 11; then the end
    expect(reads).to.deep.equal([11, 10, 11, 9]);
    // No read is larger than a chunk and one row: with more ids than that from the last row up, the page ends short
    const small: number[] = [];
    const short = await fillPage(store(ids, small)({ descending: true }), { limit: 20, descending: true, chunk: 1 }, () => false);
    expect(short!.map((r) => r.id)).to.deep.equal(all.slice(0, 11));
    expect(Math.max(...small)).to.equal(2);
  });

  it("stops after the read cap in a long run of dropped rows: a short page, bounded work", async () => {
    const run = Array.from({ length: 5000 }, (_, i) => `v${String(i).padStart(5, "0")}:volatile`);
    for (const descending of [false, true]) {
      const reads: number[] = [];
      const ids = ["a0", ...run, "z0"];
      const rows = await fillPage(store(ids, reads)({ descending }), { limit: 10, descending, chunk: 50 }, named);
      expect(rows!.map((r) => r.id)).to.deep.equal([descending ? "z0" : "a0"]);
      expect(reads.reduce((x, y) => x + y, 0)).to.be.at.most(PAGE_FILL_MAX_READ + 60);
    }
  });

  it("is null once the rows kept are larger than allowed", async () => {
    expect(await fillPage(store(plain)({}), { limit: 30, chunk: 5, maxBytes: 200 }, () => false)).to.equal(null);
  });
});
