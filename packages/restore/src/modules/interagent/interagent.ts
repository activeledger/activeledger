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

import { Provider } from "../provider/provider";
import { Helper } from "../helper/helper";
import {
  IChangeDocument,
  IResponse,
} from "../../interfaces/document.interfaces";
import { ActiveLogger } from "@activeledger/activelogger";
import { ErrorCodes } from "./error-codes.enum";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveOptions } from "@activeledger/activeoptions";
import { WRITE_TIMEOUT_S, confirmWrite } from "@activeledger/activeutilities";
import { answersForId, idCheckMode, postIndexRow, readHeld, writeMissing } from "@activeledger/activesync";

const REMOVE_CACHE_TIMER = 5 * 60 * 1000;

/**
 * When no neighbour can supply a umid yet (they may be too new to hold it, or
 * still committing it) the error document is kept and tried again later. Waits
 * before each retry, the last one repeating, and how many tries are made
 * before giving up and archiving the document as failed.
 */
export const RETRY_WAIT_MS = [5000, 15000, 60000, 300000, 900000];
export const RETRY_MAX_ATTEMPTS = 10;

/**
 * Interagent that listens for error events and attempts to fix them
 *
 * @export
 * @class Interagent
 */
export class Interagent {
  private errorCodes = [
    ErrorCodes.StreamNotFound,
    //ErrorCodes.StateNotFound,
    //ErrorCodes.VoteFailedNetworkOk,
    //ErrorCodes.InternalBusyLocked,
    //ErrorCodes.StreamPositionIncorrect,// never came
    //ErrorCodes.ReadOnlyStreamNotFound,
    //ErrorCodes.NodeFinalReject, // They voted no as their data was different?
    //ErrorCodes.FailedToSave, // We do position incorrect fix real time
    //ErrorCodes.Unknown,
    //ErrorCodes.FailedToGetResponse,
  ];

  private skippedErrorInterval: Function;

  /**
   * Sometimes multiple entries occur, This will filter them out
   *
   * @private
   * @type {{
   *     [index:string]: Date;
   *   }}
   */
  // private processedUmid: {
  //   [index: string]: Date;
  // } = {};

  /**
   * Creates an instance of Interagent.
   */
  constructor() {
    // Routine check for any documents missed due to restarts
    this.skippedErrorInterval = async () => {
      try {
        await this.skippedChecker();
      } catch (error) {
        ActiveLogger.error(error, "Skipped Error Checker");
      } finally {
        setTimeout(() => {
          this.skippedErrorInterval();
        }, 5000);
      }
    }; //300000

    ActiveLogger.info("Interagent Started");
    // Start up delay
    setTimeout(() => {
      ActiveLogger.info("Interagent Starting Error Checker");
      this.skippedErrorInterval();
      //this.timerUnCache();
    }, 5000);
  }

  /**
   * Get documents that are pending to be checked
   *
   * @private
   */
  private async skippedChecker() {
    // Get any existing error documents
    const docs = await Provider.errorDatabase.allDocs({
      include_docs: true,
      limit: 200,
    });

    if (docs?.rows.length) {
      ActiveLogger.info(`Interagent Checking ${docs.rows.length} Documents`);
      // Provider.errorFeed.pause();
      for (let i = docs.rows.length; i--; ) {
        const doc = docs.rows[i];
        try {
          // If doc has been processed just move
          if (doc.processed) {
            await this.archive(doc);
          } else if (doc.nextAttemptAt > Date.now()) {
            // Waiting out a back-off after nobody could supply its umid
            continue;
          } else {
            await this.processDocument(doc);
          }
        } catch (error) {
          // Still there, so the next pass takes it again. The others go on
          ActiveLogger.error(`Error Document ${doc._id} not finished: ${(error as Error)?.message ?? error}`);
        }
      }
      // Provider.errorFeed.resume();
    }
  }

  /**
   * Does the transaction have an error code
   *
   * @private
   */
  private hasErrorCode = (changeDoc: any) =>
    this.errorCodes.indexOf(changeDoc.code) !== -1;

