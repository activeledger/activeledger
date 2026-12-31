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
import { ActiveOptions } from "@activeledger/activeoptions";
import { postIndexRow, readHeld } from "@activeledger/activesync";
import { Provider } from "../provider/provider";
import { Throttle } from "../helper/throttle";

/** Ids read per page */
const PAGE = 500;
/** Unlisted transactions whose documents are read, for their date, at a time */
const BATCH = 100;
/** Rows that fail one after another before the run stops */
const GIVE_UP = 3;
/** How often, in rows added, progress is logged */
const PROGRESS_EVERY = 5000;
/** A umid is 64 hex characters, kept as 32 bytes */
const ID_BYTES = 32;
/** A commit writes its document first and its row just after, with retries over about 1.5 s */
const SETTLE_MS = 5000;
/** A catch-up marker written longer ago than this is not used by the node (CatchupDriver, markerMaxAge) */
const MARKER_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** The flags that are on or off, and the others this run takes */
const SWITCHES = ["umid-list", "dry-run", "include-older", "fast", "full", "quiet", "json"];
const OPTIONS = ["config", "path", "identity"];

/**
 * `activerestore --umid-list`: adds a `umid:<ms>,<umid>` row to the events
 * database for each `<umid>:umid` document in the ledger database that has
 * none. It writes nothing else and asks no other node.
 *
 * The documents are read first and the rows after a short wait, so a
 * transaction committed during the run is either not in the first list or has
 * its row by the second. If the store takes longer than the wait to accept
 * that row, the transaction gets a second one under another time. That is
 * harmless: readers look the umid up, and find it held or applied already.
 *
 * A node with no usable catch-up marker starts its catch-up from its newest
 * row, so rows dated now would have it pass over what it missed. Nothing is
 * written until the node has kept a marker.
 *
 * `prune --include-umids` removes rows and leaves the documents. A transaction
 * dated before the oldest row may be one of those, so it is only counted
 * unless `--include-older` is given.
 *
 * Memory is 33 bytes for each transaction held, up to twice that while growing.
 */
export class UmidList {
  /** The umids held, in id order as the store lists them, ID_BYTES each */
  private held = Buffer.alloc(ID_BYTES * PAGE);
  private count = 0;
  private throttle = Throttle.fromConfig(
    ActiveOptions.get<any>("restore", {}),
    ActiveOptions.get<boolean>("fast", false)
  );

  constructor(private readonly settleMs = SETTLE_MS) {}

  /**
   * @returns {Promise<boolean>} False when the run was refused, a database or document could not be read, or a row could not be written
   */
  public async run(): Promise<boolean> {
    const refused = UmidList.badArguments();
    if (refused) {
      ActiveLogger.error(refused);
      return false;
    }
    if (ActiveOptions.get<boolean>("full", false)) {
      ActiveLogger.error("--umid-list and --full are separate runs, give one of them");
      return false;
    }
    try {
      return await this.addMissing();
    } catch (error) {
      ActiveLogger.error(
        error,
        `The transaction list was not completed: ${(error as Error)?.message ?? error}. Check that the node, or its database (activeledger --db-only), is running and run it again with the same options`
      );
      return false;
    }
  }

  /** Why the command line is not one for this run: a word it does not know, or a switch given a value */
  private static badArguments(): string | undefined {
    const { _: words = [], ...flags } = ActiveOptions.fetch(true) as { _?: string[]; [flag: string]: unknown };
    const unknown = [
      ...words,
      ...Object.keys(flags).filter((flag) => !SWITCHES.includes(flag) && !OPTIONS.includes(flag)).map((flag) => `--${flag}`),
    ];
    if (unknown.length) return `Not an option of --umid-list: ${unknown.join(", ")}`;
    const valued = SWITCHES.filter((flag) => flag in flags && typeof flags[flag] !== "boolean");
    if (valued.length) return `${valued.map((flag) => `--${flag}`).join(", ")} takes no value: leave it out to turn it off`;
  }

  /** Whether the node, if it is behind, would start its catch-up from its newest row */
  private async catchUpFromNewest(): Promise<boolean> {
    if (ActiveOptions.get<boolean>("catchUp", true) === false || !(Provider.neighbourCount > 1)) return false;
    // Stores differ in how they say a document is not there
    const get = async (id: string, options?: any, timeout?: number) => {
      const answer = await Provider.eventDatabase.get(id, options, timeout);
      return answer?.error === "not_found" ? { notFound: true } : answer;
    };
    const marker = await readHeld({ get }, "catchup:since");
    const now = Date.now();
    return !(marker?.since <= now && marker.written <= now && now - marker.written <= MARKER_MAX_AGE_MS);
  }

  private async addMissing(): Promise<boolean> {
    const dryRun = ActiveOptions.get<boolean>("dry-run", false);
    const includeOlder = ActiveOptions.get<boolean>("include-older", false);

    // Listing a database that is not there gives an empty list
    const absent = await Provider.missingDatabases();
    if (absent.length) {
      ActiveLogger.error(`The node's store has no database named ${absent.join(" or ")}. Check the db section of the config file`);
      return false;
    }
    if (await this.catchUpFromNewest()) {
      const why =
        "This node has no recent record of how far it has caught up with the others, and new entries could make it pass over transactions it missed. Start the node, let it catch up, then run this again with the same options";
      if (!dryRun) {
        ActiveLogger.error(why);
        return false;
      }
      ActiveLogger.warn(why);
    }

    ActiveLogger.info("Reading the transactions this node holds");
    await this.readHeld();
    if (!this.count) {
      // Reading the config can have created a database that was not there
      ActiveLogger.error("The ledger database holds no transactions: the db section of the config file or the store's folder is not the right one, or this node is new");
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, this.settleMs));
    const { listed, oldest } = await this.readListed();

