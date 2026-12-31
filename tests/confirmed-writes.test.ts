import { expect } from "chai";
import "mocha";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { confirmWrite } from "@activeledger/activeutilities";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { Host } from "../packages/network/src/network/host";
import { recordFailed } from "../packages/network/src/network/hybridApi";
import { Shared } from "../packages/protocol/src/protocol/shared";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { EventEngine } from "../packages/query/src";
import { Interagent } from "../packages/restore/src/modules/interagent/interagent";
import { Provider } from "../packages/restore/src/modules/provider/provider";
import { bootstrapNode, saveCursor } from "../packages/hybrid/src/bootstrap";
import { Processor } from "../packages/hybrid/src/processor";

/**
 * A write is done when the store says { ok: true }. ActiveRequest never
 * rejects: a dropped connection is null and a store error is its body, and
 * each place that writes has to take neither for a write.
 */
const E: any = Endpoints;
const ERROR = { status: 500, ok: false, error: "disk full" };
const UMID = "a".repeat(64);
const NEW = "b".repeat(64);

/** A write that gives these answers in turn, the last one for good */
const answering = (...answers: any[]) => {
  const sent: any[] = [];
  const write = async (doc: any) => {
    sent.push(JSON.parse(JSON.stringify(doc)));
    return answers[Math.min(sent.length, answers.length) - 1];
  };
  return { sent, write };
};

