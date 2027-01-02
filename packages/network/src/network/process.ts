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

import { ActiveDSConnect, ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger, ActiveTiming, JsonLog } from "@activeledger/activelogger";
import { Home } from "./home";
import { Neighbour } from "./neighbour";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { isCloneError, jsonCopy } from "./ipc";

// Maximum memory used in VM processor
const MAX_MEMORY_MB =
  ActiveOptions.get<number>("max_memory", 1500) * 1024 * 1024;

/**
 * Bare minimum data needed to make a home
 *
 * @interface IMakeHome
 */
interface IMakeHome {
  reference: string;
  self: string;
  pubPem: string;
  privPem: string;
}

/**
 * Initial setup for the Processor
 *
 * @interface ISetup
 * @extends {IMakeHome}
 */
interface ISetup extends IMakeHome {
  right: any;
  neighbours: { [reference: string]: { graceStop: boolean } };
  db: any;
}

interface IContractCaches {
  [contractName: string]: string | any;
}

/**
 * Main entry for running Activeledger sub processors.
 *
 * @class Processor
 */
class Processor {
  /** Has the setup message been handled (the database and home exist) */
  private isSetUp = false;
  /** Messages that arrived before the setup was done, in the order they came */
  private heldUntilSetup: any[] = [];
  /** The message handler, so held messages can be run when the setup is done */
  private handleMessage: (m: any) => void = () => undefined;

  /** A broadcast of this node's own commit, waiting for the commit message it travels with */
  private heldBroadcasts = new Map<string, { nodes: any; revs: any }>();

  /**
   *
   *
   * @private
   * @type {ActiveDSConnect}
   */
  private db: ActiveDSConnect;

  /**
   *
   *
   * @private
   * @type {ActiveDSConnect}
   */
  private dbe: ActiveDSConnect;

  /**
   *
   *
   * @private
   * @type {ActiveDSConnect}
   */
  private dbev: ActiveDSConnect;

  /**
   *
   *
   * @private
   * @type {{ [reference: string]: { graceStop: boolean } }}
   */
  private neighbourhood: { [reference: string]: { graceStop: boolean } };

  /**
   *
   *
   * @private
   * @type {{
   *     [umid: string]: any;
   *   }}
   */
  private unhandledRejection: {
    [umid: string]: any;
  } = {};

  private unhandledRejectionListening = false;

  /** Unhandled rejections that failed no transaction, since this worker started */
  private unattributedRejections = 0;

  /**
   *
   *
   * @private
   * @type {{
   *     [umid: string]: ActiveProtocol.Process;
   *   }}
   */
  private protocols: {
    [umid: string]: ActiveProtocol.Process;
  } = {};

  /**
   * Cache we already sent the stop sending tx signal
   *
   * @private
   */
  private maxMemoryReached = false;
  private memoryCheckedAt = -Infinity;

  /**
   * Holds the latest version number for a generic contract request
   *
   * @private
   * @type {IContractCaches}
   */
  private latestContractVersion: IContractCaches = {};

  /**
   * Holds the latest version number for a generic contract request
   *
   * @private
   * @type {IContractCaches}
   */
  private latestContractData: IContractCaches = {};

