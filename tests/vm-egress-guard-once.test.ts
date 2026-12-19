import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";

/**
 * A contract call goes through the VM's sandbox for every property it touches,
 * so what the egress policy allows a transaction is worked out once for the
 * transaction, not for every touch. A later transaction reads the config again.
 */
describe("the egress guard is worked out once for each transaction", () => {
  const saved: any = {};
  before(() => {
    saved.build = ActiveOptions.get<number>("build", 0);
    saved.security = ActiveOptions.get<any>("security", undefined);
    ActiveOptions.set("build", 50600);
    ActiveOptions.set("security", {});
  });
  after(() => {
    ActiveOptions.set("build", saved.build);
    ActiveOptions.set("security", saved.security);
  });

  const make = () => {
    const vm: any = new VirtualMachine("localhost:1", { get: async () => { throw new Error("none"); } } as any, {} as any);
    const tx = { $namespace: "somens", $contract: "c@1.0.0" };
    vm.contractReferences = { u1: { tx, inputs: {} }, u2: { tx: { ...tx }, inputs: {} } };
    let worked = 0;
    const real = vm.egressGuard.bind(vm);
    vm.egressGuard = (t: any) => (worked++, real(t));
    return { vm, count: () => worked };
  };

  it("works it out once however many times the transaction's contract is touched", () => {
    const { vm, count } = make();
    for (let i = 0; i < 20; i++) expect(vm.sandboxed("u1", () => i)).to.equal(i);
    expect(count()).to.equal(1);
  });

  it("works it out again for the next transaction, and picks up a change of config", () => {
    const { vm, count } = make();
    vm.sandboxed("u1", () => 1);
    ActiveOptions.set("security", { contractEgress: { storage: "allow" } });
    vm.sandboxed("u1", () => 1);
    expect(count()).to.equal(1);
    vm.sandboxed("u2", () => 1);
    expect(count()).to.equal(2);
    ActiveOptions.set("security", {});
  });

  it("leaves the guard off for a transaction when the node says so, and keeps that answer", () => {
    ActiveOptions.set("security", { contractEgress: { storage: "allow" } });
    const { vm, count } = make();
    expect(vm.sandboxed("u1", () => "ran")).to.equal("ran");
    expect(vm.sandboxed("u1", () => "ran")).to.equal("ran");
    expect(count()).to.equal(1);
    ActiveOptions.set("security", {});
  });
});
