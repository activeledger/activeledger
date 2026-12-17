import { expect } from "chai";
import "mocha";
import { Packr } from "msgpackr";
import { ActiveClone } from "../packages/utilities/src/clone";

/**
 * Every build so far writes msgpack records. A build that writes plain maps
 * would be cheaper to run (about 8% more transactions a second on four nodes),
 * but a build that does not read maps as objects would turn them into Map. So
 * this build reads both, and writing maps waits until every node reads them.
 */
describe("maps and records are both read as objects", () => {
  const FLAG_PLAIN = 0x00;
  const maps = new Packr({ useRecords: false, structuredClone: true });
  const records = new Packr({ useRecords: true, structuredClone: true });
  const sample = () => ({
    $umid: "a".repeat(64),
    $tx: { $namespace: "default", $i: { x: { n: 1, s: "t", nested: { ok: true, none: null } } } },
    $nodes: { n1: { vote: true, commit: false }, n2: { vote: true, commit: false } },
    list: [{ a: 1, b: "x" }, { a: 2, b: "y" }, { a: 3, b: "z" }],
  });
  const body = (packed: Buffer) => Buffer.concat([Buffer.from([FLAG_PLAIN]), packed]);

  it("reads a body written with records", async () => {
    expect(await ActiveClone.deserialize(body(records.pack(sample())))).to.deep.equal(sample());
  });

  it("reads a body written with plain maps, as objects", async () => {
    const back: any = await ActiveClone.deserialize(body(maps.pack(sample())));
    expect(back).to.deep.equal(sample());
    expect(back.$tx).to.not.be.instanceOf(Map);
  });

  it("still writes records, and reads its own body", async () => {
    const written = await ActiveClone.serialize(sample());
    expect(await ActiveClone.deserialize(written)).to.deep.equal(sample());
    expect(records.unpack(written.subarray(1))).to.deep.equal(sample());
  });
});
