import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Process } from "../packages/protocol/src/protocol/process";
import { REFUSAL_REASONS, refusalReason } from "../packages/protocol/src/protocol/refusal";
import { TxCounters } from "../packages/network/src/network/txcounters";

describe("Why this node refused a transaction (Activeprotocol)", () => {
  it("has one reason for each of the engine's codes", () => {
    const cases: Array<[number | undefined, any, string]> = [
      [950, "Stream(s) not found", "state"],
      [1200, "Output Stream Position Incorrect", "state"],
      ...[1220, 1225, 1230, 1235, 1250, 1255, 1260].map((code): [number, any, string] => [code, "x", "signature"]),
      ...[1000, 1210, 1236, 1237, 1238, 1239, 1240, 1241, 1242, 1243, 1301, 1302, 1310, 1401, 1530, 1700, 1710].map((code): [number, any, string] => [code, new Error("x"), "contract"]),
      [1310, 'Verify Failure - "VM Error : Verify phase timeout" - Error 12', "timeout"],
      [1501, new Error("Bad Knock Transaction"), "network"],
      [1502, new Error("x"), "network"],
      [1510, "Failed Network Voting Timeout - Voters Timed Out - Error 12", "network"],
      [1510, new Error("Failed to save streams"), "other"],
      [1505, "x", "other"],
      [undefined, undefined, "other"],
      [9999, null, "other"],
    ];
    for (const [code, error, reason] of cases) expect(refusalReason(code, error), `${code} ${error}`).to.equal(reason);
  });

  /** A transaction on this node, whose own steps are real and whose answer and network are not */
  const make = (broadcast = true, over: any = {}) => {
    const entry: any = { $umid: "u", $origin: "self", $broadcast: broadcast, $nodes: { self: {} }, $tx: { $namespace: "n", $contract: "c", $i: {}, $o: {} }, $sigs: {}, $revs: {}, ...over };
    const right: any = { reference: "self", knock: () => new Promise(() => undefined) };
    const p: any = new Process(entry, "localhost:5260", "self", right, {} as any, {} as any, {} as any);
    const told: string[] = [];
    p.emit = (event: string) => told.push(event);
    p.shared.storeError = async function (code: number, reason: any, priority = 0) {
      this.errorOut = { code, reason: reason?.message ?? reason, priority };
      return { id: "1" };
    };
    p.nodeResponse = entry.$nodes.self;
    return { p, entry, told };
  };
  const vm = (over: any) => ({
    initialise: async () => undefined, verify: async () => true, vote: async () => true, commit: async () => true,
    getReturnContractData: () => undefined, getInternodeCommsFromVM: () => undefined, clearingInternodeCommsFromVM: () => false, wroteContractData: () => false,
    ...over,
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const members = (n: number) => Process.setMembers(["self", "b", "c", "d"].slice(0, n));

  let consensus: any;
  beforeEach(() => {
    consensus = ActiveOptions.get<any>("consensus", undefined);
    ActiveOptions.set("consensus", { reached: 60 });
  });
  afterEach(() => {
    ActiveOptions.set("consensus", consensus);
    (Process as any).members = undefined;
  });

  it("keeps the first cause when the vote of the network ends the transaction", async () => {
    for (const [error, reason] of [
      [{ code: 1200, reason: "Input Stream Position Incorrect" }, "state"],
      [{ code: 1220, reason: "Input Signature Incorrect" }, "signature"],
      ['Vote Failure - "not today"', "contract"],
      ['Vote Failure - "VM Error : Vote phase timeout"', "timeout"],
      [{ code: undefined, reason: "x is not a function" }, "other"],
    ] as any) {
      const { p, entry } = make();
      p.commit = () => undefined;
      p.postVote({}, error);
      // What ends it in broadcast mode
      p.giveFailure({ status: 1505, error: "Failed - Error 1" });
      expect(p.refusalReason, String(error.reason ?? error)).to.equal(reason);
      expect(JSON.stringify(entry)).to.not.include("refusalReason");
    }
  });

  it("is the network's when this node's own checks passed", async () => {
    members(4);
    const { p } = make();
    p.commit = () => undefined;
    p.postVote({});
    expect(p.refusalReason).to.equal(undefined);
    await p.shared.raiseLedgerError(1510, new Error("Failed Network Voting Round - No Quorum"), false, 0, true);
    expect(p.refusalReason).to.equal("network");
  });

  for (const [phase, code] of [["verify", 1310], ["vote", 1000]] as const) {
    it(`tells a ${phase} that says no from one that runs out of time`, async () => {
      for (const [thrown, reason] of [["no", "contract"], [`VM Error : ${phase[0].toUpperCase()}${phase.slice(1)} phase timeout`, "timeout"]]) {
        members(1);
        const { p } = make(false);
        await p.handleVM(vm({ [phase]: () => Promise.reject(thrown) }), { umid: "u" }, "c");
        await settle();
        expect(p.refusalReason, thrown).to.equal(reason);
        expect(p.shared.errorOut.code).to.equal(code);
      }
    });
  }

  it("tells a commit that fails from one that runs out of time, though the client is told the same", async () => {
    for (const [thrown, reason] of [[new Error("no"), "contract"], ["VM Error : Commit phase timeout", "timeout"]] as any) {
      members(1);
      const { p } = make();
      await p.handleVM(vm({ commit: () => Promise.reject(thrown) }), { umid: "u" }, "c");
      await settle();
      expect(p.shared.errorOut.reason).to.equal("Failed Commit Transaction");
      expect(p.refusalReason).to.equal(reason);
    }
  });

  it("is the network's when the next node does not take it, whatever that node answers", async () => {
    const debug = ActiveOptions.get<boolean>("debug", false);
    ActiveOptions.set("debug", true);
    try {
      members(4);
      const { p } = make(false);
      p.right = { reference: "b" };
      p.initRightKnock = () => Promise.reject({ status: 1200, error: "Input Stream Position Incorrect" });
      p.postVote({});
      await settle();
      expect([p.shared.errorOut.code, p.refusalReason]).to.deep.equal([1200, "network"]);
    } finally {
      ActiveOptions.set("debug", debug);
    }
  });

  it("has one for a read that fails, and none for a transaction that did not", async () => {
    const read = make(true, { $tx: { $namespace: "n", $contract: "c" } });
    await read.p.handleVM(vm({ read: () => Promise.reject("no") }), { umid: "u" }, "c");
    expect([read.p.refusalReason, read.told]).to.deep.equal(["contract", ["commited"]]);
    const ok = make(true, { $tx: { $namespace: "n", $contract: "c" } });
    await ok.p.handleVM(vm({ read: async () => 1 }), { umid: "u" }, "c");
    expect(ok.p.refusalReason).to.equal(undefined);
  });

  it("has one for a contract that is not there", async () => {
    const { p, entry, told } = make(true, { $tx: { $namespace: "not-there", $contract: "nor-this", $i: {}, $o: {} } });
    await p.start();
    expect(entry.$nodes.self.error).to.include("Init Contract Error");
    expect([p.refusalReason, told]).to.deep.equal(["contract", ["commited"]]);
  });

  describe("counted", () => {
    const t0 = 29_900_000 * 60_000;

    it("adds the reasons up by the minute beside the counts there were, which stay as they are", () => {
      const c = new TxCounters();
      c.note("committed", t0);
      for (const r of ["state", "state", "contract", "nonsense", undefined]) {
        c.note("refused", t0);
        c.noteReason(r, t0);
      }
      c.noteReason("network", t0 + 60_000);
      c.noteBehind(t0 + 60_000);
      const s = c.summary(t0 + 60_000);
      expect(s.lastHour).to.deep.equal({ committed: 1, failed: 0, refused: 5, missed: 0 });
      expect(s.perMinute).to.deep.equal([{ at: t0, committed: 1, failed: 0, refused: 5, missed: 0 }]);
      const none = { contract: 0, signature: 0, timeout: 0, state: 0, network: 0, other: 0, behind: 0 };
      expect(s.reasons.perMinute).to.deep.equal([{ at: t0, ...none, state: 2, contract: 1, other: 2 }, { at: t0 + 60_000, ...none, network: 1, behind: 1 }]);
      expect(Object.keys(s.reasons.lastHour)).to.deep.equal([...REFUSAL_REASONS, "behind"]);
      expect(c.summary(t0 + 120 * 60_000).reasons).to.deep.equal({ perMinute: [], lastHour: none, sinceStart: { ...none, state: 2, contract: 1, other: 2, network: 1, behind: 1 } });
    });

    it("holds 60 minutes and no more, however long the node runs", () => {
      const c: any = new TxCounters();
      for (let m = 0; m < 500; m++) c.noteReason("state", t0 + m * 60_000);
      expect(c.reasons.slots).to.have.length(60);
      expect(c.summary(t0 + 499 * 60_000).reasons.lastHour.state).to.equal(60);
    });
  });
});
