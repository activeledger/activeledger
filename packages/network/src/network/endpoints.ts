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

import {
  ActiveOptions,
  ActiveDSConnect,
  ActiveGZip,
  ActiveCacheManager,
  ActiveChain,
} from "@activeledger/activeoptions";
import * as fs from "fs";
import * as path from "path";
import { ActiveClone, WRITE_TIMEOUT_S, confirmWrite } from "@activeledger/activeutilities";
import { ActiveLogger, ActiveTiming } from "@activeledger/activelogger";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import * as Sync from "@activeledger/activesync";
import { Host } from "./host";
import { Home, leaderStreams } from "./home";
import { Maintain } from "./maintain";
import { Neighbour } from "./neighbour";
import { isLoopback } from "./hybridAdmin";
import { HybridApi } from "./hybridApi";
import { IStreams } from "@activeledger/activedefinitions/lib/definitions";
import { Locker } from "./locker";
import { addressGroup } from "@activeledger/activep2p";

const MAX_COUNTERS = 10;

/** The longest a transaction waits before it is sent again */
const RESEND_MAX_DELAY_MS = 1000;

/**
 * Endpoints used to manage Network Neighbourhood
 * TODO convert host.Knock to local calls.
 *
 * @export
 * @class Endpoints
 */
/** Most addresses the encrypted request limit keeps a bucket for */
const MAX_DECRYPT_ADDRESSES = 4096;

/** How many times the per-address rate the shared bucket allows */
const DECRYPT_OVERFLOW_FACTOR = 4;

/** Most transactions of one $multi request, unless security.maxBatchTransactions says otherwise */
const MAX_BATCH_TRANSACTIONS = 100;

interface DecryptBucket {
  tokens: number;
  at: number;
  burst: number;
  perSecond: number;
}

/** The buckets of one per-address limit, and its shared overflow bucket */
interface BucketTable {
  table: Map<string, DecryptBucket>;
  overflow?: DecryptBucket;
}

/** A setting that is a positive finite number, else the fallback */
const positive = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

export class Endpoints {
  /** RSA blocks each non-neighbour address may still have decrypted */
  private static decryptBuckets: BucketTable = { table: new Map() };

  /** Hello answers each address that is not a known neighbour may still get */
  private static helloBuckets: BucketTable = { table: new Map() };

  /** Hello answers all callers that are not known neighbours may still get together */
  private static helloGlobal: BucketTable = { table: new Map() };

  /**
   * The plaintext limit of an encrypted request from a client or any other
   * sender that is not a checked neighbour: security.maxEncryptedBodyBytes,
   * 128 KiB unless set
   *
   * @static
   * @returns {number}
   */
  public static clientDecryptLimit(): number {
    return ActiveCrypto.KeyPair.decryptLimit(
      ActiveOptions.get<any>("security", {})?.maxEncryptedBodyBytes,
      128 * 1024
    );
  }

  /**
   * How many RSA blocks a ciphertext asks for: its "|" separated parts,
   * counted without decrypting anything. The same string is then given to
   * decrypt(), which splits it the same way.
   *
   * @static
   * @param {string} cipher
   * @returns {number}
   */
  public static decryptBlocks(cipher: string): number {
    let blocks = 1;
    for (let i = cipher.indexOf("|"); i !== -1; i = cipher.indexOf("|", i + 1)) blocks++;
    return blocks;
  }

  /**
   * Clear the encrypted request limit (tests)
   *
   * @static
   */
  public static resetDecryptLimit(): void {
    Endpoints.decryptBuckets = { table: new Map() };
  }

  /**
   * Clear the hello limit (tests)
   *
   * @static
   */
  public static resetHelloLimit(): void {
    Endpoints.helloBuckets = { table: new Map() };
    Endpoints.helloGlobal = { table: new Map() };
  }

  /**
   * Take one hello answer for a caller that is not a known neighbour. From
   * the caller's address: security.helloBurst at once (default 60), then
   * security.helloRate more each second (default 10), with the same
   * per-address buckets as the encrypted request limit (see takeToken). Then
   * from one bucket shared by all such callers, security.helloGlobalRate a
   * second (default 200, the same at once); when that refuses, the address
   * gets its token back, so a caller refused by its own allowance never uses
   * the shared one. A request without an address (its connection already
   * closed) is counted by the shared bucket only.
   *
   * @static
   * @param {string} [remoteAddr]
   * @returns {boolean} false when the caller has to wait
   */
  public static takeHelloToken(remoteAddr?: string): boolean {
    const security = ActiveOptions.get<any>("security", {}) || {};
    const global = positive(security.helloGlobalRate, 200);
    if (
      remoteAddr &&
      !Endpoints.takeToken(
        Endpoints.helloBuckets,
        remoteAddr,
        1,
        positive(security.helloBurst, 60),
        positive(security.helloRate, 10)
      )
    ) {
      return false;
    }
    if (Endpoints.takeToken(Endpoints.helloGlobal, "all", 1, global, global)) return true;
    if (remoteAddr) {
      const buckets = Endpoints.helloBuckets;
      const bucket = buckets.table.get(addressGroup(remoteAddr)) ?? buckets.overflow;
      if (bucket) bucket.tokens = Math.min(bucket.burst, bucket.tokens + 1);
    }
    return false;
  }

  /**
   * Take the RSA blocks a request asks to have decrypted, for an address
   * that is not a neighbour. Token bucket of blocks per address (IPv6 by
   * /64): security.encryptedBlockBurst blocks at once (default 1400, and
   * never less than a request of the client limit needs with this node's
   * key), then
   * security.encryptedBlockRate more each second (default 500). A request
   * that asks for more blocks than the address has is refused, and takes
   * nothing.
   *
   * At most MAX_DECRYPT_ADDRESSES buckets are kept, in order of last use.
   * When the table is full, buckets at the front that have refilled are
   * dropped; a bucket that has not refilled is kept. When none can be
   * dropped, a new address is charged to one shared bucket instead, which
   * allows DECRYPT_OVERFLOW_FACTOR times the per-address rate.
   *
   * @static
   * @param {string} remoteAddr
   * @param {number} [blocks=1]
   * @returns {boolean} false when the address has to wait
   */
  public static takeDecryptToken(remoteAddr: string, blocks: number = 1): boolean {
    const security = ActiveOptions.get<any>("security", {}) || {};
    const perSecond = positive(security.encryptedBlockRate, 500);
    // Never less than one request of the client limit takes with this
    // node's key
    let fullRequest = Math.ceil(Endpoints.clientDecryptLimit() / 100);
    try {
      if (Home.identity) fullRequest = Home.identity.decryptBlocksFor(Endpoints.clientDecryptLimit());
    } catch {
      // No private key to size it by: 100 characters a block
    }
    const burst = Math.max(positive(security.encryptedBlockBurst, 1400), fullRequest);
    return Endpoints.takeToken(Endpoints.decryptBuckets, remoteAddr, blocks, burst, perSecond);
  }

  /**
   * Take cost tokens from the bucket of an address (IPv6 by /64) in one
   * per-address limit. A request that asks for more than the address has is
   * refused, and takes nothing.
   *
   * At most MAX_DECRYPT_ADDRESSES buckets are kept, in order of last use.
   * When the table is full, buckets at the front that have refilled are
   * dropped; a bucket that has not refilled is kept. When none can be
   * dropped, a new address is charged to one shared bucket instead, which
   * allows DECRYPT_OVERFLOW_FACTOR times the per-address rate.
   *
   * @private
   * @static
   * @returns {boolean} false when the address has to wait
   */
  private static takeToken(
    buckets: BucketTable,
    remoteAddr: string,
    blocks: number,
    burst: number,
    perSecond: number
  ): boolean {
    const cost = Math.max(1, blocks);
    const refill = (bucket: DecryptBucket, now: number): boolean => {
      bucket.tokens = Math.min(
        bucket.burst,
        bucket.tokens + ((now - bucket.at) / 1000) * bucket.perSecond
      );
      bucket.at = now;
      return bucket.tokens >= bucket.burst;
    };

    const address = addressGroup(remoteAddr);
    const now = Date.now();
    const table = buckets.table;
    let bucket = table.get(address);
    if (bucket) {
      refill(bucket, now);
    } else {
      while (table.size >= MAX_DECRYPT_ADDRESSES) {
        const [oldest, front] = table.entries().next().value as [string, DecryptBucket];
        if (!refill(front, now)) break;
        table.delete(oldest);
      }
      if (table.size >= MAX_DECRYPT_ADDRESSES) {
        if (!buckets.overflow) {
          buckets.overflow = {
            tokens: burst * DECRYPT_OVERFLOW_FACTOR,
            at: now,
            burst: burst * DECRYPT_OVERFLOW_FACTOR,
            perSecond: perSecond * DECRYPT_OVERFLOW_FACTOR,
          };
        }
        bucket = buckets.overflow;
        refill(bucket, now);
        if (bucket.tokens < cost) return false;
        bucket.tokens -= cost;
        return true;
      }
      bucket = { tokens: burst, at: now, burst, perSecond };
    }
    if (bucket.tokens < cost) return false;
    bucket.tokens -= cost;
    // Only an admitted request moves the bucket to the most recent
    table.delete(address);
    table.set(address, bucket);
    return true;
  }

  /**
   * Control how oftern to rebase
   *
   * @static
   * @type {number}
   */
  public static rebaseThrottle: number = 0;

  /**
   * Build level from which a verified `$relay` is kept. The same level as
   * Attestation.BUILD, which writes it into the :umid doc.
   *
   * @static
   */
  public static readonly RELAY_BUILD = 40300;

  /** How often a `$relay` dropped for its signature is logged, for each hybrid */
  public static readonly RELAY_WARN_MS = 10 * 60 * 1000;
  /** When each hybrid's was last logged, by registry stream id */
  private static relayWarned = new Map<string, number>();

  /**
   * Check a `$relay` claim: the key belongs to a registered hybrid that has
   * not retired, and `sig` is that key's signature over `$umid`. Returns
   * just {key, sig} when it holds, otherwise undefined. Never throws.
   *
   * @static
   * @param {ActiveDSConnect} db
   * @param {*} relay
   * @param {string} umid
   * @returns {(Promise<ActiveDefinitions.IRelay | undefined>)}
   */
  public static async verifyRelay(
    db: ActiveDSConnect,
    relay: any,
    umid: string
  ): Promise<ActiveDefinitions.IRelay | undefined> {
    if (ActiveOptions.get<number>("build", 0) < Endpoints.RELAY_BUILD) return;
    if (
      !relay ||
      typeof relay.key !== "string" ||
      typeof relay.sig !== "string" ||
      !relay.key ||
      !relay.sig
    ) {
      return;
    }

    try {
      // The registry stream id comes from the key alone
      const id = ActiveCrypto.hybridStreamId(relay.key);
      const entry: any = await db.get(id);
      if (entry.key !== relay.key || entry.retired) return;

      // Any contract can seed a stream to the same id, so make sure this
      // one was created by default/hybrid
      const meta: any = await db.get(`${id}:stream`);
      const origin: any = await db.get(`${meta.origin}:umid`);
      if (
        origin?.umid?.$tx?.$namespace !== "default" ||
        origin.umid.$tx.$contract !== "hybrid"
      ) {
        return;
      }

      if (!ActiveCrypto.verifyDigest(relay.key, entry.keyType, umid, relay.sig)) {
        const now = Date.now();
        if (now - (Endpoints.relayWarned.get(id) ?? 0) >= Endpoints.RELAY_WARN_MS) {
          Endpoints.relayWarned.set(id, now);
          ActiveLogger.warn(
            `Dropped the $relay of ${umid}: the hybrid ${ActiveCrypto.keyHash(relay.key)} did not sign this id. It may run at another build than this node's ${ActiveOptions.get<number>("build", 0)}, or the claim was not made by it`
          );
        }
        return;
      }
      return { key: relay.key, sig: relay.sig };
    } catch {
      // Not registered (or unreadable), same as invalid
      return;
    }
  }

