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

import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { readPlainFile } from "@activeledger/activeagent";

/** Writes JSON to a new file (0600), fsyncs it, renames it over the old one and fsyncs the folder */
export const writeJsonAtomic = (file: string, value: unknown): void => {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}`);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 1) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  const dir = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(dir);
  } finally {
    fs.closeSync(dir);
  }
};

export const readJson = <T>(file: string, fallback: T, maxBytes = 4 * 1024 * 1024): T => {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(readPlainFile(file, maxBytes));
};

/**
 * Approval nonces the updater has acted on. A nonce is recorded (and
 * fsynced) before the run it starts takes its first step, so a replayed
 * approval is refused across restarts.
 */
export class NonceStore {
  /** An approval lives 5 minutes; a nonce is kept well past any approval that could carry it */
  public static KEEP_MS = 30 * 60_000;
  /** Clock difference allowed between the agent and the updater */
  public static SKEW_MS = 5 * 60_000;
  /** How far the wall clock may fall below the highest time this store has seen before approvals are refused */
  public static BACKWARD_TOLERANCE_MS = 60_000;
  public static MAX = 10_000;
  /** nonce -> store-time expiry (e), the approval's wall-clock expiry (a), and an optional value (v) */
  private entries: Map<string, { e: number; a: number; v?: number }>;
  /**
   * The store's own time: it starts from the stored high-water mark (or the
   * wall clock for a new store) and moves only with the monotonic clock.
   */
  private hwm: number;
  private base: number;
  /** The highest wall-clock time seen; never goes back */
  private wallHwm: number;
  constructor(
    private file: string,
    private now: () => number = Date.now,
    private mono: () => number = () => performance.now()
  ) {
    let raw: any = {};
    try {
      raw = readJson<any>(file, {});
    } catch {
      // unreadable or past the size cap: started again
    }
    const wall = this.now();
    this.hwm = Number.isFinite(raw.hwm) ? raw.hwm : wall;
    this.wallHwm = Math.max(Number.isFinite(raw.wallHwm) ? raw.wallHwm : 0, wall);
    this.base = this.mono();
    this.entries = new Map();
    if (raw.entries && typeof raw.entries === "object") {
      for (const [n, x] of Object.entries<any>(raw.entries)) if (Number.isFinite(x?.e) && Number.isFinite(x?.a)) this.entries.set(n, { e: x.e, a: x.a, ...(Number.isFinite(x.v) ? { v: x.v } : {}) });
    }
    // Earlier formats: kept for the full time from now
    for (const n of [...(Array.isArray(raw.used) ? raw.used : []), ...Object.keys(raw.at ?? {}), ...Object.keys(raw.expires ?? {})]) {
      if (!this.entries.has(n)) this.entries.set(n, { e: this.hwm + NonceStore.KEEP_MS, a: wall + NonceStore.KEEP_MS });
    }
  }
  private time(): number {
    return this.hwm + Math.max(0, this.mono() - this.base);
  }
  public has(nonce: string): boolean {
    return this.entries.has(nonce);
  }
  public get(nonce: string): number | undefined {
    return this.entries.get(nonce)?.v;
  }
  /** Why approvals are refused now: the wall clock is below the highest time this store has seen */
  public clockRefusal(): string | undefined {
    const wall = this.now();
    if (wall < this.wallHwm - NonceStore.BACKWARD_TOLERANCE_MS) return `the clock reads ${new Date(wall).toISOString()}, before ${new Date(this.wallHwm).toISOString()} already seen; fix the clock first`;
    return undefined;
  }
  /**
   * Records a nonce. One is pruned only when it is past both its store-time
   * keep and its approval's wall-clock expiry plus skew; a full store refuses
   * a new one and never evicts an old one.
   */
  public add(nonce: string, approvalExpires?: number, value?: number): void {
    if (this.entries.has(nonce)) return;
    const t = this.time();
    const wall = this.now();
    for (const [n, x] of this.entries) if (t > x.e && wall > x.a + NonceStore.SKEW_MS) this.entries.delete(n);
    if (this.entries.size >= NonceStore.MAX) throw Object.assign(new Error("the nonce store is full; try again later"), { code: "FULL" });
    const a = Number.isFinite(approvalExpires) ? Math.max(approvalExpires as number, wall) : wall + NonceStore.KEEP_MS;
    this.entries.set(nonce, { e: t + NonceStore.KEEP_MS, a, ...(value !== undefined ? { v: value } : {}) });
    this.wallHwm = Math.max(this.wallHwm, wall);
    writeJsonAtomic(this.file, { hwm: t, wallHwm: this.wallHwm, entries: Object.fromEntries(this.entries) });
  }
}

/** Takes an exclusive lock file; false when another holder has it */
export const takeLock = (file: string): boolean => {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
};

/** Makes the updater's own folder, private to its user */
export const ensurePrivateDir = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
};
