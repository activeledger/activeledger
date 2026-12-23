import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "../packages/crypto/src";
import { ActiveDSConnect } from "../packages/options/src";
import { AGENT_DEFAULTS, AgentConfig, HostAccess } from "../packages/agent/src/config";
import { addOwner } from "../packages/agent/src/auth";
import { AgentServer } from "../packages/agent/src/server";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { StoreView, StoreViewLive, storeEventStream } from "../packages/network/src/network/storeview";
import { StoreViewAuth } from "../packages/utilities/src/storeview";
import { Storage, killAll, startStorage } from "./cov-storage-harness";

/**
 * dashboard.exposeVolatile off (the default) blocks volatile data from every
 * dashboard path, in direct mode (the agent keeps it back) and node mode (the
 * node keeps it back, whatever the agent asks or believes). Realistic values
 * in volatile; none of them may appear in any answer.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

const STREAM = "5a".repeat(32);
const OTHER = "6b".repeat(32);
const UMID = "7c".repeat(32);
/** What a node holding sensitive data keeps in volatile */
const SECRETS = ["4111-1111-1111-1111", "PIN-8264", "passport GB-552190873", "kyc-note: verified by phone"];
const VOLATILE_ID = `${STREAM}:volatile`;

const SECRET_HEX = "cd".repeat(32);

