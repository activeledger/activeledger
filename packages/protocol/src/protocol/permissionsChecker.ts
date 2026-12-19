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

import { ActiveDSConnect, ActiveOptions } from "@activeledger/activeoptions";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ISecurityCache } from "./interfaces/process.interface";
import { Shared } from "./shared";
import { ActiveLogger, ActiveTiming } from "@activeledger/activelogger";

/**
 * Manages the permissions of revisions and signatures of each stream type
 *
 * @export
 * @class PermissionsChecker
 */
export class PermissionsChecker {
  /**
   * Input flag, true if we are processing inputs
   *
   * @private
   * @type {boolean}
   */
  private inputs: boolean;

  /**
   * The inputs or outputs to be processed
   *
   * @private
   * @type {*}
   */
  private data: string[];

  constructor(
    private entry: ActiveDefinitions.LedgerEntry,
    private db: ActiveDSConnect,
    //private checkRevs: boolean,
    private securityCache: ISecurityCache,
    private shared: Shared
  ) { }

  /**
   * Entry point for processing stream data
   *
   * @param {*} data
   * @param {boolean} [inputs=true]
   * @returns {Promise<ActiveDefinitions.LedgerStream[]>}
   */
  public async process(
    data: string[],
    inputs: boolean = true,
    retry: number = 0
  ): Promise<ActiveDefinitions.LedgerStream[]> {
    this.inputs = inputs;
    this.data = data;
    try {
      // Get all streams to process from the database
      ActiveTiming.mark(this.entry?.$umid, inputs ? "perm.iFetchBegin" : "perm.oFetchBegin");
      const streams: ActiveDefinitions.LedgerStream[] =
        await this.buildPromises();
      ActiveTiming.mark(this.entry?.$umid, inputs ? "perm.iFetchEnd" : "perm.oFetchEnd");

      const checked = this.processStreams(streams);
      ActiveTiming.mark(this.entry?.$umid, inputs ? "perm.iSigsDone" : "perm.oSigsDone");
      return checked;
    } catch (error) {
      // Quorum change safety mech. 60% instant new transaction needing 100%
      // TODO make this variable based on entry node or not.
      const allowedRetries = 6;
      const waitTime = 250;
      if (retry >= allowedRetries) {
        ActiveLogger.info(
          this.data,
          `Error Fetching Streams after ${allowedRetries} retries, giving up`
        );
        return Promise.reject(error);
      } else {
        ActiveLogger.info(
          this.data,
          `Error Fetching Streams retry ${retry} of ${allowedRetries} with ${waitTime}ms wait - ${this.entry.$umid}`
        );
        // Small delay should help write finalise but we don't want
        // wait to long as it holds the transaction up from failing its vote
        await this.sleep(waitTime);
        // Drop any prefetched copy first. The whole point of this retry is
        // that a write may not have finalised yet, so re-reading is what
        // makes it work - retrying against the same cached documents would
        // just fail identically six more times.
        this.prefetched = null;
        ActiveLogger.info(error, `Retrying PermissionsChecker due to - ${this.entry.$umid}`);
        return await this.process(data, inputs, ++retry);
      }
    }
  }

  /**
   * Basic awaitable sleep
   *
   * TODO : Reduce duplicated code found in ./process.ts
   *
   * @private
   * @param {number} time
   * @returns
   */
  private sleep(time: number) {
    return new Promise((resolve) => setTimeout(resolve, time));
  }

  /**
   * Build an array of promises that are used to generate and check streams
   *
   * @private
   * @returns {Promise<any>[]}
   */
  private buildKeys(data: string[]): { keyArray: string[]; contractDataIncluded: boolean } {
    const keys = new Set<string>();
    let contractDataIncluded = false;

    for (const streamId of data) {
      const filteredPrefix = this.shared.filterPrefix(streamId, true);
      const suffix = streamId.split(":")[1];
      // Before the build the last id decided it, so a :data id followed by
      // an ordinary one was a missing stream
      if (this.streamChecksFixed()) {
        if (suffix === "data") contractDataIncluded = true;
      } else {
        contractDataIncluded = suffix === "data";
      }

      if (suffix !== "data") {
        keys.add(filteredPrefix + ":stream");
      }

      if (!this.shared.sigOnly[filteredPrefix]) {
        keys.add(filteredPrefix);
      }
    }

    return { keyArray: Array.from(keys), contractDataIncluded };
  }

