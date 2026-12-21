import { ActiveLogger, ActiveTiming, ContractLogger, ENGINE_CODES } from "../packages/logger/src/index";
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

describe("ActiveLogger.configure (log.format, log.file)", () => {
  const textLog = (ActiveLogger as any).log;
  const savedSink = ActiveLogger.sink;
  const savedNow = Date.now;
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "logger-json-"));
  });
  afterEach(() => {
    (ActiveLogger as any).log = textLog;
    ActiveLogger.jsonMode = false;
    ActiveLogger.sink = savedSink;
    ActiveLogger.isVMRuntime = false;
    Date.now = savedNow;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("with the option off keeps the same handler and the same bytes", () => {
    for (const off of [undefined, null, {}, { format: "text" }]) {
      ActiveLogger.configure(off as any);
      expect((ActiveLogger as any).log).to.equal(textLog);
    }
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    Date.now = () => 1766300000000;
    ActiveLogger.info("hello");
    ActiveLogger.error({ code: 1610 }, "with object");
    const pid = process.pid.toString().padStart(5, "0");
    const head = (level: string, colour: number) => `\x1b[90m[1766300000000]\x1b[0m \x1b[${colour}m${level}\x1b[0m \x1b[90m(Activeledger/${pid})\x1b[0m `;
    expect(lines[0]).to.equal(`${head("INFO ", 92)}\x1b[36mhello\x1b[0m`);
    expect(lines[1]).to.equal(`${head("ERROR", 91)}\x1b[36mwith object\x1b[0m\r\n-------------\x1b[32m[ OBJECT ]\x1b[0m-------------{\n  "code": 1610\n}\r\n-------------\x1b[31m[ OBJECT ]\x1b[0m-------------`);
  });

  it("refuses values it does not know", () => {
    expect(() => ActiveLogger.configure("json" as any)).to.throw(/must be an object/);
    expect(() => ActiveLogger.configure({ format: "xml" })).to.throw(/"text" or "json"/);
    expect(() => ActiveLogger.configure({ format: "text", file: path.join(dir, "x") })).to.throw(/only with log.format "json"/);
    expect(() => ActiveLogger.configure({ format: "json", file: "" })).to.throw(/file path/);
    expect((ActiveLogger as any).log).to.equal(textLog);
  });

  it("writes one JSON object per line, through the sink while one is set", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    ActiveLogger.configure({ format: "json" });
    ActiveLogger.info("plain");
    ActiveLogger.error({ code: 1610, umid: "u1" }, "Failed to rebroadcast");
    ActiveLogger.error({ umid: "u2", error: { code: 950 } }, "Failed transaction record not written");
    const sys = Object.assign(new Error("listen EADDRINUSE: address already in use"), { code: "EADDRINUSE" });
    ActiveLogger.error(sys, "P2P socket error");
    ActiveLogger.warn({}, "empty");
    ActiveLogger.setVMRuntime(true);
    ActiveLogger.info("from a contract");
    const j = lines.map((l) => JSON.parse(l));
    expect(lines.every((l) => !l.includes("\n"))).to.equal(true);
    expect(j[0]).to.deep.equal({ ts: j[0].ts, level: "INFO", pid: process.pid, msg: "plain" });
    expect(new Date(j[0].ts).toISOString()).to.equal(j[0].ts);
    expect(j[1]).to.include({ level: "ERROR", code: "1610", msg: "Failed to rebroadcast" });
    expect(j[1].data).to.deep.equal({ code: 1610, umid: "u1" });
    expect(j[2].code).to.equal("950");
    expect(j[3]).to.include({ code: "EADDRINUSE", msg: "P2P socket error" });
    expect(j[3].data).to.include({ name: "Error", message: "listen EADDRINUSE: address already in use", code: "EADDRINUSE" });
    expect(j[4]).to.not.have.property("data");
    expect(j[4]).to.not.have.property("code");
    expect(j[5].vm).to.equal(true);
  });

  it("marks a contract's lines vm and gives them no top-level code; text lines from contracts are unchanged", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    Date.now = () => 1766300000000;
    // Text mode: the contract logger's line is the engine logger's, byte for byte
    ActiveLogger.error({ code: 1610 }, "same");
    ContractLogger.error({ code: 1610 }, "same");
    new ContractLogger().info("inst");
    ActiveLogger.info("inst");
    expect(lines[1]).to.equal(lines[0]);
    expect(lines[2]).to.equal(lines[3]);
    lines.length = 0;
    ActiveLogger.configure({ format: "json" });
    ContractLogger.error({ code: "1610", umid: "u" }, "from a contract");
    ContractLogger.warn({ error: { code: "EADDRINUSE" } }, "nested");
    const e = ContractLogger.fatal("fatal from a contract");
    ActiveLogger.error({ code: "1610" }, "from the engine");
    const j = lines.map((l) => JSON.parse(l));
    expect(j[0]).to.include({ vm: true, msg: "from a contract" });
    expect(j[0]).to.not.have.property("code");
    expect(j[0].data).to.deep.equal({ code: "1610", umid: "u" });
    expect(j[1]).to.not.have.property("code");
    expect(j[2]).to.include({ vm: true, level: "FATAL" });
    expect(e.message).to.equal("fatal from a contract");
    // The flag is back as it was for engine lines
    expect(ActiveLogger.isVMRuntime).to.equal(false);
    expect(j[3]).to.include({ code: "1610" });
    expect(j[3]).to.not.have.property("vm");
    // The contract logger offers no way to the format, the sink or the handler
    for (const k of ["configure", "sink", "log", "jsonLine", "setVMRuntime"]) expect((ContractLogger as any)[k], k).to.equal(undefined);
  });

  it("cannot be made to write a second line: newlines and quotes in a contract's message stay inside its one line", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    ActiveLogger.configure({ format: "json" });
    const forged = JSON.stringify({ ts: "2026-12-21T00:00:00.000Z", level: "ERROR", pid: 1, msg: "forged", code: "1610" });
    ContractLogger.error({ code: "x", "\n": "\r\n" + forged }, `"}\n${forged}\r\n${forged}\u2028`);
    ContractLogger.info(`\n${forged}`);
    expect(lines).to.have.length(2);
    for (const l of lines) {
      expect(l).to.not.match(/[\n\r]/);
      const j = JSON.parse(l);
      expect(j.vm).to.equal(true);
      expect(j).to.not.have.property("code");
    }
    // Line breaks in a contract's text become spaces; quotes stay, escaped by JSON
    expect(JSON.parse(lines[0]).msg).to.equal(`"} ${forged}  ${forged} `);
  });

  it("takes a top-level code only from the engine's own code list or a system error name, and never from a value contract code threw", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    ActiveLogger.configure({ format: "json" });
    ActiveLogger.error({ code: "1234" }, "not an engine code");
    ActiveLogger.error({ code: "E_ANYTHING" }, "not a system error name");
    ActiveLogger.error({ code: 1610 }, "engine code");
    ActiveLogger.error({ code: "ECONNREFUSED" }, "system error");
    const thrown = ActiveLogger.fromContract({ code: "1610" });
    const err = ActiveLogger.fromContract(Object.assign(new Error("x"), { code: "EADDRINUSE" }));
    ActiveLogger.error(thrown, "contract rejection");
    ActiveLogger.error(err, "contract exception");
    ActiveLogger.error({ umid: "u", error: thrown }, "carried as .error");
    expect(ActiveLogger.fromContract("plain")).to.equal("plain");
    const j = lines.map((l) => JSON.parse(l));
    expect(j.map((x) => x.code)).to.deep.equal([undefined, undefined, "1610", "ECONNREFUSED", undefined, undefined, undefined]);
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

  it("keeps a contract's message and object on one line in text mode and in JSON mode", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    const forged = '{"ts":"2026-12-21T00:00:00.000Z","level":"ERROR","pid":1,"msg":"forged","code":"E1"}';
    const bad: any = { a: 1 };
    bad.self = bad;
    bad.toString = () => `x\n${forged}\u2029${forged}`;
    const run = () => {
      ContractLogger.error(`before\n${forged}\r\n${forged}\u2028after`);
      ContractLogger.warn({ note: `\n${forged}` }, `m\n${forged}`);
      ContractLogger.info(bad, `\r${forged}`);
      ContractLogger.info(bad);
      ContractLogger.error(Object.assign(new Error(`e\n${forged}`), { code: "1610" }));
    };
    run();
    // Text mode: no line starts with "{" and no raw line break comes from contract text
    const text = lines.splice(0).join("\n");
    for (const l of text.split(/\r?\n/)) expect(l.startsWith("{"), l).to.equal(false);
    expect(text).to.not.match(/[\u2028\u2029]/);
    ActiveLogger.configure({ format: "json" });
    run();
    expect(lines).to.have.length(5);
    for (const l of lines) {
      expect(l).to.not.match(/[\n\r\u2028\u2029]/);
      const j = JSON.parse(l);
      expect(j.vm).to.equal(true);
      expect(j).to.not.have.property("code");
    }
    expect(JSON.parse(lines[0]).msg).to.equal(`before ${forged}  ${forged} after`);
  });

  it("keeps a circular object as its text form", () => {
    const lines: string[] = [];
    ActiveLogger.sink = (l) => lines.push(l);
    ActiveLogger.configure({ format: "json" });
    const c: any = { code: "1610" };
    c.self = c;
    c.toString = () => "CIRCULAR";
    ActiveLogger.warn(c, "circular");
    expect(JSON.parse(lines[0])).to.include({ code: "1610", data: "CIRCULAR" });
  });

  it("writes to stdout without a sink", () => {
    ActiveLogger.sink = undefined;
    ActiveLogger.configure({ format: "json" });
    const saved = process.stdout.write;
    const out: string[] = [];
    (process.stdout as any).write = (s: string) => out.push(s);
    try {
      ActiveLogger.warn("to stdout");
    } finally {
      (process.stdout as any).write = saved;
    }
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
      ActiveLogger.configure({ format: "json", file });
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(file).mode & 0o777).to.equal(0o640);
    ActiveLogger.info("one");
    ActiveLogger.info("two");
    // A second process (a worker) opens the same file and appends after
    (ActiveLogger as any).log = textLog;
    ActiveLogger.configure({ format: "json", file });
    ActiveLogger.info("three");
    expect(lines).to.have.length(0);
    expect(fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).msg)).to.deep.equal(["one", "two", "three"]);
  });

  it("leaves the mode of a file that is already there", () => {
    const file = path.join(dir, "node.jsonl");
    fs.writeFileSync(file, "", { mode: 0o600 });
    ActiveLogger.configure({ format: "json", file });
    expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
  });

  it("never follows a symlink and refuses what is not a regular file", () => {
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, path.join(dir, "link"));
    expect(() => ActiveLogger.configure({ format: "json", file: path.join(dir, "link") })).to.throw(/symlink/);
    fs.symlinkSync(path.join(dir, "missing"), path.join(dir, "dangling"));
    expect(() => ActiveLogger.configure({ format: "json", file: path.join(dir, "dangling") })).to.throw(/symlink/);
    expect(fs.existsSync(path.join(dir, "missing"))).to.equal(false);
    expect(() => ActiveLogger.configure({ format: "json", file: dir })).to.throw(/log.file/);
    expect(() => ActiveLogger.configure({ format: "json", file: path.join(dir, "no", "such") })).to.throw(/log.file/);
    expect((ActiveLogger as any).log).to.equal(textLog);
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
