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
  /** The neighbours that are home, in a steady order */
  neighbours(): string[];
  /** A page of one neighbour's umid index from `from` (ms), or null when it did not answer */
  umidsSince(neighbour: string, from: number, limit: number): Promise<{ rows: UmidRow[]; more: boolean } | null>;
  /** Which of these umid documents this node holds. Rejects when the store could not say */
  held(umids: string[]): Promise<Set<string>>;
  /**
   * Fetch the umid document from the network and keep it (with its events),
   * unless it is held already, and say which streams it created or updated.
   * Null when it could not be had.
   */
  adopt(umid: string): Promise<string[] | null>;
  /** True when enough nodes for a majority answered that they do not have the umid, and none has it */
  absent(umid: string): Promise<boolean>;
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
  /** Most missing umids one run takes from one neighbour's list; past this a full restore is the right tool */
  cap: number;
  /** Most umids still owed after a run that are kept for the next */
  owedCap: number;
  /** A umid, or a stream of one, that the network does not have is no longer looked for after this many tries */
  owedTries: number;
  /** Rows asked for per page */
  pageSize: number;
  /** Most pages read of one neighbour's list */
  maxPages: number;
  /** Longest one neighbour's list is read for (ms) */
  listMs: number;
  /** Streams repaired at once */
  concurrency: number;
}

export const CATCHUP_DEFAULTS: CatchupOptions = {
  margin: 30000,
  cap: 5000,
  owedCap: 1000,
  owedTries: 10,
  pageSize: 500,
  maxPages: 5000,
  listMs: 10 * 60000,
  concurrency: 4,
};

/** A umid whose document, or one of its streams, is not settled yet */
export interface OwedUmid {
  umid: string;
  /** Tries in which enough nodes answered and none had it, or none had the streams it still waits for */
  tries: number;
}

export interface CatchupResult {
  /** Rows listed, by every neighbour asked and with those at the edge of a page twice */
  scanned: number;
  /** Everything a neighbour has before this time (ms) was listed; the lower of two neighbours, 0 when one had no row */
  reached: number;
  /** At least one neighbour's list was read to its end */
  listed: boolean;
  /** What the next run has to try again */
  owed: OwedUmid[];
  /** More was owed than is kept: what was left out is found again only from the same point */
  dropped: boolean;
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
  /** The cap was reached on two neighbours' lists */
  capped: boolean;
  /** No neighbour could list its umids */
  unavailable: boolean;
  /** Everything in the window is settled (nothing left for a later run) */
  settled: boolean;
}

/**
 * The catch-up: a node that missed commits (it was down, frozen, or started
 * late) asks two neighbours what they committed after a point, and for each
 * stream those commits touched adopts the network's current revision once (as
 * SPI does) and then fills in the umids behind it. See
 * docs/design/2026-11-20-catch-up.md.
 *
 * A umid it adopts is owed until every stream it touched is settled: from then
 * on the umid is held, so listing it again would not lead to its streams.
 *
 * Idempotent: a stream already at the tip is skipped, so a run can stop
 * anywhere and be run again from the same point with what it owed.
 */
