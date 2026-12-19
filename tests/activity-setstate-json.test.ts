import { expect } from "chai";
import "mocha";
import { EventEmitter } from "events";
import { Activity } from "../packages/contracts/src/stream";

// What setState is given is written to storage as JSON (ActiveRequest sends
// the documents with JSON.stringify), so the Activity's own copy of it has to
// be the JSON form: a value's toJSON decides how it is stored. A structured
// clone drops the prototype and with it toJSON, so a class wrapping a bigint
// that serialises itself as a string became a plain object holding a bigint,
// and JSON.stringify of the document threw at the save (1510 on every node).
describe("Activity setState keeps what JSON would store (Activecontracts)", () => {
  const make = (state: any) =>
    new Activity("u", null, true, new EventEmitter(), { _id: "s:stream", _rev: "1-a" } as any, state, "u", false, "ns");

  class Amount {
    private readonly value: bigint;
    constructor(value: bigint) {
      this.value = value;
    }
    toJSON(): string {
      return this.value.toString();
    }
  }

  it("stores a value with toJSON as its JSON form, so the document can be sent", () => {
    const activity = make({ _id: "s", _rev: "1-a", balance: "1" });
    activity.setState({ balance: new Amount(BigInt(100)) as any, nested: { fee: new Amount(BigInt(7)) as any } });
    const state = (activity as any).state;
    expect(() => JSON.stringify({ docs: [state] })).to.not.throw();
    expect(JSON.parse(JSON.stringify(state))).to.deep.equal({
      _id: "s",
      _rev: "1-a",
      balance: "100",
      nested: { fee: "7" },
    });
  });

  it("still clears a field set to undefined", () => {
    const activity = make({ _id: "s", _rev: "1-a", balance: "1", kept: true });
    activity.setState({ balance: undefined } as any);
    expect(JSON.parse(JSON.stringify((activity as any).state))).to.deep.equal({ _id: "s", _rev: "1-a", kept: true });
  });

  it("still keeps its own copy of what it was given", () => {
    const activity = make({ _id: "s", _rev: "1-a" });
    const update: any = { nested: { value: 1 } };
    activity.setState(update);
    update.nested.value = 2;
    expect(activity.getState()).to.deep.include({ nested: { value: 1 } });
  });
});
