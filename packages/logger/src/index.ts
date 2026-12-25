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

import { AsyncLocalStorage } from "async_hooks";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as process from "process";
import { types } from "util";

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
 * The engine's own numeric error codes: the `code` of the error documents and
 * answers it builds, and the codes of its 500 answers. tests/logger.test.ts
 * checks this list against every `code: <number>` in the engine's sources.
 */
export const ENGINE_CODES: ReadonlySet<string> = new Set([
  "950", "1000", "1100", "1200", "1220", "1225", "1230", "1242", "1300", "1400", "1401", "1500", "1510", "1600", "1610", "1700", "1710", "1800",
]);

/** System error names (EADDRINUSE and the rest), as Node reports them */
const SYSTEM_CODES: ReadonlySet<string> = new Set(Object.keys(os.constants?.errno ?? {}));

/**
 * What the JSON lines use, taken when this module loads: contract code runs in
 * the same process and can replace Error.captureStackTrace, Array.isArray,
 * prototype methods, Date or JSON afterwards, and none of that may change how
 * a line is attributed or written.
 */
const uncurry = <A extends any[], R>(f: (...args: A) => R): ((self: any, ...args: A) => R) => Function.prototype.call.bind(f) as any;
const I = {
  captureStackTrace: Error.captureStackTrace,
  isArray: Array.isArray,
  startsWith: uncurry(String.prototype.startsWith),
  getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
  isExtensible: Object.isExtensible,
  weakHas: uncurry(WeakSet.prototype.has),
  weakAdd: uncurry(WeakSet.prototype.add),
  setHas: uncurry(Set.prototype.has),
  getStore: uncurry(AsyncLocalStorage.prototype.getStore),
  run: uncurry(AsyncLocalStorage.prototype.run) as (als: any, store: any, fn: () => any) => any,
  exit: uncurry(AsyncLocalStorage.prototype.exit) as (als: any, fn: () => any) => any,
  enterWith: uncurry(AsyncLocalStorage.prototype.enterWith) as (als: any, store: any) => void,
  isProxy: types.isProxy,
  stringify: JSON.stringify,
  parse: JSON.parse,
  Date,
  toISOString: uncurry(Date.prototype.toISOString),
  now: Date.now,
  bufferFrom: Buffer.from.bind(Buffer) as (text: string) => Buffer,
  openSync: fs.openSync,
  writeSync: fs.writeSync as (fd: number, buffer: Buffer, offset: number, length: number) => number,
  fstatSync: fs.fstatSync,
  lstatSync: fs.lstatSync,
  closeSync: fs.closeSync,
  fchmodSync: fs.fchmodSync,
  realpathSync: fs.realpathSync,
  apply: Reflect.apply,
  create: Object.create,
  defineProperty: Object.defineProperty,
  hasOwn: Object.hasOwn,
  slice: uncurry(String.prototype.slice),
  trim: uncurry(String.prototype.trim),
  indexOf: uncurry(String.prototype.indexOf),
  charCodeAt: uncurry(String.prototype.charCodeAt),
  typedLength: uncurry(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "length")!.get!) as (a: Uint8Array) => number,
  dirname: path.dirname,
  resolve: path.resolve,
  sep: path.sep,
  ObjectPrototype: Object.prototype,
  ArrayPrototype: Array.prototype,
  Error,
  pid: process.pid,
};
/** CallSite.prototype.getFileName, taken from a stack read while this module loads */
const siteFileName: ((site: unknown) => unknown) | undefined = (() => {
  const E: any = Error;
  const prepare = E.prepareStackTrace;
  try {
    E.prepareStackTrace = (_e: unknown, sites: any[]) => sites;
    const holder: any = {};
    I.captureStackTrace(holder);
    return uncurry(Object.getPrototypeOf(holder.stack[0]).getFileName);
  } catch {
    return undefined;
  } finally {
    E.prepareStackTrace = prepare;
  }
})();
/** The most characters of msg, and of data, a JSON line carries; longer ones are cut and named in `truncated` */
export const JSON_LINE_FIELD_CAP = 65536;
/** How often (ms) the log file's path is checked for a rotation; also checked after a failed write */
const ROTATE_CHECK_MS = 5000;
/** The engine codes as this module was given them; the exported set can be changed, this copy cannot be reached */
const engineCodes: ReadonlySet<string> = new Set(ENGINE_CODES);

