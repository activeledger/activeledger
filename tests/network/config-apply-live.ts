/**
 * Live test of a first setup from addresses alone, on real nodes: three
 * folders set up with `activeledger config apply` from the files the install
 * wizard makes, the nodes refusing to start while a key is missing, then
 * pairing and committing a transaction once every key is in. Nothing here
 * edits a config.json by hand. Not a Mocha suite - run with
 * `npx tsx tests/network/config-apply-live.ts`.
 */
import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { onboard } from "./actions";
import { NetworkHarness } from "./harness";
import { requestJson, storageGet } from "./http";
import { Report } from "./report";

const LEDGER = path.join(__dirname, "../../packages/activeledger/lib/index.js");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Wizard = require(path.join(__dirname, "../../docs/guide/dashboard/wizard/wizard.js"));
const NAMES = ["leeds", "york", "hull"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const until = async (what: () => Promise<boolean>, ms = 60000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
    if (await what().catch(() => false)) return true;
  }
  return false;
};

/** Node ports nothing listens on, each with the one below (storage) and above (peer stream) free as well */
const freePorts = async (count: number): Promise<number[]> => {
  const free = (port: number) =>
    new Promise<boolean>((done) => {
      const s = net.createServer().once("error", () => done(false));
      s.listen(port, () => s.close(() => done(true)));
    });
  const found: number[] = [];
  // Below the range the system gives to outgoing connections
  for (let port = 8210 + 10 * Math.floor(Math.random() * 2000); found.length < count && port < 32000; port += 10) {
    if ((await free(port - 1)) && (await free(port)) && (await free(port + 1))) found.push(port);
  }
  if (found.length < count) throw new Error("no free ports");
  return found;
};

