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
  let vm: VirtualMachine;
  let n = 0;
  const lines: string[] = [];
  const saved = { sink: ActiveLogger.sink, debug: ActiveLogger.enableDebug, timeout: (ActiveOptions as any).config?.contractCheckTimeout };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-contract-codes-"));
    location = path.join(dir, "thrower.js");
    fs.writeFileSync(location, source);
    installSandbox();
    ActiveOptions.set("contractCheckTimeout", 5000);
    ActiveLogger.sink = (l) => lines.push(l);
    ActiveLogger.enableDebug = true;
    JsonLog.configure({ format: "json" });
  });

  after(() => {
    JsonLog.reset();
    ActiveLogger.sink = saved.sink;
    ActiveLogger.enableDebug = saved.debug;
    if (saved.timeout === undefined) delete (ActiveOptions as any).config.contractCheckTimeout;
    else ActiveOptions.set("contractCheckTimeout", saved.timeout);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vm = new VirtualMachine("localhost:5259", {} as any, {} as any);
    VirtualMachine.registerIsolateBackend(null);
  });

  const start = async (mode: string) => {
    const umid = `umid-log-${n++}`;
    await vm.initialise(
      { contractLocation: location, umid, date: new Date(), remoteAddress: "10.0.0.9", transaction: { $namespace: "ns", $contract: "c", $entry: mode, $i: {}, $o: {} } as any, signatures: {} as any, inputs: [] as any, outputs: [] as any, readonly: {} as any, key: 1 } as any,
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

  it("still gives an engine error its code", () => {
    lines.length = 0;
    ActiveLogger.error({ code: 1610, umid: "u" }, "Failed to rebroadcast");
    expect(JSON.parse(lines[0]).code).to.equal("1610");
  });
});
