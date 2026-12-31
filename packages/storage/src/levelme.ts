import { createHash } from "crypto";
import * as fs from "fs";
import { ActiveLogger } from "@activeledger/activelogger";
import { EventEmitter } from "events";
import { newLineTransform } from "./newlinestream";
import { ActiveCacheManager, ActiveCache } from "@activeledger/activeoptions";
import { ActiveClone } from "@activeledger/activeutilities";
import { IStorageDriver } from "./driver";
import { LevelDBDriver } from "./drivers/leveldb";
import { DEFAULT_PAGE_LIMIT, PAGE_BUDGET_MS, PrunePage, PruneRequest, RESENT_ID, idRange, idTime } from "./prune";
import { LevelUpChain } from "levelup";

/**
 * Generic Data Document
 *
 * @interface document
 */
interface document {
  _id: string;
  _rev?: string | null;
  [key: string]: any;
}

/**
 * All Doc searching options
 *
 * @interface allDocOptions
 */
interface allDocOptions {
  startkey?: string;
  endkey?: string;
  limit?: number;
  skip?: number;
  keys?: string[];
  /** With `keys` the documents are returned unless this is false, then only the ids held */
  include_docs?: boolean;
  /** Newest first (the range is still startkey to endkey) */
  descending?: boolean;
}

/**
 * change doc options
 *
 * @interface changesOptions
 */
interface changesOptions {
  since?: number | "now";
  live?: boolean;
  limit?: number;
  descending?: boolean;
  include_docs?: boolean;
}

/**
 * Root document schema for tracking changes
 *
 * @interface schema
 * @extends {document}
 */
interface schema extends document {
  _rev: string;
}

/**
 * LevelUP Wrapper for Activeledger with PouchDB legacy support
 *
 * @export
 * @class LevelMe
 */
export class LevelMe {
  /**
   * Documents are gzipped on write only above this size. The :umid document
   * carries the whole transaction and its signatures, so a couple of KB is
   * ordinary, and gzipping each on the libuv threadpool (shared with LevelDB
   * itself) on write and again on read cost more than the disk it saved: the
   * database compresses its blocks anyway. Reads see a flag byte, so old and
   * new documents mix freely.
   */
  private static readonly COMPRESS_ABOVE = 16 * 1024;

  /**
   * PouchDb Legacy Support
   * Database metadata key
   *
   * ÿ is xff unicode, Character code 255
   *
   * @private
   * @static
   */
  private static META_PREFIX = "ÿmeta-storeÿ"; // \xff charcode 255

  /**
   * PouchDb Legacy Support
   * Document metadata key
   *
   * ÿ is xff unicode, Character code 255
   *
   * @private
   * @static
   */
  private static DOC_PREFIX = "ÿdocument-storeÿ";

  /**
   * PouchDb Legacy Support
   * Database value key
   *
   * ÿ is xff unicode, Character code 255
   *
   * ÿby-sequenceÿ0000000000000110
   *
   * @private
   * @static
   */
  private static SEQ_PREFIX = "ÿby-sequenceÿ";

  /**
   * Warning: Not backwards compatible
   * Different way to store sequence documents. Its like an index but without needing the indexers.
   * While upgrading the change log will "start from here" there is no evidence that this will cause an issue as
   * it was never really an exposed feature of Activeledger just "per node specific" write data.
   *
   * ÿ is xff unicode, Character code 255
   *
   * @private
   * @static
   */
  //private static SEQ_META_PREFIX = "ÿsequence-storeÿ";

  /**
   * Live changes emitter
   *
   * @private
   * @static
   */
  private changeEmitter = new EventEmitter();

  private driver: IStorageDriver;

  /**
   * Read cache. Only present when this database was opened with the cache
   * switched on (db.selfhost.cache); every use below is guarded by it, so a
   * store without one behaves exactly as if each read went to disk.
   */
  private cache?: ActiveCache;

  /**
   * @param location Data directory prefix
   * @param name Database name
   * @param provider Storage driver
   * @param cache Keep a 30 s read cache for this database. Off by default:
   * the cache measured a ~0.5% hit rate on a busy node and held hundreds of
   * MB of documents and timers, and a database that is never read by key
   * (events, errors) should never be given one.
   */
  constructor(
    location: string,
    private name: string,
    provider: string,
    cache = false
  ) {
    this.driver = new LevelDBDriver(location + name, provider, /(event|error)/i.test(name));
    if (cache) {
      this.cache = ActiveCacheManager.fetch(`streams:${this.name}`, 30000);
    }
  }


  /**
   * Jump straight to the cached wining branch end
   *
   * @private
   * @param {schema} doc
   * @returns {string}
   */
  private findCachedBranchEnd(doc: schema): string {
    return doc.rev_map[doc.winningRev].toString().padStart(16, "0");
  }

  /**
   * Whether this is a root document of the old rev-tree format, which holds
   * where the data is and not the data. A root has no _rev of its own; every
   * document written since has one, whatever its other fields are called.
   *
   * @private
   * @param {schema} doc
   * @returns {boolean}
   */
  private isRevTreeRoot(doc: schema): boolean {
    return !!(!doc._rev && doc.winningRev && doc.rev_map && doc.rev_tree && doc.seq);
  }

