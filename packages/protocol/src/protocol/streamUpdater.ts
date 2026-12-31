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

import { Attestation } from "./attest";
import { ReadLock } from "./readlock";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { IReferenceStreams } from "./interfaces/process.interface";
import { Shared } from "./shared";
import { IVirtualMachine } from "./interfaces/vm.interface";
import { ActiveOptions, ActiveDSConnect, ActiveChain } from "@activeledger/activeoptions";
import { Process } from "./process";
import { EventEmitter } from "events";
import { basename } from "path";
import { ActiveLogger, ActiveTiming } from "@activeledger/activelogger";

/**
 * Handles updating the streams
 *
 * @export
 * @class StreamUpdater
 */
export class StreamUpdater {
  /**
   * Build level from which a contract's data document can only be written
   * under its own contract id (`<contract id>:data`). A node on this build
   * refuses a commit an older node makes, so it waits until every node's
   * `build` is raised. Named after the release that introduced it (5.13.0).
   */
  public static readonly CONTRACT_DATA_BUILD = 51300;

  private contractDataChecked(): boolean {
    return ActiveOptions.get<number>("build", 0) >= StreamUpdater.CONTRACT_DATA_BUILD;
  }

  /**
   * From Process.CONTRACT_REVISION_BUILD a contract is kept to the transaction
   * as it was submitted: it gets its own copy of $tx, whether $tx declares a
   * contract data write is read before the contract runs, and an undeclared
   * setContractData throws at the call. Gated because each changes which
   * transactions pass, or what is stored of them.
   */
  public static submittedTransactionRules(): boolean {
    return ActiveOptions.get<number>("build", 0) >= Process.CONTRACT_REVISION_BUILD;
  }

  /** Why a contract called by its label is refused contract data */
  public static readonly LABEL_CONTRACT_DATA =
    "Contract data needs the contract's id, not its label";

  /**
   * Does this transaction call its contract by a label? From
   * Process.CONTRACT_ACCESS_BUILD such a call has no contract data: contract
   * data belongs to the contract's id. The id is the name of the contract file
   * itself, which a label (a link to it) resolves to. Never in the default
   * namespace, whose contracts have no data document.
   *
   * @param {*} tx
   * @param {string} location The contract file, resolved
   */
  public static calledByLabel(tx: any, location: string): boolean {
    if (ActiveOptions.get<number>("build", 0) < Process.CONTRACT_ACCESS_BUILD || tx?.$namespace === "default") return false;
    const name = String(tx?.$contract ?? "").split("@")[0];
    const file = basename(String(location ?? ""), ".js").split("@")[0];
    return !/^[0-9a-f]{64}$/.test(name) || name !== file;
  }

  /**
   * Is this exported stream the contract's data document? Ordinary streams
   * are exported as { state, meta, volatile } and have no `_id` of their own.
   * Below CONTRACT_DATA_BUILD it is read as older nodes read it.
   */
  private isContractData(stream: ActiveDefinitions.LedgerStream): boolean {
    const id = (stream as unknown as ActiveDefinitions.IContractData)._id as any;
    return this.contractDataChecked()
      ? id !== undefined
      : id?.indexOf(":data") > -1;
  }

  /** Called just before a refusal is raised, with nothing written */
  public refusing?: () => void;

  /** Called when the streams are about to be written: a failure from then on is not a refusal */
  public writing?: () => void;

  /**
   * Holds the docs
   *
   * @private
   * @type {*}
   */
  private docs: any;

  /**
   * Holds the streams being updated
   *
   * @private
   * @type {ActiveDefinitions.LedgerStream[]}
   */
  private streams: ActiveDefinitions.LedgerStream[];

  /**
   * Holds the inputs
   *
   * @private
   * @type {ActiveDefinitions.LedgerStream[]}
   */
  //private inputs: ActiveDefinitions.LedgerStream[];

  /**
   * Should this be skipped
   *
   * @private
   * @type {string[]}
   */
  //private skip: string[];

  /**
   * Holds collisions
   *
   * @private
   * @type {string[]}
   */
  private collisions: string[];

  /**
   * Non Hardened Key Pair check flag
   *
   * @private
   * @type {boolean}
   */
  //private nhkpCheck: boolean;

  /**
   * Holds reference streams
   *
   * @private
   * @type {IReferenceStreams}
   */
  private refStreams: IReferenceStreams;

  /**
   * Holds the earlyCommit callback function
   *
   * @private
   * @type {Function}
   */
  private earlyCommit: Function;

