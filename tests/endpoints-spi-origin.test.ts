import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";
import { ActiveLogger } from "@activeledger/activelogger";

// The origin node's stream-position self repair (SPI) inside
// ExternalInitalise: when the network disagrees with this node about a
// stream's revision, the origin asks every node, adopts the revision a
// majority agree on, and resubmits the transaction under a new umid.
describe("Endpoints.ExternalInitalise - origin SPI repair (Activeledger)", () => {
  const realRef = Home.reference;
  const realRepair = (Endpoints as any).repairHistoryInBackground;
  let repaired: string[];
  let n = 0;

  beforeEach(() => {
    Home.reference = "me";
    ActiveOptions.set("consensus", { reached: 66 });
    repaired = [];
    (Endpoints as any).repairHistoryInBackground = (_h: any, id: string) =>
      repaired.push(id);
  });
  afterEach(() => {
    Home.reference = realRef;
    ActiveOptions.set("consensus", undefined);
    (Endpoints as any).repairHistoryInBackground = realRepair;
  });

  const SPI = "Stream Position Incorrect";
  const spiVotes = () => ({
    me: { vote: false, commit: false, error: SPI },
    b: { vote: false, commit: false, error: SPI },
    c: { vote: false, commit: false, error: SPI },
  });

  const fixture = (
    stale: string,
    networkAnswers: () => Promise<any[]>,
    fixedId?: string
  ) => {
    // Unique per test: the "already rewrote this" memory is process wide
    const streamId = fixedId || `${++n}`.padStart(64, "e");
    const written: any[] = [];
    const released: any[] = [];
    const pendingCalls: any[] = [];
    const replies = [
      () =>
        Promise.resolve({
          status: 200,
          data: {
            $umid: "first",
            $tx: { $contract: "c".repeat(64), $i: { [streamId]: {} }, $o: {} },
            $nodes: spiVotes(),
          },
        }),
      () =>
        Promise.resolve({
          status: 200,
          data: {
            $umid: "second",
            $nodes: { me: { vote: true, commit: true } },
          },
        }),
    ];
    const resent: any[] = [];
    const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: (...a: any[]) => resent.push(a),
      reference: "me",
      pending: (entry: any) => {
        pendingCalls.push(JSON.parse(JSON.stringify(entry)));
        return replies.shift()!();
      },
      release: (...a: any[]) => released.push(a),
      neighbourhood: { isMember: () => true, keys: () => [], count: () => 4, knockAll: networkAnswers },
      dbConnection: {
        get: async () => ({ _id: streamId, _rev: stale }),
        bulkDocs: async (docs: any[], opts: any) => (
          written.push({ docs, opts }), { ok: true }
        ),
      },
    };
    return { host, streamId, written, released, pendingCalls, resent };
  };

  const submit = (host: any) =>
    Endpoints.ExternalInitalise(
      host,
      {
        $tx: {
          $namespace: "default",
          $contract: "c".repeat(64),
          $i: { signer: {} },
        },
        $sigs: { signer: "s" },
      },
      "1.2.3.4",
      { exists: async () => false } as any
    );

  it("adopts the revision the majority reported, then resubmits under a fresh umid", async () => {
    let id = "";
    const f = fixture("1-stale", async () => {
      const winner = { _id: id, _rev: "2-winner" };
      return [[winner], [winner], [winner]];
    });
    id = f.streamId;

    const reply = await submit(f.host);

    // The winning document was written with its revision forced
    expect(f.written).to.have.length(1);
    expect(f.written[0].docs).to.deep.equal([{ _id: id, _rev: "2-winner" }]);
    expect(f.written[0].opts).to.deep.equal({
      new_edits: true,
      force_rev: "2-winner",
    });
    expect(repaired).to.deep.equal([id]);
    // Resubmitted: a different umid, without the first round's votes
    expect(f.pendingCalls).to.have.length(2);
    expect(f.pendingCalls[1].$umid).to.not.equal(f.pendingCalls[0].$umid);
    expect(f.pendingCalls[1].$nodes).to.equal(undefined);
    // The first round's locks were released before the retry
    expect(f.released[0][0]).to.equal(f.pendingCalls[0].$umid);
    // The umid it gave up is remembered, so the same bytes are not run again under it
    expect(f.resent).to.have.length(1);
    expect(f.resent[0][0]).to.equal(f.pendingCalls[0].$umid);
    expect(f.resent[0][1]).to.equal(f.pendingCalls[1].$umid);
    // And the client gets the retried outcome
    expect(reply.content.$umid).to.equal("second");
    expect(reply.content.$summary.commit).to.equal(1);
  });

  for (const [what, first, writes] of [["in one write", { ok: true }, 1], ["trying again when it is not confirmed", null, 2]] as [string, any, number][]) {
    it(`creates a stream it does not hold at the network's revision, ${what}`, async () => {
      let id = "";
      const winner = () => ({ _id: id, _rev: "2-winner" });
      const f = fixture("", async () => [[winner()], [winner()], [winner()]]);
      id = f.streamId;
      const answers = [first, { ok: true }];
      f.host.dbConnection = {
        get: async () => ({ notFound: true }),
        bulkDocs: async (docs: any[], opts: any) => (f.written.push({ docs, opts }), answers.shift()),
      };
      const reply = await submit(f.host);
      expect(f.written).to.deep.equal(Array(writes).fill({ docs: [winner()], opts: { new_edits: false } }));
      expect(repaired).to.deep.equal([id]);
      expect(reply.content.$umid).to.equal("second");
    });
  }

  it("waits as long as resendDelay says before it resubmits after a repair", async () => {
    const E = Endpoints as any;
    const real = E.resendDelay;
    const asked: number[][] = [];
    E.resendDelay = (...a: number[]) => (asked.push(a), 500);
    try {
      let id = "";
      const f = fixture("1-stale", async () => {
        const winner = { _id: id, _rev: "2-winner" };
        return [[winner], [winner], [winner]];
      });
      id = f.streamId;
      const pending = f.host.pending;
      const sentAt: number[] = [];
      f.host.pending = (entry: any) => (sentAt.push(Date.now()), pending(entry));
      await submit(f.host);
      expect(asked).to.deep.equal([[50, 0]]);
      expect(sentAt).to.have.length(2);
      // The lookup itself starts after 100 ms
      expect(sentAt[1] - sentAt[0]).to.be.at.least(590);
    } finally {
      E.resendDelay = real;
    }
  });

  it("asks once and does not wait for slow answers: the client is waiting for this reply", async () => {
    const originalWait = Endpoints.SPI_ASK_WAIT;
    (Endpoints as any).SPI_ASK_WAIT = 5000;
    try {
      let asks = 0;
      const f = fixture("1-stale", async () => (asks++, []));
      const started = Date.now();
      const reply = await submit(f.host);
      expect(asks).to.equal(1);
      expect(Date.now() - started).to.be.lessThan(1000);
      expect(f.written).to.have.length(0);
      expect(f.released.length).to.be.greaterThan(0);
      expect(reply.statusCode).to.equal(200);
    } finally {
      (Endpoints as any).SPI_ASK_WAIT = originalWait;
    }
  });

  it("asks once and does not wait when neighbours hold the stream or failed to answer: the client is waiting", async () => {
    const originalWait = Endpoints.SPI_ASK_WAIT;
    (Endpoints as any).SPI_ASK_WAIT = 5000;
    try {
      for (const bad of [[{ _id: "x", locked: true }], { error: true, from: "n" }]) {
        let asks = 0;
        const f = fixture("1-stale", async () => (asks++, [bad, bad, bad]));
        const started = Date.now();
        const reply = await submit(f.host);
        expect(asks).to.equal(1);
        expect(Date.now() - started).to.be.lessThan(1000);
        expect(f.written).to.have.length(0);
        expect(reply.statusCode).to.equal(200);
      }
    } finally {
      (Endpoints as any).SPI_ASK_WAIT = originalWait;
    }
  });

  it("leaves a document alone that already has the winning revision", async () => {
    let id = "";
    const f = fixture("2-winner", async () => {
      const winner = { _id: id, _rev: "2-winner" };
      return [[winner], [winner], [winner]];
    });
    id = f.streamId;

    const reply = await submit(f.host);

    expect(f.written).to.have.length(0);
    // Nothing changed so the client hears the failure, no resubmission
    expect(f.pendingCalls).to.have.length(1);
    expect(reply.statusCode).to.equal(200);
    expect(reply.content.$umid).to.equal("first");
    expect(reply.content.$summary.errors).to.deep.equal([SPI, SPI, SPI]);
    expect(f.released[0][0]).to.equal("first");
  });

  it("does not act on too few answers from the network", async () => {
    const f = fixture("1-stale", async () => []);

    const reply = await submit(f.host);

    expect(f.written).to.have.length(0);
    expect(f.pendingCalls).to.have.length(1);
    expect(reply.content.$umid).to.equal("first");
    expect(reply.content.$summary.commit).to.equal(0);
  });

  it("tells the client the original failure when the rewrite itself fails", async () => {
    let id = "";
    const f = fixture("1-stale", async () => {
      const winner = { _id: id, _rev: "2-winner" };
      return [[winner], [winner], [winner]];
    });
    id = f.streamId;
    // The store reports failures as anything but { ok: true }
    f.host.dbConnection.bulkDocs = async () => ({ error: "conflict" });

    const reply = await submit(f.host);

    expect(f.pendingCalls).to.have.length(1);
    expect(repaired).to.deep.equal([]);
    expect(reply.content.$summary.errors).to.deep.equal([SPI, SPI, SPI]);
  });

  it("does not rewrite when the network is forked at the same position", async () => {
    let id = "";
    const f = fixture("1-stale", async () => {
      const a = { _id: id, _rev: "2-aaaa" };
      const b = { _id: id, _rev: "2-bbbb" };
      return [[a], [a], [b], [b]];
    });
    id = f.streamId;

    const reply = await submit(f.host);

    // Either side's revision would destroy the other's transaction
    expect(f.written).to.have.length(0);
    expect(repaired).to.deep.equal([]);
    expect(f.pendingCalls).to.have.length(1);
    expect(reply.content.$umid).to.equal("first");
    expect(reply.content.$summary.errors).to.deep.equal([SPI, SPI, SPI]);
  });

  it("does not rewrite when the agreeing nodes are outnumbered by silent ones", async () => {
    let id = "";
    const f = fixture("1-stale", async () => {
      const winner = { _id: id, _rev: "2-winner" };
      const locked = { _id: id, locked: true };
      return [[winner], [winner], [locked], [locked]];
    });
    id = f.streamId;

    const reply = await submit(f.host);

    expect(f.written).to.have.length(0);
    expect(f.pendingCalls).to.have.length(1);
    expect(reply.content.$umid).to.equal("first");
  });

  it("does not ask the network anything when the failure is not a position error", async () => {
    let asked = 0;
    const f = fixture("1-stale", async () => (asked++, []));
    const other = "Deterministic Stream Name Exists";
    const firstReply = f.host.pending;
    f.host.pending = (entry: any) =>
      firstReply(entry).then((r: any) => {
        for (const k of Object.keys(r.data.$nodes)) {
          r.data.$nodes[k].error = other;
        }
        return r;
      });

    const reply = await submit(f.host);

    expect(asked).to.equal(0);
    expect(f.written).to.have.length(0);
    expect(reply.content.$summary.errors).to.deep.equal([other, other, other]);
  });

  it("resends the same transaction when a node answers 200 with no data", async () => {
    const f = fixture("1-stale", async () => []);
    const real = f.host.pending;
    let calls = 0;
    f.host.pending = (entry: any) => {
      calls++;
      if (calls === 1) {
        f.pendingCalls.push(JSON.parse(JSON.stringify(entry)));
        return Promise.resolve({ status: 200, data: undefined });
      }
      // Later calls follow the fixture's script (first round, then retry)
      return real(entry);
    };
    // The script has a "first" and a "second" reply; the empty answer
    // consumed neither, so the resend gets the SPI-failed first round.

    const reply = await submit(f.host);

    // Resent under the same umid, with the first attempt's node state gone
    expect(f.pendingCalls[1].$umid).to.equal(f.pendingCalls[0].$umid);
    expect(f.pendingCalls[1].$nodes).to.equal(undefined);
    // The empty answer's locks were released before the resend
    expect(f.released[0][0]).to.equal(f.pendingCalls[0].$umid);
    // The client got the answer of the resend, not an empty one
    expect(reply.content.$umid).to.equal("first");
  });

  describe("fork logging", () => {
    const realWarn = ActiveLogger.warn;
    const realError = ActiveLogger.error;
    const realNow = Date.now;
    let warns: string[];
    let errors: string[];
    let clock: number;

    beforeEach(() => {
      warns = [];
      errors = [];
      clock = 1_000_000;
      (ActiveLogger as any).warn = (m: any) => warns.push(String(m));
      (ActiveLogger as any).error = (m: any) => errors.push(String(m));
      Date.now = () => clock;
    });
    afterEach(() => {
      (ActiveLogger as any).warn = realWarn;
      (ActiveLogger as any).error = realError;
      Date.now = realNow;
    });

    const forked = (id: string) => async () => {
      const a = { _id: id, _rev: "2-aaaa" };
      const b = { _id: id, _rev: "2-bbbb" };
      return [[a], [b], [a], [b]];
    };
    const round = async (id: string, answers: (id: string) => any) => {
      const f = fixture("1-stale", answers(id), id);
      await submit(f.host);
      return f;
    };
    const forkId = () => `${++n}`.padStart(64, "f");

    it("logs a fork once, at error level, with the readable block and a JSON line", async () => {
      const id = forkId();
      const f = await round(id, forked);

      expect(errors).to.have.length(1);
      expect(warns.filter((w) => w.includes("NOWINNER"))).to.have.length(0);
      const entry = errors[0];
      expect(entry).to.contain(`stream ${id}`);
      expect(entry).to.contain("first"); // the umid that exposed it
      expect(entry).to.contain("2-aaaa");
      expect(entry).to.contain("2-bbbb");
      expect(entry).to.contain("NO action");
      const json = JSON.parse(entry.split("SPI_FORK ")[1]);
      expect(json.stream).to.equal(id);
      expect(json.umid).to.equal("first");
      expect(json.revisions.map((r: any) => r.nodes)).to.have.deep.members([
        [0, 2],
        [1, 3],
      ]);
      // Logging only: nothing was rewritten
      expect(f.written).to.have.length(0);
    });

    it("rate limits the same fork within the interval, then logs again with a count", async () => {
      const id = forkId();
      await round(id, forked);
      clock += Endpoints.FORK_LOG_INTERVAL_MS - 1;
      await round(id, forked);
      await round(id, forked);
      expect(errors).to.have.length(1);

      clock += 1;
      await round(id, forked);
      expect(errors).to.have.length(2);
      expect(errors[1]).to.contain("Seen 4 times since first logged");
      expect(errors[1]).to.contain("SPI_FORK ");
    });

    it("keeps a different forked stream's limit separate", async () => {
      await round(forkId(), forked);
      await round(forkId(), forked);
      expect(errors).to.have.length(2);
    });

    it("still warns, one line, for an abstention that is not a fork", async () => {
      const id = forkId();
      await round(id, (i) => async () => [
        [{ _id: i, _rev: "2-a" }],
        [{ _id: i, _rev: "2-b" }],
        [{ _id: i, _rev: "2-c" }],
        [{ _id: i, _rev: "2-d" }],
      ]);
      expect(errors).to.have.length(0);
      const w = warns.filter((x) => x.includes("SPI NOWINNER #1"));
      expect(w).to.have.length(1);
      expect(w[0]).to.contain(id);
      expect(w[0]).to.contain("no revision reached consensus");
    });
  });
});

