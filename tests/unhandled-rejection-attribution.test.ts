import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { ActiveOptions } from "@activeledger/activeoptions";
import { runAsTransaction, transactionOfRejection } from "../packages/protocol/src/protocol/rejections";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";

// An unhandled rejection is put down to the transaction whose contract code
// made it, read in the unhandledRejection listener (see rejections.ts)
describe("Unhandled rejection attribution (Activeprotocol)", () => {
  type Seen = { umid: string | undefined; message: string };
  let seen: Seen[];
  let saved: NodeJS.UnhandledRejectionListener[];
  const listener = (reason: any) => {
    seen.push({ umid: transactionOfRejection(), message: String(reason?.message ?? reason) });
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Until n rejections have been seen (or a second has gone)
  const rejections = async (n: number) => {
    for (let i = 0; i < 100 && seen.length < n; i++) await sleep(10);
    await sleep(20);
    return seen;
  };

  beforeEach(() => {
    seen = [];
    // Mocha's own listener fails the run on an unhandled rejection: these are on purpose
    saved = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", listener);
  });

  afterEach(() => {
    process.removeAllListeners("unhandledRejection");
    for (const l of saved) process.on("unhandledRejection", l);
  });

  describe("runAsTransaction", () => {
    it("blames a throw inside an async Promise executor on its transaction", async () => {
      runAsTransaction("a", () => new Promise(async () => { throw new Error("thrown in executor"); }));
      runAsTransaction("b", () => Promise.resolve(true));
      expect(await rejections(1)).to.deep.equal([{ umid: "a", message: "thrown in executor" }]);
    });

    it("follows nested awaits and a throw after an await", async () => {
      const inner = async () => {
        await sleep(5);
        await Promise.resolve();
        return 1;
      };
      runAsTransaction("nested", () =>
        new Promise(async (resolve) => {
          await inner();
          await inner();
          throw new Error("after awaits");
          resolve(true);
        })
      );
      expect(await rejections(1)).to.deep.equal([{ umid: "nested", message: "after awaits" }]);
    });

    it("follows timers the contract set", async () => {
      runAsTransaction("timer", () => {
        setTimeout(() => {
          new Promise(async () => {
            await null;
            throw new Error("from a timer");
          });
        }, 5);
      });
      expect(await rejections(1)).to.deep.equal([{ umid: "timer", message: "from a timer" }]);
    });

    it("blames a contract that awaited host work which failed, and did not catch it", async () => {
      let fail!: (e: Error) => void;
      const host = new Promise((_, reject) => (fail = reject));
      host.catch(() => undefined);
      runAsTransaction("awaits-host", () => new Promise(async () => { await host; }));
      setTimeout(() => fail(new Error("host work failed")), 5);
      expect(await rejections(1)).to.deep.equal([{ umid: "awaits-host", message: "host work failed" }]);
    });

    it("works for an async function from another realm", async () => {
      const realm = vm.createContext({ setTimeout });
      const contractCode = vm.runInContext(
        `(function () { return new Promise(async (resolve, reject) => { await new Promise((r) => setTimeout(r, 5)); throw new Error("realm throw"); }); })`,
        realm
      );
      runAsTransaction("realm", () => contractCode());
      expect(await rejections(1)).to.deep.equal([{ umid: "realm", message: "realm throw" }]);
    });

    it("tells concurrent transactions apart", async () => {
      for (const umid of ["t1", "t2", "t3", "t4"]) {
        runAsTransaction(umid, () =>
          new Promise(async (resolve) => {
            await sleep(umid === "t3" ? 15 : 5);
            if (umid === "t3") throw new Error("only t3");
            resolve(true);
          })
        );
      }
      expect(await rejections(1)).to.deep.equal([{ umid: "t3", message: "only t3" }]);
    });

    it("blames nothing for a rejection outside any contract call", async () => {
      runAsTransaction("busy", () => sleep(30));
      Promise.reject(new Error("node's own"));
      expect(await rejections(1)).to.deep.equal([{ umid: undefined, message: "node's own" }]);
    });

    it("keeps the innermost transaction when calls nest, and the outer one after", () => {
      runAsTransaction("outer", () => {
        expect(transactionOfRejection()).to.equal("outer");
        runAsTransaction("inner", () => expect(transactionOfRejection()).to.equal("inner"));
        expect(transactionOfRejection()).to.equal("outer");
      });
      expect(transactionOfRejection()).to.equal(undefined);
    });
  });

  describe("through the VirtualMachine with Standard contracts", () => {
    const NS = "unhandledattribution";
    const dir = path.join(process.cwd(), "contracts", NS);
    const createdContractsDir = !fs.existsSync(path.join(process.cwd(), "contracts"));
    const location = path.join(dir, "asyncthrow.js");
    let savedTimeout: any;

    before(() => {
      fs.mkdirSync(dir, { recursive: true });
      // As a contract author writes it: the bad input throws inside an async executor (an unhandled
      // rejection, the phase never settles); the other bad input rejects as it should
      fs.writeFileSync(
        location,
        `const { Standard } = require("@activeledger/activecontracts");
        class C extends Standard {
          verify() { return Promise.resolve(true); }
          vote() {
            return new Promise(async (resolve, reject) => {
              await new Promise((r) => setTimeout(r, 5));
              const kind = this.transactions.$entry;
              if (kind === "throw") throw new Error("thrown in vote executor");
              if (kind === "reject") return reject("rejected properly");
              // A listener on the shared emitter that rejects when it runs; "ping" makes another contract run it
              if (kind === "listen") this.eventEmitter.on("rej-test-ping", () => Promise.reject(new Error("listener of " + this.umid)));
              if (kind === "ping") this.eventEmitter.emit("rej-test-ping");
              resolve(true);
            });
          }
          commit() {
            return new Promise(async (resolve) => {
              await Promise.resolve();
              if (this.transactions.$entry === "throw-commit") throw new Error("thrown in commit executor");
              resolve(true);
            });
          }
        }
        exports.default = C;`
      );
      savedTimeout = (ActiveOptions as any).config?.contractCheckTimeout;
      ActiveOptions.set("contractCheckTimeout", 300);
    });

    after(() => {
      if (savedTimeout === undefined) delete (ActiveOptions as any).config.contractCheckTimeout;
      else ActiveOptions.set("contractCheckTimeout", savedTimeout);
      fs.rmSync(createdContractsDir ? path.join(process.cwd(), "contracts") : dir, { recursive: true, force: true });
    });

    const start = async (machine: VirtualMachine, umid: string, entry: string) => {
      await machine.initialise(
        {
          contractLocation: location,
          umid,
          date: new Date(),
          remoteAddress: "10.0.0.1",
          transaction: { $namespace: NS, $contract: "asyncthrow", $entry: entry, $i: {}, $o: {} } as any,
          signatures: {} as any,
          inputs: [],
          outputs: [],
          readonly: {} as any,
          key: 1,
        } as any,
        "asyncthrow"
      );
    };
    const outcome = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e) => ({ error: String(e?.message ?? e) }));

    it("puts a throw in a vote executor down to that transaction only, which then fails by its phase timeout", async () => {
      const machine = new VirtualMachine("localhost:5259", {} as any, {} as any);
      const umids = ["v0", "v1", "v2", "v3", "v4", "v5"];
      const entry = (umid: string) => (umid === "v2" ? "throw" : umid === "v4" ? "reject" : "");
      await Promise.all(umids.map((umid) => start(machine, umid, entry(umid))));
      const votes = await Promise.all(umids.map((umid) => outcome(machine.vote({}, umid) as Promise<unknown>)));
      expect(seen).to.deep.equal([{ umid: "v2", message: "thrown in vote executor" }]);
      expect(votes).to.deep.equal([
        { ok: true },
        { ok: true },
        { error: "VM Error : Vote phase timeout" },
        { ok: true },
        // A contract that rejects properly fails as it always did, with no unhandled rejection
        { error: "rejected properly" },
        { ok: true },
      ]);
      umids.forEach((umid) => machine.destroy(umid));
    });

    it("runs a contract's listener as its own transaction whoever emits, and drops it when destroyed", async () => {
      const machine = new VirtualMachine("localhost:5259", {} as any, {} as any);
      const emitter: any = (machine as any).emitter;
      const before = emitter.listenerCount("rej-test-ping");
      await start(machine, "la", "listen");
      await start(machine, "lb", "ping");
      expect(await outcome(machine.vote({}, "la") as Promise<unknown>)).to.deep.equal({ ok: true });
      expect(emitter.listenerCount("rej-test-ping")).to.equal(before + 1);
      // lb's contract emits; the rejection is la's listener's, so it is la's
      expect(await outcome(machine.vote({}, "lb") as Promise<unknown>)).to.deep.equal({ ok: true });
      expect(await rejections(1)).to.deep.equal([{ umid: "la", message: "listener of la" }]);
      machine.destroy("la");
      expect(emitter.listenerCount("rej-test-ping")).to.equal(before);
      machine.destroy("lb");
    });

    it("puts a throw in a commit executor down to that transaction only", async () => {
      const machine = new VirtualMachine("localhost:5259", {} as any, {} as any);
      await start(machine, "c0", "");
      await start(machine, "c1", "throw-commit");
      await start(machine, "c2", "");
      const commits = [
        outcome(machine.commit({}, false, "c0") as Promise<unknown>),
        outcome(machine.commit({}, false, "c1") as Promise<unknown>),
        outcome(machine.commit({}, false, "c2") as Promise<unknown>),
      ];
      expect(await rejections(1)).to.deep.equal([{ umid: "c1", message: "thrown in commit executor" }]);
      const [first, , third] = await Promise.all(commits);
      expect(first).to.not.have.property("error");
      expect(third).to.not.have.property("error");
      ["c0", "c1", "c2"].forEach((umid) => machine.destroy(umid));
    });
  });
});