export class Catchup {
  private running = false;
  private owner = 0;
  /** Which neighbour the next run asks first */
  private turn = 0;
  /** Umids no longer looked for, and when that was decided (ms): lists can still name them for a while */
  private givenUp = new Map<string, number>();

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
   * @param {number} since Milliseconds: where the last run reached
   * @param {OwedUmid[]} [before] What that run left owed, tried first
   * @param {Function} [keep] Told what is owed before any of it is adopted, so
   * a node that stops during the run knows what to finish
   * @returns {Promise<CatchupResult | null>} Null when a run was already going
   */
  public async run(
    since: number,
    before: OwedUmid[] = [],
    keep: (owed: OwedUmid[]) => Promise<void> = async () => undefined
  ): Promise<CatchupResult | null> {
    if (this.running) return null;
    this.running = true;
    const result: CatchupResult = {
      scanned: 0,
      reached: 0,
      listed: false,
      owed: [],
      dropped: false,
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
      const owed = new Map(before.map(({ umid, tries }) => [umid, tries]));
      const adopted = new Map<string, string[]>(); // umid -> the streams it touched
      for (const umid of [...owed.keys()]) await this.adopt(umid, owed, adopted, result);
      await this.list(Math.max(0, since - this.options.margin), owed, adopted, keep, result);

      const touched = new Map<string, string>(); // stream -> a umid that touched it
      for (const [umid, streams] of adopted) {
        for (const stream of streams) if (!touched.has(stream)) touched.set(stream, umid);
      }
      result.streams = touched.size;
      if (result.capped) {
        ActiveLogger.warn(
          `Catch-up stopped at ${this.options.cap} missing umids, a full restore is the right tool for a gap this size`
        );
      }

      // 2. Each stream once, a few at a time
      const justStored = new Set(adopted.keys());
      const unsettled = new Map<string, boolean>(); // stream -> whether any node has it
      const queue = [...touched.entries()];
      const workers = Array.from(
        { length: Math.max(1, Math.min(this.options.concurrency, queue.length)) },
        async () => {
          for (;;) {
            const next = queue.shift();
            if (!next) return;
            const done = await this.stream(next[0], next[1], result, justStored);
            if (done !== true) unsettled.set(next[0], done !== "nowhere");
          }
        }
      );
      await Promise.all(workers);

      // One umid leads to a stream as well as all that touched it
      const waits = new Map<string, boolean>(); // umid -> whether any node has a stream it waits for
      for (const [stream, somewhere] of unsettled) {
        const umid = touched.get(stream)!;
        waits.set(umid, somewhere || waits.get(umid) === true);
      }
      for (const umid of adopted.keys()) {
        const somewhere = waits.get(umid);
        if (somewhere === undefined) owed.delete(umid);
        else if (!somewhere) this.tried(umid, owed, "no node had the streams it waits for");
      }
      // One already held comes first: no list leads to its streams again. One
      // the network does not have comes last, and can be left out for good
      const adoptedFirst = ([umid, tries]: [string, number]) => (adopted.has(umid) ? -1 : tries);
      const all = [...owed].sort((a, b) => adoptedFirst(a) - adoptedFirst(b));
      const heldCount = all.filter(([umid]) => adopted.has(umid)).length;
      const kept = all.slice(0, Math.max(heldCount, this.options.owedCap));
      result.owed = kept.map(([umid, tries]) => ({ umid, tries }));
      if (kept.length < all.length) {
        ActiveLogger.warn(`Catch-up keeps ${kept.length} of ${all.length} umids still to be settled`);
        result.dropped = all.slice(kept.length).some(([, tries]) => tries === 0);
      }
      result.settled = result.listed && !result.capped && result.undecided === 0;
      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * Adopt one owed umid, or count a try at one the network does not have.
   *
   * @returns {Promise<boolean>} Whether it was adopted
   */
  private async adopt(
    umid: string,
    owed: Map<string, number>,
    adopted: Map<string, string[]>,
    result: CatchupResult
  ): Promise<boolean> {
    try {
      const streams = await this.deps.adopt(umid);
      if (streams) {
        adopted.set(umid, streams);
        return true;
      }
      if ((await this.deps.absent(umid)) && this.tried(umid, owed, "no node had it")) return false;
    } catch (error) {
      ActiveLogger.warn(error, `Catch-up could not fetch ${umid}`);
    }
    // Could not be had now
    result.undecided++;
    return false;
  }

  /** Counts a try that found nothing. True when it was the last one */
  private tried(umid: string, owed: Map<string, number>, why: string): boolean {
    const tries = (owed.get(umid) ?? 0) + 1;
    if (tries < this.options.owedTries) {
      owed.set(umid, tries);
      return false;
    }
    ActiveLogger.warn(`Catch-up no longer looks for ${umid}: ${why} in ${tries} tries`);
    owed.delete(umid);
    this.givenUp.set(umid, Date.now());
    return true;
  }

  /**
   * One page of a neighbour's list. Null when it did not answer, or the answer
   * is not a page of what was asked for: more rows than the limit, a row
   * before `from`, or more to come after a page that is not full.
   */
  private async page(neighbour: string, from: number) {
    const limit = this.options.pageSize;
    try {
      const page = await this.deps.umidsSince(neighbour, from, limit);
      if (!page) return null;
      const count = page.rows.length;
      // A row without a time in its key says nothing about when, and is left out
      const rows = page.rows.filter((row) => /^\d{1,15}$/.test(row.timestamp));
      const times = rows.map((row) => parseInt(row.timestamp, 10));
      if (count > limit || (page.more && count < limit) || times.some((at) => at < from)) return null;
      return { umids: [...new Set(rows.map((row) => row.umid))], rows: rows.length, newest: Math.max(from, ...times), more: page.more };
    } catch (error) {
      ActiveLogger.debug(error, `Catch-up list from ${neighbour} failed`);
      return null;
    }
  }

  /**
   * Adopt what two neighbours list from a point and this node does not hold. A
   * different pair each run: one neighbour can have missed a transaction too.
   * One whose list has no rows, or is not read to its end, is replaced by the
   * next, and one full list is enough.
   */
  private async list(
    start: number,
    owed: Map<string, number>,
    adopted: Map<string, string[]>,
    keep: (owed: OwedUmid[]) => Promise<void>,
    result: CatchupResult
  ): Promise<void> {
    const all = this.deps.neighbours();
    const first = all.length ? this.turn++ % all.length : 0;
    for (const [umid, at] of this.givenUp) if (at < start) this.givenUp.delete(umid);
    let answered = false;
    let empty = false; // A list without rows: nothing to adopt, and no word on how far the others reach
    let over = 0; // Lists with more transactions than the cap
    const reached: number[] = []; // Lists read to their end
    const partly: number[] = []; // Lists too long to read to their end
    for (const neighbour of [...all.slice(first), ...all.slice(0, first)]) {
      const until = performance.now() + this.options.listMs;
      let from = start;
      let whole = false;
      let gap = false; // Something at one time could not be listed
      let last = 0;
      let tried = 0;
      let taken = 0;
      for (let pages = 0; ; ) {
        if (pages++ >= this.options.maxPages || performance.now() > until) {
          if (!gap) partly.push(last);
          break;
        }
        const page = await this.page(neighbour, from);
        if (!page) break;
        answered = true;
        if (page.rows) last = page.newest;
        result.scanned += page.rows;

        const umids = page.umids.filter((umid) => !owed.has(umid) && !this.givenUp.has(umid));
        let held = new Set<string>();
        try {
          if (umids.length) held = await this.deps.held(umids);
        } catch (error) {
          ActiveLogger.warn(error, "Catch-up could not check a page");
          break;
        }
        const absent = umids.filter((umid) => !held.has(umid));
        const missing = absent.slice(0, this.options.cap - tried);
        if (missing.length) {
          tried += missing.length;
          result.missing += missing.length;
          for (const umid of missing) owed.set(umid, 0);
          await keep([...owed].map(([umid, tries]) => ({ umid, tries })));
          for (const umid of missing) if (await this.adopt(umid, owed, adopted, result)) taken++;
        }
        if (missing.length < absent.length) {
          // Only what could be adopted says how large the gap is
          if (taken === this.options.cap) over++;
          break;
        }
        // Times sort before anything else, so a page without one is past the last
        if (!page.more || !page.rows) {
          whole = !gap;
          break;
        }
        if (page.newest > from) {
          // The next page starts at the newest time seen: rows at that time come again
          from = page.newest;
        } else {
          // A full page of one time: what else has that time cannot be asked for
          gap = true;
          from++;
        }
      }
      if (whole && last) reached.push(last);
      else if (whole) empty = true;
      if (reached.length === 2 || partly.length === 2 || over === 2) break;
    }
    // Two lists too long to read to their end still say what is before their last row
    if (!reached.length && partly.length === 2) reached.push(...partly);
    result.capped = over === 2;
    result.listed = !result.capped && (reached.length > 0 || empty);
    result.unavailable = !answered;
    if (result.listed && reached.length) result.reached = Math.min(...reached);
  }

  /**
   * Bring one stream (its state and its :stream meta) to the network's
   * revision, if it is behind.
   *
   * @returns {Promise<boolean | "nowhere">} False when it is still to be decided, "nowhere" when
   * enough nodes answered and neither they nor this node have what is undecided
   */
  private async stream(
    streamId: string,
    umid: string,
    result: CatchupResult,
    justStored: Set<string>
  ): Promise<boolean | "nowhere"> {
    // A contract data document (`<contract id>:data`) has no :stream meta
    const data = streamId.endsWith(":data");
    const ids = data ? [streamId] : [streamId, `${streamId}:stream`];
    try {
      const network = await this.deps.networkStreams(ids, umid);
      const needed = this.deps.consensusNeeded();
      if (network.filter((n) => n && !n.error).length < needed) {
        result.undecided++;
        return false;
      }
      const agreed = Sync.spiConsensus(network, needed);
      if (ids.some((id) => agreed.forks[id])) {
        ActiveLogger.warn(`Catch-up ${streamId}: the network disagrees on it, left alone`);
        result.forks++;
        return true;
      }
      const undecided = ids.filter((id) => !agreed.winners[id]);
      if (undecided.length) {
        result.undecided++;
        for (const id of undecided) if (agreed.abstained[id] || (await this.deps.local(id))) return false;
        return "nowhere";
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
          return true;
        }
        behind.push(winner);
      }
      if (!behind.length) {
        result.current++;
        return true;
      }

      const owner = `${this.ownerPrefix}:${++this.owner}`;
      if (!this.deps.lock([streamId], owner)) {
        // A transaction holds it; the next run
        result.undecided++;
        return false;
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
            return false;
          }
        }
      } finally {
        this.deps.unlock([streamId], owner);
      }
      result.rewritten++;
      if (!data) await this.deps.repairHistory(streamId, justStored);
      await this.deps.sleep(0);
      return true;
    } catch (error) {
      ActiveLogger.error(error, `Catch-up ${streamId} failed`);
      result.undecided++;
      return false;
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
        neighbours: () => [""],
        umidsSince: async () => ({ rows: [{ umid, timestamp: "0" }], more: false }),
        // Adopted on an earlier look: only its streams are left to settle
        held: async () => new Set(),
        absent: async () => false,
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
  /** Everything the neighbours asked listed before this (ms) is settled or owed */
  since: number;
  chain: unknown;
  network: string;
  /** When `since` was last set (ms) */
  written: number;
  /** Tried again by every run until settled */
  owed?: OwedUmid[];
  /** The catch-up left something out from this time (ms) on, noticed at `at`: only a full restore brings it */
  restoreNeeded?: { from: number; at: number };
}

export interface CatchupDriverDeps {
  /** See Catchup.run */
  run(
    since: number,
    owed: OwedUmid[],
    keep: (owed: OwedUmid[]) => Promise<void>
  ): Promise<CatchupResult | null>;
  /** Undefined only when the store says there is none. Rejects when it could not say */
  readMarker(): Promise<CatchupMarker | undefined>;
  /** Rejects unless the store said it is written: the run is then done again at the next tick */
  writeMarker(marker: CatchupMarker): Promise<void>;
  /** Time (ms) of the newest umid row older than `before`; 0 when there is none. Rejects when it could not be read */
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
   * How far behind now a row can appear (ms). Its time is the entry node's
   * clock when it received the transaction, and the votes can take a minute or
   * more after that, so the marker is never moved closer to now than this.
   * Host adds how far clocks may differ.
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
 * Every run starts at the marker, with what is owed, and moves it on to what
 * two neighbours listed to the end. This node's own newest row says nothing
 * about the ones before it: a transaction can be missed while in sync and
 * later ones committed. The marker is not written when nothing changed, and a
 * restart goes on from it.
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
    const result = await this.look(this.outSince);
    if (!result) return;
    if (!result.owed.length && (result.listed || result.capped)) {
      this.pending = false;
      this.retryStep = this.options.retryFirst;
      this.nextBackstop = this.deps.now() + this.options.backstop;
    } else {
      this.retryAt = this.deps.now() + this.retryStep;
      this.retryStep = Math.min(this.retryStep * 2, this.options.retryMax);
    }
  }

