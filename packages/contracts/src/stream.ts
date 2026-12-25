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
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveClone } from "@activeledger/activeutilities";
import { EventEmitter } from "events";
import {
  IAdoptDeclaration,
  IAdoptOptions,
  IAdoptShape,
  validateAdoptShape,
} from "./adopt";

/** The data document a contract writes, as the transaction names the contract */
const contractDataName = (contract: string): string =>
  `${contract.substring(0, 64)}:data`;

/**
 * Stream management class. This will control ACL and permissions for activeledger
 *
 * @export
 * @class Stream
 */
export class Stream {
  /**
   * Holds all the activity streams in this trasnaction
   *
   * @private
   * @type {{ [reference: string]: Activity }}
   */
  private activities: { [reference: string]: Activity } = {};

  /**
   *  Storage of inbounc INC data
   *
   * @private
   * @type {Object}
   */
  private inINC: ActiveDefinitions.ICommunications;

  /**
   * Storage of outbound INC data
   *
   * @private
   * @type {Object}
   */
  private outINC: Object;

  /**
   * Flag indicating contract data has been updated
   *
   * @public
   * @type {boolean}
   */
  public updatedContractData: boolean = false;

  /** What setContractData throws when the transaction did not declare the write */
  public static readonly UNDECLARED_CONTRACT_DATA =
    "setContractData: the transaction did not declare that it writes contract data, set $data: true in $tx";

  /**
   * True once the host VM refuses contract data writes by this transaction
   * (build 51350, $tx.$data not declared) - see refuseContractData.
   *
   * @private
   */
  private contractDataRefused: boolean = false;

  /**
   * Why this transaction has no contract data, to read or to write (build
   * 51360, the contract was called by its label) - see refuseContractData.
   *
   * @private
   */
  private contractDataUnavailable: string | undefined;

  /**
   * Are we throwing this transaction to another ledger
   *
   * @private
   * @type {string}
   */
  public throwTo: string[];

  /**
   * When does this contract want to timeout
   *
   * @private
   * @type {date}
   */
  private nextTimeout: Date;

  /**
   * Post decryption, Safe mode tries to ensure total network
   * consensus. Disabling it is dangerous but can be used correctly.
   *
   * @private
   * @type {boolean}
   */
  private safeMode: boolean = false;

  /**
   * Reference to clear all nodes
   *
   * @protected
   * @type {boolean}
   */
  private clearINC: boolean = false;

  /**
   * Return value to be sent back to the transaction requester
   *
   * @private
   * @type {unknown}
   */
  private remoteReturn: unknown;

  /**
   * Is this contract running on a supernode. Set once by the host VM; a
   * host that never sets it is a supernode.
   *
   * @private
   */
  private hostIsSupernode: boolean = true;
  private hostModeSet: boolean = false;

  /**
   * True once the host VM reserves the `activeledger.default.` stream space
   * (build 40300) - see setReservedStreams.
   *
   * @private
   */
  private reserveDefaultStreams: boolean = false;

  /**
   * The id derivation input (seed + name) of every stream newActivityStream
   * created, so setReservedStreams can check any made before it was called.
   *
   * @private
   */
  private createdStreams: string[] = [];

  /**
   * Why this execution depends on the supernodes (isSupernode() called,
   * inter-node comms used). Read by the host VM.
   *
   * @private
   */
  private supernodeDependentReasons: string[] = [];

  /**
   * adoptStreamsFromSupernode declarations recorded on a hybrid
   *
   * @private
   */
  private adoptCandidateDeclarations: IAdoptDeclaration[] = [];

  // Backwards Compatible
  public ActiveLogger = ActiveLogger;
  public ActiveCrypto = ActiveCrypto;

  /**
   * Creates an instance of a Standard Activeledger Contract.
   *
   * @param {Date} cDate
   * @param {string} remoteAddr
   * @param {string} umid
   * @param {ActiveDefinitions.LedgerTransaction} transactions
   * @param {ActiveDefinitions.LedgerStream[]} inputs
   * @param {ActiveDefinitions.LedgerStream[]} outputs
   * @param {ActiveDefinitions.LedgerIORputs} reads
   * @param {ActiveDefinitions.LedgerSignatures} sigs
   * @param {number} key
   * @param {string} selfHost
   */
  constructor(
    protected cDate: Date,
    protected remoteAddr: string,
    protected umid: string,
    protected transactions: ActiveDefinitions.LedgerTransaction,
    private inputs: ActiveDefinitions.LedgerStream[],
    private outputs: ActiveDefinitions.LedgerStream[],
    private reads: ActiveDefinitions.LedgerIORputs,
    private contractData: ActiveDefinitions.IContractData,
    private sigs: ActiveDefinitions.LedgerSignatures,
    private key: number,
    private eventEmitter: EventEmitter,
    private selfHost: string
  ) {
    // A contract running in the `default` namespace is the node's own trusted
    // code (mirrors vm.ts isPrivileged and securityScan's privileged skip).
    // Only such a contract may write engine-managed authority state like an
    // identity's `namespace` - see Activity.setState.
    const privileged = this.transactions?.$namespace === "default";

    // Input Steam Activities
    let i: number = this.inputs.length;
    while (i--) {
      this.activities[this.inputs[i].state._id as string] = new Activity(
        umid,
        null,
        (this.inputs[i].state._id as string) in this.sigs,
        this.eventEmitter,
        this.inputs[i].meta,
        this.inputs[i].state,
        umid,
        privileged
      );

      // Set Secret Key
      //this.activities[this.inputs[i].state._id as string].setKey(this.key);
    }

    // Output Steam Activities
    i = this.outputs.length;
    while (i--) {
      this.activities[this.outputs[i].state._id as string] = new Activity(
        umid,
        null,
        false,
        this.eventEmitter,
        this.outputs[i].meta,
        this.outputs[i].state,
        umid,
        privileged
      );

      // Set Secret Key
      //this.activities[this.outputs[i].state._id as string].setKey(this.key);
    }
  }

