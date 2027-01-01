/**
 * Bare-host multi-node network harness for the live integration test
 * (tests/network/run.ts). Boots N real activeledger node processes on the
 * local machine, following the manual procedure documented in cli.md
 * (--setup-only per instance, --merge to stitch neighbourhoods together,
 * then start each node for real) - reused throughout hpe-13/hpe-14's own
 * live testing, now made reusable and reliable instead of one-off shell
 * commands.
 *
 * Deliberately bare-host, not Docker - no additional requirements for a
 * developer running this beyond what's already needed to build the repo.
 */

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as http from "http";
import * as net from "net";
import { storageGet } from "./http";

const LEDGER_ENTRY = path.resolve(
  __dirname,
  "../../packages/activeledger/lib/index.js"
);

/** The node entry point of a built checkout of this repository */
const ledgerEntry = (codeDir?: string) =>
  codeDir ? path.join(codeDir, "packages/activeledger/lib/index.js") : LEDGER_ENTRY;

export interface NetworkNode {
  index: number;
  port: number;
  storagePort: number;
  dataDir: string;
  baseUrl: string;
  storageUrl: string;
  child: ChildProcess;
  logPath: string;
  /** The built checkout this node runs (codeDir), or undefined for this one */
  codeDir?: string;
}

export interface NetworkHarnessOptions {
  nodeCount?: number;
  basePort?: number;
  portSpacing?: number;
  readyTimeoutMs?: number;
  /** How long to wait, after the nodes are Stable, for each to find all its neighbours */
  discoveryTimeoutMs?: number;
  /**
   * Values merged into every instance's config.json after --merge and
   * before the nodes are spawned.
   *
   * Needed for build-gated features: a node reads `build` at startup, and
   * something like authority expiry must not be half-enabled across a
   * network or the test measures a rollout bug rather than the feature.
   */
  config?: Record<string, unknown>;
  /**
   * Milliseconds to wait before spawning each node, by node index (missing
   * entries mean no wait). Used by the cold-start stress tool to start a
   * network from empty data directories with its nodes a little apart, which
   * is when start-up races show. Setup and merge are unaffected; only the
   * real start is staggered.
   */
  startOffsetsMs?: number[];
  /**
   * Root of another built checkout of this repository to set up and run the
   * nodes with (an earlier release, for an upgrade test). restartNode() can
   * then move a node to other code. Unset: this checkout.
   */
  codeDir?: string;
}

const DEFAULTS: Required<NetworkHarnessOptions> = {
  config: undefined as any,
  startOffsetsMs: undefined as any,
  codeDir: undefined as any,
  nodeCount: 4,
  // Not the literal default (5260) - see cli.md's --port gotcha, a
  // non-default port keeps every instance's autostart behaviour identical
  // and avoids colliding with anything a developer might already have
  // running locally.
  basePort: 5510,
  portSpacing: 10,
  readyTimeoutMs: 20000,
  discoveryTimeoutMs: 10000,
};