describe("Volatile data is blocked from the dashboard unless the node exposes it", function () {
  this.timeout(90000);
  let s: Storage;
  let nodeServer: http.Server;
  let nodePort = 0;
  let nodeExposes = false;
  const agents: Array<{ mode: "direct" | "node"; agent: AgentServer; port: number; dir: string }> = [];
  const pair = new ActiveCrypto.KeyPair("ed25519");
  const publicPem = pair.generate().pub.pkcs8pem.trim();
  const keyHash = ActiveCrypto.keyHash(publicPem);
  let lastTs = 0;
  let live: StoreViewLive;

  const headers = (port: number, agent: AgentServer, urlPath: string) => {
    const host = `127.0.0.1:${port}`;
    const ts = Math.max(Date.now(), lastTs + 1);
    lastTs = ts;
    return {
      host,
      "x-owner-key": keyHash,
      "x-owner-timestamp": String(ts),
      "x-owner-signature-version": "2",
      "x-owner-request-signature": ActiveCrypto.signBoundRequest(pair, keyHash, ts, { method: "GET", host, path: urlPath, body: "", audience: agent.agentId }, 2),
    };
  };
  /** A signed GET; a streamed answer (Live) is read for `streamMs` while `during` runs */
  const get = (a: (typeof agents)[number], urlPath: string, streamMs = 0, during: () => Promise<void> = async () => {}): Promise<{ status: number; text: string }> =>
    new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: a.port, path: urlPath, headers: headers(a.port, a.agent, urlPath) }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, text }));
        if (streamMs) during().then(() => setTimeout(() => (req.destroy(), resolve({ status: res.statusCode!, text })), streamMs), reject);
      });
      req.on("error", (e: any) => (e?.code === "ECONNRESET" ? undefined : reject(e)));
    });

  const writeConfig = (dir: string, exposeVolatile: boolean) =>
    writePublicConfig(
      { host: `127.0.0.1:${nodePort}`, db: { selfhost: { port: s.port }, database: "activeledger", event: "activeledgerevents", error: "activeledgererrors" }, dashboard: { enabled: true, storeView: true, exposeVolatile } },
      path.join(dir, "owner", "config.public.json")
    );

  before(async () => {
    s = await startStorage(["level"]);
    for (const db of ["activeledger", "activeledgerevents", "activeledgererrors"]) expect((await s.req("PUT", `/${db}`)).status).to.be.oneOf([200, 201]);
    const docs = [
      { _id: STREAM, _rev: "1-a", owner: "acct-1", balance: 10 },
      { _id: `${STREAM}:stream`, _rev: "1-b", $type: "account", namespace: "bank" },
      { _id: VOLATILE_ID, _rev: "1-c", pan: SECRETS[0], pin: SECRETS[1], doc: SECRETS[2] },
      { _id: OTHER, _rev: "1-d", owner: "acct-2" },
      { _id: `${OTHER}:volatile`, _rev: "1-e", note: SECRETS[3] },
      { _id: `${UMID}:umid`, _rev: "1-f", umid: { $umid: UMID, $tx: { $namespace: "bank", $contract: "account", $i: { [STREAM]: { amount: 1 } } } } },
    ];
    expect((await s.req("POST", "/activeledger/_bulk_docs", { docs, new_edits: false })).status).to.equal(200);

    // The node: its store view over the real store, with its own exposeVolatile
    const dbs = Object.fromEntries(["activeledger", "activeledgerevents", "activeledgererrors"].map((n) => [n, new ActiveDSConnect(`http://127.0.0.1:${s.port}/${n}`)]));
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "volatile-node-"));
    const keyFile = path.join(keyDir, "storeview.key");
    fs.writeFileSync(keyFile, SECRET_HEX, { mode: 0o640 });
    fs.chmodSync(keyFile, 0o640);
    live = new StoreViewLive(storeEventStream(() => `http://127.0.0.1:${s.port}`, () => "activeledgerevents"));
    const view = new StoreView({ dbs: () => dbs as any, enabled: () => true, volatile: () => nodeExposes, keyFile: () => keyFile, port: () => nodePort, live: { db: () => "activeledgerevents", rows: live } });
    nodeServer = http.createServer(async (req, res) => {
      const [p, q = ""] = String(req.url).split("?");
      if (p.startsWith("/a/storeview/")) {
        const a = await view.handle({ method: String(req.method), path: p.slice(13), query: q, remoteLoopback: true, time: req.headers["x-storeview-time"] as string, nonce: req.headers["x-storeview-nonce"] as string, signature: req.headers["x-storeview-signature"] as string });
        res.writeHead(a.status, a.headers);
        return res.end(a.body);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(p === "/a/locks" ? { L: { [VOLATILE_ID]: "x" }, Q: { internal: [], external: [] } } : { status: 4, node: { version: "5.16.0", build: 51300 } }));
    });
    await new Promise<void>((r) => nodeServer.listen(0, "127.0.0.1", () => r()));
    nodePort = (nodeServer.address() as net.AddressInfo).port;

    for (const mode of ["direct", "node"] as const) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `volatile-agent-${mode}-`));
      addOwner(path.join(dir, "owner", "owners.json"), { label: "owner", type: "ed25519", publicPem });
      writeConfig(dir, false);
      fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
      fs.writeFileSync(path.join(dir, "owner", "storeview.key"), SECRET_HEX);
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: `http://127.0.0.1:${nodePort}`, storage: { mode, host: "", port: 0 } };
      const agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      const port = ((await agent.listen()).address() as net.AddressInfo).port;
      agents.push({ mode, agent, port, dir });
    }
  });

  after(async () => {
    for (const a of agents) await a.agent.close();
    live?.close();
    await new Promise((r) => nodeServer?.close(r));
    await s?.stop();
    s?.cleanup();
    killAll();
  });

  const enc = encodeURIComponent;
  /** Every read path the dashboard has, with the ways a volatile id or range can be asked for */
  const PATHS = [
    "/o/whoami", "/o/status", "/o/version", "/o/role", "/o/connections", "/o/sync", "/o/store", "/o/resources", "/o/transactions", "/o/config", "/o/logs/summary",
    "/o/approve/pending", "/o/updates", "/o/windows", "/o/owners", "/o/audit", "/o/entry",
    "/o/db/_all_dbs", "/o/db/activeledger", "/o/db/activeledgerevents", "/o/db/activeledgererrors",
    "/o/db/activeledger/_all_docs", "/o/db/activeledger/_all_docs?include_docs=true&limit=200",
    `/o/db/activeledger/_all_docs?include_docs=true&startkey=${enc(JSON.stringify(STREAM))}&endkey=${enc(JSON.stringify(`${STREAM}￰`))}`,
    "/o/db/activeledger/_all_docs?include_docs=true&descending=true&limit=50",
    `/o/db/activeledger/${STREAM}`, `/o/db/activeledger/${enc(VOLATILE_ID)}`, `/o/db/activeledger/${VOLATILE_ID}`, `/o/db/activeledger/${STREAM}%253Avolatile`, `/o/db/activeledger/${STREAM}%3AVOLATILE`,
    `/o/db/activeledger/_all_docs?include_docs=true&startkey=${enc(JSON.stringify(VOLATILE_ID))}`,
    `/o/db/activeledger/${enc(`${UMID}:umid`)}`,
  ];
  const leaks = (text: string) => SECRETS.filter((v) => text.includes(v)).concat(text.includes(VOLATILE_ID) || text.includes(`${OTHER}:volatile`) ? ["a volatile id"] : []);

  for (const mode of ["direct", "node"] as const) {
    it(`${mode} mode: no answer on any path carries a volatile value or id with the option off`, async () => {
      const a = agents.find((x) => x.mode === mode)!;
      nodeExposes = false;
      writeConfig(a.dir, false);
      let read = 0;
      for (const p of PATHS) {
        const r = await get(a, p);
        expect(leaks(r.text), `${p} -> ${r.status} ${r.text.slice(0, 300)}`).to.deep.equal([]);
        if (r.status === 200) read++;
      }
      // The ordinary documents are still read: the check above is not passing on empty answers
      expect(read).to.be.at.least(20);
      const page = await get(a, "/o/db/activeledger/_all_docs?include_docs=true&limit=200");
      expect(page.text).to.include(STREAM).and.include("acct-1");
      // Not counted: a count for a narrow range would say whether a volatile document exists
      expect(JSON.parse(page.text)).to.not.have.property("hiddenVolatile");
      const narrow = await get(a, `/o/db/activeledger/_all_docs?startkey=${enc(JSON.stringify(`${STREAM}:u`))}&endkey=${enc(JSON.stringify(`${STREAM}:w`))}`);
      expect(JSON.parse(narrow.text).rows).to.deep.equal([]);
      expect(JSON.parse(narrow.text)).to.not.have.any.keys("hiddenVolatile", "total_rows", "offset");
      // Live while rows naming volatile data are written
      const watched = await get(a, "/o/live", 3500, async () => {
        await sleep(1200);
        const ms = Date.now();
        for (const doc of [
          { _id: `event:${ms}-1,${UMID}`, name: `${STREAM}:volatile`, data: { pan: SECRETS[0] }, phase: "commit", contract: "bank@1" },
          { _id: `umid:${ms + 1},${UMID}`, revsOut: { [STREAM]: "2-a", [VOLATILE_ID]: "2-b" } },
          { _id: `event:${ms}-2,${UMID}`, name: "moved", data: { pin: SECRETS[1] }, phase: "commit", contract: "bank@1" },
        ])
          await s.req("POST", "/activeledgerevents", doc);
      });
      expect(watched.status).to.equal(200);
      expect(leaks(watched.text), watched.text.slice(0, 500)).to.deep.equal([]);
      expect(watched.text).to.include('"moved"');
      // Nor the audit log, which names what was asked for
      const audit = fs.readFileSync(path.join(a.dir, "agent", "audit.jsonl"), "utf8");
      expect(leaks(audit)).to.deep.equal([]);
    });
  }

  it("node mode: the node keeps volatile data back even when the agent's copy of the setting says to show it", async () => {
    const a = agents.find((x) => x.mode === "node")!;
    nodeExposes = false;
    // A tampered or wrong public config on the agent's side: only the node's own setting counts in node mode
    writeConfig(a.dir, true);
    try {
      for (const p of [`/o/db/activeledger/${enc(VOLATILE_ID)}`, "/o/db/activeledger/_all_docs?include_docs=true&limit=200"]) {
        const r = await get(a, p);
        expect(leaks(r.text), `${p} -> ${r.status} ${r.text.slice(0, 300)}`).to.deep.equal([]);
      }
      // And asked directly with the agent's key, as an agent not to be trusted could
      const ask = async (target: string) => {
        const time = Date.now();
        const nonce = ActiveCrypto.Hash.getHash(`${time}${Math.random()}`, "sha256").slice(0, 32);
        const full = `/a/storeview/${target}`;
        const [p, q] = full.split("?");
        return new Promise<string>((resolve, reject) =>
          http
            .get({ host: "127.0.0.1", port: nodePort, path: full, headers: { "x-storeview-time": String(time), "x-storeview-nonce": nonce, "x-storeview-signature": StoreViewAuth.signRequest(SECRET_HEX, StoreViewAuth.audience(nodePort), time, nonce, "GET", q ? `${p}?${q}` : p) } }, (res) => {
              let t = "";
              res.on("data", (c) => (t += c));
              res.on("end", () => resolve(`${res.statusCode} ${t}`));
            })
            .on("error", reject)
        );
      };
      for (const target of [`activeledger/${enc(VOLATILE_ID)}`, "activeledger/_all_docs?include_docs=true&limit=201", `activeledger/_all_docs?include_docs=true&startkey=${enc(JSON.stringify(VOLATILE_ID))}`, "activeledgerevents/_live"]) {
        const text = await ask(target);
        expect(leaks(text), `${target} -> ${text.slice(0, 300)}`).to.deep.equal([]);
      }
    } finally {
      writeConfig(a.dir, false);
    }
  });

  it("with the node's option on, volatile documents are shown (so the checks above can see them)", async () => {
    for (const a of agents) {
      nodeExposes = true;
      writeConfig(a.dir, true);
      try {
        const r = await get(a, `/o/db/activeledger/${enc(VOLATILE_ID)}`);
        expect(r.status, a.mode).to.equal(200);
        expect(r.text, a.mode).to.include(SECRETS[0]);
      } finally {
        nodeExposes = false;
        writeConfig(a.dir, false);
      }
    }
  });

  it("the Explorer's page is the same whether or not volatile documents are in the range, going up or down, in both modes", async () => {
    nodeExposes = false;
    for (const a of agents) writeConfig(a.dir, false);
    const ids = Array.from({ length: 8 }, (_, i) => `e0${i}`);
    expect((await s.req("POST", "/activeledgererrors/_bulk_docs", { docs: ids.map((id, i) => ({ _id: id, _rev: `1-${i}`, n: i })), new_edits: false })).status).to.equal(200);
    const q = (o: Record<string, string | number | boolean>) =>
      new URLSearchParams(Object.entries(o).map(([k, v]) => [k, k === "startkey" || k === "endkey" ? JSON.stringify(v) : String(v)])).toString();
    const queries = [
      q({ startkey: "e03", limit: 1 }),
      q({ startkey: "e03", limit: 2, include_docs: true }),
      q({ startkey: "e03:", endkey: "e03~", limit: 1 }),
      q({ startkey: "e05", endkey: "e05~", limit: 3, include_docs: true }),
      q({ startkey: "e02", endkey: "e05~", descending: true, limit: 1 }),
      q({ startkey: "e02", endkey: "e05~", descending: true, limit: 2, include_docs: true }),
      q({ startkey: "e00", endkey: "e07~", descending: true, limit: 3 }),
    ];
    const ask = async () => {
      const out: Record<string, any> = {};
      for (const a of agents) {
        for (const query of queries) {
          const r = await get(a, `/o/db/activeledgererrors/_all_docs?${query}`);
          expect(r.status, `${a.mode} ${query} -> ${r.text.slice(0, 200)}`).to.equal(200);
          expect(leaks(r.text)).to.deep.equal([]);
          out[`${a.mode} ${query}`] = JSON.parse(r.text);
          await sleep(60);
        }
      }
      return out;
    };
    const without = await ask();
    // Volatile documents at the edges of each range: first going up, first going down, and the only row of a range
    const volatileDocs = ["e03:volatile", "e05:volatile", "e07:volatile"].map((id, i) => ({ _id: id, _rev: `1-v${i}`, pan: SECRETS[0] }));
    expect((await s.req("POST", "/activeledgererrors/_bulk_docs", { docs: volatileDocs, new_edits: false })).status).to.equal(200);
    const withVolatile = await ask();
    expect(withVolatile).to.deep.equal(without);
    const idsOf = (key: string) => withVolatile[key].rows.map((r: any) => r._id ?? r.id);
    for (const mode of ["direct", "node"]) {
      expect(idsOf(`${mode} ${queries[1]}`)).to.deep.equal(["e03", "e04"]);
      expect(idsOf(`${mode} ${queries[2]}`)).to.deep.equal([]);
      expect(idsOf(`${mode} ${queries[4]}`)).to.deep.equal(["e05"]);
      expect(idsOf(`${mode} ${queries[5]}`)).to.deep.equal(["e05", "e04"]);
      expect(idsOf(`${mode} ${queries[6]}`)).to.deep.equal(["e07", "e06", "e05"]);
    }
  });
});
