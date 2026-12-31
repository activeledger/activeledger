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

type Outcome = "committed" | "failed" | "refused" | "missed";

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
 */
export class TxCounters {
  private slots: Array<{ minute: number } & Record<Outcome, number>> = [];
  private total = { committed: 0, failed: 0, refused: 0, missed: 0 };

  public note(outcome: Outcome, now: number = Date.now()): void {
    const minute = Math.floor(now / 60000);
    const i = minute % 60;
    let slot = this.slots[i];
    if (!slot || slot.minute !== minute) {
      slot = this.slots[i] = { minute, committed: 0, failed: 0, refused: 0, missed: 0 };
    }
    slot[outcome]++;
    this.total[outcome]++;
  }

  /** The minutes of the last hour that saw any, oldest first, and their sums */
  public summary(now: number = Date.now()) {
    const current = Math.floor(now / 60000);
    const perMinute = this.slots
      .filter((s) => s && current - s.minute < 60 && s.minute <= current)
      .sort((a, b) => a.minute - b.minute)
      .map((s) => ({ at: s.minute * 60000, committed: s.committed, failed: s.failed, refused: s.refused, missed: s.missed }));
    return {
      perMinute,
      lastHour: perMinute.reduce(
        (sum, s) => ({ committed: sum.committed + s.committed, failed: sum.failed + s.failed, refused: sum.refused + s.refused, missed: sum.missed + s.missed }),
        { committed: 0, failed: 0, refused: 0, missed: 0 }
      ),
      sinceStart: { ...this.total },
    };
  }
}
