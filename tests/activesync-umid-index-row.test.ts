import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { backfillUmid, postIndexRow, readHeld, replaySpiEvents, SyncContext, walkUmidHistory, writeMissing } from "../packages/activesync/src/umid";

/**
 * The umid index row a node adds when it adopts a umid it missed.
 *
 * The events database holds a `umid:<ms>,<umid>` row for every transaction a
 * node committed, and the `umids` / `transactions` routes list those rows so
 * a consumer can catch up from a cursor. A node that SPI repaired adopted the
 * `<umid>:umid` document but never wrote the row, so the umid was readable
 * and absent from the listing for good (restore skips umids already held).
 *
 * The row is keyed by WRITE time, like the one restore writes for a umid it
 * fetches. The events database is node-local and outside consensus, and the
 * umid document carries the transaction's own `$datetime`, so nothing is lost
 * by the key being relative to this node's writes. What a write-time key buys
 * is that a consumer reading on from a recent row normally sees the late row; a
 * `$datetime` key would land behind its cursor and be skipped.
 */

const UMID = "7b7e58dde9e3afaa7c1e0b1729c614751b7488962e7e3eb1176686589b274e89";
// A day old, so a write-time key and a $datetime key cannot be mistaken
const OLD_DATETIME = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const networkDoc = () => ({
  _id: `${UMID}:umid`,
  umid: { $umid: UMID, $datetime: OLD_DATETIME },
  events: [{ _id: `event:1,${UMID}`, name: "Moved", data: {} }],
});

function context(opts: { held?: boolean; writeFails?: boolean; rowFails?: boolean } = {}) {
  const log: string[] = [];
  const posted: any[] = [];
  const local = new Set<string>(opts.held ? [`${UMID}:umid`] : []);
  const ctx: SyncContext = {
    store: {
      get: async (id: string) => {
        if (!local.has(id)) throw new Error("not found");
        return networkDoc();
      },
      bulkDocs: async (docs: any[]) => {
        if (opts.writeFails) return {};
        for (const d of docs) local.add(d._id);
        log.push("umid doc written");
        return { ok: true };
      },
    },
    events: {
      post: async (doc: any) => {
        if (opts.rowFails && String(doc._id).startsWith("umid:")) throw new Error("events db down");
        log.push(`posted ${doc._id}`);
        posted.push(doc);
        return { ok: true };
      },
    },
    peers: { umid: async () => [networkDoc(), networkDoc()] },
  };
  return { ctx, log, posted };
}

const rows = (posted: any[]) => posted.filter((d) => String(d._id).startsWith("umid:"));