/** The node's `log` config section */
export interface LogConfig {
  /** "text" (the default) or "json": one JSON object per line */
  format?: string;
  /** With format "json": append the lines to this file instead of stdout */
  file?: string;
}

/** The text handler, as the class above has it; JSON lines replace it only after configure() turns them on */
const textLog = (ActiveLogger as any).log;
/** The JSON handler configure() made; what the log accessor gives engine code */
let jsonHandler: ((...args: any[]) => void) | undefined;
/** What code assigned to ActiveLogger.log since JSON lines were turned on: used only while contract code runs */
let assignedLog: unknown;
let hasAssignedLog = false;
let logAccessor = false;
/** Set while contract code runs (JSON lines on only): what is logged then, or later from what it started, is the contract's */
const contractRun = new AsyncLocalStorage<true>();
/** Values that came out of contract code (thrown or rejected), marked with JsonLog.fromContract */
const fromContracts = new WeakSet<object>();
let jsonOn = false;
let jsonFd: number | undefined;
/** Folders contract files are loaded from (JsonLog.contractFile): a line with one of their frames on the stack is the contract's */
const contractDirs: string[] = [];
/** How many of contractDirs are in use (entries are defined with defineProperty, never through Array.prototype) */
let dirCount = 0;

/** Something added to Object.prototype or Array.prototype that JSON or a code read could pick up: the line is not trusted */
const prototypesTampered = (): boolean =>
  !!(
    I.getOwnPropertyDescriptor(I.ObjectPrototype, "toJSON") ||
    I.getOwnPropertyDescriptor(I.ObjectPrototype, "vm") ||
    I.getOwnPropertyDescriptor(I.ObjectPrototype, "code") ||
    I.getOwnPropertyDescriptor(I.ObjectPrototype, "error") ||
    I.getOwnPropertyDescriptor(I.ArrayPrototype, "toJSON")
  );

/** U+2028 and U+2029 written as escapes (JSON leaves them raw; some readers take them as line breaks), by hand */
const separatorsEscaped = (line: string): string => {
  if (I.indexOf(line, "\u2028") < 0 && I.indexOf(line, "\u2029") < 0) return line;
  let out = "";
  let from = 0;
  for (let i = 0; i < line.length; i++) {
    const c = I.charCodeAt(line, i);
    if (c === 0x2028 || c === 0x2029) {
      out += I.slice(line, from, i) + (c === 0x2028 ? "\\u2028" : "\\u2029");
      from = i + 1;
    }
  }
  return out + I.slice(line, from);
};

/** A plain data property that can be assigned (or none, on an object that can take one) */
const assignable = (o: object, key: string): boolean => {
  const d: any = I.getOwnPropertyDescriptor(o, key);
  return d ? I.hasOwn(d, "value") && d.writable === true : I.isExtensible(o);
};

/**
 * Whether code from a contract file is on the stack. The backstop for contract
 * code the host calls outside asContract (a getter or toJSON on something a
 * contract returned). Unsure (Error cannot be set up to read the stack, the
 * stack is empty or cannot be read): true, so the line gets no code.
 */