  /**
   * Documents from a prefetch(), keyed by _id, or null when there hasn't been
   * one and each process() call should fetch for itself.
   */
  private prefetched: { [id: string]: any } | null = null;

  /**
   * Fetches the streams for several key sets in one request.
   *
   * process() is called twice per transaction, once for inputs and once for
   * outputs, and each call used to make its own allDocs - two sequential
   * round trips to the storage process for data that is available in one.
   * (The TODO asking for this sat in protocol/process.ts.)
   *
   * Prefetching rather than running the two process() calls concurrently is
   * deliberate: process() writes this.data and this.inputs on entry and both
   * are read all the way through buildPromises, processStreams and the
   * signature checks, so two overlapping calls on the same instance would
   * race and the second would decide the first's streams were outputs.
   *
   * Missing keys are simply absent from the cache, which is what the
   * database does too - buildPromises' own length check turns that into the
   * same 950 it always did.
   */
  public async prefetch(sets: string[][]): Promise<void> {
    const keys = new Set<string>();
    for (const set of sets) {
      for (const key of this.buildKeys(set).keyArray) keys.add(key);
    }

    const keyArray = Array.from(keys);
    if (!keyArray.length) return;

    const docs = await this.db.allDocs({ keys: keyArray, include_docs: true });
    const cache: { [id: string]: any } = {};
    for (const row of docs?.rows || []) {
      if (row?.doc?._id) cache[row.doc._id] = row.doc;
    }
    this.prefetched = cache;
  }