  constructor() {
    // Initalise CLI Options
    ActiveOptions.init();

    // Now we can parse configuration
    ActiveOptions.parseConfig();

    // The same log format as the host (log.format, decided once here, from the config file only); the host
    // process has already warned about a value it does not use
    JsonLog.configure(ActiveOptions.fetch(false)?.log, { warn: false });

    // Enable Extended Debugging
    ActiveLogger.enableDebug = ActiveOptions.get<boolean>("debug", false);

    // The host is gone (stopped, crashed or killed), so there is nobody left
    // to take work from. Without this a worker outlives its host and keeps
    // holding what it opened.
    process.on("disconnect", () => {
      // First let the event rows of answered transactions reach storage, so a
      // node stopped a moment after answering does not lose them.
      ActiveProtocol.Process.flushEventRecords().then(
        () => process.exit(0),
        () => process.exit(0)
      );
    });

    // Listen for IPC (Interprocess Communication)
    const onMessage = (m: any): void => {
      // Nothing but the setup can be run before the setup is done: a transaction
      // would be built with no database, and the contract VM keeps the first
      // one it is given for the life of this process. The host can send before
      // we are ready (a peer's transaction arrives as the node starts), so hold
      // it and run it, in order, once the setup has finished.
      if (!this.isSetUp && m.type !== "setup" && m.type !== "batch") {
        this.heldUntilSetup.push(m);
        return;
      }
      switch (m.type) {
        case "batch":
          // Messages the host held together for this turn, in the order sent
          for (const item of m.data.messages) onMessage(item);
          return;
        case "setup":
          // Set Database (Do we need to?)
          ActiveOptions.set("db", m.data.db);
          // Setup Paths
          ActiveOptions.set("__base", m.data.__base);
          // The same in every worker of the host, whenever it was started
          if (m.data.native) ActiveProtocol.setNamespacesWithNative(m.data.native);
          // Extend from Database
          ActiveOptions.extendConfig()
            .then(() => {
              // Setup Processor
              this.setup(m.data);
            })
            .catch((e) => {
              ActiveLogger.fatal(e, "Config Extension Issues");
            });
          break;
        case "hk":
          this.housekeeping(m.data.right ?? Home.right, m.data.neighbourhood);
          break;
        case "tx":
          try {
            ActiveTiming.mark(m.entry.$umid, "worker.recv");
            // Create new Protocol Process object for transaction
            this.protocols[m.entry.$umid] = new ActiveProtocol.Process(
              m.entry,
              Home.host,
              Home.reference,
              Home.right,
              this.db,
              this.dbe,
              this.dbev
            );

            // An unhandled rejection from this transaction's contract code fails it (and no other)
            this.unhandledRejection[m.entry.$umid] = (reason: Error) => {
              // Make sure the object exists
              if (
                this.protocols[m.entry.$umid] &&
                !(this.protocols[m.entry.$umid] as any).unhandled
              ) {
                // Reason should always be an error but checking to prevent cascade of error problems
                ActiveLogger.warn(
                  {
                    name: reason?.name ?? "Unknown",
                    message: reason?.message ?? "Unknown",
                    stack: reason?.stack ?? "Unknown",
                  },
                  "UnhandledRejection - " + m.entry.$umid
                );
                this.unhandled(m.entry, reason);
                // Only call once (TODO remove any)
                (this.protocols[m.entry.$umid] as any).unhandled = true;
              }
            };

            // Unhandled rejections reach this transaction through the one
            // process listener, via this.unhandledRejection.
            this.listenForRejections();

            // Event: Manage Commits
            this.protocols[m.entry.$umid].on("commited", (response: any) => {
              this.committed(m.entry, response);
            });

            // Event: The client can be answered, the transaction carries on ($instant)
            this.protocols[m.entry.$umid].on("answered", () => {
              this.send("answered", { umid: m.entry.$umid, nodes: m.entry.$nodes });
            });

            // Event: Manage Failed
            this.protocols[m.entry.$umid].on("failed", (error: any) => {
              // Clear contract data cache, This should fixed with SPI
              // however it is ineffiecent due to the fact all errors will reset contract data
              // TODO: find better location to catch and throw if its contract data relevent
              // SPI is fixing it, This just makes sure the cache gets cleared.
              // (Maybe the throw at rev check instead on cache will work, as this could cause unnessary fetching)
              const contract = String(m.entry.$tx?.$contract ?? "").substring(0, 64);
              if (this.latestContractData[contract]) {
                this.send("contractData", {
                  contract: contract,
                  data: null,
                });
              }

              this.failed(m.entry, error.error, error.status);
            });

            // Event: Manage broadcast
            this.protocols[m.entry.$umid].on("broadcast", (early) => {
              this.broadcast(m.entry, early);
            });

            // Event: This node refused, the others are told
            this.protocols[m.entry.$umid].on("refused", (record: any) => {
              this.send("refused", { umid: m.entry.$umid, record });
            });

            // Event: Manage Reload Requests
            this.protocols[m.entry.$umid].on("reload", () => {
              this.reloadUp(m.entry.$umid);
            });

            // Disable
            // Event: Manage Throw Transactions
            // this.protocols[m.entry.$umid].on(
            //   "throw",
            //   (response: any) => {
            //     this.throw(m.entry, response);
            //   }
            // );

            // Event: Latest Contract Version
            this.protocols[m.entry.$umid].on(
              "contractLatestVersion",
              (response: { contract: string; file: string }) => {
                if (response) {
                  this.latestContractVersion[response.contract] = response.file;
                  this.send("contractLatestVersion", response);
                }
              }
            );

            // Event: Contract Data
            this.protocols[m.entry.$umid].on(
              "contractData",
              (response: { contract: string; data: any }) => {
                if (response) {
                  this.latestContractData[response.contract] = response.data;
                  this.send("contractData", response);
                }
              }
            );

            // Start the process. Everything it does runs as this transaction, the
            // node's own steps as well as the contract's, so what it leaves
            // unhandled fails this transaction and no other.
            ActiveTiming.mark(m.entry.$umid, "worker.start");
            ActiveProtocol.runAsTransaction(m.entry.$umid, () =>
              this.protocols[m.entry.$umid].start(
                this.latestContractVersion[m.entry.$tx.$contract],
                this.latestContractData[m.entry.$tx.$contract.substring(0, 64)]
              )
            );
          } catch (error) {
            // Fails this transaction and no other
            this.failed(m.entry, error as Error);
          }
          break;
        case "broadcast":
          if (this.protocols[m.data.umid]) {
            // Update Protocol with network values (as this transaction, as start)
            ActiveProtocol.runAsTransaction(m.data.umid, () =>
              this.protocols[m.data.umid].updatedFromBroadcast(m.data.nodes)
            );
          }
          break;
        case "tooFewNodes":
          if (this.protocols[m.data.umid]) {
            ActiveProtocol.runAsTransaction(m.data.umid, () => this.protocols[m.data.umid].endVoteWait(m.data.home));
          }
          break;
        case "destory":
          // Remove protocol from memory.
          this.clear(m.data.umid, m.data.skipTimeout);
          break;
        case "reload":
          this.reloadDown(m.data);
          break;
        case "contractLatestVersion":
          if (m.data.refresh) {
            if (m.data.contract) {
              for (const key of Object.keys(this.latestContractVersion)) {
                if (key === m.data.contract || this.latestContractVersion[key].includes(m.data.contract)) {
                  delete this.latestContractVersion[key];
                }
              }
              ActiveProtocol.Process.clearContractPathCache(m.data.contract);
            } else {
              this.latestContractVersion = {};
              ActiveProtocol.Process.clearContractPathCache();
            }
          }
          if (m.data.contract) {
            this.latestContractVersion[m.data.contract] = m.data.file;
          }
          break;
        case "contractData":
          this.latestContractData[m.data.contract] = m.data.data;
          break;
        default:
          ActiveLogger.fatal(m, "Unknown Processor Call");
      }
      // Check memory usage let host know if its high
      // VM needs improving to release its memory, This is temporary solution to let this process
      // finish and then be swapped out with the waiting one.
      // rss() is a system call and a message arrives for every step of every
      // transaction, so look at most every 100 ms: a worker over the limit is
      // told apart a moment later, and swapped out a moment later.
      // A monotonic clock: the wall clock can step back (NTP, a manual change),
      // and the look would then be skipped for as long as it went back
      const checkedAt = performance.now();
      if (
        !this.maxMemoryReached &&
        checkedAt - this.memoryCheckedAt >= 100 &&
        ((this.memoryCheckedAt = checkedAt), process.memoryUsage.rss() > MAX_MEMORY_MB)
      ) {
        this.maxMemoryReached = true;
        this.send("memory", process.memoryUsage());
      }
    };
    this.handleMessage = onMessage;
    process.on("message", onMessage);
  }