  /** In sync: look at what was listed since the last run, and again soon if anything is left */
  private async quiet(): Promise<void> {
    if (this.deps.peers() === 0) {
      this.nextBackstop = this.deps.now() + this.options.backstop;
      return;
    }
    const result = await this.look(this.deps.now());
    if (!result) return;
    this.nextBackstop = this.deps.now() + this.options.backstop;
    if (result.owed.length || !(result.listed || result.capped || result.unavailable)) {
      this.outSince = this.deps.now();
      this.pending = true;
      this.retryAt = this.deps.now() + this.retryStep;
    }
  }

  /**
   * The marker to start from. Without a time that can be used (the first
   * start, or it is too old, another network's, or later than this node's
   * clock) it is a bounded look back from this node's newest row before
   * `before`, and is written before the run, so a stop during it does not
   * start from rows its own repair wrote.
   */
  private async start(before: number): Promise<CatchupMarker> {
    const identity = this.deps.identity();
    const now = this.deps.now();
    let marker = await this.deps.readMarker();
    if (
      marker &&
      (marker.network !== identity.network || JSON.stringify(marker.chain) !== JSON.stringify(identity.chain))
    ) {
      marker = undefined;
    }
    const past = (time: unknown) => Number.isFinite(time) && (time as number) <= now;
    if (marker && past(marker.since) && past(marker.written) && now - marker.written <= this.options.markerMaxAge) {
      return marker;
    }
    const since = Math.max(0, (await this.deps.newestRowBefore(before)) - this.options.lookBack);
    const fresh = { ...marker, ...identity, since, written: now };
    await this.deps.writeMarker(fresh);
    return fresh;
  }

