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
import * as os from "os";
import * as process from "process";

/**
 * The engine's own numeric error codes: the `code` of the error documents and
 * answers it builds, and the codes of its 500 answers. tests/logger.test.ts
 * checks this list against every `code: <number>` in the engine's sources.
 */
export const ENGINE_CODES: ReadonlySet<string> = new Set([
  "950", "1000", "1100", "1200", "1220", "1225", "1230", "1300", "1400", "1401", "1500", "1510", "1600", "1610", "1700", "1710", "1800",
]);

/** System error names (EADDRINUSE and the rest), as Node reports them */
const SYSTEM_CODES: ReadonlySet<string> = new Set(Object.keys(os.constants?.errno ?? {}));

/** Values that came out of contract code (thrown or rejected); see ActiveLogger.fromContract */
const fromContracts = new WeakSet<object>();

/** The node's `log` config section */
export interface LogConfig {
  /** "text" (the default) or "json": one JSON object per line */
  format?: string;
  /** With format "json": append the lines to this file instead of stdout */
  file?: string;
}

/**
 * Simplified Logging
 *
 * @export
 * @class ActiveLogger
 */
export class ActiveLogger {
  /**
   * Enable extra debug messages
   *
   * @static
   * @type {boolean}
   */
  public static enableDebug: boolean = false;

  /**
   * Holds the value of where the call is coming from
   *
   * @static
   * @type {boolean}
   */
  public static isVMRuntime: boolean = false;


  /**
   * When set, receives each formatted line instead of the console. The
   * start-up display uses it to keep log lines above its own line.
   */
  public static sink?: (line: string) => void;

  /** True once configure() has turned on JSON lines; read by ContractLogger only, never per line here */
  public static jsonMode: boolean = false;

  /**
   * Cached process string for performance
   *
   * @private
   * @static
   */
  private static processString: string = ` ${ActiveLogger.colour(
    `(Activeledger/${process.pid.toString().padStart(5, "0")})`,
    90
  )} `;
  /**
   * Creates a trace log entry
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public static trace(obj: object, msg?: string, ...args: any[]): void;
  public static trace(msg: string, ...args: any[]): void;
  public static trace(p1: any, p2: any, args: any): void {
    if (ActiveLogger.enableDebug) {
      // Get Output String
      this.log("TRACE", 42, console.debug, p1, p2, true);
    }
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public trace(obj: object, msg?: string, ...args: any[]): void;
  public trace(msg: string, ...args: any[]): void;
  public trace(p1: any, p2: any, args: any): void {
    ActiveLogger.trace(p1, p2);
  }

  /**
   * Creates an debug log entry
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public static debug(obj: object, msg?: string, ...args: any[]): void;
  public static debug(msg: string, ...args: any[]): void;
  public static debug(p1: any, p2: any, args: any): void {
    if (ActiveLogger.enableDebug) {
      // Get Output String
      this.log("DEBUG", 46, console.debug, p1, p2);
    }
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public debug(obj: object, msg?: string, ...args: any[]): void;
  public debug(msg: string, ...args: any[]): void;
  public debug(p1: any, p2: any, args: any): void {
    ActiveLogger.debug(p1, p2);
  }

  /**
   * Creates an information log entry
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public static info(obj: object, msg?: string, ...args: any[]): void;
  public static info(msg: string, ...args: any[]): void;
  public static info(p1: any, p2: any, args: any): void {
    this.log("INFO ", 92, console.info, p1, p2);
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public info(obj: object, msg?: string, ...args: any[]): void;
  public info(msg: string, ...args: any[]): void;
  public info(p1: any, p2: any, args: any): void {
    ActiveLogger.info(p1, p2);
  }

  /**
   * Creates a warning log entry
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public static warn(obj: object, msg?: string, ...args: any[]): void;
  public static warn(msg: string, ...args: any[]): void;
  public static warn(p1: any, p2: any, args: any): void {
    this.log("WARN ", 93, console.warn, p1, p2);
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public warn(obj: object, msg?: string, ...args: any[]): void;
  public warn(msg: string, ...args: any[]): void;
  public warn(p1: any, p2: any, args: any): void {
    ActiveLogger.warn(p1, p2);
  }

  /**
   * Creates an error log entry
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public static error(obj: object, msg?: string, ...args: any[]): void;
  public static error(msg: string, ...args: any[]): void;
  public static error(p1: any, p2: any, args: any): void {
    this.log("ERROR", 91, console.error, p1, p2);
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public error(obj: object, msg?: string, ...args: any[]): void;
  public error(msg: string, ...args: any[]): void;
  public error(p1: any, p2: any, args: any): void {
    ActiveLogger.error(p1, p2);
  }

  /**
   * Creates a fatal log entry and returns throwable error
   *
   * @static
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   * @returns {Error}
   */
  public static fatal(obj: object, msg?: string, ...args: any[]): Error;
  public static fatal(msg: string, ...args: any[]): Error;
  public static fatal(p1: any, p2: any, args: any): Error {
    this.log("FATAL", 41, console.error, p1, p2);

    // Return Error Object
    return new Error(p2 || p1);
  }