function runOnce(args: string[], cwd: string, codeDir?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ledgerEntry(codeDir), ...args], {
      cwd,
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${args.join(" ")} exited with code ${code}`));
      }
    });
  });
}

/**
 * `activeledger --stop` does its actual job (killing the tracked
 * activeledger/activestorage/activerestore PIDs) but then never
 * calls process.exit() itself, unlike --backup/--restore - confirmed as a
 * real, standalone bug (reproduced directly outside this harness, not an
 * artifact of how this harness spawns it). Don't wait for its own exit;
 * give it a short window to do its work, then kill it regardless.
 */
function runStop(cwd: string, codeDir?: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ledgerEntry(codeDir), "--stop"], {
      cwd,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      resolve();
    }, 3000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function httpGetJson(url: string, timeoutMs = 2000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merges `source` into `target` in place. Plain objects merge key by key, so
 * a scenario can set `{ db: { selfhost: { cache: true } } }` without wiping
 * the rest of `db`; anything else (arrays, strings, numbers, null) replaces.
 */
export function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (isPlainObject(value) && isPlainObject(target[key])) {
      deepMerge(target[key] as Record<string, unknown>, value);
    } else if (isPlainObject(value)) {
      target[key] = deepMerge({}, value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  try {
    // Signal 0 doesn't actually send anything - just checks the pid exists
    // and is signalable by this user.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recursively collects every descendant PID of `rootPid` via /proc (Linux
 * only, matches this environment). Needed because a node forks a whole
 * worker pool (network/process.js, one per CPU core plus a standby - see
 * network-internals.md) that survives a direct kill of just the main
 * process: Node doesn't kill children automatically on a parent's exit,
 * and these workers aren't tracked in the .PID file the way
 * activestorage/activerestore are - confirmed directly (ps aux
 * still showed a full set of network/process.js instances after --stop
 * completed and the main process had already exited). This is the same
 * gap documented in cli.md's --stop section; harmless for a human running
 * --stop once, but a test harness that boots and tears down repeatedly
 * needs to actually not leak these.
 */
function isListening(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), hostname);
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

export function collectDescendantPids(rootPid: number): number[] {
  const descendants: number[] = [];
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    try {
      const childrenPath = `/proc/${pid}/task/${pid}/children`;
      const raw = fs.readFileSync(childrenPath, "utf8").trim();
      if (!raw) continue;
      const children = raw.split(/\s+/).map(Number).filter((n) => !isNaN(n));
      for (const child of children) {
        descendants.push(child);
        stack.push(child);
      }
    } catch {
      // /proc not available, or the process already exited - nothing more
      // to find down this branch.
    }
  }
  return descendants;
}

export class NetworkHarness {
  public nodes: NetworkNode[] = [];
  private opts: Required<NetworkHarnessOptions>;
  private rootDir: string;

  /** The temporary directory holding every instance's data directory. */
  public get root(): string {
    return this.rootDir;
  }

  constructor(options: NetworkHarnessOptions = {}) {
    this.opts = { ...DEFAULTS, ...options };
    this.rootDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "activeledger-network-test-")
    );
  }

  /**
   * Runs --setup-only for every instance, merges their neighbourhoods
   * together, then starts every node for real and waits until each
   * reports status:4 (a settled view of its ring neighbours).
   */
  public async start(): Promise<NetworkNode[]> {
    const { nodeCount, basePort, portSpacing } = this.opts;

    const dataDirs: string[] = [];
    for (let i = 0; i < nodeCount; i++) {
      const dataDir = path.join(this.rootDir, `instance-${i}`);
      fs.mkdirSync(dataDir, { recursive: true });
      dataDirs.push(dataDir);
    }

    // --setup-only for every instance in parallel - each just writes its
    // own config.json/.identity, no network involved yet.
    await Promise.all(
      dataDirs.map((dataDir, i) =>
        runOnce(
          ["--setup-only", "--port", String(basePort + i * portSpacing), "--data-dir", ".ds"],
          dataDir,
          this.opts.codeDir
        )
      )
    );

    // Stitch every instance's neighbourhood together into one list, written
    // back into every config.json. A single-instance network has nothing to
    // stitch, and --merge rejects a one-config list outright, so skip it -
    // that instance's own setup already left it as its own sole neighbour.
    if (dataDirs.length > 1) {
      await runOnce(
        dataDirs.flatMap((dataDir) => ["--merge", path.join(dataDir, "config.json")]),
        this.rootDir,
        this.opts.codeDir
      );
    }

    // Apply any config overrides - after --merge (which rewrites each
    // config.json wholesale) and before the nodes read them at startup.
    // This window is the only place they can go.
    // AL_TEST_BUILD runs a suite at that build (to check a release at the
    // level of the network it joins). Only a suite that leaves the build to
    // the default config takes it: one that sets a build does so on purpose,
    // to test what that level does, and keeps it (AL_TEST_BUILD_ALL=1: it does
    // not). AL_TEST_ID_CHECK sets security.transactionIdCheck the same way.
    const idCheck = process.env.AL_TEST_ID_CHECK;
    const forcedBuild =
      this.opts.config && "build" in this.opts.config && !process.env.AL_TEST_BUILD_ALL
        ? undefined
        : Number(process.env.AL_TEST_BUILD) || undefined;
    if (this.opts.config || forcedBuild || idCheck) {
      for (const [i, dataDir] of dataDirs.entries()) {
        const configPath = path.join(dataDir, "config.json");
        const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
        const extra = typeof this.opts.config === "function" ? this.opts.config(i) : this.opts.config;
        if (extra) deepMerge(config, extra);
        if (forcedBuild) config.build = forcedBuild;
        if (idCheck) deepMerge(config, { security: { transactionIdCheck: idCheck } });
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
      }
    }

    // Start every node for real, each after its own start offset if any.
    const offsets = this.opts.startOffsetsMs || [];
    this.nodes = await Promise.all(
      dataDirs.map(async (dataDir, i) => {
        if (offsets[i] > 0) {
          await sleep(offsets[i]);
        }
        const port = basePort + i * portSpacing;
        const logPath = path.join(dataDir, "node.log");
        const logFd = fs.openSync(logPath, "a");
        const child = spawn(process.execPath, [ledgerEntry(this.opts.codeDir), "--port", String(port)], {
          cwd: dataDir,
          stdio: ["ignore", logFd, logFd],
        });
        const node: NetworkNode = {
          codeDir: this.opts.codeDir,
          index: i,
          port,
          storagePort: port - 1,
          dataDir,
          baseUrl: `http://127.0.0.1:${port}`,
          storageUrl: `http://127.0.0.1:${port - 1}`,
          child,
          logPath,
        };
        return node;
      })
    );

    await this.waitUntilReady();
    await this.waitUntilDiscovered();
    return this.nodes;
  }

  /**
   * A node reports Stable (status 4) once it has a left and a right neighbour,
   * which is before it has found everyone. A broadcast only goes to the
   * neighbours a node already counts as home, so a transaction sent in that
   * gap never reaches the others. They catch up later through SPI, but until
   * they do the network test sees "Namespace not found" or a stream missing on
   * one node, and the failure looks like a bug in whatever ran just before.
   * Each node says "Neighbourhood fully discovered" in its log when it has found
   * every neighbour; wait for that on every node.
   *
   * Best effort: after the wait is over the network is used anyway, so a node
   * that never says it (a log line that changes, a one node network) costs
   * time and not a failed run.
   */
  private async waitUntilDiscovered(): Promise<void> {
    if (this.nodes.length < 2) return;
    const deadline = Date.now() + this.opts.discoveryTimeoutMs;
    const pending = new Set(this.nodes.map((n) => n.index));
    while (pending.size > 0 && Date.now() < deadline) {
      for (const node of this.nodes) {
        if (!pending.has(node.index)) continue;
        try {
          if (fs.readFileSync(node.logPath, "utf8").includes("Neighbourhood fully discovered")) {
            pending.delete(node.index);
          }
        } catch {
          // Log not there yet
        }
      }
      if (pending.size > 0) await sleep(100);
    }
    if (pending.size > 0) {
      console.warn(`Nodes did not report their neighbourhood fully discovered in ${this.opts.discoveryTimeoutMs}ms: ${[...pending].join(", ")} - carrying on`);
    }
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.opts.readyTimeoutMs;
    const pending = new Set(this.nodes.map((n) => n.index));

    while (pending.size > 0) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for nodes to become ready: ${[...pending].join(", ")}`
        );
      }
      for (const node of this.nodes) {
        if (!pending.has(node.index)) continue;
        if (node.child.exitCode !== null) {
          throw new Error(
            `Node ${node.index} exited early (code ${node.child.exitCode}) - see ${node.logPath}`
          );
        }
        try {
          const status = await httpGetJson(`${node.baseUrl}/a/status`);
          if (status.status === 4) {
            pending.delete(node.index);
          }
        } catch {
          // Not up yet, try again next tick
        }
      }
      if (pending.size > 0) {
        await sleep(300);
      }
    }
  }

  /**
   * Stop every node via `activeledger --stop`, not a raw signal to the
   * child handle.
   * `--stop` reads each instance's own .PID file (main process +
   * activestorage, written directly by datastore.ts's storePid() - plus
   * activerestore if running) and kills all of them. Also not a
   * pattern-matched pkill, which repeatedly proved unreliable during
   * hpe-13/hpe-14's manual testing (command lines don't include any
   * distinguishing scratch-dir name, so loose patterns miss processes or
   * catch unrelated ones).
   */
  public async stop(): Promise<void> {
    if (process.env.AL_TEST_ID_CHECK) {
      const lines = this.idCheckLines();
      console.log(`Transaction id check at ${process.env.AL_TEST_ID_CHECK}: ${lines.length} line(s) logged`);
      for (const line of lines.slice(0, 10)) {
        console.log(`  ${line}`);
        // Refused because it is on the ledger under another id: is it, and where?
        const as = /it was committed as ([0-9a-f]{64})/.exec(line)?.[1];
        if (as) {
          const held = await Promise.all(this.nodes.map((n) => storageGet(n.storageUrl, `${as}:umid`).then((d) => !!d?._id, () => false)));
          console.log(`    ${as} is held by ${held.filter(Boolean).length} of ${held.length} nodes`);
        }
      }
    }
    // Capture the worker pool's PIDs before touching anything - once the
    // main process exits, its /proc entry (and the parent/child
    // relationship recorded there) disappears, so this only works if done
    // first.
    const workerPids = this.nodes.flatMap((node) =>
      node.child.pid ? collectDescendantPids(node.child.pid) : []
    );

    await Promise.all(
      this.nodes.map(async (node) => {
        if (node.child.exitCode === null && !node.child.killed) {
          await runStop(node.dataDir, node.codeDir);
        }

        await new Promise<void>((resolve) => {
          if (node.child.exitCode !== null || node.child.killed) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            // --stop didn't take within a reasonable window - force it.
            try {
              node.child.kill("SIGKILL");
            } catch {
              // already gone
            }
          }, 5000);
          node.child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      })
    );

    // The storage subprocess doesn't share a parent/child relationship
    // with anything we hold a handle to, so double check nothing with this
    // run's exact data directory is still alive and clean it up directly
    // if --stop somehow missed it.
    for (const node of this.nodes) {
      try {
        const pidPath = path.join(node.dataDir, ".PID");
        const pidData = JSON.parse(fs.readFileSync(pidPath, "utf8"));
        for (const key of ["activeledger", "activestorage", "activerestore"]) {
          const pid = pidData[key];
          if (pid && pid !== 0 && isProcessAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }
      } catch {
        // No .PID file, or already cleaned up - nothing to do.
      }
    }

    // Finally, the worker pool captured above - these are never tracked
    // anywhere on disk, so this PID list captured before teardown started
    // is the only record of them.
    for (const pid of workerPids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }

  /**
   * Stops a single node the same safe way stop() stops all of them
   * (`activeledger --stop` plus explicit worker-pool cleanup - see stop()'s
   * own comment for why a raw SIGTERM/kill isn't enough), leaving the rest
   * of the network running. For simulating one neighbour becoming
   * unreachable - restartNode() brings it back.
   *
   * @param {number} index
   */
  public async killNode(index: number): Promise<void> {
    const node = this.nodes[index];
    if (!node) {
      throw new Error(`No node at index ${index}`);
    }

    const workerPids = node.child.pid ? collectDescendantPids(node.child.pid) : [];

    if (node.child.exitCode === null && !node.child.killed) {
      await runStop(node.dataDir, node.codeDir);
    }

    await new Promise<void>((resolve) => {
      if (node.child.exitCode !== null || node.child.killed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          node.child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 5000);
      node.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    try {
      const pidPath = path.join(node.dataDir, ".PID");
      const pidData = JSON.parse(fs.readFileSync(pidPath, "utf8"));
      for (const key of ["activeledger", "activestorage", "activerestore"]) {
        const pid = pidData[key];
        if (pid && pid !== 0 && isProcessAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
        }
      }
    } catch {
      // No .PID file, or already cleaned up - nothing to do.
    }

    for (const pid of workerPids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }

  /** What the nodes logged about transactions that do not pass the id check */
  public idCheckLines(): string[] {
    return this.nodes.flatMap((node) => {
      try {
        const log = fs.readFileSync(node.logPath, "utf8").split("\n");
        return log.filter((l) => l.includes("Transaction id check:")).map((l) => `node ${node.index}: ${l}`);
      } catch {
        return [];
      }
    });
  }

  /** Every process belonging to a node: its ledger, workers, storage and restore. */
  private nodePids(node: NetworkNode): number[] {
    const pids = new Set<number>(node.child.pid ? collectDescendantPids(node.child.pid) : []);
    if (node.child.pid) pids.add(node.child.pid);
    try {
      const pidData = JSON.parse(fs.readFileSync(path.join(node.dataDir, ".PID"), "utf8"));
      for (const key of ["activeledger", "activestorage", "activerestore"]) {
        const pid = pidData[key];
        if (pid && pid !== 0) pids.add(pid);
      }
    } catch {
      // No .PID file yet - the descendants are what there is.
    }
    return [...pids].filter(isProcessAlive);
  }

  private signalNode(index: number, signal: NodeJS.Signals): void {
    const node = this.nodes[index];
    if (!node) throw new Error(`No node at index ${index}`);
    for (const pid of this.nodePids(node)) {
      try {
        process.kill(pid, signal);
      } catch {
        // already gone
      }
    }
  }

  /**
   * Crashes a node: SIGKILL to everything it runs, with no chance to shut
   * down cleanly (killNode() is a graceful stop). restartNode() brings it back.
   * The ledger process goes first: it starts its storage again when that ends.
   */
  public async crashNode(index: number): Promise<void> {
    const node = this.nodes[index];
    if (!node) throw new Error(`No node at index ${index}`);
    // Listed before it ends, as the links to its children go with it
    const pids = this.nodePids(node);
    await new Promise<void>((resolve) => {
      if (node.child.exitCode !== null || node.child.signalCode !== null) return resolve();
      node.child.once("exit", () => resolve());
      setTimeout(resolve, 5000);
      node.child.kill("SIGKILL");
    });
    for (const pid of pids.filter(isProcessAlive)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }

  /**
   * Freezes a node (SIGSTOP): it keeps its port open and its state, but
   * answers nothing - a hung machine rather than a stopped one. thawNode()
   * resumes it.
   */
  public freezeNode(index: number): void {
    this.signalNode(index, "SIGSTOP");
  }

  public thawNode(index: number): void {
    this.signalNode(index, "SIGCONT");
  }

  /**
   * Respawns a node previously stopped via killNode() at the same port,
   * against the same on-disk data/config (never touched by killNode()),
   * and waits for it to report status:4 again. Updates this.nodes[index]'s
   * child handle in place so a later stop()/killNode() call tracks the new
   * process, not the one killNode() already reaped.
   *
   * `codeDir` moves the node to another built checkout (null: this one);
   * left out, it runs the code it ran before. `portInUse` starts it without
   * waiting for its storage port to be free, for a test of exactly that.
   *
   * @param {number} index
   * @param {string | null} [codeDir]
   * @param {boolean} [portInUse]
   */
  public async restartNode(index: number, codeDir?: string | null, portInUse = false): Promise<void> {
    const node = this.nodes[index];
    if (!node) {
      throw new Error(`No node at index ${index}`);
    }

    // A storage process left from before would share the port with the new one
    const freeBy = Date.now() + 10000;
    while (!portInUse && (await isListening(node.storageUrl))) {
      if (Date.now() > freeBy) throw new Error(`Node ${index} cannot be started again, ${node.storageUrl} is still in use`);
      await sleep(100);
    }

    const code = codeDir === undefined ? node.codeDir : codeDir ?? undefined;
    const logFd = fs.openSync(node.logPath, "a");
    const child = spawn(process.execPath, [ledgerEntry(code), "--port", String(node.port)], {
      cwd: node.dataDir,
      stdio: ["ignore", logFd, logFd],
    });
    this.nodes[index] = { ...node, child, codeDir: code };

    const deadline = Date.now() + this.opts.readyTimeoutMs;
    while (true) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for node ${index} to become ready again`);
      }
      if (child.exitCode !== null) {
        throw new Error(`Node ${index} exited early on restart (code ${child.exitCode}) - see ${node.logPath}`);
      }
      try {
        const status = await httpGetJson(`${node.baseUrl}/a/status`);
        if (status.status === 4) {
          return;
        }
      } catch {
        // Not up yet, try again next tick
      }
      await sleep(300);
    }
  }

  public cleanup(): void {
    // NETWORK_KEEP=1 leaves the nodes' folders (and their node.log) to read
    if (process.env.NETWORK_KEEP) {
      console.log(`Kept ${this.rootDir}`);
      return;
    }
    try {
      // A process that is just ending may still write there
      fs.rmSync(this.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      console.log(`Could not remove ${this.rootDir}: ${(e as Error).message}`);
    }
  }

  /**
   * cleanup() once the check ends, if it passed: after a failure the folders
   * (and their node.log) are kept to read. By the exit code, so that a check
   * that threw counts as failed.
   */
  public cleanupIfPassed(): void {
    process.once("exit", (code) => (code ? console.log(`Kept ${this.rootDir}`) : this.cleanup()));
  }
}