const contractOnStack = (): boolean => {
  if (!dirCount) return false;
  if (!siteFileName) return true;
  const E: any = Error;
  let prepare: any;
  let limit: any;
  let hadPrepare: boolean;
  try {
    if (!assignable(E, "prepareStackTrace") || !assignable(E, "stackTraceLimit")) return true;
    hadPrepare = !!I.getOwnPropertyDescriptor(E, "prepareStackTrace");
    prepare = E.prepareStackTrace;
    limit = E.stackTraceLimit;
  } catch {
    return true;
  }
  let onStack = true;
  try {
    E.prepareStackTrace = (_e: unknown, sites: any[]) => sites;
    E.stackTraceLimit = 200;
    const holder: any = {};
    I.captureStackTrace(holder);
    const sites = holder.stack;
    if (I.isArray(sites) && sites.length) {
      onStack = false;
      for (let i = 0; i < sites.length && !onStack; i++) {
        const file = siteFileName(sites[i]);
        if (typeof file !== "string") continue;
        for (let d = 0; d < dirCount; d++) if (I.startsWith(file, contractDirs[d])) onStack = true;
      }
    }
  } catch {
    onStack = true;
  } finally {
    try {
      if (hadPrepare) E.prepareStackTrace = prepare;
      else delete E.prepareStackTrace;
      E.stackTraceLimit = limit;
    } catch {
      // put back as far as it can be
    }
  }
  return onStack;
};

/** An own data property, read without running a getter or a proxy trap; undefined otherwise */
const ownValue = (o: any, key: string): any => {
  if (!o || (typeof o !== "object" && typeof o !== "function") || I.isProxy(o)) return undefined;
  try {
    const d: any = I.getOwnPropertyDescriptor(o, key);
    return d && I.hasOwn(d, "value") ? d.value : undefined;
  } catch {
    return undefined;
  }
};

const marked = (v: any): boolean => !!v && (typeof v === "object" || typeof v === "function") && I.weakHas(fromContracts, v);

/**
 * Opens the JSON log file for appending: created 0640 when new, never
 * followed through a symlink, refused unless it is a regular file. Opened
 * non-blocking, so a FIFO at the path cannot hold up the start.
 */
const openLogFile = (file: string): number => {
  const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = I.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK, 0o640);
    // The mode given to open is reduced by the umask
    I.fchmodSync(fd, 0o640);
  } catch (e: any) {
    if (e?.code !== "EEXIST") throw new Error(`log.file ${file}: ${e?.message ?? e}`);
    try {
      fd = I.openSync(file, O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK);
    } catch (e2: any) {
      throw new Error(`log.file ${file}: ${e2?.code === "ELOOP" ? "is a symlink" : e2?.message ?? e2}`);
    }
  }
  if (!I.fstatSync(fd).isFile()) {
    I.closeSync(fd);
    throw new Error(`log.file ${file} is not a regular file`);
  }
  return fd;
};

/**
 * Writes JSON lines to log.file. After a rotation (the path renamed away,
 * or another file put there) the path is opened again, so the lines follow
 * the path, as the agent and the updater read it: checked at most every
 * checkMs and after a failed write. A path that has become a symlink or
 * anything other than a regular file is not opened; the lines stay on the
 * file already open.
 */
const fileWriter = (file: string, first: number, checkMs: number): ((line: string) => void) => {
  let fd = first;
  let checkedAt = I.now();
  const rotated = (): boolean => {
    try {
      const at = I.lstatSync(file);
      const open = I.fstatSync(fd);
      return at.ino !== open.ino || at.dev !== open.dev;
    } catch (e: any) {
      return e?.code === "ENOENT";
    }
  };
  const reopen = (): void => {
    let next: number;
    try {
      next = openLogFile(file);
    } catch {
      return;
    }
    const old = fd;
    fd = next;
    jsonFd = next;
    broken = false;
    try {
      I.closeSync(old);
    } catch {
      // already closed
    }
  };
  // A write that stopped part way left a line without its end: the next one starts on a line of its own
  let broken = false;
  /** Every byte, however many calls it takes (a write can be short); false when one fails */
  const writeAll = (text: string): boolean => {
    const buf = I.bufferFrom(text);
    let done = 0;
    try {
      const length = I.typedLength(buf);
      while (done < length) {
        const n = I.writeSync(fd, buf, done, length - done);
        if (!(n > 0)) throw new Error("no bytes written");
        done += n;
      }
      broken = false;
      return true;
    } catch {
      if (done > 0) broken = true;
      return false;
    }
  };
  return (line: string): void => {
    const now = I.now();
    if (now - checkedAt >= checkMs || now < checkedAt) {
      checkedAt = now;
      if (rotated()) reopen();
    }
    if (writeAll((broken ? "\n" : "") + line + "\n")) return;
    checkedAt = now;
    if (rotated()) reopen();
    writeAll((broken ? "\n" : "") + line + "\n");
  };
};

