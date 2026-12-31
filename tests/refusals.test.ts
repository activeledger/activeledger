import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveDefinitions } from "../packages/definitions/src";
import { Host } from "../packages/network/src/network/host";
import { nodeSignature } from "../packages/network/src/network/nodedelta";
import { Process } from "../packages/protocol/src/protocol/process";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// A node that ends a transaction without writing anything, and will not write
// it, says so to the others: `refused` in its record, beside its vote.
describe("Refusals the other nodes are told of", () => {
  describe("refusalsSettle", () => {
    // The nodes that may have written it are fewer than one needs to agree before it takes a revision
    for (const [nodes, reached, needed] of [[1, 60, 1], [2, 60, 2], [3, 60, 3], [4, 60, 3], [5, 60, 4], [7, 60, 4], [10, 60, 6], [4, 100, 2]]) {
      it(`${nodes} nodes, ${reached} %: ${needed}`, () => {
        const first = [...Array(nodes + 1).keys()].find((n) => ActiveDefinitions.refusalsSettle(nodes, n, reached));
        expect(first).to.equal(needed);
      });
    }
    it("is not settled without a consensus setting", () => {
      expect(ActiveDefinitions.refusalsSettle(4, 4, undefined as any)).to.equal(false);
    });
  });

  it("nodeSignature: a record that says it refused is new, any other is as it was", () => {
    const vote = { vote: true, commit: false };
    expect(nodeSignature({ ...vote, refused: "why" })).to.not.equal(nodeSignature(vote));
    expect(nodeSignature(vote)).to.equal("true|false|undefined|undefined|||");
  });

  describe("Process", () => {
    const REFS = ["me", "a", "b", "c"];
    const yes = () => ({ vote: true, commit: false });
    const saved: any = {};
    const made: any[] = [];
    beforeEach(() => {
      saved.length = (Process as any).networkNodeLength;
      saved.consensus = ActiveOptions.get("consensus", undefined);
      saved.debug = ActiveOptions.get("debug", undefined);
      ActiveOptions.set("consensus", { reached: 60 });
      ActiveOptions.set("debug", false);
    });
    afterEach(() => {
      (Process as any).networkNodeLength = saved.length;
      ActiveOptions.set("consensus", saved.consensus);
      ActiveOptions.set("debug", saved.debug);
      for (const proc of made.splice(0)) (clearTimeout(proc.willEmit), clearTimeout(proc.broadcastTimeout));
    });

    /** `nodes` is what this node holds of them; `db` has what is stored */
    const make = (nodes: any, { entry = {}, db = {}, options = {}, post = async () => ({ ok: true, id: "e" }) }: any = {}) => {
      const tx: any = {
        $umid: "u", $origin: "me", $broadcast: true, $nodes: nodes, $sigs: {}, $revs: { $i: {}, $o: {} }, $datetime: new Date().toISOString(),
        $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { s: {} }, $o: {} }, ...entry,
      };
      const store: any = { exists: async () => false, get: async () => ({}), bulkDocs: async () => ({ ok: true, revs: {} }), ...db };
      const proc: any = new Process(tx, "h", "me", { reference: "a", knock: () => new Promise(() => undefined) } as any, store, { post } as any, { post: async () => ({}) } as any, options);
      made.push(proc);
      (Process as any).networkNodeLength = 4;
      proc.isMember = (ref: string) => REFS.includes(ref);
      const said: any[] = [], failed: string[] = [];
      proc.on("refused", (record: any) => said.push(record));
      proc.on("failed", (e: any) => failed.push(e.error));
      return { proc, said, failed, own: () => tx.$nodes.me };
    };
    const vm = (over: any = {}): any => ({
      initialise: async () => undefined, verify: async () => true, vote: async () => true, commit: async () => true,
      getInternodeCommsFromVM: () => "later", getReturnContractData: () => undefined, getActivityStreamsFromVM: () => [], getEvents: () => [],
      wroteContractData: () => false, getNewContractData: () => undefined, takeReloadRequest: () => false, postProcess: async () => undefined, clearComms: () => undefined, ...over,
    });
    const refuses = vm({ commit: async () => { throw new Error("cannot"); } });
    const all = () => ({ me: yes(), a: yes(), b: yes(), c: yes() });
    const stream = (meta: any = {}) => [{ state: { _id: "new" }, volatile: {}, meta: { _id: "new:stream", name: "x", authorities: [], ...meta } }];

    it("a contract that throws in commit: says so once, with the record it voted with", async () => {
      const f = make({ ...all(), me: { ...yes(), sig: "signed", incomms: "at the vote" } });
      await f.proc.commit(refuses);
      await tick();
      expect(f.said).to.deep.equal([{ vote: true, commit: false, sig: "signed", incomms: "at the vote", refused: "Failed Commit Transaction" }]);
      expect(f.own().refused).to.equal("Failed Commit Transaction");
      // The others may still write it
      expect(f.failed).to.deep.equal([]);
    });

    it("a commit check, and a stream name that exists: the same, before anything is written", async () => {
      const writes: any[] = [];
      const db = { bulkDocs: async (docs: any) => (writes.push(docs), { ok: true }), exists: async () => true };
      for (const [meta, why] of [
        [{ authorities: [{ public: "k", type: "rsa", stake: 100, expire: "2030-01-01" }] }, /no permanent authority/],
        [{ deterministic: true }, /^Deterministic Stream Name Exists$/],
      ] as [any, RegExp][]) {
        const f = make(all(), { db });
        await f.proc.commit(vm({ getActivityStreamsFromVM: () => stream(meta) }));
        await tick();
        expect(f.said).to.have.length(1);
        expect(f.said[0]).to.deep.include({ vote: true, commit: false });
        expect(f.said[0].refused).to.match(why);
      }
      expect(writes).to.deep.equal([]);
    });

    it("streams that could not be saved are not a refusal: a write was tried", async () => {
      const delays = StreamUpdater.SAVE_RETRY_DELAYS_MS;
      StreamUpdater.SAVE_RETRY_DELAYS_MS = [];
      try {
        const f = make(all(), { db: { bulkDocs: async (): Promise<any> => null } });
        await f.proc.commit(vm({ getActivityStreamsFromVM: () => stream() }));
        await tick();
        expect(f.proc.willEmitData.error).to.contain("Failed to save streams");
        expect(f.said).to.deep.equal([]);
        expect(f.own()).to.not.have.property("refused");
      } finally {
        StreamUpdater.SAVE_RETRY_DELAYS_MS = delays;
      }
    });

    it("nor is a failure after a commit that had no streams to write", async () => {
      const f = make(all());
      f.proc.on("commited", () => { throw new Error("after"); });
      await f.proc.commit(vm({ postProcess: async () => { throw new Error("later"); } }));
      await tick();
      expect(f.said).to.deep.equal([]);
    });

    describe("a failure from before the commit step that is still being logged", () => {
      const open = () => {
        let go!: (value?: any) => void;
        const wait = new Promise<any>((resolve) => (go = resolve));
        return { wait, go };
      };
      const general = (Process as any).generalContractVM;
      afterEach(() => ((Process as any).generalContractVM = general));

      /** The vote timed out, its log entry is on its way, and then the last vote arrives */
      const timedOut = async (contract: any, late: any, db: any) => {
        (Process as any).generalContractVM = contract;
        const logged = open();
        const f = make({ me: yes(), a: yes() }, { db, post: () => logged.wait });
        f.proc.voting = false;
        await f.proc.commit(contract);
        f.proc.broadcastTimeout._onTimeout();
        f.proc.updatedFromBroadcast({ b: late });
        await tick();
        expect(f.proc.isCommiting()).to.equal(true);
        logged.go({ ok: true, id: "e" });
        await tick();
        expect(f.proc.shared.errorOut.reason).to.contain("Voters Timed Out");
        return f;
      };
      const store = () => {
        const writes: any[] = [];
        return { writes, db: { bulkDocs: async (docs: any) => (writes.push(docs), { ok: true, revs: {} }), exists: async () => writes.length > 0 } };
      };

      it("is not a refusal: the commit writes, and the others are told nothing", async () => {
        const running = open(), { writes, db } = store();
        const f = await timedOut(vm({ commit: () => running.wait, getActivityStreamsFromVM: () => stream() }), yes(), db);
        expect(f.said).to.deep.equal([]);
        running.go();
        await tick(20);
        expect(writes).to.have.length(1);
        expect(f.said).to.deep.equal([]);
        expect(f.own()).to.not.have.property("refused");
      });

      it("does not hide a refusal by that commit", async () => {
        const running = open(), { writes, db } = store();
        const f = await timedOut(vm({ commit: () => running.wait.then(() => { throw new Error("cannot"); }) }), yes(), db);
        running.go();
        await tick(20);
        expect(writes).to.deep.equal([]);
        expect(f.said).to.deep.equal([{ vote: true, commit: false, refused: "Failed Commit Transaction" }]);
      });

      // A peer has committed, so the failure ends the wait and the next vote starts a commit beside the first
      const beside = async (second: () => Promise<any>) => {
        const first = open(), { writes, db } = store();
        let runs = 0;
        const f = await timedOut(
          vm({ commit: () => (runs++ ? second() : first.wait), getActivityStreamsFromVM: () => stream({ deterministic: true }) }),
          { ...yes(), streams: { new: [], updated: [] } }, db
        );
        f.proc.updatedFromBroadcast({ c: yes() });
        await tick();
        expect(runs).to.equal(2);
        return { f, first, writes };
      };

      it("nor is it one when another commit of this node is under way", async () => {
        const { f, first, writes } = await beside(async () => { throw new Error("cannot"); });
        expect(f.said).to.deep.equal([]);
        first.go();
        await tick(20);
        expect(writes).to.have.length(1);
        expect(f.said).to.deep.equal([]);
      });

      it("nor when another commit of this node has written: the name exists because of it", async () => {
        const held = open();
        const { f, first, writes } = await beside(() => held.wait);
        first.go();
        await tick(20);
        expect(writes).to.have.length(1);
        held.go();
        await tick(20);
        expect(f.proc.shared.errorOut.reason).to.equal("Deterministic Stream Name Exists");
        expect(writes).to.have.length(1);
        expect(f.said).to.deep.equal([]);
      });
    });

    for (const [what, contract, why] of [
      ["verify", vm({ verify: async () => { throw new Error("no"); } }), 'Verify Failure - "no"'],
      ["VM init", vm({ initialise: async () => { throw new Error("no"); } }), 'VM Init Failure - "no"'],
    ] as [string, any, string][]) {
      it(`a refusal by ${what} is this node's vote, a no`, async () => {
        const f = make({ me: { vote: false, commit: false, early: true } });
        await f.proc.handleVM(contract, { umid: "u" }, "c");
        await tick();
        expect(f.said).to.deep.equal([{ vote: false, commit: false, error: why, refused: why }]);
      });

      it(`a refusal by ${what} is not told by a node on its own, or before the others know of the transaction`, async () => {
        const alone = make({ me: { vote: false, commit: false } }, { options: { mode: "hybrid" } });
        await alone.proc.handleVM(contract, { umid: "u" }, "c");
        const leader = make({ me: { vote: false, commit: false } });
        leader.proc.broadcastHeld = true;
        await leader.proc.handleVM(contract, { umid: "u" }, "c");
        await tick();
        expect([...alone.said, ...leader.said]).to.deep.equal([]);
        expect(leader.failed).to.have.length(1);
      });
    }

    it("a refusal of contract data by its label is said in the vote itself", async () => {
      const f = make({ me: { vote: false, commit: false } });
      f.proc.postVote(vm(), { code: 1242, reason: "by label" });
      expect(f.own()).to.deep.include({ vote: false, error: "by label", refused: "by label" });
      f.own().refused = undefined;
      f.proc.postVote(vm(), { code: 1200, reason: "position" });
      expect(f.own().refused).to.equal(undefined);
    });

    describe("what it hears from the others", () => {
      const told = (...refs: string[]) => Object.fromEntries(refs.map((ref) => [ref, { ...yes(), refused: "why" }]));

      it("ends its wait once enough have refused, itself included", async () => {
        const f = make(all());
        await f.proc.commit(refuses);
        await tick();
        f.proc.updatedFromBroadcast(told("a"));
        expect(f.failed).to.deep.equal([]);
        // The same node again is still one
        f.proc.updatedFromBroadcast(told("a"));
        expect(f.failed).to.deep.equal([]);
        f.proc.updatedFromBroadcast(told("b"));
        expect(f.failed).to.deep.equal(["Failed Commit Transaction - Error e"]);
        expect(f.said).to.have.length(1);
      });

      it("counts one heard while it commits, and keeps the votes as they are", async () => {
        const f = make(all());
        let seen: any;
        await f.proc.commit(vm({ commit: async (nodes: any) => {
          f.proc.updatedFromBroadcast(told("a", "b"));
          seen = JSON.stringify(nodes);
          throw new Error("cannot");
        } }));
        await tick();
        expect(JSON.parse(seen)).to.deep.equal(all());
        expect(f.failed).to.have.length(1);
      });

      it("does not count one that is not in the neighbourhood, or its own name", async () => {
        const f = make(all());
        await f.proc.commit(refuses);
        await tick();
        f.proc.updatedFromBroadcast(told("a", "x", "y", "me"));
        expect(f.failed).to.deep.equal([]);
      });

      it("a refusal leaves the yes of that node counted", async () => {
        let commits = 0;
        const f = make({ me: yes(), a: yes() });
        f.proc.voting = false;
        const general = (Process as any).generalContractVM;
        (Process as any).generalContractVM = vm({ commit: async () => void commits++ });
        try {
          f.proc.updatedFromBroadcast(told("b"));
          await tick();
        } finally {
          (Process as any).generalContractVM = general;
        }
        expect(commits).to.equal(1);
      });
    });

    // Four nodes and 60 %: two certain votes of no rule out consensus
    describe("votes of no that rule out consensus end the wait", () => {
      const no = (error = 'Vote Failure - "no"') => ({ vote: false, commit: false, error });
      const POSITION = "Input Stream Position Incorrect (1-a !== 2-b - Local)";
      /** This node has voted, and hears from the others one after the other. What it has answered after each */
      const hear = async (own: any, others: [string, any][], entry: any = {}) => {
        const f = make({ me: own }, { entry });
        f.proc.voting = false;
        await f.proc.commit(vm());
        const after: number[] = [];
        for (const [ref, record] of others) {
          f.proc.updatedFromBroadcast({ [ref]: record });
          await tick();
          after.push(f.failed.length);
        }
        return { ...f, after };
      };

      it("this node and another, two not heard from", async () => {
        const f = await hear(no(), [["a", no()]]);
        expect(f.after).to.deep.equal([1]);
        expect(f.failed[0]).to.contain('Vote Failure - "no"');
      });

      it("two others, when this node voted yes", async () => {
        expect((await hear(yes(), [["a", no()], ["b", no("IBL01")]])).after).to.deep.equal([0, 1]);
      });

      it("one that arrives while a failure is held", async () => {
        const f = make({ me: yes(), a: no() });
        f.proc.emitFailed({ status: 1510, error: "held" });
        expect(f.failed).to.deep.equal([]);
        f.proc.updatedFromBroadcast({ b: no() });
        expect(f.failed).to.deep.equal(["held"]);
      });

      it("this node's refusal in verify counts with the others' votes", async () => {
        const f = make({ me: { vote: false, commit: false, early: true }, a: no() });
        await f.proc.handleVM(vm({ verify: async () => { throw new Error("no"); } }), { umid: "u" }, "c");
        await tick();
        expect(f.failed).to.have.length(1);
      });

      it("not one alone, a commit that failed, or a node outside the neighbourhood", async () => {
        for (const others of [
          [["a", yes()]],
          [["a", no("Failed Commit Transaction - Error 1")], ["b", no("Failed to save streams")]],
          [["x", no()], ["y", no()]],
        ] as [string, any][][]) {
          const f = await hear(no(), others);
          expect(f.failed).to.deep.equal([]);
        }
      });

      it("not for a leader transaction, where each node may commit on its own vote", async () => {
        const f = make({ me: no(), a: no(), b: no() }, { entry: { $leaderOk: true } });
        f.proc.emitFailed({ status: 1, error: "e" });
        expect(f.failed).to.deep.equal([]);
      });

      describe("$unanimous", () => {
        const all = { $unanimous: true };

        it("one is enough, from this node or another", async () => {
          expect((await hear(yes(), [["a", yes()], ["b", no()]], all)).after).to.deep.equal([0, 1]);
          const own = await hear(no(), [], all);
          await tick();
          expect(own.failed).to.have.length(1);
        });

        it("not one of a node that repairs its copy and votes again", async () => {
          const f = await hear(yes(), [["a", no(POSITION)], ["b", yes()]], all);
          expect(f.failed).to.deep.equal([]);
          // It votes again, and the last one votes too
          let commits = 0;
          const general = (Process as any).generalContractVM;
          (Process as any).generalContractVM = vm({ commit: async () => void commits++ });
          try {
            f.proc.updatedFromBroadcast({ a: yes(), c: yes() });
            await tick();
          } finally {
            (Process as any).generalContractVM = general;
          }
          expect(commits).to.equal(1);
          expect(f.failed).to.deep.equal([]);
        });

        it("the entry node does not vote again, another node may", () => {
          for (const [$origin, given] of [["me", 1], ["a", 0]] as [string, number][]) {
            const f = make({ me: no(POSITION) }, { entry: { ...all, $origin } });
            f.proc.emitFailed({ status: 1200, error: POSITION });
            expect(f.failed).to.have.length(given);
          }
        });
      });
    });

    describe("one failure is given once", () => {
      const votedNo = (...refs: string[]) => Object.fromEntries(refs.map((ref) => [ref, { vote: false, commit: false, error: "IBL01" }]));

      it("when the votes that settle it arrive one after the other", async () => {
        const f = make({ me: yes() });
        f.proc.voting = false;
        for (const ref of ["a", "b", "c"]) f.proc.updatedFromBroadcast(votedNo(ref));
        await tick();
        // The second gives its answer while the first is still being stored
        expect(f.failed).to.deep.equal(["Failed Network Voting Round - No More Voters - Error Default Error Id"]);
      });

      it("when votes arrive after it was given", async () => {
        const f = make({ me: yes(), a: yes(), b: yes() });
        await f.proc.commit(refuses);
        await tick();
        f.proc.updatedFromBroadcast({ c: { ...yes(), streams: { new: [], updated: [] } } });
        expect(f.failed).to.have.length(1);
        f.proc.updatedFromBroadcast(votedNo("a"));
        await tick();
        expect(f.failed).to.have.length(1);
      });
    });

    it("one failure is given once when it cannot be stored", async () => {
      const f = make(all(), { post: async () => { throw new Error("no database"); } });
      await f.proc.shared.raiseLedgerError(1, "first");
      await f.proc.shared.raiseLedgerError(2, "second");
      f.proc.emitFailed({ status: 3, error: "third" }, true);
      expect(f.failed.map(String)).to.deep.equal(["first"]);
    });

    it("does not run the commit again once it has refused", async () => {
      let commits = 0;
      const contract = vm({ commit: async () => { commits++; throw new Error("cannot"); } });
      const f = make(all());
      await f.proc.commit(contract);
      await tick();
      expect(f.proc.isCommiting()).to.equal(false);
      await f.proc.commit(contract);
      expect(commits).to.equal(1);
    });

    describe("on the ring ($territoriality)", () => {
      it("is in the record it answers with, and not sent", async () => {
        const f = make(all(), { entry: { $broadcast: false } });
        await f.proc.commit(refuses);
        await tick();
        expect(f.own().refused).to.equal("Failed Commit Transaction");
        expect(f.said).to.deep.equal([]);
      });

      it("is not said by a node that passes it on and looks at it again", async () => {
        const f = make(all(), { entry: { $broadcast: false } });
        await f.proc.commit(refuses, () => undefined);
        await tick();
        expect(f.own()).to.not.have.property("refused");
        // Its answer is back, and it refuses then
        await f.proc.commit(refuses);
        await tick();
        expect(f.own().refused).to.equal("Failed Commit Transaction");
      });

      it("is said when the ring did not reach consensus", async () => {
        const f = make({ me: yes(), a: yes() }, { entry: { $broadcast: false } });
        await f.proc.commit(vm());
        await tick();
        expect(f.own().refused).to.equal("Failed Network Voting Round - Non Broadcast");
      });
    });
  });

  describe("Host", () => {
    const refs = ["me", "a", "b", "away"];
    const make = () => {
      const knocks: any[] = [];
      const host: any = Object.assign(Object.create(Host.prototype), {
        reference: "me", host: "127.0.0.1", broadcast: () => undefined, findProcessor: () => undefined,
        processPending: { u: { entry: { $umid: "u", $broadcast: true, $nodes: { me: { vote: true, commit: false } } }, pid: 1, finished: true, responded: true } },
        neighbourhood: {
          checkFirewall: () => true, keys: () => refs, isMember: (ref: string) => refs.includes(ref),
          get: (ref: string) => ({ isHome: ref !== "away", knock: async (...args: any[]) => { knocks.push([ref, ...args]); if (ref === "a") throw new Error("gone"); } }),
        },
      });
      return { host, knocks };
    };

    it("tells the nodes that are home, with its record alone and no answer asked for, and leaves the entry as it is", async () => {
      const { host, knocks } = make();
      const before = JSON.stringify(host.processPending.u.entry);
      const record = { vote: true, commit: false, refused: "why" };
      const lost: any[] = [];
      const onLost = (reason: any) => lost.push(reason);
      process.on("unhandledRejection", onLost);
      host.tellRefused("u", record);
      await tick();
      process.off("unhandledRejection", onLost);
      expect(lost).to.deep.equal([]);
      const message = { $umid: "u", $broadcast: true, $nodes: { me: record }, $$noreply: true };
      expect(knocks).to.deep.equal([["a", "init", message, false, 0, true], ["b", "init", message, false, 0, true]]);
      expect(JSON.stringify(host.processPending.u.entry)).to.equal(before);
    });

    it("keeps what the others say of themselves, apart from the votes", async () => {
      const { host } = make();
      const hear = (ref: string, refused: any) =>
        Host.prototype.pending.call(host, { $umid: "u", $broadcast: true, $$noreply: true, $nodes: { [ref]: { vote: true, commit: false, refused } } } as any, "127.0.0.1", true);
      await hear("a", "why");
      await hear("b", undefined);
      await hear("me", "why");
      await hear("other", "why");
      await hear("b", { not: "text" });
      expect(host.refusals("u")).to.deep.equal({ a: "why" });
      expect(host.processPending.u.entry.$nodes.a.vote).to.equal(true);
      expect(host.refusals("another")).to.deep.equal({});
    });
  });
});
