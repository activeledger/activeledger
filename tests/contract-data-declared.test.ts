import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Stream } from "@activeledger/activecontracts";
import { ActiveCrypto } from "../packages/crypto/src";
import { Process } from "../packages/protocol/src/protocol/process";

// From build 51350 a contract is kept to the transaction as submitted: it gets
// its own copy of $tx, setContractData throws where it is called when $tx does
// not declare the write ($data: true), and the calls that set a contract up run
// in its sandbox. Just below, each is as in 5.17.1: the "at 51349" and "below"
// tests here pass on the 5.17.1 source too, so levels and text are literals.
// Run through the real Process, VirtualMachine, Stream and StreamUpdater, on a
// stand-in store.
describe("A contract and the submitted transaction, build 51350 (Activeprotocol)", () => {
  const NS = "declareddata";
  const BUILD = 51350;
  const REFUSED = "setContractData: the transaction did not declare that it writes contract data, set $data: true in $tx";
  const REFUSED_AT_COMMIT = "Contract data written by a transaction that did not declare it ($tx.$data)";
  const root = path.join(process.cwd(), "contracts");
  const createdRoot = !fs.existsSync(root);
  const dir = path.join(root, NS);
  const S = ActiveCrypto.Hash.getHash("declared-data-order");
  const calls: string[] = ((globalThis as any).__declaredData = []);

  // An order desk: each order pays the fee kept in the contract's data, and
  // a payload with a rate changes that fee in the phase named
  const desk = (body: string) => `const { PostProcess } = require("@activeledger/activecontracts");
    class Desk extends PostProcess {
      log(what) { globalThis.__declaredData.push(what); }
      order() {
        const order = this.getActivityStreams("${S}");
        const state = order.getState();
        state.paid = (state.paid || 0) + this.getContractData().data.rate;
        order.setState(state);
      }
      setFee() {
        this.log("call");
        this.setContractData({ ...this.getContractData().data, rate: 2 });
        this.log("after");
      }
      async verify() { return true; }
      async vote() { return true; }
      async commit() { this.order(); }
      async postProcess() { return "posted"; }
      ${body}
    }
    exports.default = Desk;`;
  const contracts: { [name: string]: string } = {
    reads: desk(""),
    commits: desk(`async commit() { this.order(); this.setFee(); }`),
    votes: desk(`async vote() { this.setFee(); return true; }`),
    verifies: desk(`async verify() { this.setFee(); return true; }`),
    posts: desk(`async postProcess() { this.setFee(); return "posted"; }`),
    catches: desk(`async commit() { this.order(); try { this.setFee(); } catch (e) { this.log(e.message); } }`),
    catchesvote: desk(`async vote() { try { this.setFee(); } catch (e) { this.log("caught"); } return true; }`),
    leads: desk(`async vote() { return { leader: true }; } async commit() { this.order(); this.setFee(); }`),
    // Changes the $tx it was given, in every phase
    edits: desk(`edit() { const tx = this.transactions; tx.$data = true; tx.$contract = "another"; tx.$i.extra = {}; tx.$o["${S}"].amount = 9; delete tx.$o["${S}"].keep; }
      constructor(...args) { super(...args); this.edit(); }
      async vote() { this.edit(); return true; }
      async commit() { this.edit(); this.log(this.transactions.$contract); this.order(); }`),
    // $tx is the object the contract holds; what was signed decides
    setsinconstructor: desk(`constructor(...args) { super(...args); this.transactions.$data = true; } async commit() { this.order(); this.setFee(); }`),
    setsinvote: desk(`async vote() { this.transactions.$data = true; return true; } async commit() { this.order(); this.setFee(); }`),
    setsaftercatch: desk(`async commit() { this.order(); try { this.setFee(); } catch (e) { this.transactions.$data = true; } }`),
    unnames: desk(`async commit() { this.order(); try { this.setFee(); } catch (e) { delete this.transactions.$contract; } }`),
    // Methods of the names the host calls, run where the contract's code runs
    ownmethods: desk(`probe(name) { const scope = globalThis[Symbol.for("activeledger.contractScope")].getStore(); this.log(name + ":" + !!scope); }
      refuseContractData() { this.probe("refuseContractData"); }
      setReservedStreams() { this.probe("setReservedStreams"); }
      setEvent() { this.probe("setEvent"); }
      setHostMode() { this.probe("setHostMode"); }
      async commit() { this.order(); this.setContractData({ rate: 2 }); }`),
    rejects: desk(`commit() { return new Promise((resolve, reject) => { try { this.setFee(); resolve(true); } catch (e) { reject("Could not set the fee"); } }); }`),
    fails: desk(`async commit() { throw new Error("No such order"); }`),
    queries: desk(`async read() { this.setFee(); return "read"; }`),
  };

  const saved: any = {};
  before(() => {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of Object.keys(contracts)) fs.writeFileSync(path.join(dir, `${name}.js`), contracts[name]);
    for (const key of ["build", "security", "neighbourhood", "consensus", "debug"]) saved[key] = ActiveOptions.get<any>(key, undefined);
    ActiveOptions.set("security", { namespace: {}, signedOutputs: false, hardenedKeys: false });
    ActiveOptions.set("neighbourhood", [{ host: "127.0.0.1", port: 5260 }]);
    ActiveOptions.set("consensus", { reached: 60 });
    ActiveOptions.set("debug", false);
  });
  after(() => {
    for (const key of Object.keys(saved)) ActiveOptions.set(key, saved[key]);
    fs.rmSync(createdRoot ? root : dir, { recursive: true, force: true });
    delete (globalThis as any).__declaredData;
  });
  beforeEach(() => (calls.length = 0));

  let n = 0;
  const run = async (contract: string, opts: { build?: number; $data?: any; tx?: any; entry?: any; right?: any; hybrid?: boolean; peers?: boolean } = {}) => {
    ActiveOptions.set("build", opts.build ?? BUILD);
    const stored: { [id: string]: any } = {
      [S]: { _id: S, _rev: "1-state", items: 3 },
      [`${S}:stream`]: { _id: `${S}:stream`, _rev: "1-meta", umid: "earlier", name: "order" },
    };
    // The worker's one copy of the document
    const kept = { _id: `${contract}:data`, _rev: "1-data", data: { rate: 1, currency: "GBP" } };
    const writes: any[] = [];
    const errors: any[] = [];
    const db: any = {
      allDocs: async ({ keys }: any) => ({ rows: keys.filter((k: string) => stored[k]).map((k: string) => ({ doc: structuredClone(stored[k]) })) }),
      get: async (id: string) => structuredClone(stored[id]),
      exists: async (id: string) => !!stored[id],
      bulkDocs: async (docs: any[]) => (writes.push(...structuredClone(docs)), { ok: true, revs: {} }),
    };
    const dbe: any = { post: async (doc: any) => (errors.push(doc), { ok: true, id: "error-id" }) };
    const dbev: any = { post: async () => ({ ok: true }) };
    const entry: any = {
      $umid: `declared-${contract}-${++n}`,
      $datetime: "2026-12-24T10:00:00.000Z",
      $origin: "self",
      // The next node is the origin, so a refusal is answered at once
      $broadcast: false,
      $tx: { $namespace: NS, $contract: contract, $i: {}, $o: { [S]: {} }, ...("$data" in opts ? { $data: opts.$data } : {}), ...(opts.tx ?? {}) },
      $sigs: {},
      $selfsign: false,
      $revs: { $i: {}, $o: { [S]: "1-meta:1-state" } },
      $nodes: { self: { vote: false, commit: false } },
      ...(opts.entry ?? {}),
    };
    const node = entry.$nodes.self;
    const before = JSON.stringify(kept);
    const proc: any = new Process(entry, "localhost:5259", "self", opts.right ?? ({ reference: "self", knock: () => new Promise(() => {}) } as any), db, dbe, dbev, opts.hybrid ? { mode: "hybrid" } : {});
    let failed: any;
    await new Promise<void>((resolve) => {
      proc.on("commited", () => resolve());
      proc.on("failed", (e: any) => ((failed = e), resolve()));
      proc.start(undefined, kept);
      // A broadcast refusal is answered once peers were heard: hear from one twice
      if (opts.peers) {
        const peer = { peer: { vote: true, commit: false } };
        const hear = () => (proc.updatedFromBroadcast(structuredClone(peer)), resolve());
        setTimeout(() => proc.updatedFromBroadcast(structuredClone(peer)), 100);
        setTimeout(hear, 150);
      }
    });
    // Post processing and anything still settling
    await new Promise((r) => setTimeout(r, 20));
    return { node, failed, writes, errors, status: failed?.status, error: String(failed?.error ?? node.error ?? ""), data: writes.find((d) => String(d._id).endsWith(":data")), keptSame: JSON.stringify(kept) === before };
  };

  it("the level and the message are the ones the source has", () => {
    expect(Process.CONTRACT_REVISION_BUILD).to.equal(BUILD);
    expect(Stream.UNDECLARED_CONTRACT_DATA).to.equal(REFUSED);
  });

  for (const build of [BUILD - 1, BUILD]) describe(`declared, at ${build}`, () => {
    for (const contract of ["commits", "votes", "verifies"]) {
      it(`a write is stored (${contract})`, async () => {
        const r = await run(contract, { build, $data: true });
        expect(r.failed).to.equal(undefined);
        expect(calls).to.deep.equal(["call", "after"]);
        expect(r.node.commit).to.equal(true);
        expect(r.data).to.deep.include({ _id: `${contract}:data`, data: { rate: 2, currency: "GBP" } });
      });
    }
  });

  describe(`not declared, at ${BUILD}`, () => {
    it("in commit: throws at the call, and the client gets 1241 and what to set", async () => {
      const r = await run("commits");
      expect(calls).to.deep.equal(["call"]);
      expect(r.status).to.equal(1241);
      expect(r.error).to.contain(REFUSED).and.to.contain("$data: true");
      expect(r.errors.map((e) => e.code)).to.deep.equal([1241]);
      expect(r.node.vote).to.equal(true);
      expect(r.writes).to.deep.equal([]);
      expect(r.keptSame).to.equal(true);
    });

    it("anything but true does not declare", async () => {
      for (const $data of [undefined, false, "true", 1, {}]) {
        const r = await run("commits", { $data });
        expect(r.status, String($data)).to.equal(1241);
        expect(r.writes, String($data)).to.deep.equal([]);
      }
    });

    it("in vote: the vote is no, with the message", async () => {
      const r = await run("votes");
      expect(calls).to.deep.equal(["call"]);
      expect(r.node.vote).to.not.equal(true);
      expect(r.error).to.contain("Vote Failure").and.to.contain(REFUSED);
      expect(r.writes).to.deep.equal([]);
      expect(r.keptSame).to.equal(true);
    });

    it("in verify: refused with the message", async () => {
      const r = await run("verifies");
      expect(r.status).to.equal(1310);
      expect(calls).to.deep.equal(["call"]);
      expect(r.writes).to.deep.equal([]);
      expect(r.keptSame).to.equal(true);
    });

    it("a contract that catches it is still refused by the commit check, so nodes agree", async () => {
      for (const contract of ["catches", "catchesvote"]) {
        const r = await run(contract);
        expect(r.status, contract).to.equal(1241);
        expect(r.writes, contract).to.deep.equal([]);
        expect(r.keptSame, contract).to.equal(true);
      }
      expect(calls).to.include(REFUSED);
    });

    it("what was signed decides, not what the contract sets on its $tx", async () => {
      for (const contract of ["setsinconstructor", "setsinvote", "setsaftercatch"]) {
        calls.length = 0;
        const r = await run(contract);
        expect(calls, contract).to.deep.equal(["call"]);
        expect(r.status, contract).to.equal(1241);
        expect(r.writes, contract).to.deep.equal([]);
        expect(r.keptSame, contract).to.equal(true);
      }
    });

    it("a contract with its own refuseContractData runs it in its sandbox, and the commit still refuses the write", async () => {
      const r = await run("ownmethods");
      expect(calls).to.deep.equal(["setReservedStreams:true", "refuseContractData:true", "setEvent:true"]);
      expect(r.status).to.equal(1241);
      expect(r.writes).to.deep.equal([]);
      calls.length = 0;
      await run("ownmethods", { hybrid: true });
      expect(calls).to.deep.equal(["setHostMode:true", "setReservedStreams:true", "refuseContractData:true", "setEvent:true"]);
    });

    it("a contract that catches it and removes $contract from its $tx is answered 1241 at once", async () => {
      const r = await run("unnames");
      expect(r.status).to.equal(1241);
      expect(r.errors.map((e) => e.code)).to.deep.equal([1241]);
      expect(r.writes).to.deep.equal([]);
    });

    it("a contract that rejects with a reason of its own still answers 1241", async () => {
      const r = await run("rejects");
      expect(r.status).to.equal(1241);
      expect(r.error).to.contain(REFUSED);
    });

    it("in post process: the commit stands, as it did, and the document is untouched", async () => {
      const r = await run("posts");
      expect(calls).to.deep.equal(["call"]);
      expect(r.failed).to.equal(undefined);
      expect(r.node.commit).to.equal(true);
      expect(r.node.post).to.equal(undefined);
      expect(r.writes.map((d) => d._id)).to.include(S);
      expect(r.data).to.equal(undefined);
      expect(r.keptSame).to.equal(true);
    });

    it("in a read transaction: answered with the message", async () => {
      const r = await run("queries", { tx: { $i: undefined, $o: undefined }, entry: { $revs: undefined } });
      expect(calls).to.deep.equal(["call"]);
      expect(r.error).to.contain(REFUSED);
    });

    it("in broadcast mode: 1241 once, and the commit is not run again when peers answer", async () => {
      const r = await run("commits", { entry: { $broadcast: true }, peers: true });
      expect(calls).to.deep.equal(["call"]);
      expect(r.errors.map((e) => e.code)).to.deep.equal([1241]);
      expect(r.errors[0].reason).to.equal(REFUSED);
      expect(r.writes).to.deep.equal([]);
    });

    it("in leader mode: 1241, as a node that votes alone", async () => {
      const r = await run("leads", { tx: { $leader: true }, entry: { $broadcast: true, $leaderOk: true }, peers: true });
      expect(r.node.leader).to.equal(true);
      expect(calls).to.deep.equal(["call"]);
      expect(r.errors.map((e) => e.code)).to.deep.equal([1241]);
      expect(r.writes).to.deep.equal([]);
    });

    it("in territorial mode: 1241, and not passed to the next node", async () => {
      const knocks: any[] = [];
      const right = { reference: "right", knock: (...args: any[]) => (knocks.push(args), new Promise(() => {})) };
      const r = await run("commits", { right });
      expect(r.status).to.equal(1241);
      expect(knocks).to.deep.equal([]);
      expect(r.writes).to.deep.equal([]);
    });

    it("in a hybrid's dry run: not committed, with the message", async () => {
      const r = await run("commits", { hybrid: true });
      expect(r.status).to.equal(1241);
      expect(r.error).to.contain(REFUSED);
      expect(r.keptSame).to.equal(true);
    });

    it("another commit failure keeps its generic answer", async () => {
      const r = await run("fails");
      expect(r.status).to.equal(1301);
      expect(r.error).to.contain("Failed Commit Transaction");
    });

    it("a transaction that only reads the data commits", async () => {
      const r = await run("reads");
      expect(r.failed).to.equal(undefined);
      expect(r.writes.find((d) => d._id === S)).to.deep.include({ paid: 1 });
      expect(r.data).to.equal(undefined);
      expect(r.node.post).to.equal("posted");
    });
  });

  describe("the $tx a contract is given", () => {
    const edited = (build: number) => {
      const knocks: any[] = [];
      const right = { reference: "right", knock: async (_: string, entry: any) => (knocks.push(structuredClone(entry.$tx)), { data: { $nodes: {} } }) };
      const tx = { $o: { [S]: { amount: 1, keep: "yes" } } };
      return run("edits", { build, right, tx }).then((r) => ({ ...r, knocks, stored: r.writes.find((d) => String(d._id).endsWith(":umid"))?.umid.$tx }));
    };
    const submitted = { $namespace: NS, $contract: "edits", $i: {}, $o: { [S]: { amount: 1, keep: "yes" } } };

    it("is its own copy: the engine stores and passes on what was submitted", async () => {
      const r = await edited(BUILD);
      expect(r.failed).to.equal(undefined);
      // The contract sees its own changes
      expect(calls).to.deep.equal(["another"]);
      expect(r.stored).to.deep.equal(submitted);
      expect(JSON.stringify(r.stored)).to.equal(JSON.stringify(submitted));
      expect(r.knocks).to.deep.equal([submitted]);
    });

    it(`at ${BUILD - 1} is the engine's object, so nodes store the same document`, async () => {
      const r = await edited(BUILD - 1);
      expect(calls).to.deep.equal(["another"]);
      expect(r.stored).to.deep.equal({ $namespace: NS, $contract: "another", $i: { extra: {} }, $o: { [S]: { amount: 9 } }, $data: true });
      expect(r.knocks).to.deep.equal([r.stored]);
    });
  });

  describe(`not declared, at ${BUILD - 1}: the write runs and the commit refuses it`, () => {
    const build = BUILD - 1;
    const refusedAtCommit = (r: any, contract: string) => {
      expect(r.errors.map((e: any) => [e.code, e.reason]), contract).to.deep.equal([[1241, REFUSED_AT_COMMIT]]);
      expect(r.node.vote, contract).to.equal(true);
      expect(r.writes, contract).to.deep.equal([]);
    };

    for (const contract of ["commits", "votes", "verifies", "catches", "catchesvote", "rejects", "setsaftercatch", "unnames"]) {
      it(contract, async () => {
        const r = await run(contract, { build });
        expect(calls).to.deep.equal(["call", "after"]);
        refusedAtCommit(r, contract);
      });
    }

    it("in broadcast, leader and territorial mode, and a hybrid's dry run", async () => {
      refusedAtCommit(await run("commits", { build, entry: { $broadcast: true }, peers: true }), "broadcast");
      const led = await run("leads", { build, tx: { $leader: true }, entry: { $broadcast: true, $leaderOk: true }, peers: true });
      refusedAtCommit(led, "leader");
      expect(led.node.leader).to.equal(true);
      const knocks: any[] = [];
      const right = { reference: "right", knock: (...args: any[]) => (knocks.push(args), new Promise(() => {})) };
      refusedAtCommit(await run("commits", { build, right }), "territorial");
      expect(knocks).to.deep.equal([]);
      const dry = await run("commits", { build, hybrid: true });
      expect([dry.status, dry.error]).to.deep.equal([1241, REFUSED_AT_COMMIT]);
    });

    it("in post process the call returns and nothing is stored", async () => {
      const r = await run("posts", { build });
      expect(calls).to.deep.equal(["call", "after"]);
      expect(r.failed).to.equal(undefined);
      expect(r.node.post).to.equal("posted");
      expect(r.data).to.equal(undefined);
    });

    it("in a read transaction the call returns and the read answers", async () => {
      const r = await run("queries", { build, tx: { $i: undefined, $o: undefined }, entry: { $revs: undefined } });
      expect(calls).to.deep.equal(["call", "after"]);
      expect(r.error).to.equal("");
      expect(r.node.return).to.equal("read");
    });

    it("the commit reads $data from the $tx the contract holds", async () => {
      for (const contract of ["setsinconstructor", "setsinvote"]) {
        const r = await run(contract, { build });
        expect(r.failed, contract).to.equal(undefined);
        expect(r.data, contract).to.deep.include({ _id: `${contract}:data`, data: { rate: 2, currency: "GBP" } });
      }
    });

    it("a contract's own set-up methods run where they did, and refuseContractData is not called", async () => {
      const r = await run("ownmethods", { build });
      expect(calls).to.deep.equal(["setReservedStreams:false", "setEvent:false"]);
      expect(r.status).to.equal(1241);
    });
  });

  describe("not declared, below 51300: accepted", () => {
    for (const contract of ["commits", "votes", "catches"]) {
      it(contract, async () => {
        const r = await run(contract, { build: 51299 });
        expect(r.failed).to.equal(undefined);
        expect(calls).to.deep.equal(["call", "after"]);
        expect(r.data).to.deep.include({ _id: `${contract}:data`, data: { rate: 2, currency: "GBP" } });
      });
    }
  });
});
