/**
 * Live test of a config change proposed and approved in the dashboard and
 * applied on the host, on real nodes: three nodes set up as in
 * config-apply-live.ts, the real `activeagent start` next to the first, two
 * owners with software passkeys, and a fourth node added to the network from
 * the dashboard. Also a change cancelled after the host saw it. Nothing here
 * edits a node's config.json by hand. Takes about two and a half minutes, most
 * of it the two real 60 second windows. Not a Mocha suite - run with
 * `npx tsx tests/network/config-proposal-live.ts`.
 *
 * One user runs everything, so what needs root or a second user is stood in for:
 * - agent.json and config-policy.json are in a temporary folder that is made
 *   read only, not in /etc/activeledger. The agent is started with its own
 *   --skip-*-check flags, and `owners` names a read-only folder.
 * - `activeledger config` for a dashboard change is the built command with its
 *   test seams (`policyFile`, `access`, `interactive`): files in that folder
 *   are said to be root's, the shared folder the agent user's, /tmp above them
 *   not writable, and the question is answered through a pipe. The clock is not
 *   changed. The real command line is run as well, up to its refusal without a
 *   policy in /etc.
 * --setup, --local and every activeagent command are run as they are.
 */
import { ChildProcess, spawn, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { SoftAuthenticator } from "../helpers/soft-authenticator";
import { onboard } from "./actions";
import { NetworkHarness } from "./harness";
import { requestJson, storageGet } from "./http";
import { Report } from "./report";

const LEDGER = path.join(__dirname, "../../packages/activeledger/lib/index.js");
const AGENT = path.join(__dirname, "../../packages/agent/lib/index.js");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Wizard = require(path.join(__dirname, "../../docs/guide/dashboard/wizard/wizard.js"));
const NAMES = ["leeds", "york", "hull", "ripon"];
const NEW = 3;
/** Stands in for the user al-agent */
const AGENT_UID = 4242;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const until = async (what: () => Promise<boolean>, ms = 60000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
    if (await what().catch(() => false)) return true;
  }
  return false;
};

/** Ports nothing listens on, each with the one below (storage) and above (peer stream) free as well */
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

/** In a process of its own, in the node's folder: `activeledger config <args>` on a host where root owns `host` and the agent has its own user */
const hostCommand = async (host: string, args: string[]): Promise<number> => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { configCommand, defaultDeps } = require(path.join(path.dirname(LEDGER), "cli/config.js"));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PROCESS_FILE_ACCESS: real } = require(path.join(path.dirname(AGENT), "hostcheck.js"));
  const share = path.join(host, "agent-share");
  const inside = (folder: string, f: string) => f === folder || f.startsWith(folder + path.sep);
  // Modes stay the real ones: only who owns a file, and that this user cannot write the agent's
  const owned = (f: string, st: any) => st && { ...st, uid: inside(share, f) ? AGENT_UID : inside(host, f) ? 0 : st.uid };
  const access = {
    ...real,
    // The folder all this is in (/tmp) is one any user can write; /etc and /var/lib are not
    canWrite: (f: string) => !inside(share, f) && !inside(f, host) && real.canWrite(f),
    stat: (f: string) => owned(f, real.stat(f)),
    lstat: (f: string) => owned(f, real.lstat(f)),
    uidOf: (user: string) => (user === "al-agent" ? AGENT_UID : real.uidOf(user)),
  };
  return configCommand(args, {}, { ...defaultDeps(), interactive: true, policyFile: path.join(host, "etc/config-policy.json"), access });
};

