import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";

const http = require("http");
const net = require("net");

// The options packages give their requests, with the storage guard on
describe("The options of a contract's requests (Activeprotocol)", () => {
  const LEVEL = 51360;
  let server: any, port = 0, before_: any[], n = 0;
  before(async () => {
    before_ = ["build", "security"].map((name) => ActiveOptions.get<any>(name, undefined));
    // Answers with what it was asked; /slow never answers
    server = http.createServer((request: any, response: any) => {
      if (request.url === "/slow") return;
      let body = "";
      request.on("data", (d: any) => (body += d)).on("end", () => response.end([request.method, request.url, request.headers["x-a"] ?? "", body].join(" ").trim()));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = server.address().port;
  });
  after(() => {
    ["build", "security"].forEach((name, i) => ActiveOptions.set(name, before_[i]));
    server.closeAllConnections();
    server.close();
  });

  const run = async (code: () => any, build = LEVEL): Promise<string> => {
    ActiveOptions.set("build", build);
    ActiveOptions.set("security", { namespace: { myorg: { policy: { allowLocalhost: true } } } });
    const vm: any = new VirtualMachine("localhost:1", {} as any, {} as any);
    const umid = `options-${++n}`;
    vm.contractReferences = { [umid]: { tx: { $namespace: "myorg", $contract: "rates@1.0.0" }, inputs: {} } };
    try {
      return String(await vm.sandboxed(umid, async () => await code()));
    } catch (e: any) {
      return `${e.name}: ${e.message}`;
    }
  };
  const send = (...args: any[]) =>
    new Promise((done, fail) => {
      let text = "";
      http.request(...args, (r: any) => r.on("data", (d: any) => (text += d)).on("end", () => done(text))).on("error", fail).end();
    });
  const options = (more: any = {}) => ({ host: "127.0.0.1", port, path: "/x", headers: { "x-a": "1" }, ...more });
  const url = (path = "/x") => `http://127.0.0.1:${port}${path}`;
  const refused = (key: string) => `StorageAccessError: The option ${key} is not available to contracts`;

  // What a WebSocket package passes, with a connection of its own
  const own = () => ({ allowSynchronousEvents: true, protocolVersion: 13, maxPayload: 1, perMessageDeflate: {}, socketPath: undefined, hostname: undefined, defaultPort: 80, abort: {}, createConnection: () => { throw new Error("used"); } });

  it("an option Node does not know is left out, and so is createConnection", async () => {
    expect(await run(() => send(options(own())))).to.equal("GET /x 1");
    expect(await run(() => send(url("/y"), { ...own(), headers: { "x-a": ["2"] } }))).to.equal("GET /y 2");
    expect(await run(() => send(new URL(url("/y")), {}))).to.equal("GET /y");
    expect(await run(() => send(url("/y")))).to.equal("GET /y");
    expect(await run(() => fetch(url(), { abort: 1, agent: {}, headers: { "x-a": "3" } } as any).then((r) => r.text()))).to.equal("GET /x 3");
    // Below the level the call is refused
    expect(await run(() => send(options(own())), LEVEL - 1)).to.equal(refused("allowSynchronousEvents"));
  });

  it("a port that is not set is the default one", async () => {
    for (const none of ["", undefined, null]) expect(await run(() => send(options({ port: none, defaultPort: port }))), String(none)).to.equal("GET /x 1");
  });

  it("an option that changes the connection, how it is verified or how the answer is read is refused", async () => {
    const given: { [key: string]: any } = {
      agent: new http.Agent(), lookup: () => undefined, socketPath: "/tmp/x", socket: new net.Socket(), fd: 1, handle: {}, dispatcher: {}, localAddress: "127.0.0.1", localPort: 1,
      rejectUnauthorized: false, checkServerIdentity: () => undefined, ca: "x", cert: "x", key: "x", pfx: "x", ciphers: "x", minVersion: "TLSv1", secureContext: {}, session: {}, ALPNProtocols: ["x"],
      insecureHTTPParser: true, maxHeaderSize: 1, highWaterMark: 1, joinDuplicateHeaders: true, onread: {},
    };
    for (const key of Object.keys(given)) {
      for (const build of [LEVEL, LEVEL - 1]) expect(await run(() => send(options({ [key]: given[key] })), build), key).to.equal(refused(key));
      // Set to nothing, it changes nothing
      expect(await run(() => send(options({ [key]: undefined }))), key).to.equal("GET /x 1");
    }
    expect(await run(() => fetch(url(), { dispatcher: {} } as any))).to.equal(refused("dispatcher"));
  });

  it("an option that is not plain data is refused, known or not", async () => {
    let ran = 0;
    for (const key of ["path", "abort", "createConnection", "headers"]) {
      const made = Object.defineProperty(options(), key, { enumerable: true, get: () => (ran++, undefined) });
      expect(await run(() => send(made)), key).to.equal(refused(key));
    }
    class Options { host = "127.0.0.1"; port = port; }
    expect(await run(() => send(new Options()))).to.contain("not plain data");
    expect(await run(() => send(new Proxy(options(), {})))).to.contain("not plain data");
    expect(ran).to.equal(0);
  });

  it("a signal and a timeout end a request", async () => {
    const slow: { [name: string]: () => any } = {
      "http, aborted": () => { const c = new AbortController(); setTimeout(() => c.abort(), 30); return send(options({ path: "/slow", signal: c.signal })); },
      "fetch, aborted": () => { const c = new AbortController(); setTimeout(() => c.abort(), 30); return fetch(url("/slow"), { signal: c.signal }); },
      "fetch, aborted before": () => fetch(url("/slow"), { signal: AbortSignal.abort() }),
      "a Request, aborted": () => { const c = new AbortController(); setTimeout(() => c.abort(), 30); return fetch(new Request(url("/slow"), { signal: c.signal })); },
    };
    for (const name of Object.keys(slow)) expect(await run(slow[name]), name).to.match(/^AbortError/);
    expect(await run(() => fetch(url("/slow"), { signal: AbortSignal.timeout(30) }))).to.match(/^TimeoutError/);
    expect(await run(() => new Promise((done, fail) => { const r = http.get(options({ path: "/slow", timeout: 30 })); r.on("error", fail).on("timeout", () => (r.destroy(), done("timeout"))); }))).to.equal("timeout");
    // One that is not used does nothing
    expect(await run(() => fetch(url(), { signal: new AbortController().signal }).then((r) => r.text()))).to.equal("GET /x");
    expect(await run(() => fetch(url(), { signal: null }).then((r) => r.text()))).to.equal("GET /x");
  });

  it("a signal ends a fetch of a Request nothing else holds", async () => {
    require("v8").setFlagsFromString("--expose-gc");
    const collect = setInterval(require("vm").runInNewContext("gc"), 10);
    try {
      const fetched = () => { const c = new AbortController(); setTimeout(() => c.abort(), 150); return fetch(new Request(url("/slow"), { signal: c.signal })); };
      const late = new Promise((done) => setTimeout(done, 1500, "not ended"));
      expect(await Promise.race([run(fetched), late])).to.match(/^AbortError/);
    } finally {
      clearInterval(collect);
    }
  });

  it("a signal is followed without calling the contract", async () => {
    let ran = 0;
    const count = () => { ran++; };
    const patched: any = Object.assign(new AbortController().signal, { addEventListener: count, throwIfAborted: count });
    expect(await run(() => fetch(url(), { signal: patched }).then((r) => r.text()))).to.equal("GET /x");
    const like = { aborted: false, addEventListener: count, removeEventListener: count };
    const getter = Object.defineProperty(new AbortController().signal, "aborted", { get: count });
    for (const signal of [like, getter, new Proxy(new AbortController().signal, {}), Object.create(AbortSignal.prototype)])
      for (const call of [() => fetch(url(), { signal: signal as any }), () => send(options({ signal }))])
        expect(await run(call)).to.equal("StorageAccessError: A signal that is not an AbortSignal is not available to contracts");
    expect(ran).to.equal(0);
  });

  it("fetch takes a Headers, and a Request without a body", async () => {
    const text = (...args: any[]) => () => (fetch as any)(...args).then((r: any) => r.text());
    expect(await run(text(url(), { headers: new Headers({ "x-a": "4" }) }))).to.equal("GET /x 4");
    expect(await run(text(new Request(url("/z"), { headers: { "x-a": "5" } })))).to.equal("GET /z 5");
    // As fetch does it, what is given beside the Request goes over it
    expect(await run(text(new Request(url("/z")), { method: "POST", body: "b" }))).to.equal("POST /z  b");
    expect(await run(text(new Request(url("/z"), { method: "POST", body: "b" })))).to.equal("StorageAccessError: A Request with a body is not available to contracts");
    expect(await run(text(Object.create(Request.prototype)))).to.contain("not plain data");
    expect(await run(text(new Request(url("/z"))), LEVEL - 1)).to.contain("not plain data");
  });
});
