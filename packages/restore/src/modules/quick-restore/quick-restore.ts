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

import { ActiveLogger } from "@activeledger/activelogger";
import { Provider } from "../provider/provider";
import { ActiveNetwork } from "@activeledger/activenetwork";
import {
  IStreamInformation,
  INetworkData,
  IRestoreStream,
  IKnockData,
  IConsensusData,
  IBaseData,
  INeighbourhood
} from "../../interfaces/quick-restore.interface";
import { Helper } from "../helper/helper";
import { Contract } from "../contract/contract";
import { Throttle } from "../helper/throttle";
import { SyncContext, idCheckMode, walkUmidHistory, bulkWriteFailed, postIndexRow, readHeld, writeMissing, STORE_TIMEOUT_S } from "@activeledger/activesync";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";

/** How many times a stream is asked for before it is reported as not restored */
const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_MS = 500;
/** How often, in streams, progress is logged */
const PROGRESS_EVERY = 500;
/** Most stream ids read from one neighbour (restore.maxStreams) */
const MAX_LISTED_STREAMS = 10000000;
/** The history pass goes the whole way back, and a pause between network hops keeps it gentle */
const HISTORY_WALK_LIMIT = 1000000;
const HISTORY_HOP_DELAY_MS = 50;
/** Index rows that fail one after another before the events database is given up on */
const ROW_GIVE_UP = 3;

/**
 * Perform a full restore on a nodes database
 *
 * @export
 * @class QuickRestore
 */
export class QuickRestore {
  /** A neighbour's stream list was longer than restore.maxStreams */
  private listCut = false;
  /** Restored umids with no index row, and how many of the last ones failed in a row */
  private rowsMissing = 0;
  private rowsFailing = 0;
  /** Contract events of restored umids that were not saved */
  private eventsMissing = 0;

  /**
   * Creates an instance of QuickRestore.
   */
  constructor() {
    // A full restore is a job, not a service: when it is done the process
    // ends, with a failing code if it could not do what was asked.
    this.runQuickFullRestore().then((ok) => {
      // A moment is left for the last log line to be written
      setTimeout(() => process.exit(ok ? 0 : 1), 200);
    });
  }

  /**
   * Check that a node is not this one
   *
   * @private
   */
  private isNotThisNode = (node: string) =>
    node !== ActiveNetwork.Home.reference;

  /**
   * Run the restoration process
   *
   * @private
   * @returns {Promise<void>}
   */
  private async runQuickFullRestore(): Promise<boolean> {
    if (
      ActiveOptions.get<boolean>("skip-history", false) &&
      ActiveOptions.get<boolean>("history-only", false)
    ) {
      ActiveLogger.error(
        "--skip-history and --history-only together leave nothing to do"
      );
      return false;
    }

    // Writes to a database nobody is serving fail without a word, so the
    // restore would report success having written nothing
    try {
      // A request to a database nobody is serving does not throw, it comes
      // back empty, so an answer with no rows is the thing to look for
      const probe = await Provider.database.allDocs({ limit: 1 });
      if (!probe || !Array.isArray(probe.rows)) throw new Error("no answer");
    } catch {
      ActiveLogger.error(
        "The node's database cannot be reached. Start the node (or its database with activeledger --db-only) and run the restore again"
      );
      return false;
    }

    const preparePromise = (node: string) =>
      this.getRebuildData(neighbourhood[node]);

    const startTime = Date.now();

    ActiveLogger.info("Starting Quick Full Restore");

    const neighbourhood: INeighbourhood = Provider.network.neighbourhood.get();
    const nodes: string[] = Object.keys(neighbourhood);

    const promises: Promise<IStreamInformation>[] = nodes
      .filter(this.isNotThisNode)
      .map(preparePromise);

    try {
      const streamInformation: IStreamInformation[] = await this.processRebuildPromises(
        promises
      );
      const needed = Helper.votesNeeded();
      if (!Number.isFinite(needed)) {
        // Nothing can be a majority without it, so say why nothing happens
        ActiveLogger.error(
          "consensus.reached is not set in the config file, so no revision can be a majority and nothing will be restored"
        );
      }
      const consensusData: IConsensusData[] = Helper.majority(
        streamInformation,
        needed
      );
      const historyOnly = ActiveOptions.get<boolean>("history-only", false);
      // The state is what the node needs to run, so it comes first. History
      // is a separate run for when the node is back and there is time.
      if (!historyOnly) await this.fetchDocuments(consensusData);
      const duration = Date.now() - startTime;
      ActiveLogger.info(
        historyOnly
          ? "Rebuild skipped (--history-only)"
          : `Rebuild Complete; Duration: ${duration}ms`
      );
      await this.restoreHistory(consensusData);
      const recorded = this.allRecorded();
      if (this.listCut) {
        ActiveLogger.error(
          "Restore incomplete: a neighbour's stream list was longer than restore.maxStreams. Raise it and run the restore again"
        );
        return false;
      }
      return recorded && Number.isFinite(needed);
    } catch (error) {
      ActiveLogger.error(
        error,
        `There was an error running quick full restore: ${
          (error as Error)?.message ?? JSON.stringify(error)
        }`
      );
      this.allRecorded();
      return false;
    }
  }

