/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import { AgentConfig, nodePath } from "./config";
import { PublicConfig, addressesFile } from "./publicconfig";
import { readPlainFile } from "./safefile";
import { LogSummary, readLogSummary } from "./logs";
import { STORAGE_DEFAULTS, STOREVIEW_KEY, StoreAddress, StoreErrorLog, nodeErrorText, nodeViewGet, storeAddress, storeErrorText } from "./storage";

/** A value read at most once per `ttlMs`; callers inside that share one read. `readAt` says when the value was read */
export class Cached<T> {
  private at = 0;
  private value?: Promise<T>;
  /** When the value held was read (ms), 0 before the first good read; a failed read leaves it */
  public readAt = 0;
  constructor(private ttlMs: number, private read: () => Promise<T>) {}
  public get(now = Date.now()): Promise<T> {
    // `now` before the last read: the clock was set back, so the value's age is not known
    if (!this.value || now - this.at >= this.ttlMs || now < this.at) {
      this.at = now;
      this.value = this.read().then((v) => {
        this.readAt = Date.now();
        return v;
      }).catch((e) => {
        // A failed read is not kept for the whole ttl
        this.at = 0;
        throw e;
      });
    }
    return this.value;
  }
}

/** GET a JSON body from this machine, with a timeout and a size cap */
export const getJson = (url: string, timeoutMs = 3000, maxBytes = 1024 * 1024): Promise<any> =>
  new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy(new Error("response too large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`status ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("not JSON"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

const readJsonFile = (file: string): any => {
  try {
    return JSON.parse(readPlainFile(file));
  } catch {
    return undefined;
  }
};

/** The text of a file of a process, or undefined when the process has ended; any other failure is thrown */
const procFile = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ESRCH") return undefined;
    throw e;
  }
};

/**
 * The resident memory (VmRSS, bytes) of each of `pids` with every process
 * started under it, down to another of `pids`, which has its own total: the
 * node starts the store and restore as well as its workers. Linux only.
 *
 * Null when the process is not running or any part cannot be read, never a
 * sum of the parts that could. A process this user may not look at at all is
 * another service's, kept apart by the system, and is left out. Memory that
 * processes share is counted in each. The share of each (Pss) is not used:
 * only the process's own user may read it, and the agent is another.
 */
export const treeMemory = (pids: unknown[], proc = "/proc"): Array<number | null> => {
  const roots = pids.map((p) => Number(p) || 0);
  const children = new Map<number, number[]>();
  try {
    for (const name of fs.readdirSync(proc)) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string | undefined;
      try {
        stat = procFile(`${proc}/${name}/stat`);
      } catch (e: any) {
        if (e?.code !== "EACCES" && e?.code !== "EPERM") throw e;
      }
      if (stat === undefined) continue;
      // After the command name, which is in parentheses and may hold spaces: the state, then the parent
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
    }
  } catch {
    return roots.map(() => null);
  }
  const rss = (pid: number): number | undefined => {
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(procFile(`${proc}/${pid}/status`) ?? "");
    return m ? Number(m[1]) * 1024 : undefined;
  };
  return roots.map((root) => {
    if (!root) return null;
    try {
      const own = rss(root);
      if (own === undefined) return null;
      let sum = own;
      const todo = [...(children.get(root) ?? [])];
      for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
        if (roots.includes(pid)) continue;
        // One that has ended since holds nothing
        sum += rss(pid) ?? 0;
        todo.push(...(children.get(pid) ?? []));
      }
      return sum;
    } catch {
      return null;
    }
  });
};

const memAvailable = (): number | null => {
  try {
    const m = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
};

/**
 * Everything the agent shows, read cheaply:
 * - node: `GET /a/status` on loopback, at most every 5 s;
 * - locks: `GET /a/locks` on loopback, at most every 5 s (counts kept only);
 * - store: `GET /<db>` on the store's port (see storage.ts), at most every
 *   5 min (its data_size walks the folder); nothing in node mode;
 * - public config, .PID, .STATS: small files in the node folder;
 * - host: os, /proc and statfs, which never touch the node;
 * - log: the end of a log file, at most every 10 s.
 */
/** A process may have started this long after the .PID file naming it was written, and still be the one named */
const PID_START_SLACK_MS = 2000;

/** The start time of a Linux process (ms since the epoch), from /proc/<pid>/stat and the boot time in /proc/stat; clock ticks of 100 a second */
export const linuxStartMs = (pid: number, read: (f: string) => string = (f) => fs.readFileSync(f, "utf8")): number => {
  const stat = read(`/proc/${pid}/stat`);
  // Fields after the command name, which is in parentheses and may hold spaces
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[19]);
  const boot = Number(/^btime\s+(\d+)$/m.exec(read("/proc/stat"))?.[1]);
  if (!Number.isFinite(ticks) || !Number.isFinite(boot)) throw new Error("process start time not readable");
  return boot * 1000 + ticks * 10;
};

