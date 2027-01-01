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

import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import type { Upstream } from "./upstream";
import type { NodeKey, NodeKeys, VerifyContext } from "./verify";

/** Hybrids need supernodes at 40300 or later; six digits is release 99.99.99 */
export const BUILD_MIN = 40300;
export const BUILD_MAX = 999999;

/** `value` when it can be a network's build level, otherwise undefined */
export const readBuild = (value: unknown): number | undefined =>
  Number.isInteger(value) && (value as number) >= BUILD_MIN && (value as number) <= BUILD_MAX
    ? (value as number)
    : undefined;

/** Furthest a statement's time may be from this clock */
export const STATEMENT_WINDOW_MS = 5 * 60_000;
/** How long a node counts after its last statement: one that is down, or went back to a release that names none */
const STATEMENT_KEEP_MS = 60 * 60_000;

/** The key of the setup stream's node that signed this statement of its build, undefined when none did */
export const statementSigner = (statement: any, setupId: string, keys: NodeKeys): NodeKey | undefined => {
  const { level, time, sig } = statement ?? {};
  if (typeof sig !== "string" || !Number.isInteger(time) || !Number.isInteger(level)) return undefined;
  const digest = ActiveCrypto.buildDigest(setupId, level, time);
  return [...keys.values()].find((k) => ActiveCrypto.verifyDigest(k.public, k.type, digest, sig));
};

export interface NetworkBuildOptions {
  /** `build` in hybrid.json: used until supernodes say theirs */
  configured?: number;
  /** Called with each level once it is in use */
  onLevel?: (build: number) => void;
  /** Least time between asks when no heartbeat brings a change. Default 60s. */
  askEveryMs?: number;
  /** How long a change waits for running executions before it is logged. Default 30s. */
  slowChangeMs?: number;
  /** How long one ask waits for an answer. Default 5s. */
  askTimeoutMs?: number;
  now?: () => number;
}

export interface NetworkBuildStart {
  /** Every supernode to ask; who carries a statement does not matter, only who signed it */
  ask: Upstream[];
  /** The setup stream, whose nodes' keys count */
  setupId: string;
  verify: Pick<VerifyContext, "keys" | "networkSize">;
  /** The statement of the supernode this hybrid follows, from its bootstrap */
  followed: unknown;
}

/**
 * The `build` this hybrid runs at. It is a setting of each supernode, not on
 * the ledger, so each signs its own, and only a statement signed by a node of
 * the setup stream counts, once for each node.
 *
 *  1. More than half of all the nodes of the setup stream name a level: it is
 *     taken, up or down, and is agreed.
 *  2. Otherwise a level that was agreed, or is from hybrid.json, stays. It
 *     does not lapse with the statements it came from.
 *  3. Otherwise the level is provisional: it follows what more than half of the
 *     nodes that have named one name, up or down, so a hybrid that reaches one
 *     supernode can follow it. Without such a majority it stays, or at a start
 *     is that of the supernode followed, whose attestations the hybrid's
 *     results are compared with, or else the lowest one named.
 */
export class NetworkBuild {
  /** The last statement of each node of the setup stream, by its public key */
  private readonly reports = new Map<string, { level: number; time: number }>();
  private readonly said = new Set<string>();
  private from?: NetworkBuildStart;
  private followed?: number;
  /** Who named the level, for the log */
  private basis = "";
  /** The level to stay at: from hybrid.json, then the last one decided on */
  private known?: number;
  /** Only more than half of all nodes move `known`: they agreed on it, or it is from hybrid.json */
  private agreed: boolean;
  private asked = 0;
  private asking?: Promise<void>;
  private active = 0;
  private next = BUILD_MIN;
  private pending?: Promise<void>;
  private idle?: () => void;

  constructor(private readonly options: NetworkBuildOptions = {}) {
    this.known = options.configured;
    this.agreed = options.configured !== undefined;
  }

  /** The level in use */
  public get level(): number {
    return ActiveOptions.get<number>("build", 0);
  }

  /** Settle the level before the feed starts */
  public async start(from: NetworkBuildStart): Promise<void> {
    this.from = from;
    this.followed = this.note(from.followed)?.level;
    await this.ask();
    if (!this.reports.size && this.options.configured === undefined) {
      ActiveLogger.warn(
        `No supernode says which build the network runs at, so this hybrid uses ${this.next}. If the network's is higher, set "build" in hybrid.json until the supernodes are upgraded`
      );
    }
  }

  /** The statement a heartbeat carried. A change has every supernode asked, and so does each minute. */
  public async heard(statement: unknown): Promise<void> {
    const changed = !!this.note(statement)?.changed;
    if (changed || this.now() - this.asked >= (this.options.askEveryMs ?? 60_000)) await this.ask();
  }