  private async buildPromises(): Promise<ActiveDefinitions.LedgerStream[]> {
    const { keyArray, contractDataIncluded } = this.buildKeys(this.data);
    // Single fetch
    try {
      // The docs wont be ordered as the keys said they would be need to create a reorder
      const reorder: {
        [index: string]: number;
      } = {};
      const results: ActiveDefinitions.LedgerStream[] = [];

      if (keyArray.length) {
        const docs = this.prefetched
          ? { rows: keyArray.filter((k) => this.prefetched![k]).map((k) => ({ doc: this.prefetched![k] })) }
          : await this.db.allDocs({
            keys: keyArray,
            include_docs: true,
          });

        // Must be a better way to manage this, Less operations
        if (docs?.rows) {
          for (let i = docs.rows.length; i--;) {
            // stream will be last so most likely need to replace
            // Using .doc for consistancy between data engines
            const baseDoc = docs.rows[i].doc._id.replace(":stream", "");
            let iMeta: ActiveDefinitions.IMeta | null = null;
            let iState: ActiveDefinitions.IFullState | null = null;
            if (baseDoc === docs.rows[i].doc._id) {
              // state
              iState = docs.rows[i].doc as ActiveDefinitions.IFullState;
            } else {
              // Check meta
              // Check script lock
              iMeta = docs.rows[i].doc as ActiveDefinitions.IMeta;

              if (
                iMeta.contractlock &&
                iMeta.contractlock.length &&
                iMeta.contractlock.indexOf(this.entry.$tx.$contract) === -1
              ) {
                // We have a lock but not for the current contract request
                throw {
                  code: 1700,
                  reason: "Stream contract locked",
                };
              }

              // Check namspace lock
              if (
                iMeta.namespaceLock &&
                iMeta.namespaceLock.length &&
                iMeta.namespaceLock.indexOf(this.entry.$tx.$namespace) === -1
              ) {
                // We have a lock but not for the current contract request
                throw {
                  code: 1710,
                  reason: "Stream namespace locked",
                };
              }
            }

            // Manage the reorder object
            if (!reorder[baseDoc]) {
              reorder[baseDoc] = results.push({
                state: iState as any,
                meta: iMeta as any,
              });
            } else {
              // Update missing
              const result = results[reorder[baseDoc] - 1];
              if (result.state) {
                if (iMeta) result.meta = iMeta;
              } else {
                if (iState) result.state = iState;
              }
            }
          }
        }
      }

      // If contract data is being dealt with we need to handle meta ourselves
      if (contractDataIncluded) {
        for (let i = results.length; i--;) {
          const fixed = this.streamChecksFixed();
          const sId = fixed ? results[i].state?._id : results[i].state._id;

          // Before the build every state got the synthetic meta
          // (indexOf() is truthy for -1 as well)
          if (sId && (fixed ? sId.split(":")[1] === "data" : sId.indexOf(":data"))) {
            let cRes = results[i];
            cRes.meta = {
              _id: `${cRes.state._id}:meta`,
              _rev: "0-context",
            };

            results[i] = cRes;

            // Lets bump keys to include the fake meta
            // This means the same 950 check works for all opts
            keyArray.push(`${cRes.state._id}:meta`);
          }
        }
      }

      // A state document with no :stream document still passes the length
      // check below (one result counts as two keys), so require the meta too
      if (results.some((result) => !result.meta)) {
        throw {
          code: 950,
          reason: "Stream(s) not found",
        };
      }

      // The reverse: a :stream document with no state. Only a sigOnly stream is
      // fetched without its state (it is deliberately not read), so for any other
      // stream a missing state is a missing stream and nothing would check its
      // position. Without this it would pass the length check below (one result
      // counts as two keys).
      if (
        this.streamChecksFixed() &&
        results.some(
          (result) =>
            !result.state &&
            !this.shared.sigOnly[
              this.shared.filterPrefix(String(result.meta._id).replace(/:stream$/, ""), true)
            ]
        )
      ) {
        throw {
          code: 950,
          reason: "Stream(s) not found",
        };
      }

      const sigOnlyAdjustment = this.data.filter(id => this.shared.sigOnly[this.shared.filterPrefix(id, true)]).length;
      // lengths should match then have all streams and meta data
      // wonder why it added contractdataincluded! (and it doesn't stop the tx? )
      //if (results.length * 2 === (keyArray.length - (contractDataIncluded ? 1 : 0) + sigOnlyAdjustment)) {
      if (results.length * 2 === (keyArray.length + sigOnlyAdjustment)) {
        return results;
      } else {
        throw {
          code: 950,
          reason: "Stream(s) not found",
        };
      }
    } catch (error) {
      ActiveLogger.error(error, "Error fetching streams for permissions check - " + this.entry.$umid);
      // Preserve a deliberately-thrown, specific error (1700/1710 from the
      // lock checks above, or this function's own 950 "not found") -
      // only default to the generic "Stream(s) not found" for a genuinely
      // unexpected failure (e.g. the allDocs() call itself throwing) that
      // doesn't already carry a real error code. Previously this
      // overwrote unconditionally, so a contractlock/namespaceLock
      // rejection always surfaced to the client as a misleading 950
      // "Stream(s) not found" instead of the documented 1700/1710 -
      // found while adding network-test coverage for locked streams.
      if (!error.code) {
        error.code = 950;
        error.reason = "Stream(s) not found";
      }
      // Rethrow
      throw error;
    }
  }

