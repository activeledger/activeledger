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

/**
 * Messages the node writes when something needs a look. Counted, never
 * returned as text.
 */
export const DEFAULT_LOG_PATTERNS = [
  "FATAL",
  "Datastore Failure",
  "Failed to save",
  "Processor Crashed",
  "UnhandledRejection",
  "Sending Kill Signal",
  "Neighbourhood not found",
  "Config Extension Issues",
];

export interface LogSummary {
  source: "file" | "none";
  bytesRead: number;
  lines: number;
  firstAt: number | null;
  lastAt: number | null;
  byLevel: Record<string, number>;
  byCode: Record<string, number>;
  patterns: Record<string, number>;
  sync: { spi: number; catchUp: number };
  lastWarnAt: number | null;
  /** Null with errors counted: the last one has no readable time, and no line with one follows it */
  lastErrorAt: number | null;
  lastFatalAt: number | null;
}

const ANSI = /\u001b\[[0-9;]*m/g;
// ActiveLogger: "[<ms>] LEVEL [pid] message"
const LINE = /^\[(\d{13})\]\s+(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b/;
// The same with a time that cannot be read, for a fatal error only
const UNDATED_FATAL = /^\[[^\]]{0,40}\]\s+FATAL\b/;
const LEVELS = new Set(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"]);
// The codes the engine logs: its numeric error codes and system errors (EADDRINUSE)
const CODE_SHAPE = /^(\d{3,5}|E[A-Z0-9_]{1,30})$/;
/** At most this many distinct codes are counted; later new ones are dropped */
export const MAX_CODES = 100;
/** A line of the engine's JSON log (log.format "json"): ts, level, pid, msg, as JsonLog.line writes them */
const engineJson = (j: any): boolean =>
  !!j && typeof j === "object" && typeof j.ts === "string" && (j.level === "FATAL" || Number.isFinite(Date.parse(j.ts))) && LEVELS.has(j.level) && Number.isSafeInteger(j.pid) && typeof j.msg === "string";
// An error code field in a logged object: "code":1510 or code: 1510
const CODE = /["']?\bcode["']?\s*[:=]\s*(\d{3,5})\b/g;

/**
 * Counts over the end of a log file: lines by level, error codes, the known
 * messages above, and SPI and catch-up mentions. No line text leaves here.
 */
export const summariseLog = (
  text: string,
  patterns: string[] = DEFAULT_LOG_PATTERNS,
  cut = false,
  /** The node logs JSON lines (log.format "json" in its public config); otherwise no line is read as JSON */
  jsonLines = false
): Omit<LogSummary, "source" | "bytesRead"> => {
  const out: Omit<LogSummary, "source" | "bytesRead"> = {
    lines: 0,
    firstAt: null,
    lastAt: null,
    byLevel: {},
    byCode: {},
    patterns: Object.fromEntries(patterns.map((p) => [p, 0])),
    sync: { spi: 0, catchUp: 0 },
    lastWarnAt: null,
    lastErrorAt: null,
    lastFatalAt: null,
  };
  const lines = text.replace(ANSI, "").split("\n");
  // A tail read starts part way through a line
  if (cut) lines.shift();
  for (const line of lines) {
    if (!line.trim()) continue;
    out.lines++;
    const m = LINE.exec(line);
    let level = m ? m[2] : UNDATED_FATAL.test(line) ? "FATAL" : "OTHER";
    let at: number | null = m ? Number(m[1]) || null : null;
    // A JSON log line (log.format "json"): its level, ts and code fields
    let json: any;
    if (jsonLines && !m && line.startsWith("{")) {
      try {
        json = JSON.parse(line);
      } catch {
        // not JSON
      }
      // Anything else that looks like JSON is counted as a plain line
      if (!engineJson(json)) json = undefined;
      else {
        level = json.level;
        at = Date.parse(json.ts) || null;
      }
    }
    const count = (code: string) => {
      if (!CODE_SHAPE.test(code)) return;
      if (out.byCode[code] === undefined && Object.keys(out.byCode).length >= MAX_CODES) return;
      out.byCode[code] = (out.byCode[code] ?? 0) + 1;
    };
    out.byLevel[level] = (out.byLevel[level] ?? 0) + 1;
    if (at !== null) {
      out.firstAt = out.firstAt ?? at;
      out.lastAt = at;
      if (level === "WARN") out.lastWarnAt = at;
      if (level === "ERROR" || level === "FATAL") out.lastErrorAt = at;
      if (level === "FATAL") out.lastFatalAt = at;
      // One without a time was written no later than this line
      else if (out.byLevel.FATAL && out.lastFatalAt === null) out.lastFatalAt = out.lastErrorAt = at;
    } else if (level === "FATAL") out.lastFatalAt = out.lastErrorAt = null;
    // A contract's line (vm: true) counts no code; an engine JSON line only its code field
    if (json) {
      if (json.vm !== true && typeof json.code === "string") count(json.code);
    } else if (!(jsonLines && line.startsWith("{"))) for (const c of line.matchAll(CODE)) count(c[1]);
    // On a node that logs JSON, a line that starts with "{" but is not the engine's counts no code
    for (const p of patterns) if (line.includes(p)) out.patterns[p]++;
    if (/\bSPI\b/.test(line)) out.sync.spi++;
    if (/catch[- ]?up/i.test(line)) out.sync.catchUp++;
  }
  return out;
};

/** Reads at most `maxBytes` from the end of the file */
export const readLogSummary = (file: string | undefined, maxBytes: number, json = false): LogSummary => {
  if (!file) {
    return { source: "none", bytesRead: 0, ...summariseLog("") };
  }
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return {
      source: "file",
      bytesRead: length,
      ...summariseLog(buffer.toString("utf8"), DEFAULT_LOG_PATTERNS, length < size, json),
    };
  } finally {
    fs.closeSync(fd);
  }
};
