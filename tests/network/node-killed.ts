/**
 * What is left of a node whose main process alone is killed with SIGKILL
 * (kill -9, the OOM killer), and what its next start does, on a live 4-node
 * network:
 *
 *  1. Every process the node started ends with it, and its storage port is
 *     free again.
 *  2. Killed and started again at once, it serves its data and commits.
 *  3. With a storage process still running on its data folder and port (as an
 *     earlier release could leave), it exits 1 with the reason rather than
 *     start, does not stop that process, and `stop` still finds it.
 *  4. A second start in the folder of a running node exits 1 and leaves the
 *     running node as it was.
 *  5. With a db.selfhost.host that is not this machine's address, or a damaged
 *     events database, it starts and commits as before, and logs what is wrong.
 *  6. With another program on its storage port it exits 1 with the reason, and
 *     starts once the port is free.
 *
 * Run via `npm run test:network:node-killed`.
 */

import { ChildProcess, spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { NetworkHarness, NetworkNode } from "./harness";
import { requestJson } from "./http";
import { Report } from "./report";
import { onboard } from "./actions";

const root = path.join(__dirname, "..", "..");
const LEDGER = path.join(root, "packages/activeledger/lib/index.js");
const SELFHOST = path.join(root, "packages/storage/lib/selfhost.js");
const READS = 40;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const settle = async (cond: () => boolean | Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (!(await cond()) && Date.now() < end) await sleep(100);
  return cond();
};
const childrenOf = (pid: number) =>
  spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout.split("\n").map(Number).filter(Boolean);
const answers = (node: NetworkNode) => requestJson(node.storageUrl, "GET").then(() => true, () => false);
const pidFile = (node: NetworkNode) => path.join(node.dataDir, ".PID");
const pids = (node: NetworkNode) => JSON.parse(fs.readFileSync(pidFile(node), "utf8"));

/** Reads of the node's own database that did not return documents */
async function failedReads(node: NetworkNode): Promise<number> {
  let failed = 0;
  for (let i = 0; i < READS; i++) {
    const r: any = await requestJson(`${node.storageUrl}/activeledger/_all_docs?limit=1`, "GET").catch((e) => ({ error: e.message }));
    if (!r?.rows?.length) {
      if (!failed++) console.log(`  first failed read (${i + 1} of ${READS}): ${JSON.stringify(r).slice(0, 200)}`);
    }
  }
  return failed;
}

/** SIGKILL to the node's main process only; returns what it had started */
async function killMain(node: NetworkNode): Promise<number[]> {
  const main = node.child.pid!;
  const children = childrenOf(main);
  const gone = new Promise((resolve) => node.child.once("exit", resolve));
  process.kill(main, "SIGKILL");
  await gone;
  return children;
}

async function main(): Promise<boolean> {
  const report = new Report();
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = ok && passed;
  };
  const commits = async (node: NetworkNode, what: string) =>
    check(await onboard(node.baseUrl).then(() => true, () => false), what);

  const harness = new NetworkHarness({ nodeCount: 4, basePort: 7810, readyTimeoutMs: 60000 });
  const index = 3;
  const node = () => harness.nodes[index];
  let leftover: ChildProcess | undefined;
  try {
    await harness.start();
    await commits(node(), "a transaction commits through the node before");

    report.phase("The node's main process is killed with SIGKILL");
    const children = await killMain(node());
    report.info(`it had started ${children.length} processes`);
    check(children.length > 2, "workers, storage and restore engine were running");
    check(await settle(() => !children.some(alive), 10000), `none of them is left (${children.filter(alive).join(", ") || "0"})`);
    check(!(await answers(node())), "nothing answers on its storage port");
    await harness.restartNode(index);
    check((await failedReads(node())) === 0, `after a restart ${READS} of ${READS} reads of its storage work`);
    await commits(node(), "and a transaction commits through it");

    report.phase("Killed and started again at once");
    const before = await killMain(node());
    await harness.restartNode(index, undefined, true);
    check((await failedReads(node())) === 0, `${READS} of ${READS} reads of its storage work`);
    check(await settle(() => !before.some(alive), 10000), "nothing of the killed run is left");
    await commits(node(), "and a transaction commits through it");

    report.phase("Started with another storage process on its data and port");
    const last = await killMain(node());
    await settle(() => !last.some(alive), 10000);
    const config = JSON.parse(fs.readFileSync(path.join(node().dataDir, "config.json"), "utf8"));
    leftover = spawn(process.execPath, [SELFHOST, config.db.selfhost.dir || "./.ds", String(node().storagePort), "level", "127.0.0.1"], {
      cwd: node().dataDir,
      stdio: "ignore",
    });
    check(await settle(() => answers(node()), 10000), "a storage process is left running");
    check((await failedReads(node())) === 0, "and has the database open");
    const recorded = { ...pids(node()), activestorage: leftover.pid };
    fs.writeFileSync(pidFile(node()), JSON.stringify(recorded));
    const logged = fs.statSync(node().logPath).size;
    const refused = await harness.restartNode(index, undefined, true).then(() => "", (e: Error) => e.message);
    check(/exited early on restart \(code 1\)/.test(refused), `the node exits 1 rather than report ready (${refused || "it was ready"})`);
    const log = fs.readFileSync(node().logPath).subarray(logged).toString();
    check(/Database Not Started - .*is open in another process/.test(log), "and says why");
    check(leftover.exitCode === null && leftover.signalCode === null, "it did not stop the other process");
    check((await failedReads(node())) === 0, "whose database still works");
    check(JSON.stringify(pids(node())) === JSON.stringify(recorded), ".PID still names it");
    spawnSync(process.execPath, [LEDGER, "stop"], { cwd: node().dataDir, timeout: 60000 });
    check(await settle(() => leftover!.exitCode !== null || leftover!.signalCode !== null, 10000), "`activeledger stop` ends it");
    await harness.restartNode(index);
    check((await failedReads(node())) === 0, "the node then starts, and its reads work");
    await commits(node(), "and a transaction commits through it");

    report.phase("A second start in the folder of a running node");
    const running = pids(node());
    // Not spawnSync: blocked for the 15 seconds this takes, this process would
    // not see the store close its idle connection, and its next read would use it
    const second = spawn(process.execPath, [LEDGER], { cwd: node().dataDir, stdio: "ignore", timeout: 60000 });
    const ended = await new Promise((resolve) => second.once("exit", (code, signal) => resolve(code ?? signal)));
    check(ended === 1, `exits 1 (${ended})`);
    check(JSON.stringify(pids(node())) === JSON.stringify(running), ".PID still names the running node");
    check((await failedReads(node())) === 0, "whose reads still work");
    await commits(node(), "and a transaction commits through it");

    /** Restarts the node and returns what it logged */
    const restarted = async (): Promise<string> => {
      const from = fs.statSync(node().logPath).size;
      await harness.restartNode(index);
      return fs.readFileSync(node().logPath).subarray(from).toString();
    };
    report.phase("An address that is not this machine's in db.selfhost.host");
    const configFile = path.join(node().dataDir, "config.json");
    const original = fs.readFileSync(configFile, "utf8");
    await harness.killNode(index);
    const elsewhere = JSON.parse(original);
    elsewhere.db.selfhost.host = "203.0.113.1";
    fs.writeFileSync(configFile, JSON.stringify(elsewhere));
    const socketOnly = await restarted();
    check(/Cannot listen on 203\.0\.113\.1.*over the local socket/.test(socketOnly), "the node starts and warns of it");
    await commits(node(), "and a transaction commits through it");
    await harness.killNode(index);
    fs.writeFileSync(configFile, original);

    report.phase("Another program on the storage port");
    const program = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      program.once("error", reject);
      program.listen(node().storagePort, "127.0.0.1", resolve);
    });
    try {
      const from = fs.statSync(node().logPath).size;
      const portTaken = await harness.restartNode(index, undefined, true).then(() => "", (e: Error) => e.message);
      check(/exited early on restart \(code 1\)/.test(portTaken), `the node exits 1 rather than report ready (${portTaken || "it was ready"})`);
      const said = fs.readFileSync(node().logPath).subarray(from).toString();
      check(/Database Not Started - .*the port is in use by another process.*free port \(db\.selfhost\.port\)/.test(said), "and says to give it a free port");
    } finally {
      await new Promise((resolve) => program.close(resolve));
    }
    await restarted();
    await commits(node(), "with the port free it starts, and a transaction commits through it");
    await harness.killNode(index);

    report.phase("A damaged events database");
    const folder = path.join(node().dataDir, config.db.selfhost.dir || ".ds", "activeledgerevents");
    fs.writeFileSync(path.join(folder, "CURRENT"), "not a manifest\n");
    const damaged = await restarted();
    check(damaged.includes(`${folder} aside`), "the node starts and names the folder");
    check((await failedReads(node())) === 0, `${READS} of ${READS} reads of the ledger work`);
    await commits(node(), "and a transaction commits through it");
  } finally {
    if (leftover && leftover.exitCode === null && leftover.signalCode === null) leftover.kill("SIGKILL");
    await harness.stop();
    harness.cleanup();
  }
  console.log(passed ? "\nALL CHECKS PASSED" : "\nCHECKS FAILED");
  return passed;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