/** The handler contract code gets when it reads ActiveLogger.log: it always writes as the contract's */
const contractHandler = (...args: any[]): void => {
  I.run(contractRun, true, () => (jsonHandler ? I.apply(jsonHandler, undefined, args) : I.apply(textLog, ActiveLogger, args)));
};

/**
 * ActiveLogger's methods call ActiveLogger.log. With JSON lines on it becomes
 * an accessor, once, that cannot be redefined: engine code gets the JSON
 * handler; contract code gets what it assigned (its own calls use it, as with
 * text lines) or a handler that writes as the contract's. Off (and before
 * configure() turns JSON lines on), log is the class's own method, untouched.
 */
const installLogAccessor = (): void => {
  if (logAccessor) return;
  Object.defineProperty(ActiveLogger, "log", {
    configurable: false,
    enumerable: false,
    get: () => {
      if (!jsonOn) return hasAssignedLog ? assignedLog : textLog;
      if (I.getStore(contractRun) === true) return hasAssignedLog ? assignedLog : contractHandler;
      return jsonHandler;
    },
    set: (value: unknown) => {
      assignedLog = value;
      hasAssignedLog = true;
    },
  });
  logAccessor = true;
};

/**
 * Opt-in JSON log lines (log.format "json", log.file). ActiveLogger itself,
 * the object contract code is given, is the same class as without them:
 * the same members, text, return values and throws. Turning JSON lines on
 * only swaps its line handler for one that writes the same line as one JSON
 * object. Off (the default), nothing here runs.
 */
