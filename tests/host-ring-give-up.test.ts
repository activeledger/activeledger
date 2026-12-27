import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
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
  let server: http.Server;
  let asked: string[];
  let frames: number;

  before(async () => {
    Object.assign(saved, { reference: Home.reference, identity: Home.identity, right: Home.right, pairNow: Maintain.pairNow });
    for (const name of ["p2pStream", "security"]) saved[`$${name}`] = ActiveOptions.get(name, undefined);
    Home.reference = "me";
    Home.identity = key;
    Maintain.pairNow = () => undefined;
    ActiveOptions.set("security", {});
    server = http.createServer((req, res) => {
      asked.push(String(req.url));
      req.resume().on("end", () =>
        // The next node takes a while, as it waits for its own lock and for the node after it
        setTimeout(() => res.end(JSON.stringify({ $umid: "u", $nodes: { me: { vote: false, commit: false, error: "IBL01" }, ...LATER } })), 60)
      );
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
  });
  afterEach(() => Locker.release(stream, "owner"));

  for (const p2pStream of [true, false]) {
    it(`with p2pStream ${p2pStream ? "on" : "off"}`, async () => {
      ActiveOptions.set("p2pStream", false); // no real socket
      const right = new Neighbour("127.0.0.1", (server.address() as AddressInfo).port, true, new ActiveCrypto.KeyPair("rsa", keys.pub.pkcs8pem));
      ActiveOptions.set("p2pStream", p2pStream);
      (right as any).p2pClient = { ready: true, send: () => ++frames };
      Home.right = right as any;

      const entry: any = { $umid: "u", $tx: { $namespace: "ns", $contract: "c", $i: { [stream]: {} }, $o: {} }, $revs: {}, $origin: "origin" };
      const host: any = Object.create(Host.prototype);
      const answer = await new Promise<any>((resolve, reject) => {
        Object.assign(host, {
          reference: "me",
          processPending: { u: { entry, resolve, reject, pid: 0 } },
          busyLocksQueue: { internal: [], external: [] },
          neighbourhood: { get: () => ({}), keys: () => [] },
        });
        Locker.hold([stream], "owner");
        expect(host.hold(entry, 3, Date.now() - 60_000)).to.equal(true);
      });
      expect(answer.data.$nodes).to.deep.equal({ me: { vote: false, commit: false, error: "IBL01" }, ...LATER });
      expect(asked).to.have.length(1);
      expect(frames).to.equal(0);
    });
  }
});