  /**
   * Filter out unknown prefixes (copied from selhost.ts)
   *
   * @private
   * @param {string} stream
   * @returns {string}
   */
  private filterPrefix(stream: string): string {
    // Remove any suffix like :volatile :stream :umid
    let [streamId, suffix] = stream.split(":");

    // If id length more than 64 trim the start
    if (streamId.length > 64) {
      streamId = streamId.slice(-64);
    }

    // If suffix add it back to return
    if (suffix) {
      return streamId + ":" + suffix;
    }

    // Return just the id
    return streamId;
  }

  /**
   * Attempts to decrypt data with possible known private keys
   *
   * @deprecated Never worked in contracts (it called a non-existent static
   * Secured.decrypt) and is no longer supported; always rejects.
   *
   * @param {(ActiveCrypto.ISecuredData | {})} data
   * @param {boolean} [safeMode=true]
   * @returns {Promise<{}>}
   */
  public attemptDecrypt(
    data: ActiveCrypto.ISecuredData | {},
    safeMode = true
  ): Promise<{}> {
    return Promise.reject(
      new Error("attemptDecrypt is deprecated and no longer supported")
    );
  }

  /**
   * Create new activity stream
   *
   * @param {string} name
   * @param {string} [deterministic]
   * @returns {Activity}
   */
  public newActivityStream(name: string, deterministic?: string): Activity {
    if (this.safeMode) {
      throw new Error("Cannot create new Activity stream in Safe Mode");
    } else {
      // Seed for the stream id - the caller's if they gave one
      const seed = deterministic ? deterministic : this.umid;
      this.checkReservedStream(seed + name);
      this.createdStreams.push(seed + name);

      // Create new activity
      let activity = new Activity(
        seed,
        name,
        false,
        this.eventEmitter,
        undefined,
        undefined,
        // ...but the transaction is always the transaction
        this.umid,
        // A new stream created by a default-namespace contract is privileged,
        // so its first setState may set engine-managed authority state.
        this.transactions?.$namespace === "default",
        this.transactions?.$namespace
      );

      // Set Secret Key
      //activity.setKey(this.key);
      if (this.hostModeSet) activity.setHostMode(this.hostIsSupernode);
      // TODO: Convert name into a umid string and alert dev
      return (this.activities[name] = activity);
    }
  }

  /**
   * Gets a stream
   *
   * @returns {{ [reference: string]: Activity }}
   * @returns {Activity}
   */
  public getActivityStreams(): { [reference: string]: Activity };
  public getActivityStreams(stream: any): Activity;
  public getActivityStreams(stream?: any): any {
    if (stream) {
      // Auto detect $stream on passed object
      const streamLookup = this.filterPrefix(
        stream.$stream ? stream.$stream : stream
      );
      // Return Existing Stream
      if (this.activities[streamLookup]) return this.activities[streamLookup];
      // Return New
      return this.newActivityStream(stream);
    }
    return this.activities;
  }

  /**
   * How many signatures in this transaction (m of n)
   *
   * @param {number} m
   * @returns {boolean}
   */
  public getMofSignatures(m: number): boolean {
    // Get total Signatures and compare
    return Object.keys(this.sigs).length >= m;
  }

  /**
   * Does the transaction signatories have enought stake on the this Activity Stream
   *
   * @param {number} minimum
   * @param {Activity} acitivty
   * @returns {boolean}
   */
  public hasAuthorityStake(minimum: number, activity: Activity): boolean {
    // Running Total
    let total = 0;
    // Get Authority signatures as array
    // A stream with no signature entry (such as an output this node did
    // not verify) has no stake
    const entry = this.sigs[activity.getId()];
    if (!entry) return false;
    let authSigs = Object.keys(entry);
    activity.getAuthorities().map((authority) => {
      authSigs.some((authHash) => {
        // Signature already verified in procss.ts (Reject Code 1228)
        if (authHash == authority.hash) {
          total += authority.stake;
          return true;
        }
        return false;
      });
    });

    // Have we reached authority stake requested for their conesnsus
    return total >= minimum;
  }

  /**
   * Get data linked to this contract. From build 51360 it throws when the
   * transaction calls the contract by its label.
   *
   * @returns {*}
   */
  public getContractData<T>(): T {
    if (this.contractDataUnavailable) throw new Error(this.contractDataUnavailable);
    return this.contractData as unknown as T;
  }

  /**
   * Set data linked to this contract. From build 51350 it throws unless the
   * transaction declares the write ($tx.$data: true).
   *
   * @param {T} contractData
   * @returns {void}
   */
  public setContractData<T>(contractData: T): void {
    if (this.contractDataRefused) {
      // Still marked as a write, so the commit refuses the transaction on
      // every node even if the contract catches this
      this.updatedContractData = true;
      throw new Error(this.contractDataUnavailable ?? Stream.UNDECLARED_CONTRACT_DATA);
    }

    if (!this.contractData._id) {
      this.contractData._id = contractDataName(this.transactions.$contract);
    }

    this.contractData.data = contractData as any;
    this.updatedContractData = true;
  }

  /**
   * Export contract data to ledger for storage
   *
   * @returns {ActiveDefinitions.IContractData}
   */
  public exportContractData(): ActiveDefinitions.IContractData {
    // A refused write kept nothing: only the name, for the commit to refuse
    if (this.contractDataRefused) {
      // (the contract may have changed its own $tx)
      return { _id: contractDataName(String(this.transactions?.$contract ?? "")), data: {} } as ActiveDefinitions.IContractData;
    }
    return this.contractData;
  }

  /**
   * Called by the host VM before any contract phase runs, when the commit
   * would refuse a contract data write by this transaction. setContractData
   * then throws. Only turns on, never off.
   *
   * @param {string} [unavailable] There is no contract data for this
   *  transaction at all: getContractData throws as well, both with this text
   */
  public refuseContractData(unavailable?: string): void {
    if (unavailable) this.contractDataUnavailable = unavailable;
    this.contractDataRefused = true;
  }

  /**
   * Gets read only stream data defined by $r of the transactions
   *
   * @deprecated Use getAnyStreamReadOnly
   * @param {string} name
   * @returns {*}
   */
  public getReadOnlyStream(name: string): any {
    if (this.reads[name]) return this.reads[name];
    return false;
  }

