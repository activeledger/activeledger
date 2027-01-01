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

import type { HybridDb } from "./hybridApi";
import { readOrFail } from "./readOrFail";

/** The most told over one connection; the hybrid connects again when it has room for more */
export const ADOPTED_MAX = 1000;
/** Rows read per call */
const PAGE = 1000;
/** A row is read once it is this old: one that took its writer a retry can come after a later one */
export const ADOPTED_SETTLE_MS = 10_000;
/** With nothing to tell, how often the place to resume from is sent */
const PLACE_EVERY_MS = 60_000;

/**
 * The transactions this node took from other nodes (a repair, a catch-up, a
 * restore), for one hybrid feed that asks for them. Each has a `umid:` row
 * without the facts an attestation is made from, so the feed has no item for
 * it. The rows are the queue: nothing else is kept, and a feed resumes from
 * the key it got to.
 */
export class AdoptedRows {
  private told = 0;
  private placeAt: number;
  private placeSent: string;

  constructor(
    private readonly events: HybridDb,
    /** `<ms>,<umid>`, "" for the start */
    private at: string,
    private readonly now: () => number = Date.now,
    /** While false nothing is read: a commit of this node's own has a row like these then */
    private readonly attesting: () => boolean = () => true
  ) {
    this.placeAt = this.now();
    this.placeSent = at;
  }

  /**
   * The next ones, and the place to resume from. Undefined when there is
   * nothing to say. `more`: this was the last over this connection.
   */
  public async next(): Promise<{ cursor: string; adopted: string[]; more?: true } | undefined> {
    if (this.told >= ADOPTED_MAX || !this.attesting()) return undefined;
    const now = this.now();
    const until = `${now - ADOPTED_SETTLE_MS},`;
    if (this.at > until) return undefined;
    const adopted: string[] = [];
    try {
      const r = await this.events.allDocs({
        startkey: `umid:${this.at}`,
        // allDocs swaps the last character for a high one, so this takes in the whole millisecond
        endkey: `umid:${until}`,
        limit: PAGE,
        include_docs: true,
      });
      for (const row of Array.isArray(r?.rows) ? r.rows : []) {
        const id: string = row._id ?? row.id;
        const key = id.slice("umid:".length);
        if (key <= this.at) continue;
        // The store answers the documents themselves, or each under `doc`
        const doc = row.doc?._id === id ? row.doc : row;
        const umid = key.split(",").slice(1).join(",");
        // Releases before 5.3.0 kept a commit's attestation in a document of its own
        if (umid && !doc.revsOut && !(await readOrFail(this.events, `attest:${umid}`))) adopted.push(umid);
        this.at = key;
        if (this.told + adopted.length >= ADOPTED_MAX) break;
      }
    } catch {
      // The rows from here on are read with the next call
    }
    this.told += adopted.length;
    const moved = this.at !== this.placeSent && now - this.placeAt >= PLACE_EVERY_MS;
    if (!adopted.length && !moved) return undefined;
    this.placeAt = now;
    this.placeSent = this.at;
    return { cursor: `umid:${this.at}`, adopted, ...(this.told >= ADOPTED_MAX ? { more: true as const } : {}) };
  }
}