  /**
   * Process the passed streams
   *
   * @private
   * @param {ActiveDefinitions.LedgerStream[]} stream
   * @returns {Promise<ActiveDefinitions.LedgerStream[]>}
   */
  private processStreams(
    stream: ActiveDefinitions.LedgerStream[]
  ): Promise<ActiveDefinitions.LedgerStream[]> {
    return new Promise((resolve, reject) => {
      let i = stream.length;
      while (i--) {
        // Quick Reference
        // A sigOnly stream is deliberately not fetched, so it has no state
        // document, only the meta (`<id>:stream`)
        const hasState = !!stream[i].state;
        if (!hasState && !this.streamChecksFixed()) {
          // Before the build a missing state document was a TypeError here
          void stream[i].state._id;
        }
        let streamId: string = (hasState
          ? stream[i].state._id
          : (stream[i].meta._id as string).replace(":stream", "")) as string;
        // filterPrefix() only memoizes ids >64 chars (prefixed ids) - a
        // bare 64-char id (the common case) redoes its split() every call.
        // streamId doesn't change within this iteration, so compute it
        // once and thread it through instead of re-deriving it up to
        // three times below.
        const filteredStreamId = this.shared.filterPrefix(streamId);

        // Get revision type
        const revType = this.inputs ? this.entry.$revs.$i : this.entry.$revs.$o;
        // Build comparison ID from metadata
        const currentRevision = hasState
          ? stream[i].meta._rev + ":" + stream[i].state._rev
          : "";

        // Check that the revisions match between nodes. Without the state
        // document there is no position to compare or record, the signature
        // alone is what is verified
        if (!hasState) {
          // Nothing to compare
        } else if (revType && revType[streamId]) {
          // Don't really need to compare stream data if sigOnly signature itself verifies it (maybe throw warning)
          // reason sig verifies if I mod 1 node to different pubkey the others don't mind they will false it as sig wont match
          if ((revType[streamId] !== currentRevision) && !this.shared.sigOnly[filteredStreamId]) { //prefix maybe here?
            // Normal and meta
            // this.db.clearCache(streamId);
            // this.db.clearCache(`${streamId}:stream`);

            return reject({
              code: 1200,
              reason:
                (this.inputs ? "Input" : "Output") +
                ` Stream Position Incorrect (${revType[streamId]} !== ${currentRevision} - Local)`,
            });
          }
        } else {
          revType[streamId] = currentRevision;
        }

        // Signature Check & Hardened Keys (Inputs and maybe Outputs based on configuration)
        if (this.inputs || this.securityCache.signedOutputs) {
          // Authorities need to be checked flag
          let nhpkCheck = false;

          // Label of Key support
          let nhpkCheckIO = this.inputs ? this.entry.$tx.$i : this.entry.$tx.$o;

          // Check to see if key hardening is enabled and done
          if (this.securityCache.hardenedKeys) {
            // Maybe specific authority of the stream now, $nhpk could be string or object of strings
            // Need to map over because it may not be stream id!

            const nhpkDataCheck =
              nhpkCheckIO[this.shared.getLabelIOMap(this.inputs, streamId)]
                .$nhpk;

            if (!nhpkDataCheck) {
              return reject({
                code: 1230,
                reason:
                  (this.inputs ? "Inputs" : "Output") +
                  " Security Hardened Key Transactions Only",
              });
            } else {
              nhpkCheck = true;
            }
          }

          // Check signature
          if (stream[i].meta.authorities) {
            /*
             * Some will return true early, at this stage we only need 1.
             * The Smart contract developer can use the other signatures
             * to create a mini consensus within their own application (such as ownership)
             */

            this.signatureCheck(
              streamId,
              filteredStreamId,
              stream[i],
              nhpkCheck,
              nhpkCheckIO,
              reject
            );
          } else {
            // Backwards compatible check
            const type = stream[i].meta.type ? stream[i].meta.type : "rsa";
            const signature = this.entry.$sigs[filteredStreamId];
            const sigCheck =
              typeof signature === "string" &&
              this.shared.signatureCheck(
                stream[i].meta.public as string,
                signature,
                type
              );

            if (!sigCheck) {
              // Break loop and reject
              return reject({
                code: 1220,
                reason:
                  (this.inputs ? "Input" : "Output") + " Signature Incorrect",
              });
            }
          }

          // Checked above (a failure has already rejected)
          this.shared.verifiedSigs[streamId] = filteredStreamId;

          // If sig only dont need the data anymore (can also not fetch main state)
          if (this.shared.sigOnly[streamId]) {
            // Splice this loop iteration to remove from the data returned
            stream.splice(i, 1);
          }

        }
      }

      // Everything is good
      resolve(stream);
    });
  }

