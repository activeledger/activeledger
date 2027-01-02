/**
 * Live check of what a hybrid does with the transactions its supernode took
 * from other nodes: 3 supernodes, and the one the hybrid follows is away while
 * the two others commit.
 *
 *  1. that supernode catches up, and the hybrid applies what it missed too
 *  2. the hybrid stays at the head, and the next commit arrives as usual
 *  3. it is ready again after a restart, with the same counts
 *
 *   npm run test:network:hybrid-adopted
 */

import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { NetworkHarness } from "./harness";
import { requestJson, storageGet } from "./http";
import { Report } from "./report";
import { onboard, registerNamespace, deployContract, runContract } from "./actions";

const LEDGER = path.resolve(__dirname, "../../packages/activeledger/lib/index.js");
const HYBRID = path.resolve(__dirname, "../../packages/hybrid/lib/index.js");
const HYBRID_PORT = 6590;
const API = `http://127.0.0.1:${HYBRID_PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(entry: string, args: string[], cwd: string, timeoutMs = 30000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 60000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(300)) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
  }
}

async function main(): Promise<boolean> {
  const report = new Report();
  const harness = new NetworkHarness({
    nodeCount: 3,
    basePort: 6510,
    config: { remote: true, catchUp: true, hybrid: { admission: "open", required: [], window: { days: 30 }, minVersion: "5.0.0" } },
    readyTimeoutMs: 40000,
  });
  const hybridDir = path.join(harness.root, "hybrid");
  fs.mkdirSync(hybridDir);
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = passed && ok;
    return ok;
  };

  try {
    report.phase("Booting 3 supernodes and asserting the network");
    const nodes = await harness.start();
    const paired = () =>
      until("all nodes paired", async () =>
        (await Promise.all(nodes.map((n) => requestJson(`${n.baseUrl}/a/status`, "GET").catch(() => undefined)))).every((s) => s?.status === 4)
      );
    await run(LEDGER, ["--assert"], nodes[0].dataDir);
    for (let i = 0; i < nodes.length; i++) await harness.killNode(i);
    await Promise.all(nodes.map((_, i) => harness.restartNode(i)));
    await paired();
    const identity = await onboard(nodes[1].baseUrl);
    await registerNamespace(nodes[1].baseUrl, identity, "adopted");
    const contract = await deployContract(nodes[1].baseUrl, identity, "adopted", "returner", path.join(__dirname, "contracts/returner-contract.ts"));
    const send = async (message: string) => {
      const r = await runContract(nodes[1].baseUrl, identity, "adopted", contract, { message });
      if (!r?.$summary?.commit) throw new Error(`"${message}" did not commit: ${JSON.stringify(r)}`);
      return r.$umid as string;
    };
    await send("before");

    report.phase("Starting a hybrid that follows the first supernode");
    await run(HYBRID, ["init", "--upstream", `127.0.0.1:${nodes[0].port}`, "--port", String(HYBRID_PORT)], hybridDir);
    const registered = await run(HYBRID, ["register", "--endpoint", API], hybridDir);
    check(registered.code === 0, `register: ${registered.out.trim().split("\n").pop()}`);
    const started = await run(HYBRID, ["start", "--quiet"], hybridDir, 120000);
    check(started.code === 0, "the hybrid is ready");
    const health = () => requestJson(`${API}/health`, "GET");
    /** The message the hybrid holds: of the stream's state, whatever it is served in */
    const holds = async (message: string) => JSON.stringify(await requestJson(`${API}/stream/${identity.streamId}`, "GET")).includes(`"message":"${message}"`);
    await until("the hybrid to hold the stream", () => holds("before"));

    report.phase("The first supernode is away while the others commit");
    await harness.killNode(0);
    const missed = [await send("away one"), await send("away two")];
    await harness.restartNode(0);
    await until("the first supernode to take both from the others", async () =>
      (await Promise.all(missed.map((u) => storageGet(nodes[0].storageUrl, `${u}:umid`)))).every((d) => d?._id), 120000
    );
    report.ok("it holds both");
    const row = (await requestJson(`${nodes[0].storageUrl}/activeledgerevents/_all_docs?startkey=umid:${Date.now() - 600000}&endkey=umid;`, "GET")).rows
      .map((r: any) => r.id ?? r._id)
      .filter((id: string) => missed.some((u) => id.endsWith(`,${u}`)));
    check(row.length >= missed.length, `listed there: ${row.join(" ")}`);

    // Its supernode has no attestation of these, so it answers from its own copy only
    await until("the hybrid to hold both", async () =>
      (await Promise.all(missed.map((u) => requestJson(`${API}/umid/${u}`, "GET")))).every((d, i) => d?._id === `${missed[i]}:umid`), 120000
    );
    const done = await health();
    // The transaction that set the network up is from before any node kept what
    // an attestation is made of. It is named too, and nobody can confirm it
    const open = (a: any) => a.waiting + a.unresolved;
    check(done.adopted.applied >= 1 && open(done.adopted) <= 1, `counted: ${JSON.stringify(done.adopted)}`);
    check(await holds("away two"), "the hybrid holds the stream as the network does");
    for (const umid of missed) {
      const [here, there] = await Promise.all([requestJson(`${API}/umid/${umid}`, "GET"), storageGet(nodes[1].storageUrl, `${umid}:umid`)]);
      check(JSON.stringify(here).includes(JSON.stringify(there.umid.$sigs)), `it has the record of ${umid.slice(0, 12)}`);
    }

    report.phase("The head, the next commit, and a restart");
    await sleep(40000);
    const quiet = await health();
    check(quiet.ready === true && quiet.lagSeconds < 35, `at the head on a quiet network: lag ${quiet.lagSeconds}s`);
    await paired();
    await send("after");
    await until("the next commit", () => holds("after"), 30000);
    report.ok("the next commit arrives");
    const shown = await run(HYBRID, ["status"], hybridDir);
    check(shown.code === 0 && /adopted by the supernode: 1 /.test(shown.out) === (open((await health()).adopted) === 1), `status: ${shown.out.trim()}`);
    check((await run(HYBRID, ["stop"], hybridDir, 40000)).code === 0, "stopped");
    check((await run(HYBRID, ["start", "--quiet"], hybridDir, 120000)).code === 0, "ready again");
    const after = (await health()).adopted;
    check(after.applied === done.adopted.applied && open(after) === open(done.adopted), `the same after the restart: ${JSON.stringify(after)}`);
  } catch (e) {
    passed = false;
    report.fail(`aborted: ${(e as Error).message}`);
    const log = path.join(hybridDir, "activehybrid.log");
    if (fs.existsSync(log)) console.log(fs.readFileSync(log, "utf8").split("\n").slice(-30).join("\n"));
  } finally {
    await run(HYBRID, ["stop"], hybridDir, 20000).catch(() => undefined);
    await harness.stop();
    harness.cleanupIfPassed();
  }
  console.log(passed ? "\nPASSED" : "\nFAILED");
  return passed;
}

main().then((ok) => process.exit(ok ? 0 : 1));
