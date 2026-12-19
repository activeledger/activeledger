import { ActiveOptions } from "@activeledger/activeoptions";
import { Host } from "../packages/network/src/network/host";
import { expect } from "chai";
import "mocha";

// With security.territorial: false a node does not take part in the ring:
// an entry from another node without $broadcast is refused.
describe("Host.pending - ring entries with security.territorial: false (Activenetwork)", () => {
  let reached: boolean;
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
            reached = true;
            throw new Error("stop");
          },
        }
      ),
    });
    return host;
  };

  const entry = (broadcast: boolean): any => ({
    $umid: "u1",
    $origin: "n1",
    $broadcast: broadcast,
    $tx: { $i: {}, $o: {} },
    $nodes: {},
  });

  beforeEach(() => (reached = false));
  afterEach(() => ActiveOptions.set("security", undefined));

  it("refuses an entry from another node that travels the ring", async () => {
    ActiveOptions.set("security", { territorial: false });
    const error = await makeHost().pending(entry(false), "10.0.0.1", true, false, false, "n1").catch((e: any) => e);
    expect(error).to.equal("Territorial mode is turned off on this node");
    expect(reached).to.equal(false);
  });

  it("still takes broadcast entries from other nodes", async () => {
    ActiveOptions.set("security", { territorial: false });
    await makeHost().pending(entry(true), "10.0.0.1", true, false, false, "n1").catch(() => undefined);
    expect(reached).to.equal(true);
  });

  it("still takes ring entries when territorial mode is on", async () => {
    ActiveOptions.set("security", { territorial: true });
    await makeHost().pending(entry(false), "10.0.0.1", true, false, false, "n1").catch(() => undefined);
    expect(reached).to.equal(true);
  });
});