  /**
   * Get the volatile state from the activity stream
   *
   * @returns {ActiveDefinitions.IStream}
   */
  public getAnyStreamReadOnly(
    streamId: string
  ): Promise<ActiveDefinitions.IStream> {
    return new Promise((resolve, reject) => {
      // An id is a string. Anything else is an object whose methods the host
      // would end up calling.
      if (typeof streamId !== "string") {
        return reject("Stream id must be a string");
      }
      const umid = this.umid;
      // once: each request gets exactly one answer, and a listener left
      // behind would also fire for a later read of the same stream
      this.eventEmitter.once(
        `getStreamDataFetched-${umid}${streamId}`,
        (err: Error, data: ActiveDefinitions.IStream) => {
          if (err) {
            ActiveLogger.debug(err, "Event error");
            return reject(err);
          }
          resolve(data);
        }
      );

      // After the listener is in place, so an answer can never be missed
      this.eventEmitter.emit("getStreamData", umid, streamId);
    });
  }

  /**
   * Sets the InterNodeComms from the network
   *
   * @param {number} secret
   * @param {ActiveDefinitions.ICommunications} data
   */
  public setInterNodeComms(
    secret: number,
    data: ActiveDefinitions.ICommunications
  ): void {
    if (this.key == secret) {
      this.inINC = data;
    } else {
      throw new Error("Secret Key Needed");
    }
  }

  /**
   * Return the inbound INC messages
   *
   * @param {number} secret
   * @returns {Object[]}
   */
  protected getInterNodeComms(): ActiveDefinitions.ICommunications {
    // Inter-node comms come from the supernodes' vote exchange
    this.markSupernodeDependent("getInterNodeComms");
    return this.inINC;
  }

  /**
   * Set the data that is sent out by this node for INC
   *
   * @param {object} data
   */
  protected setThisInterNodeComms(data: object): void {
    this.markSupernodeDependent("setThisInterNodeComms");
    this.outINC = data;
  }

  /**
   * Get this nodes outbound INC
   *
   * @returns {object}
   */
  public getThisInterNodeComms(): object {
    return this.outINC;
  }

  /**
   * Clear all inter node communications
   *
   */
  protected clearAllInterNodeComms(): void {
    this.markSupernodeDependent("clearAllInterNodeComms");
    this.clearINC = true;
  }

  /**
   * Expose Clear request outside VM
   *
   * @returns {boolean}
   */
  public getClearInterNodeComms(): boolean {
    return this.clearINC;
  }

  /**
   * Return data to the response for this transactions external http request
   *
   * @protected
   * @param {unknown} data
   */
  protected returnToRemote(data: unknown) {
    this.remoteReturn = data;
  }

  public getReturnToRemote(): unknown {
    return this.remoteReturn;
  }

  /**
   * Returns the remote address which sent the transaction into the network
   *
   * @returns {string}
   */
  protected getRemoteAddr(): string {
    return this.remoteAddr;
  }

  /**
   * Finds if the remote address which sent the transaction is the same as an expected value
   *
   * @param {(string | string[])} matches
   * @returns {boolean}
   */
  public findRemoteAddr(matches: string | string[]): boolean {
    if (typeof matches === "string") {
      return matches === this.remoteAddr;
    } else {
      return Boolean(
        matches.find((ip) => {
          return ip === this.remoteAddr;
        })
      );
    }
  }

  /**
   * Throw this transaction to another ledger
   *
   * @param {string} location
   */
  public throw(location: string): void {
    if (this.throwTo) {
      this.throwTo.push(location);
    } else {
      this.throwTo = [location];
    }
  }

  /**
   * Check to see if this is the node that the contract is running on
   *
   * @param {string} host host:port
   * @returns
   */
  public isExecutingOn(host: string) {
    return host == this.selfHost;
  }

  /**
   * Set the next timeout tick
   *
   * @protected
   * @param {number} ms
   */
  protected setTimeout(ms: number): void {
    // Get Current time
    let timeout = new Date();
    // Add extended timeout
    timeout.setMilliseconds(ms);
    // overwrite next timeout
    this.nextTimeout = timeout;
  }

  /**
   * Fetch the next requested timeout time tick
   *
   * @returns {Date}
   */
  public getTimeout(): Date {
    return this.nextTimeout;
  }

  /**
   * Set by the host VM before any contract phase runs: false on a hybrid.
   * Only the first call counts.
   *
   * @param {boolean} supernode
   */
  public setHostMode(supernode: boolean): void {
    if (this.hostModeSet) return;
    this.hostModeSet = true;
    this.hostIsSupernode = supernode;
    for (const activity of Object.values(this.activities)) {
      activity.setHostMode(supernode);
    }
  }

  /** Stream name space reserved for the default namespace */
  public static readonly RESERVED_STREAMS = "activeledger.default.";

  /**
   * Set by the host VM before any contract phase runs: true from build
   * 40300, when stream names under `activeledger.default.` are reserved for
   * the default namespace. Only turns on, never off, and also checks the
   * streams the contract already created (in its constructor).
   *
   * @param {boolean} reserved
   */
  public setReservedStreams(reserved: boolean): void {
    if (!reserved) return;
    this.reserveDefaultStreams = true;
    for (const input of this.createdStreams) {
      this.checkReservedStream(input);
    }
  }

  /**
   * Names under `activeledger.default.` belong to the default namespace
   * (identities, the hybrid registry). A stream id is sha256(seed + name),
   * so another contract creating the same name with the same seed first
   * would squat the id and block the real one with a collision. The whole
   * hash input is checked, not just the name: seed and name are
   * concatenated, so moving the start of the name onto the end of the seed
   * gives the same id.
   *
   * @private
   * @param {string} input seed + name
   */
  private checkReservedStream(input: string): void {
    if (
      this.reserveDefaultStreams &&
      this.transactions?.$namespace !== "default" &&
      input.indexOf(Stream.RESERVED_STREAMS) !== -1
    ) {
      throw new Error(
        `Stream names under "${Stream.RESERVED_STREAMS}" are reserved for the default namespace`
      );
    }
  }

