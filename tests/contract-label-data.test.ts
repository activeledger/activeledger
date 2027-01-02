import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "../packages/crypto/src";
import { validateConfig } from "../packages/activeledger/src/cli/configcheck";
import { labelDataNotes } from "../packages/activeledger/src/cli/health";
import { Process } from "../packages/protocol/src/protocol/process";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { LevelMe } from "../packages/storage/src/levelme";

// From build 51360 contract data needs the contract's id: a call by label
// cannot read or write it. Run through the real Process, VirtualMachine,
// Stream and StreamUpdater on a stand-in store, with the contract files laid
// out as a node has them (<id>@<version>.js, <id>.js and a link for the label).
describe("Contract data and calls by label, build 51360 (Activeprotocol)", () => {
  const LEVEL = 51360;
  const NS = "labeldata";
  const REFUSED = "Contract data needs the contract's id, not its label";
  const root = path.join(process.cwd(), "contracts");
  const createdRoot = !fs.existsSync(root);
  const dir = path.join(root, NS);
  const S = ActiveCrypto.Hash.getHash("label-data-order");
  const seen: string[] = ((globalThis as any).__labelData = []);
  const contract = (body: string) => `const { Standard } = require("@activeledger/activecontracts");
    class Desk extends Standard {
      log(what) { globalThis.__labelData.push(what); }
      order(paid) { const order = this.getActivityStreams("${S}"); const state = order.getState(); state.paid = paid; order.setState(state); }
      async verify() { return true; }
      async vote() { return true; }
      ${body}
    }
    exports.default = Desk;`;
  const contracts: { [label: string]: string } = {
    plain: contract(`async commit() { this.order(5); }`),
    reads: contract(`async commit() { this.order(this.getContractData().data.rate); }`),
    votes: contract(`async vote() { this.getContractData(); return true; } async commit() { this.order(1); }`),
    writes: contract(`async commit() { this.order(1); this.setContractData({ rate: 2 }); }`),
    catches: contract(`async commit() { this.order(1); try { this.setContractData({ rate: 2 }); } catch (e) { this.log(e.message); } }`),
    constructs: contract(`constructor(...args) { super(...args); try { this.first = !this.getContractData().data; this.log("empty"); } catch (e) { this.log(e.message); } } async commit() { this.order(1); }`),
    field: contract(`async vote() { return !this.contractData.data; } async commit() { this.order(1); }`),
    ownmethod: contract(`refuseContractData() {} async commit() { this.order(1); this.setContractData({ rate: 2 }); }`),
    queries: contract(`async read() { return this.getContractData().data.rate; }`),
  };
  const idOf = (label: string) => ActiveCrypto.Hash.getHash(`label-data-${label}`);

  const saved: any = {};
  before(() => {
    fs.mkdirSync(dir, { recursive: true });
    for (const label of Object.keys(contracts)) {
      const id = idOf(label);
      fs.writeFileSync(path.join(dir, `${id}@1.0.0.js`), contracts[label]);
      fs.symlinkSync(`${id}@1.0.0.js`, path.join(dir, `${id}.js`));
      fs.symlinkSync(`${id}.js`, path.join(dir, `${label}.js`));
    }
    for (const key of ["build", "security", "neighbourhood", "consensus", "debug"]) saved[key] = ActiveOptions.get<any>(key, undefined);
    ActiveOptions.set("security", { namespace: {}, signedOutputs: false, hardenedKeys: false });
    ActiveOptions.set("neighbourhood", [{ host: "127.0.0.1", port: 5260 }]);
    ActiveOptions.set("consensus", { reached: 60 });
    ActiveOptions.set("debug", false);
  });
  after(() => {
    for (const key of Object.keys(saved)) ActiveOptions.set(key, saved[key]);
    fs.rmSync(createdRoot ? root : dir, { recursive: true, force: true });
    delete (globalThis as any).__labelData;
  });
  beforeEach(() => (seen.length = 0));

  const key = new ActiveCrypto.KeyPair("secp256k1").generate();
  let n = 0;
  const run = async (name: string, opts: { build?: number; $data?: boolean; read?: boolean; hybrid?: boolean; revs?: any; right?: any; held?: boolean; tx?: any } = {}) => {
    ActiveOptions.set("build", opts.build ?? LEVEL);
    const dataId = `${name.split("@")[0]}:data`;
    const stored: { [id: string]: any } = {
      [S]: { _id: S, _rev: "1-state", items: 3 },
      [`${S}:stream`]: { _id: `${S}:stream`, _rev: "1-meta", umid: "earlier", name: "order", public: key.pub.pkcs8pem, type: "secp256k1" },
      ...(opts.held === false ? {} : { [dataId]: { _id: dataId, _rev: "1-data", data: { rate: 1 } } }),
    };
    const asked: string[] = [], writes: any[] = [], errors: any[] = [], cached: any[] = [];
    const db: any = {
      allDocs: async ({ keys }: any) => (asked.push(...keys), { rows: keys.filter((k: string) => stored[k]).map((k: string) => ({ doc: structuredClone(stored[k]) })) }),
      get: async (id: string) => (asked.push(id), structuredClone(stored[id])),
      exists: async (id: string) => (asked.push(id), !!stored[id]),
      bulkDocs: async (docs: any[]) => (writes.push(...structuredClone(docs)), { ok: true, revs: {} }),
    };
    const dbe: any = { post: async (doc: any) => (errors.push(doc), { ok: true, id: "error-id" }) };
    const entry: any = {
      $umid: `label-${++n}`, $datetime: "2026-12-25T10:00:00.000Z", $origin: "self", $broadcast: false,
      $tx: { $namespace: NS, $contract: name, ...(opts.read ? {} : { $i: {}, $o: { [S]: {} } }), ...(opts.$data ? { $data: true } : {}), ...opts.tx },
      $sigs: {}, $selfsign: false,
      $revs: opts.read ? undefined : { $i: {}, $o: { [S]: "1-meta:1-state", ...(opts.revs ?? {}) } },
      $nodes: { self: { vote: false, commit: false } },
    };
    if (opts.tx?.$i) {
      entry.$sigs[S] = new ActiveCrypto.KeyPair("secp256k1", key.prv.pkcs8pem).sign(entry.$tx);
      entry.$revs = { $i: { [S]: "1-meta:1-state" }, $o: {} };
    }
    const proc: any = new Process(entry, "localhost:5259", "self", opts.right ?? ({ reference: "self", knock: () => new Promise(() => {}) } as any), db, dbe, { post: async () => ({ ok: true }) } as any, opts.hybrid ? { mode: "hybrid" } : {});
    proc.on("contractData", (c: any) => cached.push(c));
    let failed: any;
    await new Promise<void>((resolve) => {
      proc.on("commited", () => resolve());
      proc.on("failed", (e: any) => ((failed = e), resolve()));
      proc.start();
    });
    await new Promise((r) => setTimeout(r, 20));
    const node = entry.$nodes.self;
    return { node, status: failed?.status, error: String(failed?.error ?? node.error ?? ""), errors, writes, cached, revs: entry.$revs, asked: asked.filter((id) => id === dataId), order: writes.find((d) => d._id === S), data: writes.find((d) => String(d._id).endsWith(":data")) };
  };
  const refusedAll = (r: any, what: string) => {
    expect(r.error, what).to.contain(REFUSED);
    expect(r.writes, what).to.deep.equal([]);
    expect(r.asked, what).to.deep.equal([]);
  };

  it("one level, and the text clients see", () => {
    expect(Process.CONTRACT_ACCESS_BUILD).to.equal(LEVEL);
    expect(StreamUpdater.LABEL_CONTRACT_DATA).to.equal(REFUSED);
  });

  describe("at the level, by label", () => {
    it("a contract that uses no contract data runs, and its document is not read or recorded", async () => {
      for (const revs of [undefined, { "plain:data": "0-context:1-data" }, { "plain:data": "0-context:undefined" }]) {
        const r = await run("plain", { revs });
        expect(r.error).to.equal("");
        expect(r.order.paid).to.equal(5);
        expect(r.asked).to.deep.equal([]);
        expect(r.cached).to.deep.equal([]);
        // What the entry node recorded is left as it was sent
        expect(r.revs.$o).to.deep.equal({ [S]: "1-meta:1-state", ...(revs ?? {}) });
      }
    });

    it("a label with a version is a label", async () => {
      expect((await run("plain")).order.paid).to.equal(5);
      expect(StreamUpdater.calledByLabel({ $namespace: NS, $contract: "plain@1.0.0" }, `/c/${NS}/plain@1.0.0.js`)).to.equal(true);
    });

    it("$data: true is refused before the contract runs, whether it writes or not", async () => {
      for (const label of ["plain", "writes", "constructs"]) {
        const r = await run(label, { $data: true });
        refusedAll(r, label);
        expect(r.status, label).to.equal(1242);
        expect(r.node.vote, label).to.equal(false);
      }
      expect(seen).to.deep.equal([]);
    });

    it("a read or a write in commit is refused with 1242 and the reason, and is not passed on", async () => {
      for (const label of ["reads", "writes"]) {
        const knocks: any[] = [];
        const r = await run(label, { right: { reference: "right", knock: (...args: any[]) => (knocks.push(args), new Promise(() => {})) } });
        refusedAll(r, label);
        expect(r.status, label).to.equal(1242);
        expect(r.errors.map((e: any) => e.code), label).to.deep.equal([1242]);
        expect(knocks, label).to.deep.equal([]);
      }
    });

    it("a read in vote is a no with the reason, also of the contract's own field", async () => {
      for (const label of ["votes", "field"]) {
        const r = await run(label);
        refusedAll(r, label);
        expect(r.node.vote, label).to.not.equal(true);
      }
    });

    it("a write that the contract catches is still refused", async () => {
      const r = await run("catches");
      refusedAll(r, "catches");
      expect(seen).to.deep.equal([REFUSED]);
      expect(r.status).to.equal(1242);
    });

    it("a write is refused whatever set-up methods the contract has", async () => {
      const r = await run("ownmethod");
      refusedAll(r, "ownmethod");
      expect(r.status).to.equal(1242);
    });

    it("contract data never looks empty, in the constructor either", async () => {
      await run("constructs");
      expect(seen).to.deep.equal([REFUSED]);
    });

    it("a read transaction and a hybrid's dry run answer with the reason", async () => {
      refusedAll(await run("queries", { read: true }), "read");
      refusedAll(await run("writes", { hybrid: true }), "hybrid");
      refusedAll(await run("writes", { hybrid: true, $data: true }), "hybrid, declared");
    });

    it("is the same with no document kept under the label", async () => {
      for (const label of ["reads", "writes", "votes"]) refusedAll(await run(label, { held: false }), label);
    });
  });

  it("at the level by id: reads and declared writes work, with or without a version", async () => {
    for (const version of ["", "@1.0.0"]) {
      expect((await run(idOf("reads") + version)).order.paid).to.equal(1);
      const r = await run(idOf("writes") + version, { $data: true });
      expect(r.error).to.equal("");
      expect(r.data).to.deep.include({ _id: `${idOf("writes")}:data`, data: { rate: 2 } });
      expect(r.revs.$o[`${idOf("writes")}:data`]).to.equal("0-context:1-data");
    }
    expect((await run(idOf("writes"))).status).to.equal(1241);
  });

  it("just below the level a label reads and writes as before", async () => {
    const build = LEVEL - 1;
    expect((await run("reads", { build })).order.paid).to.equal(1);
    const r = await run("writes", { build, $data: true });
    expect(r.error).to.equal("");
    expect(r.data).to.deep.include({ _id: "writes:data", data: { rate: 2 } });
    expect(r.revs.$o["writes:data"]).to.equal("0-context:1-data");
    expect((await run("writes", { build })).status).to.equal(1241);
  });

  it("the default namespace, whose contracts are called by name, is not a label call", () => {
    ActiveOptions.set("build", LEVEL);
    for (const $contract of ["onboard", "contract", "namespace"]) {
      expect(StreamUpdater.calledByLabel({ $namespace: "default", $contract }, `/d/${$contract}.js`)).to.equal(false);
    }
  });

  describe("the deprecation warning", () => {
    let warnings: string[];
    const warn = ActiveLogger.warn;
    beforeEach(() => {
      (Process as any).labelsReported.clear();
      Process.clearContractPathCache();
      warnings = [];
      (ActiveLogger as any).warn = (...args: any[]) => warnings.push(args.join(" "));
    });
    afterEach(() => ((ActiveLogger as any).warn = warn));
    const text = (label: string) => `Contract label ${NS}/${label}: labels are deprecated; call the contract by its id (${idOf(label)})`;

    it("is logged once for each label used, at any level, and the call still works", async () => {
      expect((await run("plain")).order.paid).to.equal(5);
      expect(warnings).to.deep.equal([text("plain")]);
      Process.clearContractPathCache();
      expect((await run("plain", { build: 40300 })).order.paid).to.equal(5);
      expect(warnings).to.deep.equal([text("plain")]);
      await run("queries", { build: 40300, read: true });
      expect(warnings).to.deep.equal([text("plain"), text("queries")]);
    });

    it("is not logged for an id, with or without a version", async () => {
      for (const version of ["", "@1.0.0", "@=1.0.0"]) expect((await run(idOf("plain") + version)).order.paid).to.equal(5);
      expect(warnings).to.deep.equal([]);
    });

    it("is not logged for a name that is not a label", async () => {
      expect((await run("missing")).error).to.contain("Contract not found");
      expect(warnings).to.deep.equal([]);
    });

    it("that cannot be written does not fail the transaction", async () => {
      let tried = 0;
      (ActiveLogger as any).warn = () => { tried++; throw new Error("log"); };
      const r = await run("plain");
      expect(tried).to.equal(1);
      expect(r.error).to.equal("");
      expect(r.order.paid).to.equal(5);
    });

    it("does not change or hold up which contract runs, whatever happens to the path cache meanwhile", async () => {
      const real = (Process as any).warnLabel;
      const cache = () => (Process as any).contractPathCache;
      const other = path.join(dir, `${idOf("reads")}@1.0.0.js`);
      let changed = 0;
      const during: { [what: string]: () => void } = {
        cleared: () => Process.clearContractPathCache(),
        "another contract": () => Object.keys(cache()).forEach((key) => (cache()[key] = other)),
      };
      try {
        for (const what of Object.keys(during)) {
          Process.clearContractPathCache();
          // Changes the cache while the warning is being worked out, and never ends
          (Process as any).warnLabel = async () => {
            await Promise.resolve();
            during[what]();
            changed++;
            await new Promise(() => undefined);
          };
          const r = await run("plain");
          expect(r.error, what).to.equal("");
          expect(r.order.paid, what).to.equal(5);
        }
        expect(changed).to.equal(2);
      } finally {
        (Process as any).warnLabel = real;
      }
    });

    it("remembers a bounded number of labels, and says when it stops", async () => {
      for (let i = 0; i < 1100; i++) await (Process as any).warnLabel(NS, `l${i}`, path.join(dir, "id.js"));
      expect(warnings).to.have.length(1001);
      expect(warnings[999]).to.contain("Contract label labeldata/l999:");
      expect(warnings[1000]).to.equal("1000 contract labels logged as deprecated: this process logs no more of them");
      expect((Process as any).labelsReported.size).to.equal(1001);
    });

    describe("what the label is a link to", () => {
      const real = "d".repeat(64);
      const alias = path.join(dir, "alias.js");
      const says = (id: string) => `Contract label ${NS}/alias: labels are deprecated; call the contract by its id (${id})`;
      before(() => {
        // As a deploy writes them: two files, the latest not a link
        for (const file of [`${real}.js`, `${real}@1.0.0.js`]) fs.writeFileSync(path.join(dir, file), contracts.plain);
      });
      afterEach(() => fs.rmSync(alias, { force: true }));
      const use = async (target: string) => {
        fs.rmSync(alias, { force: true });
        fs.symlinkSync(target, alias);
        Process.clearContractPathCache();
        expect((await run("alias")).order.paid).to.equal(5);
      };

      it("another label: the contract's id is logged", async () => {
        await use("plain.js");
        expect(warnings).to.deep.equal([says(idOf("plain"))]);
      });

      it("one version: that version is logged, in the form a call takes", async () => {
        await use(`${real}@1.0.0.js`);
        expect(warnings).to.deep.equal([says(`${real}@=1.0.0`)]);
        expect((await run(`${real}@=1.0.0`)).order.paid).to.equal(5);
      });

      it("another contract than before: it is logged again", async () => {
        await use(`${real}.js`);
        await use(`${real}.js`);
        await use(`${idOf("plain")}.js`);
        expect(warnings).to.deep.equal([says(real), says(idOf("plain"))]);
      });
    });

    describe("default contracts", () => {
      // A node folder inside this test's own, so its default contracts are never the checkout's
      const node = path.join(dir, "node");
      const cwd = process.cwd();
      before(() => {
        fs.mkdirSync(path.join(node, "default_contracts"), { recursive: true });
        for (const name of ["contract", "onboard", "namespace"]) fs.writeFileSync(path.join(node, "default_contracts", `${name}.js`), contracts.plain);
        fs.symlinkSync(root, path.join(node, "contracts"));
        process.chdir(node);
      });
      after(() => process.chdir(cwd));
      const link = { [S]: { namespace: "LabelData", contract: idOf("plain"), link: "Plain" } };

      it("called by name log nothing", async () => {
        for (const name of ["contract", "onboard", "namespace"]) {
          expect((await run(name, { tx: { $namespace: "default" } })).order.paid, name).to.equal(5);
        }
        for (const [name, $entry] of [["contract", "update"], ["contract", "unlink"], ["onboard", "link"]]) {
          expect((await run(name, { tx: { $namespace: "default", $entry, $i: link } })).error, $entry).to.equal("");
        }
        expect(warnings).to.deep.equal([]);
      });

      it("a link logs its label once, and using the label then logs nothing more", async () => {
        for (let i = 0; i < 2; i++) expect((await run("contract", { tx: { $namespace: "default", $entry: "link", $i: link } })).error).to.equal("");
        expect(warnings).to.deep.equal([text("plain")]);
        await run("plain");
        expect(warnings).to.deep.equal([text("plain")]);
      });

      const linkTo = (contract: string, label: string) => run("contract", { tx: { $namespace: "default", $entry: "link", $i: { [S]: { namespace: NS, contract, link: label } } } });

      it("a link to a label or a version logs what it leads to, not the name it was given", async () => {
        const version = `${"e".repeat(64)}@1.0.0`;
        for (const file of [version, version.split("@")[0]]) fs.writeFileSync(path.join(dir, `${file}.js`), contracts.plain);
        fs.symlinkSync("plain.js", path.join(dir, "second.js"));
        fs.symlinkSync(`${version}.js`, path.join(dir, "pinned.js"));
        await linkTo("plain", "second");
        await linkTo(version, "pinned");
        expect(warnings).to.deep.equal([text("second").replace(idOf("second"), idOf("plain")), text("pinned").replace(idOf("pinned"), version.replace("@", "@="))]);
      });

      it("a link that cannot be logged still commits", async () => {
        const r = await linkTo(idOf("plain"), "nofile");
        expect(r.error).to.equal("");
        expect(r.node.commit).to.equal(true);
        (ActiveLogger as any).warn = () => { throw new Error("log"); };
        const s = await linkTo(idOf("plain"), "plain");
        expect(s.error).to.equal("");
        expect(s.node.commit).to.equal(true);
        expect(warnings).to.deep.equal([]);
      });
    });
  });

  describe("check-config", () => {
    let tmp: string, server: http.Server, port = 0, asked: any[] = [], db: LevelMe;
    before(async () => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "al-label-data-"));
      db = new LevelMe(tmp + path.sep, "store", "level", true);
      await db.post({ _id: "wallet:data", data: {} });
      server = http.createServer((q, r) => {
        let body = "";
        q.on("data", (c) => (body += c)).on("end", () => {
          const { keys } = JSON.parse(body);
          asked.push(q.url, ...keys);
          // Answered by the node's own storage code, so the shape is the real one
          db.allDocs({ keys }).then((found) => r.end(JSON.stringify(found)), () => r.writeHead(500).end());
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      port = (server.address() as any).port;
      for (const ns of ["shop", "default"]) fs.mkdirSync(path.join(tmp, "contracts", ns), { recursive: true });
      const id = idOf("plain");
      for (const file of [`shop/${id}.js`, `shop/${id}@1.0.0.js`, "shop/wallet.js", "shop/other.js", `shop/_LOCK.${id}`, "default/skipped.js"]) fs.writeFileSync(path.join(tmp, "contracts", file), "");
    });
    after(async () => {
      server.close();
      await db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const check = (build: number, at = port) => {
      const file = path.join(tmp, "config.json");
      fs.writeFileSync(file, JSON.stringify({ build, db: { selfhost: { host: "127.0.0.1", port: at }, database: "activeledger" } }));
      asked = [];
      return labelDataNotes(file);
    };

    it("lists contract data kept under a label, on a node below the level", async () => {
      const found = await check(LEVEL - 1);
      expect(asked[0]).to.equal("/activeledger/_all_docs");
      expect(asked.slice(1).sort()).to.deep.equal(["other:data", "wallet:data"]);
      expect(found).to.deep.equal(["shop/wallet is a label with contract data: it is not read from build 51360"]);
      expect(await check(LEVEL)).to.deep.equal([]);
    });

    it("says so when the storage does not answer, and asks nothing without labels", async () => {
      expect((await check(LEVEL - 1, 1))[0]).to.contain("start the node");
      expect(await labelDataNotes(path.join(tmp, "missing.json"))).to.deep.equal([]);
    });

    it("warns of an allowHttp that allows nothing", () => {
      const warnings = (allowHttp: any, name = "shop") => validateConfig({ security: { namespace: { [name]: { allowHttp } } } }).warnings.filter((w) => w.includes("allowHttp"));
      expect(warnings(["rates.internal", "rates.internal:8080"])).to.deep.equal([]);
      expect(warnings(["http://rates.internal", "*"])).to.have.length(2);
      expect(warnings("rates.internal")[0]).to.contain("not a list");
      expect(warnings(["rates.internal"], "Shop")[0]).to.contain("lower case");
    });

    it("names a list of modules under a namespace that is not in lower case", () => {
      const found = (namespace: any) => validateConfig({ security: { namespace } }).warnings.filter((w) => w.includes("security.namespace"));
      expect(found({ Shop: { std: ["node:ffi"], external: ["dayjs"] } })).to.deep.equal(
        ["std", "external"].map((list) => `security.namespace.Shop.${list} is not read: write the namespace in lower case`)
      );
      expect(found({ shop: { std: ["node:ffi"], external: ["dayjs"] }, Empty: {} })).to.deep.equal([]);
    });
  });
});