  /** The events database refused ROW_GIVE_UP rows in a row: it is not written to again in this run */
  private eventsGivenUp(): boolean {
    return this.rowsFailing >= ROW_GIVE_UP;
  }

  /**
   * Write the index row of a umid document this run added, counting the ones
   * that could not be written. A failed row costs its retries, minutes when the
   * store does not answer at all, so after ROW_GIVE_UP in a row no more are
   * tried and the rest are only counted.
   */
  private async indexRow(umid: string): Promise<void> {
    if (!this.eventsGivenUp()) {
      if (await postIndexRow(Provider.eventDatabase, umid)) {
        this.rowsFailing = 0;
        return;
      }
      this.rowsFailing++;
      if (this.eventsGivenUp()) {
        ActiveLogger.error(
          `The events database did not take ${ROW_GIVE_UP} rows in a row, so this run stops writing to it. The restore of the ledger carries on`
        );
      }
    }
    this.rowsMissing++;
  }

  /** True when the events database took every index row and contract event of this run; says how many it did not */
  private allRecorded(): boolean {
    if (this.rowsMissing) {
      ActiveLogger.error(
        `${this.rowsMissing} restored transaction(s) are missing from the node's transaction list (umids): the events database did not take their rows. Run activerestore --umid-list --include-older to add them`
      );
    }
    if (this.eventsMissing) {
      ActiveLogger.error(
        `${this.eventsMissing} contract event(s) of restored transactions were not saved to the events database. Running the restore again does not add them`
      );
    }
    return !this.rowsMissing && !this.eventsMissing;
  }

