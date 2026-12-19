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

import { ActiveLogger } from "@activeledger/activelogger";

const CHECKER_TIMER = 1 * 1000 * 60;
const AUTO_RELEASE_TIME = 3 * 1000 * 60; // this does make settimeout in contract limited

/**
 * Class manages stream locks for multiple processor safety
 *
 * @export
 * @class Locker
 */
export class Locker {
  /**
   * The lock that stands for a contract's data document (`<contract id>:data`).
   *
   * Every transaction through a contract may read and write that document, but
   * it is never named in $i or $o, so no stream lock covered it: two
   * transactions through one contract ran side by side on every node, both
   * voted from the same revision and both reached consensus. Storage then
   * decided the outcome node by node, after consensus: one write lost (both
   * accepted from one revision), or the second refused on some nodes only
   * ("Failed to save streams" there, committed on the others).
   *
   * Holding this lock as well makes a node run them one after the other, so
   * the second reads the first's revision and votes "Output Stream Position
   * Incorrect" where it was ordered second, exactly as for a shared output
   * stream. Local to this node: nothing on the wire changes.
   *
   * Undefined for the default namespace (its contracts have no data
   * document). A contract named by its label locks under namespace and label,
   * padded past the length under which a key is not locked.
   */
  public static contractDataKey(tx: { $namespace?: unknown; $contract?: unknown } | undefined): string | undefined {
    const contract = tx?.$contract;
    const namespace = tx?.$namespace;
    if (typeof contract !== "string" || !contract || namespace === "default") return undefined;
    const id = contract.length >= 64 ? contract.substring(0, 64) : `${String(namespace)}/${contract}`;
    return `${id}:data`.padStart(61, "~");
  }

  /**
   * Holds information about stream locks
   * In the future we can add a lock time and have a timeout to release locks
   * this shouldn't happen as V1 solves this problem however maybe useful.
   * Alternatively, on process exit we can trigger release.
   *
   * Currently we do not have to concern ourselves on input and output lock differential
   *
   * @private
   * @static
   * @type {{ [stream: string]: {
   *     umid: string,
   *     time: number
   *   } }}
   */
  private static cell: Map<
    string,
    {
      umid: string;
      time: number;
    }
  > = new Map();

  /**
   * Holds the current timer job
   *
   * @private
   * @static
   * @type {NodeJS.Timeout}
   */
  private static timer: NodeJS.Timeout | null;

  /**
   * Check the locker has a stream locked
   *
   * @static
   * @param {string} stream
   * @return {*}  {boolean}
   */
  public static has(stream: string): boolean {
    return this.cell.has(stream);
  }

  /**
   * Checks to see if the stream is locked to this value (umid or spi)
   *
   * @static
   * @param {string} stream
   * @param {string} umid
   * @return {*}  {boolean}
   */
  public static is(stream: string, umid: string): boolean {
    if (this.has(stream)) {
      return this.cell.get(stream)!.umid === umid;
    }
    return false;
  }

  /**
   * Which transaction currently holds this stream, if any.
   *
   * is() answers "is it this umid?", which only helps a caller that
   * already knows which umid to guess. SPI needs the opposite direction:
   * given a locked stream, find out who holds it, so it can ask whether
   * that holder is ever going to commit. getLocks() could answer too, but
   * it rebuilds the entire map through Object.fromEntries on every call -
   * fine for the debug endpoint it was written for, wasteful on a sampling
   * path that runs per stream per transaction.
   *
   * @static
   * @param {string} stream
   * @return {*}  {(string | undefined)} the holding umid, or undefined
   */
  public static holder(stream: string): string | undefined {
    return this.cell.get(stream)?.umid;
  }

