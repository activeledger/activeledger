import { expect } from "chai";
import { ActiveCrypto } from "@activeledger/activecrypto";
import "mocha";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const childProcess = require("child_process");
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { gzipSync, gunzipSync } from "zlib";
import { generateKeyPairSync } from "crypto";
import { EventEmitter } from "events";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveInterfaces } from "../packages/network/src/network/utils";
import { Host } from "../packages/network/src/network/host";
import { Home } from "../packages/network/src/network/home";
import { Locker } from "../packages/network/src/network/locker";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { HybridBans } from "../packages/network/src/network/hybridAdmin";
import { Maintain } from "../packages/network/src/network/maintain";
import { Neighbourhood } from "../packages/network/src/network/neighbourhood";

// A real Host, listening on a loopback port, with the processors faked: the
// request handler in the constructor (routing, bundling, gzip, size limits,
// response headers) is exercised over real HTTP. Everything process wide that
// the constructor touches is put back afterwards.
describe("Host HTTP listener (Activeledger)", () => {
  const iface = ActiveInterfaces as any;
  const cfgKeys = [
    "host",
    "identity",
    "neighbourhood",
    "db",
    "cpus",
    "security",
    "remote",
    "p2pStreamServer",
    "hybrid-listen",
    "proxy",
  ];

  let dir: string;
  let host: any;
  let port: number;
  let children: (EventEmitter & { pid: number; sent: any[]; stop: boolean })[];
  let saved: { [key: string]: any };
  let realFork: any;
  let realHealth: any;
  let realRemap: any;
  let realSetTimeout: any;
  const realHome = {
    reference: Home.reference,
    host: Home.host,
    left: Home.left,
    right: Home.right,
    identity: Home.identity,
    publicPem: Home.publicPem,
  };

  const freePort = (): Promise<number> =>
    new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });

  interface Reply {
    status: number;
    headers: http.IncomingHttpHeaders;
    raw: Buffer;
    text: string;
  }

  const request = (
    method: string,
    url: string,
    body?: Buffer | string,
    headers: { [k: string]: string } = {}
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path: url, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks);
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              raw,
              text: raw.toString(),
            });
          });
        }
      );
      req.on("error", reject);
      req.end(body);
    });

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-http-"));
    const pair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const identity = path.join(dir, ".identity");
    fs.writeFileSync(
      identity,
      JSON.stringify({
        prv: { pkcs8pem: pair.privateKey },
        pub: { pkcs8pem: pair.publicKey },
      })
    );

    port = await freePort();
    const config = ActiveOptions.fetch(false);
    saved = {};
    for (const key of cfgKeys) saved[key] = config[key];
    config.host = `127.0.0.1:${port}`;
    config.identity = identity;
    config.neighbourhood = [];
    config.db = {
      url: "http://127.0.0.1:1",
      database: "ledger",
      error: "error",
      event: "event",
    };
    config.cpus = 1;
    config.security = { maxRequestBytes: 4096 };
    config.remote = false;
    delete config.p2pStreamServer;
    delete config["hybrid-listen"];
    delete config.proxy;
    saved.bindingHost = iface.bindingHost;
    saved.bindingPort = iface.bindingPort;
    iface.bindingHost = undefined;
    iface.bindingPort = undefined;
    realRemap = (Neighbourhood as any).remapedAddr;
    (Neighbourhood as any).remapedAddr = undefined;

    // Fake processors in place of forked workers
    children = [];
    realFork = childProcess.fork;
    childProcess.fork = () => {
      const child: any = new EventEmitter();
      child.pid = 9000 + children.length;
      child.sent = [];
      child.stop = false;
      child.send = (m: any, cb?: any) => {
        child.sent.push(m);
        if (typeof cb === "function") cb();
        return true;
      };
      child.kill = () => true;
      children.push(child);
      return child;
    };
    realHealth = Maintain.healthTimer;
    Maintain.healthTimer = () => undefined;

    // The constructor starts a timer that re-arms itself forever
    realSetTimeout = global.setTimeout;
    (global as any).setTimeout = (fn: any, ms: any, ...a: any[]) =>
      ms === 2000 ? (0 as any) : realSetTimeout(fn, ms, ...a);
    try {
      host = new Host();
    } finally {
      global.setTimeout = realSetTimeout;
    }

    await new Promise<void>((resolve) => {
      Host.onListening = resolve;
      // Each worker reports ready; once all have, the host listens
      children[0].emit("message", { type: "ready", data: {} });
    });
  });

  after(async () => {
    Host.onListening = undefined;
    const config = ActiveOptions.fetch(false);
    for (const key of cfgKeys) {
      if (saved[key] === undefined) delete config[key];
      else config[key] = saved[key];
    }
    iface.bindingHost = saved.bindingHost;
    iface.bindingPort = saved.bindingPort;
    (Neighbourhood as any).remapedAddr = realRemap;
    childProcess.fork = realFork;
    Maintain.healthTimer = realHealth;
    Home.reference = realHome.reference;
    Home.host = realHome.host;
    Home.left = realHome.left;
    Home.right = realHome.right;
    Home.identity = realHome.identity;
    Home.publicPem = realHome.publicPem;
    // Closes the listen socket; the exit it schedules is not wanted here
    const realExit = process.exit;
    (process as any).exit = () => undefined;
    host.shutdown();
    await new Promise((r) => realSetTimeout(r, 1500));
    process.exit = realExit;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("response headers", () => {
    it("answers with the hardening headers and a JSON content type", async () => {
      const reply = await request("GET", "/a/locks/check");
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text)).to.deep.equal({ checked: true });
      expect(reply.headers["content-type"]).to.equal("application/json");
      expect(reply.headers["access-control-allow-origin"]).to.equal("*");
      expect(reply.headers["x-content-type-options"]).to.equal("nosniff");
      expect(reply.headers["x-frame-options"]).to.equal("DENY");
      expect(reply.headers["strict-transport-security"]).to.contain(
        "max-age=63072000"
      );
      expect(reply.headers["content-security-policy"]).to.contain(
        "default-src 'none'"
      );
    });

    it("answers OPTIONS with {} and the CORS allowances", async () => {
      const reply = await request("OPTIONS", "/");
      expect(reply.status).to.equal(200);
      expect(reply.text).to.equal("{}");
      expect(reply.headers["access-control-allow-methods"]).to.equal(
        "GET, POST"
      );
      expect(reply.headers["access-control-allow-headers"]).to.equal("*");
    });
  });

  describe("build notice at start", () => {
    it("names the build and the level to raise it to when below 51103", () => {
      const Host = host.constructor;
      const notice = Host.transactionIdBuildNotice(51000);
      expect(notice).to.contain("build 51000");
      expect(notice).to.contain("raise build to 51103 or later");
      expect(Host.transactionIdBuildNotice(0)).to.contain("build 0");
    });

    it("says nothing at 51103 or later", () => {
      const Host = host.constructor;
      for (const build of [51103, 51300, 51700]) expect(Host.transactionIdBuildNotice(build)).to.equal("");
    });
  });

  describe("CORS", () => {
    let savedCors: any;
    beforeEach(() => {
      savedCors = ActiveOptions.get<any>("CORS", undefined);
    });
    afterEach(() => {
      ActiveOptions.set("CORS", savedCors);
    });

    it("answers * with no Vary while CORS is the default", async () => {
      for (const value of [undefined, ["*"]]) {
        ActiveOptions.set("CORS", value);
        const reply = await request("GET", "/a/locks/check", undefined, { Origin: "https://app.example" });
        expect(reply.headers["access-control-allow-origin"]).to.equal("*");
        expect(reply.headers["vary"]).to.equal(undefined);
      }
    });

    it("echoes a listed Origin with Vary: Origin", async () => {
      ActiveOptions.set("CORS", ["https://app.example/", "https://other.example"]);
      const reply = await request("GET", "/a/locks/check", undefined, { Origin: "https://app.example" });
      expect(reply.status).to.equal(200);
      expect(reply.headers["access-control-allow-origin"]).to.equal("https://app.example");
      expect(reply.headers["vary"]).to.equal("Origin");
      const preflight = await request("OPTIONS", "/", undefined, { Origin: "https://other.example" });
      expect(preflight.headers["access-control-allow-origin"]).to.equal("https://other.example");
      expect(preflight.headers["access-control-allow-methods"]).to.equal("GET, POST");
    });

    it("allows no origin and warns at start for an empty list or one with no usable origin", async () => {
      const Host = host.constructor;
      for (const value of [[], [5, null], [""]]) {
        ActiveOptions.set("CORS", value);
        const reply = await request("GET", "/a/locks/check", undefined, { Origin: "https://app.example" });
        expect(reply.status, JSON.stringify(value)).to.equal(200);
        expect(reply.headers["access-control-allow-origin"], JSON.stringify(value)).to.equal(undefined);
        expect(reply.headers["vary"], JSON.stringify(value)).to.equal("Origin");
        const preflight = await request("OPTIONS", "/", undefined, { Origin: "https://app.example" });
        expect(preflight.headers["access-control-allow-methods"], JSON.stringify(value)).to.equal(undefined);
        expect(Host.checkCors().join(" "), JSON.stringify(value)).to.contain("CORS lists no origin");
      }
    });

    it("keeps * with no warning when the key is missing or null", async () => {
      const Host = host.constructor;
      for (const value of [undefined, null]) {
        ActiveOptions.set("CORS", value);
        const reply = await request("GET", "/a/locks/check", undefined, { Origin: "https://app.example" });
        expect(reply.headers["access-control-allow-origin"], String(value)).to.equal("*");
        expect(Host.checkCors(), String(value)).to.deep.equal([]);
      }
    });

    it("ignores entries that are not origins, with a warning, and uses the rest", async () => {
      const Host = host.constructor;
      ActiveOptions.set("CORS", [42, "https://app.example"]);
      expect(Host.checkCors()).to.deep.equal(["CORS entry 42 is not an origin and is not used"]);
      const reply = await request("GET", "/a/locks/check", undefined, { Origin: "https://app.example" });
      expect(reply.headers["access-control-allow-origin"]).to.equal("https://app.example");
      ActiveOptions.set("CORS", ["*"]);
      expect(Host.checkCors()).to.deep.equal([]);
    });

    it("sends no allowance for an Origin that is not listed, or no Origin", async () => {
      ActiveOptions.set("CORS", ["https://app.example"]);
      for (const headers of [{ Origin: "https://elsewhere.example" }, {}]) {
        const reply = await request("GET", "/a/locks/check", undefined, headers);
        expect(reply.status).to.equal(200);
        expect(reply.headers["access-control-allow-origin"]).to.equal(undefined);
        expect(reply.headers["vary"]).to.equal("Origin");
      }
      const preflight = await request("OPTIONS", "/", undefined, { Origin: "https://elsewhere.example" });
      expect(preflight.headers["access-control-allow-origin"]).to.equal(undefined);
      expect(preflight.headers["access-control-allow-methods"]).to.equal(undefined);
    });
  });

  describe("GET routing", () => {
    it("lists the held locks and the busy-lock queue", async () => {
      const stream = "L".repeat(64);
      Locker.hold([stream], "http-lock-holder");
      try {
        const reply = await request("GET", "/a/locks");
        expect(reply.status).to.equal(200);
        const body = JSON.parse(reply.text);
        expect(body.L[stream].umid).to.equal("http-lock-holder");
        expect(body.Q).to.deep.equal({ internal: [], external: [] });
      } finally {
        Locker.release([stream], "http-lock-holder");
      }
    });

    it("shows a caller that is not local or a neighbour only the umid of each queued entry", async function () {
      const ext = Object.values(os.networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address;
      if (!ext) this.skip();
      const queued = {
        running: false,
        entry: { $umid: "queued-umid", $tx: { $i: {} }, $sigs: { a: "sig" }, $remoteAddr: "10.1.2.3" },
        retry: 1,
        queuedAt: 5,
      };
      const saved = host.busyLocksQueue;
      host.busyLocksQueue = { internal: [], external: [queued] };
      try {
        const get = (from: string) =>
          new Promise<any>((resolve, reject) => {
            http
              .get({ host: from, port, path: "/a/locks" }, (res) => {
                let t = "";
                res.on("data", (c) => (t += c));
                res.on("end", () => resolve(JSON.parse(t)));
              })
              .on("error", reject);
          });
        const outside = await get(ext as string);
        expect(outside.Q).to.deep.equal({
          internal: [],
          external: [{ umid: "queued-umid", running: false, retry: 1, queuedAt: 5 }],
        });
        const local = await get("127.0.0.1");
        expect(local.Q.external[0].entry.$sigs).to.deep.equal({ a: "sig" });
      } finally {
        host.busyLocksQueue = saved;
      }
    });

    it("compresses a large response when the client accepts gzip", async () => {
      const streams = Array.from({ length: 300 }, (_, i) =>
        String(i).padStart(64, "g")
      );
      Locker.hold(streams, "http-gzip-holder");
      try {
        const reply = await request("GET", "/a/locks", undefined, {
          "Accept-Encoding": "gzip",
        });
        expect(reply.headers["content-encoding"]).to.equal("gzip");
        const body = JSON.parse(gunzipSync(reply.raw).toString());
        expect(Object.keys(body.L)).to.have.length(300);
      } finally {
        Locker.release(streams, "http-gzip-holder");
      }
    });

    it("does not bother compressing a small response", async () => {
      const reply = await request("GET", "/a/locks/check", undefined, {
        "Accept-Encoding": "gzip",
      });
      expect(reply.headers["content-encoding"]).to.equal(undefined);
      expect(JSON.parse(reply.text)).to.deep.equal({ checked: true });
    });

    it("refuses stream listings from an address that is not a neighbour", async () => {
      for (const url of ["/a/all", "/a/all/abc", "/a/umid/abc", "/other"]) {
        const reply = await request("GET", url);
        expect(reply.status, url).to.equal(403);
        expect(reply.text, url).to.equal("Forbidden");
      }
    });

    it("refuses hybrid admin routes that are not from loopback addresses only", async () => {
      // This test connects over loopback, so the guard lets it through
      const reply = await request("GET", "/a/hybrid/feeds");
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text)).to.be.an("object");
    });

    it("reports remote reload as disabled unless enabled", async () => {
      const reply = await request("GET", "/a/admin-reload");
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text)).to.deep.equal({
        status: "failed",
        message: "remote disabled",
      });
    });

    it("lets a loopback caller reload when remote is enabled", async () => {
      ActiveOptions.set("remote", true);
      let reloads = 0;
      const realReload = host.reload;
      host.reload = () => reloads++;
      const realParse = (ActiveOptions as any).parseConfig;
      (ActiveOptions as any).parseConfig = () => undefined;
      try {
        const reply = await request("GET", "/a/admin-reload");
        expect(reply.status).to.equal(200);
        expect(JSON.parse(reply.text).status).to.equal("success");
        expect(reloads).to.equal(1);
      } finally {
        host.reload = realReload;
        (ActiveOptions as any).parseConfig = realParse;
        ActiveOptions.set("remote", false);
      }
    });

    it("reports a failed reload in the body", async () => {
      ActiveOptions.set("remote", true);
      const realParse = (ActiveOptions as any).parseConfig;
      (ActiveOptions as any).parseConfig = () => {
        throw new Error("bad config.json");
      };
      try {
        const reply = await request("GET", "/a/admin-reload");
        expect(reply.status).to.equal(200);
        expect(JSON.parse(reply.text)).to.deep.equal({
          status: "failed",
          message: "bad config.json",
        });
      } finally {
        (ActiveOptions as any).parseConfig = realParse;
        ActiveOptions.set("remote", false);
      }
    });
  });

  describe("security.adminToken", () => {
    const TOKEN = "admin-token-for-tests";
    let savedSecurity: any;
    beforeEach(() => {
      savedSecurity = ActiveOptions.get<any>("security", undefined);
      ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: TOKEN });
    });
    afterEach(() => {
      ActiveOptions.set("security", savedSecurity);
    });

    it("refuses the hybrid admin routes from loopback without the token", async () => {
      for (const url of ["/a/hybrid/feeds", "/a/hybrid/list", "/a/hybrid/status"]) {
        expect((await request("GET", url)).status, url).to.equal(403);
        expect(
          (await request("GET", url, undefined, { "X-Activeledger-Admin": "wrong" })).status,
          url
        ).to.equal(403);
      }
      const ban = await request("POST", "/a/hybrid/ban", JSON.stringify({ keyHash: "x" }), {
        "Content-Type": "application/json",
      });
      expect(ban.status).to.equal(403);
    });

    it("answers the hybrid admin routes from loopback with the token", async () => {
      const reply = await request("GET", "/a/hybrid/feeds", undefined, {
        "X-Activeledger-Admin": TOKEN,
      });
      expect(reply.status).to.equal(200);
    });

    it("refuses a loopback reload without the token", async () => {
      ActiveOptions.set("remote", true);
      try {
        expect((await request("GET", "/a/admin-reload")).status).to.equal(403);
      } finally {
        ActiveOptions.set("remote", false);
      }
    });

    it("gives the status detail only with the token", async () => {
      const without = JSON.parse((await request("GET", "/a/status")).text);
      expect(without).to.not.have.property("node");
      const withToken = JSON.parse(
        (await request("GET", "/a/status", undefined, { "X-Activeledger-Admin": TOKEN })).text
      );
      expect(withToken).to.have.property("node");
    });
  });

  describe("admin routes through a proxy", () => {
    let savedSecurity: any;
    beforeEach(() => {
      savedSecurity = ActiveOptions.get<any>("security", undefined);
      ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: undefined });
    });
    afterEach(() => {
      ActiveOptions.set("security", savedSecurity);
    });

    it("answers a direct loopback call without proxy headers as before", async () => {
      expect((await request("GET", "/a/hybrid/feeds")).status).to.equal(200);
    });

    it("refuses a call with proxy headers when no token is set, naming the setting", async () => {
      for (const header of [
        "X-Forwarded-For",
        "X-Forwarded-Host",
        "X-Forwarded-Proto",
        "X-Real-IP",
        "X-Client-IP",
        "True-Client-IP",
        "CF-Connecting-IP",
        "Forwarded",
        "Via",
      ]) {
        const reply = await request("GET", "/a/hybrid/feeds", undefined, { [header]: "203.0.113.9" });
        expect(reply.status, header).to.equal(403);
        expect(reply.text, header).to.contain("security.adminToken");
      }
      const ban = await request("POST", "/a/hybrid/ban", JSON.stringify({ keyHash: "x" }), {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.9",
      });
      expect(ban.status).to.equal(403);
    });

    it("refuses a reload with proxy headers when no token is set", async () => {
      ActiveOptions.set("remote", true);
      try {
        const reply = await request("GET", "/a/admin-reload", undefined, { "X-Forwarded-For": "203.0.113.9" });
        expect(reply.status).to.equal(403);
        expect(reply.text).to.contain("security.adminToken");
      } finally {
        ActiveOptions.set("remote", false);
      }
    });

    it("gives the status detail to a direct local reader with trustedProxies set, not with proxy headers", async () => {
      ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: undefined, trustedProxies: ["127.0.0.2"] });
      expect((await request("GET", "/a/hybrid/feeds")).status).to.equal(403);
      expect(JSON.parse((await request("GET", "/a/status")).text)).to.have.property("node");
      const proxied = await request("GET", "/a/status", undefined, { "X-Forwarded-For": "203.0.113.9" });
      expect(JSON.parse(proxied.text)).to.not.have.property("node");
    });

    it("gives the /a/locks detail with X-Forwarded-For only with the token", async () => {
      const queued = {
        running: false,
        entry: { $umid: "proxied-umid", $tx: { $i: {} }, $sigs: { a: "sig" } },
        retry: 0,
        queuedAt: 1,
      };
      const saved = host.busyLocksQueue;
      host.busyLocksQueue = { internal: [], external: [queued] };
      try {
        const xff = { "X-Forwarded-For": "203.0.113.9" };
        const without = JSON.parse((await request("GET", "/a/locks", undefined, xff)).text);
        expect(without.Q.external[0]).to.deep.equal({ umid: "proxied-umid", running: false, retry: 0, queuedAt: 1 });
        ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: "proxy-token" });
        const withToken = JSON.parse(
          (await request("GET", "/a/locks", undefined, { ...xff, "X-Activeledger-Admin": "proxy-token" })).text
        );
        expect(withToken.Q.external[0].entry.$sigs).to.deep.equal({ a: "sig" });
      } finally {
        host.busyLocksQueue = saved;
      }
    });

    it("reads any /a/stream document with X-Forwarded-For only with the token", async () => {
      const body = JSON.stringify({ $streams: ["_design/x"] });
      const json = { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.9" };
      const without = await request("POST", "/a/stream", body, json);
      expect(without.status).to.equal(403);
      expect(JSON.parse(without.text)).to.equal("Request not allowed");
      ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: "proxy-token" });
      const wrong = await request("POST", "/a/stream", body, { ...json, "X-Activeledger-Admin": "nope" });
      expect(wrong.status).to.equal(403);
      const withToken = await request("POST", "/a/stream", body, { ...json, "X-Activeledger-Admin": "proxy-token" });
      expect(withToken.status).to.not.equal(403);
    });

    it("answers a call with proxy headers and the configured token", async () => {
      ActiveOptions.set("security", { ...(savedSecurity || {}), adminToken: "proxy-token" });
      const headers = { "X-Forwarded-For": "203.0.113.9", "X-Activeledger-Admin": "proxy-token" };
      expect((await request("GET", "/a/hybrid/feeds", undefined, headers)).status).to.equal(200);
    });
  });

  describe("method handling", () => {
    it("404s methods other than GET, POST and OPTIONS", async () => {
      for (const method of ["PUT", "DELETE", "PATCH"]) {
        const reply = await request(method, "/a/locks");
        expect(reply.status, method).to.equal(404);
        expect(reply.text, method).to.equal("Not Found");
      }
    });

    it("404s an unknown POST path", async () => {
      const reply = await request("POST", "/nowhere", "{}");
      expect(reply.status).to.equal(404);
    });

    it("refuses internal transactions from non-neighbours", async () => {
      const reply = await request("POST", "/a/init", "{}");
      expect(reply.status).to.equal(403);
      expect(reply.text).to.equal("Forbidden");
    });
  });

  describe("POST bodies", () => {
    const validTx = (over: any = {}) => ({
      $tx: {
        $namespace: "default",
        $contract: "onboard",
        $i: { identity: { publicKey: "x" } },
        $expire: "2000-01-01T00:00:00.000Z",
      },
      $sigs: { identity: "sig" },
      ...over,
    });

    it("rejects an expired transaction as a successful failure, not an HTTP error", async () => {
      const reply = await request("POST", "/", JSON.stringify(validTx()));
      expect(reply.status).to.equal(200);
      const body = JSON.parse(reply.text);
      expect(body.$summary.commit).to.equal(0);
      expect(body.$summary.errors[0]).to.contain("Transaction Expired");
    });

    it("inflates a gzip body announced by Content-Encoding", async () => {
      const reply = await request(
        "POST",
        "/",
        gzipSync(JSON.stringify(validTx())),
        { "Content-Encoding": "gzip" }
      );
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text).$summary.errors[0]).to.contain(
        "Transaction Expired"
      );
    });

    it("inflates a gzip body by its magic number when the header is missing", async () => {
      const reply = await request(
        "POST",
        "/",
        gzipSync(JSON.stringify(validTx()))
      );
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text).$summary.errors[0]).to.contain(
        "Transaction Expired"
      );
    });

    it("answers 400 for a body with the gzip magic number that is not gzip", async () => {
      const bad = Buffer.concat([
        Buffer.from([0x1f, 0x8b]),
        Buffer.from("this is not a gzip stream"),
      ]);
      for (const headers of [{}, { "Content-Encoding": "gzip" }]) {
        const reply = await request("POST", "/", bad, headers);
        expect(reply.status).to.equal(400);
        expect(JSON.parse(reply.text)).to.deep.equal({
          error: "Request body could not be read",
        });
      }
    });

    it("answers 400 for a wrapped Buffer body whose inner gzip is invalid", async () => {
      const wrapped = JSON.stringify({
        type: "Buffer",
        data: [0x1f, 0x8b, 1, 2, 3],
      });
      const reply = await request("POST", "/", wrapped);
      expect(reply.status).to.equal(400);
    });

    it("answers 413 and closes for a body over security.maxRequestBytes", async () => {
      const reply = await request("POST", "/", "x".repeat(5000));
      expect(reply.status).to.equal(413);
      expect(JSON.parse(reply.text)).to.deep.equal({
        error: "Request too large",
      });
      expect(reply.headers.connection).to.contain("close");
    });

    it("answers 413 for a small gzip body that inflates past the limit", async () => {
      const bomb = gzipSync(Buffer.alloc(50_000, 0x20));
      expect(bomb.length).to.be.lessThan(4096);
      const reply = await request("POST", "/", bomb, {
        "Content-Encoding": "gzip",
      });
      expect(reply.status).to.equal(413);
    });

    it("acknowledges a bundle at once and processes each part", async () => {
      const seen: any[] = [];
      const realPost = (Host as any).prototype.processEndpoints;
      // Observe, don't replace the behaviour: count what reached routing
      (host as any).processEndpoints = function (...args: any[]) {
        seen.push(args[2]);
        return realPost.apply(this, args);
      };
      try {
        const a = JSON.stringify(validTx());
        const b = JSON.stringify(validTx({ $sigs: { identity: "other" } }));
        const reply = await request("POST", "/", `${a}:$ALB:${b}`, {
          "X-Bundle": "1",
        });
        expect(reply.status).to.equal(200);
        expect(reply.text).to.equal("{}");
        await new Promise((r) => setTimeout(r, 100));
        expect(seen).to.have.length(2);
        expect(seen.map((s) => s.$sigs.identity).sort()).to.deep.equal([
          "other",
          "sig",
        ]);
      } finally {
        delete (host as any).processEndpoints;
      }
    });

    it("skips empty parts of a bundle", async () => {
      const seen: any[] = [];
      const realPost = (Host as any).prototype.processEndpoints;
      (host as any).processEndpoints = function (...args: any[]) {
        seen.push(args[2]);
        return realPost.apply(this, args);
      };
      try {
        const reply = await request(
          "POST",
          "/",
          `${JSON.stringify(validTx())}:$ALB:`,
          { "X-Bundle": "1" }
        );
        expect(reply.text).to.equal("{}");
        await new Promise((r) => setTimeout(r, 100));
        expect(seen).to.have.length(1);
      } finally {
        delete (host as any).processEndpoints;
      }
    });

    it("answers a transaction that cannot be decrypted with 500", async () => {
      const reply = await request("POST", "/", "not-encrypted", {
        "x-activeledger-encrypt": "1",
      });
      expect(reply.status).to.equal(500);
      expect(JSON.parse(reply.text)).to.equal("Decryption Error");
    });
  });

  describe("endpoint routing", () => {
    it("serves the node's status to an anonymous caller", async () => {
      const reply = await request("GET", "/a/status");
      expect(reply.status).to.equal(200);
      expect(JSON.parse(reply.text)).to.be.an("object");
    });

    it("answers a status ping from an unknown node with 403", async () => {
      const reply = await request("GET", "/a/status", undefined, {
        "X-Activeledger": "not-a-neighbour",
      });
      expect(reply.status).to.equal(403);
      expect(reply.text).to.equal("{}");
    });

    it("lists hybrids for a loopback caller", async () => {
      const reply = await request("GET", "/a/hybrid/list");
      expect(reply.status).to.equal(200);
      // No hybrids registered on a fresh node
      expect(JSON.parse(reply.text)).to.deep.equal([]);
    });

    describe("hybrid ban / unban", () => {
      const realBans = Host.hybridBans;
      const hash = "ab".repeat(32);
      before(() => {
        Host.hybridBans = new HybridBans(path.join(dir, "bans.json"));
      });
      after(() => {
        Host.hybridBans = realBans;
      });

      it("bans a key hash and unbans it again", async () => {
        const ban = await request("POST", "/a/hybrid/ban", JSON.stringify({ keyHash: hash }));
        expect(ban.status).to.equal(200);
        expect(JSON.parse(ban.text)).to.deep.equal({ ok: true });
        expect(Host.hybridBans.set().has(hash)).to.equal(true);

        const unban = await request("POST", "/a/hybrid/unban", JSON.stringify({ keyHash: hash }));
        expect(unban.status).to.equal(200);
        expect(Host.hybridBans.set().has(hash)).to.equal(false);
      });

      it("ends the banned key's open feeds at once and leaves the others", async () => {
        const closed: string[] = [];
        const mine = { keyHash: hash, since: "", connectedAt: Date.now(), close: () => closed.push("mine") };
        const other = { keyHash: "cd".repeat(32), since: "", connectedAt: Date.now(), close: () => closed.push("other") };
        host.hybridFeeds.add(mine);
        host.hybridFeeds.add(other);
        try {
          const ban = await request("POST", "/a/hybrid/ban", JSON.stringify({ keyHash: hash }));
          expect(ban.status).to.equal(200);
          expect(closed).to.deep.equal(["mine"]);
        } finally {
          host.hybridFeeds.delete(mine);
          host.hybridFeeds.delete(other);
          Host.hybridBans.unban(hash);
        }
      });

      it("answers 400 for something that is not a key hash", async () => {
        for (const url of ["/a/hybrid/ban", "/a/hybrid/unban"]) {
          const reply = await request("POST", url, JSON.stringify({ keyHash: "short" }));
          expect(reply.status, url).to.equal(400);
          expect(JSON.parse(reply.text), url).to.deep.equal({
            error: "unknown or invalid key hash",
          });
        }
      });
    });

    it("reads streams through /a/stream and refuses volatile ones with 403", async () => {
      const reply = await request(
        "POST",
        "/a/stream",
        JSON.stringify({ $streams: ["abc:volatile"] })
      );
      expect(reply.status).to.equal(403);
      expect(JSON.parse(reply.text)).to.equal("Request not allowed");
    });

    const postFrom = (from: string, text: string) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request(
          { host: from, port, path: "/a/stream", method: "POST", headers: { "content-type": "application/json" } },
          (res) => {
            let t = "";
            res.on("data", (c) => (t += c));
            res.on("end", () => resolve({ status: res.statusCode as number, text: t }));
          }
        );
        req.on("error", reject);
        req.end(text);
      });
    const outsideAddress = () =>
      Object.values(os.networkInterfaces())
        .flat()
        .find((i) => i && i.family === "IPv4" && !i.internal)?.address;

    it("serves /a/stream only stream ids to a caller that is not local or a neighbour", async function () {
      const ext = outsideAddress();
      if (!ext) this.skip();
      for (const body of [
        { $streams: ["abc:other"] },
        { $streams: ["_design/x"] },
        { $streams: ["abc", "_local/x"] },
        { $stream: "_x:umid", $rev: "1-a" },
      ]) {
        const reply = await postFrom(ext as string, JSON.stringify(body));
        expect(reply.status, JSON.stringify(body)).to.equal(403);
        expect(JSON.parse(reply.text)).to.equal("Request not allowed");
      }
    });

    it("serves /a/stream any document id to a caller on this machine", async () => {
      const reply = await postFrom("127.0.0.1", JSON.stringify({ $streams: ["_design/x"] }));
      expect(reply.status).to.not.equal(403);
    });

    it("answers /a/stream 400 for a body that is not an object, or ids that are not strings", async function () {
      const ext = outsideAddress();
      for (const from of ["127.0.0.1", ...(ext ? [ext] : [])]) {
        for (const text of ["null", "[1]", "5", '{"$streams":"abc"}', '{"$streams":[1]}', '{"$stream":{"a":1}}']) {
          const reply = await postFrom(from, text);
          expect(reply.status, `${from} ${text}`).to.equal(400);
        }
      }
    });
  });

  describe("response writing", () => {
    // A request routed straight at processEndpoints with a fake response
    const route = (
      status: Promise<any>,
      extra: { from?: string; body?: any; noRes?: boolean } = {}
    ) => {
      const real = Endpoints.status;
      Endpoints.status = (() => status) as any;
      const out: any = { headers: {}, ended: undefined };
      const res: any = {
        writable: true,
        cork: (fn: () => void) => fn(),
        writeStatus: (s: string) => (out.status = s),
        writeHeader: (k: string, v: string) => (out.headers[k] = v),
        end: (b: any) => (out.ended = b),
      };
      host.processEndpoints(
        {
          headers: {},
          method: "GET",
          url: "/a/status",
          connection: { remoteAddress: "127.0.0.1" },
        },
        extra.noRes ? null : res,
        extra.body,
        extra.from
      );
      Endpoints.status = real;
      return new Promise<any>((resolve) => setImmediate(() => resolve(out)));
    };

    it("encrypts the content for the neighbour that asked, when the endpoint says to", async () => {
      const real = host.neighbourhood.get;
      const asked: string[] = [];
      host.neighbourhood.get = (ref?: string) => {
        if (ref === undefined) return real.call(host.neighbourhood);
        asked.push(ref);
        return {
          encryptKnock: (data: string, flag: boolean) =>
            `enc(${data},${flag})`,
        };
      };
      try {
        const out = await route(
          Promise.resolve({ statusCode: 200, content: { $encrypt: true, a: 1 } }),
          { from: "neighbour-1" }
        );
        expect(asked).to.deep.equal(["neighbour-1"]);
        expect(JSON.parse(out.ended)).to.deep.equal({
          $packet: 'enc({"$encrypt":true,"a":1},true)',
          $enc: true,
        });
      } finally {
        host.neighbourhood.get = real;
      }
    });

    it("writes the exact JSON of the content on the plain HTTP path", async () => {
      const content = { $umid: "u1", a: [1, "two", { three: 3 }], b: null };
      const out = await route(Promise.resolve({ statusCode: 200, content }));
      expect(out.status).to.equal("200");
      expect(out.ended).to.equal(JSON.stringify(content));
    });

    it("writes the exact JSON of the encrypted packet on the HTTP path", async () => {
      const real = host.neighbourhood.get;
      host.neighbourhood.get = (ref?: string) =>
        ref === undefined
          ? real.call(host.neighbourhood)
          : { encryptKnock: (d: string) => `enc(${d})` };
      try {
        const out = await route(
          Promise.resolve({ statusCode: 200, content: { $encrypt: true, a: 1 } }),
          { from: "neighbour-1" }
        );
        expect(out.ended).to.equal(
          JSON.stringify({ $packet: 'enc({"$encrypt":true,"a":1})', $enc: true })
        );
      } finally {
        host.neighbourhood.get = real;
      }
    });

    it("answers 500 when a GET route fails before it has a response", async () => {
      const real = host.storeView;
      host.storeView = { handle: () => Promise.reject(new Error("no view")) };
      try {
        const reply = await request("GET", "/a/storeview/info");
        expect(reply.status).to.equal(500);
      } finally {
        host.storeView = real;
      }
    });

    it("writes nothing when the client has gone by the time the answer is compressed", async () => {
      let wrote = 0;
      const res: any = { writable: true, cork: () => wrote++ };
      const writing = host.writeResponse(res, 200, "x".repeat(64 * 1024), "gzip");
      res.writable = false;
      await writing;
      expect(wrote).to.equal(0);
    });

    it("does not stringify the response of a P2P frame, which has no connection to write to", async () => {
      const content = { $umid: "p2p-1", $nodes: { n: { vote: true } } };
      const realStringify = JSON.stringify;
      const realWrite = host.writeResponse;
      let stringified = 0;
      let written = 0;
      JSON.stringify = ((value: any, ...rest: any[]) => {
        if (value === content) stringified++;
        return (realStringify as any)(value, ...rest);
      }) as any;
      host.writeResponse = () => {
        written++;
      };
      try {
        await route(Promise.resolve({ statusCode: 200, content }), {
          noRes: true,
        });
      } finally {
        JSON.stringify = realStringify;
        host.writeResponse = realWrite;
      }
      expect(stringified).to.equal(0);
      expect(written).to.equal(0);
    });

    it("still runs the $encrypt branch for a P2P frame, before skipping the write", async () => {
      const real = host.neighbourhood.get;
      const asked: string[] = [];
      host.neighbourhood.get = (ref?: string) => {
        if (ref === undefined) return real.call(host.neighbourhood);
        asked.push(ref);
        return { encryptKnock: () => "enc" };
      };
      try {
        await route(
          Promise.resolve({ statusCode: 200, content: { $encrypt: true } }),
          { from: "neighbour-9", noRes: true }
        );
      } finally {
        host.neighbourhood.get = real;
      }
      expect(asked).to.deep.equal(["neighbour-9"]);
    });

    it("does not stringify for a response that is no longer writable (X-Bundle parts after the early {})", async () => {
      const content = { $umid: "bundle-1" };
      const realStringify = JSON.stringify;
      let stringified = 0;
      JSON.stringify = ((value: any, ...rest: any[]) => {
        if (value === content) stringified++;
        return (realStringify as any)(value, ...rest);
      }) as any;
      const out: any = { wrote: 0 };
      const res: any = {
        writable: false,
        cork: () => out.wrote++,
        writeStatus: () => out.wrote++,
        writeHeader: () => out.wrote++,
        end: () => out.wrote++,
      };
      const real = Endpoints.status;
      Endpoints.status = (() =>
        Promise.resolve({ statusCode: 200, content })) as any;
      try {
        host.processEndpoints(
          {
            headers: {},
            method: "GET",
            url: "/a/status",
            connection: { remoteAddress: "127.0.0.1" },
          },
          res
        );
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        Endpoints.status = real;
        JSON.stringify = realStringify;
      }
      expect(stringified).to.equal(0);
      expect(out.wrote).to.equal(0);
    });

    it("still stringifies once, and writes, when there is a connection", async () => {
      const content = { $umid: "http-1" };
      const realStringify = JSON.stringify;
      let stringified = 0;
      JSON.stringify = ((value: any, ...rest: any[]) => {
        if (value === content) stringified++;
        return (realStringify as any)(value, ...rest);
      }) as any;
      let out: any;
      try {
        out = await route(Promise.resolve({ statusCode: 200, content }));
      } finally {
        JSON.stringify = realStringify;
      }
      expect(stringified).to.equal(1);
      expect(out.ended).to.equal(realStringify(content));
    });

    it("leaves the content readable when it asks for encryption but nobody is to receive it", async () => {
      const out = await route(
        Promise.resolve({ statusCode: 200, content: { $encrypt: true, a: 1 } })
      );
      expect(JSON.parse(out.ended)).to.deep.equal({ $encrypt: true, a: 1 });
    });

    it("answers with the status and message an endpoint failed with", async () => {
      const out = await route(
        Promise.reject({ statusCode: 418, content: "short and stout" })
      );
      expect(out.status).to.equal("418");
      expect(JSON.parse(out.ended)).to.equal("short and stout");
    });

    it("answers 500 with a generic message when an endpoint fails without saying why", async () => {
      const out = await route(Promise.reject(new Error("internal detail")));
      expect(out.status).to.equal("500");
      expect(JSON.parse(out.ended)).to.equal("Something has gone wrong");
      expect(out.ended).to.not.contain("internal detail");
    });

    it("answers an empty body as {}", async () => {
      const out = await route(Promise.resolve({ statusCode: 204 }));
      expect(out.status).to.equal("204");
      expect(out.ended).to.equal("{}");
    });

    it("writes nothing to a connection that has gone", async () => {
      const calls: string[] = [];
      const res: any = {
        writable: false,
        cork: () => calls.push("cork"),
        writeStatus: () => calls.push("status"),
      };
      await host.writeResponse(res, 200, "{}", "");
      await host.writeResponse(null, 200, "{}", "");
      expect(calls).to.deep.equal([]);
    });

    it("writes the status and headers but no body for empty content", async () => {
      const out: any = { headers: {} };
      const res: any = {
        writable: true,
        cork: (fn: () => void) => fn(),
        writeStatus: (s: string) => (out.status = s),
        writeHeader: (k: string, v: string) => (out.headers[k] = v),
        end: () => (out.ended = true),
      };
      await host.writeResponse(res, 404, "", "gzip");
      expect(out.status).to.equal("404");
      expect(out.headers["Content-Type"]).to.equal(undefined);
      expect(out.ended).to.equal(undefined);
    });
  });

  describe("messages from the processors", () => {
    const message = (child: any, m: any) => child.emit("message", m);
    const resolved: any[] = [];
    let realTimers: any;
    let timers: { fn: () => void; ms: number }[];
    let realRepair: any;
    let repaired: string[];

    const addPending = (umid: string, over: any = {}) => {
      const entry: any = { $umid: umid, $tx: {}, $nodes: {}, ...over };
      host.processPending[umid] = {
        entry,
        pid: children[0].pid,
        finished: false,
        responded: false,
        resolve: (r: any) => resolved.push({ umid, r }),
        reject: () => undefined,
      };
      return entry;
    };

    beforeEach(() => {
      resolved.length = 0;
      timers = [];
      realTimers = global.setTimeout;
      (global as any).setTimeout = (fn: () => void, ms: number) => (
        timers.push({ fn, ms }), 0 as any
      );
      repaired = [];
      realRepair = Endpoints.repairHistoryAfterCommit;
      Endpoints.repairHistoryAfterCommit = (async (_h: any, umid: string) => {
        repaired.push(umid);
      }) as any;
    });
    afterEach(() => {
      global.setTimeout = realTimers;
      Endpoints.repairHistoryAfterCommit = realRepair;
      for (const k of Object.keys(host.processPending)) {
        delete host.processPending[k];
      }
    });

    it("answers the client with the entry, merged with the processor's, when a tx failed", () => {
      const entry = addPending("m-fail");
      message(children[0], {
        type: "failed",
        data: {
          umid: "m-fail",
          nodes: { me: { vote: false, error: "nope" } },
          entry: { $summary: { total: 1 } },
        },
      });
      expect(resolved).to.have.length(1);
      expect(resolved[0].r.status).to.equal(200);
      expect(resolved[0].r.data.$summary).to.deep.equal({ total: 1 });
      // The node votes were merged into the pending entry first
      expect(entry.$nodes.me.error).to.equal("nope");
    });

    it("answers with the pending entry alone when a failure carries no entry", () => {
      const entry = addPending("m-fail2");
      message(children[0], { type: "failed", data: { umid: "m-fail2" } });
      expect(resolved[0].r.data).to.equal(entry);
    });

    it("ignores a failure for a transaction it no longer holds", () => {
      message(children[0], { type: "failed", data: { umid: "m-gone" } });
      expect(resolved).to.have.length(0);
    });

    it("answers with the outcome and checks for a history gap on commit", () => {
      addPending("m-commit");
      message(children[0], {
        type: "commited",
        data: {
          umid: "m-commit",
          nodes: { me: { vote: true, commit: true } },
          entry: { $summary: { commit: 1 } },
        },
      });
      expect(resolved[0].r.status).to.equal(200);
      expect(resolved[0].r.data.$summary).to.deep.equal({ commit: 1 });
      expect(resolved[0].r.data.$nodes.me.commit).to.equal(true);
      expect(repaired).to.deep.equal(["m-commit"]);
    });

    it("notes a transaction's first id when it commits one that was given a new id, on the entry node too", () => {
      const noted: any[] = [];
      const real = host.rememberResent;
      const realReference = host.reference;
      host.reference = "me";
      host.rememberResent = (...a: any[]) => noted.push(a);
      const commit = (umid: string) =>
        message(children[0], { type: "commited", data: { umid, nodes: { me: { vote: true, commit: true } }, entry: { $summary: { commit: 1 } } } });
      try {
        addPending("m-r1", { $replaces: "c".repeat(64), $origin: "elsewhere", $tx: { $expire: "2999-01-01T00:00:00.000Z" } });
        commit("m-r1");
        addPending("m-r2", { $replaces: "d".repeat(64), $origin: host.reference });
        commit("m-r2");
        addPending("m-r3", { $origin: "elsewhere" });
        commit("m-r3");
      } finally {
        host.rememberResent = real;
        host.reference = realReference;
      }
      expect(noted.map((n) => n[1])).to.deep.equal(["m-r1", "m-r2"]);
      expect(noted[0]).to.deep.equal(["c".repeat(64), "m-r1", "2999-01-01T00:00:00.000Z", true]);
    });

    it("notes what it has just committed, and only that", () => {
      const noted: string[] = [];
      const realReference = host.reference;
      host.reference = "me";
      host.noteCommitted = (entry: any) => noted.push(entry.$umid);
      try {
        for (const [umid, vote] of [
          ["m-n1", { vote: true, commit: true }],
          ["m-n2", { vote: false, commit: false, error: "position" }],
          ["m-n3", { vote: true, commit: false }],
          ["m-n4", { vote: true, commit: true, error: "x" }],
        ] as [string, any][]) {
          addPending(umid, { $origin: "elsewhere" });
          message(children[0], { type: "commited", data: { umid, nodes: { me: vote }, entry: {} } });
        }
      } finally {
        delete host.noteCommitted;
        host.reference = realReference;
      }
      expect(noted).to.deep.equal(["m-n1"]);
    });

    it("counts a transaction as committed or refused by this node's own result, one not decided yet as neither, and none as failed", () => {
      const realReference = host.reference;
      host.reference = "me";
      const counted = (umid: string, nodes: any): any => {
        const before = host.txCounters.summary().sinceStart;
        addPending(umid, { $origin: "elsewhere" });
        message(children[0], { type: "commited", data: { umid, nodes, entry: {} } });
        const after = host.txCounters.summary().sinceStart;
        return [after.committed - before.committed, after.refused - before.refused, after.failed - before.failed];
      };
      try {
        expect(counted("m-c1", { me: { vote: true, commit: true } })).to.deep.equal([1, 0, 0]);
        // How a processor reports a transaction this node refused. Updaters already installed roll back on `failed`
        expect(counted("m-c2", { me: { vote: false, commit: false, error: "Vote Failure" } })).to.deep.equal([0, 1, 0]);
        expect(counted("m-c3", { me: { vote: true, commit: false, error: "Failed Commit Transaction" } })).to.deep.equal([0, 1, 0]);
        // Why, when the worker says; the counts above are as without it
        const reasons = () => host.txCounters.summary().reasons.sinceStart;
        const { state, other } = reasons();
        addPending("m-c6", { $origin: "elsewhere" });
        for (let i = 0; i < 2; i++) message(children[0], { type: "commited", data: { umid: "m-c6", reason: "state", nodes: { me: { vote: false, commit: false, error: "Input Stream Position Incorrect" } } } });
        expect(counted("m-c7", { me: { vote: false, commit: false, error: "x" } })).to.deep.equal([0, 1, 0]);
        expect([reasons().state - state, reasons().other - other]).to.deep.equal([1, 1]);
        // Another node's error is not this node's result
        expect(counted("m-c4", { me: { vote: true, commit: true }, other: { vote: false, commit: false, error: "x" } })).to.deep.equal([1, 0, 0]);
        // Voted, with no result yet
        expect(counted("m-c5", { me: { vote: true, commit: false } })).to.deep.equal([0, 0, 0]);
      } finally {
        host.reference = realReference;
      }
    });

    it("counts a transaction once, and gives it to Live once, when its processor reports it twice", () => {
      const realReference = host.reference;
      const realLive = host.live;
      const given: string[] = [];
      host.reference = "me";
      host.live = { refused: (umid: string) => given.push(umid) };
      const refused = { vote: false, commit: false, error: "Input Stream Position Incorrect" };
      const committed = { vote: true, commit: true };
      const say = (umid: string, me: any) => message(children[0], { type: "commited", data: { umid, nodes: { me } } });
      const counted = (umid: string, first: any, second: any, between = () => {}): any => {
        const before = host.txCounters.summary().sinceStart;
        addPending(umid, { $origin: "elsewhere" });
        say(umid, first);
        between();
        say(umid, second);
        const after = host.txCounters.summary().sinceStart;
        return [after.committed - before.committed, after.refused - before.refused];
      };
      try {
        expect(counted("m-t1", refused, refused)).to.deep.equal([0, 1]);
        expect(counted("m-t2", committed, committed)).to.deep.equal([1, 0]);
        // The first result stands
        expect(counted("m-t3", committed, { ...committed, error: "after the write" })).to.deep.equal([1, 0]);
        // A vote alone is not a result
        expect(counted("m-t4", { vote: true, commit: false }, committed)).to.deep.equal([1, 0]);
        expect(counted("m-t5", { vote: true, commit: false }, refused)).to.deep.equal([0, 1]);
        // Also when only this node's answer is kept by then
        expect(counted("m-t6", refused, refused, () => host.keepVoteOnly("m-t6"))).to.deep.equal([0, 1]);
      } finally {
        host.live = realLive;
        host.reference = realReference;
      }
      expect(given).to.deep.equal(["m-t1", "m-t5", "m-t6"]);
    });

    it("gives Live a transaction this node refused, by its id and error code alone, and no other", () => {
      const realReference = host.reference;
      const realLive = host.live;
      const given: any[] = [];
      host.reference = "me";
      host.live = { refused: (...a: any[]) => given.push(a) };
      const end = (umid: string, me: any, code?: number) => {
        addPending(umid, { $origin: "elsewhere" });
        message(children[0], { type: "commited", data: { umid, nodes: { me }, ...(code ? { code } : {}) } });
      };
      try {
        end("m-l1", { vote: true, commit: true });
        end("m-l2", { vote: false, commit: false, error: "Vote Failure - text-not-for-output" }, 1505);
        end("m-l3", { vote: false, commit: false, error: "Init Contract Error" });
        end("m-l4", { vote: true, commit: false });
      } finally {
        host.live = realLive;
        host.reference = realReference;
      }
      expect(given).to.deep.equal([["m-l2", 1505], ["m-l3", undefined]]);
    });

    it("notes a first id only when it is in the right form, this node committed the transaction, and (at the build that makes it the hash of $tx) it is that hash", () => {
      const noted: any[] = [];
      const real = host.rememberResent;
      const realBuild = ActiveOptions.get<number>("build", 0);
      const realReference = host.reference;
      host.reference = "me";
      host.rememberResent = (...a: any[]) => noted.push(a[1]);
      const $tx = { $namespace: "ns", $contract: "c", $expire: "2999-01-01T00:00:00.000Z" };
      const hashOfTx = ActiveCrypto.Hash.getHash(JSON.stringify($tx));
      const commit = (umid: string, vote: any = { vote: true, commit: true }) =>
        message(children[0], { type: "commited", data: { umid, nodes: { me: vote }, entry: { $summary: { commit: 1 } } } });
      try {
        ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD);
        addPending("m-f1", { $replaces: "not an id", $origin: "elsewhere", $tx });
        commit("m-f1");
        addPending("m-f2", { $replaces: "a".repeat(64), $origin: "elsewhere", $tx });
        commit("m-f2");
        addPending("m-f3", { $replaces: hashOfTx, $origin: "elsewhere", $tx });
        commit("m-f3", { vote: false, commit: true, error: "position" });
        addPending("m-f4", { $replaces: hashOfTx, $origin: "elsewhere", $tx });
        commit("m-f4");
        ActiveOptions.set("build", ActiveCrypto.TransactionId.BUILD - 1);
        addPending("m-f5", { $replaces: "b".repeat(64), $origin: "elsewhere", $tx });
        commit("m-f5");
      } finally {
        host.rememberResent = real;
        host.reference = realReference;
        ActiveOptions.set("build", realBuild);
      }
      expect(noted).to.deep.equal(["m-f4", "m-f5"]);
    });

    it("broadcasts the commit before it answers, when the worker sent the two as one", () => {
      const order: string[] = [];
      const entry = addPending("m-merged");
      const real = host.broadcast;
      host.broadcast = (...a: any[]) => order.push(`broadcast ${a.join(",")}`);
      entry.$revs = undefined;
      try {
        message(children[0], {
          type: "commited",
          data: {
            umid: "m-merged",
            broadcast: true,
            revs: { $i: { a: 1 } },
            nodes: { me: { vote: true, commit: true } },
            entry: { $summary: { commit: 1 } },
          },
        });
        order.push(`answered ${resolved.length}`);
      } finally {
        host.broadcast = real;
      }
      expect(order).to.deep.equal(["broadcast m-merged,false", "answered 1"]);
      expect(entry.$revs).to.deep.equal({ $i: { a: 1 }, $o: {} });
    });

    it("does not broadcast for a commit message that does not ask for it", () => {
      addPending("m-plain");
      const calls: any[] = [];
      const real = host.broadcast;
      host.broadcast = (...a: any[]) => calls.push(a);
      try {
        message(children[0], { type: "commited", data: { umid: "m-plain", nodes: {}, entry: {} } });
      } finally {
        host.broadcast = real;
      }
      expect(calls).to.deep.equal([]);
    });

    it("keeps an early update's votes out of the entry", () => {
      const entry = addPending("m-early");
      message(children[0], {
        type: "broadcast",
        data: {
          umid: "m-early",
          early: true,
          nodes: { me: { vote: true } },
        },
      });
      expect(entry.$nodes).to.deep.equal({});
    });

    it("adopts revisions once, filling the missing sides", () => {
      const entry = addPending("m-revs");
      message(children[0], {
        type: "broadcast",
        data: { umid: "m-revs", revs: { $i: { a: { _rev: 1 } } } },
      });
      expect(entry.$revs).to.deep.equal({ $i: { a: { _rev: 1 } }, $o: {} });
      message(children[0], {
        type: "broadcast",
        data: { umid: "m-revs", revs: { $o: { b: { _rev: 2 } } } },
      });
      // Already has revs, not replaced
      expect(entry.$revs.$o).to.deep.equal({});
    });

    it("broadcasts when a processor asks", () => {
      const calls: any[] = [];
      const real = host.broadcast;
      host.broadcast = (...a: any[]) => calls.push(a);
      try {
        message(children[0], {
          type: "broadcast",
          data: { umid: "m-bc", early: true },
        });
      } finally {
        host.broadcast = real;
      }
      expect(calls).to.deep.equal([["m-bc", true]]);
    });

    it("hands contract data and versions to every processor", () => {
      for (const type of ["contractData", "contractLatestVersion"]) {
        const m = { type, data: { umid: "none" } };
        const counts = children.map((c) => c.sent.length);
        message(children[0], m);
        host.processors.forEach((p: any) => {
          expect(p.sent[p.sent.length - 1], type).to.equal(m);
        });
        // The standby has not processed anything, so it is not told
        expect(children[children.length - 1].sent.length).to.equal(
          counts[counts.length - 1]
        );
      }
    });

    it("tells the client what the processor knew when a rejection was unhandled but recoverable", () => {
      addPending("m-rej");
      message(children[0], {
        type: "unhandledrejection",
        data: { umid: "m-rej", recoverable: true, entry: { x: 1 } },
      });
      expect(resolved).to.have.length(1);
      expect(resolved[0].r.data.x).to.equal(1);
      expect(children[0].stop).to.equal(false);
    });

    it("replaces a processor that crashed, then retires it gracefully", () => {
      const before = children.length;
      const standby = host.standbyProcess;
      const orphan = addPending("m-orphan");
      orphan.$nodes = { me: { vote: true } };
      host.reference = "me";
      message(children[0], {
        type: "unhandledrejection",
        data: { umid: "m-orphan", recoverable: false, entry: {} },
      });

      // The pending tx was answered, the processor stopped taking work and
      // the standby moved into rotation with a fresh standby behind it
      expect(resolved).to.have.length(1);
      expect(children[0].stop).to.equal(true);
      expect(host.processors).to.include(standby);
      expect(host.standbyProcess).to.not.equal(standby);
      expect(children.length).to.equal(before + 1);

      // The new standby is sent its setup after a second
      const setupTimer = timers.find((t) => t.ms === 1000)!;
      setupTimer.fn();
      expect(host.standbyProcess.sent[0].type).to.equal("setup");

      // After the grace period what is still in the dead processor is
      // answered with a thread error, then the process is killed.
      resolved.length = 0;
      const grace = timers.find((t) => t.ms === 7 * 60 * 1000)!;
      grace.fn();
      expect(resolved).to.have.length(1);
      expect(resolved[0].r.data.$nodes.me.error).to.equal(
        "(Contract Thread Error) Unknown - Try Again"
      );
      let killed = false;
      children[0].kill = (() => (killed = true)) as any;
      timers.find((t) => t.ms === 2500)!.fn();
      expect(killed).to.equal(true);
      expect(host.processors.some((p: any) => p.pid === children[0].pid)).to.equal(
        false
      );

      // Put the pool back as it was for the tests that follow
      host.processors.splice(host.processors.indexOf(standby), 1);
      host.processors.unshift(children[0]);
      children[0].stop = false;
    });

    // Each forked processor can be unloaded once, so these use their own
    const crashable = () => {
      const proc = host.createProcessor(1);
      const standby = host.standbyProcess;
      const before = children.length;
      return {
        proc,
        before,
        restore: () => {
          host.processors.splice(host.processors.indexOf(standby), 1);
        },
      };
    };

    it("only replaces a crashed processor once", () => {
      const { proc, before, restore } = crashable();
      message(proc, { type: "memory", data: { rss: 3 * 1024 * 1024 } });
      message(proc, { type: "memory", data: { rss: 3 * 1024 * 1024 } });
      expect(proc.stop).to.equal(true);
      expect(children.length).to.equal(before + 1);
      restore();
    });

    it("replaces a processor whose process errors", () => {
      const { proc, before, restore } = crashable();
      proc.emit("error", new Error("spawn failed"));
      expect(proc.stop).to.equal(true);
      expect(children.length).to.equal(before + 1);
      restore();
    });

    it("replaces a processor that ended, and answers what it was given", async () => {
      const { proc, before, restore } = crashable();
      const entry: any = { $umid: "ended-1" };
      let answered: any;
      host.processPending["ended-1"] = { entry, pid: proc.pid, finished: false, resolve: (r: any) => (answered = r) };
      try {
        proc.emit("exit", 1, null);
        timers[timers.length - 1].fn();
        expect(proc.stop).to.equal(true);
        expect(children.length).to.equal(before + 1);
        expect(answered.data.$nodes[host.reference].error).to.match(/Contract Thread Error/);
      } finally {
        delete host.processPending["ended-1"];
        restore();
      }
    });

    it("replaces nothing for a processor that ended while the node is stopping", async () => {
      const { proc, before } = crashable();
      host.shuttingDown = true;
      try {
        proc.emit("exit", null, "SIGTERM");
        timers[timers.length - 1].fn();
        expect(children.length).to.equal(before);
      } finally {
        host.shuttingDown = false;
      }
    });

    it("carries on after a processor message it cannot handle", () => {
      const { proc } = crashable();
      expect(() => proc.emit("message", { type: "failed" })).to.not.throw();
    });

    it("logs and counts what is left unhandled in the host process", () => {
      const added: { [name: string]: (reason: any) => void } = {};
      const on = process.on;
      (process as any).on = (name: string, fn: any) => (added[name] = fn);
      const before = host.unhandledRejections;
      try {
        host.watchUnhandled();
      } finally {
        (process as any).on = on;
      }
      expect(Object.keys(added)).to.deep.equal(["unhandledRejection", "uncaughtExceptionMonitor"]);
      added.unhandledRejection(undefined);
      expect(host.unhandledRejections).to.equal(before + 1);
    });

    it("takes a wrapped body only when its data is a list of bytes", async () => {
      const text = '{"type":"Buffer","data":{"length":1000000}}';
      expect(await host.makeSureNotBuffer(Buffer.from(text))).to.equal(text);
      const wrapped = { type: "Buffer", data: { length: 1000000 } };
      expect(await host.makeSureNotBuffer(wrapped)).to.equal(wrapped);
      expect(await (Endpoints as any).makeSureNotBuffer(wrapped)).to.equal(wrapped);
    });

    it("counts a rejection a worker put down to no transaction, for the node's status", () => {
      const before = host.unattributedRejections;
      message(children[0], { type: "unattributedRejection", data: { umid: null } });
      message(children[0], { type: "unattributedRejection", data: { umid: "finished" } });
      expect(host.unattributedRejections).to.equal(before + 2);
    });

    it("logs, and carries on, for a message type it does not know", () => {
      expect(() =>
        message(children[0], { type: "mystery", data: { umid: "x" } })
      ).to.not.throw();
    });

    it("does not listen a second time when another worker reports ready", () => {
      let listens = 0;
      const real = host.api.listen;
      host.api.listen = () => listens++;
      try {
        message(children[0], { type: "ready", data: {} });
      } finally {
        host.api.listen = real;
      }
      expect(listens).to.equal(0);
    });
  });

  describe("reload", () => {
    it("tells every processor, including the standby, to reload", async () => {
      const real = ActiveOptions.extendConfig;
      ActiveOptions.extendConfig = (async () => ({})) as any;
      try {
        host.reload();
        await new Promise((r) => setImmediate(r));
      } finally {
        ActiveOptions.extendConfig = real;
      }
      for (const p of [...host.processors, host.standbyProcess]) {
        const last = p.sent[p.sent.length - 1];
        expect(last.type).to.equal("reload");
        expect(last.data.reference).to.equal(Home.reference);
        expect(last.data.security).to.deep.equal(ActiveOptions.get<any>("security", {}));
      }
    });

    it("survives the config failing to load", async () => {
      const real = ActiveOptions.extendConfig;
      ActiveOptions.extendConfig = (async () => {
        throw new Error("unreadable");
      }) as any;
      try {
        host.reload();
        await new Promise((r) => setImmediate(r));
      } finally {
        ActiveOptions.extendConfig = real;
      }
    });
  });
});