  /**
   * The id of a stored document. PouchDB wrote it as `id` in its roots.
   *
   * @private
   * @param {schema} doc
   * @returns {string | undefined}
   */
  private storedId(doc: schema): string | undefined {
    return doc._id ?? (this.isRevTreeRoot(doc) ? doc.id : undefined);
  }

  /**
   * Gets the latest sequence data document, resolving old rev-tree-format
   * root documents (winningRev/rev_map/rev_tree/seq) down to their actual
   * data document. New-format documents are already the data document, so
   * this is a no-op for them - kept for backwards compatibility with data
   * written before the rev-tree model was dropped.
   *
   * @private
   * @param {schema} doc
   * @returns {Promise<document>}
   */
  private async seqDocFromRoot(doc: schema): Promise<document> {
    if (this.isRevTreeRoot(doc)) {
      try {
        const twig = this.findCachedBranchEnd(doc);
        await this.open();
        return (await ActiveClone.deserialize(
          await this.driver.get(LevelMe.SEQ_PREFIX + twig)
        )) as document;
      } catch {
        return {} as document;
      }
    } else {
      return doc as document;
    }
  }

  /**
   * Opens the database, or waits for the open that is running
   *
   * @private
   */
  private async open(): Promise<void> {
    await this.driver.open();
  }

  /**
   * Fetches information about the database or creates a new database
   *
   * @returns
   */
  public async info() {
    try {
      await this.open();
      return {
        db_name: this.name,
        data_size: 0,
      };
    } catch (e) {
      // TODO Filter bad / unexpected creates such as favicon.ico
      return {
        db_name: this.name,
        data_size: 0,
      };
    }
  }

  /**
   * Close the underlying leveldb connction
   *
   */
  public async close() {
    await this.driver.close();
  }

  /**
   * Backup this database: every document once, at its current revision. One
   * whose data cannot be found is logged and the rest go on; then it rejects
   * with how many there were, and the status file stays.
   *
   * @param {string} [filename]
   */
  public async backup(filename?: string) {
    await this.open();
    if (!filename) {
      filename = `${Date.now()}.alb`;
    }
    // Never over an existing file or status file: opening fails with EEXIST
    const handle = await fs.promises.open(filename, "wx");
    try {
      await fs.promises.writeFile(`${filename}.status`, filename, { flag: "wx" });
    } catch (err) {
      await handle.close();
      await fs.promises.unlink(filename).catch(() => undefined);
      throw err;
    }
    const writer = handle.createWriteStream();

    return new Promise((resolve, reject) => {
      // A failed backup closes its file (the status file stays, to show it failed)
      const fail = (err: unknown) => {
        writer.destroy();
        reject(err);
      };
      // Values are stored serialised (binary), not as text, so each one is
      // written as the JSON of its document, one per line - what restore()
      // reads back. Kept in stream order.
      let queue: Promise<void> = Promise.resolve();
      let missing = 0;
      writer.on("error", fail);
      this.driver
        .createValueStream({ gte: LevelMe.DOC_PREFIX, lt: LevelMe.META_PREFIX })
        .on("data", (data: any) => {
          queue = queue.then(async () => {
            const root = (await ActiveClone.deserialize(data)) as schema;
            const doc = await this.seqDocFromRoot(root);
            // A root whose data is gone, or is not its own, is written as it
            // is, and a restore reports it too
            const found = doc === root || (doc._id === this.storedId(root) && doc._rev === root.winningRev);
            if (!found) {
              missing++;
              ActiveLogger.error(`Backup of ${this.storedId(root)} FAILED: its data was not found`);
            }
            writer.write(JSON.stringify(found ? doc : root) + "\n");
          });
          // Reported by the end handler
          queue.catch(() => { });
        })
        .on("error", fail)
        .on("end", async () => {
          try {
            await queue;
            // Resolve only once the file is fully written
            await new Promise<void>((done, failed) => {
              writer.on("error", failed);
              writer.end(done);
            });
            if (missing) {
              throw new Error(
                `the data of ${missing} documents was not found, see the storage log. The others are in ${filename}; remove ${filename}.status to restore them, a restore will report the same documents`
              );
            }
            await fs.promises.unlink(`${filename}.status`);
            resolve(undefined);
          } catch (err) {
            fail(err);
          }
        });
    });
  }