  /**
   * Process Commit Responses back to main thread
   *
   * @private
   * @param {*} entry
   * @param {*} response
   */
  private committed(entry: any, response: any): void {
    // Was it a contract upgrade? (Moved here to not delay cache updates)
    if (entry.$tx.$contract == "contract" && entry.$tx.$entry == "update") {
      // Get input (To get namespace)
      const input = entry.$tx.$i[Object.keys(entry.$tx.$i)[0]];
      // Get Output (contract id)
      const output = Object.keys(entry.$tx.$o)[0];
      // Update parent processor cache
      this.send("contractLatestVersion", {
        contract: output,
        file: `${output}@${input.version}`,
        refresh: true,
      });
      // Implement for labels?
    }

    // Pass back to host to respond. The broadcast of this commit, if one is
    // waiting, goes in the same message (the host sends it first, as it did
    // when it was a message of its own).
    this.send("commited", {
      umid: entry.$umid,
      nodes: entry.$nodes,
      entry: {
        $streams: entry.$streams,
        $territoriality: entry.$territoriality,
        response: entry.response,
      },
      ...this.refusalReason(entry),
      ...this.takeHeldBroadcast(entry.$umid),
    });

    // Clear Early?
    //if (!entry.$broadcast && !response) {
    this.clear(entry.$umid);
    //}
  }

