import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "../packages/crypto/src";
import { Shared } from "../packages/protocol/src/protocol/shared";

/**
 * From CANONICAL_SIGNATURES_BUILD a signature is only accepted in the one
 * text form a key's sign() gives: standard base64 with its padding.
 */
describe("Shared - signature text form (Activeprotocol)", () => {
  let original: number;
  beforeEach(() => {
    original = ActiveOptions.get("build", 0);
  });
  afterEach(() => {
    ActiveOptions.set("build", original);
  });

  const $tx = { $contract: "c", $i: { a: { x: 1 } } };
  const make = () => new Shared(false, { $tx } as any, {} as any, {} as any);

  for (const type of ["secp256k1", "rsa", "ed25519"]) {
    describe(type, () => {
      const keys = new ActiveCrypto.KeyPair(type).generate();
      const pub = keys.pub.pkcs8pem;
      const signature = new ActiveCrypto.KeyPair(type, keys.prv.pkcs8pem).sign($tx);
      const variants: Record<string, string> = {
        "without its padding": signature.replace(/=+$/, ""),
        "with a line break inside": signature.slice(0, 8) + "\n" + signature.slice(8),
        "with spaces around it": ` ${signature} `,
        "in the URL-safe alphabet": signature.replace(/\+/g, "-").replace(/\//g, "_"),
        "with extra padding": signature + "==",
      };

      it("the variants decode to the same bytes", () => {
        for (const text of Object.values(variants)) {
          if (text === signature) continue;
          expect(Buffer.from(text, "base64").equals(Buffer.from(signature, "base64"))).to.equal(true);
        }
      });

      describe("below the build level", () => {
        beforeEach(() => ActiveOptions.set("build", Shared.CANONICAL_SIGNATURES_BUILD - 99));

        it("accepts the signature as sign() writes it", () => {
          expect(make().signatureCheck(pub, signature, type)).to.equal(true);
        });

        it("accepts other ways of writing the same bytes, as 5.12 nodes do", () => {
          expect(make().signatureCheck(pub, variants["without its padding"], type)).to.equal(true);
          expect(make().signatureCheck(pub, variants["with a line break inside"], type)).to.equal(true);
          expect(make().signatureCheck(pub, variants["with spaces around it"], type)).to.equal(true);
        });
      });

      describe(`from build ${Shared.CANONICAL_SIGNATURES_BUILD}`, () => {
        beforeEach(() => ActiveOptions.set("build", Shared.CANONICAL_SIGNATURES_BUILD));

        it("accepts the signature as sign() writes it", () => {
          expect(make().signatureCheck(pub, signature, type)).to.equal(true);
        });

        for (const [name, text] of Object.entries(variants)) {
          it(`refuses the same bytes written ${name}`, () => {
            if (text === signature) return;
            expect(make().signatureCheck(pub, text, type)).to.equal(false);
          });
        }

        it("refuses a signature that is not a string", () => {
          expect(make().signatureCheck(pub, { a: signature } as any, type)).to.equal(false);
        });
      });
    });
  }

  describe("canonicalBase64", () => {
    it("takes only standard padded base64", () => {
      expect(Shared.canonicalBase64("")).to.equal(true);
      expect(Shared.canonicalBase64("YQ==")).to.equal(true);
      expect(Shared.canonicalBase64("YQ")).to.equal(false);
      expect(Shared.canonicalBase64("YR==")).to.equal(false);
      expect(Shared.canonicalBase64("+/8=")).to.equal(true);
      expect(Shared.canonicalBase64("-_8=")).to.equal(false);
    });
  });
});