describe("backfillUmid - the umid index row for an adopted umid", () => {
  it("writes umid:<write time ms>,<umid> when it adopts a missing umid", async () => {
    const { ctx, posted } = context();
    const before = Date.now();
    expect(await backfillUmid(ctx, UMID)).to.equal(true);
    const after = Date.now();

    const found = rows(posted);
    expect(found, "exactly one index row").to.have.length(1);
    const match = /^umid:(\d+),(.+)$/.exec(found[0]._id);
    expect(match, `id shape ${found[0]._id}`).to.not.equal(null);
    expect(match![2]).to.equal(UMID);
    const ms = Number(match![1]);
    expect(ms, "keyed by write time").to.be.within(before, after);
    expect(ms, "not the transaction's old $datetime").to.not.equal(new Date(OLD_DATETIME).getTime());
    expect(Object.keys(found[0]), "the row carries only its id, as a committed one does").to.deep.equal(["_id"]);
  });

  it("writes the row only after the umid document landed", async () => {
    const { ctx, log } = context();
    await backfillUmid(ctx, UMID);
    const doc = log.indexOf("umid doc written");
    const row = log.findIndex((l) => l.startsWith("posted umid:"));
    expect(doc).to.be.greaterThan(-1);
    expect(row, "row after the document").to.be.greaterThan(doc);
  });

  it("writes no row when the umid document could not be written", async () => {
    const { ctx, posted } = context({ writeFails: true });
    expect(await backfillUmid(ctx, UMID)).to.equal(false);
    expect(rows(posted)).to.have.length(0);
  });

  it("writes no row for a umid it already holds, so a repeat pass adds no duplicate", async () => {
    const { ctx, posted } = context({ held: true });
    expect(await backfillUmid(ctx, UMID)).to.equal(true);
    expect(rows(posted)).to.have.length(0);
    // its events are still replayed, as before
    expect(posted.map((d) => d._id)).to.contain(`event:1,${UMID}`);
  });

  it("a failing row post does not undo the adoption", async function () {
    this.timeout(5000);
    const { ctx, posted } = context({ rowFails: true });
    ctx.indexRow = (umid) => postIndexRow(ctx.events, umid);
    expect(await backfillUmid(ctx, UMID)).to.equal(true);
    expect(posted.map((d) => d._id), "events still replayed").to.contain(`event:1,${UMID}`);
  });

  // The request helper never rejects: a dropped connection resolves null and
  // a store error resolves its body
  for (const [name, answer] of [["null", null], ["a store error", { ok: false, error: "disk full" }]] as const) {
    it(`posts the row again under the same id when the store answers ${name}`, async () => {
      const { ctx, posted } = context();
      const sent: string[] = [];
      ctx.indexRow = (umid) => postIndexRow(ctx.events, umid);
      const post = ctx.events.post;
      ctx.events.post = async (doc: any) => {
        if (!String(doc._id).startsWith("umid:")) return post(doc);
        sent.push(doc._id);
        return sent.length < 3 ? answer : post(doc);
      };
      expect(await backfillUmid(ctx, UMID)).to.equal(true);
      expect(sent).to.have.length(3);
      expect(new Set(sent).size, "one key for every attempt").to.equal(1);
      expect(rows(posted)).to.have.length(1);
    });

    it(`logs the row and keeps the adoption when the store always answers ${name}`, async function () {
      this.timeout(5000);
      const { ctx, posted } = context();
      ctx.indexRow = (umid) => postIndexRow(ctx.events, umid);
      const post = ctx.events.post;
      ctx.events.post = async (doc: any) => (String(doc._id).startsWith("umid:") ? answer : post(doc));
      const logged: any[] = [];
      const real = ActiveLogger.error;
      (ActiveLogger as any).error = (...a: any[]) => logged.push(a);
      try {
        expect(await backfillUmid(ctx, UMID)).to.equal(true);
      } finally {
        (ActiveLogger as any).error = real;
      }
      expect(logged.map((a) => String(a[1])).filter((m) => /index row umid:\d+,.* not written/.test(m))).to.have.length(1);
      expect(posted.map((d) => d._id)).to.contain(`event:1,${UMID}`);
    });
  }

  it("does not wait for the row unless asked, so a repair holding streams is not held up", async () => {
    const { ctx } = context();
    const post = ctx.events.post;
    ctx.events.post = (doc: any) => (String(doc._id).startsWith("umid:") ? new Promise(() => undefined) : post(doc));
    expect(await backfillUmid(ctx, UMID)).to.equal(true);
  });

  it("two adoptions of the same umid at once leave one index row", async () => {
    // The 500ms-deferred non-origin repair and a history walk can both reach
    // the same umid before either has written it; each used to see "not held".
    const { ctx, posted } = context();
    const [a, b] = await Promise.all([backfillUmid(ctx, UMID), backfillUmid(ctx, UMID)]);
    expect(a && b).to.equal(true);
    expect(rows(posted), "one row, not one per caller").to.have.length(1);
  });
});

describe("Adopting a umid tells the host (Activesync)", () => {
  it("calls onAdopted with the umid and document once it is written, and not when the write fails", async () => {
    const calls: string[] = [];
    const ok = context();
    ok.ctx.onAdopted = (umid) => calls.push(umid);
    await backfillUmid(ok.ctx, UMID);
    expect(calls).to.deep.equal([UMID]);
    const bad = context({ writeFails: true });
    bad.ctx.onAdopted = (umid) => calls.push("bad" + umid);
    await backfillUmid(bad.ctx, UMID);
    expect(calls).to.deep.equal([UMID]);
  });

  it("is not undone by the host failing to take it", async () => {
    const c = context();
    c.ctx.onAdopted = () => { throw new Error("boom"); };
    expect(await backfillUmid(c.ctx, UMID)).to.equal(true);
  });
});