  constructor(
    private entry: ActiveDefinitions.LedgerEntry,
    private virtualMachine: IVirtualMachine,
    private reference: string,
    private nodeResponse: ActiveDefinitions.INodeResponse,
    private db: ActiveDSConnect,
    private dbev: ActiveDSConnect,
    private emitter: EventEmitter,
    private shared: Shared,
    private contractId: string,
    private dataDeclared: boolean,
    private dataByLabel: boolean = false
  ) {
    // Determanistic Collision Managamenent
    this.collisions = [];

    // Setup refStreams
    this.refStreams = {
      new: [] as any[],
      updated: [] as any[],
    };
    // Get the changed data streams
    this.streams = this.virtualMachine.getActivityStreamsFromVM(
      this.entry.$umid
    );

    // Get current working inputs to compare and update if not modified above
    // this.inputs = this.virtualMachine.getInputs(this.entry.$umid);
  }

  public async updateStreams(earlyCommit?: Function): Promise<void> {
    if (earlyCommit) this.earlyCommit = earlyCommit;

    this.streams.length
      ? await this.processStreams()
      : await this.processNoStreams();
  }

  private async processNoStreams() {

    // Should we store the umid still?
    // Nothing to store which is _no longer_ strange contract may not make changes!
    this.writing?.();
    // Were we first?
    if (!this.entry.$territoriality) {
      this.entry.$territoriality = this.reference;
    }

    // Return Data for this nodes contract run
    this.nodeResponse.return = this.virtualMachine.getReturnContractData(
      this.entry.$umid
    );

    // Respond with the possible early committed
    this.emitter.emit("commited");

    // Manage Post Processing (If Exists)
    try {
      this.nodeResponse.post = await this.virtualMachine.postProcess(
        this.entry.$territoriality === this.reference,
        this.entry.$territoriality,
        this.entry.$umid
      );
      if (this.virtualMachine.takeReloadRequest(this.entry.$umid)) {
        this.emitter.emit("reload");
      }

      // Update in communication (Recommended pre commit only but can be edge use cases)
      this.nodeResponse.incomms = this.virtualMachine.getInternodeCommsFromVM(
        this.entry.$umid
      );

      // Clearing All node comms?
      this.entry = this.shared.clearAllComms(
        this.virtualMachine,
        this.nodeResponse.incomms
      );

      // Remember to let other nodes know
      this.earlyCommit?.();

      // // Respond with the possible early committed
      // this.emitter.emit("commited");
    } catch (error) {
      // Don't let local error stop other nodes
      this.earlyCommit?.();
      // Ignore errors for now, As commit was still a success
      this.emitter.emit("commited");
    }
  }

  /** Refuses the transaction before anything is written */
  private refuse(...raise: Parameters<Shared["raiseLedgerError"]>): Promise<void> {
    this.refusing?.();
    return this.shared.raiseLedgerError(...raise);
  }

