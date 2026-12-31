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
import * as Sync from "@activeledger/activesync";
import { ActiveDefinitions } from "@activeledger/activedefinitions";

/** One row of a neighbour's umid index */
export interface UmidRow {
  umid: string;
  /** Milliseconds since the epoch, on the neighbour's clock, as a string */
  timestamp: string;
}

/**
 * What the catch-up needs from the node. Host supplies the real ones; a test
 * passes fakes and moves time by hand.
 */
export interface CatchupDeps {
  /** A page of one neighbour's umid index after `from` (ms), or null when none can answer */
  umidsSince(from: number, limit: number): Promise<{ rows: UmidRow[]; more: boolean } | null>;
  /** The umids in this node's own index from `from` up to and including `to` (ms), at most `limit` */
  indexed(from: number, to: number, limit: number): Promise<Set<string>>;
  /** Whether this node holds the umid document */
  holds(umid: string): Promise<boolean>;
  /**
   * Fetch the umid document from the network and keep it (with its events), and
   * say which streams it created or updated. Null when it could not be had.
   */
  adopt(umid: string): Promise<string[] | null>;
  /** Every reachable node's copy of the streams (the shape of knockAll("stream")) */
  networkStreams(streams: string[], umid: string): Promise<any[]>;
  /** How many matching copies the majority needs */
  consensusNeeded(): number;
  /** This node's copy of a document, or undefined */
  local(id: string): Promise<any | undefined>;
  /** Write a document at exactly its revision. False when the write failed */
  rewrite(doc: any): Promise<boolean>;
  /** Hold the streams against live transactions. False when any is busy (nothing is held then) */
  lock(streams: string[], owner: string): boolean;
  unlock(streams: string[], owner: string): void;
  /**
   * Fill in the umids behind the stream's current one. Stops at one already
   * held, other than those in `justStored`, which this run stored itself.
   */
  repairHistory(streamId: string, justStored: Set<string>): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface CatchupOptions {
  /** Look this far before the starting point, for clocks that differ (ms) */
  margin: number;
  /** Most missing umids one run will take on; past this a full restore is the right tool */
  cap: number;
  /** Rows asked for per page */
  pageSize: number;
  /** Streams repaired at once */
  concurrency: number;
}

export const CATCHUP_DEFAULTS: CatchupOptions = {
  margin: 30000,
  cap: 5000,
  pageSize: 500,
  concurrency: 4,
};

export interface CatchupResult {
  /** Rows looked at */
  scanned: number;
  /** Time (ms) of the newest row listed; 0 when there was none */
  reached: number;
  /** Umids this node did not hold */
  missing: number;
  /** Streams those umids touched */
  streams: number;
  /** Streams rewritten to the network's revision */
  rewritten: number;
  /** Streams already at, or ahead of, the network's revision */
  current: number;
  /** Streams not decided this run (no majority, a node could not report, busy, a failed write) */
  undecided: number;
  /** Streams the network disagrees on (left alone) */
  forks: number;
  /** The cap stopped the run */
  capped: boolean;
  /** No neighbour could list its umids */
  unavailable: boolean;
  /** Everything in the window is settled (nothing left for a later run) */
  settled: boolean;
}

/**
 * The catch-up: a node that missed commits (it was down, frozen, or started
 * late) asks a neighbour what it committed after a point, and for each stream
 * those commits touched adopts the network's current revision once (as SPI
 * does) and then fills in the umids behind it. See
 * docs/design/2026-11-20-catch-up.md.
 *
 * Idempotent: a umid already held and a stream already at the tip are
 * skipped, so a run can stop anywhere and be run again from the same point.
 */
export class Catchup {
  private running = false;
  private owner = 0;

  constructor(
    private deps: CatchupDeps,
    private options: CatchupOptions = CATCHUP_DEFAULTS,
    /** Names the stream locks this run takes, `<prefix>:<n>` */
    private ownerPrefix = "catchup"
  ) {}

  /** True while a run is in progress; a second never starts beside it */
  public get busy(): boolean {
    return this.running;
  }

