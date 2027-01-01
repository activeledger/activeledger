/**
 * Live check of what a hybrid does with the transactions its supernode
 * refused: 3 supernodes, and a contract gives another result on the one the
 * hybrid follows: it votes no there.
 *
 *  1. a transaction that supernode refuses and the two others commit is kept by
 *     the hybrid, with their attestations and the transaction
 *  2. one every supernode refuses is counted and not kept
 *  3. the counts are in `status` and `divergences`, and there after a restart
 *
 *   npm run test:network:hybrid-rejected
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
const HYBRID_PORT = 5790;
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
    basePort: 5710,
    config: { remote: true, hybrid: { admission: "open", required: [], window: { days: 30 }, minVersion: "5.0.0" } },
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
  const paired = (nodes: { baseUrl: string }[]) =>
    until("all nodes paired", async () =>
      (await Promise.all(nodes.map((n) => requestJson(`${n.baseUrl}/a/status`, "GET").catch(() => undefined)))).every((s) => s?.status === 4)
    );

  try {
    report.phase("Booting 3 supernodes and asserting the network");
    const nodes = await harness.start();
    await run(LEDGER, ["--assert"], nodes[0].dataDir);
    for (let i = 0; i < nodes.length; i++) await harness.killNode(i);
    await Promise.all(nodes.map((_, i) => harness.restartNode(i)));
    await paired(nodes);
    const identity = await onboard(nodes[1].baseUrl);
    await registerNamespace(nodes[1].baseUrl, identity, "rejected");
    const contract = await deployContract(nodes[1].baseUrl, identity, "rejected", "returner", path.join(__dirname, "contracts/returner-contract.ts"));
    const send = (message?: string) =>
      runContract(nodes[1].baseUrl, identity, "rejected", contract, message === undefined ? {} : { message });
    const first = await send("before");
    check(!first.$summary?.errors, "a run commits on every node");

    report.phase("A first supernode whose contract gives another result");
    await harness.killNode(0);
    const folder = path.join(nodes[0].dataDir, "contracts", "rejected");
    let changed = 0;
    for (const name of fs.readdirSync(folder)) {
      if (!name.startsWith(contract) || !name.endsWith(".js")) continue;
      const file = fs.realpathSync(path.join(folder, name));
      const source = fs.readFileSync(file, "utf8");
      const next = source.replace("if (!this.message)", "if (true)");
      if (next !== source) changed++;
      fs.writeFileSync(file, next);
    }
    check(changed > 0, "the contract votes no there");
    await harness.restartNode(0);
    await paired(nodes);

    report.phase("Starting a hybrid that follows it");
    // Not the address its entry in the setup has: it is known by the build it signs.
    // Not known, two attestations of three would not be enough to keep one
    await run(HYBRID, ["init", "--upstream", `localhost:${nodes[0].port}`, "--port", String(HYBRID_PORT)], hybridDir);
    const registered = await run(HYBRID, ["register", "--endpoint", API], hybridDir);
    check(registered.code === 0, `register: ${registered.out.trim().split("\n").pop()}`);
    const started = await run(HYBRID, ["start", "--quiet"], hybridDir, 120000);
    check(started.code === 0, "the hybrid is ready");

    report.phase("One the two others commit, one nobody commits");
    const committed = await send("after");
    // The answer can come before every node has reported its commit
    await until("the two others to hold it", async () =>
      (await Promise.all(nodes.slice(1).map((n) => storageGet(n.storageUrl, `${committed.$umid}:umid`)))).every((d) => d?._id)
    );
    report.ok(`committed by the two others (${JSON.stringify(committed.$summary)})`);
    const refused = await send();
    check(!refused.$summary?.commit, `refused by all (${JSON.stringify(refused.$summary).slice(0, 160)})`);

    const counts = async () => (await requestJson(`${API}/health`, "GET")).rejected?.[0];
    const heard = await until("both notices", async () => ((await counts())?.notices >= 2 ? counts() : undefined), 15000);
    report.ok(`told of ${heard.notices} (${JSON.stringify(heard)})`);
    const done = await until("both to be checked", async () => ((await counts())?.checked >= 2 ? counts() : undefined), 90000);
    check(done.notices === 2 && done.waiting === 0 && JSON.stringify(done.committed) === JSON.stringify({ contract: 1 }), `counted: ${JSON.stringify(done)}`);

    const list = async () => (await requestJson(`${API}/divergences`, "GET")).filter((d: any) => d.kind === "rejected-but-committed");
    const kept = await list();
    check(kept.length === 1 && kept[0].umid === committed.$umid && kept[0].class === "contract" && kept[0].attestedBy.length === 2, `kept: ${JSON.stringify(kept)}`);
    const [full] = (await requestJson(`${API}/divergences?umid=${committed.$umid}`, "GET")).filter((d: any) => d.kind === "rejected-but-committed");
    const chain = await storageGet(nodes[1].storageUrl, `${committed.$umid}:umid`);
    check(JSON.stringify(full?.umidDoc) === JSON.stringify(chain), "the transaction kept is the one the others hold");

    report.phase("The counts, and a restart");
    for (const command of ["status", "divergences"]) {
      const shown = await run(HYBRID, [command], hybridDir);
      check(/rejected but committed: contract 1 \(look at these\)/.test(shown.out), `${command}:\n${shown.out.trim()}`);
    }
    check((await run(HYBRID, ["stop"], hybridDir, 40000)).code === 0, "stopped");
    check((await run(HYBRID, ["start", "--quiet"], hybridDir, 120000)).code === 0, "started again");
    await sleep(3000);
    const after = await counts();
    check(after?.notices === 2 && after.checked === 2 && (await list()).length === 1, `the same after the restart: ${JSON.stringify(after)}`);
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