async function main(): Promise<boolean> {
  const all = await freePorts(5);
  const PORTS = all.slice(0, 4);
  const agentPort = all[4];
  const report = new Report();
  let passed = true;
  const check = (ok: boolean, message: string) => {
    ok ? report.ok(message) : report.fail(message);
    passed = passed && ok;
    return ok;
  };
  // Used for its folder, its stop and its restart, not for its own setup and merge
  const harness = new NetworkHarness({ nodeCount: 4, readyTimeoutMs: 60000 });
  const dirs = PORTS.map((_, i) => path.join(harness.root, `node-${i}`));
  const host = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "config-proposal-host-")));
  const etc = path.join(host, "etc");
  const share = path.join(host, "agent-share");
  const agentConfig = path.join(etc, "agent.json");
  const policyFile = path.join(etc, "config-policy.json");
  let agent: ChildProcess | undefined;

  const run = (cwd: string, argv: string[], input?: string) => {
    const r = spawnSync(process.execPath, argv, { cwd, encoding: "utf8", timeout: 30000, input });
    return { code: r.status, out: r.stdout, text: `${r.stdout}${r.stderr}` };
  };
  /** The command line as it is */
  const cli = (i: number, ...args: string[]) => run(dirs[i], [LEDGER, ...args]);
  /** `activeledger config ...` for a dashboard change on node 0: see hostCommand */
  const onHost = (args: string[], answer = "") => run(dirs[0], [...process.execArgv, __filename, "--host-command", host, ...args], answer);
  const activeagent = (...args: string[]) => run(host, [AGENT, ...args]);
  /** Edits a file only root could write */
  const asRoot = (file: string, value: any) => {
    const folder = path.dirname(file);
    fs.chmodSync(folder, 0o755);
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o444 });
    fs.chmodSync(folder, 0o555);
  };
  const text = (i: number, file: string) => fs.readFileSync(path.join(dirs[i], file), "utf8");
  const localChange = (i: number, ops: any[]) => {
    fs.writeFileSync(path.join(dirs[i], "change.json"), JSON.stringify({ v: 1, kind: "activeledger.config-change", ops }), { mode: 0o600 });
    return cli(i, "config", "apply", "--local", "change.json", "--yes");
  };
  const startNode = (index: number): any => {
    const logPath = path.join(dirs[index], "node.log");
    const log = fs.openSync(logPath, "a");
    const port = PORTS[index];
    return {
      index, port, storagePort: port - 1, dataDir: dirs[index], logPath, baseUrl: `http://127.0.0.1:${port}`, storageUrl: `http://127.0.0.1:${port - 1}`,
      child: spawn(process.execPath, [LEDGER], { cwd: dirs[index], stdio: ["ignore", log, log] }),
    };
  };
  const paired = (count: number) =>
    until(async () => {
      for (const n of harness.nodes) {
        const s: any = await requestJson(`${n.baseUrl}/a/status`, "GET");
        const known: any[] = Object.values(s.neighbourhood.neighbours);
        if (s.status !== 4 || known.length !== count || known.filter((x) => x.isHome).length !== harness.nodes.length) return false;
      }
      return true;
    });
  const commits = async (from: number, what: string) => {
    const { streamId } = await onboard(harness.nodes[from].baseUrl);
    for (const n of harness.nodes) {
      check(await until(async () => !!((await storageGet(n.storageUrl, streamId)) as any)._id, 15000), `${what}: node ${n.index} holds the stream committed through node ${from}`);
    }
    return streamId;
  };

  // The browser: one session and one passkey for each owner
  const origin = `http://localhost:${agentPort}`;
  const people: Record<string, { auth: SoftAuthenticator; cookie: string; keyHash: string }> = {};
  const call = (urlPath: string, who?: string, body?: any): Promise<{ status: number; body: any; cookie: string }> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = { host: `localhost:${agentPort}`, origin };
      if (who) headers.cookie = people[who].cookie;
      if (data !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) });
      const req = http.request({ host: "127.0.0.1", port: agentPort, path: urlPath, method: data === undefined ? "GET" : "POST", headers, agent: false }, (res) => {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode!, body: JSON.parse(t), cookie: String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0] });
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", reject);
      req.end(data);
    });
  /** As call, where anything but 200 ends the test */
  const ask = async (urlPath: string, who?: string, body?: any) => {
    const r = await call(urlPath, who, body);
    if (r.status !== 200) throw new Error(`${urlPath} answered ${r.status}: ${JSON.stringify(r.body)}`);
    return r;
  };
  const enrol = async (who: string, how: "claim" | "invite", given: any, label?: string) => {
    const auth = new SoftAuthenticator("es256", origin, "localhost");
    const begin = await ask(`/o/auth/${how}/begin`, undefined, { ...given, ...(label ? { label } : {}) });
    const done = await ask(`/o/auth/${how}/finish`, undefined, { ...given, credential: auth.create(begin.body.publicKey) });
    people[who] = { auth, cookie: done.cookie, keyHash: done.body.keyHash };
  };
  const approve = async (who: string, body: any) => {
    const begin = await ask("/o/approve/begin", who, body);
    return (await ask("/o/approve/finish", who, { credential: people[who].auth.get(begin.body.publicKey) })).body.approval;
  };
  const propose = async (who: string, ops: any[]): Promise<string> => {
    const { base } = (await ask("/o/neighbours", who)).body;
    return (await ask("/o/config/propose", who, { base, ops })).body.id;
  };
  const change = async (id: string) => (await ask("/o/neighbours", "ann")).body.changes.find((c: any) => c.id === id);

  try {
    report.phase("Four nodes set up from their addresses; three of them make the network");
    Wizard.RELEASE.setup = true;
    fs.mkdirSync(etc);
    fs.mkdirSync(share, { mode: 0o755 });
    const entries: any[] = [];
    for (const [i, dir] of dirs.entries()) {
      fs.mkdirSync(dir, { recursive: true });
      const others = PORTS.map((p, j) => ({ p, j })).filter(({ j }) => j !== i && (j !== NEW || i === NEW));
      const built = Wizard.buildConfig(
        {
          ...Wizard.defaults("UTC"),
          name: NAMES[i],
          hostnames: "node.lan",
          nodeAddress: "127.0.0.1",
          nodePort: String(PORTS[i]),
          otherNodes: others.map(({ p, j }) => `127.0.0.1:${p} ${NAMES[j]}`).join("\n"),
          purpose: "production",
          chainId: "77",
          consensus: "60",
        },
        { now: Date.now(), claimHash: "a".repeat(64) }
      );
      if (built.errors) throw new Error(JSON.stringify(built.errors));
      const setup = built.config.setup;
      for (const op of setup.ops) if (op.key === "dashboard.agentShare") op.value = share;
      fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify(setup), { mode: 0o600 });
      const first = cli(i, "--setup-only");
      const applied = cli(i, "config", "apply", "--setup", "setup.json", "--yes");
      if (!check(first.code === 0 && applied.code === 0, `node ${i}: setup applied`)) throw new Error(applied.text);
      entries.push(JSON.parse(applied.out.split("\n").find((l) => l.startsWith('{"op":"neighbour.key"'))!));
    }
    for (const i of [0, 1, 2, NEW]) {
      const r = localChange(i, entries.filter((_, j) => j !== i && j !== NEW));
      if (!check(r.code === 0, `node ${i}: the other nodes' keys added`)) report.info(r.text);
    }
    harness.nodes = [0, 1, 2].map(startNode);
    check(await paired(3), "three nodes, each with all three home");
    const early = await commits(0, "before the change");

    report.phase("The agent starts next to node 0, and two owners sign in");
    const secret = crypto.randomBytes(16).toString("hex");
    // As the installer writes them for "two owners" with HTTPS off
    const thresholds = { update: 2, rollback: 2, "build.raise": 2, "config.change": 2 };
    const policy = { v: 1, approvals: { passkeys: path.join(share, "passkeys.json"), rpId: "localhost", origins: [origin], approvers: [] as any[], thresholds, cancelSeconds: 60 } };
    const ownersFolder = path.join(etc, "owner");
    fs.mkdirSync(ownersFolder, { mode: 0o555 });
    asRoot(policyFile, policy);
    asRoot(agentConfig, {
      enabled: true,
      nodeDir: dirs[0],
      node: `http://127.0.0.1:${PORTS[0]}`,
      host: "127.0.0.1",
      port: agentPort,
      claimHash: crypto.createHash("sha256").update(secret).digest("hex"),
      rpId: "localhost",
      origins: [origin],
      approvalThresholds: thresholds,
      updaterPasskeys: path.join(share, "passkeys.json"),
      configChanges: path.join(share, "changes"),
      owners: path.join(ownersFolder, "owners.json"),
    });
    fs.chmodSync(host, 0o555);
    const agentLog = fs.openSync(path.join(harness.root, "agent.log"), "a");
    agent = spawn(process.execPath, [AGENT, "start", "--config", agentConfig, "--skip-identity-check", "--skip-config-check", "--skip-group-check"], { cwd: dirs[0], stdio: ["ignore", agentLog, agentLog] });
    if (!check(await until(async () => (await call("/o/neighbours")).status === 401, 20000), "activeagent start is up, and refuses who is not signed in")) throw new Error(fs.readFileSync(path.join(harness.root, "agent.log"), "utf8"));

    await enrol("ann", "claim", { secret }, "Ann");
    check((await call("/o/neighbours", "ann")).status === 403, "the owner who claimed the node has no config role yet");
    const invite = await approve("ann", { action: "owner.invite", target: "Raj", params: { roles: ["config", "approve"] } });
    const { inviteCode } = (await ask("/o/approve/apply", "ann", { id: invite.id })).body;
    await enrol("raj", "invite", { code: inviteCode });
    const confirmed = activeagent("owner-confirm", "Raj", "--config", agentConfig);
    if (!check(confirmed.code === 0, "activeagent owner-confirm: Raj counts as his own person")) report.info(confirmed.text);

    const roles = (await ask("/o/owners", "ann")).body.owners.find((o: any) => o.keyHash === people.ann.keyHash).roles;
    const grant = await approve("ann", { action: "owner.roles", target: "Ann", params: { keyHash: people.ann.keyHash, roles: [...roles, "config"] } });
    report.info(`owner.roles can be run from ${grant.applyAfter}`);
    await sleep(Math.max(0, Date.parse(grant.applyAfter) - Date.now()) + 500);
    await ask("/o/approve/apply", "ann", { id: grant.id });
    const seen = (await ask("/o/neighbours", "ann")).body;
    check(seen.neighbours.length === 3 && seen.quorum.needed === 2, "Ann has the config role, and sees three nodes, two votes needed");

    report.phase("Who may approve is pinned on the host");
    const unpinned = onHost(["pending"]);
    check(unpinned.code === 1 && /no approver is pinned/.test(unpinned.text), "with no approver pinned, config pending refuses");
    const held = JSON.parse(fs.readFileSync(path.join(share, "passkeys.json"), "utf8"));
    for (const who of ["ann", "raj"]) {
      const credential = people[who].auth.id.toString("base64url");
      check(JSON.stringify(held).includes(credential), `${who}'s passkey is in the copy the agent writes`);
      const pin = activeagent("approver-pin", "--passkeys", path.join(share, "passkeys.json"), "--credential", credential);
      if (!check(pin.code === 0 && !/Warning/.test(pin.text) && JSON.parse(pin.out).keyHash === people[who].keyHash, `approver-pin prints ${who}'s line, with no warning`)) throw new Error(pin.text);
      policy.approvals.approvers.push(JSON.parse(pin.out));
    }
    asRoot(policyFile, policy);
    const none = onHost(["pending"]);
    check(none.code === 0 && /No approved change is waiting/.test(none.text), "config pending: nothing is waiting");

    report.phase("Two changes proposed and approved: a new node, and a setting that is then cancelled");
    const { op: _, host: newHost, port: newPort, ...keys } = entries[NEW];
    const add = { op: "neighbour.add", host: newHost, port: newPort, name: NAMES[NEW], ...keys };
    const id = await propose("ann", [add]);
    const dropped = await propose("ann", [{ op: "set", key: "debug", value: true }]);
    for (const c of [id, dropped]) {
      const a = await approve("ann", { action: "config.change", target: c });
      check((await change(c)).stage === "waiting for owners", `${c}: one approval is not enough`);
      check((await approve("raj", { id: a.id })).state === "approved" && (await change(c)).stage === "cancel window", `${c}: approved by both, in its cancel window`);
    }
    check(onHost(["pending"]).out.split("\n").filter((l) => /^cc_.*cannot be applied: .*can cancel until/.test(l)).length === 2, "config pending shows both, neither can be applied yet");
    const before = text(0, "config.json");
    const tooSoon = onHost(["apply", id], "yes\n");
    const time = /until (\d{4}-[\d-]+T[\d:.]+Z)/.exec(tooSoon.text)?.[1];
    if (!check(tooSoon.code === 1 && !!time, "config apply refuses it in the window, and names the time")) throw new Error(tooSoon.text);
    const bare = cli(0, "config", "apply", id, "--yes");
    check(bare.code === 1 && bare.text.includes("/etc/activeledger/config-policy.json"), "the command line as it is reads its policy in /etc only, and refuses here");
    report.info(bare.text.trim());

    await ask("/o/config/cancel", "raj", { id: dropped });
    check((await change(dropped)).stage === "cancelled", "Raj cancels the setting: the dashboard says cancelled");
    const cancelled = onHost(["apply", dropped], "yes\n");
    check(cancelled.code === 1 && /no approved change .* cancelled/.test(cancelled.text), "config apply refuses the cancelled change");
    report.info(cancelled.text.trim());

    report.info(`waiting until ${time}`);
    await sleep(Math.max(0, Date.parse(time!) - Date.now()) + 500);
    check(onHost(["apply", dropped], "yes\n").code === 1 && text(0, "config.json") === before, "after the window too, and the config is as it was");

    report.phase("The new node applied on node 0, restarted, in use");
    check((await change(id)).stage === "ready to apply", "the dashboard says ready to apply");
    const ready = onHost(["pending"]);
    check(ready.out.includes(`${id}  ready to apply, approved by Ann, Raj`), "config pending: ready, approved by Ann and Raj");
    check(onHost(["apply", id], "no\n").code === 1 && text(0, "config.json") === before, "an answer other than yes changes nothing");
    const applied = onHost(["apply", id], "yes\n");
    if (!check(applied.code === 0 && /Restart needed/.test(applied.text), "config apply writes it, restart needed")) throw new Error(applied.text);
    report.info(applied.text.trim());
    const again = onHost(["apply", id], "yes\n");
    check(again.code === 1 && /already applied/.test(again.text), "the same approval does not work twice");
    check((await change(id)).stage === "restart needed", "the dashboard says restart needed");
    await harness.killNode(0);
    await harness.restartNode(0);
    check(await until(async () => (await change(id)).stage === "in use", 20000), "after the restart the dashboard says in use");

    report.phase("The same change on the others, then the new node starts");
    for (const i of [1, 2]) {
      const r = localChange(i, [add]);
      if (!check(r.code === 0 && /Restart needed/.test(r.text), `node ${i}: applied with --local`)) throw new Error(r.text);
      await harness.killNode(i);
      await harness.restartNode(i);
    }
    const sorted = dirs.map((_, i) => JSON.parse(text(i, "config.json")).neighbourhood.map((n: any) => JSON.stringify(n)).sort().join());
    check(sorted.every((s) => s === sorted[0]), "all four nodes hold the same list");
    check(await paired(4), "three nodes know of four, and have each other home");
    await commits(0, "before the new node is up");
    harness.nodes.push(startNode(NEW));
    check(await paired(4), "each of the four has all four home");
    const list = (await ask("/o/neighbours", "ann")).body;
    check(list.quorum.nodes === 4 && list.quorum.needed === 3 && list.neighbours.find((n: any) => n.name === NAMES[NEW])?.home === true, "the dashboard shows the new node home, and three votes of four needed");
    await commits(0, "with the new node");
    await commits(NEW, "with the new node");
    const old: any = await storageGet(harness.nodes[NEW].storageUrl, early).catch(() => undefined);
    report.info(`the stream from before the change is ${old?._id ? "" : "not "}on the new node (no restore was run)`);

    const chain = activeagent("audit-verify", "--config", agentConfig);
    check(chain.code === 0, `the agent's audit chain is intact: ${chain.out.trim()}`);
  } catch (e: any) {
    check(false, e?.stack ?? String(e));
  } finally {
    if (agent && agent.exitCode === null) {
      const gone = new Promise((r) => agent!.once("exit", r));
      agent.kill("SIGTERM");
      await Promise.race([gone, sleep(5000).then(() => agent!.kill("SIGKILL"))]);
    }
    await harness.stop();
    if (passed) {
      harness.cleanup();
      for (const f of [host, etc, path.join(etc, "owner")]) if (fs.existsSync(f)) fs.chmodSync(f, 0o755);
      fs.rmSync(host, { recursive: true, force: true });
    } else report.info(`kept: ${harness.root} and ${host}`);
  }
  return passed;
}

if (process.argv[2] === "--host-command") {
  hostCommand(process.argv[3], process.argv.slice(4)).then((code) => process.exit(code));
} else {
  main().then((ok) => {
    console.log(ok ? "\nPASS" : "\nFAIL");
    process.exit(ok ? 0 : 1);
  });
}
