/**
 * Live check of a rolling upgrade, as an operator does one, on a real 4-node
 * network:
 *
 *  1. build the previous release (the latest release tag below this commit)
 *     in a temporary git worktree
 *  2. start four nodes on that release, at its default build, and commit
 *     transfers with a wallet contract
 *  3. move the nodes to this checkout one at a time: stop it, start this code
 *     on the same folder and identity, wait for it to rejoin, commit a transfer
 *     through it and check every node holds the same documents
 *  4. raise `build` to this release's default on every node, one restart at a
 *     time, then commit transfers through every node again
 *
 * Needs git, npm and network access for `npm ci` in the worktree; takes a few
 * minutes, most of it the build. AL_PREVIOUS_REF picks another release to
 * start from; AL_PREVIOUS_DIR uses an existing built checkout instead of
 * building one (left in place).
 *
 *   npm run test:network:rolling-upgrade
 */

import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { NetworkHarness, NetworkNode } from "./harness";
import { requestJson, storageGet, submit } from "./http";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(__dirname, "../..");
const LEDGER = path.join(ROOT, "packages/activeledger/lib/index.js");
const NAMESPACE = "wallets";
const AT = "2026-12-19T10:00:00.000Z";

const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const why = (r: any) => JSON.stringify(r?.$summary?.errors ?? r?.$summary ?? r).slice(0, 200);

/** The newest release tag that is an ancestor of HEAD and not HEAD itself */
function previousRelease(): string {
  if (process.env.AL_PREVIOUS_REF) return process.env.AL_PREVIOUS_REF;
  const head = git("rev-parse", "HEAD");
  for (const tag of git("tag", "--list", "v*", "--sort=-v:refname").split("\n").filter(Boolean)) {
    if (git("rev-list", "-n", "1", tag) === head) continue;
    if (spawnSync("git", ["merge-base", "--is-ancestor", tag, "HEAD"], { cwd: ROOT }).status === 0) return tag;
  }
  throw new Error("No release tag below HEAD");
}

/** Runs a command, failing with its output's tail */
function run(command: string, args: string[], cwd: string): void {
  console.log(`     $ ${command} ${args.join(" ")}`);
  const r = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${r.status}):\n${`${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-30).join("\n")}`);
  }
}

/**
 * Builds a release in a detached worktree. The build script's steps are run
 * one by one so a final global `npm run link`, which older releases had, is
 * left out.
 */
function buildRelease(ref: string, dir: string): void {
  run("git", ["worktree", "add", "--detach", dir, ref], ROOT);
  run("npm", ["ci", "--no-audit", "--no-fund"], dir);
  const script: string = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts.build;
  for (const step of script.split("&&").map((s) => s.trim()).filter((s) => s && !/\blink\b/.test(s))) {
    run("sh", ["-c", step], dir);
  }
}

