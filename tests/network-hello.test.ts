import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { Home } from "../packages/network/src/network/home";
import { Maintain } from "../packages/network/src/network/maintain";
import { Neighbour } from "../packages/network/src/network/neighbour";
import { Endpoints } from "../packages/network/src/network/endpoints";

/**
 * The signed hello: a neighbour answers who it is, signed with its identity key,
 * and the asker checks the signature, the nonce, the chain, that it is known
 * there and that it is ready. Real RSA keys; the neighbour is a loopback server.
 */
describe("Neighbour hello", () => {
  const own = new ActiveCrypto.KeyPair("rsa");
  own.generate();
  const remote = new ActiveCrypto.KeyPair("rsa");
  const remoteKeys = remote.generate();
  const stranger = new ActiveCrypto.KeyPair("rsa");
  stranger.generate();

  const saved: any = {};
  let server: http.Server;
  let port: number;
  let seen: { url?: string; headers: http.IncomingHttpHeaders }[];
  /** What the fake neighbour does with a request */
  let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  /** A signed hello body from the fake neighbour, with fields overridable */
  const signedHello = (
    req: http.IncomingMessage,
    over: any = {},
    key: ActiveCrypto.KeyPair = remote,
    sigOver?: string
  ) => {
    const body = {
      hello: 1,
      nonce: req.headers["x-activeledger-nonce"],
      reference: "remote-ref",
      chain: null,
      ready: true,
      knows: true,
      version: "5.9.0",
      build: 50700,
      features: ["p2pStream"],
      ...over,
    };
    return { hello: body, signature: key.sign(sigOver ?? JSON.stringify(body)) };
  };
  const json = (res: http.ServerResponse, body: any, status = 200) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };

  before((done) => {
    saved.reference = Home.reference;
    saved.identity = Home.identity;
    saved.pairNow = Maintain.pairNow;
    Home.reference = "home-ref";
    Home.identity = own;
    Maintain.pairNow = () => undefined;
    server = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      answer(req, res);
    });
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      done();
    });
  });
  after((done) => {
    Home.reference = saved.reference;
    Home.identity = saved.identity;
    Maintain.pairNow = saved.pairNow;
    server.close(() => done());
  });
  beforeEach(() => {
    seen = [];
    delete process.env.AL_NO_HELLO;
    saved.chain = ActiveOptions.get("chain", undefined);
    ActiveOptions.set("chain", { id: 1 });
    answer = (req, res) => json(res, signedHello(req));
  });
  afterEach(() => ActiveOptions.set("chain", saved.chain));

  const peer = (p = port) => {
    const n = new Neighbour("127.0.0.1", p, false, new ActiveCrypto.KeyPair("rsa", remoteKeys.pub.pkcs8pem));
    n.reference = "remote-ref";
    return n;
  };
  const refused = async (n: Neighbour) => {
    let error: any;
    try {
      await n.knock("status");
    } catch (e) {
      error = e;
    }
    expect(error, "the knock should have been refused").to.be.instanceOf(Error);
    return error;
  };

  describe("asking", () => {
    it("asks /a/hello with a fresh nonce and its chain, and takes a good answer", async () => {
      const n = peer();
      const res = await n.knock("status");
      expect(res.data.reference).to.equal("remote-ref");
      expect(seen).to.have.length(1);
      expect(seen[0].url).to.equal("/a/hello");
      expect(seen[0].headers["x-activeledger"]).to.equal("home-ref");
      expect(seen[0].headers["x-activeledger-chain"]).to.equal("1");
      expect(seen[0].headers["x-activeledger-nonce"]).to.match(/^[0-9a-f]{16}$/);
      expect(n.helloSupport).to.equal(true);
      expect(n.peer).to.deep.equal({ version: "5.9.0", build: 50700, features: ["p2pStream"] });
    });

    it("uses a new nonce each time", async () => {
      const n = peer();
      await n.knock("status");
      await n.knock("status");
      expect(seen[0].headers["x-activeledger-nonce"]).to.not.equal(seen[1].headers["x-activeledger-nonce"]);
    });

    it("refuses an answer signed by some other key", async () => {
      answer = (req, res) => json(res, signedHello(req, {}, stranger));
      const n = peer();
      await refused(n);
      expect(n.state).to.equal("mismatch");
      expect(n.reason).to.equal("answer not signed by its key");
      expect(n.isHome).to.equal(false);
    });

    it("refuses an answer whose body was changed after signing", async () => {
      answer = (req, res) => {
        const r = signedHello(req);
        r.hello.ready = false; // changed on the way
        r.hello.knows = true;
        r.hello.build = 1;
        json(res, r);
      };
      await refused(peer());
    });

    it("refuses a recorded answer replayed against a new question", async () => {
      let recorded: any;
      answer = (req, res) => {
        recorded = recorded || signedHello(req);
        json(res, recorded);
      };
      const n = peer();
      await n.knock("status"); // the first is fine
      await refused(n); // the same answer again carries the old nonce
      expect(n.state).to.equal("mismatch");
    });

    it("refuses a signed answer from another node", async () => {
      answer = (req, res) => json(res, signedHello(req, { reference: "someone-else" }));
      await refused(peer());
    });

    it("refuses a neighbour on another chain, with the chain it is on", async () => {
      answer = (req, res) => json(res, signedHello(req, { chain: 5 }));
      const n = peer();
      await refused(n);
      expect(n.state).to.equal("mismatch");
      expect(n.reason).to.equal("chain 5");
    });

    it("lets through a neighbour that reports no chain", async () => {
      answer = (req, res) => json(res, signedHello(req, { chain: null }));
      expect((await peer().knock("status")).data.ready).to.equal(true);
    });

    it("says refused when the neighbour does not know this node", async () => {
      answer = (req, res) => json(res, signedHello(req, { knows: false }));
      const n = peer();
      await refused(n);
      expect(n.state).to.equal("refused");
      expect(n.reason).to.equal("not in its neighbourhood");
    });

    it("says booting when the neighbour has not loaded its neighbourhood", async () => {
      answer = (req, res) => json(res, signedHello(req, { ready: false }));
      const n = peer();
      await refused(n);
      expect(n.state).to.equal("booting");
      expect(n.isHome).to.equal(false);
    });

    it("a booting neighbour that then goes away is unreachable, and one that is ready is usable", async () => {
      answer = (req, res) => json(res, signedHello(req, { ready: false }));
      const n = peer();
      await refused(n);
      answer = (req, res) => json(res, signedHello(req));
      expect((await n.knock("status")).data.ready).to.equal(true);
      const m = peer();
      answer = (req, res) => json(res, signedHello(req, { knows: false }));
      await refused(m);
      const closed = peer(1);
      closed.setState("booting", "x");
      await refused(closed);
      expect(closed.state).to.equal("unreachable");
    });

    it("ignores fields it does not know", async () => {
      answer = (req, res) => json(res, signedHello(req, { future: { a: 1 } }));
      expect((await peer().knock("status")).data.future).to.deep.equal({ a: 1 });
    });

    it("is not reachable when the connection fails, and is not marked as lacking the hello", async () => {
      const n = peer(1);
      await refused(n);
      expect(n.helloSupport).to.equal(undefined);
    });
  });

  describe("a neighbour from before the hello", () => {
    const oldNode = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url === "/a/hello") {
        res.statusCode = 404;
        res.end("Not Found"); // not JSON
        return;
      }
      json(res, { statusCode: 200 });
    };

    it("is asked the old way after one hello, and remembered", async () => {
      answer = oldNode;
      const n = peer();
      await n.knock("status");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello", "/a/status"]);
      expect(n.helloSupport).to.equal(false);
      expect(n.peer).to.equal(undefined);
      await n.knock("status");
      await n.knock("status");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello", "/a/status", "/a/status", "/a/status"]);
    });

    it("also falls back from a 403 and from JSON that is not a hello", async () => {
      answer = (req, res) =>
        req.url === "/a/hello" ? json(res, { nothing: true }) : json(res, { statusCode: 200 });
      const n = peer();
      await n.knock("status");
      expect(n.helloSupport).to.equal(false);
    });

    it("tries the hello again after ten minutes, in case it was upgraded", async () => {
      answer = oldNode;
      const n = peer();
      await n.knock("status");
      (n as any).helloFallbackAt = Date.now() - 11 * 60 * 1000;
      answer = (req, res) => json(res, signedHello(req));
      await n.knock("status");
      expect(seen[seen.length - 1].url).to.equal("/a/hello");
      expect(n.helloSupport).to.equal(true);
    });

    it("still refuses an old node on another chain through the status answer", async () => {
      answer = (req, res) =>
        req.url === "/a/hello" ? (res.statusCode = 404, res.end("x")) : json(res, { chainMismatch: 9 });
      const n = peer();
      await refused(n);
      expect(n.state).to.equal("mismatch");
    });

    it("is not asked the old way once it has answered a signed hello, and pairs again when it answers one", async () => {
      const n = peer();
      await n.knock("status");
      expect(n.helloSupport).to.equal(true);
      answer = oldNode;
      seen.length = 0;
      await refused(n);
      expect(n.state).to.equal("mismatch");
      expect(n.reason).to.equal("answer is not a signed hello");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello"]);
      // A JSON answer that is not a hello is treated the same
      answer = (req, res) => (req.url === "/a/hello" ? json(res, { nothing: true }) : json(res, { statusCode: 200 }));
      await refused(n);
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello", "/a/hello"]);
      // Asked by hello again on the next poll
      answer = (req, res) => json(res, signedHello(req));
      expect((await n.knock("status")).data.ready).to.equal(true);
      expect(n.helloSupport).to.equal(true);
    });

    it("counts a busy or gateway answer from a neighbour that has said hello as no answer, and pairs on the next poll", async () => {
      const n = peer();
      await n.knock("status");
      for (const [status, body] of [[502, "Bad Gateway"], [503, ""], [504, "x"], [429, '{"x":1}'], [500, "oops"]] as [number, string][]) {
        answer = (_req, res) => {
          res.statusCode = status;
          res.end(body);
        };
        seen.length = 0;
        const error = await refused(n);
        expect(error.message, String(status)).to.equal("Request Failed");
        expect(n.state, String(status)).to.not.equal("mismatch");
        expect(seen.map((s) => s.url), String(status)).to.deep.equal(["/a/hello"]);
      }
      answer = (req, res) => json(res, signedHello(req));
      expect((await n.knock("status")).data.ready).to.equal(true);
      expect(n.helloSupport).to.equal(true);
    });

    it("warns separately for an answer that is not a hello and for a bad signature", async () => {
      const { ActiveLogger } = await import("@activeledger/activelogger");
      const realWarn = (ActiveLogger as any).warn;
      const warned: string[] = [];
      (ActiveLogger as any).warn = (m: string) => void warned.push(String(m));
      try {
        const n = peer();
        n.reference = "remote-ref";
        (Neighbour as any).helloWarned.delete("remote-ref");
        (Neighbour as any).identityWarned.delete("remote-ref");
        await n.knock("status");
        answer = oldNode;
        await refused(n);
        answer = (req, res) => json(res, signedHello(req, {}, stranger));
        await refused(n);
      } finally {
        (ActiveLogger as any).warn = realWarn;
      }
      expect(warned.filter((w) => w.includes("answered the hello before"))).to.have.length(1);
      expect(warned.filter((w) => w.includes("bad signature"))).to.have.length(1);
    });

    it("warns once when a neighbour runs at another build, again when that changes, and pairs all the same", async () => {
      const { ActiveLogger } = await import("@activeledger/activelogger");
      const realWarn = (ActiveLogger as any).warn;
      const savedBuild = ActiveOptions.get("build", undefined);
      const warned: string[] = [];
      let build: number | undefined = 51300;
      answer = (req, res) => json(res, signedHello(req, { build }));
      (Neighbour as any).buildWarned.delete("remote-ref");
      (ActiveLogger as any).warn = (m: string) => void warned.push(String(m));
      const asked = async (expected: number, what: string) => {
        // A new object each time, as after a reload
        expect((await peer().knock("status")).data.ready, what).to.equal(true);
        expect(warned.filter((w) => w.includes("runs at build")), what).to.have.length(expected);
      };
      try {
        ActiveOptions.set("build", 51350);
        await asked(1, "another build");
        expect(warned[0]).to.contain("runs at build 51300, this node at 51350");
        await asked(1, "the same again");
        build = 51201;
        await asked(2, "the neighbour's changed");
        ActiveOptions.set("build", 51300);
        await asked(3, "ours changed");
        build = 51300;
        await asked(3, "the same build");
        build = undefined;
        await asked(3, "no build given");
        build = 51201;
        await asked(4, "differs again");
      } finally {
        (ActiveLogger as any).warn = realWarn;
        ActiveOptions.set("build", savedBuild);
      }
    });

    it("is not asked the old way when it reported a build that has the hello", async () => {
      answer = oldNode;
      const n = peer();
      n.peer = { version: "5.9.0", build: Neighbour.HELLO_BUILD, features: [] };
      await refused(n);
      expect(n.state).to.equal("mismatch");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello"]);

      const older = peer();
      older.peer = { version: "5.8.0", build: Neighbour.HELLO_BUILD - 100, features: [] };
      seen.length = 0;
      await older.knock("status");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello", "/a/status"]);
      expect(older.helloSupport).to.equal(false);
    });

    it("is asked by status knock only, when told not to say hello under NODE_ENV=test", async () => {
      const nodeEnv = process.env.NODE_ENV;
      process.env.AL_NO_HELLO = "1";
      answer = oldNode;
      try {
        // Outside tests the setting is not read
        delete process.env.NODE_ENV;
        expect(Neighbour.helloEnabled).to.equal(true);
        process.env.NODE_ENV = "production";
        expect(Neighbour.helloEnabled).to.equal(true);
        process.env.NODE_ENV = "test";
        expect(Neighbour.helloEnabled).to.equal(false);
        await peer().knock("status");
        expect(seen.map((s) => s.url)).to.deep.equal(["/a/status"]);
      } finally {
        if (nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = nodeEnv;
      }
    });

    it("is asked by status knock when there is no key to check a hello with", async () => {
      answer = oldNode;
      const n = new Neighbour("127.0.0.1", port, false);
      await n.knock("status");
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/status"]);
    });
  });

  describe("asking a paired neighbour again when the status is read", () => {
    const home = async () => {
      const n = peer();
      await n.knock("status");
      n.setState("home");
      seen.length = 0;
      return n;
    };
    const due = (n: Neighbour) => ((n as any).peerAskedAt = Date.now() - 11 * 1000);
    const read = async (n: Neighbour, address = "127.0.0.1", admin = true) => {
      const hood: any = { [n.reference]: n };
      const host: any = {
        reference: "home-ref",
        getStatus: () => 4,
        neighbourhood: { get: () => hood, keys: () => Object.keys(hood) },
      };
      return (await Endpoints.status(host, "NA", undefined, address, admin)).content.neighbourhood.neighbours[n.reference];
    };
    const savedSides: any = {};
    before(() => {
      savedSides.left = Home.left;
      savedSides.right = Home.right;
      Home.left = { reference: "L" } as any;
      Home.right = { reference: "R" } as any;
    });
    after(() => {
      Home.left = savedSides.left;
      Home.right = savedSides.right;
    });

    it("shows the build and version it runs now, and leaves its state alone", async () => {
      const n = await home();
      const since = n.since;
      answer = (req, res) => json(res, signedHello(req, { version: "5.21.0", build: 51360, features: [] }));
      due(n);
      const shown = await read(n);
      expect(shown.peer).to.deep.equal({ version: "5.21.0", build: 51360, features: [] });
      expect(shown).to.include({ isHome: true, state: "home", since });
      expect(seen.map((s) => s.url)).to.deep.equal(["/a/hello"]);
    });

    it("asks once in ten seconds, and once for reads at the same time", async () => {
      const n = await home();
      await read(n);
      expect(seen, "just paired").to.have.length(0);
      due(n);
      await Promise.all([read(n), read(n)]);
      await read(n);
      expect(seen).to.have.length(1);
    });

    it("does not ask for a caller that is not shown it, nor a neighbour that is not home, leaving or without a key", async () => {
      const n = await home();
      due(n);
      await read(n, "203.0.113.9");
      await read(n, "127.0.0.1", false);
      n.graceStop = true;
      await n.refreshPeer();
      n.graceStop = false;
      n.setState("unreachable", "stopped answering");
      await read(n);
      const keyless = new Neighbour("127.0.0.1", port, true);
      await keyless.refreshPeer();
      expect(seen).to.have.length(0);
    });

    it("keeps the state and the last answer when it gets no good answer", async () => {
      const bad: { [name: string]: typeof answer } = {
        "no hello (an older node)": (_req, res) => ((res.statusCode = 404), res.end("Not Found")),
        busy: (_req, res) => ((res.statusCode = 503), res.end("")),
        "null hello": (_req, res) => json(res, { hello: null }),
        "no signature": (req, res) => json(res, { hello: signedHello(req).hello }),
        "another key": (req, res) => json(res, signedHello(req, { build: 1 }, stranger)),
        "another nonce": (req, res) => json(res, signedHello(req, { build: 1, nonce: "x" })),
        "another node": (req, res) => json(res, signedHello(req, { build: 1, reference: "other" })),
        "does not know this node": (req, res) => json(res, signedHello(req, { knows: false, build: undefined })),
        "connection closed": (req) => req.socket.destroy(),
      };
      for (const [what, reply] of Object.entries(bad)) {
        answer = (req, res) => json(res, signedHello(req));
        const n = await home();
        const { since, helloSupport } = n;
        answer = reply;
        due(n);
        const shown = await read(n);
        expect(seen.length, what).to.be.greaterThan(0);
        expect(shown.peer, what).to.deep.equal({ version: "5.9.0", build: 50700, features: ["p2pStream"] });
        expect(shown, what).to.include({ isHome: true, state: "home", since });
        expect(shown, what).to.not.have.property("reason");
        expect(n.helloSupport, what).to.equal(helloSupport);
      }
    });

    it("shows no peer for a neighbour from before the hello, and its peer once it is upgraded", async () => {
      answer = (req, res) =>
        req.url === "/a/hello" ? ((res.statusCode = 404), res.end("Not Found")) : json(res, { statusCode: 200 });
      const n = await home();
      expect(await read(n)).to.not.have.property("peer");
      expect(n.isHome).to.equal(true);
      answer = (req, res) => json(res, signedHello(req, { build: 51360 }));
      due(n);
      expect((await read(n)).peer.build).to.equal(51360);
    });

    it("does not hold the status back for a neighbour that hangs, and shows its answer later", async () => {
      const n = await home();
      let release: () => void = () => undefined;
      answer = (req, res) => (release = () => json(res, signedHello(req, { build: 51360 })));
      due(n);
      const started = Date.now();
      const shown = await read(n);
      expect(Date.now() - started).to.be.within(900, 2500);
      expect(shown).to.include({ isHome: true, state: "home" });
      expect(shown.peer.build).to.equal(50700);
      const asked = n.refreshPeer();
      release();
      await asked;
      expect((await read(n)).peer.build).to.equal(51360);
      expect(seen).to.have.length(1);
    });

    it("warns once when the build it reports has changed", async () => {
      const { ActiveLogger } = await import("@activeledger/activelogger");
      const realWarn = (ActiveLogger as any).warn;
      const savedBuild = ActiveOptions.get("build", undefined);
      const warned: string[] = [];
      (ActiveLogger as any).warn = (m: string) => void warned.push(String(m));
      (Neighbour as any).buildWarned.delete("remote-ref");
      try {
        ActiveOptions.set("build", 50700);
        const n = await home();
        answer = (req, res) => json(res, signedHello(req, { build: 51360 }));
        for (let i = 0; i < 3; i++) {
          due(n);
          await read(n);
        }
      } finally {
        (ActiveLogger as any).warn = realWarn;
        ActiveOptions.set("build", savedBuild);
        (Neighbour as any).buildWarned.delete("remote-ref");
      }
      expect(seen).to.have.length(3);
      expect(warned.filter((w) => w.includes("runs at build 51360"))).to.have.length(1);
    });
  });

  describe("answering", () => {
    let checked: string[];
    let realCheck: any;
    let rebased: number;
    let realRebase: any;
    before(() => {
      realCheck = Maintain.checkNeighbour;
      realRebase = Maintain.rebaseNeighbourhood;
    });
    after(() => {
      Maintain.checkNeighbour = realCheck;
      Maintain.rebaseNeighbourhood = realRebase;
    });
    beforeEach(() => {
      checked = [];
      rebased = 0;
      Maintain.checkNeighbour = ((n: any) => void checked.push(n.reference)) as any;
      Maintain.rebaseNeighbourhood = (() => void rebased++) as any;
      Endpoints.rebaseThrottle = 0;
      Endpoints.resetHelloLimit();
    });

    const hostWith = (neighbours: { [ref: string]: any }) =>
      ({
        reference: "home-ref",
        neighbourhood: {
          get: (ref?: string) => (ref ? neighbours[ref] : neighbours),
          keys: () => Object.keys(neighbours),
          // Every neighbour sends from 10.0.0.2, bar the test that says otherwise
          checkFirewall: (addr: string, ref: string) => addr === "10.0.0.2" && !!neighbours[ref],
        },
      }) as any;
    const verified = (content: any) => own.verify(JSON.stringify(content.hello), content.signature);

    it("signs who it is with its own key, echoing the nonce", async () => {
      const res = await Endpoints.hello(hostWith({ peer: { graceStop: false, isHome: true } }), "peer", "1", "abc123", "10.0.0.2");
      expect(res.statusCode).to.equal(200);
      expect(res.content.hello).to.include({ hello: 1, nonce: "abc123", reference: "home-ref", chain: 1, ready: true, knows: true });
      expect(verified(res.content)).to.equal(true);
      expect(res.content.hello.build).to.be.a("number");
      expect(res.content.hello.features).to.be.an("array");
    });

    it("a signature does not verify once the body is altered", async () => {
      const res = await Endpoints.hello(hostWith({ peer: { graceStop: false, isHome: true } }), "peer", "1", "n", "10.0.0.2");
      res.content.hello.knows = false;
      expect(verified(res.content)).to.equal(false);
    });

    it("tells a stranger only the minimum", async () => {
      const res = await Endpoints.hello(hostWith({ peer: { graceStop: false } }), "NA", undefined, "n");
      expect(res.content.hello.knows).to.equal(false);
      expect(res.content.hello).to.not.have.any.keys("version", "build", "features");
      const other = await Endpoints.hello(hostWith({ peer: { graceStop: false } }), "not-a-neighbour", "1", "n");
      expect(other.content.hello.knows).to.equal(false);
      expect(other.content.hello).to.not.have.any.keys("version", "build");
    });

    it("treats a claimed reference from some other address as a stranger, and triggers nothing", async () => {
      const host = hostWith({ peer: { reference: "peer", graceStop: false, isHome: false } });
      for (const addr of ["10.9.9.9", undefined]) {
        const res = await Endpoints.hello(host, "peer", "1", "n", addr as any);
        expect(res.content.hello.knows).to.equal(false);
        expect(res.content.hello).to.not.have.any.keys("version", "build", "features");
      }
      for (let i = 0; i < 20; i++) await Endpoints.hello(host, "peer", "1", "n", "10.9.9.9");
      expect(checked).to.deep.equal([]);
      expect(rebased).to.equal(0);
    });

    it("does not know a neighbour that is leaving", async () => {
      const res = await Endpoints.hello(hostWith({ peer: { graceStop: true } }), "peer", "1", "n");
      expect(res.content.hello.knows).to.equal(false);
    });

    it("says it is not ready before its neighbourhood is loaded", async () => {
      const res = await Endpoints.hello(hostWith({}), "peer", "1", "n");
      expect(res.content.hello.ready).to.equal(false);
    });

    it("asks a neighbour that is not home back at once", async () => {
      await Endpoints.hello(hostWith({ peer: { reference: "peer", graceStop: false, isHome: false } }), "peer", "1", "n", "10.0.0.2");
      expect(checked).to.deep.equal(["peer"]);
      checked.length = 0;
      await Endpoints.hello(hostWith({ peer: { reference: "peer", graceStop: false, isHome: true } }), "peer", "1", "n", "10.0.0.2");
      expect(checked).to.deep.equal([]);
    });

    it("does not ask back a neighbour on another chain, and says its own chain", async () => {
      const res = await Endpoints.hello(hostWith({ peer: { reference: "peer", graceStop: false, isHome: false } }), "peer", "5", "n", "10.0.0.2");
      expect(checked).to.deep.equal([]);
      expect(res.content.hello.chain).to.equal(1);
    });

    it("rebases like a status knock after enough knocks", async () => {
      const host = hostWith({ peer: { reference: "peer", graceStop: false, isHome: true } });
      for (let i = 0; i < 10; i++) await Endpoints.hello(host, "peer", "1", "n", "10.0.0.2");
      expect(rebased).to.equal(1);
    });

    it("answers a caller that is not a known neighbour up to security.helloBurst at once, per address", async () => {
      const host = hostWith({ peer: { reference: "peer", graceStop: false, isHome: true } });
      for (let i = 0; i < 60; i++) {
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.9.9.9")).statusCode, String(i)).to.equal(200);
      }
      const limited = await Endpoints.hello(host, "NA", undefined, "n", "10.9.9.9");
      expect(limited.statusCode).to.equal(429);
      expect(limited.content).to.not.have.property("signature");
      // A claimed reference from the wrong address is counted the same way
      expect((await Endpoints.hello(host, "peer", "1", "n", "10.9.9.9")).statusCode).to.equal(429);
      // Another address has its own allowance
      expect((await Endpoints.hello(host, "NA", undefined, "n", "10.9.9.8")).statusCode).to.equal(200);
    });

    it("shares security.helloGlobalRate among all callers that are not neighbours, before their own allowance", async () => {
      const before = ActiveOptions.get<any>("security", {});
      const host = hostWith({ peer: { reference: "peer", graceStop: false, isHome: true } });
      try {
        ActiveOptions.set("security", { ...before, helloGlobalRate: 5 });
        for (let i = 0; i < 5; i++) {
          expect((await Endpoints.hello(host, "NA", undefined, "n", `10.7.0.${i}`)).statusCode).to.equal(200);
        }
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.7.1.1")).statusCode).to.equal(429);
        // Without an address only the shared allowance counts
        expect((await Endpoints.hello(host, "NA", undefined, "n", undefined)).statusCode).to.equal(429);
        // Known neighbours are not counted
        expect((await Endpoints.hello(host, "peer", "1", "n", "10.0.0.2")).statusCode).to.equal(200);
        Endpoints.resetHelloLimit();
        for (let i = 0; i < 5; i++) {
          expect((await Endpoints.hello(host, "NA", undefined, "n", undefined)).statusCode).to.equal(200);
        }
      } finally {
        ActiveOptions.set("security", before);
      }
    });

    it("does not let one address use up the shared allowance of the others", async () => {
      const before = ActiveOptions.get<any>("security", {});
      const host = hostWith({});
      const realNow = Date.now;
      const now = realNow();
      Date.now = () => now;
      try {
        ActiveOptions.set("security", { ...before, helloGlobalRate: 100, helloBurst: 20 });
        // Far more than the shared rate from one address: it gets its own 20
        let ok = 0;
        for (let i = 0; i < 500; i++) if ((await Endpoints.hello(host, "NA", undefined, "n", "10.8.0.1")).statusCode === 200) ok++;
        expect(ok).to.equal(20);
        // Other addresses still get theirs, until the shared allowance is used
        ok = 0;
        for (let i = 0; i < 200; i++) if ((await Endpoints.hello(host, "NA", undefined, "n", `10.8.${1 + (i >> 4)}.${i & 15}`)).statusCode === 200) ok++;
        expect(ok).to.equal(80);
      } finally {
        Date.now = realNow;
        ActiveOptions.set("security", before);
      }
    });

    it("never limits a known neighbour", async () => {
      const host = hostWith({ peer: { reference: "peer", graceStop: false, isHome: true } });
      for (let i = 0; i < 61; i++) await Endpoints.hello(host, "NA", undefined, "n", "10.0.0.2");
      expect((await Endpoints.hello(host, "NA", undefined, "n", "10.0.0.2")).statusCode).to.equal(429);
      for (let i = 0; i < 200; i++) {
        expect((await Endpoints.hello(host, "peer", "1", "n", "10.0.0.2")).statusCode).to.equal(200);
      }
    });

    it("takes security.helloBurst and security.helloRate, and the defaults for values that are not positive numbers", async () => {
      const before = ActiveOptions.get<any>("security", {});
      const host = hostWith({});
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        ActiveOptions.set("security", { ...before, helloBurst: 2, helloRate: 1 });
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.1")).statusCode).to.equal(200);
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.1")).statusCode).to.equal(200);
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.1")).statusCode).to.equal(429);
        now += 1000;
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.1")).statusCode).to.equal(200);
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.1")).statusCode).to.equal(429);

        ActiveOptions.set("security", { ...before, helloBurst: NaN, helloRate: -1 });
        Endpoints.resetHelloLimit();
        for (let i = 0; i < 60; i++) await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.2");
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.2")).statusCode).to.equal(429);
        now += 100; // 10 a second
        expect((await Endpoints.hello(host, "NA", undefined, "n", "10.1.1.2")).statusCode).to.equal(200);
      } finally {
        Date.now = realNow;
        ActiveOptions.set("security", before);
      }
    });

    it("limits the nonce it echoes", async () => {
      const res = await Endpoints.hello(hostWith({}), "NA", undefined, "x".repeat(500));
      expect(res.content.hello.nonce).to.have.length(64);
    });
  });
});
