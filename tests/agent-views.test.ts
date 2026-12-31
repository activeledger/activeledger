import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import { generateKeyPairSync } from "crypto";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { AGENT_DEFAULTS, AgentConfig, HostAccess } from "../packages/agent/src/config";
import { addOwner } from "../packages/agent/src/auth";
import { AuditLog } from "../packages/agent/src/audit";
import { LiveHub, LiveMessage, LiveTrees, UpstreamOpener, Viewer, reduceRow, storageUpstream } from "../packages/agent/src/live";
import { MAX_LIST_ROWS, filterProxied, proxyTarget, redact } from "../packages/agent/src/proxy";
import { publicConfig, selfEntry, writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer } from "../packages/agent/src/server";
import { Collectors } from "../packages/agent/src/collect";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-views-"));
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Real public keys, one per tag, so the entry check can parse them */
const KEYS = new Map<string, string>();
const PEM = (tag: string, type: "rsa" | "ed25519" = tag.includes("attest") ? "ed25519" : "rsa") => {
  if (!KEYS.has(tag)) {
    const pair = type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: 1024 }) : generateKeyPairSync("ed25519");
    KEYS.set(tag, String(pair.publicKey.export({ type: "spki", format: "pem" })).trim());
  }
  return KEYS.get(tag)!;
};

/** A fake events stream: records opens and closes, and pushes rows on demand */
const fakeUpstream = () => {
  const f = {
    opens: 0,
    closes: 0,
    row: undefined as undefined | ((id: string, doc: any) => void),
    state: undefined as undefined | ((s: "open" | "error") => void),
    opener: ((row, state) => {
      f.opens++;
      f.row = row;
      f.state = state;
      let closed = false;
      setImmediate(() => closed || state("open"));
      return { close: () => void (closed || (closed = true, f.closes++)) };
    }) as UpstreamOpener,
  };
  return f;
};

const viewer = (accept = true) => {
  const v = { messages: [] as LiveMessage[], ended: false, accept } as any;
  v.send = (m: LiveMessage) => (v.accept ? (v.messages.push(m), true) : false);
  v.end = () => (v.ended = true);
  return v as Viewer & { messages: LiveMessage[]; ended: boolean; accept: boolean };
};

