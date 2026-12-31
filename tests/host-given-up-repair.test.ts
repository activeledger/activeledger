import { expect } from "chai";
import "mocha";
import { Host } from "../packages/network/src/network/host";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";
import { CatchupDeps } from "../packages/network/src/network/catchup";

/**
 * The repair a node starts after giving up a transaction it waited too long
 * for (IBL01): started only from that branch, once per transaction, bounded,
 * off when the catch-up is off, and cancelled when the host stops.
 */
describe("Host give-up repair (Activenetwork)", () => {
  const realRef = Home.reference;
  const realRight = Home.right;
  const S = (name: string) => name.padEnd(64, "-");
  const claimed: string[] = [];

  afterEach(() => {
    Home.reference = realRef;
    Home.right = realRight;
    Host.GIVEN_UP_MAX = 200;
    while (claimed.length) {
      const owner = claimed.pop()!;
      for (const key of Object.keys(Locker.getLocks())) Locker.release(key, owner);
    }
  });

  /** Deps that record which umids were looked for, and never answer (the network has not decided) */
  const recordingDeps = (adopted: string[]): CatchupDeps => ({
    neighbours: () => [],
    umidsSince: async () => null,
    held: async () => new Set<string>(),
    absent: async () => false,
    adopt: async (umid) => {
      adopted.push(umid);
      return null;
    },
    networkStreams: async () => [],
    consensusNeeded: () => 2,
    local: async () => undefined,
    rewrite: async () => true,
    lock: () => true,
    unlock: () => undefined,
    repairHistory: async () => undefined,
    sleep: async () => undefined,
  });

  const makeHost = (deps?: CatchupDeps): any => {
    const host = Object.create(Host.prototype);
    Object.assign(host, {
      reference: "me",
      processPending: {},
      busyLocksQueue: { internal: [], external: [] },
      neighbourhood: { get: () => ({}), keys: () => [] },
      broadcast: () => undefined,
      givenUp: new Set<string>(),
      givenUpTimers: new Set(),
      catchupDeps: deps,
    });
    return host;
  };

  const entry = (umid: string, over: any = {}): any => ({
    $umid: umid,
    $tx: { $namespace: "ns", $contract: "c", $i: { [S(`in-${umid}`)]: {} }, $o: {} },
    $revs: {},
    $broadcast: true,
    $origin: "o",
    ...over,
  });

  const pending = (host: any, e: any) => {
    host.processPending[e.$umid] = { entry: e, resolve: () => undefined, reject: () => undefined, pid: 0, finished: false, responded: false };
  };

  const tick = () => new Promise((r) => setImmediate(r));

  it("starts from the IBL01 answer to a transaction another node sent", async () => {
    const adopted: string[] = [];
    const host = makeHost(recordingDeps(adopted));
    Home.right = { reference: "right" } as any;
    const e = entry("g-ibl");
    Locker.hold([S("in-g-ibl")], "owner");
    claimed.push("owner");
    pending(host, e);
    expect(host.hold(e, 3, Date.now() - 60_000)).to.equal(true);
    expect(e.$nodes.me.error).to.equal("IBL01");
    expect(host.givenUp.has("g-ibl")).to.equal(true);
    host.stopGivenUpRepairs();
  });

  it("does not start for a transaction it ran (a lock it got)", () => {
    const host = makeHost(recordingDeps([]));
    host.getRobin = () => ({ pid: 1, send: () => undefined });
    const e = entry("g-ran");
    pending(host, e);
    expect(host.hold(e)).to.equal(true);
    claimed.push("g-ran");
    expect(host.givenUp.size).to.equal(0);
  });

  it("does not start for a client's own transaction refused as busy", () => {
    const host = makeHost(recordingDeps([]));
    const e = entry("g-ext", { $revs: undefined });
    Locker.hold([S("in-g-ext")], "owner");
    claimed.push("owner");
    pending(host, e);
    host.hold(e, 3, Date.now() - 60_000);
    expect(host.givenUp.size).to.equal(0);
  });

  it("checks each transaction once at a time", () => {
    const host = makeHost(recordingDeps([]));
    host.repairAfterGivingUp(entry("g-dup"));
    host.repairAfterGivingUp(entry("g-dup"));
    expect(host.givenUp.size).to.equal(1);
    expect(host.givenUpTimers.size).to.equal(1);
    host.stopGivenUpRepairs();
  });

  it("checks no more than GIVEN_UP_MAX at once", () => {
    Host.GIVEN_UP_MAX = 3;
    const host = makeHost(recordingDeps([]));
    for (let i = 0; i < 10; i++) host.repairAfterGivingUp(entry(`g-cap-${i}`));
    expect(host.givenUp.size).to.equal(3);
    host.stopGivenUpRepairs();
  });

  it("is off when the catch-up is off (no catch-up dependencies)", () => {
    const host = makeHost(undefined);
    host.repairAfterGivingUp(entry("g-off"));
    expect(host.givenUp.size).to.equal(0);
  });

  it("does not hold the process open, and stops with the host", async () => {
    const adopted: string[] = [];
    const host = makeHost(recordingDeps(adopted));
    host.repairAfterGivingUp(entry("g-stop"));
    const [timer] = [...host.givenUpTimers] as any[];
    expect(timer.hasRef()).to.equal(false);
    host.stopGivenUpRepairs();
    await tick();
    await tick();
    expect(host.givenUpTimers.size).to.equal(0);
    expect(host.givenUp.size).to.equal(0);
    expect(adopted).to.deep.equal([]);
  });
});
