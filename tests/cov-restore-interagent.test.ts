import { Interagent } from "../packages/restore/src/modules/interagent/interagent";
import { Provider } from "../packages/restore/src/modules/provider/provider";
import { ErrorCodes } from "../packages/restore/src/modules/interagent/error-codes.enum";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveOptions } from "@activeledger/activeoptions";
import { expect } from "chai";
import "mocha";

/**
 * Interagent against in-process fakes of the stores and the network.
 */
describe("Restore Interagent (cov)", () => {
  const realSetTimeout = global.setTimeout;
  const saved: any = {};
  let timers: { fn: Function; ms: number }[];
  let logs: { level: string; msg: any }[];
  let purged: any[];
  let kept: any[];
  let archived: any[];
  let putArchive: any[];
  let live: Record<string, any>;
  let bulk: any[];
  let posted: any[];
  let knockCalls: any[];
  let knockResult: any[];
  let rows: any[];
  let allDocsOptions: any;
  const origLog: any = {};

  const build = (): any => {
    // Capture the constructor's timers rather than letting a 5s loop run
    (global as any).setTimeout = (fn: Function, ms: number) => {
      timers.push({ fn, ms });
      return 0 as any;
    };
    try {
      return new Interagent() as any;
    } finally {
      (global as any).setTimeout = realSetTimeout;
    }
  };

  beforeEach(() => {
    timers = [];
    logs = [];
    purged = [];
    kept = [];
    archived = [];
    putArchive = [];
    live = {};
    bulk = [];
    posted = [];
    knockCalls = [];
    knockResult = [];
    rows = [];
    allDocsOptions = undefined;
    for (const k of ["database", "errorDatabase", "errorArchive", "eventDatabase", "network", "neighbourCount", "consensusReachedAmount"]) {
      saved[k] = (Provider as any)[k];
    }
    for (const l of ["info", "warn", "error"]) {
      origLog[l] = (ActiveLogger as any)[l];
      (ActiveLogger as any)[l] = (msg: any, other?: any) => {
        logs.push({ level: l, msg: other ?? msg });
      };
    }
    // Four nodes at 75%: two neighbours have to give the same document
    (Provider as any).neighbourCount = 4;
    (Provider as any).consensusReachedAmount = 75;
    (Provider as any).database = {
      exists: async (id: string) => id in live,
      get: async (id: string) => {
        if (!(id in live)) throw new Error("missing");
        return live[id];
      },
      bulkDocs: async (docs: any[], opts: any) => {
        bulk.push({ docs, opts });
        return { ok: true };
      },
    };
    (Provider as any).errorDatabase = {
      allDocs: async (o: any) => {
        allDocsOptions = o;
        return { rows };
      },
      purge: async (d: any) => {
        purged.push(d);
        return { success: "ok" };
      },
      put: async (d: any) => {
        kept.push(JSON.parse(JSON.stringify(d)));
        return { ok: true };
      },
    };
    (Provider as any).errorArchive = {
      purge: async (d: any) => {
        archived.push(d);
      },
      put: async (d: any) => {
        putArchive.push(d);
        return { ok: true };
      },
    };
    (Provider as any).eventDatabase = {
      post: async (d: any) => {
        posted.push(d);
        return { ok: true };
      },
    };
    (Provider as any).network = {
      neighbourhood: {
        knockAll: async (...args: any[]) => {
          knockCalls.push(args);
          return knockResult;
        },
      },
    };
  });

  afterEach(() => {
    (global as any).setTimeout = realSetTimeout;
    for (const k of Object.keys(saved)) (Provider as any)[k] = saved[k];
    for (const l of Object.keys(origLog)) (ActiveLogger as any)[l] = origLog[l];
  });

  const umidDoc = (id: string, extra: any = {}) => ({
    _id: id + ":umid",
    umid: { $umid: id },
    ...extra,
  });

  describe("start up", () => {
    it("waits 5s before starting the checker", () => {
      build();
      expect(timers.length).to.equal(1);
      expect(timers[0].ms).to.equal(5000);
    });

    it("runs a check on start and re-arms 5s later, even if the check throws", async () => {
      (Provider as any).errorDatabase.allDocs = async () => {
        throw new Error("db down");
      };
      const ia = build();
      const start = timers.shift()!;
      // the checker's re-arm timer should be captured
      (global as any).setTimeout = (fn: Function, ms: number) => {
        timers.push({ fn, ms });
        return 0 as any;
      };
      start.fn();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      (global as any).setTimeout = realSetTimeout;
      expect(timers.length).to.equal(1);
      expect(timers[0].ms).to.equal(5000);
      expect(logs.some((l) => l.level === "error" && l.msg === "Skipped Error Checker")).to.equal(true);
      expect(ia).to.not.equal(undefined);
      // firing the re-armed timer checks again
      let checks = 0;
      (Provider as any).errorDatabase.allDocs = async () => {
        checks++;
        return { rows: [] };
      };
      // Firing it re-arms it again: keep that timer ours, or a real one would
      // go on checking every 5 s for the rest of the test run
      (global as any).setTimeout = (fn: Function, ms: number) => {
        timers.push({ fn, ms });
        return 0 as any;
      };
      timers[0].fn();
      await new Promise((r) => setImmediate(r));
      (global as any).setTimeout = realSetTimeout;
      expect(checks).to.equal(1);
    });
  });

  describe("skippedChecker", () => {
    it("asks for at most 200 documents with their bodies", async () => {
      const ia = build();
      await ia.skippedChecker();
      expect(allDocsOptions).to.deep.equal({ include_docs: true, limit: 200 });
    });

    it("does nothing with no rows", async () => {
      const ia = build();
      logs.length = 0;
      await ia.skippedChecker();
      expect(purged).to.deep.equal([]);
      expect(logs.length).to.equal(0);
    });

    it("archives a processed doc without storing it, and processes the rest", async () => {
      const done = { _id: "done", processed: true };
      const fresh = { _id: "fresh", code: 9999, umid: "u" };
      rows = [done, fresh];
      const ia = build();
      await ia.skippedChecker();
      expect(purged.map((d) => d._id).sort()).to.deep.equal(["done", "fresh"]);
      // processed ones are not kept in the archive
      expect(putArchive).to.deep.equal([]);
      expect(fresh).to.have.property("processed", true);
      expect(done).to.not.have.property("processedAt");
      expect(logs.some((l) => /Checking 2 Documents/.test(String(l.msg)))).to.equal(true);
    });
  });

  describe("processDocument", () => {
    it("records a position error in the archive and does not touch the store", async () => {
      const ia = build();
      const doc = { _id: "e1", code: ErrorCodes.StreamPositionIncorrect, umid: "u1" };
      await ia.processDocument(doc);
      expect(purged).to.deep.equal([doc]);
      expect(archived).to.deep.equal([doc]);
      expect(putArchive).to.deep.equal([doc]);
      expect(doc).to.have.property("processed", true);
      expect(doc.processedAt).to.be.instanceOf(Date);
      expect(bulk).to.deep.equal([]);
      expect(knockCalls).to.deep.equal([]);
    });

    it("ignores codes it does not act on, removing without archiving", async () => {
      const ia = build();
      const doc = { _id: "e2", code: ErrorCodes.Unknown, umid: "u2" };
      await ia.processDocument(doc);
      expect(purged).to.deep.equal([doc]);
      expect(putArchive).to.deep.equal([]);
      expect(knockCalls).to.deep.equal([]);
      expect(bulk).to.deep.equal([]);
    });

    it("archives a missing-stream error, fetching nothing, when the umid is already held", async () => {
      live["u3:umid"] = umidDoc("u3");
      const ia = build();
      const doc = { _id: "e3", code: ErrorCodes.StreamNotFound, umid: "u3" };
      await ia.processDocument(doc);
      expect(knockCalls).to.deep.equal([]);
      expect(bulk).to.deep.equal([]);
      expect(putArchive).to.deep.equal([doc]);
      expect(purged).to.deep.equal([doc]);
    });

    it("archives on the next pass a document whose copy failed after its umid was stored", async () => {
      knockResult = [umidDoc("u3"), umidDoc("u3")];
      const stored = { _id: "e3", code: ErrorCodes.StreamNotFound, umid: "u3" };
      (Provider as any).errorDatabase.allDocs = async () => ({ rows: purged.length ? [] : [{ ...stored }] });
      const put = (Provider as any).errorArchive.put;
      (Provider as any).errorArchive.put = async () => ({ status: 500 });
      const ia = build();
      await ia.skippedChecker();
      expect(bulk).to.have.length(1);
      expect(purged).to.deep.equal([]);

      live["u3:umid"] = umidDoc("u3");
      (Provider as any).errorArchive.put = put;
      await ia.skippedChecker();
      expect(bulk).to.have.length(1);
      expect(putArchive.map((d) => d._id)).to.deep.equal(["e3"]);
      expect(purged.map((d) => d._id)).to.deep.equal(["e3"]);
    });

    it("fetches a missing umid from the neighbours, inserts it and archives the error", async () => {
      const good = umidDoc("u4", { events: [{ _id: "event:1-1,u4" }] });
      knockResult = [good, JSON.parse(JSON.stringify(good))];
      const ia = build();
      const doc = { _id: "e4", code: ErrorCodes.StreamNotFound, umid: "u4" };
      await ia.processDocument(doc);
      expect(knockCalls).to.deep.equal([["umid/u4", null, true]]);
      expect(bulk).to.deep.equal([{ docs: [good], opts: { new_edits: false } }]);
      expect(posted.length).to.equal(2);
      expect(posted[0]._id).to.match(/^umid:\d+,u4$/);
      expect(posted[1]).to.deep.equal({ _id: "event:1-1,u4" });
      expect(putArchive).to.deep.equal([doc]);
    });

    it("takes the answer most neighbours gave", async () => {
      const a = umidDoc("u5", { v: "a" });
      const b = umidDoc("u5", { v: "b" });
      knockResult = [a, b, b, b];
      const ia = build();
      await ia.processDocument({ _id: "e5", code: ErrorCodes.StreamNotFound, umid: "u5" });
      expect(bulk[0].docs[0].v).to.equal("b");
    });

    it("takes a umid document only when as many neighbours as a vote needs gave the same one", async () => {
      knockResult = [umidDoc("u9")];
      const ia = build();
      await ia.processDocument({ _id: "e9", code: ErrorCodes.StreamNotFound, umid: "u9" });
      expect(bulk).to.deep.equal([]);
      expect(kept).to.have.length(1);
    });

    it("counts only answers that are the requested umid document", async () => {
      // Right $umid with another _id, and another umid's document
      knockResult = [
        umidDoc("u10", { _id: "other:umid" }),
        umidDoc("u10", { _id: "other:umid" }),
        umidDoc("u11"),
        umidDoc("u11"),
      ];
      const ia = build();
      await ia.processDocument({ _id: "e10", code: ErrorCodes.StreamNotFound, umid: "u10" });
      expect(bulk).to.deep.equal([]);
      expect(putArchive).to.deep.equal([]);
    });

    it("takes the agreed document when one neighbour gives another", async () => {
      const honest = umidDoc("u12", { v: "agreed" });
      knockResult = [umidDoc("u12", { v: "other" }), honest, JSON.parse(JSON.stringify(honest))];
      const ia = build();
      await ia.processDocument({ _id: "e12", code: ErrorCodes.StreamNotFound, umid: "u12" });
      expect(bulk[0].docs[0].v).to.equal("agreed");
    });

    it("takes neither umid document when as many neighbours gave each", async () => {
      const a = umidDoc("u13", { v: "a" });
      const b = umidDoc("u13", { v: "b" });
      knockResult = [a, { ...a }, b, { ...b }];
      await build().processDocument({ _id: "e13", code: ErrorCodes.StreamNotFound, umid: "u13" });
      expect(bulk).to.deep.equal([]);
    });

    it("takes neither of two different umid documents with one vote needed", async () => {
      (Provider as any).neighbourCount = 2;
      (Provider as any).consensusReachedAmount = 60;
      knockResult = [umidDoc("u14", { v: "a" }), umidDoc("u14", { v: "b" })];
      await build().processDocument({ _id: "e14", code: ErrorCodes.StreamNotFound, umid: "u14" });
      expect(bulk).to.deep.equal([]);
      knockResult = [umidDoc("u15")];
      await build().processDocument({ _id: "e15", code: ErrorCodes.StreamNotFound, umid: "u15" });
      expect(bulk).to.have.length(1);
    });

    it("from build 51370 prefers the document whose id is the id of its content", async () => {
      const was = [ActiveOptions.get("build", 0), ActiveOptions.get("security", {})];
      const umid: any = { $tx: { a: 1 }, $sigs: {}, $datetime: "2027-01-01T00:00:00.000Z" };
      umid.$umid = ActiveCrypto.TransactionId.derive(umid);
      const good = { _id: `${umid.$umid}:umid`, umid };
      const other = { ...good, umid: { ...umid, $tx: { a: 2 } } };
      const run = async (level: number, check?: string) => {
        bulk = [];
        ActiveOptions.set("build", level);
        ActiveOptions.set("security", { transactionIdCheck: check });
        knockResult = [good, other, { ...good }, { ...other }, { ...other }];
        await build().processDocument({ _id: "e16", code: ErrorCodes.StreamNotFound, umid: umid.$umid });
        return bulk[0].docs[0].umid.$tx.a;
      };
      try {
        expect(await run(51370, "enforce")).to.equal(1);
        expect(await run(51370)).to.equal(2);
        expect(await run(51369, "enforce")).to.equal(2);
      } finally {
        ActiveOptions.set("build", was[0]);
        ActiveOptions.set("security", was[1]);
      }
    });

    it("discards neighbour answers that carry no umid", async () => {
      const ia = build();
      knockResult = [{ error: "nope" }, { umid: {} }];
      const doc = { _id: "e6", code: ErrorCodes.StreamNotFound, umid: "u6" };
      await ia.processDocument(doc);
      expect(bulk).to.deep.equal([]);
      // nobody could supply it: kept for another try, not removed or archived
      expect(purged).to.deep.equal([]);
      expect(putArchive).to.deep.equal([]);
      expect(kept).to.have.length(1);
      expect(logs.some((l) => l.level === "error" && /not found #2/.test(String(l.msg)))).to.equal(true);
    });

    it("hashes answers the same way the network does", async () => {
      // Two byte-identical answers are one vote group
      const a = umidDoc("u7");
      const dup = JSON.parse(JSON.stringify(a));
      expect(ActiveCrypto.Hash.getHash(JSON.stringify(a))).to.equal(ActiveCrypto.Hash.getHash(JSON.stringify(dup)));
      knockResult = [a, dup];
      const ia = build();
      await ia.processDocument({ _id: "e7", code: ErrorCodes.StreamNotFound, umid: "u7" });
      expect(bulk.length).to.equal(1);
    });

    for (const [name, answer] of [["null", null], ["a store error", { ok: false, error: "disk" }]] as const) {
      it(`tries again later, and lists nothing, when the store answers ${name} to the umid document`, async function () {
        this.timeout(5000);
        knockResult = [umidDoc("u20"), umidDoc("u20")];
        (Provider as any).database.bulkDocs = async () => answer;
        await build().processDocument({ _id: "e20", code: ErrorCodes.StreamNotFound, umid: "u20" });
        expect(posted).to.deep.equal([]);
        expect(purged).to.deep.equal([]);
        expect(putArchive).to.deep.equal([]);
        expect(kept).to.have.length(1);
        expect(kept[0]).to.include({ _id: "e20", attempts: 1 });
        expect(kept[0].nextAttemptAt).to.be.greaterThan(Date.now());
      });
      it(`tries again later, asking nobody, when the store answers ${name} to whether it holds the umid`, async function () {
        this.timeout(5000);
        knockResult = [umidDoc("u21"), umidDoc("u21")];
        (Provider as any).database.exists = async () => false;
        (Provider as any).database.get = async () => answer;
        await build().processDocument({ _id: "e21", code: ErrorCodes.StreamNotFound, umid: "u21" });
        expect(knockCalls).to.deep.equal([]);
        expect(bulk).to.deep.equal([]);
        expect(kept).to.have.length(1);
        expect(putArchive).to.deep.equal([]);
      });
    }

    it("tries again later when the insert throws, and keeps the error document", async function () {
      this.timeout(5000);
      knockResult = [umidDoc("u8"), umidDoc("u8")];
      (Provider as any).database.bulkDocs = async () => {
        throw new Error("disk");
      };
      const ia = build();
      await ia.processDocument({ _id: "e8", code: ErrorCodes.StreamNotFound, umid: "u8" });
      expect(kept).to.have.length(1);
      expect(putArchive).to.deep.equal([]);
      expect(purged).to.deep.equal([]);
      expect(logs.some((l) => /Adding UMID failed/.test(String(l.msg)))).to.equal(true);
    });
  });

  describe("when nobody can supply the umid yet", () => {
    const missing = (extra: any = {}) => ({ _id: "r1", code: ErrorCodes.StreamNotFound, umid: "late", ...extra });

    it("keeps the document, counting the attempt and waiting 5s before the next", async () => {
      const before = Date.now();
      const doc = missing();
      await build().processDocument(doc);
      expect(purged).to.deep.equal([]);
      expect(kept).to.have.length(1);
      expect(kept[0].attempts).to.equal(1);
      expect(kept[0].nextAttemptAt).to.be.within(before + 5000, Date.now() + 5000);
      expect(kept[0].processed).to.not.equal(true);
    });

    it("waits longer each time, and no longer than the last wait", async () => {
      const waits: number[] = [];
      for (const attempts of [1, 2, 3, 4, 5, 8]) {
        kept = [];
        const t = Date.now();
        await build().processDocument(missing({ attempts }));
        waits.push(Math.round((kept[0].nextAttemptAt - t) / 1000));
      }
      expect(waits).to.deep.equal([15, 60, 300, 900, 900, 900]);
    });

    it("gives up after ten attempts, archiving the document as failed", async () => {
      const doc = missing({ attempts: 9 });
      await build().processDocument(doc);
      expect(kept).to.deep.equal([]);
      expect(purged).to.deep.equal([doc]);
      expect(putArchive).to.deep.equal([doc]);
      expect(doc.attempts).to.equal(10);
      expect(logs.some((l) => l.level === "error" && /archived as failed/.test(String(l.msg)))).to.equal(true);
    });

    it("waits the last wait, not marked processed, when it cannot be archived after the last attempt", async () => {
      const put = (Provider as any).errorArchive.put;
      (Provider as any).errorArchive.put = async () => null;
      const before = Date.now();
      await build().processDocument(missing({ attempts: 9 }));
      expect(purged).to.deep.equal([]);
      expect(kept).to.have.length(1);
      expect(kept[0].attempts).to.equal(10);
      expect(kept[0].nextAttemptAt).to.be.within(before + 900000, Date.now() + 900000);
      expect(kept[0]).to.not.have.any.keys("processed", "processedAt");
      expect(logs.some((l) => l.level === "error" && /late.*not archived.*not confirmed by the store/.test(String(l.msg)))).to.equal(true);

      // Then archived, and not before
      (Provider as any).errorArchive.put = put;
      rows = [kept[0]];
      await build().skippedChecker();
      expect(putArchive).to.deep.equal([]);
      rows = [{ ...kept[0], nextAttemptAt: Date.now() - 1 }];
      await build().skippedChecker();
      expect(putArchive).to.have.length(1);
      expect(purged).to.have.length(1);
    });

    it("leaves a document alone until its wait is over", async () => {
      rows = [{ id: "r1", doc: missing({ attempts: 1, nextAttemptAt: Date.now() + 60000 }) }];
      rows = rows.map((r) => ({ ...r, ...r.doc }));
      await build().skippedChecker();
      expect(knockCalls).to.deep.equal([]);
      expect(kept).to.deep.equal([]);
      expect(purged).to.deep.equal([]);
    });

    it("tries a document again once its wait is over, and the next ones too", async () => {
      rows = [
        { id: "r2", ...missing({ _id: "r2", umid: "u2", attempts: 1, nextAttemptAt: Date.now() + 60000 }) },
        { id: "r1", ...missing({ attempts: 1, nextAttemptAt: Date.now() - 1 }) },
      ];
      await build().skippedChecker();
      // processed from the end of the list: r1 is due, r2 is waiting
      expect(knockCalls.map((c) => c[0])).to.deep.equal(["umid/late"]);
      expect(kept[0].attempts).to.equal(2);
    });

    it("carries on if the attempt cannot be recorded", async () => {
      (Provider as any).errorDatabase.put = async () => {
        throw new Error("conflict");
      };
      await build().processDocument(missing());
      expect(logs.some((l) => l.level === "error" && /Could not record retry/.test(String(l.msg)))).to.equal(true);
    });

    it("still removes the document once the umid arrives", async () => {
      knockResult = [umidDoc("late"), umidDoc("late")];
      await build().processDocument(missing({ attempts: 3 }));
      expect(kept).to.deep.equal([]);
      expect(putArchive).to.have.length(1);
    });
  });

  describe("verifyUmidNotFound", () => {
    it("is true when the store says it does not exist", async () => {
      expect(await build().verifyUmidNotFound("x")).to.equal(true);
    });
    it("is false when it exists and can be read", async () => {
      live["x:umid"] = { _id: "x:umid" };
      expect(await build().verifyUmidNotFound("x")).to.equal(false);
    });
    it("is true when exists lies and the read fails", async () => {
      (Provider as any).database.exists = async () => true;
      expect(await build().verifyUmidNotFound("x")).to.equal(true);
    });
  });

  describe("insertUmid", () => {
    it("resolves without writing for an empty document", async () => {
      await build().insertUmid(undefined);
      expect(bulk).to.deep.equal([]);
      expect(posted).to.deep.equal([]);
    });
    // The request helper never rejects: a dropped connection resolves null
    // and a store error resolves its body
    for (const [name, answer] of [["null", null], ["a store error", { ok: false, error: "disk" }]] as const) {
      const withRowAnswers = (failures: number) => {
        const sent: string[] = [];
        (Provider as any).eventDatabase.post = async (d: any) => {
          if (!String(d._id).startsWith("umid:")) return posted.push(d), { ok: true };
          sent.push(d._id);
          return sent.length <= failures ? answer : { ok: true };
        };
        return sent;
      };
      const added = () => ({ _id: "x:umid", umid: { $umid: "x" }, events: [{ _id: "event:1-1,x" }] });

      it(`posts the index row again under the same id when the store answers ${name}`, async () => {
        const sent = withRowAnswers(2);
        await build().insertUmid(added());
        expect(sent).to.have.length(3);
        expect(new Set(sent).size).to.equal(1);
      });
      it(`logs an index row the store always answers ${name} for, and still replays the events`, async function () {
        this.timeout(5000);
        withRowAnswers(Infinity);
        await build().insertUmid(added());
        expect(logs.some((l) => l.level === "error" && /index row umid:\d+,x not written/.test(String(l.msg)))).to.equal(true);
        expect(logs.some((l) => /UMID Added/.test(String(l.msg)))).to.equal(false);
        expect(posted).to.deep.equal([{ _id: "event:1-1,x" }]);
      });
    }
  });

  describe("setProcessed / archive", () => {
    it("rejects when archiving fails", async () => {
      (Provider as any).errorDatabase.purge = async () => {
        throw new Error("nope");
      };
      let err: any;
      try {
        await build().setProcessed({ _id: "z" }, true);
      } catch (e) {
        err = e;
      }
      expect(err.message).to.equal("Removal of z not confirmed by the store: nope");
    });
    it("replaces any earlier archive copy before storing", async () => {
      const order: string[] = [];
      (Provider as any).errorArchive.purge = async () => order.push("purge");
      (Provider as any).errorArchive.put = async () => (order.push("put"), { ok: true });
      await build().archive({ _id: "z" }, true);
      expect(order).to.deep.equal(["purge", "put"]);
    });
    it("does not touch the archive when not asked", async () => {
      await build().archive({ _id: "z" });
      expect(archived).to.deep.equal([]);
      expect(putArchive).to.deep.equal([]);
    });
  });
});