async function main(): Promise<boolean> {
  const PORTS = await freePorts(3);
  const report = new Report();
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = passed && ok;
    return ok;
  };
  // Used for its folder and its stop, not for its own setup and merge
  const harness = new NetworkHarness({ nodeCount: 3 });
  const dirs = PORTS.map((_, i) => path.join(harness.root, `node-${i}`));
  const cli = (i: number, ...args: string[]) => {
    const r = spawnSync(process.execPath, [LEDGER, ...args], { cwd: dirs[i], encoding: "utf8", timeout: 30000 });
    return { code: r.status, text: `${r.stdout}${r.stderr}` };
  };
  const read = (i: number, file: string) => JSON.parse(fs.readFileSync(path.join(dirs[i], file), "utf8"));

  try {
    report.phase("Three nodes set up from their addresses, with the wizard's files");
    Wizard.RELEASE.setup = true;
    const setups: string[] = [];
    for (const [i, dir] of dirs.entries()) {
      fs.mkdirSync(dir, { recursive: true });
      const built = Wizard.buildConfig(
        {
          ...Wizard.defaults("UTC"),
          name: NAMES[i],
          hostnames: "node.lan",
          nodeAddress: "127.0.0.1",
          nodePort: String(PORTS[i]),
          // Each node has its own names for the others: names must not reach the config
          otherNodes: PORTS.flatMap((p, j) => (j === i ? [] : [`127.0.0.1:${p} ${NAMES[j]} from ${i}`])).join("\n"),
          purpose: "production",
          chainId: "77",
          consensus: "60",
        },
        { now: Date.now(), claimHash: "a".repeat(64) }
      );
      if (built.errors) throw new Error(JSON.stringify(built.errors));
      fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify(built.config.setup), { mode: 0o600 });
      const first = cli(i, "--setup-only");
      const applied = cli(i, "config", "apply", "--setup", "setup.json", "--yes");
      check(first.code === 0 && applied.code === 0 && read(i, "config.json").chain.id === 77, `node ${i}: setup applied, chain 77`);
      if (applied.code) report.info(applied.text);
      setups.push(applied.text);
    }

    report.phase("A node waiting for keys does not start");
    const refused = cli(0);
    check(refused.code === 1 && refused.text.includes(`public key is missing for york from 0 (127.0.0.1:${PORTS[1]}), hull from 0`), "node 0 exits 1 and names both nodes");
    // What the setup printed for the other nodes' owners
    const entries = setups.map((text) => JSON.parse(text.split("\n").find((l) => l.startsWith('{"op":"neighbour.key"'))!));
    const addKeys = (i: number, from: number[]) => {
      const ops = from.map((j) => entries[j]);
      fs.writeFileSync(path.join(dirs[i], "keys.json"), JSON.stringify({ v: 1, kind: "activeledger.config-change", ops }), { mode: 0o600 });
      return cli(i, "config", "apply", "--local", "keys.json", "--yes");
    };
    check(addKeys(0, [1]).code === 0, "node 0: york's entry added");
    const half = cli(0);
    check(half.code === 1 && /missing for hull from 0/.test(half.text) && !/york/.test(half.text), "node 0 still exits 1, for the one key left");
    check(!fs.existsSync(path.join(dirs[0], ".ds")) && !fs.existsSync(path.join(dirs[0], ".chain")), "node 0 made no ledger and recorded no chain");

    report.phase("With every key in, they start, pair and commit");
    for (const [i, from] of [[0, [2]], [1, [2, 0]], [2, [1, 0]]] as [number, number[]][]) {
      const r = addKeys(i, from);
      if (!check(r.code === 0, `node ${i}: the last keys added`)) report.info(r.text);
    }
    const sorted = dirs.map((_, i) => read(i, "config.json").neighbourhood.map((n: any) => JSON.stringify(n)).sort().join());
    check(sorted.every((s) => s === sorted[0]), "every node holds the same list, whatever order and names it was given");
    harness.nodes = dirs.map((dataDir, index) => {
      const logPath = path.join(dataDir, "node.log");
      const log = fs.openSync(logPath, "a");
      const port = PORTS[index];
      return {
        index, port, storagePort: port - 1, dataDir, logPath, baseUrl: `http://127.0.0.1:${port}`, storageUrl: `http://127.0.0.1:${port - 1}`,
        child: spawn(process.execPath, [LEDGER], { cwd: dataDir, stdio: ["ignore", log, log] }),
      } as any;
    });
    const paired = await until(async () => {
      for (const n of harness.nodes) {
        const s: any = await requestJson(`${n.baseUrl}/a/status`, "GET");
        const all: any[] = Object.values(s.neighbourhood.neighbours);
        if (s.status !== 4 || all.length !== 3 || !all.every((x) => x.isHome)) return false;
      }
      return true;
    });
    check(paired, "each node has all three home");
    const identity = await onboard(harness.nodes[0].baseUrl);
    for (const n of harness.nodes) {
      check(await until(async () => !!((await storageGet(n.storageUrl, identity.streamId)) as any)._id, 15000), `node ${n.index} holds the committed stream`);
    }

    report.phase("A later change, and going back");
    fs.writeFileSync(path.join(dirs[2], "add.json"), JSON.stringify({ v: 1, kind: "activeledger.config-change", ops: [{ op: "neighbour.add", host: "127.0.0.1", port: PORTS[2] + 10, name: "later" }] }), { mode: 0o600 });
    const add = cli(2, "config", "apply", "--local", "add.json", "--yes");
    check(add.code === 0 && /Restart needed/.test(add.text), "a node added without its key on a running node: written, restart needed");
    await harness.killNode(2);
    await harness.restartNode(2);
    check(/Not in use until their public keys are added: later/.test(fs.readFileSync(harness.nodes[2].logPath, "utf8")), "the running network's node restarts, and says who is waiting");
    const back = cli(2, "config", "rollback", "--yes");
    check(back.code === 0 && read(2, "owner/neighbours.json").pending.length === 0, "rollback takes it out again");
  } catch (e: any) {
    check(false, e?.stack ?? String(e));
  } finally {
    await harness.stop();
    if (passed) harness.cleanup();
    else report.info(`kept: ${harness.root}`);
  }
  return passed;
}

main().then((ok) => {
  console.log(ok ? "\nPASS" : "\nFAIL");
  process.exit(ok ? 0 : 1);
});