/**
 * True when `pid` names a running process that started no later than
 * `notAfterMs` (with PID_START_SLACK_MS), so a pid reused after the node
 * was killed is not taken for the node. Fails closed: a pid that is not a
 * number, a process that is gone, or (on Linux) a start time that cannot be
 * read is false. EPERM (another user's process) counts as running.
 */
export const pidAlive = (
  pid: unknown,
  notAfterMs: number,
  platform: string = process.platform,
  startMs: (pid: number) => number = linuxStartMs
): boolean => {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
  } catch (e: any) {
    if (e?.code !== "EPERM") return false;
  }
  if (platform !== "linux") return true;
  try {
    return startMs(n) <= notAfterMs + PID_START_SLACK_MS;
  } catch {
    return false;
  }
};

/** A P2P connection is said to be missing once it has been down this long: one closed for being idle comes back in seconds */
const P2P_DOWN_MS = 10000;
/** Two reads further apart than this may each have met a short break, so they do not show that it stayed down between them */
const P2P_READ_GAP_MS = 90000;

/** Since when each neighbour's P2P connection has been down, by the node status reads: the node itself does not say */
export class P2pDown {
  private since = new Map<string, number>();
  private readAt = 0;

  /** Takes in a status read at `now` */
  public note(status: any, now = Date.now()): void {
    const held = now >= this.readAt && now - this.readAt <= P2P_READ_GAP_MS ? this.since : new Map<string, number>();
    this.readAt = now;
    this.since = new Map();
    for (const [ref, n] of Object.entries<any>(status?.neighbourhood?.neighbours ?? {})) if (n?.p2p === "disconnected") this.since.set(ref, held.get(ref) ?? now);
  }

  /** Whether it was down at the last read, and had been for long enough to say so */
  public long(reference: string): boolean {
    const since = this.since.get(reference);
    return since !== undefined && this.readAt - since >= P2P_DOWN_MS;
  }
}

/** The node may write the public config this long before its .PID file */
export const PUBLIC_CONFIG_SLACK_MS = 60000;

export class Collectors {
  public readonly node: Cached<any>;
  public readonly locks: Cached<any>;
  public readonly store: Cached<StoreReport>;
  public readonly log: Cached<LogSummary>;
  /** Store read failures, written to the agent's output at most every few minutes */
  public readonly storeLog = new StoreErrorLog();

  public readonly p2pDown = new P2pDown();

  constructor(private config: AgentConfig) {
    const base = config.node.replace(/\/$/, "");
    this.node = new Cached(5000, async () => {
      const status = await getJson(`${base}/a/status`);
      this.p2pDown.note(status);
      return status;
    });
    this.locks = new Cached(5000, () => getJson(`${base}/a/locks`));
    this.store = new Cached(5 * 60 * 1000, () => this.readStore());
    this.log = new Cached(10000, async () => readLogSummary(this.config.log, this.config.logTailBytes, this.publicConfig()?.log?.format === "json"));
  }

  /** The addresses of the config view: for an owner with the `config` role only */
  public configAddresses(): unknown {
    return readJsonFile(addressesFile(nodePath(this.config, this.config.publicConfig)));
  }

  public publicConfig(): PublicConfig | undefined {
    return readJsonFile(nodePath(this.config, this.config.publicConfig));
  }

  /**
   * True unless the public config was written no earlier than the node's
   * last start (the modified time of its .PID file, less
   * PUBLIC_CONFIG_SLACK_MS), and the node pid in .PID is a running process
   * that started before .PID was written (pidAlive). A missing .PID file, a
   * missing config, an unreadable time or a pid that is gone counts as stale,
   * so a file left from an earlier run or a killed node is not trusted.
   */
  public publicConfigStale(): boolean {
    const written = Date.parse(this.publicConfig()?.writtenAt ?? "");
    if (Number.isNaN(written)) return true;
    try {
      const pidMtime = fs.statSync(nodePath(this.config, ".PID")).mtimeMs;
      if (written < pidMtime - PUBLIC_CONFIG_SLACK_MS) return true;
      // A .PID left by a node that was killed: its process must still be the one that wrote it
      return !pidAlive(this.pids().activeledger, pidMtime);
    } catch {
      return true;
    }
  }

  public pids(): { activeledger?: number; activestorage?: number; activerestore?: number } {
    return readJsonFile(nodePath(this.config, ".PID")) ?? {};
  }

  /** Restart counts the node's own CLI keeps */
  public restarts(): { all: number; auto: number } | null {
    const stats = readJsonFile(nodePath(this.config, ".STATS"));
    const r = stats?.restarts;
    return r ? { all: Number(r.all) || 0, auto: Number(r.auto) || 0 } : null;
  }

