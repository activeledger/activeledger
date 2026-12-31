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
import { ActiveCrypto } from "@activeledger/activecrypto";
import { bulkWriteFailed, previousUmidFor } from "./spi";

/**
 * The answers other nodes give. Transport-agnostic: a supernode asks its
 * neighbourhood over HTTP, a hybrid asks supernodes and peers over HTTP or P2P.
 */
export interface PeerSource {
  /** Every reachable peer's `<umid>:umid` document; a peer that cannot answer is left out or empty */
  umid(umid: string): Promise<any[]>;
}

/** The local copy of the ledger, as much of ActiveDSConnect as sync needs */
export interface SyncStore {
  get(id: string, options?: any, timeout?: number): Promise<any>;
  bulkDocs(docs: any[], options?: { new_edits: boolean; force_rev?: string }, timeout?: number): Promise<any>;
}

export interface SyncContext {
  store: SyncStore;
  /** The events database */
  events: { post(doc: any, timeout?: number): Promise<any> };
  peers: PeerSource;
  /** How far back one walk goes. Default 100 */
  walkLimit?: number;
  /** Pause between hops. Default 50ms */
  hopDelayMs?: number;
  /**
   * Keep walking through umids that are already held, instead of stopping at
   * the first one. A held umid is only read, never fetched or replayed. For a
   * full restore, which has to find a gap in the middle of a chain; SPI keeps
   * the default because it is repairing the newest hops.
   */
  continuePastHeld?: boolean;
  /**
   * Umids the same repair stored before the walk. Holding one of these says
   * nothing about the umids before it, so the walk goes on through it.
   */
  justStored?: Set<string>;
  /**
   * How many nodes must give the identical document before it is adopted.
   * Default 1, which is what SPI has always done. A restore looks for the
   * umids a majority no longer holds, so it cannot ask for a majority, but it
   * can ask for more than one.
   */
  minAgree?: number;
  /** How documents are held to their id, see idCheckMode. Unset: not at all */
  idCheck?: IdCheckMode;
  /**
   * Writes an adopted umid's index row, and is waited for. For a restore,
   * which counts them and ends its process when it is done. Unset, the row is
   * posted (postIndexRow) without waiting: a node's repair can be holding
   * streams while it adopts.
   */
  indexRow?: (umid: string) => Promise<unknown>;
  /** Called with each umid document this node has just written, so the host can remember it */
  onAdopted?: (umid: string, doc: any) => void;
}

/** What a node does with a transaction whose id is not the id of its content */
export type IdCheckMode = "log" | "enforce";

/**
 * The transaction id check in force (`security.transactionIdCheck`), or
 * undefined below the build level it comes with. Anything but "enforce" logs.
 */
export function idCheckMode(build: number, security: any): IdCheckMode | undefined {
  if (!(build >= ActiveCrypto.TransactionId.DERIVED_BUILD)) return undefined;
  return security?.transactionIdCheck === "enforce" ? "enforce" : "log";
}

/**
 * The answers for one umid document that may be chosen from.
 *
 * An answer whose id is the id of its content is preferred to one whose is not.
 * A document from before the network's build was raised can have an id that
 * cannot be worked out again, and is still history a node may be missing: when
 * no answer's id can be, two nodes must give the same transaction if two or
 * more answered. "log" only says what "enforce" would leave out.
 */
export function answersForId(answers: any[], umid: string, mode?: IdCheckMode): any[] {
  if (!mode) return answers;
  let kept = answers.filter((answer) => !ActiveCrypto.TransactionId.problem(answer.umid));
  if (!kept.length && answers.length > 1) {
    const same = new Map<string, any[]>();
    for (const answer of answers) {
      const tx = JSON.stringify(answer.umid.$tx);
      same.set(tx, [...(same.get(tx) ?? []), answer]);
    }
    kept = [...same.values()].sort((a, b) => b.length - a.length)[0];
    if (kept.length < 2) kept = [];
  } else if (!kept.length) {
    return answers;
  }
  if (kept.length === answers.length) return answers;
  ActiveLogger.warn(
    `Transaction id check: ${answers.length - kept.length} of ${answers.length} documents for ${umid} ${
      mode === "enforce" ? "not used" : "would not be used with security.transactionIdCheck \"enforce\""
    }`
  );
  return mode === "enforce" ? kept : answers;
}