  /**
   * Check the signature of a stream
   *
   * @private
   * @param {string} streamId
   * @param {ActiveDefinitions.LedgerStream} stream
   * @param {boolean} nhpkCheck
   * @param {ActiveDefinitions.LedgerIORputs} nhpkCheckIO
   * @param {(value?: any) => void} reject
   * @returns {void}
   */
  private signatureCheck(streamId: string, filteredStreamId: string, stream: ActiveDefinitions.LedgerStream, nhpkCheck: boolean, nhpkCheckIO: ActiveDefinitions.LedgerIORputs, reject: (value?: any) => void): void {
    const signatureContainer = this.entry.$sigs[filteredStreamId];

    if (ActiveDefinitions.LedgerTypeChecks.isLedgerAuthSignatures(signatureContainer)) {
      this.checkMultiSignature(streamId, stream, signatureContainer, nhpkCheck, reject);
    } else if (typeof signatureContainer === "string") {
      this.checkSingleSignature(streamId, filteredStreamId, stream, signatureContainer, nhpkCheck, nhpkCheckIO, reject);
    } else {
      // A container is a signature string or a list of them
      this.rejectSignatureIncorrect(reject);
    }
  }

  private rejectSignatureIncorrect(reject: (value?: any) => void): void {
    reject({
      code: 1220,
      reason: `${this.inputs ? "Input" : "Output"} Signature Incorrect`,
    });
  }

  private checkMultiSignature(streamId: string, stream: ActiveDefinitions.LedgerStream, signatureContainer: ActiveDefinitions.LedgerAuthSignatures, nhpkCheck: boolean, reject: (value?: any) => void): void {
    const sigStreamKeys = Object.keys(signatureContainer);
    // A list must hold at least one signature
    if (!sigStreamKeys.length) {
      return this.rejectSignatureIncorrect(reject);
    }
    // Counts LIVE authorities - an expired key cannot back a signature,
    // so including it here would make this more permissive than intended.
    if (sigStreamKeys.length > this.liveAuthorities(stream).length) {
      return reject({
        code: 1225,
        reason: `${this.inputs ? "Input" : "Output"} Incorrect Signature List Length`,
      });
    }

    const allSignaturesValid = sigStreamKeys.every((sigStream: string) => {
      if (nhpkCheck) {
        // Hardened key logic seems incomplete, for now returning false to match original behaviour
        // This should probably throw the 1230 error.
        return false;
      }

      const signature = signatureContainer[sigStream];
      // Each signature in a list is a string
      if (typeof signature !== "string") {
        return false;
      }
      return this.liveAuthorities(stream).some(
        (authority: ActiveDefinitions.ILedgerAuthority) =>
          authority.hash === sigStream && this.shared.signatureCheck(authority.public, signature, authority.type)
      );
    });

    if (!allSignaturesValid) {
      const expiredMatch = sigStreamKeys.some((sigStream: string) =>
        this.matchesExpiredAuthority(stream, signatureContainer[sigStream])
      );
      return reject({
        code: expiredMatch ? 1235 : 1220,
        reason: `${this.inputs ? "Input" : "Output"} Signature ${
          expiredMatch ? "Expired" : "Incorrect"
        }`,
      });
    }
  }

  /**
   * Below this build, a node behaves exactly as it did before expiry
   * existed: it neither acts on `expire` nor reports it.
   *
   * This is not the usual "hide a new field from old nodes" rollout.
   * Expiry changes the VOTE - an enforcing node rejects a signature an
   * ignoring node accepts - so a half-upgraded network would split
   * consensus on a timer, caused by the rollout rather than by any
   * fault. Operators raise build only once every node understands it.
   */
  private static readonly EXPIRY_BUILD = 40100;