  private async processStreams() {
    this.docs = [];

    // Every stream that has authorities must keep at least one that can
    // never expire. The setter guards in stream.ts throw earlier and
    // give a better message, but they are bypassable: getAuthorities()
    // returns the live array and setState() sets updatedMeta, so an
    // in-place mutation reaches here without any setter having run.
    //
    // Runs before buildReferenceStreams() and before anything is pushed
    // to this.docs, so a refused transaction writes nothing at all.
    //
    // A stream with no authorities is fine - most streams have none, and
    // demanding a permanent key on those would reject ordinary
    // transactions across the whole ledger.
    for (let i = this.streams.length; i--; ) {
      const meta = this.streams[i].meta;
      if (!meta) continue;
      if (!ActiveDefinitions.hasNonExpiringAuthority(meta.authorities)) {
        return this.refuse(
          1236,
          new Error(
            `Stream ${this.streams[i].state._id} would have no permanent authority`
          )
        );
      }
    }

    // The host's own check that no contract outside the default namespace
    // created a stream under the reserved names, whatever the contract
    // object says: the in-contract check (Stream.newActivityStream) is
    // enforced by objects the contract itself holds. This sees the finished
    // streams. (A name split across seed and name is only caught in the
    // contract, where the seed is known.)
    if (
      ActiveOptions.get<number>("build", 0) >= Attestation.BUILD &&
      this.entry.$tx?.$namespace !== "default"
    ) {
      for (const stream of this.streams) {
        if (stream.meta && !stream.meta._rev && typeof stream.meta.name === "string" && stream.meta.name.indexOf("activeledger.default.") !== -1) {
          return this.refuse(
            1237,
            new Error(`Stream names under "activeledger.default." are reserved for the default namespace`)
          );
        }
      }
    }

    // The lock fields of a stream (contract, namespace and read locks, and the
    // namespace that created it) are set when it is created and never change.
    // The setters in stream.ts only work on a new stream, but a contract holds
    // the meta object itself, so this checks what is about to be written
    // against what the stream was loaded with. A new stream may only claim
    // its own namespace as creator.
    if (
      ReadLock.enabled() &&
      this.entry.$tx?.$namespace !== "default"
    ) {
      const loaded = this.virtualMachine.getLoadedLocks?.(this.entry.$umid);
      for (const stream of this.streams) {
        const meta = stream.meta;
        if (!meta) continue;
        if (!meta._rev) {
          if (meta.ns !== undefined && meta.ns !== this.entry.$tx?.$namespace) {
            return this.refuse(
              1238,
              new Error("A stream can only be created for the namespace of its contract")
            );
          }
        } else {
          // Both ids are the contract's to change, so neither alone says which
          // stream this is. The meta's id is where it is written and the
          // state's is how the snapshot was keyed; they must name the same
          // stream, and either one finding a snapshot is enough to compare.
          const metaId = String(meta._id ?? "").replace(/:stream$/, "");
          const stateId = stream.state?._id;
          if (
            stateId !== undefined &&
            this.shared.filterPrefix(String(stateId)) !==
              this.shared.filterPrefix(metaId)
          ) {
            return this.refuse(
              1238,
              new Error("A stream's state and meta must name the same stream")
            );
          }
          const id = metaId || String(stateId);
          const before = loaded?.(metaId) ?? (stateId !== undefined ? loaded?.(String(stateId)) : undefined);
          // An existing stream is only written if the transaction loaded it
          // ($i / $o). One that is not in the snapshot has had its ids
          // rewritten to point somewhere the permission checks never looked.
          if (loaded && !before) {
            return this.refuse(
              1238,
              new Error(`Stream ${id} was not loaded by this transaction`)
            );
          }
          const changed = before ? ReadLock.changed(before, meta) : [];
          if (changed.length) {
            return this.refuse(
              1238,
              new Error(`Stream ${id} lock cannot be changed (${changed.join(", ")})`)
            );
          }
        }
      }
    }

    // Who owns a stream (an identity's namespace; a contract stream's
    // namespace, owner, code and locks) is only changed by the default
    // namespace. Checked against the state the stream was loaded with, found
    // by the id the state is written under (as written, then without its
    // prefix), or by the meta's id when the state has none. The state and
    // meta must name the same stream. This runs at every build level.
    if (this.entry.$tx?.$namespace !== "default") {
      const owners = this.virtualMachine.getLoadedOwners?.(this.entry.$umid);
      if (owners) {
        for (const stream of this.streams) {
          const id = stream.state?._id;
          const metaId = String(stream.meta?._id ?? "").replace(/:stream$/, "");
          const stateId = id === undefined || id === null ? "" : String(id);
          if (
            stateId &&
            metaId &&
            // Computed afresh: the cache maps an id to its prefixed form too
            this.shared.filterPrefix(stateId, true) !== this.shared.filterPrefix(metaId, true)
          ) {
            return this.refuse(
              1239,
              new Error("A stream's state and meta must name the same stream")
            );
          }
          const before = stateId
            ? owners(stateId) ?? owners(this.shared.filterPrefix(stateId, true)) ?? (metaId ? owners(metaId) : undefined)
            : metaId
              ? owners(metaId)
              : undefined;
          // A stream that existed before this transaction is compared with
          // its snapshot, and has to have one. Existing means a snapshot was
          // found, or the state or meta carries a revision: storage writes a
          // document without a revision only where none exists yet. Every
          // stream a contract creates is exported with its meta, so a state
          // exported without one has to be a stream the transaction loaded.
          const existed =
            !!before ||
            !!stream.meta?._rev ||
            !!(stream.state as any)?._rev ||
            (stream.state !== undefined && !stream.meta);
          if (existed && !before) {
            return this.refuse(
              1239,
              new Error(`Stream ${metaId || stateId || "(no id)"} existed before this transaction and was not loaded by it`)
            );
          }
          // A stream that was not loaded (one created by this transaction)
          // may not carry an owner field
          const changed = before
            ? ReadLock.ownerChanged(before, stream.state)
            : ReadLock.NEW_OWNER_FIELDS.filter(
                (field) => (stream.state as any)?.[field] !== undefined
              );
          if (changed.length) {
            return this.refuse(
              1239,
              new Error(`Stream ${id ?? "(new)"} owner fields can only be changed by the default namespace (${changed.join(", ")})`)
            );
          }
        }
      }
    }

    // A contract's data document is its own: from the build it must name
    // this contract (an id that is not a string is refused too), and
    // buildReferenceStreams writes it under `<contract id>:data` whichever
    // way it was named
    if (this.contractDataChecked()) {
      for (const stream of this.streams) {
        if (!this.isContractData(stream)) continue;
        if (this.dataByLabel) {
          return this.refuse(
            1242,
            new Error(StreamUpdater.LABEL_CONTRACT_DATA)
          );
        }
        const id = (stream as unknown as ActiveDefinitions.IContractData)._id;
        let written: string | undefined;
        if (typeof id === "string") {
          const [contract, suffix] = id.split(":");
          written = contract.length < 64 ? `${this.contractId}:${suffix}` : id;
        }
        // setContractData names it by the first 64 characters of $contract,
        // which for a longer label is the label cut short: still this contract's
        const $contract = this.entry.$tx?.$contract;
        const named = typeof $contract === "string" ? `${$contract.substring(0, 64)}:data` : undefined;
        if (written !== `${this.contractId}:data` && id !== named) {
          return this.refuse(
            1240,
            new Error("A contract can only write its own data document")
          );
        }
        // Only a transaction that declared the write took the data
        // document's lock; an undeclared write would race another writer
        const declared = StreamUpdater.submittedTransactionRules()
          ? this.dataDeclared
          : ActiveDefinitions.declaresContractData(this.entry.$tx);
        if (!declared) {
          return this.refuse(
            1241,
            new Error("Contract data written by a transaction that did not declare it ($tx.$data)")
          );
        }
      }
    }

    this.buildReferenceStreams();

    // Any inputs left (Means not modified, Unmodified outputs can be ignored)
    // Now we need to append transaction to the inputs of the transaction
    //if (this.inputs && this.inputs.length) this.handleInputs();

    // Create umid document containing the transaction details. Includes
    // every event this transaction's contract raised (sibling to umid/
    // streams, not nested inside compactTxEntry() - matches the shape
    // Endpoints.umid() serves back as-is via db.get(umid + ":umid"), which
    // is what restore/interagent.ts's insertUmid() and quick-restore.ts
    // read to replay them on a node that's restoring this transaction
    // having missed it the first time).
    this.docs.push({
      _id: this.entry.$umid + ":umid",
      umid: this.compactTxEntry(),
      streams: this.refStreams,
      events: this.virtualMachine.getEvents(this.entry.$umid),
    });

    // Was previously fire-and-forget (unawaited). Since detectCollisions()
    // is what actually decides commit/reject and calls append() (the real
    // stream write), not awaiting it let updateStreams() resolve before
    // that decision existed yet - the caller (Process.commit()) would move
    // on believing the streams step was done while it was still in flight.
    await this.detectCollisions();
  }

