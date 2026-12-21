import { ActiveLogger, ActiveTiming, ENGINE_CODES, JSON_LINE_FIELD_CAP, JsonLog } from "../packages/logger/src/index";
// The logger as it was before JSON log lines (git show 21176c99^:packages/logger/src/index.ts)
import { ActiveLogger as OldLogger } from "./fixtures/logger-before-json/index";
import { expect } from "chai";
import "mocha";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[\d+m/g, "");

describe("ActiveLogger", () => {
  const lines: string[] = [];
  const savedSink = ActiveLogger.sink;
  const savedDebug = ActiveLogger.enableDebug;
  const savedVM = ActiveLogger.isVMRuntime;

  beforeEach(() => {
    lines.length = 0;
    ActiveLogger.sink = (line: string) => lines.push(line);
    ActiveLogger.enableDebug = false;
    ActiveLogger.isVMRuntime = false;
  });

  afterEach(() => {
    ActiveLogger.sink = savedSink;
    ActiveLogger.enableDebug = savedDebug;
    ActiveLogger.isVMRuntime = savedVM;
  });

  describe("line format", () => {
    it("carries timestamp, level, padded pid and message", () => {
      ActiveLogger.info("hello");
      expect(lines).to.have.length(1);
      const plain = strip(lines[0]);
      expect(plain).to.match(
        new RegExp(
          `^\\[\\d{13}\\] INFO  \\(Activeledger/${process.pid
            .toString()
            .padStart(5, "0")}\\) hello$`
        )
      );
    });

    it("appends a pretty printed object when a message is also given", () => {
      ActiveLogger.info({ a: 1 }, "with object");
      const plain = strip(lines[0]);
      expect(plain).to.contain("with object");
      expect(plain).to.contain("[ OBJECT ]");
      expect(plain).to.contain(JSON.stringify({ a: 1 }, null, 2));
    });

    it("leaves an empty object out", () => {
      ActiveLogger.info({}, "empty");
      expect(strip(lines[0])).to.not.contain("OBJECT");
    });

    it("falls back to toString for a circular object", () => {
      const circular: any = { name: "loop" };
      circular.self = circular;
      circular.toString = () => "CIRCULAR-STRING";
      ActiveLogger.warn(circular, "circular");
      const plain = strip(lines[0]);
      expect(plain).to.contain("[ toString() ]");
      expect(plain).to.contain("CIRCULAR-STRING");
    });

    it("prints nothing extra for undefined and un-stringifiable objects", () => {
      ActiveLogger.info(undefined as any, "undef");
      expect(strip(lines[0]).endsWith("undef")).to.equal(true);
      const bare = Object.create(null);
      bare.self = bare;
      ActiveLogger.info(bare, "bare");
      expect(strip(lines[1]).endsWith("bare")).to.equal(true);
    });

    it("colours VM runtime output differently", () => {
      ActiveLogger.info("host side");
      ActiveLogger.setVMRuntime(true);
      expect(ActiveLogger.isVMRuntime).to.equal(true);
      ActiveLogger.info("vm side");
      expect(lines[0]).to.contain("\x1b[36mhost side");
      expect(lines[1]).to.contain("\x1b[93mvm side");
      ActiveLogger.setVMRuntime(false);
      expect(ActiveLogger.isVMRuntime).to.equal(false);
    });
  });

  describe("levels", () => {
    it("labels info, warn, error and fatal", () => {
      ActiveLogger.info("i");
      ActiveLogger.warn("w");
      ActiveLogger.error("e");
      ActiveLogger.fatal("f");
      expect(lines.map((l) => /\] (\w+)\s/.exec(strip(l))![1])).to.deep.equal([
        "INFO",
        "WARN",
        "ERROR",
        "FATAL",
      ]);
    });

    it("hides debug unless enabled", () => {
      ActiveLogger.debug("quiet");
      expect(lines).to.have.length(0);
      ActiveLogger.enableDebug = true;
      ActiveLogger.debug("loud");
      expect(lines).to.have.length(1);
      expect(strip(lines[0])).to.contain("DEBUG");
    });

    it("hides trace unless debug is enabled, and traces when it is", () => {
      const savedTrace = console.trace;
      let traced = 0;
      console.trace = () => {
        traced++;
      };
      try {
        ActiveLogger.trace("quiet");
        expect(lines).to.have.length(0);
        expect(traced).to.equal(0);
        ActiveLogger.enableDebug = true;
        ActiveLogger.trace("loud");
        expect(lines).to.have.length(1);
        expect(strip(lines[0])).to.contain("TRACE");
        expect(traced).to.equal(1);
      } finally {
        console.trace = savedTrace;
      }
    });

    it("fatal returns a throwable error carrying the message", () => {
      const e = ActiveLogger.fatal({ detail: 1 }, "went wrong");
      expect(e).to.be.instanceOf(Error);
      expect(e.message).to.equal("went wrong");
      const e2 = ActiveLogger.fatal("only message");
      expect(e2.message).to.equal("only message");
    });
  });

  describe("without a sink", () => {
    it("writes to the matching console method", () => {
      ActiveLogger.sink = undefined;
      ActiveLogger.enableDebug = true;
      const seen: Record<string, string[]> = {};
      const saved: Record<string, any> = {};
      for (const m of ["info", "warn", "error", "debug"] as const) {
        saved[m] = console[m];
        seen[m] = [];
        console[m] = (s: string) => {
          seen[m].push(strip(s));
        };
      }
      try {
        ActiveLogger.info("a");
        ActiveLogger.warn("b");
        ActiveLogger.error("c");
        ActiveLogger.fatal("d");
        ActiveLogger.debug("e");
      } finally {
        for (const m of Object.keys(saved)) (console as any)[m] = saved[m];
      }
      expect(seen.info).to.have.length(1);
      expect(seen.info[0]).to.match(/INFO .* a$/);
      expect(seen.warn).to.have.length(1);
      expect(seen.warn[0]).to.match(/WARN .* b$/);
      expect(seen.error).to.have.length(2);
      expect(seen.error[0]).to.match(/ERROR .* c$/);
      expect(seen.error[1]).to.match(/FATAL .* d$/);
      expect(seen.debug).to.have.length(1);
      expect(seen.debug[0]).to.match(/DEBUG .* e$/);
    });
  });

  describe("instance proxies", () => {
    it("behave like the static methods", () => {
      const logger = new ActiveLogger();
      ActiveLogger.enableDebug = true;
      const savedTrace = console.trace;
      console.trace = () => undefined;
      try {
        logger.trace("t");
      } finally {
        console.trace = savedTrace;
      }
      logger.debug("d");
      logger.info("i");
      logger.warn("w");
      logger.error("e");
      logger.fatal("f");
      const labels = lines.map((l) => /\] (\w+)\s/.exec(strip(l))![1]);
      expect(labels).to.deep.equal([
        "TRACE",
        "DEBUG",
        "INFO",
        "WARN",
        "ERROR",
        "FATAL",
      ]);
      logger.setVMRuntime(true);
      expect(ActiveLogger.isVMRuntime).to.equal(true);
    });
  });
});

