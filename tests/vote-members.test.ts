import { Process } from "../packages/protocol/src/protocol/process";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { Host } from "../packages/network/src/network/host";
import { ActiveOptions } from "@activeledger/activeoptions";
import { expect } from "chai";
import "mocha";
import { buildProcess, ProcessFixture, voteNodes } from "./helpers/process-fixture";

// Only the entries of nodes in the neighbourhood are merged into $nodes and
// counted towards consensus.
describe("Votes count only from nodes in the neighbourhood", () => {
  describe("Process (Activeprotocol)", () => {
    let savedLength: number;
    let savedMembers: Set<string> | undefined;
    let savedConsensus: unknown;
    let savedUpdate: typeof StreamUpdater.prototype.updateStreams;
    let fixture: ProcessFixture;

    const make = (spec: string, total = spec.length) => {
      fixture = buildProcess({ entry: { $nodes: voteNodes(spec) } });
      fixture.proc.reference = "n0";
      fixture.proc.nodeResponse = fixture.entry.$nodes.n0;
      (Process as any).networkNodeLength = total;
      return fixture;
    };
    const canCommit = (f: ProcessFixture) => (f.proc as any).canCommit() as boolean;

    beforeEach(() => {
      savedLength = (Process as any).networkNodeLength;
      savedMembers = (Process as any).members;
      savedConsensus = ActiveOptions.get("consensus", null);
      savedUpdate = StreamUpdater.prototype.updateStreams;
      StreamUpdater.prototype.updateStreams = () => Promise.resolve();
      ActiveOptions.set("consensus", { reached: 60 });
      Process.setMembers(["n0", "n1", "n2", "n3", "n4"]);
    });
    afterEach(() => {
      StreamUpdater.prototype.updateStreams = savedUpdate;
      if (fixture) clearTimeout(fixture.proc.broadcastTimeout);
      (Process as any).networkNodeLength = savedLength;
      (Process as any).members = savedMembers;
      ActiveOptions.set("consensus", savedConsensus ?? undefined);
    });

    it("does not count yes votes under references outside the neighbourhood", () => {
      const f = make("ynnnn");
      Object.assign(f.entry.$nodes, {
        x1: { vote: true, commit: false },
        x2: { vote: true, commit: false },
        x3: { vote: true, commit: false },
      });
      expect(canCommit(f)).to.equal(false);
    });

    it("still commits on an honest majority", () => {
      expect(canCommit(make("yyynn"))).to.equal(true);
    });

    it("leaves references outside the neighbourhood out of a broadcast merge", () => {
      const f = make("y");
      (f.proc as any).updatedFromBroadcast({ n1: { vote: true }, x9: { vote: true } });
      expect(f.entry.$nodes).to.have.property("n1");
      expect(f.entry.$nodes).to.not.have.property("x9");
    });

    it("does not treat references outside the neighbourhood as votes cast", () => {
      const f = make("y", 5);
      Object.assign(f.entry.$nodes, { x1: { vote: false }, x2: { vote: false }, x3: { vote: false }, x4: { vote: false } });
      expect((f.proc as any).hasOutstandingVotes()).to.equal(true);
    });
  });

  describe("after a reload removes a node", () => {
    it("Neighbourhood.isMember is false for it", () => {
      const { Neighbourhood } = require("../packages/network/src/network/neighbourhood");
      const hood: any = Object.create(Neighbourhood.prototype);
      hood.neighbours = { kept: { graceStop: false }, removed: { graceStop: true } };
      expect(hood.isMember("kept")).to.equal(true);
      expect(hood.isMember("removed")).to.equal(false);
      expect(hood.isMember("never")).to.equal(false);
    });
  });

  describe("Host.pending (Activenetwork)", () => {
    const makeHost = (): any => {
      const host = Object.create(Host.prototype);
      Object.assign(host, {
        reference: "me",
        processPending: {},
        neighbourhood: {
          exists: (ref: string) => ref === "me" || ref === "n1" || ref === "n2",
          isMember: (ref: string) => ref === "me" || ref === "n1" || ref === "n2",
          checkFirewall: () => true,
          get: () => ({}),
          keys: () => ["me", "n1", "n2"],
        },
      });
      return host;
    };

    it("drops a vote from a reference outside the neighbourhood on a non-broadcast entry", async () => {
      const host = makeHost();
      const entry: any = {
        $umid: "u1",
        $tx: { $i: {}, $o: {} },
        $nodes: { n1: { vote: true }, n2: { vote: true }, x9: { vote: true } },
      };
      // Stop once the entry has been checked
      host.processPending = new Proxy(
        {},
        {
          get: () => {
            throw new Error("stop");
          },
        }
      );
      await host.pending(entry, "10.0.0.1", true).catch(() => undefined);
      expect(Object.keys(entry.$nodes).sort()).to.deep.equal(["n1", "n2"]);
    });
  });
});