  /**
   * Process failed transactions back to main thread
   *
   * @private
   * @param {*} entry
   * @param {Error} error
   * @param {number} [code] The engine's error code, when it has one
   */
  private failed(entry: any, error: Error, code?: number): void {
    ActiveLogger.debug(error, "TX Failed");
    // Store error
    //entry.$nodes[Home.reference].error = error?.toString();

    if (Home.reference) {
      entry.$nodes ??= {};
      if (entry.$nodes[Home.reference]?.error) {
        entry.$nodes[Home.reference].error = error?.toString();
      } else {
        const refused = entry.$nodes[Home.reference]?.refused;
        entry.$nodes[Home.reference] = {
          vote: false,
          commit: false,
          error: error?.toString(),
          ...(refused ? { refused } : {}),
        };
      }
    }

    // Anything held for the host goes first, as it always did
    this.flushBroadcast(entry.$umid);

    // Pass back to host to respond
    this.send("commited", {
      umid: entry.$umid,
      nodes: entry.$nodes,
      ...(code ? { code } : {}),
      ...this.refusalReason(entry),
    });

    if (!entry.$broadcast) {
      this.clear(entry.$umid);
    }
  }

  /**
   * Why this node did not commit it, for the host alone: never in $nodes,
   * which the other nodes are sent. Nothing for one without an error here.
   * One whose contract left a rejection unhandled ends when its time runs out.
   *
   * @private
   * @param {*} entry
   */
  private refusalReason(entry: any): { reason?: ActiveProtocol.RefusalReason } {
    if (!entry.$nodes?.[Home.reference]?.error) return {};
    const protocol = this.protocols[entry.$umid];
    const reason = protocol?.refusalReason;
    const unhandled = (protocol as any)?.unhandled && (!reason || reason === "timeout");
    return { reason: unhandled ? "contract" : reason ?? "other" };
  }

  /**
   * Process broadcast request back to main thread
   *
   * @private
   * @param {*} entry
   */
  private broadcast(entry: any, early = false): void {
    // Telling the other nodes about a transaction, or about our vote, is what
    // lets them commit, so it goes at once. The broadcast of our own commit is
    // announced in the very next step by the "commited" message, and the host
    // does the same two things for either, so the pair travels as one message.
    // It is held only to the end of the current synchronous step.
    if (
      !early &&
      Home.reference &&
      entry.$nodes?.[Home.reference]?.commit === true
    ) {
      this.flushBroadcast(entry.$umid);
      this.heldBroadcasts.set(entry.$umid, { nodes: entry.$nodes, revs: entry.$revs });
      queueMicrotask(() => this.flushBroadcast(entry.$umid));
      return;
    }
    this.sendBroadcast(entry.$umid, entry.$nodes, entry.$revs, early);
  }

  /**
   * What a commit message adds when a broadcast of the commit was waiting for
   * it: the flag, and the revisions the broadcast would have carried (the host
   * takes those from whichever message first has them)
   *
   * @private
   * @param {string} umid
   */
  private takeHeldBroadcast(umid: string): { broadcast?: true; revs?: any } {
    const held = this.heldBroadcasts.get(umid);
    if (!held) return {};
    this.heldBroadcasts.delete(umid);
    return { broadcast: true, revs: held.revs };
  }

  /**
   * A broadcast that was held and not taken by a commit message goes now
   *
   * @private
   * @param {string} umid
   */
  private flushBroadcast(umid: string): void {
    const held = this.heldBroadcasts.get(umid);
    if (!held) return;
    this.heldBroadcasts.delete(umid);
    this.sendBroadcast(umid, held.nodes, held.revs, false);
  }

  private sendBroadcast(umid: string, nodes: any, revs: any, early: boolean): void {
    // Pass back to host to respond
    this.send("broadcast", {
      umid,
      nodes,
      revs,
      early,
    });
  }

