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
import { Collectors } from "./collect";
import { readPlainFile, writePlainFile } from "./safefile";

const MINUTE = 60000;
/** A reading is taken this long after each minute: past the node status cache (5 s), so the counts of the minute that ended are whole */
const AFTER_MINUTE_MS = 6000;
/** The last minute shown is one whose reading has had this long to finish */
const SETTLE_MS = 15000;
/** Rows kept: 24 hours, and the minute or two the view may lag */
const KEEP_MINUTES = 24 * 60 + 2;
/** The minutes the node counts transactions for (see TxCounters in the network package), besides the one running */
const NODE_MINUTES = 59;
/** Nothing is dropped for its time until this many readings: at a start the clock may be wrong until the network sets it */
const CLOCK_SETTLES = 60;
/** The file is written every this many readings, and when the agent stops */
const SAVE_EVERY = 5;

/** What a minute's reading holds, in the order the file has it; null is a value that was not read */
export const HISTORY_FIELDS = [
  "committed", "refused", "missed", "pending", "home", "needed", "configured", "db",
  "load", "cpus", "memory", "node", "store", "restore", "diskFree", "diskTotal",
] as const;
/** The refused ones by why, and how many say that the node is behind (TxCounters.reasons). In a list of their own in the file, so an agent from before them still reads the rest */
export const REASON_FIELDS = ["contract", "signature", "timeout", "state", "network", "other", "behind"] as const;
const FIELDS = [...HISTORY_FIELDS, ...REASON_FIELDS] as const;
export type HistoryField = (typeof FIELDS)[number];
export type HistoryRow = Record<HistoryField, number | null>;

/**
 * The node looks behind while, in the last BEHIND_MINUTES, it refused at
 * least BEHIND_LEAST transactions that say so (TxCounters.reasons.behind), in
 * at least BEHIND_SEEN of the minutes, and they are at least one in
 * BEHIND_SHARE of those it processed. One that two transactions reached in another order,
 * or that repairs itself within a minute or two, is not that.
 */
const BEHIND_MINUTES = 15;
const BEHIND_LEAST = 10;
const BEHIND_SEEN = 3;
const BEHIND_SHARE = 20;

/** How several minutes become one point of the 24 hour view; the last one read when not listed */
const COMBINE: Partial<Record<HistoryField, (a: number, b: number) => number>> = {
  committed: (a, b) => a + b,
  refused: (a, b) => a + b,
  missed: (a, b) => a + b,
  ...Object.fromEntries(REASON_FIELDS.map((f) => [f, (a: number, b: number) => a + b])),
  pending: Math.max,
  load: Math.max,
  node: Math.max,
  store: Math.max,
  restore: Math.max,
  home: Math.min,
  diskFree: Math.min,
};

export interface HistoryView {
  /** Minutes one point covers */
  stepMinutes: number;
  /** The start of the first point and the end of the last minute read (ms): the last point of 24 hours may not be over */
  from: number;
  to: number;
  points: number;
  /** The last minute alone, whatever stepMinutes is */
  latest: HistoryRow;
  series: Record<HistoryField, Array<number | null>>;
  /** The points some of whose minutes were not read, for each field that has any */
  partial: Partial<Record<HistoryField, number[]>>;
  /** Set while the node looks behind: how many transactions say so, over how many minutes */
  behind: { transactions: number; minutes: number } | null;
}

const value = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const emptyRow = (): HistoryRow => Object.fromEntries(FIELDS.map((f) => [f, null])) as HistoryRow;

/**
 * One reading a minute for the last 24 hours, taken whether or not anyone is
 * signed in, for the Graphs tab. Numbers only. Kept in memory and in one file
 * beside the agent's other state, whose size is bounded by KEEP_MINUTES and
 * CLOCK_SETTLES.
 *
 * What was not read is null, never 0: minutes the agent or the node was down,
 * and values an older node, or this platform, does not give.
 */
export class History {
  private rows = new Map<number, HistoryRow>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private unsaved = 0;
  private readings = 0;
  /** The minutes this agent took a reading after */
  private taken = new Set<number>();
  private saveFailed = false;
  /** The minute this agent started in: counts are not filled in for earlier ones, though the node may have them */
  private startMinute: number;

  constructor(private file: string, private collect: Pick<Collectors, "node" | "store" | "resources">, private now: () => number = Date.now) {
    this.startMinute = Math.floor(now() / MINUTE);
  }