  /**
   * True on a supernode, false on a hybrid. Wrap supernode-only work
   * (external calls, volatile) in it and describe what that work writes
   * with adoptFromSupernode in the else branch.
   *
   * Calling it marks the execution supernode-dependent, so a hybrid adopts
   * the supernodes' attested outputs instead of reporting a divergence.
   *
   * @returns {boolean}
   */
  public isSupernode(): boolean {
    this.markSupernodeDependent("isSupernode");
    return this.hostIsSupernode;
  }

  /**
   * Record that this execution depends on the supernodes. Used by the
   * contract base classes and by the host VM.
   *
   * @param {string} reason
   */
  public markSupernodeDependent(reason: string): void {
    if (this.supernodeDependentReasons.indexOf(reason) === -1) {
      this.supernodeDependentReasons.push(reason);
    }
  }

  /**
   * Why this execution is supernode-dependent. Empty when it is not.
   *
   * @returns {string[]}
   */
  public getSupernodeDependence(): string[] {
    return this.supernodeDependentReasons.slice();
  }

  /**
   * Adopt safety net for when supernode-only work decides which streams
   * change. Each listed stream may come back unchanged, or changed only
   * within shape. The ids must be among the transaction's $i/$o, so the
   * declaration can never widen what can be written.
   *
   * Does nothing on a supernode. On a hybrid it records the declaration.
   *
   * @param {string[]} streams
   * @param {IAdoptShape} shape
   * @param {IAdoptOptions} [options]
   */
  protected adoptStreamsFromSupernode(
    streams: string[],
    shape: IAdoptShape,
    options?: IAdoptOptions
  ): void {
    if (this.hostIsSupernode) return;
    validateAdoptShape(shape);
    if (!Array.isArray(streams) || !streams.length) {
      throw new Error("adoptStreamsFromSupernode needs at least one stream");
    }

    // $i/$o keys are stream ids or labels whose $stream is the id
    const allowed: { [id: string]: string } = {};
    for (const io of [this.transactions.$i || {}, this.transactions.$o || {}]) {
      for (const key of Object.keys(io)) {
        const id = (io as any)[key]?.$stream || key;
        allowed[key] = id;
        allowed[id] = id;
      }
    }

    const ids = streams.map((stream) => {
      const id = allowed[stream];
      if (!id) {
        throw new Error(
          `adoptStreamsFromSupernode: ${stream} is not an input or output of this transaction`
        );
      }
      return this.filterPrefix(id);
    });

    this.adoptCandidateDeclarations.push({
      streams: ids,
      shape: JSON.parse(JSON.stringify(shape)),
      atomic: !!options?.atomic,
      candidates: true,
    });
  }

  /**
   * Every adopt declaration recorded during this execution, for the host
   *
   * @returns {IAdoptDeclaration[]}
   */
  public exportAdoptDeclarations(): IAdoptDeclaration[] {
    const declarations = this.adoptCandidateDeclarations.slice();
    for (const activity of Object.values(this.activities)) {
      declarations.push(...activity.exportAdoptDeclarations());
    }
    return declarations;
  }
}
/**
 * Manage an Activity Stream
 *
 * @class Activity
 */
export class Activity {
  /**
   * Has the activity been updated at all
   *
   * @type {boolean}
   */
  /** The transaction this Activity belongs to - see the constructor. */
  private txUmid: string = "";

  public updated: boolean = false;

  /**
   * Has Meta been updated (Authorities Only)
   *
   * @type {boolean}
   */
  public updatedMeta: boolean = false;

  /**
   * Has the activity had a volatile data change
   *
   * @type {boolean}
   */
  public volatileUpdated: boolean = false;

  /**
   * Key to prevent VM access to export routine
   *
   * @private
   * @type {number}
   */
  //private key: number;

  /**
   * Post decryption, Safe mode tries to ensure total network
   * consensus. Disabling it is dangerous but can be used correctly.
   *
   * @private
   * @type {boolean}
   */
  private safeMode: boolean = false;

  /**
   * True when this Activity was created by a privileged contract - one running
   * in the `default` namespace, which is the node's own trusted code. Only such
   * a contract may write engine-managed authority state (see setState's handling
   * of `namespace`).
   *
   * @private
   * @type {boolean}
   */
  private privileged: boolean = false;

  /** Namespace of the contract that is creating this stream (new streams only) */
  private namespace?: string;

  /**
   * Holds volatile data if it exists
   *
   * @private
   * @type {ActiveDefinitions.IVolatile}
   */
  private volatile: ActiveDefinitions.IVolatile;

  /**
   * Host mode, set once through the owning Stream. A supernode by default.
   *
   * @private
   */
  private hostIsSupernode: boolean = true;
  private hostModeSet: boolean = false;

  /**
   * adoptFromSupernode declarations recorded on a hybrid
   *
   * @private
   */
  private adoptDeclarations: IAdoptDeclaration[] = [];

