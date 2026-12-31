import { IStorageDriver } from "../driver";
import { LevelUpChain } from "levelup";
import { mkdirSync } from "fs";
import { dirname } from "path";
const { RocksLevel } = require("@nxtedition/rocksdb");

export class RocksDBDriver implements IStorageDriver {
  private db: any = null;
  /** The open that is running, which every caller waits for */
  private opening: Promise<void> | null = null;

  constructor(private location: string, provider: string) {
    // A new database folder is the node's user's only; any missing parent
    // folders get the default mode
    mkdirSync(dirname(location), { recursive: true });
    mkdirSync(location, { recursive: true, mode: 0o700 });
  }

  public async get(key: string): Promise<Buffer> {
    const val = await this.db.get(key);
    if (val === undefined) {
      // abstract-level-based drivers resolve undefined for a missing key
      // instead of throwing (unlike the older levelup/leveldown API) -
      // callers (prepareForWrite() in particular) check error.notFound to
      // detect a new document, so restore that convention here.
      const err: any = new Error(`Key not found in database [${key}]`);
      err.notFound = true;
      err.code = "LEVEL_NOT_FOUND";
      throw err;
    }
    return Buffer.isBuffer(val) ? val : Buffer.from(val);
  }

  public async getOrUndefined(key: string): Promise<Buffer | undefined> {
    const val = await this.db.get(key);
    if (val === undefined) return undefined;
    return Buffer.isBuffer(val) ? val : Buffer.from(val);
  }

  public async getMany(keys: string[]): Promise<Buffer[]> {
    const vals = await this.db.getMany(keys);
    // See leveldb.ts's getMany() - same fix, same reasoning: abstract-level
    // -based drivers resolve undefined per-key for a missing entry rather
    // than throwing, and callers rely on getMany() omitting those, not on
    // positional correspondence to the input keys.
    return vals
      .filter((v: any) => v !== undefined)
      .map((v: any) => Buffer.isBuffer(v) ? v : Buffer.from(v));
  }

  public async put(key: string, value: any): Promise<void> {
    await this.db.put(key, value);
  }

  public async del(key: string): Promise<void> {
    await this.db.del(key);
  }

  public async batch(): Promise<LevelUpChain<any, any>> {
    await this.open();
    return this.db.batch();
  }

  public createReadStream(options: any): any {
    const iterator = this.db.iterator(options);
    const { Readable } = require("stream");

    return new Readable({
      objectMode: true,
      async read() {
        try {
          const entry = await iterator.next();
          if (entry) {
            const val = entry[1];
            this.push({ key: entry[0], value: Buffer.isBuffer(val) ? val : Buffer.from(val) });
          } else {
            this.push(null);
            await iterator.close();
          }
        } catch (err) {
          this.emit("error", err);
          this.push(null);
        }
      },
      async destroy(err: Error | null, callback: (error: Error | null) => void) {
        await iterator.close();
        callback(err);
      }
    });
  }

  public createValueStream(options: any = {}): any {
    return this.db.values(options);
  }

  public isOpen(): boolean {
    return this.db?.status === 'open';
  }

  public open(): Promise<void> {
    if (this.isOpen()) return Promise.resolve();
    if (!this.opening) {
      // Cleared however it ends, so the next caller can try a failed open again
      this.opening = this.openDatabase().finally(() => {
        this.opening = null;
      });
    }
    return this.opening;
  }

  private async openDatabase(): Promise<void> {
    try {
      this.db = new RocksLevel(this.location, { valueEncoding: 'binary' });
      await this.db.open();
    } catch (e) {
      // If opening fails, ensure the DB instance is cleared so it doesn't hold resources/locks
      this.db = null;
      throw e;
    }
  }

  public async close(): Promise<void> {
    // An open that is running ends first, or it would leave the database open
    while (this.opening) await this.opening.catch(() => undefined);
    // Nothing to close when it was never opened, or did not open
    await this.db?.close();
  }

  public async compactRange(start: string, end: string): Promise<void> {
    // RocksLevel now handles compaction internally or via properties; 
    // for this driver we keep the API consistent.
    if (typeof (this.db as any).compactRange === 'function') {
        await (this.db as any).compactRange(start, end);
    }
  }
}