    let missing = 0;
    let older = 0;
    let added = 0;
    let failing = 0;
    let unread = 0;
    for (let next = 0; next < this.count; ) {
      const batch: string[] = [];
      for (; next < this.count && batch.length < BATCH; next++) {
        if (!listed[next]) batch.push(this.held.toString("hex", next * ID_BYTES, (next + 1) * ID_BYTES));
      }
      if (!batch.length) break;
      const dated = await this.paced(() => this.dated(batch));
      missing += batch.length;
      unread += batch.length - dated.length;
      for (const { umid, time } of dated) {
        // A date that cannot be read counts as older
        if (!includeOlder && !(time >= oldest)) {
          older++;
          continue;
        }
        if (dryRun || failing >= GIVE_UP) continue;
        if (await postIndexRow(Provider.eventDatabase, umid)) {
          failing = 0;
          if (++added % PROGRESS_EVERY === 0) ActiveLogger.info(`Transaction list progress: ${added} added`);
        } else if (++failing >= GIVE_UP) {
          ActiveLogger.error(
            `The events database did not take ${GIVE_UP} rows in a row, so no more are written. The rest are counted`
          );
        }
      }
    }

    const wanted = missing - older - unread;
    ActiveLogger.info(
      `Transaction list: ${this.count} held, ${missing} not listed, ${dryRun ? `${wanted} would be added (dry run)` : `${added} added`}`
    );
    if (older) {
      ActiveLogger.warn(
        `${older} transaction(s) dated before the oldest entry of the list were left out, as "activeledger prune --include-umids" may have removed their entries. Add --include-older to list them too`
      );
    }
    if (unread) ActiveLogger.error(`${unread} transaction(s) could not be read, and were left out`);
    const failed = dryRun ? 0 : wanted - added;
    if (failed) {
      ActiveLogger.error(`${failed} transaction(s) could not be added to the list. Run it again with the same options to add them`);
    }
    return !unread && !failed;
  }

  /** One read of the store, after the throttle's pause, which grows while the store is slow */
  private async paced<T>(read: () => Promise<T>): Promise<T> {
    await this.throttle.wait();
    const started = Date.now();
    const answer = await read();
    this.throttle.record(Date.now() - started);
    return answer;
  }

  /** The ids of a database from `startkey`, a page at a time */
  private async *pages(
    database: typeof Provider.database,
    range: { startkey?: string; endkey?: string }
  ): AsyncGenerator<string[]> {
    let last = "";
    for (;;) {
      const answer = await this.paced(() =>
        database.allDocs({ ...range, ...(last ? { startkey: last } : {}), limit: PAGE })
      );
      // A store that cannot be reached answers empty rather than throwing
      if (!Array.isArray(answer?.rows)) throw new Error("the store did not answer with a list");
      // A page starts with the last id of the one before
      const ids = answer.rows.map((row: any) => String(row.id ?? row._id)).filter((id: string) => id !== last);
      if (ids.length) yield ids;
      if (answer.rows.length < PAGE || !ids.length) return;
      last = ids[ids.length - 1];
    }
  }

  private async readHeld(): Promise<void> {
    for await (const ids of this.pages(Provider.database, {})) {
      for (const id of ids) {
        const umid = /^([0-9a-f]{64}):umid$/.exec(id)?.[1];
        if (!umid) continue;
        if (this.count * ID_BYTES === this.held.length) {
          this.held = Buffer.concat([this.held], this.held.length * 2);
        }
        this.held.write(umid, this.count++ * ID_BYTES, "hex");
      }
    }
  }

  /** Which of the held umids have a row, and the time (ms) of the oldest row: Infinity when there is none */
  private async readListed(): Promise<{ listed: Uint8Array; oldest: number }> {
    const listed = new Uint8Array(this.count);
    let oldest = Infinity;
    for await (const ids of this.pages(Provider.eventDatabase, { startkey: "umid:", endkey: "umid;" })) {
      for (const id of ids) {
        const row = /^umid:(\d+),([0-9a-f]{64})$/.exec(id);
        if (!row) continue;
        oldest = Math.min(oldest, Number(row[1]));
        const at = this.indexOf(Buffer.from(row[2], "hex"));
        if (at !== -1) listed[at] = 1;
      }
    }
    return { listed, oldest };
  }

  private indexOf(umid: Buffer): number {
    let low = 0;
    let high = this.count - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const order = this.held.compare(umid, 0, ID_BYTES, middle * ID_BYTES, (middle + 1) * ID_BYTES);
      if (!order) return middle;
      if (order < 0) low = middle + 1;
      else high = middle - 1;
    }
    return -1;
  }

  /** The time (ms) of each transaction, from its document. One that cannot be read is left out */
  private async dated(umids: string[]): Promise<{ umid: string; time: number }[]> {
    const answer = await Provider.database.allDocs({ keys: umids.map((umid) => `${umid}:umid`), include_docs: true });
    if (!Array.isArray(answer?.rows)) throw new Error("the store did not answer with the transactions");
    return answer.rows
      .map((row: any) => row.doc)
      .filter((doc: any) => doc?._id && doc.umid)
      .map((doc: any) => ({
        umid: doc._id.replace(/:umid$/, ""),
        time: new Date(doc.umid?.$datetime).getTime(),
      }));
  }
}
