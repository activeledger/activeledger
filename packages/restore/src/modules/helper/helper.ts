/*
 * MIT License (MIT)
 * Copyright (c) 2019 Activeledger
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
import { bulkWriteFailed, spiConsensus, STORE_TIMEOUT_S } from "@activeledger/activesync";
import { Provider } from "../provider/provider";
import {
  IConsensusData,
  IStreamInformation
} from "../../interfaces/quick-restore.interface";

/**
 * Helper class providing useful functions used by all restoration class files
 *
 * @export
 * @class Helper
 */
export class Helper {
  public static verbose: boolean = false;

  /**
   * Output function that outputs when verbose is set to true
   *
   * @static
   * @param {string} message
   * @param {*} [other]
   */
  public static output(message: string, other?: any): void {
    if (Helper.verbose) {
      other ? ActiveLogger.info(other, message) : ActiveLogger.info(message);
    }
  }

  /**
   * Returns the number of nodes in the network (neighbours in neighbourhood)
   *
   * @static
   * @returns boolean
   */
  public static getNeighbourCount = (dontIncludeSelf: boolean) =>
    dontIncludeSelf ? Provider.neighbourCount - 1 : Provider.neighbourCount;

  /**
   * Returns the state of consensus based on the votes provided.
   *
   * @static
   * @returns boolean
   */
  public static metConsensus = (
    votes: number,
    dontIncludeSelf: boolean = false
  ) =>
    (votes / Helper.getNeighbourCount(dontIncludeSelf)) * 100 >=
    Provider.consensusReachedAmount;

  /**
   * Votes a revision needs, counted over the other nodes' answers. This is
   * the calculation SPI makes on a running node: the consensus percentage of
   * every node, less one for this node, rounded up. The less one is what lets
   * a network split exactly 50/50 reach a decision, and restore has to agree
   * with SPI about what a majority is.
   *
   * @static
   * @returns number
   */
  public static votesNeeded = (): number => {
    const nodes = Helper.getNeighbourCount(false);
    if (!(nodes > 0)) return Infinity;
    const needed = Math.max(
      1,
      Math.ceil((Provider.consensusReachedAmount / 100) * nodes - 1)
    );
    // No usable consensus setting or neighbourhood: nothing can be a majority
    return Number.isFinite(needed) && needed > 0 ? needed : Infinity;
  };

  /**
   * The revision of each stream the nodes agree on. One vote per node per
   * stream, and the same tally the network uses for SPI (spiConsensus), so
   * restore and SPI cannot disagree about what the majority holds. A
   * revision that does not reach `needed` is left out and the node keeps
   * what it has.
   *
   * @static
   * @param {IStreamInformation[]} nodes one entry per node that answered
   * @param {number} needed votes to carry a revision
   * @returns {IConsensusData[]}
   */
  public static majority(
    nodes: IStreamInformation[],
    needed: number
  ): IConsensusData[] {
    const answers = nodes.map((n) =>
      (Array.isArray(n?.streams) ? n.streams : [])
        // Volatile is per node and is made again by the contract that sets
        // it, so it is never synced
        .filter((s) => s && s.id && s.id !== "undefined" && s.rev && !String(s.id).endsWith(":volatile"))
        .map((s) => ({ _id: s.id, _rev: s.rev }))
    );
    const { winners } = spiConsensus(answers, needed);
    return Object.keys(winners).map((stream) => ({
      stream,
      revision: winners[stream].rev
    }));
  }

  /**
   * Replays every event a restored transaction's contract raised, into
   * this node's own events database - shared by both restore paths
   * (interagent.ts's per-error insertUmid(), and quick-restore.ts's bulk
   * catch-up), since a node restoring a umid it never ran itself would
   * otherwise never see events its own commit() never actually executed.
   *
   * Reuses each event's original _id (embeds the umid + a per-transaction
   * counter, see EventEngine.emit()) rather than minting a new one - the
   * write is then naturally idempotent if this ever runs twice for the
   * same umid, and any subscriber tracking Last-Event-ID sees the same
   * event identity a node that ran the transaction itself would have
   * produced.
   *
   * @static
   * @param {*} umidDoc
   * @returns {Promise<number>} how many events were not saved
   */
  public static async replayEvents(umidDoc: any): Promise<number> {
    const events = umidDoc?.events;
    if (!Array.isArray(events) || !events.length) {
      return 0;
    }

    let failed = 0;
    // Each event has its own unique _id and no ordering dependency on the
    // others, so these can run concurrently instead of serially - same
    // catch-and-continue-on-failure behavior per event, just not one at a
    // time.
    await Promise.all(
      events.map(async (event) => {
        let failure: unknown;
        try {
          failure = await Provider.eventDatabase.post(event, STORE_TIMEOUT_S);
          if (!bulkWriteFailed(failure)) return;
        } catch (error) {
          failure = error;
        }
        failed++;
        ActiveLogger.error(
          failure ?? "no answer",
          `Failed to replay event ${event?._id} for restored UMID ${umidDoc?.umid?.$umid || umidDoc?._id}`
        );
      })
    );
    return failed;
  }
}