  /** Reads the file and takes a reading after every minute from now on */
  public start(): void {
    this.startMinute = Math.floor(this.now() / MINUTE);
    this.clean();
    this.load();
    this.schedule();
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.unsaved) this.save();
  }

  private schedule(): void {
    const now = this.now();
    this.timer = setTimeout(() => {
      this.schedule();
      // The collectors' failures are gaps; anything else is one too
      this.sample().catch(() => undefined);
    }, (Math.floor(now / MINUTE) + 1) * MINUTE + AFTER_MINUTE_MS - now);
    this.timer.unref();
  }

  /** Takes the reading of the minute that ended last */
  public async sample(): Promise<void> {
    const minute = Math.floor(this.now() / MINUTE) - 1;
    // The clock may have been set back since the start
    this.startMinute = Math.min(this.startMinute, minute);
    this.taken.add(minute);
    this.readings++;
    // The store can take long to answer: the rest of the reading does not wait for it
    const sizes = this.collect.store.get().catch(() => null);
    const [status, host] = await Promise.all([this.collect.node.get().catch(() => null), this.collect.resources().catch(() => null)]);
    if (this.stopped) return;
    const row = this.row(minute);
    if (host) {
      // Windows has no load average and says 0
      row.load = process.platform === "win32" ? null : value(host.load[0]);
      row.cpus = value(host.cpus);
      row.memory = value(host.memory.totalBytes);
      row.node = value(host.rss.node);
      row.store = value(host.rss.store);
      row.restore = value(host.rss.restore);
      row.diskFree = value(host.disk?.freeBytes);
      row.diskTotal = value(host.disk?.totalBytes);
    }
    if (status) {
      row.pending = value(status.pending);
      row.home = value(status.quorum?.home);
      row.needed = value(status.quorum?.needed);
      row.configured = value(status.quorum?.configured);
      this.countTransactions(status, minute);
    }
    this.trim();
    if (++this.unsaved >= SAVE_EVERY) this.save();
    // The store's sizes are cached for minutes, so they are not taken for a node that does not answer.
    // A total without one of the databases would show as a fall; the store view gives 0 for a size it does not know
    const read = status && (await sizes)?.databases.map((d) => d.dataSize || null);
    if (!read?.length || read.includes(null) || this.stopped) return;
    row.db = value(read.reduce((a: number, b: number | null) => a + (b ?? 0), 0));
    this.unsaved ||= 1;
  }

  /**
   * Each minute's counts from the node's own list, which leaves out minutes
   * without any: those are 0 only when the node was up for the whole minute
   * and this agent took a reading after it. Goes back over the minutes this
   * agent has run, so one status read that failed does not lose the counts
   * the node still has.
   */
  private countTransactions(status: any, minute: number): void {
    const t = status.transactions;
    if (!Array.isArray(t?.perMinute)) return;
    const byMinute = (list: any) => new Map<number, any>((Array.isArray(list) ? list : []).map((m: any) => [Math.floor(Number(m?.at) / MINUTE), m]));
    const listed = byMinute(t.perMinute);
    const reasons = byMinute(t.reasons?.perMinute);
    const uptime = value(status.node?.uptimeSeconds);
    const nodeStart = this.now() - (uptime ?? 0) * 1000;
    for (let m = Math.max(this.startMinute, minute - NODE_MINUTES + 1); m <= minute; m++) {
      const at = listed.get(m);
      // Before the node started, or the minute it started in, which is not whole; without an uptime only what is listed is known
      if (uptime === null ? !at : m * MINUTE < nodeStart) continue;
      if (!at && !this.taken.has(m)) continue;
      const row = this.row(m);
      for (const f of ["committed", "refused", "missed"] as const) {
        // A count this version of the node does not have is missing from its totals too
        row[f] ??= value(t.lastHour?.[f]) === null ? null : at ? value(at[f]) : 0;
      }
      const why = reasons.get(m);
      for (const f of REASON_FIELDS) row[f] ??= value(t.reasons?.lastHour?.[f]) === null ? null : why ? value(why[f]) : 0;
    }
  }

  private row(minute: number): HistoryRow {
    let row = this.rows.get(minute);
    if (!row) this.rows.set(minute, (row = emptyRow()));
    return row;
  }

  /** Once the clock has had time to be set, drops what is older than is kept and what is later than now; until then only the oldest over the bound */
  private trim(): void {
    const current = Math.floor(this.now() / MINUTE);
    const kept = (m: number) => this.readings < CLOCK_SETTLES || (m > current - KEEP_MINUTES && m <= current);
    for (const m of this.rows.keys()) if (!kept(m)) this.rows.delete(m);
    for (const m of this.taken) if (!kept(m)) this.taken.delete(m);
    const over = this.rows.size - KEEP_MINUTES - CLOCK_SETTLES;
    if (over > 0) for (const m of [...this.rows.keys()].sort((a, b) => a - b).slice(0, over)) this.rows.delete(m);
  }

  /** Removes what a write that was cut off left beside the file */
  private clean(): void {
    const dir = path.dirname(this.file);
    const name = path.basename(this.file);
    try {
      for (const f of fs.readdirSync(dir)) if (f.startsWith(`${name}.`) && /^[0-9a-f]{16}\.tmp$/.test(f.slice(name.length + 1))) fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      // Tried again at the next start
    }
  }

  /** A missing file is a new agent; one that cannot be used is said once and replaced at the next write */
  private load(): void {
    let text: string;
    try {
      text = readPlainFile(this.file);
    } catch (e: any) {
      if (e?.code !== "ENOENT") console.error(`the readings for the graphs cannot be read, starting again: ${String(e?.message ?? e)}`);
      return;
    }
    try {
      const { version, rows, reasons } = JSON.parse(text);
      if (version !== 1 || !Array.isArray(rows)) throw new Error("not a list of readings");
      for (const r of rows) {
        if (!Array.isArray(r) || r.length !== HISTORY_FIELDS.length + 1 || !Number.isInteger(r[0])) continue;
        this.rows.set(r[0], { ...emptyRow(), ...Object.fromEntries(HISTORY_FIELDS.map((f, i) => [f, value(r[i + 1])])) });
      }
      for (const r of Array.isArray(reasons) ? reasons : []) {
        const row = Array.isArray(r) && this.rows.get(r[0]);
        if (row && r.length === REASON_FIELDS.length + 1) REASON_FIELDS.forEach((f, i) => (row[f] = value(r[i + 1])));
      }
      this.trim();
    } catch (e: any) {
      console.error(`the readings for the graphs are damaged, starting again (${this.file}): ${String(e?.message ?? e).slice(0, 120)}`);
    }
  }

  private save(): void {
    const sorted = [...this.rows].sort((a, b) => a[0] - b[0]);
    const rows = sorted.map(([m, row]) => [m, ...HISTORY_FIELDS.map((f) => row[f])]);
    const reasons = sorted.filter(([, row]) => REASON_FIELDS.some((f) => row[f] !== null)).map(([m, row]) => [m, ...REASON_FIELDS.map((f) => row[f])]);
    try {
      writePlainFile(this.file, JSON.stringify({ version: 1, rows, reasons }), 0o600);
      this.unsaved = 0;
      this.saveFailed = false;
    } catch (e: any) {
      // Kept in memory and tried again with the next reading; said once
      if (!this.saveFailed) console.error(`the readings for the graphs cannot be written: ${String(e?.message ?? e)}`);
      this.saveFailed = true;
    }
  }

  /** The last hour by the minute, or the last 24 hours in points of 15 minutes from each quarter of an hour, both up to the last minute read */
  public view(hours: 1 | 24): HistoryView {
    const stepMinutes = hours === 24 ? 15 : 1;
    const points = (hours * 60) / stepMinutes;
    const last = Math.floor((this.now() - SETTLE_MS) / MINUTE) - 1;
    const first = (Math.floor(last / stepMinutes) - points + 1) * stepMinutes;
    const series = Object.fromEntries(FIELDS.map((f) => [f, new Array(points).fill(null)])) as HistoryView["series"];
    const partial: HistoryView["partial"] = {};
    for (const f of FIELDS) {
      const combine = COMBINE[f] ?? ((_a: number, b: number) => b);
      for (let i = 0; i < points; i++) {
        let read = 0;
        const from = first + i * stepMinutes;
        // The last point may not be over
        const to = Math.min(last, from + stepMinutes - 1);
        for (let m = from; m <= to; m++) {
          const v = this.rows.get(m)?.[f] ?? null;
          if (v === null) continue;
          const held = series[f][i];
          series[f][i] = held === null ? v : combine(held, v);
          read++;
        }
        if (read && read <= to - from) (partial[f] ??= []).push(i);
      }
    }
    return { stepMinutes, from: first * MINUTE, to: (last + 1) * MINUTE, points, latest: this.rows.get(last) ?? emptyRow(), series, partial, behind: this.behind(last) };
  }

  /** Does the node look behind by the minutes up to this one? See BEHIND_MINUTES */
  private behind(last: number): HistoryView["behind"] {
    let transactions = 0;
    let seen = 0;
    let processed = 0;
    for (let m = last - BEHIND_MINUTES + 1; m <= last; m++) {
      const row = this.rows.get(m);
      processed += (row?.committed ?? 0) + (row?.refused ?? 0);
      if (!row?.behind) continue;
      transactions += row.behind;
      seen++;
    }
    return transactions >= BEHIND_LEAST && seen >= BEHIND_SEEN && transactions * BEHIND_SHARE >= processed ? { transactions, minutes: BEHIND_MINUTES } : null;
  }
}
