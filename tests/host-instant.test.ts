import { expect } from "chai";
import "mocha";
import { EventEmitter } from "events";
const childProcess = require("child_process");
import { Host } from "../packages/network/src/network/host";

/**
 * A transaction with `$instant` is answered once its entry node has voted. It
 * is still under way then: the votes that come in go on to its worker, its
 * locks are held, and both end when it commits or fails.
 */
describe("Host - a transaction answered before it commits ($instant)", () => {
  const mutable = childProcess as any;
  const realFork = mutable.fork;
  let host: any;
  let worker: any;
  let released: string[];

  beforeEach(() => {
    released = [];
    mutable.fork = () => {
      worker = Object.assign(new EventEmitter(), { pid: 77, sent: [] as any[], kill: () => true });
      worker.send = (m: any) => worker.sent.push(m);
      return worker;
    };
    host = Object.assign(Object.create(Host.prototype), {
      reference: "me",
      host: "1.1.1.1:5260",
      processPending: {},
      processors: [],
      live: { refused: () => undefined },
      rejectedNotices: { note: () => undefined },
      txCounters: { note: (what: string) => counted.push(what), noteReason: () => undefined },
      dbConnection: { exists: async () => false },
      neighbourhood: {
        exists: () => true,
        isMember: () => true,
        checkFirewall: () => true,
        get: (ref?: string) => (ref ? peers[ref] : peers),
        keys: () => Object.keys(peers),
      },
      release: (umid: string) => released.push(umid),
      noteStored: () => counted.push("stored"),
      noteCommitted: () => undefined,
      spiFromOwnFailure: () => undefined,
      processQueue: (entry: any) => {
        entry.$nodes = { me: { vote: false, commit: false, early: true } };
        host.processPending[entry.$umid].pid = 77;
      },
    });
    host.processors.push(host.createProcessor(1));
  });
  afterEach(() => {
    mutable.fork = realFork;
  });

  let counted: string[] = [];
  let knocked: any[] = [];
  let peers: any = {};
  beforeEach(() => {
    counted = [];
    knocked = [];
    const peer = (reference: string) => ({
      reference,
      isHome: true,
      knock: async (_path: string, data: any) => void knocked.push(JSON.parse(JSON.stringify(data))),
    });
    peers = { a: peer("a"), b: peer("b") };
  });

  const entry = (over: any = {}): any => ({ $umid: "u1", $origin: "me", $broadcast: true, $instant: true, $tx: { $contract: "c" }, ...over });
  const voted = { me: { vote: true, commit: false } };
  const tell = (type: string, nodes: any = voted) => worker.emit("message", { type, data: { umid: "u1", nodes } });
  const vote = (ref: string) => host.pending({ $umid: "u1", $broadcast: true, $nodes: { [ref]: { vote: true } }, $$noreply: true }, "2.2.2.2", true);
  const passedOn = () => worker.sent.filter((m: any) => m.type === "broadcast").map((m: any) => Object.keys(m.data.nodes)[0]);

  it("gives the client this node's vote, and leaves the locks to be let go when it ends", async () => {
    const answer = host.pending(entry(), "1.1.1.1:5260");
    tell("answered");
    const r = await answer;
    expect(r.status).to.equal(200);
    expect(r.data.$nodes).to.deep.equal(voted);
    expect(r.dontRelease).to.equal(true);
    expect(r.early).to.equal(true);
    expect(released).to.deep.equal([]);
    expect(host.processPending.u1.finished).to.equal(false);
    // Neither committed nor stored yet
    expect(counted).to.deep.equal([]);
  });

  it("passes on the votes that come in after the answer", async () => {
    const answer = host.pending(entry(), "1.1.1.1:5260");
    await vote("a");
    tell("answered");
    await answer;
    await vote("b");
    expect(passedOn()).to.deep.equal(["a", "b"]);
  });

  it("ends once, with its locks let go, when it commits or fails", async () => {
    for (const own of [{ vote: true, commit: true }, { vote: true, commit: false, error: "Failed Network Voting Round" }]) {
      released = [];
      counted = [];
      host.processPending = {};
      const answer = host.pending(entry(), "1.1.1.1:5260");
      tell("answered");
      await answer;
      tell("commited", { me: own });
      expect(released).to.deep.equal(["u1"]);
      expect(host.processPending.u1.finished).to.equal(true);
      expect(counted.filter((what) => what !== "stored")).to.deep.equal([own.error ? "refused" : "committed"]);
      // The votes that are left change nothing
      worker.sent.length = 0;
      await vote("b");
      expect(passedOn()).to.deep.equal([]);
    }
  });

  it("lets the locks go when it is ended by a rejection after the answer, and not for one that had no answer", async () => {
    const answer = host.pending(entry(), "1.1.1.1:5260");
    tell("answered");
    await answer;
    host.processPending.u1.reject({ status: 100, error: "Busy Locks" });
    expect(released).to.deep.equal(["u1"]);
    expect(host.processPending.u1.finished).to.equal(true);

    released = [];
    host.processPending = {};
    const waiting = host.pending(entry(), "1.1.1.1:5260").catch((error: any) => error);
    host.processPending.u1.reject({ status: 100, error: "Busy Locks" });
    expect((await waiting).error).to.equal("Busy Locks");
    expect(released).to.deep.equal([]);
  });

  it("leaves the locks of one answered when it ends to the caller, as before", async () => {
    const answer = host.pending(entry({ $instant: undefined }), "1.1.1.1:5260");
    tell("commited", { me: { vote: true, commit: true } });
    const r = await answer;
    expect(r.dontRelease).to.equal(undefined);
    expect(r.early).to.equal(undefined);
    expect(released).to.deep.equal([]);
  });

  it("changes nothing for one that is not here, or has its answer", async () => {
    expect(() => tell("answered")).to.not.throw();
    const answer = host.pending(entry(), "1.1.1.1:5260");
    tell("commited", { me: { vote: true, commit: true } });
    await answer;
    tell("answered");
    expect(host.processPending.u1.answeredEarly).to.equal(undefined);
  });

  it("sends it to the other nodes as a normal transaction", async () => {
    const held = entry();
    void host.pending(held, "1.1.1.1:5260");
    await Promise.resolve();
    host.broadcast("u1", true);
    expect(knocked).to.have.length(2);
    expect(knocked.map((k) => k.$instant)).to.deep.equal([false, false]);
    // The entry node still knows what its client asked for
    expect(held.$instant).to.equal(true);
  });

  it("adds nothing to one without it", async () => {
    void host.pending(entry({ $instant: undefined }), "1.1.1.1:5260");
    await Promise.resolve();
    host.broadcast("u1", true);
    expect(knocked).to.have.length(2);
    expect("$instant" in knocked[0]).to.equal(false);
  });
});
