import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { runSandboxed } from "../packages/protocol/src/protocol/sandbox";

const NAME = "node:ffi";
const nodeModule = require("module");
const vm = require("vm");

// Contracts use native libraries when their namespace lists the module
describe("Native libraries for contracts (Activeprotocol)", () => {
  // Node 26 has the module, Node 24 does not
  const has: boolean = nodeModule.isBuiltin(NAME);
  const refused = `StorageAccessError: ${NAME} is not available to contracts`;
  const load = () => (process as any).getBuiltinModule(NAME);
  const importing = vm.runInThisContext("(name) => import(name)", { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  let before_: any[], n = 0;
  before(() => {
    before_ = ["build", "security"].map((name) => ActiveOptions.get<any>(name, undefined));
  });
  after(() => ["build", "security"].forEach((name, i) => ActiveOptions.set(name, before_[i])));

  const run = async (namespace: any, code: () => any, { build = 51360, egress = {} }: any = {}): Promise<string> => {
    ActiveOptions.set("build", build);
    ActiveOptions.set("security", { namespace: { myorg: namespace }, contractEgress: egress });
    const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
    const umid = `native-${++n}`;
    machine.contractReferences = { [umid]: { tx: { $namespace: "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
    try {
      return String(await machine.sandboxed(umid, async () => await code()));
    } catch (e: any) {
      return `${e.name}: ${e.message}`;
    }
  };
  const open = (native: any) => {
    native.dlopen(null);
    return "opened";
  };
  const ways: { [name: string]: () => any } = {
    "process.getBuiltinModule": () => open(load()),
    require: () => open(require(NAME)),
    "a require made for a file": () => open(nodeModule.createRequire(__filename)(NAME)),
    "Module._load": () => open(nodeModule._load(NAME)),
    "import, its default": async () => open((await importing(NAME)).default),
    "import, its names": async () => open(await importing(NAME)),
    "the class": () => new (load().DynamicLibrary)(null),
    "the class, by its instances": () => new (load().DynamicLibrary.prototype.constructor)(null),
    "the class, extended": () => new (class extends load().DynamicLibrary {})(null as never),
    "a timer": () => new Promise((done, fail) => setTimeout(() => { try { done(open(load())); } catch (e) { fail(e); } }, 1)),
  };

  it("are not there for a namespace that does not list the module, however it is loaded", async () => {
    if (!has) return expect(await run({}, () => require(NAME))).to.contain("No such built-in module");
    for (const namespace of [undefined, {}, { std: ["node:crypto"] }, { std: NAME }, { external: [`${NAME}x`] }])
      for (const way of Object.keys(ways)) expect(await run(namespace, ways[way]), way).to.equal(refused);
  });

  it("are not there at any build, or with the storage guard off", async () => {
    if (!has) return;
    for (const build of [0, 50600, 51360]) expect(await run({}, ways.require, { build }), String(build)).to.equal(refused);
    expect(await run({}, ways.require, { egress: { storage: "allow" } })).to.equal(refused);
  });

  it("every function of the module is held to it", async () => {
    if (!has) return;
    const names = Object.keys(load()).filter((name) => typeof load()[name] === "function");
    expect(names).to.include.members(["dlopen", "dlsym", "DynamicLibrary", "getInt8", "toBuffer"]);
    const named = await importing(NAME);
    for (const name of names) {
      expect(await run({}, () => load()[name]()), name).to.equal(refused);
      expect(named[name], name).to.equal(load()[name]);
    }
  });

  it("are there for a namespace that lists it, in either list", async () => {
    if (!has) return;
    for (const list of ["std", "external"])
      for (const way of ["process.getBuiltinModule", "require", "import, its names", "a timer"])
        expect(await run({ [list]: [NAME] }, ways[way]), `${list}, ${way}`).to.equal("opened");
    expect(await run({ std: [NAME] }, () => ways["the class"]() instanceof load().DynamicLibrary)).to.equal("true");
    // One namespace's list says nothing for the next call
    expect(await run({}, ways.require)).to.equal(refused);
  });

  it("are not there where no contract is known to be running", async () => {
    if (!has) return;
    await run({}, () => undefined);
    expect(() => open(load())).to.throw(`${NAME} is not available to contracts`);
  });

  it("a replaced method of AsyncLocalStorage changes nothing", async () => {
    if (!has) return;
    const { AsyncLocalStorage } = require("async_hooks");
    const kept = Object.getOwnPropertyDescriptors(AsyncLocalStorage.prototype);
    await run({}, () => undefined);
    try {
      AsyncLocalStorage.prototype.getStore = () => true;
      AsyncLocalStorage.prototype.run = (_: unknown, fn: () => unknown) => fn();
      expect(() => open(load())).to.throw();
    } finally {
      Object.defineProperties(AsyncLocalStorage.prototype, kept);
    }
  });

  it("are not there on a hybrid", () => {
    if (!has) return;
    const blocked: string[] = [];
    expect(() => runSandboxed({ onBlocked: (what) => blocked.push(what) }, ways.require)).to.throw(`${NAME} is only available on a supernode`);
    expect(blocked).to.deep.equal([NAME]);
  });
});
