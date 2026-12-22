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
import { readPlainFile } from "./safefile";

export interface AuditInput {
  /** keyHash is set only for a key pinned on this node; `claimed` marks a request naming a key that is not */
  owner: { label?: string; keyHash: string | null; claimed?: "unpinned"; sigVersion?: number; via?: "session" };
  action: string;
  request?: { method: string; path: string };
  result: string | number;
  detail?: string;
  /** The key an entry is about (`owner.add`, `owner.remove`), apart from the owner who acted */
  subject?: { label: string; keyHash: string };
  /** The client address of a login, claim or invite, and whether an owner has signed in from it before */
  client?: { address: string; newAddress: boolean };
  /** A step-up approval as granted, used or cancelled, with the assertion that granted it */
  approval?: Record<string, unknown>;
  /** A `refused.summary` entry: what was not written in full in its minute (see AuditBudget) */
  summary?: Record<string, unknown>;
}

export interface AuditEntry extends AuditInput {
  seq: number;
  time: string;
  prev: string;
  hash: string;
}

export interface ChainBreak {
  /** The segment file name and line (from 1) */
  file: string;
  line: number;
  seq?: number;
  reason: string;
}

export interface ChainCheck {
  ok: boolean;
  count: number;
  /** The last entry: the page keeps it to notice the log going backwards */
  head?: { seq: number; hash: string };
  /** The hash of entry 1: the page keys the head it keeps on it, so a log that starts again is noticed */
  first?: string;
  /** Every link that does not hold (the first 100); the entries are still returned */
  breaks: ChainBreak[];
}

export interface AuditOptions {
  /** The current file is rotated to a numbered segment once it reaches this size */
  maxBytes?: number;
  /** How long an append waits for another writer's lock; 0 fails at once */
  lockTimeoutMs?: number;
}

const GENESIS = "0".repeat(64);
const MAX_BREAKS = 100;
/** Entries kept in memory after the checkpoint, so `/o/audit` reads only what was added since */
const RECENT = 500;
/** A segment recorded as clean is read again once this long after it was checked */
const CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The hash of an entry: sha256 of its canonical JSON without `hash` */
export const entryHash = (entry: Omit<AuditEntry, "hash"> & { hash?: string }): string => {
  const { hash: _hash, ...rest } = entry;
  return createHash("sha256").update(ActiveCrypto.canonicalJson(rest)).digest("hex");
};

const { O_WRONLY, O_RDWR, O_RDONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;

/**
 * Opens an audit file without following a symbolic link, and only if it is
 * a plain file with one link: a link in the agent's folder cannot send a
 * write (or a truncate) to another file.
 */
const openPlain = (file: string, flags: number, mode = 0o600): number => {
  const fd = fs.openSync(file, flags | O_NOFOLLOW, mode);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error(`audit file is not a plain file with one link (${file})`);
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
};

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const parse = (line: string): AuditEntry | undefined => {
  try {
    const e = JSON.parse(line);
    return e && typeof e === "object" && typeof e.hash === "string" && Number.isInteger(e.seq) ? e : undefined;
  } catch {
    return undefined;
  }
};

const sizeOf = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

/** The last entry that parses in the final 64 KiB of a file */
const lastEntry = (file: string): AuditEntry | undefined => {
  let fd: number;
  try {
    fd = openPlain(file, O_RDONLY);
  } catch {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const e = lines[i].trim() ? parse(lines[i]) : undefined;
      if (e) return e;
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
};

/** Rotated segments of `file`, oldest first: `<file>.<12-digit last seq>` */
export const auditSegments = (file: string): string[] => {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(base + ".") && /^\d{12}$/.test(n.slice(base.length + 1)))
    .sort()
    .map((n) => path.join(dir, n));
};

/** Walks lines of one file and checks each link, from a starting seq and hash */
class Walker {
  public count = 0;
  public breaks: ChainBreak[] = [];
  public broken = 0;
  public first?: string;
  constructor(
    public seq = 0,
    public prev = GENESIS,
    private keep = Infinity,
    public entries: AuditEntry[] = [],
    private onEntry?: (entry: AuditEntry) => void
  ) {}

  public lines(file: string, text: string, firstLine = 1): void {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const entry = parse(lines[i]);
      const at = { file: path.basename(file), line: firstLine + i };
      if (!entry) {
        this.fault({ ...at, reason: "not an audit entry" });
        continue;
      }
      const reason =
        entry.prev !== this.prev
          ? "prev does not match the entry before"
          : entry.seq !== this.seq + 1
            ? "seq out of order"
            : entry.hash !== entryHash(entry)
              ? "hash does not match the entry"
              : undefined;
      if (reason) this.fault({ ...at, seq: entry.seq, reason });
      // Carry on from this entry, so one break does not hide what follows
      if (this.first === undefined && entry.seq === 1) this.first = entry.hash;
      this.prev = entry.hash;
      this.seq = entry.seq;
      this.count++;
      this.onEntry?.(entry);
      this.entries.push(entry);
      if (this.entries.length > this.keep) this.entries.splice(0, this.entries.length - this.keep);
    }
  }

  private fault(b: ChainBreak): void {
    this.broken++;
    if (this.breaks.length < MAX_BREAKS) this.breaks.push(b);
  }

  public check(): ChainCheck {
    return {
      ok: this.broken === 0,
      count: this.count,
      ...(this.count ? { head: { seq: this.seq, hash: this.prev } } : {}),
      ...(this.first ? { first: this.first } : {}),
      breaks: this.breaks,
    };
  }
}