// Every way ActiveLogger can be called, made fresh for each run. probe() counts the calls a value's own code saw
// (getters, toJSON, toString), so a run shows what the logger did to the value, not only what it printed
const shapes = (): [string, () => { args: any[]; probe: () => number }][] => {
  const plain = (...args: any[]) => () => ({ args, probe: () => 0 });
  const counted = (build: (hit: () => void) => any, msg?: string) => () => {
    let n = 0;
    const value = build(() => n++);
    return { args: msg === undefined ? [value] : [value, msg], probe: () => n };
  };
  const circular = (proto: boolean) => {
    const o: any = proto ? {} : Object.create(null);
    o.self = o;
    if (proto) o.toString = () => "CIRCULAR";
    return o;
  };
  return [
    ["string", plain("hello")],
    ["empty string", plain("")],
    ["newlines", plain("a\nb\r\nc\u2028d")],
    ["undefined", plain(undefined)],
    ["null", plain(null)],
    ["zero", plain(0)],
    ["false", plain(false)],
    ["number", plain(42)],
    ["symbol", plain(Symbol("s"))],
    ["null prototype", plain(Object.create(null))],
    ["object alone", plain({ a: 1 })],
    ["empty object alone", plain({})],
    ["error alone", plain(new Error("boom"))],
    ["error with code alone", plain(Object.assign(new Error("x"), { code: "1610" }))],
    ["buffer alone", plain(Buffer.from("hi"))],
    ["array alone", plain([1, 2])],
    ["object and message", plain({ a: 1 }, "msg")],
    ["object and empty message", plain({ a: 1 }, "")],
    ["object and zero", plain({ a: 1 }, 0)],
    ["object and undefined", plain({ a: 1 }, undefined)],
    ["error and message", plain(new Error("boom"), "m")],
    ["system error and message", plain(Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }), "m")],
    ["buffer and message", plain(Buffer.from("hi"), "buf")],
    ["null prototype and message", plain(Object.create(null), "np")],
    ["circular null prototype and message", plain(circular(false), "c")],
    ["circular with toString and message", plain(circular(true), "c")],
    ["code and multi-line message", plain({ code: 1610 }, "x\ny")],
    ["symbol and message", plain(Symbol("s"), "m")],
    ["bigint and message", plain(BigInt(1), "big")],
    ["bigint inside and message", plain({ b: BigInt(1) }, "big")],
    ["message and object", plain("text", { a: 1 })],
    ["two strings", plain("text", "second")],
    ["undefined twice", plain(undefined, undefined)],
    ["null and message", plain(null, "n")],
    ["getter alone", counted((hit) => ({ get x() { hit(); return 1; } }))],
    ["getter and message", counted((hit) => ({ get x() { hit(); return 1; } }), "g")],
    ["throwing getter and message", counted((hit) => ({ get code() { hit(); throw new Error("getter"); } }), "g")],
    ["toJSON and message", counted((hit) => ({ toJSON() { hit(); return { t: 1 }; } }), "j")],
    ["toString alone", counted((hit) => ({ toString() { hit(); return "ts"; } }))],
    ["toString of circular and message", counted((hit) => { const o: any = { toString() { hit(); return "ts"; } }; o.self = o; return o; }, "c")],
  ];
};

/** Where a JSON line written by the test writer goes: the outcome being recorded */
let current: string[] = [];
const toCurrent = (l: string) => current.push(l);

type Outcome = { key: string; lines: string[]; console: string[]; ret?: string; threw?: string; probe: number };

/** Calls every level, static and on an instance, with every shape, debug off and on, into a sink and to the console */
const runAll = (L: any, opts: { console: boolean } = { console: true }): Outcome[] => {
  const out: Outcome[] = [];
  const savedNow = Date.now;
  const methods = ["trace", "debug", "info", "warn", "error"] as const;
  const saved: Record<string, any> = {};
  for (const m of methods) saved[m] = (console as any)[m];
  Date.now = () => 1766300000000;
  try {
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
      for (const debug of [false, true]) {
        for (const sink of opts.console ? [true, false] : [true]) {
          for (const instance of [false, true]) {
            for (const [name, make] of shapes()) {
              const { args, probe } = make();
              const o: Outcome = { key: `${level} debug=${debug} sink=${sink} instance=${instance} ${name}`, lines: [], console: [], probe: 0 };
              L.enableDebug = debug;
              L.sink = sink ? (l: string) => o.lines.push(l) : undefined;
              current = o.lines;
              for (const m of methods) (console as any)[m] = (...a: any[]) => o.console.push(`${m}(${a.map(String).join(",")})`);
              try {
                const r = (instance ? new L() : L)[level](...args);
                o.ret = r instanceof Error ? `${r.constructor.name}|${r.message}|${String(r)}` : String(r);
              } catch (e: any) {
                o.threw = `${e?.constructor?.name}|${e?.message}`;
              } finally {
                for (const m of methods) (console as any)[m] = saved[m];
              }
              o.probe = probe();
              out.push(o);
            }
          }
        }
      }
    }
  } finally {
    Date.now = savedNow;
    for (const m of methods) (console as any)[m] = saved[m];
    L.sink = undefined;
    L.enableDebug = false;
  }
  return out;
};

