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

  it("takes a state object whose class has a toJSON by its own fields, and still runs the toJSON of values in it", () => {
    class Wallet {
      balance = new Amount(BigInt(5)) as any;
      owner = "o";
      toJSON(): object {
        return { replaced: true };
      }
    }
    const activity = make({ _id: "s", _rev: "1-a" });
    activity.setState(new Wallet() as any);
    expect(JSON.parse(JSON.stringify((activity as any).state))).to.deep.equal({
      _id: "s",
      _rev: "1-a",
      balance: "5",
      owner: "o",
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

  // What 5.11.4 stored for each kind of value: the state went to storage as
  // JSON.stringify wrote it
  describe("stores what 5.11.4 stored", () => {
    const stored = (update: any) => {
      const activity = make({ _id: "s", _rev: "1-a" });
      activity.setState(update);
      return { stored: JSON.parse(JSON.stringify((activity as any).state)), activity };
    };

    it("a Date as its ISO string", () => {
      const when = new Date("2026-12-19T13:31:26.253Z");
      expect(stored({ when }).stored.when).to.equal("2026-12-19T13:31:26.253Z");
    });

    it("a Buffer as { type, data }", () => {
      expect(stored({ bytes: Buffer.from([1, 2]) }).stored.bytes).to.deep.equal({ type: "Buffer", data: [1, 2] });
    });

    it("NaN and Infinity as null", () => {
      expect(stored({ a: NaN, b: Infinity, c: -Infinity }).stored).to.include({ a: null, b: null, c: null });
    });

    it("drops a nested undefined", () => {
      expect(stored({ nested: { gone: undefined, kept: 1 } }).stored.nested).to.deep.equal({ kept: 1 });
    });

    it("a Map and a Set as {}", () => {
      const out = stored({ map: new Map([["k", 1]]), set: new Set([1]) }).stored;
      expect(out.map).to.deep.equal({});
      expect(out.set).to.deep.equal({});
    });

    it("a state whose own toJSON answers an object, as that object", () => {
      expect(stored({ toJSON: () => ({ from: "toJSON" }) }).stored).to.deep.include({ from: "toJSON" });
    });

    it("refuses a state whose own toJSON answers something other than an object", () => {
      for (const answer of ["text", 1, null]) {
        const activity = make({ _id: "s", _rev: "1-a" });
        expect(() => activity.setState({ toJSON: () => answer } as any)).to.throw("state must be an object");
      }
    });

    it("refuses a raw bigint and a circular value at setState", () => {
      expect(() => make({ _id: "s", _rev: "1-a" }).setState({ big: BigInt(1) } as any)).to.throw(TypeError);
      const circular: any = { a: 1 };
      circular.self = circular;
      expect(() => make({ _id: "s", _rev: "1-a" }).setState(circular)).to.throw(TypeError);
    });

    it("reads back inside the transaction in the form it is stored in", () => {
      const { activity } = stored({ when: new Date("2026-12-19T00:00:00.000Z"), bytes: Buffer.from([3]) });
      expect(activity.getState()).to.deep.include({
        when: "2026-12-19T00:00:00.000Z",
        bytes: { type: "Buffer", data: [3] },
      });
    });
  });
});