  /**
   * Restore (overwriting) to this database, each document at the revision it
   * has in the file. Documents that are not in the file stay. A document that
   * is not written is logged and the rest go on; then it rejects with how many
   * there were, and the status file stays.
   *
   * @param {string} filename
   */
  public async restore(filename: string) {
    // Open the source first, so a missing file leaves no status file behind
    const source = await fs.promises.open(filename, "r");
    try {
      // Never over an existing status file (another restore of this file)
      await fs.promises.writeFile(`${filename}.status`, "running", { flag: "wx" });
    } catch (err) {
      await source.close();
      throw err;
    }

    let winners: Map<string, string>;
    try {
      winners = await this.revTreeWinners(source);
    } catch (err) {
      await source.close();
      throw err;
    }
    // Those of them whose data has been read
    const read = new Set<string>();

    return new Promise((resolve, reject) => {
      // Writes run one after another so the restore has finished when this
      // resolves, not merely when the file has been read
      let queue: Promise<void> = Promise.resolve();
      let line = 0;
      let total = 0;
      let failed = 0;
      const reader = source.createReadStream({ start: 0 });
      // pipe() does not forward a source's errors (a missing file)
      reader.on("error", reject);
      reader
        .pipe(newLineTransform())
        .on("data", (data: Buffer) => {
          const at = ++line;
          queue = queue.then(async () => {
            let id: string | undefined;
            total++;
            try {
              const doc = JSON.parse(data.toString());
              // Older backups of an old format database hold its counters and
              // its uuid, and every revision of a document before its root.
              // None of those is a document of its own.
              if (typeof doc === "number" || typeof doc === "string") {
                total--;
                return;
              }
              if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not a document");
              id = this.storedId(doc);
              if (!id) throw new Error("no document id");
              const winner = winners.get(id);
              if (winner && this.isRevTreeRoot(doc)) {
                if (!read.has(id)) throw new Error(`its data at ${winner} is not in the file`);
                total--;
                return;
              }
              if (winner) {
                if (doc._rev !== winner) {
                  total--;
                  return;
                }
                read.add(id);
              }
              ActiveLogger.info(`Restoring ${id}`);
              await this.restoreDoc(doc);
            } catch (error) {
              failed++;
              ActiveLogger.error(`Restoring ${id ?? `line ${at}`} FAILED: ${(error as Error)?.message ?? error}`);
            }
          });
        })
        .on("error", reject)
        .on("end", async () => {
          try {
            await queue;
            if (failed) {
              throw new Error(
                `${failed} of ${total} documents not written, see the storage log. Remove ${filename}.status to restore this file again`
              );
            }
            await fs.promises.unlink(`${filename}.status`);
            resolve(undefined);
          } catch (err) {
            reject(err);
          }
        });
    });
  }

  /**
   * The current revision of each document a backup has only the old rev-tree
   * root of. Its data is on another line, among its earlier revisions.
   *
   * @private
   * @param {fs.promises.FileHandle} source
   * @returns {Promise<Map<string, string>>}
   */
  private revTreeWinners(source: fs.promises.FileHandle): Promise<Map<string, string>> {
    const winners = new Map<string, string>();
    return new Promise((resolve, reject) => {
      const reader = source.createReadStream({ start: 0, autoClose: false });
      reader.on("error", reject);
      reader
        .pipe(newLineTransform())
        .on("data", (data: Buffer) => {
          // Current backups have none, so do not parse every line twice
          if (!data.includes('"rev_tree"')) return;
          try {
            const doc = JSON.parse(data.toString());
            const id = this.storedId(doc);
            if (id && this.isRevTreeRoot(doc)) winners.set(id, doc.winningRev);
          } catch {
            // The restore itself reports a line that cannot be read
          }
        })
        .on("error", reject)
        .on("end", () => resolve(winners));
    });
  }

  /**
   * Writes one document of a backup at its revision
   *
   * @private
   * @param {schema} doc
   */
  private async restoreDoc(doc: schema): Promise<void> {
    await this.open();
    const held = (await this.currentRoots([doc])).get(doc._id);

    // Already as in the backup: not written, so not announced as a change
    if (held && JSON.stringify(held) === JSON.stringify(doc)) return;

    // The revision is kept by force_rev only on a document that is there, and
    // by new_edits false only on one that is not
    const options =
      doc._rev && held ? { new_edits: true, force_rev: doc._rev } : { new_edits: !doc._rev };
    if (!(await this.bulkDocs([doc], options))) {
      throw new Error("write failed");
    }
  }

  // public async restore() {
  //   await this.open();
  //   this.driver
  //     .createReadStream()
  //     .pipe(JSONStream.stringify("", "", ""))
  //     .pipe(createWriteStream("./backup.txt"));

  //   createReadStream("backup.txt")
  //     .pipe(JSONStream.parse())
  //     .pipe(this.driver.createKeyStream);
  // }

