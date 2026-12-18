import { PermissionsChecker } from "../packages/protocol/src/protocol/permissionsChecker";
import { Shared } from "../packages/protocol/src/protocol/shared";
import { ActiveCrypto } from "../packages/crypto/src";
import { ActiveDefinitions } from "../packages/definitions/src";
import { expect } from "chai";
import "mocha";

/**
 * The signature container for a stream in $sigs must be a signature string
 * or an object of authority hash to signature with at least one entry.
 * Anything else (an empty object, an array, null, a number) holds no
 * signature and must be refused with 1220, for inputs and for signed outputs.
 */

const STREAM = "7a1f9d3a7b2e4c6d8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f501";
const REV = "1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LAST = 6;

function keys() {
  const kp = new ActiveCrypto.KeyPair("rsa");
  return { kp, pub: kp.generate().pub.pkcs8pem };
}

const owner = keys();
const other = keys();

function rows(meta: any = {}) {
  return [
    { doc: { _id: STREAM, _rev: REV } },
    {
      doc: {
        _id: `${STREAM}:stream`,
        _rev: REV,
        authorities: [{ public: owner.pub, type: "rsa", hash: "owner" }],
        ...meta,
      },
    },
  ];
}

const dbOf = (r: any[]): any => ({ allDocs: async () => ({ rows: r }) });

function entry(inputs: boolean, sigs: (tx: any) => any) {
  const io = { [STREAM]: {} };
  const $tx = {
    $namespace: "test",
    $contract: "transfer",
    $i: inputs ? io : {},
    $o: inputs ? {} : io,
  };
  return { $umid: "umid", $tx, $sigs: sigs($tx), $revs: { $i: {}, $o: {} }, $nodes: {} } as any;
}

function run(inputs: boolean, sigs: (tx: any) => any, meta: any = {}) {
  const e = entry(inputs, sigs);
  const shared = new Shared(false, e, dbOf(rows(meta)), null as any);
  const pc = new PermissionsChecker(
    e,
    dbOf(rows(meta)),
    { namespace: {}, hardenedKeys: false, signedOutputs: true } as any,
    shared
  );
  return pc.process([STREAM], inputs, LAST);
}

async function rejection(p: Promise<any>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("isLedgerAuthSignatures", () => {
  const check = ActiveDefinitions.LedgerTypeChecks.isLedgerAuthSignatures;

  it("is true only for a plain object", () => {
    expect(check({ a: "b" })).to.equal(true);
    expect(check({})).to.equal(true);
    expect(check(null)).to.equal(false);
    expect(check([])).to.equal(false);
    expect(check("sig")).to.equal(false);
    expect(check(undefined)).to.equal(false);
  });
});

for (const inputs of [true, false]) {
  const side = inputs ? "Input" : "Output";

  describe(`PermissionsChecker - ${side.toLowerCase()} signature container`, () => {
    const refused: [string, (tx: any) => any][] = [
      ["an empty object", () => ({})],
      ["an empty array", () => []],
      ["null", () => null],
      ["a number", () => 1],
      ["an array holding a valid signature", (tx) => [owner.kp.sign(tx)]],
    ];

    for (const [name, value] of refused) {
      it(`refuses ${name} as the signature (1220)`, async () => {
        const err = await rejection(
          run(inputs, (tx) => ({ [STREAM]: value(tx) }))
        );
        expect(err.code).to.equal(1220);
        expect(err.reason).to.equal(`${side} Signature Incorrect`);
      });
    }

    it("refuses an object keyed by a hash that is not an authority (1220)", async () => {
      const err = await rejection(run(inputs, (tx) => ({ [STREAM]: { nobody: owner.kp.sign(tx) } })));
      expect(err.code).to.equal(1220);
    });

    it("refuses an object of the right hash signed by another key (1220)", async () => {
      const err = await rejection(run(inputs, (tx) => ({ [STREAM]: { owner: other.kp.sign(tx) } })));
      expect(err.code).to.equal(1220);
    });

    it("requires each signature in a list to be a string (1220)", async () => {
      // The signature's bytes as a number array, rather than its base64 text
      const err = await rejection(
        run(inputs, (tx) => ({ [STREAM]: { owner: Array.from(Buffer.from(owner.kp.sign(tx), "base64")) } }))
      );
      expect(err.code).to.equal(1220);
    });

    it("accepts a valid multi-signature object", async () => {
      expect(await run(inputs, (tx) => ({ [STREAM]: { owner: owner.kp.sign(tx) } }))).to.have.length(1);
    });

    it("accepts a valid single signature", async () => {
      expect(await run(inputs, (tx) => ({ [STREAM]: owner.kp.sign(tx) }))).to.have.length(1);
    });

    it("refuses an empty object on a stream with only a public key (1220)", async () => {
      const err = await rejection(
        run(inputs, () => ({ [STREAM]: {} }), { authorities: undefined, public: owner.pub, type: "rsa" })
      );
      expect(err.code).to.equal(1220);
    });

    it("accepts a valid signature on a stream with only a public key", async () => {
      const meta = { authorities: undefined, public: owner.pub, type: "rsa" };
      expect(await run(inputs, (tx) => ({ [STREAM]: owner.kp.sign(tx) }), meta)).to.have.length(1);
    });
  });
}
