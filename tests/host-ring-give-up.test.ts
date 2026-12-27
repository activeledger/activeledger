import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveRequest } from "@activeledger/activeutilities";
import { Home } from "../packages/network/src/network/home";
import { Host } from "../packages/network/src/network/host";
import { Locker } from "../packages/network/src/network/locker";
import { Maintain } from "../packages/network/src/network/maintain";
import { Neighbour } from "../packages/network/src/network/neighbour";

/** In the ring a node that gave up on a lock answers with the votes of the nodes after it too */
describe("A node that gave up on a lock in the ring (Activenetwork)", () => {
  const saved: any = {};
  const stream = "ring-give-up".padEnd(64, "-");
  const key = new ActiveCrypto.KeyPair("rsa");
  const keys = key.generate();
  const LATER = { next: { vote: true, commit: true }, last: { vote: true, commit: false } };
  const GAVE_UP = { vote: false, commit: false, error: "IBL01" };
  let server: http.Server;
  let asked: any[];
  let frames: number;
  let answer: (entry: any, res: http.ServerResponse) => void;

  /** The next node's own address, as this node's right neighbour */
  const neighbour = (p2pStream: boolean): any => {
    ActiveOptions.set("p2pStream", false); // no real socket
    const right: any = new Neighbour("127.0.0.1", (server.address() as AddressInfo).port, true, new ActiveCrypto.KeyPair("rsa", keys.pub.pkcs8pem));
    ActiveOptions.set("p2pStream", p2pStream);
    right.p2pClient = { ready: true, send: () => ++frames };
    right.graceStop = true; // no recovery checks after a lost answer
    return right;
  };

  /** A node that has waited for the stream too long; gives what it answers */
  const giveUp = (reference: string, entry: any): Promise<any> => {
    const host: any = Object.create(Host.prototype);
    return new Promise<any>((resolve, reject) => {
      Object.assign(host, {
        reference,
        processPending: { u: { entry, resolve, reject, pid: 0 } },
        busyLocksQueue: { internal: [], external: [] },
        neighbourhood: { get: () => ({}), keys: () => [], isMember: (ref: string) => ["me", "second", "next", "last", "before"].includes(ref) },
      });
      Locker.hold([stream], "owner");
      expect(host.hold(entry, 3, Date.now() - 60_000)).to.equal(true);
    });
  };
  const entry = (): any => ({ $umid: "u", $tx: { $namespace: "ns", $contract: "c", $i: { [stream]: {} }, $o: {} }, $revs: {}, $origin: "origin" });

  before(async () => {
    Object.assign(saved, { reference: Home.reference, identity: Home.identity, right: Home.right, pairNow: Maintain.pairNow });
    for (const name of ["p2pStream", "security"]) saved[`$${name}`] = ActiveOptions.get(name, undefined);
    Home.reference = "me";
    Home.identity = key;
    Maintain.pairNow = () => undefined;
    ActiveOptions.set("security", {});
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => {
        asked.push(req.url);
        // The next node takes a while, as it waits for its own lock and for the node after it
        // (a neighbour's request is sent as a serialised Buffer)
        const sent = JSON.parse(Buffer.from(JSON.parse(Buffer.concat(chunks).toString()).data).toString());
        setTimeout(() => answer(sent.$packet, res), 60);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });

  after(() => {
    Home.reference = saved.reference;
    Home.identity = saved.identity;
    Home.right = saved.right;
    Maintain.pairNow = saved.pairNow;
    for (const name of ["p2pStream", "security"]) ActiveOptions.set(name, saved[`$${name}`]);
    server.close();
  });

  beforeEach(() => {
    asked = [];
    frames = 0;
    answer = (sent, res) => res.end(JSON.stringify({ ...sent, $nodes: { ...sent.$nodes, ...LATER } }));
  });
  afterEach(() => Locker.release(stream, "owner"));

  for (const p2pStream of [true, false]) {
    it(`with p2pStream ${p2pStream ? "on" : "off"}`, async () => {
      Home.right = neighbour(p2pStream);
      const { data } = await giveUp("me", entry());
      expect(data.$nodes).to.deep.equal({ me: GAVE_UP, ...LATER });
      expect(asked).to.deep.equal(["/a/init"]);
      expect(frames).to.equal(0);
    });
  }

  it("asks again when the answer is lost", async () => {
    Home.right = neighbour(true);
    const usual = answer;
    answer = (sent, res) => (asked.length === 1 ? res.destroy() : usual(sent, res));
    const { data } = await giveUp("me", entry());
    expect(data.$nodes).to.deep.equal({ me: GAVE_UP, ...LATER });
    expect(asked).to.have.length(2);
  });

  it("asks the node that is next by then", async () => {
    const passed: string[] = [];
    Home.right = { reference: "gone", knock: async () => {
      passed.push("gone");
      Home.right = neighbour(true);
      throw new Error("Request Failed");
    } } as any;
    const { data } = await giveUp("me", entry());
    expect(data.$nodes).to.deep.equal({ me: GAVE_UP, ...LATER });
    expect(passed).to.deep.equal(["gone"]);
    expect(asked).to.have.length(1);
  });

  it("does not ask the entry node when that is next by then", async () => {
    Home.right = { reference: "gone", knock: async () => {
      Home.right = { reference: "origin", knock: () => expect.fail("asked the entry node") } as any;
      throw new Error("Request Failed");
    } } as any;
    const { data } = await giveUp("me", entry());
    expect(data.$nodes).to.deep.equal({ me: GAVE_UP });
  });

  for (const body of [{ error: "not now" }, { $nodes: "none", $umid: "other" }, "not now"]) {
    it(`answers with its own vote when the next node answers ${JSON.stringify(body)}`, async () => {
      Home.right = neighbour(true);
      answer = (_, res) => res.end(JSON.stringify(body));
      const { data } = await giveUp("me", entry());
      expect(data).to.deep.include({ $umid: "u", $nodes: { me: GAVE_UP } });
      expect(data).to.not.have.property("error");
      expect(asked).to.have.length(1);
    });
  }

  it("takes only new votes of nodes in the neighbourhood and $territoriality from the answer", async () => {
    Home.right = neighbour(true);
    const before = { vote: true, commit: false };
    const other = { vote: true, commit: true };
    answer = (_, res) =>
      res.end(JSON.stringify({ $umid: "other", $tx: {}, $sigs: { a: "b" }, extra: 1, $territoriality: "next", $nodes: { me: other, before: other, unknown: other, ...LATER } }));
    const sent = { ...entry(), $territoriality: "last", $nodes: { before } };
    const { data } = await giveUp("me", sent);
    expect(data).to.deep.equal({ ...sent, $territoriality: "next", $nodes: { before, me: GAVE_UP, ...LATER } });
    // What this node holds stays its own
    expect(sent.$nodes).to.deep.equal({ before, me: GAVE_UP });
  });

  it("has every vote when two nodes in a row give up", async () => {
    Home.right = neighbour(true);
    const last = answer;
    answer = async (sent, res) => {
      if (asked.length > 1) return last(sent, res);
      // The second node, whose own next node is asked in turn
      Home.right = neighbour(true);
      res.end(JSON.stringify((await giveUp("second", sent)).data));
    };
    const { data } = await giveUp("me", entry());
    expect(data.$nodes).to.deep.equal({ me: GAVE_UP, second: GAVE_UP, ...LATER });
    expect(asked).to.have.length(2);
  });

  describe("a ring request that is not answered in time", () => {
    const realSend = ActiveRequest.send;
    const realNow = Date.now;
    afterEach(() => {
      ActiveRequest.send = realSend;
      Date.now = realNow;
    });

    for (const [name, seconds, up, state] of [
      ["keeps a neighbour that still answers for itself", 60, true, true],
      ["marks one that does not", 60, false, false],
      ["marks one that could not be reached", 10, true, false],
    ] as const) {
      it(name, async () => {
        const right = neighbour(true);
        let away = 0;
        right.markUnavailable = () => ++away;
        let clock = realNow();
        Date.now = () => clock;
        ActiveRequest.send = (async (url: string) => {
          if (url.endsWith("/a/status")) return { data: up ? { status: 1 } : null };
          clock += seconds * 1000;
          return { data: null };
        }) as any;
        const error = await right.knock("init-legacy", { $umid: "u" }).catch((e: Error) => e);
        await new Promise((r) => setImmediate(r));
        expect(error.message).to.equal("Request Failed");
        expect(away === 0).to.equal(state);
      });
    }
  });
});