  /**
   * Creates a smaller trasnaction entry for ledger walking. This will also
   * keep the value deterministic (not including nodes)
   *
   * (Events are attached as a sibling field in processStreams()'s
   * docs.push(), not here - see getEvents() above.)
   *
   * @private
   * @returns
   * */
  private compactTxEntry() {
    return {
      $umid: this.entry.$umid,
      $tx: this.entry.$tx,
      $sigs: this.entry.$sigs,
      $revs: this.entry.$revs,
      $selfsign: this.entry.$selfsign ? this.entry.$selfsign : false,
      $datetime: this.entry.$datetime,
      //$nodes: this.entry.$nodes, // This is to different! Umid recovery not working
      $origin: this.entry.$origin,
      $remoteAddr: this.entry.$remoteAddr,
      // The hybrid that relayed it, verified by the entry node. Left out
      // entirely when absent, so every other umid doc stays byte-identical
      // to what earlier releases wrote (and so does all of it below 40300).
      ...(this.entry.$relay &&
      ActiveOptions.get<number>("build", 0) >= Attestation.BUILD
        ? { $relay: this.entry.$relay }
        : {}),
      // The chain the entry node gave it, kept so a hybrid, a restore or a
      // replay that re-runs the transaction from this document stamps the
      // same value. Absent below the stamping build, so those umid docs stay
      // as they were.
      ...(this.entry.$chain !== undefined &&
      ActiveOptions.get<number>("build", 0) >= ActiveChain.STAMP_BUILD
        ? { $chain: this.entry.$chain }
        : {}),
      // What the id was worked out from when it is not the transaction's
      // first one, so it can still be checked against this document
      ...(this.entry.$attempt !== undefined &&
      ActiveOptions.get<number>("build", 0) >= ActiveCrypto.TransactionId.DERIVED_BUILD
        ? { $replaces: this.entry.$replaces, $attempt: this.entry.$attempt }
        : {}),
    };
  }