  /**
   * Creates an instance of Activity.
   *
   * @param {string} name
   * @param {ActiveDefinitions.IMeta} meta
   * @param {ActiveDefinitions.IState} state
   */
  constructor(
    // The SEED the stream id is derived from. Usually the transaction's
    // umid, but newActivityStream(name, deterministic) passes an arbitrary
    // string instead so the same input always produces the same stream -
    // which is how an identity is derived from a recovery phrase off-chain.
    private umid: string,
    private name: string | null,
    private signature: boolean,
    private eventEmitter: EventEmitter,
    private meta: ActiveDefinitions.IMeta = { _id: null, _rev: null },
    private state: ActiveDefinitions.IState = { _id: null, _rev: null },
    // The transaction that is creating this stream. Separate from the seed
    // above because they are only the same thing when no deterministic seed
    // was given, and everything that records "which transaction did this"
    // needs the real one. Defaults to the seed so the two call sites that
    // pass a real umid are completely unaffected.
    txUmid?: string,
    // True only when the creating contract runs in the `default` namespace.
    // Threaded from the base Stream, which knows it from the transaction.
    privileged: boolean = false,
    // The namespace of the contract creating this stream
    namespace?: string
  ) {
    this.txUmid = txUmid || umid;
    this.privileged = privileged;
    this.namespace = namespace;
    // The Activity keeps its own copy of the state it was loaded with
    this.state = ActiveClone.clone(this.state);

    // Only if name is defined (Quick solution)
    if (umid && name) {
      // Derived from the SEED, deliberately. Changing this would give a
      // recovery phrase a different identity than it had yesterday, which
      // is unrecoverable - nothing else in this fix may touch it.
      let stream = ActiveCrypto.Hash.getHash(umid + name, "sha256");

      this.state._id = stream;
      this.meta._id = stream + ":stream";

      // Create default Volatile
      this.volatile = { _id: stream + ":volatile", _rev: null };

      // Flag for search filtering
      // $ notation should be treated like a reservation for Activelegder
      //this.meta.$stream = true;

      // Add name and umid to the meta (For Dev Reference). origin is the
      // permanent record of which transaction created this stream - set
      // once, here, never touched again. umid itself no longer stays
      // fixed at this value forever the way it originally did - setState()
      // now refreshes it to the *latest* transaction on every real
      // update, so origin is what preserves the field's original purpose
      // (see that method's own comment).
      // The TRANSACTION, not the seed. These were `umid` - the seed - which
      // meant a deterministically-seeded stream recorded its own seed here
      // instead of the transaction that created it. Harmless when nothing
      // read it; 4.5.16's history repair then built the umid backward chain
      // on meta.umid, so the next update recorded a `prev` pointing at a
      // umid that never existed and the walk could not get past it.
      this.meta.umid = this.txUmid;
      this.meta.origin = this.txUmid;
      this.meta.name = name;

      // Says outright that this stream's id came from a seed rather than
      // from the transaction. streamUpdater needs to know, because a
      // deterministic id can collide with a stream that already exists and
      // must be rejected rather than silently written over.
      //
      // It used to infer this from `meta.umid !== entry.$umid`, which was
      // only ever true because the seed was being stored in umid - the very
      // thing this change stops. Left inferred, deterministic collision
      // detection would have gone quiet, and a second transaction with the
      // same seed would have overwritten the first instead of raising 1530.
      if (umid !== this.txUmid) {
        this.meta.deterministic = true;
      }

      // Flag up everything
      this.updatedMeta = this.volatileUpdated = this.updated = true;
    }
  }

  /**
   * Expose enable safe mode
   *
   */
  public setSafeMode() {
    this.safeMode = true;
  }

  /**
   * Exports the 3 states for protocol use
   * TODO : Apply some kind of rule
   *
   * @param {number} secret
   * @returns {ActiveDefinitions.LedgerStream}
   */
  // public export2Ledger(secret: number): ActiveDefinitions.LedgerStream {
  //   if (this.key == secret) {
  //     const stream: ActiveDefinitions.LedgerStream = {
  //       // meta: this.meta,
  //       state: this.state as ActiveDefinitions.IFullState,
  //     };

  //     if(this.updatedMeta) {
  //       stream.meta = this.meta;
  //     }

  //     // Have we loaded in a volatile to return
  //     if (this.volatile && this.volatileUpdated) {
  //       stream.volatile = this.volatile;
  //     }

  //     return stream;
  //   }
  //   throw new Error("Secret Key Needed");
  // }

  /**
   * Set secret access key
   *
   * @param {number} secret
   */
  // public setKey(secret: number): void {
  //   if (!this.key) {
  //     this.key = secret;
  //   }
  // }

  /**
   * Set access control of this stream (Contract Managed)
   *
   * @deprecated
   * @param {string} name
   * @param {string} stream
   */
  // public setACL(name: string, stream: string) {
  //   throw new Error("setACL has been deprecated : Use setAuthorities");
  // }

  /**
   * Confirms access type and assigned stream
   *
   * @deprecated
   * @param {string} name
   * @returns {boolean}
   */
  // public hasACL(name: string): boolean {
  //   throw new Error("hasACL has been deprecated : Use getAuthorities");
  // }

  /**
   * Does this activity stream have a signature for this transaction
   *
   * @returns {boolean}
   */
  public hasSignature(): boolean {
    return this.signature;
  }

  /**
   * If stream is holding an identity it needs to know the signing authority
   * if unknown use getAuthority of another acitivty stream
   *
   * No need to keep meta.public going here as we will default to authorities first
   *
   * @deprecated Use setAuthorities
   * @param {string} pubKey
   * @param {string} [type="rsa"]
   */
  public setAuthority(pubKey: string, type: string = "rsa"): void {
    if (this.safeMode) {
      throw new Error("Cannot set authority in Safe Mode");
    } else {
      // Only Inputs & New Streams can be here
      if (this.signature || (this.umid && this.name)) {
        // Reset Array with this authority, As this was a single authority solution
        this.meta.authorities = [
          {
            public: pubKey,
            type,
            stake: 100,
            hash: ActiveCrypto.Hash.getHash(pubKey, "sha256"),
            umid: this.txUmid ?? ""
          },
        ];
        // Set Update Flag
        this.updatedMeta = this.updated = true;
      } else {
        throw new Error("Cannot set new authority on output stream");
      }
    }
  }

