import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "../packages/crypto/src";
import { PermissionsChecker } from "../packages/protocol/src/protocol/permissionsChecker";
import { Shared } from "../packages/protocol/src/protocol/shared";
import { Process } from "../packages/protocol/src/protocol/process";
import { buildProcess } from "./helpers/process-fixture";

/**
 * The signatures a contract is given: the entry the permission check
 * verified for each stream, and from SIGNATURE_KEYS_BUILD each stream named
 * only once and only with a verified entry.
 */
const ID = "7a1f9d3a7b2e4c6d8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f501";
const OUT = "8b1f9d3a7b2e4c6d8f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f502";

describe("Process - signatures given to the contract (Activeprotocol)", () => {
  let original: number;
  beforeEach(() => {
    original = ActiveOptions.get("build", 0);
  });
  afterEach(() => {
    ActiveOptions.set("build", original);
  });

  const make = (sigs: any, extra: any = {}) => {
    const f = buildProcess({ entry: { $sigs: sigs, ...extra } });
    f.proc.inputs = [ID];
    f.proc.outputs = [OUT];
    return f;
  };

  describe("at any build", () => {
    beforeEach(() => ActiveOptions.set("build", 0));

    it("builds the map as build 51200 nodes do for a stream named twice: the prefixed key's entry", () => {
      const f = make({ [ID]: { owner: "checked" }, ["AL" + ID]: { owner: "prefixed" } });
      f.proc.shared.verifiedSigs = { [ID]: ID };
      expect(f.proc.contractSignatures()[ID]).to.deep.equal({ owner: "prefixed" });
    });

    it("gives the verified entry of a prefixed input under its bare id", () => {
      const f = make({ ["AL" + ID]: { owner: "checked" } });
      f.proc.shared.verifiedSigs = { [ID]: "AL" + ID };
      expect(f.proc.contractSignatures()).to.deep.equal({ $sig: "", [ID]: { owner: "checked" } });
    });

    it("keeps a __proto__ key in the client's $sigs from giving the contract any signature", () => {
      const sigs = JSON.parse(
        `{"${ID}":{"owner":"checked"},"__proto__":{"${OUT}":{"owner":"unchecked"}},"constructor":"x"}`
      );
      const f = make(sigs);
      f.proc.shared.verifiedSigs = { [ID]: ID };
      const given = f.proc.contractSignatures();
      expect(given[OUT]).to.equal(undefined);
      expect(OUT in given).to.equal(false);
      expect(Object.getPrototypeOf(given)).to.equal(null);
      expect(Object.keys(given).sort()).to.deep.equal(["$sig", ID].sort());
    });

    it("leaves an honest transaction's signatures as they were", () => {
      const f = make({ [ID]: { owner: "checked" }, [OUT]: "out", "host:5260": "node" });
      f.proc.shared.verifiedSigs = { [ID]: ID };
      expect(f.proc.contractSignatures()).to.deep.equal({
        $sig: "",
        [ID]: { owner: "checked" },
        [OUT]: "out",
        "host:5260": "node",
      });
    });
  });

  describe(`from build ${Process.SIGNATURE_KEYS_BUILD}`, () => {
    beforeEach(() => ActiveOptions.set("build", Process.SIGNATURE_KEYS_BUILD));

    it("requires each stream to be named once in $sigs, in any spelling", () => {
      expect(make({ [ID]: "a", ["AL" + ID]: "b" }).proc.repeatedSignatureKey()).to.equal(true);
      expect(make({ [ID]: "a", ["AL" + ID + "x"]: "b" }).proc.repeatedSignatureKey()).to.equal(false);
      expect(make({ [ID]: "a", [OUT]: "b" }).proc.repeatedSignatureKey()).to.equal(false);
    });

    it("refuses a transaction naming a stream twice with 1220 before checking it", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-signatures-"));
      fs.mkdirSync(`${dir}/default_contracts`);
      fs.writeFileSync(`${dir}/default_contracts/onboard.js`, "");
      const cwd = globalThis.process.cwd();
      const f = make({ [ID]: "a", ["AL" + ID]: "b" }, { $tx: { $namespace: "default", $contract: "onboard", $i: { [ID]: {} }, $o: {} } });
      const votes: any[] = [];
      let checked = false;
      f.proc.postVote = (_vm: any, error: any) => votes.push(error);
      f.proc.process = () => undefined;
      f.proc.permissionChecker = {
        prefetch: () => { checked = true; return Promise.resolve(); },
        process: (ids: string[]) => Promise.resolve(ids.map((id) => ({ _id: id }))),
      };
      try {
        globalThis.process.chdir(dir);
        await f.proc.start();
      } finally {
        globalThis.process.chdir(cwd);
        fs.rmSync(dir, { recursive: true, force: true });
        Process.clearContractPathCache();
      }
      expect(votes).to.deep.equal([{ code: 1220, reason: "Signatures Name The Same Stream More Than Once" }]);
      expect(checked).to.equal(false);
    });

    it("refuses a transaction with a __proto__, constructor or prototype key in $sigs with 1220", async () => {
      for (const key of ["__proto__", "constructor", "prototype"]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-signatures-"));
        fs.mkdirSync(`${dir}/default_contracts`);
        fs.writeFileSync(`${dir}/default_contracts/onboard.js`, "");
        const cwd = globalThis.process.cwd();
        const sigs = JSON.parse(`{"${ID}":"a","${key}":{"${OUT}":"b"}}`);
        const f = make(sigs, { $tx: { $namespace: "default", $contract: "onboard", $i: { [ID]: {} }, $o: {} } });
        const votes: any[] = [];
        let checked = false;
        f.proc.postVote = (_vm: any, error: any) => votes.push(error);
        f.proc.process = () => undefined;
        f.proc.permissionChecker = {
          prefetch: () => { checked = true; return Promise.resolve(); },
          process: (ids: string[]) => Promise.resolve(ids.map((id) => ({ _id: id }))),
        };
        try {
          globalThis.process.chdir(dir);
          await f.proc.start();
        } finally {
          globalThis.process.chdir(cwd);
          fs.rmSync(dir, { recursive: true, force: true });
          Process.clearContractPathCache();
        }
        expect(votes, key).to.deep.equal([{ code: 1220, reason: "Signatures Use A Reserved Key" }]);
        expect(checked).to.equal(false);
      }
    });

    it("gives the entry the permission check verified, whatever other key names the same stream", () => {
      const f = make({ [ID]: { owner: "checked" }, ["AL" + ID]: { owner: "prefixed" } });
      f.proc.shared.verifiedSigs = { [ID]: ID };
      expect(f.proc.contractSignatures()[ID]).to.deep.equal({ owner: "checked" });
    });

    it("gives an output signature only when the node verified it", () => {
      const f = make({ [ID]: { owner: "checked" }, [OUT]: { owner: "unchecked" } });
      f.proc.shared.verifiedSigs = { [ID]: ID };
      expect(f.proc.contractSignatures()).to.deep.equal({ $sig: "", [ID]: { owner: "checked" } });

      const g = make({ [ID]: { owner: "checked" }, [OUT]: { owner: "also checked" } });
      g.proc.shared.verifiedSigs = { [ID]: ID, [OUT]: OUT };
      expect(g.proc.contractSignatures()[OUT]).to.deep.equal({ owner: "also checked" });
    });

    it("still passes on keys that are not streams, such as node signatures and self-signed labels", () => {
      const f = make({ [ID]: { owner: "checked" }, "host:5260": "node" });
      f.proc.shared.verifiedSigs = { [ID]: ID };
      expect(f.proc.contractSignatures()["host:5260"]).to.equal("node");

      const s = make({ identity: "sig" }, { $selfsign: true });
      s.proc.inputs = ["identity"];
      s.proc.outputs = [];
      expect(s.proc.contractSignatures()).to.deep.equal({ $sig: "", identity: "sig" });
    });
  });
});

describe("PermissionsChecker - records the signatures it verified (Activeprotocol)", () => {
  it("names the $sigs key it verified for each stream", async () => {
    const kp = new ActiveCrypto.KeyPair("rsa");
    const pub = kp.generate().pub.pkcs8pem;
    const rows = [
      { doc: { _id: ID, _rev: "1-a" } },
      { doc: { _id: `${ID}:stream`, _rev: "1-a", authorities: [{ public: pub, type: "rsa", hash: "owner" }] } },
    ];
    const db: any = { allDocs: async () => ({ rows }) };
    const $tx = { $namespace: "test", $contract: "c", $i: { [ID]: {} }, $o: {} };
    const e: any = { $umid: "u", $tx, $sigs: { [ID]: kp.sign($tx) }, $revs: { $i: {}, $o: {} }, $nodes: {} };
    const shared = new Shared(false, e, db, null as any);
    const pc = new PermissionsChecker(e, db, { namespace: {}, hardenedKeys: false, signedOutputs: false } as any, shared);
    await pc.process([ID], true, 6);
    expect(shared.verifiedSigs).to.deep.equal({ [ID]: ID });
  });
});
