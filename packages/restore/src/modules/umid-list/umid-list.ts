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
import { postIndexRow } from "@activeledger/activesync";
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
   * @returns {Promise<boolean>} False when a database could not be read or a row could not be written
   */
  public async run(): Promise<boolean> {
    if (ActiveOptions.get<boolean>("full", false)) {
      ActiveLogger.error("--umid-list and --full are separate runs, give one of them");
      return false;
    }
    try {
      return await this.addMissing();
    } catch (error) {
      ActiveLogger.error(
        error,
        `The transaction list was not completed: ${(error as Error)?.message ?? error}. Check that the node, or its database (activeledger --db-only), is running and run it again`
      );
      return false;
    }
  }

  private async addMissing(): Promise<boolean> {
    const dryRun = ActiveOptions.get<boolean>("dry-run", false);
    const includeOlder = ActiveOptions.get<boolean>("include-older", false);

    ActiveLogger.info("Reading the transactions this node holds");
    await this.readHeld();
    await new Promise((resolve) => setTimeout(resolve, this.settleMs));
    const { listed, oldest } = await this.readListed();

    let missing = 0;
    let older = 0;
    let added = 0;
    let failing = 0;
    for (let next = 0; next < this.count; ) {
      const batch: string[] = [];
      for (; next < this.count && batch.length < BATCH; next++) {
        if (!listed[next]) batch.push(this.held.toString("hex", next * ID_BYTES, (next + 1) * ID_BYTES));
      }
      if (!batch.length) break;
      await this.throttle.wait();
      for (const { umid, time } of await this.dated(batch)) {
        missing++;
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

    const wanted = missing - older;
    ActiveLogger.info(
      `Transaction list: ${this.count} held, ${missing} not listed, ${dryRun ? `${wanted} would be added (dry run)` : `${added} added`}`
    );
    if (older) {
      ActiveLogger.warn(
        `${older} transaction(s) dated before the oldest entry of the list were left out, as "activeledger prune --include-umids" may have removed their entries. Add --include-older to list them too`
      );
    }
    if (dryRun || added === wanted) return true;
    ActiveLogger.error(`${wanted - added} transaction(s) could not be added to the list. Run it again to add them`);
    return false;
  }

  /** The ids of a database from `startkey`, a page at a time */
  private async *pages(
    database: typeof Provider.database,
    range: { startkey?: string; endkey?: string }
  ): AsyncGenerator<string[]> {
    let last = "";
    for (;;) {
      await this.throttle.wait();
      const answer = await database.allDocs({ ...range, ...(last ? { startkey: last } : {}), limit: PAGE });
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

  /** The time (ms) of each transaction, from its document. One no longer held is left out */
  private async dated(umids: string[]): Promise<{ umid: string; time: number }[]> {
    const answer = await Provider.database.allDocs({ keys: umids.map((umid) => `${umid}:umid`), include_docs: true });
    if (!Array.isArray(answer?.rows)) throw new Error("the store did not answer with the transactions");
    return answer.rows
      .map((row: any) => row.doc)
      .filter((doc: any) => doc?._id)
      .map((doc: any) => ({
        umid: doc._id.replace(/:umid$/, ""),
        time: new Date(doc.umid?.$datetime).getTime(),
      }));
  }
}