export const JsonLog = {
  /** JSON lines are on (configure() was given format "json") */
  get enabled(): boolean {
    return jsonOn;
  },

  /**
   * Applies the node's `log` config section once at start-up. With no
   * section or format "text", nothing changes. A value it does not
   * understand is ignored with one warning. Throws only for format "json"
   * whose file is not a path or cannot be opened. JSON lines go to the file,
   * or to stdout (never through ActiveLogger.sink). warn: false (the workers)
   * leaves the warning to the main process. write and rotateCheckMs are for
   * tests: write takes the lines, rotateCheckMs is how often the file's path is checked.
   */
  configure(config: unknown, options: { warn?: boolean; write?: (line: string) => void; rotateCheckMs?: number } = {}): void {
    if (config === undefined || config === null) return;
    if (typeof config !== "object" || Array.isArray(config)) {
      if (options.warn !== false) ActiveLogger.warn('Ignoring the "log" setting: it is an object such as {"format": "json", "file": "..."}; logging text');
      return;
    }
    const { format, file } = config as LogConfig;
    if (format !== "json") {
      const ignored: string[] = [];
      if (format !== undefined && format !== "text")
        ignored.push(`log.format ${typeof format === "string" ? JSON.stringify(format) : typeof format} (it is "text" or "json")`);
      if (file !== undefined) ignored.push('log.file (it is used only with log.format "json")');
      if (ignored.length && options.warn !== false) ActiveLogger.warn(`Ignoring ${ignored.join(" and ")}; logging text`);
      return;
    }
    if (file !== undefined && (typeof file !== "string" || !file)) throw new Error("log.file must be a file path");
    const fd = file ? openLogFile(file) : undefined;
    if (jsonOn) JsonLog.reset();
    jsonFd = fd;
    // Everything a line needs is taken here and kept in this closure: no static of ActiveLogger (sink, log,
    // isVMRuntime), which contract code holds and can change, is read when a line is written
    const stdout = process.stdout;
    const toStdout = stdout.write;
    const write =
      options.write ??
      (fd !== undefined
        ? fileWriter(file!, fd, options.rotateCheckMs ?? ROTATE_CHECK_MS)
        : (line: string): void => {
            try {
              I.apply(toStdout, stdout, [line + "\n"]);
            } catch {
              // nowhere to write
            }
          });
    const line = JsonLog.line;
    const handler = (level: string, _colour: number, _logFn: unknown, p1: any, p2?: any, trace = false): void => {
      write(line(level, p1, p2, trace));
    };
    jsonHandler = handler;
    installLogAccessor();
    jsonOn = true;
  },

  /**
   * One JSON log line: ts (ISO), level, pid, msg, and when there is one,
   * code, vm and data. Called only after the level check (debug off: never).
   *
   * The message and the object are converted exactly as the text line
   * converts them, in the same order: the message is `${p2 || p1}` and the
   * object, only when there is a message, is JSON.stringify(p1, null, 2) or
   * its toString(). So a value's toString, toJSON and getters run exactly as
   * often as in text mode, and what throws there throws here. Everything
   * after that is this function's own and never throws.
   *
   * vm: true marks a line written while contract code runs (or from what it
   * started), one written with code from a contract's folder on the stack
   * (a getter or toJSON the host runs), or one about a value that came out
   * of contract code. When that cannot be worked out, the line has no code. Such a
   * line never gets a top-level code. Otherwise code is the logged object's
   * own `code` (or its `error`'s), when it is one of the engine's codes or a
   * system error name.
   */
  line(level: string, p1: any, p2?: any, trace = false): string {
    const msg = `${p2 || p1}`;
    let data: string | undefined;
    let dataText: string | undefined;
    if (p2) {
      try {
        const text = JSON.stringify(p1, null, 2);
        if (text && text !== "{}") data = text;
      } catch {
        if (p1?.toString) dataText = `${p1.toString()}`;
      }
    }
    const ts = I.toISOString(new I.Date(I.now()));
    const lvl = typeof level === "string" ? I.trim(level) : "";
    try {
      let cutMsg = false;
      let cutData = false;
      // A null-prototype object, serialised with the JSON.stringify taken at load: nothing added to
      // Object.prototype (a toJSON, a vm, a code) can change what is written
      const out: Record<string, unknown> = I.create(null);
      out.ts = ts;
      out.level = lvl;
      out.pid = I.pid;
      if (msg.length > JSON_LINE_FIELD_CAP) {
        out.msg = I.slice(msg, 0, JSON_LINE_FIELD_CAP);
        cutMsg = true;
      } else out.msg = msg;
      const error = ownValue(p1, "error");
      const vm = I.getStore(contractRun) === true || marked(p1) || marked(error) || prototypesTampered() || contractOnStack();
      if (!vm) {
        let raw = ownValue(p1, "code");
        if (raw === undefined) raw = ownValue(error, "code");
        const code = typeof raw === "string" ? raw : typeof raw === "number" ? "" + raw : "";
        if (I.setHas(engineCodes, code) || I.setHas(SYSTEM_CODES, code)) out.code = code;
      }
      // A large object is kept as its cut text, not parsed into a second copy
      const text = data !== undefined ? data : dataText;
      if (typeof text === "string") {
        if (text.length > JSON_LINE_FIELD_CAP) {
          out.data = I.slice(text, 0, JSON_LINE_FIELD_CAP);
          cutData = true;
        } else out.data = data !== undefined ? I.parse(text) : text;
      }
      if (cutMsg || cutData) out.truncated = cutMsg && cutData ? ["msg", "data"] : cutMsg ? ["msg"] : ["data"];
      if (vm) out.vm = true;
      if (trace) {
        const stack = new I.Error().stack;
        if (typeof stack === "string") {
          // Without its first three lines: "Error", this function and the handler
          let at = 0;
          for (let n = 0; n < 3 && at >= 0; n++) at = I.indexOf(stack, "\n", at) < 0 ? -1 : I.indexOf(stack, "\n", at) + 1;
          out.stack = at < 0 ? "" : I.slice(stack, at);
        }
      }
      return separatorsEscaped(I.stringify(out));
    } catch {
      // Attribution or formatting failed: never a code
      const out: Record<string, unknown> = I.create(null);
      out.ts = ts;
      out.level = lvl;
      out.pid = I.pid;
      out.msg = "(log line could not be written as JSON)";
      return I.stringify(out);
    }
  },

  /**
   * Marks a value that came out of contract code (an error it threw, a
   * rejection), so its JSON log line is vm and has no code. Returns the
   * value. Does nothing unless JSON lines are on.
   */
  fromContract<T>(value: T): T {
    if (jsonOn && value !== null && (typeof value === "object" || typeof value === "function")) I.weakAdd(fromContracts, value);
    return value;
  },

  /** Runs contract code: with JSON lines on, what it logs (now or later) is marked vm. Otherwise just runs it */
  asContract<T>(fn: () => T): T {
    return jsonOn ? I.run(contractRun, true, fn) : fn();
  },

  /**
   * Marks what follows, in this function and what it starts, as contract
   * code, without a callback (so no frame is added to a contract's stack).
   * Returns what leave() puts back. Off, does nothing.
   */
  enter(): unknown {
    if (!jsonOn) return undefined;
    const outside = I.getStore(contractRun);
    I.enterWith(contractRun, true);
    return outside;
  },

  /** Ends what enter() started */
  leave(outside: unknown): void {
    if (jsonOn) I.enterWith(contractRun, outside);
  },

  /**
   * Runs host work that contract code set off (a read it asked for, a
   * rejection handler) outside the contract's context, so the engine's own
   * lines keep their codes. A value that came out of contract code is still
   * marked, and code from a contract's folder on the stack still makes a line
   * the contract's. Otherwise just runs it.
   */
  asNode<T>(fn: () => T): T {
    return jsonOn ? I.exit(contractRun, fn) : fn();
  },

  /** A callback contract code hands the host (a listener): with JSON lines on, it runs as the contract's when called */
  bind<F extends (...args: any[]) => any>(fn: F): F {
    if (!jsonOn || I.getStore(contractRun) !== true) return fn;
    return ((...args: any[]) => I.run(contractRun, true, () => I.apply(fn, undefined, args))) as F;
  },

  /** The VM loads a contract from this file: lines with code from its folder on the stack are the contract's */
  contractFile(file: string): void {
    if (!jsonOn) return;
    let dir: string;
    try {
      dir = I.dirname(I.realpathSync(file)) + I.sep;
    } catch {
      dir = I.dirname(I.resolve(file)) + I.sep;
    }
    for (let d = 0; d < dirCount; d++) if (contractDirs[d] === dir) return;
    I.defineProperty(contractDirs, dirCount, { value: dir, writable: true, enumerable: true, configurable: true });
    dirCount++;
  },

  /** Back to text lines (tests) */
  reset(): void {
    // The accessor stays (it cannot be removed); with jsonOn false it gives the text handler
    jsonHandler = undefined;
    assignedLog = undefined;
    hasAssignedLog = false;
    dirCount = 0;
    jsonOn = false;
    if (jsonFd !== undefined) {
      try {
        I.closeSync(jsonFd);
      } catch {
        // already closed
      }
      jsonFd = undefined;
    }
  },
};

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