  /**
   * Catch up from a point.
   *
   * @param {number} since Milliseconds: where the last settled run reached
   * @param {number} [verifyFrom] Rows older than this (less the margin) that this node's own index
   * has too are taken as held, a page at a time; every other row costs a read of its umid document
   * @returns {Promise<CatchupResult | null>} Null when a run was already going
   */
  public async run(since: number, verifyFrom = 0): Promise<CatchupResult | null> {
    if (this.running) return null;
    this.running = true;
    const result: CatchupResult = {
      scanned: 0,
      reached: 0,
      missing: 0,
      streams: 0,
      rewritten: 0,
      current: 0,
      undecided: 0,
      forks: 0,
      capped: false,
      unavailable: false,
      settled: false,
    };
    try {
      // 1. Which umids this node does not hold, and which streams they touched
      const touched = new Map<string, string>(); // stream -> a umid that touched it
      let from = Math.max(0, since - this.options.margin);
      let seen = new Set<string>();
      const justStored = new Set<string>();
      const verify = verifyFrom - this.options.margin;
      let listed = true;
      for (;;) {
        const page = await this.deps.umidsSince(from, this.options.pageSize);
        if (!page) {
          result.unavailable = result.scanned === 0;
          listed = false;
          break;
        }
        const times = page.rows.map((row) => parseInt(row.timestamp, 10)).filter(Number.isFinite);
        const newest = Math.max(from, ...times);
        if (times.length) result.reached = newest;
        const own =
          page.rows.length && from < verify
            ? await this.deps.indexed(from, newest, this.options.pageSize * 2)
            : new Set<string>();
        for (const row of page.rows) {
          if (seen.has(row.umid)) continue;
          seen.add(row.umid);
          result.scanned++;
          if (own.has(row.umid) && parseInt(row.timestamp, 10) < verify) continue;
          if (await this.deps.holds(row.umid)) continue;
          if (result.missing >= this.options.cap) {
            result.capped = true;
            break;
          }
          result.missing++;
          const streams = await this.deps.adopt(row.umid);
          if (!streams) {
            // Could not be had now; the window is not settled
            result.undecided++;
            continue;
          }
          justStored.add(row.umid);
          for (const stream of streams) if (!touched.has(stream)) touched.set(stream, row.umid);
        }
        if (result.capped || !page.more || newest <= from) break;
        // The next page starts at the newest time seen (rows at that time come
        // again and are skipped by `seen`)
        from = newest;
        if (seen.size > this.options.cap * 4) seen = new Set();
      }
      result.streams = touched.size;
      if (result.capped) {
        ActiveLogger.warn(
          `Catch-up stopped at ${this.options.cap} missing umids, a full restore is the right tool for a gap this size`
        );
      }

      // 2. Each stream once, a few at a time
      const queue = [...touched.entries()];
      const workers = Array.from(
        { length: Math.max(1, Math.min(this.options.concurrency, queue.length)) },
        async () => {
          for (;;) {
            const next = queue.shift();
            if (!next) return;
            await this.stream(next[0], next[1], result, justStored);
          }
        }
      );
      await Promise.all(workers);

      result.settled = !result.capped && listed && result.undecided === 0;
      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * Bring one stream (its state and its :stream meta) to the network's
   * revision, if it is behind.
   */
  private async stream(
    streamId: string,
    umid: string,
    result: CatchupResult,
    justStored: Set<string>
  ): Promise<void> {
    // A contract data document (`<contract id>:data`) has no :stream meta
    const data = streamId.endsWith(":data");
    const ids = data ? [streamId] : [streamId, `${streamId}:stream`];
    try {
      const network = await this.deps.networkStreams(ids, umid);
      const needed = this.deps.consensusNeeded();
      if (network.filter((n) => n && !n.error).length < needed) {
        result.undecided++;
        return;
      }
      const agreed = Sync.spiConsensus(network, needed);
      if (ids.some((id) => agreed.forks[id])) {
        ActiveLogger.warn(`Catch-up ${streamId}: the network disagrees on it, left alone`);
        result.forks++;
        return;
      }
      if (ids.some((id) => agreed.abstained[id]) || !ids.every((id) => agreed.winners[id])) {
        result.undecided++;
        return;
      }

      // Only a stream that is behind is touched; never backwards, never over a different revision at the same position
      const behind: any[] = [];
      for (const id of ids) {
        const winner = agreed.winners[id].doc;
        const mine = await this.deps.local(id);
        if (mine?._rev === winner._rev) continue;
        const mineAt = mine?._rev ? Sync.revPosition(mine._rev) : 0;
        const winnerAt = Sync.revPosition(winner._rev);
        if (mineAt > winnerAt) continue;
        if (mineAt === winnerAt && mine?._rev) {
          ActiveLogger.warn(`Catch-up ${id}: same position, different revision, left alone`);
          result.forks++;
          return;
        }
        behind.push(winner);
      }
      if (!behind.length) {
        result.current++;
        return;
      }

      const owner = `${this.ownerPrefix}:${++this.owner}`;
      if (!this.deps.lock([streamId], owner)) {
        // A transaction holds it; the next run
        result.undecided++;
        return;
      }
      try {
        // The state first, then the meta that names its umid
        behind.sort((a, b) => (String(a._id).endsWith(":stream") ? 1 : 0) - (String(b._id).endsWith(":stream") ? 1 : 0));
        for (const doc of behind) {
          // Read again under the lock: a commit or another repair may have
          // moved this node's copy on since it was compared, and a rewrite
          // forces the revision it is given
          const now = await this.deps.local(doc._id);
          if (now?._rev && Sync.revPosition(now._rev) >= Sync.revPosition(doc._rev)) continue;
          if (!(await this.deps.rewrite(doc))) {
            result.undecided++;
            return;
          }
        }
      } finally {
        this.deps.unlock([streamId], owner);
      }
      result.rewritten++;
      if (!data) await this.deps.repairHistory(streamId, justStored);
      await this.deps.sleep(0);
    } catch (error) {
      ActiveLogger.error(error, `Catch-up ${streamId} failed`);
      result.undecided++;
    }
  }
}

/**
 * The lock keys for streams the catch-up holds: a contract data document
 * (`<contract>:data`) under the key a live declared writer of it takes
 * (ActiveDefinitions.contractDataLockForm), every other id as it is.
 */
export function catchupLockKeys(streams: string[]): string[] {
  return streams.map((id) => (id.endsWith(":data") ? ActiveDefinitions.contractDataLockForm(id) : id));
}

/**
 * The streams a held `:umid` document says its transaction touched, for the
 * catch-up to adopt: the ids it lists as new or updated, plus the contract
 * data document a declared writer (`$tx.$data: true`) wrote, which the umid
 * document never lists.
 */
export function umidDocStreams(doc: any): string[] {
  const ids: string[] = [...(doc?.streams?.new || []), ...(doc?.streams?.updated || [])]
    .map((entry: any) => entry?.id)
    .filter((id: unknown): id is string => typeof id === "string" && !!id);
  const tx = doc?.umid?.$tx;
  if (ActiveDefinitions.declaresContractData(tx)) ids.push(ActiveDefinitions.contractDataId(tx.$contract)!);
  return [...new Set(ids)];
}

/** When a node that gave up a transaction looks again (ms after it gave up, each from the one before) */
export const GIVEN_UP_DELAYS = [1000, 2000, 4000, 8000, 15000];

/**
 * A node that waited too long for a lock on a transaction another node sent it
 * answers IBL01 without running it. When the others commit it anyway, this node
 * is left behind on that transaction's streams until another transaction
 * touches them (SPI) or a catch-up runs. This looks again a few times after
 * giving up and, once the network holds the transaction, adopts it as the
 * catch-up does: its umid, the streams it wrote, and `extra` (the contract data
 * document a declared writer wrote, which the umid does not list). Only a
 * stream that is behind a revision a majority agrees on is written, under its
 * lock, so nothing is written when this node is already current (it ran the
 * transaction itself after all), or when the network never commits it.
 *
 * @returns {Promise<CatchupResult | null>} The settled run, or null when there was nothing to do or it never settled
 */
export async function repairGivenUp(
  deps: CatchupDeps,
  umid: string,
  extra: string[] = [],
  delays: number[] = GIVEN_UP_DELAYS
): Promise<CatchupResult | null> {
  let streams: string[] | null = null;
  for (const delay of delays) {
    await deps.sleep(delay);
    // Holding the umid is not a sign the streams are current: SPI backfills
    // the umid documents it walks past without writing their streams. The
    // streams decide; when this node ran it itself they are current.
    const one = new Catchup(
      {
        ...deps,
        umidsSince: async () => ({ rows: [{ umid, timestamp: "0" }], more: false }),
        // Adopted on an earlier look: only its streams are left to settle
        holds: async () => false,
        adopt: async (id) => {
          if (!streams) {
            const adopted = await deps.adopt(id);
            if (adopted) streams = [...new Set([...adopted, ...extra])];
          }
          return streams;
        },
      },
      { ...CATCHUP_DEFAULTS, margin: 0 },
      `given:${umid}`
    );
    const result = await one.run(0);
    if (result?.settled) {
      if (result.rewritten) {
        ActiveLogger.warn(`Given up ${umid}: the network committed it, ${result.rewritten} stream(s) adopted`);
      }
      return result;
    }
  }
  return null;
}

/** What the driver keeps in the events database: where the next run starts */
export interface CatchupMarker {
  /** Everything a neighbour listed before this (ms) has been looked at and settled */
  since: number;
  chain: unknown;
  network: string;
  /** When `since` last moved (ms) */
  written: number;
}

export interface CatchupDriverDeps {
  /** See Catchup.run */
  run(since: number, verifyFrom: number): Promise<CatchupResult | null>;
  readMarker(): Promise<CatchupMarker | undefined>;
  writeMarker(marker: CatchupMarker): Promise<void>;
  /** Time (ms) of the newest umid row older than `before`; 0 when there is none */
  newestRowBefore(before: number): Promise<number>;
  /** Neighbours other than this node that are configured */
  peers(): number;
  quorumReached(): boolean;
  now(): number;
  /** Chain id and network reference, kept in the marker so a stale one is not trusted */
  identity(): { chain: unknown; network: string };
}

export interface CatchupDriverOptions {
  /** A marker older than this is dropped (ms) */
  markerMaxAge: number;
  /** First wait before trying again after a run that did not settle, doubling up to retryMax (ms) */
  retryFirst: number;
  retryMax: number;
  /** Quiet check while in sync (ms) */
  backstop: number;
  /** With no marker to start from, how far before this node's newest row to start (ms) */
  lookBack: number;
  /**
   * How long a row can take to appear (ms). Its time is when the entry node
   * received the transaction, and the votes can take a minute or more after
   * that, so the marker is never moved closer to now than this.
   */
  lateRows: number;
}

export const CATCHUP_DRIVER_DEFAULTS: CatchupDriverOptions = {
  markerMaxAge: 7 * 24 * 3600 * 1000,
  retryFirst: 30000,
  retryMax: 5 * 60000,
  backstop: 10 * 60000,
  lookBack: 3600 * 1000,
  lateRows: 2 * 60000,
};

/**
 * Decides when the catch-up runs and where it starts. Called every few
 * seconds from the host (tick); does nothing unless the situation changed.
 *
 * - once after start, when the quorum is reached;
 * - again when the quorum is regained after it was lost;
 * - again, with waits growing, while a run has not settled;
 * - a quiet check now and then while in sync.
 *
 * Every run starts at the marker and only a settled one moves it on, to the
 * newest row the neighbour listed. This node's own newest row says nothing
 * about the ones before it: a transaction can be missed while in sync and
 * later ones committed. The marker is written at most once a run, and not when
 * there was nothing new, so a restart goes on from the last settled run.
 */
export class CatchupDriver {
  /** When this node last went out of sync: start, or the quorum last lost */
  private outSince: number;
  private pending = true;
  private reached = false;
  private retryAt = 0;
  private retryStep: number;
  private nextBackstop: number;
  private working = false;

  constructor(
    private deps: CatchupDriverDeps,
    private options: CatchupDriverOptions = CATCHUP_DRIVER_DEFAULTS
  ) {
    this.outSince = deps.now();
    this.retryStep = options.retryFirst;
    this.nextBackstop = deps.now() + options.backstop;
  }

  /** Whether a catch-up is still wanted for the current out-of-sync period */
  public get wanted(): boolean {
    return this.pending;
  }

  public async tick(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      const reached = this.deps.quorumReached();
      if (!reached) {
        if (this.reached) {
          // Lost it: from here on this node may miss commits
          this.outSince = this.deps.now();
          this.pending = true;
          this.retryStep = this.options.retryFirst;
          this.retryAt = 0;
        }
        this.reached = false;
        return;
      }
      this.reached = true;
      const now = this.deps.now();
      if (this.pending) {
        if (now >= this.retryAt) await this.catchUp();
      } else if (now >= this.nextBackstop) {
        await this.quiet();
      }
    } finally {
      this.working = false;
    }
  }

  private async catchUp(): Promise<void> {
    if (this.deps.peers() === 0) {
      this.pending = false;
      return;
    }
    const newest = await this.deps.newestRowBefore(this.outSince);
    // The newest rows are checked against the documents: a hard stop of the
    // machine can keep an index row and lose the document it names
    const result = await this.look(await this.start(newest), newest);
    if (!result) return;
    if (result.settled || result.capped) {
      this.pending = false;
      this.retryStep = this.options.retryFirst;
      this.nextBackstop = this.deps.now() + this.options.backstop;
    } else {
      this.retryAt = this.deps.now() + this.retryStep;
      this.retryStep = Math.min(this.retryStep * 2, this.options.retryMax);
    }
  }

  /** In sync: look at what was listed since the last settled run, and run properly if anything is left */
  private async quiet(): Promise<void> {
    this.nextBackstop = this.deps.now() + this.options.backstop;
    if (this.deps.peers() === 0) return;
    const since = await this.start(await this.deps.newestRowBefore(this.deps.now()));
    const result = await this.look(since, Infinity);
    if (result && !result.settled && !result.capped && !result.unavailable) {
      // Something was missing and is not fully repaired: treat it as out of sync
      this.outSince = this.deps.now();
      this.pending = true;
      this.retryAt = this.deps.now() + this.retryStep;
    }
  }

  /**
   * Where to start: the marker, or without one that can be used (the first
   * start, or it is too old or another network's) a bounded look back from
   * this node's newest row. That point is written before the run, so a stop
   * during it does not start from rows its own repair wrote.
   */
  private async start(newest: number): Promise<number> {
    const { chain, network } = this.deps.identity();
    const marker = await this.deps.readMarker();
    if (
      marker &&
      this.deps.now() - marker.written <= this.options.markerMaxAge &&
      marker.network === network &&
      JSON.stringify(marker.chain) === JSON.stringify(chain)
    ) {
      return marker.since;
    }
    const since = Math.max(0, newest - this.options.lookBack);
    await this.mark(since);
    return since;
  }

  private mark(since: number): Promise<void> {
    return this.deps.writeMarker({ since, ...this.deps.identity(), written: this.deps.now() });
  }

  /** One run from `since`, moving the marker on when it settled */
  private async look(since: number, verifyFrom: number): Promise<CatchupResult | null> {
    const started = this.deps.now();
    const result = await this.deps.run(since, verifyFrom);
    if (result?.capped) {
      // A full restore is the right tool for this gap: go on from here
      await this.mark(await this.deps.newestRowBefore(this.deps.now()));
    } else if (result?.settled) {
      const reached = Math.min(result.reached, started - this.options.lateRows);
      if (reached > since) await this.mark(reached);
    }
    return result;
  }
}