  /** One run from the marker, and the marker written when the run changed it */
  private async look(before: number): Promise<CatchupResult | null> {
    try {
      return await this.runFrom(await this.start(before));
    } catch (error) {
      // Without the marker read and written, going on could leave rows out: the next tick
      ActiveLogger.warn(error, "Catch-up not completed, trying again");
      return null;
    }
  }

  private async runFrom(stored: CatchupMarker): Promise<CatchupResult | null> {
    const save = async (change: Partial<CatchupMarker>) => {
      const next = { ...stored, ...change };
      if (JSON.stringify(next) === JSON.stringify(stored)) return;
      await this.deps.writeMarker(next);
      stored = next;
    };
    const started = this.deps.now();
    const { since, owed = [], restoreNeeded } = stored;
    const result = await this.deps.run(since, owed, (now) => save({ owed: now }));
    if (!result) return null;

    const change: Partial<CatchupMarker> = result.owed.length || stored.owed ? { owed: result.owed } : {};
    if (result.capped) {
      const from = Math.min(since, restoreNeeded?.from ?? since);
      change.restoreNeeded = { from, at: started };
      ActiveLogger.warn(`Catch-up left transactions out, from ${new Date(from).toISOString()}: run a full restore`);
    }
    // Over the cap the rest of the gap is the restore's: go on from this node's newest row
    const reached = result.capped
      ? await this.deps.newestRowBefore(started)
      : result.listed && !result.dropped
        ? result.reached
        : 0;
    const next = Math.min(reached, started - this.options.lateRows);
    if (next > since) Object.assign(change, { since: next, written: started });
    await save(change);
    return result;
  }
}