  /**
   * Handle a document not having the processed flag
   *
   * @private
   */
  private async processDocument(changeDoc: any): Promise<void> {
    // A position error is recorded and kept, and that is ALL restore does
    // with it.
    //
    // Repairing the stream from here is not restore's job and cannot safely
    // be made so. This process writes to the store over HTTP and takes no
    // part in the Locker protocol that serialises transactions against a
    // stream, so any write it made could land on top of a transaction
    // committing on this node at that moment - silently, because force_rev
    // checks nothing. That is why restore only ever adds documents it does
    // not have (missing umids) rather than overwriting ones it does.
    //
    // Correcting a divergent stream belongs to SPI, in the network layer,
    // which runs inside the transaction's own lifecycle and abstains when
    // any node reports the stream locked. Archiving the document here gives
    // an operator a durable record that this node disagreed, without
    // restore acting on it.
    if (changeDoc.code === ErrorCodes.StreamPositionIncorrect) {
      ActiveLogger.warn(
        `Node holds ${changeDoc.umid}'s streams at a revision the network rejected - left for SPI`
      );
      return await this.setProcessed(changeDoc, true);
    }

    // Check the error codes
    if (
      this.hasErrorCode(changeDoc) // &&
      //!this.processedUmid[changeDoc.umid]
      //changeDoc.reason.indexOf("Stream Position") === -1
    ) {
      ActiveLogger.info(
        `Processing Error Document ${changeDoc._id} with umid ${changeDoc.umid}`
      );
      // Make sure we don't have it

      let missing: boolean;
      try {
        missing = await this.verifyUmidNotFound(changeDoc.umid);
      } catch (error) {
        ActiveLogger.error(error, `UMID ${changeDoc.umid} could not be looked up`);
        return await this.retryLater(changeDoc);
      }
      if (missing) {
        ActiveLogger.info(`UMID ${changeDoc.umid} not found lets fetch it`);

        // Only want to create umids here
        const responses: IResponse[] =
          await Provider.network.neighbourhood.knockAll(
            `umid/${changeDoc.umid}`,
            null,
            true
          );

        // We need to group the umids and pick the most correct one
        const umids: any = {};

        // Only the document asked for counts
        const answers = answersForId(
          (responses as any[]).filter(
            (response) =>
              response?.umid?.$umid === changeDoc.umid &&
              response._id === `${changeDoc.umid}:umid`
          ),
          changeDoc.umid,
          idCheckMode(
            ActiveOptions.get<number>("build", 0),
            ActiveOptions.get<any>("security", {})
          )
        );
        for (let i = answers.length; i--; ) {
          const response = answers[i];
          const hash = ActiveCrypto.Hash.getHash(
            ActiveCrypto.canonicalJson(response)
          );
          if (!umids[hash]) {
            umids[hash] = {
              count: 1,
              doc: response,
            };
          } else {
            umids[hash].count++;
          }
        }

        // order umids and select top
        const versions = Object.keys(umids);
        if (versions.length) {
          const umidKeys = versions.sort(
            (a, b) => umids[b].count - umids[a].count
          );
          const answered = umidKeys.reduce((n, k) => n + umids[k].count, 0);
          // With two or more answers, one alone is never enough, and a tie
          // between documents takes neither
          const needed = Math.max(Helper.votesNeeded(), answered >= 2 ? 2 : 1);
          const tied = umidKeys.length > 1 && umids[umidKeys[1]].count >= umids[umidKeys[0]].count;
          if (umids[umidKeys[0]].count < needed || tied) {
            ActiveLogger.warn(
              `UMID ${changeDoc.umid}: ${umids[umidKeys[0]].count} neighbour(s) gave the same document, ${needed} needed`
            );
            return await this.retryLater(changeDoc);
          }
          const umidDoc = umids[umidKeys[0]].doc;

          if (umidDoc.umid?.$umid) {
            try {
              await this.insertUmid(umidDoc);
            } catch {
              // Logged there. Not written, so not done
              return await this.retryLater(changeDoc);
            }
            return await this.setProcessed(changeDoc, true);
          } else {
            ActiveLogger.error(`UMID ${changeDoc.umid} not found`);
            return await this.setProcessed(changeDoc, false);
          }
        } else {
          ActiveLogger.error(`UMID ${changeDoc.umid} not found #2`);
          return await this.retryLater(changeDoc);
        }
      } else {
        // Also how a document whose copy failed after its umid was stored comes back
        ActiveLogger.info(`UMID ${changeDoc.umid} already exists`);
        return await this.setProcessed(changeDoc, true);
      }
    }
    return await this.setProcessed(changeDoc, false);
  }

  /**
   * True when the store says it does not hold the umid. Rejects when it gives
   * no answer: fetching one that is held would list it twice.
   *
   * @private
   * @param {*} umid
   */
  private async verifyUmidNotFound(umid: any): Promise<boolean> {
    return !(await readHeld(Provider.database, umid + ":umid"));
  }

