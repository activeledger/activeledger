import { expect } from "chai";
import "mocha";
import { ActiveCrypto } from "../packages/crypto/src";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Host } from "../packages/network/src/network/host";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";

// Keys starting with $$ are set by nodes. A client's transaction reaches
// consensus without them, and the stream lock list is always worked out from
// the transaction unless it is a list of stream names.
describe("Node working fields ($$) on a client transaction", () => {
  let captured: any;
  let originalDirect: any;

  const db: any = {
    exists: async () => false,
    get: async () => {
      throw new Error("not found");
    },
  };
  const host: any = {
    reference: "entry-node",
    resentAs: async () => undefined,
    mayBeStored: () => true,
    rememberResent: () => undefined,
  };

  beforeEach(() => {
    captured = undefined;
    originalDirect = Endpoints.DirectInternalInitalise;
    (Endpoints as any).DirectInternalInitalise = (_host: any, tx: any) => {
      captured = tx;
      return new Promise(() => undefined);
    };
  });

  afterEach(() => {
    (Endpoints as any).DirectInternalInitalise = originalDirect;
  });

  const body = (over: any = {}): any => ({
    $tx: {
      $namespace: "test",
      $contract: "c",
      $i: { a: { x: 1 } },
      $expire: new Date(Date.now() + 60000).toISOString(),
    },
    $sigs: { a: "sig" },
    ...over,
  });

  const submit = async (b: any) => {
    let answer: any;
    Endpoints.ExternalInitalise(host, b, "1.2.3.4", db).then(
      (r) => (answer = r)
    );
    for (let i = 0; i < 50 && !captured && !answer; i++) {
      await new Promise((r) => setImmediate(r));
    }
    return answer;
  };

  for (const [name, value] of [
    ["an empty list", []],
    ["a string", "not-a-list"],
    ["an object", { a: 1 }],
  ] as [string, unknown][]) {
    it(`leaves out $$labelOrKey given as ${name}`, async () => {
      expect(await submit(body({ $$labelOrKey: value }))).to.equal(undefined);
      expect(captured).to.not.have.property("$$labelOrKey");
    });
  }

  it("leaves out $$noreply and any other $$ key", async () => {
    expect(
      await submit(body({ $$noreply: true, $$other: 1 }))
    ).to.equal(undefined);
    expect(captured).to.not.have.property("$$noreply");
    expect(captured).to.not.have.property("$$other");
  });

  it("gives the same $umid with or without the $$ keys", async () => {
    const plain = body();
    await submit(plain);
    const umid = captured.$umid;
    captured = undefined;
    const withKeys = body({ $$labelOrKey: [], $$noreply: true });
    withKeys.$tx.$expire = plain.$tx.$expire;
    await submit(withKeys);
    expect(captured.$umid).to.equal(umid);
    // Below the build level where the id is the hash of $tx alone, the
    // working fields do not count towards the id either
    const entry: any = { $tx: { a: 1 }, $sigs: { a: "s" } };
    expect(
      ActiveCrypto.TransactionId.of(
        { ...entry, $$labelOrKey: ["x"], $$noreply: true },
        0
      )
    ).to.equal(ActiveCrypto.TransactionId.of(entry, 0));
  });

  describe("Host.hold works out the lock list", () => {
    const realRef = Home.reference;
    const S = (name: string) => name.padEnd(64, "-");
    const umids: string[] = [];

    beforeEach(() => {
      Home.reference = "me";
    });
    afterEach(() => {
      Home.reference = realRef;
      while (umids.length) {
        const umid = umids.pop()!;
        for (const key of Object.keys(Locker.getLocks())) {
          Locker.release(key, umid);
        }
      }
    });

    const makeHost = (): any => {
      const robin = { pid: 1, send: () => undefined } as any;
      const h = Object.create(Host.prototype);
      Object.assign(h, {
        reference: "me",
        processors: [robin],
        processorIterator: [robin][Symbol.iterator](),
        processPending: {},
        busyLocksQueue: { internal: [], external: [] },
        processingBLQ: false,
        neighbourhood: { get: () => ({}), keys: () => [] },
      });
      return h;
    };

    for (const [name, value] of [
      ["a string", "not-a-list"],
      ["a list holding a number", [1]],
      ["an object", { a: 1 }],
    ] as [string, unknown][]) {
      it(`when $$labelOrKey is ${name}`, () => {
        const h = makeHost();
        const umid = `hold-${name}`;
        umids.push(umid);
        const e: any = {
          $umid: umid,
          $tx: { $i: { [S(`in-${umid}`)]: {} }, $o: {} },
          $$labelOrKey: value,
        };
        h.processPending[umid] = {
          entry: e,
          resolve: () => undefined,
          reject: () => undefined,
        };
        expect(h.hold(e)).to.equal(true);
        expect(e.$$labelOrKey).to.deep.equal([S(`in-${umid}`)]);
        expect(Locker.is(S(`in-${umid}`), umid)).to.equal(true);
      });
    }
  });
});