  /**
   * Attempts to lock streams
   *
   * @static
   * @param {string} stream
   * @param {string} umid
   * @returns {boolean} indicate whether all the locks were acquired
   */
  public static hold(stream: string, umid: string): boolean;
  public static hold(stream: string[], umid: string): boolean;
  public static hold(stream: string | string[], umid: string): boolean {
    if (Array.isArray(stream)) {
      // All or nothing. Streams are taken from the last to the first and
      // the first one already held stops it, so a refused attempt - by far
      // the commonest under contention, and repeated for as long as the
      // transaction waits - costs one lookup per stream up to that point.
      //
      // The clock is read, and the one lock record that every stream of this
      // call shares is made, only once a stream has been taken: a refusal
      // that comes at the first stream allocates nothing. Streams under 60
      // characters are labels or self-signed streams and need no lock.
      let lock: { umid: string; time: number } | undefined;
      const count = stream.length;
      let i = count;
      while (i--) {
        const s = stream[i];
        if (s.length > 60) {
          if (this.cell.has(s)) {
            if (ActiveLogger.enableDebug) {
              ActiveLogger.debug(`RR - ${umid} - LD - ${this.cell.get(s)!.umid}`);
            }
            // Give back only what this call took (those after i, which are
            // exactly the streams whose record is ours).
            if (lock) {
              for (let j = i + 1; j < count; j++) {
                if (this.cell.get(stream[j]) === lock) this.cell.delete(stream[j]);
              }
            }
            return false;
          }
          this.cell.set(s, (lock ??= { umid, time: Date.now() }));
        }
      }
      return true;
    } else {
      // Single stream lock.
      // Heuristic: ignore short strings which are likely labels or self-signed streams not needing a lock.
      if (stream.length < 60) {
        return true;
      }
 
      // Is the single stream available?
      if (!this.cell.has(stream)) {
        this.cell.set(stream, {
          umid,
          time: Date.now(),
        });
        return true;
      }
      if (ActiveLogger.enableDebug) {
        ActiveLogger.debug(`Lock busy for ${stream}. Held by ${this.cell.get(stream)!.umid}, requested by ${umid}.`);
      }
      return false;
    }
  }

  /**
   * Release stream lock
   *
   * @static
   * @param {string} stream
   * @param {string} umid
   */
  public static release(stream: string, umid: string): boolean;
  public static release(stream: string[], umid: string): boolean;
  public static release(stream: string | string[], umid: string): boolean {
    if (Array.isArray(stream)) {
      let i = stream.length;
      while (i--) {
        // This maybe the problem being pushed to the bottom of the stack
        //Locker.release(stream[i], umid);
        if (this.cell.get(stream[i])?.umid === umid) {
          this.cell.delete(stream[i]);
        }
      }
    } else {
      if (this.cell.get(stream)?.umid === umid) {
        this.cell.delete(stream);
      }
    }
    // Can always return true even if wasn't released
    return true;
  }

  /**
   * Checks to make sure locks have been released. If 10 minutes has passed good chance
   * something has crashed before they could get released properly
   *
   * @static
   */
  public static checker() {
    if (!Locker.timer) {
      Locker.timer = setTimeout(() => {
        this.checkLocks();
        // Unset so can setup next call
        this.timer = null;
        this.checker();
      }, CHECKER_TIMER);
    }
  }

  /**
   * Return Current Locks
   *
   * @static
   * @return {*}  {{ [stream: string]: {
   *     umid: string;
   *     time: number;
   *   } }}
   */
  public static getLocks(): {
    [stream: string]: {
      umid: string;
      time: number;
    };
  } {
    // Returned as a plain object still - the one consumer (host.ts's
    // /a/locks status endpoint) JSON.stringify()s this, and Map doesn't
    // serialize the same way. Called rarely (a debug/status endpoint,
    // not the transaction hot path), so the conversion cost here is
    // irrelevant.
    return Object.fromEntries(this.cell);
  }

  /**
   * Check locks for any that are stuck
   *
   * @static
   * @param {number} [releaseTime=AUTO_RELEASE_TIME]
   */
  public static checkLocks(releaseTime: number = AUTO_RELEASE_TIME) {
    // Loop cell and release if 10 minutes has passed. Snapshot to an
    // array first (same as the original Object.keys() version) rather
    // than iterating the live Map directly while release() deletes from
    // it mid-loop.
    const locks = Array.from(this.cell.entries());
    for (let i = locks.length; i--; ) {
      const [stream, entry] = locks[i];
      if (this.cell.has(stream) && Date.now() - entry.time >= releaseTime) {
        ActiveLogger.warn(
          `Auto-releasing stuck lock for stream ${stream} held by ${entry.umid}`
        );
        Locker.release(stream, entry.umid);
      }
    }
  }
}

// Startup Checker
Locker.checker();
