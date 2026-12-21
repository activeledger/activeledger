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
import { createHash } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";

export interface AuditInput {
  owner: { label?: string; keyHash: string | null };
  action: string;
  request?: { method: string; path: string };
  result: string | number;
  detail?: string;
}

export interface AuditEntry extends AuditInput {
  seq: number;
  time: string;
  prev: string;
  hash: string;
}

const GENESIS = "0".repeat(64);

/** The hash of an entry: sha256 of its canonical JSON without `hash` */
export const entryHash = (entry: Omit<AuditEntry, "hash"> & { hash?: string }): string => {
  const { hash: _hash, ...rest } = entry;
  return createHash("sha256").update(ActiveCrypto.canonicalJson(rest)).digest("hex");
};

/** Reads the last complete line of a file without reading all of it */
const lastLine = (file: string): string | undefined => {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return undefined;
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n").filter((l) => l.trim());
    return lines[lines.length - 1];
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * The audit log: one JSON object per line, opened for append only, each
 * entry carrying the hash of the one before. A changed, removed or
 * reordered line breaks the chain, which `verify` reports.
 */
export class AuditLog {
  private seq = 0;
  private prev = GENESIS;

  constructor(private file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const last = lastLine(file);
    if (last) {
      const entry = JSON.parse(last) as AuditEntry;
      this.seq = entry.seq;
      this.prev = entry.hash;
    }
  }

  public append(input: AuditInput, now: Date = new Date()): AuditEntry {
    const base = { seq: this.seq + 1, time: now.toISOString(), ...input, prev: this.prev };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    // "a" is O_APPEND: every write goes to the end, whatever else has the file open
    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(entry) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.seq = entry.seq;
    this.prev = entry.hash;
    return entry;
  }

  /**
   * At most `limit` entries after `after` (by seq), or the latest `limit`
   * when `after` is not given, and the chain check over the whole file
   */
  public read(after: number | undefined, limit = 200): { entries: AuditEntry[]; chain: ChainCheck } {
    const { entries, chain } = AuditLog.verify(this.file);
    return {
      entries: after === undefined ? entries.slice(-limit) : entries.filter((e) => e.seq > after).slice(0, limit),
      chain,
    };
  }

  /** Walks the file and checks every link */
  public static verify(file: string): { entries: AuditEntry[]; chain: ChainCheck } {
    const entries: AuditEntry[] = [];
    if (!fs.existsSync(file)) return { entries, chain: { ok: true, count: 0 } };
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    let prev = GENESIS;
    let seq = 0;
    for (let i = 0; i < lines.length; i++) {
      let entry: AuditEntry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        return { entries, chain: { ok: false, count: entries.length, brokenAtLine: i + 1, reason: "not JSON" } };
      }
      const reason =
        entry.prev !== prev
          ? "prev does not match the entry before"
          : entry.seq !== seq + 1
            ? "seq out of order"
            : entry.hash !== entryHash(entry)
              ? "hash does not match the entry"
              : undefined;
      if (reason) {
        return { entries, chain: { ok: false, count: entries.length, brokenAtLine: i + 1, reason } };
      }
      entries.push(entry);
      prev = entry.hash;
      seq = entry.seq;
    }
    return { entries, chain: { ok: true, count: entries.length, head: prev.slice(0, 8) } };
  }
}

export interface ChainCheck {
  ok: boolean;
  count: number;
  head?: string;
  brokenAtLine?: number;
  reason?: string;
}
