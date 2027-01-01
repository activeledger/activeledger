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
import { signatureSaved } from "./nodedelta";

/** What the other nodes were heard to say of a transaction, by reference */
export interface HeardPeers {
  /** Voted yes */
  yes: Set<string>;
  /** Committed it and reported the streams they wrote */
  saved: Set<string>;
  /** Refused it as a stream is at another position there. Not a contract's data, which is read without a lock */
  position?: Set<string>;
}

/** A transaction that ended on this node with an error, so without this node saving it */
export interface UnsavedRecord {
  /** Why, as in this node's own answer */
  error: string;
  /** A failure from before anything is written */
  certain: boolean;
  /** Ring (territorial) mode, where a contract's own reconcile can still save it */
  ring: boolean;
  unanimous: boolean;
  /** Another node's save was heard of before it ended here */
  before: boolean;
  /** Evidence was found, so it is not looked at again */
  done: boolean;
  /**
   * It came in on this node, with nothing waiting here for its streams when it
   * ended. One that waits can have run on the others first, which moves the
   * streams there and not here: a race for them, in a node that is not behind
   */
  origin?: boolean;
  /** Counted as one that says this node is behind, which is done once */
  behind?: boolean;
}

/** What a pending transaction keeps for this */
export interface UnsavedState {
  heard?: HeardPeers;
  unsaved?: UnsavedRecord;
}

/** The failures of a voting round that ended without enough votes on this node */
const NO_QUORUM = /^Failed Network Voting /;

/** A stream at another position. The same is said of a contract's data, without the positions */
const MOVED = /Stream Position Incorrect \(/;

/** Takes the votes and saves of the other nodes from a set of node responses */
export function hearPeers(held: UnsavedState | undefined, nodes: any, self: string): void {
  if (!held || !nodes || typeof nodes !== "object") return;
  for (const ref of Object.keys(nodes)) {
    const node = nodes[ref];
    if (ref === self || !node || node.early) continue;
    const moved = typeof node.error === "string" && MOVED.test(node.error);
    if (!node.vote && !moved) continue;
    const heard = (held.heard ??= { yes: new Set(), saved: new Set() });
    if (moved) (heard.position ??= new Set()).add(ref);
    if (!node.vote) continue;
    heard.yes.add(ref);
    if (node.commit === true && node.streams && !node.error) heard.saved.add(ref);
  }
}

/** The same from the signatures of what was passed to the worker, which leaves out what comes in while it commits */
export function hearSent(held: UnsavedState, sent: { [reference: string]: string } | undefined, self: string): void {
  for (const ref of Object.keys(sent ?? {})) {
    if (ref === self || !signatureSaved(sent![ref])) continue;
    const heard = (held.heard ??= { yes: new Set(), saved: new Set() });
    heard.yes.add(ref);
    heard.saved.add(ref);
  }
}

/**
 * Does it say that this node is behind? Either another node saved one refused
 * here for the state of its streams; or it came in here, passed here with the
 * positions this node gave it, and most of the other nodes (two at least, as
 * one against one tells nothing) have its streams at other positions. A client
 * that sends wrong positions is refused here too, so its reason is not `network`.
 */
export function saysBehind(reason: string | undefined, origin: boolean, heard: HeardPeers | undefined, others: () => number): boolean {
  if (reason === "state") return !!heard?.saved.size;
  const moved = heard?.position?.size ?? 0;
  return reason === "network" && origin && moved > 1 && moved * 2 > others();
}

/** The record for a transaction that has just ended with this error. Call it once the peers known by then are heard */
export function unsavedRecord(
  error: string,
  entry: Pick<ActiveDefinitions.LedgerEntry, "$broadcast" | "$unanimous">,
  heard?: HeardPeers
): UnsavedRecord {
  return {
    error,
    certain: !!entry.$broadcast && (ActiveDefinitions.VOTED_NO.test(error) || NO_QUORUM.test(error)),
    ring: !entry.$broadcast,
    unanimous: !!entry.$unanimous,
    before: !!heard?.saved.size,
    done: false,
  };
}

/** The reason on this node, short and on one line */
export function unsavedReason(unsaved: UnsavedRecord): string {
  return `Reason here: ${unsaved.error.slice(0, 300).replace(/[^\x20-\x7e]/g, " ")}`;
}

/** The log line for a transaction the others committed and this node did not save */
export function unsavedLine(umid: string, unsaved: UnsavedRecord, heard: HeardPeers, needed: number, nodes: number): string {
  return (
    `${umid}: committed by other nodes, not saved by this node. ${unsavedReason(unsaved)}. ` +
    `Heard so far: ${heard.yes.size} other node(s) voted yes, ${heard.saved.size} saved it ` +
    `(the first ${unsaved.before ? "before" : "after"} it ended here). ` +
    `Consensus needs ${needed} of ${nodes} votes`
  );
}
