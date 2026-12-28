import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Process } from "../packages/protocol/src/protocol/process";
import { ReadLock } from "../packages/protocol/src/protocol/readlock";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { buildProcess } from "./helpers/process-fixture";

/** From build 51370 a contract reads contract data by the contract's id, however it reads it */
describe("Contract data is read by the contract's id, build 51370 (Activeprotocol)", () => {
  const LEVEL = 51370;
  const ID = "5a".repeat(32);
  const BY_ID = [`${ID}:data`, `${ID}@1.0.0:data`, `${ID}@latest:data`, `ab${ID}:data`];
  const OTHER = ["wallet:data", "wallet@1.0.0:data", ":data", `${ID.slice(1)}:data`, `${ID.toUpperCase()}:data`, "wallet:data:volatile", "a:b:data", `${ID}@${"w".repeat(64)}:data`];
  const PLAIN = [ID, `${ID}:stream`, `${ID}:volatile`, "wallet", "wallet:database", "data"];
  const before = ActiveOptions.get<number>("build", 0);
  afterEach(() => ActiveOptions.set("build", before));

  const db: any = { get: async (id: string) => ({ _id: id, _rev: "1-a", held: id }) };
  const outcome = async (run: () => Promise<any>): Promise<string> => run().then((d) => (d.held ? "read" : JSON.stringify(d)), (e) => String(e?.message ?? e));

  const paths: Record<string, (id: string, namespace: string) => Promise<any>> = {
    getAnyStreamReadOnly: (id, namespace) =>
      new Promise((resolve, reject) => {
        const vm: any = new VirtualMachine("host", db, db);
        vm.contractReferences = { u: { tx: { $namespace: namespace } } };
        vm.emitter.once(`getStreamDataFetched-u${id}`, (err: any, data: any) => (err ? reject(err) : resolve(data)));
        vm.emitter.emit("getStreamData", "u", id);
      }),
    $r: async (id, namespace) => {
      const f = buildProcess({ entry: { $tx: { $namespace: namespace, $contract: "abc", $i: {}, $r: { d: id } } } as any });
      f.proc.db = db;
      return (await f.proc.getReadOnlyStreams()).d;
    },
  };

  for (const [name, read] of Object.entries(paths)) {
    it(`${name}: takes the id, and refuses another name in every namespace`, async () => {
      ActiveOptions.set("build", LEVEL);
      for (const namespace of ["ns", "default"]) {
        for (const id of [...BY_ID, ...PLAIN]) expect(await outcome(() => read(id, namespace)), id).to.equal("read");
        for (const id of OTHER) expect(await outcome(() => read(id, namespace)), id).to.equal(ReadLock.DATA_NEEDS_ID);
      }
    });

    it(`${name}: reads any name below the level`, async () => {
      ActiveOptions.set("build", LEVEL - 1);
      for (const id of [...BY_ID, ...OTHER]) expect(await outcome(() => read(id, "ns")), id).to.equal("read");
    });
  }

  it("getVolatile: the same", async () => {
    const read = (id: string) =>
      new Promise((resolve, reject) => {
        const vm: any = new VirtualMachine("host", db, db);
        vm.contractReferences = { u: { tx: { $namespace: "ns" } } };
        vm.emitter.once(`volatileFetched-u${id}`, (err: any, data: any) => (err ? reject(err) : resolve(data)));
        vm.emitter.emit("getVolatile", "u", id);
      });
    ActiveOptions.set("build", LEVEL);
    expect(await outcome(() => read("wallet:data"))).to.equal(ReadLock.DATA_NEEDS_ID);
    expect(await outcome(() => read(ID))).to.equal("read");
    ActiveOptions.set("build", LEVEL - 1);
    expect(await outcome(() => read("wallet:data"))).to.equal("read");
  });

  it("says so without looking, whether there is such a document or not", async () => {
    let asked = 0;
    const none: any = { get: async () => (asked++, Promise.reject(new Error("missing"))) };
    ActiveOptions.set("build", LEVEL);
    expect(await outcome(() => ReadLock.read(none, "wallet:data", "ns"))).to.equal(ReadLock.DATA_NEEDS_ID);
    expect(asked).to.equal(0);
  });

  it("looks at the name of the document that was found too", async () => {
    const found: any = { get: async () => ({ _id: "wallet:data" }) };
    ActiveOptions.set("build", LEVEL);
    expect(await outcome(() => ReadLock.read(found, "other", "ns"))).to.equal(ReadLock.DATA_NEEDS_ID);
  });

  describe("a stream in $i or $o", () => {
    let dir: string;
    const cwd = process.cwd();
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "data-by-id-"));
      fs.mkdirSync(`${dir}/contracts/ns`, { recursive: true });
      fs.mkdirSync(`${dir}/default_contracts`);
      fs.writeFileSync(`${dir}/contracts/ns/abc.js`, "");
    });
    afterEach(() => {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
      Process.clearContractPathCache();
    });
    const start = async ($tx: any, more: any = {}) => {
      const f = buildProcess({ entry: { $tx: { $namespace: "ns", $contract: "abc", $i: {}, $o: {}, ...$tx }, ...more } });
      const loaded: string[] = [];
      f.proc.process = () => undefined;
      f.proc.postVote = () => undefined;
      f.proc.permissionChecker = {
        prefetch: () => Promise.resolve(),
        process: async (ids: string[]) => (loaded.push(...ids), ids.map((_id) => ({ _id }))),
      };
      process.chdir(dir);
      await f.proc.start().finally(() => process.chdir(cwd));
      return { loaded, codes: f.raised.map((r: any) => r.code) };
    };

    it("is refused by another name, also behind a label, and taken by the id", async () => {
      ActiveOptions.set("build", LEVEL);
      for (const $tx of [{ $o: { "wallet:data": {} } }, { $i: { "wallet:data": {} } }, { $o: { a: { $stream: "wallet:data" } } }, { $i: { a: { $stream: "wallet:data" } } }]) {
        expect(await start($tx), JSON.stringify($tx)).to.deep.equal({ loaded: [], codes: [1243] });
      }
      expect(await start({ $i: { [ID]: {} }, $o: { [`${ID}:data`]: {} } })).to.deep.include({ codes: [] });
    });

    it("is taken by any name below the level", async () => {
      ActiveOptions.set("build", LEVEL - 1);
      const { loaded, codes } = await start({ $o: { "wallet:data": {} } });
      expect(codes).to.deep.equal([]);
      expect(loaded).to.include("wallet:data");
    });
  });
});
