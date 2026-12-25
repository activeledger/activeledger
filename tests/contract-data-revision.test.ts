import { Process } from "../packages/protocol/src/protocol/process";
import { EmbeddedDSConnect } from "../packages/storage/src/embedded";
import { ActiveCrypto } from "../packages/crypto/src";
import { ActiveOptions } from "@activeledger/activeoptions";
import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildProcess } from "./helpers/process-fixture";

// From Process.CONTRACT_REVISION_BUILD nodes record the contract data revision
// of a transaction by one rule, whether they had the document cached or read
// it. Real Process, StreamUpdater, VirtualMachine and store; each node has its
// own store and its own cache of the contract data, as a worker has.
describe("Contract data revision (Activeprotocol)", () => {
  const LEVEL = Process.CONTRACT_REVISION_BUILD;
  const NS = "contractdatarevision";
  const contractsRoot = path.join(process.cwd(), "contracts");
  const dir = path.join(contractsRoot, NS);
  const madeRoot = !fs.existsSync(contractsRoot);
  const CONTRACT = ActiveCrypto.Hash.getHash("a fee wallet contract");
  const DATA = `${CONTRACT}:data`;
  const WALLETS = ["alice", "bob", "carol", "dave"].map((n) => ActiveCrypto.Hash.getHash(`wallet ${n}`));
  const PEERS = ["n1", "n2", "n3"];

  const source = `const { Standard } = require("@activeledger/activecontracts");
    class C extends Standard {
      async verify() { return true; }
      async vote() { return true; }
      async commit() {
        const id = Object.keys(this.transactions.$o)[0];
        const s = this.getActivityStreams(id);
        const data = this.getContractData().data || {};
        s.setState({ ...s.getState(), transfers: s.getState().transfers + 1, feePaid: data.fee ?? "none" });
        if (this.transactions.fee) this.setContractData({ fee: this.transactions.fee, treasury: "${WALLETS[3]}" });
      }
    }
    exports.default = C;`;

  let saved: { [key: string]: any };
  let savedVm: any;
  let tmp: string;
  let nodes: Node[];
  let count = 0;

  interface Outcome {
    committed: boolean;
    /** $revs as the stored :umid document has them */
    revs?: any;
    code?: number;
    /** What the contract saw */
    feePaid?: string;
  }

  class Node {
    public cache: any;
    public db: EmbeddedDSConnect;
    constructor(public name: string) {
      this.db = new EmbeddedDSConnect(tmp + path.sep, `activeledger${name}`);
    }
    public async seed() {
      for (const id of WALLETS) {
        await this.db.bulkDocs([
          { _id: id, balance: "1250.75", symbol: "ALT", transfers: 0 },
          { _id: `${id}:stream`, umid: ActiveCrypto.Hash.getHash("onboard"), name: "wallet", type: "rsa" },
        ]);
      }
    }
    /** Runs a transaction here, as its entry node or with the entry node's $revs */
    public run(tx: any, revs?: any, entryError?: string): Promise<Outcome & { sent?: any }> {
      const entry: any = {
        ...JSON.parse(JSON.stringify(tx)),
        $origin: revs ? "entry" : this.name,
        $broadcast: true,
        $sigs: {},
        $nodes: { [this.name]: { vote: false, commit: false } },
        ...(revs ? { $revs: JSON.parse(JSON.stringify(revs)) } : {}),
      };
      for (const peer of PEERS) entry.$nodes[peer] = { vote: true, commit: true, streams: { new: [], updated: [] } };
      if (entryError) {
        delete entry.$nodes.n3;
        entry.$nodes.entry = { vote: false, commit: false, error: entryError };
      }
      const none: any = { post: async () => ({ ok: true }), bulkDocs: async () => ({ ok: true }) };
      const proc: any = new Process(entry, "localhost", this.name, { reference: "n1" } as any, this.db as any, none, none);
      return new Promise((resolve) => {
        let sent: any;
        proc.on("contractData", (m: any) => {
          expect(m.contract).to.equal(CONTRACT);
          this.cache = m.data;
        });
        proc.on("broadcast", (early?: boolean) => {
          if (early) sent = JSON.parse(JSON.stringify(entry.$revs));
        });
        const done = async (committed: boolean) => {
          const umid = await this.db.get(`${tx.$umid}:umid`);
          const state = await this.db.get(Object.keys(tx.$tx.$o)[0]);
          proc.destroy(tx.$umid);
          proc.removeAllListeners();
          resolve({
            committed: committed && !!umid?.umid,
            revs: umid?.umid?.$revs,
            code: /Position Incorrect/.test(String(entry.$nodes[this.name].error)) ? 1200 : undefined,
            feePaid: state.feePaid,
            sent,
          });
        };
        proc.on("commited", () => done(true));
        proc.on("failed", () => {
          // As the worker does for a failed transaction
          if (this.cache) this.cache = null;
          done(false);
        });
        proc.start(undefined, this.cache);
      });
    }
  }

  const transfer = (wallet: number, fee?: string): any => ({
    $umid: ActiveCrypto.Hash.getHash(`transfer ${++count}`),
    $datetime: "2026-12-23T10:15:30.123Z",
    $tx: {
      $namespace: NS,
      $contract: CONTRACT,
      $entry: "transfer",
      $i: {},
      $o: { [WALLETS[wallet]]: { amount: "19.99", symbol: "ALT" } },
      ...(fee ? { $data: true, fee } : {}),
    },
  });
  const onEvery = async (tx: any) => {
    const first = await nodes[0].run(tx);
    return [first, ...(await runRest(tx, first.sent))];
  };
  const runRest = async (tx: any, revs: any) => {
    const out: Outcome[] = [];
    for (const node of nodes.slice(1)) out.push(await node.run(tx, revs));
    return out;
  };
  const same = (outcomes: Outcome[]) => {
    for (const o of outcomes) {
      expect(o.committed).to.equal(true);
      expect(o.revs).to.deep.equal(outcomes[0].revs);
      expect(o.feePaid).to.equal(outcomes[0].feePaid);
    }
    return outcomes[0];
  };

  before(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${CONTRACT}@1.0.0.js`), source);
  });
  after(() => {
    fs.rmSync(madeRoot ? contractsRoot : dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    saved = {};
    for (const key of ["build", "security", "neighbourhood", "consensus"]) saved[key] = ActiveOptions.get(key, null);
    savedVm = (Process as any).generalContractVM;
    (Process as any).generalContractVM = undefined;
    ActiveOptions.set("build", LEVEL);
    ActiveOptions.set("security", { namespace: {}, signedOutputs: false, hardenedKeys: false });
    ActiveOptions.set("neighbourhood", [{}, {}, {}, {}]);
    ActiveOptions.set("consensus", { reached: 60 });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "al-contract-data-"));
    nodes = ["a", "b"].map((name) => new Node(name));
    for (const node of nodes) await node.seed();
  });
  afterEach(async () => {
    for (const node of nodes) await node.db.level.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const key of Object.keys(saved)) ActiveOptions.set(key, saved[key] ?? undefined);
    (Process as any).generalContractVM = savedVm;
  });

  it("is 51350, below the levels kept for later, and on for a new node", () => {
    expect(LEVEL).to.equal(51350);
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));
    expect(config.build).to.be.at.least(51350);
  });

  /** A process on node 0's store whose inputs and outputs were fetched, without the data document */
  const prefetched = async (build: number) => {
    ActiveOptions.set("build", build);
    let reads = 0;
    const f = buildProcess({
      entry: { $revs: { $i: {}, $o: {} } },
      db: {
        exists: (id: string) => nodes[0].db.exists(id),
        allDocs: (o: any) => (reads++, nodes[0].db.allDocs(o)),
      },
    });
    f.proc.contractId = CONTRACT;
    f.proc.isDefault = false;
    await f.proc.permissionChecker.prefetch([[], [WALLETS[0]]]);
    reads = 0;
    return { ...f, reads: () => reads };
  };

  describe("from the build", () => {
    for (const [holder, other] of [[0, 1], [1, 0]]) {
      it(`no document yet: node ${holder} has that cached, node ${other} reads it, both record nothing`, async () => {
        expect((await nodes[holder].run(transfer(1))).committed).to.equal(true);
        expect(nodes[holder].cache).to.deep.equal({ _id: "", data: {} });
        expect(nodes[other].cache).to.equal(undefined);

        const outcome = same(await onEvery(transfer(0)));
        expect(outcome.revs.$o).to.have.all.keys(WALLETS[0]);
      });

      it(`a document: node ${holder} has it cached, node ${other} reads it, both record its revision`, async () => {
        same(await onEvery(transfer(3, "0.0125")));
        await nodes[holder].run(transfer(1));
        expect(nodes[holder].cache?.data?.fee).to.equal("0.0125");
        nodes[other].cache = null;

        const outcome = same(await onEvery(transfer(0)));
        const stored = await nodes[0].db.get(DATA);
        expect(stored._rev).to.match(/^1-[0-9a-f]{32}$/);
        expect(outcome.revs.$o[DATA]).to.equal(`0-context:${stored._rev}`);
        expect(outcome.feePaid).to.equal("0.0125");
      });
    }

    it("concurrent transactions on different streams record the same on both nodes", async () => {
      same(await onEvery(transfer(3, "0.0125")));
      const txs = [0, 1, 2].map((w) => transfer(w));
      const first = await Promise.all(txs.map((tx) => nodes[0].run(tx)));
      nodes[1].cache = null;
      const second = await Promise.all(txs.map((tx, i) => nodes[1].run(tx, first[i].sent)));
      txs.forEach((_, i) => {
        const outcome = same([first[i], second[i]]);
        expect(outcome.revs.$o).to.have.property(DATA);
      });
    });

    it("the first write lands between two nodes running a reader: refused where the document is newer, not recorded differently", async () => {
      const reader = transfer(0);
      const write = transfer(3, "0.0125");
      const first = await nodes[0].run(reader);
      expect(first.sent.$o).to.not.have.property(DATA);
      const wrote = await nodes[0].run(write);
      expect((await nodes[1].run(write, wrote.sent)).committed).to.equal(true);

      const late = await nodes[1].run(reader, first.sent);
      expect(late.committed).to.equal(false);
      expect(late.code).to.equal(1200);
      expect(nodes[1].cache).to.equal(null);
    });

    it("a node that has not got the first write yet refuses, and records the same once it has", async () => {
      const write = transfer(3, "0.0125");
      await nodes[1].run(transfer(1)); // caches that there is no document
      const wrote = await nodes[0].run(write);
      const reader = transfer(0);
      const first = await nodes[0].run(reader);

      const early = await nodes[1].run(reader, first.sent);
      expect(early.committed).to.equal(false);
      expect(early.code).to.equal(1200);
      expect(nodes[1].cache).to.equal(null);

      expect((await nodes[1].run(write, wrote.sent)).committed).to.equal(true);
      same([first, await nodes[1].run(reader, first.sent)]);
    });

    it("an older cached copy is read again, and the same transaction commits with the document", async () => {
      same(await onEvery(transfer(3, "0.0125")));
      await nodes[1].run(transfer(1));
      const stale = nodes[1].cache;
      same(await onEvery(transfer(3, "0.0200")));
      nodes[1].cache = stale;

      const reader = transfer(0);
      const first = await nodes[0].run(reader);
      const outcome = same([first, await nodes[1].run(reader, first.sent)]);
      expect(outcome.feePaid).to.equal("0.0200");
      expect(nodes[1].cache.data.fee).to.equal("0.0200");
    });

    it("the {} a position error caches below the build is read again once the build is raised", async () => {
      same(await onEvery(transfer(3, "0.0125")));
      await nodes[0].run(transfer(1));
      ActiveOptions.set("build", LEVEL - 1);
      const f = buildProcess({ entry: { $revs: { $i: {}, $o: { [DATA]: "0-context:3-c9f0f895fb98ab9159f51fd0297e236d" } } } });
      f.proc.contractId = CONTRACT;
      f.proc.isDefault = false;
      await f.proc.getContractDate(nodes[0].cache).catch(() => undefined);
      const left = f.events[0].payload.data;
      expect(left).to.deep.equal({});

      ActiveOptions.set("build", LEVEL);
      for (const node of nodes) node.cache = left;
      const outcome = same(await onEvery(transfer(0)));
      expect(outcome.feePaid).to.equal("0.0125");
      expect(outcome.revs.$o[DATA]).to.equal(`0-context:${(await nodes[0].db.get(DATA))._rev}`);
      for (const node of nodes) expect(node.cache.data.fee).to.equal("0.0125");
    });

    it("not covered: when the entry node failed without naming the document, each node records what it holds", async () => {
      await nodes[0].run(transfer(3, "0.0125")); // not on node 1 yet
      const reader = transfer(0);
      const sent = { $i: {}, $o: {} };
      const [a, b] = [await nodes[0].run(reader, sent, "Stream(s) not found"), await nodes[1].run(reader, sent, "Stream(s) not found")];
      expect(a.committed && b.committed).to.equal(true);
      expect(a.revs.$o[DATA]).to.match(/^0-context:1-/);
      expect(b.revs.$o).to.not.have.property(DATA);
    });

    it("reads the document at once, not from what was fetched for the inputs and outputs", async () => {
      await nodes[0].run(transfer(3, "0.0125"));
      nodes[0].cache = null;
      const { proc, reads } = await prefetched(LEVEL);
      const started = Date.now();
      expect((await proc.getContractDate(undefined)).data.fee).to.equal("0.0125");
      expect(reads()).to.equal(1);
      expect(Date.now() - started).to.be.below(200);
    });

    it("takes the name a node below the build gives a missing document", async () => {
      const revs = { $i: {}, $o: { [DATA]: "0-context:undefined" } };
      const outcomes = [await nodes[0].run(transfer(0), revs), await nodes[1].run(transfer(1), revs)];
      for (const o of outcomes) {
        expect(o.committed).to.equal(true);
        expect(o.revs.$o[DATA]).to.equal("0-context:undefined");
      }
    });

    it("does not run without the data when the database gives no answer", async () => {
      const allDocs = nodes[0].db.allDocs.bind(nodes[0].db);
      nodes[0].db.allDocs = async (o: any) => (o.keys.includes(DATA) ? null : allDocs(o));
      const outcome = await nodes[0].run(transfer(0));
      expect(outcome.committed).to.equal(false);
      expect(outcome.code).to.equal(1200);
      expect(nodes[0].cache).to.equal(null);
    });
  });

  describe("below the build, as 5.17.1", () => {
    const rev = "4-8f14e45fceea167a5a36dedd4bea2543";
    const older = "0-context:3-c9f0f895fb98ab9159f51fd0297e236d";
    const doc = { _id: DATA, _rev: rev, data: { fee: "0.0125", treasury: WALLETS[3] } };
    const empty = { _id: "", data: {} };
    const position = { code: 1200, reason: "Output Stream Position Incorrect" };
    const wallet = { [WALLETS[0]]: "2-1f0e3dad99908345f7439f8ffabdffc4:7-98f13708210194c475687be6106a3b84" };

    // cached copy, document in the database, revision named -> recorded, given to the contract, cached
    const cases: Array<[string, any, any, string | undefined, any]> = [
      ["cached, unnamed", doc, doc, undefined, { recorded: `0-context:${rev}`, data: doc, events: [] }],
      ["cached, named", doc, doc, `0-context:${rev}`, { recorded: `0-context:${rev}`, data: doc, events: [] }],
      ["cached, another named", doc, doc, older, { recorded: older, error: position, events: [{}] }],
      ["cached as missing, unnamed", empty, undefined, undefined, { recorded: "0-context:undefined", data: empty, events: [] }],
      ["cached as missing, one named", empty, doc, `0-context:${rev}`, { recorded: `0-context:${rev}`, error: position, events: [{}] }],
      ["cached empty, unnamed", {}, doc, undefined, { recorded: "0-context:undefined", data: {}, events: [] }],
      ["read, unnamed", undefined, doc, undefined, { recorded: `0-context:${rev}`, data: doc, events: [doc] }],
      ["read, named", undefined, doc, `0-context:${rev}`, { recorded: `0-context:${rev}`, data: doc, events: [doc] }],
      ["missing, unnamed", null, undefined, undefined, { recorded: undefined, data: empty, events: [empty] }],
      ["missing, one named", null, undefined, older, { recorded: older, data: empty, events: [empty] }],
      ["missing, named as missing", null, undefined, "0-context:undefined", { recorded: "0-context:undefined", data: empty, events: [empty] }],
      [
        "read, another named", undefined, doc, older,
        { recorded: older, error: { code: 1200, reason: `Output Stream Position Incorrect (${older} !== 0-context:${rev} - Local)` }, events: [{}] },
      ],
    ];
    for (const build of [51300, LEVEL - 1]) {
      for (const [name, cached, stored, named, expected] of cases) {
        it(`${build}: ${name}`, async () => {
          ActiveOptions.set("build", build);
          const f = buildProcess({
            entry: { $revs: { $i: {}, $o: { ...wallet, ...(named ? { [DATA]: named } : {}) } } },
            db: {
              exists: async () => !!stored,
              allDocs: async () => ({ rows: stored ? [{ doc: JSON.parse(JSON.stringify(stored)) }] : [] }),
            },
          });
          f.proc.contractId = CONTRACT;
          f.proc.isDefault = false;
          let data: any;
          let error: any;
          await f.proc.getContractDate(cached).then((d: any) => (data = d), (e: any) => (error = e));
          expect({ data, error }).to.deep.equal({ data: expected.data, error: expected.error });
          expect(f.entry.$revs.$o).to.deep.equal({ ...wallet, ...(expected.recorded ? { [DATA]: expected.recorded } : {}) });
          expect(f.events).to.deep.equal(
            expected.events.map((d: any) => ({ event: "contractData", payload: { contract: CONTRACT, data: d } }))
          );
        });
      }
    }

    it("51300: the first read misses in what was fetched for the inputs and outputs, and is made 250 ms later", async () => {
      await nodes[0].run(transfer(3, "0.0125"));
      const { proc, entry, reads } = await prefetched(51300);
      const started = Date.now();
      expect((await proc.getContractDate(undefined)).data.fee).to.equal("0.0125");
      expect(reads()).to.equal(1);
      expect(Date.now() - started).to.be.at.least(240);
      expect(entry.$revs.$o[DATA]).to.equal(`0-context:${(await nodes[0].db.get(DATA))._rev}`);
    });

    it("51300: a missing document is still recorded by the node that has it cached", async () => {
      ActiveOptions.set("build", 51300);
      await nodes[1].run(transfer(1));
      const [a, b] = await onEvery(transfer(0));
      expect(a.committed && b.committed).to.equal(true);
      expect(a.revs.$o).to.not.have.property(DATA);
      expect(b.revs.$o[DATA]).to.equal("0-context:undefined");
    });
  });
});