  /**
   * Set Authority key for this activity stream. Stake allows for contract developers
   * to create their own mini consensus within Activeledger over ownership.
   *
   * @param {(ActiveDefinitions.ILedgerAuthority
   *       | ActiveDefinitions.ILedgerAuthority[])} authority
   * @param {number} [stake=0]
   * @param {number} [stake=0]
   */
  public setAuthorities(
    authority:
      | ActiveDefinitions.ILedgerAuthority
      | ActiveDefinitions.ILedgerAuthority[]
  ): void {
    if (this.safeMode) {
      throw new Error("Cannot set authorities in Safe Mode");
    } else {
      // Only Inputs & New Streams can be here
      if (this.signature || (this.umid && this.name)) {
        // Upgrade to array if not passed one
        if (!(authority instanceof Array)) {
          authority = [authority];
        }

        // Check we have a hash
        authority.forEach((auth) => {
          if (!auth.hash) {
            auth.hash = ActiveCrypto.Hash.getHash(auth.public, "sha256");
          }
          if (this.umid) {
            auth.umid = this.txUmid;
          }
        });

        // Do we have the authority array
        if (this.meta.authorities) {
          this.meta.authorities.push(...authority);
        } else {
          this.meta.authorities = authority;
        }

        // Enforce Unique Public Keys - the LAST entry for a key wins.
        //
        // This used to be a filter on indexOf() == i, which keeps the
        // FIRST match. setAuthorities pushes new entries onto the end, so
        // it kept the original and silently discarded the update, while
        // still setting updatedMeta below - the transaction committed,
        // reported success, and changed nothing. The comment claimed
        // "Newest duplicated selected" the whole time; it now is.
        //
        // Keeping the newest is what makes renewal possible: re-adding a
        // key with a different expire (or none, to make it permanent
        // again) updates it in place. Map preserves insertion order and
        // set() on an existing key overwrites the value while keeping its
        // original position, so an updated key stays where it was rather
        // than jumping to the end.
        const byHash = new Map<string, ActiveDefinitions.ILedgerAuthority>();
        for (const auth of this.meta.authorities) {
          byHash.set(auth.hash as string, auth);
        }
        const deduped = Array.from(byHash.values());

        // At least one key must be permanent - see
        // hasNonExpiringAuthority. Checked BEFORE assigning, so a refused
        // call leaves this.meta.authorities untouched.
        if (!ActiveDefinitions.hasNonExpiringAuthority(deduped)) {
          throw new Error("Operation denied this would expire every authority");
        }

        this.meta.authorities = deduped;

        // Set Update Flag
        this.updatedMeta = this.updated = true;
      } else {
        throw new Error("Cannot set new authorities on output stream");
      }
    }
  }

  /**
   * Iterate over the allowed authorities and remove the keys which cannot control this Activity Stream.
   * Can accept a specific public key, an array of public keys, or a custom filter callback.
   *
   * @param {(string | string[] | ((authority: ActiveDefinitions.ILedgerAuthority) => boolean))} pubKeyOrFilter
   */
  public deleteAuthorities(
    pubKeyOrFilter:
      | string
      | string[]
      | ((authority: ActiveDefinitions.ILedgerAuthority) => boolean)
  ): void {
    if (this.safeMode) {
      throw new Error("Cannot delete authorities in Safe Mode");
    } else {
      // Only Inputs & New Streams can be here
      if (this.signature || (this.umid && this.name)) {
        // Keep track of which authorities are being removed
        let removed: ActiveDefinitions.ILedgerAuthority[] = [];

        // Filter out the authorities being passed
        let filteredAuthorities = this.meta.authorities.filter(
          (authority: ActiveDefinitions.ILedgerAuthority) => {
            let isRemoved = false;
            if (typeof pubKeyOrFilter === "function") {
              isRemoved = pubKeyOrFilter(authority);
            } else if (pubKeyOrFilter instanceof Array) {
              isRemoved = pubKeyOrFilter.indexOf(authority.public) !== -1;
            } else {
              isRemoved = authority.public === pubKeyOrFilter;
            }

            if (isRemoved) {
              removed.push(authority);
              return false;
            }
            return true;
          }
        );

        // Make sure we still have an authority over the stream
        if (filteredAuthorities.length) {
          // ...and that at least one of the survivors is permanent.
          // Removing the last non-expiring key leaves a stream that dies
          // on a date with nothing able to sign the fix.
          if (!ActiveDefinitions.hasNonExpiringAuthority(filteredAuthorities)) {
            throw new Error("Operation denied this would expire every authority");
          }

          this.meta.authorities = filteredAuthorities;

          // Map removed authorities to lightweight audit entries (excluding the public key)
          const revokedUmid = this.txUmid || "";
          const historyEntries: ActiveDefinitions.ILedgerRemovedAuthority[] = removed.map((auth) => ({
            hash: auth.hash,
            label: auth.label,
            umid: auth.umid,
            revoked: revokedUmid,
          }));

          if (historyEntries.length > 0) {
            if (!this.meta.removedAuthorities) {
              this.meta.removedAuthorities = [];
            }
            this.meta.removedAuthorities.push(...historyEntries);
          }

          // Set Update Flag
          this.updatedMeta = this.updated = true;
        } else {
          throw new Error("Operation denied this will delete all authorities");
        }
      } else {
        throw new Error("Cannot delete authorities on output stream");
      }
    }
  }

  /**
   * Returns signing authority useful for setting authority to another stream
   *
   * Needs to degrade back to meta.public meta.type for backwards compatibility
   *
   * @deprecated Use getAuthorities
   * @returns {(string | undefined)}
   */
  public getAuthority(type: boolean = false): string | undefined {
    // Degrade Check
    if (!this.meta.authorities) {
      if (type) {
        return this.meta.type;
      } else {
        return this.meta.public;
      }
    } else {
      if (this.meta.authorities.length) {
        // Return first
        if (type) {
          return this.meta.authorities[0].type;
        } else {
          return this.meta.authorities[0].public;
        }
      }
    }
  }

  /**
   * Returns all the authorities of this Activity Stream
   *
   * @returns {ActiveDefinitions.ILedgerAuthority[]}
   */
  public getAuthorities(): ActiveDefinitions.ILedgerAuthority[] {
    return this.meta.authorities;
  }

  /**
   * Allows you to restrict this activity stream write access to a specific smart contract
   * if you want to set it to the current contract set the script as this.transactions.$contract
   *
   * @param {(string|Array<string>)} script
   * @returns {boolean}
   */
  public setContractLock(script: string | Array<string>): boolean {
    if (this.safeMode) {
      throw new Error("Cannot create set contract lock in Safe Mode");
    } else {
      if (this.name && this.umid) {
        if (Array.isArray(script)) {
          this.meta.contractlock = script;
        } else {
          this.meta.contractlock = [script];
        }
        return true;
      } else {
        return false;
      }
    }
  }