/** The build a node set up by this checkout starts at */
function defaultBuild(): number {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-build-level-"));
  try {
    execFileSync(process.execPath, [LEDGER, "--setup-only", "--port", "6999", "--data-dir", ".ds"], { cwd: dir, stdio: "ignore" });
    return JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).build;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const readConfig = (node: NetworkNode) => JSON.parse(fs.readFileSync(path.join(node.dataDir, "config.json"), "utf8"));

async function main(): Promise<number> {
  const ref = previousRelease();
  const currentBuild = defaultBuild();
  const given = process.env.AL_PREVIOUS_DIR;
  const work = given ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-previous-"));
  const previousDir = given || path.join(work!, "tree");
  console.log(`previous release ${ref}; this checkout ${git("describe", "--tags", "--always")} starts new nodes at build ${currentBuild}`);

  let harness: NetworkHarness | undefined;
  const teardown = async () => {
    if (harness) {
      await harness.stop().catch(() => undefined);
      harness.cleanup();
      harness = undefined;
    }
    if (work) {
      spawnSync("git", ["worktree", "remove", "--force", previousDir], { cwd: ROOT });
      spawnSync("git", ["worktree", "prune"], { cwd: ROOT });
      fs.rmSync(work, { recursive: true, force: true });
    }
  };
  const onSignal = () => teardown().then(() => process.exit(130));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (!given) {
      console.log(`== building ${ref}`);
      const started = Date.now();
      buildRelease(ref, previousDir);
      console.log(`     built in ${Math.round((Date.now() - started) / 1000)}s`);
    }

    console.log(`== four nodes on ${ref}`);
    harness = new NetworkHarness({ nodeCount: 4, basePort: 6210, readyTimeoutMs: 90000, discoveryTimeoutMs: 20000, codeDir: previousDir });
    const nodes = await harness.start();
    const live = () => harness!.nodes;
    const previousBuild = readConfig(nodes[0]).build;
    console.log(`     the previous release started its nodes at build ${previousBuild}`);
    check(previousBuild <= currentBuild, `the previous default build ${previousBuild} is not above this one's ${currentBuild}`);

    const admin = await onboard(nodes[0].baseUrl);
    await registerNamespace(nodes[0].baseUrl, admin, NAMESPACE);
    await sleep(1000);
    const contractId = await deployContract(nodes[0].baseUrl, admin, NAMESPACE, "wallet", path.join(__dirname, "contracts/wallet-contract.ts"));
    await sleep(1500);
    const users: Identity[] = [await onboard(nodes[1].baseUrl), await onboard(nodes[2].baseUrl)];
    const balances = [1000n, 1000n];
    let transfers = 0;
    // The wallet contract writes its data document; transactions declare it
    // ($tx.$data) once every node runs this checkout, before build is raised
    // A previous release at or above 51300 already refuses an undeclared write
    // (from 5.13.0), so transactions declare it from the start
    let declare = previousBuild >= 51300;

    const send = (node: NetworkNode, signer: Identity, input: string, output: string, payload: Record<string, unknown>) => {
      const $tx = { $namespace: NAMESPACE, $contract: contractId, ...(declare ? { $data: true } : {}), $i: { [input]: {} }, $o: { [output]: payload } };
      return submit(node.baseUrl, { $tx, $sigs: { [input]: signer.keyPair.sign($tx) } });
    };
    /** Waits until every node holds the same document, as expected; says which differ if not */
    const agreed = async (id: string, what: string, until: (doc: any) => boolean): Promise<boolean> => {
      let copies: string[] = [];
      for (let attempt = 0; attempt < 80; attempt++) {
        copies = await Promise.all(live().map((n) => storageGet(n.storageUrl, id).then((d) => JSON.stringify(d), (e) => `error ${e}`)));
        if (copies.every((c) => c === copies[0]) && !copies[0].startsWith("error") && until(JSON.parse(copies[0]))) return check(true, `${what}: every node holds the same document`);
        await sleep(250);
      }
      check(false, `${what}: every node holds the same document, as expected`);
      copies.forEach((c, i) => console.log(`     node ${i}: ${c.slice(0, 300)}`));
      return false;
    };
    /**
     * Waits until every node is Stable with every neighbour home, and each
     * node in `builds` reports that build itself (/a/hybrid/status, to a
     * caller on its machine); says what it saw if not. Replaces a fixed
     * pause after a restart.
     */
    const ringAgrees = async (what: string, builds: Map<number, number>): Promise<boolean> => {
      let seen = "";
      for (let attempt = 0; attempt < 120; attempt++) {
        const statuses = await Promise.all(live().map((n) => requestJson(`${n.baseUrl}/a/status`, "GET", undefined, 2000).catch(() => null)));
        const refs = statuses.map((st: any) => st?.reference);
        const problems: string[] = [];
        statuses.forEach((st: any, i) => {
          if (st?.status !== 4) return problems.push(`node ${i} status ${st?.status}`);
          for (const [j, ref] of refs.entries()) {
            if (j === i || !ref) continue;
            const n = st.neighbourhood?.neighbours?.[ref];
            if (!n?.isHome) problems.push(`node ${i} has node ${j} ${n?.state ?? "missing"}`);
          }
        });
        for (const [j, build] of builds) {
          const own: any = await requestJson(`${live()[j].baseUrl}/a/hybrid/status`, "GET", undefined, 2000).catch(() => null);
          if (own?.build !== build) problems.push(`node ${j} reports build ${own?.build}`);
        }
        if (!problems.length) return check(true, `${what}: every node has every other home${builds.size ? `, at the expected build` : ""}`);
        seen = problems.join("; ");
        await sleep(250);
      }
      return check(false, `${what}: every node has every other home, at the expected build (${seen})`);
    };

    let seq = 0;
    const transfer = async (via: number, what: string) => {
      const from = seq % 2;
      const to = 1 - from;
      const amount = BigInt(5 + (seq++ % 7));
      const r = await send(live()[via], users[from], users[from].streamId, users[to].streamId, { op: "transfer", amount: String(amount), at: AT, seq });
      if (check(committed(r), `${what}: a transfer through node ${via} commits (${why(r)})`)) {
        balances[from] -= amount;
        balances[to] += amount;
        transfers++;
      }
      for (let u = 0; u < users.length; u++) await agreed(users[u].streamId, `${what}: wallet ${u}`, (d) => d?.balance === balances[u].toString());
      await agreed(`${contractId}:data`, `${what}: the contract data stream`, (d) => d?.data?.transfers === transfers);
    };

    for (let u = 0; u < users.length; u++) {
      const r = await send(nodes[u], users[u], users[u].streamId, users[u].streamId, { op: "open", at: AT });
      check(committed(r), `wallet ${u} opens on ${ref} (${why(r)})`);
    }
    await transfer(3, `on ${ref}`);

    console.log("== each node moved to this checkout, one at a time");
    for (let i = 0; i < 4; i++) {
      const started = Date.now();
      await harness.killNode(i);
      try {
        await harness.restartNode(i, null);
      } catch (e) {
        check(false, `node ${i} restarts on this checkout: ${(e as Error).message}`);
        const log = fs.readFileSync(live()[i].logPath, "utf8").split("\n").slice(-20).join("\n     ");
        console.log(`     last lines of its log:\n     ${log}`);
        throw e;
      }
      check(readConfig(live()[i]).build === previousBuild, `node ${i} rejoined on this checkout in ${Math.round((Date.now() - started) / 1000)}s, still at build ${previousBuild}`);
      // Let the others see it back before it leads a transaction
      await ringAgrees(`node ${i} upgraded`, new Map());
      await transfer(i, `${i + 1} of 4 nodes upgraded`);
      if (i === 0) {
        // $data declared while three nodes still run the previous release,
        // which takes $tx keys it does not know as they are
        declare = true;
        await transfer(0, `declared, 3 nodes on ${ref}`);
        await transfer(3, `declared, entering at a node on ${ref}`);
        declare = previousBuild >= 51300;
      }
    }

    console.log("== transactions declare their contract data write ($tx.$data)");
    declare = true;
    await transfer(0, "declared, every node upgraded");

    console.log(`== build raised to ${currentBuild} on every node, one restart at a time`);
    const raised = new Map<number, number>();
    for (let i = 0; i < 4; i++) {
      const file = path.join(live()[i].dataDir, "config.json");
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      config.build = currentBuild;
      fs.writeFileSync(file, JSON.stringify(config, null, 2));
      await harness.killNode(i);
      await harness.restartNode(i);
      check(true, `node ${i} restarted at build ${currentBuild}`);
      raised.set(i, currentBuild);
      await ringAgrees(`node ${i} raised`, raised);
    }
    for (let i = 0; i < 4; i++) await transfer(i, `at build ${currentBuild}`);

    const loud = live().map((n) => fs.readFileSync(n.logPath, "utf8").split("\n").filter((l) => /\b(ERROR|FATAL)\b/.test(l)));
    loud.forEach((lines, i) => lines.length && console.log(`     node ${i} logged ${lines.length} error lines, first: ${lines[0].slice(0, 200)}`));
  } catch (e) {
    check(false, `aborted: ${(e as Error).message}`);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await teardown();
  }
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
