import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { Maintain } from "../packages/network/src/network/maintain";
import { TxCounters } from "../packages/network/src/network/txcounters";

// Endpoints.ExternalInitalise / InternalInitalise / status / all / umid /
// postConvertor against a Host that only has what they call: pending(),
// release(), the neighbourhood and the databases. The processor side is
// covered by the process tests; here the contract is what the client (or the
// neighbour) is told.
describe("Endpoints transaction submission (Activeledger)", () => {
  const realRef = Home.reference;
  const realHost = Home.host;
  const realLeft = Home.left;
  const realRight = Home.right;
  const realPem = Home.publicPem;

  beforeEach(() => {
    Home.reference = "me";
    Home.host = "10.0.0.1:5260";
  });
  afterEach(() => {
    Home.reference = realRef;
    Home.host = realHost;
    Home.left = realLeft;
    Home.right = realRight;
    Home.publicPem = realPem;
  });

  const tx = (over: any = {}): any => ({
    $tx: {
      $namespace: "default",
      $contract: "contract-id",
      $i: { signer: { publicKey: "k" } },
    },
    $sigs: { signer: "sig" },
    ...over,
  });

  interface Script {
    // One entry per call to pending()
    replies: (() => Promise<any>)[];
  }

  const makeHost = (script: Script, over: any = {}) => {
    const pendingCalls: any[] = [];
    const released: any[] = [];
    const resent: any[] = [];
    const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: (...a: any[]) => resent.push(a),
      reference: "me",
      pending: (entry: any, remote: string, ...rest: any[]) => {
        pendingCalls.push({
          // The entry is mutated between retries so keep what it looked like
          entry: JSON.parse(JSON.stringify(entry)),
          live: entry,
          remote,
          rest,
        });
        const next = script.replies.shift();
        if (!next) throw new Error("unexpected extra pending() call");
        return next();
      },
      release: (...a: any[]) => released.push(a),
      neighbourhood: { isMember: () => true, get: () => ({}), keys: () => [], count: () => 3 },
      ...over,
    };
    return { host, pendingCalls, released, resent };
  };

  const voted = (nodes: any, extra: any = {}) => () =>
    Promise.resolve({ status: 200, data: { $umid: "u", $nodes: nodes, ...extra } });

  const db = (exists = false): any => ({ exists: async () => exists });

  describe("ExternalInitalise", () => {
    it("rejects something that is not a transaction with 500", async () => {
      const { host } = makeHost({ replies: [] });
      for (const body of [undefined, null, {}, { $tx: {} }, { $tx: { $i: {} } }]) {
        let caught: any;
        await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db()).catch(
          (e: any) => (caught = e)
        );
        expect(caught, JSON.stringify(body)).to.deep.equal({
          statusCode: 500,
          content: "Invalid Transaction",
        });
      }
    });

    const failure = (error: string) => ({
      statusCode: 200,
      content: {
        $umid: "",
        $summary: { total: 1, vote: 0, commit: 0, errors: [error], counter: 0 },
        $streams: { new: [], updated: [] },
      },
    });

    it("refuses a preset $datetime without sending the transaction on", async () => {
      const { host, pendingCalls } = makeHost({ replies: [] });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $datetime: "2020-01-01" }),
        "1.2.3.4",
        db()
      );
      expect(reply).to.deep.equal(failure("$datetime cannot be preset"));
      expect(pendingCalls).to.have.length(0);
    });

    it("refuses a transaction with a __proto__ key at any depth", async () => {
      const { host, pendingCalls } = makeHost({ replies: [] });
      const body = JSON.parse('{"$tx":{"$namespace":"default","$contract":"contract-id","$i":{"signer":{"publicKey":"k","__proto__":{"x":1}}}},"$sigs":{"signer":"sig"}}');
      const reply = await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
      expect(reply).to.deep.equal(failure("Invalid key __proto__"));
      expect(pendingCalls).to.have.length(0);
    });

    it("takes constructor and prototype as ordinary keys", () => {
      expect(Endpoints.reservedKey(tx({ $tx: { ...tx().$tx, $o: { a: [{ constructor: 1 }] } } }))).to.equal(undefined);
      expect(Endpoints.reservedKey(tx({ $tx: { ...tx().$tx, $i: { ...tx().$tx.$i, prototype: { constructor: "x" } } } }))).to.equal(undefined);
    });

    it("takes an object found in several places, as JSON would write it", () => {
      const shared = { v: 1 };
      expect(Endpoints.reservedKey({ $tx: { $i: { a: shared }, $o: { b: shared } } })).to.equal(undefined);
      expect(Endpoints.treeProblem({ $tx: { $i: { a: shared, b: [shared, shared] } } })).to.equal(undefined);
    });

    it("takes a transaction nested 1000 deep", () => {
      let deep: any = {};
      for (let i = 0; i < 1000; i++) deep = { d: deep };
      expect(Endpoints.reservedKey(JSON.parse(JSON.stringify(tx({ $tx: { ...tx().$tx, $o: { deep } } }))))).to.equal(undefined);
    });

    it("refuses a transaction with a cyclic object, or nested past the limit", async () => {
      const { host, pendingCalls } = makeHost({ replies: [] });
      const cyclic: any = { publicKey: "k" };
      cyclic.self = cyclic;
      let deep: any = {};
      for (let i = 0; i < Endpoints.TREE_MAX_DEPTH + 5; i++) deep = { d: deep };
      const cases: [any, string][] = [
        [{ signer: cyclic }, Endpoints.TREE_CYCLIC],
        [{ deep }, Endpoints.TREE_TOO_DEEP],
      ];
      for (const [extra, reason] of cases) {
        const reply = await Endpoints.ExternalInitalise(
          host,
          tx({ $tx: { ...tx().$tx, $i: { ...tx().$tx.$i, ...extra } } }),
          "1.2.3.4",
          db()
        );
        expect(reply).to.deep.equal(failure(reason));
      }
      expect(pendingCalls).to.have.length(0);
    });

    it("reports an expired transaction as a failure inside a 200", async () => {
      const { host } = makeHost({ replies: [] });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $tx: { ...tx().$tx, $expire: "2001-01-01T00:00:00.000Z" } }),
        "1.2.3.4",
        db()
      );
      expect(reply.statusCode).to.equal(200);
      expect(reply.content.$summary.errors[0]).to.equal(
        "Transaction Expired : 2001-01-01T00:00:00.000Z"
      );
    });

    it("reports a transaction that is already in the ledger, naming its umid", async () => {
      const { host, pendingCalls } = makeHost({ replies: [] });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $tx: { ...tx().$tx, $expire: "2999-01-01T00:00:00.000Z" } }),
        "1.2.3.4",
        db(true)
      );
      expect(reply.content.$summary.errors[0]).to.match(
        /^Transaction Exists : [0-9a-f]{64}$/
      );
      expect(pendingCalls).to.have.length(0);
    });

    describe("the id of a transaction with an $expire", () => {
      const withExpire = (over: any = {}): any => tx({ $tx: { ...tx().$tx, $expire: "2999-01-01T00:00:00.000Z" }, ...over });
      const idOf = async (body: any): Promise<string> => {
        const { host, pendingCalls } = makeHost({ replies: [voted({ me: { vote: true, commit: true } })] });
        await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
        return pendingCalls[0].entry.$umid;
      };
      const wrapped = (): any[] => [
        { $sigs: withExpire().$sigs, $tx: withExpire().$tx },
        withExpire({ extra: 1 }),
        withExpire({ $umid: "f".repeat(64) }),
        withExpire({ $spiRetry: true, $replaces: "e".repeat(64), $streams: { new: [], updated: [] } }),
        withExpire({ $sigs: { signer: "sig", other: "a signature for no input" } }),
      ];
      afterEach(() => ActiveOptions.set("build", undefined));

      it("is the same however the signed transaction is wrapped, once the network is on the build for it", async () => {
        ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD);
        const ids = new Set<string>();
        for (const w of [withExpire(), ...wrapped()]) ids.add(await idOf(w));
        expect(ids.size).to.equal(1);
        expect([...ids][0]).to.equal(ActiveCrypto.Hash.getHash(JSON.stringify(withExpire().$tx)));
      });

      it("asks for that one id, so a copy of a committed transaction is refused as it was", async () => {
        ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD);
        const committed = new Set<string>();
        const first = makeHost({ replies: [voted({ me: { vote: true, commit: true } })] });
        const asked: string[] = [];
        const database: any = { exists: async (id: string) => (asked.push(id), committed.has(id)) };
        await Endpoints.ExternalInitalise(first.host, withExpire(), "1.2.3.4", database);
        committed.add(first.pendingCalls[0].entry.$umid + ":umid");
        for (const w of wrapped()) {
          const again = makeHost({ replies: [] });
          const reply: any = await Endpoints.ExternalInitalise(again.host, w, "1.2.3.4", database);
          expect(reply.content.$summary.errors[0], JSON.stringify(w).slice(0, 50)).to.match(/^Transaction Exists : [0-9a-f]{64}$/);
          expect(again.pendingCalls).to.have.length(0);
        }
      });

      it("keeps the id it had before, below that build, except that fields only a node sets do not count", async () => {
        ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD - 1);
        const plain = await idOf(withExpire());
        expect(plain).to.equal(ActiveCrypto.Hash.getHash(JSON.stringify(withExpire())));
        expect(await idOf(withExpire({ $umid: "f".repeat(64), $spiRetry: true, $replaces: "e".repeat(64) }))).to.equal(plain);
      });

      describe("a second copy with other signatures while one is on its way", () => {
        const kp = new ActiveCrypto.KeyPair("secp256k1");
        const handler: any = kp.generate();
        const pub = handler.pub?.pkcs8pem ?? handler.pub ?? handler.public;
        const streamId = "a".repeat(64);
        const $tx = { $namespace: "default", $contract: "c", $i: { [streamId]: {} }, $o: {}, $expire: "2999-01-01T00:00:00.000Z" };
        const good = kp.sign(JSON.stringify($tx));
        const entryWith = (signature: string): any => ({ $tx, $sigs: { [streamId]: signature } });
        const store = (meta: any = { public: pub, type: "secp256k1" }): any => ({
          exists: async () => false,
          get: async (id: string) => {
            if (id === `${streamId}:stream` && meta) return meta;
            throw new Error("missing");
          },
        });
        const umid = ActiveCrypto.Hash.getHash(JSON.stringify($tx));
        const withWaiting = (waiting: any) => makeHost({ replies: [voted({ me: { vote: true, commit: true } })] }, { inFlight: (id: string) => (id === umid ? waiting : undefined) });
        const realWaitMs = Endpoints.answerWaitMs;
        beforeEach(() => {
          ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD);
          Endpoints.answerWaitMs = 300;
        });
        afterEach(() => {
          Endpoints.answerWaitMs = realWaitMs;
        });

        it("knows a wrong signature from a right one, and says nothing about what it cannot read", async () => {
          expect(await Endpoints.signaturesFail(store(), entryWith(good))).to.equal(false);
          expect(await Endpoints.signaturesFail(store(), entryWith("00" + good.slice(2)))).to.equal(true);
          expect(await Endpoints.signaturesFail(store(), entryWith("not a signature"))).to.equal(true);
          expect(await Endpoints.signaturesFail(store(null), entryWith("junk"))).to.equal(false);
          // A stream with authorities: right when any of them matches, wrong when none does
          const other: any = new ActiveCrypto.KeyPair("secp256k1").generate();
          const otherPub = other.pub?.pkcs8pem ?? other.pub ?? other.public;
          const authorities = store({ authorities: [{ public: otherPub, type: "secp256k1" }, { public: pub, type: "secp256k1" }] });
          expect(await Endpoints.signaturesFail(authorities, entryWith(good))).to.equal(false);
          expect(await Endpoints.signaturesFail(authorities, entryWith("00" + good.slice(2)))).to.equal(true);
          // Several signatures for one stream are left to the full check
          expect(await Endpoints.signaturesFail(authorities, { $tx, $sigs: { [streamId]: { x: "junk" } } } as any)).to.equal(false);
          expect(await Endpoints.signaturesFail(store(), { ...entryWith("junk"), $selfsign: true } as any)).to.equal(false);
          expect(await Endpoints.signaturesFail(store(), { $tx, $sigs: {} } as any)).to.equal(false);
          expect(await Endpoints.signaturesFail(store(), { $tx, $sigs: { label: "junk" } } as any)).to.equal(false);
        });

        it("waits for an answer only as long as it is told to, and not at all for one that is already answered or gone", async () => {
          const realPoll = Endpoints.answerPollMs;
          Endpoints.answerPollMs = 5;
          try {
            const answered: any = { $nodes: { me: { vote: true, commit: false } } };
            let started = Date.now();
            expect(await Endpoints.answered({ reference: "me", inFlight: () => answered } as any, "u")).to.equal(answered);
            expect(Date.now() - started).to.be.lessThan(30);
            expect(await Endpoints.answered({ reference: "me", inFlight: () => undefined } as any, "u")).to.equal(undefined);
            const never: any = { $nodes: { me: { vote: false, early: true } } };
            Endpoints.answerWaitMs = 50;
            started = Date.now();
            expect(await Endpoints.answered({ reference: "me", inFlight: () => never } as any, "u")).to.equal(never);
            expect(Date.now() - started).to.be.within(45, 250);
            // It goes while it is waited for: nothing to go by
            let gone = false;
            setTimeout(() => (gone = true), 20);
            Endpoints.answerWaitMs = 300;
            expect(await Endpoints.answered({ reference: "me", inFlight: () => (gone ? undefined : never) } as any, "u")).to.equal(undefined);
          } finally {
            Endpoints.answerPollMs = realPoll;
          }
        });

        it("asks again whether it was committed once it has waited, and says so if it was", async () => {
          const waiting: any = { ...entryWith("another valid form"), $nodes: { me: { vote: false, commit: false, early: true } } };
          const { host, pendingCalls } = withWaiting(waiting);
          let committed = false;
          setTimeout(() => ((waiting.$nodes.me = { vote: true, commit: true }), (committed = true)), 40);
          const database: any = { exists: async () => committed };
          const reply: any = await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", database);
          expect(reply.content.$summary.errors[0]).to.match(/^Transaction Exists : [0-9a-f]{64}$/);
          expect(pendingCalls).to.have.length(0);
        });

        it("says to try again when it cannot tell, after waiting", async () => {
          const waiting: any = { ...entryWith("another valid form"), $nodes: { me: { vote: true, commit: false } } };
          const { host, pendingCalls } = withWaiting(waiting);
          let calls = 0;
          const database: any = { exists: async () => { if (++calls > 1) throw new Error("down"); return false; } };
          const reply: any = await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", database);
          expect(reply.content.$summary.errors[0]).to.match(/try again shortly$/);
          expect(pendingCalls).to.have.length(0);
        });

        it("compares signatures whatever order they are in", () => {
          expect(Endpoints.sameSignatures({ a: "1", b: "2" }, { b: "2", a: "1" })).to.equal(true);
          expect(Endpoints.sameSignatures({ a: "1" }, { a: "2" })).to.equal(false);
          expect(Endpoints.sameSignatures({ a: "1" }, undefined)).to.equal(false);
        });

        it("refuses a copy whose signature is wrong, and does not let it take the place of the one on its way", async () => {
          const { host, pendingCalls } = withWaiting(entryWith(good));
          const reply: any = await Endpoints.ExternalInitalise(host, entryWith("00" + good.slice(2)), "1.2.3.4", store());
          expect(reply.content.$summary.errors[0]).to.equal("Input Signature Incorrect");
          expect(pendingCalls).to.have.length(0);
        });

        const answeredWrong = (): any => ({ ...entryWith("00" + good.slice(2)), $nodes: { me: { vote: false, commit: false, error: "Input Signature Incorrect - Error x:1" } } });

        it("knows when this node has already voted against an entry for its signatures, and for nothing else", () => {
          const voted = (own: any): any => ({ $nodes: { me: own } });
          expect(Endpoints.refusedForSignature(answeredWrong(), "me")).to.equal(true);
          expect(Endpoints.refusedForSignature(voted({ vote: false, error: "Output Signature Expired" }), "me")).to.equal(true);
          expect(Endpoints.refusedForSignature(voted({ vote: false, error: "Input Stream Position Incorrect" }), "me")).to.equal(false);
          expect(Endpoints.refusedForSignature(voted({ vote: true, commit: true }), "me")).to.equal(false);
          expect(Endpoints.refusedForSignature(voted({ vote: false, early: true }), "me")).to.equal(false);
          expect(Endpoints.refusedForSignature(entryWith("x"), "me")).to.equal(false);
          expect(Endpoints.refusedForSignature(answeredWrong(), "other")).to.equal(false);
        });

        it("leaves a copy that is never answered to the one on its way, even if its signature looks wrong", async () => {
          const realWait = Endpoints.answerWaitMs;
          Endpoints.answerWaitMs = 60;
          try {
            const { host, pendingCalls } = withWaiting(entryWith("00" + good.slice(2)));
            await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", store());
            expect(pendingCalls[0].entry.$umid).to.equal(umid);
            expect(pendingCalls[0].entry.$replaces).to.equal(undefined);
          } finally {
            Endpoints.answerWaitMs = realWait;
          }
        });

        it("waits for the one on its way to be answered, and goes by what the full check said", async () => {
          const waiting: any = { ...entryWith("00" + good.slice(2)), $nodes: { me: { vote: false, commit: false, early: true } } };
          const { host, pendingCalls } = withWaiting(waiting);
          setTimeout(() => (waiting.$nodes.me = { vote: false, commit: false, error: "Input Signature Incorrect - Error x:1" }), 60);
          await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", store());
          expect(pendingCalls[0].entry.$replaces).to.equal(umid);
          // ... and when it was answered with a yes, the right copy joins it as before
          const accepted: any = { ...entryWith("another valid form"), $nodes: { me: { vote: false, commit: false, early: true } } };
          const second = withWaiting(accepted);
          setTimeout(() => (accepted.$nodes.me = { vote: true, commit: false }), 40);
          await Endpoints.ExternalInitalise(second.host, entryWith(good), "1.2.3.4", store(null));
          expect(second.pendingCalls[0].entry.$umid).to.equal(umid);
          expect(second.pendingCalls[0].entry.$replaces).to.equal(undefined);
        });

        it("gives a right copy an id of its own, noting the first, once the full check has refused the one on its way", async () => {
          const { host, pendingCalls } = withWaiting(answeredWrong());
          await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", store());
          expect(pendingCalls).to.have.length(1);
          const entry = pendingCalls[0].entry;
          expect(entry.$replaces).to.equal(umid);
          expect(entry.$umid).to.equal(ActiveCrypto.Hash.getHash(`${umid}:${JSON.stringify(entry.$sigs)}`));
          expect(entry.$umid).to.not.equal(umid);
        });

        it("leaves it to the one on its way when both may be right, or when it is the same request", async () => {
          for (const [waiting, copy] of [
            [entryWith("another valid form"), entryWith(good)],
            [entryWith(good), entryWith(good)],
          ] as any[]) {
            const { host, pendingCalls } = withWaiting(waiting);
            await Endpoints.ExternalInitalise(host, copy, "1.2.3.4", store(null));
            expect(pendingCalls[0].entry.$umid).to.equal(umid);
            expect(pendingCalls[0].entry.$replaces).to.equal(undefined);
          }
        });

        it("does nothing about it below the build where the id is the hash of $tx", async () => {
          ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD - 1);
          const { host, pendingCalls } = withWaiting(answeredWrong());
          await Endpoints.ExternalInitalise(host, entryWith(good), "1.2.3.4", store());
          expect(pendingCalls[0].entry.$replaces).to.equal(undefined);
        });
      });

      it("takes the fields only a node sets off a transaction a client sends, so nothing rides along", async () => {
        const { host, pendingCalls } = makeHost({ replies: [voted({ me: { vote: true, commit: true } })] });
        await Endpoints.ExternalInitalise(host, withExpire({ $replaces: "e".repeat(64), $revs: { a: "1" }, $streams: { new: [], updated: [] }, $remoteAddr: "9.9.9.9", $origin: "elsewhere" }), "1.2.3.4", db());
        const entry = pendingCalls[0].entry;
        expect(entry.$replaces).to.equal(undefined);
        expect(entry.$revs).to.equal(undefined);
        expect(entry.$streams).to.equal(undefined);
        expect(entry.$remoteAddr).to.equal("1.2.3.4");
        expect(entry.$origin).to.equal(host.reference);
      });
    });

    it("needs signatures", async () => {
      const { host } = makeHost({ replies: [] });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $sigs: undefined }),
        "1.2.3.4",
        db()
      );
      expect(reply.content.$summary.errors).to.deep.equal(["$sigs not found"]);
    });

    it("stamps origin, address, time, umid and broadcast before handing it to the node", async () => {
      const { host, pendingCalls, released } = makeHost({
        replies: [
          voted({
            me: { vote: true, commit: true },
            b: { vote: true, commit: true, return: { hello: "world" } },
          }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx(),
        "1.2.3.4",
        db()
      );

      const sent = pendingCalls[0].entry;
      expect(sent.$origin).to.equal("me");
      expect(sent.$remoteAddr).to.equal("1.2.3.4");
      expect(sent.$broadcast).to.equal(true);
      expect(sent.$umid).to.match(/^[0-9a-f]{64}$/);
      expect(new Date(sent.$datetime).getTime()).to.be.greaterThan(0);
      // Posted to this node's own address
      expect(pendingCalls[0].remote).to.equal("10.0.0.1:5260");

      expect(reply.statusCode).to.equal(200);
      expect(reply.content.$umid).to.equal("u");
      expect(reply.content.$summary).to.deep.equal({
        total: 2,
        vote: 2,
        commit: 2,
      });
      expect(reply.content.$responses).to.deep.equal([{ hello: "world" }]);
      // The client has its answer: the locks are let go
      expect(released).to.deep.equal([["u"]]);
    });

    it("does not release locks the node says it is still holding", async () => {
      const { host, released } = makeHost({
        replies: [
          () =>
            Promise.resolve({
              status: 200,
              dontRelease: true,
              data: { $umid: "u", $nodes: { me: { vote: true, commit: true } } },
            }),
        ],
      });
      await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(released).to.deep.equal([]);
    });

    it("collects node errors, and the streams a node reports, for the client", async () => {
      const { host } = makeHost({
        replies: [
          voted({
            me: {
              vote: false,
              commit: false,
              error: "Some Rejection",
              streams: { new: [{ id: "n" }], updated: [] },
            },
          }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(reply.content.$summary.errors).to.deep.equal(["Some Rejection"]);
      expect(reply.content.$summary.commit).to.equal(0);
      expect(reply.content.$streams).to.deep.equal({
        new: [{ id: "n" }],
        updated: [],
      });
    });

    it("includes the whole entry for debugging only when debugToClient is on", async () => {
      ActiveOptions.set("debugToClient", true);
      try {
        const { host } = makeHost({
          replies: [voted({ me: { vote: true, commit: true } })],
        });
        const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
        expect(reply.content.$debug.$umid).to.equal("u");
      } finally {
        ActiveOptions.set("debugToClient", false);
      }
    });

    it("passes a non-200 from the node straight back to the client", async () => {
      const { host } = makeHost({
        replies: [() => Promise.resolve({ status: 403, data: "no" })],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(reply).to.deep.equal({ statusCode: 403, content: "no" });
    });

    it("treats an error inside a 200 as the answer, not as success", async () => {
      const { host } = makeHost({
        replies: [
          () => Promise.resolve({ status: 200, data: { error: "inside" } }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(reply).to.deep.equal({ statusCode: 200, content: { error: "inside" } });
    });

    it("sends it again, unchanged, when a 200 comes back empty", async () => {
      const { host, pendingCalls, released } = makeHost({
        replies: [
          () => Promise.resolve({ status: 200, data: undefined }),
          voted({ me: { vote: true, commit: true } }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(pendingCalls).to.have.length(2);
      // Same umid: the nodes' cached votes are reused
      expect(pendingCalls[1].entry.$umid).to.equal(pendingCalls[0].entry.$umid);
      expect(reply.content.$summary.commit).to.equal(1);
      expect(released[0][0]).to.equal(pendingCalls[0].entry.$umid);
    });

    it("retries under a new umid when every node reports busy locks", async () => {
      const { host, pendingCalls, released, resent } = makeHost({
        replies: [
          voted({
            me: { vote: false, commit: false, error: "Busy Locks" },
            b: { vote: false, commit: false, error: "IBL01" },
          }),
          voted({ me: { vote: true, commit: true } }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(pendingCalls).to.have.length(2);
      expect(pendingCalls[1].entry.$umid).to.not.equal(pendingCalls[0].entry.$umid);
      // The previous round's votes do not leak into the retry
      expect(pendingCalls[1].entry.$nodes).to.equal(undefined);
      expect(released.length).to.be.greaterThan(0);
      // and the umid given up is remembered
      expect(resent.map((r) => r.slice(0, 2))).to.deep.equal([[pendingCalls[0].entry.$umid, pendingCalls[1].entry.$umid]]);
      expect(reply.content.$summary.commit).to.equal(1);
    });

    it("does not retry busy locks for a $nolock transaction", async () => {
      const { host, pendingCalls, resent } = makeHost({
        replies: [
          voted({
            me: { vote: false, commit: false, error: "Busy Locks" },
            b: { vote: false, commit: false, error: "Busy Locks" },
          }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $nolock: true }),
        "1.2.3.4",
        db()
      );
      expect(pendingCalls).to.have.length(1);
      // nothing was resent, so nothing is remembered
      expect(resent).to.deep.equal([]);
      expect(reply.content.$summary.errors).to.deep.equal([
        "Busy Locks",
        "Busy Locks",
      ]);
    });

    it("retries when the node itself rejected with Busy Locks", async () => {
      const { host, pendingCalls, released, resent } = makeHost({
        replies: [
          () => Promise.reject({ status: 100, error: "Busy Locks" }),
          voted({ me: { vote: true, commit: true } }),
        ],
      });
      const reply = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
      expect(pendingCalls).to.have.length(2);
      expect(pendingCalls[1].entry.$umid).to.not.equal(pendingCalls[0].entry.$umid);
      // Released with the entry as owner, so another submission is not hit
      expect(released[0][1]).to.equal(pendingCalls[0].live);
      expect(resent.map((r) => r.slice(0, 2))).to.deep.equal([[pendingCalls[0].entry.$umid, pendingCalls[1].entry.$umid]]);
      expect(reply.content.$summary.commit).to.equal(1);
    });

    describe("sending it again and $tx.$expire", () => {
      const busy = () => voted({
        me: { vote: false, commit: false, error: "Busy Locks" },
        b: { vote: false, commit: false, error: "IBL01" },
      })();
      const committed = voted({ me: { vote: true, commit: true } });
      const later = (ms: number, reply: () => Promise<any>) => () =>
        new Promise((resolve) => setTimeout(resolve, ms)).then(reply);
      const expiring = (ms?: number, over: any = {}): any =>
        tx({ $tx: { ...tx().$tx, ...(ms ? { $expire: new Date(Date.now() + ms).toISOString() } : {}) }, ...over });

      for (const [mode, over, hostOver] of [
        ["broadcast", {}, {}],
        ["territorial", { $territoriality: "t" }, { terriMap: () => "me" }],
      ] as [string, any, any][]) {
        for (const [what, reply] of [
          ["every node reports busy locks", busy],
          ["the node itself rejects with Busy Locks", () => Promise.reject({ status: 100, error: "Busy Locks" })],
          ["a 200 comes back empty", () => Promise.resolve({ status: 200, data: undefined })],
        ] as [string, () => Promise<any>][]) {
          it(`${mode}: does not send it again after the date when ${what}, and lets go of it`, async () => {
            const { host, pendingCalls, released } = makeHost({ replies: [later(100, reply), committed] }, hostOver);
            const body = expiring(80, over);
            const { $expire } = body.$tx;
            const reply200 = await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
            expect(pendingCalls).to.have.length(1);
            expect(pendingCalls[0].entry.$broadcast).to.equal(mode === "broadcast" ? true : undefined);
            expect([...new Set(released.map((r) => r[0]))]).to.deep.equal([pendingCalls[0].entry.$umid]);
            expect(reply200).to.deep.equal(failure(`Transaction Expired : ${$expire}`));
          });
        }

        it(`${mode}: answers one whose date passed while it waited for its streams, and lets go of it`, async () => {
          const body = expiring(5000, over);
          const error = `Transaction Expired : ${body.$tx.$expire}`;
          const { host, pendingCalls, released, resent } = makeHost({ replies: [() => Promise.reject({ status: 100, error }), committed] }, hostOver);
          const reply = await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
          expect(pendingCalls).to.have.length(1);
          expect([...new Set(released.map((r) => r[0]))]).to.deep.equal([pendingCalls[0].entry.$umid]);
          expect(resent).to.have.length(0);
          expect(reply).to.deep.equal(failure(error));
        });

        it(`${mode}: does not start it when the date passes while the node is checking it`, async () => {
          const { host, pendingCalls } = makeHost({ replies: [committed] }, { ...hostOver, resentAs: later(100, async () => undefined) });
          const reply = await Endpoints.ExternalInitalise(host, expiring(80, over), "1.2.3.4", db());
          expect(pendingCalls).to.have.length(0);
          expect(reply.content.$summary.errors[0]).to.match(/^Transaction Expired : /);
        });

        it(`${mode}: sends it again while the date is still ahead, and stops at the date`, async () => {
          const { host, pendingCalls } = makeHost({ replies: [busy, later(400, busy), committed] }, hostOver);
          const reply = await Endpoints.ExternalInitalise(host, expiring(300, over), "1.2.3.4", db());
          expect(pendingCalls).to.have.length(2);
          expect(reply.content.$summary.errors[0]).to.match(/^Transaction Expired : /);
        });

        it(`${mode}: gives the result of an attempt that was under way at the date`, async () => {
          const { host, pendingCalls } = makeHost({ replies: [later(100, committed)] }, hostOver);
          const reply = await Endpoints.ExternalInitalise(host, expiring(80, over), "1.2.3.4", db());
          expect(pendingCalls).to.have.length(1);
          expect(reply.content.$summary.commit).to.equal(1);
        });

        it(`${mode}: sends it again as before when there is no $expire`, async () => {
          const { host, pendingCalls } = makeHost({ replies: [busy, later(100, busy), committed] }, hostOver);
          const reply = await Endpoints.ExternalInitalise(host, expiring(undefined, over), "1.2.3.4", db());
          expect(pendingCalls).to.have.length(3);
          expect(reply.content.$summary.commit).to.equal(1);
        });
      }
    });

    describe("when it sends a transaction again", () => {
      const realRandom = Math.random;
      const delay = (...a: number[]) => (Endpoints as any).resendDelay(...a);

      afterEach(() => {
        Math.random = realRandom;
      });

      it("waits at least the base, up to a range that doubles to one second", () => {
        for (const [base, most] of [
          [50, [100, 200, 400, 800, 1000, 1000, 1000, 1000, 1000, 1000, 1000]],
          [250, [500, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]],
        ] as [number, number[]][]) {
          most.forEach((longest, counter) => {
            Math.random = () => 0;
            expect(delay(base, counter)).to.equal(base);
            Math.random = () => 0.5;
            expect(delay(base, counter)).to.equal((base + longest) / 2);
            Math.random = () => 0.999999;
            expect(delay(base, counter)).to.equal(longest - 1);
          });
        }
      });

      const locks = {
        me: { vote: false, commit: false, error: "Busy Locks" },
        b: { vote: false, commit: false, error: "IBL01" },
      };
      // What comes back, the errors the client then gets, and the releases made for each attempt
      const paths: [string, () => Promise<any>, string[], number][] = [
        ["every node reports busy locks", voted(locks), ["IBL01", "Busy Locks"], 1],
        ["the node itself rejects with Busy Locks", () => Promise.reject({ status: 100, error: "Busy Locks" }), ["Busy Locks"], 2],
        ["a 200 comes back empty", () => Promise.resolve({ status: 200, data: undefined }), ["Empty Response"], 1],
      ];
      for (const [what, reply, errors, releases] of paths) {
        it(`sends it again eleven times at most when ${what}`, async () => {
          Math.random = () => 0;
          const { host, pendingCalls, released } = makeHost({ replies: Array(12).fill(reply) });
          const answer = await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
          expect(pendingCalls).to.have.length(12);
          expect(released).to.have.length(12 * releases);
          expect(answer.content.$summary.errors).to.deep.equal(errors);
        }).timeout(10_000);
      }

      for (const [what, reply, base] of [
        [paths[0][0], paths[0][1], 50],
        [paths[1][0], paths[1][1], 250],
        [paths[2][0], paths[2][1], 50],
      ] as [string, () => Promise<any>, number][]) {
        it(`waits as long as resendDelay says, from ${base} ms, when ${what}`, async () => {
          const E = Endpoints as any;
          const real = E.resendDelay;
          const asked: number[][] = [];
          E.resendDelay = (...a: number[]) => (asked.push(a), 400);
          try {
            const { host } = makeHost({ replies: [reply, reply, voted({ me: { vote: true, commit: true } })] });
            const pending = host.pending;
            const sentAt: number[] = [];
            host.pending = (...a: any[]) => (sentAt.push(Date.now()), pending(...a));
            await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
            expect(asked).to.deep.equal([[base, 0], [base, 1]]);
            expect(sentAt).to.have.length(3);
            expect(sentAt[1] - sentAt[0]).to.be.at.least(390);
            expect(sentAt[2] - sentAt[1]).to.be.at.least(390);
          } finally {
            E.resendDelay = real;
          }
        });
      }

      it("lets go of an empty answer after 50 ms, however long the wait is", async () => {
        Math.random = () => 0.999999;
        const releasedAt: number[] = [];
        const { host, pendingCalls } = makeHost(
          { replies: [...Array(3).fill(paths[2][1]), voted({ me: { vote: true, commit: true } })] },
          { release: () => releasedAt.push(Date.now()) }
        );
        const pending = host.pending;
        const sentAt: number[] = [];
        host.pending = (...a: any[]) => (sentAt.push(Date.now()), pending(...a));
        await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
        expect(pendingCalls).to.have.length(4);
        // The third wait is 399 ms, its release comes at 50
        expect(sentAt[3] - sentAt[2]).to.be.at.least(390);
        expect(sentAt[3] - releasedAt[2]).to.be.above(200);
      });
    });

    it("tells a $nolock client Busy Locks as a failure inside a 200", async () => {
      const { host, pendingCalls } = makeHost({
        replies: [() => Promise.reject({ status: 100, error: "Busy Locks" })],
      });
      const reply = await Endpoints.ExternalInitalise(
        host,
        tx({ $nolock: true }),
        "1.2.3.4",
        db()
      );
      expect(pendingCalls).to.have.length(1);
      expect(reply.statusCode).to.equal(200);
      expect(reply.content.$summary.errors).to.deep.equal(["Busy Locks"]);
    });

    it("answers 500 with the message when the node throws an Error", async () => {
      const { host } = makeHost({
        replies: [() => Promise.reject(new Error("db down"))],
      });
      let caught: any;
      await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db()).catch(
        (e: any) => (caught = e)
      );
      expect(caught).to.deep.equal({
        statusCode: 500,
        content: { error: "db down" },
      });
    });

    it("answers 500 with whatever else the node rejected with", async () => {
      const { host } = makeHost({
        replies: [() => Promise.reject({ status: 7, why: "odd" })],
      });
      let caught: any;
      await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db()).catch(
        (e: any) => (caught = e)
      );
      expect(caught.statusCode).to.equal(500);
      expect(caught.content).to.deep.equal({ status: 7, why: "odd" });
    });

    describe("territoriality", () => {
      describe("with security.territorial: false", () => {
        beforeEach(() => ActiveOptions.set("security", { territorial: false }));
        afterEach(() => ActiveOptions.set("security", undefined));

        it("is taken off and the transaction is broadcast", async () => {
          const { host, pendingCalls } = makeHost(
            { replies: [voted({ me: { vote: true, commit: true } })] },
            { terriMap: () => { throw new Error("territory looked up"); } }
          );
          await Endpoints.ExternalInitalise(
            host,
            tx({ $territoriality: "t", $broadcast: false }),
            "1.2.3.4",
            db()
          );
          expect(pendingCalls).to.have.length(1);
          expect(pendingCalls[0].entry.$broadcast).to.equal(true);
          expect(pendingCalls[0].entry).to.not.have.property("$territoriality");
        });
      });

      it("is refused together with broadcast", async () => {
        const { host, pendingCalls } = makeHost({ replies: [] });
        const reply = await Endpoints.ExternalInitalise(
          host,
          tx({ $territoriality: "t", $broadcast: true }),
          "1.2.3.4",
          db()
        );
        expect(pendingCalls).to.have.length(0);
        expect(reply.content.$summary.errors).to.deep.equal([
          "Territoriality not supported in broadcast mode",
        ]);
      });

      it("is not turned into a broadcast, and is processed here when this node owns the territory", async () => {
        const { host, pendingCalls } = makeHost(
          { replies: [voted({ me: { vote: true, commit: true } })] },
          { terriMap: () => "me" }
        );
        await Endpoints.ExternalInitalise(
          host,
          tx({ $territoriality: "t" }),
          "1.2.3.4",
          db()
        );
        expect(pendingCalls).to.have.length(1);
        expect(pendingCalls[0].entry.$broadcast).to.equal(undefined);
      });

      const forwardingHost = (answer: any, knocks: any[]) =>
        makeHost(
          { replies: [] },
          {
            terriMap: () => "other",
            neighbourhood: {
              get: (ref: string) => ({
                knock: async (...a: any[]) => {
                  knocks.push([ref, ...a]);
                  return answer;
                },
              }),
            },
          }
        );

      it("is forwarded to the owning node, and its votes are what the client is told", async () => {
        const knocks: any[] = [];
        const { host, pendingCalls } = forwardingHost(
          {
            status: 200,
            data: {
              $umid: "fwd",
              $nodes: { other: { vote: true, commit: true } },
            },
          },
          knocks
        );
        const reply = await Endpoints.ExternalInitalise(
          host,
          tx({ $territoriality: "t" }),
          "1.2.3.4",
          db()
        );
        expect(pendingCalls).to.have.length(0);
        expect(knocks[0][0]).to.equal("other");
        expect(reply.statusCode).to.equal(200);
        expect(reply.content.$umid).to.equal("fwd");
        expect(reply.content.$summary).to.deep.equal({
          total: 1,
          vote: 1,
          commit: 1,
        });
      });

      it("hands the client the owner's own reply untouched: summary, responses and $leader included", async () => {
        const owners = {
          $umid: "fwd",
          $summary: { total: 1, vote: 1, commit: 1 },
          $streams: { new: [], updated: [{ id: "s", prev: "p" }] },
          $responses: [{ echoed: "m" }],
          $leader: true,
        };
        const { host } = forwardingHost({ status: 200, data: owners }, []);
        const reply = await Endpoints.ExternalInitalise(host, tx({ $territoriality: "t" }), "1.2.3.4", db());
        expect(reply).to.deep.equal({ statusCode: 200, content: owners });
      });

      it("is forwarded as the client sent it: the stamps this node added would make the owner refuse it", async () => {
        const knocks: any[] = [];
        const { host } = forwardingHost({ status: 200, data: { $umid: "fwd", $nodes: {} } }, knocks);
        await Endpoints.ExternalInitalise(host, tx({ $territoriality: "t" }), "1.2.3.4", db());
        const sent = knocks[0][2];
        for (const stamp of ["$umid", "$datetime", "$origin", "$remoteAddr", "$chain", "$relay"]) {
          expect(sent, stamp).to.not.have.property(stamp);
        }
        expect(sent.$territoriality).to.equal("t");
        expect(sent.$tx).to.be.an("object");
        expect(sent.$sigs).to.be.an("object");
      });

      it("leaves the signed $tx and $sigs exactly as the client sent them, $expire included", async () => {
        const knocks: any[] = [];
        const { host } = forwardingHost({ status: 200, data: { $umid: "fwd", $nodes: {} } }, knocks);
        const body = tx({
          $territoriality: "t",
          $unanimous: true,
          $selfsign: true,
          $tx: { $namespace: "default", $contract: "c", $i: { s: {} }, $o: { s: { a: 1 } }, $expire: new Date(Date.now() + 60000).toISOString() },
        });
        const original = JSON.parse(JSON.stringify(body));
        await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
        const sent = knocks[0][2];
        expect(sent.$tx).to.deep.equal(original.$tx);
        expect(sent.$sigs).to.deep.equal(original.$sigs);
        expect(sent.$unanimous).to.equal(true);
        expect(sent.$selfsign).to.equal(true);
        expect(sent).to.not.have.property("$umid");
        expect(sent).to.not.have.property("$datetime");
      });

      it("does not strip the stamps from this node's own copy when it forwards", async () => {
        const knocks: any[] = [];
        const { host } = forwardingHost({ status: 200, data: { $umid: "fwd", $nodes: {} } }, knocks);
        const body = tx({ $territoriality: "t" });
        await Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
        // The object the client handed in was stamped by this node; the forward is a copy
        expect(body.$umid).to.be.a("string");
        expect(body.$origin).to.equal("me");
        expect(knocks[0][2]).to.not.equal(body);
      });

      it("is forwarded once, to the node terriMap names, as an external (client-style) request", async () => {
        const knocks: any[] = [];
        const asked: string[] = [];
        const { host } = makeHost(
          { replies: [] },
          {
            terriMap: (t: string) => (asked.push(t), "other"),
            neighbourhood: { get: (ref: string) => ({ knock: async (...a: any[]) => (knocks.push([ref, ...a]), { status: 200, data: { $umid: "x", $nodes: {} } }) }) },
          }
        );
        await Endpoints.ExternalInitalise(host, tx({ $territoriality: "named" }), "1.2.3.4", db());
        expect(asked).to.deep.equal(["named"]);
        expect(knocks).to.have.length(1);
        // (reference, endpoint, tx, external, resend, bundle)
        expect([knocks[0][0], knocks[0][1], knocks[0][3], knocks[0][4], knocks[0][5]]).to.deep.equal(["other", "", true, 0, false]);
      });

      it("fails the client when the forward cannot be delivered", async () => {
        const { host } = makeHost(
          { replies: [] },
          { terriMap: () => "other", neighbourhood: { get: () => ({ knock: async () => { throw "Network Communication Error"; } }) } }
        );
        let caught: any;
        await Endpoints.ExternalInitalise(host, tx({ $territoriality: "t" }), "1.2.3.4", db()).catch((e: any) => (caught = e));
        expect(caught).to.exist;
      });

      it("passes the owning node's refusal back as a 200 rather than an HTTP error", async () => {
        const { host } = forwardingHost({ status: 403, data: { no: 1 } }, []);
        const reply = await Endpoints.ExternalInitalise(
          host,
          tx({ $territoriality: "t" }),
          "1.2.3.4",
          db()
        );
        expect(reply).to.deep.equal({ statusCode: 200, content: { no: 1 } });
      });

      it("fails with 500 when no node owns the territory", async () => {
        const { host } = makeHost({ replies: [] }, { terriMap: () => undefined });
        let caught: any;
        await Endpoints.ExternalInitalise(
          host,
          tx({ $territoriality: "t" }),
          "1.2.3.4",
          db()
        ).catch((e: any) => (caught = e));
        expect(caught).to.deep.equal({
          statusCode: 500,
          content: "Unknown territory",
        });
      });
    });

    describe("leader mode routing ($tx.$leader)", () => {
      const S1 = "a".repeat(64), S2 = "b".repeat(64), O1 = "c".repeat(64), REAL = "d".repeat(64);
      const leaderTx = (over: any = {}, io: any = {}): any =>
        tx({ $tx: { $namespace: "default", $contract: "c", $i: { [S1]: {} }, $o: {}, $leader: true, ...io }, ...over });
      const answer = { status: 200, data: { $umid: "fwd", $nodes: {} } };

      const hostWith = (owner: string | undefined, knocks: any[] = [], asked: string[][] = []) =>
        makeHost(
          { replies: [voted({ me: { vote: true, commit: true } })] },
          {
            leaderOwner: (ids: string[]) => (asked.push(ids), owner),
            neighbourhood: { get: (ref: string) => ({ knock: async (...a: any[]) => (knocks.push([ref, ...a]), answer) }) },
          }
        );

      it("marks the transaction when this node owns the stream, and runs it here", async () => {
        const asked: string[][] = [];
        const { host, pendingCalls } = hostWith("me", [], asked);
        await Endpoints.ExternalInitalise(host, leaderTx(), "1.2.3.4", db());
        expect(pendingCalls).to.have.length(1);
        expect(pendingCalls[0].entry.$leaderOk).to.equal(true);
        expect(asked).to.deep.equal([[S1]]);
      });

      it("sends it to the node that owns the stream, as the client sent it, and answers with that node's reply", async () => {
        const knocks: any[] = [];
        const { host, pendingCalls } = hostWith("other", knocks);
        const reply = await Endpoints.ExternalInitalise(host, leaderTx(), "1.2.3.4", db());
        expect(pendingCalls).to.have.length(0);
        expect(knocks).to.have.length(1);
        const sent = knocks[0][2];
        expect(knocks[0][0]).to.equal("other");
        expect(sent.$leaderFwd).to.equal(true);
        for (const stamp of ["$umid", "$datetime", "$origin", "$remoteAddr", "$leaderOk"]) expect(sent, stamp).to.not.have.property(stamp);
        expect(sent.$tx.$leader).to.equal(true);
        expect(reply.statusCode).to.equal(200);
        expect(reply.content.$umid).to.equal("fwd");
      });

      it("does not forward a transaction that was already forwarded here, it is a normal transaction", async () => {
        const knocks: any[] = [];
        const { host, pendingCalls } = hostWith("someone-else", knocks);
        await Endpoints.ExternalInitalise(host, leaderTx({ $leaderFwd: true }), "1.2.3.4", db());
        expect(knocks).to.have.length(0);
        expect(pendingCalls).to.have.length(1);
        expect(pendingCalls[0].entry).to.not.have.property("$leaderOk");
        expect(pendingCalls[0].entry).to.not.have.property("$leaderFwd");
      });

      it("runs as a normal transaction when the streams have different owners", async () => {
        const knocks: any[] = [];
        const { host, pendingCalls } = hostWith(undefined, knocks);
        await Endpoints.ExternalInitalise(host, leaderTx({}, { $i: { [S1]: {}, [S2]: {} } }), "1.2.3.4", db());
        expect(knocks).to.have.length(0);
        expect(pendingCalls[0].entry).to.not.have.property("$leaderOk");
      });

      it("asks about every stream written, inputs and outputs, a label meaning the stream it names", async () => {
        const asked: string[][] = [];
        const { host } = hostWith("me", [], asked);
        await Endpoints.ExternalInitalise(host, leaderTx({}, { $i: { first: { $stream: S1 }, second: { $stream: REAL } }, $o: { [O1]: {} } }), "1.2.3.4", db());
        expect(asked).to.have.length(1);
        expect(asked[0].sort()).to.deep.equal([S1, REAL, O1].sort());
      });

      it("does not lead a transaction whose streams cannot be read the same way everywhere", async () => {
        const odd: any[] = [
          { $i: { plain: {} } },                           // not a 64 character stream id
          { $i: { [S1]: { $stream: 7 } } },                // a $stream that is not a string
          { $i: { [S1]: null } },                          // an entry that is not an object
          { $i: { [S1]: {}, nolabel: { $stream: "short" } } }, // a label naming no stream
          { $i: { [S1]: {}, mixed: { $stream: REAL } } },     // first entry plain, a later one labelled: read two ways
        ];
        for (const io of odd) {
          const asked: string[][] = [];
          const { host, pendingCalls } = hostWith("me", [], asked);
          await Endpoints.ExternalInitalise(host, leaderTx({}, io), "1.2.3.4", db()).catch(() => undefined);
          expect(asked, JSON.stringify(io)).to.have.length(0);
          if (pendingCalls[0]) expect(pendingCalls[0].entry, JSON.stringify(io)).to.not.have.property("$leaderOk");
        }
      });

      it("refuses $tx.$leader together with $territoriality, and says why, without forwarding or running it", async () => {
        const knocks: any[] = [];
        const asked: string[][] = [];
        const { host, pendingCalls } = hostWith("other", knocks, asked);
        const reply: any = await Endpoints.ExternalInitalise(host, leaderTx({ $territoriality: "t" }), "1.2.3.4", db());
        expect(reply.content.$summary.errors[0]).to.include("$tx.$leader cannot be combined with $territoriality");
        expect(reply.content.$summary.commit).to.equal(0);
        expect(pendingCalls).to.have.length(0);
        expect(asked).to.have.length(0);
        expect(knocks).to.have.length(0);
        // Leader alone is still accepted
        await Endpoints.ExternalInitalise(host, leaderTx(), "1.2.3.4", db());
        expect(asked).to.have.length(1);
      });

      it("refuses a $tx.$r that is not a name mapped to a stream id, and says what to send, without running it", async () => {
        const bad: any[] = [{ [S1]: {} }, { a: 5 }, { a: "" }, { a: null }, ["x"], "x"];
        for (const $r of bad) {
          const { host, pendingCalls } = hostWith("me");
          const reply: any = await Endpoints.ExternalInitalise(host, leaderTx({}, { $r }), "1.2.3.4", db());
          expect(reply.content.$summary.errors[0], JSON.stringify($r)).to.include('$tx.$r must map a name to a stream id, like { "name": "<stream id>" }');
          expect(reply.content.$summary.commit).to.equal(0);
          expect(pendingCalls, JSON.stringify($r)).to.have.length(0);
        }
        const named: any = await Endpoints.ExternalInitalise(hostWith("me").host, leaderTx({}, { $r: { [S1]: {} } }), "1.2.3.4", db());
        expect(named.content.$summary.errors[0]).to.include(`"${S1}" is not a stream id (a string)`);
        // A name mapped to an id is accepted, and so is no $r at all
        for (const io of [{ $r: { a: S1 } }, {}]) {
          const { host, pendingCalls } = hostWith("me");
          await Endpoints.ExternalInitalise(host, leaderTx({}, io), "1.2.3.4", db());
          expect(pendingCalls, JSON.stringify(io)).to.have.length(1);
        }
      });

      it("takes no part for a transaction that did not ask, or one that needs the votes", async () => {
        for (const over of [{ $unanimous: true }, { $wait: true }]) {
          const asked: string[][] = [];
          const { host, pendingCalls } = hostWith("me", [], asked);
          await Endpoints.ExternalInitalise(host, leaderTx(over), "1.2.3.4", db()).catch(() => undefined);
          expect(asked, JSON.stringify(over)).to.have.length(0);
          if (pendingCalls[0]) expect(pendingCalls[0].entry, JSON.stringify(over)).to.not.have.property("$leaderOk");
        }
        const asked: string[][] = [];
        const { host } = hostWith("me", [], asked);
        await Endpoints.ExternalInitalise(host, tx(), "1.2.3.4", db());
        expect(asked).to.have.length(0);
      });

      it("never takes $leaderOk from the client", async () => {
        const { host, pendingCalls } = hostWith(undefined);
        await Endpoints.ExternalInitalise(host, leaderTx({ $leaderOk: true }, { $i: { [S1]: {}, [S2]: {} } }), "1.2.3.4", db());
        expect(pendingCalls[0].entry).to.not.have.property("$leaderOk");
        const second = hostWith("me");
        await Endpoints.ExternalInitalise(second.host, tx({ $leaderOk: true }), "1.2.3.4", db());
        expect(second.pendingCalls[0].entry).to.not.have.property("$leaderOk");
      });

      it("fails the client when the owner cannot be reached", async () => {
        const { host } = makeHost(
          { replies: [] },
          { leaderOwner: () => "other", neighbourhood: { get: () => ({ knock: async () => { throw "Network Communication Error"; } }) } }
        );
        let caught: any;
        await Endpoints.ExternalInitalise(host, leaderTx(), "1.2.3.4", db()).catch((e: any) => (caught = e));
        expect(caught).to.exist;
      });
    });

    describe("$multi", () => {
      const ok = (umid: string) => () =>
        Promise.resolve({
          status: 200,
          data: { $umid: umid, $nodes: { me: { vote: true, commit: true } } },
        });

      it("answers a list, in the order sent, one result per transaction", async () => {
        const order: string[] = [];
        const { host } = makeHost({ replies: [] });
        // Answer by what was asked, not by call order
        host.pending = (entry: any) => {
          order.push(entry.$sigs.signer);
          return ok("umid-" + entry.$sigs.signer)();
        };
        const reply = await Endpoints.ExternalInitalise(
          host,
          {
            $multi: [
              tx({ $sigs: { signer: "one" } }),
              tx({ $sigs: { signer: "two" } }),
              tx({ $sigs: { signer: "three" } }),
            ],
          },
          "1.2.3.4",
          db()
        );
        expect(reply.statusCode).to.equal(200);
        expect(reply.content.map((c: any) => c.$umid)).to.have.members([
          "umid-one",
          "umid-two",
          "umid-three",
        ]);
        expect(reply.content).to.have.length(3);
        // Order of the results follows the order sent
        expect(reply.content.map((c: any) => c.$umid)).to.deep.equal([
          "umid-one",
          "umid-two",
          "umid-three",
        ]);
        expect(order).to.have.length(3);
      });

      it("with $seq waits for each transaction before starting the next", async () => {
        let running = 0;
        let overlapped = false;
        const submitted: string[] = [];
        const { host } = makeHost({ replies: [] });
        host.pending = async (entry: any) => {
          submitted.push(entry.$sigs.signer);
          running++;
          if (running > 1) overlapped = true;
          await new Promise((r) => setTimeout(r, 20));
          running--;
          return {
            status: 200,
            data: { $umid: "u-" + entry.$sigs.signer, $nodes: { me: { vote: true, commit: true } } },
          };
        };
        const reply = await Endpoints.ExternalInitalise(
          host,
          {
            $seq: true,
            $multi: [
              tx({ $sigs: { signer: "one" } }),
              tx({ $sigs: { signer: "two" } }),
            ],
          },
          "1.2.3.4",
          db()
        );
        expect(overlapped).to.equal(false);
        expect(reply.content.map((c: any) => c.$umid)).to.deep.equal([
          "u-one",
          "u-two",
        ]);
        // Submitted in the order sent, so dependent transactions can rely on it
        expect(submitted).to.deep.equal(["one", "two"]);
      });

      const submit = (host: any, body: any) =>
        Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());
      const refused = async (body: any) => {
        const { host, pendingCalls } = makeHost({ replies: [] });
        let caught: any;
        await submit(host, body).catch((e: any) => (caught = e));
        expect(pendingCalls).to.have.length(0);
        return caught;
      };
      const answering = () => {
        const { host } = makeHost({ replies: [] });
        host.pending = (entry: any) => ok("umid-" + entry.$sigs.signer)();
        return host;
      };

      for (const $seq of [false, true]) {
        it(`gives an entry that is not a transaction its own answer${$seq ? " with $seq" : ""}`, async () => {
          const reply = await submit(answering(), {
            $seq,
            $multi: [tx({ $sigs: { signer: "one" } }), {}, null, tx({ $sigs: { signer: "two" } })],
          });
          expect(reply.statusCode).to.equal(200);
          expect(reply.content.map((c: any) => c.$umid)).to.deep.equal(["umid-one", "", "", "umid-two"]);
          expect(reply.content[1].$summary.errors).to.deep.equal(["Invalid Transaction"]);
          expect(reply.content[2].$summary.errors).to.deep.equal(["Invalid Transaction"]);
        });
      }

      it("gives an entry the node could not process the reason", async () => {
        const host = answering();
        const pending = host.pending;
        host.pending = (entry: any) =>
          entry.$sigs.signer === "one" ? Promise.reject(new Error("no worker")) : pending(entry);
        const reply = await submit(host, {
          $multi: [tx({ $sigs: { signer: "one" } }), tx({ $sigs: { signer: "two" } })],
        });
        expect(reply.content[0].$summary.errors).to.deep.equal(["no worker"]);
        expect(reply.content[1].$umid).to.equal("umid-two");
      });

      it("answers 400 when $multi is not an array", async () => {
        for (const $multi of [{ length: 2 }, "text", 3, true]) {
          expect(await refused({ $multi })).to.deep.equal({
            statusCode: 400,
            content: "$multi must be an array of transactions",
          });
        }
      });

      it("takes 100 transactions, and answers 400 above that", async () => {
        const batch = (n: number) => ({ $multi: Array.from({ length: n }, (_, i) => tx({ $sigs: { signer: `${i}` } })) });
        expect((await submit(answering(), batch(100))).content).to.have.length(100);
        expect(await refused(batch(101))).to.deep.equal({
          statusCode: 400,
          content: "$multi can hold at most 100 transactions, this one has 101",
        });
      });

      it("follows security.maxBatchTransactions", async () => {
        const before = ActiveOptions.get<any>("security", {});
        ActiveOptions.set("security", { ...before, maxBatchTransactions: 1 });
        try {
          expect((await refused({ $multi: [tx(), tx()] })).statusCode).to.equal(400);
        } finally {
          ActiveOptions.set("security", before);
        }
      });

      it("answers 400 when an entry is a batch itself", async () => {
        expect(await refused({ $multi: [tx(), { $multi: [tx()] }] })).to.deep.equal({
          statusCode: 400,
          content: "$multi cannot hold another $multi",
        });
      });

      it("answers an empty batch with an empty list", async () => {
        expect(await submit(answering(), { $multi: [] })).to.deep.equal({ statusCode: 200, content: [] });
      });
    });

    describe("a transaction always gets an answer", () => {
      const submit = (host: any, body: any) =>
        Endpoints.ExternalInitalise(host, body, "1.2.3.4", db());

      it("when a step on the way fails", async () => {
        const { host } = makeHost({ replies: [] }, { resentAs: async () => undefined, mayBeStored: () => { throw new Error("detail"); } });
        const body = tx();
        body.$tx.$expire = "2999-01-01T00:00:00.000Z";
        let caught: any;
        await submit(host, body).catch((e: any) => (caught = e));
        expect(caught).to.deep.equal({ statusCode: 500, content: { error: "Transaction could not be processed" } });
      });

      it("when cleaning up after it fails too", async () => {
        const { host } = makeHost(
          { replies: [() => Promise.reject(new Error("no worker"))] },
          { release: () => { throw new Error("release"); } }
        );
        let caught: any;
        await submit(host, tx()).catch((e: any) => (caught = e));
        expect(caught).to.deep.equal({ statusCode: 500, content: { error: "no worker" } });
      });

      const object = { toString: 1, valueOf: 1 };
      for (const [reason, over] of [
        ["Invalid $expire", { $expire: object }],
        ["Invalid $contract", { $contract: undefined }],
        ["Invalid $contract", { $contract: 5 }],
        ["Invalid $stream in $i", { $i: { signer: { $stream: object } } }],
        ["Invalid $stream in $o", { $o: { a: { $stream: object } } }],
      ] as [string, any][]) {
        it(`as a refusal: ${reason} (${JSON.stringify(over)})`, async () => {
          const { host, pendingCalls } = makeHost({ replies: [] });
          const reply = await submit(host, tx({ $tx: { ...tx().$tx, ...over } }));
          expect(reply.content.$summary.errors).to.deep.equal([reason]);
          expect(pendingCalls).to.have.length(0);
        });
      }

      const positionError = { vote: false, commit: false, error: "Stream Position Incorrect" };
      for (const [what, input] of [
        ["names no stream", "signer"],
        ["names a stream that cannot be looked up", "a".repeat(64)],
      ]) {
        it(`with the votes, when it ${what} and the nodes report a position error`, async () => {
          const body = { $tx: { $contract: "c", $i: { [input]: {} } }, $sigs: { [input]: "sig" } };
          const { host, released } = makeHost({
            replies: [
              async () => ({
                status: 200,
                data: { ...body, $umid: "u1", $nodes: { me: { ...positionError }, other: { ...positionError } } },
              }),
            ],
          }, { neighbourhood: { count: () => 2, keys: () => [], isMember: () => true, knockAll: async () => { throw new Error("no neighbourhood"); } } });
          const reply = await submit(host, body);
          expect(reply.statusCode).to.equal(200);
          expect(reply.content.$summary.errors).to.deep.equal([positionError.error, positionError.error]);
          expect(released).to.deep.equal([["u1"]]);
        });
      }
    });
  });

  describe("InternalInitalise", () => {
    const entry = (over: any = {}): any => ({
      $umid: "int-1",
      $tx: { $contract: "c" },
      $broadcast: true,
      ...over,
    });

    it("answers with the node's status and data and clears $spiRetry", async () => {
      const { host, pendingCalls, released } = makeHost({
        replies: [
          () => Promise.resolve({ status: 200, data: { $umid: "int-1", ok: 1 } }),
        ],
      });
      const e = entry({ $spiRetry: true });
      const reply = await Endpoints.InternalInitalise(host, e, "10.0.0.2");
      expect(reply).to.deep.equal({
        statusCode: 200,
        content: { $umid: "int-1", ok: 1 },
      });
      expect(e.$spiRetry).to.equal(false);
      // internal = true, forceRestart = false, isP2P = false, no requester
      expect(pendingCalls[0].rest).to.deep.equal([true, false, false, undefined]);
      // No votes to look at: locks are released
      expect(released).to.deep.equal([["int-1"]]);
    });

    it("keeps the locks when the node says not to release", async () => {
      const { host, released } = makeHost({
        replies: [
          () =>
            Promise.resolve({
              status: 200,
              dontRelease: true,
              data: { ok: 1 },
            }),
        ],
      });
      await Endpoints.InternalInitalise(host, entry(), "10.0.0.2");
      expect(released).to.deep.equal([]);
    });

    it("tells the pending call who sent the frame", async () => {
      const { host, pendingCalls } = makeHost({
        replies: [() => Promise.resolve({ status: 200, data: {} })],
      });
      await Endpoints.InternalInitalise(host, entry(), "10.0.0.2", false, true, "peer-ref");
      expect(pendingCalls[0].rest[3]).to.equal("peer-ref");
    });

    it("tells the pending call it came by P2P", async () => {
      const { host, pendingCalls } = makeHost({
        replies: [() => Promise.resolve({ status: 200, data: {} })],
      });
      await Endpoints.InternalInitalise(host, entry(), "10.0.0.2", false, true);
      expect(pendingCalls[0].rest[2]).to.equal(true);
    });

    it("releases the voted-on transaction when this node's own vote had no SPI error", async () => {
      const { host, released } = makeHost({
        replies: [voted({ me: { vote: true, commit: false } })],
      });
      const reply = await Endpoints.InternalInitalise(host, entry(), "10.0.0.2");
      expect(reply.statusCode).to.equal(200);
      expect(released).to.deep.equal([["int-1"]]);
    });

    it("releases and keeps the answer when this node's error is not a stream position error", async () => {
      const { host, released } = makeHost({
        replies: [
          voted({ me: { vote: false, commit: false, error: "Contract said no" } }),
        ],
      });
      const reply = await Endpoints.InternalInitalise(host, entry(), "10.0.0.2");
      expect(reply.content.$nodes.me.error).to.equal("Contract said no");
      expect(released).to.deep.equal([["int-1"]]);
    });

    it("answers 500 and releases (as owner) when the node cannot take the transaction", async () => {
      const { host, released } = makeHost({
        replies: [() => Promise.reject(new Error("boom"))],
      });
      const e = entry();
      let caught: any;
      await Endpoints.InternalInitalise(host, e, "10.0.0.2").catch(
        (x: any) => (caught = x)
      );
      expect(caught.statusCode).to.equal(500);
      expect(caught.content).to.be.an("error");
      expect(released).to.deep.equal([["int-1", e]]);
    });

    it("answers 400 for a message that is not a transaction, and takes one without $tx", async () => {
      const object = { toString: 1, valueOf: 1 };
      for (const [body, content] of [
        [null, "Invalid $umid"],
        [entry({ $umid: object }), "Invalid $umid"],
        [entry({ $tx: "text" }), "Invalid $tx"],
        [entry({ $tx: {} }), "Invalid $contract"],
        [entry({ $tx: { $contract: 5 } }), "Invalid $contract"],
        [entry({ $tx: { $contract: "c", $expire: object } }), "Invalid $expire"],
        [entry({ $tx: { $contract: "c", $i: { a: { $stream: object } } } }), "Invalid $stream in $i"],
      ] as [any, string][]) {
        const { host, pendingCalls } = makeHost({ replies: [] });
        let caught: any;
        await Endpoints.InternalInitalise(host, body, "10.0.0.2").catch((e: any) => (caught = e));
        expect(caught).to.deep.equal({ statusCode: 400, content });
        expect(pendingCalls).to.have.length(0);
      }
      const { host, pendingCalls } = makeHost({ replies: [() => Promise.resolve({ status: 200, data: {} })] });
      expect((await Endpoints.InternalInitalise(host, { $umid: "slim" }, "10.0.0.2")).statusCode).to.equal(200);
      expect(pendingCalls).to.have.length(1);
    });

    it("logs a repair that does not finish after the answer has gone", async () => {
      ActiveOptions.set("consensus", { reached: 66 });
      const { host } = makeHost(
        {
          replies: [
            voted(
              { me: { vote: false, commit: false, error: "Stream Position Incorrect" } },
              { $umid: "int-repair", $tx: { $contract: "c".repeat(64), $i: { ["s".repeat(64)]: {} }, $o: {} } }
            ),
          ],
        },
        { neighbourhood: { count: () => { throw new Error("no neighbourhood"); } } }
      );
      const logged: any[] = [];
      const error = ActiveLogger.error;
      (ActiveLogger as any).error = (...a: any[]) => logged.push(a[1]);
      try {
        const reply = await Endpoints.InternalInitalise(host, entry({ $umid: "int-repair" }), "10.0.0.2");
        expect(reply.statusCode).to.equal(200);
        await new Promise((r) => setTimeout(r, 600));
      } finally {
        (ActiveLogger as any).error = error;
        ActiveOptions.set("consensus", undefined);
      }
      expect(logged).to.include("SPI repair did not finish : int-repair");
    });

    it("asks the network about its streams, and gives up cleanly without enough answers, when a unanimous transaction hit a position error", async () => {
      ActiveOptions.set("consensus", { reached: 66 });
      const stream = "s".repeat(64);
      const asked: any[] = [];
      const { host } = makeHost(
        {
          replies: [
            voted(
              { me: { vote: false, commit: false, error: "Stream Position Incorrect" } },
              {
                $tx: { $contract: "c".repeat(64), $i: { [stream]: {} }, $o: {} },
              }
            ),
          ],
        },
        {
          neighbourhood: {
            count: () => 4,
            // Fewer answers than consensus needs: nothing is rewritten
            knockAll: async (path: string, body: any) => {
              asked.push([path, body]);
              return [];
            },
          },
        }
      );
      try {
        const reply = await Endpoints.InternalInitalise(
          host,
          entry({ $unanimous: true }),
          "10.0.0.2"
        );
        expect(reply.statusCode).to.equal(200);
        expect(asked).to.have.length(1);
        expect(asked[0][0]).to.equal("stream");
        // Asked about the stream, its :stream doc and the contract data
        expect(asked[0][1].$streams).to.have.members([
          stream,
          `${stream}:stream`,
          `${"c".repeat(64)}:data`,
        ]);
        expect(asked[0][1].$umid).to.equal("int-1");
      } finally {
        ActiveOptions.set("consensus", undefined);
      }
    });
  });

  describe("status", () => {
    const neighbour = (reference: string, over: any = {}) => ({
      reference,
      isHome: true,
      graceStop: false,
      ...over,
    });

    it("tells a live neighbour 200 and a stranger 403", async () => {
      const hood: any = { live: neighbour("live"), stopping: neighbour("stopping", { graceStop: true }) };
      const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
        neighbourhood: { get: (ref?: string) => (ref ? hood[ref] : hood), keys: () => Object.keys(hood) },
      };
      expect(await Endpoints.status(host, "live")).to.deep.equal({ statusCode: 200 });
      expect(await Endpoints.status(host, "stopping")).to.deep.equal({ statusCode: 403 });
      expect(await Endpoints.status(host, "stranger")).to.deep.equal({ statusCode: 403 });
    });

    it("asks for the ordering to be rebased after enough status pings, then starts counting again", async () => {
      const real = Maintain.rebaseNeighbourhood;
      let rebases = 0;
      Maintain.rebaseNeighbourhood = (() => rebases++) as any;
      const realThrottle = Endpoints.rebaseThrottle;
      Endpoints.rebaseThrottle = 0;
      ActiveOptions.set("rebaseThrottle", 2);
      const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
        neighbourhood: {
          get: (ref?: string) => (ref === "x" ? { reference: "x", isHome: true, graceStop: false } : undefined),
          keys: () => ["x"],
          checkFirewall: (addr: string, ref: string) => addr === "10.0.0.2" && ref === "x",
        },
      };
      try {
        await Endpoints.status(host, "x", undefined, "10.0.0.2");
        await Endpoints.status(host, "x", undefined, "10.0.0.2");
        expect(rebases).to.equal(0);
        // Claims from other addresses and unknown references do not count
        for (let i = 0; i < 5; i++) {
          await Endpoints.status(host, "x", undefined, "10.9.9.9");
          await Endpoints.status(host, "y", undefined, "10.0.0.2");
        }
        expect(rebases).to.equal(0);
        expect(Endpoints.rebaseThrottle).to.equal(2);
        await Endpoints.status(host, "x", undefined, "10.0.0.2");
        expect(rebases).to.equal(1);
        expect(Endpoints.rebaseThrottle).to.equal(0);
      } finally {
        Maintain.rebaseNeighbourhood = real;
        Endpoints.rebaseThrottle = realThrottle;
        ActiveOptions.set("rebaseThrottle", undefined);
      }
    });

    it("gives an anonymous caller the node's identity and the neighbours still serving", async () => {
      Home.left = { reference: "L" } as any;
      Home.right = { reference: "R" } as any;
      Home.publicPem = "PEM";
      const hood: any = {
        a: neighbour("a"),
        b: neighbour("b", { isHome: false }),
        c: neighbour("c", { graceStop: true }),
      };
      const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
        reference: "me",
        getStatus: () => "STATUS",
        neighbourhood: { get: () => hood, keys: () => Object.keys(hood) },
        txCounters: new TxCounters(),
      };
      host.txCounters.note("committed");
      host.unattributedRejections = 2;
      // A caller from this machine gets the detail: counts, and since
      const reply = await Endpoints.status(host, "NA", undefined, "127.0.0.1");
      expect(reply.statusCode).to.equal(200);
      const { node, quorum, pending, transactions, unattributedRejections, unhandledRejections, ...content } = reply.content;
      expect(transactions.sinceStart).to.deep.equal({ committed: 1, failed: 0, refused: 0, missed: 0 });
      expect(unattributedRejections).to.equal(2);
      expect(unhandledRejections).to.equal(0);
      expect(node).to.have.all.keys("chain", "build", "version", "uptimeSeconds");
      expect(quorum).to.have.all.keys("configured", "home", "needed", "reached");
      expect(pending).to.equal(0);
      const { knocks, ...rest } = content.neighbourhood;
      expect(knocks).to.have.all.keys("sent", "received");
      expect(knocks.sent).to.be.a("number");
      expect(knocks.received).to.be.a("number");
      expect({ ...content, neighbourhood: rest }).to.deep.equal({
        status: "STATUS",
        reference: "me",
        left: "L",
        right: "R",
        neighbourhood: {
          // A neighbour that carries no state yet reads as home or unknown
          neighbours: {
            a: { isHome: true, state: "home", since: undefined, p2p: "off" },
            b: { isHome: false, state: "unknown", since: undefined, p2p: "off" },
          },
        },
        pem: "PEM",
      });
      // Anyone else gets only whether each is home, and the state
      const anon = await Endpoints.status(host, "NA", undefined, "203.0.113.9");
      expect(anon.content).to.not.have.any.keys("node", "quorum", "pending", "transactions", "unattributedRejections");
      expect(anon.content.neighbourhood).to.deep.equal({
        neighbours: {
          a: { isHome: true, state: "home" },
          b: { isHome: false, state: "unknown" },
        },
      });
    });
  });

  describe("all / umid", () => {
    it("lists the stream ids and revisions, leaving out volatile documents", async () => {
      const options: any[] = [];
      const reply = await Endpoints.all({
        allDocs: async (o: any) => {
          options.push(o);
          return {
            rows: [
              { id: "a", value: { rev: "1-x" } },
              { id: "a:volatile", value: { rev: "1-y" } },
              { id: "b:stream", value: { rev: "2-z" } },
            ],
          };
        },
      } as any);
      expect(options).to.deep.equal([{ limit: 500 }]);
      expect(reply).to.deep.equal({
        statusCode: 200,
        content: [
          { id: "a", rev: "1-x" },
          { id: "b:stream", rev: "2-z" },
        ],
      });
    });

    it("pages from a start key, skipping the row the caller already has", async () => {
      const options: any[] = [];
      await Endpoints.all(
        {
          allDocs: async (o: any) => (options.push(o), { rows: [] }),
        } as any,
        "k"
      );
      expect(options).to.deep.equal([{ limit: 500, startkey: "k", skip: 1 }]);
    });

    it("answers { error: 3 } when the database cannot be read", async () => {
      let caught: any;
      await Endpoints.all({
        allDocs: () => Promise.reject(new Error("x")),
      } as any).catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({ error: 3 });
    });

    it("fetches the umid document", async () => {
      const asked: string[] = [];
      const reply = await Endpoints.umid(
        { get: async (id: string) => (asked.push(id), { _id: id }) } as any,
        "abc"
      );
      expect(asked).to.deep.equal(["abc:umid"]);
      expect(reply).to.deep.equal({ statusCode: 200, content: { _id: "abc:umid" } });
    });

    it("answers { error: 2 } for a umid it does not hold", async () => {
      let caught: any;
      await Endpoints.umid({
        get: () => Promise.reject(new Error("missing")),
      } as any, "abc").catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({ error: 2 });
    });
  });

  describe("ExternalEncrypt (deprecated)", () => {
    it("insists on the encrypt header", async () => {
      let caught: any;
      await Endpoints.ExternalEncrypt({} as any, {}, false, {} as any).catch(
        (e: any) => (caught = e)
      );
      expect(caught).to.deep.equal({
        statusCode: 500,
        content: "Must be sent over X-Activeledger-Encrypt",
      });
    });
  });

  describe("postConvertor", () => {
    beforeEach(() => Endpoints.resetDecryptLimit());
    const host = (over: any = {}): any => ({
      reference: "me",
      decrypt: (s: string) => s,
      neighbourhood: {
        get: () => ({ verifySignature: () => true }),
      },
      ...over,
    });

    it("parses a plain JSON body", async () => {
      const out = await Endpoints.postConvertor(host(), '{"a":1}', false);
      expect(out).to.deep.equal({ body: { a: 1 } });
    });

    it("gives the same result for a big body on the direct route as on the general one", async () => {
      const big = JSON.stringify({ $tx: { pad: "é\u2603 ".repeat(20000), n: [1, 2, { x: null }] } });
      const direct = await Endpoints.postConvertor(host(), big, false);
      // Buffer input never takes the direct route
      const general = await Endpoints.postConvertor(host(), Buffer.from(big), false);
      expect(direct).to.deep.equal(general);
      expect(direct.body.$tx.n).to.deep.equal([1, 2, { x: null }]);
    });

    it("falls back to the general route when a big body is not valid JSON", async () => {
      let caught: any;
      try {
        await Endpoints.postConvertor(host(), "{" + "x".repeat(20000), false);
      } catch (e) {
        caught = e;
      }
      expect(caught.statusCode).to.equal(500);
    });

    it("parses a Buffer body too", async () => {
      const out = await Endpoints.postConvertor(host(), Buffer.from('{"a":2}'), false);
      expect(out).to.deep.equal({ body: { a: 2 } });
    });

    it("answers 500 for a body that is not JSON", async () => {
      let caught: any;
      await Endpoints.postConvertor(host(), "{nope", false).catch(
        (e: any) => (caught = e)
      );
      expect(caught).to.deep.equal({
        statusCode: 500,
        content: "Deserialization Error",
      });
    });

    it("answers 500 for an encrypted body that cannot be decrypted", async () => {
      let caught: any;
      await Endpoints.postConvertor(
        host({
          decrypt: () => {
            throw new Error("bad key");
          },
        }),
        "garbage",
        true
      ).catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({
        statusCode: 500,
        content: "Decryption Error",
      });
    });

    it("decrypts an encrypted body", async () => {
      const plain = Buffer.from('{"decrypted":true}').toString("base64");
      const out = await Endpoints.postConvertor(
        host({ decrypt: (s: string) => (s === "cipher" ? plain : "") }),
        "cipher",
        true
      );
      expect(out).to.deep.equal({ body: { decrypted: true } });
    });

    const packet = (over: any = {}) =>
      JSON.stringify({
        $neighbour: { reference: "peer", signature: "sig" },
        $packet: { inner: 1 },
        ...over,
      });

    it("unwraps a neighbour packet whose signature verifies, naming who it is from", async () => {
      const verified: any[] = [];
      const out = await Endpoints.postConvertor(
        host({
          neighbourhood: {
            get: (ref: string) => ({
              verifySignature: (sig: string, p: any) => (
                verified.push([ref, sig, p]), true
              ),
            }),
          },
        }),
        packet(),
        false
      );
      expect(out).to.deep.equal({ from: "peer", body: { inner: 1 } });
      expect(verified).to.deep.equal([["peer", "sig", { inner: 1 }]]);
    });

    it("answers 500 for a neighbour packet whose signature does not verify", async () => {
      let caught: any;
      await Endpoints.postConvertor(
        host({
          neighbourhood: { get: () => ({ verifySignature: () => false }) },
        }),
        packet(),
        false
      ).catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({
        statusCode: 500,
        content: "Security Challenge Failure",
      });
    });

    it("decrypts a neighbour packet marked $enc, but not one from itself", async () => {
      const inner = Buffer.from('{"secret":1}').toString("base64");
      const decrypted: string[] = [];
      const h = host({
        decrypt: (s: string) => (decrypted.push(s), inner),
      });
      const fromPeer = await Endpoints.postConvertor(
        h,
        packet({ $enc: true, $packet: "ciphertext", $neighbour: { reference: "peer" } }),
        false
      );
      expect(fromPeer).to.deep.equal({ from: "peer", body: { secret: 1 } });
      expect(decrypted).to.deep.equal(["ciphertext"]);

      const fromSelf = await Endpoints.postConvertor(
        h,
        packet({ $enc: true, $packet: { plain: 1 }, $neighbour: { reference: "me" } }),
        false
      );
      expect(fromSelf).to.deep.equal({ from: "me", body: { plain: 1 } });
      expect(decrypted).to.have.length(1);
    });

    it("insists on a valid signature when signedConsensus is configured", async () => {
      ActiveOptions.set("security", { signedConsensus: true });
      try {
        let caught: any;
        await Endpoints.postConvertor(
          host({
            neighbourhood: { get: () => ({ verifySignature: () => false }) },
          }),
          packet({ $neighbour: { reference: "peer" } }),
          false
        ).catch((e: any) => (caught = e));
        expect(caught.content).to.equal("Security Challenge Failure");
      } finally {
        ActiveOptions.set("security", undefined);
      }
    });
  });
});