/**
 * The audit log: one JSON object per line, each entry carrying the hash of
 * the one before. A changed, removed or reordered line breaks the chain,
 * which `verify` reports. The current file is rotated to a numbered segment
 * at `maxBytes`; the chain runs on across segments, so the first entry of a
 * segment carries the head hash of the one before.
 *
 * Every append takes `<file>.lock` and reads the last entry from the file
 * under it. Only the agent writes the log; its files are opened without
 * following links.
 */
/** A lock older than this is stale whoever holds it */
const LOCK_MAX_MS = 30000;
/** An empty or unreadable lock older than this is stale */
const LOCK_EMPTY_GRACE_MS = 2000;
/** A lock held by another user's process older than this is stale */
const LOCK_FOREIGN_RECENT_MS = 5000;

export class AuditLog {
  private readonly maxBytes: number;
  private readonly lockTimeoutMs: number;
  /** How far `/o/audit` has checked: the current file's inode and offset, and the chain state there */
  private checkpoint?: { ino: number; offset: number; line: number; walker: Walker; mtimeMs?: number; ctimeMs?: number };

  constructor(private file: string, options: AuditOptions = {}) {
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  }

  /**
   * Creates the audit folder at the first write, never at construction, so
   * a refused start (as root, or with a wrong node folder) leaves nothing
   * behind. A folder that cannot be made gives a plain message.
   */
  private ensureFolder(): void {
    const dir = path.dirname(this.file);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e: any) {
      throw new Error(`the audit folder ${dir} cannot be created (${e?.code ?? e?.message ?? e}); check the node folder in the agent config and that the agent's user owns ${dir}`);
    }
  }

  /**
   * Runs `fn` holding the lock file. A lock left by a process that has gone
   * (or older than 30 s) is removed. Waits up to `lockTimeoutMs` for a live
   * holder, then throws.
   */
  private locked<T>(fn: () => T): T {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let made = false;
    for (;;) {
      try {
        const fd = fs.openSync(lock, "wx", 0o644);
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        break;
      } catch (e: any) {
        if ((e?.code === "ENOENT" || e?.code === "ENOTDIR") && !made) {
          this.ensureFolder();
          made = true;
          continue;
        }
        if (e?.code !== "EEXIST") throw e;
      }
      const stale = this.staleLock(lock);
      if (stale !== undefined) {
        try {
          // Only the lock that was judged stale: another writer may have replaced it since
          if (fs.statSync(lock).ino === stale) fs.unlinkSync(lock);
        } catch {
          // Another writer removed it first
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`audit log is locked (${lock})`);
      sleep(5);
    }
    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(lock);
      } catch {
        // Already gone
      }
    }
  }

  /**
   * The inode of the lock when it is stale, judged on its modified time
   * first so a lock that cannot be read is still judged:
   * - older than LOCK_MAX_MS;
   * - empty, unreadable or not a pid, and older than LOCK_EMPTY_GRACE_MS (a
   *   writer puts its pid in at once);
   * - our own pid (nothing here holds a lock across calls), or a process
   *   that has gone;
   * - another user's process (EPERM), unless the lock is younger than
   *   LOCK_FOREIGN_RECENT_MS: an append holds it for milliseconds.
   */
  private staleLock(lock: string, now = Date.now()): number | undefined {
    let st: fs.Stats;
    try {
      st = fs.statSync(lock);
    } catch {
      return undefined;
    }
    const age = now - st.mtimeMs;
    if (age > LOCK_MAX_MS) return st.ino;
    let pid: number;
    try {
      const text = fs.readFileSync(lock, "utf8").trim();
      pid = /^\d+$/.test(text) ? Number(text) : 0;
    } catch {
      pid = 0;
    }
    if (pid <= 0) return age > LOCK_EMPTY_GRACE_MS ? st.ino : undefined;
    // Our own pid: left by an earlier run (a container's pid 1 is reused)
    if (pid === process.pid) return st.ino;
    try {
      process.kill(pid, 0);
    } catch (e: any) {
      if (e?.code === "ESRCH") return st.ino;
      if (e?.code === "EPERM") return age > LOCK_FOREIGN_RECENT_MS ? st.ino : undefined;
    }
    return undefined;
  }

  /**
   * Cuts an incomplete last line (a write that did not finish) back to the
   * last whole line. Returns the bytes removed. Call holding the lock.
   */
  private cutTornLine(): number {
    let fd: number;
    try {
      fd = openPlain(this.file, O_RDWR);
    } catch (e: any) {
      if (e?.code === "ENOENT") return 0;
      throw e;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (!size) return 0;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] === 0x0a) return 0;
      // Find the last newline, reading back in blocks
      let end = 0;
      for (let pos = size; pos > 0 && !end; ) {
        const length = Math.min(pos, 64 * 1024);
        pos -= length;
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, pos);
        const nl = buffer.lastIndexOf(0x0a);
        if (nl >= 0) end = pos + nl + 1;
      }
      fs.ftruncateSync(fd, end);
      fs.fsyncSync(fd);
      return size - end;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** The last entry written: in the current file, or the newest segment after a rotation */
  private tail(): AuditEntry | undefined {
    const current = lastEntry(this.file);
    if (current) return current;
    const segments = auditSegments(this.file);
    return segments.length ? lastEntry(segments[segments.length - 1]) : undefined;
  }

  private write(input: AuditInput, now: Date): AuditEntry {
    const last = this.tail();
    // A change this handle did not make: check the whole chain at the next read, before this write can hide it
    if (this.changedOutside()) this.checkpoint = undefined;
    let rotated = false;
    if (last && sizeOf(this.file) >= this.maxBytes) {
      // The checkpoint reads to the end of this file first, so after the rename it carries on in the new one
      if (this.checkpoint) this.advance();
      fs.renameSync(this.file, `${this.file}.${String(last.seq).padStart(12, "0")}`);
      rotated = true;
    }
    const base = {
      seq: (last?.seq ?? 0) + 1,
      time: now.toISOString(),
      ...input,
      ...(input.detail !== undefined ? { detail: String(input.detail).slice(0, 256) } : {}),
      prev: last?.hash ?? GENESIS,
    };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    // O_APPEND: every write goes to the end
    const fd = openPlain(this.file, O_WRONLY | O_APPEND | O_CREAT);
    try {
      fs.writeSync(fd, JSON.stringify(entry) + "\n");
      fs.fsyncSync(fd);
      const st = fs.fstatSync(fd);
      const cp = this.checkpoint;
      if (cp && rotated) {
        // Its own rotation: the checkpoint moves to the start of the new current file
        Object.assign(cp, { ino: st.ino, offset: 0, line: 1 });
      }
      if (cp && cp.ino === st.ino) {
        cp.mtimeMs = st.mtimeMs;
        cp.ctimeMs = st.ctimeMs;
      }
    } finally {
      fs.closeSync(fd);
    }
    return entry;
  }

  public append(input: AuditInput, now: Date = new Date()): AuditEntry {
    return this.locked(() => {
      const cut = this.cutTornLine();
      if (cut) this.write(recoveredEntry(cut), now);
      return this.write(input, now);
    });
  }

  /**
   * At start: cut an incomplete last line (writing a `recovered` entry),
   * check the whole chain, and write the result as a `start` entry. With
   * `checkpointFile`, the check is `verifyIncremental`: sealed segments
   * recorded clean there (and checked within a day) are not read again.
   */
  public start(now: Date = new Date(), checkpointFile?: string): ChainCheck {
    return this.locked(() => {
      const cut = this.cutTornLine();
      if (cut) this.write(recoveredEntry(cut), now);
      let chain: ChainCheck;
      try {
        chain = checkpointFile ? this.verifyIncremental(checkpointFile, now.getTime()) : AuditLog.verify(this.file, 0).chain;
      } catch (e: any) {
        // A segment that cannot be read as a plain file with one link is a broken chain
        chain = { ok: false, count: 0, breaks: [{ file: path.basename(this.file), line: 0, reason: `not checked: ${String(e?.message ?? e).slice(0, 120)}` }] };
      }
      this.write(
        {
          owner: { label: "agent", keyHash: null },
          action: "start",
          result: chain.ok ? "chain intact" : "chain broken",
          detail: `${chain.count} entries checked, ${chain.breaks.length} breaks`,
        },
        now
      );
      return chain;
    });
  }

  /**
   * True when the current file was changed since this handle last read or
   * wrote it: another inode, or a modified or change time other than the one
   * recorded (an edit in place keeps the inode and size). Also true before
   * the first read.
   */
  public changedOutside(): boolean {
    const cp = this.checkpoint;
    if (!cp || cp.mtimeMs === undefined) return true;
    try {
      const st = fs.statSync(this.file);
      return st.ino !== cp.ino || st.mtimeMs !== cp.mtimeMs || st.ctimeMs !== cp.ctimeMs;
    } catch {
      return cp.ino !== -1;
    }
  }

  /** The chain check from the checkpoint, as `/o/audit` makes it */
  public check(): ChainCheck {
    return this.advance().check();
  }

  /** Checks what was added since the checkpoint; the whole chain the first time, when the file was replaced, or when it changed in a way this handle did not record */
  private advance(): Walker {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(this.file);
    } catch {
      stat = undefined;
    }
    let cp = this.checkpoint;
    // Changed in place since the last read or own write: walk everything again
    if (cp && stat && stat.ino === cp.ino && (stat.mtimeMs !== cp.mtimeMs || stat.ctimeMs !== cp.ctimeMs)) cp = this.checkpoint = undefined;
    if (cp && stat && stat.ino === cp.ino && stat.size >= cp.offset) {
      Object.assign(cp, this.readFrom(this.file, cp.offset, cp.line, cp.walker));
      return cp.walker;
    }
    if (cp) {
      // Rotated since: finish the old file (now a segment), then any later segments and the new file
      const segments = auditSegments(this.file);
      const i = segments.findIndex((s) => fs.statSync(s).ino === cp.ino);
      if (i >= 0 && fs.statSync(segments[i]).size >= cp.offset) {
        this.readFrom(segments[i], cp.offset, cp.line, cp.walker);
        for (const later of segments.slice(i + 1)) this.readFrom(later, 0, 1, cp.walker);
        const at = stat ? this.readFrom(this.file, 0, 1, cp.walker) : { offset: 0, line: 1 };
        this.checkpoint = { ino: stat?.ino ?? -1, ...at, walker: cp.walker, mtimeMs: stat?.mtimeMs, ctimeMs: stat?.ctimeMs };
        return cp.walker;
      }
    }
    const walker = new Walker(0, GENESIS, RECENT);
    for (const segment of auditSegments(this.file)) this.readFrom(segment, 0, 1, walker);
    const at = stat ? this.readFrom(this.file, 0, 1, walker) : { offset: 0, line: 1 };
    this.checkpoint = { ino: stat?.ino ?? -1, ...at, walker, mtimeMs: stat?.mtimeMs, ctimeMs: stat?.ctimeMs };
    return walker;
  }

  /** Reads whole lines from `offset` (line number `line`); returns where the next read starts */
  private readFrom(file: string, offset: number, line: number, walker: Walker): { offset: number; line: number } {
    const size = sizeOf(file);
    if (size <= offset) return { offset, line };
    const fd = openPlain(file, O_RDONLY);
    try {
      const buffer = Buffer.alloc(size - offset);
      fs.readSync(fd, buffer, 0, buffer.length, offset);
      const end = buffer.lastIndexOf(0x0a) + 1;
      if (!end) return { offset, line };
      const text = buffer.subarray(0, end).toString("utf8");
      walker.lines(file, text, line);
      return { offset: offset + end, line: line + text.split("\n").length - 1 };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * At most `limit` entries after `after` (by seq), or the latest `limit`
   * when `after` is not given, and the chain check. Reads only what was
   * added since the last call.
   */
  public read(after: number | undefined, limit = 200): { entries: AuditEntry[]; chain: ChainCheck } {
    const walker = this.advance();
    const chain = walker.check();
    const recent = walker.entries;
    if (after === undefined) return { entries: recent.slice(-limit), chain };
    if (!recent.length || after >= recent[0].seq - 1) {
      return { entries: recent.filter((e) => e.seq > after).slice(0, limit), chain };
    }
    // Older than the entries held: read the files that can hold them. A
    // segment is named for its last seq, so those named at or below `after`
    // are skipped, and reading stops at `limit`.
    const found: AuditEntry[] = [];
    const segments = auditSegments(this.file).filter((f) => Number(f.slice(this.file.length + 1)) > after);
    for (const f of [...segments, this.file]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, "utf8").split("\n")) {
        const e = line.trim() ? parse(line) : undefined;
        if (e && e.seq > after) found.push(e);
        if (found.length >= limit) return { entries: found, chain };
      }
    }
    return { entries: found, chain };
  }

  /**
   * The whole chain, as `verify`, walking again only what changed. Each
   * sealed segment that checked clean is recorded (its size and modified
   * time, and the chain state before and after) in `checkpointFile`; a
   * segment that matches is not read, so the work is the current file and
   * any segment that changed. The start check uses this too, with the same checkpoint; `verify` reads every segment.
   */
  public verifyIncremental(checkpointFile: string, now: number = Date.now()): ChainCheck {
    type Seen = { size: number; mtimeMs: number; ino: number; ctimeMs: number; checkedAt: number; fromSeq: number; fromHash: string; seq: number; hash: string; count: number; first?: string };
    let known: Record<string, Seen> = {};
    try {
      known = JSON.parse(readPlainFile(checkpointFile));
    } catch {
      known = {};
    }
    const kept: Record<string, Seen> = {};
    const walker = new Walker(0, GENESIS, 0);
    for (const f of auditSegments(this.file)) {
      const name = path.basename(f);
      const st = fs.statSync(f);
      const c = known[name];
      if (c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ino === st.ino && c.ctimeMs === st.ctimeMs && now - c.checkedAt < CHECKPOINT_MAX_AGE_MS && c.fromSeq === walker.seq && c.fromHash === walker.prev) {
        walker.seq = c.seq;
        walker.prev = c.hash;
        walker.count += c.count;
        if (walker.first === undefined && c.first) walker.first = c.first;
        kept[name] = c;
        continue;
      }
      const from = { seq: walker.seq, hash: walker.prev, count: walker.count, broken: walker.broken, first: walker.first };
      walker.lines(f, readPlainFile(f, Number.MAX_SAFE_INTEGER));
      if (walker.broken === from.broken) {
        kept[name] = {
          size: st.size,
          mtimeMs: st.mtimeMs,
          ino: st.ino,
          ctimeMs: st.ctimeMs,
          checkedAt: now,
          fromSeq: from.seq,
          fromHash: from.hash,
          seq: walker.seq,
          hash: walker.prev,
          count: walker.count - from.count,
          ...(from.first === undefined && walker.first ? { first: walker.first } : {}),
        };
      }
    }
    if (fs.existsSync(this.file)) walker.lines(this.file, readPlainFile(this.file, Number.MAX_SAFE_INTEGER));
    try {
      const tmp = `${checkpointFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
      fs.renameSync(tmp, checkpointFile);
    } catch {
      // The next check reads the segments again
    }
    return walker.check();
  }

  /** Walks every segment and the current file and checks every link; keeps the last `keep` entries */
  public static verify(
    file: string,
    keep = Infinity,
    onEntry?: (entry: AuditEntry) => void
  ): { entries: AuditEntry[]; chain: ChainCheck } {
    const walker = new Walker(0, GENESIS, keep, [], onEntry);
    for (const f of [...auditSegments(file), file]) {
      if (!fs.existsSync(f)) continue;
      walker.lines(f, fs.readFileSync(f, "utf8"));
    }
    return { entries: walker.entries, chain: walker.check() };
  }
}

const recoveredEntry = (bytes: number): AuditInput => ({
  owner: { label: "agent", keyHash: null },
  action: "recovered",
  result: "incomplete last line removed",
  detail: `${bytes} bytes`,
});

/**
 * The owners the log records, from its most recent `owners.snapshot` entry
 * (which restates them all) forward, reading files newest first only back
 * to that snapshot; the whole log when there is none. Every entry read is
 * in the hash chain, which the start check verifies; nothing is taken from
 * a file outside it.
 */
export const ownersFromLog = (file: string): { logged: Map<string, string>; confirms: Set<string>; filesRead: number } => {
  const files = [...auditSegments(file), file].filter((f) => fs.existsSync(f));
  const read: AuditEntry[][] = [];
  let from = -1;
  for (let i = files.length - 1; i >= 0 && from < 0; i--) {
    const entries: AuditEntry[] = [];
    for (const line of fs.readFileSync(files[i], "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A broken line is the chain check's to report
      }
    }
    read.unshift(entries);
    const at = entries.map((e) => e.action).lastIndexOf("owners.snapshot");
    if (at >= 0) {
      read[0] = entries.slice(at);
      from = i;
    }
  }
  const logged = new Map<string, string>();
  const confirms = new Set<string>();
  for (const e of read.flat()) {
    if (e.action === "owners.snapshot") {
      logged.clear();
      confirms.clear();
      const s = (e.summary ?? {}) as { owners?: { keyHash: string; label: string }[]; confirms?: string[] };
      for (const o of s.owners ?? []) logged.set(String(o.keyHash), String(o.label));
      for (const h of s.confirms ?? []) confirms.add(String(h));
      continue;
    }
    if (!e.subject || typeof e.subject.keyHash !== "string") continue;
    if (e.action === "owner.add") logged.set(e.subject.keyHash, String(e.subject.label));
    else if (e.action === "owner.remove") logged.delete(e.subject.keyHash);
    else if (e.action === "owner.confirm") confirms.add(e.subject.keyHash);
  }
  return { logged, confirms, filesRead: read.length };
};

/** Who an entry anyone could cause is about: the client's address key (an IPv6 client by prefix), and the owner or pinned key it names */
export interface BudgetSubject {
  address?: string;
  key?: string;
  /** The exact address was seen for that key (it signed for it, or that owner signed in from it): within a small allowance its failures are written ahead of the key's own */
  seen?: boolean;
}

export interface BudgetLimits {
  /** Detailed entries for one reason in an hour, when they name no owner or key */
  perReasonPerHour: number;
  /** Detailed entries for one owner or key and one address in an hour */
  perKeyAddressPerHour: number;
  /** Detailed entries for one owner or key in a minute */
  perKeyPerMinute: number;
  /** Tallies held at once (least recent evicted, and the eviction counted) */
  maxAggregates: number;
  /** First-seen address markers held at once; when full, no new address gets a detailed entry (fail closed) */
  maxMarkers: number;
  /** Limit counters (per reason, per key) held at once; when full, nothing new is written in detail */
  maxCounters: number;
  /** Detailed entries naming no owner or key, of every reason together, in a minute and in an hour */
  unkeyedPerMinute: number;
  unkeyedPerHour: number;
  /** Reasons whose dropped totals are told apart in a minute; the rest are "other" */
  maxReasons: number;
  /** Aggregates, reasons not written, and most recent addresses and keys, in each summary */
  top: number;
  /** Bytes of detailed entries in a UTC day, counting each as entryBytes; past it only the minute summaries are written */
  dailyBytes: number;
  /** What one detailed entry is counted as against dailyBytes: more than any is (their fields are cut to length) */
  entryBytes: number;
  /** Detailed entries naming one owner or key in a UTC day */
  perKeyPerDay: number;
  /** Entries a minute for one key, ahead of its allowance, from sources seen for that key (all such addresses, and one) */
  seenPerKeyPerMinute: number;
  seenPerAddressPerMinute: number;
  /** Addresses counted for one key in an hour; past it a new address for that key counts as past its limit */
  addressesPerKey: number;
}

export const BUDGET_LIMITS: BudgetLimits = { perReasonPerHour: 60, perKeyAddressPerHour: 3, perKeyPerMinute: 30, maxAggregates: 2048, maxMarkers: 16384, maxCounters: 4096, unkeyedPerMinute: 200, unkeyedPerHour: 2000, maxReasons: 256, top: 20, dailyBytes: 8 * 1024 * 1024, entryBytes: 1024, perKeyPerDay: 1000, seenPerKeyPerMinute: 10, seenPerAddressPerMinute: 3, addressesPerKey: 256 };

interface Aggregate {
  reason: string;
  key: string | null;
  address: string | null;
  count: number;
  dropped: number;
  first: number;
  last: number;
}

/** Moves `k` to the most recent end of `m`, and drops the least recent past `max`; how many were dropped */
const touch = <V>(m: Map<string, V>, k: string, v: V, max: number): number => {
  m.delete(k);
  m.set(k, v);
  let evicted = 0;
  while (m.size > max) {
    m.delete(m.keys().next().value!);
    evicted++;
  }
  return evicted;
};

/**
 * What the agent writes of refusals and failures anyone can cause without
 * signing in. Each is tallied per (reason, owner or key, address) in a
 * bounded aggregate. A detailed entry is written for:
 *
 * - one naming an owner or pinned key: the first of each reason for that
 *   key in an hour, and the first from each address for that key in an
 *   hour, up to perKeyAddressPerHour for one address and perKeyPerMinute
 *   for the key. Nothing that names no key, or another key, uses these;
 * - any other: the first of the reason in an hour, and the first from each
 *   address for that reason in an hour, up to perReasonPerHour for that
 *   reason alone, so a flood of one reason leaves every other its own;
 *   and, as a backstop, at most unkeyedPerMinute and unkeyedPerHour of
 *   every reason together (the rest counted as `overCeiling`).
 *
 * The limit counters are keyed by reason and by owner or key only, so a
 * flood of addresses cannot reset them. Per-address counts are never
 * evicted: when their map is full, an address is treated as past its
 * limit (no extra detail), never as new.
 *
 * For a minute in which anything was not written, one `refused.summary`
 * entry gives the exact count not written for each reason, the largest
 * aggregates, the most recent addresses and keys seen, and how many
 * aggregates were evicted. Every map is bounded.
 */
export class AuditBudget {
  private minute = -1;
  private hour = -1;
  /** Detailed entries' bytes by pool, and by pool and reason, and each key and address pair's count, in the current UTC day; never evicted (a full map counts as past the cap) */
  private day = { day: -1, bytes: { keyed: 0, unkeyed: 0 }, priority: { keyed: 0, unkeyed: 0 }, counts: new Map<string, number>() };
  /** Entries refused by the absolute daily ceiling this day */
  private overAbsolute = 0;
  /** Per-address counts for entries naming a key, by key (keys are pinned ones, so bounded by them times addressesPerKey); apart from the anonymous markers */
  private keyedMarkers = new Map<string, Map<string, number>>();
  /** The hour an `audit.ceiling` entry was last written */
  private ceilingHour = -1;
  private aggregates = new Map<string, Aggregate>();
  /** Limit counters: keyed by reason and by pinned key or owner, so bounded by construction, and never evicted */
  private counters = new Map<string, number>();
  /** Per-address counts (first seen, and how many from it); never evicted, and when full an address counts as already past its limit */
  private markers = new Map<string, number>();
  private overCeiling = 0;
  private dropped = new Map<string, number>();
  private recentAddresses = new Map<string, true>();
  private recentKeys = new Map<string, true>();
  private evicted = 0;
  /** Sign-in failure counts evicted from the login code's table (oldest first), reported in the summary */
  public evictedFailures = 0;
  /** Request-rate buckets evicted (least recently used) by the server, reported in the summary */
  public evictedBuckets = 0;

  constructor(
    private audit: AuditLog,
    private now: () => number = Date.now,
    public readonly limits: BudgetLimits = BUDGET_LIMITS
  ) {}

  /** Counts one more on a limit counter; the count after, or Infinity when no new counter fits */
  private count(k: string): number {
    if (!this.counters.has(k) && this.counters.size >= this.limits.maxCounters) return Infinity;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return n;
  }

  /** A day's ceiling was reached: one detailed entry at once (once an hour) naming the largest sources, beside the minute's summary */
  private ceilingReached(now: number): void {
    const hour = Math.floor(now / 3600_000);
    if (this.ceilingHour === hour) return;
    this.ceilingHour = hour;
    const top = [...this.aggregates.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)
      .map((a) => ({ reason: a.reason.slice(0, 160), key: a.key, address: a.address, count: a.count }));
    this.audit.append({
      owner: { keyHash: null },
      action: "audit.ceiling",
      result: "reached",
      detail: "a day's ceiling for detailed entries was reached; the rest of the day is in the minute summaries",
      summary: { bytes: { ...this.day.bytes }, firsts: { ...this.day.priority }, dailyBytes: this.limits.dailyBytes, absoluteBytes: 2 * this.limits.dailyBytes, overAbsolute: this.overAbsolute, top },
    });
  }

  /** As fromAddress, for a key: its own map, at most addressesPerKey a key, so anonymous traffic cannot fill it */
  private fromKeyAddress(key: string, address: string): number {
    const m = this.keyedMarkers.get(key) ?? new Map<string, number>();
    if (!m.has(address) && m.size >= this.limits.addressesPerKey) return Infinity;
    const n = (m.get(address) ?? 0) + 1;
    m.set(address, n);
    this.keyedMarkers.set(key, m);
    return n;
  }

  /** Counts one more from an address; the count after, or Infinity when the map is full (fail closed: no extra detail) */
  private fromAddress(k: string): number {
    if (!this.markers.has(k) && this.markers.size >= this.limits.maxMarkers) return Infinity;
    const n = (this.markers.get(k) ?? 0) + 1;
    this.markers.set(k, n);
    return n;
  }

  /** Tallies an entry; true when a detailed entry is to be written for it */
  public take(reason: string, who: BudgetSubject): boolean {
    this.flush();
    const now = this.now();
    const key = who.key ?? null;
    const address = who.address ?? null;
    const id = `${reason}\u0000${key ?? ""}\u0000${address ?? ""}`;
    const agg = this.aggregates.get(id) ?? { reason, key, address, count: 0, dropped: 0, first: now, last: now };
    agg.count++;
    agg.last = now;
    this.evicted += touch(this.aggregates, id, agg, this.limits.maxAggregates);
    if (address !== null) touch(this.recentAddresses, address, true, this.limits.top);
    if (key !== null) touch(this.recentKeys, key, true, this.limits.top);

    let write: boolean;
    let firstOfReason: boolean;
    let fromAddress = Infinity;
    let ahead = false;
    if (key !== null) {
      firstOfReason = this.count(`r\u0000${key}\u0000${reason}`) === 1;
      fromAddress = this.fromKeyAddress(key, address ?? "");
      // The key's minute allowance counts only entries a source's own limit let through
      // Ahead of the allowance: the key's first in each minute, and any from an address seen before for it
      const minute = Math.floor(now / 60_000);
      const firstOfMinute = this.count(`f\u0000${key}\u0000${minute}`) === 1;
      // A source seen for this key: a small allowance of its own per key a minute, and per address
      const seenAhead =
        who.seen === true &&
        this.count(`s\u0000${key}\u0000${minute}`) <= this.limits.seenPerKeyPerMinute &&
        this.count(`a\u0000${key}\u0000${address ?? ""}\u0000${minute}`) <= this.limits.seenPerAddressPerMinute;
      ahead = firstOfMinute || seenAhead;
      write = ahead || ((firstOfReason || fromAddress <= this.limits.perKeyAddressPerHour) && this.count(`m\u0000${key}\u0000${Math.floor(now / 60_000)}`) <= this.limits.perKeyPerMinute);
    } else {
      firstOfReason = this.count(`r\u0000\u0000${reason}`) === 1;
      const newAddress = this.fromAddress(`\u0000${reason}\u0000${address ?? ""}`) === 1;
      write = (firstOfReason || newAddress) && this.count(`n\u0000${reason}`) <= this.limits.perReasonPerHour;
      // A ceiling for every reason together, beside each reason's own
      if (write && (this.count(`g\u0000${Math.floor(now / 60_000)}`) > this.limits.unkeyedPerMinute || this.count("g\u0000hour") > this.limits.unkeyedPerHour)) {
        this.overCeiling++;
        write = false;
      }
    }
    // A day's byte ceilings: one pool for entries naming a key and one for the rest, so neither uses up the other,
    // each reason at most an eighth of its pool, and each key and address pair perKeyPerDay entries. The first of
    // a reason in the hour (for a key, or for none), and a key's first from an address in the hour, are written
    // whatever the day's ceilings: they are bounded by the reasons and the hour's address markers.
    const today = Math.floor(now / 86_400_000);
    if (this.day.day !== today) {
      this.day = { day: today, bytes: { keyed: 0, unkeyed: 0 }, priority: { keyed: 0, unkeyed: 0 }, counts: new Map() };
      this.overAbsolute = 0;
    }
    const pool = key !== null ? "keyed" : "unkeyed";
    // The firsts have a budget of their own, a quarter of the pool; past it they are judged like any other
    let priority = (firstOfReason || fromAddress === 1 || ahead) && this.day.priority[pool] + this.limits.entryBytes <= this.limits.dailyBytes / 4;
    // And nothing passes the absolute ceiling, twice dailyBytes for both pools together
    if (write && this.day.bytes.keyed + this.day.bytes.unkeyed + this.limits.entryBytes > 2 * this.limits.dailyBytes) {
      this.overAbsolute++;
      this.overCeiling++;
      write = false;
      priority = false;
      this.ceilingReached(now);
    }
    const dayCount = (k: string, add: number): number => {
      const m = this.day.counts;
      if (!m.has(k) && m.size >= this.limits.maxCounters) return Infinity;
      const n = (m.get(k) ?? 0) + add;
      m.set(k, n);
      return n;
    };
    if (write && !priority) {
      const reasonKey = `${pool}\u0000${reason}`;
      if (this.day.bytes[pool] + this.limits.entryBytes > this.limits.dailyBytes || dayCount(reasonKey, 0) + this.limits.entryBytes > this.limits.dailyBytes / 8) {
        this.overCeiling++;
        write = false;
        this.ceilingReached(now);
      }
    }
    // Every entry naming a key counts towards its day's cap for the address, firsts and seen sources too
    if (write && key !== null && dayCount(`k\u0000${key}\u0000${address ?? ""}`, 1) > this.limits.perKeyPerDay) write = false;
    if (write) {
      this.day.bytes[pool] += this.limits.entryBytes;
      if (priority) this.day.priority[pool] += this.limits.entryBytes;
      dayCount(`${pool}\u0000${reason}`, this.limits.entryBytes);
    }
    if (!write) {
      agg.dropped++;
      const name = this.dropped.has(reason) || this.dropped.size < this.limits.maxReasons ? reason : "other";
      this.dropped.set(name, (this.dropped.get(name) ?? 0) + 1);
    }
    return write;
  }

  /**
   * At a new minute (or with `force`): one summary of what was not written,
   * when anything was, then every tally starts again; at a new hour the
   * markers start again too.
   */
  public flush(force = false): void {
    const now = this.now();
    const minute = Math.floor(now / 60_000);
    if (minute === this.minute && !force) return;
    if (this.dropped.size || this.evictedFailures || this.evictedBuckets) {
      const total = [...this.dropped.values()].reduce((a, b) => a + b, 0);
      const top = [...this.aggregates.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, this.limits.top)
        .map((a) => ({ reason: a.reason.slice(0, 160), key: a.key, address: a.address, count: a.count, notLogged: a.dropped, first: new Date(a.first).toISOString(), last: new Date(a.last).toISOString() }));
      // Removed only once written: a busy log keeps the tallies for the next try
      this.audit.append({
        owner: { keyHash: null },
        action: "refused.summary",
        result: total,
        detail: `${total} refusals or failures not logged in full`,
        summary: {
          // The largest `top` reasons, and the rest together, so a summary stays small
          notLogged: Object.fromEntries([
            ...[...this.dropped].sort((a, b) => b[1] - a[1]).slice(0, this.limits.top).map(([r, n]) => [r.slice(0, 160), n]),
            ...(this.dropped.size > this.limits.top ? [["(other reasons)", [...this.dropped].sort((a, b) => b[1] - a[1]).slice(this.limits.top).reduce((t, [, n]) => t + n, 0)]] : []),
          ]),
          evicted: this.evicted,
          failuresEvicted: this.evictedFailures,
          bucketsEvicted: this.evictedBuckets,
          overCeiling: this.overCeiling,
          overAbsoluteToday: this.overAbsolute,
          top,
          recentAddresses: [...this.recentAddresses.keys()].reverse(),
          recentKeys: [...this.recentKeys.keys()].reverse(),
        },
      });
    }
    this.minute = minute;
    this.aggregates.clear();
    this.dropped.clear();
    this.recentAddresses.clear();
    this.recentKeys.clear();
    this.evicted = 0;
    this.evictedFailures = 0;
    this.evictedBuckets = 0;
    this.overCeiling = 0;
    const hour = Math.floor(now / 3600_000);
    if (hour !== this.hour) {
      this.hour = hour;
      this.markers.clear();
      this.keyedMarkers.clear();
      this.counters.clear();
    }
  }

  /** What the budget holds, to check its memory stays bounded */
  public get size(): { aggregates: number; markers: number; counters: number; reasons: number } {
    return { aggregates: this.aggregates.size, markers: this.markers.size, counters: this.counters.size, reasons: this.dropped.size };
  }
}