  /**
   * Internal log handler to reduce duplication
   *
   * @private
   * @static
   * @param {string} level - The log level string (e.g., "INFO ")
   * @param {number} levelColour - The ANSI color code for the level
   * @param {(message?: any, ...optionalParams: any[]) => void} logFn - The console function to call (e.g., console.info)
   * @param {*} p1 - First parameter, can be an object or a message string
   * @param {*} [p2] - Second parameter, the message string if p1 is an object
   * @param {boolean} [trace=false] - Whether to output a stack trace
   */
  private static log(
    level: string,
    levelColour: number,
    logFn: (message?: any, ...optionalParams: any[]) => void,
    p1: any,
    p2?: any,
    trace: boolean = false
  ): void {
    // Get Output String
    let out =
      ActiveLogger.timestamp() +
      ActiveLogger.colour(level, levelColour) +
      ActiveLogger.process() +
      ActiveLogger.colour(p2 || p1, ActiveLogger.isVM());

    // Is there an object?
    if (p2) {
      out += ActiveLogger.object(p1);
    }

    if (trace) {
      console.trace();
    }

    // Output
    if (ActiveLogger.sink) {
      ActiveLogger.sink(out);
    } else {
      logFn(out);
    }
  }

  /**
   * Definition Proxy
   *
   * @param {object} obj
   * @param {string} [msg]
   * @param {...any[]} args
   */
  public fatal(obj: object, msg?: string, ...args: any[]): void;
  public fatal(msg: string, ...args: any[]): void;
  public fatal(p1: any, p2: any, args: any): void {
    ActiveLogger.fatal(p1, p2);
  }

  /**
   * Applies the node's `log` config once at start-up. With no section, or
   * format "text", nothing changes: the logger keeps the text path above
   * and does no extra work per line. With format "json" the log handler is
   * replaced by one that writes a JSON object per line, to `file` when set
   * (opened here, appended to, never through a symlink) or to stdout.
   * Throws on a value it does not know.
   */
  public static configure(config?: LogConfig | null): void {
    if (config === undefined || config === null) return;
    if (typeof config !== "object") throw new Error("log must be an object");
    const format = config.format ?? "text";
    if (format !== "text" && format !== "json") throw new Error(`log.format must be "text" or "json", not ${JSON.stringify(format)}`);
    if (config.file !== undefined && (typeof config.file !== "string" || !config.file)) throw new Error("log.file must be a file path");
    if (format === "text") {
      if (config.file) throw new Error('log.file is used only with log.format "json"');
      return;
    }
    let write: (line: string) => void;
    if (config.file) {
      const fd = ActiveLogger.openLogFile(config.file);
      write = (line) => {
        fs.writeSync(fd, line + "\n");
      };
    } else {
      // Through the start-up display while it is drawn, as text lines are
      write = (line) => {
        if (ActiveLogger.sink) ActiveLogger.sink(line);
        else process.stdout.write(line + "\n");
      };
    }
    ActiveLogger.jsonMode = true;
    ActiveLogger.log = (level, _colour, _logFn, p1, p2, trace = false) => {
      write(ActiveLogger.jsonLine(level, p1, p2, trace));
    };
  }