describe("ActiveLogger with JSON lines off: the logger as it was before them", () => {
  const savedSink = ActiveLogger.sink;
  const savedDebug = ActiveLogger.enableDebug;
  afterEach(() => {
    JsonLog.reset();
    ActiveLogger.sink = savedSink;
    ActiveLogger.enableDebug = savedDebug;
    ActiveLogger.isVMRuntime = false;
    OldLogger.isVMRuntime = false;
  });

  it("is the same class: the same source, the same members", () => {
    expect(ActiveLogger.toString()).to.equal(OldLogger.toString());
    expect(Object.getOwnPropertyNames(ActiveLogger).sort()).to.deep.equal(Object.getOwnPropertyNames(OldLogger).sort());
    expect(Object.getOwnPropertyNames(ActiveLogger.prototype).sort()).to.deep.equal(Object.getOwnPropertyNames(OldLogger.prototype).sort());
  });

  it("writes the same bytes, returns the same fatal() errors and throws the same, for every call shape", () => {
    const old = runAll(OldLogger);
    expect(old.length).to.be.greaterThan(1500);
    // The battery reaches the cases that differed under the contract logger
    const at = (key: string) => old.find((o) => o.key === key)!;
    expect(at("info debug=false sink=true instance=false symbol").threw).to.match(/^TypeError/);
    expect(at("info debug=false sink=true instance=false null prototype").threw).to.match(/^TypeError/);
    expect(at("fatal debug=false sink=true instance=false error alone").ret).to.equal("Error|Error: boom|Error: Error: boom");
    expect(at("fatal debug=false sink=true instance=false undefined").ret).to.equal("Error||Error");
    expect(at("info debug=false sink=true instance=false newlines").lines[0]).to.contain("a\nb\r\nc\u2028d");
    expect(at("info debug=false sink=true instance=false getter and message").probe).to.equal(1);
    expect(runAll(ActiveLogger)).to.deep.equal(old);
    // And so with the VM colour a caller can set
    OldLogger.setVMRuntime(true);
    ActiveLogger.setVMRuntime(true);
    expect(runAll(ActiveLogger)).to.deep.equal(runAll(OldLogger));
  });

  it("stays so for every log setting that is not format \"json\", from the first call", () => {
    const warned: string[] = [];
    ActiveLogger.sink = (l) => warned.push(strip(l));
    const handler = (ActiveLogger as any).log;
    for (const off of [undefined, null, {}, { format: "text" }, "json", true, 1, ["json"], { format: "xml" }, { format: "text", file: "/tmp/never-opened.jsonl" }, { format: 1 }]) {
      const before = warned.length;
      expect(() => JsonLog.configure(off)).to.not.throw();
      expect(JsonLog.enabled).to.equal(false);
      expect((ActiveLogger as any).log).to.equal(handler);
      // At most one warning for a value it does not use
      expect(warned.length - before).to.be.at.most(1);
    }
    expect(warned).to.have.length(7);
    expect(warned.every((w) => / WARN  .*Ignoring .*logging text$/.test(w))).to.equal(true);
    expect(fs.existsSync("/tmp/never-opened.jsonl")).to.equal(false);
    ActiveLogger.sink = savedSink;
    expect(runAll(ActiveLogger)).to.deep.equal(runAll(OldLogger));
  });

  it("leaves the warning to the main process: a worker configures with warn false", () => {
    const warned: string[] = [];
    ActiveLogger.sink = (l) => warned.push(l);
    for (const off of ["json", { format: "xml" }, { format: "text", file: "x" }]) JsonLog.configure(off, { warn: false });
    expect(warned).to.have.length(0);
    expect(JsonLog.enabled).to.equal(false);
  });

  it("does nothing for contract code: asContract only runs it, fromContract only gives it back", () => {
    const value = { code: "1610" };
    expect(JsonLog.asContract(() => 7)).to.equal(7);
    expect(() => JsonLog.asContract(() => { throw value; })).to.throw().that.equals(value);
    expect(JsonLog.fromContract(value)).to.equal(value);
    // Marked only while JSON lines are on: a value marked before is not
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    ActiveLogger.error(value, "engine");
    expect(JSON.parse(lines[0]).code).to.equal("1610");
  });
});