  /**
   * Handle data that is to be stored specifically against a contract
   *
   * @private
   */
  private handleContractDataStream(
    contractData: ActiveDefinitions.IContractData
  ) {
    if (this.contractDataChecked()) {
      // Checked before this runs: always the contract's own
      contractData._id = `${this.contractId}:data`;
    } else {
      // Replace contract label with ID if required
      const [contract, suffix] = contractData._id.split(":");
      if (contract.length < 64) {
        contractData._id = `${this.contractId}:${suffix}`;
      }
    }

    this.docs.push(contractData);
  }

  /**
   * Compile streams for umid & return reference
   *
   * @private
   */
  private buildReferenceStreams() {
    // Loop Streams
    let i = this.streams.length;
    while (i--) {
      if (this.isContractData(this.streams[i])) {
        this.handleContractDataStream(
          this.streams[i] as unknown as ActiveDefinitions.IContractData
        );
        continue;
      }

      // New or Updating? New streams will have a volatile set as {}
      if (this.streams[i].meta && !this.streams[i].meta._rev) {
        // Make sure we have an id
        if (!this.streams[i].meta._id) {
          // New (Need to set ids)
          this.streams[i].state._id = this.entry.$umid + i;
          this.streams[i].meta._id = this.streams[i].state._id + ":stream";
          this.streams[i].volatile!._id =
            this.streams[i].state._id + ":volatile";
        }

        // Need to add transaction to all meta documents Lets keep the root transaction still
        this.streams[i].meta.txs = [this.entry.$umid];

        // Need to remove rev
        delete this.streams[i].state._rev;
        delete this.streams[i].meta._rev;
        delete this.streams[i].volatile!._rev;

        // New Streams need to check if collision will happen.
        //
        // Asks the meta whether its id was seeded rather than inferring it
        // from `meta.umid !== entry.$umid`. That comparison only worked
        // because a seeded stream stored its SEED in umid; once umid became
        // the transaction (which is what SPI, events and history repair
        // follow) the condition could never be true and this check went
        // silently dead - caught by the deterministic-real-collision live
        // test, which is the whole reason it exists.
        if (this.streams[i].meta.deterministic) {
          this.collisions.push(this.streams[i].meta._id as string);
        }

        // Add to new stream reference
        this.refStreams.new.push({
          id: this.shared.assumedVirtualPrefix + this.streams[i].state._id,
          name: this.streams[i].meta.name,
        });
      } else {
        // Add to updated stream reference
        //
        // `prev` is the umid this transaction replaces on this stream,
        // captured here because meta.umid is overwritten further down. One
        // field per stream this transaction touched - bounded by $i u $o,
        // never by how long the stream has existed.
        //
        // That bound is the point. meta.txs tried to keep the history as a
        // list and grew without limit on any stream updated often, costing
        // space, memory and speed at once. A backward pointer costs the
        // same on a stream updated once as on one updated a million times,
        // and chaining them gives the same walk a list would have: one hop
        // per fetch, and only the hops actually needed.
        //
        // A node that missed transactions can walk from the network's
        // current umid back through prev until it reaches one it already
        // holds. Creations carry no prev, so a walk terminates naturally at
        // the start of the stream rather than needing a sentinel.
        this.refStreams.updated.push({
          id: this.shared.filterPrefix(this.streams[i].state._id as string),
          prev: this.streams[i].meta?.umid,
        });

        // meta.umid was previously left untouched on every update after
        // creation - permanently pointing at whichever transaction first
        // created this stream, no matter how many times it's been updated
        // since (live-confirmed: a stream updated a dozen+ times still had
        // meta._rev "1-..." and meta.umid equal to its creating
        // transaction). umid's original purpose - a durable record of the
        // creating transaction - now lives in meta.origin instead (set
        // once, at creation, in Activity's own constructor - never touched
        // here or anywhere else), which is why overwriting umid on every
        // update below is safe: nothing still depends on umid meaning
        // "creation transaction" once origin exists. The one other reader
        // of meta.umid in this codebase, the collision check a few lines
        // up (`this.streams[i].meta.umid !== this.entry.$umid`), only ever
        // runs in the mutually-exclusive *new*-stream branch above, before
        // this class has ever had a chance to overwrite anything - so it's
        // unaffected either way, but origin is the more honest field name
        // for what it actually checks. Not touching meta.txs - nothing in
        // this codebase reads it, so leaving it as a creation-time record
        // avoids unbounded growth on a stream updated many times, for no
        // current benefit.
        if (this.streams[i].meta) {
          this.streams[i].meta.umid = this.entry.$umid;
        }
      }

      // Data State (Developers Control)
      if (this.streams[i].state._id) this.docs.push(this.streams[i].state);

      // Meta (Stream Data) for internal usage
      if (this.streams[i].meta?._id) {
        // Stamp the chain the entry node gave this transaction. Never over a
        // chain already there (a stream from another chain keeps its own).
        // From the build level that every node starts at together, since the
        // stamp changes the meta revision and the hash a commit attests.
        if (
          this.entry.$chain !== undefined &&
          this.streams[i].meta.chain === undefined &&
          ActiveOptions.get<number>("build", 0) >= ActiveChain.STAMP_BUILD
        ) {
          this.streams[i].meta.chain = this.entry.$chain;
        }
        this.docs.push(this.streams[i].meta);
      }

      // Volatile data which cannot really be trusted
      if (this.streams[i].volatile?._id)
        this.docs.push(this.streams[i].volatile);
    }
  }