  /**
   * Returns all the data documents with filter options
   *
   * @param {allDocOptions} options
   * @returns {Promise<unknown>}
   */
  public allDocs(options: allDocOptions): Promise<unknown> {
    return new Promise(async (resolve, reject) => {
      try {
        const offset = parseInt(options.skip?.toString() || "0");
        await this.open();

        // Cache rows to be returned
        let rows: any[] = [];

        if (options.keys && options.include_docs === false) {
          // Only which of them are held. The driver leaves out the ones that
          // are not, so nothing is decoded when it answers for every key
          const stored = await this.driver.getMany(options.keys.map((key) => LevelMe.DOC_PREFIX + key));
          const ids =
            stored.length === options.keys.length
              ? options.keys
              : (await this.getMany(options.keys)).map((doc) => doc._id);
          const rows = ids.map((id) => ({ _id: id, id, key: id }));
          return resolve({ total_rows: rows.length, offset, rows });
        }

        if (options.keys) {
          const docs = await this.getMany(options.keys);
          rows = docs.map(doc => ({ doc }));
          return resolve({
            total_rows: docs.length,
            offset,
            rows,
          });
        } else {
          // No offset built in, Create one by skip + limit and counter on skip;
          let limit = options.limit || -1;
          if (options.skip && limit !== -1) {
            // Convert to int
            options.skip = parseInt(options.skip as unknown as string);
            limit += options.skip;
          }

          // Read / Search the database as a stream
          const stream = this.driver.createReadStream({
            gte: LevelMe.DOC_PREFIX + (options.startkey || ""),
            lt: options.endkey
              ? LevelMe.DOC_PREFIX + options.endkey
              : LevelMe.META_PREFIX,
            limit,
            // Newest first, for a caller that wants the last row of a range
            reverse: !!options.descending,
          });

          // Track pending deserialization promises in stream order
          const docPromises: Promise<any>[] = [];

          stream.on("data", (data: { key: string; value: Buffer }) => {
            // Filter out the "skipped" keys
            if (options.skip) {
              options.skip--;
              return;
            }

            // Push the promise into the array to maintain order
            const pending = ActiveClone.deserialize<schema>(data.value).then(async (root) => {
              // The key has the id also when an old root's data is not found,
              // so a caller that pages from the last id moves on
              const id = data.key.slice(LevelMe.DOC_PREFIX.length);
              const found: any = await this.seqDocFromRoot(root);
              const doc = found === root || found._id === id ? found : { _id: id };
              if (options.include_docs) {
                return doc;
              } else {
                return {
                  _id: id, // Compatibility Trick
                  id,
                  key: id,
                  // CouchDB's row shape, which /a/all (and so activerestore)
                  // reads the revision from
                  value: { rev: doc._rev },
                };
              }
            });
            // The end handler reports a failure; this only stops a rejection
            // that lands before the stream ends counting as unhandled
            pending.catch(() => { });
            docPromises.push(pending);
          })
            .on("error", (err: unknown) => {
              stream.destroy();
              reject(err);
            })
            .on("end", async () => {
              // Await all promises in the original stream order. A damaged
              // value rejects here, which must reach the caller - this is an
              // event handler, so nothing else would ever catch it.
              try {
                const rows = await Promise.all(docPromises);
                resolve({
                  total_rows: rows.length,
                  offset,
                  rows,
                });
              } catch (e) {
                reject(e);
              }
            });        }
      } catch (e) {
        reject(e);
      }
    });
  }
  /**
   * Get a specific data document
   *
   * @param {string} key
   * @returns
   */
  public async get(key: string, raw = false) {
    if (this.cache) {
      // raw and non-raw reads store different shapes for the same id, so
      // they need distinct cache keys or one mode poisons the other.
      const cacheKey = raw ? `raw:${key}` : key;
      if (!this.cache.has(cacheKey)) {
        await this.open();
        // Allow errors to bubble up?
        const doc = await ActiveClone.deserialize(await this.driver.get(LevelMe.DOC_PREFIX + key)) as any;
        if (raw) {
          this.cache.set(cacheKey, doc);
        } else {
          this.cache.set(cacheKey, await this.seqDocFromRoot(doc));
        }
      }
      return this.cache.get(cacheKey, 30000);
    } else {
      await this.open();
      // Allow errors to bubble up?
      const doc = await ActiveClone.deserialize(await this.driver.get(LevelMe.DOC_PREFIX + key)) as any;
      if (raw) {
        return doc;
      } else {
        return await this.seqDocFromRoot(doc);
      }
    }
  }

  public async getMany(keys: string[]): Promise<any[]> {
    // All from cache, or all from disk - never a mixture.
    //
    // This used to serve whichever keys happened to be warm from the cache
    // and fetch the rest from the driver. For one key that is just a cache;
    // across several it silently breaks the one property a multi-key read
    // is worth having, because the two halves are read at different times.
    // The cache probe is synchronous but the driver read is awaited, so a
    // batch write can land in between - and a caller asking for a stream
    // and its :stream meta together could get the cached state from before
    // that write paired with the meta from after it. A commit writes both
    // in ONE batch precisely so no reader sees half of it; mixing sources
    // hands back exactly the torn pair the batch existed to prevent, and a
    // mismatched meta._rev:state._rev is not repairable afterwards.
    //
    // So: if every key is warm, answer from the cache - consistent, because
    // nothing can mutate it between synchronous reads. Otherwise read the
    // whole set from the driver in a single getMany, which cannot straddle
    // a batch. The cost is re-reading a warm key when a sibling is cold,
    // which is one extra key in an existing call.
    //
    // With the cache off (the default) there is no cache to probe and every
    // call takes the single driver read below - the same consistency, with
    // nothing warm to be torn against.
    const cache = this.cache;
    if (cache && keys.every((key) => cache.has(key))) {
      // No defensive copy, matching the driver path below and the previous
      // behaviour - Activity.getState() (contracts/stream.ts) deep-clones
      // before any contract sees state, so this was never load-bearing.
      return keys.map((key) => cache.get(key, 30000));
    }

    await this.open();
    const prefixed = keys.map((key) => LevelMe.DOC_PREFIX + key);
    const result = await this.driver.getMany(prefixed);

    // Ungzip/decode the documents together (a gzipped one is a threadpool
    // hop), then keep the order of the keys as before.
    const decoded = await Promise.all(
      result.map((raw: any) =>
        // A key this node does not hold comes back undefined. Deserializing
        // that threw, so a single absent stream failed the whole read - and
        // SPI asks about streams a node may legitimately not have.
        raw === undefined || raw === null
          ? undefined
          : ActiveClone.deserialize<schema>(raw).then((doc) => this.seqDocFromRoot(doc))
      )
    );
    const docs: any[] = [];
    for (const data of decoded) {
      if (!data || !data._id) {
        continue;
      }
      if (this.cache) {
        this.cache.set(data._id, data);
      }
      docs.push(data);
    }
    return docs;
  }

