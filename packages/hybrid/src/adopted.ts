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

import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveLogger } from "@activeledger/activelogger";
import { confirmWrite } from "@activeledger/activeutilities";
import { AgreementOptions, Agreements } from "./agreement";
import type { ApplyOutcome, HybridStore } from "./types";
import type { Upstream } from "./upstream";

/**
 * The transactions the supernode this hybrid follows took from other nodes (a
 * repair, a catch-up, a restore). That supernode has no attestation for them,
 * so the feed has no item: it names them, and the other supernodes are asked.
 * One is applied when a quorum of them attests it.
 *
 * What is still to check is bounded here, and the rest stays with the
 * supernode: it names so many over one connection, and the feed connects again
 * from the same place once there is room.
 *
 * All of it is one document in the events database, `adopted-state`, so the
 * place in the feed is never saved without what was told up to there.
 */
const STATE_DOC = "adopted-state";

/** The most waiting to be checked */
export const ADOPTED_WAITING_MAX = 2000;
/** More is asked for once this few wait; a supernode names up to 1000 over one connection */
const ROOM = 1000;
/** The latest given up, kept with their reason */
export const UNRESOLVED_MAX = 500;
/** The first wait after one that could not be applied; it doubles up to RETRY_MAX_MS */
const RETRY_MS = 10_000;
const RETRY_MAX_MS = 600_000;
/**
 * Why one could not be applied, and how many times before it is given up. Each
 * is counted apart, so supernodes that were away do not use up the others.
 */
const ATTEMPTS = {
  /** No other supernode has it (minutes) */
  none: 5,
  /** Some have it, or its documents were not to be had (about an hour) */
  partly: 12,
  /** Supernodes that could make the quorum did not answer (about a day) */
  silent: 150,
};
/** Those held here already are settled without asking anyone, so many at once */
const HELD_PAGE = 100;
/** A supernode followed for the first time is asked from this long before the feed's place */
const START_BACK_MS = 600_000;
/** The longest `stop` waits for the check in progress */
const STOP_MS = 2000;

interface Waiting {
  umid: string;
  /** The upstream that named it */
  from: string;
  /** Hash of that supernode's key in the setup stream; none when it is not known which node it is */
  sender?: string;
  /** When it was named, epoch ms */
  since: number;
  /** When to ask next, epoch ms */
  due: number;
  attempts: { [why in keyof typeof ATTEMPTS]?: number };
}

/** One that was given up */
export interface UnresolvedRecord {
  umid: string;
  kind: "adopted-unresolved";
  supernode: string;
  /** When it was given up */
  at: string;
  reason: string;
}

/** As `/health` and `activehybrid status` show it */
export interface AdoptedSummary {
  /** Still to be confirmed by the other supernodes */
  waiting: number;
  /** How long the oldest of those has waited; null when none does */
  oldestSeconds: number | null;
  /** The supernode has more to name than can wait here */
  more: boolean;
  /** Applied from a quorum's attestations */
  applied: number;
  /** Held here already when they were named */
  held: number;
  /** Given up, the latest UNRESOLVED_MAX: what they changed can be missing here */
  unresolved: number;
}

export interface AdoptedOptions extends Omit<AgreementOptions, "now" | "stopped"> {
  store: Pick<HybridStore, "data" | "events">;
  /** Applies one a quorum agreed on. `ask`: a quorum's attestations of another transaction */
  apply: (
    umidDoc: any,
    agreed: ActiveDefinitions.ICommitAttestation[],
    ask: (umid: string) => Promise<ActiveDefinitions.ICommitAttestation[] | undefined>
  ) => Promise<ApplyOutcome>;
  /** True while the node applies nothing */
  paused?: () => boolean;
  /** Between two checks. Default 200 ms */
  everyMs?: number;
  /** Between two writes of the state. Default 10 s */
  saveMs?: number;
  now?: () => number;
}

export class Adopted {
  /** Where to resume from, by supernode */
  private places: { [supernode: string]: string } = {};
  private readonly waiting = new Map<string, Waiting>();
  private readonly unresolved = new Map<string, UnresolvedRecord>();
  private counts = { applied: 0, held: 0 };
  /** The supernode has more, or named more than there was room for */
  private more = false;
  /** Something was not taken: nothing after it is either, until the feed connects again */
  private full = false;
  /** Connects the feed again, from the place here */
  private again?: () => void;
  private readonly agreements: Agreements;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private changed = false;
  private savedAt = 0;
  private readonly now: () => number;