describe("Endpoints.streams - single revision lookups (Activeledger)", () => {
  it("returns the stream document at the revision asked for", async () => {
    const asked: any[] = [];
    const reply = await Endpoints.streams(
      {
        get: async (id: string, o: any) => (
          asked.push([id, o]), { _id: id, _rev: "3-abc" }
        ),
      } as any,
      { $stream: "s1", $rev: "3-abc" }
    );
    expect(asked).to.deep.equal([["s1", { _rev: "3-abc" }]]);
    expect(reply).to.deep.equal({
      statusCode: 200,
      content: { _id: "s1", _rev: "3-abc" },
    });
  });

  it("returns an empty list when the database answers with another revision", async () => {
    const reply = await Endpoints.streams(
      { get: async () => ({ _id: "s1", _rev: "4-other" }) } as any,
      { $stream: "s1", $rev: "3-abc" }
    );
    expect(reply).to.deep.equal({ statusCode: 200, content: [] });
  });

  it("returns an empty list when the revision is not there", async () => {
    const reply = await Endpoints.streams(
      { get: () => Promise.reject(new Error("missing")) } as any,
      { $stream: "s1", $rev: "3-abc" }
    );
    expect(reply).to.deep.equal({ statusCode: 200, content: [] });
  });

  it("refuses volatile streams with 403", async () => {
    let caught: any;
    await Endpoints.streams({} as any, {
      $stream: "s1:volatile",
      $rev: "1-a",
    }).catch((e: any) => (caught = e));
    expect(caught).to.deep.equal({
      statusCode: 403,
      content: "Request not allowed",
    });
  });

  it("serves a caller that is not a neighbour stream ids and their :stream, :data and :umid documents only", async () => {
    const db = {
      allDocs: async (o: any) => ({ rows: o.keys.map((id: string) => ({ id, doc: { _id: id, _rev: "1-a" } })) }),
      get: async (id: string) => ({ _id: id, _rev: "1-a" }),
    } as any;
    const ok = (await Endpoints.streams(db, { $streams: ["s1", "s1:stream", "s1:data", "u1:umid"] }, undefined, true)) as any;
    expect(ok.statusCode).to.equal(200);
    for (const body of [
      { $streams: ["_design/x"] },
      { $streams: ["s1", "s1:other"] },
      { $streams: ["_x:umid"] },
      { $stream: "_local/x", $rev: "1-a" },
    ]) {
      let caught: any;
      await Endpoints.streams(db, body, undefined, true).catch((e: any) => (caught = e));
      expect(caught, JSON.stringify(body)).to.deep.equal({ statusCode: 403, content: "Request not allowed" });
    }
    // A neighbour still reads any document but volatile
    const neighbour = (await Endpoints.streams(db, { $stream: "_local/x", $rev: "1-a" })) as any;
    expect(neighbour.statusCode).to.equal(200);
  });

  it("answers 500 for a request that names neither streams nor a revision", async () => {
    for (const body of [{}, { $stream: "s1" }, { $rev: "1-a" }]) {
      let caught: any;
      await Endpoints.streams({} as any, body).catch((e: any) => (caught = e));
      expect(caught, JSON.stringify(body)).to.deep.equal({
        statusCode: 500,
        content: "Internal Server Error",
      });
    }
  });

  it("reports the locked streams alone when the database read fails", async () => {
    const reply = await Endpoints.streams(
      { allDocs: () => Promise.reject(new Error("io")) } as any,
      { $streams: ["a".repeat(64)] }
    );
    expect(reply).to.deep.equal({ statusCode: 200, content: [] });
  });
});

