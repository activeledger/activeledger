import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Host } from "../packages/network/src/network/host";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";
import { TxCounters } from "../packages/network/src/network/txcounters";
import { saysBehind } from "../packages/network/src/network/unsaved";
import { nodeSignature, signatureSaved } from "../packages/network/src/network/nodedelta";

/**
 * A transaction that ends on this node with an error, and that another node
 * reports it committed, is logged and counted once, with the reason here.
 */
describe("Host record of a transaction not saved here (Activenetwork)", () => {
  const realRef = Home.reference;
  const realRight = Home.right;
  const realWarn = ActiveLogger.warn;
  let consensus: any;
  let warned: string[];
  let stored: Set<string>;
  let asked: string[];
  let unreadable: boolean;

  const yes = { vote: true, commit: false };
  const saved = { vote: true, commit: true, streams: { new: [], updated: [{ id: "s", name: "s" }] } };
  const no = (error: string) => ({ vote: false, commit: false, error });
  const stream = "s".padEnd(64, "-");

  const makeHost = (): any => {
    const refs = ["me", "a", "b", "c"];
    const hood: any = Object.fromEntries(refs.map((reference) => [reference, { reference, isHome: false }]));
    const host = Object.create(Host.prototype);
    Object.assign(host, {
      reference: "me",
      host: "127.0.0.1",
      processPending: {},
      busyLocksQueue: { internal: [], external: [] },
      neighbourhood: {
        checkFirewall: () => true,
        isMember: (ref: string) => refs.includes(ref),
        count: () => refs.length,
        keys: () => refs,
        get: (ref?: string) => (ref ? hood[ref] : hood),
      },
      dbConnection: { get: async (id: string) => {
          asked.push(id);
          if (unreadable) return null;
          return stored.has(id) ? { _id: id } : { error: "not_found" };
        },
      },
      txCounters: new TxCounters(),
      findProcessor: () => ({ send: () => undefined }),
      getRobin: () => ({ pid: 7, send: () => undefined }),
      release: () => undefined,
      scheduleQueueRecheck: () => undefined,
    });
    return host;
  };

  const frame = (umid: string, nodes: any, over: any = {}): any => ({
    $umid: umid,
    $broadcast: true,
    $origin: "a",
    $revs: {},
    $tx: { $namespace: "n", $contract: "c", $i: { [stream]: {} }, $o: {} },
    $nodes: nodes,
    $$noreply: true,
    ...over,
  });
  const hear = (host: any, umid: string, nodes: any, over: any = {}) =>
    host.pending(frame(umid, nodes, over), "127.0.0.1", true, false, true);

  /** The worker's result, as the host's message handler gives it */
  const end = (host: any, umid: string, own: any, others: any = {}) => {
    const pending = host.processPending[umid];
    pending.entry.$nodes = { ...pending.entry.$nodes, ...others, me: own };
    pending.counted ??= own.error ? "refused" : "committed";
    pending.resolve({ status: 200, data: pending.entry });
  };

  const lines = () => warned.filter((line) => line.includes("not saved by this node"));
  const missed = (host: any) => host.txCounters.summary().sinceStart.missed;
  const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    warned = [];
    asked = [];
    unreadable = false;
    stored = new Set();
    Home.reference = "me";
    Home.right = { reference: "a" } as any;
    consensus = ActiveOptions.get<any>("consensus", undefined);
    ActiveOptions.set("consensus", { reached: 60 });
    (ActiveLogger as any).warn = (...args: any[]) => void warned.push(args.filter((a) => typeof a === "string").join(" "));
  });

  afterEach(() => {
    for (const owner of ["u", "holder"]) Locker.release([stream], owner);
    ActiveLogger.warn = realWarn;
    ActiveOptions.set("consensus", consensus);
    Home.reference = realRef;
    Home.right = realRight;
  });

  it("logs a no of this node when another node is already known to have committed it", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", no("Vote Failure - not today\nsecond line"), { a: saved, b: yes });
    expect(lines()).to.deep.equal([
      "u: committed by other nodes, not saved by this node. Reason here: Vote Failure - not today second line. " +
        "Heard so far: 2 other node(s) voted yes, 1 saved it (the first before it ended here). Consensus needs 3 of 4 votes",
    ]);
    expect(missed(host)).to.equal(1);
    // A no is settled: nothing is read for it
    expect(asked).to.deep.equal([]);
  });

  it("logs it once when the commits are heard after it ended, also when only the answer is kept by then", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", no("Failed Network Voting Timeout - Voters Timed Out - Error 1"), { a: yes });
    expect(lines()).to.deep.equal([]);
    host.keepVoteOnly("u");
    await hear(host, "u", { b: saved });
    await hear(host, "u", { c: saved });
    await wait();
    expect(lines()).to.have.length(1);
    expect(lines()[0]).to.contain("Voters Timed Out").and.contain("3 other node(s) voted yes, 2 saved it (the first after");
    expect(missed(host)).to.equal(1);
    // By then a repair can have stored it, so the store is asked
    expect(asked).to.deep.equal(["u:umid"]);
  });

  it("counts one refused for the state of its streams that another node committed, once, also when a repair stored it", async () => {
    const host = makeHost();
    const behind = () => host.txCounters.summary().reasons.sinceStart.behind;
    for (const [umid, reason, count] of [["u", "state", 1], ["v", "state", 2], ["w", "contract", 2]] as const) {
      await hear(host, umid, { a: yes }, { $tx: { $namespace: "n", $contract: "c", $i: {}, $o: {} } });
      host.processPending[umid].reason = reason;
      end(host, umid, no("Input Stream Position Incorrect"), { a: yes });
      host.keepVoteOnly(umid);
      if (umid === "v") stored.add("v:umid");
      await hear(host, umid, { b: saved });
      await hear(host, umid, { c: saved });
      await wait();
      expect(behind(), umid).to.equal(count);
    }
    expect(missed(host)).to.equal(2);
    // One that no other node committed
    await hear(host, "x", { a: yes }, { $tx: { $namespace: "n", $contract: "c", $i: {}, $o: {} } });
    host.processPending.x.reason = "state";
    end(host, "x", no("Stream(s) not found"), { a: no("Stream(s) not found") });
    await wait();
    expect(behind()).to.equal(2);
  });

  describe("a transaction that came in here, passed here, and did not pass the vote", () => {
    const moved = no("Input Stream Position Incorrect (2-a:2-b !== 1-a:1-b - Local)");
    const lost = no("Failed Network Voting Round - No Quorum");
    /** Ended on this node (of 4) for this reason; then the count that says it is behind */
    const ended = async (umid: string, over: any, reason: any, others: any, late: any[] = []) => {
      const host = makeHost();
      const tx = { $tx: { $namespace: "n", $contract: "c", $i: {}, $o: {} } };
      host.pending(frame(umid, undefined, { $origin: "me", ...tx, ...over }), "127.0.0.1", over.$origin === "a").catch(() => undefined);
      await wait();
      host.processPending[umid].reason = reason;
      end(host, umid, lost, others);
      host.keepVoteOnly(umid);
      for (const nodes of late) await hear(host, umid, nodes, { ...tx, ...over });
      await wait();
      expect(missed(host)).to.equal(0);
      return host.txCounters.summary().reasons.sinceStart.behind;
    };

    it("says this node is behind when most of the others have its streams at other positions, once", async () => {
      expect(await ended("u", {}, "network", { a: moved, b: moved })).to.equal(1);
      expect(await ended("u", {}, "network", { a: moved, b: moved }, [{ c: moved }])).to.equal(1);
      // Settled before enough of them were heard
      expect(await ended("u", {}, "network", { a: moved }, [{ b: moved }, { c: moved }])).to.equal(1);
    });

    it("says nothing when only a few of them do, or they refuse for something else", async () => {
      expect(await ended("u", {}, "network", { a: moved, b: yes, c: yes })).to.equal(0);
      expect(await ended("u", {}, "network", { a: no("Vote Failure - no"), b: no("Vote Failure - no"), c: moved })).to.equal(0);
      expect(await ended("u", {}, "network", { a: { ...moved, early: true }, b: moved })).to.equal(0);
    });

    it("says nothing when this node refused the client's positions as the others did, or another node sent it here", async () => {
      expect(await ended("u", {}, "state", { a: moved, b: moved, c: moved })).to.equal(0);
      expect(await ended("u", { $origin: "a" }, "network", { a: moved, b: moved, c: moved })).to.equal(0);
    });

    for (const instant of [false, true]) {
      it(`says nothing when it lost a race for its stream to one that still waits here${instant ? ", also when its client was answered before" : ""}`, async () => {
        for (const waits of [true, false]) {
          const host = makeHost();
          // The real one: it lets go of the locks at once, and starts the one that waits later
          host.release = Host.prototype.release;
          const started: string[][] = [];
          host.handOff = (freed: string[]) => started.push(freed);
          host.pending(frame("u", undefined, { $origin: "me", $revs: undefined }), "127.0.0.1").catch(() => undefined);
          await wait();
          if (waits) await hear(host, "v", { a: yes, b: yes, c: yes });
          expect(host.queuedStreams.has(stream)).to.equal(waits);
          Object.assign(host.processPending.u, { reason: "network", ...(instant ? { responded: true, answeredEarly: true } : {}) });
          const at: any[] = [];
          const real = (Host.prototype as any).noteUnsaved;
          (Host.prototype as any).noteUnsaved = function (...args: any[]) {
            at.push([Locker.is(stream, "u"), this.queuedStreams.has(stream), started.length]);
            return real.apply(this, args);
          };
          try {
            end(host, "u", lost, { a: moved });
          } finally {
            (Host.prototype as any).noteUnsaved = real;
          }
          // Still held, or let go of in the same step: the other has not started
          expect(at).to.deep.equal([[!instant, waits, 0]]);
          // It is gone from the queue by the time the others are heard
          host.queuedStreams.clear();
          host.keepVoteOnly("u");
          await hear(host, "u", { b: moved });
          expect(host.txCounters.summary().reasons.sinceStart.behind, `waits: ${waits}`).to.equal(waits ? 0 : 1);
          Locker.release([stream], "u");
        }
      });
    }

    it("says nothing when it is a contract's data that is at another position", async () => {
      const data = no("Output Stream Position Incorrect");
      expect(await ended("u", {}, "network", { a: data, b: data, c: data })).to.equal(0);
    });

    it("says nothing with one other node: either can be the one behind", () => {
      expect(saysBehind("network", true, { yes: new Set(), saved: new Set(), position: new Set(["a"]) }, () => 1)).to.equal(false);
      expect(saysBehind("network", true, { yes: new Set(), saved: new Set(), position: new Set(["a", "b"]) }, () => 2)).to.equal(true);
    });
  });

  it("logs nothing when a repair stored it before the commit was heard", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", no("Vote Failure - no"), { a: yes });
    stored.add("u:umid");
    await hear(host, "u", { b: saved });
    await wait();
    expect(asked).to.deep.equal(["u:umid"]);
    expect(lines()).to.deep.equal([]);
    expect(missed(host)).to.equal(0);
  });

  it("says so when its store cannot be read, and does not count it", async () => {
    const host = makeHost();
    unreadable = true;
    await hear(host, "u", { a: yes });
    end(host, "u", no("Failed to save streams"), { a: saved });
    await wait();
    expect(lines()).to.deep.equal([]);
    expect(warned.filter((line) => line.includes("could not read whether this node saved it. Reason here: Failed to save"))).to.have.length(1);
    expect(missed(host)).to.equal(0);
  });

  it("still answers, and takes in other nodes' votes, when it cannot be recorded", async () => {
    const host = makeHost();
    const realError = ActiveLogger.error;
    const errors: string[] = [];
    (ActiveLogger as any).error = (_: any, text: string) => void errors.push(text);
    const broken = () => {
      throw new Error("broken");
    };
    host.neighbourhood.count = broken;
    try {
      const answer = host.pending(frame("u", undefined, { $origin: "me" }), "127.0.0.1");
      await wait();
      end(host, "u", no("Vote Failure - no"), { a: saved });
      expect((await answer).status).to.equal(200);
      await hear(host, "v", { a: yes });
      end(host, "v", no("Vote Failure - no"), { a: yes });
      expect((await hear(host, "v", { b: saved })).status).to.equal(200);
      expect(host.processPending.v.entry.$nodes.b).to.equal(saved);
      await wait();
    } finally {
      ActiveLogger.error = realError;
    }
    expect(errors).to.deep.equal(["u: could not record that it is not saved here", "v: could not record that it is not saved here"]);
  });

  it("logs a transaction that does not wait for busy streams, with what was heard before", async () => {
    const host = makeHost();
    Locker.hold([stream], "holder");
    const refused = host.pending(frame("u", { a: saved }, { $nolock: true }), "127.0.0.1", true);
    await refused.catch((): undefined => undefined);
    expect(lines()).to.have.length(1);
    expect(lines()[0]).to.contain("Reason here: Busy Locks.").and.contain("(the first before");
  });

  it("logs nothing when no node reports that it saved it", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", no("Vote Failure - no"), { a: yes, b: no("Vote Failure - no") });
    // Votes, a commit that wrote no stream, and one that failed
    await hear(host, "u", { b: yes });
    await hear(host, "u", { b: { vote: true, commit: true } });
    await hear(host, "u", { c: { ...saved, error: "Failed to save streams" } });
    await wait();
    expect(lines()).to.deep.equal([]);
    expect(missed(host)).to.equal(0);
  });

  it("logs nothing for one this node committed, and keeps nothing on it", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", saved, { a: saved });
    await hear(host, "u", { b: saved });
    // The first result stands
    end(host, "u", { ...saved, error: "after the write" });
    await wait();
    expect(lines()).to.deep.equal([]);
    expect(host.processPending.u.heard).to.equal(undefined);
    expect(host.processPending.u.unsaved).to.equal(undefined);
  });

  it("logs nothing for one it holds already", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    end(host, "u", no("Transaction Exists : u"), { a: saved });
    await wait();
    expect(lines()).to.deep.equal([]);
  });

  it("counts a commit that was passed to the worker while it was committing", async () => {
    const host = makeHost();
    await hear(host, "u", { a: yes });
    await hear(host, "u", { b: saved });
    // The worker does not take it in at that point, so it is not in its result
    end(host, "u", no("Failed to save streams - Error 1"), { a: yes });
    await wait();
    expect(asked).to.deep.equal(["u:umid"]);
    expect(lines()).to.have.length(1);
    expect(lines()[0]).to.contain("Failed to save streams");
  });

  it("asks its own store when the failure does not settle it, and logs nothing when it was saved", async () => {
    const host = makeHost();
    stored.add("u:umid");
    await hear(host, "u", { a: yes });
    end(host, "u", no("Failed to save streams"), { a: saved });
    await wait();
    expect(asked).to.deep.equal(["u:umid"]);
    expect(lines()).to.deep.equal([]);
    expect(missed(host)).to.equal(0);
  });

  it("logs one given up while it waited for its streams, with what was heard meanwhile", async () => {
    const host = makeHost();
    Locker.hold([stream], "holder");
    await hear(host, "u", { a: yes });
    expect(host.processPending.u.pid).to.equal(0);
    await hear(host, "u", { b: saved });
    expect(lines()).to.deep.equal([]);
    expect(host.hold(host.processPending.u.entry, 3, Date.now() - 60_000)).to.equal(true);
    expect(lines()).to.have.length(1);
    // Telling the others takes their votes out of the entry
    expect(host.processPending.u.entry.$nodes).to.have.all.keys("me");
    expect(lines()[0]).to.contain("Reason here: IBL01.").and.contain("2 other node(s) voted yes, 1 saved it (the first before");
  });

  it("logs a client's transaction given up here that another node was sent too", async () => {
    const host = makeHost();
    Locker.hold([stream], "holder");
    const refused = host
      .pending(frame("u", undefined, { $origin: "me", $revs: undefined }), "127.0.0.1")
      .catch((error: any) => error);
    await wait();
    await hear(host, "u", { b: saved });
    host.hold(host.processPending.u.entry, 3, Date.now() - 60_000);
    expect((await refused).error).to.equal("Busy Locks");
    expect(lines()).to.have.length(1);
    expect(lines()[0]).to.contain("Reason here: Busy Locks.");
  });

  it("on the ring, takes the commits from the answer and leaves the contract time to reconcile", async () => {
    const host = makeHost();
    for (const umid of ["u", "r"]) {
      const answer = host.pending(frame(umid, { a: yes }, { $broadcast: false, $tx: { $namespace: "n", $contract: "c", $i: {}, $o: {} } }), "127.0.0.1", true);
      end(host, umid, no("Vote Failure - no"), { b: saved });
      await answer;
    }
    expect(lines()).to.deep.equal([]);
    // Its reconcile saved this one
    stored.add("r:umid");
    await wait(600);
    expect(lines()).to.have.length(1);
    expect(lines()[0]).to.match(/^u: /);
  });

  it("changes nothing in the answer", async () => {
    const host = makeHost();
    const answer = host.pending(frame("u", undefined, { $origin: "me" }), "127.0.0.1");
    await wait();
    const nodes = { a: saved, b: yes, me: no("Vote Failure - no") };
    end(host, "u", nodes.me, { a: saved, b: yes });
    const { data } = await answer;
    expect(data.$nodes).to.deep.equal(nodes);
    expect(data).to.not.have.any.keys("heard", "unsaved");
  });

  it("reads a save from the signature of a response", () => {
    expect(signatureSaved(nodeSignature(saved))).to.equal(true);
    for (const other of [yes, { vote: true, commit: true }, { vote: true, commit: true, return: "x" }, { ...saved, error: "x" }, no("x"), undefined]) {
      expect(signatureSaved(nodeSignature(other))).to.equal(false);
    }
  });
});
