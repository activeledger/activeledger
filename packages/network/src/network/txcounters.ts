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

import { ActiveProtocol } from "@activeledger/activeprotocol";

const OUTCOMES = ["committed", "failed", "refused", "missed"] as const;
const REASONS = [...ActiveProtocol.REFUSAL_REASONS, "behind"] as const;

/** Counts per minute over the last hour, and since the start: 60 slots, each used again an hour later */
class MinuteCounts<K extends string> {
  private slots: Array<{ minute: number; counts: Record<K, number> }> = [];
  private total: Record<K, number>;

  constructor(private keys: readonly K[]) {
    this.total = this.zero();
  }

  private zero(): Record<K, number> {
    return Object.fromEntries(this.keys.map((k) => [k, 0])) as Record<K, number>;
  }

  public note(key: K, now: number): void {
    const minute = Math.floor(now / 60000);
    const i = minute % 60;
    let slot = this.slots[i];
    if (!slot || slot.minute !== minute) slot = this.slots[i] = { minute, counts: this.zero() };
    slot.counts[key]++;
    this.total[key]++;
  }

  /** The minutes of the last hour that saw any, oldest first, and their sums */
  public summary(now: number) {
    const current = Math.floor(now / 60000);
    const perMinute = this.slots
      .filter((s) => s && current - s.minute < 60 && s.minute <= current)
      .sort((a, b) => a.minute - b.minute)
      .map((s) => ({ at: s.minute * 60000, ...s.counts }));
    const lastHour = this.zero();
    for (const m of perMinute) for (const k of this.keys) lastHour[k] += (m as Record<K, number>)[k];
    return { perMinute, lastHour, sinceStart: { ...this.total } };
  }
}

/**
 * Transactions per minute over the last hour, for the local status view, by
 * this node's own result. A few integer increments per transaction.
 *
 * `refused` is one this node processed and did not commit. `failed` is kept
 * at what it has always been (0: no processor reports one that way), since
 * updaters already installed undo an update when it is over their
 * `health.maxFailed`, and one refused transaction is no reason to.
 *
 * `missed` is one that other nodes reported they committed and this node did
 * not save (see unsaved.ts), counted when that is known. One this node
 * processed is in `refused` as well.
 *
 * `reasons` has the refused ones by why (see refusal.ts in the protocol
 * package); together they are `refused`. Its `behind` is apart from them:
 * those of `state` that another node reported it committed, counted when that
 * is known, also when this node has copied the result since.
 */
export class TxCounters {
  private outcomes = new MinuteCounts(OUTCOMES);
  private reasons = new MinuteCounts(REASONS);

  public note(outcome: (typeof OUTCOMES)[number], now: number = Date.now()): void {
    this.outcomes.note(outcome, now);
  }

  /** Beside note("refused"): why. Anything but a known reason is `other` */
  public noteReason(reason: unknown, now: number = Date.now()): void {
    this.reasons.note(ActiveProtocol.REFUSAL_REASONS.find((r) => r === reason) ?? "other", now);
  }

  /** One refused for `state` was committed by another node */
  public noteBehind(now: number = Date.now()): void {
    this.reasons.note("behind", now);
  }

  public summary(now: number = Date.now()) {
    return { ...this.outcomes.summary(now), reasons: this.reasons.summary(now) };
  }
}