  /**
   * Are these two sets of signatures the same, whatever order they are in?
   *
   * @param {unknown} one
   * @param {unknown} two
   * @returns {boolean}
   */
  public static sameSignatures(one: unknown, two: unknown): boolean {
    const flat = (sigs: unknown) =>
      JSON.stringify(Object.entries((sigs && typeof sigs === "object" ? sigs : {}) as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return flat(one) === flat(two);
  }

  /**
   * Has this transaction been committed, or resent under another id? The message
   * for the client if so. Never throws: not knowing is told as try again.
   *
   * @param {Host} host
   * @param {ActiveDSConnect} db
   * @param {ActiveDefinitions.LedgerEntry} tx
   * @returns {Promise<string | undefined>}
   */
  public static async alreadyDone(host: Host, db: ActiveDSConnect, tx: ActiveDefinitions.LedgerEntry): Promise<string | undefined> {
    try {
      const resentAs = await host.resentAs(tx.$umid);
      if (resentAs) return `Transaction Exists : ${tx.$umid} (resent as ${resentAs})`;
      if (host.mayBeStored(tx.$umid, new Date(tx.$tx.$expire as Date).getTime()) && (await db.exists(`${tx.$umid}:umid`))) {
        return `Transaction Exists : ${tx.$umid}`;
      }
    } catch {
      return `Could not check whether ${tx.$umid} was already accepted, try again shortly`;
    }
    return undefined;
  }

  /** Longest a copy waits for the one in its place to be answered, and how often it looks */
  public static answerWaitMs = 3000;
  public static answerPollMs = 20;

  /**
   * The entry this node holds for a umid once this node has voted on it, or as
   * it stands after answerWaitMs; undefined if it has gone.
   *
   * @param {Host} host
   * @param {string} umid
   * @returns {Promise<ActiveDefinitions.LedgerEntry | undefined>}
   */
  public static async answered(host: Host, umid: string): Promise<ActiveDefinitions.LedgerEntry | undefined> {
    const end = Date.now() + Endpoints.answerWaitMs;
    for (;;) {
      const entry = host.inFlight?.(umid);
      const own: any = entry?.$nodes?.[host.reference];
      if (!entry || (own && !own.early) || Date.now() >= end) return entry;
      await new Promise((resolve) => setTimeout(resolve, Endpoints.answerPollMs));
    }
  }

  /**
   * Has this node already voted against this entry because of its signatures,
   * by the full check? Only that: a no for another reason (a stream out of
   * position, say) says nothing about whether its signatures were right.
   *
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @param {string} reference This node
   * @returns {boolean}
   */
  public static refusedForSignature(entry: ActiveDefinitions.LedgerEntry, reference: string): boolean {
    const own: any = entry?.$nodes?.[reference];
    return !!own && own.vote === false && !own.early && /Signature (Incorrect|Expired)/.test(String(own.error ?? ""));
  }

  /**
   * Is a signature on this transaction certainly wrong? Only a plain stream id
   * with a single public key is looked at, and only to say yes: anything this
   * does not understand (labels, a signature for several authorities, a self signed entry, a stream
   * that is not there) is left to the full check after the locks, as always.
   *
   * @param {ActiveDSConnect} db
   * @param {ActiveDefinitions.LedgerEntry} tx
   * @returns {Promise<boolean>}
   */
  public static async signaturesFail(db: ActiveDSConnect, tx: ActiveDefinitions.LedgerEntry): Promise<boolean> {
    try {
      if (tx.$selfsign || !tx.$sigs || typeof tx.$sigs !== "object") return false;
      const json = JSON.stringify(tx.$tx);
      for (const id of Object.keys(tx.$tx?.$i || {})) {
        const signature = (tx.$sigs as Record<string, unknown>)[id];
        if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(id)) continue;
        let meta: any;
        try {
          meta = await db.get(`${id}:stream`);
        } catch {
          continue;
        }
        // The keys that could have signed: a list of authorities, or the one key of an older stream
        const keys: { public?: unknown; type?: string }[] = Array.isArray(meta?.authorities) && meta.authorities.length
          ? meta.authorities
          : typeof meta?.public === "string" ? [{ public: meta.public, type: meta.type }] : [];
        if (!keys.length) continue;
        // Wrong when no key it could be signed by matches (one that has lapsed does not make it right)
        const matches = keys.some((key) => {
          try {
            return typeof key.public === "string" && new ActiveCrypto.KeyPair(key.type || "rsa", key.public).verify(json, signature);
          } catch {
            return false;
          }
        });
        if (!matches) return true;
      }
    } catch {
      // Could not tell: not a reason to refuse
    }
    return false;
  }

  /**
   * Why a transaction's `$r` cannot be used, or undefined when it can.
   * `$r` is { name: "<stream id>" }: a name the contract reads it by, and the
   * id of the stream. An object as the value, such as { "<stream id>": {} },
   * is not a stream id.
   *
   * @param {unknown} read
   * @returns {string | undefined}
   */
  public static badReadStream(read: unknown): string | undefined {
    if (read === undefined || read === null) return undefined;
    if (typeof read !== "object" || Array.isArray(read)) {
      return `$tx.$r must map a name to a stream id, like { "name": "<stream id>" }`;
    }
    for (const [name, id] of Object.entries(read as Record<string, unknown>)) {
      if (typeof id !== "string" || !id) {
        return `$tx.$r must map a name to a stream id, like { "name": "<stream id>" }: "${name.slice(0, 80)}" is not a stream id (a string)`;
      }
    }
    return undefined;
  }

  /**
   * Handles all external requests being submitted into the network
   * This means we can validate & verify and rate limit on only 1 exposed endpoint
   * This endpoint accepts url and body requests. Url is recommended for just http logging
   *
   * @static
   * @param {Host} host
   * @param {*} body
   * @returns {Promise<any>}
   */
  public static ExternalInitalise(
    host: Host,
    body: any,
    ip: string,
    db: ActiveDSConnect
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      // Inline var function as a temp implemtnation of batching
      const process = (body: any): Promise<any> => {
        return new Promise((resolve, reject) => {
          // Every transaction gets an answer, also when a step here throws
          const fail = (error: any) => {
            ActiveLogger.error(error, "Transaction not processed, sent 500 response");
            reject({
              statusCode: 500,
              content: { error: "Transaction could not be processed" },
            });
          };
          (async () => {
          // Check Transaction (Basic Validation Tests)
          if (body && ActiveDefinitions.LedgerTypeChecks.isEntry(body)) {
            let tx = body as ActiveDefinitions.LedgerEntry;
            const now = new Date();

            // A hybrid that relayed this signs $umid, so $relay has to stay
            // out of the hash: the umid is then the same whether or not the
            // transaction came through a hybrid. Put back below, if valid.
            const relay = tx.$relay;
            delete tx.$relay;

            // Leader mode markers belong to the nodes, never the client. A
            // transaction forwarded to its stream's owner says so ($leaderFwd)
            // so the owner does not forward it on again
            const leaderForwarded = tx.$leaderFwd === true;
            delete tx.$leaderFwd;
            delete tx.$leaderOk;

            // The other fields only a node sets mean nothing from a client:
            // leave them out, so what the client sent is the transaction and
            // nothing else rides along on it.
            for (const field of ActiveCrypto.TransactionId.NODE_FIELDS) {
              if (field !== "$relay") delete (tx as any)[field];
            }
            const derived = ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD;
            // Not in the list above, which older levels leave as it is
            if (derived) delete tx.$attempt;
            // Keys starting with $$ are working fields between nodes (the
            // stream lock list, whether a reply is wanted); a node works
            // them out itself for a client's transaction.
            for (const key of Object.keys(tx)) {
              if (key.startsWith("$$")) delete (tx as any)[key];
            }

            // Keys that name an object's prototype are not kept the same by
            // every body format, so a transaction is taken without them
            const reserved = Endpoints.reservedKey(tx);
            if (reserved) {
              return resolve(
                this.successfulFailure(
                  Endpoints.TREE_PROBLEMS.includes(reserved)
                    ? reserved
                    : `Invalid key ${reserved}`
                )
              );
            }

            // The entry node stamps $datetime. Preset, it was overwritten
            // below - but only after the $expire branch hashed it into
            // $umid, making it a free nonce past the Transaction Exists
            // check. Only the entry node runs this, so refusing here cannot
            // split consensus and needs no build gate.
            if (tx.$datetime !== undefined) {
              return resolve(
                this.successfulFailure(`$datetime cannot be preset`)
              );
            }

            // $namespace and $contract, when given, name a contract file
            for (const field of ["$namespace", "$contract"] as const) {
              if (
                tx.$tx[field] !== undefined &&
                !ActiveDefinitions.LedgerTypeChecks.isContractSegment(tx.$tx[field])
              ) {
                return resolve(this.successfulFailure(`Invalid ${field}`));
              }
            }

            const problem = ActiveDefinitions.transactionProblem(tx.$tx);
            if (problem) {
              return resolve(this.successfulFailure(problem));
            }

            // Check transaction hasn't expired
            if (tx.$tx.$expire) {
              if (derived && !Number.isFinite(Host.expireMs(tx.$tx.$expire))) {
                return resolve(
                  this.successfulFailure(
                    `Invalid $expire : ${String(tx.$tx.$expire).slice(0, 64)} is not a date`
                  )
                );
              }
              if (new Date(tx.$tx.$expire) <= now) {
                return resolve(
                  this.successfulFailure(
                    `Transaction Expired : ${tx.$tx.$expire}`
                  )
                );
              } else {
                // Check and return transaction exists in a consensus friendly way
                tx.$umid = ActiveCrypto.TransactionId.of(tx, ActiveOptions.get<number>("build", 0));

                // The same bytes as a transaction this node resent under a new
                // umid: its own umid was never stored, so only this knows
                let resentAs: string | undefined;
                try {
                  resentAs = await host.resentAs(tx.$umid);
                } catch (error) {
                  // Not knowing is not the same as "no": have the client ask again
                  ActiveLogger.warn(`Could not check whether ${tx.$umid} was resent: ${(error as Error)?.message}`);
                  return resolve(
                    this.successfulFailure(
                      `Could not check whether ${tx.$umid} was already accepted, try again shortly`
                    )
                  );
                }
                if (resentAs) {
                  return resolve(
                    this.successfulFailure(
                      `Transaction Exists : ${tx.$umid} (resent as ${resentAs})`
                    )
                  );
                }

                // Asked of the storage only when this node's memory cannot rule
                // it out (Host.mayBeStored)
                if (
                  host.mayBeStored(tx.$umid, new Date(tx.$tx.$expire).getTime()) &&
                  (await db.exists(`${tx.$umid}:umid`))
                ) {
                  // Can you this as its not an internal error to throw
                  return resolve(
                    this.successfulFailure(`Transaction Exists : ${tx.$umid}`)
                  );
                }

                // The same transaction may already be on its way with other signatures
                // (the id no longer says which request it came in). A copy whose
                // signatures are certainly wrong is refused, and does not take the
                // other's place. A right one that finds the copy on its way already
                // answered "signature wrong" by the full check is given an id of its
                // own, noting the first, as a resent one is. Anything else stays as it
                // was: one is processed, and the other is told how it went.
                let waiting = host.inFlight?.(tx.$umid);
                if (
                  waiting?.$sigs &&
                  tx.$sigs &&
                  ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.BUILD &&
                  !Endpoints.sameSignatures(waiting.$sigs, tx.$sigs)
                ) {
                  if (await Endpoints.signaturesFail(db, tx)) {
                    return resolve(this.successfulFailure(`Input Signature Incorrect`));
                  }
                  // Only a copy that is not the same request gets here, which a client
                  // retrying does not send, so it can wait for the other's answer
                  waiting = await Endpoints.answered(host, tx.$umid);
                  // It may have been committed while this waited: ask again, as above
                  const exists = await Endpoints.alreadyDone(host, db, tx);
                  if (exists) {
                    return resolve(this.successfulFailure(exists));
                  }
                  if (waiting && Endpoints.refusedForSignature(waiting, host.reference)) {
                    tx.$replaces = tx.$umid;
                    if (derived) {
                      tx.$attempt = 0;
                      tx.$umid = ActiveCrypto.TransactionId.again(tx.$replaces, tx);
                    } else {
                      tx.$umid = ActiveCrypto.Hash.getHash(`${tx.$umid}:${JSON.stringify(tx.$sigs)}`);
                    }
                  }
                }

                // Now safe to set datetime
                tx.$datetime = now;
              }
            } else {
              // Set Date
              tx.$datetime = now;
              // Set Umid
              tx.$umid = derived
                ? ActiveCrypto.TransactionId.derive(tx)
                : ActiveCrypto.Hash.getHash(JSON.stringify(tx));
            }

            // Make sure $sigs exists
            if (!tx.$sigs) {
              return resolve(this.successfulFailure(`$sigs not found`));
            }

            // Territorial mode is on unless the operator turns it off with
            // security.territorial: false, then the transaction is broadcast
            if (
              tx.$territoriality !== undefined &&
              ActiveOptions.get<any>("security", {})?.territorial === false
            ) {
              delete tx.$territoriality;
              tx.$broadcast = true;
            }

            // Leader mode means the node that owns the stream commits and the
            // rest follow; territorial mode names the node that must commit
            // first. They ask for different nodes to lead, so they are not
            // allowed together: refuse it rather than quietly pick one.
            if (tx.$tx?.$leader === true && tx.$territoriality) {
              return resolve(
                this.successfulFailure(
                  "$tx.$leader cannot be combined with $territoriality: leader mode is led by the node that owns the stream, territorial mode by the node it names"
                )
              );
            }

            // $r names the streams a contract reads: { name: "<stream id>" }.
            // Anything else used to fail deep in the contract run as an
            // "Unhandled Contract Error" with no reason, so say what is wrong
            // at the door instead.
            const badRead = Endpoints.badReadStream(tx.$tx?.$r);
            if (badRead) {
              return resolve(this.successfulFailure(badRead));
            }

            // Set Origin
            tx.$origin = host.reference;

            // Chain: set here by the entry node and nowhere else, like
            // $origin. Whatever the client sent is dropped first. Every node
            // then stamps the streams it writes from this one value.
            delete tx.$chain;
            if (ActiveOptions.get<number>("build", 0) >= ActiveChain.STAMP_BUILD) {
              const chain = ActiveChain.idOf(ActiveOptions.get<any>("chain", null));
              if (chain !== undefined) tx.$chain = chain;
            }

            // Ip Address sending the transaction
            tx.$remoteAddr = ip;

            // Only the entry node decides on $relay, before the transaction
            // is broadcast or forwarded. From here it travels inside the
            // entry like $origin and no other node touches it, so every node
            // writes the same :umid doc. Dropped when invalid; the client
            // is not told.
            if (relay !== undefined) {
              // The hybrid signed the id it knows the transaction by, its first one
              const signed = (derived && tx.$replaces) || tx.$umid;
              const verified = await Endpoints.verifyRelay(db, relay, signed);
              if (verified) tx.$relay = verified;
            }

            // Make broadcast default, Unless single node network
            // if (host.neighbourhood.count() < 4) {
            //   tx.$broadcast = false;
            // } else if (!tx.$territoriality && !tx.$broadcast) {

            // Temp Disabled
            if (!tx.$territoriality && !tx.$broadcast) {
              tx.$broadcast = true;
            }

            // Leader mode needs one node to lead each stream. If this node owns
            // every stream the transaction writes it may lead; if one other node
            // does, the transaction goes to it; otherwise (several owners, or
            // anything that needs the votes) it runs as a normal transaction
            let leaderOwner: string | undefined;
            if (
              tx.$tx.$leader === true &&
              tx.$broadcast &&
              !tx.$unanimous &&
              !tx.$territoriality &&
              !(tx as any).$wait
            ) {
              const streams = leaderStreams(tx);
              const owner = streams ? host.leaderOwner(streams) : undefined;
              if (owner === host.reference) {
                tx.$leaderOk = true;
              } else if (owner && !leaderForwarded) {
                leaderOwner = owner;
              }
            }


            // Will merge with above for testing here (TODO: Make it work with broadcast)
            // fail to be broadcast if it is unanimous the performance trade off
            // allows for the replay from an SPI fix to be done easier
            // if (tx.$unanimous && tx.$broadcast) {
            //   // Actually on broadcast is better we can delay our response to the network
            //   tx.$broadcast = true;
            // }

            ActiveTiming.mark(tx.$umid, "http.in");
            ActiveLogger.debug("Client Sent TX : " + tx.$umid);
            // If we got here everything is ok to send into internal
            // Now sending direct reducing http overhead
            const resendable = (
              initTx: ActiveDefinitions.LedgerEntry,
              counter = 0,
              // The answer to the attempt before this one
              before?: ActiveDefinitions.LedgerResponse
            ) => {
              // Every attempt, the first and each one after it, starts before $expire
              // (and one that waits for its streams here has them before it, Host.holdQueued)
              if (initTx.$tx.$expire && new Date(initTx.$tx.$expire) <= new Date()) {
                return resolve(this.successfulFailure(`Transaction Expired : ${initTx.$tx.$expire}`));
              }
              // One that needs the votes of other nodes, when too few of them have been
              // available for a while. Not when it is only read, passed on, led by this
              // node, or here already
              if (
                initTx.$broadcast &&
                initTx.$tx.$i &&
                !initTx.$leaderOk &&
                !leaderOwner &&
                host.nodesHome &&
                !host.inFlight(initTx.$umid) &&
                host.nodesHome.refuses(!!initTx.$unanimous, !!initTx.$instant)
              ) {
                if (!before) return resolve(this.successfulFailure(Endpoints.TOO_FEW_NODES));
                const errors = [...(before.$summary.errors ?? []), Endpoints.TOO_FEW_NODES_AGAIN];
                return resolve({ statusCode: 200, content: { ...before, $summary: { ...before.$summary, errors } } });
              }
              // Answered while it is still under way ($instant): its locks are not ours to let go
              let early = false;
              Endpoints.DirectInternalInitalise(host, initTx, leaderOwner)
                .then(async (response: any) => {
                  early = !!response.early;
                  // A transaction forwarded to another node (territorial, or the
                  // owner of a leader stream) comes back as that node's reply to
                  // the client: the summary, responses and $leader it built.
                  // Rebuilding it here from $nodes it does not have would zero it.
                  if (
                    response.rebroadcasted &&
                    response.status == "200" &&
                    response.data?.$summary &&
                    !response.data.$nodes &&
                    !response.data.error
                  ) {
                    return resolve({ statusCode: 200, content: response.data });
                  }
                  if (response.status == "200" && !response.data?.error) {
                    // Do something with the success response before returning
                    let tx: ActiveDefinitions.LedgerEntry = response.data;

                    if (!tx) {
                      if (counter > MAX_COUNTERS) {
                        if (!response.dontRelease) {
                          host.release(initTx.$umid);
                        }
                        return resolve(this.successfulFailure("Empty Response"));
                      }
                      // We got 200 response but no data? (This needs to be solved, we do have inittx we can resend)
                      // Is the problem because counter, then ++? Shouldn't be though
                      // retry!
                      const again = Endpoints.withoutVotes(initTx);
                      // Should be seen as a new tx
                      // initTx.$umid = ActiveCrypto.Hash.getHash(
                      //   JSON.stringify(initTx) + counter
                      // );
                      // Keep the same umid will get nodes cached vote response
                      // Otherwise sending as new umid could double transact
                      ActiveLogger.warn(
                        initTx.$tx,
                        `SPI NOTX (Empty Response) Resending ${counter}`
                      );
                      setTimeout(() => {
                        // Unadjusted umid
                        if (!response.dontRelease) {
                          host.release(initTx.$umid);
                        }
                      }, 50);
                      setTimeout(() => {
                        // What became of this id is not known
                        const { content } = this.successfulFailure(Endpoints.notConfirmed(initTx.$umid));
                        resendable(again, ++counter, { ...content, $umid: initTx.$umid });
                      }, Endpoints.resendDelay(50, counter));
                      return;
                    }

                    // Build Summary
                    let summary: ActiveDefinitions.ISummary = {
                      total: 0,
                      vote: 0,
                      commit: 0,
                    };

                    // Any data to send back to the client
                    let responses = [] as any[];

                    // Is something deleting initTx/tx after this explict check
                    if (tx?.$nodes) {
                      // Get nodes to count
                      let nodes = Object.keys(tx.$nodes);
                      for (let i = nodes.length; i--;) {
                        summary.total++;
                        if (tx.$nodes[nodes[i]].vote) summary.vote++;
                        if (tx.$nodes[nodes[i]].commit) summary.commit++;

                        // Manage Errors (Hides node on purpose)
                        if (tx.$nodes[nodes[i]]?.error) {
                          if (summary.errors) {
                            summary.errors.push(
                              tx.$nodes[nodes[i]].error as string
                            );
                          } else {
                            summary.errors = [
                              tx.$nodes[nodes[i]].error as string,
                            ];
                          }
                        }

                        // Did this node have data to send to the client
                        if (tx.$nodes[nodes[i]].return) {
                          responses.push(tx.$nodes[nodes[i]].return);
                        }

                        // Any updated streams we may not know about
                        if (!tx.$streams && tx.$nodes[nodes[i]].streams) {
                          tx.$streams = tx.$nodes[nodes[i]].streams as IStreams;
                        }
                      }

                      // How one with errors that this node saw no commit of ends.
                      // It is sent again only when the votes show that this id
                      // cannot commit. When they do not, the others are asked
                      // whether they committed it before the client is answered
                      const finish = async (sendAgain?: () => void) => {
                        const refused = Endpoints.cannotCommit(host, tx);
                        if (
                          sendAgain &&
                          refused &&
                          !response.dontRelease &&
                          !initTx.$instant &&
                          // Stored under another id already
                          !summary.errors?.some((e) => e.startsWith("Transaction Exists : "))
                        ) {
                          return sendAgain();
                        }
                        // The locks are not needed to ask
                        if (!response.dontRelease) {
                          host.release(tx.$umid);
                        }
                        const answer = await Endpoints.outcome(
                          host,
                          tx,
                          summary,
                          refused,
                          response.dontRelease
                        );
                        resolve({
                          statusCode: 200,
                          content: Endpoints.buildClientResponse(answer.tx, answer.summary, responses),
                        });
                      };

                      if (
                        !summary.commit &&
                        summary.total > 1 &&
                        summary.errors &&
                        counter <= MAX_COUNTERS &&
                        // Still under way, so not to be sent again
                        !early
                      ) {
                        ActiveLogger.warn(
                          summary,
                          `SPI Checking - Origin Node, Is it wrong? umid: ${tx.$umid}`
                        );
                        if (
                          Endpoints.shouldTriggerSpiLookup(
                            summary.errors,
                            // A replay can get a pending entry back before
                            // this node has its own record in it
                            tx.$nodes[Home.reference]?.error
                          )
                        ) {
                          ActiveLogger.warn(
                            `SPI Checked - Origin Node, Wrong. Starting lookup umid: ${tx.$umid}`
                          );
                          // Now if same i/o going to different nodes it can mix this up
                          // however we need a delay to at least know the record has been written!
                          const lookup = async () => {
                            let rewroteSomething = false;
                            // umids named in the :stream metas adopted this
                            // round - the transactions this node missed.
                            // Streams repaired this round. The umid to walk
                            // from is read off each stream's own :stream meta
                            // afterwards, rather than taken from whichever
                            // document happened to be rewritten - a round may
                            // rewrite only the state, and that carries no umid.
                            const repairedStreams = new Set<string>();
                            const streams = [
                              ...new Set([
                                ...this.labelOrKey(tx.$tx.$i),
                                ...this.labelOrKey(tx.$tx.$o),
                              ]),
                            ];

                            // Nothing to look up: the votes are the answer
                            if (!streams.length) return finish();

                            // Should probably still wait on locks with priority to hold
                            if (streams.length) {
                              // One cache, shared with the non-origin path below, and
                              // fetch() only uses the TTL of whichever call comes first:
                              // 1500 ms here or 500 ms there, so the window in which a
                              // doc id or umid is not looked at again depends on which
                              // path a node ran first. Reviewed 2026-11-21: the effect is
                              // bounded (a repeat repair of the same doc waits at most
                              // that long, and a repeat finds the revision already
                              // written), so left alone rather than guessed at.
                              const rewrote = ActiveCacheManager.fetch(
                                "rewrote",
                                1500
                              );

                              // loop and add :stream
                              for (let i = streams.length; i--;) {
                                //if (!rewrote.has(streams[i])) {
                                streams.push(`${streams[i]}:stream`);
                                //} else {
                                // Remove from streams
                                //  streams.splice(i, 1);
                                //}
                              }

                              // Has contract data recently been checked
                              //if (
                              //  !rewrote.has(
                              //    `${tx.$tx.$contract.substring(0, 64)}:data`
                              //  )
                              //) {
                              // and contract:data
                              streams.push(
                                `${tx.$tx.$contract.substring(0, 64)}:data`
                              );
                              //}

                              // Maybe all got spliced away?
                              if (streams.length) {
                                // Optimise this loop once we know we have 50+% (or config) (TODO - Make static calc)
                                const consensusReached = Math.ceil(
                                  (ActiveOptions.get<any>("consensus", {})
                                    .reached /
                                    100) *
                                  host.neighbourhood.count() -
                                  1 // -1 here if we want to exclude this node
                                );

                                const networkStreams =
                                  await Endpoints.knockStreamsForSpi(
                                    host,
                                    {
                                      $streams: streams,
                                      // So a peer holding these under THIS
                                      // transaction can answer properly if it
                                      // has already voted against it
                                      $umid: tx.$umid,
                                    },
                                    consensusReached,
                                    // A client is waiting for this reply: ask once
                                    1
                                  );

                                if (networkStreams.length >= consensusReached) {


                                  // One shared, tested tally - see Endpoints.spiConsensus(). It
                                  // abstains on any stream some node could not report, rather than
                                  // deciding it from a partial sample.
                                  const agreed = Endpoints.spiConsensus(
                                    networkStreams,
                                    consensusReached
                                  );

                                  const undecided = Object.keys(agreed.abstained);
                                  for (let a = undecided.length; a--;) {
                                    if (!rewrote.has(undecided[a])) {
                                      Endpoints.logAbstention(
                                        "#1",
                                        undecided[a],
                                        agreed.abstained[undecided[a]],
                                        agreed.forks[undecided[a]],
                                        tx.$umid
                                      );
                                    }
                                  }

                                  const gates = new Map<string, { ok: boolean; release: () => void }>();
                                  const docs = Object.keys(agreed.winners);
                                  try {
                                  for (let g = docs.length; g--;) {
                                    if (rewrote.has(docs[g])) {
                                      continue;
                                    }

                                    const winningDoc = agreed.winners[docs[g]].doc;
                                    ActiveLogger.warn(
                                      `SPI ${agreed.winners[docs[g]].votes} >= ${consensusReached} for ${docs[g]}@${agreed.winners[docs[g]].rev}`
                                    );

                                    rewrote.set(winningDoc._id, winningDoc._rev);
                                    const dblCheck = await host.dbConnection.get(winningDoc._id);
                                    if (!dblCheck) {
                                      // The data engine answered nothing (the request helper resolves null on
                                      // a failed call, e.g. under memory pressure). That is not a missing
                                      // document: leave this one for the next pass rather than crash or
                                      // overwrite on a guess.
                                      ActiveLogger.warn(`SPI #1 could not read ${winningDoc._id}, will retry : ${tx.$umid}`);
                                      rewrote.delete(winningDoc._id);
                                      continue;
                                    }
                                    if (dblCheck._rev !== winningDoc._rev) {
                                      const gate = await Endpoints.spiMayRewrite(host, winningDoc, dblCheck, tx.$umid, consensusReached, agreed.winners, gates);
                                      if (!gate.ok) {
                                        rewrote.delete(winningDoc._id);
                                        continue;
                                      }
                                      try {
                                      ActiveLogger.error(
                                        `SPI REWRITING #1 ${winningDoc._id} @ ${winningDoc._rev} NOT ${dblCheck._rev} : ${tx.$umid} CACHE : ${rewrote.get(winningDoc._id)}`
                                      );
                                      // bulkDocs resolves false (it does not throw) when the
                                      // underlying batch write fails - a full disk being the obvious
                                      // way. Taking the repair on trust meant the node carried on
                                      // believing it had caught up while still holding the old
                                      // revision, and said nothing.
                                      if (!(await Endpoints.writeWinner(host, winningDoc, dblCheck))) {
                                        ActiveLogger.error(
                                          `SPI REWRITE FAILED #1 ${winningDoc._id} @ ${winningDoc._rev} : ${tx.$umid} - this node is still out of date`
                                        );
                                        rewrote.delete(winningDoc._id);
                                      } else {
                                        rewroteSomething = true;
                                        // A :stream meta names the umid of the
                                        // transaction that produced the
                                        // revision just adopted. That is the
                                        // one this node missed, and the only
                                        // umid derivable from what SPI holds.
                                        repairedStreams.add(
                                          winningDoc._id.replace(":stream", "")
                                        );
                                      }
                                      } finally {
                                        gate.release();
                                      }
                                    }
                                  }
                                  } finally {
                                    Endpoints.spiReleaseGates(gates);
                                  }

                                  // Whether the network committed tx.$umid is looked at in
                                  // finish(), before anything is sent under a fresh umid.
                                  //
                                  // What this node also misses is the transaction that produced the
                                  // revision it just adopted - a different umid entirely, named
                                  // in the winning :stream meta. Without this the node ends up
                                  // with correct state and no record of how it got there: no
                                  // umid, and none of the events that transaction raised. State
                                  // converges, history does not, and nothing reports a fault.
                                  // NOT awaited, deliberately. The client is
                                  // waiting on the resubmission below, and a
                                  // walk is up to UMID_WALK_LIMIT sequential
                                  // network fetches - putting that in front of
                                  // the response would trade a latency problem
                                  // for a correctness one nobody asked for.
                                  // History repair is pure backfill: nothing in
                                  // this transaction depends on it.
                                  //
                                  // Fire-and-forget is only acceptable here
                                  // because the 950 makes it durable. A failed
                                  // walk leaves a work item restore picks up,
                                  // so this is an optimisation over that path
                                  // rather than a replacement for it - which is
                                  // the difference between this and an emit
                                  // that vanishes silently.
                                  for (const streamId of Array.from(repairedStreams)) {
                                    Endpoints.repairHistoryInBackground(host, streamId, "#1");
                                  }

                                  //  need TO ONLY run this if SPI rewrites occured?
                                  // also need to attach orignal umid to reference against! As this is double spend potential
                                  // retry!

                                  if (rewroteSomething) {
                                    return finish(() => {
                                      const again = Endpoints.withoutVotes(initTx);
                                      // Adjusted umid, send original
                                      host.release(initTx.$umid);
                                      // Should be seen as a new tx
                                      Endpoints.resendUmid(host, again, counter);
                                      ActiveLogger.warn(
                                        again,
                                        `SPI (Rewrite) Resending #1 ${counter}`
                                      );
                                      setTimeout(() => {
                                        resendable(again, ++counter, Endpoints.buildClientResponse(tx, summary, responses));
                                      }, Endpoints.resendDelay(50, counter));
                                    });
                                  }
                                  ActiveLogger.warn(
                                    summary,
                                    `SPI Failed to find an issue returning to client : ${tx.$umid}`
                                  );
                                  return finish();
                                } else {
                                  ActiveLogger.warn(
                                    `SPI Skipped not enough returned for consensus yet (${networkStreams.length}/${consensusReached})`
                                  );
                                  // Already asked more than once (knockStreamsForSpi)
                                  return finish();
                                }
                              }
                            }
                          };
                          setTimeout(() => {
                            lookup()
                              .catch((error) => {
                                ActiveLogger.error(error, `SPI lookup did not finish : ${tx.$umid}`);
                                return finish();
                              })
                              .catch(fail);
                          }, 100);
                          return;
                        } else {
                          if (
                            //counter <= MAX_COUNTERS &&
                            // can probably do this for all nodes
                            summary.errors?.some(
                              (e) =>
                                // TODO can we combine IBL01 to Busy Locks?
                                //e.indexOf("Stream Position Incorrect") !== -1 ||
                                e.indexOf("Busy Locks") !== -1 ||
                                e.indexOf("IBL01") !== -1
                            ) &&
                            !initTx.$nolock
                          ) {
                            // If position incorrect maybe force update check instead of waiting on restore!
                            // This happens because the "middle" node voted for the other one and when this got its turn
                            // from the queue it is now out of date.
                            // We can resend it, But we don't want to keep resending it
                            return finish(() => {
                              const again = Endpoints.withoutVotes(initTx);
                              // Adjusted umid, send original
                              host.release(initTx.$umid);
                              Endpoints.resendUmid(host, again, counter);
                              ActiveLogger.warn(
                                initTx.$tx,
                                `SPI Resending #2 ${counter}`
                              );
                              setTimeout(() => {
                                resendable(again, ++counter, Endpoints.buildClientResponse(tx, summary, responses));
                              }, Endpoints.resendDelay(50, counter));
                            });
                          }
                        }
                      }
                      if (!summary.commit && summary.errors) return finish();
                    }

                    // Just release coming to the end
                    if (!response.dontRelease) {
                      host.release(tx.$umid);
                    }

                    // We have the entire network $tx object. This isn't something we want to return
                    return resolve({
                      statusCode: 200,
                      content: Endpoints.buildClientResponse(
                        tx,
                        summary,
                        responses
                      ),
                    });
                  } else {
                    // Release here?
                    // if (!response.dnr) {
                    //   host.release(initTx.$umid);
                    // }
                    // If we had to be rebroadcasted this isn't an error
                    if (response.rebroadcasted) {
                      return resolve({
                        statusCode: 200,
                        content: response.data,
                      });
                    } else {
                      // Just return untouched
                      return resolve({
                        statusCode: response.status,
                        content: response.data,
                      });
                    }
                  }
                })
                .catch((error) => {
                  // Safe to release right now (dnr shouldn't be here to check)
                  // Only if the pending entry is ours, not an original we replayed
                  if (!early) Endpoints.tidyUp(host, initTx);
                  if (error?.status == 100 && error.error) {
                    if (
                      counter <= MAX_COUNTERS &&
                      error.error === "Busy Locks" &&
                      !initTx.$nolock
                    ) {
                      // same umid safe here but probably still in memory
                      const again = Endpoints.withoutVotes(initTx);
                      Endpoints.resendUmid(host, again, counter);
                      // As same umid should be safe here lets keep it
                      // Need to resend it in with diff umid, maybe a flag to "delete from memory instead"
                      ActiveLogger.warn(
                        initTx.$tx,
                        `SPI Resending #3 ${counter}`
                      );
                      setTimeout(() => {
                        resendable(again, ++counter, this.successfulFailure(error.error).content);
                      }, Endpoints.resendDelay(250, counter));
                      return;
                    } else {
                      return resolve(
                        this.successfulFailure(error.error || error, 0)
                      );
                    }
                  } else {
                    ActiveLogger.error(error, "Sent 500 Response (1000)");
                    return reject({
                      statusCode: 500,
                      // A raw Error instance JSON.stringifies to "{}" (message/stack
                      // aren't own enumerable properties), so the client would get an
                      // empty body on genuine exceptions even though it's logged fine
                      // above - normalise it to a plain object first.
                      content:
                        error instanceof Error
                          ? { error: error.message }
                          : error,
                    });
                  }
                })
                .catch(fail);
            };
            resendable(tx);
          } else {
            ActiveLogger.error("Sent 500 Response (1200)");
            return reject({
              statusCode: 500,
              content: "Invalid Transaction",
            });
          }
          })().catch(fail);
        });
      };

      if (body && body.$multi) {
        Endpoints.submitBatch(body, process).then(resolve).catch(reject);
      } else {
        // Single normal tx process here for now
        process(body).then(resolve).catch(reject);
      }
    });
  }

  /**
   * Why a `$multi` request is not taken as a batch, or undefined when it is:
   * an array of at most security.maxBatchTransactions entries (default
   * MAX_BATCH_TRANSACTIONS), none of them a batch itself.
   *
   * @private
   * @static
   */
  private static batchProblem(entries: unknown): string | undefined {
    if (!Array.isArray(entries)) return "$multi must be an array of transactions";
    const limit = positive(
      ActiveOptions.get<any>("security", {})?.maxBatchTransactions,
      MAX_BATCH_TRANSACTIONS
    );
    if (entries.length > limit) {
      return `$multi can hold at most ${limit} transactions, this one has ${entries.length}`;
    }
    if (entries.some((entry) => Array.isArray(entry?.$multi))) {
      return "$multi cannot hold another $multi";
    }
    return undefined;
  }

  /**
   * Submit a batch: all at once, or with `$seq` one after the other in the
   * order sent. The answer lists one result per entry, in the order sent. An
   * entry that is refused has the reason in its $summary.errors, and the
   * others are not affected.
   *
   * @private
   * @static
   * @param {*} body
   * @param {(entry: any) => Promise<any>} submit
   * @returns {Promise<any>}
   */
  private static async submitBatch(
    body: any,
    submit: (entry: any) => Promise<any>
  ): Promise<any> {
    const entries = body.$multi;
    const problem = Endpoints.batchProblem(entries);
    if (problem) {
      ActiveLogger.warn(`Sent 400 Response (1201) ${problem}`);
      throw { statusCode: 400, content: problem };
    }

    const answer = (entry: any): Promise<any> =>
      submit(entry).then(
        (result) => result.content,
        (error) => {
          const reason = error?.content?.error ?? error?.content;
          return Endpoints.successfulFailure(
            typeof reason === "string" ? reason : JSON.stringify(reason) ?? "Transaction could not be processed"
          ).content;
        }
      );

    const answers: any[] = new Array(entries.length);
    if (body.$seq) {
      // Later transactions may depend on earlier ones
      for (let i = 0; i < entries.length; i++) answers[i] = await answer(entries[i]);
    } else {
      for (let i = entries.length; i--;) answers[i] = answer(entries[i]);
    }
    return { statusCode: 200, content: await Promise.all(answers) };
  }

  // Method is copied around a lot need to normalise this.
  // Just updated to filter out labled selfsign which should fix the SPI
  // process instead of getting "unknown" errors
  /**
   * Decides whether the origin node should run the expensive SPI recovery
   * lookup, given the errors the network returned for a transaction it
   * originated. Only genuine "Stream Position Incorrect" disagreement is a
   * signal this node might be desynced - any other error (e.g. a real
   * "Deterministic Stream Name Exists" collision) is an outcome we already
   * know and gains nothing from a lookup.
   *
   * requiring spiErrorCount > 0 matters: with a small errors.length (1 or
   * 2, common when not every node's response has come back yet)
   * Math.floor(length / 3) is 0, so "0 >= 0" used to be trivially true for
   * ANY error type - sending totally unrelated terminal errors through the
   * lookup for nothing, every time.
   *
   * A second, previously-hidden bug lived in the "am I the only one
   * that's wrong" check: `selfError?.indexOf(...) !== -1` evaluates to
   * `true` whenever selfError is undefined (optional chaining short-
   * circuits to undefined, and undefined !== -1) - so the lookup used to
   * trigger essentially every time the origin node itself had no error at
   * all, i.e. whenever it voted/committed fine while other nodes
   * disagreed - the single most common shape of a consensus failure. Only
   * ever treat a real "Stream Position Incorrect" match on selfError as a
   * trigger.
   *
   * @private
   * @static
   */
  /**
   * Did a bulk write actually land?
   *
   * A repair that silently didn't happen is worse than one that fails
   * loudly, and every layer here reports failure differently:
   *
   *  - LevelMe.bulkDocs() returns false when its batch write throws (a
   *    full disk, for instance) rather than rejecting, and the self hosted
   *    HTTP layer turns that into { ok: false } with a 200 status;
   *  - ActiveRequest.send() resolves { data: null } for every transport
   *    fault, so a node that could not be reached at all also looks like a
   *    successful call;
   *  - an exception inside the store arrives as {}, because httpd
   *    serialises the Error for its 500 and ActiveRequest ignores status.
   *
   * So only { ok: true } is a write.
   *
   * @static
   * @param {*} response
   * @returns {boolean}
   */
  /**
   * Should this node pull the network's revision over its own?
   *
   * Called on a node whose own vote failed with a position error or a
   * missing stream, to decide whether to run the SPI lookup that adopts
   * the majority revision. It says yes when some node did commit (so
   * there is a newer agreed state to catch up to), or when this node is
   * itself one of the nodes reporting a position error.
   *
   * The error test used to read `error?.indexOf(...) !== -1`, which is
   * true for a node with NO error at all (undefined !== -1), so every
   * healthy node was counted as disagreeing and a healthy local node set
   * the "it's me that's wrong" flag. That made the decision independent
   * of what the nodes actually reported.
   *
   * @static
   * @param {*} nodes
   * @param {string} homeReference
   * @param {boolean} spiError
   * @param {boolean} spi404Error
   * @returns {boolean}
   */
  /**
   * How often the same forked stream is written out in full again.
   * A fork stays a fork until a person fixes it, so SPI finds it again on
   * every transaction that touches the stream.
   */
  public static readonly FORK_LOG_INTERVAL_MS = 60 * 1000;

  /** Most streams remembered for the fork log limit; oldest evicted first */
  private static readonly FORK_LOG_MAX = 500;

  private static forkLog = new Map<
    string,
    { first: number; last: number; seen: number }
  >();

  /**
   * Log why SPI abstained on a stream. A genuine fork is an error with the
   * full account for the operator (see Sync.describeFork), written the
   * first time and then at most once per FORK_LOG_INTERVAL_MS per stream
   * with a count of how often it was seen. Every other abstention stays a
   * one line warning. Logging only: nothing here changes a decision.
   *
   * @private
   * @static
   */
  private static logAbstention(
    site: string,
    id: string,
    reason: string,
    fork: Sync.SpiFork | undefined,
    umid: string
  ): void {
    if (!fork) {
      ActiveLogger.warn(`SPI NOWINNER ${site} - ${id} (${reason})`);
      return;
    }

    const now = Date.now();
    let seen = Endpoints.forkLog.get(id);
    if (seen) {
      seen.seen++;
      if (now - seen.last < Endpoints.FORK_LOG_INTERVAL_MS) {
        return;
      }
      seen.last = now;
    } else {
      seen = { first: now, last: now, seen: 1 };
      Endpoints.forkLog.set(id, seen);
      if (Endpoints.forkLog.size > Endpoints.FORK_LOG_MAX) {
        Endpoints.forkLog.delete(Endpoints.forkLog.keys().next().value as string);
      }
    }

    // Nothing here maps a knockAll index to a neighbour name cheaply, so
    // the indexes are printed as they are.
    ActiveLogger.error(
      Sync.describeFork(id, fork, {
        umid,
        seen: seen.seen,
        firstSeen: new Date(seen.first).toISOString(),
      })
    );
  }

  /**
   * Times a repair that is already running in the background asks the network
   * for streams before it decides "not enough answered". Kept to two short
   * asks: the transaction's streams stay locked until the repair finishes, so
   * every wait here is time a later transaction on them may be queued.
   */
  public static readonly SPI_ASK_TRIES = 2;

  /** Wait before the next ask, milliseconds, times the number of asks made so far */
  public static readonly SPI_ASK_WAIT = 300;

  /**
   * Whether the answers to a stream request are too few to decide on, so
   * asking again could help. It counts, stream by stream, the neighbours that
   * were able to report it, and is short when any stream has fewer than
   * `needed`.
   *
   * A neighbour does not report on a stream when:
   * - its knock failed (`{ error: true }`, or anything that is not a list), so
   *   it did not report on any stream, or
   * - it holds that stream under a transaction and marks it `{ _id, locked:
   *   true }` with no `_rev`. Only that stream is lost to it. A stored
   *   document with a `locked` field of its own always has a `_rev` and is a
   *   real answer.
   *
   * A neighbour that does not hold a stream at all just leaves it out of its
   * list. That is an answer (it votes nothing) and never causes an ask.
   *
   * @static
   * @param {any[]} answers one entry per neighbour, as knockAll gives them
   * @param {number} needed votes wanted for a stream
   * @returns {boolean}
   */
  public static spiAnswersShort(answers: any[], needed: number): boolean {
    const lists = answers.filter((a) => Array.isArray(a));
    if (lists.length < needed) return true;

    const marked = (list: any[], id: string) =>
      list.some((d: any) => d && d._id === id && d.locked && !d._rev);

    const lockedIds = new Set<string>();
    for (const list of lists) {
      for (const d of list) {
        if (d && d._id && d.locked && !d._rev) lockedIds.add(d._id);
      }
    }
    for (const id of lockedIds) {
      if (lists.filter((list) => !marked(list, id)).length < needed) return true;
    }
    return false;
  }

  /**
   * Asks the neighbours for their copy of some streams, and asks again, up to
   * `tries` times, while some stream has fewer than `needed` neighbours able
   * to report it (see spiAnswersShort). A node that is busy,
   * holds the stream under a transaction or is a moment behind often answers
   * on the second ask, and giving up on the first used to leave the stream
   * as it was with nothing to try again later.
   *
   * Only pass more than one try where nobody is waiting for the answer: the
   * wait would otherwise be added to a reply to a client or a neighbour.
   *
   * @static
   * @param {*} host
   * @param {*} body what to ask ($streams, $umid)
   * @param {number} needed answers wanted
   * @param {number} tries asks to make at most, 1 meaning no retry
   * @param {(ms: number) => Promise<void>} [sleep]
   * @returns {Promise<any[]>} the answers of the last ask
   */
  public static async knockStreamsForSpi(
    host: any,
    body: any,
    needed: number,
    tries: number,
    sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms))
  ): Promise<any[]> {
    let answers = await host.neighbourhood.knockAll("stream", body);
    for (
      let asked = 1;
      asked < tries && Endpoints.spiAnswersShort(answers, needed);
      asked++
    ) {
      ActiveLogger.warn(
        `SPI too few could report the streams for ${body?.$umid} (${needed} wanted), asking again (${asked}/${tries - 1})`
      );
      await sleep(Endpoints.SPI_ASK_WAIT * asked);
      answers = await host.neighbourhood.knockAll("stream", body);
    }
    return answers;
  }

  /**
   * Decide, per stream, which revision the network agrees on.
   *
   * Shared by both SPI paths, which carried two copies of this tally.
   *
   * The threshold is a count of votes, but the sample it is measured
   * against is whatever came back - so a stream that some nodes could not
   * report on is judged on the few responses that did arrive. A node
   * answers with silence for any stream it holds under a transaction
   * lock, and the streams SPI arbitrates are exactly the ones the
   * triggering transaction declared, so a short sample here is ordinary
   * rather than exotic. When it happens, a minority revision - including
   * the asking node's own stale one - can carry the vote. The winner then
   * equals what this node already holds, so nothing is rewritten, nothing
   * is logged, and the node stays behind while SPI reports success.
   *
   * The first fix for that abstained whenever ANY node could not report.
   * That was too blunt in both directions. On a hot stream some node is
   * nearly always mid-transaction, so streams every node held identically
   * still logged NOWINNER on every round - 218 times in two hours on one
   * production stream, about a copy nothing disagreed about. And the same
   * veto is why a genuinely diverged busy stream never healed: the one
   * condition that has to clear for repair to happen is the condition
   * traffic guarantees will not.
   *
   * The rule now is that silence does not vote and does not veto. A
   * revision must clear consensusReached AND be held by more nodes than
   * could not report, so nothing the unseen nodes hold could overturn it.
   * Three agreeing with one silent is decided; two agreeing with two
   * silent is not, because if both silent nodes disagreed the real picture
   * would be a 2-2 split, which is a fork and needs a human.
   *
   * Every vote counted still comes from a node that is provably not
   * moving, so a partial sample never puts an unstable revision into the
   * tally - only a smaller one. Abstaining leaves the node out of date for
   * now and it will try again on the next transaction, which is
   * recoverable; acting on a sample that could be overturned is not.
   *
   * @static
   * @param {any[]} networkStreams one entry per node, as knockAll returns
   * @param {number} consensusReached votes needed to carry a revision
   * @returns {{ winners: ..., abstained: ... }}
   */
  public static spiConsensus(
    networkStreams: any[],
    consensusReached: number
  ) {
    return Sync.spiConsensus(networkStreams, consensusReached);
  }

  /**
   * Ledger position from a revision string ("39-<md5>" -> 39)
   *
   * @static
   * @param {string} rev
   * @returns {number}
   */
  public static revPosition(rev: string): number {
    return Sync.revPosition(rev);
  }

  /**
   * SPI decides from answers it gathered before it writes, seconds earlier
   * when it had to ask again. If a transaction committed this stream in
   * between, those answers are older than this node's copy, and every node
   * running the same SPI would move the stream back together, losing half of
   * a committed transaction. A rewrite to an older revision therefore takes
   * the stream's lock, checks the copy did not move and asks the network
   * again; it goes ahead only if the fresh answers still elect that revision.
   * A node genuinely ahead of the network (a lone commit) is still moved
   * back. Forward and same-position rewrites go ahead as before.
   *
   * @returns ok to write, and release to call once written (holds the lock)
   */
  public static async spiMayRewrite(
    host: any,
    winningDoc: any,
    local: any,
    umid: string,
    needed: number,
    winners: { [id: string]: any } = { [winningDoc._id]: { doc: winningDoc } },
    gates?: Map<string, { ok: boolean; release: () => void }>
  ): Promise<{ ok: boolean; release: () => void }> {
    const none = () => undefined;
    if (!local?._rev || Endpoints.revPosition(winningDoc._rev) >= Endpoints.revPosition(local._rev)) {
      return { ok: true, release: none };
    }
    // A stream and its :stream meta are gated together, once: the lock is
    // held until both are written (the caller releases gates), so one is
    // never moved back without the other
    const stream = String(winningDoc._id).replace(/:stream$/, "");
    const cached = gates?.get(stream);
    if (cached) return { ok: cached.ok, release: none };
    const key = stream.endsWith(":data") ? ActiveDefinitions.contractDataLockForm(stream) : stream;
    const owner = `spi-back:${umid}`;
    // The transaction this SPI runs for may hold it already: then it is ours
    const mine = Locker.holder(key) === umid;
    const refuse = (why: string) => {
      ActiveLogger.warn(`SPI not moving ${winningDoc._id} back to ${winningDoc._rev}: ${why}, left for the next check : ${umid}`);
      const gate = { ok: false, release: none };
      gates?.set(stream, gate);
      return gate;
    };
    if (!mine && !Locker.hold(key, owner)) return refuse("the stream is busy");
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (!mine) Locker.release(key, owner);
    };
    try {
      // The pair as first sampled; a :stream meta is only answered when asked by its own id
      const sampled = [stream, `${stream}:stream`].filter((id) => winners[id] || id === winningDoc._id);
      const ids = [...new Set([stream, ...sampled])];
      let timer: NodeJS.Timeout | undefined;
      const fresh = await Promise.race([
        host.neighbourhood.knockAll("stream", { $streams: ids, $umid: umid }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("no answer in time")), Endpoints.SPI_BACK_ASK_MS);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      const again = Endpoints.spiConsensus((fresh as any[]) || [], needed).winners;
      const changed = sampled.find((id) => again[id]?.doc?._rev !== (winners[id]?.doc ?? winningDoc)._rev);
      if (changed) {
        release();
        return refuse(`the network now says ${again[changed]?.rev ?? "nothing agreed"} for ${changed}`);
      }
      // After the answers: the copy must not have moved, nor the lock changed hands
      const now = await host.dbConnection.get(winningDoc._id).catch((): undefined => undefined);
      if (now?._rev !== local._rev || (mine && Locker.holder(key) !== umid)) {
        release();
        return refuse(now?._rev !== local._rev ? "the copy moved" : "the lock changed hands");
      }
      const gate = { ok: true, release };
      if (gates) {
        gates.set(stream, gate);
        return { ok: true, release: none };
      }
      return gate;
    } catch (e) {
      release();
      return refuse(`the check failed (${(e as Error)?.message ?? e})`);
    }
  }

  /** How long SPI waits for the fresh answers while it holds a stream's lock to move it back */
  public static SPI_BACK_ASK_MS = 3000;

  /**
   * Writes the document the network agreed on at its revision. One this node
   * does not hold is created (new_edits false): force_rev only sets the
   * revision of a document that is there.
   *
   * @param {*} held What the store answered for it
   * @returns {Promise<boolean>} Whether the store confirmed it
   */
  private static async writeWinner(host: Host, doc: any, held: any): Promise<boolean> {
    if (held._rev) {
      return !Endpoints.bulkWriteFailed(
        await host.dbConnection.bulkDocs([doc], { new_edits: true, force_rev: doc._rev })
      );
    }
    try {
      await Sync.writeMissing(host.dbConnection, doc);
      return true;
    } catch (error) {
      ActiveLogger.error(`SPI 404 - Failed to create ${doc._id}: ${(error as Error).message}`);
      return false;
    }
  }

  /** Releases the locks spiMayRewrite took for one SPI pass */
  public static spiReleaseGates(gates: Map<string, { ok: boolean; release: () => void }>): void {
    for (const gate of gates.values()) gate.release();
    gates.clear();
  }

  /**
   * The response a client gets back for a finished transaction.
   *
   * Built in one place because it was built in three, and one of them
   * referred to a `const output` belonging to a sibling block. The name
   * still resolved - to another `output` declared later in an enclosing
   * scope - so TypeScript said nothing and the branch threw
   * "Cannot access 'output' before initialization" at runtime, from inside
   * a setTimeout callback where the rejection is unhandled: the client's
   * promise never settles and the transaction's locks are never released.
   *
   * @static
   */
  public static buildClientResponse(
    tx: ActiveDefinitions.LedgerEntry,
    summary: ActiveDefinitions.ISummary,
    responses: unknown[]
  ): ActiveDefinitions.LedgerResponse {
    const output: ActiveDefinitions.LedgerResponse = {
      $umid: tx.$umid,
      $summary: summary,
      $streams: tx.$streams,
    };

    if (responses.length) {
      output.$responses = responses;
    }

    // Committed by the entry node alone (leader mode), the others follow
    if (
      tx.$tx?.$leader === true &&
      Object.values(tx.$nodes || {}).some((node) => node?.leader)
    ) {
      output.$leader = true;
    }

    if (ActiveOptions.get<boolean>("debugToClient", false)) {
      output.$debug = tx;
    }

    return output;
  }

  public static shouldSelfRepairPosition(
    nodes: any,
    homeReference: string,
    spiError: boolean,
    spi404Error: boolean
  ): boolean {
    // Means 404 most likely so check
    if (!spiError) {
      return spi404Error;
    }

    let posCount = 0;
    let myPos = false;

    const references = Object.keys(nodes || {});
    for (let i = references.length; i--; ) {
      const node = nodes[references[i]] || {};

      // Did they commit at all? Someone has newer state to catch up to
      if (node.commit) {
        return true;
      }

      const nodeError = node.error;
      if (
        typeof nodeError === "string" &&
        nodeError.indexOf("Stream Position Incorrect") !== -1
      ) {
        posCount++;
        if (references[i] === homeReference) {
          myPos = true;
        }
      }
    }

    return posCount >= 1 && myPos;
  }

  public static bulkWriteFailed(response: any): boolean {
    return Sync.bulkWriteFailed(response);
  }

  public static shouldTriggerSpiLookup(
    errors: string[] | undefined,
    selfError?: string
  ): boolean {
    return Sync.shouldTriggerSpiLookup(errors, selfError);
  }

  public static labelOrKey(txIO: any): string[] {
    // Get reference for input or output
    const keys = Object.keys(txIO || {});
    const out: string[] = [];

    for (let i = keys.length; i--;) {
      // Stream label or self
      const addr = this.filterPrefix(txIO[keys[i]].$stream || keys[i]);
      if (addr.length === 64) {
        out.push(addr);
      }
      //out.push(this.filterPrefix(txIO[keys[i]].$stream || keys[i]));
    }
    return out;
  }

  /**
   * Own keys a transaction may not carry, at any depth. `constructor` and
   * `prototype` are ordinary data keys here; where a key is used to build a
   * map (such as the signatures given to a contract) it is checked there.
   */
  private static readonly RESERVED_KEYS = ["__proto__"];

  /** Deepest nesting a transaction body is walked to */
  public static readonly TREE_MAX_DEPTH = 1024;

  /**
   * Most values a transaction body is walked to: one for every two bytes of
   * `security.maxRequestBytes` (16MB by default), so a body the node takes
   * in fits, and never fewer than a million
   */
  public static get TREE_MAX_NODES(): number {
    return Math.max(1_000_000, Math.ceil(Endpoints.TREE_MAX_BYTES / 2));
  }

  /**
   * Most string and binary bytes a transaction body is walked to, counted
   * each place they appear (as JSON would write them out):
   * `security.maxRequestBytes`, 16MB by default
   */
  public static get TREE_MAX_BYTES(): number {
    const bytes = Number(
      ActiveOptions.get<any>("security", {})?.maxRequestBytes ?? 16 * 1024 * 1024
    );
    return Number.isFinite(bytes) && bytes > 0 ? bytes : 16 * 1024 * 1024;
  }

  /** What reservedKey and treeProblem answer for a body they do not take */
  public static readonly TREE_TOO_LARGE = "Transaction has too many values";
  public static readonly TREE_TOO_DEEP = "Transaction is nested too deep";
  public static readonly TREE_CYCLIC = "Transaction contains an object inside itself";
  private static readonly TREE_PROBLEMS = [
    Endpoints.TREE_TOO_LARGE,
    Endpoints.TREE_TOO_DEEP,
    Endpoints.TREE_CYCLIC,
  ];

  /**
   * Walks value as a tree. Answers TREE_CYCLIC when an object contains
   * itself, TREE_TOO_DEEP past TREE_MAX_DEPTH, TREE_TOO_LARGE past
   * TREE_MAX_NODES or TREE_MAX_BYTES; else the first own key stop() accepts, or undefined. An
   * object found in several places is walked, and counted, in each of them,
   * as JSON would write it out.
   */
  private static walkTree(
    value: unknown,
    stop: (key: string) => boolean
  ): string | undefined {
    // The objects from the root to the one being walked
    const path = new Set<object>();
    // [value, depth, leaving]: leaving takes value off the path once
    // everything below it has been walked
    const stack: [unknown, number, boolean][] = [[value, 0, false]];
    // Counted as they are found, before anything is listed or pushed
    let nodes = 1;
    const maxNodes = Endpoints.TREE_MAX_NODES;
    let bytes = 0;
    const maxBytes = Endpoints.TREE_MAX_BYTES;
    while (stack.length) {
      const [next, depth, leaving] = stack.pop()!;
      if (typeof next === "string") {
        bytes += next.length;
        if (bytes > maxBytes) return Endpoints.TREE_TOO_LARGE;
        continue;
      }
      if (!next || typeof next !== "object") continue;
      if (leaving) {
        path.delete(next);
        continue;
      }
      if (path.has(next)) return Endpoints.TREE_CYCLIC;
      if (depth > Endpoints.TREE_MAX_DEPTH) return Endpoints.TREE_TOO_DEEP;
      // A typed array or buffer holds numbers only: each element counts
      // once, its indices are not listed
      if (ArrayBuffer.isView(next)) {
        const view = next as any;
        const elements = typeof view.length === "number" ? view.length : view.byteLength;
        nodes += elements;
        // Charged at about what JSON writes for it: a Buffer as a list of
        // numbers ("255,", 4 bytes each); any other view as an object keyed
        // by index ("123":255,), the index digits and about 6 bytes each,
        // 20 more for a float. The JSON length is checked again before $tx
        // is parsed.
        if (Buffer.isBuffer(view)) {
          bytes += view.byteLength * 4;
        } else {
          const float = view instanceof Float32Array || view instanceof Float64Array;
          bytes += elements * (6 + String(elements).length + (float ? 20 : 0));
        }
        if (nodes > maxNodes || bytes > maxBytes) return Endpoints.TREE_TOO_LARGE;
        continue;
      }
      let count = 0;
      if (Array.isArray(next)) {
        count = next.length;
      } else {
        for (const key in next) {
          if (
            Object.prototype.hasOwnProperty.call(next, key) &&
            nodes + ++count > maxNodes
          ) {
            return Endpoints.TREE_TOO_LARGE;
          }
        }
      }
      nodes += count;
      if (nodes > maxNodes) return Endpoints.TREE_TOO_LARGE;
      path.add(next);
      stack.push([next, depth, true]);
      const isArray = Array.isArray(next);
      for (const key of Object.keys(next)) {
        if (stop(key)) return key;
        // JSON writes an object's keys, not an array's indices
        if (!isArray) bytes += key.length;
        if (bytes > maxBytes) return Endpoints.TREE_TOO_LARGE;
        stack.push([(next as any)[key], depth + 1, false]);
      }
    }
    return undefined;
  }

  /**
   * The first reserved key (RESERVED_KEYS) found in value, at any depth, or
   * one of the tree problems (see walkTree)
   *
   * @returns {string | undefined}
   */
  public static reservedKey(value: unknown): string | undefined {
    return Endpoints.walkTree(value, (key) => Endpoints.RESERVED_KEYS.includes(key));
  }

  /** Why value is not a plain tree within the limits (see walkTree), else undefined */
  public static treeProblem(value: unknown): string | undefined {
    return Endpoints.walkTree(value, () => false);
  }

  public static filterPrefix(streamId: string): string {
    // If id length more than 64 trim the start
    if (streamId.length > 64) {
      streamId = streamId.slice(-64);
    }

    // Return just the id
    return streamId;
  }

  /** POST /a/encrypt requests being encrypted now */
  public static encrypting = 0;

  /**
   * Exposes an endpoint to run through the ADAC encryption
   *
   * @deprecated The /a/encrypt endpoint is kept for compatibility only; nodes
   * should not be used as a public encryption oracle. Encrypt client side.
   *
   * @static
   * @param {Host} host
   * @param {*} body
   * @param {boolean} encHeader
   * @param {ActiveDSConnect} db
   * @returns {Promise<any>}
   */
  public static ExternalEncrypt(
    host: Host,
    body: any,
    encHeader: boolean,
    db: ActiveDSConnect
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (encHeader) {
        // security.encryptMax* bound the work one request asks for
        const security = ActiveOptions.get<any>("security", {}) || {};
        const setting = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
        const limits = {
          maxAdac: setting(security.encryptMaxAdac),
          maxNodes: setting(security.encryptMaxNodes),
          maxAdarDepth: setting(security.encryptMaxAdarDepth),
          maxOutputBytes: setting(security.encryptMaxOutputBytes),
          maxRoleLength: setting(security.encryptMaxRoleLength),
          maxRsaBlocks: setting(security.encryptMaxRsaBlocks),
          maxKeyBytes: setting(security.encryptMaxKeyBytes),
        };
        const badShape =
          Endpoints.treeProblem(body) || ActiveCrypto.Secured.shapeProblem(body);
        if (badShape) {
          ActiveLogger.warn("Sent 400 Response (1302)");
          return reject({
            statusCode: 400,
            content: badShape,
          });
        }
        const tooMuch = ActiveCrypto.Secured.overLimit(body, limits);
        if (tooMuch) {
          ActiveLogger.warn("Sent 413 Response (1301)");
          return reject({
            statusCode: 413,
            content: tooMuch,
          });
        }

        // At most security.encryptMaxConcurrent requests (default 4) are
        // encrypted at once on this node; more are answered 503
        const concurrent = setting(security.encryptMaxConcurrent) ?? 4;
        if (Endpoints.encrypting >= concurrent) {
          ActiveLogger.warn("Sent 503 Response (1303)");
          return reject({
            statusCode: 503,
            content: "Too many encrypt requests at once, try again",
          });
        }

        let secureTx = new ActiveCrypto.Secured(db, host.neighbourhood.get(), {
          reference: Home.reference,
          public: Buffer.from(Home.publicPem, "base64").toString("utf8"),
          private: Home.identity.pem,
        });

        // Walk all properties
        Endpoints.encrypting++;
        secureTx
          .encrypt(body as any, limits)
          .finally(() => Endpoints.encrypting--)
          .then((results) => {
            resolve({
              statusCode: 200,
              content: results,
            });
          })
          .catch((error) => {
            ActiveLogger.error(error, "Sent 500 Response (1300)");
            reject({
              statusCode: 500,
              content: error,
            });
          });
      } else {
        ActiveLogger.error("Sent 500 Response (1400)");
        reject({
          statusCode: 500,
          content: "Must be sent over X-Activeledger-Encrypt",
        });
      }
    });
  }

  /**
   * Handle transaction request internally in the ledger. This is how all requests
   * will be submitted into each node's protocol process. Post convertor has already
   * dealt with the validation of the data
   *
   * @static
   * @param {Host} host
   * @param {*} body
   * @returns {Promise<any>}
   */
  public static InternalInitalise(
    host: Host,
    body: any,
    remoteAddr: string,
    retried = false,
    isP2P = false,
    requester?: string
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      // Is the network stable?
      // if (host.getStatus() != NeighbourStatus.Stable) {
      //   ActiveLogger.error("Sent 500 Response (1500)");
      //   return resolve({
      //     statusCode: 500,
      //     content: "Network Not Stable",
      //   });
      // }

      // A reply can leave $tx out; what is there has to be a transaction
      const problem =
        typeof body?.$umid !== "string" || !body.$umid
          ? "Invalid $umid"
          : body.$tx === undefined || body.$tx === null
            ? undefined
            : ActiveDefinitions.transactionProblem(body.$tx);
      if (problem) {
        ActiveLogger.warn(`Sent 400 Response (1601) ${problem}`);
        return reject({ statusCode: 400, content: problem });
      }

      // Cast Body
      let tx = body as ActiveDefinitions.LedgerEntry;

      if (!retried) {
        // Make sure we can also SPI retry so clear if previous node retried
        tx.$spiRetry = false;
      }

      // Send into host pool
      host
        .pending(tx, remoteAddr, true, retried, isP2P, requester)
        .then(async (ledger: any) => {
          let canRetry = false;
          let resolved = false;
          // If it isn't $unanimous then we can reply right away
          //if ((!tx.$unanimous && !tx.$broadcast) || retried) {
          if (!tx.$unanimous || retried) {
            resolved = true;
            resolve({
              statusCode: ledger.status,
              content: ledger.data,
            });
          }

          // Nothing to repair on this path: release the umid, and answer a
          // $unanimous caller that was held back waiting for a possible SPI
          // repair (the others were already answered above). Without this
          // the held-back promise never settled.
          const releaseAndAnswer = () => {
            if (!ledger.dontRelease) {
              host.release(tx.$umid);
            }
            if (!resolved) {
              resolved = true;
              resolve({
                statusCode: ledger.status,
                content: ledger.data,
              });
            }
          };

          // Runs the risk of breaking the network
          // Maybe go back to restore for this?
          // Only safe to run if we can get a lock
          // downside of not doing this is the node can be out of date for a while
          // we can alkways keep trying to get a lock or for when it ISN't locked
          const rewrote = ActiveCacheManager.fetch("rewrote", 500);

          if (ledger?.data?.$nodes && !rewrote.has(tx.$umid)) {
            // rewrote.set(tx.$umid, 1);
            // Phase 1
            // Now if we have an error position incorrect we should just "fix it" assuming there was a commit
            // Phase 2
            // Then later on we can check against other nodes and if we all agree then no need to process

            // Error hasn't actually passed through here correctly
            // That does need to be traced we could check for vote: false
            // but then that will create a lot of unnessary checks

            // Only checking Stream(s) not found here external init could cause problems with people senfing fakes

            if (
              ledger?.data?.$nodes[Home.reference] &&
              ledger.data.$nodes[Home.reference].error
            ) {
              const spiError =
                ledger.data.$nodes[Home.reference].error.indexOf(
                  "Position Incorrect"
                ) !== -1;
              const spi404Error =
                ledger.data.$nodes[Home.reference].error.indexOf(
                  "Stream(s) not found"
                ) !== -1 ||
                Host.heldUnderAnotherId(ledger.data.$nodes[Home.reference].error, tx.$umid);

              if (spiError || spi404Error) {
                // Now we know it needed rewriting stop next checks
                rewrote.set(tx.$umid, 1);

                ActiveLogger.warn(
                  tx.$umid,
                  "SPI NON Origin - Position Incorrect or 404"
                );

                // They may not have commited I maybe the only one!
                if (
                  Endpoints.shouldSelfRepairPosition(
                    ledger.data.$nodes,
                    Home.reference,
                    spiError,
                    spi404Error
                  )
                ) {
                  ActiveLogger.warn(tx.$umid, "SPI NON Origin - Must Check");

                  // TODO - Resolve this copy paste
                  //setTimeout(async () => {
                  const streams = [
                    ...new Set([
                      ...this.labelOrKey(ledger.data.$tx.$i),
                      ...this.labelOrKey(ledger.data.$tx.$o),
                    ]),
                  ];

                  if (streams.length) {
                    // The dedup attempt below (rewrote/break) was disabled in favour
                    // of the plain unconditional push further down - the "break isn't
                    // breaking" bug only applied to that disabled approach.
                    //const rewrote: any = {};
                    // const rewrote = CacheManager.fetch("rewrote", 10000);

                    // loop and add :stream
                    for (let i = streams.length; i--;) {
                      // Stop it checking a stream multiple times from different umids
                      //if (!rewrote.has(streams[i])) {
                      streams.push(`${streams[i]}:stream`);
                      //} else {
                      // Remove from streams
                      //  streams.splice(i, 1);
                      //}
                    }

                    // Has contract data recently been checked
                    //if (
                    //  !rewrote.has(
                    //    `${ledger.data.$tx.$contract.substring(0, 64)}:data`
                    //  )
                    //) {
                    // and contract:data
                    streams.push(
                      `${ledger.data.$tx.$contract.substring(0, 64)}:data`
                    );
                    //}

                    if (streams.length) {
                      // Now if the network writes it, we may read to soon
                      // we don't want a big delay will never catch up
                      // we are also not locked at this point either.

                      const tmp = async () => {
                        // Optimise this loop once we know we have 50+% (or config) (TODO - Make static calc)
                        const consensusReached = Math.ceil(
                          (ActiveOptions.get<any>("consensus", {}).reached /
                            100) *
                          host.neighbourhood.count() -
                          1 // -1 here if we want to exclude this node
                        );

                        const networkStreams =
                          await Endpoints.knockStreamsForSpi(
                            host,
                            {
                              $streams: streams,
                              $umid: tx.$umid,
                            },
                            consensusReached,
                            // Retry only when nobody waits on this repair: the
                            // neighbour has been answered already (`resolved`).
                            // Otherwise its reply is held until this finishes.
                            resolved ? Endpoints.SPI_ASK_TRIES : 1
                          );

                        if (networkStreams.length < consensusReached) {
                          ActiveLogger.warn(
                            `SPI Skipped not enough returned for consensus yet (${networkStreams.length}/${consensusReached})`
                          );
                          // Already asked more than once (knockStreamsForSpi)
                          return;
                        }

                        // umids named in the :stream metas adopted this
                        // round - the transactions this node missed.
                        const repairedStreamsNonOrigin = new Set<string>();

                        // now find the ones that match
                        // One shared, tested tally - see Endpoints.spiConsensus(). It
                        // abstains on any stream some node could not report, rather than
                        // deciding it from a partial sample.
                        const agreed = Endpoints.spiConsensus(
                          networkStreams,
                          consensusReached
                        );

                        const undecided = Object.keys(agreed.abstained);
                        for (let a = undecided.length; a--;) {
                          if (!rewrote.has(undecided[a])) {
                            Endpoints.logAbstention(
                              "#2",
                              undecided[a],
                              agreed.abstained[undecided[a]],
                              agreed.forks[undecided[a]],
                              tx.$umid
                            );
                          }
                        }

                        const gates = new Map<string, { ok: boolean; release: () => void }>();
                        const docs = Object.keys(agreed.winners);
                        try {
                        for (let g = docs.length; g--;) {
                          if (rewrote.has(docs[g])) {
                            continue;
                          }

                          const winningDoc = agreed.winners[docs[g]].doc;
                          ActiveLogger.warn(
                            `SPI ${agreed.winners[docs[g]].votes} >= ${consensusReached} for ${docs[g]}@${agreed.winners[docs[g]].rev}`
                          );

                          // Set umid so we can know to push a 950 error to check
                          rewrote.set(tx.$umid, true);
                          rewrote.set(winningDoc._id, winningDoc._rev);
                          const dblCheck = await host.dbConnection.get(winningDoc._id);
                          if (!dblCheck) {
                            // The data engine answered nothing (the request helper resolves null on
                            // a failed call, e.g. under memory pressure). That is not a missing
                            // document: leave this one for the next pass rather than crash or
                            // overwrite on a guess.
                            ActiveLogger.warn(`SPI #2 could not read ${winningDoc._id}, will retry : ${tx.$umid}`);
                            rewrote.delete(winningDoc._id);
                            continue;
                          }
                          if (dblCheck._rev !== winningDoc._rev) {
                            const gate = await Endpoints.spiMayRewrite(host, winningDoc, dblCheck, tx.$umid, consensusReached, agreed.winners, gates);
                            if (!gate.ok) {
                              rewrote.delete(winningDoc._id);
                              continue;
                            }
                            try {
                            ActiveLogger.error(
                              `SPI REWRITING #2 ${winningDoc._id} @ ${winningDoc._rev} NOT ${dblCheck._rev} : ${tx.$umid} CACHE : ${rewrote.get(winningDoc._id)}`
                            );

                            // See SPI #1 above - a false return is a failed write, not a
                            // completed repair.
                            if (!(await Endpoints.writeWinner(host, winningDoc, dblCheck))) {
                              ActiveLogger.error(
                                `SPI REWRITE FAILED #2 ${winningDoc._id} @ ${winningDoc._rev} : ${tx.$umid} - this node is still out of date`
                              );
                              rewrote.delete(winningDoc._id);
                            } else {
                              canRetry = true;
                              // Same as the origin path: the :stream meta
                              // names the transaction that produced this
                              // revision, which is the one that was missed.
                              repairedStreamsNonOrigin.add(
                                winningDoc._id.replace(":stream", "")
                              );
                            }
                            } finally {
                              gate.release();
                            }
                          }
                        }
                        } finally {
                          Endpoints.spiReleaseGates(gates);
                        }

                        // We should also check to see if this failing umid did actually save (Assume only if SPI rewrite is called)
                        // As it wont be saving it and new doc also should do the same. I think even SPI #1 should do this
                        // Don't have access to protocol/shared.ts#storeError
                        if (rewrote.has(tx.$umid)) {
                          // Try to backfill here and now. The 950 below is
                          // still written either way - it is the durable
                          // retry if this fails or the node dies mid-fetch,
                          // and restore skips work already done.
                          await Endpoints.backfillUmid(host, tx.$umid);

                          // And the transactions actually missed, named in
                          // the :stream metas just adopted. These are the
                          // ones nothing recovered before: state converged
                          // while the umid and its events never arrived.
                          // Same reasoning as the origin path - not awaited.
                          for (const streamId of Array.from(repairedStreamsNonOrigin)) {
                            Endpoints.repairHistoryInBackground(host, streamId, "#2", new Set([tx.$umid]));
                          }

                          ActiveLogger.warn(tx.$umid, `SPI Adding 950 Checker`);
                          // Not awaited: the streams are released below whether or not it is written
                          void Endpoints.recordMissingUmid(host, tx.$umid, 'Vote Failure - "SPI#2 UMID not found');
                        }
                        // No more changes can release
                        // If running here DNR wouldn't of made it
                        if (!ledger.dontRelease) {
                          host.release(tx.$umid);
                        }

                        // Look into don't release above make sure its purpose valid
                        // At this point (or before actually, where we have winner or not)
                        // send a KnockAll to "unlock" the streams so they can continue processing. (Hence eh longer timeout)
                        
                      };

                      if (resolved) {
                        setTimeout(async () => {
                          ActiveLogger.warn(`SPI WAITING - ${tx.$umid}`);
                          tmp().catch((error) =>
                            ActiveLogger.error(error, `SPI repair did not finish : ${tx.$umid}`)
                          );
                          // This timer is key, If cannot find a good value will need to implement locking and retrying
                        }, 500);
                      } else {
                        ActiveLogger.warn(`SPI NOW - ${tx.$umid}`);
                        await tmp();

                        // should work anyway with non broadcast
                        // if (canRetry && (tx.$unanimous || !tx.$broadcast)) {
                        if (canRetry && tx.$unanimous) {
                          ActiveLogger.warn(
                            tx.$umid,
                            `SPI RETRY as it was unanimous and written`
                          );
                          tx.$spiRetry = true;
                          this.InternalInitalise(host, tx, remoteAddr, true)
                            .then(resolve)
                            .catch(reject);
                        } else {
                          ActiveLogger.warn(tx.$umid, `SPI Delay resolved`);
                          return resolve({
                            statusCode: ledger.status,
                            content: ledger.data,
                          });
                        }
                      }
                    } else {
                      releaseAndAnswer();
                    }
                  } else {
                    releaseAndAnswer();
                  }
                  // Faster they're processing without us
                  // Need the delay big files stops the response!
                  //}, 200);
                } else {
                  releaseAndAnswer();
                }
              } else {
                releaseAndAnswer();
              }
            } else {
              if (!ledger.dontRelease) {
                host.release(tx.$umid);
              }

              // most likely a broadcast empty response
              if (!resolved) {
                resolve({
                  statusCode: ledger.status,
                  content: ledger.data,
                });
              }
            }
          } else {
            releaseAndAnswer();
          }
        })
        .catch((error: any) => {
          ActiveLogger.error({ umid: tx.$umid }, "Transaction error");
          ActiveLogger.debug(tx, "Transaction error");
          ActiveLogger.error(error, "Sent 500 Response (1600)");
          // DNR shouldn't be here
          // Only if the pending entry is ours, not an original we replayed
          Endpoints.tidyUp(host, tx);
          return reject({
            statusCode: 500,
            content: error,
          });
        });
    });
  }

  /**
   * What a transaction looks like when passed to another node to run as the
   * entry node: as the client sent it. The owner stamps its own $umid,
   * $datetime, $origin and the rest, and refuses a transaction that arrives
   * already stamped.
   */
  public static forwardBody(tx: ActiveDefinitions.LedgerEntry, extra: any = {}): any {
    const forwarded: any = { ...tx, ...extra };
    for (const stamp of ["$umid", "$datetime", "$origin", "$remoteAddr", "$chain", "$relay", "$leaderOk"]) {
      delete forwarded[stamp];
    }
    return forwarded;
  }

  /**
   * Release what a failed submission holds. The answer to it never depends on this.
   *
   * @private
   * @static
   */
  private static tidyUp(host: Host, tx: ActiveDefinitions.LedgerEntry): void {
    try {
      host.release(tx.$umid, tx);
    } catch (error) {
      ActiveLogger.error(error as any, "Could not release a failed transaction");
    }
  }

  /**
   * Instead of HTTP to internal initalise Activeledger now uses a direct
   * call with a promise wrapper. Other notes still use InternalInitalise
   *
   * @private
   * @static
   * @param {Host} host
   * @param {ActiveDefinitions.LedgerEntry} tx
   * @returns {Promise<any>}
   */
  private static DirectInternalInitalise(
    host: Host,
    tx: ActiveDefinitions.LedgerEntry,
    leaderOwner?: string
  ): Promise<any> {
    return new Promise<any>((resolve, reject) => {
      // Leader mode: another node owns the stream, so it is the one to lead
      if (leaderOwner && leaderOwner !== host.reference) {
        const owner = host.neighbourhood.get(leaderOwner);
        if (owner) {
          ActiveLogger.debug(`Leader transaction forwarded to ${leaderOwner}`);
          owner
            .knock("", Endpoints.forwardBody(tx, { $leaderFwd: true }), true, 0, false)
            .then((ledger) => {
              ledger.rebroadcasted = true;
              resolve(ledger);
            })
            .catch((error) => reject(error));
          return;
        }
        // Not a node this one knows: no leader, the votes decide
      }

      // Is the network stable?
      // if (host.getStatus() != NeighbourStatus.Stable)
      //   return reject({
      //     status: 100,
      //     error: "Network Not Stable",
      //   });

      // Targetted territoriality mapper
      if (tx.$territoriality) {
        // Cannot work with broadcast
        if (tx.$broadcast) {
          return reject({
            status: 100,
            error: "Territoriality not supported in broadcast mode",
          });
        }

        // Get the sending node details
        let sending = host.terriMap(tx.$territoriality);

        // Do we know this territory node address
        if (sending) {
          // If not ourselves intercept
          if (sending !== host.reference) {
            ActiveLogger.info("Rebroadcasting to : " + sending);
            // We need to rebroadcast to sending node
            let rebroadcast = host.neighbourhood.get(sending);
            // Send and wait on their response
            rebroadcast
              .knock("", Endpoints.forwardBody(tx), true, 0, false)
              .then((ledger) => {
                // Add rebroadcast flag
                ledger.rebroadcasted = true;
                resolve(ledger);
              })
              .catch((error) => {
                reject(error);
              });
            // Safe to return
            return;
          }
        } else {
          return reject("Unknown territory");
        }
      }

      // Send into host pool
      host
        .pending(tx, Home.host)
        .then((ledger) => resolve(ledger))
        .catch((error) => {
          ActiveLogger.fatal({ umid: tx.$umid }, "last tx sent in");
          ActiveLogger.debug(tx, "last tx sent in");
          ActiveLogger.fatal(error, "error that is bubbling");
          // DNR shouldn't be here
          // Only if the pending entry is ours, not an original we replayed
          Endpoints.tidyUp(host, tx);
          reject(error);
        });
    });
  }

  /**
   * Show the status of this host home node and its network
   *
   * @static
   * @param {Host} host
   * @param {string} requester
   * @returns {Promise<any>}
   */
  /** Configured neighbours already warned about, so a mismatch is logged once per id */
  private static chainRefused = new Map<string, number>();

  /**
   * The chain id a neighbour sent when it is not this node's own, said once
   * per neighbour and id so a misconfigured node is told why it is refused.
   * Only nodes in the neighbourhood are logged and remembered.
   * Undefined when the neighbour is on this chain (or an older node that
   * sends none).
   */
  private static refuseChain(
    host: Host,
    requester: string,
    peerChain?: string,
    peerAddress?: string
  ): number | undefined {
    const own = ActiveChain.idOf(ActiveOptions.get<any>("chain", null));
    const mismatch = ActiveChain.mismatch(own, peerChain);
    if (
      mismatch !== undefined &&
      host.neighbourhood.get(requester) &&
      Endpoints.chainRefused.get(requester) !== mismatch
    ) {
      Endpoints.chainRefused.set(requester, mismatch);
      ActiveLogger.warn(
        `Neighbour ${peerAddress || requester} is on chain ${mismatch}, this node is on chain ${own}. Not pairing.`
      );
    }
    return mismatch;
  }

  public static helloReceived = 0;

  /**
   * The answer to GET /a/hello: who this node is, signed with its identity, so
   * the asker knows the answer really is from the node it configured (the
   * status answer is unsigned, and anyone who can reach the address can
   * return one). The asker's nonce is inside the signature, so an answer
   * recorded earlier cannot be replayed.
   *
   * `knows` is whether the asker is in this node's neighbourhood (what the
   * status answer says with 200 against 403). `ready` is whether this node has
   * loaded its neighbourhood yet. Only a neighbour that is known (the claimed
   * reference sent from its configured address) is told the version, build
   * and features; anyone else gets the minimum.
   */
  public static hello(
    host: Host,
    requester: string,
    peerChain?: string,
    nonce?: string,
    peerAddress?: string
  ): Promise<any> {
    Endpoints.helloReceived++;
    const own = ActiveChain.idOf(ActiveOptions.get<any>("chain", null));
    const neighbour =
      requester !== "NA" ? host.neighbourhood.get(requester) : undefined;
    // The reference is only a claim in a header, so it counts only from the
    // address configured for that neighbour (the same check the other
    // neighbour routes make). Anyone else is a stranger: told nothing, and
    // nothing is triggered on this node by what they claim.
    const known =
      !!neighbour &&
      !neighbour.graceStop &&
      !!peerAddress &&
      host.neighbourhood.checkFirewall(peerAddress, requester);
    // Every answer is signed, so callers that are not known neighbours share
    // a per-address allowance (see takeHelloToken); neighbours are not limited
    if (!known && !Endpoints.takeHelloToken(peerAddress)) {
      return Promise.resolve({ statusCode: 429, content: "Too Many Requests" });
    }
    const mismatch =
      requester !== "NA"
        ? Endpoints.refuseChain(host, requester, peerChain, peerAddress)
        : undefined;
    if (known && mismatch === undefined) {
      // As a status knock does: a neighbour not home yet has just asked, so ask it back now
      if (!neighbour.isHome) Maintain.checkNeighbour(neighbour);
      Endpoints.rebaseThrottle++;
      if (
        Endpoints.rebaseThrottle > ActiveOptions.get<number>("rebaseThrottle", 8)
      ) {
        Maintain.rebaseNeighbourhood();
        Endpoints.rebaseThrottle = 0;
      }
    }
    const body: any = {
      hello: 1,
      nonce: typeof nonce === "string" ? nonce.slice(0, 64) : "",
      reference: host.reference,
      chain: own ?? null,
      ready: Object.keys(host.neighbourhood.get() || {}).length > 0,
      knows: known,
    };
    if (known) {
      body.version = Endpoints.version() || null;
      body.build = ActiveOptions.get<number>("build", 0);
      body.features = ActiveOptions.get<boolean>("p2pStream", false)
        ? ["p2pStream"]
        : [];
    }
    return Promise.resolve({
      statusCode: 200,
      content: { hello: body, signature: Home.sign(JSON.stringify(body), true) },
    });
  }

  public static statusKnocksReceived = 0;

  /** The longest a local status read waits for the neighbours to answer */
  private static readonly PEER_WAIT_MS = 1000;

  /**
   * Has the neighbours that are home say their version and build again (each
   * at most every ten seconds, see Neighbour.refreshPeer). One that is slow is
   * not waited for: its answer is shown by the next read.
   */
  private static async refreshPeers(host: Host): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(Object.values<Neighbour>(host.neighbourhood.get()).map((n) => n.refreshPeer?.())),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, Endpoints.PEER_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  public static async status(
    host: Host,
    requester: string,
    peerChain?: string,
    peerAddress?: string,
    admin = true
  ): Promise<any> {
    Endpoints.statusKnocksReceived++;
    // The detail below is for a caller on this machine (with the admin
    // token, when security.adminToken is set)
    const local = requester === "NA" && isLoopback(peerAddress) && admin;
    if (local) await Endpoints.refreshPeers(host);
    return new Promise((resolve, reject) => {
      // Everyone can see this endpoint, Other Nodes just need 200 for now
      let neighbour = host.neighbourhood.get(requester);
      if (requester != "NA") {
        // A node on another chain is never paired. Nodes from before the
        // chain id send no header and are let through.
        const own = ActiveChain.idOf(ActiveOptions.get<any>("chain", null));
        const mismatch = Endpoints.refuseChain(host, requester, peerChain, peerAddress);
        if (mismatch !== undefined) {
          // The asker only sees the body (ActiveRequest.send resolves the
          // parsed body, never the status), so the refusal has to be in it
          resolve({ statusCode: 403, content: { chainMismatch: own } });
          return;
        }
        // The reference is only a claim in a header: as in hello(), it
        // counts towards a rebase or a check only from the address
        // configured for that neighbour
        const known =
          !!neighbour &&
          !neighbour.graceStop &&
          !!peerAddress &&
          host.neighbourhood.checkFirewall(peerAddress, requester);

        // Increase Count
        if (known) Endpoints.rebaseThrottle++;

        // A configured neighbour that is not home yet has just knocked: it is
        // up, so look at it now instead of waiting for the next poll
        if (known && !neighbour.isHome) {
          Maintain.checkNeighbour(neighbour);
        }

        // Is this a live request
        if (neighbour && !neighbour.graceStop) {
          resolve({
            statusCode: 200,
          });
        } else {
          resolve({
            statusCode: 403,
          });
        }

        // When should we rebase
        if (
          Endpoints.rebaseThrottle >
          ActiveOptions.get<number>("rebaseThrottle", 8)
        ) {
          // However we can trigger a "rebase" of the ordering if this comes from a node we think is offline
          Maintain.rebaseNeighbourhood();
          Endpoints.rebaseThrottle = 0;
        }
      } else {
        // Prevent circular (Added since no longer creating new left / right using reference for easy identity)
        // Status shouldn't be called much in comparison
        let neighbourhood = host.neighbourhood.get();
        let keys = host.neighbourhood.keys();
        let i = keys.length;
        let neighbours: { [index: string]: object } = {};

        // Loop and build (reduced output now)
        // Hide Host & Port for now (May enable for authenticated requests)
        while (i--) {
          let neighbour = neighbourhood[keys[i]];
          if (!neighbour.graceStop) {
            neighbours[neighbour.reference] = {
              isHome: neighbour.isHome,
              state: neighbour.state ?? (neighbour.isHome ? "home" : "unknown"),
              // Why and since when, only to a caller on this machine: this
              // route answers anyone who can reach the port
              ...(local && neighbour.reason ? { reason: neighbour.reason } : {}),
              ...(local ? { since: neighbour.since } : {}),
              // What it said about itself in its last hello
              ...(local && neighbour.peer ? { peer: neighbour.peer } : {}),
              // The P2P connection to it: up, down, or not used (p2pStream off)
              ...(local
                ? { p2p: neighbour.p2pClient ? (neighbour.p2pClient.ready ? "connected" : "disconnected") : "off" }
                : {}),
            };
          }
        }

        // Send to browser
        resolve({
          statusCode: 200,
          content: {
            status: host.getStatus(),
            reference: host.reference,
            left: Home.left.reference,
            right: Home.right.reference,
            neighbourhood: {
              neighbours: neighbours,
              // Status knocks since this node started: how much of its
              // traffic is neighbour discovery. Local callers only.
              ...(local
                ? {
                    knocks: {
                      sent: Neighbour.statusKnocksSent,
                      received: Endpoints.statusKnocksReceived,
                    },
                  }
                : {}),
            },
            pem: Home.publicPem,
            ...(local ? Endpoints.localStatus(host, neighbourhood, keys) : {}),
          },
        });
      }
    });
  }

  private static packageVersion?: string;

  /** The package version, read once */
  private static version(): string {
    if (Endpoints.packageVersion === undefined) {
      try {
        Endpoints.packageVersion = JSON.parse(
          fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")
        ).version;
      } catch {
        Endpoints.packageVersion = "";
      }
    }
    return Endpoints.packageVersion || "";
  }

  /**
   * How many of the configured neighbourhood are home against how many
   * consensus needs. This node counts itself, as consensus does. Reached
   * means this node can get a transaction through now.
   */
  public static quorum(
    neighbourhood: any,
    keys: string[],
    heard?: ReadonlyMap<string, number>
  ): { configured: number; home: number; needed: number; reached: boolean } {
    const active = keys.filter((key) => !neighbourhood[key].graceStop);
    const configured = active.length;
    const home = active.filter((key) => neighbourhood[key].isHome || heard?.has(key)).length;
    const needed = Endpoints.votesNeeded(
      configured,
      ActiveOptions.get<any>("consensus", {}).reached
    );
    return { configured, home, needed, reached: home >= needed };
  }

  /**
   * The votes consensus needs, worked out the way the commit phase does it:
   * the percentage is taken over the configured neighbourhood, not over the
   * nodes that happen to be up.
   */
  public static votesNeeded(configured: number, percent: number): number {
    for (let votes = 0; votes <= configured; votes++) {
      if ((votes / configured) * 100 >= percent) return votes;
    }
    return configured;
  }

  /**
   * Detail for a caller on this machine: what this node is, how many it can
   * reach against how many consensus needs, and what it is holding.
   */
  private static localStatus(host: Host, neighbourhood: any, keys: string[]): object {
    const quorum = Endpoints.quorum(neighbourhood, keys);
    return {
      node: {
        chain: ActiveChain.idOf(ActiveOptions.get<any>("chain", null)) ?? null,
        build: ActiveOptions.get<number>("build", 0),
        version: Endpoints.version() || null,
        uptimeSeconds: Math.floor(process.uptime()),
      },
      // This node counts itself, as consensus does
      quorum,
      pending: typeof (host as any).pendingCount === "function" ? (host as any).pendingCount() : 0,
      transactions: (host as any).txCounters?.summary?.() ?? null,
      // Unhandled rejections that failed no transaction (see process.ts onRejection)
      unattributedRejections: (host as any).unattributedRejections ?? 0,
      // Unhandled rejections in the host process itself (see Host.watchUnhandled)
      unhandledRejections: (host as any).unhandledRejections ?? 0,
    };
  }

  /**
   * Return stream information stored on this node
   *
   * @static
   * @param {ActiveDSConnect} db
   * @param {*} body
   * @param {Host} [host]
   * @param {boolean} [clientOnly=false] the caller is not a neighbour: only
   * stream ids (HybridApi.isStreamId), bare or with a ":stream", ":data" or
   * ":umid" suffix; no database documents ("_" ids) or other suffixes
   * @returns {Promise<any>}
   */
  public static streams(
    db: ActiveDSConnect,
    body: any,
    host?: Host,
    clientOnly: boolean = false
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      // Stream ids are strings. Anything else (an array, an object) would
      // slip past the ":volatile" check below, which looks inside a string,
      // and still be turned into a document id by the storage connector.
      const bad = () =>
        reject({ statusCode: 400, content: "Request not allowed" });
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return bad();
      }
      if (body.$streams !== undefined && body.$streams !== null && body.$streams !== false) {
        if (!Array.isArray(body.$streams) || body.$streams.some((id: unknown) => typeof id !== "string")) {
          return bad();
        }
      } else if (body.$stream !== undefined && typeof body.$stream !== "string") {
        return bad();
      } else if (body.$rev !== undefined && typeof body.$rev !== "string") {
        return bad();
      }

      if (clientOnly) {
        const ids: string[] = body.$streams
          ? body.$streams
          : body.$stream !== undefined
          ? [body.$stream]
          : [];
        const readable = (id: string) =>
          HybridApi.isStreamId(id.replace(/:(stream|data|umid)$/, ""));
        if (!ids.every(readable)) {
          return reject({ statusCode: 403, content: "Request not allowed" });
        }
      }

      if (body.$streams) {
        // Restrict Access to any volatile requests
        // Ids, not promises - they are read together in one call below.
        const fetchStream: string[] = [];

        // Streams this node holds but cannot report on right now
        const unavailable: { _id: string; locked: boolean }[] = [];

        for (let i = body.$streams.length; i--;) {
          // Check that :volatile doesn't exist
          if (body.$streams[i].indexOf(":volatile") !== -1) {
            // End exectuion
            return reject({
              statusCode: 403,
              content: "Request not allowed",
            });
          }

          const holdValue = body.$streams[i].replace(":stream", "");

          // Read only - this endpoint takes no lock of its own.
          //
          // It used to Locker.hold(holdValue, "SPI") for a second per
          // request. host.ts's hold() refuses a transaction if ANY of its
          // streams is already held, by anything, including "SPI" - so a
          // stream that several peers were asking about had a read lock on
          // it more or less continuously, and the transaction that wanted
          // to write it was pushed into the busy-locks queue over and over.
          // Observed on a live network as a contract update running for 30
          // seconds to its TTL, against a background of
          // "Lock busy ... requested by SPI", while SPI was only ever
          // trying to read.
          //
          // Nothing needed the lock. Two nodes reconciling the same stream
          // at once each rewrite their OWN copy to the revision the
          // majority voted for, so the writes are idempotent and cannot
          // race each other.
          // A stream this node is writing cannot be sampled safely, with
          // one exception: the transaction holding it is the SAME one the
          // asking node is running SPI for, AND this node has already voted
          // against it. A node that voted no never reaches commit(), so its
          // copy is not going to move and reading it is safe.
          //
          // That exception is the whole point. A broadcast contract update
          // locks its output stream on every node, so when the origin's own
          // vote fails and it runs SPI, every peer is holding the very
          // stream it needs to ask about - and answers "locked". The origin
          // abstains on a sample its own transaction spoiled, and a node
          // that is the origin of the transaction it is behind on can never
          // heal. With this, the three peers that rejected it answer with
          // their real revision, the origin gets a clean majority, and it
          // corrects itself inside the same failed round.
          //
          // The vote check is not optional. Without it this reads a stream
          // a peer may be committing, and a commit writes the state
          // document and its :stream meta in one batch while SPI fetches
          // them as two requests - so a mid-commit sample can pair
          // state@43 with meta@21. Writing that pair locally makes
          // meta._rev:state._rev permanently wrong, which is a worse fault
          // than the one being fixed and is not repairable by SPI.
          //
          // What actually makes a locked stream safe to report is one
          // thing only: the holder will never write it. A node that voted
          // no never reaches commit(), so its copy cannot move.
          //
          // This used to demand something stricter and unrelated - that
          // the lock be held by the ASKER'S OWN transaction - because that
          // was the case it was written for (a broadcast contract update
          // whose origin lags, where every peer holds the very stream the
          // origin needs to ask about). But whose transaction holds the
          // lock says nothing about whether this node's copy is stable.
          // Two nodes can each be sitting on a rejected transaction for
          // the same stream and both were refusing to answer, for no
          // reason beyond not having been asked by the right umid.
          //
          // So ask the question that carries the safety: whoever holds
          // this lock, have I voted against THEM? Streams held by a
          // transaction this node is still voting on, or has voted yes on
          // and may commit, are refused exactly as before.
          // A contract data document is locked under the key a declared
          // writer takes (contractDataLockForm), not under its id
          const lockKey = holdValue.endsWith(":data")
            ? ActiveDefinitions.contractDataLockForm(holdValue)
            : holdValue;
          const holder = Locker.holder(lockKey);
          const holderWillNotCommit = !!holder && !!host?.willNotCommit(holder);

          if (Locker.has(lockKey) && !holderWillNotCommit) {
            // Held by a transaction, so this node cannot report the stream
            // right now. Saying nothing is indistinguishable from "I do not
            // have it", and the caller votes on whatever comes back - so
            // the stream is under-reported and a minority revision can
            // carry the vote. Answer with a marker instead. It has no
            // _rev, so an older node's tally ignores it exactly as it
            // ignored the silence.
            //
            // Note this is reachable precisely when it hurts most. Only
            // streams named in $i/$o are locked, so the streams SPI is
            // asked to arbitrate are exactly the ones the triggering
            // transaction declared, and that transaction is still in
            // flight on every node when SPI runs.
            unavailable.push({ _id: body.$streams[i], locked: true });
          } else {
            fetchStream.push(body.$streams[i]);
          }
        }

        if (fetchStream.length) {
          // ONE read for the whole sample, not one per stream.
          //
          // This used to be Promise.all() over a db.get() per id, and db is
          // an HTTP client - so a sample of a stream plus its :stream meta
          // was two independent requests to the data store, concurrent but
          // unordered. A commit lands both documents in a single leveldb
          // batch, so a batch completing between those two responses hands
          // back state@43 paired with meta@21. Writing that pair makes
          // meta._rev:state._rev permanently wrong and SPI cannot repair
          // it - the torn read the lock check above exists to avoid.
          //
          // allDocs({keys}) is one request, and inside the store it is one
          // driver.getMany() over all the keys, which cannot straddle a
          // batch write. It is also N-1 fewer round trips per sample on a
          // path that runs for every transaction that fails its position
          // check.
          //
          // include_docs is set for CouchDB's benefit; LevelMe's keys
          // branch returns the documents either way.
          db.allDocs({ keys: fetchStream, include_docs: true })
            .then((result: any) => {
              // CouchDB and LevelMe both answer { rows: [{ doc }] } here.
              // A key the node does not hold still occupies a row, with no
              // doc - the ._id check below drops those, exactly as the
              // previous code dropped a failed get().
              const docs = (result?.rows || []).map((row: any) => row?.doc).filter(Boolean);
              // Could just pass docs but that will send unnecessary data at this point
              const streams = [];
              for (let i = docs.length; i--;) {
                // Make sure not an error
                if (docs[i]._id) {
                  // streams.push({
                  //   _id: docs[i]._id,
                  //   _rev: docs[i]._rev,
                  // });
                  streams.push(docs[i]);

                  // Problem, it seems when unlocking they select wrong one next?
                  // const holdValue = docs[i]._id.replace(":stream", "");
                  // Locker.release(holdValue, "SPI");
                  // ActiveLogger.info(`SPI EPS FETCH RELEASE ${holdValue}`);
                }
              }
              return resolve({
                statusCode: 200,
                content: streams.concat(unavailable as any),
              });
            })
            .catch(() => {
              // Don't mind an error so lets say everyting is ok
              return resolve({
                statusCode: 200,
                content: unavailable,
              });
            });
        } else {
          return resolve({
            statusCode: 200,
            content: unavailable,
          });
        }
      } else {
        if (body.$stream && body.$rev) {
          // Restrict Access to any volatile requests
          // Check that :volatile doesn't exist
          if (body.$stream.indexOf(":volatile") !== -1) {
            // End exectuion
            return reject({
              statusCode: 403,
              content: "Request not allowed",
            });
          }

          // Get the specific
          db.get(body.$stream, {
            _rev: body.$rev,
          })
            .then((results: any) => {
              // Make sure matching rev
              if (results._rev != body.$rev) {
                results = [];
              }
              return resolve({
                statusCode: 200,
                content: results,
              });
            })
            .catch(() => {
              // Don't mind an error so lets say everyting is ok
              return resolve({
                statusCode: 200,
                content: [],
              });
            });
        } else {
          // Bad Request
          ActiveLogger.error("Sent 500 Response (1610)");
          return reject({
            statusCode: 500,
            content: "Internal Server Error",
          });
        }
      }
    });
  }

  /**
   * Return all stream information
   *
   * @static
   * @param {ActiveDSConnect} db
   * @param {*} [start]
   * @returns {Promise<any>}
   */
  public static all(db: ActiveDSConnect, start?: any): Promise<any> {
    return new Promise((resolve, reject) => {
      // Setup Search Options
      let options: any = { limit: 500 };
      if (start) {
        // startkey is inclusive, so skip the row the caller already has.
        // This used to skip two "for the meta and the volatile", but the
        // volatile rows are filtered out below and not every row is followed
        // by one, so it dropped a real document at every page boundary.
        options.startkey = start;
        options.skip = 1;
      }

      db.allDocs(options)
        .then((response: any) => {
          resolve({
            statusCode: 200,
            content: response.rows
              .map(Endpoints.allMap)
              .filter(Endpoints.allFilter),
          });
        })
        .catch(() => {
          // Problem on the server
          reject({ error: 3 });
        });
    });
  }

  /** The most umid rows one `umids` answer carries */
  public static readonly UMIDS_PAGE_MAX = 500;

  /**
   * This node's umid index after a time, for a neighbour that is catching up
   * (see docs/design/2026-11-20-catch-up.md). Rows are `umid:<ms>,<umid>` in
   * the events database, the time being when this node wrote the row, oldest
   * first. `more` says a further page exists.
   *
   * @static
   * @param {ActiveDSConnect} dbe The events database
   * @param {string} from Milliseconds since the epoch
   * @param {number} [limit] Capped at UMIDS_PAGE_MAX
   * @returns {Promise<any>}
   */
  public static umids(
    dbe: ActiveDSConnect,
    from: string,
    limit?: number
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const start = /^\d{1,15}$/.test(from) ? parseInt(from, 10) : NaN;
      if (!Number.isFinite(start)) {
        return reject({ statusCode: 400, content: "Bad time" });
      }
      const page = Math.min(
        Endpoints.UMIDS_PAGE_MAX,
        Math.max(1, Math.floor(Number(limit)) || Endpoints.UMIDS_PAGE_MAX)
      );
      // One more than asked for, to know whether there is another page
      dbe
        .allDocs({ startkey: `umid:${start}`, endkey: "umid;", limit: page + 1 })
        .then((response: any) => {
          const rows: { umid: string; timestamp: string }[] = [];
          for (const row of response?.rows || []) {
            const [stamp, umid] = String(row.id ?? row._id ?? "").split(",");
            if (!umid) continue;
            rows.push({ umid, timestamp: stamp.replace("umid:", "") });
          }
          resolve({
            statusCode: 200,
            content: { rows: rows.slice(0, page), more: rows.length > page },
          });
        })
        .catch(() => reject({ statusCode: 500, content: "Could not read the index" }));
    });
  }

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
   * @param {Host} host
   * @param {string} umid
   * @returns {Promise<boolean>} true if the umid is now present locally
   */
  public static async backfillUmid(host: Host, umid: string): Promise<boolean> {
    return Sync.backfillUmid(Endpoints.syncContext(host), umid);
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
   * where a lost umid is not.
   *
   * @private
   * @static
   */
  private static async replaySpiEvents(host: Host, umidDoc: any): Promise<void> {
    return Sync.replaySpiEvents(Endpoints.syncContext(host), umidDoc);
  }

  /**
   * How far back a single walk will go before giving up.
   *
   * A node this far behind has a bigger problem than one stream, and a
   * full activerestore is the right tool - grinding through an unbounded
   * chain one network fetch at a time would be slower and would hold the
   * SPI path open while doing it.
   */
  private static readonly UMID_WALK_LIMIT = 100;

  /**
   * Pause between hops, so a walk never competes with live traffic.
   *
   * These are old umids. The stream data and the transactions happening now
   * are what matter, which is why a node fast-forwards to the tip and
   * repairs its history afterwards - late repair, never no repair. There is
   * nothing to gain from fetching a hundred of them as fast as the network
   * will answer.
   *
   * Node is single threaded and every hop is I/O, so a walk already yields
   * constantly and does not hold the CPU away from anything. This is about
   * the resources it shares regardless of that: the storage engine and the
   * sockets. Spacing the hops turns a burst into a trickle - a full
   * hundred-hop walk spreads over about five seconds instead of hammering
   * for as long as it takes.
   *
   * A separate process would not help here. It would not reclaim CPU that
   * is not being spent, and it would not avoid the shared store or network
   * either - it would only move which process makes the same calls, while
   * making repair depend on that process being alive.
   */
  // Not readonly so a test can drive a hundred hops without waiting five
  // real seconds for them. Production never writes to it.
  public static UMID_WALK_HOP_DELAY_MS = 50;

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
   * @param {Host} host
   * @param {string} streamId the stream being repaired
   * @param {string} fromUmid the network's current umid for that stream
   * @param {Set<string>} [justStored] See SyncContext.justStored
   * @returns {Promise<{ recovered: string[]; stoppedAt: string }>}
   */
  public static async walkUmidHistory(
    host: Host,
    streamId: string,
    fromUmid: string,
    justStored?: Set<string>
  ) {
    return Sync.walkUmidHistory(
      { ...Endpoints.syncContext(host), justStored },
      streamId,
      fromUmid
    );
  }

  /**
   * Adapts the host's connections to what the shared sync logic needs.
   * The limits are read here on every call, because tests move them.
   *
   * @private
   * @static
   */
  private static syncContext(host: Host): Sync.SyncContext {
    return {
      store: host.dbConnection,
      events: host.dbEventConnection,
      peers: {
        umid: (umid) => host.neighbourhood.knockAll(`umid/${encodeURIComponent(umid)}`, null, true),
      },
      walkLimit: Endpoints.UMID_WALK_LIMIT,
      hopDelayMs: Endpoints.UMID_WALK_HOP_DELAY_MS,
      idCheck: Sync.idCheckMode(
        ActiveOptions.get<number>("build", 0),
        ActiveOptions.get<any>("security", {})
      ),
      // A transaction adopted this way is as committed as any other
      onAdopted: (_umid, doc) => {
        const tx = doc?.umid;
        host.noteStored?.(_umid, tx?.$tx?.$expire);
        if (tx?.$tx) host.noteCommitted?.(tx);
        // Only from TransactionId.DERIVED_BUILD does a document hold $attempt. Under its first id too, as when it is committed
        if (tx?.$attempt !== undefined && !ActiveCrypto.TransactionId.problem(tx)) {
          host.rememberResent?.(tx.$replaces, _umid, tx.$tx?.$expire, true);
        }
      },
    };
  }

  /** Walks running right now, so the same one never runs twice at once. */
  private static historyRepairInFlight = new Set<string>();

  /** When each umid was last checked, so a busy stream stays quiet. */
  private static historyRepairLastRun = new Map<string, number>();

  /**
   * How long before the same umid is worth checking again.
   *
   * A gap does not heal itself, so skipping only ever delays a repair -
   * the next commit past the window finds it.
   */
  private static readonly HISTORY_REPAIR_COOLDOWN_MS = 30_000;
  private static historyRepairSweptAt = 0;

  /**
   * After a commit, check whether this node is missing the history behind
   * the transaction it just wrote - and if so, go and get it.
   *
   * SPI is not the only way a node adopts state it did not derive. A node
   * that was down comes back, takes part in the next round, and ends up
   * holding the network's revision directly - which is correct and wanted.
   * But it wrote one umid, for the transaction it just took part in, and
   * has nothing for the fifty before it. State jumps; history does not
   * follow, and nothing anywhere reports a gap.
   *
   * Wiring the walk only to SPI missed exactly that case: SPI never fires,
   * so the walk never ran, and a node could sit with correct state and an
   * empty feed indefinitely.
   *
   * Cheap enough to do on every commit: one local read of the umid just
   * written, then one held-check per stream it touched. Only a real hole
   * costs anything more, and the walk itself is detached.
   *
   * @static
   * @param {Host} host
   * @param {string} umid the transaction just committed here
   * @param {string[]} [updatedStreams] the stream ids this node's commit updated, when the caller already holds them (the worker reports them). Saves the local read of the umid document; an empty list means the transaction touched no stream, so there is nothing to repair.
   */
  public static repairHistoryAfterCommit(host: Host, umid: string, updatedStreams?: string[]): Promise<void> {
    if (!umid) {
      return Promise.resolve();
    }

    // One at a time, and not on every single commit.
    //
    // Two separate problems. A walk that ran twice over the same umid would
    // duplicate the network fetches for no gain, and two overlapping walks
    // down the same chain would race each other into the same writes -
    // harmless, because every write here is idempotent, but pure waste and
    // exactly the sort of thing that turns into a thundering herd on a busy
    // stream.
    //
    // And the check itself is not free: it asks the network for the umid
    // just written, which on a healthy node finds nothing missing. Doing
    // that per commit would add a broadcast per transaction to a path that
    // was previously silent. The cooldown makes it per STREAM per window
    // instead, which keeps a busy stream quiet while still noticing a gap
    // within seconds of one appearing.
    //
    // Skipping is always safe: a gap does not heal itself, so the next
    // commit after the window finds it. Late repair, never no repair.
    //
    // The in-flight guard is keyed by umid because it is about one walk not
    // running twice. The cooldown must NOT be - a umid is a hash of the
    // whole transaction, so every commit brings a key that has never been
    // seen, the lookup always misses and the branch never runs. Keyed that
    // way it rate limited nothing at all and every commit still broadcast.
    // The streams are what repeat, so the streams are what to count.
    if (Endpoints.historyRepairInFlight.has(umid)) {
      return Promise.resolve();
    }
    // Told it touched no stream (a read, a check): no chain moved, so there
    // is no gap to look for and no reason to ask the network.
    if (updatedStreams && !updatedStreams.length) {
      return Promise.resolve();
    }
    Endpoints.historyRepairInFlight.add(umid);

    return (async () => {
      try {
        // Which streams did this transaction touch? Read that locally -
        // the stream ids in our own copy are correct even on a node that
        // was behind; only `prev` is stale, which is why the authoritative
        // fetch below still happens. Doing it in this order means a stream
        // inside its cooldown costs one local read and no network at all.
        let localStreams: string[] = updatedStreams ? [...updatedStreams] : [];
        if (!updatedStreams) {
          try {
            const localDoc = await host.dbConnection.get(`${umid}:umid`);
            localStreams = (localDoc?.streams?.updated || [])
              .map((entry: any) => entry?.id)
              .filter(Boolean);
            // We hold the transaction and it updated no stream: no chain
            // moved, so no gap to look for. (Falling through here asked all
            // the peers for it, on every such commit: the cooldown below is
            // per stream, and there is no stream.)
            if (localDoc && localDoc._id && !localStreams.length) {
              return;
            }
          } catch {
            // No local copy - fall through and let the network decide
          }
        }

        if (localStreams.length) {
          const now = Date.now();
          const due = localStreams.filter(
            (id) =>
              now - (Endpoints.historyRepairLastRun.get(id) || 0) >=
              Endpoints.HISTORY_REPAIR_COOLDOWN_MS
          );
          if (!due.length) {
            return;
          }
          for (const id of due) {
            Endpoints.historyRepairLastRun.set(id, now);
          }
        }

        // Deliberately NOT the local copy.
        //
        // `prev` is captured at commit time from the node's own :stream
        // meta, so on a node that was behind it points at whatever that
        // node last believed - the creation, say - rather than at the
        // transaction the network actually superseded. That is exactly
        // backwards on the only node that needs the chain, and reading the
        // local document here made this trigger a no-op in precisely the
        // case it was written for.
        //
        // A peer that was up has the right pointer, so take it from the
        // majority copy. Same source of truth the walk itself uses.
        const responses = await host.neighbourhood.knockAll(
          `umid/${encodeURIComponent(umid)}`,
          null,
          true
        );
        const grouped: { [hash: string]: { count: number; doc: any } } = {};
        for (let i = responses.length; i--; ) {
          const response = responses[i];
          if (!response?.streams) continue;
          const hash = ActiveCrypto.Hash.getHash(JSON.stringify(response));
          grouped[hash]
            ? grouped[hash].count++
            : (grouped[hash] = { count: 1, doc: response });
        }
        const hashes = Object.keys(grouped);
        if (!hashes.length) {
          return;
        }
        const doc =
          grouped[hashes.sort((a, b) => grouped[b].count - grouped[a].count)[0]]
            .doc;

        const updated = doc?.streams?.updated;
        if (!Array.isArray(updated) || !updated.length) {
          return;
        }

        for (const entry of updated) {
          const prev = entry?.prev;
          const streamId = entry?.id;
          if (!prev || !streamId) {
            // A creation has no prev, and nothing to walk behind it.
            continue;
          }

          // The common case by far: we have the one before, so there is no
          // gap and this costs a single local read.
          try {
            const held = await host.dbConnection.get(`${prev}:umid`);
            if (held && held._id) {
              continue;
            }
          } catch {
            // Missing - which is the whole point
          }

          const walk = await Endpoints.walkUmidHistory(host, streamId, prev);
          if (walk.recovered.length) {
            ActiveLogger.warn(
              `SPI WALK (post-commit) ${streamId} recovered ${walk.recovered.length} umid(s), stopped: ${walk.stoppedAt}`
            );
          }
          await Endpoints.recordIncompleteWalk(
            host,
            streamId,
            walk,
            prev,
            "(post-commit)"
          );
        }
      } catch (error) {
        // Detached from the transaction path - must never surface into it
        ActiveLogger.error(error, `SPI WALK (post-commit) failed for ${umid}`);
      } finally {
        // Always, or one thrown error wedges this umid permanently
        Endpoints.historyRepairInFlight.delete(umid);
        Endpoints.pruneHistoryRepairMemory();
      }
    })();
  }

  /**
   * Leaves a durable record when a walk stopped before it ran out of history.
   *
   * Without this a partial walk existed only as a log line: the node kept
   * whatever it recovered, still had a hole behind it, and nothing outside
   * the log said so. The post-commit path did not even do that - it logged
   * what it recovered and dropped the rest silently.
   *
   * The umid recorded is the one the walk could not get past, never the one
   * it started from. The starting umid is present by definition, so a
   * recovery attempt against it finds nothing to do and the hole stays.
   *
   * Note this is a record, not a retry loop. The retrying is activerestore's:
   * its interagent keeps the record and asks the peers again after a growing
   * wait, archiving it as failed after ten tries, so a umid no peer can serve
   * yet is still picked up later. A node without a restore agent has no retry.
   *
   * @private
   * @static
   */
  private static async recordIncompleteWalk(
    host: Host,
    streamId: string,
    walk: { complete: boolean; frontier?: string; stoppedAt: string },
    fallbackUmid: string,
    label: string
  ): Promise<void> {
    if (walk.complete) {
      return;
    }

    // The hop limit is the one incomplete ending a 950 cannot help with.
    // The record asks the interagent to fetch ONE umid from peers; here the
    // hole is every hop beyond the limit, so fetching the frontier closes a
    // hundredth of it, does not resume the walk, and the document is purged
    // after the attempt either way. walkUmidHistory already logs that a full
    // restore is the right tool from here, which is the actual answer.
    if (walk.stoppedAt === "limit reached") {
      return;
    }

    const stuckOn = walk.frontier || fallbackUmid;
    ActiveLogger.warn(
      `SPI WALK ${label} ${streamId} left history behind - stopped: ${walk.stoppedAt}`
    );
    ActiveLogger.warn(stuckOn, `SPI Adding 950 Checker ${label}`);
    await Endpoints.recordMissingUmid(host, stuckOn, `Vote Failure - "SPI${label} UMID not found`);
  }

  /**
   * Writes the 950 error document that has the restore agent fetch a umid.
   * One that could not be written is logged. Never rejects.
   *
   * @private
   * @static
   */
  private static async recordMissingUmid(host: Host, umid: string, reason: string): Promise<void> {
    const row = {
      _id: `${umid}:${Date.now()}`,
      code: 950,
      processed: false,
      umid,
      transaction: {
        $broadcast: true,
        $tx: {},
        $revs: {},
      },
      reason,
    };
    try {
      await confirmWrite(() => host.dbErrorConnection.post(row, WRITE_TIMEOUT_S), { what: `Error document ${row._id}` });
    } catch (error) {
      ActiveLogger.error(`SPI 950 not written, ${umid} is not left for restore: ${(error as Error).message}`);
    }
  }

  /**
   * Keeps the cooldown map from being a slow memory leak.
   *
   * One entry per umid repaired would grow for the life of the process.
   * Entries older than the cooldown cannot affect a decision, so they are
   * dropped once the map is big enough to be worth the sweep.
   *
   * @private
   * @static
   */
  private static pruneHistoryRepairMemory(): void {
    if (Endpoints.historyRepairLastRun.size < 1000) {
      return;
    }
    // At most one sweep a second: past 1000 entries this runs on every commit,
    // and an entry that is a second late going costs nothing
    const now = Date.now();
    const since = now - Endpoints.historyRepairSweptAt;
    if (since >= 0 && since < 1000) {
      return;
    }
    Endpoints.historyRepairSweptAt = now;
    const cutoff = now - Endpoints.HISTORY_REPAIR_COOLDOWN_MS;
    // Deleting the entry being visited is safe while iterating a Map
    for (const [key, at] of Endpoints.historyRepairLastRun) {
      if (at < cutoff) {
        Endpoints.historyRepairLastRun.delete(key);
      }
    }
  }

  /**
   * Repair a stream's umid history without holding anything up.
   *
   * Started, never awaited. The transaction that triggered SPI has a client
   * waiting on it, and a walk is up to UMID_WALK_LIMIT sequential network
   * fetches - nothing in the transaction depends on the history being back,
   * so making the client wait for it would be trading a real latency cost
   * for no correctness gain.
   *
   * Safe to fire and forget only because of what happens when it fails: a
   * 950 is written, restore picks it up, and the work survives a crash.
   * That is the difference between this and a bare emit that disappears -
   * the fast path is an optimisation over a durable one, not a replacement
   * for it.
   *
   * @private
   * @static
   */
  private static repairHistoryInBackground(
    host: Host,
    streamId: string,
    label: string,
    justStored?: Set<string>
  ): void {
    void Endpoints.repairHistoryNow(host, streamId, label, justStored);
  }

  /**
   * Fill in the umids behind a stream's current one (stops at one already
   * held), recording what could not be recovered. Never throws.
   *
   * @static
   * @param {Host} host
   * @param {string} streamId
   * @param {string} label Where it came from, for the log
   * @param {Set<string>} [justStored] See SyncContext.justStored
   */
  public static async repairHistoryNow(
    host: Host,
    streamId: string,
    label: string,
    justStored?: Set<string>
  ): Promise<void> {
    {
      try {
        const adopted = await Endpoints.currentUmidFor(host, streamId);
        if (!adopted) {
          return;
        }

        const walk = await Endpoints.walkUmidHistory(host, streamId, adopted, justStored);

        if (walk.recovered.length) {
          ActiveLogger.warn(
            `SPI WALK ${label} ${streamId} recovered ${walk.recovered.length} umid(s), stopped: ${walk.stoppedAt}`
          );
        }

        // Whether anything was recovered says nothing about whether the job
        // is done, and this used to return early whenever it was non-zero.
        // A walk that recovered fifty umids and then hit a chain it could
        // not follow logged that fact and left it there: no record outside
        // the log, no retry, and nothing to tell an operator the stream
        // still had a hole. Only a walk that recovered *nothing* ever
        // earned one, which is the least likely case.
        //
        // The walk itself now says whether it ran out of history or out of
        // road, so that is what decides.
        await Endpoints.recordIncompleteWalk(
          host,
          streamId,
          walk,
          adopted,
          label
        );
      } catch (error) {
        // Must never surface into the transaction path it was detached from
        ActiveLogger.error(error, `SPI WALK ${label} ${streamId} failed`);
      }
    }
  }

  /**
   * The umid this node currently believes produced a stream's state.
   *
   * Read from the stream's own :stream meta after a repair, rather than
   * from whichever document the tally happened to rewrite. A round may
   * rewrite only the state document, which carries no umid at all - taking
   * it from there meant the walk simply never started in exactly the case
   * it was built for.
   *
   * @private
   * @static
   */
  private static async currentUmidFor(
    host: Host,
    streamId: string
  ): Promise<string | undefined> {
    try {
      const meta = await host.dbConnection.get(`${streamId}:stream`);
      return meta?.umid || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The umid a given umid document replaced, for one stream.
   *
   * Reads refStreams.updated, matching on the stream id. A creation lives
   * in refStreams.new and carries no prev, which is what makes the start of
   * a stream a natural terminator.
   *
   * @private
   * @static
   */
  private static previousUmidFor(
    umidDoc: any,
    streamId: string
  ): string | undefined {
    return Sync.previousUmidFor(umidDoc, streamId);
  }

  /**
   * Gets UMID Document
   *
   * @static
   * @param {ActiveDSConnect} db
   * @param {string} umid
   * @returns {Promise<any>}
   */
  public static umid(db: ActiveDSConnect, umid: string): Promise<any> {
    return new Promise((resolve, reject) => {
      // Fetch and return
      db.get(umid + ":umid")
        .then((response: any) => {
          resolve({
            statusCode: 200,
            content: response,
          });
        })
        .catch(() => {
          // Problem on the server
          reject({ error: 2 });
        });
    });
  }

  /**
   * Map the list documents
   *
   * @private
   * @static
   * @param {*} row
   * @returns
   */
  private static allMap(row: any) {
    return { id: row.id, rev: row.value.rev };
  }

  /**
   * Filter out the volatile streams, and a row that has no id
   *
   * @private
   * @static
   * @param {*} row
   */
  private static allFilter(row: any) {
    return !!row.id && row.id.indexOf(":volatile") === -1;
  }

  /**
   * Signed for mail (post) validator and convertor
   *
   * @static
   * @param {Host} host
   * @param {*} body
   * @param {boolean} encryptHeader
   * @param {string} [remoteAddr] The sender's address
   * @returns {Promise<any>}
   */
  public static postConvertor(
    host: Host,
    body: string | Buffer,
    encryptHeader: boolean,
    remoteAddr: string = ""
  ): Promise<any> {
    return new Promise(async (resolve, reject) => {
      let data: Buffer;
      // Bodies from outside the node: msgpack or JSON only, and gzip no
      // larger than a request may be
      const untrusted = {
        trusted: false,
        maxOutputLength:
          ActiveOptions.get<any>("security", {})?.maxRequestBytes ?? 16 * 1024 * 1024,
      };

      // A plain JSON body arrives here already decoded to a string. The general
      // route below would encode it to a Buffer only for deserialize to decode
      // it again (two UTF-8 decodes and an encode for nothing: the binary
      // formats deserialize sniffs for cannot survive having been a string).
      // So parse the string we have. Anything else, a Buffer or an encrypted
      // body or text that is not a JSON object, keeps the general route.
      let bodyObject: any;
      let parsedDirect = false;
      if (
        !encryptHeader &&
        typeof body === "string" &&
        body.charCodeAt(0) === 0x7b // {
      ) {
        try {
          bodyObject = JSON.parse(body);
          parsedDirect = true;
        } catch {
          // Not valid JSON as it stands: let the general route decide
        }
      }

      // Handle Decryption if needed
      if (parsedDirect) {
        data = Buffer.alloc(0);
      } else if (encryptHeader) {
        ActiveLogger.info("Encrypted Transaction Inbound");
        // One string is counted and decrypted
        const cipher = typeof body === "string" ? body : body.toString();
        if (
          !(remoteAddr && host.neighbourhood.checkFirewall(remoteAddr)) &&
          !Endpoints.takeDecryptToken(remoteAddr, Endpoints.decryptBlocks(cipher))
        ) {
          ActiveLogger.warn(`Encrypted request limit reached for ${remoteAddr}`);
          return reject({
            statusCode: 429,
            content: "Too Many Encrypted Requests",
          });
        }
        try {
          // A client's encrypted body: security.maxEncryptedBodyBytes, 128 KiB
          // unless set
          data = Buffer.from(
            host.decrypt(cipher, Endpoints.clientDecryptLimit()),
            "base64"
          );
        } catch {
          ActiveLogger.error("Sent 500 Response (1700)");
          return reject({
            statusCode: 500,
            content: "Decryption Error",
          });
        }
      } else {
        data = typeof body === "string" ? Buffer.from(body) : body;
      }

      try {
        if (!parsedDirect) {
          bodyObject = await ActiveClone.deserialize(data, untrusted);
          // A binary body can carry values JSON cannot (NaN, Infinity, dates,
          // sets, typed arrays). $tx is signed and stored as JSON, so it is
          // taken as JSON would give it.
          // The decoder can return one object in several places, which JSON
          // writes out again each time (counted that way against the size
          // limits), or inside itself, which is refused before conversion.
          if (bodyObject && typeof bodyObject.$tx === "object" && bodyObject.$tx !== null) {
            if (Endpoints.treeProblem(bodyObject)) {
              return reject({ statusCode: 400, content: "Invalid Transaction" });
            }
            const json = JSON.stringify(bodyObject.$tx);
            if (typeof json !== "string" || json.length > Endpoints.TREE_MAX_BYTES) {
              return reject({ statusCode: 400, content: "Invalid Transaction" });
            }
            bodyObject.$tx = JSON.parse(json);
          }
        }

        // Internal Transaction Messaging (Encrypted & Signing Security)
        if (bodyObject && (bodyObject as any).$neighbour && (bodyObject as any).$packet) {
          const bodyObj = bodyObject as any;
          // We don't encrypt to ourselves
          if (bodyObj.$neighbour.reference != host.reference) {
            // Decrypt Transaction First
            if (
              bodyObj.$enc ||
              ActiveOptions.get<any>("security", {}).encryptedConsensus
            ) {
              // encrypt() makes a string; anything else is not decrypted
              if (typeof bodyObj.$packet !== "string") {
                ActiveLogger.error("Sent 500 Response (1700)");
                return reject({
                  statusCode: 500,
                  content: "Decryption Error",
                });
              }
              // The neighbour limit only for a current member sending from
              // its own address; anything else gets the client limit
              const reference = bodyObj.$neighbour.reference;
              const fromNeighbour =
                typeof reference === "string" &&
                !!remoteAddr &&
                host.neighbourhood.checkFirewall(remoteAddr, reference) &&
                host.neighbourhood.isMember(reference);
              if (
                !fromNeighbour &&
                !Endpoints.takeDecryptToken(remoteAddr, Endpoints.decryptBlocks(bodyObj.$packet))
              ) {
                ActiveLogger.warn(`Encrypted request limit reached for ${remoteAddr}`);
                return reject({
                  statusCode: 429,
                  content: "Too Many Encrypted Requests",
                });
              }
              const limit = fromNeighbour
                ? ActiveCrypto.KeyPair.maxDecryptBytes
                : Endpoints.clientDecryptLimit();
              bodyObj.$packet = await ActiveClone.deserialize(
                Buffer.from(host.decrypt(bodyObj.$packet, limit), "base64"),
                untrusted
              );
            }
          }

          // Verify Signature
          if (
            bodyObj.$neighbour.signature ||
            ActiveOptions.get<any>("security", {}).signedConsensus
          ) {
            if (
              !host.neighbourhood
                .get(bodyObj.$neighbour.reference)
                .verifySignature(
                  bodyObj.$neighbour.signature,
                  bodyObj.$packet
                )
            ) {
              // Bad Message
              ActiveLogger.error("Sent 500 Response (1800)");
              return reject({
                statusCode: 500,
                content: "Security Challenge Failure",
              });
            }
          }

          // Open signed post
          return resolve({
            from: bodyObj.$neighbour.reference,
            body: bodyObj.$packet,
          });
        } else {
          // Resolve as just the object
          resolve({ body: bodyObject });
        }
      } catch (e) {
        ActiveLogger.error(e, "Deserialization Error");
        return reject({
          statusCode: 500,
          content: "Deserialization Error",
        });
      }
    });
  }

  /**
   * Make sure the object is as expected not somehow a Buffer still from testing
   * we have seen {$neighbour,$packet} still encoded in Buffer form.
   *
   * @private
   * @param {unknown} obj
   * @param { { type: string; data: number[] }} obj
   * @returns {unknown}
   */
  private static async makeSureNotBuffer(obj: unknown): Promise<unknown>;
  private static async makeSureNotBuffer(obj: {
    type: string;
    data: number[];
  }): Promise<unknown> {
    if (obj.type === "Buffer" && Array.isArray(obj.data) && obj.data.length) {
      // This shouldn't be like that
      // Question is why and where this happens. This solution comes across in research
      // as a global coverage as so far "$i undefined" has has a Buffer with $i instead!
      // Appears to be compressed then turned into a buffer string that gets parsed
      // so probably writer converting but It isn't everytime?
      //ActiveLogger.error(tmp, "Buffer Found");
      if (obj.data[0] == 0x1f && obj.data[1] == 0x8b) {
        return JSON.parse(
          (
            await ActiveGZip.ungzip(Buffer.from(obj.data), {
              maxOutputLength:
                ActiveOptions.get<any>("security", {})?.maxRequestBytes ?? 16 * 1024 * 1024,
            })
          ).toString()
        );
      }
      return JSON.parse(Buffer.from(obj.data).toString());
    }
    // It should be normal just return!
    return obj;
  }

  /** The errors that end a transaction on its entry node before any other node is sent it */
  private static readonly NOT_SENT = /^(Init Contract Error - |Self signed |Contract data is read by the contract's id)/;

  /** The answer to a transaction that no node was sent, because too few are available */
  private static readonly TOO_FEW_NODES = "Not enough nodes are available, the transaction was not sent";
  /** Added to the errors of the attempt before, when that is why it was not sent again */
  private static readonly TOO_FEW_NODES_AGAIN = "Not enough nodes are available, the transaction was not sent again";

  /** This node cannot tell whether the network committed the transaction */
  private static notConfirmed(umid: string): string {
    return `Result not confirmed, check ${umid} before sending this transaction again`;
  }

  /** The errors a transaction may be sent again for */
  private static readonly SENT_AGAIN = /Position Incorrect|not found|IBL01|Busy Locks/;

  /**
   * How long the entry node asks whether a transaction was committed before it
   * answers, the first pause between two looks (each pause is twice the one
   * before, up to a second) and how many transactions it asks about at a time
   */
  public static confirmWaitMs = 3000;
  public static confirmPollMs = 250;
  public static confirmMax = 50;
  /** How often it looks, meanwhile, whether enough nodes have said that they refused */
  public static refusalPollMs = 10;
  private static confirming = 0;

  /** Are this many votes of the neighbourhood consensus? As Process.canCommit counts them */
  private static isConsensus(host: Host, votes: number, unanimous = false): boolean {
    const needed = unanimous ? 100 : ActiveOptions.get<any>("consensus", {})?.reached;
    return (votes / host.neighbourhood.count()) * 100 >= needed;
  }

  /**
   * Do the votes show that a transaction cannot reach consensus under its id?
   * The worker asks the same (ActiveDefinitions.cannotCommit).
   *
   * @static
   * @param {Host} host
   * @param {ActiveDefinitions.LedgerEntry} tx
   * @returns {boolean}
   */
  public static cannotCommit(host: Host, tx: ActiveDefinitions.LedgerEntry): boolean {
    return ActiveDefinitions.cannotCommit(
      tx,
      host.neighbourhood.count(),
      ActiveOptions.get<any>("consensus", {})?.reached,
      // The entry node is this one
      Home.reference,
      (ref) => ref === Home.reference || host.neighbourhood.isMember(ref)
    );
  }

  /**
   * Have so many nodes refused it that the network does not hold it? Counts
   * the ones that said so (INodeResponse.refused) and the certain votes of no,
   * except on the ring, where a node that voted no can write it all the same
   * once the others have consensus (the contract's reconcile).
   * One that has not refused may have written it alone, so this answers the
   * client, and is no reason to send the transaction again (see cannotCommit).
   *
   * @private
   * @static
   */
  private static refusedByNetwork(host: Host, tx: ActiveDefinitions.LedgerEntry): boolean {
    const nodes = tx.$nodes || {};
    const told = host.refusals(tx.$umid);
    const refused = [...new Set([...Object.keys(nodes), ...Object.keys(told)])].filter(
      (ref) =>
        (ref === Home.reference || host.neighbourhood.isMember(ref)) &&
        (told[ref] || nodes[ref]?.refused || (tx.$broadcast && ActiveDefinitions.votedNo(tx, ref, Home.reference)))
    ).length;
    return (
      !!refused &&
      ActiveDefinitions.refusalsSettle(
        host.neighbourhood.count(),
        refused,
        ActiveOptions.get<any>("consensus", {})?.reached
      )
    );
  }

  /** The summary with the reason of each node that refused and has given no error */
  private static withRefusals(
    host: Host,
    tx: ActiveDefinitions.LedgerEntry,
    summary: ActiveDefinitions.ISummary
  ): ActiveDefinitions.ISummary {
    const told = host.refusals(tx.$umid);
    const more = Object.keys(told).filter((ref) => !tx.$nodes?.[ref]?.error).map((ref) => told[ref]);
    return more.length ? { ...summary, errors: [...(summary.errors ?? []), ...more] } : summary;
  }

  /**
   * Is this node the only one that can have had the transaction? There is no
   * other, or it ended here before any other was sent it.
   *
   * @private
   * @static
   */
  private static onlyHere(host: Host, tx: ActiveDefinitions.LedgerEntry): boolean {
    if (!host.neighbourhood.keys().some((ref) => ref !== Home.reference && host.neighbourhood.isMember(ref))) {
      return true;
    }
    const nodes = tx.$nodes || {};
    const error = nodes[Home.reference]?.error;
    if (typeof error !== "string" || Object.keys(nodes).length > 1) return false;
    return (
      Endpoints.NOT_SENT.test(error) ||
      // On the ring it is passed on with this node's vote
      (!tx.$broadcast && /^(VM Init|Verify) Failure - /.test(error)) ||
      // A leader transaction is sent once this node has voted yes, except that
      // the others are told of one it did not get the locks for
      (!!tx.$leaderOk && ActiveDefinitions.VOTED_NO.test(error) && !/^(IBL01|Busy Locks|Transaction )/.test(error))
    );
  }

  /**
   * What to tell the client about a transaction that failed on this node. The
   * votes as they are when they are the answer: it cannot commit, enough nodes
   * refused it, no other node had it, the client asked for this node's yes
   * alone ($instant), or this node holds the transaction already and says so.
   * Otherwise the network is asked, and the answer is that it is committed, or
   * that the result is not confirmed and which id to check.
   *
   * @private
   * @static
   * @param {Host} host
   * @param {ActiveDefinitions.LedgerEntry} tx
   * @param {ActiveDefinitions.ISummary} summary Its votes, counted
   * @param {boolean} refused The votes show it cannot commit
   * @param {boolean} [follow] Another request sent it, look at the id it is sent again under too
   */
  private static async outcome(
    host: Host,
    tx: ActiveDefinitions.LedgerEntry,
    summary: ActiveDefinitions.ISummary,
    refused: boolean,
    follow = false
  ): Promise<{ tx: ActiveDefinitions.LedgerEntry; summary: ActiveDefinitions.ISummary }> {
    const asItIs = { tx, summary };
    const errors = summary.errors ?? [];
    const own = tx.$nodes?.[Home.reference];
    // The request that sent it is about to send it again, so what becomes of
    // this id is not the answer
    const again = follow && errors.some((e) => Endpoints.SENT_AGAIN.test(e));
    const settled = () => !again && Endpoints.refusedByNetwork(host, tx);
    if (
      (tx.$instant && own?.vote && !(own as any).early) ||
      own?.error?.startsWith("Transaction Exists : ") ||
      Endpoints.onlyHere(host, tx) ||
      (refused && !again)
    ) {
      return asItIs;
    }
    if (settled()) return { tx, summary: Endpoints.withRefusals(host, tx, summary) };

    // First, so that what this node lacks of it is here to be counted
    if (!follow) host.repairAfterGivingUp(tx, "without committing it");
    const { umid, held } = await Endpoints.committedByNetwork(host, tx, follow, settled);
    if (held) {
      ActiveLogger.warn(`${umid}: committed by the network, the streams of ${held.nodes} node(s) are at it`);
      return {
        tx: { ...tx, $umid: umid, $streams: held.streams },
        summary: {
          total: Math.max(summary.total, held.nodes),
          vote: summary.vote,
          commit: held.nodes,
        },
      };
    }
    // The others have said so since
    if (umid === tx.$umid && settled()) {
      return { tx, summary: Endpoints.withRefusals(host, tx, summary) };
    }
    // Not sent again after all
    if (refused && umid === tx.$umid) return asItIs;
    ActiveLogger.warn(`${umid}: could not confirm whether the network committed it`);
    return {
      tx: { ...tx, $umid: umid },
      summary: {
        ...summary,
        errors: [...errors, Endpoints.notConfirmed(umid)],
      },
    };
  }

  /**
   * Looks, for up to confirmWaitMs, whether the network committed a
   * transaction. It did when the streams of a consensus share of the nodes, this
   * one included, are at the revision it gave them.
   *
   * The transaction's own document is not enough: a node that voted no copies
   * it later (backfillUmid), from as little as one holder. The `:stream`
   * document of each stream names the transaction that wrote its revision, and
   * a node that did not run that transaction only takes such a revision from a
   * majority that agrees on it (SPI, repairGivenUp). A stream that is locked, or
   * that another transaction has moved on, shows nothing, and neither does a
   * transaction that lists no stream.
   *
   * @private
   * @static
   */
  private static async committedByNetwork(
    host: Host,
    tx: ActiveDefinitions.LedgerEntry,
    follow: boolean,
    refused: () => boolean
  ): Promise<{ umid: string; held?: { nodes: number; streams: IStreams } }> {
    let umid = tx.$umid;
    if (Endpoints.confirming >= Endpoints.confirmMax) return { umid };
    Endpoints.confirming++;

    const $tx = JSON.stringify(tx.$tx);
    // What each node's streams were seen at, and who has not answered yet
    const at = new Map<string, { outcome: string; streams: IStreams }>();
    const waiting = new Set<string>();
    let found: (held?: { nodes: number; streams: IStreams }) => void;
    const settled = new Promise<{ nodes: number; streams: IStreams } | undefined>((resolve) => (found = resolve));

    const look = async (ref: string, id: string) => {
      const neighbour = host.neighbourhood.get(ref);
      const home = ref === Home.reference;
      if (!home && !neighbour?.isHome) return;
      const doc: any = home
        ? await host.dbConnection.get(`${id}:umid`)
        : (await neighbour.knock(`umid/${id}`))?.data;
      if (doc?._id !== `${id}:umid` || doc.umid?.$umid !== id || JSON.stringify(doc.umid.$tx) !== $tx) return;
      const ids = [...(doc.streams?.new ?? []), ...(doc.streams?.updated ?? [])].map(
        (stream: any) => `${Endpoints.filterPrefix(stream.id)}:stream`
      );
      if (!ids.length) return;
      const metas: any[] = home
        ? await Promise.all(ids.map((meta) => host.dbConnection.get(meta)))
        : (await neighbour.knock("stream", { $streams: ids, $umid: id }))?.data;
      const revs = ids.map((meta) => {
        const held = metas.find((one) => one?._id === meta);
        return held?.umid === id ? held._rev : undefined;
      });
      if (!revs.every(Boolean)) return;
      const outcome = JSON.stringify([id, doc.streams, revs]);
      at.set(ref, { outcome, streams: doc.streams });
      const nodes = [...at.values()].filter((one) => one.outcome === outcome).length;
      if (Endpoints.isConsensus(host, nodes)) {
        umid = id;
        found({ nodes, streams: doc.streams });
      }
    };

    let done = false;
    const rounds = async () => {
      for (let pause = Endpoints.confirmPollMs; !done; pause = Math.min(pause * 2, 1000)) {
        if (follow) umid = (await host.resentAs(umid).catch((): undefined => undefined)) ?? umid;
        for (const ref of host.neighbourhood.keys()) {
          // Each on its own, so one that does not answer holds up none of the others
          if (done || waiting.has(ref) || (ref !== Home.reference && !host.neighbourhood.isMember(ref))) continue;
          waiting.add(ref);
          look(ref, umid)
            .catch(() => undefined)
            .finally(() => waiting.delete(ref));
        }
        await new Promise((next) => setTimeout(next, pause));
      }
    };
    const timer = setTimeout(() => found(), Endpoints.confirmWaitMs);
    // What the others say of themselves comes in on its own, nothing is asked for it
    const listen = setInterval(() => {
      if (umid === tx.$umid && refused()) found();
    }, Endpoints.refusalPollMs);
    rounds().catch((error) => ActiveLogger.error(error, `${umid}: could not ask the network`));
    const held = await settled;
    done = true;
    clearTimeout(timer);
    clearInterval(listen);
    Endpoints.confirming--;
    return { umid, held };
  }

  /**
   * The transaction as it is sent again: an object of its own, without what the
   * attempt before it collected. The host and its worker may still add to the
   * record of that attempt, which stays under its own id. The values in it are
   * shared, not copied.
   *
   * @private
   * @static
   */
  private static withoutVotes(tx: ActiveDefinitions.LedgerEntry): ActiveDefinitions.LedgerEntry {
    const { $nodes, $revs, $streams, ...again } = tx;
    return again as ActiveDefinitions.LedgerEntry;
  }

  /**
   * Gives a transaction that is being resent its new umid, and remembers the one
   * it replaces (see Host.rememberResent). Below TransactionId.DERIVED_BUILD the
   * new umid is made exactly as it always was: from the transaction as it stands,
   * with the old umid still in it. From that level it is the next attempt's.
   *
   * @private
   * @static
   * @param {Host} host
   * @param {ActiveDefinitions.LedgerEntry} initTx
   * @param {number} counter
   */
  private static resendUmid(
    host: Host,
    initTx: ActiveDefinitions.LedgerEntry,
    counter: number
  ): void {
    const replaced = initTx.$umid;
    // The first id it had is the one the same transaction would be given again.
    // Carried with it, so every node that commits it can note that id too.
    if (ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD) {
      initTx.$replaces ??= replaced;
      initTx.$attempt = (initTx.$attempt ?? 0) + 1;
      initTx.$umid = ActiveCrypto.TransactionId.again(initTx.$replaces, initTx);
    } else {
      const next = ActiveCrypto.Hash.getHash(JSON.stringify(initTx) + counter);
      initTx.$replaces ??= replaced;
      initTx.$umid = next;
    }
    host.rememberResent(replaced, initTx.$umid, initTx.$tx?.$expire);
  }

  /**
   * How long to wait before a transaction is sent again: at least `base`, and a
   * random part of a range that doubles with each attempt, up to one second in
   * all, so entry nodes that send again for the same stream do so at different
   * moments.
   *
   * @private
   * @static
   * @param {number} base Shortest wait in milliseconds
   * @param {number} counter Attempts already sent again
   * @returns {number}
   */
  private static resendDelay(base: number, counter: number): number {
    const longest = Math.min(RESEND_MAX_DELAY_MS, base * 2 ** (counter + 1));
    return Math.floor(base + Math.random() * (longest - base));
  }

  /**
   * Creates a 200 return body with local error
   *
   * @private
   * @static
   * @param {string} error
   * @returns {*}
   */
  private static successfulFailure(error: string, counter: number = 0): any {
    return {
      statusCode: 200,
      content: {
        $umid: "",
        $summary: {
          total: 1,
          vote: 0,
          commit: 0,
          errors: [error],
          counter,
        },
        $streams: {
          new: [],
          updated: [],
        },
      },
    };
  }
}
