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

import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import type { Upstream } from "./upstream";

/** Hybrids need supernodes at 40300 or later; six digits is release 99.99.99 */
export const BUILD_MIN = 40300;
export const BUILD_MAX = 999999;

/** `value` when it can be a network's build level, otherwise undefined */
export const readBuild = (value: unknown): number | undefined =>
  Number.isInteger(value) && (value as number) >= BUILD_MIN && (value as number) <= BUILD_MAX
    ? (value as number)
    : undefined;

export interface NetworkBuildOptions {
  /** `build` in hybrid.json: used until supernodes say theirs */
  configured?: number;
  /** Called with each level once it is in use */
  onLevel?: (build: number) => void;
  /** Wait between asks while the supernodes differ. Default 60s. */
  unsettledMs?: number;
  /** Wait between asks while they agree. Default 10 minutes. */
  settledMs?: number;
  /** How long one ask waits for an answer. Default 5s. */
  askTimeoutMs?: number;
  now?: () => number;
}

/**
 * The `build` this hybrid runs at. It is a setting of each supernode, not on
 * the ledger, so the hybrid takes what more than half of the supernodes that
 * name one agree on: each node of the setup stream counts once, and the
 * configured upstreams count only when no such node names one. Without that
 * majority it stays at the level it has (`build` in hybrid.json at first), or
 * starts at the level of the supernode it follows, whose attestations its
 * results are compared with (the lowest one named when that one names none).
 */
export class NetworkBuild {
  /** The last level each supernode named, by upstream id */
  private readonly reports = new Map<string, number>();
  private readonly said = new Set<string>();
  private nodes: Upstream[] = [];
  private upstreams: Upstream[] = [];
  private known?: number;
  private asked = 0;
  private asking?: Promise<void>;
  private active = 0;
  private next = BUILD_MIN;
  private pending?: Promise<void>;
  private idle?: () => void;

  constructor(private readonly options: NetworkBuildOptions = {}) {
    this.known = options.configured;
  }

  /** The level in use */
  public get level(): number {
    return ActiveOptions.get<number>("build", 0);
  }

  /**
   * Settle the level before the feed starts.
   * `upstreams`: the configured supernodes, the one followed first.
   * `nodes`: one source for each node of the setup stream.
   */
  public async start(upstreams: Upstream[], nodes: Upstream[], bootstrapBuild: unknown): Promise<void> {
    this.upstreams = upstreams;
    this.nodes = nodes;
    this.note(upstreams[0], bootstrapBuild);
    await this.ask();
    if (!this.reports.size && this.options.configured === undefined) {
      ActiveLogger.warn(
        `No supernode says which build the network runs at, so this hybrid uses ${this.next}. If the network's is higher, set "build" in hybrid.json until the supernodes are upgraded`
      );
    }
  }

  /** The level a heartbeat named. A change, or an old answer, has the others asked too. */
  public async heard(from: Upstream, build: unknown): Promise<void> {
    const changed = this.note(from, build);
    const settled = new Set(this.reports.values()).size <= 1;
    const wait = settled ? this.options.settledMs ?? 600_000 : this.options.unsettledMs ?? 60_000;
    if (changed || this.now() - this.asked >= wait) await this.ask();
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

  /** Keep what a supernode named; true when it differs from what it named before */
  private note(from: Upstream, build: unknown): boolean {
    const level = readBuild(build);
    if (level === undefined && build !== undefined && build !== null) {
      this.warnOnce(`${from.id} names ${JSON.stringify(build)} as its build, which is not a level a hybrid can follow; ignored`);
    }
    if (this.reports.get(from.id) === level) return false;
    if (level === undefined) this.reports.delete(from.id);
    else this.reports.set(from.id, level);
    return true;
  }

  /** Ask every supernode, then use what they agree on. One that does not answer keeps its last level. */
  private ask(): Promise<void> {
    return (this.asking ??= (async () => {
      this.asked = this.now();
      await Promise.all(
        [...new Set([...this.nodes, ...this.upstreams])].map(async (source) => {
          let timer: NodeJS.Timeout | undefined;
          try {
            const late = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("no answer")), this.options.askTimeoutMs ?? 5000);
            });
            this.note(source, (await Promise.race([source.head(), late])).build);
          } catch {
            // Down, or it does not take this hybrid's key
          } finally {
            clearTimeout(timer);
          }
        })
      );
      await this.settle();
    })().finally(() => (this.asking = undefined)));
  }

  private votes(): [string, number][] {
    const of = (sources: Upstream[]) =>
      sources.flatMap((s): [string, number][] => {
        const build = this.reports.get(s.id);
        return build === undefined ? [] : [[s.id, build]];
      });
    const nodes = of(this.nodes);
    return nodes.length ? nodes : of(this.upstreams);
  }

  private settle(): Promise<void> {
    const votes = this.votes();
    const agreed = votes.map(([, b]) => b).find((b) => votes.filter(([, v]) => v === b).length * 2 > votes.length);
    const level =
      agreed ??
      this.known ??
      this.reports.get(this.upstreams[0]?.id) ??
      (votes.length ? Math.min(...votes.map(([, b]) => b)) : undefined);
    if (votes.some(([, b]) => b !== level)) {
      this.warnOnce(
        `Supernodes name different builds (${votes.map(([id, b]) => `${id}: ${b}`).join(", ")}); this hybrid uses ${level}. Set the same "build" on every supernode`
      );
    }
    const { configured } = this.options;
    if (configured !== undefined && agreed !== undefined && configured !== agreed) {
      this.warnOnce(`hybrid.json has build ${configured} but the supernodes run at ${agreed}; using ${agreed}. Update "build" in hybrid.json or remove it`);
    }
    this.known = level;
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
    return (this.pending = new Promise<void>((resolve) => (this.idle = resolve)).then(() => {
      this.idle = this.pending = undefined;
      this.set();
    }));
  }

  private set(): void {
    if (this.level !== this.next) {
      ActiveLogger.info(`Running at the network's build ${this.next} (was ${this.level})`);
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