describe("Node agent, slice 2 views", () => {
  describe("live rows reduced to summaries", () => {
    it("keeps the kind, time, umid, contract and event name, never the event data or the facts", () => {
      const ev = reduceRow("1795000000000-1,umidA", { name: "transfer", data: { secret: "body-not-for-output" }, phase: "commit", contract: "c-1" }, false);
      expect(ev).to.include({ kind: "event", time: 1795000000000, umid: "umidA", name: "transfer", contract: "c-1", phase: "commit" });
      expect(JSON.stringify(ev)).to.not.include("body-not-for-output");

      const commit = reduceRow("umid:1795000000001,umidA", { revsOut: { s1: { rev: "2-x" }, s2: {} }, umidDocHash: "hash-not-for-output", nodes: { a: { vote: true, sig: "sig-not-for-output" }, b: { vote: false } } }, false);
      expect(commit).to.deep.include({ kind: "committed", umid: "umidA", streams: ["s1", "s2"], votes: { yes: 1, no: 1 } });
      expect(JSON.stringify(commit)).to.not.include("not-for-output");

      expect(reduceRow("fail:1795000000002,umidB", {}, false)).to.include({ kind: "failed", umid: "umidB", time: 1795000000002 });
      expect(reduceRow("fail:1795000000002,umidB", { code: 1505, reason: "text-not-for-output" }, false)).to.deep.equal({ kind: "failed", umid: "umidB", time: 1795000000002, id: "fail:1795000000002,umidB", code: 1505 });
      for (const code of ["1505", 1.5, -1, 100000, null]) expect(reduceRow("fail:1795000000002,umidB", { code }, false)).to.not.have.property("code");
      expect(reduceRow("resent:umidC", { to: "umidD", until: 1 }, false)).to.include({ kind: "resent", umid: "umidC", to: "umidD" });
      // A volatile mark past the cut still counts: the whole row is blocked
      const late = `${"a".repeat(600)}:volatile`;
      for (const k of ["name", "contract", "phase"]) expect(reduceRow("1795000000000-1,umidA", { [k]: late }, false), k).to.equal(null);
      expect(reduceRow("resent:umidC", { to: late }, false)).to.equal(null);
      expect(reduceRow("1795000000000-1,umidA", { name: late }, true)!.name).to.include("aaa");
      expect(reduceRow("something-else", { name: "x" }, false)).to.include({ kind: "node", umid: null });
    });

    it("blocks a row that names volatile data anywhere unless the node shows volatile data: not shown, not counted", () => {
      const doc = { revsOut: { s1: {}, "s1:volatile": {} } };
      expect(reduceRow("umid:1795000000001,umidA", doc, false)).to.equal(null);
      expect(reduceRow("umid:1795000000001,umidA", doc, true)!.streams).to.deep.equal(["s1", "s1:volatile"]);
      expect(reduceRow("umid:1795000000001,umidA", { revsOut: { s1: {}, s2: {} } }, false)!.streams).to.deep.equal(["s1", "s2"]);
      // A stream name too long to keep whole could hide one: the row is blocked
      expect(reduceRow("umid:1795000000001,umidA", { revsOut: { s1: {}, ["s".repeat(513)]: {} } }, false)).to.equal(null);
      expect(reduceRow("1795000000000-1,umidA", { name: "vo-la_tile", contract: "c" }, false)).to.equal(null);
      expect(reduceRow("1795000000000-1,umidA", { name: "vo-la_tile", contract: "c" }, true)!.name).to.equal("vo-la_tile");
      expect(reduceRow("1795000000000-1,s1:volatile", { name: "e" }, false)).to.equal(null);
      expect(reduceRow("node-event", { event: "volatile-reset" }, false)).to.equal(null);
      for (const r of [reduceRow("umid:1795000000001,umidA", { revsOut: { s1: {} } }, false)]) expect(r).to.not.have.property("hiddenVolatile");
    });

    it("keeps row ids and umids whole up to 512 characters", () => {
      const umid = "u".repeat(100);
      const r = reduceRow(`fail:1795000000000,${umid}`, {}, false)!;
      expect(r.umid).to.equal(umid);
      expect(r.id).to.equal(`fail:1795000000000,${umid}`);
    });

    it("cuts long labels and drops control characters", () => {
      const r = reduceRow("1795000000000-1,umidA", { name: "a\u0000b‮" + "x".repeat(200) }, false)!;
      expect(r.name!.length).to.equal(64);
      expect(r.name).to.match(/^abx+…$/);
    });
  });

  describe("trees by transaction", () => {
    it("puts a transaction's events, commit and later mentions under one tree, and the rest in node events", () => {
      const t = new LiveTrees();
      t.add(reduceRow("1795000000000-1,umidA", { name: "e1", contract: "c-1" }, false)!, 1);
      t.add(reduceRow("umid:1795000000001,umidA", { revsOut: { s1: {} } }, false)!, 2);
      t.add(reduceRow("umid:1795000000005,umidA", {}, false)!, 3);
      t.add(reduceRow("odd-row", {}, false)!, 4);
      const a = t.get("umidA")!;
      expect(a.outcome).to.equal("committed");
      expect(a.contract).to.equal("c-1");
      expect(a.streams).to.deep.equal(["s1"]);
      expect(a.children.map((c) => c.kind)).to.deep.equal(["event", "committed", "committed"]);
      expect(a.children[2].note).to.include("indexed again");
      expect(t.nodeEvents).to.have.length(1);
      expect(t.size).to.equal(1);
    });

    it("links a resent transaction to the one it was sent again as, and a failure does not undo a commit", () => {
      const t = new LiveTrees();
      t.add(reduceRow("fail:1795000000002,umidB", {}, false)!);
      expect(t.get("umidB")!.outcome).to.equal("failed");
      const changed = t.add(reduceRow("resent:umidB", { to: "umidC" }, false)!);
      expect(changed.map((x) => x.umid)).to.deep.equal(["umidB", "umidC"]);
      expect(t.get("umidC")!.children[0].note).to.equal("replaces umidB");
      t.add(reduceRow("umid:1795000000003,umidC", {}, false)!);
      t.add(reduceRow("fail:1795000000004,umidC", {}, false)!);
      expect(t.get("umidC")!.outcome).to.equal("committed");
      expect(t.list()[0].umid).to.equal("umidC");
    });

    it("keeps a bounded window: the least recently touched tree, the oldest rows and node events go first", () => {
      const t = new LiveTrees({ trees: 2, children: 3, nodeEvents: 2 });
      for (const u of ["u1", "u2"]) t.add(reduceRow(`fail:1795000000000,${u}`, {}, false)!);
      t.add(reduceRow("fail:1795000000000,u1", {}, false)!);
      t.add(reduceRow("fail:1795000000000,u3", {}, false)!);
      expect(t.get("u2")).to.equal(undefined);
      expect(t.get("u1")).to.not.equal(undefined);
      for (let i = 0; i < 5; i++) t.add(reduceRow(`1795000000000-${i},u3`, { name: `e${i}` }, false)!);
      expect(t.get("u3")!.children.map((c) => c.name)).to.deep.equal(["e2", "e3", "e4"]);
      for (let i = 0; i < 4; i++) t.add(reduceRow(`n${i}`, {}, false)!);
      expect(t.nodeEvents.map((n) => n.id)).to.deep.equal(["n2", "n3"]);
    });
  });

  describe("one shared upstream while someone watches", () => {
    const limits = { viewers: 2, perKey: 8, sessionMs: 3600000, rowsPerSecond: 3, idleCloseMs: 40, retryMs: 20 };

    it("opens nothing until a viewer joins, shares one upstream, and closes it after the last viewer has been gone a while", async () => {
      const f = fakeUpstream();
      const hub = new LiveHub(f.opener, () => false, limits);
      expect(f.opens).to.equal(0);
      const a = viewer();
      const b = viewer();
      expect(hub.join(a)).to.equal(true);
      expect(hub.join(b)).to.equal(true);
      expect(f.opens).to.equal(1);
      await sleep(5);
      f.row!("fail:1795000000000,u1", {});
      expect(hub.trees.size).to.equal(1);
      hub.leave(a);
      hub.leave(b);
      expect(f.closes).to.equal(0);
      // A viewer coming back inside the wait keeps the same upstream
      const c = viewer();
      hub.join(c);
      hub.leave(c);
      await sleep(70);
      expect(f.closes).to.equal(1);
      expect(hub.upstreamOpen).to.equal(false);
      expect(hub.trees.size).to.equal(0);
      hub.join(viewer());
      expect(f.opens).to.equal(2);
      hub.shutdown();
    });

    it("refuses a viewer past the cap, and sends each viewer only what arrived after it joined", async () => {
      const f = fakeUpstream();
      let now = 1000;
      const hub = new LiveHub(f.opener, () => false, limits, undefined, () => now);
      const a = viewer();
      hub.join(a);
      await sleep(5);
      f.row!("1795000000000-1,u1", { name: "before" });
      now = 2000;
      const b = viewer();
      hub.join(b);
      expect(hub.join(viewer())).to.equal(false);
      f.row!("umid:1795000000001,u1", {});
      const treeOf = (v: typeof a) => v.messages.filter((m) => m.type === "tree").pop() as any;
      expect(treeOf(a).tree.children.map((c: any) => c.kind)).to.deep.equal(["event", "committed"]);
      expect(treeOf(b).tree.children.map((c: any) => c.kind)).to.deep.equal(["committed"]);
      hub.shutdown();
      expect(a.ended && b.ended).to.equal(true);
    });

    it("holds at most perKey viewers for one key, ends viewers the caller picks, and gives each session an end", () => {
      const f = fakeUpstream();
      let now = 0;
      const hub = new LiveHub(f.opener, () => false, { ...limits, viewers: 8, perKey: 2, sessionMs: 1000 }, undefined, () => now);
      const [a, b, c, d] = [viewer(), viewer(), viewer(), viewer()];
      expect(hub.join(a, "k1")).to.equal(true);
      expect(hub.join(b, "k1")).to.equal(true);
      expect(hub.refusal("k1")).to.include("this key");
      expect(hub.join(c, "k1")).to.equal(false);
      now = 500;
      expect(hub.join(d, "k2")).to.equal(true);
      // k1 no longer pinned
      expect(hub.endWhere((key) => key === "k1")).to.equal(2);
      expect(a.ended && b.ended).to.equal(true);
      expect(hub.viewerCount).to.equal(1);
      // k2's session runs out at 1500
      now = 1400;
      expect(hub.endWhere((_k, until) => until <= now)).to.equal(0);
      now = 1500;
      expect(hub.endWhere((_k, until) => until <= now)).to.equal(1);
      expect(d.ended).to.equal(true);
      hub.shutdown();
    });

    it("handles at most rowsPerSecond rows a second and reports how many it dropped", async () => {
      const f = fakeUpstream();
      let now = 5000;
      const hub = new LiveHub(f.opener, () => false, limits, undefined, () => now);
      const a = viewer();
      hub.join(a);
      await sleep(5);
      for (let i = 0; i < 5; i++) f.row!(`fail:1795000000000,u${i}`, {});
      expect(hub.trees.size).to.equal(3);
      now = 6000;
      f.row!("fail:1795000000000,u9", {});
      expect(a.messages.find((m) => m.type === "dropped")).to.deep.equal({ type: "dropped", count: 2 });
      hub.shutdown();
    });

    it("parses each row before the rate (to tell a blocked row first), and skips one that is not JSON", async () => {
      const f = fakeUpstream();
      const hub = new LiveHub(f.opener, () => false, limits, undefined, () => 9000);
      hub.join(viewer());
      await sleep(5);
      const parse = JSON.parse;
      let parsed = 0;
      (JSON as any).parse = (...a: any[]) => (parsed++, (parse as any)(...a));
      try {
        f.row!("x", "not json");
        for (let i = 0; i < 5; i++) f.row!(`fail:1795000000000,u${i}`, "{}");
      } finally {
        (JSON as any).parse = parse;
      }
      // Every row is parsed (each at most MAX_EVENT_BYTES); the one that is not JSON takes no place in the rate (3)
      expect(parsed).to.equal(6);
      expect(hub.trees.size).to.equal(3);
      hub.shutdown();
    });

    it("tells viewers when the upstream fails and opens it again after retryMs", async () => {
      const f = fakeUpstream();
      const hub = new LiveHub(f.opener, () => false, limits);
      const a = viewer();
      hub.join(a);
      await sleep(5);
      f.state!("error");
      expect(a.messages.some((m) => m.type === "state" && m.state === "reconnecting")).to.equal(true);
      await sleep(40);
      expect(f.opens).to.equal(2);
      hub.shutdown();
    });

    it("lets blocked rows take no place in the rate and no part in dropped", async () => {
      const f = fakeUpstream();
      let now = 5000;
      const hub = new LiveHub(f.opener, () => false, limits, undefined, () => now);
      const a = viewer();
      hub.join(a);
      await sleep(5);
      for (let i = 0; i < 50; i++) f.row!(`umid:1795000000000,b${i}`, JSON.stringify({ revsOut: { "s:volatile": {} } }));
      for (let i = 0; i < 50; i++) f.row!(`1795000000000-${i},b${i}`, JSON.stringify({ name: "vo.la.tile" }));
      f.row!("fail:1795000000000,u1", "{}");
      f.row!("fail:1795000000000,u2", "{}");
      expect(hub.trees.size).to.equal(2);
      now = 6000;
      f.row!("fail:1795000000000,u3", "{}");
      expect(a.messages.some((m) => m.type === "dropped")).to.equal(false);
      expect(JSON.stringify(a.messages)).to.not.include("volatile").and.not.include("vo.la");
      hub.shutdown();
    });

    it("reduces rows with the volatile setting of the moment", async () => {
      const f = fakeUpstream();
      let exposed = false;
      const hub = new LiveHub(f.opener, () => exposed, limits);
      hub.join(viewer());
      await sleep(5);
      f.row!("umid:1795000000001,u1", { revsOut: { "s:volatile": {} } });
      // Blocked: the commit is not shown at all
      expect(hub.trees.get("u1")).to.equal(undefined);
      exposed = true;
      f.row!("umid:1795000000002,u2", { revsOut: { "s:volatile": {} } });
      expect(hub.trees.get("u2")!.streams).to.deep.equal(["s:volatile"]);
      // Turned off: what was gathered while it was on is dropped before anything more is sent
      exposed = false;
      const late = viewer();
      hub.join(late);
      expect(hub.trees.get("u2")).to.equal(undefined);
      f.row!("umid:1795000000003,u2", {});
      expect(JSON.stringify(late.messages)).to.not.include("volatile");
      hub.shutdown();
    });
  });

  describe("the store's event stream", () => {
    it("asks for events, transactions, failures and resends on loopback, joins lines split across chunks and passes the data unparsed", async () => {
      let asked = "";
      const sse = http.createServer((req, res) => {
        asked = String(req.url);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(":\n\n");
        res.write("id:umid:1795000000001,u1\nevent: message\nda");
        setTimeout(() => res.write('ta:{"revsOut":{}}\n\nid:x\ndata:not json\n\nid:1795000000000-1,u1\ndata:{"name":"e"}\n\n'), 10);
      });
      await new Promise<void>((r) => sse.listen(0, "127.0.0.1", () => r()));
      const rows: Array<[string, any]> = [];
      const states: string[] = [];
      const up = storageUpstream((sse.address() as any).port, "activeledgerevents")((id, doc) => rows.push([id, doc]), (s) => states.push(s));
      await sleep(60);
      up.close();
      up.close();
      await new Promise((r) => sse.close(r));
      expect(asked).to.equal("/activeledgerevents/events?also=umid,fail,resent");
      expect(states).to.deep.equal(["open"]);
      expect(rows).to.deep.equal([
        ["umid:1795000000001,u1", '{"revsOut":{}}'],
        ["x", "not json"],
        ["1795000000000-1,u1", '{"name":"e"}'],
      ]);
    });
  });

  describe("the store's event stream when the store does not answer", () => {
    it("gives up after the connect time, reports one error and closes the request", async () => {
      let closed = false;
      const silent = http.createServer((req) => req.on("close", () => (closed = true)));
      await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
      const states: string[] = [];
      const up = storageUpstream((silent.address() as any).port, "activeledgerevents", 50)(() => {}, (s) => states.push(s));
      await sleep(250);
      up.close();
      silent.closeAllConnections();
      await new Promise((r) => silent.close(r));
      expect(states).to.deep.equal(["error"]);
      expect(closed).to.equal(true);
    });
  });

  describe("store report", () => {
    it("shows the document count as unknown when the store does not report one, never as 0", async () => {
      const srv = http.createServer((req, res) => res.end(JSON.stringify(req.url === "/counted" ? { doc_count: 7, data_size: 10 } : { db_name: "x", data_size: 99 })));
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const dir = tmp();
      writePublicConfig({ db: { selfhost: { port: (srv.address() as any).port }, database: "activeledger", event: "counted" }, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      const report = await new Collectors({ ...AGENT_DEFAULTS, nodeDir: dir }).store.get();
      await new Promise((r) => srv.close(r));
      expect(report.databases).to.deep.equal([
        { name: "activeledger", docCount: null, dataSize: 99 },
        { name: "counted", docCount: 7, dataSize: 10 },
      ]);
    });
  });

  describe("explorer proxy allow-list", () => {
    it("mounts only the read routes", () => {
      expect(proxyTarget("/o/db/_all_dbs")).to.deep.equal({ kind: "dbs", path: "/_all_dbs" });
      expect(proxyTarget("/o/db/activeledger")).to.deep.equal({ kind: "info", path: "/activeledger", db: "activeledger" });
      expect(proxyTarget("/o/db/activeledger/abc%3Astream")).to.deep.equal({ kind: "doc", path: "/activeledger/abc%3Astream", db: "activeledger" });
      const list = proxyTarget('/o/db/activeledger/_all_docs?include_docs=true&startkey=%22a%22&limit=50') as any;
      expect(list.kind).to.equal("list");
      expect(new URLSearchParams(list.path.split("?")[1]).get("startkey")).to.equal('"a"');
    });

    it("passes the include_docs and descending flags on only as true", () => {
      const q = (u: string) => new URLSearchParams((proxyTarget(u) as any).path.split("?")[1]);
      expect(q("/o/db/a/_all_docs?include_docs=false&descending=0").has("include_docs")).to.equal(false);
      expect(q("/o/db/a/_all_docs?include_docs=false&descending=0").has("descending")).to.equal(false);
      expect(q("/o/db/a/_all_docs?include_docs=true&descending=true").get("descending")).to.equal("true");
    });

    it("caps list limits and always sets one", () => {
      const limit = (u: string) => new URLSearchParams((proxyTarget(u) as any).path.split("?")[1]).get("limit");
      expect(limit("/o/db/a/_all_docs?limit=100000")).to.equal(String(MAX_LIST_ROWS));
      expect(limit("/o/db/a/_all_docs")).to.equal("51");
      expect(limit("/o/db/a/_all_docs?limit=-1")).to.equal("51");
    });

    it("refuses writes, store routes, unknown query keys and traversal", () => {
      for (const u of [
        "/o/db/a/_bulk_docs",
        "/o/db/a/_raw/x",
        "/o/db/a/_changes",
        "/o/db/a/_compact",
        "/o/db/a/_backup",
        "/o/db/a/_find",
        "/o/db/a/events",
        "/o/db/a/umids",
        "/o/db/a/transactions",
        "/o/db/_utils",
        "/o/db/_explorer",
        "/o/db/a/b/c",
        "/o/db/a/..",
        "/o/db/a/%2e%2e",
        "/o/db/..%2f..%2fetc",
        "/o/db/a/x%2Fy",
        "/o/db/a/x%5Cy",
        "/o/db/a/%252e%252e",
        "/o/db/a//b",
        "/o/db/A",
        "/o/db/a/_all_docs?keys=%5B%5D",
        "/o/db/a/_all_docs?key=%22x%22",
        "/o/db/a/_all_docs?inclusive_end=false",
        "/o/db/foo(1)",
        "/o/db/a$b",
        "/o/db/a/_all_docs?limit=1&limit=2",
        "/o/db/a/x?rev=1",
        "/o/db/a?x=1",
        "/o/dbx",
      ]) {
        expect(proxyTarget(u), u).to.have.property("refusal");
      }
    });

    it("leaves the client address out of documents at any depth, whether or not the node shows volatile data, and takes more names", () => {
      const doc = { _id: "u:umid", umid: { $tx: { $i: {} }, $remoteAddr: "198.51.100.9", nested: [{ IP: "198.51.100.10" }] } };
      const out = filterProxied("doc", doc, false);
      expect(JSON.stringify(out)).to.not.include("198.51.100");
      expect(out.umid.$remoteAddr).to.equal("[not shown]");
      expect(filterProxied("list", { rows: [doc] }, false).rows[0].umid.nested[0].IP).to.equal("[not shown]");
      expect(JSON.stringify(filterProxied("doc", doc, true))).to.not.include("198.51.100");
      const named = { remoteAddress: "a", CLIENTIP: "b", xForwardedFor: "c", "X-Forwarded-For": "d", deep: [{ x: { remoteaddr: "e" } }] };
      expect(JSON.stringify(filterProxied("doc", named, true))).to.not.match(/"[a-e]"/);
      expect(filterProxied("doc", { a: { secretish: 1 } }, false, ["secretish"]).a.secretish).to.equal("[not shown]");
    });

    it("keeps a key named __proto__ as a field, never as the prototype", () => {
      const doc = JSON.parse('{"_id":"d","__proto__":{"polluted":true,"ip":"198.51.100.1"},"n":[{"__proto__":{"x":1}}]}');
      for (const out of [redact(doc, new Set(["ip"])), filterProxied("doc", doc, false), filterProxied("list", { rows: [doc] }, true).rows[0]]) {
        expect(Object.getPrototypeOf(out)).to.equal(Object.prototype);
        expect((out as any).polluted).to.equal(undefined);
        expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).to.equal(true);
        expect(JSON.stringify(out)).to.include('"__proto__":{"polluted":true,"ip":"[not shown]"}');
        expect(Object.prototype.hasOwnProperty.call(out.n[0], "__proto__")).to.equal(true);
      }
    });

    it("takes volatile rows and database names out unless the node shows them", () => {
      const body = { rows: [{ _id: "s1" }, { _id: "s1:volatile" }, { id: "s2", key: "s2" }] };
      // Not counted, and a count an older node sent is dropped
      expect(filterProxied("list", body, false)).to.deep.equal({ rows: [{ _id: "s1" }, { id: "s2", key: "s2" }] });
      expect(filterProxied("list", { ...body, hiddenVolatile: 3 }, false)).to.deep.equal({ rows: [{ _id: "s1" }, { id: "s2", key: "s2" }] });
      expect(filterProxied("list", body, true)).to.deep.equal(body);
      expect(filterProxied("dbs", ["a", "volatile-db"], false)).to.deep.equal(["a"]);
    });
  });

  describe("our neighbourhood entry", () => {
    const config = {
      host: "10.0.0.11:5260",
      neighbourhood: [
        { identity: { type: "rsa", public: PEM("self-key") }, attest: { type: "ed25519", public: PEM("self-attest"), private: "prv-not-for-output" }, host: "10.0.0.11", port: "5260" },
        { identity: { type: "rsa", public: PEM("other-key") }, host: "10.0.0.12", port: "5260" },
      ],
    };

    it("is this node's own entry with public keys only and nothing of a neighbour", () => {
      const self = selfEntry(config)!;
      expect(self).to.deep.equal({ identity: { type: "rsa", public: PEM("self-key") }, attest: { type: "ed25519", public: PEM("self-attest") }, host: "10.0.0.11", port: "5260" });
      const text = JSON.stringify(publicConfig(config));
      for (const s of ["prv-not-for-output", "10.0.0.12", "other-key"]) expect(text, s).to.not.include(s);
    });

    it("is null when the node's host is not in its neighbourhood or the key is not a public key", () => {
      expect(selfEntry({ ...config, host: "10.0.0.99:5260" })).to.equal(null);
      const pair = generateKeyPairSync("rsa", { modulusLength: 1024 });
      const priv = String(pair.privateKey.export({ type: "pkcs8", format: "pem" }));
      // A private key between public markers, a private key block, junk, and a key of another type than it says
      const wrapped = priv.replace("-----BEGIN PRIVATE KEY-----", "-----BEGIN PUBLIC KEY-----").replace("-----END PRIVATE KEY-----", "-----END PUBLIC KEY-----");
      for (const pub of [wrapped, priv, "-----BEGIN PUBLIC KEY-----\nnot a key\n-----END PUBLIC KEY-----", PEM("self-attest")]) {
        expect(selfEntry({ host: "h:1", neighbourhood: [{ identity: { type: "rsa", public: pub }, host: "h", port: 1 }] }), pub.slice(0, 40)).to.equal(null);
      }
      // A bad attest key is left out, the identity kept
      expect(selfEntry({ host: "h:1", neighbourhood: [{ identity: { type: "rsa", public: PEM("self-key") }, attest: { type: "ed25519", public: wrapped }, host: "h", port: 1 }] })).to.not.have.property("attest");
      expect(selfEntry({ host: "h:1", neighbourhood: [{ identity: { type: "rsa", public: "-----BEGIN PRIVATE KEY-----x" }, host: "h", port: 1 }] })).to.equal(null);
    });

    it("takes only rsa and ed25519 key labels, each matching the parsed key", () => {
      const at = (type: string, pub: string) => selfEntry({ host: "h:1", neighbourhood: [{ identity: { type, public: pub }, host: "h", port: 1 }] });
      expect(at("rsa", PEM("self-key"))).to.not.equal(null);
      expect(at("ed25519", PEM("self-attest"))).to.not.equal(null);
      for (const type of ["secp256k1", "bitcoin", "RSA", "constructor", "__proto__", ""]) expect(at(type, PEM("self-key")), type).to.equal(null);
      expect(at("ed25519", PEM("self-key"))).to.equal(null);
    });
  });

  describe("HTTP", () => {
    let dir: string;
    let store: http.Server;
    let agent: AgentServer;
    let port: number;
    let lastTs = 0;
    const storeHits: string[] = [];
    const live = fakeUpstream();
    const pair = new ActiveCrypto.KeyPair("ed25519");
    const keys = pair.generate();
    const publicPem = keys.pub.pkcs8pem.trim();
    const keyHash = ActiveCrypto.keyHash(publicPem);

    const sign = (method: string, urlPath: string) => {
      const host = `127.0.0.1:${port}`;
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      return {
        host,
        "x-owner-key": keyHash,
        "x-owner-timestamp": String(ts),
        "x-owner-signature-version": "2",
        "x-owner-request-signature": ActiveCrypto.signBoundRequest(pair, keyHash, ts, { method, host, path: urlPath, body: "", audience: agent.agentId }, 2),
      };
    };
    const request = (urlPath: string, method = "GET"): Promise<{ status: number; body: any }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers: sign(method, urlPath) }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let body: any = text;
            try {
              body = JSON.parse(text);
            } catch {
              // empty
            }
            resolve({ status: res.statusCode!, body });
          });
        });
        req.on("error", reject);
        req.end();
      });
    const auditTail = (n = 5) => AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.slice(-n);
    const writeConfig = (exposeVolatile: boolean) =>
      writePublicConfig(
        {
          host: "10.0.0.11:5260",
          db: { selfhost: { port: (store.address() as any).port }, database: "activeledger", event: "activeledgerevents", error: "activeledgererrors" },
          neighbourhood: [
            { identity: { type: "rsa", public: PEM("self-key") }, host: "10.0.0.11", port: "5260" },
            { identity: { type: "rsa", public: PEM("other-key") }, host: "10.0.0.12", port: "5260" },
          ],
          dashboard: { enabled: true, exposeVolatile },
        },
        path.join(dir, "owner", "config.public.json")
      );

    before(async () => {
      dir = tmp();
      store = http.createServer((req, res) => {
        storeHits.push(`${req.method} ${req.url}`);
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/_all_dbs") return res.end(JSON.stringify(["activeledger", "activeledgerevents", "otherdb"]));
        if (req.url?.startsWith("/activeledgerevents/_all_docs")) {
          // A sorted range read: from startkey, up to limit; a continuation past "f1" fails
          const q = new URL(req.url, "http://x").searchParams;
          const from = JSON.parse(q.get("startkey") ?? '""');
          if (from === "f1:volatile") {
            res.statusCode = 500;
            return res.end(JSON.stringify({ error: "internal" }));
          }
          const big = "x".repeat(600 * 1024);
          const ids = from.startsWith("h") ? ["h0", "h0:volatile", "h1", "h1:volatile", "h2", "h2:volatile", "h3", "h4"] : ["f0", "f1", "f1:volatile", "f2"];
          const rows = ids.filter((id) => id >= from).slice(0, Number(q.get("limit"))).map((id) => ({ _id: id, ...(id.includes("volatile") ? {} : { pad: id.startsWith("h") ? big : "" }) }));
          return res.end(JSON.stringify({ rows }));
        }
        if (req.url?.startsWith("/activeledger/_all_docs")) return res.end(JSON.stringify({ rows: [{ _id: "s1", _rev: "1-a" }, { _id: "s1:volatile", _rev: "1-b" }] }));
        if (req.url === "/activeledger/big") return res.end(JSON.stringify({ _id: "big", pad: "x".repeat(3 * 1024 * 1024) }));
        if (req.url === "/activeledger/s1") return res.end(JSON.stringify({ _id: "s1", _rev: "1-a" }));
        if (req.url === "/activeledger/broken") {
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: "internal", reason: "store detail not for output" }));
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      });
      await new Promise<void>((r) => store.listen(0, "127.0.0.1", () => r()));
      addOwner(path.join(dir, "owner", "owners.json"), { label: "tablet", type: "ed25519", publicPem });
      writeConfig(false);
      fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1" };
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, {
        liveUpstream: live.opener,
        hubLimits: { viewers: 1, perKey: 2, sessionMs: 3600000, rowsPerSecond: 100, idleCloseMs: 50, retryMs: 1000 },
      });
      port = ((await agent.listen()).address() as any).port;      // The store read the agent makes at start, done before any test counts store requests
      await agent.collect.store.get().catch(() => {});
    });

    after(async () => {
      await agent.close();
      await new Promise((r) => store.close(r));
    });

    it("explores only the databases the node lists as its own", async () => {
      storeHits.length = 0;
      expect((await request("/o/db/_all_dbs")).body).to.deep.equal(["activeledger", "activeledgerevents"]);
      for (const u of ["/o/db/otherdb", "/o/db/otherdb/_all_docs", "/o/db/otherdb/s1"]) {
        const r = await request(u);
        expect(r.status, u).to.equal(404);
        expect(r.body.error, u).to.equal("not one of this node's databases");
      }
      expect(storeHits).to.deep.equal(["GET /_all_dbs"]);
    });

    it("serves the views script with the page", async () => {
      const page = await request("/");
      expect(page.body).to.include("views.js");
      expect(page.body).to.include('data-view="live"');
      expect((await request("/views.js")).status).to.equal(200);
    });

    it("reads through the proxy with the limit capped and volatile rows taken out", async () => {
      storeHits.length = 0;
      expect((await request("/o/db/_all_dbs")).body).to.deep.equal(["activeledger", "activeledgerevents"]);
      const list = await request("/o/db/activeledger/_all_docs?include_docs=true&limit=9999");
      expect(list.status).to.equal(200);
      expect(list.body.rows.map((r: any) => r._id)).to.deep.equal(["s1"]);
      expect(list.body).to.not.have.property("hiddenVolatile");
      expect(storeHits.pop()).to.include(`limit=${MAX_LIST_ROWS}`);
      expect((await request("/o/db/activeledger/s1")).body._id).to.equal("s1");
      expect((await request("/o/db/activeledger/nothere")).status).to.equal(404);
      const head = await request("/o/db/activeledger/s1", "HEAD");
      expect(head.status).to.equal(200);
      expect(head.body).to.equal("");
    });

    it("never sends a write, a store route or a volatile read to the store", async () => {
      storeHits.length = 0;
      for (const m of ["POST", "PUT", "DELETE", "PATCH"]) expect((await request("/o/db/activeledger/s1", m)).status, m).to.equal(405);
      expect((await request("/o/db/activeledger/_bulk_docs")).status).to.equal(404);
      expect((await request("/o/db/activeledger/events")).status).to.equal(404);
      expect((await request("/o/db/activeledger/%2e%2e")).status).to.equal(404);
      expect((await request("/o/db/activeledger/s1%3Avolatile")).status).to.equal(403);
      expect(storeHits).to.deep.equal([]);
    });

    it("answers a store error with 502 and none of its detail", async () => {
      const r = await request("/o/db/activeledger/broken");
      expect(r.status).to.equal(502);
      expect(JSON.stringify(r.body)).to.not.include("not for output");
    });

    it("fills a page past volatile rows in direct mode, and answers a failed read or too large a page with 502", async () => {
      const enc = (v: string) => encodeURIComponent(JSON.stringify(v));
      // The read after the volatile row fails: the store's failure is not passed on
      const failed = await request(`/o/db/activeledgerevents/_all_docs?startkey=${enc("f0")}&limit=3`);
      expect(failed.status).to.equal(502);
      expect(failed.body.error).to.equal("store not readable");
      const filled = await request(`/o/db/activeledgerevents/_all_docs?startkey=${enc("f0")}&limit=2`);
      expect(filled.status).to.equal(200);
      expect(filled.body.rows.map((r: any) => r._id)).to.deep.equal(["f0", "f1"]);
      // Each read from the store is under 2 MiB; the page kept grows past it
      const big = await request(`/o/db/activeledgerevents/_all_docs?startkey=${enc("h0")}&limit=6`);
      expect(big.status).to.equal(502);
      expect(big.body).to.deep.equal({ error: "answer too large" });
    });

    it("refuses a store answer over the size cap", async () => {
      const r = await request("/o/db/activeledger/big");
      expect(r.status).to.equal(502);
      expect(r.body.error).to.equal("store not readable");
    });

    it("streams the live feed to a signed viewer, writes one audit entry for the session and closes the upstream after it leaves", async () => {
      const urlPath = "/o/live";
      const lines: any[] = [];
      const req = http.request({ host: "127.0.0.1", port, path: urlPath, headers: sign("GET", urlPath) });
      const got = new Promise<void>((resolve) => {
        req.on("response", (res) => {
          expect(res.statusCode).to.equal(200);
          expect(res.headers["content-type"]).to.include("ndjson");
          let buf = "";
          res.on("data", (c) => {
            buf += c;
            const parts = buf.split("\n");
            buf = parts.pop()!;
            for (const p of parts) if (p) lines.push(JSON.parse(p));
            if (lines.some((l) => l.type === "tree")) resolve();
          });
          res.on("error", () => {});
        });
      });
      req.on("error", () => {});
      req.end();
      await sleep(50);
      expect(live.opens).to.equal(1);
      // A second viewer is past this agent's cap of one
      expect((await request("/o/live")).status).to.equal(429);
      live.row!("1795000000000-1,umidA", { name: "transfer", data: { secret: "body-not-for-output" } });
      live.row!("umid:1795000000001,umidA", {});
      await got;
      expect(JSON.stringify(lines)).to.not.include("body-not-for-output");
      req.destroy();
      await sleep(120);
      expect(live.closes).to.equal(1);
      const watches = AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.filter((e: any) => e.action === "live.watch");
      expect(watches).to.have.length(1);
      expect(watches[0].owner.keyHash).to.equal(keyHash);
    });

    it("ends a live session when its key is removed from the owners file, and refuses a key starting sessions too often", async () => {
      const urlPath = "/o/live";
      let ended = false;
      const req = http.request({ host: "127.0.0.1", port, path: urlPath, headers: sign("GET", urlPath) });
      req.on("response", (res) => {
        res.on("data", () => {});
        res.on("end", () => (ended = true));
      });
      req.on("error", () => {});
      req.end();
      await sleep(80);
      expect(agent.live.viewerCount).to.equal(1);
      const ownersFile = path.join(dir, "owner", "owners.json");
      const kept = fs.readFileSync(ownersFile, "utf8");
      fs.writeFileSync(ownersFile, JSON.stringify({ owners: [] }));
      try {
        (agent as any).ownersRead = 0;
        (agent as any).currentOwners();
        await sleep(50);
        expect(ended).to.equal(true);
        expect(agent.live.viewerCount).to.equal(0);
      } finally {
        fs.writeFileSync(ownersFile, kept);
        (agent as any).ownersRead = 0;
        (agent as any).currentOwners();
      }
      // Ten sessions a minute for one key are written; the next is refused
      (agent as any).watchStarts = { minute: Math.floor(Date.now() / 60000), keys: new Map([[keyHash, 10]]) };
      expect((await request("/o/live")).status).to.equal(429);
    });

    it("gives our own entry on request, writes entry.copy each time, and limits copies a minute", async () => {
      const r = await request("/o/entry");
      expect(r.status).to.equal(200);
      expect(r.body.entry).to.deep.equal({ identity: { type: "rsa", public: PEM("self-key") }, host: "10.0.0.11", port: "5260" });
      expect(JSON.stringify(r.body)).to.not.include("10.0.0.12");
      expect(auditTail(1)[0]).to.include({ action: "entry.copy", result: 200 });
      // A public config from before the node's last start (here: no node pid) is not used
      const pid = path.join(dir, ".PID");
      fs.writeFileSync(pid, "{}");
      try {
        const stale = await request("/o/entry");
        expect(stale.status).to.equal(409);
        expect(stale.body).to.not.have.property("entry");
        expect(auditTail(1)[0]).to.include({ action: "entry.copy", result: 409 });
      } finally {
        fs.writeFileSync(pid, JSON.stringify({ activeledger: process.pid }));
      }
      let status = 200;
      for (let i = 0; i < 9; i++) status = (await request("/o/entry")).status;
      expect(status).to.equal(429);
    });
  });
});