export const UMID_WALK_LIMIT = 100;
export const UMID_WALK_HOP_DELAY_MS = 50;

/**
 * Fetch a transaction's umid document from the network and adopt it,
 * replaying the events it carried.
 *
 * SPI rewrites a node's STATE. The umid of the transaction that produced
 * that state, and the events its contract raised, are separate documents
 * this node never wrote because it never ran that commit. Until now the
 * only thing that backfilled them was activerestore's interagent, driven
 * by the 950 error document SPI writes - so the repair depended on a
 * whole second process being alive. That process was disabled outright
 * on any node set up on a non-default port, and has been observed dead
 * for days in production. Neither shows up as a fault: state converges,
 * the node looks healthy, and only the event feed quietly stops.
 *
 * Doing it here removes that dependency for the common case. The 950 is
 * still written, so a durable retry survives a crash or an unreachable
 * peer - restore then finds the work already done (its own
 * verifyUmidNotFound check) and marks it processed. Belt and braces,
 * with no double write.
 *
 * Safe from the network layer in a way stream repair is not: umid and
 * event documents are append-only and keyed by umid, so no transaction
 * ever rewrites one and there is nothing to race. That is exactly the
 * argument interagent gives for why it must NOT repair streams from
 * outside the Locker protocol, and it does not apply here.
 *
 * @static
 * @param {SyncContext} ctx
 * @param {string} umid
 * @returns {Promise<boolean>} true if the umid is now present locally
 */
export async function backfillUmid(
  ctx: SyncContext,
  umid: string
): Promise<boolean> {
  if (!umid) {
    return false;
  }

  // The deferred non-origin repair and a history walk can reach the same umid
  // before either has written it, and each would adopt it and index it. One
  // adoption at a time per umid per store; a second caller shares its answer.
  // A partially built host has no store to key on; adopt as before
  if (!ctx.store || typeof ctx.store !== "object") return adoptUmid(ctx, umid);
  let running = adoptions.get(ctx.store);
  if (!running) adoptions.set(ctx.store, (running = new Map()));
  const inFlight = running.get(umid);
  if (inFlight) return inFlight;
  const adopting = adoptUmid(ctx, umid).finally(() => running!.delete(umid));
  running.set(umid, adopting);
  return adopting;
}

/** Adoptions running now, by store then umid, so the same umid is never adopted twice at once */
const adoptions = new WeakMap<SyncStore, Map<string, Promise<boolean>>>();

async function adoptUmid(ctx: SyncContext, umid: string): Promise<boolean> {

  // Already have the umid? Still replay its events before returning.
  //
  // Holding the umid does NOT imply holding its events: they are separate
  // documents written by separate paths, and EventEngine.emit() is
  // fire-and-forget, so an event write can fail silently while the umid
  // lands. An earlier version of this returned here, and a node was
  // observed holding umid=true with events=0/1 - correct history, empty
  // feed, and no error anywhere to say so.
  //
  // Safe to repeat, because each event keeps its original _id, so this is
  // idempotent by construction. That is also what makes running both this
  // and restore over the same 950 harmless.
  try {
    const local = await readHeld(ctx.store, `${umid}:umid`);
    if (local) {
      await replaySpiEvents(ctx, local);
      return true;
    }
  } catch (error) {
    // It may be held, and adopting it again would list it twice
    ActiveLogger.error(error, `SPI UMID ${umid} - left for restore`);
    return false;
  }

  let responses: any[];
  try {
    responses = await ctx.peers.umid(umid);
  } catch {
    ActiveLogger.warn(`SPI UMID ${umid} - could not reach the network`);
    return false;
  }

  // Group identical answers and take the most supported, rather than
  // trusting whichever node replied first. Hashing the whole document
  // means two nodes only agree if they agree on the events too.
  const grouped: { [hash: string]: { count: number; doc: any } } = {};
  // It has to be the document that was asked for. A peer answering with a
  // different transaction's umid is not an answer.
  const answers = answersForId(
    responses.filter(
      (response) =>
        response?.umid?.$umid &&
        response.umid.$umid === umid &&
        response._id === `${umid}:umid`
    ),
    umid,
    ctx.idCheck
  );
  for (let i = answers.length; i--; ) {
    const response = answers[i];
    const hash = ActiveCrypto.Hash.getHash(JSON.stringify(response));
    grouped[hash]
      ? grouped[hash].count++
      : (grouped[hash] = { count: 1, doc: response });
  }

  const hashes = Object.keys(grouped);
  if (!hashes.length) {
    ActiveLogger.warn(`SPI UMID ${umid} - no node could supply it`);
    return false;
  }

  const best = grouped[hashes.sort((a, b) => grouped[b].count - grouped[a].count)[0]];
  const winner = best.doc;
  const needed = Math.max(1, ctx.minAgree ?? 1);
  if (best.count < needed) {
    ActiveLogger.warn(
      `SPI UMID ${umid} - only ${best.count} node(s) gave the same document, ${needed} needed`
    );
    return false;
  }
  if (best.count === 1 && responses.length > 1) {
    ActiveLogger.warn(`SPI UMID ${umid} - adopted on the word of a single node`);
  }

  try {
    await writeMissing(ctx.store, winner);
  } catch (error) {
    ActiveLogger.error(error, `SPI UMID ${umid} - write failed, left for restore`);
    return false;
  }

  ActiveLogger.warn(`SPI UMID ADDED ${umid}`);
  try {
    ctx.onAdopted?.(umid, winner);
  } catch {
    // Telling the host must never undo an adoption
  }
  if (ctx.indexRow) await ctx.indexRow(umid);
  else void postIndexRow(ctx.events, umid);
  await replaySpiEvents(ctx, winner);
  return true;
}