  /**
   * Process reload requests back to main thread
   *
   * @private
   * @param {string} umid
   */
  private reloadUp(umid: string): void {
    this.send("reload", {
      umid,
    });
  }

  /**
   * Reload the configuration
   *
   * @private
   */
  private reloadDown(data: any) {
    try {
      // Re-read config.json to capture any live updates (such as "build" number)
      ActiveOptions.parseConfig();
      ActiveLogger.enableDebug = ActiveOptions.get<boolean>("debug", false);
    } catch (e) {
      ActiveLogger.error(e, "Child process failed to re-parse config.json");
    }

    // Reload Neighbourhood
    ActiveOptions.extendConfig()
      .then((config: any) => {
        if (config.neighbourhood) {
          ActiveLogger.debug(config.neighbourhood, "Reset Request");
          Home.reference = data.reference;
          this.housekeeping(data.right, data.neighbourhood);
        }
      })
      .catch((e: any) => {
        ActiveLogger.info(e, "Failed to reload Neighbourhood");
      });
  }

  /**
   * Process unhandledrejections back to main thread
   *
   * @private
   * @param {*} entry
   * @param {Error} error
   */
  private unhandled(entry: any, error: Error): void {
    //ActiveLogger.warn(error, "UnhandledRejection - " + entry.$umid);
    // Store error (if we can)
    let recoverable = false;
    if (entry.$nodes) {
      const errMsg =
        "(Unhandled Contract Error) " + JSON.stringify(error || "unknown");
      // unhandled may happen before object created
      if (Home.reference) {
        recoverable = true;
        if (entry.$nodes[Home.reference]?.error) {
          entry.$nodes[Home.reference].error = errMsg;
        } else {
          entry.$nodes[Home.reference] = {
            vote: false,
            commit: false,
            error: errMsg,
          };
        }
      } else {
        // Reference has been lost (Processor crashing?)
        // Lets use random placeholder to attempt to store the data
        entry.$nodes[`NoRef-${(+new Date()).toString(36).slice(-5)}`] = {
          vote: false,
          commit: false,
          error: errMsg,
        };
      }
    }

    // Pass back to host to respond
    this.send("unhandledrejection", {
      umid: entry.$umid,
      nodes: entry.$nodes,
      recoverable,
    });

    if (!entry.$broadcast) {
      this.clear(entry.$umid);
    }
  }

  /**
   * Handle communications back to the main thread
   *
   * @private
   * @param {string} type
   * @param {unknown} data
   */
  private send(type: string, data: unknown): void {
    const message = { type, data };
    const closed = (e: Error | null) => {
      // Most likely channel has been closed.
    };
    try {
      (process as any)?.send(message, closed);
    } catch (error) {
      // The binary encoding (ipcSerialization) refuses what JSON would have
      // dropped; send it as JSON would have. Nothing else is caught here.
      if (!isCloneError(error)) throw error;
      (process as any)?.send(jsonCopy(message), closed);
    }
  }

  /**
   * Memory Management
   *
   * @private
   * @param {string} umid
   */
  private clear(umid: string, skipTimeout = false): void {
    const clear = () => {
      ActiveLogger.debug("Removing from memory : " + umid);
      // Clear Listners & Destory Early
      if (this.protocols[umid]) {
        this.protocols[umid].destroy(umid);
        this.protocols[umid].removeAllListeners();
        // Clear
        delete this.protocols[umid];
      }

      // No longer need to handle unhandled rejections
      if (this.unhandledRejection[umid]) {
        delete this.unhandledRejection[umid];
      }
    };
    if (skipTimeout) {
      clear();
    } else {
      // TODO 5000 maybe not long enough or actually to long this set for testing with commit pre postprocessing
      setTimeout(() => {
        clear();
      }, 5000);
    }
  }

  /**
   * One listener for every transaction in flight, not one added and removed
   * per transaction (thousands live at once under load, each add/remove
   * walking the list). A rejection reaches only the transaction whose
   * contract code it came from.
   */
  private listenForRejections(): void {
    if (this.unhandledRejectionListening) return;
    this.unhandledRejectionListening = true;
    process.on("unhandledRejection", (reason: Error) => {
      // Read first, in the context Node runs this listener in: the rejection's
      const umid = ActiveProtocol.transactionOfRejection();
      // Most often a contract's: never a code in a JSON log line
      JsonLog.fromContract(reason);
      // Handled as the node, not inside the context of the code that rejected: the reason itself stays marked
      JsonLog.asNode(() => this.onRejection(reason, umid));
    });
  }

