import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../../packages/protocol/src/protocol/vm";
import { listsNative, setNamespacesWithNative } from "../../packages/protocol/src/protocol/sandbox";

// A worker that starts after a reload: its config lists another namespace than the host told every
// worker. Run by contract-native-module.test.ts in a process of its own
describe("The namespaces for native libraries, as the host gives them (Activeprotocol)", () => {
  before(() => {
    ActiveOptions.set("security", { namespace: { reloaded: { std: ["node:ffi"] } } });
    setNamespacesWithNative(["told"]);
  });

  it("count, and not the config the worker reads", () => {
    expect([listsNative("told"), listsNative("reloaded")]).to.deep.equal([true, false]);
    const machine: any = new VirtualMachine("localhost:1", {} as any, {} as any);
    machine.contractReferences = {};
    for (const name of ["told", "reloaded"]) machine.contractReferences[name] = { tx: { $namespace: name, $contract: "rates@1.0.0" }, inputs: {} };
    const open = (name: string) => () => machine.sandboxed(name, () => (require("node:ffi").dlopen(null), "opened"));
    if (!require("module").isBuiltin("node:ffi")) return; // Node 24
    expect(open("told")()).to.equal("opened");
    expect(open("reloaded")).to.throw("node:ffi is not available to contracts");
  });

  it("are set once", () => {
    setNamespacesWithNative(["reloaded"]);
    expect([listsNative("told"), listsNative("reloaded")]).to.deep.equal([true, false]);
  });
});