  /**
   * Allows you to restrict this activity stream write access to a specific smart contract namespace.
   * if you want to set it to the current namespace set the namespace as this.transactions.$namespace
   *
   * @param {(string | Array<string>)} namespace
   * @returns {boolean}
   */
  public setNamespaceLock(namespace: string | Array<string>): boolean {
    if (this.safeMode) {
      throw new Error("Cannot create set namespace lock in Safe Mode");
    } else {
      if (this.name && this.umid) {
        if (Array.isArray(namespace)) {
          this.meta.namespaceLock = namespace;
        } else {
          this.meta.namespaceLock = [namespace];
        }
        return true;
      } else {
        return false;
      }
    }
  }

  /**
   * Restricts which namespaces may read parts of this activity stream from a
   * contract (`$r`, getAnyStreamReadOnly, getVolatile). Only for a stream this
   * contract is creating. The creating namespace is recorded as `meta.ns` and
   * can always read; a part left out takes its default (state and stream
   * open, volatile the creating namespace only).
   *
   * @param {ActiveDefinitions.IReadLock} policy
   * @returns {boolean}
   */
  public setReadLock(policy: ActiveDefinitions.IReadLock): boolean {
    if (this.safeMode) {
      throw new Error("Cannot create set read lock in Safe Mode");
    }
    if (!(this.name && this.umid)) return false;
    if (!this.namespace) {
      throw new Error("A read lock needs the namespace of the creating contract");
    }
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
      throw new Error("Read lock must be an object");
    }
    const lock: ActiveDefinitions.IReadLock = {};
    for (const part of Object.keys(policy)) {
      if (part !== "state" && part !== "stream" && part !== "volatile") {
        throw new Error(`Read lock has no part named ${part}`);
      }
      const who = (policy as any)[part];
      if (
        who !== "*" &&
        !(Array.isArray(who) && who.every((n) => typeof n === "string" && n))
      ) {
        throw new Error(`Read lock ${part} must be "*" or a list of namespaces`);
      }
      (lock as any)[part] = who === "*" ? who : who.slice();
    }
    this.meta.ns = this.namespace;
    this.meta.readLock = lock;
    return true;
  }

  /**
   * Alise of getName
   *
   * @returns {string}
   */
  public getId(): string {
    return this.getName();
  }

  /**
   * Return the name of this activity stream
   *
   * @returns {string}
   */
  public getName(): string {
    return this.state._id as string;
  }

  /**
   * Get the data state from the activity stream
   *
   * @returns {ActiveDefinitions.IState}
   */
  public getState(): ActiveDefinitions.IState {
    // Deep copy
    let state: ActiveDefinitions.IState = ActiveClone.clone(this.state);

    // Remove _id & _rev
    if ((state as ActiveDefinitions.IFullState)._id)
      delete (state as ActiveDefinitions.IFullState)._id;

    if ((state as ActiveDefinitions.IFullState)._rev)
      delete (state as ActiveDefinitions.IFullState)._rev;

    return state;
  }

  /**
   * Set the data state into the activity stream
   *
   * @param {ActiveDefinitions.IState} state
   */
  public setState(state: ActiveDefinitions.IState): void {
    if (this.safeMode) {
      throw new Error("Cannot create set state in Safe Mode");
    } else {
      // Cast to full state to manage. The copy is the JSON form, which is
      // what is stored: a value's toJSON is kept (a structured clone drops
      // it, and a class holding a bigint could then not be saved). A state
      // whose class has a toJSON is taken by its own fields, as it was
      // before the copy, so only the values in it use their toJSON.
      const source =
        state && typeof (state as any).toJSON === "function"
          ? Object.assign({}, state)
          : state;
      let fState: ActiveDefinitions.IFullState = JSON.parse(
        JSON.stringify(source)
      ) as ActiveDefinitions.IFullState;
      if (!fState || typeof fState !== "object") {
        throw new Error("state must be an object");
      }
      // A field JSON leaves out (undefined) still clears the stored one below
      for (const key of Object.keys(state)) {
        if (!(key in fState)) (fState as any)[key] = undefined;
      }

      // Remove _id & _rev
      delete fState._id;
      delete fState._rev;

      // `namespace` on an identity stream is engine-managed authority state:
      // default/contract reads it to decide who may deploy into a namespace.
      // Only a privileged (default-namespace) contract - the node's own
      // namespace claim - may set it. Strip it from any other contract's
      // write so an untrusted contract cannot grant itself, overwrite, or
      // lock anyone out of namespace ownership by writing to an identity it
      // references. Deterministic, so every node strips identically.
      if (!this.privileged) {
        delete (fState as { namespace?: unknown }).namespace;
      }

      // Merge Objects
      this.state = Object.assign(
        this.state,
        fState
      ) as ActiveDefinitions.IFullState;

      // Set Update Flag. updatedMeta is also set here (previously it
      // wasn't - a plain setState() left it false) so this stream's own
      // :stream meta doc's `umid` field gets refreshed to the current
      // transaction on every real data update, not just on creation or an
      // authority change - see streamUpdater.ts's buildReferenceStreams()
      // for the write-side half of this fix, and its own comment for why
      // this is a fixed-size cost (a single overwritten field), not the
      // unbounded meta.txs array growth that was deliberately reverted
      // previously.
      this.updatedMeta = this.updated = true;
    }
  }

  /**
   * Get the volatile state from the activity stream
   *
   * @returns {ActiveDefinitions.IVolatile}
   */
  public getVolatile(): Promise<ActiveDefinitions.IVolatile> {
    return new Promise((resolve, reject) => {
      if (this.volatile) {
        try {
          resolve(this.makeVolatileSafe());
        } catch (e) {
          // Most likely not found bad json rethrow
          reject("Volatile Data - Invalid");
        }
      } else {
        const umid = this.umid,
          streamid = this.getId();
        this.eventEmitter.emit("getVolatile", umid, streamid);

        this.eventEmitter.on(
          `volatileFetched-${umid}${streamid}`,
          (err: Error, volatile: ActiveDefinitions.IVolatile) => {
            if (err) {
              ActiveLogger.debug(err, "Event error");
              return reject("Volatile Data - Not Found");
            }
            // Set all data as volatile
            this.volatile = volatile;
            try {
              resolve(this.makeVolatileSafe());
            } catch (e) {
              // Most likely not found bad json rethrow
              reject("Volatile Data - Invalid");
            }
          }
        );
      }
    });
  }

  /**
   * Returns volatile data in a safe way for contract to modify
   *
   * @private
   * @returns {ActiveDefinitions.IVolatile}
   */
  private makeVolatileSafe(): ActiveDefinitions.IVolatile {
    // Deep copy
    const volatile: ActiveDefinitions.IVolatile = JSON.parse(
      JSON.stringify(this.volatile)
    );

    // Remove _id & _rev
    if ((volatile as ActiveDefinitions.IFullState)._id)
      delete (volatile as ActiveDefinitions.IFullState)._id;
    if ((volatile as ActiveDefinitions.IFullState)._rev)
      delete (volatile as ActiveDefinitions.IFullState)._rev;

    return volatile;
  }

  /**
   * Set the volatile state into the activity stream
   *
   * @param {ActiveDefinitions.IState} state
   */
  public setVolatile(volatile: ActiveDefinitions.IVolatile): void {
    // Cast to full state to manage
    let fVolatile: ActiveDefinitions.IFullState =
      volatile as ActiveDefinitions.IFullState;

    // Remove _id & _rev
    if (fVolatile._id) delete fVolatile._id;
    if (fVolatile._rev) delete fVolatile._rev;

    // A stream that already exists has no volatile document of its own here
    // until one is loaded (getVolatile), and a volatile without an id is never
    // written, so on a node with no volatile document for it this was a silent
    // no-op. Name it, and the commit writes it: merged into the stored one if
    // there is one, created if there is not.
    if (!(this.volatile as ActiveDefinitions.IFullState)?._id && this.state?._id) {
      this.volatile = {
        ...this.volatile,
        _id: this.state._id + ":volatile",
      } as ActiveDefinitions.IFullState;
    }

    // Merge Objects
    this.volatile = {
      ...this.volatile,
      ...fVolatile,
    } as ActiveDefinitions.IFullState;

    // Set Update Flag
    this.updated = true;
    this.volatileUpdated = true;
  }

  /**
   * Set by the owning Stream from the host VM. Only the first call counts.
   *
   * @param {boolean} supernode
   */
  public setHostMode(supernode: boolean): void {
    if (this.hostModeSet) return;
    this.hostModeSet = true;
    this.hostIsSupernode = supernode;
  }

  /**
   * Adopt safety net. Call it in the else branch of an isSupernode() check
   * to describe exactly what the supernode branch writes to this stream.
   * The shape maps property names to "string" | "number" | "boolean" |
   * "object" | "array" | "any"; a "?" suffix marks a property optional and a
   * nested object describes nested properties. With { atomic: true } the
   * declared properties that change must be none or all of them.
   *
   * Does nothing on a supernode. On a hybrid it records the declaration and
   * marks this stream written, so the local result has a counterpart for
   * the supernodes' document.
   *
   * @param {IAdoptShape} shape
   * @param {IAdoptOptions} [options]
   */
  public adoptFromSupernode(shape: IAdoptShape, options?: IAdoptOptions): void {
    if (this.hostIsSupernode) return;
    validateAdoptShape(shape);
    this.adoptDeclarations.push({
      streams: [this.getId()],
      shape: JSON.parse(JSON.stringify(shape)),
      atomic: !!options?.atomic,
      candidates: false,
    });
    this.updatedMeta = this.updated = true;
  }

  /**
   * The adoptFromSupernode declarations recorded on this stream
   *
   * @returns {IAdoptDeclaration[]}
   */
  public exportAdoptDeclarations(): IAdoptDeclaration[] {
    return this.adoptDeclarations.slice();
  }

  /**
   * Consensus Number Generator
   * Warning: Not to be considered a RNG becausew if you know current streams, contracts and inputs you can work out this value
   * This is used for when you want to get a reference style identifier without knowing a name.
   *
   * If running with a new stream a buffer must be provided, otherwise 0 will be returned
   *
   * @param {string} buffer
   * @returns {number}
   */
  public getCng(buffer?: string): number {
    let input: string = this.state._rev + buffer + this.meta._rev;
    let i: number = input.length;
    let num: number = 0;
    while (i--) {
      num += input.charCodeAt(i);
    }
    return num;
  }
}

