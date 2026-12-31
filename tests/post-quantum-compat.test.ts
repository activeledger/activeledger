import { expect } from "chai";
import "mocha";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { ActiveCrypto } from "../packages/crypto/src";

/**
 * Keys and signatures made with @noble/post-quantum 0.7.1: the fixture holds
 * a random seed per scheme, the keys derived from it and one signature.
 *
 * Nodes on different releases vote on the same signature, and identities
 * live for as long as the ledger does, so a library update must keep giving
 * the same keys from a seed and the same answer for a stored signature.
 */
const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "post-quantum-0.7.1.json"), "utf8")
);
const SCHEMES: { [type: string]: any } = { "ml-dsa-65": ml_dsa65, "falcon-512": falcon512 };
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("ActiveCrypto.KeyPair - keys and signatures from @noble/post-quantum 0.7.1", () => {
  for (const [type, scheme] of Object.entries(SCHEMES)) {
    describe(type, () => {
      const { seed, publicKey, privateKeySha256, signature } = FIXTURE[type];
      const keygen = () => scheme.keygen(new Uint8Array(Buffer.from(seed, "base64")));

      it("derives the same keys from the same seed", () => {
        const keys = keygen();
        expect(b64(keys.publicKey)).to.equal(publicKey);
        expect(createHash("sha256").update(keys.secretKey).digest("hex")).to.equal(privateKeySha256);
      });

      it("verifies the stored signature, and only over the same data", () => {
        const pub = new ActiveCrypto.KeyPair(type, publicKey);
        expect(pub.verify(FIXTURE.tx, signature)).to.equal(true);
        expect(pub.verify({ ...FIXTURE.tx, $contract: "other" }, signature)).to.equal(false);

        const bytes = Buffer.from(signature, "base64");
        const changed = Buffer.from(bytes);
        changed[changed.length >> 1] ^= 1;
        expect(pub.verify(FIXTURE.tx, b64(changed))).to.equal(false);
        // Wrong length: an answer of false, not an error
        expect(pub.verify(FIXTURE.tx, b64(bytes.subarray(0, 100)))).to.equal(false);
      });

      it("signs with the key derived from the seed", () => {
        const sig = new ActiveCrypto.KeyPair(type, b64(keygen().secretKey)).sign(FIXTURE.tx);
        expect(new ActiveCrypto.KeyPair(type, publicKey).verify(FIXTURE.tx, sig)).to.equal(true);
      });
    });
  }
});