  /**
   * The last and lowest priority pass: every stream's chain of umids.
   *
   * The node is fully usable before this runs, nothing in operation needs the
   * history. The listing already brought across every umid document a
   * majority holds; this finds the ones it could not, walking each stream's
   * chain back from the umid its meta names and fetching any that is missing
   * from the neighbours' best-supported answer. A chain stops where a umid
   * has no `prev` (older transactions), which is the start as far as the
   * ledger can tell.
   *
   * Throttled like the rest, and safe to stop: a rerun reads what it holds
   * and fetches only what is still missing. `restore.history: false` or
   * `--skip-history` leaves it out.
   *
   * @private
   * @param {IConsensusData[]} consensusData
   * @returns {Promise<void>}
   */
  private async restoreHistory(consensusData: IConsensusData[]): Promise<void> {
    const section = ActiveOptions.get<any>("restore", {});
    if (
      section?.history === false ||
      ActiveOptions.get<boolean>("skip-history", false)
    ) {
      ActiveLogger.info("History pass skipped");
      return;
    }
    const given = section?.history && typeof section.history === "object" ? section.history : {};
    if (!Number.isFinite(given.minAgree) && !Number.isFinite(Helper.votesNeeded())) {
      ActiveLogger.error(
        "consensus.reached is not set in the config file, so the history pass has no bar to hold documents to and was skipped"
      );
      return;
    }
    const ctx: SyncContext = {
      store: Provider.database,
      events: {
        // Contract events only, the rows go through indexRow
        post: async (doc) => {
          let answer: any = null;
          try {
            if (!this.eventsGivenUp()) {
              answer = await Provider.eventDatabase.post(doc, STORE_TIMEOUT_S);
            }
          } finally {
            if (bulkWriteFailed(answer)) this.eventsMissing++;
          }
          return answer;
        },
      },
      peers: {
        umid: (umid: string) =>
          Provider.network.neighbourhood.knockAll(`umid/${umid}`, null, true),
      },
      walkLimit: Number.isFinite(given.walkLimit) ? given.walkLimit : HISTORY_WALK_LIMIT,
      hopDelayMs: Number.isFinite(given.hopDelayMs) ? given.hopDelayMs : HISTORY_HOP_DELAY_MS,
      continuePastHeld: true,
      indexRow: (umid) => this.indexRow(umid),
      // The same bar SPI and the state pass use, unless the config sets one
      minAgree: Number.isFinite(given.minAgree) ? given.minAgree : Helper.votesNeeded(),
      idCheck: idCheckMode(
        ActiveOptions.get<number>("build", 0),
        ActiveOptions.get<any>("security", {})
      ),
    };
    const throttle = Throttle.fromConfig(
      section,
      ActiveOptions.get<boolean>("fast", false)
    );

    const streams = consensusData.filter(
      (c) => QuickRestore.isStateDocument(c.stream) && c.stream.indexOf(":") === -1
    );
    ActiveLogger.info(`History pass: ${streams.length} stream(s)`);
    const started = Date.now();
    let recovered = 0;
    const incomplete: string[] = [];

    for (let i = 0; i < streams.length; i++) {
      const id = streams[i].stream;
      if (i && i % PROGRESS_EVERY === 0) {
        ActiveLogger.info(`History progress: ${i}/${streams.length} (${recovered} umid(s) recovered)`);
      }
      let umid: string | undefined;
      try {
        umid = (await readHeld(Provider.database, `${id}:stream`))?.umid;
      } catch (error) {
        incomplete.push(`${id} (${(error as Error).message})`);
        continue;
      }
      if (!umid) continue;

      const fetchStarted = Date.now();
      try {
        const walk = await walkUmidHistory(ctx, id, umid);
        recovered += walk.recovered.length;
        if (!walk.complete) incomplete.push(`${id} (${walk.stoppedAt})`);
        // Only a walk that went to the network is worth pausing for
        if (walk.recovered.length) {
          await throttle.wait();
          throttle.record(Date.now() - fetchStarted);
        }
      } catch (error) {
        incomplete.push(`${id} (${(error as Error)?.message ?? "failed"})`);
      }
    }

    ActiveLogger.info(
      `History Complete; Duration: ${Date.now() - started}ms; ${recovered} umid(s) recovered`
    );
    if (incomplete.length) {
      ActiveLogger.warn(
        `${incomplete.length} stream(s) have a chain that could not be completed, e.g. ${incomplete.slice(0, 3).join("; ")}`
      );
    }
  }

