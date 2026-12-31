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

import { IVirtualMachine } from "./interfaces/vm.interface";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import {
  ActiveDSConnect,
  ActiveOptions,
  ActiveCache,
  ActiveCacheManager,
} from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger } from "@activeledger/activelogger";
import { WRITE_TIMEOUT_S, confirmWrite } from "@activeledger/activeutilities";
import { Process } from "./process";

/**
 * Holds methods shared between process, permissionsChecker, and streamUpdater
 *
 * @export
 * @class Shared
 */
export class Shared {
  /**
   * Build level from which a signature is only accepted written as standard
   * base64 with its padding and nothing else (the form a key's sign() gives),
   * so one signature has one text form. A node on this build refuses
   * signatures an older node accepts, so it waits until every node's `build`
   * is raised. Named after the release that introduced it (5.13.0).
   */
  public static readonly CANONICAL_SIGNATURES_BUILD = 51300;

  /**
   * Is the text standard padded base64, the only way to write its bytes?
   *
   * @param {string} value
   */
  public static canonicalBase64(value: string): boolean {
    return Buffer.from(value, "base64").toString("base64") === value;
  }

  /**
   * Maps streamId to their labels
   *
   * @private
   */
  public ioLabelMap: any = { i: {}, o: {} };

  private txJsonOf?: unknown;
  private txJson?: string;

  /**
   * Holds reference to inputs there for just sig only
   *
   * @type {{
   *     [index:string]: boolean
   *   }}
   */
  public sigOnly: {
    [index:string]: boolean
  } = {};

  /**
   * Streams whose signature the permission check verified: bare stream id
   * to the `$sigs` key that held the verified entry
   */
  public verifiedSigs: {
    [index: string]: string
  } = {};

  /**
   * Prioritise the error sent to the requestee
   *
   * @private
   */
  private _errorOut: {
    code: number;
    reason: string | Error;
    priority: number;
  } = {
    code: 0,
    reason: "",
    priority: 0,
  };

  /**
   * Cross-transaction cache of parsed KeyPair instances used for signature
   * verification, keyed by the raw key material itself (type + public key)
   * - never by streamId/identity, since one identity stream can hold
   * multiple distinct authority keys. Reusing the same KeyPair instance
   * across calls is what lets its own internal parsed-KeyObject cache
   * (see crypto/keypair.ts) actually engage - signatureCheck() used to
   * construct a fresh KeyPair on every single call, so that cache never
   * had a chance to be hit. Same TTL/sliding-extend tuning as LevelMe's
   * document cache (30s base, extended 30s per hit) - same idea: a key
   * that's actively signing stays warm indefinitely, a quiet one ages out
   * rather than growing this cache unbounded over a node's lifetime.
   *
   * @private
   */
  private readonly verifyKeyCache: ActiveCache<ActiveCrypto.KeyPair> =
    ActiveCacheManager.fetch<ActiveCrypto.KeyPair>("verifyKeys", 30000);

  constructor(
    private _storeSingleError: boolean,
    private entry: ActiveDefinitions.LedgerEntry,
    private dbe: ActiveDSConnect,
    private emitter: Process
  ) {}

  /**
   * Stores a copy of the single error to return
   *
   * @private
   * @type {*}
   */
  private _storedSingleErrorDoc: any = {
    id: "Default Error Id",
  };

  /**
   * Set the value of errorOut
   *
   */
  set errorOut(errorOut: {
    code: number;
    reason: string | Error;
    priority: number;
  }) {
    this._errorOut = errorOut;
  }

  /**
   * The error that will be sent to the requestee, as set by storeError
   *
   */
  get errorOut(): {
    code: number;
    reason: string | Error;
    priority: number;
  } {
    return this._errorOut;
  }

  /**
   * Set the store single error state
   *
   */
  set storeSingleError(state: boolean) {
    this._storeSingleError = state;
  }

  /**
   * Get the correct input for Label or key
   *
   * @private
   * @param {boolean} inputs
   * @param {string} streamId
   * @returns {string}
   */
  public getLabelIOMap(inputs: boolean, streamId: string): string {
    // Get Correct Map
    let checkIOMap = inputs ? this.ioLabelMap.i : this.ioLabelMap.o;

    // If map empty default to key stream
    return checkIOMap[this.filterMap[streamId] || streamId] || this.filterMap[streamId] || streamId;
  }

