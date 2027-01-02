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
import { randomBytes } from "crypto";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveProtocol } from "@activeledger/activeprotocol";

/** The most refused transactions kept for the feeds; the oldest go first */
export const REJECTED_MAX = 2000;
/** The most sent in one event */
export const REJECTED_BATCH = 500;

/** One feed's place in what this node refused */
export interface RejectedReader {
  /** What was refused since the last call, and the place to resume from; undefined when nothing was */
  next(): { cursor: string; rejected: ActiveDefinitions.IRejectedNotice[] } | undefined;
  close(): void;
}

/**
 * The transactions this node refused, for the hybrids that follow it. In
 * memory only, and only while a feed that asked for them is connected:
 * otherwise `note` returns at once.
 *
 * A feed resumes by `<epoch>-<seq>`. The epoch is new with every start of the
 * node, so a place from an earlier run begins again at the oldest one held.
 */
export class RejectedNotices {
  private readonly epoch = randomBytes(6).toString("hex");
  private readonly ring: ActiveDefinitions.IRejectedNotice[] = [];
  /** The number of the newest one; the first is 1 */
  private seq = 0;
  private readers = 0;

  constructor(
    /** Asked when a feed connects (`hybridSendRejected`) */
    private readonly enabled: () => boolean = () => true,
    private readonly now: () => number = Date.now
  ) {}

  public note(umid: string, reason: unknown): void {
    if (!this.readers) return;
    this.ring[this.seq++ % REJECTED_MAX] = {
      umid,
      time: this.now(),
      class: ActiveProtocol.REFUSAL_REASONS.find((r) => r === reason) ?? "other",
    };
  }

  /** For a feed that has connected, from where it got to. Undefined when they are not sent */
  public open(from: string): RejectedReader | undefined {
    if (!this.enabled()) return undefined;
    this.readers++;
    const [epoch, seq] = from.split("-");
    const place = Number(seq);
    let at = epoch === this.epoch && Number.isInteger(place) && place >= 0 && place <= this.seq ? place : 0;
    let open = true;
    return {
      next: () => {
        if (at >= this.seq) return undefined;
        at = Math.max(at, this.seq - REJECTED_MAX);
        const rejected: ActiveDefinitions.IRejectedNotice[] = [];
        while (at < this.seq && rejected.length < REJECTED_BATCH) rejected.push(this.ring[at++ % REJECTED_MAX]);
        return { cursor: `${this.epoch}-${at}`, rejected };
      },
      close: () => {
        if (open) this.readers--;
        open = false;
      },
    };
  }
}
