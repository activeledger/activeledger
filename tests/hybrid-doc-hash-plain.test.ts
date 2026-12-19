import { expect } from "chai";
import "mocha";
import { ActiveCrypto } from "../packages/crypto/src";
import { docHash, isPlainJson } from "../packages/hybrid/src/verify";

// A document fetched from an upstream hashes as attestations use only when
// it is plain JSON; other types canonical JSON would write as other data
// match no attested hash.
describe("docHash - plain JSON only (Activehybrid)", () => {
  const plain = { _id: "s", _rev: "1-a", n: 1, list: [1, "a", null, { x: true }], nested: { deep: { v: -2.5 } } };

  it("hashes a plain document as before", () => {
    expect(isPlainJson(plain)).to.equal(true);
    expect(docHash(plain)).to.equal(ActiveCrypto.Hash.getHash(ActiveCrypto.canonicalJson(plain)));
    expect(docHash(JSON.parse(JSON.stringify(plain)))).to.equal(docHash(plain));
    expect(isPlainJson(Object.assign(Object.create(null), { a: 1 }))).to.equal(true);
  });

  it("matches no attested hash for types JSON does not give", () => {
    const attested = docHash({ _id: "s", v: {} });
    for (const v of [new Date(0), new Map(), new Set(), /x/, new Error("e"), new Uint8Array(2)]) {
      expect(docHash({ _id: "s", v }), String(v)).to.not.equal(attested);
      expect(isPlainJson({ _id: "s", v })).to.equal(false);
    }
    const nullHash = docHash({ _id: "s", v: null });
    for (const v of [NaN, Infinity, -Infinity]) {
      expect(docHash({ _id: "s", v })).to.not.equal(nullHash);
      expect(isPlainJson({ _id: "s", list: [v] })).to.equal(false);
    }
  });
});