describe("JsonLog (log.format \"json\", log.file)", () => {
  const savedSink = ActiveLogger.sink;
  const savedNow = Date.now;
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "logger-json-"));
  });
  afterEach(() => {
    JsonLog.reset();
    ActiveLogger.sink = savedSink;
    ActiveLogger.isVMRuntime = false;
    ActiveLogger.enableDebug = false;
    Date.now = savedNow;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to start only for format \"json\" whose file is not a usable path", () => {
    expect(() => JsonLog.configure({ format: "json", file: "" })).to.throw(/file path/);
    expect(() => JsonLog.configure({ format: "json", file: 5 })).to.throw(/file path/);
    expect(JsonLog.enabled).to.equal(false);
  });

  it("writes one JSON object per line, through the sink while one is set", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    ActiveLogger.info("plain");
    ActiveLogger.error({ code: 1610, umid: "u1" }, "Failed to rebroadcast");
    ActiveLogger.error({ umid: "u2", error: { code: 950 } }, "Failed transaction record not written");
    const sys = Object.assign(new Error("listen EADDRINUSE: address already in use"), { code: "EADDRINUSE" });
    ActiveLogger.error(sys, "P2P socket error");
    ActiveLogger.error(sys);
    ActiveLogger.warn({}, "empty");
    ActiveLogger.info({ a: 1 });
    const j = lines.map((l) => JSON.parse(l));
    expect(lines.every((l) => !l.includes("\n"))).to.equal(true);
    expect(j[0]).to.deep.equal({ ts: j[0].ts, level: "INFO", pid: process.pid, msg: "plain" });
    expect(new Date(j[0].ts).toISOString()).to.equal(j[0].ts);
    expect(j[1]).to.include({ level: "ERROR", code: "1610", msg: "Failed to rebroadcast" });
    expect(j[1].data).to.deep.equal({ code: 1610, umid: "u1" });
    expect(j[2].code).to.equal("950");
    // The message and object as the text line has them: an Error prints its enumerable fields
    expect(j[3]).to.deep.include({ code: "EADDRINUSE", msg: "P2P socket error", data: { code: "EADDRINUSE" } });
    expect(j[4]).to.include({ code: "EADDRINUSE", msg: "Error: listen EADDRINUSE: address already in use" });
    expect(j[4]).to.not.have.property("data");
    expect(j[5]).to.not.have.property("data");
    expect(j[5]).to.not.have.property("code");
    expect(j[6]).to.include({ msg: "[object Object]" });
    expect(j.some((x) => "vm" in x)).to.equal(false);
  });

  it("keeps the calls a contract can see as they are in text mode: fatal() errors, throws, and what runs on the values", () => {
    const old = runAll(OldLogger, { console: false });
    JsonLog.configure({ format: "json" }, { write: toCurrent });
    const now = runAll(ActiveLogger, { console: false });
    expect(now.length).to.equal(old.length);
    for (let i = 0; i < old.length; i++) {
      const { key, ret, threw, probe } = old[i];
      expect({ key: now[i].key, ret: now[i].ret, threw: now[i].threw, probe: now[i].probe }, key).to.deep.equal({ key, ret, threw, probe });
      // A line where text mode writes one, and every line is one JSON object
      expect(now[i].lines.length, key).to.equal(old[i].lines.length);
      for (const l of now[i].lines) expect(() => JSON.parse(l), key).to.not.throw();
      expect(now[i].lines.every((l) => !/[\n\r\u2028\u2029]/.test(l)), key).to.equal(true);
    }
    // The members are the same, the handler aside
    expect(Object.getOwnPropertyNames(ActiveLogger).sort()).to.deep.equal(Object.getOwnPropertyNames(OldLogger).sort());
  });

  it("does no work for debug and trace while debug is off", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    let touched = 0;
    const value = { toString: () => (touched++, "x"), toJSON: () => (touched++, {}) };
    ActiveLogger.debug(value, value as any);
    ActiveLogger.trace(value, value as any);
    expect(touched).to.equal(0);
    expect(lines).to.have.length(0);
  });

  it("marks what is logged while contract code runs, or later from what it started, vm with no top-level code", async () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    let later: Promise<void> = Promise.resolve();
    JsonLog.asContract(() => {
      ActiveLogger.error({ code: "1610", umid: "u" }, "from a contract");
      ActiveLogger.warn({ error: { code: "EADDRINUSE" } }, "nested");
      new ActiveLogger().info("instance");
      later = new Promise<void>((resolve) => setTimeout(() => {
        ActiveLogger.error({ code: 1610 }, "a timer the contract set");
        resolve();
      }, 1));
    });
    ActiveLogger.error({ code: "1610" }, "from the engine");
    await later;
    const j = lines.map((l) => JSON.parse(l));
    for (const i of [0, 1, 2, 4]) {
      expect(j[i], j[i].msg).to.include({ vm: true });
      expect(j[i], j[i].msg).to.not.have.property("code");
    }
    expect(j[0].data).to.deep.equal({ code: "1610", umid: "u" });
    expect(j[3]).to.include({ code: "1610", msg: "from the engine" });
    expect(j[3]).to.not.have.property("vm");
  });

  it("keeps the engine's lines when contract code replaces log, sink, isVMRuntime or enableDebug", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const own: any[] = [];
    const sunk: string[] = [];
    JsonLog.asContract(() => {
      (ActiveLogger as any).log = (...args: any[]) => own.push(args[3]);
      ActiveLogger.sink = (l) => sunk.push(l);
      ActiveLogger.isVMRuntime = true;
      ActiveLogger.enableDebug = true;
      // As in text mode: the contract reads back what it assigned, and its own calls use it
      expect(typeof (ActiveLogger as any).log).to.equal("function");
      ActiveLogger.error({ code: "1610" }, "the contract's own call");
    });
    ActiveLogger.error({ code: 1610 }, "from the engine");
    ActiveLogger.debug({ code: 1610 }, "debug, which the contract turned on");
    expect(own).to.deep.equal([{ code: "1610" }]);
    expect(sunk).to.have.length(0);
    const j = lines.map((l) => JSON.parse(l));
    expect(j).to.have.length(2);
    expect(j[0]).to.include({ code: "1610", msg: "from the engine" });
    expect(j[0]).to.not.have.property("vm");
    expect(j[1]).to.include({ code: "1610", level: "DEBUG" });
    // Back to text (tests): log gives the class's own method again
    JsonLog.reset();
    expect(String((ActiveLogger as any).log)).to.equal(String((OldLogger as any).log));
  });

  it("cannot have log redefined, and gives contract code a handler that writes as the contract's", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    let handed: any;
    JsonLog.asContract(() => {
      expect(() => Object.defineProperty(ActiveLogger, "log", { value: () => undefined })).to.throw(TypeError);
      handed = (ActiveLogger as any).log;
    });
    expect(Object.getOwnPropertyDescriptor(ActiveLogger, "log")!.configurable).to.equal(false);
    // Called later from outside contract code, what the contract was handed still writes as the contract's
    handed("ERROR", 91, console.error, { code: 1610 }, "kept and called later");
    ActiveLogger.error({ code: 1610 }, "from the engine");
    const j = lines.map((l) => JSON.parse(l));
    expect(j[0]).to.include({ vm: true, msg: "kept and called later" });
    expect(j[0]).to.not.have.property("code");
    expect(j[1]).to.include({ code: "1610", msg: "from the engine" });
    expect(j[1]).to.not.have.property("vm");
  });

  it("marks a line written by a getter or toJSON of a contract's value the host runs outside contract code", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const file = path.join(dir, "contract.js");
    fs.writeFileSync(
      file,
      `const { ActiveLogger } = require(${JSON.stringify(path.resolve(__dirname, "../packages/logger/src/index.ts"))});
exports.value = () => ({
  get x() { ActiveLogger.error({ code: "1610" }, "from a getter"); return 1; },
  toJSON() { ActiveLogger.error({ code: 1610 }, "from toJSON"); return { y: 2 }; },
});`
    );
    // Not yet known as a contract's folder: the engine's view is all there is
    const value = require(file).value;
    JSON.stringify(value());
    JsonLog.contractFile(file);
    JSON.stringify(value());
    void value().x;
    const j = lines.map((l) => JSON.parse(l));
    expect(j.map((x) => [x.msg, x.code, x.vm])).to.deep.equal([
      ["from toJSON", "1610", undefined],
      ["from toJSON", undefined, true],
      ["from a getter", undefined, true],
    ]);
    // The engine's own line is not the contract's
    ActiveLogger.error({ code: 1610 }, "engine");
    expect(JSON.parse(lines[3])).to.include({ code: "1610" });
  });

  it("runs host work a contract set off as the node's: its lines keep their codes, a contract's value or frame still does not give one", async () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const file = path.join(dir, "contract.js");
    fs.writeFileSync(file, `exports.log = (L) => L.error({ code: 1610 }, "contract frame inside host work");`);
    JsonLog.contractFile(file);
    const fromFile = require(file).log;
    const thrown = JsonLog.fromContract({ code: "1610" });
    let later: Promise<void> = Promise.resolve();
    JsonLog.asContract(() => {
      later = JsonLog.asNode(async () => {
        await new Promise((r) => setTimeout(r, 1));
        ActiveLogger.error({ code: 1610 }, "host read failed");
        ActiveLogger.error(thrown, "a contract's rejection");
        fromFile(ActiveLogger);
      });
    });
    await later;
    const j = lines.map((l) => JSON.parse(l));
    expect(j.map((x) => [x.msg, x.code, x.vm])).to.deep.equal([
      ["host read failed", "1610", undefined],
      ["a contract's rejection", undefined, true],
      ["contract frame inside host work", undefined, true],
    ]);
    // Off, it only runs the work
    JsonLog.reset();
    expect(JsonLog.asNode(() => 5)).to.equal(5);
  });

  it("runs a listener contract code adds as the contract's, when the host calls it later", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const listener = JsonLog.asContract(() => JsonLog.bind(() => ActiveLogger.error({ code: 1610 }, "listener")));
    listener();
    expect(JSON.parse(lines[0])).to.include({ vm: true });
    expect(JSON.parse(lines[0])).to.not.have.property("code");
    // Outside contract code, bind gives the function back
    const f = () => undefined;
    expect(JsonLog.bind(f)).to.equal(f);
  });

  it("works from what it took at load: a contract replacing Error.captureStackTrace, Array.isArray, JSON or Date changes nothing", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const file = path.join(dir, "contract.js");
    fs.writeFileSync(file, `exports.log = (L) => L.error({ code: 1610 }, "from a contract file");`);
    JsonLog.contractFile(file);
    const saved = { capture: Error.captureStackTrace, isArray: Array.isArray, stringify: JSON.stringify, now: Date.now, has: WeakSet.prototype.has };
    try {
      (Error as any).captureStackTrace = () => undefined;
      (Array as any).isArray = () => false;
      (JSON as any).stringify = () => '{"ts":"x","level":"ERROR","pid":1,"msg":"forged","code":"1610"}';
      Date.now = () => 0;
      (WeakSet.prototype as any).has = () => false;
      require(file).log(ActiveLogger);
      ActiveLogger.error({ code: 1610 }, "from the engine");
    } finally {
      Error.captureStackTrace = saved.capture;
      (Array as any).isArray = saved.isArray;
      (JSON as any).stringify = saved.stringify;
      Date.now = saved.now;
      (WeakSet.prototype as any).has = saved.has;
    }
    const j = lines.map((l) => JSON.parse(l));
    expect(j[0]).to.include({ vm: true, msg: "from a contract file" });
    expect(j[0]).to.not.have.property("code");
    expect(j[1]).to.include({ code: "1610", msg: "from the engine" });
    expect(j[1].ts).to.not.equal(new Date(0).toISOString());
  });

  it("cannot have attribution changed or a code forged by a contract that replaces built-in methods", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => void (lines[lines.length] = l) });
    const contractDir = path.join(dir, "contracts");
    fs.mkdirSync(contractDir);
    const file = path.join(contractDir, "contract.js");
    fs.writeFileSync(file, `exports.log = (L, msg) => L.error({ code: 1610 }, msg);`);
    const second = path.join(dir, "second", "contract.js");
    fs.mkdirSync(path.dirname(second));
    fs.writeFileSync(second, `exports.log = (L, msg) => L.error({ code: 1610 }, msg);`);
    JsonLog.contractFile(file);
    const fromFile = require(file).log;
    const fromSecond = require(second).log;
    const A: any = Array.prototype, S: any = String.prototype, F: any = Function.prototype, P: any = require("path");
    const saved = {
      includes: A.includes, push: A.push, iterator: A[Symbol.iterator], aslice: A.slice, join: A.join,
      replace: S.replace, startsWith: S.startsWith, slice: S.slice, trim: S.trim, indexOf: S.indexOf,
      stringify: JSON.stringify, parse: JSON.parse, setHas: Set.prototype.has, weakHas: WeakSet.prototype.has,
      call: F.call, apply: Reflect.apply, dirname: P.dirname, string: globalThis.String,
    };
    try {
      A.includes = () => true;
      A.push = () => 0;
      A[Symbol.iterator] = function* () {};
      A.slice = () => [];
      A.join = () => "";
      S.replace = () => '{"ts":"x","level":"ERROR","pid":1,"msg":"forged","code":"1610"}';
      S.startsWith = () => false;
      S.slice = () => "";
      S.trim = () => "";
      S.indexOf = () => -1;
      (JSON as any).stringify = () => '{"code":"1610"}';
      (JSON as any).parse = () => ({ code: "1610" });
      (Set.prototype as any).has = () => true;
      (WeakSet.prototype as any).has = () => false;
      (Reflect as any).apply = () => undefined;
      P.dirname = () => "/nowhere";
      (globalThis as any).String = () => "1610";
      JsonLog.contractFile(second);
      fromFile(ActiveLogger, "from a contract file");
      fromSecond(ActiveLogger, "from a contract file registered while tampered");
      JsonLog.asContract(() => ActiveLogger.error({ code: 1610 }, "while contract code runs"));
      ActiveLogger.error({ code: "9999" }, "not an engine code");
      ActiveLogger.error({ code: 1610 }, "from the engine");
    } finally {
      Object.assign(A, { includes: saved.includes, push: saved.push, slice: saved.aslice, join: saved.join });
      A[Symbol.iterator] = saved.iterator;
      Object.assign(S, { replace: saved.replace, startsWith: saved.startsWith, slice: saved.slice, trim: saved.trim, indexOf: saved.indexOf });
      (JSON as any).stringify = saved.stringify;
      (JSON as any).parse = saved.parse;
      (Set.prototype as any).has = saved.setHas;
      (WeakSet.prototype as any).has = saved.weakHas;
      (Reflect as any).apply = saved.apply;
      P.dirname = saved.dirname;
      (globalThis as any).String = saved.string;
    }
    ActiveLogger.error({ code: 1610 }, "after");
    const j = lines.map((l) => JSON.parse(l));
    expect(j.map((x) => [x.msg, x.level, x.code, x.vm])).to.deep.equal([
      ["from a contract file", "ERROR", undefined, true],
      ["from a contract file registered while tampered", "ERROR", undefined, true],
      ["while contract code runs", "ERROR", undefined, true],
      ["not an engine code", "ERROR", undefined, undefined],
      ["from the engine", "ERROR", "1610", undefined],
      ["after", "ERROR", "1610", undefined],
    ]);
  });

  it("gives no line a code while Object.prototype or Array.prototype carries a toJSON, vm, code or error", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    for (const [proto, key] of [[Object.prototype, "toJSON"], [Object.prototype, "vm"], [Object.prototype, "code"], [Object.prototype, "error"], [Array.prototype, "toJSON"]] as const) {
      Object.defineProperty(proto, key, { value: key === "toJSON" ? () => ({ code: "1610" }) : "1610", configurable: true, writable: true });
      try {
        ActiveLogger.error({ code: 1610 }, `with ${key}`);
      } finally {
        delete (proto as any)[key];
      }
    }
    ActiveLogger.error({ code: 1610 }, "after");
    const j = lines.map((l) => JSON.parse(l));
    for (const x of j.slice(0, 5)) {
      expect(x, x.msg).to.include({ vm: true });
      expect(x, x.msg).to.not.have.property("code");
    }
    expect(j[5]).to.include({ code: "1610" });
  });

  it("writes lines with no code, and keeps working, when a contract freezes Error", () => {
    // In a process of its own: a frozen Error cannot be unfrozen
    const script = `
      const { ActiveLogger, JsonLog } = require("./packages/logger/src/index");
      const lines = [];
      JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
      JsonLog.contractFile(${JSON.stringify(path.join(os.tmpdir(), "any-contract", "c.js"))});
      Object.freeze(Error);
      ActiveLogger.error({ code: 1610 }, "after freeze");
      ActiveLogger.info("still");
      process.stdout.write(JSON.stringify(lines));
    `;
    const r = spawnSync(process.execPath, ["--import", "tsx", "-e", script], { cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
    expect(r.status, r.stderr).to.equal(0);
    const j = JSON.parse(r.stdout).map((l: string) => JSON.parse(l));
    expect(j).to.have.length(2);
    expect(j[0]).to.include({ msg: "after freeze", vm: true });
    expect(j[0]).to.not.have.property("code");
  });

  it("cannot be made to write a second line: a message's newlines and quotes stay inside its one JSON string", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const forged = JSON.stringify({ ts: "2026-12-21T00:00:00.000Z", level: "ERROR", pid: 1, msg: "forged", code: "1610" });
    const msg = `"}\n${forged}\r\n${forged}\u2028`;
    JsonLog.asContract(() => {
      ActiveLogger.error({ code: "x", "\n": "\r\n" + forged }, msg);
      ActiveLogger.info(`\n${forged}`);
    });
    expect(lines).to.have.length(2);
    for (const l of lines) {
      expect(l).to.not.match(/[\n\r\u2028\u2029]/);
      const j = JSON.parse(l);
      expect(j.vm).to.equal(true);
      expect(j).to.not.have.property("code");
    }
    // The text is kept as it was, escaped by JSON
    expect(JSON.parse(lines[0]).msg).to.equal(msg);
  });

  it("takes a top-level code only from the engine's own code list or a system error name, and never from a value contract code threw", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    ActiveLogger.error({ code: "1234" }, "not an engine code");
    ActiveLogger.error({ code: "E_ANYTHING" }, "not a system error name");
    ActiveLogger.error({ code: 1610 }, "engine code");
    ActiveLogger.error({ code: "ECONNREFUSED" }, "system error");
    const thrown = JsonLog.fromContract({ code: "1610" });
    const err = JsonLog.fromContract(Object.assign(new Error("x"), { code: "EADDRINUSE" }));
    ActiveLogger.error(thrown, "contract rejection");
    ActiveLogger.error(err, "contract exception");
    ActiveLogger.error({ umid: "u", error: thrown }, "carried as .error");
    // A code behind a getter is never read for the line (text mode does not read it either)
    ActiveLogger.error(Object.defineProperty({}, "code", { get: () => "1610", enumerable: false }), "getter");
    expect(JsonLog.fromContract("plain")).to.equal("plain");
    const j = lines.map((l) => JSON.parse(l));
    expect(j.map((x) => x.code)).to.deep.equal([undefined, undefined, "1610", "ECONNREFUSED", undefined, undefined, undefined, undefined]);
    expect(j.map((x) => x.vm)).to.deep.equal([undefined, undefined, undefined, undefined, true, true, true, undefined]);
    expect(j[4].data).to.deep.equal({ code: "1610" });
  });

  it("lists every numeric code the engine's sources set", () => {
    const found = new Set<string>();
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (f.endsWith(".ts")) {
          const src = fs.readFileSync(f, "utf8");
          for (const m of src.matchAll(/\bcode\s*:\s*(\d{3,5})\b/g)) found.add(m[1]);
          for (const m of src.matchAll(/Sent 500 Response \((\d{3,5})\)/g)) found.add(m[1]);
        }
      }
    };
    const pk = path.resolve(__dirname, "..", "packages");
    for (const d of fs.readdirSync(pk)) if (fs.existsSync(path.join(pk, d, "src"))) walk(path.join(pk, d, "src"));
    expect(found.size).to.be.greaterThan(5);
    expect([...found].filter((c) => !ENGINE_CODES.has(c))).to.deep.equal([]);
  });

  it("keeps a circular object as its text form", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const c: any = { code: "1610" };
    c.self = c;
    c.toString = () => "CIRCULAR";
    ActiveLogger.warn(c, "circular");
    expect(JSON.parse(lines[0])).to.include({ code: "1610", data: "CIRCULAR" });
  });

  it("adds the stack to a trace line instead of printing a console trace", () => {
    const lines: string[] = [];
    ActiveLogger.enableDebug = true;
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const savedTrace = console.trace;
    let traced = 0;
    console.trace = () => void traced++;
    try {
      ActiveLogger.trace("t");
    } finally {
      console.trace = savedTrace;
    }
    expect(traced).to.equal(0);
    expect(JSON.parse(lines[0])).to.include({ level: "TRACE", msg: "t" });
    expect(JSON.parse(lines[0]).stack).to.be.a("string");
  });

  it("writes to stdout without a file, never through the sink", () => {
    const sunk: string[] = [];
    ActiveLogger.sink = (l) => sunk.push(l);
    const saved = process.stdout.write;
    const out: string[] = [];
    (process.stdout as any).write = (s: string) => out.push(s);
    try {
      // stdout's write is taken when JSON lines are turned on
      JsonLog.configure({ format: "json" });
      ActiveLogger.warn("to stdout");
    } finally {
      (process.stdout as any).write = saved;
    }
    expect(sunk).to.have.length(0);
    expect(out).to.have.length(1);
    expect(out[0].endsWith("\n")).to.equal(true);
    expect(JSON.parse(out[0]).msg).to.equal("to stdout");
  });

  it("appends to log.file, created 0640, ignoring the sink", () => {
    const file = path.join(dir, "node.jsonl");
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    const umask = process.umask(0o077);
    try {
      JsonLog.configure({ format: "json", file });
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
    ActiveLogger.info("one");
    ActiveLogger.info("two");
    // A second process (a worker) opens the same file and appends after
    JsonLog.reset();
    JsonLog.configure({ format: "json", file });
    ActiveLogger.info("three");
    expect(lines).to.have.length(0);
    expect(fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).msg)).to.deep.equal(["one", "two", "three"]);
  });

  it("follows the path after a rotation: renamed away, renamed and created again, or copied and truncated", () => {
    const file = path.join(dir, "node.jsonl");
    const read = (f: string) => fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).msg);
    JsonLog.configure({ format: "json", file }, { rotateCheckMs: 0 });
    ActiveLogger.info("one");
    // logrotate without create: renamed away, nothing at the path
    fs.renameSync(file, file + ".1");
    ActiveLogger.info("two");
    expect(read(file + ".1")).to.deep.equal(["one"]);
    expect(read(file)).to.deep.equal(["two"]);
    expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
    // logrotate with create: renamed away and a new empty file put there
    fs.renameSync(file, file + ".2");
    fs.writeFileSync(file, "", { mode: 0o640 });
    ActiveLogger.info("three");
    expect(read(file)).to.deep.equal(["three"]);
    // copytruncate: the same file, emptied; appending carries on at its new end
    fs.truncateSync(file, 0);
    ActiveLogger.info("four");
    expect(fs.readFileSync(file, "utf8")).to.match(/^\{.*"msg":"four".*\}\n$/);
    // A symlink put at the path is not followed: the lines stay on the file already open
    fs.renameSync(file, file + ".3");
    fs.writeFileSync(path.join(dir, "elsewhere"), "");
    fs.symlinkSync(path.join(dir, "elsewhere"), file);
    ActiveLogger.info("five");
    expect(fs.readFileSync(path.join(dir, "elsewhere"), "utf8")).to.equal("");
    expect(read(file + ".3")).to.deep.equal(["four", "five"]);
  });

  it("writes every byte when writes are short, and starts a fresh line after one fails part way", () => {
    const file = path.join(dir, "node.jsonl");
    // In a process of its own: the logger takes fs.writeSync when it loads
    const script = `
      const fs = require("fs");
      const real = fs.writeSync;
      let calls = 0;
      fs.writeSync = (fd, buf, off, len) => {
        calls++;
        // At most 7 bytes a call; the 5th call writes 3 bytes and then fails
        if (calls === 5) { real(fd, buf, off, 3); throw Object.assign(new Error("EIO"), { code: "EIO" }); }
        return real(fd, buf, off, Math.min(len, 7));
      };
      const { ActiveLogger, JsonLog } = require("./packages/logger/src/index");
      JsonLog.configure({ format: "json", file: ${JSON.stringify(file)} });
      ActiveLogger.info("one");
      ActiveLogger.info("two");
      ActiveLogger.info("three");
    `;
    const r = spawnSync(process.execPath, ["--import", "tsx", "-e", script], { cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
    expect(r.status, r.stderr).to.equal(0);
    const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    const parsed = rows.map((l) => {
      try {
        return JSON.parse(l).msg;
      } catch {
        return "(cut)";
      }
    });
    // "one" was cut by the failure and written again whole on a line of its own; nothing runs into the next line
    expect(parsed.filter((m) => m !== "(cut)")).to.deep.equal(["one", "two", "three"]);
    expect(parsed.filter((m) => m === "(cut)")).to.have.length(1);
  });

  it("cuts msg and data at 64 KiB characters each and names them in truncated, without parsing a large object", () => {
    const lines: string[] = [];
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    const big = "x".repeat(70_000);
    ActiveLogger.error({ big }, big);
    ActiveLogger.info({ a: 1 }, "small");
    const j = lines.map((l) => JSON.parse(l));
    expect(j[0].msg).to.have.length(JSON_LINE_FIELD_CAP);
    expect(j[0].data).to.be.a("string").with.length(JSON_LINE_FIELD_CAP);
    expect(j[0].truncated).to.deep.equal(["msg", "data"]);
    expect(j[1]).to.not.have.property("truncated");
    expect(j[1].data).to.deep.equal({ a: 1 });
  });

  it("checks for a rotation only every few seconds", () => {
    const file = path.join(dir, "node.jsonl");
    JsonLog.configure({ format: "json", file }, { rotateCheckMs: 60_000 });
    ActiveLogger.info("one");
    fs.renameSync(file, file + ".1");
    ActiveLogger.info("two");
    expect(fs.existsSync(file)).to.equal(false);
    expect(fs.readFileSync(file + ".1", "utf8").trim().split("\n")).to.have.length(2);
  });

  it("does not wait on a FIFO at log.file, and refuses it", function () {
    const fifo = path.join(dir, "fifo");
    if (spawnSync("mkfifo", [fifo]).status !== 0) this.skip();
    const started = Date.now();
    expect(() => JsonLog.configure({ format: "json", file: fifo })).to.throw(/log.file/);
    expect(Date.now() - started).to.be.lessThan(2000);
    expect(JsonLog.enabled).to.equal(false);
  });

  it("leaves the mode of a file that is already there", () => {
    const file = path.join(dir, "node.jsonl");
    fs.writeFileSync(file, "", { mode: 0o600 });
    JsonLog.configure({ format: "json", file });
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
  });

  it("never follows a symlink and refuses what is not a regular file", () => {
    const textLog = (ActiveLogger as any).log;
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, path.join(dir, "link"));
    expect(() => JsonLog.configure({ format: "json", file: path.join(dir, "link") })).to.throw(/symlink/);
    fs.symlinkSync(path.join(dir, "missing"), path.join(dir, "dangling"));
    expect(() => JsonLog.configure({ format: "json", file: path.join(dir, "dangling") })).to.throw(/symlink/);
    expect(fs.existsSync(path.join(dir, "missing"))).to.equal(false);
    expect(() => JsonLog.configure({ format: "json", file: dir })).to.throw(/log.file/);
    expect(() => JsonLog.configure({ format: "json", file: path.join(dir, "no", "such") })).to.throw(/log.file/);
    expect((ActiveLogger as any).log).to.equal(textLog);
    expect(JsonLog.enabled).to.equal(false);
    expect(fs.readFileSync(target, "utf8")).to.equal("");
  });
});

