import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { bindToContext, runSandboxed, securityLoaded } from "../packages/protocol/src/protocol/sandbox";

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
    const security = { namespace: { myorg: namespace }, contractEgress: egress };
    ActiveOptions.set("security", security);
    securityLoaded(security);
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

  describe("a method or setting that an earlier call replaced changes nothing", () => {
    const { AsyncLocalStorage } = require("async_hooks");
    const real = { get: WeakMap.prototype.get, set: WeakMap.prototype.set, getStore: AsyncLocalStorage.prototype.getStore };
    const other = ["node:crypto"];
    const permissive = { namespace: { myorg: { std: [NAME] } } };
    // What is replaced, with what, and what the namespace lists if not another module
    const given: { [name: string]: [any, string, any, any?] } = {
      "Array.prototype.includes": [Array.prototype, "includes", () => true],
      "Array.prototype.some": [Array.prototype, "some", () => true],
      "Array.isArray": [Array, "isArray", (value: unknown) => value !== undefined, NAME],
      "String.prototype.toLowerCase": [String.prototype, "toLowerCase", () => "listing"],
      String: [globalThis, "String", () => "listing"],
      // A transaction's first look finds true, or what is kept for it is true
      "WeakMap.prototype.get": [WeakMap.prototype, "get", function (this: any, key: any) { return real.get.call(this, key) ?? (key?.$namespace ? true : undefined); }],
      "WeakMap.prototype.set": [WeakMap.prototype, "set", function (this: any, key: any, value: any) { return real.set.call(this, key, value === false ? true : value); }],
      "ActiveOptions.get": [ActiveOptions, "get", (name: string, other: any) => (name === "security" ? permissive : other)],
      // What has no list of its own does not get one from here
      "Object.prototype.std": [Object.prototype, "std", [NAME]],
      "AsyncLocalStorage.prototype.getStore": [AsyncLocalStorage.prototype, "getStore", function (this: any) { return real.getStore.call(this) || true; }],
    };
    const attempt = async (): Promise<string> => {
      const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
      machine.contractReferences = { later: { tx: { $namespace: "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
      try {
        // Twice for the transaction: what the first call worked out is kept for the second
        machine.sandboxed("later", () => undefined);
        return machine.sandboxed("later", () => ways.require());
      } catch (e: any) {
        return `${e.name}: ${e.message}`;
      }
    };
    for (const name of Object.keys(given))
      it(name, async () => {
        if (!has) return;
        const [target, key, value, std = other] = given[name];
        const was = Object.getOwnPropertyDescriptor(target, key);
        let result: string;
        try {
          await run({}, () => void Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false }));
          const security = { namespace: { myorg: key === "std" ? {} : { std }, listing: { std: [NAME] } } };
          ActiveOptions.set("security", security);
          securityLoaded(security);
          result = await attempt();
        } finally {
          if (was) Object.defineProperty(target, key, was);
          else delete target[key];
        }
        expect(result).to.equal(refused);
      });

    it("the functions of the module, which stay as they are", async () => {
      if (!has) return;
      const dlopen = load().dlopen;
      expect(await run({}, () => Reflect.set(load(), "dlopen", () => undefined))).to.equal("false");
      expect(await run({}, () => Reflect.defineProperty(load(), "dlopen", { value: () => undefined }))).to.equal("false");
      expect(await run({}, () => Reflect.deleteProperty(load(), "dlopen"))).to.equal("false");
      nodeModule.syncBuiltinESMExports();
      expect((await importing(NAME)).dlopen).to.equal(load().dlopen).and.to.equal(dlopen);
    });
  });

  describe("a config that an earlier call changed changes nothing", () => {
    const listing = () => ({ namespace: { myorg: { std: [NAME], external: [NAME] } } });
    const changes: { [name: string]: () => unknown } = {
      "ActiveOptions.set": () => ActiveOptions.set("security", listing()),
      "the object ActiveOptions.get gives": () => ((ActiveOptions.get<any>("security") as any).namespace = listing().namespace),
      "the object ActiveOptions.fetch gives": () => ((ActiveOptions.fetch(false) as any).security = listing()),
      "the list itself": () => (ActiveOptions.get<any>("security") as any).namespace.myorg.std.push(NAME),
      // As the node says it has reloaded, which it does outside a contract
      "securityLoaded": () => securityLoaded(listing()),
    };
    for (const name of Object.keys(changes))
      it(name, async () => {
        if (!has) return;
        const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
        machine.contractReferences = { later: { tx: { $namespace: "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
        expect(await run({ std: ["node:crypto"] }, () => void changes[name]())).to.equal("undefined");
        expect(() => machine.sandboxed("later", ways.require)).to.throw(`${NAME} is not available to contracts`);
      });

    it("until the node reloads its config", async () => {
      if (!has) return;
      const call = () => {
        const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
        machine.contractReferences = { later: { tx: { $namespace: "MyOrg", $contract: "rates@1.0.0" }, inputs: {} } };
        return machine.sandboxed("later", ways.require);
      };
      await run({}, () => undefined);
      expect(call).to.throw(`${NAME} is not available to contracts`);
      securityLoaded(listing());
      expect(call()).to.equal("opened");
      securityLoaded({});
      expect(call).to.throw(`${NAME} is not available to contracts`);
    });
  });

  it("a listener has what the namespace that bound it lists, whoever calls it", async () => {
    if (!has) return;
    let listing: any, other: any;
    await run({ std: [NAME] }, () => void (listing = bindToContext(() => ways.require())));
    await run({}, () => void (other = bindToContext(() => ways.require())));
    const message = `${NAME} is not available to contracts`;
    expect(listing()).to.equal("opened");
    expect(() => other()).to.throw(message);
    expect(await run({ std: [NAME] }, () => other())).to.equal(refused);
    expect(await run({}, () => listing())).to.equal("opened");
    // and nothing of it is left after the call
    expect(() => ways.require()).to.throw(message);
  });

  it("are not there on a hybrid", () => {
    if (!has) return;
    const blocked: string[] = [];
    expect(() => runSandboxed({ onBlocked: (what) => blocked.push(what) }, ways.require)).to.throw(`${NAME} is only available on a supernode`);
    expect(blocked).to.deep.equal([NAME]);
  });
});
