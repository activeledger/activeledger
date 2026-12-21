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
  public static MAX = 10_000;
  /** nonce -> the store time after which it may be pruned */
  private expires: Map<string, number>;
  /**
   * The store's own time: it starts from the stored high-water mark (or the
   * wall clock for a new store) and moves only with the monotonic clock, so
   * a wall clock that jumps forward and back never prunes a nonce early.
   */
  private hwm: number;
  private base: number;
  constructor(
    private file: string,
    now: () => number = Date.now,
    private mono: () => number = () => performance.now()
  ) {
    const raw = readJson<{ used?: string[]; at?: Record<string, number>; expires?: Record<string, number>; hwm?: number }>(file, {});
    this.hwm = Number.isFinite(raw.hwm) ? (raw.hwm as number) : now();
    this.base = this.mono();
    this.expires = new Map(Object.entries(raw.expires ?? {}));
    for (const n of [...(raw.used ?? []), ...Object.keys(raw.at ?? {})]) if (!this.expires.has(n)) this.expires.set(n, this.hwm + NonceStore.KEEP_MS);
  }
  private time(): number {
    return this.hwm + Math.max(0, this.mono() - this.base);
  }
  public has(nonce: string): boolean {
    return this.expires.has(nonce);
  }
  /** Records a nonce; expired ones are pruned, and when the store is still full a new one is refused, never an old one evicted */
  public add(nonce: string): void {
    if (this.expires.has(nonce)) return;
    const t = this.time();
    for (const [n, e] of this.expires) if (e < t) this.expires.delete(n);
    if (this.expires.size >= NonceStore.MAX) throw Object.assign(new Error("the nonce store is full; try again later"), { code: "FULL" });
    this.expires.set(nonce, t + NonceStore.KEEP_MS);
    writeJsonAtomic(this.file, { hwm: t, expires: Object.fromEntries(this.expires) });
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