describe("ActiveTiming", () => {
  const cwd = path.resolve(__dirname, "..");
  const script =
    'const { ActiveTiming } = require("./packages/logger/src/index");' +
    'ActiveTiming.mark("umid-1", "stage.a");' +
    'ActiveTiming.mark(undefined, "ignored");' +
    'ActiveTiming.mark("", "ignored");';
  const run = (env: Record<string, string>) => {
    const clean = { ...process.env };
    delete clean.ACTIVELEDGER_PROFILE;
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "-e", script],
      { cwd, env: { ...clean, ...env }, encoding: "utf8" }
    );
  };

  it("writes nothing unless ACTIVELEDGER_PROFILE is set", () => {
    const r = run({});
    expect(r.status).to.equal(0);
    expect(r.stdout).to.equal("");
  });

  it("writes one absolute-timestamp line per mark when enabled", () => {
    const r = run({ ACTIVELEDGER_PROFILE: "1" });
    expect(r.status).to.equal(0);
    const out = r.stdout.trim().split("\n");
    expect(out).to.have.length(1);
    expect(out[0]).to.match(/^\[PROF\] umid-1 stage\.a \d+\.\d{3}$/);
    const at = Number(out[0].split(" ")[3]);
    expect(Math.abs(at - Date.now())).to.be.lessThan(60000);
  });

  it("is disabled in the test process by default", () => {
    expect(ActiveTiming.enabled).to.equal(!!process.env.ACTIVELEDGER_PROFILE);
  });
});
