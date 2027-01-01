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

import { Attestation } from "./attest";
import { promises as fs, statSync } from "fs";
import * as path from "path";

/**
 * Whether a path exists. A synchronous stat, because these checks (a lock file,
 * the contract file) run for every transaction against a directory the
 * system already has in memory, where the call takes microseconds: the
 * asynchronous one costs a thread pool round trip and a promise for the same
 * answer. Any failure to look counts as "not there", as the asynchronous
 * checks did.
 */
const present = (file: string): boolean => {
  try {
    return statSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
};
import { EventEmitter } from "events";
import { VirtualMachine } from "./vm";
import { ActiveOptions, ActiveDSConnect } from "@activeledger/activeoptions";
import { ActiveLogger, ActiveTiming } from "@activeledger/activelogger";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { Stream } from "@activeledger/activecontracts";
import {
  IVMDataPayload,
  IVirtualMachine,
  IVMExecution,
} from "./interfaces/vm.interface";
import {
  ISecurityCache,
  IProcessOptions,
  IDryRunOptions,
  IExecutionResult,
} from "./interfaces/process.interface";
import { Shared } from "./shared";
import { ReadLock } from "./readlock";
import { RefusalReason, refusalReason } from "./refusal";
import { StreamUpdater } from "./streamUpdater";
import { PermissionsChecker } from "./permissionsChecker";
import { LedgerEntry } from "@activeledger/activedefinitions/lib/definitions";

// Increasing baseline timeout, Contracts should error or complete before timeouts are reached
const BROADCAST_TIMEOUT_EARLY = 60 * 1000;
const BROADCAST_TIMEOUT_VOTE = 60 * 1000;
const BROADCAST_TIMEOUT_COMMIT = 60 * 1000;
// Timers are in groups so they can be adjusted with general improvements. Such as queue weight by votes cast

/**
 * Class controls the processing of this nodes consensus
 *
 * @export
 * @class Process
 * @extends {EventEmitter}
 */
export class Process extends EventEmitter {
  // #region Class variables

  /**
   * Cache total nodes in network
   * TODO: When increasing nodes on attest we need to adjust this cache
   *
   * @private
   * @static
   */
  private static networkNodeLength = 0;

  /**
   * References of the nodes in the neighbourhood. When set, only their
   * entries in $nodes are merged and counted.
   *
   * @private
   * @static
   */
  private static members?: Set<string>;

  /**
   * Set the references of the nodes in the neighbourhood.
   *
   * @static
   * @param {string[]} references
   */
  public static setMembers(references: string[]): void {
    Process.members = new Set(references);
  }

  /**
   * Is this reference a node in the neighbourhood (or this node). With no
   * list set every reference counts, as before the list existed: a worker
   * gets the list at setup, and the host already removes entries from
   * references outside the neighbourhood before they reach a worker.
   */
  private isMember(reference: string): boolean {
    return !Process.members || reference === this.reference || Process.members.has(reference);
  }

  /** Only the entries of nodes in the neighbourhood */
  private memberNodes(nodes: any): any {
    if (!nodes || typeof nodes !== "object") return nodes;
    for (const ref of Object.keys(nodes)) {
      if (!this.isMember(ref)) delete nodes[ref];
    }
    return nodes;
  }

  /**
   * The $nodes after the right neighbour's reply on the ring. The votes this
   * node already holds, its own included, stay as they are; the reply only
   * adds the nodes this node has not heard from, further along the ring.
   * Those are taken as the neighbour reports them. Votes are only signed
   * (Attestation.signVote) while hybrids are on, so they cannot be checked
   * here: territorial mode trusts every node on the ring, and
   * security.territorial: false turns it off.
   */
  private ringNodes(nodes: any): any {
    const reply = this.memberNodes(nodes);
    if (!reply || typeof reply !== "object") return this.entry.$nodes;
    for (const ref of Object.keys(reply)) {
      const held = this.entry.$nodes[ref];
      if (!held) this.entry.$nodes[ref] = reply[ref];
    }
    return this.entry.$nodes;
  }

  /**
   * Holds the instance that controls general contracts
   *
   * @private
   * @type {VirtualMachine}
   */
  private static generalContractVM: VirtualMachine;

  /**
   * Holds the instance that controls the default contracts (anything in the default namespace)
   *
   * @private
   * @static
   * @type {VirtualMachine}
   */
  //private static defaultContractsVM: VirtualMachine;

  /**
   * Holds an object of individual VM controller instances for unsafe contracts
   * Unsafe contracts are separated by namespace, so these instances will still run multiple contracts
   *
   * @private
   * @static
   * @type {IVMContractHolder}
   */
  //private static singleContractVMHolder: IVMContractHolder = {};

  /**
   * Is this instance of Process dealing with a default contract
   *
   * @private
   * @type {boolean}
   */
  private isDefault: boolean = false;

  /**
   * A reference to a contract in singleContractVMHolder, via namespace
   *
   * @private
   * @type {string}
   */
  //private contractRef: string;

  /**
   * Holds string reference of inputs streams
   *
   * @private
   * @type {string[]}
   */
  private inputs: string[];

  /**
   * Holds string reference of output streams
   *
   * @private
   * @type {string[]}
   */
  private outputs: string[];

  /**
   * Flag for checking or setting revisions
   *
   * @private
   * @type {boolean}
   */
  //private checkRevs: boolean = true;

  /**
   * Contains reference to this nodes node response
   *
   * @private
   * @type {ActiveDefinitions.INodeResponse}
   */
  private nodeResponse: ActiveDefinitions.INodeResponse;

  /**
   * Default Contracts & Compiled Contracts are in differntlocations
   *
   * @private
   * @type {string}
   */
  private contractLocation: string;

  /**
   * The ID of the contract being called
   * Used for contract:data hanlding
   *
   * @private
   * @type {string}
   */
  private contractId: string;

  /**
   * The transaction arrived with $revs: another node has recorded them
   *
   * @private
   */
  private revsReceived = false;

  /**
   * Commiting State
   *
   * @private
   */
  private commiting = false;

  /**
   *  Voting State
   *
   * @private
   */
  private voting = true;

  /**
   * So we only restore once per tx
   * we use this as a flag for the storeError
   *
   * @private
   */
  private storeSingleError = false;

  /**
   * Holds the broadcast timeout object
   *
   * @private
   * @type {NodeJS.Timeout}
   */
  private broadcastTimeout: NodeJS.Timeout;

  /**
   * Leader mode, origin side: the transaction asked for it ($tx.$leader) and
   * has not been sent to the other nodes yet. They are told only once this
   * node has voted yes, so a no is a no in the client's response and nothing
   * was broadcast.
   */
  private broadcastHeld = false;

  /**
   * Set where this node refuses, having written nothing: the record to tell the
   * others with. Never earlier, as a failure from before can still be waiting
   * for the error database and end in emitFailed at any point
   */
  private refusable?: ActiveDefinitions.INodeResponse;

  /** Commit steps under way: a failure from before one lets another start beside it */
  private commitsRunning = 0;

  /** A commit step has begun to write the streams */
  private wrote = false;

  /** Why this node does not commit it: the first cause, which the error that ends the transaction can replace */
  public refusalReason?: RefusalReason;

  /** The nodes that have said they refused, see settledByRefusals */
  private refusals = new Set<string>();

  /**
   * Current Voting Round
   *
   * @private
   * @type {number}
   */
  private currentTrueVotes: number;

  /**
   * A cache of the secure namespaces
   *
   * @private
   * @type {string[]}
   */
  private securityCache: ISecurityCache | null;

  /**
   * Initialised shared class
   *
   * @private
   * @type {Shared}
   */
  private shared: Shared;

  /**
   * Permission checking class
   *
   * @private
   * @type {PermissionsChecker}
   */
  private permissionChecker: PermissionsChecker;

  /**
   * Holds the failed emit timer information
   *
   * @private
   * @type {NodeJS.Timeout}
   */
  private willEmit: NodeJS.Timeout;

  /**
   * The data that will be emitted as an error
   *
   * @private
   * @type {{ status: number; error: string }}
   */
  private willEmitData: { status: number; error: string | Error } | undefined;

  /** The failure has been given: once for a transaction, however many votes come after it */
  private failureGiven = false;

  /**
   * Hybrid mode: one local node that votes and commits on its own, with no
   * broadcast or knocks, and writes nothing (see dryRun)
   *
   * @private
   */
  private localOnly: boolean = false;

  /**
   * Did the signed transaction declare a contract data write ($tx.$data)?
   * Read once, before its contract is loaded, so it is what was signed. Used
   * from CONTRACT_REVISION_BUILD (StreamUpdater.submittedTransactionRules).
   *
   * @private
   */
  private dataDeclared: boolean;

  /**
   * The contract is called by its label, so it has no contract data
   * (StreamUpdater.calledByLabel). Known once the contract file is.
   *
   * @private
   */
  private dataByLabel = false;

  /**
   * Per-execution VM options. Undefined for a supernode.
   *
   * @private
   */
  private execution: IVMExecution | undefined;

  /**
   * Hybrid mode: what the transaction would have written, by database
   *
   * @private
   */
  private written: { db: any[]; dbe: any[]; dbev: any[] } | undefined;

  // #endregion

  /**
   * Creates an instance of Process.
   *
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @param {string} selfHost
   * @param {string} reference
   * @param {*} right
   * @param {ActiveDSConnect} db
   * @param {ActiveDSConnect} error
   * @param {ActiveDSConnect} events
   */
  constructor(
    private entry: ActiveDefinitions.LedgerEntry,
    private selfHost: string,
    private reference: string,
    private right: ActiveDefinitions.INeighbourBase,
    private db: ActiveDSConnect,
    private dbe: ActiveDSConnect,
    private dbev: ActiveDSConnect,
    options: IProcessOptions = {}
  ) {
    super();

    this.dataDeclared = ActiveDefinitions.declaresContractData(this.entry.$tx);

    if (options.mode === "hybrid") {
      // Reads go to the real stores; every write is kept here instead
      this.localOnly = true;
      this.written = { db: [], dbe: [], dbev: [] };
      this.db = Process.captureWrites(this.db, this.written.db);
      this.dbe = Process.captureWrites(this.dbe, this.written.dbe);
      this.dbev = Process.captureWrites(this.dbev, this.written.dbev);
      this.execution = {
        supernode: false,
        dryRun: true,
        db: this.db,
      };
    }

    this.shared = new Shared(this.storeSingleError, this.entry, this.dbe, this);

    // Reference node response
    this.nodeResponse = entry.$nodes[reference];

    Process.networkNodeLength = ActiveOptions.get<Array<any>>(
      "neighbourhood",
      []
    ).length;

    try {
      // Initialise the general contract VM. It keeps the connections it is made
      // with for the life of the process, so never from a caller that has none
      // (that would leave every later contract unable to write its events).
      if (!Process.generalContractVM && this.db && this.dbev) {
        Process.generalContractVM = new VirtualMachine(
          this.selfHost,
          this.db,
          this.dbev
        );

        Process.generalContractVM.initialiseVirtualMachine();
      }
    } catch (error) {
      throw new Error(error);
    }

    // Check if the security data has been cached
    //if (!this.securityCache) {
    this.securityCache = ActiveOptions.get<any>("security", null);
    //}

    // Initialise the permission checker
    this.permissionChecker = new PermissionsChecker(
      this.entry,
      this.db,
      //this.checkRevs,
      this.securityCache as ISecurityCache,
      this.shared
    );
  }

  /**
   * Destroy the process object from memory
   *
   */
  public destroy(umid: string): void {

    if (this.localOnly) {
      // Nothing waits on a dry run; phases still in flight after its
      // answer keep the entry and find the contract gone
      Process.generalContractVM.destroy(umid);
    } else if (this.entry.$broadcast) {
      // Make sure broadcast timeout is cleared
      clearTimeout(this.broadcastTimeout);

      Process.generalContractVM.destroy(umid);

      // Close VM and entry (cirular reference)
      // if (this.isDefault) {
      //   // DefaultVM created?
      //   if (Process.defaultContractsVM) Process.defaultContractsVM.destroy(umid);
      // } else {
      //   this.contractRef
      //     ? Process.singleContractVMHolder[this.contractRef].destroy(umid)
      //     : Process.generalContractVM.destroy(umid);
      // }

      // Quick solution to delete rules
      delete (this as any).entry;
    } else {
      // early commit calls this too soon so can't send on so simple timeout
      setTimeout(() => {
        Process.generalContractVM.destroy(umid);
        delete (this as any).entry;
      }, 60000);
    }
  }

  /**
   * A database whose reads go to db and whose writes are only recorded
   *
   * @private
   * @static
   */
  private static captureWrites(db: ActiveDSConnect, written: any[]): ActiveDSConnect {
    const record = (...docs: any[]) => {
      // Snapshot: the VM keeps mutating the objects it handed over
      for (const doc of docs) written.push(JSON.parse(JSON.stringify(doc)));
    };
    const writes: { [method: string]: Function } = {
      bulkDocs: (docs: any[]) => (record(...docs), Promise.resolve({ ok: true })),
      post: (doc: any) => (record(doc), Promise.resolve({ ok: true })),
      put: (doc: any) => (record(doc), Promise.resolve({ ok: true })),
      purge: () => Promise.resolve({ ok: true }),
      drop: () => Promise.resolve({ ok: true }),
      createIndex: () => Promise.resolve({ ok: true }),
    };
    return new Proxy(db || ({} as ActiveDSConnect), {
      get(target: any, prop: string | symbol) {
        if (typeof prop === "string" && writes[prop]) return writes[prop];
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /**
   * Hybrid mode: run verify, vote and commit on this node alone and report
   * what it would have voted and written. Nothing is written: no documents,
   * no events, no error records, and postProcess does not run.
   *
   * @param {string} [contractVersion]
   * @param {ActiveDefinitions.IContractData} [contractData]
   * @returns {Promise<IExecutionResult>}
   */
  public dryRun(
    contractVersion?: string,
    contractData?: ActiveDefinitions.IContractData | undefined | null
  ): Promise<IExecutionResult> {
    if (!this.localOnly) {
      return Promise.reject(new Error("dryRun needs a Process in hybrid mode"));
    }
    const umid = this.entry.$umid;

    return new Promise<IExecutionResult>((resolve) => {
      let done = false;
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        this.removeListener("commited", onCommited);
        this.removeListener("failed", onFailed);

        const vm = Process.generalContractVM;
        const report = vm.getExecutionReport(umid);
        const node = this.nodeResponse || ({} as ActiveDefinitions.INodeResponse);
        const reason = error || node.error;

        const documents: { [id: string]: any } = {};
        const volatile: { [id: string]: any } = {};
        let umidDoc: any;
        for (const doc of (this.written as any).db) {
          const id: string = doc?._id || "";
          if (id.endsWith(":umid")) umidDoc = doc;
          else if (id.endsWith(":volatile")) volatile[id] = doc;
          else if (id) documents[id] = doc;
        }

        const result: IExecutionResult = {
          umid,
          vote: !!node.vote,
          committed: !!node.commit && !reason,
          documents,
          volatile,
          umidDoc,
          return: node.return,
          events: vm.getEvents(umid),
          supernodeDependent: report.supernodeDependent,
          dependence: report.dependence,
          adopt: report.adopt,
        };
        if (reason) {
          result.error =
            (reason as Error).message || (reason as any).reason || String(reason);
        }

        this.destroy(umid);
        resolve(result);
      };
      const onCommited = () => finish();
      const onFailed = (data?: { error?: unknown }) =>
        finish(data?.error || "Failed");

      this.on("commited", onCommited);
      this.on("failed", onFailed);
      this.start(contractVersion, contractData).catch(finish);
    });
  }

  /**
   * Dry-run a transaction as a hybrid: build a hybrid mode Process for the
   * entry and run dryRun(). The entry is not modified. For a committed feed
   * item pass its `$revs`, so every stream must be at exactly the agreed
   * revision; the contract sees the entry's `$datetime` as its date.
   *
   * @static
   * @param {ActiveDefinitions.LedgerEntry} entry
   * @param {ActiveDSConnect} db
   * @param {IDryRunOptions} [options]
   * @returns {Promise<IExecutionResult>}
   */
  public static dryRunHybrid(
    entry: ActiveDefinitions.LedgerEntry,
    db: ActiveDSConnect,
    options: IDryRunOptions = {}
  ): Promise<IExecutionResult> {
    const reference = options.reference || "hybrid";
    const local: ActiveDefinitions.LedgerEntry = {
      ...entry,
      // The contract is handed these, and the caller still needs the entry as
      // it is: a feed item's :umid document is hashed and stored afterwards
      $tx: entry.$tx ? JSON.parse(JSON.stringify(entry.$tx)) : entry.$tx,
      $sigs: entry.$sigs ? JSON.parse(JSON.stringify(entry.$sigs)) : entry.$sigs,
      $revs: entry.$revs ? JSON.parse(JSON.stringify(entry.$revs)) : entry.$revs,
      $nodes: { [reference]: {} as ActiveDefinitions.INodeResponse },
      $broadcast: false,
      $instant: false,
    };
    delete (local as any).$territoriality;

    const process = new Process(
      local,
      options.selfHost || "hybrid",
      reference,
      // No neighbours: hybrid mode never knocks
      { reference: "", knock: () => Promise.reject(new Error("hybrid")) } as any,
      db,
      {} as ActiveDSConnect,
      {} as ActiveDSConnect,
      { mode: "hybrid" }
    );
    return process.dryRun(options.contractVersion);
  }

  /**
   * Semver sorting for latest file detection
   *
   * @private
   * @param {string} a
   * @param {string} b
   * @returns
   */
  private sortVersions(a: string, b: string) {
    const padSorting = (v: string) => {
      return v
        .split(".")
        .map((p: string) => {
          return "00000000".substring(0, 8 - p.length) + p;
        })
        .join(".");
    };

    return padSorting(a).localeCompare(padSorting(b));
  }

  /**
   * Cache for contract paths to avoid repeated filesystem lookups
   *
   * @private
   * @static
   * @type {{ [index: string]: string }}
   */
  private static contractPathCache: {
    [index: string]: string;
  } = {};

  /**
   * Build level from which a contract is only ever run for the namespace it
   * lives in. Before it, the path cache was keyed by `$contract` alone, so a
   * contract resolved once under one namespace ran for any `$namespace` that
   * named the same id (and only on a warm worker: a cold one looked in the
   * namespace directory and refused).
   */
  public static readonly NAMESPACE_BINDING_BUILD = 50600;

  /**
   * Build level from which each stream may be named only once in `$sigs`
   * (a prefixed and a bare spelling count as the same stream), and the
   * contract is only given a stream's signature when this node verified it.
   * A node on this build refuses transactions an older node accepts, so it
   * waits until every node's `build` is raised.
   */
  public static readonly SIGNATURE_KEYS_BUILD = 51201;

  /**
   * Build level from which nodes record the contract data revision by one
   * rule, whether a node held the document in its cache or read it from the
   * database (see agreedContractData), and a contract is kept to the
   * transaction as submitted (StreamUpdater.submittedTransactionRules). Between 51300 and 51400 on
   * purpose: 51400 and 51500 are kept for later levels, and each gate is a
   * `>=` check.
   */
  public static readonly CONTRACT_REVISION_BUILD = 51350;

  /**
   * Build level from which a contract's connections to other machines use TLS
   * (see VirtualMachine.contractTls), and a contract called by its label has
   * no contract data (StreamUpdater.calledByLabel). Below the levels kept for
   * later, 51400 and 51500, which include it.
   */
  public static readonly CONTRACT_ACCESS_BUILD = 51360;

  private signatureKeysChecked(): boolean {
    return (
      ActiveOptions.get<number>("build", 0) >= Process.SIGNATURE_KEYS_BUILD
    );
  }

  /**
   * The stream id a `$sigs` key or stream name refers to, the same way
   * filterPrefix reads it but without recording anything in its map.
   */
  private static bareStreamId(key: string): string {
    const [streamId, suffix] = key.split(":");
    const bare = streamId.length > 64 ? streamId.slice(-64) : streamId;
    return suffix ? bare + ":" + suffix : bare;
  }

  /**
   * Keys that are never taken from `$sigs`.
   */
  private static readonly PROTOTYPE_KEYS = new Set([
    "__proto__",
    "constructor",
    "prototype",
  ]);

  /**
   * Does `$sigs` hold a key that is never taken (see PROTOTYPE_KEYS)?
   */
  private prototypeSignatureKey(): boolean {
    return Object.keys(this.entry.$sigs || {}).some((key) =>
      Process.PROTOTYPE_KEYS.has(key)
    );
  }

  /**
   * Do two `$sigs` keys refer to the same stream id?
   */
  private repeatedSignatureKey(): boolean {
    const seen = new Set<string>();
    for (const key of Object.keys(this.entry.$sigs || {})) {
      const id = Process.bareStreamId(key);
      if (seen.has(id)) return true;
      seen.add(id);
    }
    return false;
  }

  /**
   * The signatures handed to the contract, keyed by bare stream id.
   *
   * From SIGNATURE_KEYS_BUILD a stream the permission check verified always
   * gets the entry that was verified, and a key naming an input or output
   * stream is only passed on when it is that verified entry (outputs are
   * only verified with security.signedOutputs). Other keys, such as
   * self-signed labels or the node signatures the setup contract checks
   * itself, are passed on as before.
   */
  private contractSignatures(): ActiveDefinitions.LedgerSignatures {
    // No prototype, so no key read from the transaction can change what
    // the map inherits
    const $sigs: ActiveDefinitions.LedgerSignatures = Object.create(null);
    $sigs.$sig = "";
    const verified = this.shared.verifiedSigs;
    const checked = this.signatureKeysChecked();
    const streams = new Set<string>(
      checked
        ? [
            // Self-signed inputs are labels, each verified against its $i key
            ...(this.entry.$selfsign ? [] : this.inputs || []),
            ...(this.outputs || []),
          ].map((s) =>
            Process.bareStreamId(s)
          )
        : []
    );

    if (this.entry.$sigs) {
      const sigKeys = Object.keys(this.entry.$sigs);
      for (let i = sigKeys.length; i--;) {
        if (Process.PROTOTYPE_KEYS.has(sigKeys[i])) {
          continue;
        }
        if (checked && streams.has(Process.bareStreamId(sigKeys[i]))) {
          continue;
        }
        $sigs[this.shared.filterPrefix(sigKeys[i])] =
          this.entry.$sigs[sigKeys[i]];
        // Not going to add unfiltered (even though it would ovewrite)
        // As from this point we shouldn't need any prefixes.
      }
      // Below SIGNATURE_KEYS_BUILD the map is built as older nodes build
      // it, so every node gives a contract the same $sigs
      if (checked) {
        for (const id of Object.keys(verified)) {
          $sigs[id] = this.entry.$sigs[verified[id]];
        }
      }
    }
    return $sigs;
  }

  /**
   * Is a resolved path below the root: relative to it, not empty, not
   * starting with "..", and not absolute (on any platform's separators).
   *
   * @param {string} root
   * @param {string} resolved
   */
  public static isInside(root: string, resolved: string): boolean {
    const relative = path.relative(root, resolved);
    return (
      relative !== "" &&
      relative.split(/[\\/]/)[0] !== ".." &&
      !path.isAbsolute(relative)
    );
  }

  /**
   * The contract path cache key for a transaction.
   *
   * @param {string} namespace
   * @param {string} contract The transaction's `$contract`
   */
  public static contractCacheKey(namespace: string, contract: string): string {
    return ActiveOptions.get<number>("build", 0) >=
      Process.NAMESPACE_BINDING_BUILD
      ? `${namespace}\u0000${contract}`
      : contract;
  }

  /** Labels warned about, each with what it ran */
  private static readonly labelsReported = new Set<string>();
  private static readonly LABELS_REPORTED_MAX = 1000;

  /**
   * Labels, made by the default contract's `link`, are deprecated. Each one
   * linked or used is logged once by each worker, and again when it is moved
   * to another contract. Nothing else changes.
   *
   * @param {string} file The contract file the label resolves to
   */
  private static async warnLabel(namespace: string, label: string, file: string): Promise<void> {
    let id = path.basename(file, ".js");
    const [contract, version] = id.split("@");
    if (version) {
      // The label is for this version only, unless <id>.js is itself a link to it
      const latest = await fs.realpath(path.join(path.dirname(file), `${contract}.js`)).catch(() => "");
      id = latest === file ? contract : `${contract}@=${version}`;
    }
    const name = `${namespace}/${label}`;
    const key = `${name} ${id}`;
    const seen = Process.labelsReported;
    // Bounded: a namespace's owner chooses its labels
    if (seen.has(key) || seen.size > Process.LABELS_REPORTED_MAX) return;
    seen.add(key);
    ActiveLogger.warn(
      seen.size > Process.LABELS_REPORTED_MAX
        ? `${Process.LABELS_REPORTED_MAX} contract labels logged as deprecated: this process logs no more of them`
        : `Contract label ${name}: labels are deprecated; call the contract by its id (${id})`
    );
  }

  /**
   * Clears the contract path cache
   */
  public static clearContractPathCache(contractId?: string) {
    if (contractId) {
      for (const key of Object.keys(Process.contractPathCache)) {
        if (key === contractId || key.endsWith(`\u0000${contractId}`) || Process.contractPathCache[key].includes(contractId)) {
          delete Process.contractPathCache[key];
        }
      }
    } else {
      Process.contractPathCache = {};
    }
  }

  /**
   * Starts the consensus and commit phase processing
   *
   */
  public async start(
    contractVersion?: string,
    contractData?: ActiveDefinitions.IContractData | undefined | null
  ) {
    ActiveTiming.mark(this.entry.$umid, "proto.start");
    ActiveLogger.debug(`New TX : ${this.entry.$umid}`);

    // Reject path traversal in the transaction's $contract / $namespace before
    // either is used to build a filesystem path (see setupDefaultLocation and
    // setupLocation below). Legitimate values are identifiers, labels or an
    // id@version - never a path - so a separator, "..", or NUL is always an
    // attempt to escape the contract directories (e.g. running an uploaded
    // contract through the privileged default path). A single "." is allowed
    // because version strings contain them; ".." never legitimately appears.
    //
    // Each is a string when given, and never "", "." or starting with ".".
    const rejectTraversal = (value: unknown, field: string): void => {
      if (value === undefined) return;
      if (!ActiveDefinitions.LedgerTypeChecks.isContractSegment(value)) {
        throw new Error(`Invalid ${field}`);
      }
    };
    rejectTraversal(this.entry.$tx.$contract, "$contract");
    rejectTraversal(this.entry.$tx.$namespace, "$namespace");

    // Compiled Contracts sit in another location
    const setupDefaultLocation = async () => {
      // Set isDefault flag to true
      this.isDefault = true;

      // Allow for individual default contrack locking, and resolve the
      // location (wrapped in realpath to resolve symbolic links, which
      // prevents issues with cached contracts) in the same round: the lock
      // still wins if both would fail.
      const [locked, resolved] = await Promise.all([
        present(`${process.cwd()}/default_contracts/_LOCK.${this.entry.$tx.$contract}`),
        fs.realpath(`${process.cwd()}/default_contracts/${this.entry.$tx.$contract}.js`).then(
          (location) => ({ location }),
          (error) => ({ error })
        ),
      ]);
      if (locked) {
        throw new Error("Contract Global Lock");
      }
      if ("error" in resolved) {
        throw resolved.error;
      }
      this.contractLocation = resolved.location;
    };

    // Ledger Transpiled Contract Location
    const setupLocation = async () => {
      let contract = this.entry.$tx.$contract;
      this.contractId = contract.split("@")[0];
      // Cached per namespace, so a path found for one namespace is never
      // served for a transaction that names another
      const cacheKey = Process.contractCacheKey(
        this.entry.$tx.$namespace,
        this.entry.$tx.$contract
      );

      try {
        // This Cache won't always fetch latest version need to "defeat it"
        if (
          !Process.contractPathCache[cacheKey] ||
          (contractVersion && !Process.contractPathCache[cacheKey].endsWith(`${contractVersion}.js`))
        ) {
          let namespacePath = "";
          let contractsRoot = "";

          try { // Using sync for startup path check is acceptable
            [contractsRoot, namespacePath] = await Promise.all([
              fs.realpath(`${process.cwd()}/contracts`),
              fs.realpath(
                `${process.cwd()}/contracts/${this.entry.$tx.$namespace}/`
              ),
            ]);
          } catch (error) {
            // Say why. realpath fails for reasons that are not "the namespace
            // does not exist" - EIO and EMFILE among them - and discarding the
            // errno turned a storage or descriptor problem under load into a
            // message pointing at the transaction's namespace, which is the
            // one thing that was fine. Seen in profiling: bursts of concurrent
            // transactions failing as "Namespace not found" against a
            // namespace that plainly existed, with nothing recorded about the
            // actual cause.
            throw new Error(
              `Namespace not found - ${(error as NodeJS.ErrnoException)?.code ||
                (error as Error)?.message ||
                error}`
            );
          }


          if (contractVersion) {
            contract = contractVersion;
          } else {
            // Does the string contain @ then we leave it alone
            if (this.entry.$tx.$contract.indexOf("@=") !== -1) {
              // Has to be this version
              contract = this.entry.$tx.$contract.replace("@=", "@");
            } else {
              try {
                // Now we find the latest @ in the file system and include
                // need to remember to update it upon upgrades. This way we don't nned to manage cache
                // Or the VMs
                contract = (
                  (await fs
                    .readdir(namespacePath))
                    // The name followed by a version or the extension, so that
                    // "tok" never picks up "token@2.0.0.js" or a _LOCK file
                    .filter((fn) =>
                      this.entry.$tx.$contract.includes("@")
                        ? fn.startsWith(this.entry.$tx.$contract)
                        : fn === `${this.entry.$tx.$contract}.js` ||
                        fn.startsWith(`${this.entry.$tx.$contract}@`)
                    )
                    .sort(this.sortVersions)
                    .pop() || "notfound.404"
                ).replace(".js", "");
              } catch {
                throw new Error("Contract not found");
              }
            }
          }

          if (!(await fs.stat(`${namespacePath}/${contract}.js`).catch(() => false))) {
            throw new Error("Contract not found");
          }

          // No cached version send to cache
          if (!contractVersion) {
            this.emit("contractLatestVersion", {
              contract: this.entry.$tx.$contract,
              file: contract,
              refresh: false,
            });
          }

          // Wrapped in realpath to avoid issues with cached contracts
          // And to allow us to get the ID of the contract if a label (symlink) was
          // used in the transaction
          // This needs to be here rather than where trueConrtractPath is as
          // we need the contract ID at that point to look up the latest version
          const resolvedPath = await fs.realpath(
            `${namespacePath}/${contract}.js`
          );
          // The namespace and the contract file both resolve inside contracts/
          if (!Process.isInside(contractsRoot, namespacePath)) {
            throw new Error("Invalid $namespace");
          }
          if (!Process.isInside(contractsRoot, resolvedPath)) {
            throw new Error("Invalid $contract");
          }
          Process.contractPathCache[cacheKey] = resolvedPath;

          // A label is a link to <id>.js, so it resolves to another name. Only
          // looked at here: a path already cached costs nothing more
          if (path.basename(resolvedPath, ".js").split("@")[0] !== this.contractId) {
            // Not awaited: a log line never delays, changes or fails a
            // transaction, and the cache is read below before anything can change it
            Process.warnLabel(this.entry.$tx.$namespace, this.contractId, resolvedPath).catch(() => undefined);
          }
        }
        this.contractLocation = Process.contractPathCache[cacheKey];

        // Locks are checked on every resolution, never only on a cache miss:
        // a lock written after a version was cached (or after an update cleared
        // the cache and the old version was resolved again) has to stop it
        // being run. The file is the realpath, so a label resolves to the
        // contract id and version that is actually being run.
        const dir = this.contractLocation.slice(0, this.contractLocation.lastIndexOf("/"));
        const file = this.contractLocation.slice(this.contractLocation.lastIndexOf("/") + 1).replace(/\.js$/, "");
        const ids = [...new Set([this.contractId, file.split("@")[0]])];
        // One round of stats, not three in a row; the error order is unchanged
        // (a global lock beats a version lock).
        const globals = ids.map((id) => present(`${dir}/_LOCK.${id}`));
        const versionLocked = present(`${dir}/_LOCK.${file}`);
        if (globals.some(Boolean)) {
          throw new Error("Contract Global Lock");
        }
        if (versionLocked) {
          throw new Error(
            `Contract Version Lock ${file.substring(file.indexOf("@") + 1)}`
          );
        }
      } catch (e) {
        throw e;
      }
    };

    try {
      // Is this a default contract
      await (this.entry.$tx.$namespace === "default"
        ? setupDefaultLocation()
        : setupLocation());
      ActiveTiming.mark(this.entry.$umid, "proto.contractPath");
      this.dataByLabel = StreamUpdater.calledByLabel(this.entry.$tx, this.contractLocation);
    } catch (error) {
      this.refusalReason ??= "contract";
      // Simple Error Return (Can't use postVote yet due to VM)
      this.entry.$nodes[this.reference].error = `Init Contract Error - ${error.message || error
        }`;
      this.emit("commited", { instant: true }); // Should be emitFailed
      return;
    }

    // Setup the virtual machine for this process
    // const virtualMachine: IVirtualMachine = this.isDefault
    //   ? Process.defaultContractsVM
    //   : this.contractRef
    //     ? Process.singleContractVMHolder[this.contractRef]
    //     : Process.generalContractVM;

    // Without vm2 we can just use one then maybe remove it as well?
    const virtualMachine: IVirtualMachine = Process.generalContractVM;

    // Get contract file (Or From Database)
    if (present(this.contractLocation)) {
      ActiveTiming.mark(this.entry.$umid, "proto.contractStat");
      // Now we know we can execute the contract now or more costly cpu checks
      // Build Inputs Key Maps (Reference is Stream)
      this.inputs = Object.keys(this.entry.$tx.$i || {});

      // We must have inputs (New Inputs can create brand new unknown outputs)

      // Now allowing for read only transactions inputs can be empty
      if (this.inputs.length) {
        //this.shared.raiseLedgerError(1101, new Error("Inputs cannot be null"));

        // Which $i lookup are we using. Are they labelled or stream names
        this.labelOrKey();
      }

      // Build Outputs Key Maps (Reference is Stream)
      this.outputs = Object.keys(this.entry.$tx.$o || {});

      // Which $o lookup are we using. Are they labelled or stream names
      // Make sure we have outputs as they're optional
      if (this.outputs.length) {
        // Which $o lookup are we using. Are they labelled or stream names
        this.labelOrKey(true);
      }

      // As a contract's own reads (ReadLock.read). A self signed input is a name, not a stream
      if ([...(this.entry.$selfsign ? [] : this.inputs), ...this.outputs].some((id) => ReadLock.dataWithoutId(id))) {
        return this.shared.raiseLedgerError(1243, new Error(ReadLock.DATA_NEEDS_ID));
      }

      // Are we checking revisions or setting?
      if (!this.entry.$revs) {
        //this.checkRevs = false;
        this.entry.$revs = {
          $i: {},
          $o: {},
        };
      } else {
        this.revsReceived = true;
      }

      // Each stream may be named once in $sigs, in whatever spelling
      if (this.signatureKeysChecked() && this.repeatedSignatureKey()) {
        return this.postVote(virtualMachine, {
          code: 1220,
          reason: "Signatures Name The Same Stream More Than Once",
        });
      }

      // $sigs keys must not be __proto__, constructor or prototype
      if (this.signatureKeysChecked() && this.prototypeSignatureKey()) {
        return this.postVote(virtualMachine, {
          code: 1220,
          reason: "Signatures Use A Reserved Key",
        });
      }

      // Contract data is declared by the contract's id
      if (this.dataByLabel && this.dataDeclared) {
        return this.postVote(virtualMachine, {
          code: 1242,
          reason: StreamUpdater.LABEL_CONTRACT_DATA,
        });
      }

      // If Signatureless transaction (Such as a new account there cannot be a revision)
      if (!this.entry.$selfsign) {
        // Prefixes
        // [umid]           : Holds the data state (Prefix may be removed)
        // [umid]:stream    : Activeledger Meta Data
        // [umid]:volatile  : Data that can be lost
        // [umid]:data      : Data directly linked to a contract, umid should always be a contract ID


        try {
          // Fetch the streams for both sides in one request. These two
          // process() calls used to make an allDocs each - two sequential
          // round trips to the storage process for documents one query can
          // return, which the profiler put at ~9% of a single-node
          // transaction. (This is the "TODO these do 3 read requests to the
          // database, Lets combine" above.)
          ActiveTiming.mark(this.entry.$umid, "perm.prefetchBegin");
          await this.permissionChecker.prefetch([this.inputs, this.outputs]);
          ActiveTiming.mark(this.entry.$umid, "perm.prefetchEnd");

          // Check the input revisions
          const inputStreams: ActiveDefinitions.LedgerStream[] =
            await this.permissionChecker.process(this.inputs);
          ActiveTiming.mark(this.entry.$umid, "proto.inputsChecked");

          // Check the output revisions
          const outputStreams: ActiveDefinitions.LedgerStream[] =
            await this.permissionChecker.process(this.outputs, false);
          ActiveTiming.mark(this.entry.$umid, "proto.outputsChecked");
          const contractDate = await this.getContractDate(contractData);
          ActiveTiming.mark(this.entry.$umid, "proto.contractDate");
          this.process(
            inputStreams,
            outputStreams,
            contractDate
          );
        } catch (error) {
          // Replay from here?
          // Forward Error On
          // We may not have the output stream, So we need to pass over the knocks

          // If error is Position Incorrect and it is unanimous (and not a retry)
          // we can SPI here
          const reason = error.reason || error.message || error;
          if (
            this.entry.$unanimous &&
            !this.entry.$broadcast && // need to reply for non broadcast
            !this.entry.$spiRetry &&
            (reason.indexOf("Position Incorrect") !== -1 ||
              reason === "Stream(s) not found")
          ) {
            this.entry.$nodes[this.reference].error = reason;
            this.emitFailed(
              { status: error.code || 1200, error: reason, entry: this.entry },
              true
            );
          } else {
            this.postVote(virtualMachine, {
              code: error.code,
              reason,
            });
          }
        }
      } else {
        ActiveLogger.debug("Self signed Transaction");

        // If there are sigs we can enforce for the developer
        const inputs = Object.keys(this.entry.$tx.$i);

        if (inputs.length > 0) {
          // Loop Signatures and match against inputs
          let i = inputs.length;

          while (i--) {
            const signature = this.entry.$sigs[inputs[i]];
            const input = this.entry.$tx.$i[inputs[i]];

            // No matching signature found
            if (!signature) {
              return this.shared.raiseLedgerError(
                1260,
                new Error("Self signed signature not found")
              );
            }

            // A signature is a string
            if (typeof signature !== "string") {
              return this.shared.raiseLedgerError(
                1250,
                new Error("Self signed signature not matching")
              );
            }

            const validSignature = () =>
              this.shared.signatureCheck(
                input.publicKey,
                signature as string,
                input.type ? input.type : "rsa"
              );

            // Make sure we have an input (Can Skip otherwise maybe onboarded)
            if (input) {
              // Check the input has a public key
              if (input.publicKey) {
                if (!validSignature()) {
                  return this.shared.raiseLedgerError(
                    1250,
                    new Error("Self signed signature not matching")
                  );
                }
              } else {
                // We don't have the public key to check
                return this.shared.raiseLedgerError(
                  1255,
                  new Error(
                    "Self signed publicKey property not found in $i " +
                    inputs[i]
                  )
                );
              }
            }
          }
        } else {
          return this.shared.raiseLedgerError(
            1260,
            new Error("Self signed - Must have inputs")
          );
        }

        try {
          // No input streams, Maybe Output
          const outputStreams: ActiveDefinitions.LedgerStream[] =
            await this.permissionChecker.process(this.outputs, false);
          this.process(
            [],
            outputStreams,
            await this.getContractDate(contractData)
          );
        } catch (error) {
          // Forward Error On
          const reason = error.reason || error.message || error;
          // Maybe switch to code? (950 & 1200)
          if (
            this.entry.$unanimous &&
            !this.entry.$broadcast && // need to reply for non broadcast
            !this.entry.$spiRetry &&
            (reason === "Stream(s) not found" ||
              reason.indexOf("Position Incorrect") !== -1)
          ) {
            this.entry.$nodes[this.reference].error = reason;
            this.emitFailed(
              { status: error.code || 1200, error: reason, entry: this.entry },
              true
            );
          } else {
            this.postVote(virtualMachine, {
              code: error.code,
              reason,
            });
          }
        }
      }
    } else {
      // Contract not found
      this.postVote(virtualMachine, {
        code: 1401,
        reason: "Contract Not Found",
      });
    }
  }

  /**
   * Updates VM transaction entry from other node broadcasts
   *
   * @param {*} node
   * @returns {void}
   */
  /** Waits for event rows still being posted after answered commits (see StreamUpdater.flushEventPosts). */
  public static flushEventRecords(timeoutMs?: number): Promise<void> {
    return StreamUpdater.flushEventPosts(timeoutMs);
  }

  /** True once a peer has reported its streams, which settles a failure that was waiting on one. */
  private peerReportedStreams(): boolean {
    const nodes = this.entry.$nodes || {};
    return Object.keys(nodes).some((ref) => nodes[ref] && nodes[ref].streams);
  }

  public updatedFromBroadcast(node?: any): void {
    // Nothing to merge (and node[this.reference] below would throw)
    if (!node) return;

    // Heard while this node commits as well
    for (const ref of Object.keys(node)) {
      if (ref !== this.reference && node[ref]?.refused && this.isMember(ref)) this.refusals.add(ref);
    }

    if (this.isCommiting()) {
      return;
    }

    // Don't overwrite self
    if (node[this.reference]) {
      delete node[this.reference];
    }

    // Make sure we have a vote from somewhere coming in
    //if (Object.keys(node).length) {
    // TODO could probably work out this here instead of will emit
    // Update networks response into local object
    this.entry.$nodes = Object.assign(this.entry.$nodes, this.memberNodes(node));
    if (this.willEmit) {
      // need to make sure streams exists
      const nodes = Object.keys(this.entry.$nodes);
      // Do we have any votes left if not can fast forward
      if (this.settled() || (!(this.hasOutstandingVotes(/*nodes.length*/)) && !this.canCommit())) {
        this.emitFailed(this.willEmitData);
      } else {
        // Waiting on commit confirmation for streams
        for (let i = nodes.length; i--;) {
          if (this.entry.$nodes[nodes[i]].streams) {
            // We have 1 nodes $stream record can fast forward the error throwing
            this.emitFailed(this.willEmitData);
            break;
          }
        }
      }
    } else {
      // Make sure we haven't already reached consensus
      if (!this.isCommiting() && !this.voting) {
        // Reset Reference node response
        // Instead of setting remove it from incoming
        // this.nodeResponse = this.entry.$nodes[this.reference];
        // Try run commit!
        this.commit(Process.generalContractVM);
      }
    }
    //}
  }

  /**
   * Returns Commiting State (Broadcast)
   *
   * @returns {boolean}
   */
  public isCommiting(): boolean {
    return this.commiting;
  }

  /**
   * Fetches contract data and verifies like a stream
   *
   * @private
   * @param {(ActiveDefinitions.IContractData | undefined | null)} contractData
   * @returns {(Promise<ActiveDefinitions.IContractData | undefined | null>)}
   */
  private async getContractDate(
    contractData: ActiveDefinitions.IContractData | undefined | null
  ): Promise<ActiveDefinitions.IContractData | undefined | null> {
    // Called by label: no document is read, and none is recorded in $revs
    if (this.dataByLabel) return undefined;
    if (ActiveOptions.get<number>("build", 0) >= Process.CONTRACT_REVISION_BUILD) {
      return this.agreedContractData(contractData);
    }
    // Default Contracts don't use context and are not available from the database
    if (!contractData && !this.isDefault) {
      // First we check it exists, If it doesn't we set a cache value to know it is empty
      if (await this.db.exists(`${this.contractId}:data`)) {
        // Contract data exists deal with it
        try {
          const contractDataStreams = await this.permissionChecker.process(
            [`${this.contractId}:data`],
            false,
            5 // Over 2 don't retry fetching (although may need to retry?)
          );

          if (contractDataStreams.length > 0) {
            contractData = contractDataStreams[0]
              .state as unknown as ActiveDefinitions.IContractData;
          }

          // Now run as a cache (with TTL? and reset then don't need to query everytime)
        } catch (e) {
          // This catch block is used for when a contract doesn't have a data file yet
          // Need to make sure we still restore correctly if it is just a single node missing
          // the data file for that contract.
          if (e.code === 1200) {
            // 1200 means the _rev map didn't match so position error (defaults as output)
            // However lets clear the data
            this.emit("contractData", {
              //contract: this.entry.$tx.$contract,
              contract: this.contractId, // Can't do this yet cache doesn't go by root id includes @=
              data: {},
            });
            // SPI will not resolve this, So need to test and fix!
            throw e;
          }
        }
      } else {
        // Contract data doesn't exist
        contractData = { _id: "", data: {} };
      }
      this.emit("contractData", {
        //contract: this.entry.$tx.$contract,
        contract: this.contractId, // Can't do this yet cache doesn't go by root id includes @=
        data: contractData,
      });
    } else {
      // Problem with cached contractData not checking 1200 rev need to do that!
      // use processStreams in pertmissions checker?
      if (contractData && this.contractId) {
        const rev = `0-context:${contractData._rev}`;
        // No rev just add it
        if (this.entry.$revs.$o[`${this.contractId}:data`]) {
          // Check
          if (this.entry.$revs.$o[`${this.contractId}:data`] !== rev) {
            this.emit("contractData", {
              //contract: this.entry.$tx.$contract,
              contract: this.contractId, // Can't do this yet cache doesn't go by root id includes @=
              data: {},
            });
            throw {
              code: 1200,
              reason: "Output Stream Position Incorrect",
            };
          }
        } else {
          // Set
          this.entry.$revs.$o[`${this.contractId}:data`] = rev;
        }
      }
    }
    return contractData;
  }

  /**
   * getContractDate from CONTRACT_REVISION_BUILD: one rule for the cached copy
   * and the database. A document that exists is recorded at its revision. One
   * that does not exist records nothing. What the transaction already names
   * must be what this node holds (a cached copy that is not is read again), or
   * it is a position error and the cached copy is dropped.
   *
   * When the entry node named no document and reported an error (it failed
   * before it got here, or its contract voted no) nothing is compared: each
   * node records what it holds, and those can differ.
   * Settling that needs votes bound to their revisions.
   *
   * @private
   */
  private async agreedContractData(
    contractData: ActiveDefinitions.IContractData | undefined | null
  ): Promise<ActiveDefinitions.IContractData | undefined | null> {
    // Default contracts keep no data document
    if (this.isDefault || !this.contractId) {
      return contractData;
    }

    const id = `${this.contractId}:data`;
    const revs = this.entry.$revs.$o;
    // A node below the build names a missing document "0-context:undefined"
    const none = "0-context:undefined";
    const named = revs[id] === none ? undefined : revs[id];
    // The entry node recorded every revision before it sent the transaction,
    // so a document it did not name is one it did not have. Unless it reported
    // an error: that may have come before it looked
    const settled =
      revs[id] !== undefined ||
      (this.revsReceived &&
        this.entry.$origin !== this.reference &&
        !this.entry.$nodes?.[this.entry.$origin]?.error);
    const agrees = (data: ActiveDefinitions.IContractData): boolean =>
      !settled || named === (data._rev ? `0-context:${data._rev}` : undefined);

    // A cached copy that is not the one named may only be old. One with no _id
    // is not a copy: below the build a position error caches {}, which is still
    // there after a reload raises the build
    if (contractData && (contractData._id === undefined || !agrees(contractData))) {
      contractData = undefined;
    }

    if (!contractData) {
      try {
        contractData = await this.readContractData(id);
        if (!agrees(contractData)) {
          // The write that moves it on may still be finishing
          await this.sleep(250);
          contractData = await this.readContractData(id);
        }
      } catch (error) {
        // Not run without data the other nodes have
        ActiveLogger.warn(error, `Contract data ${id} could not be read for ${this.entry.$umid}`);
        contractData = undefined;
      }
      if (contractData && agrees(contractData)) {
        this.emit("contractData", { contract: this.contractId, data: contractData });
      }
    }

    if (!contractData || !agrees(contractData)) {
      this.emit("contractData", { contract: this.contractId, data: null });
      throw {
        code: 1200,
        reason: "Output Stream Position Incorrect",
      };
    }

    if (contractData._rev) {
      revs[id] = `0-context:${contractData._rev}`;
    }
    return contractData;
  }

  /**
   * The contract's data document from the database, or the empty one when it
   * does not exist. Fails when the database gave no answer.
   *
   * @private
   */
  private async readContractData(id: string): Promise<ActiveDefinitions.IContractData> {
    const docs = await this.db.allDocs({ keys: [id], include_docs: true });
    if (!Array.isArray(docs?.rows)) {
      throw new Error("No answer from the database");
    }
    return docs.rows.find((row: any) => row?.doc?._id === id)?.doc ?? { _id: "", data: {} };
  }

  /**
   * Handler processing of a transaction using a specified pre-initialised VM instance
   *
   * @private
   * @param {IVirtualMachine} virtualMachine
   * @param {IVMDataPayload} payload
   * @param {string} contractName
   */
  private async handleVM(
    virtualMachine: IVirtualMachine,
    payload: IVMDataPayload,
    contractName: string
  ) {
    // Internal micro functions

    // Handle a vote error
    const handleVoteError = async (error: Error) => {
      // Continue Execution of consensus
      // Update Error (Keep same format as before to not be a breaking change)
      this.nodeResponse.error = "Vote Failure - " + JSON.stringify(error);
      ActiveLogger.debug(
        this.nodeResponse.error,
        `Handle Vote Error ${payload.umid}`
      );

      // With broadcast mode this isn't picked up on the vote failure round
      // Not an issue to keep recalling this as it only extract from the same place within the VM
      ActiveLogger.debug(`Calling Contract Return Data - ${payload.umid}`);
      this.nodeResponse.return = virtualMachine.getReturnContractData(
        this.entry.$umid
      );

      // Continue to next nodes vote
      this.postVote(virtualMachine, this.nodeResponse.error);
    };

    // If there is an error processing should stop
    let continueProcessing = true;

    // Initialise the contract in the VM
    try {
      await virtualMachine.initialise(payload, contractName, this.execution);
    } catch (error) {
      // Contract not found / failed to start
      ActiveLogger.debug(error, "VM initialisation failed");
      this.refusable = this.nodeResponse;
      this.shared.raiseLedgerError(
        1401,
        new Error("VM Init Failure - " + JSON.stringify(error.message || error))
      );

      // Stop processing
      continueProcessing = false;
    }

    // Run the verification round
    try {
      if (continueProcessing) {
        ActiveLogger.debug(`Calling Contract Verify - ${payload.umid}`);
        await virtualMachine.verify(this.entry.$selfsign, payload.umid);
      }
    } catch (error) {
      ActiveLogger.debug(error, "Verify Failure");
      this.refusable = this.nodeResponse;
      // Verification Failure
      this.shared.raiseLedgerError(
        1310,
        new Error("Verify Failure - " + JSON.stringify(error?.message || error))
      );

      // Stop processing
      continueProcessing = false;
    }

    // If no $i or $sigs (only need to check on 1 as they're required)
    if (this.entry.$tx.$i) {
      // Run the vote round
      try {
        if (continueProcessing) {
          ActiveLogger.debug(`Calling Contract Vote - ${payload.umid}`);
          const vote = await virtualMachine.vote(this.entry.$nodes, payload.umid);

          // Both have to ask for it: the transaction ($tx.$leader) and the contract (this).
          // A contract that names a leader on a transaction that did not ask is a plain yes
          if (typeof vote !== "boolean" && vote.leader && this.asksForLeader()) {
            this.nodeResponse.vote = this.nodeResponse.leader = true;
            Attestation.signVote(this.entry.$umid, this.entry.$revs, this.nodeResponse);
            // The transaction asked for leader mode and the contract accepted it:
            // this node's yes is enough, the rest of the network is told now (they
            // verify and vote for themselves, and each commits on its own leader vote)
            if (this.broadcastHeld) {
              this.broadcastHeld = false;
              this.emit("broadcast");
            }
            // If leader we can run straight to the commit
            // The data still gets sent on as part of a broadcast commit
            this.commit(virtualMachine);
            return;
          }
        }
      } catch (error) {
        // Do something with the error
        handleVoteError(error);

        // Stop processing
        continueProcessing = false;
      }

      // All previous rounds successful continue processing
      if (continueProcessing) {
        //ActiveLogger.info(`Vote phase successful for ${payload.umid}`);
        // Update Vote Entry
        this.nodeResponse.vote = true;
        this.nodeResponse.early = false;

        // Internode Communication picked up here, Doesn't mean every node
        // Will get all values (Early send back) but gives the best chance of getting most of the nodes communicating
        ActiveLogger.debug(`Calling Contract INC - ${payload.umid}`);
        this.nodeResponse.incomms = virtualMachine.getInternodeCommsFromVM(
          payload.umid
        );

        // Return Data for this nodes contract run (Useful for $instant request expected id's)
        ActiveLogger.debug(`Calling Contract Return Data - ${payload.umid}`);
        this.nodeResponse.return = virtualMachine.getReturnContractData(
          payload.umid
        );

        // Clearing All node comms?
        this.entry = this.shared.clearAllComms(
          virtualMachine,
          this.nodeResponse.incomms
        );

        // Continue to next nodes vote
        this.postVote(virtualMachine);
      }
    } else {
      try {
        // Read only so lets call the $entry (or default which is read())
        ActiveLogger.debug(`Calling Contract Read - ${payload.umid}`);
        this.nodeResponse.return = await virtualMachine.read(
          payload.umid,
          this.entry.$tx.$entry || "read"
        );
      } catch (error) {
        // Do something with the error
        this.nodeResponse.error = "Read Error - " + JSON.stringify(error);
        this.refusalReason ??= refusalReason(1000, error);
        this.nodeResponse.early = false;
      }

      // Prevents false positive error log "failed to commit before timeout"
      this.nodeResponse.commit = true;

      // Not really commited but does what we need
      this.emit("commited");
    }
  }

  /**
   * Processes the transaction through the contract phases
   * Verify, Vote, Commit.
   * Vote phase is in memory blocked during conensus unless instant transaction
   *
   * @private
   * @param {LedgerStream[]} inputs
   */
  private async process(
    inputs: ActiveDefinitions.LedgerStream[],
    outputs: ActiveDefinitions.LedgerStream[] = [],
    contractData: ActiveDefinitions.IContractData | undefined | null = undefined
  ): Promise<void> {
    try {
      // Transaction should be fully described now (revs etc)
      // we can now broadcast it before voting that way voting rounds will not lock up
      // if calling a 3rd party and awaiting multiple calls.
      if (!this.localOnly && this.entry.$broadcast && !(this.entry as any).$wait) {
        // Should only the origin send this?
        // Actually if only the origin sends it we will really reduce network traffic
        if (this.entry.$origin === this.reference) {
          if (this.asksForLeader()) {
            // Leader mode: held until this node's own vote is yes
            this.broadcastHeld = true;
          } else {
            // Now we collect votes within the queue maybe we can just send with orign node?
            this.emit("broadcast", true);
          }
        }
        // The reason this should be fine is the orign is the entry node, It is sending this out
        // for all the other nodes to start processing it to get their vote response. So it is a global tx initiation.
      }

      ActiveTiming.mark(this.entry.$umid, "proto.streamsReady");

      // Get readonly data
      const readonly = await this.getReadOnlyStreams({ inputs, outputs });

      const contractName = this.contractLocation.substring(
        this.contractLocation.lastIndexOf("/") + 1
      );

      const $sigs = this.contractSignatures();

      // Build the contract payload
      const payload: IVMDataPayload = {
        contractLocation: this.contractLocation,
        umid: this.entry.$umid,
        date: this.entry.$datetime,
        remoteAddress: this.entry.$remoteAddr,
        transaction: this.entry.$tx,
        signatures: $sigs,
        inputs,
        outputs,
        readonly,
        key: 0,
        // If null create correct object, If {} is fine contract adds _id anyway
        // if contract doesn't call get/set not any issues either
        contractData: contractData ? contractData : { _id: "", data: {} },
      };

      // Which VM to run transaction in
      this.handleVM(Process.generalContractVM, payload, contractName);
    } catch (error) {
      // error fetch read only streams
      this.shared.raiseLedgerError(1210, new Error("Read Only Stream Error"));
      throw error;
    }
  }

  /**
   * Manages the protocol process after this node has voted
   *
   * @private
   */
  private postVote(virtualMachine: IVirtualMachine, error: any = false): void {
    ActiveTiming.mark(this.entry?.$umid, "proto.voted");
    // Set voting completed state
    this.voting = false;
    this.nodeResponse.early = false;

    // Voting has concluded (with a real vote or a real error) - this
    // node's response is no longer a placeholder, so network/host.ts's
    // broadcast() is now safe to send it. nodeResponse aliases
    // entry.$nodes[reference], so this also updates the entry directly.
    delete this.nodeResponse.early;

    if (!this.entry) {
      // Unhandled contract error issues
      ActiveLogger.debug(`postVote entry is missing?`);
      return;
    }

    // A plain text is the contract's own no (handleVoteError)
    if (error) this.refusalReason ??= refusalReason(typeof error === "string" ? 1000 : error.code, error.reason ?? error);

    // Hybrid mode: this node is the whole network. A yes goes straight to
    // commit, a no fails; nothing is signed, broadcast or knocked.
    if (this.localOnly) {
      if (error) {
        this.entry.$nodes[this.reference].error = error.reason
          ? error.reason
          : error;
        this.shared.raiseLedgerError(error.code || 1000, error.reason || error);
      } else {
        this.commit(virtualMachine);
      }
      return;
    }

    // Leader mode and nobody else knows of this transaction yet. A no ends it
    // here, in the response. A yes the contract did not take as a leader vote
    // carries on as a normal transaction (its first broadcast is the one below).
    if (this.broadcastHeld) {
      if (error) {
        this.entry.$nodes[this.reference].error = error.reason
          ? error.reason
          : error;
        this.shared.raiseLedgerError(error.code || 1000, error.reason || error, false, 0, true);
        return;
      }
      this.broadcastHeld = false;
    }

    // Refused before the contract is asked. Said in the vote itself, as the
    // same error can come from the commit step
    if (error?.code === 1242 && this.entry.$broadcast) this.nodeResponse.refused = error.reason;

    // Sign the vote (yes or no) so a hybrid can verify the tally
    Attestation.signVote(this.entry.$umid, this.entry.$revs, this.nodeResponse);

    // Instant Transaction Return right away. Only the entry node has a client to
    // answer, and nothing has ended: the votes still have to come in
    if (!error && this.entry.$instant) {
      if (this.entry.$origin === this.reference) this.emit("answered");
      // Rewrite trasnaction to no longer be instant for standard background consensus
      this.entry.$instant = false;
    }

    // Record this node's own error against its own response, whatever the
    // peering mode. This used to live inside the $broadcast branch below,
    // which meant a non-broadcast (territorial / round-robin) transaction
    // never wrote $nodes[reference].error at all.
    //
    // That field is not just "for passing back to the client" - it is the
    // sole gate on the SPI self-repair in network/endpoints.ts
    // (InternalInitalise reads ledger.data.$nodes[Home.reference].error to
    // decide whether this node is the one that is out of date and should
    // pull the majority revision). With the assignment scoped to broadcast
    // only, a node that fell behind on a non-broadcast transaction could
    // never self-heal: it voted no with "Stream Position Incorrect"
    // forever, and nothing recorded that it had.
    if (error) {
      this.entry.$nodes[this.reference].error = error.reason
        ? error.reason
        : error; //global ruined this?
    }

    // Which Peering mode?
    if (this.entry.$broadcast) {
      if (error) {
        if (error.code === 950) {
          this.shared.raiseLedgerError(error.code, error.reason);
        } else if (error.code === 1200) {
          // A position error means this node holds a stream at a revision
          // the rest of the network does not agree with, and it will vote
          // the same way against every future transaction touching that
          // stream. Recording it gives activerestore something durable to
          // reconcile against later, when the streams are no longer locked
          // by the transaction that exposed the disagreement.
          //
          // stop: true - store the error document only. The broadcast path
          // below already handles telling the network and the client that
          // this node voted no; emitting a second failure from here would
          // report the same vote twice.
          this.shared.raiseLedgerError(error.code, error.reason, true);
        }
      }
      // Let all other nodes know about this transaction and our opinion
      if (!this.nodeResponse.leader) {
        this.emit("broadcast");
      }
      // Check we will be commiting (So we don't process as failed tx)
      //if (this.canCommit()) {
      // Try run commit! (May have reach consensus here)
      // TODO Remopving can commit it is checked inside anyway
      this.commit(virtualMachine);
      //}
    } else {
      // Knock our right neighbour with this trasnaction if they are not the origin
      if (this.right.reference != this.entry.$origin) {
        // Send back early if consensus has been reached and not the end of the network
        // (Early commit, Then Forward to network)
        ActiveLogger.debug(
          "Attempting commit with too early commit callback (to send right)"
        );
        this.commit(virtualMachine, async () => {
          try {
            // catch wait retry x 3? (broadcast not really affected other nodes will send it)
            const response = await this.initRightKnock();

            // Check we didn't commit early
            if (!this.nodeResponse.commit) {
              const data = response.data as ActiveDefinitions.LedgerEntry;
              // Territoriality set?
              this.entry.$territoriality =
                data.$territoriality ?? this.entry.$territoriality;

              // Append new $nodes
              this.entry.$nodes = this.ringNodes(data.$nodes);

              // Reset Reference node response
              this.nodeResponse = this.entry.$nodes[this.reference];

              // Normal, Or getting other node opinions?
              if (error) {
                this.shared.raiseLedgerError(
                  error.code || 1000,
                  error.reason || error,
                  true,
                  10
                );
              }

              // Run the Commit Phase
              ActiveLogger.debug("Sending Commit without callback");
              this.commit(virtualMachine);
            }
          } catch (error) {
            // Need to manage errors this would mean the node is unreachable
            ActiveLogger.debug(error, "Knock Failure");
            // Whatever code the other node answered with
            this.refusalReason ??= "network";

            // if debug mode forward
            // IF error has status and error this came from another node which has erroed (not unreachable)
            ActiveOptions.get<boolean>("debug", false)
              ? this.shared.raiseLedgerError(
                error.status || 1502,
                new Error(error.error || error)
              ) // rethrow same error
              : this.shared.raiseLedgerError(
                1501,
                new Error("Bad Knock Transaction")
              ); // Generic error 404/ 500
          }
        });
      } else {
        ActiveLogger.debug("Origin is next (Sending Back)");

        error
          ? this.shared.raiseLedgerError(
            error.code || 1000,
            error.reason || error
          ) // Of course if next is origin we need to send back for the promises!
          : this.commit(virtualMachine); // Run the Commit Phase
      }
    }
  }

  /**
   * Delayed "failed" response from this node to calling client
   * This will allow other nodes to confirm if they have committed or not
   * and provide their $stream / $returns
   *
   * The delay here will only ever happen if the transaction doesn't reach consensus
   * but may require tweaking
   *
   * The 10 s is only the worst case, for when the other nodes say nothing (a
   * peer down or cut off). It is waited for only when the transaction was
   * broadcast, votes are still outstanding (or a quorum could still commit)
   * and no peer has reported its streams. It is not waited for when the votes
   * or refusals heard already settle it (settled). Each peer broadcast that
   * arrives ends it early (updatedFromBroadcast): when it is settled, when no
   * votes are left and it cannot commit, or when any peer has reported
   * streams. The wait is there
   * so the client's error can carry the committing peer's $stream / $returns
   * to resync with; answering sooner would give a bare failure and a retry.
   * Reviewed 2026-11-21: not a bug. Shorten it only if clients are seen
   * waiting on a failure while peers are known to be down.
   *
   * @param {*} [data]
   */
  public emitFailed(
    data?: { status: number; error: string | Error; entry?: LedgerEntry },
    noWait?: boolean
  ) {
    this.commiting = false;
    this.refuse();
    // Nothing waits on votes from a network that was never told (leader mode)
    if (this.willEmit || noWait || this.broadcastHeld || this.settled()) {
      this.giveFailure(this.willEmitData || data);
    } else {
      // Only delay for broadcast method and if it has outstanding votes to count
      // or waiting for streams if can commit
      // Still check for entry as it maybe cleared from memory ($broadcast false will clear early)
      if (
        this.entry &&
        this.entry.$broadcast &&
        (this.hasOutstandingVotes() || this.canCommit())
      ) {
        // A peer's commit (with its streams) can reach us before we get here,
        // and the broadcast that would have set the failure off may already
        // have been and gone (a repeat of it is not forwarded). It is settled
        // now, so do not wait for a trigger that will not come.
        if (this.peerReportedStreams()) {
          this.giveFailure(data);
        } else {
          this.willEmitData = data;
          this.willEmit = setTimeout(() => {
            this.giveFailure(this.willEmitData);
          }, 10000);
        }
      } else {
        this.giveFailure(data);
      }
    }
  }

  /** Answers with the failure, the first time only */
  public giveFailure(data?: { status: number; error: string | Error }): void {
    clearTimeout(this.willEmit);
    if (this.failureGiven) return;
    this.failureGiven = true;
    this.refusalReason ??= refusalReason(data?.status, data?.error);
    this.emit("failed", data);
  }

  /**
   * Ends the wait for the other nodes, as too few have been available for a
   * while. Not when the votes that are in, with those `home` can still give,
   * may be enough. Nothing changes while this node is still voting or commits.
   *
   * @param home The nodes that are available
   */
  public endVoteWait(home: string[]): void {
    const over = () => !this.entry || this.failureGiven || this.isCommiting() || this.nodeResponse.commit;
    if (over()) return;
    const nodes = this.entry.$nodes;
    const waitedFor = (ref: string) => !nodes[ref] || (nodes[ref] as any).early;
    const possible =
      Object.keys(nodes).filter((ref) => !waitedFor(ref) && nodes[ref].vote && this.isMember(ref)).length +
      home.filter(waitedFor).length;
    const needed = this.entry.$unanimous ? 100 : ActiveOptions.get<any>("consensus", {}).reached;
    if ((possible / Process.networkNodeLength) * 100 >= needed) return;
    if (this.willEmit) return this.giveFailure(this.willEmitData);
    if (this.voting) return;
    clearTimeout(this.broadcastTimeout);
    this.shared.raiseLedgerError(
      1510,
      new Error("Failed Network Voting Timeout - Too Few Nodes Available"),
      false,
      0,
      true,
      // Votes can arrive, and the commit begin, while the error is stored
      () => !over()
    );
  }

  /**
   * This node refuses after its vote. Not when another commit step is under way
   * or one has begun to write: then it is not known that nothing is written
   *
   * @param record The record it voted with
   */
  private refusing(record: ActiveDefinitions.INodeResponse, running: number): void {
    if (this.commitsRunning === running && !this.wrote) this.refusable = record;
  }

  /**
   * Notes in this node's record that it refused, when that is what its failure
   * means, and tells the others once. They are sent the record it voted with,
   * so its vote still counts as it did.
   */
  private refuse(): void {
    const record = this.refusable;
    this.refusable = undefined;
    if (!record || !this.entry) return;
    const refused = String(this.shared.errorOut.reason);
    this.nodeResponse.refused = refused;
    if (!record.vote) {
      // Before the vote: this is the vote, a no
      delete this.nodeResponse.early;
      Attestation.signVote(this.entry.$umid, this.entry.$revs, this.nodeResponse);
    }
    // On the ring it is in this node's answer
    if (this.localOnly || this.broadcastHeld || !this.entry.$broadcast) return;
    this.emit("refused", record.vote ? { ...record, refused } : { ...this.nodeResponse, vote: false, commit: false, error: refused });
  }

  /**
   * Have so many nodes refused that the network does not hold the transaction?
   * The ones that may have written it must be fewer than a node needs to agree
   * before it takes a revision from them (as SPI and the catch-up do)
   */
  private settledByRefusals(): boolean {
    const refused = this.refusals.size + (this.nodeResponse?.refused ? 1 : 0);
    return !!refused && ActiveDefinitions.refusalsSettle(
      Process.networkNodeLength,
      refused,
      ActiveOptions.get<any>("consensus", {})?.reached
    );
  }

  /**
   * Do the certain votes of no rule out consensus? By the rule the entry node
   * answers with (Endpoints.cannotCommit): a node that did not answer may
   * still vote yes
   */
  private cannotCommit(): boolean {
    return !!this.entry && ActiveDefinitions.cannotCommit(
      this.entry,
      Process.networkNodeLength,
      ActiveOptions.get<any>("consensus", {})?.reached,
      this.entry.$origin,
      (ref) => this.isMember(ref)
    );
  }

  /** Is it known that the transaction does not commit, whatever the nodes not heard from say? */
  private settled(): boolean {
    return this.settledByRefusals() || this.cannotCommit();
  }

  /**
   * Return if missing votes (Doesn't account for enough votes)
   *
   * @private
   * @returns {boolean}
   */
  private hasOutstandingVotes(/*nodes?: number*/): boolean {
    // Process.networkNodeLength is already this exact same
    // ActiveOptions.get("neighbourhood", []).length, set once in the
    // constructor and reused elsewhere in this class (canCommit(), the
    // consensus-timeout branch) - no need to re-read config here.
    return !!(Process.networkNodeLength - this.countOutstandingVotes());
  }

  /**
   * Only returns the nodes which have voted (both yes and no excludes early communications)
   * @returns
   */
  private countOutstandingVotes(): number {
    const nodes = Object.keys(this.entry.$nodes);
    let votedNodes = 0;
    for (let i = nodes.length; i--;) {
      if (!this.entry.$nodes[nodes[i]].early && this.isMember(nodes[i])) {
        votedNodes++;
      }
    }
    return votedNodes;
  }

  /**
   * Retries the right knock init
   * During this time "right" may change, Right may have errors so retries
   * skips this problem. Another problem could be the process managing the request
   * may get shutdown early so resending will try again.
   * (TODO: PRocess shutdown slower try and let all pendings finish)
   *
   * @private
   * @param {number} [retries=0]
   * @returns {Promise<any>}
   */
  private async initRightKnock(retries = 0): Promise<any> {
    try {
      ActiveLogger.debug(
        `Sending -> ${this.right.reference} - ${this.entry.$umid}`
      );
      return await this.right.knock("init-legacy", this.entry);
    } catch (e) {
      // Manage E? (Should partly self manage if node goes down)
      if (retries <= 2) {
        await this.sleep(1000);
        ActiveLogger.debug(
          `Sending -> ${this.right.reference} - ${this.entry.$umid} attempt ${retries}`
        );
        return await this.initRightKnock(++retries);
      } else {
        throw new Error("3x Right Knock Error");
      }
    }
  }

  /**
   * Basic awaitable sleep
   *
   * @private
   * @param {number} time
   * @returns
   */
  private sleep(time: number) {
    return new Promise((resolve) => setTimeout(resolve, time));
  }

  /**
   * Decides if consensus has been reached for commit phase to start
   *
   * @private
   * @param {boolean} [skipBoost=false]
   * @returns {boolean}
   */
  /**
   * Does the transaction ask to be a leader transaction? Only the signed
   * body can ask ($tx.$leader), and not with $unanimous (which needs every
   * vote). The contract still has to accept it, by voting { leader: true }.
   *
   * Only a broadcast transaction can be a leader transaction: the early
   * broadcast is how the other nodes learn of it, so without one (territorial
   * mode, $wait) a leader commit would leave this node alone on the new
   * revision. Those run as normal transactions.
   */
  private asksForLeader(): boolean {
    return (
      this.entry?.$tx?.$leader === true &&
      // The entry node only sets this when it owns every stream written
      this.entry.$leaderOk === true &&
      !!this.entry.$broadcast &&
      !(this.entry as any).$wait &&
      !this.entry.$unanimous &&
      !this.localOnly
    );
  }

  private canCommit(): boolean {
    // Time to count the votes (Need to re-cache keys)
    let networkNodes: string[] = Object.keys(this.entry.$nodes);
    this.currentTrueVotes = 0;
    if (networkNodes) {
      // Small performance boost if we voted no
      //if (skipBoost /*|| this.nodeResponse.vote*/) {
      for (let i = networkNodes.length; i--;) {
        // Must filter on early as well
        if (
          !this.entry.$nodes[networkNodes[i]].early &&
          this.entry.$nodes[networkNodes[i]].vote &&
          this.isMember(networkNodes[i])
        )
          this.currentTrueVotes++;
      }
      //}

      // Allow for full network consensus
      const percent = this.entry.$unanimous
        ? 100
        : ActiveOptions.get<any>("consensus", {}).reached;

      const reached = (this.currentTrueVotes / Process.networkNodeLength) * 100 >= percent;
      // if (reached) {
      //   ActiveLogger.info(`Consensus reached (${this.currentTrueVotes}/${Process.networkNodeLength} votes) for ${this.entry.$umid}`);
      // }
      return reached;
    } else {
      return false;
    }
  }

  /**
   * Checks voting round and runs the commit phase of the contract
   * The use of callback is because it fits better than a promise in the flow and the performance is a bonus
   *
   * @private
   * @param {Function} [earlyCommit]
   * @returns {void}
   */
  private async commit(
    virtualMachine: IVirtualMachine,
    earlyCommit?: Function
  ): Promise<void> {
    //ActiveLogger.info(`Entering commit() for ${this.entry.$umid}, nodeResponse.commit: ${this.nodeResponse.commit}, isCommiting: ${this.isCommiting()}`);
    // It tells, or has told, the others that it will not write this
    if ((this.refusable || this.nodeResponse.refused) && this.nodeResponse.vote) return;
    // If we haven't commited process as normal
    if (!this.nodeResponse.commit && !this.isCommiting()) {
      // check we can commit still

      if (
        this.nodeResponse.vote &&
        (this.nodeResponse.leader || this.localOnly || this.canCommit())
      ) {
        // Consensus reached commit phase
        ActiveTiming.mark(this.entry.$umid, "proto.commitBegin");
        this.commiting = true;
        this.commitsRunning++;
        const voted = { ...this.nodeResponse };
        const refusing = () => this.refusing(voted, 1);
        //ActiveLogger.info(`Commit proceeding for ${this.entry.$umid}`);

        // Make sure broadcast timeout is cleared
        clearTimeout(this.broadcastTimeout);

        // Pass Nodes for possible INC injection
        try {
          ActiveLogger.debug(`Calling Contract Commit - ${this.entry.$umid}`);
          await virtualMachine.commit(
            this.entry.$nodes,
            this.entry.$territoriality === this.reference,
            this.entry.$umid
          );
          ActiveTiming.mark(this.entry.$umid, "proto.commitEnd");

          // The default contract has made a label
          const { $contract, $entry, $i } = this.entry.$tx;
          if (this.isDefault && $contract === "contract" && $entry === "link") {
            // Not awaited: a log line never delays or fails a commit
            (async () => {
              // Read as the contract's voteLink reads it. The new link is
              // followed, as its target may be a label or a version
              const input = Object.values<any>($i)[0];
              const namespace = input.namespace.toLowerCase(), link = input.link.toLowerCase();
              await Process.warnLabel(namespace, link, await fs.realpath(`${process.cwd()}/contracts/${namespace}/${link}.js`));
            })().catch(() => undefined); // Logged when it is used
          }

          // Update Commit Entry
          this.nodeResponse.commit = true;

          // Wait to get $streams?
          //this.emit("broadcast");

          // Update in communication (Recommended pre commit only but can be edge use cases)
          ActiveLogger.debug(`Calling Contract INC X2 - ${this.entry.$umid}`);
          this.nodeResponse.incomms = virtualMachine.getInternodeCommsFromVM(
            this.entry.$umid
          );

          // Return Data for this nodes contract run
          ActiveLogger.debug(
            `Calling Contract Return Data X2 - ${this.entry.$umid}`
          );
          this.nodeResponse.return = virtualMachine.getReturnContractData(
            this.entry.$umid
          );

          // Update Streams
          const streamUpdater = new StreamUpdater(
            this.entry,
            virtualMachine,
            this.reference,
            this.nodeResponse,
            this.db,
            this.dbev,
            this,
            this.shared,
            this.contractId,
            this.dataDeclared,
            this.dataByLabel
          );

          // TODO - manage async if it is really needed
          streamUpdater.refusing = refusing;
          streamUpdater.writing = () => (this.wrote = true);
          await streamUpdater.updateStreams(earlyCommit);
        } catch (error) {
          // The contract wrote contract data the transaction did not declare.
          // Refused as the commit refuses it: same code, not passed on (every
          // node refuses it), and the client is told what to change
          const undeclared =
            StreamUpdater.submittedTransactionRules() &&
            !this.dataDeclared &&
            virtualMachine.wroteContractData(this.entry.$umid);
          // Or it used contract data when it was called by its label
          const byLabel =
            this.dataByLabel &&
            (undeclared || String(error?.error ?? error?.message ?? error).includes(StreamUpdater.LABEL_CONTRACT_DATA));

          // Don't let local error stop other nodes
          // (the answer brings this node back here, so it has not refused yet)
          if (earlyCommit && !undeclared && !byLabel) earlyCommit();
          else refusing();
          ActiveLogger.debug(error, "VM Commit Failure");
          this.refusalReason ??= refusalReason(1301, error);

          // The caller only gets a generic message outside debug mode, so the
          // reason has to be in the node log or it is lost
          ActiveLogger.error(
            `Commit failed for ${this.entry.$umid} (${this.contractId}) - ${
              error?.message || error
            }`
          );

          if (undeclared || byLabel) {
            // As when the commit check refuses it: the commit is not run again
            this.nodeResponse.commit = true;
            this.shared.raiseLedgerError(
              byLabel ? 1242 : 1241,
              new Error(byLabel ? StreamUpdater.LABEL_CONTRACT_DATA : Stream.UNDECLARED_CONTRACT_DATA)
            );
            return;
          }

          // If debug mode forward full error
          ActiveOptions.get<boolean>("debug", false)
            ? this.shared.raiseLedgerError(
              1302,
              new Error(
                "Commit Failure - " + JSON.stringify(error.message || error)
              )
            )
            : this.shared.raiseLedgerError(
              1301,
              new Error("Failed Commit Transaction")
            );
        } finally {
          this.commitsRunning--;
        }
      } else {
        // If Early commit we don't need to manage these errors
        if (earlyCommit) return earlyCommit();

        // Consensus not reached
        if (!this.nodeResponse.vote && !this.entry.$broadcast) {
          // We didn't vote right
          ActiveLogger.debug(
            this.nodeResponse,
            "VM Commit Failure, We voted NO (100)"
          );

          // We voted false, Need to process
          this.shared.raiseLedgerError(
            1505,
            new Error(this.nodeResponse.error),
            false
          );

          //TODO: Consensus Vote Reconciling not available on broadcast p2p method
          //if (!this.entry.$broadcast) {
          //? Reminder : Contract Voted False to be here not pre-flights
          // How can we tell the network commited? I guess we should count the votes?
          if (this.canCommit()) {
            ActiveLogger.debug(
              "Network Consensus reached without me (Reconciling)"
            );

            try {
              ActiveLogger.debug(
                `Calling Contract Reconcile - ${this.entry.$umid}`
              );
              const reconciled: boolean = await virtualMachine.reconcile(
                this.entry.$nodes,
                this.entry.$umid
              );
              // Contract ran its own reconcile procedure
              if (reconciled) {
                ActiveLogger.info("Self Reconcile Successful");
                // tx is for hybrid, Do we want to broadcast a reconciled one? if so we can do this within the function
                const streamUpdater = new StreamUpdater(
                  this.entry,
                  virtualMachine,
                  this.reference,
                  this.nodeResponse,
                  this.db,
                  this.dbev,
                  this,
                  this.shared,
                  this.contractId,
                  this.dataDeclared,
                  this.dataByLabel
                );
                await streamUpdater.updateStreams();
              } else {
                // No move onto internal attempts
                // Upgrade error code so restore will process it
                if (this.shared.errorOut.code === 1505) {
                  ActiveLogger.info(
                    "Self Reconcile Failed & Upgrading Error Code for Auto Restore"
                  );
                  // reset single error as 1505 is skipped anyway
                  this.shared.storeSingleError = false;
                  // try/catch to finish execution
                  this.shared
                    .storeError(1001, new Error(this.shared.errorOut.reason as string), 11)
                    .then(() => {
                      this.emit("commited");
                    })
                    .catch(() => {
                      this.emit("commited");
                    });
                } else {
                  // Because we voted no doesn't mean the network should error
                  this.emit("commited");
                }
              }
            } catch (error) {
              // Timed out
              ActiveLogger.debug(error);
              this.emit("commited");
            }
          }
        } else {
          if (!this.entry.$broadcast) {
            // Network didn't reach consensus
            ActiveLogger.debug("VM Commit Failure, NETWORK voted NO");
            this.refusing({ ...this.nodeResponse }, 0);
            this.shared.raiseLedgerError(
              1510,
              new Error("Failed Network Voting Round - Non Broadcast")
            );
          } else {
            // Are there any outstanding node responses which could mean consensus can still be reached
            // const neighbours = ActiveOptions.get<Array<any>>(
            //   "neighbourhood",
            //   []
            // ).length;
            const consensusNeeded = ActiveOptions.get<any>(
              "consensus",
              {}
            ).reached;
            const outstandingVoters =
              Process.networkNodeLength - this.countOutstandingVotes();

            // We need to filter out early here! Still being counted!!

            // Basic check, If no nodes to respond and we failed to reach consensus we will fail
            if (!outstandingVoters) {
              // Clear current timeout to prevent it from running
              clearTimeout(this.broadcastTimeout);

              // Did we vote no and raise our error?
              if (this.nodeResponse.error) {
                if (!this.storeSingleError) {
                  ActiveLogger.debug(
                    this.nodeResponse,
                    "VM Commit Failure, We voted NO (200)"
                  );
                  this.storeSingleError = true;
                  // We voted false, Need to process
                  return this.shared.raiseLedgerError(
                    1505,
                    new Error(this.nodeResponse.error)
                  );
                }
              } else {
                // Entire Network didn't reach consensus
                ActiveLogger.debug("VM Commit Failure, NETWORK voted NO");
                return this.shared.raiseLedgerError(
                  1510,
                  new Error("Failed Network Voting Round - No More Voters")
                );
              }
            } else {
              // Clear current timeout to prevent it from running
              clearTimeout(this.broadcastTimeout);
              // Solution:
              // Find how many current votes their currently is if the rest of the nodes will vote yes can we reach consensus
              if (
                ((this.currentTrueVotes + outstandingVoters) / Process.networkNodeLength) *
                100 >=
                consensusNeeded &&
                // $unanimous needs every vote, so one certain no ends it
                !this.cannotCommit()
              ) {
                // It *should* be possible to still reach consensus
                // Nodes may also be down meaning we never respond so need to manage a timeout
                // ! This method does mean it will hold the client tx connection open which could timeout
                // TODO: We could improve this when we have access to isHome
                this.broadcastTimeout = setTimeout(
                  () => {
                    if (!this.isCommiting()) {
                      // Entire Network didn't reach consensus in time
                      ActiveLogger.debug("VM Commit Failure, NETWORK Timeout");
                      return this.shared.raiseLedgerError(
                        1510,
                        new Error(
                          "Failed Network Voting Timeout - Voters Timed Out"
                        )
                      );
                    }
                  },
                  this.isCommiting()
                    ? BROADCAST_TIMEOUT_COMMIT
                    // No votes, Shorter timeout (maybe throw better error code to requeue?)
                    : this.currentTrueVotes === 0 ? BROADCAST_TIMEOUT_EARLY : BROADCAST_TIMEOUT_VOTE
                );
              } else {
                // Did we vote no and raise our error?
                if (this.nodeResponse.error) {
                  if (!this.storeSingleError) {
                    ActiveLogger.debug(
                      this.nodeResponse,
                      "VM Commit Failure, We voted NO (300)"
                    );
                    this.storeSingleError = true;
                    // We voted false, Need to process
                    return this.shared.raiseLedgerError(
                      1505,
                      new Error(this.nodeResponse.error)
                    );
                  }
                } else {
                  // Even if the other nodes voted yes we will still not reach conesnsus
                  ActiveLogger.debug("VM Commit Failure, NETWORK voted NO");
                  return this.shared.raiseLedgerError(
                    1510,
                    new Error("Failed Network Voting Round - No Quorum")
                  );
                }
              }
            }
          }
        }
      }
    } else {
      // We have committed do nothing.
      // Headers should be sent already but just in case emit commit
      if (earlyCommit) earlyCommit();
      //? this.emit("commited");
    }
  }

  /**
   * Fetches streams for read only consumption
   *
   * @private
   * @returns {Promise<boolean>}
   */
  private getReadOnlyStreams(loaded: {
    inputs?: ActiveDefinitions.LedgerStream[];
    outputs?: ActiveDefinitions.LedgerStream[];
  } = {}): Promise<ActiveDefinitions.LedgerIORputs> {
    return new Promise(async (resolve, reject) => {
      // Promise builder
      const manageRevisions = (
        readOnly: ActiveDefinitions.LedgerIORputs,
        reference: string
      ) => {
        return new Promise(async (resolve, reject) => {
          // Get Meta data
          try {
            const read: any = await ReadLock.read(
              this.db,
              readOnly[reference],
              this.entry.$tx.$namespace,
              ReadLock.snapshot(loaded.inputs, loaded.outputs)
            );
            // Remove _id and _rev
            delete read._id;
            delete read._rev;

            // Overwrite reference with state
            readonlyStreams[reference] = read;
            resolve(read);
          } catch (error) {
            // Rethrow
            reject(error);
          }
        });
      };

      // Holds the read only stream data
      let readonlyStreams: ActiveDefinitions.LedgerIORputs = {};

      if (this.entry.$tx.$r) {
        // Reference for solving linter errors
        let readOnly = this.entry.$tx.$r;
        // Get Index
        let keyRefs = Object.keys(readOnly);

        // Map all the objects to get their promises
        // Create promise to manage all revisions at once
        const promiseCache = keyRefs.map((reference) =>
          manageRevisions(readOnly, reference)
        );

        try {
          await Promise.all(promiseCache);
          // Shoudln't need to do anything as reference object has been updated
          resolve(readonlyStreams);
        } catch (error) {
          // Rethrow
          reject(error);
        }
      } else {
        resolve(readonlyStreams);
      }
    });
  }

  /**
   * Transaction $i/o type for stream names
   * Which $i/o lookup are we using. Are they labelled or stream names
   *
   * @private
   * @param {boolean} [outputs=false]
   */
  private labelOrKey(outputs: boolean = false): void {
    // Get reference for input or output
    const streams = outputs ? this.outputs : this.inputs;
    const txIO = outputs ? this.entry.$tx.$o : this.entry.$tx.$i;
    const map = outputs ? this.shared.ioLabelMap.o : this.shared.ioLabelMap.i;

    // Check the first one, If labelled then loop all.
    // Means first has to be labelled but we don't want to loop when not needed
    if (txIO[streams[0]].$stream) {
      for (let i = streams.length; i--;) {
        // Stream label or self
        let streamId = txIO[streams[i]].$stream || streams[i];
        map[streamId] = streams[i];
        streams[i] = streamId;

        // Only works when labeled inputs.
        if (!outputs && txIO[map[streamId]].$sigOnly) {
          this.shared.sigOnly[streams[i]] = true;
        }
      }
    }
  }
}
