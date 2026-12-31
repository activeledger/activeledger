import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveClone } from "@activeledger/activeutilities";
import { ActiveCrypto } from "../packages/crypto/src";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { RecentCommits } from "../packages/network/src/network/recentcommits";
import { Host } from "../packages/network/src/network/host";
import { recordFailed } from "../packages/network/src/network/hybridApi";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { computeUmid } from "../packages/hybrid/src/submit";
import { answersForId, backfillUmid, idCheckMode } from "../packages/activesync/src/umid";
import { validateConfig } from "../packages/activeledger/src/cli/configcheck";
import { AT, SUBMISSIONS, sendEntries } from "./helpers/entry-ids";

const { TransactionId } = ActiveCrypto;
const BUILD = TransactionId.DERIVED_BUILD;
const sha = (s: string) => ActiveCrypto.Hash.getHash(s);
const iso = (ms: number) => new Date(ms).toISOString();
const modules = { Endpoints, Home, ActiveOptions };
const S = "5a".repeat(32);

/** An entry as another node sends it, under the id of its content */
const received = (over: any = {}, expire = true, now = Date.now()): any => {
  const entry: any = {
    $tx: { $namespace: "ns", $contract: "c", $i: { [S]: {} }, $o: {}, ...(expire ? { $expire: iso(now + 60_000) } : {}) },
    $sigs: { [S]: "sig" },
    $datetime: iso(now),
    $origin: "them",
    $broadcast: true,
    $nodes: {},
    ...over,
  };
  entry.$umid ??= TransactionId.derive(entry);
  return entry;
};
const resent = (attempt: number, over: any = {}, expire = true): any => {
  const entry = received(over, expire);
  entry.$replaces = entry.$umid;
  entry.$attempt = attempt;
  entry.$umid = TransactionId.derive(entry);
  return entry;
};

