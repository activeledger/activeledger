import { expect } from "chai";
import "mocha";
import { Host, lockOrderPosition, lockOrderTimings } from "../packages/network/src/network/host";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";
import { ActiveOptions } from "@activeledger/activeoptions";
import * as fs from "fs";
import * as path from "path";

// From build 51400 a transaction that has to wait for its streams joins the
// lock queue in umid order, so every node hands a contended stream to the
// same transaction next whatever order the transactions reached it in. Below
// 51400 the queue keeps arrival order (and the entry node's own transactions
// in a queue of their own), exactly as before.
// See docs/design/2026-12-20-lock-cycle-ordering.md.
describe("Lock queue order (build 51400)", () => {
  const realSetTimeout = global.setTimeout;
  const realSetImmediate = global.setImmediate;
  const realRef = Home.reference;
  const realBuild = ActiveOptions.get<number>("build", 0);

  // Stream ids as a node sees them: 64 hex characters (Locker ignores shorter names)
  const id = (n: number) => n.toString(16).padStart(64, "a");
  const W = [0, 1, 2, 3].map((n) => id(0x100 + n));
  const CONTRACT = id(0x200);
  const umid = (n: number) => n.toString(16).padStart(64, "0");

  /** A transfer from wallet f to wallet t, as the race-wallet contract gets it */
  const transfer = (u: string, f: number, t: number, over: any = {}): any => ({
    $umid: u,
    $tx: {
      $namespace: "divergence",
      $contract: CONTRACT,
      $i: { [W[f]]: {} },
      $o: { [W[t]]: { op: "transfer", amount: 1 } },
      ...(over.$data ? { $data: true } : {}),
    },
    // A peer's copy carries $revs; the entry node's own copy does not
    ...(over.internal === false ? {} : { $revs: {} }),
  });

  let dispatched: string[];
  const makeHost = (): any => {
    const robin = { pid: 1, send: (m: any) => dispatched.push(m.entry.$umid) };
    const host = Object.create(Host.prototype);
    Object.assign(host, {
      reference: "me",
      processors: [robin],
      processorIterator: [robin][Symbol.iterator](),
      processPending: {},
      busyLocksQueue: { internal: [], external: [] },
      processingBLQ: false,
      lastQueueScan: 0,
      neighbourhood: { get: () => ({}), keys: () => [] },
    });
    return host;
  };
  const arrive = (host: any, e: any) => {
    host.processPending[e.$umid] = {
      entry: e,
      resolve: () => undefined,
      reject: () => undefined,
      pid: 0,
      finished: false,
      responded: false,
    };
    host.lastQueueScan = 0;
    host.processQueue(e, !!e.$revs);
  };
  /** Frees what `u` holds and lets the queue run, as a commit does */
  const finish = (host: any, u: string) => {
    Locker.release(host.processPending[u].entry.$$labelOrKey, u);
    host.lastQueueScan = 0;
    host.processQueue();
  };
  /** The order the queued transactions are run in, the earliest running one finishing first */
  const drain = (host: any, first: string): string[] => {
    const start = dispatched.length;
    const running = [first];
    while (running.length) {
      const before = dispatched.length;
      finish(host, running.shift()!);
      running.push(...dispatched.slice(before));
    }
    return dispatched.slice(start);
  };
  /** For each two transactions with a stream in common, which ran first ("a<b") */
  const conflictOrder = (order: string[], all: any[]): string[] => {
    const keys = (u: string) => all.find((e) => e.$umid === u).$$labelOrKey as string[];
    const pairs: string[] = [];
    order.forEach((a, i) =>
      order.slice(i + 1).forEach((b) => {
        if (keys(a).some((k) => keys(b).includes(k))) pairs.push(`${a.slice(-2)}<${b.slice(-2)}`);
      })
    );
    return pairs.sort();
  };

  beforeEach(() => {
    dispatched = [];
    (global as any).setTimeout = () => 0 as any;
    (global as any).setImmediate = () => 0 as any;
    Home.reference = "me";
  });
  afterEach(() => {
    global.setTimeout = realSetTimeout;
    global.setImmediate = realSetImmediate;
    Home.reference = realRef;
    ActiveOptions.set("build", realBuild);
    for (const [stream, lock] of Object.entries(Locker.getLocks())) Locker.release(stream, lock.umid);
  });

  it("is build 51400, as the docs name it, and not on for a new node", () => {
    expect(Host.LOCK_ORDER_BUILD).to.equal(51400);
    const config = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8")
    );
    expect(config.build).to.be.below(Host.LOCK_ORDER_BUILD);
  });

  describe("lockOrderPosition", () => {
    const q = (e: any, queuedAt = 1000) => ({ entry: { ...e, $$labelOrKey: Object.keys({ ...e.$tx.$i, ...e.$tx.$o }) }, queuedAt });
    const keyed = (e: any) => ({ ...e, $$labelOrKey: Object.keys({ ...e.$tx.$i, ...e.$tx.$o }) });

    it("puts a lower umid ahead of higher ones on its streams and a higher one behind", () => {
      const queue = [q(transfer(umid(5), 0, 1)), q(transfer(umid(9), 1, 2))];
      expect(lockOrderPosition(queue, keyed(transfer(umid(3), 1, 0)), 1000, 3500)).to.equal(0);
      expect(lockOrderPosition(queue, keyed(transfer(umid(7), 1, 3)), 1000, 3500)).to.equal(1);
      expect(lockOrderPosition(queue, keyed(transfer(umid(99), 0, 1)), 1000, 3500)).to.equal(2);
    });

    it("does not pass transactions on other streams it has no reason to", () => {
      // umid 9 is on wallets 2 and 3 only
      const queue = [q(transfer(umid(5), 0, 1)), q(transfer(umid(9), 2, 3))];
      expect(lockOrderPosition(queue, keyed(transfer(umid(1), 1, 0)), 1000, 3500)).to.equal(0);
      expect(lockOrderPosition(queue, keyed(transfer(umid(6), 1, 0)), 1000, 3500)).to.equal(2);
    });

    it("does not overtake a transaction that has waited the overtake time", () => {
      const queue = [q(transfer(umid(5), 0, 1), 0), q(transfer(umid(9), 0, 1), 3000)];
      // umid 5 has waited 3500 ms: a lower umid stops behind it, still ahead of umid 9
      expect(lockOrderPosition(queue, keyed(transfer(umid(1), 0, 1)), 3500, 3500)).to.equal(1);
      // once umid 9 has waited as long, nothing passes either
      expect(lockOrderPosition(queue, keyed(transfer(umid(1), 0, 1)), 6500, 3500)).to.equal(2);
    });
  });

  describe("on a node", () => {
    // The holder of wallets 0 and 1, then four contenders on overlapping
    // wallets, among them this node's own (no $revs) and a declared writer
    // of the contract data document
    const holder = () => transfer(umid(0x50), 0, 1);
    const contenders = () => [
      transfer(umid(0x90), 1, 2),
      transfer(umid(0x30), 2, 0, { internal: false }),
      transfer(umid(0x70), 3, 1, { $data: true }),
      transfer(umid(0x10), 0, 1),
    ];
    const run = (build: number, arrival: number[]) => {
      ActiveOptions.set("build", build);
      dispatched = [];
      const host = makeHost();
      arrive(host, holder());
      const all = contenders();
      for (const k of arrival) arrive(host, all[k]);
      const queue = {
        internal: host.busyLocksQueue.internal.map((q: any) => q.entry.$umid.slice(-2)),
        external: host.busyLocksQueue.external.map((q: any) => q.entry.$umid.slice(-2)),
      };
      const order = drain(host, umid(0x50));
      for (const [stream, lock] of Object.entries(Locker.getLocks())) Locker.release(stream, lock.umid);
      return { order, queue, pairs: conflictOrder(order, all) };
    };

    it("from 51400 runs contenders on a common stream in umid order whatever order they arrived in", () => {
      const a = run(Host.LOCK_ORDER_BUILD, [0, 1, 2, 3]);
      // Every transaction ran, and each two with a stream in common ran lower umid first
      expect([...a.order].sort()).to.deep.equal([umid(0x10), umid(0x30), umid(0x70), umid(0x90)]);
      expect(a.pairs).to.deep.equal(["10<30", "10<70", "10<90", "30<90", "70<90"]);
      for (const arrival of [[3, 2, 1, 0], [2, 0, 3, 1], [1, 3, 0, 2]]) {
        expect(run(Host.LOCK_ORDER_BUILD, arrival).pairs).to.deep.equal(a.pairs);
      }
      // One queue, the entry node's own transaction (30) included
      expect(a.queue).to.deep.equal({ internal: ["10", "30", "70", "90"], external: [] });
    });

    it("below 51400 queues in arrival order, its own transaction apart, as before", () => {
      for (const build of [51300, Host.LOCK_ORDER_BUILD - 1]) {
        const a = run(build, [0, 1, 2, 3]);
        const b = run(build, [3, 2, 1, 0]);
        expect(a.queue).to.deep.equal({ internal: ["90", "70", "10"], external: ["30"] });
        expect(b.queue).to.deep.equal({ internal: ["10", "70", "90"], external: ["30"] });
        // so two nodes the same transactions reached in different orders run them in different orders
        expect(a.pairs).to.not.deep.equal(b.pairs);
      }
    });

    it("uncontended transactions are dispatched at once and never queued, at either build", () => {
      for (const build of [51300, Host.LOCK_ORDER_BUILD]) {
        ActiveOptions.set("build", build);
        dispatched = [];
        const host = makeHost();
        const all = [transfer(umid(9), 0, 1), transfer(umid(3), 2, 3, { internal: false })];
        all.forEach((e) => arrive(host, e));
        expect(dispatched).to.deep.equal([umid(9), umid(3)]);
        expect(host.busyLocksQueue).to.deep.equal({ internal: [], external: [] });
        all.forEach((e) => finish(host, e.$umid));
      }
    });

    describe("waiting on a higher umid from another entry node", () => {
      // A holder from node n1, and a waiter that has queued for 4 s
      const scenario = (build: number, holderUmid: number, waiterUmid: number, waiterOrigin: string) => {
        for (const [stream, lock] of Object.entries(Locker.getLocks())) Locker.release(stream, lock.umid);
        ActiveOptions.set("build", build);
        const host = makeHost();
        host.broadcast = () => undefined;
        host.repairAfterGivingUp = () => undefined;
        Home.right = { reference: "me" } as any;
        arrive(host, { ...transfer(umid(holderUmid), 0, 1), $origin: "n1" });
        const waiter = { ...transfer(umid(waiterUmid), 1, 2), $origin: waiterOrigin, $broadcast: true };
        arrive(host, waiter);
        host.busyLocksQueue.internal[0].queuedAt = Date.now() - 4000;
        host.lastQueueScan = 0;
        host.processQueue();
        return { queued: host.busyLocksQueue.internal.length, error: waiter.$nodes?.me?.error };
      };

      it("gives up after lockOrder.yieldMs (3 s) from 51400 (IBL01), so waits cannot form a cycle", () => {
        expect(scenario(Host.LOCK_ORDER_BUILD, 0x90, 0x10, "n2")).to.deep.equal({ queued: 0, error: "IBL01" });
      });

      it("keeps waiting for a lower umid, or for one from its own entry node", () => {
        expect(scenario(Host.LOCK_ORDER_BUILD, 0x10, 0x90, "n2")).to.deep.equal({ queued: 1, error: undefined });
        expect(scenario(Host.LOCK_ORDER_BUILD, 0x90, 0x10, "n1")).to.deep.equal({ queued: 1, error: undefined });
      });

      it("keeps the full wait for this node's own transaction that no other node has answered", () => {
        // Not sent anywhere yet: it holds nothing elsewhere and cannot be on a cycle
        expect(scenario(Host.LOCK_ORDER_BUILD, 0x90, 0x10, "me")).to.deep.equal({ queued: 1, error: undefined });
      });

      it("still gives up this node's own transaction after the full queue wait", () => {
        ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
        const host = makeHost();
        const rejected: any[] = [];
        arrive(host, { ...transfer(umid(0x90), 0, 1), $origin: "n1" });
        const own = { ...transfer(umid(0x10), 1, 2, { internal: false }), $origin: "me" };
        arrive(host, own);
        host.processPending[own.$umid].reject = (r: any) => rejected.push(r);
        host.busyLocksQueue.internal[0].queuedAt = Date.now() - 8000;
        host.lastQueueScan = 0;
        host.processQueue();
        expect(host.busyLocksQueue.internal.length).to.equal(0);
        expect(rejected).to.deep.equal([{ status: 100, error: "Busy Locks" }]);
      });

      it("gives up this node's own transaction early once another node has answered it", () => {
        ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
        const host = makeHost();
        arrive(host, { ...transfer(umid(0x90), 0, 1), $origin: "n1" });
        const own = { ...transfer(umid(0x10), 1, 2, { internal: false }), $origin: "me", $nodes: { n2: { vote: true } } };
        arrive(host, own);
        host.busyLocksQueue.internal[0].queuedAt = Date.now() - 4000;
        host.lastQueueScan = 0;
        host.processQueue();
        expect(host.busyLocksQueue.internal.length).to.equal(0);
      });

      it("keeps waiting the full queue time below 51400, as before", () => {
        expect(scenario(51300, 0x90, 0x10, "n2")).to.deep.equal({ queued: 1, error: undefined });
      });
    });

    it("from 51400 gives up on time a transaction queued behind another on its streams", () => {
      const run = (build: number) => {
        for (const [stream, lock] of Object.entries(Locker.getLocks())) Locker.release(stream, lock.umid);
        ActiveOptions.set("build", build);
        const host = makeHost();
        host.broadcast = () => undefined;
        host.repairAfterGivingUp = () => undefined;
        Home.right = { reference: "me" } as any;
        arrive(host, { ...transfer(umid(0x50), 0, 1), $origin: "me" });
        const front = { ...transfer(umid(0x10), 0, 1), $origin: "n1", $broadcast: true };
        const behind = { ...transfer(umid(0x30), 1, 2), $origin: "n1", $broadcast: true };
        arrive(host, front);
        arrive(host, behind);
        // The one behind has waited past the queue wait, the one in front has not
        host.busyLocksQueue.internal.find((q: any) => q.entry === behind).queuedAt = Date.now() - 8000;
        host.lastQueueScan = 0;
        host.processQueue();
        return { left: host.busyLocksQueue.internal.map((q: any) => q.entry.$umid.slice(-2)), error: (behind as any).$nodes?.me?.error };
      };
      expect(run(Host.LOCK_ORDER_BUILD)).to.deep.equal({ left: ["10"], error: "IBL01" });
      // Below 51400 it is left for when it reaches the front, as before
      expect(run(51300)).to.deep.equal({ left: ["10", "30"], error: undefined });
    });

    it("a queued transaction still gives up after the queue wait, at 51400", () => {
      ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
      const host = makeHost();
      host.broadcast = () => undefined;
      host.repairAfterGivingUp = () => undefined;
      Home.right = { reference: "me" } as any;
      arrive(host, holder());
      const late = transfer(umid(0x10), 0, 1, { $broadcast: true });
      late.$broadcast = true;
      arrive(host, late);
      expect(host.busyLocksQueue.internal.length).to.equal(1);
      host.busyLocksQueue.internal[0].queuedAt = Date.now() - 60_000;
      host.lastQueueScan = 0;
      host.processQueue();
      expect(host.busyLocksQueue.internal.length).to.equal(0);
      expect(late.$nodes.me.error).to.equal("IBL01");
    });
  });

  describe("lockOrder settings", () => {
    const realLockOrder = ActiveOptions.get<any>("lockOrder", undefined);
    afterEach(() => ActiveOptions.set("lockOrder", realLockOrder));

    it("reads lockOrder.yieldMs and lockOrder.overtakeMs, with defaults", () => {
      ActiveOptions.set("lockOrder", undefined);
      expect(lockOrderTimings()).to.deep.equal({ yieldMs: 3000, overtakeMs: 3500 });
      ActiveOptions.set("lockOrder", { yieldMs: 2000, overtakeMs: 4000 });
      expect(lockOrderTimings()).to.deep.equal({ yieldMs: 2000, overtakeMs: 4000 });
    });

    it("refuses to start at 51400 unless 0 < yieldMs < overtakeMs < the queue wait", () => {
      ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
      for (const bad of [{ yieldMs: 0 }, { yieldMs: 4000 }, { overtakeMs: 7000 }, { yieldMs: "x" }]) {
        ActiveOptions.set("lockOrder", bad);
        expect(() => Host.checkLockOrder(), JSON.stringify(bad)).to.throw(/lockOrder in config.json/);
      }
      ActiveOptions.set("lockOrder", { yieldMs: 2000, overtakeMs: 3500 });
      expect(() => Host.checkLockOrder()).to.not.throw();
    });

    it("does not check them below 51400", () => {
      ActiveOptions.set("build", 51300);
      ActiveOptions.set("lockOrder", { yieldMs: 0 });
      expect(() => Host.checkLockOrder()).to.not.throw();
    });

    it("warns once about a neighbour on the other side of 51400", () => {
      ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
      expect(Host.lockOrderMismatch("peer-a", 51300)).to.equal(true);
      expect(Host.lockOrderMismatch("peer-a", 51300)).to.equal(false);
      expect(Host.lockOrderMismatch("peer-b", 51400)).to.equal(false);
      expect(Host.lockOrderMismatch("peer-c", null)).to.equal(false);
      ActiveOptions.set("build", 51300);
      expect(Host.lockOrderMismatch("peer-d", 51300)).to.equal(false);
      expect(Host.lockOrderMismatch("peer-e", 51400)).to.equal(true);
    });
  });

  describe("re-check after a transaction ends here without its commit", () => {
    const ended = (nodes: any, over: any = {}): any => ({
      ...transfer(umid(0x42), 0, 1),
      $revs: { $i: { [W[0]]: "5-a" }, $o: { [W[1]]: "7-b", [W[2]]: "" } },
      $nodes: nodes,
      ...over,
    });
    const run = (build: number, entry: any) => {
      ActiveOptions.set("build", build);
      const host = makeHost();
      const calls: any[] = [];
      host.repairAfterGivingUp = (e: any, why: boolean) => calls.push([e.$umid, why]);
      host.streamRecheck = new Map();
      host.recheckAfterEnd(entry);
      return { calls, host };
    };

    it("re-checks when this node voted yes, another node said yes, or its error is a position error", () => {
      expect(run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: true, commit: false } })).calls).to.have.length(1);
      expect(run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: false }, n1: { vote: true } })).calls).to.have.length(1);
      expect(
        run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: false, error: "Output Stream Position Incorrect (5-a !== 6-c)" } })).calls
      ).to.have.length(1);
    });

    it("does nothing for a transaction every node refused, one committed here, an instant one, or below 51400", () => {
      expect(run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: false, error: "contract said no" }, n1: { vote: false } })).calls).to.have.length(0);
      expect(run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: true, commit: true } })).calls).to.have.length(0);
      expect(run(Host.LOCK_ORDER_BUILD, ended({ me: { vote: true } }, { $instant: true })).calls).to.have.length(0);
      expect(run(51300, ended({ me: { vote: true } })).calls).to.have.length(0);
    });

    it("compares only streams this node has a revision for, and clears them from the status once committed here", () => {
      expect(Host.revisionedStreams(ended({}), ["c:data"]).sort()).to.deep.equal([W[0], W[1], "c:data"].sort());
      ActiveOptions.set("build", Host.LOCK_ORDER_BUILD);
      const host = makeHost();
      host.streamRecheck = new Map();
      host.noteRecheck(W[0], "u", "unsettled");
      expect(host.streamRecheckStatus().unsettled.map((u: any) => u.stream)).to.deep.equal([W[0]]);
      host.recheckAfterEnd(ended({ me: { vote: true, commit: true } }));
      expect(host.streamRecheckStatus()).to.deep.equal({ checking: 0, unsettled: [] });
    });
  });
});