describe("Endpoints.InternalInitalise - non-origin SPI repair (Activeledger)", () => {
  const realRef = Home.reference;
  const realRepair = (Endpoints as any).repairHistoryInBackground;
  const realBackfill = Endpoints.backfillUmid;
  let n = 1000;

  afterEach(() => {
    Home.reference = realRef;
    ActiveOptions.set("consensus", undefined);
    (Endpoints as any).repairHistoryInBackground = realRepair;
    Endpoints.backfillUmid = realBackfill;
  });

  const run = async (opts: { stale: string; knownRev?: boolean; unanimous?: boolean; silentAsks?: number; busyAsks?: number; failedAsks?: number; scripted?: "lock" | "down"; partial?: boolean }) => {
    Home.reference = "me";
    ActiveOptions.set("consensus", { reached: 66 });
    const repaired: string[] = [];
    const backfilled: string[] = [];
    (Endpoints as any).repairHistoryInBackground = (_h: any, id: string) =>
      repaired.push(id);
    Endpoints.backfillUmid = (async (_h: any, umid: string) => {
      backfilled.push(umid);
      return true;
    }) as any;

    const id = `${++n}`.padStart(64, "n");
    const winner = { _id: id, _rev: "5-winner" };
    let asks = 0;
    const puts: any[] = [];
    const bulk: any[] = [];
    const errorDocs: any[] = [];
    const released: any[] = [];
    const entry: any = { $umid: `umid-${id}`, $tx: { $contract: "c" }, $broadcast: true, $unanimous: opts.unanimous };
    const replies = [
      () =>
        Promise.resolve({
          status: 200,
          data: {
            $umid: entry.$umid,
            $tx: { $contract: "c".repeat(64), $i: { [id]: {} }, $o: {} },
            // This node disagrees with a network that committed
            $nodes: {
              me: { vote: false, commit: false, error: "Stream Position Incorrect" },
              b: { vote: true, commit: true },
            },
          },
        }),
    ];
    const host: any = {
      resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
      reference: "me",
      pending: () => replies.shift()!(),
      release: (...a: any[]) => released.push(a),
      neighbourhood: {
        count: () => 4,
        // `silentAsks` asks get no answer at all before the network answers
        // `busyAsks` asks find two of the three neighbours holding the stream under a transaction
        // (the locked marker), `failedAsks` find two knocks failed: three answers each, one able to vote
        knockAll: async (_endpoint: string, body: any) => {
          const ask = asks++;
          if (opts.scripted) {
            // The neighbours answer through the real stream endpoint. On the first ask the stream is held
            // by a transaction on them ("lock") or two of them do not answer ("down"); it is let go
            // before the second ask, so only an ask made again can see the network's revision.
            const db: any = {
              allDocs: async ({ keys }: { keys: string[] }) => ({
                rows: keys.map((k) => ({ doc: k === id ? winner : undefined })),
              }),
            };
            const neighbour: any = { willNotCommit: () => false };
            if (ask === 0 && opts.scripted === "lock") Locker.hold(id, "scripted-holder");
            try {
              return await Promise.all(
                [0, 1, 2].map(async (i) =>
                  ask === 0 && opts.scripted === "down" && i > 0
                    ? { error: true, from: `n${i}` }
                    : ((await Endpoints.streams(db, body, neighbour)) as any).content
                )
              );
            } finally {
              if (ask === 0) Locker.release(id, "scripted-holder");
            }
          }
          if (ask < (opts.silentAsks ?? 0)) return [];
          const marker = [{ _id: id, locked: true }];
          const failed = { error: true, from: "n" };
          if (opts.partial) {
            // The stream itself is reported by all three, its :stream meta by one only (the others hold it)
            const metaId = `${id}:stream`;
            return [[winner, { _id: metaId, _rev: "5-meta" }], [winner, { _id: metaId, locked: true }], [winner, { _id: metaId, locked: true }]];
          }
          if (ask < (opts.busyAsks ?? 0)) return [[winner], marker, marker];
          if (ask < (opts.failedAsks ?? 0)) return [[winner], failed, failed];
          return [[winner], [winner], [winner]];
        },
      },
      dbConnection: {
        get: async () => (opts.knownRev ? { _id: id, _rev: opts.stale } : {}),
        put: async (doc: any) => puts.push(doc),
        bulkDocs: async (docs: any[], o: any) => (bulk.push({ docs, o }), { ok: true }),
      },
      dbErrorConnection: { post: async (doc: any) => (errorDocs.push(doc), { ok: true }) },
    };
    const reply = await Endpoints.InternalInitalise(host, entry, "10.0.0.2");
    // The repair runs a moment after the neighbour has been answered
    await new Promise((r) => setTimeout(r, 700));
    return { reply, id, puts, bulk, errorDocs, released, repaired, backfilled, entry, asks: () => asks };
  };

  it("answers the neighbour first, then rewrites the stream to the revision the network agreed", async () => {
    const r = await run({ stale: "4-old", knownRev: true });

    expect(r.reply.statusCode).to.equal(200);
    expect(r.bulk).to.have.length(1);
    expect(r.bulk[0].o).to.deep.equal({ new_edits: true, force_rev: "5-winner" });
    // The stream existed, so no base document is created first
    expect(r.puts).to.have.length(0);
    expect(r.repaired).to.deep.equal([r.id]);
    expect(r.backfilled).to.deep.equal([r.entry.$umid]);
    // A 950 checker is left so the missing umid is looked for later
    expect(r.errorDocs).to.have.length(1);
    expect(r.errorDocs[0]).to.include({ code: 950, processed: false, umid: r.entry.$umid });
    expect(r.released.map((x: any) => x[0])).to.include(r.entry.$umid);
  });

  it("when the neighbour has already been answered, asks again if nobody answers the first time, then rewrites", async () => {
    const originalWait = Endpoints.SPI_ASK_WAIT;
    (Endpoints as any).SPI_ASK_WAIT = 1;
    try {
      const r = await run({ stale: "4-old", knownRev: true, silentAsks: 1 });
      expect(r.asks()).to.equal(2);
      expect(r.bulk).to.have.length(1);
      expect(r.bulk[0].o).to.deep.equal({ new_edits: true, force_rev: "5-winner" });
    } finally {
      (Endpoints as any).SPI_ASK_WAIT = originalWait;
    }
  });

  it("asks once, without waiting, when the neighbour's reply is held for this repair", async () => {
    const originalWait = Endpoints.SPI_ASK_WAIT;
    (Endpoints as any).SPI_ASK_WAIT = 5000;
    try {
      // Unanimous: the reply to the neighbour waits for the repair to finish
      const started = Date.now();
      const r = await run({ stale: "4-old", knownRev: true, unanimous: true, silentAsks: 5 });
      expect(r.asks()).to.equal(1);
      expect(Date.now() - started).to.be.lessThan(3000);
    } finally {
      (Endpoints as any).SPI_ASK_WAIT = originalWait;
    }
  });

  for (const [what, opt] of [["hold the stream under a transaction", "busyAsks"], ["failed to answer", "failedAsks"]] as const) {
    it(`when the neighbour has already been answered, asks again if too many neighbours ${what}, then rewrites`, async () => {
      const originalWait = Endpoints.SPI_ASK_WAIT;
      (Endpoints as any).SPI_ASK_WAIT = 1;
      try {
        const r = await run({ stale: "4-old", knownRev: true, [opt]: 1 });
        // Three answers came back the first time, so the old count was satisfied; only one could vote
        expect(r.asks()).to.equal(2);
        expect(r.bulk).to.have.length(1);
        expect(r.bulk[0].o).to.deep.equal({ new_edits: true, force_rev: "5-winner" });
      } finally {
        (Endpoints as any).SPI_ASK_WAIT = originalWait;
      }
    });

    it(`asks once, without waiting, and does not rewrite on one vote when the neighbour's reply is held and neighbours ${what}`, async () => {
      const originalWait = Endpoints.SPI_ASK_WAIT;
      (Endpoints as any).SPI_ASK_WAIT = 5000;
      try {
        const started = Date.now();
        const r = await run({ stale: "4-old", knownRev: true, unanimous: true, [opt]: 5 });
        expect(r.asks()).to.equal(1);
        expect(Date.now() - started).to.be.lessThan(3000);
        expect(r.bulk).to.have.length(0);
      } finally {
        (Endpoints as any).SPI_ASK_WAIT = originalWait;
      }
    });

    it(`keeps asking no more than the set number of times when neighbours ${what} every time`, async () => {
      const originalWait = Endpoints.SPI_ASK_WAIT;
      (Endpoints as any).SPI_ASK_WAIT = 1;
      try {
        const r = await run({ stale: "4-old", knownRev: true, [opt]: 99 });
        expect(r.asks()).to.equal(Endpoints.SPI_ASK_TRIES);
        expect(r.bulk).to.have.length(0);
      } finally {
        (Endpoints as any).SPI_ASK_WAIT = originalWait;
      }
    });
  }

  for (const [script, what] of [["lock", "the neighbours hold the stream under a transaction"], ["down", "two neighbours do not answer"]] as const) {
    it(`scripted, with the real stream endpoint: ${what} on the first ask and not on the second, so the repair has to ask again to heal`, async () => {
      const originalWait = Endpoints.SPI_ASK_WAIT;
      (Endpoints as any).SPI_ASK_WAIT = 1;
      try {
        const r = await run({ stale: "4-old", knownRev: true, scripted: script });
        expect(r.asks()).to.equal(2);
        expect(r.bulk).to.have.length(1);
        expect(r.bulk[0].docs.map((d: any) => d._rev)).to.include("5-winner");
        expect(r.bulk[0].o).to.deep.equal({ new_edits: true, force_rev: "5-winner" });
      } finally {
        (Endpoints as any).SPI_ASK_WAIT = originalWait;
      }
    });
  }

  it("repairs the streams enough neighbours reported even when another stream is short: the gate counts entries, the tally decides each stream", async () => {
    // A stricter gate (every stream needs enough reporters before any is looked at) would skip the
    // stream below, which three neighbours agreed on, because its meta could be reported by one.
    const originalWait = Endpoints.SPI_ASK_WAIT;
    (Endpoints as any).SPI_ASK_WAIT = 1;
    try {
      const r = await run({ stale: "4-old", knownRev: true, partial: true });
      expect(r.asks()).to.equal(Endpoints.SPI_ASK_TRIES); // the short meta was worth asking about again
      expect(r.bulk).to.have.length(1);
      expect(r.bulk[0].docs.map((d: any) => d._id)).to.deep.equal([r.id]); // only the stream, not the meta
      expect(r.bulk[0].o).to.deep.equal({ new_edits: true, force_rev: "5-winner" });
    } finally {
      (Endpoints as any).SPI_ASK_WAIT = originalWait;
    }
  });

  it("creates the stream at the network's revision when this node had never seen it", async () => {
    const r = await run({ stale: "", knownRev: false });

    expect(r.puts).to.deep.equal([]);
    expect(r.bulk).to.deep.equal([{ docs: [{ _id: r.id, _rev: "5-winner" }], o: { new_edits: false } }]);
  });
});
