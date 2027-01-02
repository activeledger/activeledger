import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../../packages/protocol/src/protocol/vm";
import { bindToContext, runSandboxed } from "../../packages/protocol/src/protocol/sandbox";

const NAME = "node:ffi";
const nodeModule = require("module");
const vm = require("vm");

// Contracts use native libraries when their namespace lists the module. The lists are read once in a
// process, so contract-native-module.test.ts runs this file in one of its own
describe("Native libraries for contracts (Activeprotocol)", () => {
  // Node 26 has the module, Node 24 does not
  const has: boolean = nodeModule.isBuiltin(NAME);
  const refused = `StorageAccessError: ${NAME} is not available to contracts`;
  const load = () => (process as any).getBuiltinModule(NAME);
  const importing = vm.runInThisContext("(name) => import(name)", { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  const namespaces: any = {
    empty: {}, unset: undefined, crypto: { std: ["node:crypto"] }, text: { std: NAME }, near: { external: [`${NAME}x`] },
    std: { std: ["node:crypto", NAME] }, external: { external: [NAME] },
  };
  let n = 0;
  const settings = (egress: any = {}) => ({ namespace: { ...namespaces }, contractEgress: egress });
  before(() => ActiveOptions.set("security", settings()));

  const run = async (namespace: string, code: () => any, { build = 51360, egress = {} }: any = {}): Promise<string> => {
    ActiveOptions.set("build", build);
    ActiveOptions.set("security", settings(egress));
    const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
    const umid = `native-${++n}`;
    machine.contractReferences = { [umid]: { tx: { $namespace: namespace, $contract: "rates@1.0.0" }, inputs: {} } };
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
    if (!has) return expect(await run("empty", () => require(NAME))).to.contain("No such built-in module");
    for (const namespace of ["none", "empty", "unset", "crypto", "text", "near"])
      for (const way of Object.keys(ways)) expect(await run(namespace, ways[way]), way).to.equal(refused);
  });

  it("are not there at any build, or with the storage guard off", async () => {
    if (!has) return;
    for (const build of [0, 50600, 51360]) expect(await run("empty", ways.require, { build }), String(build)).to.equal(refused);
    expect(await run("empty", ways.require, { egress: { storage: "allow" } })).to.equal(refused);
  });

  it("every function of the module is held to it", async () => {
    if (!has) return;
    const names = Object.keys(load()).filter((name) => typeof load()[name] === "function");
    expect(names).to.include.members(["dlopen", "dlsym", "DynamicLibrary", "getInt8", "toBuffer"]);
    const named = await importing(NAME);
    for (const name of names) {
      expect(await run("empty", () => load()[name]()), name).to.equal(refused);
      expect(named[name], name).to.equal(load()[name]);
    }
  });

  it("are there for a namespace that lists it, in either list", async () => {
    if (!has) return;
    for (const list of ["std", "external"])
      for (const way of ["process.getBuiltinModule", "require", "import, its names", "a timer"])
        expect(await run(list, ways[way]), `${list}, ${way}`).to.equal("opened");
    expect(await run("std", () => ways["the class"]() instanceof load().DynamicLibrary)).to.equal("true");
    // One namespace's list says nothing for the next call
    expect(await run("empty", ways.require)).to.equal(refused);
  });

  it("are not there where no contract is known to be running", async () => {
    if (!has) return;
    await run("empty", () => undefined);
    expect(() => open(load())).to.throw(`${NAME} is not available to contracts`);
  });

  describe("a method or setting that an earlier call replaced changes nothing", () => {
    const { AsyncLocalStorage } = require("async_hooks");
    const real = { get: WeakMap.prototype.get, set: WeakMap.prototype.set, getStore: AsyncLocalStorage.prototype.getStore };
    const permissive = { namespace: { crypto: { std: [NAME] }, text: { std: [NAME] } } };
    // What is replaced, with what, and the namespace if not the one that lists another module
    const given: { [name: string]: [any, string, any, any?] } = {
      "Array.prototype.includes": [Array.prototype, "includes", () => true],
      "Array.prototype.some": [Array.prototype, "some", () => true],
      "Array.isArray": [Array, "isArray", (value: unknown) => value !== undefined, "text"],
      "String.prototype.toLowerCase": [String.prototype, "toLowerCase", () => "std"],
      String: [globalThis, "String", () => "std"],
      // A transaction's first look finds true, or what is kept for it is true
      "WeakMap.prototype.get": [WeakMap.prototype, "get", function (this: any, key: any) { return real.get.call(this, key) ?? (key?.$namespace ? true : undefined); }],
      "WeakMap.prototype.set": [WeakMap.prototype, "set", function (this: any, key: any, value: any) { return real.set.call(this, key, value === false ? true : value); }],
      "ActiveOptions.get": [ActiveOptions, "get", (name: string, other: any) => (name === "security" ? permissive : other)],
      // What has no list of its own does not get one from here
      "Object.prototype.std": [Object.prototype, "std", [NAME]],
      "AsyncLocalStorage.prototype.getStore": [AsyncLocalStorage.prototype, "getStore", function (this: any) { return real.getStore.call(this) || true; }],
    };
    const attempt = (namespace: string): string => {
      const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
      machine.contractReferences = { later: { tx: { $namespace: namespace, $contract: "rates@1.0.0" }, inputs: {} } };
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
        const [target, key, value, namespace = "crypto"] = given[name];
        const was = Object.getOwnPropertyDescriptor(target, key);
        let result: string;
        try {
          await run("empty", () => void Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false }));
          result = attempt(namespace);
        } finally {
          if (was) Object.defineProperty(target, key, was);
          else delete target[key];
        }
        expect(result).to.equal(refused);
      });

    it("the functions of the module, which stay as they are", async () => {
      if (!has) return;
      const dlopen = load().dlopen;
      expect(await run("empty", () => Reflect.set(load(), "dlopen", () => undefined))).to.equal("false");
      expect(await run("empty", () => Reflect.defineProperty(load(), "dlopen", { value: () => undefined }))).to.equal("false");
      expect(await run("empty", () => Reflect.deleteProperty(load(), "dlopen"))).to.equal("false");
      nodeModule.syncBuiltinESMExports();
      expect((await importing(NAME)).dlopen).to.equal(load().dlopen).and.to.equal(dlopen);
    });
  });

  describe("a config that an earlier call changed changes nothing", () => {
    const listing = () => ({ namespace: { crypto: { std: [NAME] } } });
    const changes: { [name: string]: () => unknown } = {
      "ActiveOptions.set": () => ActiveOptions.set("security", listing()),
      "the object ActiveOptions.get gives": () => ((ActiveOptions.get<any>("security") as any).namespace = listing().namespace),
      "the object ActiveOptions.fetch gives": () => ((ActiveOptions.fetch(false) as any).security = listing()),
      "the list itself": () => (ActiveOptions.get<any>("security") as any).namespace.crypto.std.push(NAME),
      // Called by the process, where no contract is known to be running
      "in a listener of a process event": () => process.once("changed" as any, () => ActiveOptions.set("security", listing())),
    };
    for (const name of Object.keys(changes))
      it(name, async () => {
        if (!has) return;
        const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
        machine.contractReferences = { later: { tx: { $namespace: "crypto", $contract: "rates@1.0.0" }, inputs: {} } };
        try {
          expect(await run("crypto", () => void changes[name]())).to.equal("undefined");
          process.emit("changed" as any);
          expect((ActiveOptions.get<any>("security") as any).namespace.crypto.std).to.include(NAME);
          expect(() => machine.sandboxed("later", ways.require)).to.throw(`${NAME} is not available to contracts`);
        } finally {
          namespaces.crypto = { std: ["node:crypto"] };
        }
      });
  });

  it("a listener has what the namespace that bound it lists, whoever calls it", async () => {
    if (!has) return;
    let listing: any, other: any;
    await run("std", () => void (listing = bindToContext(() => ways.require())));
    await run("empty", () => void (other = bindToContext(() => ways.require())));
    const message = `${NAME} is not available to contracts`;
    expect(listing()).to.equal("opened");
    expect(() => other()).to.throw(message);
    expect(await run("std", () => other())).to.equal(refused);
    expect(await run("empty", () => listing())).to.equal("opened");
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