/**
 * Reexport ActiveCrypto Wrapper
 *
 * @export
 * @class ActiveCrypto
 */
// export class ActiveCrypto {
//   /**
//    * Typed reference to external crypto object
//    *
//    * @private
//    * @static
//    */
//   //private static reference = (global as unknown as any).crypto;

//   public static Hash: DefaultActiveCrypto.Hash = DefaultActiveCrypto.Hash;
//   //public static Hash: DefaultActiveCrypto.Hash = ActiveCrypto.reference.Hash;

//   //@ts-ignore
//   public static KeyPair: DefaultActiveCrypto.KeyPair = DefaultActiveCrypto.KeyPair;
//   //@ts-ignore
//   public static Secured: DefaultActiveCrypto.Secured = DefaultActiveCrypto.Secured;
// }

// /**
//  * Rexport ActiveLogger via wrapper to change console log output colour
//  *
//  * @export
//  * @class ActiveLogger
//  */
// export class ActiveLogger {
//   /**
//    * Typed reference to external logger object
//    *
//    * @private
//    * @static
//    */

//   public static trace(msg: string): void;
//   public static trace(obj: object, msg?: string): void;
//   public static trace(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.trace(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }

//   public static debug(msg: string): void;
//   public static debug(obj: object, msg?: string): void;
//   public static debug(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.debug(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }

//   public static info(msg: string): void;
//   public static info(obj: object, msg?: string): void;
//   public static info(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.info(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }

//   public static warn(msg: string): void;
//   public static warn(obj: object, msg?: string): void;
//   public static warn(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.warn(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }

//   public static error(msg: string): void;
//   public static error(obj: object, msg?: string): void;
//   public static error(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.error(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }

//   public static fatal(msg: string): void;
//   public static fatal(obj: object, msg?: string): void;
//   public static fatal(p1: any, p2?: any): void {
//     DefaultActiveLogger.setVMRuntime(true);
//     DefaultActiveLogger.fatal(p1, p2);
//     DefaultActiveLogger.setVMRuntime(false);
//   }
// }