  /**
   * Fetch data from around the network
   *
   * @private
   * @param {*} consensusData
   * @returns {Promise<void>}
   */
  private fetchDocuments(consensusData: IConsensusData[]): Promise<void> {
    const streamData = (data: IConsensusData) =>
      Provider.network.neighbourhood.knockAll(
        "stream",
        { $stream: data.stream, $rev: data.revision },
        true
      );

    return new Promise(async (resolve, reject) => {
      try {
        Helper.output("Fetch documents: Conesensus data", consensusData);
        const contracts: unknown[] = [];
        const unrestored: string[] = [];
        const throttle = Throttle.fromConfig(
          ActiveOptions.get<any>("restore", {}),
          ActiveOptions.get<boolean>("fast", false)
        );
        let held = 0;
        let fetched = 0;

        for (let i = consensusData.length; i--; ) {
          const activity = consensusData[i];
          const done = consensusData.length - i;
          if (done % PROGRESS_EVERY === 0) {
            ActiveLogger.info(
              `Restore progress: ${done}/${consensusData.length} (${fetched} fetched, ${held} already held)`
            );
          }

          // Already here at the revision the network agreed on: nothing to
          // fetch. A contract stream still has its files rebuilt, from the
          // copy this node holds.
          const local = await Provider.database.get(activity.stream).catch(() => null);
          if (local && local._rev === activity.revision) {
            held++;
            if (
              typeof local._id === "string" &&
              QuickRestore.isStateDocument(local._id) &&
              local.namespace &&
              local.contract &&
              local.compiled
            ) {
              contracts.push(local);
            }
            continue;
          }

          await throttle.wait();
          const fetchStarted = Date.now();
          ActiveLogger.info(`[Fetching] ${activity.stream}`);
          // Under load a neighbour can fail to answer, and every answer
          // being unusable used to skip the stream without a word. Ask
          // again, and say so when it still cannot be had.
          let networkData: INetworkData = { documents: [] };
          for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
            const answers = await streamData(activity).catch(() => []);
            networkData = await this.handleNetworkData(answers, activity);
            if (networkData.documents.length) break;
            if (attempt < FETCH_ATTEMPTS) {
              await new Promise((r) => setTimeout(r, FETCH_RETRY_MS * attempt));
            }
          }
          if (!networkData.documents.length) {
            unrestored.push(activity.stream);
            ActiveLogger.error(
              `[Not restored] ${activity.stream} at ${activity.revision}: ${
                networkData.reason ?? "no neighbour supplied it"
              } after ${FETCH_ATTEMPTS} attempts`
            );
            continue;
          }
          ActiveLogger.info(`[Fetching Complete] ${activity.stream}`);
          await this.uploadData(networkData);
          fetched++;
          throttle.record(Date.now() - fetchStarted);
          contracts.push(...(networkData.contracts || []));
        }

        // A contract's source lives in the umid of the transaction that
        // deployed it, which is a document of its own. Rebuilding as each
        // stream arrived worked only when that umid happened to be restored
        // first, so on an empty database it depended on the order of the
        // streams. Every document is written by now.
        for (const contract of contracts) {
          await Contract.rebuild(contract);
        }

        ActiveLogger.info(
          `Restored ${fetched} stream(s); ${held} already held at the network's revision`
        );

        if (unrestored.length) {
          ActiveLogger.error(
            `${unrestored.length} stream(s) could not be restored, run the restore again to retry them`
          );
        }

        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Write one restored document, choosing the write mode from what this
   * node currently holds.
   *
   * - absent locally: new_edits:false, which is the only mode that keeps
   *   the network's revision on a create (new_edits:true would mint a
   *   fresh "1-<md5>" and leave this node claiming position 1 for a
   *   stream the rest of the network has at position 39).
   * - present but on a different revision: new_edits:true + force_rev, the
   *   only combination levelme allows to overwrite a divergent document.
   * - already in agreement: nothing to do.
   *
   * @private
   * @static
   * @param {IBaseData} doc
   * @returns {Promise<boolean>} true if the document was missing and is now added
   */
  /** A state document: not a stream meta, umid or design document */
  private static isStateDocument(id: string): boolean {
    return (
      id.indexOf(":stream") === -1 &&
      id.indexOf(":umid") === -1 &&
      id.indexOf("_design") === -1
    );
  }

  private static async adoptDocument(doc: IBaseData): Promise<boolean> {
    // Rejects when the store gives no answer, which is not "missing"
    const local: { _rev?: string } | undefined = await readHeld(
      Provider.database,
      doc._id
    );

    if (!local || !local._rev) {
      await writeMissing(Provider.database, doc);
      return true;
    }

    if (local._rev !== doc._rev) {
      ActiveLogger.warn(
        `[Diverged] ${doc._id} local ${local._rev} -> network ${doc._rev}`
      );
      QuickRestore.assertWritten(
        doc,
        await Provider.database.bulkDocs([doc], {
          new_edits: true,
          force_rev: doc._rev
        })
      );
    }
    return false;
  }

  /**
   * The store reports a failed write as {ok:false} or {} rather than by
   * throwing. Treat that as the failure it is, the same as a thrown error.
   */
  private static assertWritten(doc: IBaseData, written: unknown): void {
    if (bulkWriteFailed(written)) {
      throw new Error(`Write of ${doc._id} was not confirmed by the store`);
    }
  }

  /**
   * Upload the data to the database
   *
   * @private
   * @param {INetworkData} networkData
   * @returns {Promise<void>}
   */
  private uploadData(networkData: INetworkData): Promise<void> {
    return new Promise(async (resolve, reject) => {
      Helper.output("Processing Network Data", networkData);

      try {
        // Written one document at a time, and with the write mode chosen
        // per document, because the two cases need different modes and
        // force_rev applies to a whole batch rather than per document.
        //
        // A single bulkDocs(docs, { new_edits: false }) could only ever
        // restore documents this node was MISSING. levelme's
        // prepareForWrite() throws "Revision Mismatch" the moment a
        // new_edits:false write meets a local document whose _rev differs,
        // which aborts the batch - so a node holding a present-but-stale
        // (divergent) copy of a stream was never repaired by a full
        // restore, it just logged the failure and moved on. That is the
        // state a node ends up in when it misses a single committed
        // update, and nothing else in the codebase repairs it either
        // (activerestore's interagent only backfills umid documents).
        for (let i = networkData.documents.length; i--;) {
          const doc = networkData.documents[i] as IBaseData;

          // Every :umid document just restored belongs to a transaction
          // this node never ran itself (that's the whole point of a bulk
          // catch-up), so replay whatever events it raised - same
          // reasoning as interagent.ts's per-error insertUmid().
          //
          // Events first, the umid document last. A restore that is stopped
          // part way skips whatever it already holds when it is run again,
          // so the umid document is what says "done": stopped after it, the
          // events would never be replayed. Replaying twice is harmless,
          // each event keeps its own _id.
          const isUmid = doc._id && doc._id.indexOf(":umid") !== -1;
          if (isUmid) {
            const raised = (doc as any).events;
            this.eventsMissing += this.eventsGivenUp()
              ? Array.isArray(raised) ? raised.length : 0
              : await Helper.replayEvents(doc);
          }
          const added = await QuickRestore.adoptDocument(doc);

          // The row the umids listing reads. After the document, and only
          // for one this node did not hold: it is keyed by write time, so
          // writing it again would list the transaction twice.
          if (isUmid && added) {
            await this.indexRow(doc._id.replace(":umid", ""));
          }
        }
      } catch (error) {
        ActiveLogger.error(
          "Error occurred in processNetworkData: Uploading documents to database"
        );
        return reject(error);
      }

      resolve();
    });
  }

  /**
   * Process the data, rebuild contracts, add volatiles
   *
   * @private
   * @param {Promise<unknown>[]} promises
   * @returns {Promise<INetworkData>}
   */
  private async handleNetworkData(
    activityData: any,
    wanted: IConsensusData
  ): Promise<INetworkData> {
    // A node that does not hold the stream answers with an empty array (or
    // nothing), which has no document in it to adopt. An answer counts only
    // when it is the document asked for at the agreed revision.
    const hasNotErrored = (data: IBaseData) =>
      !!data &&
      typeof data._id === "string" &&
      !data.error &&
      data._id === wanted.stream &&
      data._rev === wanted.revision;

    const isNotStreamOrUmid = (data: IBaseData) =>
      data._id.indexOf(":stream") === -1 &&
      data._id.indexOf(":umid") === -1 &&
      data._id.indexOf("_design") === -1;

    const hasRequiredData = (data: IBaseData) =>
      !!(data.namespace && data.contract && data.compiled);

    const documents: unknown[] = [];
    const contracts: unknown[] = [];

    // Identical answers are grouped, and the document is taken only when as
    // many neighbours as a vote needs gave the same one
    const grouped = new Map<string, { count: number; doc: IBaseData }>();
    const answers = Array.isArray(activityData) ? activityData : [];
    for (let r = answers.length; r--; ) {
      const data: IBaseData = answers[r] as IBaseData;
      if (hasNotErrored(data)) {
        const hash = ActiveCrypto.Hash.getHash(ActiveCrypto.canonicalJson(data));
        const group = grouped.get(hash);
        group ? group.count++ : grouped.set(hash, { count: 1, doc: data });
      }
    }

    if (!grouped.size) {
      return { documents, contracts };
    }

    const [best, second] = [...grouped.values()].sort((a, b) => b.count - a.count);
    const answered = [...grouped.values()].reduce((n, g) => n + g.count, 0);
    // With two or more answers, one alone is never enough
    const needed = Math.max(Helper.votesNeeded(), answered >= 2 ? 2 : 1);
    if (best.count < needed) {
      return {
        documents,
        contracts,
        reason: `${best.count} neighbour(s) gave the same document, ${needed} needed`,
      };
    }
    if (second && second.count >= best.count) {
      return {
        documents,
        contracts,
        reason: `as many neighbours gave another document (${best.count} each)`,
      };
    }

    const data = best.doc;
    documents.push(data);
    if (isNotStreamOrUmid(data)) {
      hasRequiredData(data)
        ? contracts.push(data)
        : Helper.output("Data does not have required fields", data);
    }

    return { documents, contracts };
  }

  /**
   * Process the data rebuild promises and clean the returned data.
   *
   * @private
   * @param {Promise<IStreamInformation>[]} promises
   * @returns {Promise<IStreamInformation[]>}
   */
  private processRebuildPromises(
    promises: Promise<IStreamInformation>[]
  ): Promise<IStreamInformation[]> {
    const streamDataCorrect = (data: IStreamInformation) =>
      !!data;

    return new Promise(async (resolve, reject) => {
      try {
        const streamInformation = await Promise.all(promises);
        const cleanedStreamInformation = streamInformation.filter(
          streamDataCorrect
        );

        Helper.output("cleanedStreamInformation", cleanedStreamInformation);

        Object.keys(cleanedStreamInformation).length > 0
          ? resolve(cleanedStreamInformation)
          : reject("No data to process");
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Get the data needed for the rebuild from the network
   *
   * @private
   * @param {ActiveNetwork.Neighbour} node
   * @returns {(Promise<IStreamInformation>)}
   */
  private getRebuildData(
    node: ActiveNetwork.Neighbour
  ): Promise<IStreamInformation> {
    return new Promise(async (resolve, reject) => {
      let streams: IRestoreStream[] = [];
      let knockResults: IKnockData = {} as IKnockData;

      // We need to loop here to get additional streams (limit of 500 - N).
      // Each page has to start after the last id of the one before, and no
      // more than restore.maxStreams ids are read from one neighbour.
      const configured = ActiveOptions.get<any>("restore", {})?.maxStreams;
      const maxStreams =
        Number.isFinite(configured) && configured > 0 ? configured : MAX_LISTED_STREAMS;
      try {
        let start = "";
        do {
          knockResults = await node.knock("all/" + start);
          const page = Array.isArray(knockResults?.data) ? knockResults.data : [];
          if (!page.length) break;
          const last = page[page.length - 1]?.id;
          if (typeof last !== "string" || last === start) {
            ActiveLogger.warn(
              `[${node.reference}] stream list did not move past ${JSON.stringify(start)}, stopped there`
            );
            break;
          }
          // push (not [...streams, ...knockResults.data]) - the spread
          // re-copied every already-fetched stream on every page of this
          // loop, an O(n^2) cost across the whole ledger on a full
          // bootstrap restore.
          streams.push(...page.slice(0, maxStreams - streams.length));
          ActiveLogger.info(
            "[" + node.reference + "]Running Total: " + streams.length
          );
          if (streams.length >= maxStreams) {
            this.listCut = true;
            ActiveLogger.error(
              `[${node.reference}] stream list stopped at restore.maxStreams (${maxStreams}): streams past it are not restored`
            );
            break;
          }
          start = last;
        } while (true);
      } catch (error) {
        ActiveLogger.error(
          "An error occured in getRebuildData: node.knock('all')"
        );
        reject(error);
      }

      streams.length > 0
        ? resolve({
            reference: node.reference,
            streams
          })
        : reject("No Data");
    });
  }
}