describe("Transaction id worked out from the transaction (build 51370)", () => {
  let warnings: string[];
  const realWarn = ActiveLogger.warn;
  const realBuild = ActiveOptions.get("build", 0);
  const realSecurity = ActiveOptions.get("security", {});
  const set = (build: number, check?: string, more: any = {}) => {
    ActiveOptions.set("build", build);
    ActiveOptions.set("security", { ...(check ? { transactionIdCheck: check } : {}), ...more });
  };
  const idLines = () => warnings.filter((w) => w.startsWith("Transaction id check"));
  beforeEach(() => {
    warnings = [];
    (ActiveLogger as any).warn = (...a: any[]) => warnings.push(a.map(String).join(" "));
  });
  afterEach(() => {
    (ActiveLogger as any).warn = realWarn;
    ActiveOptions.set("build", realBuild);
    ActiveOptions.set("security", realSecurity);
  });

  describe("the level", () => {
    it("is above the contract rules and below the levels kept for later", () => {
      expect(BUILD).to.equal(51370);
      expect(require("../packages/activeledger/src/default.config.json").build).to.equal(BUILD);
    });

    it("is off below it, only logs from it, and enforces when told to", () => {
      expect(idCheckMode(BUILD - 1, { transactionIdCheck: "enforce" })).to.equal(undefined);
      expect(idCheckMode(BUILD, undefined)).to.equal("log");
      expect(idCheckMode(BUILD, { transactionIdCheck: "log" })).to.equal("log");
      expect(idCheckMode(BUILD, { transactionIdCheck: true })).to.equal("log");
      expect(idCheckMode(BUILD, { transactionIdCheck: "enforce" })).to.equal("enforce");
      expect(idCheckMode(51400, { transactionIdCheck: "enforce" })).to.equal("enforce");
    });
  });

  describe("derive", () => {
    it("with an $expire is the hash of $tx, the id a client and a hybrid already know", () => {
      const e = received();
      expect(e.$umid).to.equal(sha(JSON.stringify(e.$tx)));
      ActiveOptions.set("build", BUILD);
      expect(computeUmid({ $tx: e.$tx, $sigs: e.$sigs, $relay: { key: "k" } })).to.equal(e.$umid);
    });

    it("without one covers the time, the signatures and $tx", () => {
      const e = received({ $datetime: iso(AT) }, false);
      expect(e.$umid).to.equal(sha(`al:dt|2027-01-15T10:20:30.456Z|[["${S}","sig"]]|${JSON.stringify(e.$tx)}`));
      const other = (over: any) => TransactionId.derive({ ...e, ...over });
      expect(other({ $datetime: iso(AT + 1) })).to.not.equal(e.$umid);
      expect(other({ $sigs: { [S]: "sig2" } })).to.not.equal(e.$umid);
      expect(other({ $tx: { ...e.$tx, $o: { a: {} } } })).to.not.equal(e.$umid);
    });

    it("reads a time the same as a Date, as JSON writes it, and as a number", () => {
      const e = received({ $datetime: new Date(AT) }, false);
      expect(TransactionId.derive({ ...e, $datetime: iso(AT) })).to.equal(e.$umid);
      expect(TransactionId.derive({ ...e, $datetime: AT })).to.equal(e.$umid);
    });

    it("reads $sigs the same in any order, and once a check has filed a signature under its authority", () => {
      for (const make of [(sigs: any) => received({ $datetime: iso(AT), $sigs: sigs }, false), (sigs: any) => resent(1, { $sigs: sigs, $datetime: iso(AT), $tx: { $expire: iso(AT + 1) } })]) {
        const id = make({ a: "1", b: "2" }).$umid;
        expect(make({ b: "2", a: "1" }).$umid).to.equal(id);
        expect(make({ a: { hash: "1" }, b: "2" }).$umid).to.equal(id);
        expect(make({ a: "2", b: "1" }).$umid).to.not.equal(id);
      }
      expect(received({ $datetime: iso(AT), $sigs: { a: { x: "1", y: "2" } } }, false).$umid).to.equal(received({ $datetime: iso(AT), $sigs: { a: { y: "2", x: "1" } } }, false).$umid);
    });

    it("gives each attempt its own id, a resend per entry node and one with other signatures the same through any", () => {
      const first = "f".repeat(64);
      const e = { $sigs: { a: "1" }, $origin: "n1", $tx: {} };
      expect(TransactionId.again(first, { ...e, $attempt: 0 })).to.equal(sha(`al:re|${first}|0||[["a","1"]]`));
      expect(TransactionId.again(first, { ...e, $attempt: 2 })).to.equal(sha(`al:re|${first}|2|n1|[["a","1"]]`));
      expect(TransactionId.again(first, { ...e, $attempt: 0, $origin: "n2" })).to.equal(TransactionId.again(first, { ...e, $attempt: 0 }));
      expect(TransactionId.again(first, { ...e, $attempt: 1, $origin: "n2" })).to.not.equal(TransactionId.again(first, { ...e, $attempt: 1 }));
      expect(TransactionId.again(first, { ...e, $attempt: 0, $sigs: { a: "2" } })).to.not.equal(TransactionId.again(first, { ...e, $attempt: 0 }));
    });
  });

  describe("problem", () => {
    it("is none for every kind of transaction under its own id", () => {
      for (const e of [received(), received({}, false), resent(0), resent(1), resent(12), resent(1, {}, false)]) {
        expect(TransactionId.problem(e)).to.equal(undefined);
      }
    });

    it("is found when any part the id covers is not the one it was made from", () => {
      for (const [what, e] of Object.entries<any>({
        "$tx, with $expire": { ...received(), $tx: { ...received().$tx, $o: { x: 1 } } },
        "$tx, without": { ...received({}, false), $tx: { a: 1 } },
        "$datetime": { ...received({}, false), $datetime: iso(AT) },
        "$sigs": { ...received({}, false), $sigs: { [S]: "z" } },
        "the id": { ...received(), $umid: "a".repeat(64) },
        "the attempt": { ...resent(1), $attempt: 2 },
        "the node resending": { ...resent(1), $origin: "other" },
        "the first id": { ...resent(1), $replaces: "a".repeat(64) },
        "no attempt": { ...resent(1), $attempt: undefined },
        "no first id": { ...resent(1), $replaces: undefined },
        "$tx of a resend": { ...resent(1), $tx: received({ $datetime: iso(AT) }, true, AT).$tx },
      })) {
        expect(TransactionId.problem(e), what).to.be.a("string");
      }
    });

    it("takes only a whole number from 0 as an attempt, also when the id was made with it", () => {
      for (const attempt of [-1, 1.5, "1", null, NaN, {}, 2 ** 60]) {
        expect(TransactionId.problem(resent(attempt as any)), String(attempt)).to.equal("it replaces an id without a valid $attempt");
      }
    });

    it("never throws", () => {
      const cyclic: any = { $expire: 1 };
      cyclic.self = cyclic;
      for (const e of [{}, { $tx: null }, { $tx: cyclic }, { $tx: {}, $datetime: "never" }, { $tx: {} }] as any[]) {
        expect(TransactionId.problem(e)).to.equal("its id could not be worked out");
      }
    });
  });

  describe("carried between nodes", () => {
    it("comes out the same through every way an entry travels", async () => {
      const text = ["", "plain", "\u00e9\u4e16\ud83d\ude00", "\u2028\u0000\"\\", "x".repeat(5000), "\u4e16".repeat(400), "__p"];
      let seed = 7;
      const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      const value = (depth: number): any => {
        const kind = next(depth > 3 ? 5 : 7);
        if (kind === 0) return text[next(text.length)];
        if (kind === 1) return [0, -0, 1, -1, 255, 65536, 2 ** 31, 2 ** 32 + 1, 2 ** 53, 1e21, 1e-7, 0.1, -12345.678, 1.5e300][next(14)];
        if (kind === 2) return [true, false, null][next(3)];
        if (kind === 3) return iso(AT + next(1000000));
        if (kind === 4) return next(1e9);
        if (kind === 5) return Array.from({ length: next(5) }, () => value(depth + 1));
        return Object.fromEntries(Array.from({ length: next(6) }, () => [["10", "2", "b", "a", "\u00e9", "$x", "constructor"][next(7)], value(depth + 1)]));
      };
      for (let i = 0; i < 300; i++) {
        // As a client's JSON is read
        const $tx = JSON.parse(JSON.stringify({ $namespace: "ns", $o: value(0), $i: value(0), ...(i % 2 ? { $expire: iso(AT) } : {}) }));
        const e = received({ $tx, $datetime: new Date(AT), ...(i % 3 ? {} : { $attempt: 1 }) });
        if (e.$attempt) (e.$replaces = TransactionId.derive({ ...e, $attempt: undefined })), (e.$umid = TransactionId.derive(e));
        const trips: any[] = [JSON.parse(JSON.stringify(e))];
        for (const plainMaps of [true, false]) {
          for (const compressionThreshold of [10, 1e9]) trips.push(await ActiveClone.deserialize(await ActiveClone.serialize(e, { plainMaps, compressionThreshold, enableCompression: true })));
        }
        for (const [t, trip] of trips.entries()) expect(TransactionId.problem(trip), `${i} trip ${t} ${JSON.stringify($tx).slice(0, 200)}`).to.equal(undefined);
      }
    });
  });

  describe("the entry node", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/entry-ids.json"), "utf8"));

    // tests/fixtures/entry-ids.json was written by the code of release 5.20.2
    for (const build of Object.keys(golden)) {
      it(`sends on at build ${build} exactly what 5.20.2 sends, byte for byte`, async () => {
        for (const name of Object.keys(SUBMISSIONS)) {
          const sent = await sendEntries(modules, Number(build), SUBMISSIONS[name], 2);
          expect(sent.map((e) => e.$umid.slice(0, 16)), name).to.deep.equal(golden[build][name].ids);
          expect(sha(JSON.stringify(sent)).slice(0, 16), name).to.equal(golden[build][name].entries);
        }
      }).timeout(30000);
    }

    it("gives every submission and every resend an id the other nodes can work out", async () => {
      for (const name of Object.keys(SUBMISSIONS)) {
        const sent = await sendEntries(modules, BUILD, SUBMISSIONS[name], 2);
        expect(sent.map((e) => TransactionId.problem(e)), name).to.deep.equal([undefined, undefined, undefined]);
        expect(new Set(sent.map((e) => e.$umid)).size, name).to.equal(3);
        expect(sent.map((e) => e.$attempt), name).to.deep.equal([undefined, 1, 2]);
        expect(sent.map((e) => e.$replaces), name).to.deep.equal([undefined, sent[0].$umid, sent[0].$umid]);
      }
    }).timeout(30000);

    it("keeps the id a client works out for a transaction with an $expire", async () => {
      const [e] = await sendEntries(modules, BUILD, SUBMISSIONS["with $expire"]);
      expect(e.$umid).to.equal(sha(JSON.stringify(SUBMISSIONS["with $expire"].$tx)));
    });

    it("gives one sent again with other signatures, and its resends, ids the other nodes can work out", async () => {
      const body = SUBMISSIONS["with $expire"];
      const first = sha(JSON.stringify(body.$tx));
      const waiting = { ...body, $sigs: { [S]: "other" }, $nodes: { me: { vote: false, commit: false, error: "Input Signature Incorrect" } } };
      const sent = await sendEntries(modules, BUILD, body, 1, { inFlight: (id: string) => (id === first ? waiting : undefined) });
      expect(sent.map((e) => [e.$replaces, e.$attempt])).to.deep.equal([[first, 0], [first, 1]]);
      expect(sent.map((e) => TransactionId.problem(e))).to.deep.equal([undefined, undefined]);
    });

    it("holds a hybrid's $relay to the id the hybrid gave the transaction, also when its own id is another", async () => {
      const { computeUmid } = await import("../packages/hybrid/src/submit");
      const real = Endpoints.verifyRelay;
      const asked: string[] = [];
      (Endpoints as any).verifyRelay = async (_db: any, relay: any, umid: string) => (asked.push(umid), umid === relay.sig ? relay : undefined);
      try {
        // A client's $attempt counts for neither
        const body: any = { ...SUBMISSIONS["with $expire"], $attempt: 7 };
        set(BUILD);
        const signed = computeUmid(body);
        const relayed = { ...body, $relay: { key: "k", sig: signed } };
        const waiting = { ...body, $sigs: { [S]: "other" }, $nodes: { me: { vote: false, commit: false, error: "Input Signature Incorrect" } } };
        const inFlight = (id: string) => (id === signed ? waiting : undefined);
        const [first] = await sendEntries(modules, BUILD, relayed);
        expect([first.$umid, first.$attempt, first.$relay]).to.deep.equal([signed, undefined, relayed.$relay]);
        const again = await sendEntries(modules, BUILD, relayed, 1, { inFlight });
        expect(again.map((e) => [e.$replaces, e.$attempt, e.$relay])).to.deep.equal([[signed, 0, relayed.$relay], [signed, 1, relayed.$relay]]);
        // Below the level as 5.20.2: held to the new id
        asked.length = 0;
        const [before] = await sendEntries(modules, BUILD - 1, relayed, 0, { inFlight });
        expect([asked, before.$relay]).to.deep.equal([[before.$umid], undefined]);
      } finally {
        (Endpoints as any).verifyRelay = real;
      }
    });

    it("below the level gives one sent again with other signatures the id 5.20.2 gives it", async () => {
      const body = SUBMISSIONS["with $expire"];
      const first = sha(JSON.stringify(body.$tx));
      const waiting = { ...body, $sigs: { [S]: "other" }, $nodes: { me: { vote: false, commit: false, error: "Input Signature Incorrect" } } };
      const [e] = await sendEntries(modules, BUILD - 1, body, 0, { inFlight: (id: string) => (id === first ? waiting : undefined) });
      expect(e.$umid).to.equal(sha(`${first}:${JSON.stringify(body.$sigs)}`));
      expect(e.$replaces).to.equal(first);
      expect("$attempt" in e).to.equal(false);
    });

    it("notes the first id of a resend as it always has", () => {
      set(BUILD);
      const noted: any[] = [];
      const e = received();
      const first = e.$umid;
      (Endpoints as any).resendUmid({ rememberResent: (...a: any[]) => noted.push(a) }, e, 5);
      expect(noted).to.deep.equal([[first, e.$umid, e.$tx.$expire]]);
    });
  });

  describe("a receiving node", () => {
    const bare = (extra: any = {}): any =>
      Object.assign(Object.create(Host.prototype), {
        reference: "me",
        host: "1.1.1.1:5260",
        processPending: {},
        queued: [] as any[],
        processQueue(entry: any) {
          this.queued.push(entry);
        },
        broadcast: () => undefined,
        release: () => undefined,
        dbConnection: { exists: async () => false, get: async () => ({ notFound: true, code: "LEVEL_NOT_FOUND" }) },
        resentAs: async () => undefined,
        neighbourhood: { exists: () => true, isMember: () => true, checkFirewall: () => true },
        ...extra,
      });
    const settle = () => new Promise((r) => setTimeout(r, 15));
    const give = async (host: any, entry: any, { internal = true, restart = false, p2p = false } = {}) => {
      let reply: any;
      void host.pending(entry, "2.2.2.2", internal, restart, p2p, "them").then((r: any) => (reply = r), (e: any) => (reply = { rejected: e }));
      await settle();
      return reply;
    };
    const wrong = (over: any = {}, expire = true) => received({ $umid: "a".repeat(64), ...over }, expire);

    it("takes every honest kind of transaction with the check enforced, and logs nothing", async () => {
      set(BUILD, "enforce");
      for (const e of [
        received(), received({}, false), resent(0), resent(1), resent(3, {}, false),
        received({ $broadcast: false, $territoriality: "them" }), resent(1, { $broadcast: undefined, $territoriality: "them" }, false),
        received({ $leaderOk: true, $origin: "me" }), received({ $selfsign: true, $sigs: { label: "s" } }, false),
        // The ring passes a checked signature on under its authority
        { ...received({ $broadcast: false }, false), $sigs: { [S]: { hash: "sig" } } },
      ]) {
        const host = bare();
        await give(host, e);
        expect(host.queued, JSON.stringify(e)).to.have.length(1);
        expect(host.processPending[e.$umid].entry).to.equal(e);
      }
      expect(idLines()).to.deep.equal([]);
    });

    for (const p2p of [false, true]) {
      it(`refuses one broadcast (${p2p ? "P2P" : "HTTP"}) under another id, without a record`, async () => {
        set(BUILD, "enforce");
        for (const expire of [true, false]) {
          const host = bare();
          expect(await give(host, wrong({}, expire), { p2p })).to.deep.equal({ status: 200, data: { ok: true }, dontRelease: true });
          expect(host.processPending).to.deep.equal({});
          expect(host.queued).to.deep.equal([]);
          expect(idLines()).to.have.length(1);
          warnings = [];
        }
      });
    }

    it("refuses a leader transaction under another id, without a record", async () => {
      set(BUILD, "enforce");
      const host = bare({ tMap: [] });
      await give(host, wrong({ $leaderOk: true }));
      expect(host.processPending).to.deep.equal({});
    });

    /** The node after this one, and what it was sent */
    const withRight = async (right: any, run: (sent: any[]) => Promise<void>) => {
      const real = Object.getOwnPropertyDescriptor(Home, "right");
      const sent: any[] = [];
      Object.defineProperty(Home, "right", {
        configurable: true,
        writable: true,
        value: { reference: "next", knock: async (path: string, e: any) => (sent.push([path, JSON.parse(JSON.stringify(e.$nodes))]), right(e)) },
      });
      try {
        await run(sent);
      } finally {
        if (real) Object.defineProperty(Home, "right", real);
        else delete (Home as any).right;
      }
    };
    const NO = { vote: false, commit: false, error: "Transaction id not accepted, its id is not the id of its content" };
    const YES = { vote: true, commit: false };

    it("passes one on the ring on with this node's no, and answers with every vote", async () => {
      set(BUILD, "enforce");
      const ring = (over: any = {}) => wrong({ $broadcast: false, $nodes: { them: YES }, ...over });
      await withRight((e: any) => ({ data: { ...e, $nodes: { ...e.$nodes, next: YES } } }), async (sent) => {
        const host = bare();
        const reply = await give(host, ring());
        expect(sent).to.deep.equal([["init-legacy", { them: YES, me: NO }]]);
        expect(reply.data.$nodes).to.deep.equal({ them: YES, me: NO, next: YES });
        expect(reply.dontRelease).to.equal(true);
        expect(host.processPending).to.deep.equal({});
        // Not past the entry node, nor round again
        sent.length = 0;
        expect((await give(host, ring({ $origin: "next" }))).data.$nodes).to.deep.equal({ them: YES, me: NO });
        expect((await give(host, ring({ $nodes: { next: YES } }))).data.$nodes).to.deep.equal({ next: YES, me: NO });
        expect(sent).to.deep.equal([]);
      });
      // Only votes of nodes in the neighbourhood that are not held yet, and nothing else, from the answer
      await withRight(() => ({ data: { $umid: "other", extra: 1, $nodes: { them: NO, me: YES, next: YES, unknown: YES } } }), async () => {
        const reply = await give(bare({ neighbourhood: { isMember: (ref: string) => ref !== "unknown" } }), ring());
        expect(reply.data.$nodes).to.deep.equal({ them: YES, me: NO, next: YES });
        expect(reply.data.$umid).to.equal("a".repeat(64));
        expect(reply.data).to.not.have.property("extra");
      });
      // Asked three times, a second apart
      const real = global.setTimeout;
      (global as any).setTimeout = (fn: () => void, ms: number) => real(fn, ms === 1000 ? 0 : ms);
      try {
        await withRight(() => { throw new Error("away"); }, async (sent) => {
          const host = bare();
          let reply: any;
          void host.pending(ring(), "2.2.2.2", true, false, false, "them").then((r: any) => (reply = r));
          await new Promise((r) => real(r, 50));
          expect(reply.data.$nodes).to.deep.equal({ them: YES, me: NO });
          expect(sent).to.have.length(3);
        });
      } finally {
        global.setTimeout = real;
      }
    });

    it("answers the node that asked in a broadcast with an explicit no, and only that one", async () => {
      set(BUILD, "enforce");
      const sent: any[] = [];
      const neighbourhood = {
        isMember: () => true, checkFirewall: () => true,
        get: (reference: string) => ({ reference, isHome: true, knock: async (...a: any[]) => sent.push([reference, ...a]) }),
      };
      for (const over of [{}, { $unanimous: true }]) {
        sent.length = 0;
        const host = bare({ neighbourhood });
        await give(host, wrong({ $nodes: { them: YES }, ...over }));
        expect(sent).to.deep.equal([["them", "init", { $umid: "a".repeat(64), $broadcast: true, $nodes: { me: NO }, $$noreply: true }, false, 0, true]]);
        expect(host.processPending).to.deep.equal({});
        // Nobody asked, or it is not known who
        await give(host, wrong({ $nodes: { them: YES }, $$noreply: true, ...over }));
        await give(host, wrong({ $nodes: {}, ...over }));
        expect(sent).to.have.length(1);
      }
      // One known as committed is answered the same way
      const asked: any[] = [];
      const host = bare({ broadcast: (...a: any[]) => asked.push(a), neighbourhood, dbConnection: { get: async (id: string) => ({ _id: id }) } });
      const e = received({ $nodes: { them: YES } });
      await give(host, e);
      expect(asked).to.deep.equal([[e.$umid, false, true, ["them"]]]);
    });

    it("passes one that was committed before on the ring too", async () => {
      set(BUILD, "enforce");
      await withRight((e: any) => ({ data: { ...e, $nodes: { ...e.$nodes, next: YES } } }), async (sent) => {
        const e = received({ $broadcast: false });
        const reply = await give(bare({ dbConnection: { get: async (id: string) => ({ _id: id }) } }), e);
        expect(sent).to.have.length(1);
        expect(reply.data.$nodes).to.deep.equal({ me: { vote: false, commit: false, error: `Transaction Exists : ${e.$umid}` }, next: YES });
      });
    });

    describe("one committed under another of its ids while it waited for its streams", () => {
      const working = (extra: any = {}) => {
        const ran: string[] = [];
        const told: any[] = [];
        const host = bare({
          busyLocksQueue: { internal: [], external: [] },
          getRobin: () => ({ pid: 1, send: (m: any) => ran.push(m.entry.$umid) }),
          broadcast: (umid: string, ...a: any[]) => told.push([umid, ...a]),
          scheduleQueueRecheck: () => undefined,
          spiFromOwnFailure: () => undefined,
          // release() leaves a timer that calls this a minute later
          destroy: () => undefined,
          ran,
          told,
          ...extra,
        });
        delete host.processQueue;
        delete host.release;
        return host;
      };
      const pair = (expire: boolean, over: any = {}) => {
        const first = received(over, expire);
        const again = (attempt: number, node: string) => {
          const e: any = { ...first, $replaces: first.$umid, $attempt: attempt, $origin: node, $nodes: {} };
          e.$umid = TransactionId.derive(e);
          return e;
        };
        return [first, again(1, "x"), again(2, "x"), again(1, "y")];
      };
      const commit = (host: any, e: any) => {
        host.processPending[e.$umid].entry.$nodes = { me: { vote: true, commit: true } };
        host.noteCommitted(host.processPending[e.$umid].entry);
        host.release(e.$umid);
      };
      let realHome: any;
      before(() => {
        realHome = Home.reference;
        Home.reference = "me";
      });
      after(() => {
        Home.reference = realHome;
      });

      it("has the self repair check run for it when enforced, as the others may commit it", async () => {
        for (const mode of ["enforce", undefined]) {
          set(BUILD, mode);
          const checked: any[] = [];
          const host = working({ spiFromOwnFailure: (e: any) => checked.push([e.$umid, e.$nodes.me.error]) });
          const [, one, two] = pair(true);
          await give(host, one);
          await give(host, two);
          commit(host, one);
          await new Promise((r) => setTimeout(r, 30));
          expect(checked).to.deep.equal(mode ? [[two.$umid, `Transaction Exists : ${one.$umid}`]] : []);
          if (!mode) commit(host, two);
        }
      });

      it("does not run it with the check enforced, and only logs it at log", async () => {
        for (const expire of [true, false]) {
          for (const [a, b] of [[1, 2], [1, 3], [0, 1], [1, 0]]) {
            for (const mode of ["enforce", undefined]) {
              set(BUILD, mode);
              warnings = [];
              const host = working();
              const entries = pair(expire);
              await give(host, entries[a]);
              await give(host, entries[b]);
              expect(host.ran).to.deep.equal([entries[a].$umid]);
              commit(host, entries[a]);
              await settle();
              const waited = host.processPending[entries[b].$umid];
              expect(host.ran).to.have.length(mode ? 1 : 2);
              expect(host.busyLocksQueue.internal.length + host.busyLocksQueue.external.length).to.equal(0);
              expect(host.queuedStreams.size).to.equal(0);
              expect(idLines()).to.have.length(1);
              if (mode) {
                expect(waited.entry.$nodes.me).to.deep.equal({ vote: false, commit: false, error: `Transaction Exists : ${entries[a].$umid}` });
                expect(waited.finished).to.equal(true);
                expect(host.told).to.deep.equal([[entries[b].$umid, false, true]]);
                // Its streams are free for the next
                const next = received({ $tx: { ...entries[a].$tx, $o: { n: 1 } } });
                await give(host, next);
                expect(host.ran).to.deep.equal([entries[a].$umid, next.$umid]);
                commit(host, next);
              } else commit(host, entries[b]);
            }
          }
        }
      });

      it("gives its streams to the one queued behind it", async () => {
        set(BUILD, "enforce");
        for (const $broadcast of [true, false]) {
          await withRight((e: any) => ({ data: e }), async () => {
            const host = working();
            const [, one, two] = pair(true, { $broadcast });
            const behind = received({ $broadcast, $tx: { ...one.$tx, $o: { n: 1 } } });
            for (const e of [one, two, behind]) await give(host, e);
            expect(host.ran).to.deep.equal([one.$umid]);
            commit(host, one);
            await settle();
            expect(host.ran).to.deep.equal([one.$umid, behind.$umid]);
            commit(host, behind);
          });
        }
      });

      it("does the same for this node's own, and answers its client", async () => {
        set(BUILD, "enforce");
        const host = working();
        const [, one, two] = pair(true, { $origin: "me" });
        await give(host, one);
        let reply: any;
        void host.pending(two, host.host).then((r: any) => (reply = r));
        await settle();
        commit(host, one);
        await settle();
        expect(host.ran).to.deep.equal([one.$umid]);
        expect(reply.data.$nodes.me.error).to.equal(`Transaction Exists : ${one.$umid}`);
      });

      it("passes it on the ring on", async () => {
        set(BUILD, "enforce");
        await withRight((e: any) => ({ data: { ...e, $nodes: { ...e.$nodes, next: YES } } }), async (sent) => {
          const host = working();
          const [, one, two] = pair(false, { $broadcast: false });
          void give(host, one);
          let reply: any;
          void host.pending(two, "2.2.2.2", true).then((r: any) => (reply = r));
          await settle();
          commit(host, one);
          await settle();
          expect(sent).to.have.length(1);
          expect(reply.data.$nodes).to.deep.equal({ me: { vote: false, commit: false, error: `Transaction Exists : ${one.$umid}` }, next: YES });
        });
      });

      it("runs it when the other did not commit, is still running or was this one, and below the level", async () => {
        set(BUILD, "enforce");
        for (const [build, own] of [[BUILD, false], [BUILD - 1, true]] as const) {
          set(build, "enforce");
          const host = working();
          const [, one, two] = pair(false);
          await give(host, one);
          await give(host, two);
          expect(host.ran).to.have.length(1);
          if (own) commit(host, one);
          else host.release(one.$umid);
          await settle();
          expect(host.ran).to.deep.equal([one.$umid, two.$umid]);
          host.release(two.$umid);
        }
        set(BUILD, "enforce");
        const host = working();
        const [first] = pair(false);
        host.noteCommitted(first);
        await give(host, first);
        expect(host.ran).to.deep.equal([first.$umid]);
        host.release(first.$umid);
      });

      it("is not told apart by a first id that does not hold", () => {
        set(BUILD, "enforce");
        const host = working();
        const e = { ...pair(false)[1], $replaces: "b".repeat(64) };
        host.noteCommitted(e);
        expect(host.recentCommits.long.get("b".repeat(64))).to.equal(undefined);
        expect(host.recentCommits.long.get(e.$umid)).to.equal(e.$umid);
      });

      it("is remembered for as long as one can have waited, with a limit", () => {
        const real = Date.now;
        let now = real();
        Date.now = () => now;
        try {
          const kept = new RecentCommits(1000, 3);
          kept.note("a", "a1");
          now += 1001;
          kept.note("b", "b1", now - 500);
          expect(kept.get("a")).to.equal("a1");
          kept.note("c", "c1");
          expect(kept.get("a")).to.equal(undefined);
          for (const id of ["d", "e", "f"]) kept.note(id, id);
          expect(kept.size).to.equal(3);
          expect(kept.get("c")).to.equal(undefined);
          expect(kept.get("f")).to.equal("f");
          // The longest waiting transaction decides
          set(BUILD, "enforce");
          const host = working();
          const [first, one] = pair(false);
          host.noteCommitted(first);
          now += 60_000;
          host.busyLocksQueue.external.push({ queuedAt: now - 59_000, entry: {} });
          host.noteCommitted({ $umid: "1" });
          expect(host.recentCommits.short.get(first.$umid)).to.equal(first.$umid);
          host.busyLocksQueue.external = [];
          host.noteCommitted({ $umid: "2" });
          expect(host.recentCommits.short.get(first.$umid)).to.equal(undefined);
          host.noteCommitted(one);
          now += 14 * 60_000;
          host.noteCommitted({ ...one, $attempt: 2 });
          expect(host.recentCommits.long.get(first.$umid)).to.equal(one.$umid);
          now += 16 * 60_000;
          host.noteCommitted({ $umid: "3", $replaces: "4" });
          expect(host.recentCommits.long.get(first.$umid)).to.equal(undefined);
        } finally {
          Date.now = real;
        }
      });
    });

    it("answers through the internal endpoint as for any transaction it has no record of", async () => {
      set(BUILD, "enforce");
      const released: string[] = [];
      const host = bare({ release: (u: string) => released.push(u) });
      expect(await Endpoints.InternalInitalise(host, wrong(), "2.2.2.2")).to.deep.equal({ statusCode: 200, content: { ok: true } });
      const ring = await Endpoints.InternalInitalise(host, wrong({ $broadcast: false }), "2.2.2.2");
      expect(ring.content.$nodes.me.vote).to.equal(false);
      await settle();
      expect(released).to.deep.equal([]);
    });

    it("only logs it with the check at log, the default, and carries on as before", async () => {
      for (const check of [undefined, "log", "anything"]) {
        set(BUILD, check);
        warnings = [];
        const host = bare();
        expect(await give(host, wrong())).to.deep.equal({ status: 200, data: { ok: true }, dontRelease: true });
        expect(host.queued).to.have.length(1);
        expect(idLines()).to.have.length(1);
        expect(idLines()[0]).to.match(/^Transaction id check: a{64} from them would be refused, its id is not the id of its content$/);
      }
    });

    it("below the level does not look, whatever the setting", async () => {
      set(BUILD - 1, "enforce");
      const host = bare();
      await give(host, wrong({ $datetime: "never" }));
      await give(host, { ...wrong({ $broadcast: false }), $umid: "b".repeat(64) });
      expect(host.queued).to.have.length(2);
      expect(idLines()).to.deep.equal([]);
    });

    it("does not check its own clients' transactions, nor a reply without a transaction", async () => {
      set(BUILD, "enforce");
      const host = bare();
      await give(host, wrong({ $nodes: undefined }), { internal: false });
      expect(host.queued).to.have.length(1);
      expect(await give(host, { $umid: "c".repeat(64), $broadcast: true, $nodes: {}, $$noreply: true })).to.deep.equal({ status: 200, data: { ok: true }, dontRelease: true });
      expect(idLines()).to.deep.equal([]);
    });

    it("works the id out once per transaction: not again for each vote on one it holds", async () => {
      set(BUILD, "enforce");
      const host = bare();
      const real = TransactionId.problem;
      // The host's own copy of the module
      const built = require("@activeledger/activecrypto").ActiveCrypto.TransactionId;
      const realBuilt = built.problem;
      let checks = 0;
      built.problem = (e: any) => (checks++, realBuilt.call(built, e));
      try {
        const e = received();
        await give(host, e);
        for (let i = 0; i < 3; i++) await give(host, { ...e, $nodes: { them: { vote: true, commit: false } }, $$noreply: true });
      } finally {
        built.problem = realBuilt;
      }
      expect(real).to.be.a("function");
      expect(checks).to.equal(1);
    });

    it("checks again before a held transaction is replaced, and keeps the held one when refused", async () => {
      set(BUILD, "enforce", { clockDriftMs: 1000 });
      const destroyed: string[] = [];
      const e = received({}, true, Date.now() - 30_000);
      const held = { entry: e, finished: true };
      const host = bare({ processPending: { [e.$umid]: held }, destroy: (u: string) => destroyed.push(u) });
      await give(host, { ...e, $tx: { ...e.$tx, $o: { changed: 1 } } }, { restart: true });
      expect(host.processPending[e.$umid]).to.equal(held);
      expect(destroyed).to.deep.equal([]);
      // The right one is run again, however long the repair took
      await give(host, e, { restart: true });
      expect(destroyed).to.deep.equal([e.$umid]);
      expect(host.queued).to.have.length(1);
    });

    describe("$expire", () => {
      const refused = async (e: any) => {
        const host = bare();
        await give(host, e);
        return host.queued.length === 0;
      };

      it("is held against the time of submission, so one that ran out on the way is still taken", async () => {
        set(BUILD, "enforce");
        const now = Date.now();
        const tx = (expire: any) => ({ $namespace: "ns", $expire: expire });
        expect(await refused(received({ $datetime: iso(now - 5000), $tx: tx(iso(now - 1000)) }))).to.equal(false);
        expect(await refused(received({ $datetime: iso(now - 5000), $tx: tx(now - 1000) }))).to.equal(false);
        expect(idLines()).to.deep.equal([]);
        expect(await refused(received({ $datetime: iso(now - 1000), $tx: tx(iso(now - 5000)) }))).to.equal(true);
        expect(await refused(received({ $datetime: iso(now), $tx: tx(iso(now)) }))).to.equal(true);
        expect(idLines()[0]).to.contain("it was submitted after its $expire");
      });

      it("has to be a date from the level: the entry node says so, the others by the check", async () => {
        for (const expire of ["whenever", "2027-13-45T00:00:00Z", 9e15, true, {}] as any[]) {
          const $tx = { $namespace: "ns", $expire: expire };
          set(BUILD, "enforce");
          warnings = [];
          expect(await refused(received({ $tx })), String(expire)).to.equal(true);
          expect(idLines()[0]).to.contain("its $expire is not a date");
          set(BUILD);
          expect(await refused(received({ $tx })), String(expire)).to.equal(false);
          set(BUILD - 1, "enforce");
          expect(await refused(received({ $tx })), String(expire)).to.equal(false);
        }
        const body = (expire: any) => ({ $tx: { ...SUBMISSIONS["with $expire"].$tx, $expire: expire }, $sigs: { [S]: "s" } });
        for (const expire of ["whenever", "2027-13-45T00:00:00Z", 9e15]) {
          expect(await sendEntries(modules, BUILD, body(expire)), String(expire)).to.have.length(0);
          expect(await sendEntries(modules, BUILD - 1, body(expire)), String(expire)).to.have.length(1);
        }
        const later = Date.now() + 9e9;
        for (const expire of [iso(later), later]) expect(await sendEntries(modules, BUILD, body(expire)), String(expire)).to.have.length(1);
      });

      it("counts only near the time of submission, 5 minutes unless security.clockDriftMs says", async () => {
        const at = (ms: number) => received({}, true, Date.now() + ms);
        set(BUILD, "enforce");
        expect(Host.CLOCK_DRIFT_MS).to.equal(300_000);
        for (const ms of [-290_000, 290_000]) expect(await refused(received({ $datetime: iso(Date.now() + ms), $tx: { $expire: iso(Date.now() + 9e6) } })), String(ms)).to.equal(false);
        for (const ms of [-310_000, 310_000]) expect(await refused(received({ $datetime: iso(Date.now() + ms), $tx: { $expire: iso(Date.now() + 9e6) } })), String(ms)).to.equal(true);
        set(BUILD, "enforce", { clockDriftMs: 3000 });
        expect(await refused(at(-2000))).to.equal(false);
        expect(await refused(at(-4000))).to.equal(true);
        for (const clockDriftMs of [0, -1, "3000", null]) {
          set(BUILD, "enforce", { clockDriftMs });
          expect(await refused(at(-4000)), String(clockDriftMs)).to.equal(false);
        }
        expect(await refused(received({ $datetime: undefined }))).to.equal(true);
      });

      it("does not limit the time of a transaction without one", async () => {
        set(BUILD, "enforce");
        expect(await refused(received({ $datetime: iso(Date.now() - 3_600_000) }, false))).to.equal(false);
      });

      it("only logs with the check at log", async () => {
        set(BUILD);
        expect(await refused(received({ $datetime: iso(AT) }))).to.equal(false);
        expect(idLines()).to.have.length(1);
      });
    });

    it("logs each reason on its own, and no more of an id than fits", async () => {
      set(BUILD, "enforce");
      const host = bare();
      await give(host, wrong({ $umid: "x".repeat(5000) + "\n", $origin: { a: 1 } }));
      await give(host, received({ $datetime: iso(Date.now() - 9e6) }));
      for (let i = 0; i < 2; i++) {
        const e = resent(1);
        await give(bare({ idLogged: host.idLogged, dbConnection: { get: async (key: string) => (key.startsWith(e.$replaces) ? { _id: key } : { notFound: true }) } }), e);
      }
      expect(idLines()).to.have.length(3);
      expect(idLines()[0]).to.match(/^Transaction id check: x{64} from \(object\) refused/);
    });

    it("logs at most one line in ten seconds, saying how many there were", async () => {
      set(BUILD, "enforce");
      const host = bare();
      for (let i = 0; i < 5; i++) await give(host, wrong());
      expect(idLines()).to.have.length(1);
      for (const l of host.idLogged.values()) l.at -= 10_001;
      await give(host, wrong());
      expect(idLines()).to.have.length(2);
      expect(idLines()[1]).to.match(/\(4 more since the last such line\)$/);
    });

    describe("one that was committed under an id it had before", () => {
      const holding = (ids: string[], resentAs?: string | Record<string, string>) => {
        const asked: string[] = [];
        return bare({
          asked,
          dbConnection: {
            exists: async (id: string) => (asked.push(id), ids.includes(id)),
            get: async (id: string) => (asked.push(id), ids.includes(id) ? { _id: id } : { notFound: true, code: "LEVEL_NOT_FOUND" }),
          },
          resentAs: async (id: string) => (typeof resentAs === "object" ? resentAs[id] : id === resentAs ? undefined : resentAs),
        });
      };
      const votedNo = (host: any, e: any) => e.$nodes?.me?.error;

      it("is voted down, by its first id or by another it was resent under", async () => {
        set(BUILD, "enforce");
        const other = "d".repeat(64);
        for (const expire of [true, false]) {
          const e = resent(2, {}, expire);
          const host = holding([`${e.$replaces}:umid`]);
          await give(host, e);
          expect(votedNo(host, e)).to.equal(`Transaction Exists : ${e.$replaces}`);
          expect(host.queued).to.deep.equal([]);
          const e2 = resent(2, {}, expire);
          const host2 = holding([`${other}:umid`], other);
          await give(host2, e2);
          expect(votedNo(host2, e2)).to.equal(`Transaction Exists : ${other}`);
          expect(host2.queued).to.deep.equal([]);
        }
      });

      it("is taken when the earlier resend did not commit, or is this one", async () => {
        set(BUILD, "enforce");
        for (const other of ["d".repeat(64), undefined]) {
          const e = resent(1);
          const host = holding([], other);
          await give(host, e);
          expect(host.queued).to.have.length(1);
        }
        const e = resent(1);
        const host = holding([], e.$umid);
        await give(host, e);
        expect(host.queued).to.have.length(1);
        expect(idLines()).to.deep.equal([]);
      });

      it("is voted down whatever node it names as its entry node, this one too", async () => {
        set(BUILD, "enforce");
        for (const attempt of [0, 1]) {
          const e = { ...resent(attempt), $origin: "me" };
          e.$umid = TransactionId.derive(e);
          expect(TransactionId.problem(e)).to.equal(undefined);
          const host = holding([`${e.$replaces}:umid`]);
          await give(host, e);
          expect(votedNo(host, e)).to.equal(`Transaction Exists : ${e.$replaces}`);
          expect(host.queued).to.deep.equal([]);
        }
      });

      it("is voted down under its first id once a resend of it is committed, on the ring too", async () => {
        const other = "d".repeat(64);
        for (const ring of [false, true]) {
          for (const mode of ["enforce", undefined]) {
            set(BUILD, mode);
            const e = received();
            if (ring) delete (e as any).$broadcast;
            const host = holding([`${other}:umid`], other);
            void give(host, e);
            await new Promise((done) => setTimeout(done, 20));
            expect(votedNo(host, e)).to.equal(mode ? `Transaction Exists : ${other}` : undefined);
            expect(host.queued).to.have.length(mode ? 0 : 1);
          }
        }
        expect(idLines()).to.have.length(4);
        // Resent, and not committed: taken
        set(BUILD, "enforce");
        const host = holding([], other);
        await give(host, received());
        expect(host.queued).to.have.length(1);
      });

      it("is found through each resend its entry node noted, from any of its ids", async () => {
        set(BUILD, "enforce");
        const first = received();
        const [one, two, three] = [1, 2, 3].map((attempt) => resent(attempt, { $tx: first.$tx, $datetime: first.$datetime }));
        const chain = { [first.$umid]: one.$umid, [one.$umid]: two.$umid, [two.$umid]: three.$umid };
        for (const e of [first, one, two]) {
          const host = holding([`${three.$umid}:umid`], chain);
          await give(host, e);
          expect(votedNo(host, e)).to.equal(`Transaction Exists : ${three.$umid}`);
        }
        // The one that is still to commit is taken, and rows that point back end the search
        for (const rows of [chain, { ...chain, [three.$umid]: first.$umid }]) {
          const e = { ...three };
          const host = holding([], rows);
          await give(host, e);
          expect(host.queued).to.have.length(1);
        }
      });

      it("is voted down when this node cannot read what was resent, and only logged with the check at log", async () => {
        for (const e of [() => resent(1), () => received()]) {
          for (const mode of ["enforce", undefined]) {
            set(BUILD, mode);
            const host = bare({ resentAs: async () => { throw new Error("not read yet"); } });
            const entry = e();
            await give(host, entry);
            expect(votedNo(host, entry)).to.equal(mode ? "Transaction id not accepted, not read yet" : undefined);
            expect(host.queued).to.have.length(mode ? 0 : 1);
          }
        }
      });

      it("under its own id is voted down as before, in every mode and below the level", async () => {
        for (const [build, mode] of [[BUILD, "enforce"], [BUILD, undefined], [BUILD - 1, undefined]] as const) {
          set(build, mode);
          const e = received();
          const host = holding([`${e.$umid}:umid`]);
          await give(host, e);
          expect(votedNo(host, e)).to.equal(`Transaction Exists : ${e.$umid}`);
          expect(host.queued).to.deep.equal([]);
          expect(host.asked).to.deep.equal([`${e.$umid}:umid`]);
        }
        expect(idLines()).to.deep.equal([]);
      });

      it("under its own id is voted down whatever is known of the id it replaces", async () => {
        const missing = { notFound: true, code: "LEVEL_NOT_FOUND" };
        for (const [build, mode] of [[BUILD, "enforce"], [BUILD, undefined], [BUILD - 1, undefined]] as const) {
          for (const first of [(id: string): any => ({ _id: id }), () => missing, () => null, () => { throw new Error("down"); }]) {
            for (const resentAs of [async () => undefined, async () => { throw new Error("down"); }]) {
              set(build, mode);
              const e = resent(1);
              const own = `${e.$umid}:umid`;
              const get = async (id: string) => (id === own ? { _id: id } : first(id));
              const host = bare({ resentAs, dbConnection: { get, exists: async (id: string) => id === own } });
              await give(host, e);
              expect(votedNo(host, e)).to.equal(`Transaction Exists : ${e.$umid}`);
              expect(host.queued).to.deep.equal([]);
            }
          }
        }
        expect(idLines()).to.deep.equal([]);
      });

      it("is voted down when the database cannot be read, and taken when it says there is no such document", async () => {
        const failed: (() => Promise<any>)[] = [async () => null, async () => undefined, async () => ({}), async () => ({ status: 500, error: "io" }), async () => { throw new Error("down"); }];
        const missing = [async () => ({ notFound: true, code: "LEVEL_NOT_FOUND" }), async () => ({ error: "not_found", reason: "missing" })];
        for (const e of [() => received(), () => resent(1), () => resent(1, {}, false)]) {
          for (const get of [...failed, ...missing]) {
            for (const mode of ["enforce", undefined]) {
              set(BUILD, mode);
              const no = mode === "enforce" && failed.includes(get);
              // exists() cannot tell the two apart
              const host = bare({ dbConnection: { exists: async () => false, get } });
              const entry = e();
              await give(host, entry);
              expect(votedNo(host, entry)).to.equal(no ? "Transaction id not accepted, could not read whether it was committed" : undefined);
              expect(host.queued).to.have.length(no ? 0 : 1);
            }
          }
        }
      });

      it("costs no read without an $expire, one with it, and one more for a resend", async () => {
        set(BUILD, "enforce");
        for (const [e, reads, lookups] of [
          [received({}, false), [], 0],
          [received(), ["$umid"], 1],
          [resent(1, {}, false), ["$replaces"], 1],
          [resent(1), ["$umid", "$replaces"], 1],
        ] as [any, string[], number][]) {
          let looked = 0;
          const host = holding([]);
          host.resentAs = async () => void looked++;
          await give(host, e);
          expect(host.queued).to.have.length(1);
          expect(host.asked).to.deep.equal(reads.map((field) => `${e[field]}:umid`));
          expect(looked).to.equal(lookups);
        }
      });

      it("is found in the database whatever this node's record of the first one says", async () => {
        const answers: any[] = [undefined, { vote: false, commit: false, error: "x" }, { vote: true, commit: false }, { vote: true, commit: true }];
        for (const mode of ["enforce", undefined]) {
          for (const own of answers) {
            for (const stored of [true, false]) {
              for (const stub of [false, true]) {
                set(BUILD, mode);
                const e = resent(1, {}, false);
                const { $replaces, $attempt, ...entry } = e;
                const F: any = { ...entry, $umid: $replaces, $nodes: own ? { me: own } : {} };
                const host = holding(stored ? [`${F.$umid}:umid`] : []);
                host.processPending[F.$umid] = { entry: F, pid: 0, finished: true, responded: true, resolve: () => undefined };
                if (stub) host.keepVoteOnly(F.$umid);
                await give(host, e);
                const no = stored && mode === "enforce";
                expect(votedNo(host, e)).to.equal(no ? `Transaction Exists : ${F.$umid}` : undefined);
                expect(host.queued).to.have.length(no ? 0 : 1);
              }
            }
          }
        }
      });

      it("a storage answer without a row is not a failed read", async () => {
        set(BUILD, "enforce");
        const read = (answer: () => Promise<any>) =>
          bare({
            resentGuardUntil: Date.now() + 60_000,
            resentInFlight: new Map(),
            dbEventConnection: { get: answer },
            resentAs: Host.prototype.resentAs,
          });
        const found = read(async () => ({ error: "not_found", reason: "missing" }));
        await give(found, received());
        expect(found.queued).to.have.length(1);
        for (const answer of [async () => { throw new Error("no connection"); }, async () => ({ status: 500, error: "io" })]) {
          const failed = read(answer);
          await give(failed, received());
          expect(failed.queued).to.have.length(0);
        }
        // Nothing resent that is still in date: nothing is read
        const none = read(async () => { throw new Error("no connection"); });
        none.resentGuardUntil = 0;
        await give(none, received());
        expect(none.queued).to.have.length(1);
      });

      it("is only logged with the check at log, and not looked up below the level, nor for one without an $expire under its first id", async () => {
        const e = resent(1, {}, false);
        set(BUILD);
        const host = holding([`${e.$replaces}:umid`]);
        await give(host, e);
        expect(host.queued).to.have.length(1);
        expect(idLines()[0]).to.contain(`would be refused, it was committed as ${e.$replaces}`);
        set(BUILD - 1, "enforce");
        const below = holding([`${e.$replaces}:umid`]);
        await give(below, resent(1, {}, false));
        set(BUILD, "enforce");
        await give(below, received({}, false));
        expect(below.queued).to.have.length(2);
        expect(below.asked).to.deep.equal([]);
      });
    });
  });

  describe("the note of what a transaction was resent under", () => {
    const F = "f".repeat(64);
    const A = "a".repeat(64);
    const B = "b".repeat(64);
    const row = `resent:${F}`;
    /** `refuses`: a storage that answers a second write of a row with a conflict, as CouchDB does */
    const noting = (refuses = false) => {
      const rows: Record<string, any> = {};
      let rev = 0;
      return Object.assign(Object.create(Host.prototype), {
        resentGuardUntil: 0,
        resentInFlight: new Map(),
        startResentHousekeeping: () => undefined,
        rows,
        dbEventConnection: {
          async post(doc: any) {
            if (refuses && rows[doc._id] && rows[doc._id]._rev !== doc._rev) throw { status: 409, error: "conflict" };
            rows[doc._id] = { ...doc, _rev: `${++rev}` };
            return { ok: true };
          },
          get: async (id: string) => rows[id] ?? { notFound: true },
          allDocs: async () => ({ rows: Object.values(rows) }),
          purge: async (doc: any) => delete rows[doc._id],
        },
      });
    };
    const settle = () => new Promise((done) => setTimeout(done, 10));

    it("is kept and used for as long after the $expire as the clocks may differ, and a minute more", async () => {
      const real = Date.now;
      try {
        for (const drift of [undefined, 1_000_000]) {
          ActiveOptions.set("build", BUILD);
          ActiveOptions.set("security", { transactionIdCheck: "enforce", ...(drift ? { clockDriftMs: drift } : {}) });
          const host = noting();
          const start = real();
          const expire = start + 5_000;
          host.rememberResent(F, A, new Date(expire).toISOString());
          await settle();
          const until = expire + (drift ?? 300_000) + 60_000;
          expect(host.rows[row].until).to.equal(until);
          for (const [at, to] of [[expire + (drift ?? 300_000), A], [until - 1, A], [until + 1, undefined]] as const) {
            Date.now = () => at;
            expect(await host.resentAs(F)).to.equal(to);
            await host.refreshResentGuard(false);
            expect(row in host.rows).to.equal(to !== undefined);
          }
          Date.now = real;
        }
      } finally {
        Date.now = real;
      }
    });

    it("is still looked for when it was made while the list was being read", async () => {
      set(BUILD);
      const host = noting();
      host.dbEventConnection.allDocs = async () => {
        host.rememberResent(F, A, new Date(Date.now() + 60_000).toISOString());
        await settle();
        return { rows: [] };
      };
      await host.refreshResentGuard(false);
      expect(await host.resentAs(F)).to.equal(A);
    });

    it("is still looked for when its write ends while the list is being read", async () => {
      for (const build of [BUILD, BUILD - 1]) {
        set(build);
        const host = noting();
        let written = () => {};
        const { post } = host.dbEventConnection;
        host.dbEventConnection.post = (doc: any) => new Promise<void>((done) => (written = done)).then(() => post(doc));
        host.rememberResent(F, A, new Date(Date.now() + 60_000).toISOString());
        host.dbEventConnection.allDocs = async () => {
          written();
          await settle();
          expect(host.resentInFlight.size).to.equal(0);
          return { rows: [] };
        };
        await host.refreshResentGuard(false);
        expect(await host.resentAs(F)).to.equal(A);
        // The next reading has it, or lets the guard down
        host.dbEventConnection.allDocs = async () => ({ rows: [] });
        await host.refreshResentGuard(false);
        expect(host.resentGuardUntil).to.equal(0);
      }
    });

    it("still notes one that commits a moment after its $expire", async () => {
      set(BUILD);
      const host = noting();
      host.rememberResent(F, A, new Date(Date.now() - 1000).toISOString(), true);
      await settle();
      expect(await host.resentAs(F)).to.equal(A);
    });

    for (const refuses of [false, true]) {
      it(`names the one that committed, whatever was noted first${refuses ? ", also where a second write is a conflict" : ""}`, async () => {
        set(BUILD);
        const host = noting(refuses);
        const expire = new Date(Date.now() + 60_000).toISOString();
        host.rememberResent(F, A, expire);
        host.rememberResent(F, B, expire, true);
        expect(await host.resentAs(F)).to.equal(B);
        await settle();
        expect(host.resentInFlight.size).to.equal(0);
        expect(host.rows[row].to).to.equal(B);
        // A resend noted later does not take its place
        host.rememberResent(F, A, expire);
        await settle();
        expect(await host.resentAs(F)).to.equal(B);
      });
    }

    it("is kept in memory until its own write has ended, not an earlier one's", async () => {
      set(BUILD);
      const host = noting();
      const writes: (() => void)[] = [];
      host.dbEventConnection.post = () => new Promise((done) => writes.push(() => done({ ok: true })));
      const expire = new Date(Date.now() + 60_000).toISOString();
      host.rememberResent(F, A, expire);
      host.rememberResent(F, B, expire, true);
      writes[0]();
      await settle();
      expect(await host.resentAs(F)).to.equal(B);
      writes[1]();
      await settle();
      expect(host.resentInFlight.size).to.equal(0);
    });

    it("is made for a day when the $expire is not a date", async () => {
      for (const build of [BUILD, BUILD - 1]) {
        set(build);
        const host = noting();
        host.rememberResent(F, A, "whenever");
        await settle();
        expect(await host.resentAs(F)).to.equal(build === BUILD ? A : undefined);
        host.rememberResent(B, A, undefined);
        expect(host.resentRecorded.has(B)).to.equal(false);
      }
    });

    it("is as it was below the level: until the $expire, and the first one noted stays", async () => {
      set(BUILD - 1);
      const host = noting();
      const expire = Date.now() + 60_000;
      host.rememberResent(F, A, new Date(expire).toISOString());
      host.rememberResent(F, B, new Date(expire).toISOString(), true);
      await settle();
      expect(host.rows[row]).to.deep.include({ to: A, until: expire });
      host.rows[row] = { status: 500 };
      expect(await host.resentAs(F)).to.equal(undefined);
    });

    it("is made for one the catch-up adopts, when its first id is the id of its content", () => {
      set(BUILD);
      const noted: any[] = [];
      const recent: any[] = [];
      const context = (Endpoints as any).syncContext({
        noteStored: () => undefined,
        noteCommitted: (tx: any) => recent.push(tx),
        rememberResent: (...args: any[]) => noted.push(args),
      });
      const e = resent(1);
      context.onAdopted(e.$umid, { umid: e });
      expect(noted).to.deep.equal([[e.$replaces, e.$umid, e.$tx.$expire, true]]);
      expect(recent).to.deep.equal([e]);
      context.onAdopted(e.$umid, { umid: { ...e, $replaces: F } });
      context.onAdopted(received().$umid, { umid: received() });
      expect(noted).to.have.length(1);
    });
  });

  describe("what is stored", () => {
    const compact = (entry: any) => (StreamUpdater.prototype as any).compactTxEntry.call({ entry });
    const failed = async (entry: any, build: number) => {
      const posted: any[] = [];
      await recordFailed({ post: async (d) => (posted.push(d), { ok: true }) }, { exists: async () => false }, { ...entry, $nodes: { a: { vote: true } } }, build);
      return posted[0].tx;
    };

    it("holds the first id and the attempt of a resend, so its id can still be worked out", async () => {
      set(BUILD);
      for (const e of [resent(0), resent(2, {}, false), received(), received({}, false)]) {
        for (const doc of [compact(e), await failed(e, BUILD)]) {
          expect(TransactionId.problem(JSON.parse(JSON.stringify(doc)))).to.equal(undefined);
          expect("$attempt" in doc).to.equal(e.$attempt !== undefined);
          expect("$replaces" in doc).to.equal(e.$attempt !== undefined);
        }
      }
    });

    it("is as it was below the level", async () => {
      set(BUILD - 1);
      const e = resent(1);
      const { $replaces, $attempt, ...before } = e;
      expect(JSON.stringify(compact(e))).to.equal(JSON.stringify(compact(before)));
      expect(JSON.stringify(await failed(e, BUILD - 1))).to.equal(JSON.stringify(await failed(before, BUILD - 1)));
    });
  });

  describe("a umid document from the network", () => {
    const doc = (umid: any, more: any = {}) => ({ _id: `${umid.$umid}:umid`, umid, streams: { new: [], updated: [] }, ...more });
    const good = received({}, false);
    const id = good.$umid;
    const other = { ...good, $tx: { ...good.$tx, $o: { other: 1 } } };
    // From before the level: an id nobody can work out again
    const old = { ...good, $umid: id.replace(/./g, "9") };
    const oldOther = { ...old, $tx: { other: 1 } };

    it("is chosen from all answers when none of this applies", () => {
      const answers = [doc(good), doc(other)];
      expect(answersForId(answers, id)).to.equal(answers);
      expect(answersForId([doc(good), doc(good, { events: [1] })], id, "enforce")).to.have.length(2);
      expect(answersForId([], id, "enforce")).to.deep.equal([]);
      expect(idLines()).to.deep.equal([]);
    });

    it("is one whose id is the id of its content, when there is one", () => {
      expect(answersForId([doc(other), doc(good), doc(other)], id, "enforce")).to.deep.equal([doc(good)]);
      expect(idLines()[0]).to.contain("2 of 3 documents").and.to.contain("not used");
    });

    it("only logs that with the check at log", () => {
      const answers = [doc(other), doc(good)];
      expect(answersForId(answers, id, "log")).to.equal(answers);
      expect(idLines()[0]).to.contain("would not be used");
    });

    it("from before the level is taken as before, when the nodes that answer agree on the transaction", () => {
      for (const answers of [[doc(old)], [doc(old), doc(old)], [doc(old, { events: [1] }), doc(old), doc(old, { $sigs: {} })]]) {
        expect(answersForId(answers, old.$umid, "enforce")).to.deep.equal(answers);
      }
      expect(idLines()).to.deep.equal([]);
      expect(answersForId([doc(old), doc(oldOther), doc(old)], old.$umid, "enforce")).to.deep.equal([doc(old), doc(old)]);
      expect(answersForId([doc(old), doc(oldOther)], old.$umid, "enforce")).to.deep.equal([]);
    });

    it("is adopted by those rules in the catch-up", async () => {
      const run = async (answers: any[], idCheck?: "log" | "enforce") => {
        const written: any[] = [];
        const ok = await backfillUmid(
          {
            store: { get: async () => { throw new Error("missing"); }, bulkDocs: async (d: any[]) => (written.push(...d), { ok: true }) },
            events: { post: async () => ({}) },
            peers: { umid: async () => answers },
            idCheck,
          } as any,
          answers[0]._id.split(":")[0]
        );
        return ok ? written[0] : undefined;
      };
      const mixed = [doc(other), doc(other), doc(good)];
      expect(await run(mixed, "enforce")).to.deep.equal(doc(good));
      expect(await run(mixed, "log")).to.deep.equal(doc(other));
      expect(await run(mixed)).to.deep.equal(doc(other));
      expect(await run([doc(old)], "enforce")).to.deep.equal(doc(old));
      expect(await run([doc(old), doc(oldOther)], "enforce")).to.equal(undefined);
    });

    it("is held to the node's setting", () => {
      const mode = () => (Endpoints as any).syncContext({ neighbourhood: {} }).idCheck;
      set(BUILD - 1, "enforce");
      expect(mode()).to.equal(undefined);
      set(BUILD);
      expect(mode()).to.equal("log");
      set(BUILD, "enforce");
      expect(mode()).to.equal("enforce");
    });
  });

  describe("check-config", () => {
    const warned = (build: number, security: any) =>
      validateConfig({ host: "10.0.0.1:5260", db: {}, build, security, network: "x@1" }).warnings;

    it("says nothing of a good setting, or of none", () => {
      for (const security of [undefined, {}, { transactionIdCheck: "log" }, { transactionIdCheck: "enforce", clockDriftMs: 120_000 }]) {
        expect(warned(BUILD, security)).to.deep.equal([]);
      }
      expect(warned(51360, { transactionIdCheck: "log" })).to.deep.equal([]);
    });

    it("warns of one that does nothing, is not one, or is too short", () => {
      expect(warned(51360, { transactionIdCheck: "enforce" })[0]).to.match(/does nothing below build 51370/);
      expect(warned(BUILD, { transactionIdCheck: "on" })[0]).to.match(/not "log" or "enforce"/);
      for (const drift of [0, "5", null]) expect(warned(BUILD, { clockDriftMs: drift })[0], String(drift)).to.match(/default is used/);
      expect(warned(BUILD, { clockDriftMs: 60_000 })[0]).to.match(/use 120000 or more/);
      expect(warned(BUILD, { clockDriftMs: 3_600_000 })[0]).to.match(/use 900000 or less/);
      expect(warned(BUILD, { clockDriftMs: 900_000 })).to.deep.equal([]);
    });
  });
});
