/**
 * Live test of the config view the node writes for its dashboard, on four
 * real nodes: the same matching code on each; one changed setting changes
 * the code of its group on that node only, and back again; and the same
 * code still once the settings are kept on the ledger, after a restart and
 * after `activeledger reload`. Not a Mocha suite - run with
 * `npm run test:network:config-view`.
 */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { NetworkHarness, NetworkNode } from "./harness";
import { requestJson } from "./http";
import { Report } from "./report";

const LEDGER = path.join(__dirname, "../../packages/activeledger/lib/index.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<boolean> {
  const report = new Report();
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = passed && ok;
    return ok;
  };
  const harness = new NetworkHarness({
    nodeCount: 4,
    basePort: 5860,
    readyTimeoutMs: 60000,
    // remote: so `activeledger reload` is allowed
    config: { remote: true, dashboard: { enabled: true }, security: { namespace: { myorg: { external: ["crypto", "typescript", "not-installed"], allowHttp: ["rates.internal:8080"] } } } },
  });
  const cli = (n: NetworkNode, ...args: string[]) => spawnSync(process.execPath, [LEDGER, ...args], { cwd: n.dataDir, encoding: "utf8", timeout: 40000 });
  const json = (n: NetworkNode, file: string) => JSON.parse(fs.readFileSync(path.join(n.dataDir, file), "utf8"));
  const written = (n: NetworkNode) => json(n, "owner/config.public.json");
  const until = async (what: string, ok: () => Promise<boolean> | boolean, ms = 60000): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
      try {
        if (await ok()) return check(true, what);
      } catch {
        // Not yet
      }
    }
    return check(false, `${what} (not within ${ms / 1000} s)`);
  };
  /** Reloads one node and waits for the file the reload writes last */
  const reload = async (n: NetworkNode) => {
    const before = written(n).writtenAt;
    cli(n, "reload");
    await until(`node ${n.index} wrote its config again`, () => written(n).writtenAt > before && written(n).view !== null, 20000);
    // A ledger network writes a second time, once its settings were read again
    await sleep(1500);
  };

  try {
    report.phase("Four nodes, one code");
    const nodes = await harness.start();
    const codes = () => nodes.map((n) => written(n).view?.code);
    const same = () => codes().every((c) => /^[0-9a-f]{64}$/.test(c) && c === codes()[0]);
    await until("every node wrote its view", () => nodes.every((n) => !!written(n).view), 20000);
    const first = codes()[0];
    check(same(), `the same code on four nodes: ${codes().map((c) => String(c).slice(0, 8)).join(", ")}`);
    const view = written(nodes[0]).view;
    check(view.rows.filter((r: any) => r.group === "nodes").length === 4, "four nodes in the list, this one included");
    const packages = Object.fromEntries(view.rows.filter((r: any) => r.group === "packages").map((r: any) => [r.id, `${r.value} ${r.found}`.trim()]));
    check(packages["myorg crypto"] === "built in nodejs" && /^\d+\.\d+\.\d+ engine$/.test(packages["myorg typescript"]) && packages["myorg not-installed"] === "not installed", `packages as a contract finds them: ${JSON.stringify(packages)}`);
    check(/^\d+\.\d+\.\d+/.test(view.engine ?? ""), `engine ${view.engine}`);
    check(!/127\.0\.0\.1|rates\.internal/.test(JSON.stringify(view)) && json(nodes[0], "owner/config.addresses.json").nodes.length === 4, "no address in the view, and the four in the file for the config role");

    report.phase("One setting changed on one node");
    const file = path.join(nodes[1].dataDir, "config.json");
    const original = fs.readFileSync(file, "utf8");
    const changed = JSON.parse(original);
    changed.security.contractEgress = { verifyTls: true };
    fs.writeFileSync(file, JSON.stringify(changed, null, 2));
    await reload(nodes[1]);
    const [a, b] = [written(nodes[0]).view, written(nodes[1]).view];
    const differ = Object.keys(a.groups).filter((g) => a.groups[g] !== b.groups[g]);
    check(a.code !== b.code && differ.join() === "security", `only that node's Security code differs (${differ.join()})`);
    fs.writeFileSync(file, original);
    await reload(nodes[1]);
    check(codes()[1] === first, "the setting put back gives the first code again");

    report.phase("The settings on the ledger");
    cli(nodes[0], "--assert");
    await until("every node moved its settings to the ledger", () => nodes.every((n) => !!json(n, "config.json").network), 30000);
    for (let i = 0; i < nodes.length; i++) await harness.killNode(i);
    for (const n of nodes) fs.rmSync(path.join(n.dataDir, "owner/config.public.json"));
    await Promise.all(nodes.map((_, i) => harness.restartNode(i)));
    await until("every node is settled", async () => (await Promise.all(nodes.map((n) => requestJson(`${n.baseUrl}/a/status`, "GET")))).every((s: any) => s?.status === 4));
    const config = json(nodes[0], "config.json");
    check(!config.security && !config.neighbourhood, "config.json no longer has the settings");
    check(same() && codes()[0] === first, `the code is the one from before: ${codes().map((c) => String(c).slice(0, 8)).join(", ")}`);
    await reload(nodes[2]);
    check(same() && codes()[2] === first, "and still after a reload");
  } catch (e: any) {
    check(false, e?.stack ?? String(e));
  } finally {
    await harness.stop();
    harness.cleanupIfPassed();
  }
  return passed;
}

main().then((ok) => process.exit(ok ? 0 : 1));
