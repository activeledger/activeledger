import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import "mocha";
import { Packr } from "msgpackr";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveClone } from "../packages/utilities/src/clone";
import "../packages/network/src/network/home";
import { Neighbour, PLAIN_MAPS_BUILD } from "../packages/network/src/network/neighbour";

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

  it("writes plain maps only when asked, and reads them back as objects", async () => {
    const asked = await ActiveClone.serialize(sample(), { plainMaps: true });
    expect(maps.unpack(asked.subarray(1))).to.deep.equal(sample());
    expect(asked.length).to.be.greaterThan((await ActiveClone.serialize(sample())).length);
    expect(await ActiveClone.deserialize(asked)).to.deep.equal(sample());
  });
});

describe("peer frames are plain maps only from the build that allows it", () => {
  const maps = new Packr({ useRecords: false, structuredClone: true });
  const records = new Packr({ useRecords: true, structuredClone: true });
  const value = { type: "knock", nodes: { a: { vote: true }, b: { vote: false } }, list: [{ x: 1 }, { x: 2 }] };
  let before: number;
  beforeEach(() => { before = ActiveOptions.get<number>("build", 0); });
  afterEach(() => { ActiveOptions.set("build", before); });

  const frame = async (build: number) => {
    ActiveOptions.set("build", build);
    return Neighbour.serialiseParams(value);
  };

  it("below the build, a frame is the records an earlier node reads", async () => {
    const f = await frame(PLAIN_MAPS_BUILD - 1);
    expect(f.equals(Buffer.concat([Buffer.from([0]), records.pack(value)]))).to.equal(true);
  });

  it("at the build, a frame is plain maps", async () => {
    const f = await frame(PLAIN_MAPS_BUILD);
    expect(f.equals(Buffer.concat([Buffer.from([0]), maps.pack(value)]))).to.equal(true);
    expect(await ActiveClone.deserialize(f)).to.deep.equal(value);
  });

  it("is the level a new node starts at", () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));
    expect(config.build).to.equal(PLAIN_MAPS_BUILD);
  });

  it("is 51200, the level the docs name", () => {
    expect(PLAIN_MAPS_BUILD).to.equal(51200);
  });
});
