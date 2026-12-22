import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { installSandbox } from "../packages/protocol/src/protocol/sandbox";
// The same logger module the VM uses (the built package)
import { ActiveLogger, JsonLog } from "@activeledger/activelogger";
// What contract code imports
import { ActiveLogger as ContractsLogger } from "@activeledger/activecontracts";
import { ActiveOptions } from "@activeledger/activeoptions";
import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// With log.format "json", what contract code throws or rejects with never gives a JSON log line its top-level code,
// whether the VM logs it or engine code logs the rejected value later (as "Post-processing failed" and
// "Verify Failure" do), and what contract code logs, now or from a timer it set, is marked vm with no code
describe("JSON log lines and errors from contract code", () => {
  const source = `
const { ActiveLogger } = require(${JSON.stringify(require.resolve("@activeledger/activecontracts"))});
class Thrower {
  constructor(date, remote, umid, tx) { this.mode = tx.$entry || ""; }
  boom() {
    if (this.mode === "object") throw { code: "1610", message: "an engine code from a contract" };
    if (this.mode === "error") throw Object.assign(new Error("a system code from a contract"), { code: "EADDRINUSE" });
    if (this.mode === "tostring") throw { code: 1610, toString() { return 'x\\n{"ts":"2026-12-21T00:00:00.000Z","level":"ERROR","pid":1,"msg":"m","code":"1610"}'; } };
    if (this.mode === "async") return Promise.reject({ code: "ECONNREFUSED" });
    if (this.mode === "stack") return new Error("where").stack;
    if (this.mode === "late") {
      // Logs after the phase has returned, from what it started, and from a value it returns
      setTimeout(() => ActiveLogger.error({ code: "1610" }, "late: timer"), 5);
      setImmediate(() => ActiveLogger.error({ code: "1610" }, "late: immediate"));
      Promise.resolve().then(() => undefined).then(() => ActiveLogger.error({ code: 1610 }, "late: promise chain"));
      return {
        get g() { ActiveLogger.error({ code: "1610" }, "late: getter"); return 1; },
        toJSON() { ActiveLogger.error({ code: "1610" }, "late: toJSON"); return { t: 1 }; },
      };
    }
    if (this.mode === "log") {
      ActiveLogger.error({ code: "1610" }, "a contract logs an engine code");
      new ActiveLogger().warn({ error: { code: "EADDRINUSE" } }, "and a system one");
      return new Promise((resolve, reject) => setTimeout(() => {
        ActiveLogger.error({ code: 1610 }, "from a timer the contract set");
        reject({ code: "1610" });
      }, 1));
    }
  }
  verify() { return this.boom(); }
  async vote() { return this.boom(); }
  commit() { return this.boom(); }
  postProcess() { return this.boom(); }
  read() { return this.boom(); }
  reconcile() { return this.boom(); }
  getActivityStreams() { return {}; }
  getThisInterNodeComms() { return {}; }
  getClearInterNodeComms() { return true; }
  getReturnToRemote() { return {}; }
}
exports.default = Thrower;
`;
  let dir: string;
  let location: string;
  let defaultLocation: string;
  let defaultDir: string;
  let vm: VirtualMachine;
  let n = 0;
  const lines: string[] = [];
  const saved = { sink: ActiveLogger.sink, debug: ActiveLogger.enableDebug, timeout: (ActiveOptions as any).config?.contractCheckTimeout };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-contract-codes-"));
    location = path.join(dir, "thrower.js");
    fs.writeFileSync(location, source);
    // The node's own (default namespace) contracts live elsewhere and are trusted
    defaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "log-contract-codes-default-"));
    defaultLocation = path.join(defaultDir, "thrower.js");
    fs.writeFileSync(defaultLocation, source);
    installSandbox();
    ActiveOptions.set("contractCheckTimeout", 5000);
    ActiveLogger.enableDebug = true;
    JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
  });

  after(() => {
    JsonLog.reset();
    ActiveLogger.sink = saved.sink;
    ActiveLogger.enableDebug = saved.debug;
    if (saved.timeout === undefined) delete (ActiveOptions as any).config.contractCheckTimeout;
    else ActiveOptions.set("contractCheckTimeout", saved.timeout);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(defaultDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vm = new VirtualMachine("localhost:5259", {} as any, {} as any);
    VirtualMachine.registerIsolateBackend(null);
  });

  const start = async (mode: string, namespace = "ns") => {
    const umid = `umid-log-${n++}`;
    await vm.initialise(
      { contractLocation: namespace === "default" ? defaultLocation : location, umid, date: new Date(), remoteAddress: "10.0.0.9", transaction: { $namespace: namespace, $contract: "c", $entry: mode, $i: {}, $o: {} } as any, signatures: {} as any, inputs: [] as any, outputs: [] as any, readonly: {} as any, key: 1 } as any,
      "thrower"
    );
    return umid;
  };

  it("gives contract code the engine's own ActiveLogger", () => {
    expect(ContractsLogger).to.equal(ActiveLogger);
  });

  for (const mode of ["object", "error", "tostring", "async", "log"]) {
    it(`a contract that ${mode === "log" ? "logs codes and rejects" : `throws ${mode === "async" ? "by a rejected promise" : `a ${mode}`}`} raises no code in any phase`, async () => {
      lines.length = 0;
      const phases: [string, (u: string) => Promise<any>][] = [
        ["verify", (u) => vm.verify(false, u)],
        ["vote", (u) => vm.vote({} as any, u)],
        ["commit", (u) => vm.commit({}, false, u)],
        ["postProcess", (u) => vm.postProcess(false, "me", u)],
        ["read", (u) => vm.read(u, "read")],
        ["reconcile", (u) => vm.reconcile({}, u)],
      ];
      for (const [phase, run] of phases) {
        const umid = await start(mode);
        let rejected: any = "(resolved)";
        await run(umid).then(
          () => undefined,
          (e) => (rejected = e)
        );
        expect(rejected, phase).to.not.equal("(resolved)");
        // As engine code logs a rejected value after the VM gives it back
        ActiveLogger.error(rejected, `${phase} failed`);
        ActiveLogger.error({ umid, error: rejected }, `${phase} failed (carried)`);
      }
      expect(lines.length).to.be.greaterThan(12);
      for (const l of lines) {
        expect(l).to.not.match(/[\n\r]/);
        expect(JSON.parse(l), l).to.not.have.property("code");
        // Each line is the contract's, or about what came out of it
        expect(JSON.parse(l), l).to.include({ vm: true });
      }
      if (mode === "log") expect(lines.filter((l) => JSON.parse(l).msg === "from a timer the contract set")).to.have.length(6);
    });
  }

  it("marks what a contract logs after its phase returns: timers, promise chains, a returned value's getter and toJSON", async () => {
    lines.length = 0;
    const phases: [string, (u: string) => Promise<any>][] = [
      ["verify", (u) => vm.verify(false, u)],
      ["vote", (u) => vm.vote({} as any, u)],
      ["commit", (u) => vm.commit({}, false, u)],
      ["read", (u) => vm.read(u, "read")],
    ];
    for (const [phase, run] of phases) {
      const umid = await start("late");
      const result = await run(umid);
      // As the host serialises or reads what came back, outside contract code
      JSON.stringify(result);
      void (result as any)?.g;
      expect(phase).to.be.a("string");
    }
    await new Promise((r) => setTimeout(r, 30));
    const late = lines.map((l) => JSON.parse(l)).filter((j) => String(j.msg).startsWith("late: "));
    for (const kind of ["timer", "immediate", "promise chain"]) expect(late.filter((j) => j.msg === `late: ${kind}`), kind).to.have.length(4);
    expect(late.length).to.be.greaterThan(12);
    for (const j of late) {
      expect(j, j.msg).to.include({ vm: true });
      expect(j, j.msg).to.not.have.property("code");
    }
  });

  it("with JSON lines off, a contract's stack has the frames it always had; on, only the context's", async () => {
    const frames = async () => {
      const umid = await start("stack");
      const stack: string = await vm.read(umid, "read");
      return stack.split("\n").slice(1).map((l) => l.trim().split(" ")[1]);
    };
    JsonLog.reset();
    let off: string[];
    try {
      off = await frames();
    } finally {
      JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
    }
    const on = await frames();
    // The contract's method, then the VM's sandbox, as before JSON log lines
    expect(off[0]).to.equal("Thrower.boom");
    expect(off).to.include("VirtualMachine.sandboxed");
    for (const name of ["VirtualMachine.runContract", "Object.asContract", "asContract"]) expect(off).to.not.include(name);
    expect(on).to.include("VirtualMachine.sandboxed");
  });

  it("keeps the codes of what the node's own default namespace contracts log", async () => {
    lines.length = 0;
    const umid = await start("log", "default");
    await vm.verify(false, umid).then(
      () => undefined,
      () => undefined
    );
    await new Promise((r) => setTimeout(r, 20));
    const own = lines.map((l) => JSON.parse(l)).filter((j) => j.msg === "a contract logs an engine code");
    expect(own).to.have.length(1);
    expect(own[0]).to.include({ code: "1610" });
    expect(own[0]).to.not.have.property("vm");
  });

  it("still gives an engine error its code", () => {
    lines.length = 0;
    ActiveLogger.error({ code: 1610, umid: "u" }, "Failed to rebroadcast");
    expect(JSON.parse(lines[0]).code).to.equal("1610");
  });
});