  /**
   * Get a specific sequence document
   *
   * @param {string} seq
   * @returns
   */
  public async getSeq(seq: string) {
    await this.open();
    return this.driver.get(LevelMe.SEQ_PREFIX + seq);
  }

  /**
   * Compact the database to reduce storage space
   *
   * Will keep compact for now, Will later update to compact direct written files no more sequence
   *
   * @returns
   */
  public async compact(): Promise<unknown> {
    await this.open();
    return new Promise((resolve, reject) => {
      // No definition as of yet, So lets check it exists
      //@ts-ignore
      if (this.driver.compactRange) {
        // We could range everything with null, null but only the sequence files create the mass storage
        // so as a performance trade off we will only compact across that range

        //@ts-ignore
        this.driver.compactRange(
          `${LevelMe.SEQ_PREFIX}0000000000000000`,
          `${LevelMe.SEQ_PREFIX}9999999999999999`
        ).then(resolve).catch(reject);
      } else {
        reject("Compact Range not found");
      }
    });
  }

  /**
   * Writes a data document (following sequences and revision information)
   *
   * @param {document} doc
   * @returns
   */
  public async post(doc: document) {
    const writer = await this.prepareForWrite(doc, await this.driver.batch());
    try {
      await writer.chain.write();
      if (this.cache && !writer.unchanged) {
        // Raw root doc shares its cache key with get(key, true) - the write
        // just committed exactly this shape, safe to reuse directly.
        this.cache.set(`raw:${writer.changes.id}`, writer.changes.doc);
        // The resolved (non-raw) shape may need seqDocFromRoot (old-format
        // backward-compat data) - don't assume raw === resolved, just drop
        // the stale entry so the next non-raw get() recomputes it.
        this.cache.delete(writer.changes.id);
      }
    } catch (e) {
      // Real write failure - every caller up the stack (streamUpdater.ts,
      // shared.ts's storeError(), selfhost.ts's own POST handler) already
      // has a try/catch written expecting post() to reject on failure; it
      // was just unreachable dead code because this used to always resolve
      // { ok: true } regardless. May contain multiple documents, Easier &
      // safer to clear the cache.
      this.cache?.clear();
      throw e;
    }

    // Emit outside the try/catch, same reasoning as bulkDocs() - a
    // listener's own bug should never be able to masquerade as this write
    // having failed. EventEmitter doesn't isolate a listener's own thrown
    // exception by default though, so this is its own try/catch too -
    // otherwise a listener throwing would propagate straight out and
    // reject this call, the same class of bug being fixed here.
    // Not for content it already held, as bulkDocs(): a row sent again because
    // the first answer was lost was announced then
    if (!writer.unchanged) this.emitChange(writer.changes);

    return {
      ok: true,
      id: doc._id,
      rev: writer.rev,
    };
  }

  public async writeRaw(key: string, value: unknown) {
    await this.open();
    const result = await this.driver.put(LevelMe.DOC_PREFIX + key, await ActiveClone.serialize(value, { enableCompression: true, compressionThreshold: LevelMe.COMPRESS_ABOVE }));
    if (this.cache) {
      // Whatever was cached for this key is not what is on disk any more
      this.cache.delete(key);
      this.cache.delete(`raw:${key}`);
    }
    return result;
  }

  /**
   * Alias for post, Legacy from PouchDb
   *
   * @param {(document | unknown)} doc
   * @returns
   */
  public async put(doc: document | unknown) {
    return await this.post(doc as document);
  }

  /**
   * Deletes a data / sequence / meta document
   * Warning: Shouldn't be so easy to call this
   *
   * @param {string} key
   * @returns
   */
  public async del(key: string): Promise<void> {
    await this.open();
    const batch = await this.driver.batch();

    // For now just delete the document key (not sequence)
    // _local_doc_count need to reduce count
    batch.del(LevelMe.DOC_PREFIX + key);

    if (this.cache) {
      if (this.cache.has(key)) {
        this.cache.delete(key);
      }
      const rawKey = `raw:${key}`;
      if (this.cache.has(rawKey)) {
        this.cache.delete(rawKey);
      }
    }

    await batch.write();
  }