  /**
   * Insert the UMID into the database
   *
   * @private
   * @param {*} umidDoc
   */
  private insertUmid(umidDoc: any): Promise<void> {
    return new Promise(async (resolve, reject) => {
      if (umidDoc) {
        try {
          // Save umids to database
          await writeMissing(Provider.database, umidDoc);
          // Keyed by write time, so the umid is "out of order" but normally
          // ahead of a parser reading on from its last row. A row that cannot
          // be written is logged there: the umid document is held by now, so
          // failing here would only lose its events too.
          if (await postIndexRow(Provider.eventDatabase, umidDoc.umid.$umid)) {
            ActiveLogger.info(`UMID Added ${umidDoc._id}`);
          }

          // This node never ran this transaction's own commit() itself
          // (that's why it needed restoring), so its own events database
          // would otherwise never see whatever this transaction's
          // contract raised - replay them now they're here.
          await Helper.replayEvents(umidDoc);

          resolve();
        } catch (error) {
          ActiveLogger.info(
            error || umidDoc,
            `Adding UMID failed ${umidDoc._id}`
          );
          reject(error);
        }
      } else {
        resolve();
      }
    });
  }

  /**
   * Nobody could supply the umid this time, or the store did not take it. Keep the error document and try
   * again after a longer wait each time, so a umid the neighbours only get a
   * little later is still picked up, without hammering the network. After
   * RETRY_MAX_ATTEMPTS the document is archived as failed so it stays visible
   * and stops being tried. If it cannot be archived it is kept, and waits too.
   *
   * @private
   * @param {*} changeDoc
   * @returns {Promise<void>}
   */
  private async retryLater(changeDoc: any): Promise<void> {
    const attempts = (Number(changeDoc.attempts) || 0) + 1;
    const wait = RETRY_WAIT_MS[Math.min(attempts - 1, RETRY_WAIT_MS.length - 1)];
    changeDoc.attempts = attempts;
    if (attempts >= RETRY_MAX_ATTEMPTS) {
      try {
        await this.setProcessed(changeDoc, true);
        ActiveLogger.error(
          `UMID ${changeDoc.umid} could not be restored after ${attempts} attempts, archived as failed`
        );
        return;
      } catch (error) {
        ActiveLogger.error(
          `UMID ${changeDoc.umid} could not be restored after ${attempts} attempts and is not archived: ${(error as Error)?.message ?? error}`
        );
        // Kept with the flag, it would be removed without a copy
        delete changeDoc.processed;
        delete changeDoc.processedAt;
      }
    }
    changeDoc.nextAttemptAt = Date.now() + wait;
    try {
      await confirmWrite(() => Provider.errorDatabase.put(changeDoc, WRITE_TIMEOUT_S), { what: `Retry of ${changeDoc._id}` });
      ActiveLogger.info(
        `UMID ${changeDoc.umid} not restored yet, attempt ${attempts} of ${RETRY_MAX_ATTEMPTS}, next in ${wait / 1000}s`
      );
    } catch (error) {
      // Could not record the attempt: the document is still there, so it is
      // simply tried again on the next pass
      ActiveLogger.error(`Could not record retry for ${changeDoc._id}: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * Set the processed flag in a document to true
   *
   * @private
   * @param {IChangeDocument} document
   * @returns {Promise<void>}
   */
  private setProcessed(
    document: IChangeDocument,
    storeArchive: boolean = false
  ): Promise<void> {
    return new Promise(async (resolve, reject) => {
      ActiveLogger.info(`Setting Document Processed ${document._id}`);
      document.processed = true;
      document.processedAt = new Date();

      try {
        // Move to archive
        await this.archive(document, storeArchive);
        resolve();
      } catch (error) {
        ActiveLogger.error(error, `Error Archiving Document ${document._id}`);
        // There may be conflicts as there are multiple streams per transaction, so multiple may have the haveProcessed flag
        // In the future this will be handled differently, but for now just resolve
        reject(error);
      }
    });
  }

  /**
   * Move document to archives
   *
   * @private
   * @param {IChangeDocument} document
   * @returns {Promise<void>}
   */
  private async archive(
    document: IChangeDocument,
    storeArchive?: boolean
  ): Promise<void> {
    // Store only data changing in archive
    if (storeArchive) {
      // Sometimes there is similair auto id with revision collisions
      // Instead of rewrite revision (as this data is not important) we will create a new
      // timestamped document everytime so we can track all errors which have processed.
      //document._id = document._id + ":" + Date.now();
      //document._id = Date.now() + ":" + document._id;
      await Provider.errorArchive.purge(document, WRITE_TIMEOUT_S);
      await confirmWrite(() => Provider.errorArchive.put(document, WRITE_TIMEOUT_S), { what: `Archive of ${document._id}` });
      ActiveLogger.info(`Document Archived ${document._id}`);
    }

    // Only once the copy is held, so the document is always in one of them
    await confirmWrite(() => Provider.errorDatabase.purge(document, WRITE_TIMEOUT_S), {
      what: `Removal of ${document._id}`,
      // The self hosted store's answer, or CouchDB's
      ok: (answer) => answer?.success === "ok" || !!answer?.purged,
    });
    ActiveLogger.info(`Document Removed ${document._id}`);
  }
}