  constructor(private readonly opts: AdoptedOptions) {
    this.now = opts.now ?? Date.now;
    this.agreements = new Agreements({
      sources: opts.sources,
      context: opts.context,
      setup: opts.setup,
      now: this.now,
      stopped: () => this.stopped,
    });
  }

  /** Read what an earlier run left */
  public async load(): Promise<void> {
    const doc = await this.opts.store.events.get(STATE_DOC);
    if (doc?._id !== STATE_DOC) return;
    this.places = doc.places ?? {};
    for (const w of doc.waiting ?? []) this.waiting.set(w.umid, w);
    for (const u of doc.unresolved ?? []) this.unresolved.set(u.umid, u);
    this.counts = { ...this.counts, ...doc.counts };
  }

  public start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.opts.everyMs ?? 200);
    this.timer.unref();
  }

  /** Keeps what is still to check, the one in progress too when a node is slow to answer */
  public async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.stopped = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((r) => (timer = setTimeout(r, STOP_MS)))]);
    clearTimeout(timer);
    await this.save();
  }

  /**
   * A feed of this supernode opens: where to resume from. The first time that
   * is a little before `feedCursor`, where the items resume. `again` connects
   * that feed again.
   */
  public follow(supernode: string, feedCursor: string, again: () => void): string {
    if (this.places[supernode] === undefined) {
      const ms = Number(/^\w+:(\d+),/.exec(feedCursor)?.[1]);
      this.places[supernode] = ms > START_BACK_MS ? `umid:${ms - START_BACK_MS},` : feedCursor;
      this.changed = true;
    }
    this.again = again;
    this.more = this.full = false;
    return this.places[supernode];
  }

  /** One `adopted` event of the feed. Takes anything; never throws and never waits */
  public heard(from: Pick<Upstream, "id" | "peerKey">, event: any): void {
    if (this.full || !event || !Array.isArray(event.adopted)) return;
    const named = new Set<string>();
    for (const umid of event.adopted) {
      if (typeof umid !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(umid)) continue;
      if (this.waiting.has(umid) || this.unresolved.get(umid)?.supernode === from.id) continue;
      named.add(umid);
    }
    if (this.waiting.size + named.size > ADOPTED_WAITING_MAX) {
      this.more = this.full = true;
      return;
    }
    const now = this.now();
    const sender = this.agreements.senderOf(from);
    for (const umid of named) {
      this.waiting.set(umid, { umid, from: from.id, ...(sender ? { sender } : {}), since: now, due: now, attempts: {} });
    }
    if (typeof event.cursor === "string" && /^umid:\d{1,16},[A-Za-z0-9]{0,128}$/.test(event.cursor)) {
      this.places[from.id] = event.cursor;
    }
    if (event.more === true) this.more = true;
    this.changed = true;
  }

  /** Check the next one that is due; one at a time */
  public tick(): Promise<void> {
    this.running ??= this.step()
      .catch((e) => ActiveLogger.warn(`Checking an adopted transaction failed: ${(e as Error)?.message ?? e}`))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async step(): Promise<void> {
    if (!this.opts.paused?.()) await this.next();
    if (this.changed && !this.stopped && this.now() - this.savedAt >= (this.opts.saveMs ?? 10_000)) await this.save();
  }

  private async next(): Promise<void> {
    const now = this.now();
    let held = 0;
    for (const w of this.waiting.values()) {
      if (w.due > now) continue;
      if ((await this.opts.store.data.get(`${w.umid}:umid`))?._id) {
        this.settled(w, "held");
        if (++held >= HELD_PAGE) break;
        continue;
      }
      await this.check(w);
      break;
    }
    if (this.stopped) return;
    if (this.more && this.again && this.waiting.size <= ROOM) {
      const again = this.again;
      this.again = undefined;
      again();
    }
  }

  private async check(w: Waiting): Promise<void> {
    const answer = await this.agreements.ask(w.umid, w.from, w.sender);
    // Not asked: nothing to count
    if (!answer) return;
    if (!answer.agreed) {
      return this.later(
        w,
        answer.some ? "no quorum of the other supernodes agrees on it" : "no other supernode attests it",
        answer.silent ? "silent" : answer.some ? "partly" : "none"
      );
    }
    // The feed can have got more to apply while they were asked
    if (this.opts.paused?.()) return;
    let silent = false;
    const outcome = await this.opts.apply(answer.umidDoc, answer.agreed, async (umid) => {
      const other = await this.agreements.ask(umid, w.from, w.sender);
      if (!other) return undefined;
      if (other.agreed) return other.agreed;
      silent ||= other.silent;
      return undefined;
    });
    if (outcome.action !== "dropped") {
      ActiveLogger.debug(`${w.umid.slice(0, 12)} ${outcome.action}: ${outcome.reasons.join("; ")}`);
      return this.settled(w, "applied");
    }
    if (this.stopped) return;
    this.later(w, outcome.reasons.join("; "), silent ? "silent" : "partly");
  }

  private settled(w: Waiting, as: "applied" | "held"): void {
    this.counts[as]++;
    this.waiting.delete(w.umid);
    // Given up before, when another supernode named it
    this.unresolved.delete(w.umid);
    this.changed = true;
  }

  /** Ask again after a while, or give up after so many times */
  private later(w: Waiting, reason: string, why: keyof typeof ATTEMPTS): void {
    this.waiting.delete(w.umid);
    this.changed = true;
    const attempts = (w.attempts[why] ?? 0) + 1;
    w.attempts[why] = attempts;
    const now = this.now();
    if (attempts < ATTEMPTS[why]) {
      w.due = now + Math.min(RETRY_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
      this.waiting.set(w.umid, w);
      return;
    }
    ActiveLogger.warn(`${w.umid} was adopted by ${w.from} and is not applied here: ${reason}`);
    this.unresolved.delete(w.umid);
    this.unresolved.set(w.umid, { umid: w.umid, kind: "adopted-unresolved", supernode: w.from, at: new Date(now).toISOString(), reason });
    if (this.unresolved.size > UNRESOLVED_MAX) this.unresolved.delete(this.unresolved.keys().next().value as string);
  }

  public summary(): AdoptedSummary {
    let oldest = Infinity;
    for (const w of this.waiting.values()) oldest = Math.min(oldest, w.since);
    return {
      waiting: this.waiting.size,
      oldestSeconds: this.waiting.size ? Math.max(0, Math.floor((this.now() - oldest) / 1000)) : null,
      more: this.more,
      ...this.counts,
      unresolved: this.unresolved.size,
    };
  }

  /** The latest given up at or after `since` (epoch ms); `umid`: that one only */
  public listUnresolved({ since = 0, umid }: { since?: number; umid?: string } = {}): UnresolvedRecord[] {
    return [...this.unresolved.values()].filter(
      (u) => Date.parse(u.at) >= since && (umid === undefined || u.umid === umid)
    );
  }

  private async save(): Promise<void> {
    if (!this.changed) return;
    this.changed = false;
    this.savedAt = this.now();
    try {
      const { events } = this.opts.store;
      const before = await events.get(STATE_DOC);
      const doc = {
        _id: STATE_DOC,
        ...(before?._id === STATE_DOC ? { _rev: before._rev } : {}),
        places: this.places,
        waiting: [...this.waiting.values()],
        unresolved: [...this.unresolved.values()],
        counts: this.counts,
      };
      await confirmWrite(() => events.put(doc), { what: "State of adopted transactions" });
    } catch (e) {
      this.changed = true;
      ActiveLogger.warn((e as Error).message);
    }
  }
}

/** As text below the state in `status`; nothing when none waits and none was given up */
export function adoptedLines(s: AdoptedSummary | undefined): string[] {
  if (!s || !(s.waiting || s.more || s.unresolved)) return [];
  const parts = [
    (s.waiting || s.more) &&
      `${s.waiting} waiting${s.oldestSeconds === null ? "" : ` (the oldest ${s.oldestSeconds}s)`}${s.more ? ", more to come" : ""}`,
    s.unresolved && `${s.unresolved} not confirmed (see divergences)`,
  ].filter(Boolean);
  return [`adopted by the supernode: ${parts.join("; ")}`];
}