  /**
   * Pause before each retry of a failed stream save. One entry per retry,
   * so the save is attempted length + 1 times.
   *
   * This node has already seen consensus when it saves, so the rest of the
   * network is committing. Failing here leaves it behind them, and when two
   * of four nodes fail together the network splits 2-2, which SPI cannot
   * resolve because neither side is a majority. The stream locks are held
   * throughout, so the pauses are kept short.
   */
  public static SAVE_RETRY_DELAYS_MS = [100, 400, 1000];

  /**
   * Seconds one save attempt may take before it counts as failed. Without
   * it a store that never answers holds the stream locks for undici's 300
   * second default, once per attempt.
   */
  public static SAVE_TIMEOUT_S = 30;

  /**
   * Saves the documents, retrying the whole batch until the store confirms.
   *
   * Only { ok: true } is a save. The store answers { ok: false } when its
   * batch write fails, a transport fault arrives as null, and an exception
   * inside the store arrives as { status: 500, ok: false, error: <why> } (it
   * used to arrive as {}, which said nothing), and ActiveRequest does not
   * look at the 500 status. That last one used to pass as a commit with
   * nothing written.
   *
   * Resending is safe because the batch is one atomic write, and a document
   * the store already holds with identical content is accepted as written
   * rather than refused for its old revision (see LevelMe.prepareForWrite).
   * So a batch that landed but whose answer was lost confirms on the resend.
   *
   * @private
   * @returns {Promise<void>} Rejects once every attempt has failed
   */
  private async saveDocs(): Promise<{ [id: string]: string } | undefined> {
    const delays = StreamUpdater.SAVE_RETRY_DELAYS_MS;

    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      try {
        failure = await this.db.bulkDocs(
          this.docs,
          undefined,
          StreamUpdater.SAVE_TIMEOUT_S
        );
        if ((failure as any)?.ok === true) {
          // The revisions the store assigned
          return (failure as any).revs;
        }
      } catch (error) {
        failure = error;
      }

      ActiveLogger.error(
        { umid: this.entry.$umid, attempt: attempt + 1, failure },
        "Datastore Failure"
      );
      if (attempt >= delays.length) {
        throw new Error("Bulk Doc Insert Failed");
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }

  /**
   * The event row, only ever after a successful bulk write, off the response
   * path. A failure here cannot undo a write that landed, so it is retried
   * and then logged loudly rather than failing the transaction.
   */
  private recordAfterCommit(facts?: ActiveDefinitions.IAttestFacts): void {
    const umid = this.entry.$umid;
    const id = `umid:${new Date(this.entry.$datetime).getTime()},${umid}`;
    StreamUpdater.untilPosted(this.postEventRow({ _id: id, ...(facts ?? {}) })).catch((error: unknown) => {
      ActiveLogger.error({ umid, error }, "Event record failed after commit (streams are written)");
    });
  }

  /**
   * Posts the event row, retrying as saveDocs does and for the same reason:
   * only { ok: true } is a write, a dropped connection arrives as null and a
   * store error as its body. The row keeps its id and content, so one that
   * landed but whose answer was lost is confirmed by the resend, not doubled.
   * Each attempt has SAVE_TIMEOUT_S, so a store that never answers does not
   * hold the row for undici's 300 seconds.
   *
   * @returns {Promise<void>} Rejects with the last failure once every attempt has failed
   */
  private async postEventRow(row: { _id: string }): Promise<void> {
    const delays = StreamUpdater.SAVE_RETRY_DELAYS_MS;

    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      try {
        failure = await this.dbev.post({ ...row }, StreamUpdater.SAVE_TIMEOUT_S);
        if ((failure as any)?.ok === true) return;
      } catch (error) {
        failure = error;
      }
      if (attempt >= delays.length) throw failure;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }

  /** Event rows being posted and not yet confirmed by storage. */
  private static pendingEventPosts = new Set<Promise<unknown>>();

  /** Has flushEventPosts wait for this event row, and hands the promise back */
  public static untilPosted<T>(posting: Promise<T>): Promise<T> {
    const done = () => void StreamUpdater.pendingEventPosts.delete(settled);
    const settled: Promise<unknown> = posting.then(done, done);
    StreamUpdater.pendingEventPosts.add(settled);
    return posting;
  }

  /**
   * Waits (up to `timeoutMs`) for the event rows still being posted. A worker
   * that is about to exit calls this first: an answered transaction must not
   * lose its event row because the node was stopped a moment after answering.
   *
   * When the node is gone the storage process serves for PARENT_GONE_MS more
   * (activestorage, selfhost.ts), which has to stay longer than this default.
   */
  public static async flushEventPosts(timeoutMs = 3000): Promise<void> {
    if (!StreamUpdater.pendingEventPosts.size) return;
    await Promise.race([
      Promise.all([...StreamUpdater.pendingEventPosts]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  /**
   * A volatile document written without a revision (the contract did not load
   * it first, or there was none on this node) is reconciled with what this
   * node holds: merged into the stored one, which it would otherwise be
   * refused against, or created when there is none. A stream made in this
   * transaction has nothing to reconcile with. Volatile data is this node's
   * own and never attested, so this changes nothing the network agrees on.
   */
  private async reconcileVolatile(): Promise<void> {
    const created = new Set(
      (this.refStreams?.new || []).map((stream) => this.shared.filterPrefix(String(stream.id)))
    );
    // The volatile of a stream this transaction is writing, and no other. The
    // contract holds the volatile object and can set its id, so the id it
    // carries is not what says whose volatile this is: only the streams that
    // passed the checks above (state and meta naming the same stream) own one.
    const owned = new Set<string>();
    const loaded = ReadLock.enabled() ? this.virtualMachine?.getLoadedLocks?.(this.entry.$umid) : undefined;
    for (const stream of this.streams || []) {
      const state = stream.state?._id;
      if (state === undefined) continue;
      const id = this.shared.filterPrefix(String(state));
      // A change that only touches volatile data is exported without its meta;
      // when there is one, it must name the same stream
      if (stream.meta?._id) {
        const meta = String(stream.meta._id).replace(/:stream$/, "");
        if (this.shared.filterPrefix(meta) !== id) continue;
      }
      // And the stream is one this transaction loaded or made
      if (loaded && loaded(String(state)) === undefined && !created.has(id)) continue;
      owned.add(id);
    }
    for (let i = (this.docs || []).length; i--; ) {
      const doc = this.docs[i];
      const id = String(doc?._id ?? "");
      if (!id.endsWith(":volatile")) continue;
      if (!owned.has(this.shared.filterPrefix(id.slice(0, -":volatile".length)))) {
        // Not the volatile of any stream in this transaction: never written
        this.docs.splice(i, 1);
        continue;
      }
      if (doc._rev) continue;
      if (created.has(this.shared.filterPrefix(id.slice(0, -":volatile".length)))) continue;
      let stored: any;
      try {
        stored = await this.db.get(id);
      } catch {
        // Not readable: write it as it is
        continue;
      }
      if (stored && stored._id && stored._rev) {
        const { _id, _rev, ...rest } = stored;
        const { _id: ignoredId, _rev: ignoredRev, ...incoming } = doc;
        this.docs[i] = { ...rest, ...incoming, _id, _rev };
      }
    }
  }

  private async append() {
    try {
      ActiveTiming.mark(this.entry.$umid, "db.writeBegin");
      this.writing?.();
      await this.reconcileVolatile();
      const revs = await this.saveDocs();
      ActiveTiming.mark(this.entry.$umid, "db.writeEnd");

      // The streams are written, which is what the answer depends on. The
      // event row follows on its own, so the response does not wait on
      // another round trip to storage. From build 40300 it also carries what
      // a commit attestation is signed from, taken now while the streams are as
      // this transaction left them (from the revisions the write answered with). The signature is made when a
      // hybrid asks for it, so a network without hybrids signs nothing.
      this.recordAfterCommit(
        await Attestation.facts(this.db, this.entry, this.docs, revs)
      );
    } catch (error) {
      ActiveLogger.error(error, "Datastore Failure");
      this.shared.raiseLedgerError(1510, new Error("Failed to save streams"));
      return; // Stop processing on DB failure
    }

    // Set datetime to reflect when data is set from memory to disk
    this.nodeResponse.datetime = new Date();

    // Were we first?
    if (!this.entry.$territoriality) {
      this.entry.$territoriality = this.reference;
    }

    // If Origin Explain streams in output
    if (this.reference === this.entry.$origin) {
      this.entry.$streams = this.refStreams;
    }

    // Update response object to send to client if entry node failed
    this.nodeResponse.streams = this.refStreams;

    // Return Data for this nodes contract run
    this.nodeResponse.return = this.virtualMachine.getReturnContractData(
      this.entry.$umid
    );

    if (this.virtualMachine.getNewContractData(this.entry.$umid)) {
      this.emitter.emit("contractData", {
        contract: this.contractId,
        data: null, // Set to null and it will refresh next call
      });
    }

    try {
      // Handle post processing if it exists
      this.nodeResponse.post = await this.virtualMachine.postProcess(
        this.entry.$territoriality === this.reference,
        this.entry.$territoriality,
        this.entry.$umid
      );
      if (this.virtualMachine.takeReloadRequest(this.entry.$umid)) {
        this.emitter.emit("reload");
      }

      // Update in communication (Recommended pre commit only but can be edge use cases)
      this.nodeResponse.incomms = this.virtualMachine.getInternodeCommsFromVM(
        this.entry.$umid
      );

      // Clearing All node comms?
      this.entry = this.shared.clearAllComms(
        this.virtualMachine,
        this.nodeResponse.incomms
      );
    } catch (error) {
      // Post-processing error is not critical to the commit itself, but should be logged.
      ActiveLogger.error(error, "Post-processing failed");
    }

    // Broadcast commit & returns
    if (!this.nodeResponse.leader) {
      this.emitter.emit("broadcast");
    }

    // Remember to let other nodes know
    this.earlyCommit?.();

    // Respond with the possible early committed
    this.emitter.emit("commited");
  }

  private async detectCollisions() {
    if (this.collisions.length) {
      ActiveLogger.info("Deterministic streams to be checked");

      // Store the promises to wait on.
      const existenceChecks: Promise<Boolean>[] = [];

      let i = this.collisions.length;
      while (i--) {
        const streamId: string = this.collisions[i];

        // Query datastore for streams. ActiveRequest.send() (the transport
        // underneath ActiveDSConnect.get()) never rejects on a non-2xx
        // status - it resolves { data: <body> } for a 404 the same as a
        // 200, by design (see its own "deposit wants to treat 404 as 200"
        // comment). get().then(() => true).catch(() => false) therefore
        // always resolved true here, even for a genuinely missing stream -
        // exists() is the version of this check that's actually correct,
        // since it inspects the resolved body for a real _id instead of
        // relying on rejection to mean "not found".
        existenceChecks.push(this.db.exists(streamId));
      }

      // Wait for all the checks
      try {
        const existingStreams = await Promise.all(existenceChecks);

        if (existingStreams.some(exists => exists)) {
          // Problem streams exist
          ActiveLogger.debug(this.collisions, "Deterministic Stream Name Exists");

          // Update commit
          this.nodeResponse.commit = false;
          this.refuse(
            1530,
            new Error("Deterministic Stream Name Exists"),
            false,
            0,
            true
          );
        } else {
          // No collisions found
          await this.append();
        }
      } catch (error) {
        // This block should ideally not be reached if errors are caught in the map
        // But as a fallback, assume no collision and proceed.
        await this.append();
      }
    } else {
      // Continue
      await this.append();
    }
  }
}