  /**
   * Maps virtual prefix to no prefix and no prefix to virtual
   *
   * @private
   * @type {{ [name: string]: string }}
   */
  // No prototype, so an id such as "constructor" is never found in it
  private filterMap: { [name: string]: string } = Object.create(null);

  /**
   * While the filter does everything, First one encountered we will assume as the standard
   *
   * @private
   * @type {string}
   */
  public assumedVirtualPrefix: string = "";

  /**
   * Filter out unknown prefixes (copied from selhost.ts)
   *
   * @private
   * @param {string} stream
   * @param {boolean} skipMap Do not use lookup calculate it again if needed
   * @returns {string}
   */
  public filterPrefix(stream: string, skipMap = false): string {
    if (!skipMap && this.filterMap[stream]) {
      return this.filterMap[stream];
    }

    // Remove any suffix like :volatile :stream :umid
    let [streamId, suffix] = stream.split(":");

    // If id length more than 64 trim the start
    if (streamId.length > 64) {
      if (!this.assumedVirtualPrefix) {
        this.assumedVirtualPrefix = streamId.slice(0, 2);
      }

      streamId = streamId.slice(-64);

      // Need 2 way mapping, Try to avoid circular calls!
      this.filterMap[streamId] = stream;
      this.filterMap[stream] = streamId;
    }

    // If suffix add it back to return
    if (suffix) {
      return streamId + ":" + suffix;
    }

    // Return just the id
    return streamId;
  }

  /**
   * Clears all Internode Communication if contract requests
   *
   * @param {IVirtualMachine} virtualMachine
   * @param {*} preserveComms
   * @returns {ActiveDefinitions.LedgerEntry}
   */
  public clearAllComms(
    virtualMachine: IVirtualMachine,
    preserveComms: any
  ): ActiveDefinitions.LedgerEntry {
    if (virtualMachine.clearingInternodeCommsFromVM(this.entry.$umid)) {
      const nodes = Object.values(this.entry.$nodes);

      let i = nodes.length;
      while (i--) {
        // Allow the clearning node to preserve a specific output
        if (nodes[i].incomms !== preserveComms) {
          nodes[i].incomms = null;
        }
      }
    }

    return this.entry;
  }

  /**
   * Manage all errors from the Process & VM to put into the activerestore. So activerestore
   * can verify if it failed due to local coniditions or just a bad entry
   *
   * @private
   * @param {number} code
   * @param {Error} reason
   * @param {Boolean} [stop]
   * @param {number} [priority]
   * @param {boolean} [noWait]
   * @param {Function} [still] Asked once the error is stored: is it still to be given?
   * The error stays stored when it is not, also if the transaction then commits
   */
  public async raiseLedgerError(
    code: number,
    reason: Error | string,
    stop: Boolean = false,
    priority: number = 0,
    noWait = false,
    still: () => boolean = () => true
  ) {
    try {

      // Store in database for activerestore to review
      const dbDoc = (this._storedSingleErrorDoc = await this.storeError(
        code,
        reason,
        priority
      ));

      if (!stop && still()) {
        // Append database error id for easier reference
        let error = this._errorOut.reason;
        if (dbDoc?.id) {
          error += " - Error " + dbDoc.id;
        }
        this.emitter.emitFailed(
          {
            status: this._errorOut.code,
            error,
          },
          noWait
        );
      }
    } catch (error) {
      // Problem could be serious (Database down?)
      // However if this errors we need to just emit to let the ledger continue
      ActiveLogger.fatal(error, "Database Error Log Issues");

      // Emit failed event for execution
      if (!stop && still()) {
        // Skip over delay send it right away
        this.emitter.giveFailure({
          status: code,
          error: error as Error,
        });
      }
    }
  }