  /**
   * Opens the JSON log file for appending: created 0640 when new, never
   * followed through a symlink, refused unless it is a regular file.
   */
  private static openLogFile(file: string): number {
    const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    let fd: number;
    try {
      fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW, 0o640);
      // The mode given to open is reduced by the umask
      fs.fchmodSync(fd, 0o640);
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw new Error(`log.file ${file}: ${e?.message ?? e}`);
      try {
        fd = fs.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW);
      } catch (e2: any) {
        throw new Error(`log.file ${file}: ${e2?.code === "ELOOP" ? "is a symlink" : e2?.message ?? e2}`);
      }
    }
    if (!fs.fstatSync(fd).isFile()) {
      fs.closeSync(fd);
      throw new Error(`log.file ${file} is not a regular file`);
    }
    return fd;
  }

  /**
   * One JSON log line: ts (ISO), level, pid, msg, and when there is one,
   * code (the logged object's `code`, or its `error.code`, as a string),
   * vm (the line came from contract code) and data (the logged object).
   * A contract's line gets no top-level code: its object stays under data,
   * so contract code cannot raise a code the updater's health gate reads.
   * The whole line is one JSON.stringify, so no message can start a line.
   */
  public static jsonLine(level: string, p1: any, p2?: any, trace = false): string {
    const out: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: level.trim(),
      pid: process.pid,
      msg: String(p2 || (p1 instanceof Error ? p1.message : p1)),
    };
    if (p1 && typeof p1 === "object") {
      // A top-level code only from the engine: not on a contract's line, not from a value contract code threw or
      // rejected with (or one carried as .error), and only one of the engine's own codes or a system error name
      if (!ActiveLogger.isVMRuntime && !fromContracts.has(p1) && !(p1.error && typeof p1.error === "object" && fromContracts.has(p1.error))) {
        const raw = p1.code ?? p1.error?.code;
        const code = typeof raw === "number" || typeof raw === "string" ? String(raw) : "";
        if (ENGINE_CODES.has(code) || SYSTEM_CODES.has(code)) out.code = code;
      }
      // An Error's message and name are not enumerable, so JSON would drop them
      const data = p1 instanceof Error ? Object.assign({ name: p1.name, message: p1.message }, p1) : p1;
      try {
        const text = JSON.stringify(data);
        if (text && text !== "{}") out.data = JSON.parse(text);
      } catch {
        // Circular or not serialisable: its text form, as the text line does
        if (p1.toString) out.data = String(p1.toString());
      }
    }
    if (ActiveLogger.isVMRuntime) out.vm = true;
    if (trace) out.stack = String(new Error().stack ?? "").split("\n").slice(3).join("\n");
    return JSON.stringify(out);
  }

  /**
   * Marks a value that came out of contract code (an error it threw, a
   * rejection), so a JSON log line never takes its `code`. Returns the value.
   * Costs nothing in text mode beyond the WeakSet entry.
   */
  public static fromContract<T>(value: T): T {
    if (value !== null && (typeof value === "object" || typeof value === "function")) fromContracts.add(value as any);
    return value;
  }

  /**
   * Set VM Runtime as static
   *
   * @static
   * @param {boolean} isVM
   */
  public static setVMRuntime(isVM: boolean): void {
    ActiveLogger.isVMRuntime = isVM;
  }

  /**
   * Definition Proxy
   *
   * @param {boolean} isVM
   */
  public setVMRuntime(isVM: boolean): void {
    ActiveLogger.isVMRuntime = isVM;
  }

  /**
   * Detects if called from within VM
   *
   * @private
   * @static
   * @returns {number}
   */
  private static isVM(): number {
    return ActiveLogger.isVMRuntime ? 93 : 36;
  }

  /**
   * Timestamp Formatted Console string
   *
   * @private
   * @static
   * @returns {string}
   */
  private static timestamp(): string {
    return `${ActiveLogger.colour(`[${Date.now()}]`, 90)} `;
  }

  /**
   * Process Id Formatted Console string
   *
   * @private
   * @static
   * @returns {string}
   */
  private static process(): string {
    return ActiveLogger.processString;
  }

  /**
   * Object Formatted Console string
   *
   * @private
   * @static
   * @param {*} obj
   * @returns {string}
   */
  private static object(obj: any): string {
    try {
      // Convert to string
      const objectStr = JSON.stringify(obj, null, 2);

      // Don't log empty objects "{}"
      if (objectStr && objectStr !== "{}") {
        const border = `\r\n-------------`;
        const headerOpen = ActiveLogger.colour("[ OBJECT ]", 32);
        const headerClose = ActiveLogger.colour("[ OBJECT ]", 31);
        return `${border}${headerOpen}-------------${objectStr}${border}${headerClose}-------------`;
      }
    } catch (e) {
      // Fallback for circular references or other stringify errors
      if (obj?.toString) {
        const border = `\r\n-------------`;
        const headerOpen = ActiveLogger.colour("[ toString() ]", 32);
        const headerClose = ActiveLogger.colour("[ toString() ]", 31);
        return `${border}${headerOpen}-------------\r\n${obj.toString()}${border}${headerClose}-------------`;
      }
    }
    return "";
  }

  /**
   * Console Colour Formatter
   *
   * @private
   * @static
   * @param {string} text
   * @param {number} colour
   * @returns {string}
   */
  private static colour(text: string, colour: number): string {
    if (process && process.pid) {
      return `\x1b[${colour}m${text}\x1b[0m`;
    }
    return text;
  }
}

/**
 * The logger contract code is given (as ActiveLogger, through
 * @activeledger/activecontracts). Its message and object are kept to one
 * line (see oneLine); otherwise in text mode each call is the engine
 * logger's own. With JSON lines on, each call
 * is made with isVMRuntime set, so the line is marked `vm: true` and carries
 * no top-level `code`. It offers the log calls only, not the sink, the
 * format or the handler.
 */
