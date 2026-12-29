import { expect } from "chai";
import "mocha";
import * as net from "net";
import { AddressInfo } from "net";
import { ActiveOptions, ActiveRequest } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { Maintain } from "../packages/network/src/network/maintain";
import { Neighbour } from "../packages/network/src/network/neighbour";

const NOT_CONFIRMED =
  "Result not confirmed, check the streams before sending this transaction again";

/** Waiting for the node a client's transaction is passed to (territorial and leader mode) */
describe("The wait for a forwarded transaction (Activenetwork)", () => {
  const S1 = "a".repeat(64);
  const real = {
    send: ActiveRequest.send,
    now: Date.now,
    pairNow: Maintain.pairNow,
    reference: Home.reference,
    error: ActiveLogger.error,
    warn: ActiveLogger.warn,
  };
  let security: any;
  let limits: [string, number][];
  const made: any[] = [];

  beforeEach(() => {
    security = ActiveOptions.get("security", undefined);
    ActiveOptions.set("security", {});
    Home.reference = "me";
    Maintain.pairNow = () => undefined;
    (ActiveLogger as any).error = (ActiveLogger as any).warn = () => undefined;
    limits = [];
  });

  afterEach(() => {
    ActiveRequest.send = real.send;
    Date.now = real.now;
    Maintain.pairNow = real.pairNow;
    Home.reference = real.reference;
    ActiveLogger.error = real.error;
    ActiveLogger.warn = real.warn;
    ActiveOptions.set("security", security);
    // Stops the recovery checks a test started
    for (const n of made.splice(0)) n.graceStop = true;
  });

  const target = (port = 5260): any => {
    const n = new Neighbour("127.0.0.1", port);
    n.setState("home");
    made.push(n);
    return n;
  };

  /** Requests go unanswered for `seconds` (their limit when not given); a status request is answered when `up` */
  const unanswered = (up: boolean, seconds?: number) => {
    let clock = real.now();
    Date.now = () => clock;
    ActiveRequest.send = (async (url: string, ...rest: any[]) => {
      limits.push([url.replace(/^http:\/\/[^/]+/, ""), rest[4]]);
      if (url.endsWith("/a/status")) return { data: up ? { status: 1 } : null };
      clock += (seconds ?? rest[4]) * 1000;
      return { data: null };
    }) as any;
  };

  const modes: [string, any, any, number][] = [
    ["territorial", { $territoriality: "t" }, { terriMap: () => "other" }, 150],
    ["leader", { $tx: { $namespace: "default", $contract: "c", $i: { [S1]: {} }, $o: {}, $leader: true } }, { leaderOwner: () => "other" }, 60],
  ];

  /** What the client is answered when this node passes the transaction to `node` */
  const submit = (node: any, tx: any, over: any): Promise<any> => {
    const host: any = {
      reference: "me",
      neighbourhood: { get: () => node },
      release: () => undefined,
      ...over,
    };
    const body = {
      $tx: { $namespace: "default", $contract: "c", $i: { [S1]: {} }, $o: {} },
      $sigs: { [S1]: "sig" },
      ...tx,
    };
    return Endpoints.ExternalInitalise(host, body, "1.2.3.4", { exists: async () => false } as any).catch((e) => e);
  };

  const settle = () => new Promise((r) => setTimeout(r, 50));

  it("allows 150 seconds for a territorial forward and 60 for every other request", async () => {
    ActiveRequest.send = (async (url: string, ...rest: any[]) => {
      limits.push([url.replace(/^http:\/\/[^/]+/, ""), rest[4]]);
      return { data: { ok: 1 } };
    }) as any;
    const node = target();
    await node.knock("", { $tx: {}, $territoriality: "t" }, true, 0, false);
    await node.knock("", { $tx: { $leader: true }, $leaderFwd: true }, true, 0, false);
    await node.knock("init", { $umid: "u" });
    await node.knock("init-legacy", { $umid: "u" });
    await node.knock("stream", { $streams: [] });
    await node.knock("init", { $umid: "u" }, false, 0, true);
    await settle();
    await node.knock("umid/u");
    expect(limits).to.deep.equal([
      ["/", 150],
      ["/", 60],
      ["/a/init", 60],
      ["/a/init", 60],
      ["/a/stream", 60],
      ["/a/init", 60],
      ["/a/umid/u", 60],
    ]);
  });

  for (const [mode, tx, over, limit] of modes) {
    describe(`${mode} mode`, () => {
      it("keeps a node that answers its status, and tells the client the result is not confirmed", async () => {
        unanswered(true);
        const node = target();
        const reply = await submit(node, tx, over);
        await settle();
        expect(reply).to.deep.equal({ statusCode: 500, content: { error: NOT_CONFIRMED } });
        expect(limits).to.deep.equal([["/", limit], ["/a/status", 60]]);
        expect(node.state).to.equal("home");
      });

      it("marks a node that does not answer its status, and tells the client the result is not confirmed", async () => {
        unanswered(false);
        const node = target();
        const reply = await submit(node, tx, over);
        await settle();
        expect(reply).to.deep.equal({ statusCode: 500, content: { error: NOT_CONFIRMED } });
        expect(node.state).to.equal("unreachable");
      });

      it("marks a node that refuses the connection at once, without asking its status", async () => {
        const closed = net.createServer();
        await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
        const { port } = closed.address() as AddressInfo;
        await new Promise((r) => closed.close(r));
        ActiveRequest.send = ((url: string, ...rest: any[]) => {
          limits.push([url.replace(/^http:\/\/[^/]+/, ""), rest[4]]);
          return (real.send as any)(url, ...rest);
        }) as any;
        const node = target(port);
        const started = real.now();
        const reply = await submit(node, tx, over);
        expect(real.now() - started).to.be.below(1500);
        expect(reply).to.deep.equal({ statusCode: 500, content: { error: "Request Failed" } });
        expect(node.state).to.equal("unreachable");
        expect(limits.map(([url]) => url)).to.deep.equal(["/"]);
      });

      it("marks a node that accepts connections and never answers, and tells the client the result is not confirmed", async function () {
        this.timeout(15000);
        const sockets: net.Socket[] = [];
        const frozen = net.createServer((s) => {
          sockets.push(s);
          s.on("error", () => undefined);
          s.resume();
        });
        await new Promise<void>((r) => frozen.listen(0, "127.0.0.1", r));
        try {
          // Real requests, a second of the limit taking a millisecond
          let skipped = 0;
          Date.now = () => real.now() + skipped;
          ActiveRequest.send = (async (url: string, ...rest: any[]) => {
            const seconds = rest[4];
            limits.push([url.replace(/^http:\/\/[^/]+/, ""), seconds]);
            rest[4] = seconds / 1000;
            const answer = await (real.send as any)(url, ...rest);
            skipped += seconds * 1000;
            return answer;
          }) as any;
          const node = target((frozen.address() as AddressInfo).port);
          const reply = await submit(node, tx, over);
          expect(reply).to.deep.equal({ statusCode: 500, content: { error: NOT_CONFIRMED } });
          for (let i = 0; i < 150 && node.state === "home"; i++) await settle();
          expect(node.state).to.equal("unreachable");
          expect(limits).to.deep.equal([["/", limit], ["/a/status", 60]]);
          expect(sockets.length).to.be.greaterThan(0);
        } finally {
          sockets.forEach((s) => s.destroy());
          await new Promise((r) => frozen.close(r));
        }
      });
    });
  }

  for (const [mode, tx, over, limit] of modes) {
    it(`allows 60 seconds for a node already marked unavailable, and does not ask its status (${mode} mode)`, async () => {
      unanswered(true);
      const node = target();
      node.setState("unreachable", "stopped answering");
      const reply = await submit(node, tx, over);
      await settle();
      expect(reply).to.deep.equal({ statusCode: 500, content: { error: NOT_CONFIRMED } });
      expect(limits).to.deep.equal([["/", 60]]);
      expect(node.state).to.equal("unreachable");
    });

    it(`does not ask the status of a node marked unavailable during the wait (${mode} mode)`, async () => {
      unanswered(true);
      const node = target();
      const send = ActiveRequest.send;
      ActiveRequest.send = ((...args: any[]) => {
        node.setState("unreachable", "stopped answering");
        return (send as any)(...args);
      }) as any;
      const reply = await submit(node, tx, over);
      await settle();
      expect(reply).to.deep.equal({ statusCode: 500, content: { error: NOT_CONFIRMED } });
      expect(limits).to.deep.equal([["/", limit]]);
    });
  }

  it("keeps the wording of a ring request that is not answered in time", async () => {
    unanswered(true);
    const error = await target().knock("init-legacy", { $umid: "u" }).catch((e: Error) => e);
    expect(error.message).to.equal("Request Failed");
  });
});