  /**
   * Store Error into Database
   * TODO: Defer storing into the database until after execution or on crash
   *
   * @private
   * @param {number} code
   * @param {Error} reason
   * @param {number} priority
   * @returns {Promise<any>}
   */
  public storeError(
    code: number,
    reason: Error | string,
    priority: number = 0
  ): Promise<any> {
    if (priority >= this._errorOut.priority) {
      this._errorOut.code = code;
      this._errorOut.reason = this.getGlobalReason(reason) as string;

      this._errorOut.priority = priority;
    }

    if (!this._storeSingleError && this.entry) {
      // Take a copy of entry, To manipulate the $nodes incomms
      // Reason for copy is this node maybe the one that errors and the incomms maybe useful elsewhere
      // Only $nodes (and each node record within it) needs to be its own
      // copy, everything else can be shared with the original entry.
      const nodeErrors = Object.keys(this.entry.$nodes);
      const clonedNodes: ActiveDefinitions.INodes = {};
      for (let i = nodeErrors.length; i--; ) {
        clonedNodes[nodeErrors[i]] = {
          ...this.entry.$nodes[nodeErrors[i]],
          incomms: null,
        };
      }
      const tmpEntry: ActiveDefinitions.LedgerEntry = {
        ...this.entry,
        $nodes: clonedNodes,
      };
      // Build document for database
      const doc = {
        _id: `${this.entry.$umid}:${Date.now()}`,
        code,
        processed: this._storeSingleError,
        umid: this.entry.$umid,
        transaction: tmpEntry, // Need to clear this.entry.$nodes["sss"].incomms
        reason: this.getGlobalReason(reason),
      };

      // Now if we store another error it won't be processed
      this._storeSingleError = true;
      // The log line names the transaction, the code and the reason; the
      // whole document (with the transaction) goes to the errors database,
      // and to the log only at debug level
      ActiveLogger.error(
        { umid: doc.umid, code, reason: doc.reason },
        "TX Error Logged umid : " + this.entry.$umid
      );
      ActiveLogger.debug(doc, "TX Error Logged document");
      // Tried again once only: the client is waiting for the reason, and gets
      // it (without the document's id) when the document is not written
      return confirmWrite(() => this.dbe.post(doc, WRITE_TIMEOUT_S), {
        what: `Error document ${doc._id}`,
        retries: 1,
      }).catch((error: Error) => {
        ActiveLogger.fatal({ umid: doc.umid, error: error.message }, "Database Error Log Issues");
        return {};
      });
    } else {
      return Promise.resolve(this._storedSingleErrorDoc);
    }
  }

  /**
   * Get best string based error
   * TODO : resolve the any typing! Allowing here as it is trying to explore the object
   *
   * @private
   * @param {*} reason
   * @returns
   */
  private getGlobalReason(reason: any): string {
    return reason?.message?.toString() || reason?.error?.toString() || reason?.toString() || "Uncaught Error Reason";
  }

  /**
   * Validate signature for the transaction
   *
   * @private
   * @param {string} publicKey
   * @param {string} signature
   * @param {string} rsa
   * @returns {boolean}
   */
  public signatureCheck(
    publicKey: string,
    signature: string,
    type: string = "rsa"
  ): boolean {
    if (
      ActiveOptions.get<number>("build", 0) >= Shared.CANONICAL_SIGNATURES_BUILD &&
      !(typeof signature === "string" && Shared.canonicalBase64(signature))
    ) {
      return false;
    }
    try {
      // Reuse a cached KeyPair for this exact key material if we've seen
      // it recently, instead of constructing (and re-parsing) a fresh one
      // on every single signature check.
      const cacheKey = `${type}\0${publicKey}`;
      let key = this.verifyKeyCache.get(cacheKey, 30000);
      if (!key) {
        key = new ActiveCrypto.KeyPair(type, publicKey);
        this.verifyKeyCache.set(cacheKey, key);
      }

      // Return Valid or not
      // The same $tx is checked once per signature; stringify it once. (Nothing
      // writes to $tx between receipt and the contract, which is when this runs.)
      if (this.txJsonOf !== this.entry.$tx) {
        this.txJsonOf = this.entry.$tx;
        this.txJson = JSON.stringify(this.entry.$tx);
      }
      return key.verify(this.txJson as string, signature);
    } catch (error) {
      ActiveLogger.error(error, "Signature Check Error");
      return false;
    }
  }
}