  /**
   * One page of removing rows older than a time (see prune.ts for what is
   * recognised and how age is read). A page stops at `limit` removals, at
   * the time budget, or when everything has been looked at, and says where
   * the next page starts, so a caller pages through a store of any size in
   * requests that each finish quickly.
   *
   * Only the document key is removed: a document written by this class has no
   * other row (nothing writes by-sequence rows any more; only data from before
   * that has them, and those are not touched).
   *
   * @param {PruneRequest} request
   * @returns {Promise<PrunePage>}
   */
  public async prune(request: PruneRequest): Promise<PrunePage> {
    await this.open();
    const { kind, before } = request;
    const limit = request.limit ?? DEFAULT_PAGE_LIMIT;
    const dryRun = request.dryRun === true;
    const requireProcessed = request.requireProcessed !== false;
    const range = idRange(kind);

    // Errors need the document to see if it is processed, and a resent record to see when its
    // transaction expires; the others are decided by the id alone
    const options: any = { lt: LevelMe.DOC_PREFIX + range.lt, values: kind === "error" || kind === "resent" };
    if (request.after !== undefined) options.gt = LevelMe.DOC_PREFIX + request.after;
    else options.gte = LevelMe.DOC_PREFIX + range.gte;

    const started = Date.now();
    const doomed: string[] = [];
    let scanned = 0;
    let kept = 0;
    let last: string | undefined;
    let done = true;

    const stream = this.driver.createReadStream(options);
    try {
      for await (const entry of stream as AsyncIterable<{ key: Buffer | string; value?: Buffer }>) {
        const id = entry.key.toString().slice(LevelMe.DOC_PREFIX.length);
        scanned++;
        last = id;
        if (kind === "resent") {
          // Removed once the transaction it guards has expired: `before` is a time its $expire must
          // have passed, so a record still doing its job is never taken
          const doc: any = RESENT_ID.test(id) ? await ActiveClone.deserialize(entry.value as Buffer).catch(() => undefined) : undefined;
          if (doc && Number.isFinite(Number(doc.until)) && Number(doc.until) < before) doomed.push(id);
          else kept++;
          if (doomed.length >= limit || Date.now() - started > PAGE_BUDGET_MS) {
            done = false;
            break;
          }
          continue;
        }
        const time = idTime(kind, id);
        if (time === undefined) {
          kept++;
        } else if (time >= before) {
          kept++;
          // Rows of a time keyed kind are in time order, so nothing after this is old enough
          if (range.ordered) break;
        } else if (kind === "error" && requireProcessed) {
          const doc: any = await ActiveClone.deserialize(entry.value as Buffer).catch(() => undefined);
          if (doc && doc.processed === true) doomed.push(id);
          else kept++;
        } else {
          doomed.push(id);
        }
        if (doomed.length >= limit || Date.now() - started > PAGE_BUDGET_MS) {
          done = false;
          break;
        }
      }
    } finally {
      stream.destroy?.();
    }

    if (!dryRun && doomed.length) {
      const batch = await this.driver.batch();
      for (const id of doomed) batch.del(LevelMe.DOC_PREFIX + id);
      await batch.write();
      if (this.cache) {
        for (const id of doomed) {
          this.cache.delete(id);
          this.cache.delete(`raw:${id}`);
        }
      }
    }

    return { removed: doomed.length, scanned, kept, next: done ? undefined : last, done };
  }

  /**
   * Provide real-time document insertion with starting point supported
   *
   * @param {string} options
   * @returns {*}
   */
  public changes(): EventEmitter {
    return this.changeEmitter;
  }

  /**
   * Bulk write documents (While acting like post)
   *
   * @param {unknown[]} docs
   * @param {unknown} options
   * @returns
   */
  public async bulkDocs(
    docs: document[],
    options: { new_edits: boolean; force_rev?: string }
  ): Promise<boolean> {
    return (await this.bulkDocsRevs(docs, options)).ok;
  }

  /**
   * bulkDocs() that also answers with the revision each document now holds
   * (the one a read of it returns), so a caller that needs them does not have
   * to read every document back.
   */
  public bulkDocsRevs(
    docs: document[],
    options: { new_edits: boolean; force_rev?: string }
  ): Promise<{ ok: boolean; revs: { [id: string]: string } }> {
    return this.oneWriterPerDoc(
      docs.map((doc) => doc?._id),
      () => this.bulkDocsRevsNow(docs, options)
    );
  }

  /** The last write each document id is waiting on (see oneWriterPerDoc) */
  private writing = new Map<unknown, Promise<void>>();

  /**
   * Runs a write after every earlier write that shares a document id with it.
   * The revision check reads the stored document and the batch is written
   * later: two writes from one revision that overlapped there were both
   * accepted, and the second silently replaced the first. In turn, the second
   * reads the first's revision and is refused. Writes of other documents
   * still run side by side. Ids are queued in one synchronous pass, so two
   * writes can never wait on each other.
   */
  private async oneWriterPerDoc<T>(ids: unknown[], write: () => Promise<T>): Promise<T> {
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const unique = [...new Set(ids)];
    const before: Promise<void>[] = [];
    for (const id of unique) {
      const previous = this.writing.get(id);
      if (previous) before.push(previous);
      this.writing.set(id, mine);
    }
    try {
      if (before.length) await Promise.all(before);
      return await write();
    } finally {
      done();
      for (const id of unique) {
        if (this.writing.get(id) === mine) this.writing.delete(id);
      }
    }
  }

