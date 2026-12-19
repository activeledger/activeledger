import { Process } from "../packages/protocol/src/protocol/process";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { ActiveDefinitions } from "../packages/definitions/src";
import { ActiveOptions } from "@activeledger/activeoptions";
import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// $namespace and $contract are strings naming a contract file inside
// contracts/. Anything else is answered with "Invalid $namespace" or
// "Invalid $contract", at the entry node and in Process.start.
describe("$namespace and $contract must be plain names", () => {
  const bad: [string, unknown][] = [
    ["a list", ["owner"]],
    ["an object", { a: "owner" }],
    ["a number", 7],
    ["null", null],
    ['".."', ".."],
    ['""', ""],
    ['"."', "."],
    ["a leading dot", ".hidden"],
    ["a NUL", "own\0er"],
    ["a separator", "a/b"],
  ];

  describe("LedgerTypeChecks.isContractSegment", () => {
    for (const [name, value] of bad) {
      it(`refuses ${name}`, () => {
        expect(ActiveDefinitions.LedgerTypeChecks.isContractSegment(value)).to.equal(false);
      });
    }
    it("accepts names, ids and versions", () => {
      for (const ok of ["owner", "abc123@=1.0.0", "token@2.0.1", "a".repeat(64)]) {
        expect(ActiveDefinitions.LedgerTypeChecks.isContractSegment(ok), ok).to.equal(true);
      }
    });
  });

  describe("Process.start", () => {
    let dir: string;
    let cwd: string;
    let build: number;

    const run = async (namespace: unknown, contract: unknown): Promise<string | undefined> => {
      const entry: any = {
        $umid: "u",
        $tx: { $namespace: namespace, $contract: contract, $i: {}, $o: {} },
        $nodes: { self: {} },
      };
      const proc: any = Object.create(Process.prototype);
      proc.entry = entry;
      proc.reference = "self";
      proc.emit = () => undefined;
      proc.postVote = () => undefined;
      try {
        await proc.start(undefined, { _id: "", data: {} });
      } catch (e) {
        return (e as Error).message;
      }
      return entry.$nodes.self.error;
    };

    beforeEach(() => {
      build = ActiveOptions.get<number>("build", 0);
      ActiveOptions.set("build", Process.NAMESPACE_BINDING_BUILD);
      cwd = process.cwd();
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-type-"));
      fs.mkdirSync(`${dir}/contracts/owner`, { recursive: true });
      fs.mkdirSync(`${dir}/outside`, { recursive: true });
      fs.writeFileSync(`${dir}/contracts/owner/abc123@1.0.0.js`, "module.exports = {};");
      fs.writeFileSync(`${dir}/outside/abc123@1.0.0.js`, "module.exports = {};");
      fs.symlinkSync(`${dir}/outside`, `${dir}/contracts/elsewhere`, "dir");
      fs.symlinkSync(`${dir}/outside/abc123@1.0.0.js`, `${dir}/contracts/owner/link.js`, "file");
      process.chdir(dir);
      (Process as any).contractPathCache = {};
    });

    afterEach(() => {
      process.chdir(cwd);
      ActiveOptions.set("build", build);
      (Process as any).contractPathCache = {};
      fs.rmSync(dir, { recursive: true, force: true });
    });

    for (const [name, value] of bad) {
      it(`refuses $namespace as ${name}`, async () => {
        expect(await run(value, "abc123@=1.0.0")).to.equal("Invalid $namespace");
      });
      it(`refuses $contract as ${name}`, async () => {
        expect(await run("owner", value)).to.equal("Invalid $contract");
      });
    }

    it("refuses a namespace that resolves outside contracts/", async () => {
      expect(await run("elsewhere", "abc123@=1.0.0")).to.contain("Invalid $namespace");
    });

    it("refuses a contract file that resolves outside contracts/", async () => {
      expect(await run("owner", "link")).to.contain("Invalid $contract");
    });

    it("runs a normal name", async () => {
      expect((await run("owner", "abc123@=1.0.0")) ?? "").to.not.contain("Invalid");
      expect((await run("owner", "abc123@=1.0.0")) ?? "").to.not.contain("not found");
    });
  });

  describe("Process.isInside", () => {
    it("is true only below the root", () => {
      const root = path.resolve("/srv/node/contracts");
      expect(Process.isInside(root, path.join(root, "ns"))).to.equal(true);
      expect(Process.isInside(root, path.join(root, "ns", "c.js"))).to.equal(true);
      expect(Process.isInside(root, root)).to.equal(false);
      expect(Process.isInside(root, path.resolve(root, "..", "contracts-other", "c.js"))).to.equal(false);
      expect(Process.isInside(root, path.resolve(root, "..", "c.js"))).to.equal(false);
      expect(Process.isInside(root, path.join(root, "..ns"))).to.equal(true);
    });
  });

  describe("ExternalInitalise", () => {
    let captured: any;
    let originalDirect: any;
    const db: any = {
      exists: async () => false,
      get: async () => {
        throw new Error("not found");
      },
    };
    const host: any = {
      reference: "entry-node",
      resentAs: async () => undefined,
      mayBeStored: () => true,
      rememberResent: () => undefined,
    };

    beforeEach(() => {
      captured = undefined;
      originalDirect = Endpoints.DirectInternalInitalise;
      (Endpoints as any).DirectInternalInitalise = (_host: any, tx: any) => {
        captured = tx;
        return new Promise(() => undefined);
      };
    });
    afterEach(() => {
      (Endpoints as any).DirectInternalInitalise = originalDirect;
    });

    const submit = async (namespace: unknown, contract: unknown) => {
      let answer: any;
      Endpoints.ExternalInitalise(
        host,
        { $tx: { $namespace: namespace, $contract: contract, $i: { a: {} } }, $sigs: { a: "s" } } as any,
        "1.2.3.4",
        db
      ).then((r) => (answer = r));
      for (let i = 0; i < 50 && !captured && !answer; i++) {
        await new Promise((r) => setImmediate(r));
      }
      return answer;
    };

    for (const [name, value] of bad.filter(([, v]) => v !== null && v !== "")) {
      it(`answers $namespace as ${name} without passing it on`, async () => {
        const answer = await submit(value, "c");
        expect(answer?.content?.$summary?.errors).to.deep.equal(["Invalid $namespace"]);
        expect(captured).to.equal(undefined);
      });
      it(`answers $contract as ${name} without passing it on`, async () => {
        const answer = await submit("owner", value);
        expect(answer?.content?.$summary?.errors).to.deep.equal(["Invalid $contract"]);
        expect(captured).to.equal(undefined);
      });
    }

    it("passes a normal name on", async () => {
      expect(await submit("owner", "abc123@=1.0.0")).to.equal(undefined);
      expect(captured.$tx.$namespace).to.equal("owner");
    });
  });
});
