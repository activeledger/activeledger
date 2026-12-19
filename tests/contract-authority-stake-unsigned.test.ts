import { ActiveLogger } from "../packages/logger/src";
import { ActiveCrypto } from "../packages/crypto/src";
if (!(global as any).crypto) Object.defineProperty(global, "crypto", { value: ActiveCrypto });
if (!(global as any).logger) Object.defineProperty(global, "logger", { value: ActiveLogger });

import { Stream } from "../packages/contracts/src";
import { expect } from "chai";
import "mocha";
import { EventEmitter } from "events";

/**
 * hasAuthorityStake on a stream with no signature entry (such as an output
 * whose signature the node did not verify) answers false.
 */
describe("Stream - authority stake of a stream without a signature (Activecontracts)", () => {
  const make = (sigs: any) =>
    new Stream(
      new Date(),
      "::1",
      "umid",
      { $namespace: "ns", $contract: "c", $i: { a: {} }, $o: { b: {} } } as any,
      [{ meta: { _id: "a:stream", _rev: null }, state: { _id: "a", _rev: null }, volatile: {} } as any],
      [{ meta: { _id: "b:stream", _rev: null, authorities: [{ hash: "h1", stake: 1 }] }, state: { _id: "b", _rev: null }, volatile: {} } as any],
      [] as any,
      { _id: "", data: {} },
      sigs,
      1,
      new EventEmitter(),
      "localhost"
    );

  it("answers false for an output with no entry in the signatures", () => {
    const sigs = Object.create(null);
    sigs.$sig = "";
    sigs.a = "sig";
    const stream = make(sigs);
    const output = stream.getActivityStreams("b");
    expect(stream.hasAuthorityStake(1, output)).to.equal(false);
    expect(stream.hasAuthorityStake(0, output)).to.equal(false);
  });

  it("still counts the stake of signing authorities", () => {
    const stream = make({ $sig: "", a: "sig", b: { h1: "sig" } });
    const output = stream.getActivityStreams("b");
    expect(stream.hasAuthorityStake(1, output)).to.equal(true);
  });
});