  private onRejection(reason: Error, umid?: string): void {
    const handler = umid === undefined ? undefined : this.unhandledRejection[umid];
    if (!handler) {
      // Nothing to blame: not from a transaction's work (its contract's or the
      // node's), or from a transaction that has finished. Other transactions had no part in it, so
      // none is failed. A contract that left its own phase unsettled this
      // way still fails it, by the phase timeout. Say so rather than swallow it,
      // and let the host count it (the node's status shows the count).
      this.unattributedRejections++;
      ActiveLogger.error(
        reason,
        (umid === undefined
          ? "UnhandledRejection (not from a transaction's work)"
          : `UnhandledRejection (transaction ${umid} no longer in flight)`) +
          ` - ${this.unattributedRejections} in this worker`
      );
      // Only in a worker: with no host to tell (process.send is missing), the log line is all
      if (typeof (process as any).send === "function") this.send("unattributedRejection", { umid: umid ?? null });
      return;
    }
    try {
      handler(reason);
    } catch (error) {
      ActiveLogger.error(error, "UnhandledRejection handler failed");
    }
  }

  /**
   * Process setup of the processor from main thread
   *
   * @private
   * @param {ISetup} setup
   */
  private setup(setup: ISetup) {
    // Manage False postive warnings.
    // Find alternative way to capture rejections per message
    // Create connection string
    this.db = new ActiveDSConnect(setup.db.url + "/" + setup.db.database);

    // Create connection string
    this.dbe = new ActiveDSConnect(setup.db.url + "/" + setup.db.error);

    // Create connection string
    this.dbev = new ActiveDSConnect(setup.db.url + "/" + setup.db.event);

    // Setup Home
    this.makeHome(setup);

    // Create default house keeping
    this.housekeeping(setup.right, setup.neighbours ?? (setup as any).neighbourhood);
    ActiveLogger.info("Processor Setup Complete");

    // Let main thread know we are ready
    this.send("ready", {
      pid: process.pid,
    });

    // Run what came in before this was done, in order
    this.isSetUp = true;
    const held = this.heldUntilSetup;
    this.heldUntilSetup = [];
    if (held.length) {
      ActiveLogger.info(`Processor running ${held.length} message(s) that arrived before its setup was done`);
      for (const m of held) this.handleMessage(m);
    }
  }

  /**
   * Setup minimum home
   *
   * @private
   * @param {IMakeHome} { reference, self, pubPem, privPem }
   */
  private makeHome({ reference, self, pubPem, privPem }: IMakeHome) {
    Home.reference = reference;
    Home.host = self;
    Home.publicPem = pubPem;
    Home.identity = new ActiveCrypto.KeyPair("rsa", privPem);
    // Votes and commits are signed with the node key from build 40300. Set
    // here, where the identity is made, because housekeeping only gets a
    // neighbourhood on later messages and a transaction can arrive first.
    ActiveProtocol.Attestation.key = Home.identity;
    // The optional Ed25519 attestation key kept beside the identity. It signs
    // only while the neighbourhood lists it (Attestation.signer()).
    ActiveProtocol.Attestation.useIdentityFile(
      ActiveOptions.get("identity", "./.identity")
    );
  }

  /**
   * Keep home tidy with communication path
   *
   * @private
   * @param {*} right
   * @param {{ [reference: string]: { graceStop: boolean } }} [neighbours]
   */
  private housekeeping(
    right: any,
    neighbours?: { [reference: string]: { graceStop: boolean } }
  ) {
    // TODO if bundle we need to send it before rewriting this?
    // Create new right neighbour with identity if known
    Home.right = new Neighbour(
      right.host,
      right.port,
      right.isHome,
      right.identity
        ? new ActiveCrypto.KeyPair(right.identity.type, right.identity.pem)
        : undefined
    );

    // Are we updating the neighbourhood?
    if (neighbours) {
      this.neighbourhood = neighbours;
      // Nodes removed by a reload stay in the list with graceStop set
      ActiveProtocol.Process.setMembers(
        Object.keys(neighbours).filter((ref) => !neighbours[ref]?.graceStop)
      );
    }
  }
}

// Start Processor
new Processor();
