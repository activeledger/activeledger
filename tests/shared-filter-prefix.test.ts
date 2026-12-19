import { expect } from "chai";
import "mocha";
import { Shared } from "../packages/protocol/src/protocol/shared";

// filterPrefix keeps a two-way map of prefixed and plain ids. Ids that are
// names of Object.prototype members are plain ids like any other.
describe("Shared.filterPrefix with ids named like object members", () => {
  const make = () => new Shared(false, {} as any, {} as any, null as any);

  for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    it(`returns "${id}" as it is`, () => {
      const shared = make();
      expect(shared.filterPrefix(id)).to.equal(id);
      expect(shared.filterPrefix(`${id}:stream`)).to.equal(`${id}:stream`);
    });
  }

  it("still maps a prefixed id both ways", () => {
    const shared = make();
    const id = "a".repeat(64);
    expect(shared.filterPrefix(`zz${id}`)).to.equal(id);
    expect(shared.filterPrefix(id)).to.equal(`zz${id}`);
    expect(shared.filterPrefix(id, true)).to.equal(id);
  });
});