  private async bulkDocsRevsNow(
    docs: document[],
    options: { new_edits: boolean; force_rev?: string }
  ): Promise<{ ok: boolean; revs: { [id: string]: string } }> {
    // Now we could loop post, But then its not a single atomic write.
    let batch = await this.driver.batch();
    const changes: any[] = [];
    const revs: { [id: string]: string } = {};
    const collect = (writer: { unchanged?: boolean; rev: string; changes: any }) => {
      revs[writer.changes.id] = writer.rev;
      // A resend of a write that already landed changed nothing, so it is
      // neither cached nor announced a second time
      if (!writer.unchanged) {
        changes.push(writer.changes);
      }
    };
    const distinct = new Set(docs.map((d) => d._id)).size === docs.length;
    if (distinct && docs.length > 1) {
      // Each document's read of its current state is independent of the
      // others, so do them together instead of one threadpool round trip
      // after another. The puts go into the same batch (the writer chain is
      // the batch itself), and the changes keep their original order.
      //
      // One read for all of them, not one trip to the native store each.
      const current = await this.currentRoots(docs);
      const settled = await Promise.allSettled(
        docs.map((doc) => this.prepareForWrite(doc, batch, options, current))
      );
      // The serial loop below went from the last document to the first and
      // stopped at the first failure; report the same one, not whichever read
      // happened to finish first.
      for (let i = settled.length; i--;) {
        const result = settled[i];
        if (result.status === "rejected") {
          throw result.reason;
        }
        batch = result.value.chain;
        collect(result.value);
      }
    } else {
      for (let i = docs.length; i--;) {
        const writer = await this.prepareForWrite(docs[i], batch, options);
        batch = writer.chain; // Do I need do do this, Reference kept?
        collect(writer);
      }
    }

    try {
      await batch.write();
      if (this.cache) {
        for (let i = changes.length; i--;) {
          // See post() - raw shape is safe to reuse directly, resolved
          // shape may need seqDocFromRoot so just drop it and let the next
          // non-raw get() recompute it.
          this.cache.set(`raw:${changes[i].id}`, changes[i].doc);
          this.cache.delete(changes[i].id);
        }
      }
    } catch (e) {
      // The caller only sees false (streamUpdater raises 1510 from it), so
      // this is the one place the store's own reason survives
      ActiveLogger.error(
        { error: e, ids: docs.map((doc) => doc._id) },
        "Bulk write failed"
      );
      return { ok: false, revs: {} };
    }

    // Emit Changed Docs - one event per document, matching post()'s shape
    // (a flat object, not an array), so a "change" listener never has to
    // handle two different shapes depending on which write path triggered
    // it. This used to emit a single event carrying the whole array, which
    // crashed any listener written for post()'s single-object shape -
    // selfhost.ts's /events SSE handler is exactly one such listener
    // (change.id.startsWith(...) threw on an array, since arrays don't
    // have an .id). Emitting outside the try/catch above (rather than
    // inside it, as before) means a listener's own bug can no longer be
    // misattributed as this write having failed - that's what let a
    // thrown listener exception get silently caught here and turn into
    // bulkDocs() returning false even though batch.write() had already
    // succeeded, which streamUpdater.ts's commit path took as a genuine
    // disk failure (error 1510) on every transaction, for as long as any
    // /events client stayed connected.
    //
    // EventEmitter doesn't isolate a listener's own exception by default -
    // a synchronous throw inside emit() propagates straight out and stops
    // the later listeners. emitChange() calls each listener in its own
    // try/catch, so one throwing can't stop the rest from being notified,
    // and can never turn into bulkDocs() itself rejecting.
    for (let i = changes.length; i--;) {
      this.emitChange(changes[i]);
    }
    return { ok: true, revs };
  }

  /**
   * Notifies every "change" listener, each in its own try/catch so one that
   * throws cannot stop the ones registered after it. emit() alone stops at
   * the first throw. rawListeners() keeps registration order and the once()
   * wrappers, which remove themselves when called.
   *
   * @private
   * @param {*} change
   */
  private emitChange(change: any): void {
    for (const listener of this.changeEmitter.rawListeners("change")) {
      try {
        listener.call(this.changeEmitter, change);
      } catch (listenerError) {
        ActiveLogger.error(listenerError, "change listener threw");
      }
    }
  }

  /**
   * The stored document of each of these, read together (one trip to the
   * native store) and matched by id, because a document that is not stored is
   * left out of the answer.
   *
   * @private
   * @param {document[]} docs
   * @returns {Promise<Map<string, schema>>}
   */
  private async currentRoots(docs: document[]): Promise<Map<string, schema>> {
    const roots = new Map<string, schema>();
    const raws = await this.driver.getMany(
      docs.map((doc) => LevelMe.DOC_PREFIX + doc._id)
    );
    const decoded = await Promise.all(
      raws.map((raw: any) =>
        raw === undefined || raw === null
          ? undefined
          : (ActiveClone.deserialize(raw) as Promise<schema>)
      )
    );
    for (const root of decoded) {
      const id = root && this.storedId(root);
      if (id) roots.set(id, root);
    }
    return roots;
  }

