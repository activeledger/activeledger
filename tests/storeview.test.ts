import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { StoreView, StoreViewDb } from "../packages/network/src/network/storeview";
import { StoreViewAuth } from "../packages/utilities/src/storeview";
import { syncStoreViewKey } from "../packages/agent/src/publicconfig";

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
  const make = (over: Partial<{ enabled: boolean; volatile: boolean; keyFile: string }> = {}) => {
    const dir = tmp();
    const keyFile = path.join(dir, "storeview.key");
    fs.writeFileSync(keyFile, SECRET);
    return new StoreView({
      dbs: () => ({ activeledger: db("activeledger"), activeledgerevents: db("activeledgerevents") }),
      enabled: () => over.enabled ?? true,
      volatile: () => over.volatile ?? false,
      keyFile: () => over.keyFile ?? keyFile,
      port: () => 5260,
      now: () => clock,
    });
  };
  let n = 0;
  const signed = (pathAndQuery: string, opts: { secret?: string; port?: number; time?: number; nonce?: string; loopback?: boolean } = {}) => {
    const [p, q = ""] = pathAndQuery.split("?");
    const time = opts.time ?? clock;
    const nonce = opts.nonce ?? (++n).toString(16).padStart(32, "0");
    const target = `/a/storeview/${p}${q ? `?${q}` : ""}`;
    return { method: "GET", path: p, query: q, remoteLoopback: opts.loopback ?? true, time: String(time), nonce, signature: StoreViewAuth.signRequest(opts.secret ?? SECRET, StoreViewAuth.audience(opts.port ?? 5260), time, nonce, "GET", target) };
  };
  const body = (a: { body: string }) => JSON.parse(a.body);

  it("answers only loopback, only when on, only with a key, and signs its answer over the nonce", async () => {
    expect((await make().handle(signed("_all_dbs", { loopback: false }))).status).to.equal(403);
    expect((await make({ enabled: false }).handle(signed("_all_dbs"))).status).to.equal(404);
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
    expect(asked[0]).to.deep.equal({ startkey: "s", endkey: "s~", limit: 201, include_docs: true });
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
      expect(body(a).error).to.equal("volatile data is hidden on this node");
    }
    const page = body(await view.handle(signed("activeledger/_all_docs?include_docs=true")));
    expect(page.rows.map((r: any) => r.id)).to.deep.equal(["s1", "s1:stream"]);
    expect(page.hiddenVolatile).to.equal(1);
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
});