  /**
   * Run something that reads the level. The level never changes while one of
   * these runs: a change waits for them, and later ones wait for the change.
   */
  public async run<T>(work: () => Promise<T>): Promise<T> {
    while (this.pending) await this.pending;
    this.active++;
    try {
      return await work();
    } finally {
      if (!--this.active) this.idle?.();
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Keep a statement if a node of the setup stream signed it, it is recent and
   * it is not older than that node's last. Undefined when it does not count.
   */
  private note(statement: any): { level: number; changed: boolean } | undefined {
    if (!statement || typeof statement !== "object" || !this.from) return;
    const { time, sig } = statement;
    const level = readBuild(statement.level);
    if (level === undefined) {
      this.warnOnce(`A supernode names ${JSON.stringify(statement.level)} as its build, which is not a level a hybrid can follow; ignored`);
      return;
    }
    if (typeof sig !== "string" || !Number.isInteger(time)) return;
    const signer = statementSigner(statement, this.from.setupId, this.from.verify.keys);
    if (!signer) {
      this.warnOnce("A supernode sent a build that no node of the setup stream signed; ignored");
      return;
    }
    if (Math.abs(this.now() - time) > STATEMENT_WINDOW_MS) {
      this.warnOnce("A supernode's build was signed at a time more than 5 minutes from this hybrid's clock; ignored. Check the clocks of the hybrid and the supernodes (NTP)");
      return;
    }
    const last = this.reports.get(signer.public);
    if (last && last.time > time) return;
    this.reports.set(signer.public, { level, time });
    return { level, changed: last?.level !== level };
  }

  /**
   * Ask every supernode, then use what they agree on. Each caller settles for
   * itself, so a level noted while another ask or a change waits is not missed.
   */
  private async ask(): Promise<void> {
    await (this.asking ??= (async () => {
      this.asked = this.now();
      await Promise.all(
        (this.from?.ask ?? []).map(async (source) => {
          let timer: NodeJS.Timeout | undefined;
          try {
            const late = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("no answer")), this.options.askTimeoutMs ?? 5000);
            });
            this.note((await Promise.race([source.head(), late])).build);
          } catch {
            // Down, or it does not take this hybrid's key
          } finally {
            clearTimeout(timer);
          }
        })
      );
    })().finally(() => (this.asking = undefined)));
    await this.settle();
  }

  private settle(): Promise<void> {
    for (const [key, { time }] of this.reports) {
      if (this.now() - time > STATEMENT_KEEP_MS) this.reports.delete(key);
    }
    const votes = [...this.reports.values()].map((r) => r.level);
    const count = (level: number) => votes.filter((v) => v === level).length;
    const size = this.from?.verify.networkSize ?? 0;
    const named = votes.find((v) => count(v) * 2 > votes.length);
    const most = named !== undefined && count(named) * 2 > size;
    if (most) this.agreed = true;
    const level =
      most || !this.agreed
        ? named ?? this.known ?? this.followed ?? (votes.length ? Math.min(...votes) : undefined)
        : this.known;

    if (votes.some((v) => v !== level)) {
      const tally = [...new Set(votes)].sort((a, b) => a - b).map((v) => `${v} by ${count(v)}`).join(", ");
      this.warnOnce(
        `Not every supernode names build ${level}, which this hybrid uses (named: ${tally}, of ${size} nodes). ` +
          (this.agreed && !most
            ? `It changes when more than half of all ${size} nodes name another. If this level is wrong, correct or remove "build" in hybrid.json and restart the hybrid`
            : `Set the same "build" on every supernode`)
      );
    }
    const { configured } = this.options;
    if (configured !== undefined && most && configured !== named) {
      this.warnOnce(`hybrid.json has build ${configured} but the supernodes run at ${named}; using ${named}. Update "build" in hybrid.json or remove it`);
    }
    this.known = level;
    this.basis = level === undefined ? "named by none" : `named by ${count(level)} of ${size} nodes`;
    return this.use(level ?? BUILD_MIN);
  }

  /** Put a level in use once nothing that reads it is running */
  private use(level: number): Promise<void> {
    this.next = level;
    if (this.pending) return this.pending;
    if (!this.active) {
      this.set();
      return Promise.resolve();
    }
    const slow = setTimeout(
      () =>
        ActiveLogger.warn(
          `The change to build ${this.next} is waiting for ${this.active} running execution(s); nothing new is executed until they end`
        ),
      this.options.slowChangeMs ?? 30_000
    );
    slow.unref();
    return (this.pending = new Promise<void>((resolve) => (this.idle = resolve)).then(() => {
      clearTimeout(slow);
      this.idle = this.pending = undefined;
      this.set();
    }));
  }

  private set(): void {
    if (this.level !== this.next) {
      ActiveLogger.info(`Running at build ${this.next}, ${this.basis} (was ${this.level})`);
      ActiveOptions.set("build", this.next);
    }
    this.options.onLevel?.(this.next);
  }

  private warnOnce(message: string): void {
    if (this.said.has(message)) return;
    if (this.said.size >= 100) this.said.clear();
    this.said.add(message);
    ActiveLogger.warn(message);
  }
}