  /**
   * Prepare batch written of all meta documents
   *
   * @private
   * @param {document} doc
   * @param {LevelUpChain<any, any>} chain
   * @param {Map<string, schema>} [current] The stored documents, when the
   * caller has already read them together. Without it this one is read here.
   * @returns {Promise<{ chain: LevelUpChain<any, any>; rev: string }>}
   */
  private async prepareForWrite(
    doc: document,
    chain: LevelUpChain<any, any>,
    options: { new_edits: boolean; force_rev?: string } = { new_edits: true },
    current?: Map<string, schema>
  ): Promise<{
    chain: LevelUpChain<any, any>;
    rev: string;
    unchanged?: boolean;
    changes: {
      id: string;
      changes: { rev: string }[];
      doc: document;
      seq: number;
    };
  }> {
    await this.open();

    // MD5 input to act as tree position
    // Use a copy to avoid mutating the original object
    //const docToWrite = { ...doc };
    //delete docToWrite._rev;
    //const incomingDoc = JSON.stringify(docToWrite);
    // Not backwards compatiable
    const md5 = createHash("md5").update(JSON.stringify({ ...doc, _rev: null })).digest("hex");
    let newRev = "";

    // Does Document exist? A driver that can answer "no" without throwing does
    // (every new document and every event row is a miss, and a thrown Error
    // costs a stack capture just to be caught here).
    let currentDocRoot: schema | undefined;
    if (current) {
      currentDocRoot = current.get(doc._id);
    } else {
      try {
        const key = LevelMe.DOC_PREFIX + doc._id;
        const raw = this.driver.getOrUndefined
          ? await this.driver.getOrUndefined(key)
          : await this.driver.get(key);
        if (raw !== undefined) {
          currentDocRoot = (await ActiveClone.deserialize(raw)) as schema;
        }
      } catch (error) {
        // A driver that throws for a missing key marks it notFound
        if (!error.notFound) {
          throw error;
        }
      }
    }

    if (currentDocRoot) {
      // Document exists, handle update. An old rev-tree root has its revision
      // as winningRev.
      const currentRev = currentDocRoot._rev || (currentDocRoot.winningRev as string);

      if (doc._rev !== currentRev && !options.new_edits) {
        // Already holding exactly this content means this write already
        // landed - a resend after its answer was lost (streamUpdater
        // retries a save it could not confirm). Writing it again would
        // change nothing, so it is not a conflict. Different content at a
        // stale revision still is.
        //
        // Only from the revision that write started at, one position
        // behind the stored one (or none, for a document it created), so a
        // second transaction working from the same older revision is still
        // refused even when it happens to produce the same content.
        const [storedPos, storedMd5] = currentRev.split("-");
        const fromPos = doc._rev ? parseInt(doc._rev.split("-")[0]) : 0;
        if (storedMd5 === md5 && parseInt(storedPos) === fromPos + 1) {
          return {
            chain,
            rev: currentRev,
            unchanged: true,
            changes: {
              id: doc._id,
              changes: [{ rev: currentRev }],
              doc: currentDocRoot as document,
              seq: Date.now(),
            },
          };
        }
        throw new Error(`Revision Mismatch: ${doc._id} @ ${doc._rev} !== ${currentRev}`);
      }

      if (options.force_rev) {
        newRev = options.force_rev;
      } else {

        const [p1, curmd5] = currentRev.split("-");
        //const pos = parseInt(p1) + 1;
        //newRev = `${pos}-${md5}`;

        // Md5s don't match we need to update rev, This will then get it written to disk
        if (md5 !== curmd5) {
          newRev = `${parseInt(p1) + 1}-${md5}`;
        }

      }

      if (newRev) {
        doc._rev = newRev;
        chain.put(LevelMe.DOC_PREFIX + doc._id, await ActiveClone.serialize(doc, { enableCompression: true, compressionThreshold: LevelMe.COMPRESS_ABOVE }));
      }

    } else {
      // Document doesn't exist, handle creation
      if (!options.new_edits && doc._rev) {
        newRev = doc._rev;
      } else {
        newRev = `1-${md5}`;
      }
      doc._rev = newRev;
      chain.put(LevelMe.DOC_PREFIX + doc._id, await ActiveClone.serialize(doc, { enableCompression: true, compressionThreshold: LevelMe.COMPRESS_ABOVE }));
    }

    // Content the store already held writes nothing and keeps its revision
    const unchanged = !newRev;
    newRev = newRev || currentDocRoot?._rev || currentDocRoot?.winningRev || "";
    return {
      chain,
      rev: newRev,
      unchanged,
      changes: {
        id: doc._id,
        changes: [{ rev: newRev }],
        doc,
        // There is no sequence counter in this class. This only keeps the
        // shape of the change event that listeners (changes()) have always
        // been given; Date.now() is monotonic enough for that and is not a
        // sequence to replay from.
        seq: Date.now(),
      },
    };
  }


}