  public async resources(): Promise<ResourceReport> {
    const pids = this.pids();
    let disk: ResourceReport["disk"] = null;
    try {
      const s = await fs.promises.statfs(nodePath(this.config, "."));
      disk = { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch {
      disk = null;
    }
    // Only processes that started before .PID was written: the file outlives a node that was killed
    let written: number | undefined;
    try {
      written = fs.statSync(nodePath(this.config, ".PID")).mtimeMs;
    } catch {
      written = undefined;
    }
    const named = (pid?: number) => (written !== undefined && pidAlive(pid, written) ? pid : undefined);
    const [node, store, restore] = treeMemory([named(pids.activeledger), named(pids.activestorage), named(pids.activerestore)]);
    return {
      load: os.loadavg().map((l) => Math.round(l * 100) / 100),
      cpus: os.cpus().length,
      memory: { totalBytes: os.totalmem(), freeBytes: os.freemem(), availableBytes: memAvailable() },
      disk,
      rss: { node, store, restore },
      restarts: this.restarts(),
      uptimeSeconds: Math.floor(os.uptime()),
    };
  }

  /**
   * A GET through the node's read-only store view (node mode), signed with
   * the key the node writes; read each time, so a new key applies at once
   */
  public viewGet(path: string): Promise<{ status: number; body: any }> {
    let secret: string;
    try {
      secret = readPlainFile(nodePath(this.config, STOREVIEW_KEY), 256).trim();
    } catch (e) {
      return Promise.reject(e);
    }
    return nodeViewGet(this.config.node, secret, path);
  }

  /** A database's info through the store view; a refusal is thrown with its reason */
  private async viewInfo(name: string): Promise<any> {
    const r = await this.viewGet(`/${encodeURIComponent(name)}`);
    if (r.status !== 200) throw Object.assign(new Error(r.body?.error ?? `status ${r.status}`), { viewError: r.body?.error ?? `the node's store view answered ${r.status}` });
    return r.body;
  }

  /** Where the store is read, from the agent's storage setting and the public config */
  public storeAddress(): StoreAddress {
    return storeAddress(this.config.storage ?? STORAGE_DEFAULTS, this.publicConfig()?.store);
  }

  /**
   * Each database's info. When every database fails the same way, the
   * failure is reported once (`error`, with the address tried and a `hint`),
   * not once a database.
   */
  private async readStore(): Promise<StoreReport> {
    const pub = this.publicConfig();
    const at = this.storeAddress();
    if (at.mode === "none") return { reachable: null, reason: at.reason, databases: [] };
    const address = at.mode === "node" ? `the node's store view at ${this.config.node}` : at.address;
    const databases: StoreReport["databases"] = [];
    let reachable = false;
    let failure: { error: string; hint?: string } | undefined;
    for (const name of pub?.store?.databases ?? []) {
      try {
        const info = at.mode === "node" ? await this.viewInfo(name) : await getJson(`http://${at.address}/${encodeURIComponent(name)}`, 10000);
        reachable = true;
        databases.push({
          name,
          // The self-hosted store does not report a count; null is shown as unknown, never as 0
          docCount: typeof info.doc_count === "number" ? info.doc_count : null,
          dataSize: Number(info.data_size) || 0,
        });
      } catch (e: any) {
        const text = e?.viewError ? { error: e.viewError } : at.mode === "node" ? nodeErrorText(e, this.config.node) : storeErrorText(e, at.address);
        failure = failure ?? text;
        databases.push({ name, error: text.error });
      }
    }
    if (reachable) this.storeLog.ok(address);
    if (failure) this.storeLog.failed(failure);
    const same = !reachable && databases.length > 0 && databases.every((d) => d.error === databases[0].error);
    return {
      reachable,
      mode: at.mode,
      address,
      ...(same ? { error: failure!.error, ...(failure!.hint ? { hint: failure!.hint } : {}), databases: databases.map((d) => ({ name: d.name })) } : { databases }),
    };
  }
}

export interface ResourceReport {
  load: number[];
  cpus: number;
  memory: { totalBytes: number; freeBytes: number; availableBytes: number | null };
  disk: { freeBytes: number; totalBytes: number } | null;
  /** Each with the processes under it (see treeMemory) */
  rss: { node: number | null; store: number | null; restore: number | null };
  restarts: { all: number; auto: number } | null;
  uptimeSeconds: number;
}

export interface StoreReport {
  reachable: boolean | null;
  reason?: string;
  /** How the store is read (agent config storage.mode) and, in direct mode, the address tried */
  mode?: "direct" | "node";
  address?: string;
  /** Set once when every database failed the same way */
  error?: string;
  /** What to set in the agent config when that can help */
  hint?: string;
  databases: Array<{ name: string; docCount?: number | null; dataSize?: number; error?: string }>;
}
