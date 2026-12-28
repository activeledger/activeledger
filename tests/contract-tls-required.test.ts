import { expect } from "chai";
import "mocha";
import { Agent, request as undiciRequest } from "undici";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveRequest, ContractScope } from "@activeledger/activeutilities";
import { makeSelfSigned } from "../packages/agent/src/x509";
import { Process } from "../packages/protocol/src/protocol/process";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";

// The modules themselves, as a contract has them, not a copy of their exports
const dns = require("dns"), http = require("http"), https = require("https"), http2 = require("http2"), net = require("net"), tls = require("tls"), dgram = require("dgram");

// From build 51360 a contract's connections to other machines use TLS. The
// names here stand for other machines: they resolve to servers this test runs,
// so the namespace has allowLocalhost and every connection really happens.
describe("A contract's connections to other machines use TLS, build 51360 (Activeprotocol)", () => {
  const LEVEL = 51360;
  const PLAIN = "plain.test", OTHER = "other.test", SECURE = "secure.test";
  const saved: any = {};
  const servers: any[] = [];
  const warned: string[] = [];
  const hits: string[] = [];
  const lookup = dns.lookup;
  const warn = ActiveLogger.warn;
  let plain = 0, secure = 0, h2c = 0;
  let agents: any[] = [];

  const listen = (server: any): Promise<number> =>
    new Promise((done) => (servers.push(server), server.listen(0, "127.0.0.1", () => done(server.address().port))));

  before(async () => {
    for (const key of ["build", "security"]) saved[key] = ActiveOptions.get<any>(key, undefined);
    dns.lookup = (host: string, options: any, callback: any) => {
      if (![PLAIN, OTHER, SECURE].includes(host)) return lookup(host, options, callback);
      if (typeof options === "function") (callback = options), (options = {});
      process.nextTick(() => (options?.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4)));
    };
    (ActiveLogger as any).warn = (...args: any[]) => void warned.push(args.map(String).join(" "));
    const answer = (q: any, r: any) => {
      hits.push(q.url);
      if (q.url === "/to-plain") return r.writeHead(302, { location: `http://${PLAIN}:${plain}/redirected` }).end();
      r.setHeader("content-type", "application/json");
      r.end('{"ok":true}');
    };
    plain = await listen(http.createServer(answer));
    const { certPem, keyPem } = makeSelfSigned({ hostnames: [SECURE], addresses: [] } as any);
    secure = await listen(https.createServer({ cert: certPem, key: keyPem }, answer));
    const h2 = http2.createServer();
    h2.on("stream", (s: any) => (s.respond({ ":status": 200 }), s.end("h2")));
    h2c = await listen(h2);
  });
  after(() => {
    dns.lookup = lookup;
    (ActiveLogger as any).warn = warn;
    servers.forEach((s) => (s.closeAllConnections?.(), s.close()));
    for (const key of Object.keys(saved)) ActiveOptions.set(key, saved[key]);
  });
  beforeEach(() => {
    hits.length = warned.length = 0;
    (VirtualMachine as any).plainReported.clear();
  });
  afterEach(() => {
    agents.forEach((a) => a.destroy());
    agents = [];
  });

  let n = 0;
  type Opts = { build?: number; allowHttp?: any; storage?: string; allowLocalhost?: boolean; ns?: string };
  /** Runs code as a contract does: through the VM, under its namespace's settings */
  const asContract = (opts: Opts, code: () => any): any => {
    ActiveOptions.set("build", opts.build ?? LEVEL);
    ActiveOptions.set("security", {
      ...(opts.storage ? { contractEgress: { storage: opts.storage } } : {}),
      namespace: { elsewhere: { policy: { allowLocalhost: true } }, myorg: { policy: { allowLocalhost: opts.allowLocalhost ?? true }, ...(opts.allowHttp !== undefined ? { allowHttp: opts.allowHttp } : {}) } },
    });
    const vm: any = new VirtualMachine("localhost:1", {} as any, {} as any);
    const umid = `tls-${++n}`;
    vm.contractReferences = { [umid]: { tx: { $namespace: opts.ns ?? "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
    return vm.sandboxed(umid, code);
  };
  const outcome = async (opts: Opts, code: () => any): Promise<string> => {
    try {
      return String(await asContract(opts, async () => await code()));
    } catch (e: any) {
      for (let cause = e; cause; cause = cause.cause) if (cause.name === "TlsRequiredError") return cause.message;
      return `error ${e?.cause?.message ?? e?.message ?? e}`;
    }
  };
  const refused = (host = PLAIN, port = plain) => `A connection to ${host}:${port} without TLS is not available to contracts (use https or wss)`;

  const get = (library: any, options: any) =>
    new Promise((done, fail) => library.get(options, (r: any) => (r.resume(), r.on("end", () => done("answered")))).on("error", fail));
  const socket = (made: any) =>
    new Promise((done, fail) => made.on("error", fail).on("connect", () => (made.destroy(), done("answered"))));
  const ownAgent = (options: any = {}) => (agents.push(new Agent(options)), agents[agents.length - 1]);

  const plainWays: { [name: string]: () => any } = {
    "the HTTP toolkit": async () => ((await ActiveRequest.send(`http://${PLAIN}:${plain}/x`, "GET")).data ? "answered" : "no data"),
    fetch: async () => ((await fetch(`http://${PLAIN}:${plain}/x`)).ok ? "answered" : "not ok"),
    "http.get": () => get(http, { host: PLAIN, port: plain, path: "/x" }),
    "a package's own client": async () => ((await undiciRequest(`http://${PLAIN}:${plain}/x`, { dispatcher: ownAgent() })).statusCode === 200 ? "answered" : "no"),
    "a socket": () => socket(net.connect({ host: PLAIN, port: plain })),
    "a socket made first": () => socket(new net.Socket().connect(plain, PLAIN)),
    "a redirect from https": async () => ((await fetch(`https://${SECURE}:${secure}/to-plain`)).ok ? "answered" : "not ok"),
  };

  it("is part of the level a new node starts at, below the levels kept for later", () => {
    expect(Process.CONTRACT_ACCESS_BUILD).to.equal(LEVEL);
    expect(require("../packages/activeledger/src/default.config.json").build).to.be.at.least(LEVEL);
  });

  // "allow": the storage guard is off on the node; this rule is not part of it
  for (const storage of [undefined, "allow"]) describe(`with contractEgress.storage ${storage ?? "not set"}`, () => {
    for (const way of Object.keys(plainWays)) {
      it(`${way}: refused at the level, naming the host, and nothing is sent`, async () => {
        expect(await outcome({ storage }, plainWays[way])).to.equal(refused());
        expect(hits.filter((h) => h !== "/to-plain")).to.deep.equal([]);
        expect(warned.join()).to.contain(`Contract myorg/rates refused a connection to ${PLAIN}:${plain} without TLS`);
      });

      it(`${way}: connects just below the level, and to a host in allowHttp at it`, async () => {
        expect(await outcome({ storage, build: LEVEL - 1 }, plainWays[way])).to.equal("answered");
        expect(await outcome({ storage, allowHttp: [`${PLAIN.toUpperCase()}:${plain}`] }, plainWays[way])).to.equal("answered");
      });
    }

    it("TLS is not refused, with any certificate", async () => {
      const ways: { [name: string]: () => any } = {
        toolkit: async () => ((await ActiveRequest.send(`https://${SECURE}:${secure}/x`, "GET")).data ? "answered" : "no data"),
        fetch: async () => ((await fetch(`https://${SECURE}:${secure}/x`)).ok ? "answered" : "not ok"),
        "https.get": () => get(https, { host: SECURE, port: secure, path: "/x", ...(storage ? { rejectUnauthorized: false } : {}) }),
        "own client": async () => ((await undiciRequest(`https://${SECURE}:${secure}/x`, { dispatcher: ownAgent({ connect: { rejectUnauthorized: false } }) })).statusCode === 200 ? "answered" : "no"),
        socket: () => socket(tls.connect({ host: SECURE, port: secure, rejectUnauthorized: false })),
      };
      // The guard takes no certificate options from a contract's https.get, so there it verifies as it always did
      if (!storage) delete ways["https.get"];
      for (const way of Object.keys(ways)) expect(await outcome({ storage }, ways[way]), way).to.equal("answered");
      expect(warned).to.deep.equal([]);
    });
  });

  it("a connection already open for an allowed namespace is not one for another", async () => {
    expect(await outcome({ allowHttp: [`${PLAIN}:${plain}`] }, plainWays.fetch)).to.equal("answered");
    for (const way of ["fetch", "a redirect from https", "the HTTP toolkit"]) {
      expect(await outcome({ ns: "elsewhere" }, plainWays[way]), way).to.contain("without TLS");
    }
  });

  it("http/2 without TLS and a WebSocket without TLS are refused", async () => {
    const h2 = () => new Promise((done, fail) => {
      const session = http2.connect(`http://${PLAIN}:${h2c}`);
      session.on("error", fail).on("connect", () => (session.destroy(), done("answered")));
    });
    expect(await outcome({}, h2)).to.equal(refused(PLAIN, h2c));
    expect(await outcome({ build: LEVEL - 1 }, h2)).to.equal("answered");
    const ws = () => new Promise((done) => {
      const socket = new WebSocket(`ws://${PLAIN}:${plain}/ws`);
      socket.onerror = () => done("closed");
      socket.onopen = () => done("open");
    });
    expect(await outcome({}, ws)).to.equal("closed");
    expect(warned.join()).to.contain(`refused a connection to ${PLAIN}:${plain} without TLS`);
  });

  it("a TLS socket connected a second time, without TLS, is refused", async () => {
    const again = () => new Promise((done, fail) => {
      const s = tls.connect({ host: SECURE, port: secure, rejectUnauthorized: false });
      s.on("secureConnect", () => s.destroy());
      s.once("close", () => {
        try {
          s.on("error", fail);
          s.connect(plain, PLAIN);
          done("connecting");
        } catch (e) {
          fail(e);
        }
      });
    });
    expect(await outcome({}, again)).to.equal(refused());
  });

  it("later work of the call, and a listener it added, are held to it too", async () => {
    const later = () => new Promise((done, fail) => setTimeout(() => plainWays.fetch().then(done, fail), 5));
    expect(await outcome({}, later)).to.equal(refused());
    const { bindToContext, runUnsandboxed } = require("../packages/protocol/src/protocol/sandbox");
    for (const storage of [undefined, "allow"]) {
      const bound = asContract({ storage }, () => bindToContext(() => ContractScope.requireTls(PLAIN, plain)));
      expect(bound, String(storage)).to.throw(refused());
      // The node's own work that a contract asks for is not
      expect(() => asContract({ storage }, () => runUnsandboxed(() => ContractScope.requireTls(PLAIN, plain)))).to.not.throw();
    }
  });

  it("only a host known to be this machine needs no TLS", () => {
    for (const storage of [undefined, "allow"]) {
      const held = (host: any, build?: number) => () => asContract({ storage, build }, () => ContractScope.requireTls(host, 80));
      for (const host of ["a:b.example", "::zz", "[a:b]", "1:2:3"]) {
        expect(held(host), host).to.throw(/without TLS is not available/);
        expect(held(host, LEVEL - 1), host).to.not.throw();
      }
      for (const host of [undefined, "", "localhost", "127.0.0.1", "127.1", "::1", "[::1]", "::ffff:127.0.0.1"]) expect(held(host), String(host)).to.not.throw();
    }
  });

  it("an http agent's options go over the request's, one that is not set does not", async () => {
    const agent = new http.Agent({ keepAlive: false });
    expect(await outcome({ storage: "allow" }, () => get(http, { host: PLAIN, port: plain, path: "/x", agent }))).to.equal(refused());
    expect(await outcome({ storage: "allow", allowHttp: [`${PLAIN}:${plain}`] }, () => get(http, { host: PLAIN, port: plain, path: "/x", agent }))).to.equal("answered");
  });

  it("what a contract returns, throws and exports is plain data with the storage guard on or off", async () => {
    for (const storage of [undefined, "allow"]) {
      const inside: boolean[] = [];
      const note = () => inside.push(ContractScope.tlsRequired());
      // A thenable is awaited, and a thrown object read, where the rule holds
      expect(await asContract({ storage }, () => ({ then: (done: any) => (note(), done("value")) }))).to.equal("value");
      const thrown = { get reason() { note(); return "no"; } };
      let error: any;
      try { asContract({ storage }, () => { throw thrown; }); } catch (e) { error = e; }
      expect(error).to.deep.equal({ reason: "no" });
      expect(error).to.not.equal(thrown);
      error = await asContract({ storage }, async () => { throw thrown; }).catch((e: any) => e);
      expect(error).to.deep.equal({ reason: "no" });
      expect(error).to.not.equal(thrown);
      const real = new Error("as it is");
      expect(await asContract({ storage }, async () => { throw real; }).catch((e: any) => e)).to.equal(real);

      const state = { a: { toJSON: () => (note(), "kept") } };
      const exported = (build: number) => {
        let vm: any, umid = "";
        const contract = asContract({ storage, build }, () => ({ getActivityStreams: () => ({ s: { state } }), later: async () => state }));
        vm = new VirtualMachine("localhost:1", {} as any, {} as any);
        umid = `export-${build}-${storage}`;
        vm.contractReferences = { [umid]: { tx: { $namespace: "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
        return vm.scopedContract(umid, contract);
      };
      expect(exported(LEVEL).getActivityStreams()).to.deep.equal({ s: { state: { a: "kept" } } });
      expect(await exported(LEVEL).later()).to.deep.equal({ a: "kept" });
      expect(inside.length).to.be.greaterThan(4);
      expect(inside.every((held) => held), String(storage)).to.equal(true);
      // Below the level, with the guard off, it is as the contract returned it
      if (storage) {
        expect(exported(LEVEL - 1).getActivityStreams().s.state).to.equal(state);
        let same: any;
        try { asContract({ storage, build: LEVEL - 1 }, () => { throw thrown; }); } catch (e) { same = e; }
        expect(same).to.equal(thrown);
      }
    }
  });

  it("this machine stays as allowLocalhost says", async () => {
    const local = async () => ((await ActiveRequest.send(`http://127.0.0.1:${plain}/x`, "GET")).data ? "answered" : "no data");
    for (const build of [LEVEL - 1, LEVEL]) {
      expect(await outcome({ build }, local)).to.equal("answered");
      expect(await outcome({ build, allowLocalhost: false }, local)).to.equal("error A connection to this machine is not available to contracts");
    }
    expect(warned.filter((w) => w.includes("TLS"))).to.deep.equal([]);
    // The machine's own name is one node's answer, so it is a machine like any other
    expect(() => asContract({}, () => ContractScope.requireTls(require("os").hostname(), 80))).to.throw("without TLS");
  });

  for (const storage of [undefined, "allow"]) describe(`what is checked is what is used, storage ${storage ?? "not set"}`, () => {
    const ownLookup = (_h: string, o: any, cb: any) => (o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4));

    it("options that are not plain data are refused at the level", async () => {
      const turning = (options: any, key: string, first: any) => {
        let reads = 0;
        const next = options[key];
        return Object.defineProperty(options, key, { enumerable: true, configurable: true, get: () => (reads++ ? next : first) });
      };
      const cases: { [name: string]: () => any } = {
        host: () => socket(net.connect(turning({ host: PLAIN, port: plain }, "host", "localhost"))),
        path: () => socket(net.connect(turning({ host: PLAIN, port: plain, path: undefined }, "path", "/tmp/none"))),
        inherited: () => socket(new net.Socket().connect(Object.create(turning({ host: PLAIN }, "host", "localhost"), { port: { value: plain, enumerable: true } }))),
        proxy: () => socket(new net.Socket().connect(new Proxy({ host: PLAIN, port: plain }, {}))),
      };
      for (const name of Object.keys(cases)) {
        expect(await outcome({ storage }, cases[name]), name).to.match(/not available to contracts/);
      }
      expect(hits).to.deep.equal([]);
    });

    it("every option of a connection is plain data", async () => {
      let ran = 0;
      const options = () => Object.defineProperty({ host: PLAIN, port: plain } as any, "localAddress", { enumerable: true, get: () => (ran++, undefined) });
      for (const connect of [() => net.connect(options()), () => new net.Socket().connect(options())])
        expect(await outcome({ storage, allowHttp: [`${PLAIN}:${plain}`] }, () => socket(connect()))).to.match(/'localAddress' that is not plain data is not available/);
      expect(ran).to.equal(0);
      expect(await outcome({ storage, allowHttp: [`${PLAIN}:${plain}`] }, () => socket(net.connect(Object.freeze({ host: PLAIN, port: plain }))))).to.equal("answered");
    });

    it("a connection with no port is held to the rule too, and callbacks still run", async () => {
      expect(await outcome({ storage }, () => socket(new net.Socket().connect({ host: PLAIN })))).to.equal(refused(PLAIN, 80));
      const called = (make: (cb: () => void) => any) => () => new Promise((done, fail) => { const s = make(() => (s.destroy(), done("answered"))).on("error", fail); });
      const listed = { storage, allowHttp: [`${PLAIN}:${plain}`] };
      expect(await outcome(listed, called((cb) => net.connect(plain, PLAIN, cb)))).to.equal("answered");
      expect(await outcome(listed, called((cb) => net.connect({ host: PLAIN, port: `0x${plain.toString(16)}` }, cb)))).to.equal("answered");
      expect(await outcome(listed, called((cb) => new net.Socket().connect(plain, PLAIN, cb)))).to.equal("answered");
    });

    it("a datagram socket made below the level still reaches this machine at it", async () => {
      const receiver = dgram.createSocket("udp4");
      await new Promise<void>((done) => receiver.bind(0, "127.0.0.1", done));
      const port = receiver.address().port;
      const send = (s: any, host: string) => () => new Promise((done, fail) => s.send("hello", port, host, (e: any) => (e ? fail(e) : done("sent"))));
      const ordinary = await asContract({ storage, build: LEVEL - 1 }, () => dgram.createSocket({ type: "udp4" }));
      const looked = await asContract({ storage, build: LEVEL - 1 }, () => dgram.createSocket({ type: "udp4", lookup: ownLookup }));
      expect(await outcome({ storage, build: LEVEL - 1 }, send(ordinary, "localhost"))).to.equal("sent");
      expect(await outcome({ storage }, send(ordinary, "localhost"))).to.equal("sent");
      expect(await outcome({ storage }, send(ordinary, PLAIN))).to.equal(refused(PLAIN, port));
      expect(await outcome({ storage }, send(looked, "localhost"))).to.equal(refused("localhost", port));
      for (const s of [ordinary, looked, receiver]) s.close();
    });

    it("a connected datagram socket is judged for each contract that sends with it", async () => {
      const receivers = [0, 1].map(() => dgram.createSocket("udp4"));
      for (const r of receivers) await new Promise<void>((done) => r.bind(0, "127.0.0.1", done));
      const [port, other] = receivers.map((r) => r.address().port);
      const connect = (s: any, to: number, host: string) => () => new Promise((done, fail) => s.connect(to, host, (e: any) => (e ? fail(e) : done("connected"))));
      const send = (s: any) => () => new Promise((done, fail) => s.send("hello", (e: any) => (e ? fail(e) : done("sent"))));
      const listed = { storage, allowHttp: [`${PLAIN}:${port}`] };

      const s = await asContract(listed, () => dgram.createSocket("udp4"));
      expect(await outcome(listed, connect(s, port, PLAIN))).to.equal("connected");
      expect(await outcome(listed, send(s))).to.equal("sent");
      // Another namespace, and this one once the host is off its list
      expect(await outcome({ storage, ns: "elsewhere" }, send(s))).to.equal(refused(PLAIN, port));
      expect(await outcome({ storage }, send(s))).to.equal(refused(PLAIN, port));
      // A connect that fails as the socket is connected leaves it judged as it was
      expect(await outcome({ storage }, connect(s, other, "127.0.0.1"))).to.contain("Already connected");
      expect(await outcome({ storage }, send(s))).to.equal(refused(PLAIN, port));
      // Disconnected and connected again: judged by the new destination
      s.disconnect();
      expect(await outcome({ storage }, connect(s, other, "127.0.0.1"))).to.equal("connected");
      expect(await outcome({ storage }, send(s))).to.equal("sent");
      s.disconnect();
      // A refused connect, and one made outside the rule, vouch for nothing
      expect(await outcome({ storage }, connect(s, port, PLAIN))).to.equal(refused(PLAIN, port));
      expect(await outcome({ storage, build: LEVEL - 1 }, connect(s, port, PLAIN))).to.equal("connected");
      s.remoteAddress = () => ({ address: "127.0.0.1", port });
      expect(await outcome({ storage }, send(s))).to.equal("sent");
      s.close();
      const away = dgram.createSocket("udp4");
      await new Promise<void>((done, fail) => away.connect(9, "192.0.2.1", (e: any) => (e ? fail(e) : done())));
      away.remoteAddress = () => ({ address: "127.0.0.1", port: 9 });
      expect(await outcome({ storage }, send(away))).to.equal(refused("192.0.2.1", 9));
      away.close();
      receivers.forEach((r) => r.close());
    });

    it("a port given as text is a port", async () => {
      for (const port of [` ${plain}`, `0x${plain.toString(16)}`]) {
        expect(await outcome({ storage }, () => socket(new net.Socket().connect(port, PLAIN))), port).to.match(/not available to contracts/);
        expect(await outcome({ storage }, () => socket(net.connect({ host: PLAIN, port }))), port).to.equal(refused());
      }
    });

    it("a request goes where Node sends it: options over the URL, hostname before host", async () => {
      const cases: { [name: string]: any[] } = {
        "host does not replace the URL's": [`http://${PLAIN}:${plain}/x`, { host: "localhost" }],
        "hostname does": [`http://localhost:${plain}/x`, { hostname: PLAIN }],
        "hostname first": [{ hostname: PLAIN, host: "localhost", port: plain }],
        "a URL object": [new URL(`http://${PLAIN}:${plain}/x`), { host: "localhost" }],
      };
      for (const name of Object.keys(cases)) {
        const send = () => new Promise((done, fail) => http.request(...cases[name], (r: any) => (r.resume(), done("answered"))).on("error", fail).end());
        expect(await outcome({ storage }, send), name).to.equal(refused());
        expect(await outcome({ storage, allowHttp: [`${PLAIN}:${plain}`] }, send), name).to.equal("answered");
      }
      expect(await outcome({ storage }, () => get(http, { host: "localhost", port: plain }))).to.equal("answered");
    });

    it("a request made with ClientRequest does not use a connection open for another namespace", async () => {
      const made = () => new Promise((done, fail) =>
        new http.ClientRequest(`http://${PLAIN}:${plain}/x`, (r: any) => (r.resume(), r.on("end", () => done("answered")))).on("error", fail).end());
      expect(await outcome({ storage, allowHttp: [`${PLAIN}:${plain}`] }, made)).to.equal("answered");
      await new Promise((r) => setTimeout(r, 10));
      expect(Object.keys(http.globalAgent.freeSockets).join()).to.contain(PLAIN);
      hits.length = 0;
      expect(await outcome({ storage, ns: "elsewhere" }, made)).to.equal(refused());
      expect(hits).to.deep.equal([]);
      expect(await outcome({ storage, ns: "elsewhere", build: LEVEL - 1 }, made)).to.equal("answered");
    });

    it("a datagram to another machine is refused, to this one is not", async () => {
      const receiver = dgram.createSocket("udp4");
      await new Promise<void>((done) => receiver.bind(0, "127.0.0.1", done));
      const port = receiver.address().port;
      const udp = (use: (s: any, done: (e?: any) => void) => void, options: any = "udp4") => () =>
        new Promise((done, fail) => {
          const s = dgram.createSocket(options);
          const end = (e?: any) => (s.close(), e ? fail(e) : done("sent"));
          s.on("error", end);
          try { use(s, end); } catch (e) { end(e); }
        });
      const text = Buffer.from("hello");
      const ways: { [name: string]: (host: string) => () => any } = {
        send: (host) => udp((s, done) => s.send(text, port, host, done)),
        "send a part": (host) => udp((s, done) => s.send(text, 0, 2, port, host, done)),
        connect: (host) => udp((s, done) => s.connect(port, host, (e: any) => (e ? done(e) : s.send(text, done)))),
      };
      for (const way of Object.keys(ways)) {
        expect(await outcome({ storage }, ways[way](PLAIN)), way).to.equal(refused(PLAIN, port));
        expect(await outcome({ storage, build: LEVEL - 1 }, ways[way](PLAIN)), way).to.equal("sent");
        expect(await outcome({ storage, allowHttp: [`${PLAIN}:${port}`] }, ways[way](PLAIN)), way).to.equal("sent");
        expect(await outcome({ storage }, ways[way]("localhost")), way).to.equal("sent");
      }
      expect(await outcome({ storage }, udp((s, done) => s.send(text, port, done)))).to.equal("sent");
      expect(await outcome({ storage }, udp((s, done) => s.send(text, port, "localhost", done), { type: "udp4", lookup: ownLookup }))).to.equal(refused("localhost", port));
      // The lookup is asked for every address, and for none
      const looked = { type: "udp4", lookup: ownLookup };
      expect(await outcome({ storage }, udp((s, done) => s.send(text, port, done), looked))).to.equal(refused("localhost", port));
      expect(await outcome({ storage }, udp((s, done) => s.send(text, port, "127.0.0.1", done), looked))).to.equal(refused("127.0.0.1", port));
      expect(await outcome({ storage }, udp((s, done) => s.connect(port, (e: any) => done(e)), looked))).to.equal(refused("localhost", port));
      // A socket connected where the rule was met sends; one connected elsewhere is judged by where it is connected
      const listed = { storage, allowHttp: [`localhost:${port}`] };
      expect(await outcome(listed, udp((s, done) => s.connect(port, (e: any) => (e ? done(e) : s.send(text, done))), looked))).to.equal("sent");
      const ready = dgram.createSocket("udp4");
      await new Promise<void>((done) => ready.connect(port, "127.0.0.1", done));
      expect(await outcome({ storage }, () => new Promise((done, fail) => ready.send(text, (e: any) => (e ? fail(e) : done("sent")))))).to.equal("sent");
      ready.close();
      receiver.close();
    });

    if (storage) {
      it("a name of this machine that the caller looks up itself is not this machine", async () => {
        const lookup = ownLookup;
        expect(await outcome({ storage }, () => socket(net.connect({ host: "localhost", port: plain, lookup })))).to.equal(refused("localhost"));
        expect(await outcome({ storage }, () => get(http, { host: "localhost", port: plain, lookup }))).to.equal(refused("localhost"));
        // An address is not looked up
        expect(await outcome({ storage }, () => socket(net.connect({ host: "127.0.0.1", port: plain, lookup })))).to.equal("answered");
      });

      it("a request with an agent is judged as it is made, unless the agent is one for https", async () => {
        const agent = new http.Agent({ keepAlive: true });
        const send = () => get(http, { host: PLAIN, port: plain, path: "/x", agent });
        expect(await outcome({ storage, allowHttp: [`${PLAIN}:${plain}`] }, send)).to.equal("answered");
        // The agent holds an open connection now
        expect(await outcome({ storage }, send)).to.equal(refused());
        agent.destroy();
        // The agent's own options decide where it connects
        const elsewhere = new http.Agent({ host: PLAIN } as any);
        expect(await outcome({ storage }, () => get(http, { host: "localhost", port: plain, agent: elsewhere }))).to.equal(refused());
        const tlsAgent = new https.Agent({ rejectUnauthorized: false });
        expect(await outcome({ storage }, () => get(http, { host: SECURE, port: secure, path: "/x", protocol: "https:", agent: tlsAgent }))).to.equal("answered");
      });

      it("below the level the arguments reach the call as they were given", async () => {
        const options = Object.defineProperty({ port: plain }, "host", { enumerable: true, get: () => PLAIN });
        expect(await outcome({ storage, build: LEVEL - 1 }, () => socket(net.connect(options)))).to.equal("answered");
      });
    }
  });

  it("a host that is not written as one is never on the list", () => {
    for (const host of ["rates.internal/", "rates.internal#x", "rates.internal?x", "a@rates.internal", "rates.internal\n", " rates.internal", "rates%2einternal", "rates\u3002internal", "rates.internal\\x", "rates.\tinternal"]) {
      expect(() => asContract({ allowHttp: ["rates.internal", host] }, () => ContractScope.requireTls(host, 80)), JSON.stringify(host)).to.throw("without TLS");
    }
    expect(() => asContract({ allowHttp: ["10.0.0.1"] }, () => ContractScope.requireTls("10.1", 80))).to.throw("without TLS");
    expect(() => asContract({ allowHttp: ["10.0.0.1"] }, () => ContractScope.requireTls("10.0.0.1", 80))).to.not.throw();
  });

  it("the dashboard is told how many namespaces have settings, and nothing made from allowHttp", () => {
    const { publicConfig } = require("../packages/agent/src/publicconfig");
    const shown = (host: string) => publicConfig({ security: { namespace: { myorg: { allowHttp: [host] } } } }, undefined, new Date(0));
    expect(shown("10.0.0.1").fields["security.namespace"]).to.equal(1);
    expect(shown("10.0.0.1")).to.deep.equal(shown("10.0.0.2"));
    // A node of an earlier release publishes no count, and the same fingerprint
    const { reduceConfig, hash8 } = require("../packages/agent/src/publicconfig");
    const config = { build: 1, security: { namespace: { myorg: {} } } };
    const earlier = reduceConfig(config);
    delete earlier["security.namespace"];
    expect(publicConfig(config).fingerprint).to.equal(hash8(earlier));
  });

  it("outside a contract, and for the node's own contracts, nothing changes", async () => {
    ActiveOptions.set("build", LEVEL);
    expect(await plainWays.fetch()).to.equal("answered");
    expect(await outcome({ ns: "default" }, plainWays.fetch)).to.equal("answered");
  });

  it("below the level each host is logged once for a namespace", async () => {
    const build = LEVEL - 1;
    for (let i = 0; i < 3; i++) for (const way of Object.keys(plainWays)) await outcome({ build }, plainWays[way]);
    expect(warned).to.deep.equal([`Contract myorg/rates connects to ${PLAIN}:${plain} without TLS. From build 51360 this is refused unless it is in security.namespace.myorg.allowHttp`]);
    await outcome({ build }, async () => (await fetch(`http://${OTHER}:${plain}/x`)).ok);
    await outcome({ build, ns: "second" }, plainWays.fetch);
    expect(warned).to.have.length(3);
    warned.length = 0;
    (VirtualMachine as any).plainReported.clear();
    await outcome({ build, allowHttp: [`${PLAIN}:${plain}`] }, plainWays.fetch);
    expect(warned).to.deep.equal([]);
  });

  it("allowHttp entries are an exact host with its port, 80 when it names none", () => {
    const allows = (entry: any, host: string, port: number) => {
      try {
        asContract({ allowHttp: [entry] }, () => ContractScope.requireTls(host, port));
        return true;
      } catch {
        return false;
      }
    };
    expect(allows("rates.internal", "rates.internal", 80)).to.equal(true);
    expect(allows("rates.internal:80", "RATES.internal", 80)).to.equal(true);
    expect(allows("rates.internal:8080", "rates.internal", 8080)).to.equal(true);
    expect(allows("[2001:db8::1]:8080", "2001:db8:0::1", 8080)).to.equal(true);
    expect(allows("rates.internal", "rates.internal", 8080)).to.equal(false);
    expect(allows("internal", "rates.internal", 80)).to.equal(false);
    for (const entry of ["*", "*.internal", "http://rates.internal", "rates.internal/", "rates.internal/x", "a@rates.internal", "", 80, null, {}]) {
      expect(allows(entry, "rates.internal", 80), JSON.stringify(entry)).to.equal(false);
    }
    expect(() => asContract({ allowHttp: "rates.internal" }, () => ContractScope.requireTls("rates.internal", 80))).to.throw("rates.internal:80");
  });
});
