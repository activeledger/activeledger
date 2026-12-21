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
  private used: Set<string>;
  constructor(private file: string) {
    this.used = new Set(readJson<{ used: string[] }>(file, { used: [] }).used);
  }
  public has(nonce: string): boolean {
    return this.used.has(nonce);
  }
  public add(nonce: string): void {
    this.used.add(nonce);
    // An approval lives minutes; the last 10000 nonces cover far more than that
    writeJsonAtomic(this.file, { used: [...this.used].slice(-10000) });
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
