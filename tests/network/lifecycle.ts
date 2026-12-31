/**
 * Live check of the commands that start, end and look after a node:
 *
 *  - `--assert` runs once and exits, and leaves the running node's pid alone,
 *    so `status` and `stop` still find it
 *  - `--merge` with one file says what it needs instead of crashing
 *  - `activerestore --full` is a job: it ends, with a failing code when it
 *    cannot do its work
 *  - Ctrl+C ends the node and the database and restore processes with it, and
 *    SIGTERM does the same
 *  - `restart` over a running node leaves one node, ready
 *
 * Run via `npm run test:network:lifecycle`.
 */

import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { spawn, spawnSync } from "child_process";
import { Report } from "./report";

const root = path.join(__dirname, "..", "..");
const ledger = path.join(root, "packages", "activeledger", "lib", "index.js");
const restore = path.join(root, "packages", "restore", "lib", "index.js");
const PORT = 5810;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const settle = async (cond: () => boolean, tries = 100) => {
  for (let i = 0; i < tries && !cond(); i++) await sleep(200);
  return cond();
};

async function main(): Promise<boolean> {
  const report = new Report();
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = ok && passed;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-lifecycle-"));
  const run = (args: string[], timeout = 60000) =>
    spawnSync(process.execPath, [ledger, ...args], { cwd: dir, encoding: "utf8", timeout });
  const pids = (): any => {
    // Read while a node writes it, the file can be empty for a moment
    for (let tries = 20; ; tries--) {
      const text = fs.readFileSync(path.join(dir, ".PID"), "utf8");
      try {
        return JSON.parse(text);
      } catch (error) {
        if (!tries) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  };

  // A node left on this port would answer for the ones started below
  const taken = await fetch(`http://127.0.0.1:${PORT}/a/status`).then(() => true, () => false);
  if (taken) throw new Error(`Port ${PORT} is in use: stop what is listening on it first`);

  report.phase("Setting up one node");
  const setup = run(["--setup-only", "--port", String(PORT)]);
  check(setup.status === 0, "--setup-only wrote the node's files");

  report.phase("--merge with one file");
  const merge = run(["--merge", "config.json"]);
  check(merge.status === 1 && /needs two or more/.test(merge.stdout + merge.stderr), "says it needs two or more files and exits 1");

  report.phase("A stop signal while the node is still starting");
  const early = spawn(process.execPath, [ledger], { cwd: dir, stdio: "ignore" });
  await settle(() => {
    try {
      return !!pids().activestorage;
    } catch {
      return false;
    }
  }, 100);
  const earlyPids = pids();
  early.kill("SIGINT");
  check(await settle(() => !alive(earlyPids.activeledger), 60), "the node ends");
  check(await settle(() => !alive(earlyPids.activestorage), 30), "and its database with it");
  // One that did not end would answer on this port for the nodes below
  early.kill("SIGKILL");

  report.phase("SIGTERM while the node is waiting for its storage");
  {
    // Its database is held, as by a node that runs in this folder already
    const file = path.join(dir, ".PID");
    const config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    const holder = spawn(process.execPath, [path.join(root, "packages/storage/lib/selfhost.js"), config.db.selfhost.dir || "./.ds", String(PORT + 60)], {
      cwd: dir,
      stdio: "ignore",
      env: { ...process.env, ACTIVE_STORAGE_DATABASES: config.db.database },
    });
    await sleep(2000);
    const found = { activeledger: 0, activestorage: holder.pid, activerestore: 0 };
    fs.writeFileSync(file, JSON.stringify(found));
    const waiting = spawn(process.execPath, [ledger], { cwd: dir, stdio: "ignore" });
    await settle(() => pids().activeledger === waiting.pid && pids().activestorage !== holder.pid);
    await sleep(1000);
    const storage = pids().activestorage;
    waiting.kill("SIGTERM");
    check(await settle(() => !alive(waiting.pid) && !alive(storage), 50), "the node and the storage it launched end");
    check(JSON.stringify(pids()) === JSON.stringify(found), ".PID holds what it held before");
    check(holder.exitCode === null && holder.signalCode === null, "the process holding the database is left alone");
    holder.kill("SIGTERM");
    await settle(() => !alive(holder.pid), 50);
    fs.writeFileSync(file, JSON.stringify({ activeledger: 0, activestorage: 0, activerestore: 0 }));
  }

  report.phase("Starting the node");
  const node = spawn(process.execPath, [ledger], { cwd: dir, stdio: "ignore" });
  const ready = await settle(() => {
    const s = run(["status", "--json"], 20000);
    return /"ready":\s*true/.test(s.stdout);
  }, 150);
  check(ready, "the node is ready");
  await sleep(8000); // listening, so the real handlers are in place
  const before = pids();
  report.info(`pids: ledger ${before.activeledger}, storage ${before.activestorage}, restore ${before.activerestore}`);

  try {
    report.phase("--assert");
    const started = Date.now();
    const assert = run(["--assert"], 60000);
    // One node has no neighbours to assert with, so it may say it cannot; what
    // matters is that it ends instead of hanging
    check(assert.status !== null, `ends instead of hanging (exit ${assert.status}, took ${Date.now() - started}ms)`);
    check(pids().activeledger === before.activeledger, "the running node's pid in .PID is unchanged");
    const status = run(["status", "--json"]);
    check(/"ready":\s*true/.test(status.stdout), "status still finds the node");

    report.phase("activerestore --full that cannot do its work");
    const full = spawnSync(process.execPath, [restore, "--full"], { cwd: dir, encoding: "utf8", timeout: 60000 });
    check(full.status === 1, `ends with 1 instead of staying up (exit ${full.status}, signal ${full.signal})`);

    report.phase("Ctrl+C");
    const kids = pids();
    // The node's workers are its children
    const workers = spawnSync("pgrep", ["-P", String(kids.activeledger)], { encoding: "utf8" }).stdout
      .split("\n").map(Number).filter((n) => n && n !== kids.activestorage && n !== kids.activerestore);
    report.info(`${workers.length} worker process(es) before`);
    process.kill(kids.activeledger, "SIGINT");
    const gone = await settle(() => !alive(kids.activeledger), 60);
    check(gone, "the node ends");
    check(await settle(() => !alive(kids.activestorage), 30), "and the database with it");
    check(await settle(() => !alive(kids.activerestore), 30), "and the restore engine with it");
    check(workers.length > 0 && (await settle(() => workers.every((w) => !alive(w)), 30)), "and its workers with it");
    const stop = run(["stop"]);
    check(!/ESRCH/.test(stop.stdout + stop.stderr), "a stop afterwards does not report an error");

    /** Starts the node in this folder and waits for it to be ready */
    const startReady = async () => {
      const child = spawn(process.execPath, [ledger], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      const said = { text: "", code: undefined as number | string | null | undefined };
      child.stdout.on("data", (d) => (said.text += d));
      child.stderr.on("data", (d) => (said.text += d));
      child.on("exit", (code, signal) => (said.code = code ?? signal));
      const up = await settle(() => /"ready":\s*true/.test(run(["status", "--json"], 20000).stdout), 150);
      check(up, "the node is ready");
      return { child, said };
    };

    report.phase("SIGTERM to a running node (docker stop, systemd)");
    {
      const { child, said } = await startReady();
      const kids = pids();
      child.kill("SIGTERM");
      check(await settle(() => said.code !== undefined, 60), "the node ends");
      check(said.code === 0, `with exit code 0 (${said.code})`);
      check(/Shut Down Initiated/.test(said.text) && /Stopping HTTP Server/.test(said.text), "after shutting down as on Ctrl+C");
      check(await settle(() => !alive(kids.activestorage), 30), "and the database with it");
      check(await settle(() => !alive(kids.activerestore), 30), "and the restore engine with it");
    }

    report.phase("restart while the node is running");
    {
      const { said } = await startReady();
      const old = pids();
      const again = spawn(process.execPath, [ledger, "restart"], { cwd: dir, stdio: "ignore" });
      check(await settle(() => said.code !== undefined, 60), "the running node ends");
      check(
        await settle(() => pids().activeledger === again.pid && /"ready":\s*true/.test(run(["status", "--json"], 20000).stdout), 150),
        "and the new one is ready"
      );
      check(![old.activestorage, old.activerestore].some(alive), "nothing of the old one is left");
      const now = pids();
      again.kill("SIGINT");
      await settle(() => !alive(now.activeledger), 60);
      await settle(() => !alive(now.activestorage), 30);
    }

    report.phase("activerestore --full with the node's database not running");
    // A node that was set up but never started has no database running
    const idle = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-lifecycle-idle-"));
    spawnSync(process.execPath, [ledger, "--setup-only", "--port", String(PORT + 40)], { cwd: idle, encoding: "utf8", timeout: 60000 });
    const noDb = spawnSync(process.execPath, [restore, "--full"], { cwd: idle, encoding: "utf8", timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
    fs.rmSync(idle, { recursive: true, force: true });
    check(noDb.status === 1, `ends with 1 (exit ${noDb.status})`);
    check(/database cannot be reached/.test(noDb.stdout + noDb.stderr), "and says the database cannot be reached");

    report.phase("restart");
    let out = "";
    const restarted = spawn(process.execPath, [ledger, "restart"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    restarted.stdout.on("data", (d) => (out += d));
    restarted.stderr.on("data", (d) => (out += d));
    await settle(() => /Boot Process Started/.test(out), 100);
    check(/Boot Process Started @ Version v?\d+\.\d+\.\d+/.test(out), "reports its version, not undefined");
    const upPids = pids();
    restarted.kill("SIGINT");
    await settle(() => !alive(upPids.activeledger), 60);
    await settle(() => !alive(upPids.activestorage), 30);
  } finally {
    node.kill("SIGKILL");
    const left = (() => {
      try {
        return pids();
      } catch {
        return {};
      }
    })();
    for (const pid of [left.activeledger, left.activestorage, left.activerestore]) {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return passed;
}

main()
  .then((ok) => {
    console.log(ok ? "\nLIFECYCLE CHECK PASSED\n" : "\nLIFECYCLE CHECK FAILED\n");
    process.exit(ok ? 0 : 1);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