/** Pause before each retry of a read or write here; it is attempted length + 1 times */
const STORE_RETRY_DELAYS_MS = [100, 400, 1000];

/** Seconds one read or write may take before it counts as failed, as StreamUpdater.SAVE_TIMEOUT_S */
export const STORE_TIMEOUT_S = 30;

/**
 * A document this node holds, or undefined when the store says it has none.
 *
 * The store answers a missing document with { notFound: true }. A dropped
 * connection arrives as null and a store error as its body, and neither says
 * the document is missing: the read is tried again, and rejects when it still
 * has no answer. A store that throws is taken to mean missing.
 */
export async function readHeld(store: Pick<SyncStore, "get">, id: string): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    let answer: any;
    try {
      answer = await store.get(id, undefined, STORE_TIMEOUT_S);
    } catch {
      return undefined;
    }
    if (answer?._id) return answer;
    if (answer?.notFound) return undefined;
    if (attempt >= STORE_RETRY_DELAYS_MS.length) {
      throw new Error(`${id} could not be read from the store`);
    }
    await new Promise((resolve) => setTimeout(resolve, STORE_RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * Adds a document this node does not have, keeping the network's revision
 * (new_edits false). Resolves once it is held, rejects when every attempt
 * failed.
 *
 * A write whose answer was lost may have landed, so the document is read back
 * before the write is sent again. Sending it again unread could give the held
 * document a new revision: LevelMe makes one when the content's md5 is not the
 * one in the network's revision.
 */
export async function writeMissing(store: SyncStore, doc: any): Promise<void> {
  let send = true;
  let failure: unknown;
  for (let attempt = 0; ; attempt++) {
    if (send) {
      try {
        failure = await store.bulkDocs([doc], { new_edits: false }, STORE_TIMEOUT_S);
        if (!bulkWriteFailed(failure)) return;
      } catch (error) {
        failure = error;
      }
    }
    let held: any;
    try {
      held = await store.get(doc._id, undefined, STORE_TIMEOUT_S);
    } catch {
      held = { notFound: true };
    }
    if (held?._id && held._rev === doc._rev) return;
    // Another revision is not ours to replace
    if (held?._id || attempt >= STORE_RETRY_DELAYS_MS.length) {
      if (failure instanceof Error) throw failure;
      throw new Error(`Write of ${doc._id} was not confirmed by the store`);
    }
    send = !!held?.notFound;
    await new Promise((resolve) => setTimeout(resolve, STORE_RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * Add the `umid:<ms>,<umid>` row the `umids` / `transactions` routes list,
 * for a umid this node has just adopted.
 *
 * A node that committed the transaction itself writes that row. One that
 * adopted the umid never did, so the umid was held but missing from the
 * listing, and restore skips a umid that is already held. Keyed by WRITE
 * time, as restore keys the row it writes for a umid it fetches: the events
 * database is node-local and outside consensus, and the umid document carries
 * the transaction's own `$datetime`. A consumer reading on from a recent row
 * normally finds a write-time key ahead of its cursor, where a `$datetime` key
 * would be behind it. That is not certain: the key is the time of the first
 * attempt and is kept for the retries, so a row that needed them can land
 * behind a cursor that has moved on meanwhile.
 *
 * Only called after the umid document landed, and only for a umid that was
 * not held, so a repeat pass adds no second row. Only { ok: true } is a write
 * (see bulkWriteFailed), anything else is retried under the same id, so a row
 * that landed but whose answer was lost is not doubled. A row that still fails
 * is logged and does not undo the adoption.
 *
 * On a node nothing waits for this, at shutdown either: a row still being
 * retried when the process ends is lost (StreamUpdater.flushEventPosts waits
 * only for the rows of commits).
 *
 * @returns {Promise<boolean>} true once the store confirmed the row. Never rejects
 */
export async function postIndexRow(events: SyncContext["events"], umid: string): Promise<boolean> {
  const _id = `umid:${Date.now()},${umid}`;
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    try {
      failure = await events.post({ _id }, STORE_TIMEOUT_S);
      if (!bulkWriteFailed(failure)) return true;
    } catch (error) {
      failure = error;
    }
    if (attempt >= STORE_RETRY_DELAYS_MS.length) {
      ActiveLogger.error({ umid, failure }, `index row ${_id} not written`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, STORE_RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * The events of a umid document that are its transaction's own: EventEngine
 * gives every event the id `event:<ms>-<n>,<umid>`. A row under any other id
 * is not an event of this transaction and is not written.
 */
export function eventsOf(umidDoc: any): any[] {
  const events = umidDoc?.events;
  if (!Array.isArray(events) || !events.length) return [];
  const umid = umidDoc.umid?.$umid ?? String(umidDoc._id ?? "").replace(/:umid$/, "");
  const own = events.filter(
    (event) => typeof event?._id === "string" && event._id.startsWith("event:") && umid && event._id.endsWith(`,${umid}`)
  );
  if (own.length < events.length) {
    ActiveLogger.warn(`UMID ${umid} - ${events.length - own.length} row(s) without an event id of it not written`);
  }
  return own;
}

/**
 * Replay the events a backfilled umid carried.
 *
 * Reuses each event's original _id rather than minting a new one, so a
 * second attempt is idempotent and a subscriber tracking Last-Event-ID
 * sees the same identity a node that ran the transaction itself would
 * have produced.
 *
 * One event failing must not cost the others or the umid - the umid is
 * already written by this point, and a missing event is recoverable
 * where a lost umid is not. Only { ok: true } is a write (bulkWriteFailed).
 *
 * @private
 * @static
 */
export async function replaySpiEvents(
  ctx: SyncContext,
  umidDoc: any
): Promise<void> {
  const events = eventsOf(umidDoc);
  if (!events.length) {
    return;
  }

  let replayed = 0;
  await Promise.all(
    events.map(async (event: any) => {
      let failure: unknown;
      try {
        failure = await ctx.events.post(event);
        if (!bulkWriteFailed(failure)) {
          replayed++;
          return;
        }
      } catch (error) {
        failure = error;
      }
      ActiveLogger.error(
        failure ?? "no answer",
        `SPI UMID ${umidDoc?.umid?.$umid} - failed to replay event ${event?._id}`
      );
    })
  );
  if (replayed) {
    ActiveLogger.warn(
      `SPI UMID ${umidDoc?.umid?.$umid} - replayed ${replayed} event(s)`
    );
  }
}

/**
 * Recover every umid a stream is missing, by walking its history
 * backwards.
 *
 * SPI can adopt a stream's current revision, but that leaves a node with
 * correct state and no record of how it got there - no umids, and none
 * of the events those transactions raised. backfillUmid() fixes the most
 * recent one, because the :stream meta names it. Everything before that
 * was unreachable: nothing could enumerate what had been skipped.
 *
 * It can now, because each umid records what it replaced. refStreams
 * .updated carries `prev` per stream - the umid that transaction
 * superseded - so the history is a linked list walked one hop at a time:
 *
 *   :stream meta  ->  umid U0  --prev-->  U1  --prev-->  U2  ...
 *
 * The alternative was a list of transactions per stream, which is what
 * meta.txs was and why it was abandoned: it grew without limit on any
 * busy stream. A backward pointer is one field per stream per
 * transaction whatever the history length, and this walk fetches only
 * the hops actually missing rather than scanning a global index and
 * discarding almost all of it.
 *
 * Stops at the first umid already held (the common case is one or two
 * hops), at a creation, at a broken chain, or at UMID_WALK_LIMIT.
 *
 * @static
 * @param {SyncContext} ctx
 * @param {string} streamId the stream being repaired
 * @param {string} fromUmid the network's current umid for that stream
 * @returns {Promise<{ recovered: string[]; stoppedAt: string }>}
 */
export async function walkUmidHistory(
  ctx: SyncContext,
  streamId: string,
  fromUmid: string
): Promise<{
  recovered: string[];
  stoppedAt: string;
  /**
   * True when the walk ran out of history to recover rather than out of
   * road - it reached a umid already held, or the creation of the stream.
   * Anything else left history behind, and the caller has to decide what
   * to do about that. Returned as a flag rather than left for the caller
   * to match on stoppedAt's prose, which is written for humans.
   */
  complete: boolean;
  /** The umid it could not get past, when it did not finish. */
  frontier?: string;
}> {
  const walkLimit = ctx.walkLimit ?? UMID_WALK_LIMIT;
  const hopDelayMs = ctx.hopDelayMs ?? UMID_WALK_HOP_DELAY_MS;
  const recovered: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = fromUmid;

  while (cursor) {
    if (seen.has(cursor)) {
      // A chain should never loop. If one does, stop rather than spin -
      // and say so, because it means something upstream is wrong.
      return { recovered, stoppedAt: "loop detected", complete: false, frontier: cursor };
    }
    seen.add(cursor);

    if (recovered.length >= walkLimit) {
      ActiveLogger.warn(
        `SPI WALK ${streamId} - stopped at ${walkLimit}, a full restore is the right tool from here`
      );
      return { recovered, stoppedAt: "limit reached", complete: false, frontier: cursor };
    }

    // Do we already have it? Everything before it is here too, because a
    // node only gains umids by walking this same chain or by committing
    // in order - so this is where the walk stops, and it is what keeps
    // the common case cheap.
    let held = false;
    try {
      const local = await ctx.store.get(`${cursor}:umid`);
      held = !!(local && local._id);
    } catch {
      held = false;
    }

    if (held && (ctx.continuePastHeld || ctx.justStored?.has(cursor))) {
      let local: any;
      try {
        local = await readHeld(ctx.store, `${cursor}:umid`);
        if (!local) throw new Error("gone");
      } catch {
        return { recovered, stoppedAt: "held umid could not be read", complete: false, frontier: cursor };
      }
      cursor = previousUmidFor(local, streamId);
      continue;
    }

    // Call backfillUmid even when held, and stop afterwards rather than
    // before. Holding the umid does NOT imply holding its events - they
    // are separate documents and EventEngine.emit() is fire-and-forget,
    // so an event can be missing under a umid that is present. An earlier
    // version of this returned on `held` without calling through, which
    // silently removed the replay that ran before the walk existed.
    // Replaying is idempotent (events keep their original _id), so the
    // one extra pass at the terminus costs nothing but closes that hole.
    const ok = await backfillUmid(ctx, cursor);
    if (!ok) {
      return { recovered, stoppedAt: `could not recover ${cursor}`, complete: false, frontier: cursor };
    }
    if (held) {
      return { recovered, stoppedAt: "reached a umid already held", complete: true };
    }
    recovered.push(cursor);

    // Read the hop we just adopted to find the one before it.
    let doc: any;
    try {
      doc = await readHeld(ctx.store, `${cursor}:umid`);
      if (!doc) throw new Error("gone");
    } catch {
      return { recovered, stoppedAt: "adopted umid could not be read back", complete: false, frontier: cursor };
    }

    cursor = previousUmidFor(doc, streamId);

    // Deliberately after a successful hop, not before the first one: a
    // walk with nothing to do costs nothing at all, and the common case
    // is exactly that.
    if (cursor) {
      await new Promise((resolve) =>
        setTimeout(resolve, hopDelayMs)
      );
    }
  }

  return { recovered, stoppedAt: "start of stream", complete: true };
}
