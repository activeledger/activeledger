/**
 * Live check of the node agent (packages/agent) on a real 4-node network: each node writes its public config
 * (dashboard.enabled), an agent per node reads it, and the owner routes agree with the node itself.
 *
 * The agents run in this process as this user, so the start check is given a host where the agent is a separate
 * user. Not covered yet: starting the activeagent binary, and running it as a separate OS user (al-agent).
 *
 *   npx tsx tests/network/dashboard-agent.ts
 */

import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { ActiveCrypto } from "@activeledger/activecrypto";
import * as crypto from "crypto";
import { StoreViewAuth } from "@activeledger/activeutilities";
import { AGENT_DEFAULTS, AgentServer, AuditLog, HostAccess, addOwner } from "@activeledger/activeagent";
import { onboard } from "./actions";
import { submit } from "./http";
import { withNetwork } from "../stress/lib/workload";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pair = new ActiveCrypto.KeyPair("ed25519");
const publicPem = pair.generate().pub.pkcs8pem.trim();
const keyHash = ActiveCrypto.keyHash(publicPem);
let lastTs = 0;
/** Each agent's id by port: a version 2 signature covers it */
const agentIds = new Map<number, string>();

const get = (port: number, urlPath: string, sign = true): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const headers: Record<string, string> = { host };
    if (sign) {
      const ts = Math.max(Date.now(), lastTs + 1);
      lastTs = ts;
      headers["x-owner-key"] = keyHash;
      headers["x-owner-timestamp"] = String(ts);
      headers["x-owner-signature-version"] = "2";
      headers["x-owner-request-signature"] = ActiveCrypto.signBoundRequest(pair, keyHash, ts, { method: "GET", host, path: urlPath, body: "", audience: agentIds.get(port) }, 2);
    }
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }));
    });
    req.on("error", reject);
    req.end();
  });

/** The Live tab's stream: signed like get, read for `ms` while `during` runs, then closed; the messages it sent */
const watchLive = (port: number, ms: number, during: () => Promise<void>): Promise<{ status: number; messages: any[] }> =>
  new Promise((resolve, reject) => {
    const host = `127.0.0.1:${port}`;
    const ts = Math.max(Date.now(), lastTs + 1);
    lastTs = ts;
    const headers: Record<string, string> = {
      host,
      "x-owner-key": keyHash,
      "x-owner-timestamp": String(ts),
      "x-owner-signature-version": "2",
      "x-owner-request-signature": ActiveCrypto.signBoundRequest(pair, keyHash, ts, { method: "GET", host, path: "/o/live", body: "", audience: agentIds.get(port) }, 2),
    };
    const req = http.request({ host: "127.0.0.1", port, path: "/o/live", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      const done = () => resolve({ status: res.statusCode!, messages: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) });
      res.on("end", done);
      during().then(() => setTimeout(() => (req.destroy(), done()), ms), reject);
    });
    req.on("error", (e: any) => (e?.code === "ECONNRESET" ? undefined : reject(e)));
    req.end();
  });