  /**
   * Three fixes that make this check accept transactions it used to reject:
   * a transaction naming a contract :data stream together with an ordinary
   * stream, and a sigOnly input (which has no state document, so it used to
   * throw). A node that accepts what another rejects splits the vote, so
   * like expiry they only apply from this build, which operators raise once
   * every node understands it. A new node's config has it.
   */
  public static readonly STREAM_CHECKS_BUILD = 40250;

  private streamChecksFixed(): boolean {
    return (
      ActiveOptions.get<number>("build", 0) >=
      PermissionsChecker.STREAM_CHECKS_BUILD
    );
  }

  private expiryEnforced(): boolean {
    return (
      ActiveOptions.get<number>("build", 0) >= PermissionsChecker.EXPIRY_BUILD
    );
  }

  /**
   * The authorities that can still sign, as of this transaction.
   *
   * Uses the transaction's own $datetime and never a local clock - two
   * nodes whose clocks straddle an expiry boundary would otherwise vote
   * differently on the same signature, which is a consensus split rather
   * than a disagreement about data.
   */
  private liveAuthorities(
    stream: ActiveDefinitions.LedgerStream
  ): ActiveDefinitions.ILedgerAuthority[] {
    const authorities = stream.meta.authorities || [];
    if (!this.expiryEnforced()) return authorities;
    return authorities.filter(
      (a: ActiveDefinitions.ILedgerAuthority) =>
        !ActiveDefinitions.isAuthorityExpired(a, this.entry.$datetime)
    );
  }

  /**
   * Would this signature have matched, if the key had not lapsed?
   *
   * Only asked once a check has already failed, to tell "right key, too
   * late" from "wrong key". Reporting the former as 1220 Signature
   * Incorrect sends the caller looking for a key problem that is not
   * there.
   */
  private matchesExpiredAuthority(
    stream: ActiveDefinitions.LedgerStream,
    signature: string
  ): boolean {
    if (!this.expiryEnforced()) return false;
    const authorities = stream.meta.authorities || [];
    return authorities.some(
      (a: ActiveDefinitions.ILedgerAuthority) =>
        ActiveDefinitions.isAuthorityExpired(a, this.entry.$datetime) &&
        this.shared.signatureCheck(a.public, signature, a.type)
    );
  }

  private checkSingleSignature(streamId: string, filteredStreamId: string, stream: ActiveDefinitions.LedgerStream, signature: string, nhpkCheck: boolean, nhpkCheckIO: ActiveDefinitions.LedgerIORputs, reject: (value?: any) => void): void {
    const authorityCheck = this.liveAuthorities(stream).some(
      (authority: ActiveDefinitions.ILedgerAuthority) => {
        if (nhpkCheck) {
          const nhpk = nhpkCheckIO[this.shared.getLabelIOMap(this.inputs, streamId)].$nhpk;
          if (!nhpk) {
            reject({
              code: 1230,
              reason: `${this.inputs ? "Input" : "Output"} Security Hardened Key Transactions Only`,
            });
            return false; // Stop iteration
          }
        }

        if (this.shared.signatureCheck(authority.public, signature, authority.type)) {
          // Remap $sigs for later consumption if it was a simple signature
          if (authority.hash) {
            this.entry.$sigs[filteredStreamId] = {
              [authority.hash]: signature,
            };
          }
          return true;
        }
        return false;
      }
    );

    if (!authorityCheck) {
      const expiredMatch = this.matchesExpiredAuthority(stream, signature);
      reject({
        code: expiredMatch ? 1235 : 1220,
        reason: `${this.inputs ? "Input" : "Output"} Signature ${
          expiredMatch ? "Expired" : "Incorrect"
        }`,
      });
    }
  }
}