export class ContractLogger {
  /**
   * A contract's text is kept to one line, in both modes: CR, LF, U+2028 and
   * U+2029 become spaces in its message, and its object is passed as a JSON
   * copy (strings escaped when printed) or, when it has none, as its text.
   */
  private static oneLine(p1: any, p2?: any): [any, any] {
    const text = (v: any): string => {
      try {
        return String(v).replace(/[\r\n\u2028\u2029]/g, " ");
      } catch {
        return "(unprintable)";
      }
    };
    if (p1 === null || typeof p1 !== "object") return [text(p1), p2 === undefined ? undefined : text(p2)];
    let copy: any;
    try {
      const json = JSON.stringify(p1 instanceof Error ? Object.assign({ name: p1.name, message: p1.message }, p1) : p1);
      copy = json === undefined ? text(p1) : JSON.parse(json);
    } catch {
      copy = text(p1);
    }
    return [copy, text(p2 || (p1 instanceof Error ? p1.message : p1))];
  }

  private static call(fn: (p1: any, p2?: any) => any, a1: any, a2?: any): any {
    const [p1, p2] = ContractLogger.oneLine(a1, a2);
    if (!ActiveLogger.jsonMode) return fn.call(ActiveLogger, p1, p2);
    const was = ActiveLogger.isVMRuntime;
    ActiveLogger.isVMRuntime = true;
    try {
      return fn.call(ActiveLogger, p1, p2);
    } finally {
      ActiveLogger.isVMRuntime = was;
    }
  }

  public static get enableDebug(): boolean {
    return ActiveLogger.enableDebug;
  }

  public static trace(obj: object, msg?: string): void;
  public static trace(msg: string): void;
  public static trace(p1: any, p2?: any): void {
    ContractLogger.call(ActiveLogger.trace, p1, p2);
  }

  public static debug(obj: object, msg?: string): void;
  public static debug(msg: string): void;
  public static debug(p1: any, p2?: any): void {
    ContractLogger.call(ActiveLogger.debug, p1, p2);
  }

  public static info(obj: object, msg?: string): void;
  public static info(msg: string): void;
  public static info(p1: any, p2?: any): void {
    ContractLogger.call(ActiveLogger.info, p1, p2);
  }

  public static warn(obj: object, msg?: string): void;
  public static warn(msg: string): void;
  public static warn(p1: any, p2?: any): void {
    ContractLogger.call(ActiveLogger.warn, p1, p2);
  }

  public static error(obj: object, msg?: string): void;
  public static error(msg: string): void;
  public static error(p1: any, p2?: any): void {
    ContractLogger.call(ActiveLogger.error, p1, p2);
  }

  public static fatal(obj: object, msg?: string): Error;
  public static fatal(msg: string): Error;
  public static fatal(p1: any, p2?: any): Error {
    return ContractLogger.call(ActiveLogger.fatal, p1, p2);
  }

  public trace(p1: any, p2?: any): void {
    ContractLogger.trace(p1, p2);
  }

  public debug(p1: any, p2?: any): void {
    ContractLogger.debug(p1, p2);
  }

  public info(p1: any, p2?: any): void {
    ContractLogger.info(p1, p2);
  }

  public warn(p1: any, p2?: any): void {
    ContractLogger.warn(p1, p2);
  }

  public error(p1: any, p2?: any): void {
    ContractLogger.error(p1, p2);
  }

  public fatal(p1: any, p2?: any): Error {
    return ContractLogger.fatal(p1, p2);
  }
}

/**
 * Cross-process transaction timing marks.
 *
 * A transaction is not handled in one place - the host process parses it and
 * holds the locks, a forked worker runs the contract, and on a multi-node
 * network other hosts do the same again. Wall-clock end-to-end numbers can
 * say a transaction costs 11ms but not which of those stages it was spent in.
 *
 * Marks are written as plain log lines carrying an absolute timestamp, so
 * lines from different processes (and different nodes) can be sorted into one
 * timeline afterwards by umid. performance.timeOrigin + performance.now() is
 * used rather than hrtime because hrtime's epoch is per-process and therefore
 * meaningless to compare across the fork boundary, and rather than Date.now()
 * because millisecond resolution is too coarse for stages this short.
 *
 * Off unless ACTIVELEDGER_PROFILE is set, costing one boolean test per call.
 * Never enable it in production: it is unbounded output, one line per stage
 * per transaction.
 */
export class ActiveTiming {
  public static readonly enabled: boolean = !!process.env.ACTIVELEDGER_PROFILE;

  /**
   * Records that umid reached a named stage, now.
   */
  public static mark(umid: string | undefined, label: string): void {
    if (!ActiveTiming.enabled || !umid) return;
    const at = performance.timeOrigin + performance.now();
    // Written straight to stdout rather than through the logger's own
    // formatting - this has to stay cheap enough not to distort what it is
    // measuring, and has to survive whatever log level is configured.
    process.stdout.write(`[PROF] ${umid} ${label} ${at.toFixed(3)}\n`);
  }
}
