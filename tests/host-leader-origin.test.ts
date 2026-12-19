import { Host } from "../packages/network/src/network/host";
import { expect } from "chai";
import "mocha";

// This node marks a transaction it may lead ($leaderOk) only on its own
// client path. An entry from another node that names this node as its
// origin does not keep the mark.
describe("Host.pending - leader mark and origin (Activenetwork)", () => {
  const makeHost = (): any => {
    const host = Object.create(Host.prototype);
    Object.assign(host, {
      reference: "me",
      tMap: ["me", "n1", "n2"],
      neighbourhood: {
        exists: () => true,
        isMember: () => true,
        checkFirewall: () => true,
        get: () => ({}),
        keys: () => ["me", "n1", "n2"],
      },
      // Stop once the entry has been checked
      processPending: new Proxy(
        {},
        {
          get: () => {
            throw new Error("stop");
          },
        }
      ),
    });
    return host;
  };

  const entry = (): any => ({
    $umid: "u1",
    $origin: "me",
    $leaderOk: true,
    $broadcast: true,
    $tx: { $leader: true, $i: {}, $o: {} },
    $nodes: {},
  });

  it("drops the mark from an entry another node sent naming this node as the origin", async () => {
    const e = entry();
    await makeHost().pending(e, "10.0.0.1", true, false, false, "n1").catch(() => undefined);
    expect(e).to.not.have.property("$leaderOk");
  });

  it("keeps the mark on this node's own client path", async () => {
    const e = entry();
    await makeHost().pending(e, "10.0.0.1", false).catch(() => undefined);
    expect(e.$leaderOk).to.equal(true);
  });
});
