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

import * as crypto from "crypto";

import { Hash } from "./hash";

/**
 * The id ($umid) a node gives a transaction that has an $expire.
 *
 * The same signed transaction should get the same id however it is wrapped, so
 * that the node can tell it has already seen it. From BUILD the id is the hash
 * of `$tx`, the part the signatures cover. Before it, the id is the hash of
 * the whole entry as it arrived (less the fields only a node sets), which is
 * kept so a network that has not yet raised its build level agrees with itself.
 *
 * @export
 * @class TransactionId
 */
export class TransactionId {
  /**
   * Build level from which the id is the hash of `$tx` alone. Named after the
   * release that introduced it (5.11.3).
   */
  public static readonly BUILD = 51103;

  /**
   * Fields that only a node sets. They mean nothing coming from a client, so
   * they are removed from what a client sends and never count towards an id.
   */
  public static readonly NODE_FIELDS = [
    "$umid",
    "$origin",
    "$remoteAddr",
    "$nodes",
    "$revs",
    "$streams",
    "$spiRetry",
    "$replaces",
    "$chain",
    "$leaderOk",
    "$leaderFwd",
    "$relay",
    "$$labelOrKey",
    "$$noreply",
  ] as const;

  /**
   * The id for an entry.
   *
   * @static
   * @param {{ $tx: unknown }} entry The entry, before the node stamps anything on it
   * @param {number} build The network's build level
   * @returns {string}
   */
  public static of(entry: { $tx: unknown }, build: number): string {
    if (build >= TransactionId.BUILD) {
      return Hash.getHash(JSON.stringify(entry.$tx));
    }
    const rest: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
    for (const field of TransactionId.NODE_FIELDS) delete rest[field];
    return Hash.getHash(JSON.stringify(rest));
  }

  /**
   * Build level from which every node can work out the id of any transaction
   * from the transaction itself, and checks it (derive, problem). Below the
   * levels kept for later, 51400 and 51500, which include it.
   */
  public static readonly DERIVED_BUILD = 51370;

  /**
   * The id of an entry from DERIVED_BUILD, worked out the same way by the
   * entry node and by every node that receives it.
   *
   * With an $expire it is the hash of `$tx`, as from BUILD. Without one, each
   * submission is a transaction of its own, so the time the entry node gave it
   * and its signatures count too. A transaction its entry node gave a new id
   * ($attempt) has the id again() makes from the first one.
   *
   * @static
   * @param {DerivedEntry} entry The entry, with its $datetime
   * @returns {string}
   */
  public static derive(entry: DerivedEntry): string {
    const first = TransactionId.first(entry);
    return entry.$attempt === undefined ? first : TransactionId.again(first, entry);
  }

  /**
   * The id a transaction is given in place of its first one: attempt 0 when it
   * was sent again with other signatures while the first was being answered,
   * 1 and up each time its entry node resends it. A resend is that node's own,
   * so the node counts; attempt 0 is the same through any node.
   *
   * @static
   * @param {string} first The transaction's first id ($replaces)
   * @param {DerivedEntry} entry The entry, with its $attempt
   * @returns {string}
   */
  public static again(first: string, entry: DerivedEntry): string {
    return Hash.getHash(
      `al:re|${first}|${entry.$attempt}|${entry.$attempt ? entry.$origin : ""}|${TransactionId.signatures(entry.$sigs)}`
    );
  }

  /**
   * Why an entry's $umid is not the id of its content, or undefined when it is.
   * Never throws: an entry whose id cannot be worked out does not have it.
   *
   * @static
   * @param {DerivedEntry} entry
   * @returns {string | undefined}
   */
  public static problem(entry: DerivedEntry): string | undefined {
    try {
      const first = TransactionId.first(entry);
      if (entry.$attempt === undefined && entry.$replaces === undefined) {
        return entry.$umid === first ? undefined : "its id is not the id of its content";
      }
      if (!Number.isSafeInteger(entry.$attempt) || (entry.$attempt as number) < 0) {
        return "it replaces an id without a valid $attempt";
      }
      if (entry.$replaces !== first) return "the id it replaces is not the id of its content";
      return entry.$umid === TransactionId.again(first, entry) ? undefined : "its id is not the id of its content";
    } catch {
      return "its id could not be worked out";
    }
  }

  private static first(entry: DerivedEntry): string {
    const tx = JSON.stringify(entry.$tx);
    return Hash.getHash(
      (entry.$tx as { $expire?: unknown }).$expire
        ? tx
        : `al:dt|${new Date(entry.$datetime as string).toISOString()}|${TransactionId.signatures(entry.$sigs)}|${tx}`
    );
  }

  /**
   * `$sigs` in one form: each key with the signatures under it. Checking a
   * signature turns `{ stream: signature }` into `{ stream: { authority:
   * signature } }`, and the entry is passed on and stored that way, so both
   * forms read the same here.
   */
  private static signatures($sigs: unknown): string {
    const sigs = ($sigs ?? {}) as Record<string, unknown>;
    const under = (value: unknown): string[] =>
      value && typeof value === "object" ? Object.values(value).flatMap(under) : [String(value)];
    return JSON.stringify(Object.keys(sigs).sort().map((key) => [key, ...under(sigs[key]).sort()]));
  }
}

/** What an id is worked out from, from TransactionId.DERIVED_BUILD */
export interface DerivedEntry {
  $tx: unknown;
  $sigs?: unknown;
  $datetime?: unknown;
  $origin?: unknown;
  $umid?: unknown;
  $replaces?: unknown;
  $attempt?: unknown;
}