async function main(): Promise<number> {
  await withNetwork({ nodeCount: 4, basePort: 5910, readyTimeoutMs: 60000, config: { dashboard: { enabled: true, storeView: true } } }, async (_h, nodes) => {
    const agents: Array<{ agent: AgentServer; port: number }> = [];
    for (const node of nodes) {
      addOwner(path.join(node.dataDir, "owner", "owners.json"), { label: "owner", type: "ed25519", publicPem });
      const separateUser: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tactiveagent\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\n" };
      const agent = new AgentServer(
        // The second agent reads through the node's store view (storage.mode "node"), the others the store's port
        { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: node.dataDir, node: node.baseUrl, log: node.logPath, ...(node.index === 1 ? { storage: { mode: "node", host: "", port: 0 } } : {}) },
        path.join(__dirname, "../../packages/agent/lib"),
        separateUser
      );
      const server = await agent.listen();
      const address = server.address() as any;
      check(address.address === "127.0.0.1", `node ${node.index}: agent listens on loopback`);
      agents.push({ agent, port: address.port });
      agentIds.set(address.port, agent.agentId);
    }

    try {
      const { port } = agents[0];
      check((await get(port, "/o/status", false)).status === 401, "an unsigned request is refused");

      const own = await new Promise<any>((resolve, reject) =>
        http.get(`${nodes[0].baseUrl}/a/status`, (res) => {
          const c: Buffer[] = [];
          res.on("data", (d) => c.push(d));
          res.on("end", () => resolve(JSON.parse(Buffer.concat(c).toString("utf8"))));
        }).on("error", reject)
      );
      const status = (await get(port, "/o/status")).body;
      check(
        status.up && status.version === own.node.version && status.build === own.node.build && status.quorum?.home === own.quorum.home,
        `/o/status matches /a/status (${status.version}, build ${status.build}, ${status.quorum?.home} home)`
      );

      const before = (await get(port, "/o/transactions")).body.counters?.sinceStart?.committed ?? 0;
      for (let i = 0; i < 3; i++) await onboard(nodes[0].baseUrl);
      await sleep(5500); // the agent reads the node at most every 5 s
      const after = (await get(port, "/o/transactions")).body.counters?.sinceStart?.committed ?? 0;
      check(after - before >= 3, `committed counter rose by the transactions sent (${before} -> ${after})`);

      const config = JSON.parse(fs.readFileSync(path.join(nodes[0].dataDir, "config.json"), "utf8"));
      // Without a db.url the leak check below would pass on nothing
      check(typeof config.db?.url === "string" && config.db.url.length > 0, "the node config has a db.url to look for");
      const shown = JSON.stringify((await get(port, "/o/config")).body);
      const hosts = (config.neighbourhood ?? []).map((n: any) => String(n.host)).filter((h: string) => h && h !== "127.0.0.1");
      check(
        /"fingerprint":"[0-9a-f]{8}"/.test(shown) && !shown.includes(String(config.db?.url)) && hosts.every((h: string) => !shown.includes(h)),
        "/o/config shows a fingerprint and no store URL or neighbour host"
      );
      const fingerprints = await Promise.all(agents.map(async (a) => (await get(a.port, "/o/config")).body.fingerprint));
      check(new Set(fingerprints).size === 1, `the same config fingerprint on every node (${fingerprints.join(", ")})`);

      const store = (await get(port, "/o/store")).body;
      // The self-hosted store reports no document count: shown as unknown (null), never 0
      check(store.reachable === true && store.databases.length > 0 && store.databases.every((d: any) => d.docCount === null && typeof d.dataSize === "number"), "/o/store reads the store");

      check((await get(port, "/o/status?id=a:volatile")).status === 403, "volatile paths are refused with the flag off");

      // Node mode: the same reads through the node's signed, read-only store view
      const viaNode = agents[1].port;
      const nodeStore = (await get(viaNode, "/o/store")).body;
      check(nodeStore.mode === "node" && nodeStore.reachable === true && nodeStore.databases.length === 3 && nodeStore.databases.every((d: any) => typeof d.dataSize === "number" && !d.error), `/o/store in node mode reads through the view (${JSON.stringify(nodeStore.databases)})`);
      const dbs = (await get(viaNode, "/o/db/_all_dbs")).body;
      check(Array.isArray(dbs) && dbs.length === 3, `the view lists the node's three databases (${dbs})`);
      const page = await get(viaNode, `/o/db/${encodeURIComponent(dbs[0])}/_all_docs?limit=5&include_docs=true`);
      check(page.status === 200 && Array.isArray(page.body.rows) && page.body.rows.length > 0, `a page of rows through the view (${page.status}, ${page.body.rows?.length} rows)`);
      const firstId = page.body.rows?.[0]?.id ?? page.body.rows?.[0]?._id;
      const one = await get(viaNode, `/o/db/${encodeURIComponent(dbs[0])}/${encodeURIComponent(firstId)}`);
      check(one.status === 200 && one.body._id === firstId, `one document through the view (${firstId})`);
      const missing = await get(viaNode, `/o/db/${encodeURIComponent(dbs[0])}/nope-not-here`);
      check(missing.status === 404, `a missing document is 404 through the view (${missing.status} ${JSON.stringify(missing.body)})`);
      const raw = (pathAndQuery: string, headers: Record<string, string> = {}) =>
        new Promise<number>((resolve, reject) => http.get(`${nodes[1].baseUrl}${pathAndQuery}`, { headers }, (res) => (res.resume(), resolve(res.statusCode!))).on("error", reject));
      check((await raw("/a/storeview/_all_dbs")) === 401, "the node's view refuses an unsigned request");
      check((await raw("/a/storeview/_all_dbs", { "x-storeview-time": String(Date.now()), "x-storeview-nonce": "00".repeat(16), "x-storeview-signature": "00".repeat(32) })) === 401, "the node's view refuses a wrong signature");
      const key = fs.readFileSync(path.join(nodes[1].dataDir, "owner", "storeview.key"), "utf8").trim();
      check(/^[0-9a-f]{64}$/.test(key) && (fs.statSync(path.join(nodes[1].dataDir, "owner", "storeview.key")).mode & 0o777) === 0o640, "the node wrote its store view key, mode 0640");
      // Signed as the agent signs, straight to the node: what the node itself refuses
      const port1 = new URL(nodes[1].baseUrl).port;
      const signedRaw = (target: string, extra: Record<string, string> = {}) => {
        const time = Date.now();
        const nonce = crypto.randomBytes(16).toString("hex");
        return raw(target, { "x-storeview-time": String(time), "x-storeview-nonce": nonce, "x-storeview-signature": StoreViewAuth.signRequest(key, StoreViewAuth.audience(port1), time, nonce, "GET", target), ...extra });
      };
      check((await signedRaw("/a/storeview/_all_dbs")) === 200, "a request signed with the key is answered");
      for (const header of ["x-forwarded-for", "forwarded", "x-real-ip", "via"]) {
        check((await signedRaw("/a/storeview/_all_dbs", { [header]: header === "forwarded" ? "for=127.0.0.1" : "127.0.0.1" })) === 403, `the node's view refuses a request carrying ${header}`);
      }
      for (const id of ["events", "umids", "transactions", "%2Fevents", "a%23b", "a%3Fb"]) {
        const started = Date.now();
        const status = await signedRaw(`/a/storeview/${encodeURIComponent(dbs[1])}/${id}`);
        check(status === 400 && Date.now() - started < 2000, `the node's view refuses the store route ${id} at once (${status})`);
      }
      // Counted by each node that refused it, and shown by Live from the node's memory
      const refusedBefore = (await get(viaNode, "/o/transactions")).body.counters?.sinceStart;
      // Live in node mode: the agent polls the rows the node holds from its store's event stream
      const watched = await watchLive(viaNode, 6000, async () => {
        await sleep(3000); // the node opens its store's stream on the agent's first ask
        for (let i = 0; i < 2; i++) await onboard(nodes[1].baseUrl);
        const other = new ActiveCrypto.KeyPair("ed25519");
        const $tx = { $namespace: "default", $contract: "onboard", $i: { identity: { type: "ed25519", publicKey: other.generate().pub.pkcs8pem } }, $o: {} };
        await submit(nodes[1].baseUrl, { $tx, $selfsign: true, $sigs: { identity: pair.sign($tx) } });
      });
      const liveState = watched.messages.find((m) => m.type === "state" && m.state === "live");
      check(watched.status === 200 && !!liveState && /polling in node mode/.test(String(liveState.note)), `Live is live in node mode and says it polls (${watched.status}, ${JSON.stringify(watched.messages.filter((m) => m.type === "state"))})`);
      const committed = watched.messages.filter((m) => m.type === "tree" && m.tree.outcome === "committed");
      const umidsSeen = new Set(committed.map((m) => m.tree.umid));
      check(umidsSeen.size >= 2, `Live in node mode shows the transactions sent (${umidsSeen.size} committed)`);
      const failed = watched.messages.filter((m) => m.type === "tree" && m.tree.outcome === "failed").flatMap((m) => m.tree.children);
      check(failed.length === 1 && failed[0].code > 0 && !/Signature/.test(JSON.stringify(watched.messages)), `Live in node mode shows the refused transaction with its error code alone (${JSON.stringify(failed)})`);
      await sleep(5500);
      const refusedAfter = (await get(viaNode, "/o/transactions")).body.counters?.sinceStart;
      check(refusedAfter?.refused - refusedBefore?.refused === 1 && refusedAfter?.failed === 0, `the refused transaction is counted as refused (${JSON.stringify(refusedBefore)} -> ${JSON.stringify(refusedAfter)})`);
      check(committed.every((m) => m.tree.children.every((c: any) => !("data" in c))) && !JSON.stringify(watched.messages).includes('"sig"'), "Live in node mode sends no event data or signatures");

      const file = path.join(nodes[0].dataDir, "agent", "audit.jsonl");
      check(AuditLog.verify(file).chain.ok, "the audit chain is intact");
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      const edited = JSON.parse(lines[1]);
      edited.result = "changed";
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(file, lines.join("\n") + "\n");
      check(!AuditLog.verify(file).chain.ok, "an edited audit line breaks the chain");
    } finally {
      for (const a of agents) await a.agent.close();
    }
  });
  console.log(failures ? `${failures} FAILED` : "all ok");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
