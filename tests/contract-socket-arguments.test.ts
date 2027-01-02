import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ContractScope } from "@activeledger/activeutilities";
import { runSandboxed } from "../packages/protocol/src/protocol/sandbox";

const http = require("http");
const net = require("net");
const tls = require("tls");

// A contract's socket arguments are read once, as Node reads them
describe("A contract's socket arguments (Activeprotocol)", () => {
  let server: any, port = 0, build: any;
  before(async () => {
    build = ActiveOptions.get<any>("build", undefined);
    ActiveOptions.set("build", 51350);
    server = net.createServer((s: any) => (s.on("error", () => undefined), s.end()));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = server.address().port;
  });
  after(() => {
    ActiveOptions.set("build", build);
    server.close();
  });
  const attempt = (denyLocalhost: boolean, connect: (connected: () => void) => any): Promise<string> =>
    new Promise((done) => {
      try {
        runSandboxed({ mode: "storage", denyLocalhost, onBlocked: () => undefined }, () => {
          const s = connect(() => (s.destroy(), done("connected")));
          s.on("error", (e: any) => done(String(e.message)));
        });
      } catch (e: any) {
        done(String(e.message));
      }
    });

  it("each way to name a destination connects, or is refused, alike", async () => {
    const ways: { [name: string]: (cb: () => void) => any } = {
      options: (cb) => net.connect({ host: "127.0.0.1", port }, cb),
      "port and host": (cb) => net.connect(port, "127.0.0.1", cb),
      "a port as text": (cb) => net.connect(String(port), "127.0.0.1", cb),
      "a port as hex text": (cb) => net.connect(`0x${port.toString(16)}`, "127.0.0.1", cb),
      "a socket made first": (cb) => new net.Socket().connect(port, "127.0.0.1", cb),
      "a socket made first, with options": (cb) => new net.Socket().connect({ host: "127.0.0.1", port }, cb),
      "a name": (cb) => net.connect({ host: "localhost", port }, cb),
    };
    for (const name of Object.keys(ways)) {
      expect(await attempt(false, ways[name]), name).to.equal("connected");
      expect(await attempt(true, ways[name]), name).to.contain("not available to contracts");
    }
  });

  describe("options as Node's own http code makes them", () => {
    // What Node puts its options on: null, or from Node 26 one empty object of its own
    const nodes = Object.getPrototypeOf(new http.Agent().options);
    const on = (proto: object | null, own: any = {}) => Object.assign(Object.create(proto), { host: "127.0.0.1", port }, own);
    const connects: { [name: string]: (options: any, cb: () => void) => any } = {
      "net.connect": (options, cb) => net.connect(options, cb),
      "a socket made first": (options, cb) => new net.Socket().connect(options, cb),
    };
    const notPlain = "An argument that is not plain data is not available to contracts";

    it("connect, and a request through an agent does", async () => {
      for (const name of Object.keys(connects)) expect(await attempt(false, (cb) => connects[name](on(nodes), cb)), name).to.equal("connected");
      expect(await attempt(false, (cb) => http.get({ host: "127.0.0.1", port }).on("socket", (s: any) => s.on("connect", cb)))).to.equal("connected");
    });

    it("hold nothing but what is their own, and nothing can be added to what they are made on", () => {
      if (nodes === null) return; // Node 24
      expect(Reflect.ownKeys(nodes)).to.deep.equal([]);
      expect(Object.getPrototypeOf(nodes)).to.equal(null);
      for (const change of [() => Object.defineProperty(nodes, "port", { value: 1 }), () => Object.setPrototypeOf(nodes, { port: 1 })]) expect(change).to.throw(TypeError);
      expect(Reflect.set(nodes, "port", 1)).to.equal(false);
      expect(on(nodes).lookup).to.equal(undefined);
    });

    it("are held to the same rules as any other options", async () => {
      const all: typeof connects = { ...connects, "tls.connect": (options, cb) => tls.connect(options, cb) };
      for (const name of Object.keys(all)) {
        const given = (options: any, denyLocalhost = false) => attempt(denyLocalhost, (cb) => all[name](options, cb));
        expect(await given(on(nodes), true), name).to.contain("not available to contracts");
        expect(await given(on(nodes, { lookup: () => undefined })), name).to.contain("The option 'lookup'");
        expect(await given(on(nodes, { path: "/tmp/x.sock" })), name).to.contain("to a unix socket");
        expect(await given(Object.defineProperty(on(nodes), "port", { enumerable: true, get: () => port })), name).to.contain("not plain data");
        expect(await given(new Proxy(on(nodes), {})), name).to.equal(notPlain);
      }
    });

    it("reach no port the node keeps for itself", async () => {
      const kept = net.createServer((s: any) => s.end());
      let reached = 0;
      kept.on("connection", () => reached++);
      await new Promise<void>((done) => kept.listen(0, "127.0.0.1", done));
      ContractScope.protectPorts([kept.address().port]);
      try {
        for (const name of Object.keys(connects))
          expect(await attempt(false, (cb) => connects[name](on(nodes, { port: kept.address().port }), cb)), name).to.equal("The node's storage is not available to contracts");
        expect(reached).to.equal(0);
      } finally {
        kept.close();
      }
    });

    it("no other prototype is taken, also one that looks the same", async () => {
      const others: { [name: string]: object } = {
        "a prototype with a port": { port },
        "a frozen empty object on null": Object.freeze(Object.create(null)),
        "a frozen empty object": Object.freeze({}),
        "an object made on Node's": Object.create(nodes),
        "a class": class { port = port; }.prototype,
      };
      for (const other of Object.keys(others)) {
        for (const name of Object.keys(connects)) expect(await attempt(false, (cb) => connects[name](on(others[other]), cb)), `${name}, ${other}`).to.equal(notPlain);
        expect(await attempt(false, (cb) => tls.connect(on(others[other]), cb)), `tls.connect, ${other}`).to.equal(notPlain);
      }
    });
  });
});