describe("a store that does not answer (Activesync)", function () {
  this.timeout(10000);

  // What ActiveDSConnect resolves: the document, { notFound: true } when there
  // is none, null for a dropped connection, an error body for a store error
  const store = (over: { get?: (n: number, held: any) => any; bulk?: (n: number, land: () => void) => any }) => {
    let held: any;
    const seen = { reads: 0, writes: [] as any[][], held: () => held };
    const db: any = {
      get: async () => {
        const answer = held ?? { notFound: true, code: "LEVEL_NOT_FOUND" };
        return over.get ? over.get(++seen.reads, answer) : answer;
      },
      bulkDocs: async (...args: any[]) => {
        seen.writes.push(JSON.parse(JSON.stringify(args)));
        const land = () => (held = args[0][0]);
        if (over.bulk) return over.bulk(seen.writes.length, land);
        land();
        return { ok: true };
      },
    };
    return { db, seen };
  };
  const netDoc = () => ({ ...networkDoc(), _rev: "1-aaaa" });
  const sync = (db: any) => {
    const posted: string[] = [];
    const ctx: SyncContext = {
      store: db,
      events: { post: async (d: any) => (posted.push(d._id), { ok: true }) },
      peers: { umid: async () => [netDoc(), netDoc()] },
    };
    return { ctx, listed: () => posted.filter((id) => id.startsWith("umid:")) };
  };

  for (const [name, answer] of [["null", null], ["a store error", { ok: false, error: "disk" }]] as const) {
    it(`a write that landed but was answered ${name} is adopted, listed once and not sent again`, async () => {
      const { db, seen } = store({ bulk: (_n, land) => (land(), answer) });
      const { ctx, listed } = sync(db);
      expect(await backfillUmid(ctx, UMID)).to.equal(true);
      expect(seen.writes).to.have.length(1);
      expect(listed()).to.have.length(1);
    });

    it(`a write that did not land, answered ${name}, is sent again unchanged`, async () => {
      const { db, seen } = store({ bulk: (n, land) => (n < 3 ? answer : (land(), { ok: true })) });
      const { ctx, listed } = sync(db);
      expect(await backfillUmid(ctx, UMID)).to.equal(true);
      expect(seen.writes).to.have.length(3);
      expect(seen.writes[2]).to.deep.equal(seen.writes[0]);
      expect(listed()).to.have.length(1);
    });

    it(`a held umid whose first read is answered ${name} is not adopted again`, async () => {
      const { db, seen } = store({ get: (n) => (n === 1 ? answer : netDoc()) });
      const { ctx, listed } = sync(db);
      expect(await backfillUmid(ctx, UMID)).to.equal(true);
      expect(seen.writes).to.have.length(0);
      expect(listed()).to.have.length(0);
    });

    it(`a umid whose every read is answered ${name} is left, not adopted`, async () => {
      const { db, seen } = store({ get: () => answer });
      const { ctx, listed } = sync(db);
      expect(await backfillUmid(ctx, UMID)).to.equal(false);
      expect(seen.reads).to.equal(4);
      expect(seen.writes).to.have.length(0);
      expect(listed()).to.have.length(0);
    });

    it(`a walk that reads back only ${name} after adopting is not complete`, async () => {
      const { db } = store({ get: (_n, now) => (now.notFound ? now : answer) });
      const { ctx } = sync(db);
      expect((await walkUmidHistory(ctx, "s", UMID)).complete).to.equal(false);
    });
  }

  it("does not send a write again while it cannot tell whether it landed", async () => {
    const { db, seen } = store({ bulk: () => null, get: () => null });
    const err = await writeMissing(db, netDoc()).then(() => undefined, (e) => e);
    expect(err).to.be.an("error");
    expect(seen.writes).to.have.length(1);
  });

  it("does not write over another revision", async () => {
    const { db, seen } = store({ bulk: () => null, get: () => ({ _id: `${UMID}:umid`, _rev: "2-b" }) });
    const err = await writeMissing(db, netDoc()).then(() => undefined, (e) => e);
    expect(err).to.be.an("error");
    expect(seen.writes).to.have.length(1);
  });

  it("reads undefined only for a document the store says it does not have", async () => {
    expect(await readHeld({ get: async () => ({ notFound: true }) }, "x")).to.equal(undefined);
    expect(await readHeld({ get: async () => ({ _id: "x" }) }, "x")).to.deep.equal({ _id: "x" });
  });

  for (const [name, answer] of [["null", null], ["a store error", { ok: false, error: "disk" }]] as const) {
    it(`an event answered ${name} is logged and not said to be replayed`, async () => {
      const errors: string[] = [];
      const warns: string[] = [];
      const real = { error: ActiveLogger.error, warn: ActiveLogger.warn };
      (ActiveLogger as any).error = (_e: any, m: string) => errors.push(m);
      (ActiveLogger as any).warn = (m: string) => warns.push(m);
      const replay = (events: string[]) =>
        replaySpiEvents(
          { events: { post: async (e: any) => (e._id === "event:1-2,U" ? answer : { ok: true }) } } as any,
          { umid: { $umid: "U" }, events: events.map((_id) => ({ _id })) }
        );
      try {
        await replay(["event:1-1,U", "event:1-2,U", "event:1-3,U"]);
        await replay(["event:1-2,U"]);
      } finally {
        Object.assign(ActiveLogger, real);
      }
      expect(errors).to.deep.equal(Array(2).fill("SPI UMID U - failed to replay event event:1-2,U"));
      expect(warns).to.deep.equal(["SPI UMID U - replayed 2 event(s)"]);
    });
  }

  it("gives every read 30 seconds", async () => {
    const reads: any[][] = [];
    let writes = 0;
    const db: any = {
      get: async (...args: any[]) => (reads.push(args), { notFound: true }),
      bulkDocs: async () => (++writes > 1 ? { ok: true } : null),
    };
    await readHeld(db, "x");
    await writeMissing(db, { _id: "x", _rev: "1-a" });
    expect(reads).to.deep.equal([["x", undefined, 30], ["x", undefined, 30]]);
  });

  it("gives the row and the document 30 seconds an attempt", async () => {
    const timeouts: any[] = [];
    await postIndexRow({ post: async (_d: any, t?: number) => (timeouts.push(t), { ok: true }) }, UMID);
    const { db, seen } = store({});
    await writeMissing(db, netDoc());
    expect(timeouts).to.deep.equal([30]);
    expect(seen.writes[0][2]).to.equal(30);
  });
});