describe("Writes the store has to confirm", function () {
  this.timeout(10000);
  const realSetTimeout = global.setTimeout;
  const realRef = Home.reference;
  let logs: any[][];
  const levels = ["error", "fatal", "warn", "info"];
  const saved: any = {};

  beforeEach(() => {
    logs = [];
    for (const level of levels) {
      saved[level] = (ActiveLogger as any)[level];
      (ActiveLogger as any)[level] = (...args: any[]) => logs.push([level, ...args]);
    }
    // The pauses between tries, not waited out
    (global as any).setTimeout = (fn: () => void, ms?: number, ...rest: any[]) =>
      realSetTimeout(fn, ms! <= 1000 ? 1 : ms, ...rest);
  });
  afterEach(() => {
    global.setTimeout = realSetTimeout;
    Home.reference = realRef;
    for (const level of levels) (ActiveLogger as any)[level] = saved[level];
  });
  const settle = (ms = 60) => new Promise((r) => realSetTimeout(r, ms));
  const errors = () => logs.filter(([level]) => level === "error" || level === "fatal").map(([, ...rest]) => rest.map((r) => r?.message ?? (typeof r === "string" ? r : JSON.stringify(r))).join(" "));

  /** One call on success; after null and an error the same document again; an error in the log once every try failed */
  const pins = (
    name: string,
    run: (write: (doc: any) => Promise<any>) => Promise<unknown>,
    logged: RegExp,
    tries = 4
  ) => {
    it(`${name}: one call when the store confirms it`, async () => {
      const s = answering({ ok: true });
      await run(s.write);
      await settle();
      expect(s.sent).to.have.length(1);
      expect(errors().filter((e) => logged.test(e))).to.deep.equal([]);
    });
    it(`${name}: the same document again after no answer and after an error`, async () => {
      const s = tries > 2 ? answering(null, ERROR, { ok: true }) : answering(null, { ok: true });
      await run(s.write);
      await settle();
      expect(s.sent).to.have.length(Math.min(3, tries));
      for (const doc of s.sent) expect(doc).to.deep.equal(s.sent[0]);
      expect(errors().filter((e) => logged.test(e))).to.deep.equal([]);
    });
    for (const [what, answer] of [["no answer", null], ["an error", ERROR]] as [string, any][]) {
      it(`${name}: logged when every try gets ${what}`, async () => {
        const s = answering(answer);
        await run(s.write);
        await settle();
        expect(s.sent).to.have.length(tries);
        expect(errors().filter((e) => logged.test(e))).to.have.length(1);
      });
    }
  };

  describe("confirmWrite", () => {
    it("resolves with the store's answer, after one call", async () => {
      const s = answering({ ok: true, rev: "1-a" });
      expect(await confirmWrite(() => s.write({}), { what: "x" })).to.deep.equal({ ok: true, rev: "1-a" });
      expect(s.sent).to.have.length(1);
    });
    it("waits 100, 400 and 1000 ms between tries, and rejects with the reason of the last", async () => {
      const waits: number[] = [];
      (global as any).setTimeout = (fn: () => void, ms: number) => (ms <= 1000 && waits.push(ms), realSetTimeout(fn, ms <= 1000 ? 0 : ms));
      const s = answering(null, {}, { ok: false }, ERROR);
      const error = await confirmWrite(() => s.write({}), { what: "Row x" }).catch((e) => e);
      expect(error.message).to.equal("Row x not confirmed by the store: disk full");
      expect(waits).to.deep.equal([100, 400, 1000]);
      expect(s.sent).to.have.length(4);
    });
    it("tries again after a rejection, and says what it was", async () => {
      let calls = 0;
      const error = await confirmWrite(async () => { calls++; throw new Error("down"); }, { what: "x", retries: 1 }).catch((e) => e);
      expect(calls).to.equal(2);
      expect(error.message).to.equal("x not confirmed by the store: down");
    });
    it("says when there was no answer, and takes another test of an answer", async () => {
      const error = await confirmWrite(async () => null, { what: "x", retries: 0 }).catch((e) => e);
      expect(error.message).to.equal("x not confirmed by the store: no answer");
      expect(await confirmWrite(async () => ({ success: "ok" }), { what: "x", retries: 0, ok: (a) => a.success === "ok" })).to.deep.equal({ success: "ok" });
    });
  });

  describe("node records", () => {
    const make = (post: any) =>
      Object.assign(Object.create(Host.prototype), {
        resentGuardUntil: 0,
        resentInFlight: new Map(),
        storedMarkerWritten: new Set(),
        startResentHousekeeping: () => undefined,
        dbEventConnection: { post, get: async () => ({ notFound: true }) },
      });
    const soon = () => new Date(Date.now() + 5000).toISOString();

    pins("resent", async (write) => make(write).rememberResent(UMID, NEW, soon()), /Could not record a resent transaction/);
    pins("storedfar", async (write) => make(write).writeStoredMarker(5), /Could not record a far-off/);

    for (const [what, answer] of [["no answer", null], ["an error", ERROR]] as [string, any][]) {
      it(`keeps a resent id in memory when the store gives ${what}`, async () => {
        const host = make(async () => answer);
        host.rememberResent(UMID, NEW, soon());
        await settle();
        expect(host.resentInFlight.get(UMID)).to.equal(NEW);
        expect(await host.resentAs(UMID)).to.equal(NEW);
      });
    }

    it("keeps one that expires after more than a timer can be set for", async () => {
      const waits: number[] = [];
      const fake = global.setTimeout;
      (global as any).setTimeout = (fn: () => void, ms: number) => (ms > 60_000 ? (waits.push(ms), { unref() {} }) : (fake as any)(fn, ms));
      const host = make(async () => null);
      host.rememberResent(UMID, NEW, new Date(Date.now() + 60 * 86400_000).toISOString());
      await settle();
      expect(waits).to.deep.equal([2 ** 31 - 1]);
      expect(host.resentInFlight.get(UMID)).to.equal(NEW);
    });

    it("a resent row that is already there is not sent again", async () => {
      const s = answering({ error: "conflict" });
      const host = make(s.write);
      host.rememberResent(UMID, NEW, soon());
      await settle();
      expect(s.sent).to.have.length(1);
      expect(host.resentInFlight.size).to.equal(0);
    });

    it("a retry does not write over a replacement noted since", async () => {
      const rows: string[] = [];
      const answers = [null, { ok: true }];
      const host = make(async (row: any) => {
        const answer = answers.shift() ?? null;
        if (answer) rows.push(row.to);
        return answer;
      });
      host.rememberResent(UMID, NEW, soon());
      host.resentRecorded.clear();
      host.rememberResent(UMID, "c".repeat(64), soon());
      answers.push({ ok: true });
      await settle();
      expect(rows).to.deep.equal(["c".repeat(64)]);
    });

    it("writes a far-off marker the next time when it could not be written", async () => {
      const s = answering(null);
      const host = make(s.write);
      host.writeStoredMarker(5);
      host.writeStoredMarker(5);
      await settle();
      expect(s.sent).to.have.length(4);
      host.writeStoredMarker(5);
      await settle();
      expect(s.sent).to.have.length(8);
    });
  });

  describe("contract events", () => {
    const emit = async (write: any) => {
      const machine: any = new VirtualMachine("", {} as any, { post: write } as any);
      new EventEngine(machine.nodeEvents, "c", UMID, 1, (id, error: any) => ActiveLogger.error(error, `Event row not written ${id}`)).emit("x", { n: 1 });
    };
    pins("event row", emit, /Event row not written/);

    it("are waited for when a worker ends", async () => {
      let landed = false;
      await emit(() => new Promise((r) => realSetTimeout(() => ((landed = true), r({ ok: true })), 40)));
      await StreamUpdater.flushEventPosts();
      expect(landed).to.equal(true);
      expect((StreamUpdater as any).pendingEventPosts.size).to.equal(0);
    });
  });

  describe("error documents", () => {
    const raise = async (write: any) => {
      const given: any[] = [];
      const shared = new Shared(false, { $umid: UMID, $tx: {}, $nodes: {} } as any, { post: write } as any, {
        emitFailed: (r: any) => given.push(r),
        giveFailure: (r: any) => given.push(r),
      } as any);
      await shared.raiseLedgerError(1510, new Error("the real reason"));
      return given;
    };
    pins("protocol", raise, /Database Error Log Issues/, 2);

    it("the client gets the reason of the failure whether or not the document was written", async () => {
      expect(await raise(async () => ({ ok: true, id: "doc" }))).to.deep.equal([{ status: 1510, error: "the real reason - Error doc" }]);
      for (const answer of [null, ERROR]) {
        expect(await raise(async () => answer)).to.deep.equal([{ status: 1510, error: "the real reason" }]);
      }
    });

    pins("1610", async (write) => Object.assign(Object.create(Host.prototype), { processPending: {}, dbErrorConnection: { post: write } }).broadcastResolver(UMID), /Rebroadcast failure not recorded/);

    const walk = { complete: false, stoppedAt: "could not recover x", frontier: UMID };
    pins("950 of a walk", (write) => E.recordIncompleteWalk({ dbErrorConnection: { post: write } }, "s", walk, "f", "#1"), /950 not written/);
  });

  describe("SPI on a node that is not the origin", () => {
    let n = 0;
    const realRepair = E.repairHistoryInBackground;
    const realBackfill = E.backfillUmid;
    beforeEach(() => {
      Home.reference = "me";
      ActiveOptions.set("consensus", { reached: 66 });
      E.repairHistoryInBackground = () => undefined;
      E.backfillUmid = async () => true;
    });
    afterEach(() => {
      ActiveOptions.set("consensus", undefined);
      E.repairHistoryInBackground = realRepair;
      E.backfillUmid = realBackfill;
    });

    const run = async (post: any, bulk: (docs: any[], options: any) => any = () => ({ ok: true })) => {
      const id = `${++n}`.padStart(64, "w");
      const umid = `u${id}`;
      const winner = { _id: id, _rev: "5-winner" };
      const released: string[] = [];
      const writes: any[] = [];
      const puts: any[] = [];
      let held: any = { notFound: true };
      const nodes = { me: { vote: false, commit: false, error: "Stream Position Incorrect" }, b: { vote: true, commit: true } };
      const host: any = {
        resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
        reference: "me",
        pending: async () => ({ status: 200, data: { $umid: umid, $tx: { $contract: "c".repeat(64), $i: { [id]: {} }, $o: {} }, $nodes: nodes } }),
        release: (u: string) => released.push(u),
        neighbourhood: { isMember: () => true, keys: () => [], count: () => 4, knockAll: async () => [[winner], [winner], [winner]] },
        dbConnection: {
          get: async () => held,
          put: async (doc: any) => (puts.push(doc), { ok: true }),
          bulkDocs: async (docs: any[], options: any) => {
            writes.push({ docs, options });
            const answer = bulk(docs, options);
            if (answer?.ok) held = docs[0];
            return answer;
          },
        },
        dbErrorConnection: { post },
      };
      await Endpoints.InternalInitalise(host, { $umid: umid, $tx: { $contract: "c" }, $broadcast: true, $unanimous: true } as any, "10.0.0.2");
      await settle(100);
      return { released, writes, puts, umid, winner };
    };

    pins("950 of a repair", run, /950 not written/);

    it("releases the streams when the 950 is not written", async () => {
      for (const post of [async () => null, async () => ERROR, async () => { throw new Error("down"); }]) {
        const r = await run(post);
        expect(r.released).to.include(r.umid);
      }
    });

    it("creates a document it does not hold at the network's revision, in one write", async () => {
      const r = await run(async () => ({ ok: true }));
      expect(r.puts).to.deep.equal([]);
      expect(r.writes).to.deep.equal([{ docs: [r.winner], options: { new_edits: false } }]);
    });

    it("tries that write again, and does not count one the store never took", async () => {
      let calls = 0;
      const later = await run(async () => ({ ok: true }), () => (++calls === 1 ? null : { ok: true }));
      expect(later.writes).to.have.length(2);
      expect(errors().filter((e) => /SPI REWRITE FAILED/.test(e))).to.have.length(0);
      await run(async () => ({ ok: true }), () => ERROR);
      expect(errors().filter((e) => /SPI REWRITE FAILED/.test(e))).to.have.length(1);
    });
  });

  describe("catch-up", () => {
    const deps = (dbConnection: any): any => {
      const host: any = Object.create(Host.prototype);
      Object.assign(host, { dbConnection, dbEventConnection: {}, neighbourhood: { get: () => ({}) } });
      const realInterval = global.setInterval;
      (global as any).setInterval = () => ({ unref() {} });
      try {
        host.startCatchup();
      } finally {
        global.setInterval = realInterval;
      }
      return host.catchupDeps;
    };
    const doc = { _id: "s", _rev: "7-net" };

    it("creates a document this node does not hold at the network's revision", async () => {
      const writes: any[] = [];
      const answers = [null, { ok: true }];
      const d = deps({ get: async () => ({ notFound: true }), bulkDocs: async (docs: any, options: any) => (writes.push({ docs, options }), answers.shift()) });
      expect(await d.rewrite(doc)).to.equal(true);
      expect(writes).to.deep.equal(Array(2).fill({ docs: [doc], options: { new_edits: false } }));
    });
    it("says so when it could not", async () => {
      const d = deps({ get: async () => ({ notFound: true }), bulkDocs: async () => ERROR });
      expect(await d.rewrite(doc)).to.equal(false);
    });
  });

  describe("failed transactions kept for hybrids", () => {
    const entry: any = { $umid: UMID, $tx: {}, $sigs: {}, $datetime: new Date(0), $nodes: { a: { vote: true } } };
    const none = { exists: async () => false };
    const record = (post: any) => recordFailed({ post }, none, entry, 40300);

    it("two calls when both are confirmed", async () => {
      const s = answering({ ok: true });
      expect(await record(s.write)).to.equal(true);
      expect(s.sent.map((d) => d._id)).to.deep.equal([`failed:${UMID}`, `fail:0,${UMID}`]);
    });
    it("tries each again, and writes the row only after its record", async () => {
      const s = answering(null, ERROR, { ok: true }, null, { ok: true });
      expect(await record(s.write)).to.equal(true);
      expect(s.sent.map((d) => d._id.split(":")[0])).to.deep.equal(["failed", "failed", "failed", "fail", "fail"]);
    });
    it("says so, and writes no row, when the record is not written", async () => {
      const s = answering(ERROR);
      expect(await record(s.write)).to.equal(false);
      expect(s.sent.every((d) => d._id === `failed:${UMID}`)).to.equal(true);
      expect(errors().some((e) => /Failed transaction record not written/.test(e))).to.equal(true);
    });
  });

  describe("the restore agent's error documents", () => {
    const keep: any = {};
    let calls: string[];
    beforeEach(() => {
      calls = [];
      for (const k of ["errorDatabase", "errorArchive"]) keep[k] = (Provider as any)[k];
    });
    afterEach(() => Object.assign(Provider, keep));
    /** An agent without its constructor's timers */
    const agent = (put: any, purge: any = async () => ({ success: "ok" })) => {
      (Provider as any).errorArchive = { purge: async () => ({ success: "ok" }), put: async (d: any) => (calls.push("copy"), put(d)) };
      (Provider as any).errorDatabase = { purge: async (d: any) => (calls.push("remove"), purge(d)), put: async (d: any) => (calls.push("put"), put(d)) };
      return Object.create(Interagent.prototype) as any;
    };

    it("copies, then removes, one call each", async () => {
      await agent(async () => ({ ok: true })).archive({ _id: "d" }, true);
      expect(calls).to.deep.equal(["copy", "remove"]);
    });
    it("removes only after the copy is confirmed", async () => {
      const s = answering(null, ERROR, { ok: true });
      await agent(s.write).archive({ _id: "d" }, true);
      expect(calls).to.deep.equal(["copy", "copy", "copy", "remove"]);
    });
    for (const answer of [null, ERROR]) {
      it(`keeps the document when the copy gets ${answer ? "an error" : "no answer"}`, async () => {
        const error = await agent(async () => answer).archive({ _id: "d" }, true).catch((e: any) => e);
        expect(error).to.be.instanceOf(Error);
        expect(calls).to.not.include("remove");
      });
    }
    it("tries the removal again", async () => {
      const s = answering(null, ERROR, { success: "ok" });
      await agent(async () => ({ ok: true }), s.write).archive({ _id: "d" });
      expect(calls).to.deep.equal(["remove", "remove", "remove"]);
    });
    it("goes on with the other documents when one cannot be archived", async () => {
      const a = agent(async () => ({ ok: true }), async (d: any) => (d._id === "bad" ? null : { success: "ok" }));
      const removed: string[] = [];
      const purge = Provider.errorDatabase.purge;
      Provider.errorDatabase.purge = async (d: any) => (removed.push(d._id), purge(d));
      (Provider.errorDatabase as any).allDocs = async () => ({ rows: [{ _id: "good", processed: true }, { _id: "bad", processed: true }] });
      await a.skippedChecker();
      expect(removed).to.include("good");
      expect(errors().some((e) => /Error Document bad not finished/.test(e))).to.equal(true);
    });
    it("gives every write and removal the write timeout", async () => {
      const waits: any[] = [];
      const store = () => ({
        put: async (_: any, t: any) => (waits.push(["put", t]), { ok: true }),
        purge: async (_: any, t: any) => (waits.push(["purge", t]), { success: "ok" }),
      });
      const a = agent(null);
      Object.assign(Provider, { errorArchive: store(), errorDatabase: store() });
      await a.archive({ _id: "d" }, true);
      await a.retryLater({ _id: "d", umid: UMID });
      expect(waits).to.deep.equal([["purge", 30], ["put", 30], ["purge", 30], ["put", 30]]);
    });
    pins("retry count", (write) => agent(write).retryLater({ _id: "d", umid: UMID }), /Could not record retry/);
  });

  describe("a hybrid's own store", () => {
    const processor = (data: any) =>
      new Processor({
        store: { data, events: { post: async () => ({ ok: true }) } } as any,
        sources: { peers: [], supernodes: [] },
        lookup: {} as any,
        events: { emit: async () => undefined },
        context: () => undefined,
        contracts: null,
      } as any) as any;

    for (const answer of [null, ERROR]) {
      it(`logs a rollback and volatile the store answers ${answer ? "an error" : "nothing"} for`, async () => {
        const held: any = { a: { _id: "a", _rev: "2-x" }, b: { _id: "b", _rev: "1-x" } };
        const p = processor({ get: async (id: string) => held[id] ?? { notFound: true }, bulkDocs: async () => answer, purge: async () => answer });
        await p.rollback({ a: { _id: "a", _rev: "1-y" } }, ["a", "b"]);
        expect(errors().filter((e) => /Rollback of [ab] failed/.test(e))).to.have.length(2);
        p.writeUmidDoc = async () => undefined;
        await p.finishCommitted({ umid: UMID }, {}, false, { volatile: { v: { _id: "v" } }, events: [] });
        expect(errors().filter((e) => /Volatile of .* not written/.test(e))).to.have.length(1);
      });
    }
    pins("cursor", (put) => saveCursor({ events: { get: async () => ({ notFound: true }), put } } as any, "umid:5,e"), /Cursor umid:5,e not confirmed/);

    it("logs a setup stream that was not written at bootstrap, and goes on", async () => {
      const setup = {
        _id: "setup", _rev: "3-s", consensus: { reached: 60 },
        neighbourhood: [{ host: "h", port: 1, identity: { type: "rsa", public: new ActiveCrypto.KeyPair("rsa").generate().pub.pkcs8pem } }],
      };
      for (const [answer, logged] of [[{ ok: true }, 0], [null, 1], [ERROR, 1]] as [any, number][]) {
        logs = [];
        const result = await bootstrapNode({
          upstreams: [{ id: "up", bootstrap: async () => ({ setup, required: [] }) }],
          version: "5.1.0",
          store: { data: { get: async () => ({ notFound: true }), bulkDocs: async () => answer } },
        } as any);
        expect(result.setup).to.equal(setup);
        expect(errors().filter((e) => /setup stream setup@3-s was not written/.test(e))).to.have.length(logged);
      }
    });
    it("logs nothing when it is confirmed", async () => {
      const p = processor({ get: async (id: string) => ({ _id: id, _rev: "1-x" }), bulkDocs: async () => ({ ok: true }), purge: async () => ({ success: "ok" }) });
      await p.rollback({}, ["b"]);
      expect(errors()).to.deep.equal([]);
    });
  });
});
