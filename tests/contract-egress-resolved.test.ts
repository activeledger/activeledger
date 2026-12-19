import { expect } from "chai";
import "mocha";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as tls from "tls";
// The module object itself (net reads lookup from it), not an import namespace copy
const dns = require("dns");
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveRequest, StorageAccessError } from "@activeledger/activeutilities";
import { runSandboxed } from "../packages/protocol/src/protocol/sandbox";

// A contract's connection to a name is checked by the address the name
// resolves to as well: a name for this machine is refused like localhost
// is, under the same allowLocalhost and allow list rules. And with
// security.contractEgress.verifyTls the HTTP toolkit checks certificates.
describe("Contract egress: resolved addresses and TLS (Activeprotocol)", () => {
  const ALIAS = "alias-of-this-machine.test";
  // Resolves to an address elsewhere and to this machine
  const MIXED = "mixed-addresses.test";
  let svc: http.Server;
  let svcPort = 0;
  let seen: string[] = [];
  const original = dns.lookup;

  before(async () => {
    // The alias resolves to this machine, as a hosts file entry would make it
    (dns as any).lookup = function (host: string, options: any, callback: any) {
      if (host !== ALIAS && host !== MIXED) return (original as any).apply(this, arguments);
      if (typeof options === "function") callback = options, options = {};
      const list =
        host === MIXED
          ? [{ address: "192.0.2.10", family: 4 }, { address: "127.0.0.1", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      process.nextTick(() => (options?.all ? callback(null, list) : callback(null, list[0].address, list[0].family)));
    };
    svc = http.createServer((q, r) => {
      seen.push(`${q.method} ${q.url}`);
      r.setHeader("content-type", "application/json");
      r.end('{"svc":true}');
    });
    await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
    svcPort = (svc.address() as net.AddressInfo).port;
  });
  after(() => {
    (dns as any).lookup = original;
    svc.close();
  });
  beforeEach(() => (seen = []));

  const run = <T>(fn: () => T, opts: { denyLocalhost?: boolean; allow?: (d: any) => boolean } = {}) =>
    runSandboxed({ mode: "storage", denyLocalhost: opts.denyLocalhost ?? true, allow: opts.allow, customDatabases: true, onBlocked: () => undefined }, fn);

  /** How a raw socket to the alias ends: "connected" or the error it was closed with */
  const socketTo = (host: string, opts: Parameters<typeof run>[1] = {}) =>
    new Promise<string | Error>((resolve) =>
      run(() => {
        const s = net.connect({ host, port: svcPort });
        s.on("connect", () => (s.destroy(), resolve("connected")));
        s.on("error", (e) => resolve(e));
      }, opts)
    );

  it("refuses a raw socket to a name that resolves to this machine", async () => {
    const result = await socketTo(ALIAS);
    expect(result).to.be.instanceOf(StorageAccessError);
  });

  it("refuses a name that resolves to an address elsewhere and to this machine", async () => {
    expect(await socketTo(MIXED)).to.be.instanceOf(StorageAccessError);
  });

  it("refuses it however the contract treats the socket's events", async () => {
    const result = await new Promise<string | Error>((resolve) =>
      run(() => {
        const s = net.connect({ host: ALIAS, port: svcPort });
        s.removeAllListeners("lookup");
        s.on("lookup", () => undefined);
        s.on("connect", () => (s.destroy(), resolve("connected")));
        s.on("error", (e) => resolve(e));
      })
    );
    expect(result).to.be.instanceOf(StorageAccessError);
    expect(seen).to.deep.equal([]);
  });

  it("refuses tls.connect and https.get to that name before connecting", async () => {
    const viaTls = await new Promise<unknown>((resolve) =>
      run(() => {
        const s = tls.connect({ host: ALIAS, port: svcPort, rejectUnauthorized: false });
        s.on("secureConnect", () => (s.destroy(), resolve("connected")));
        s.on("error", resolve);
      })
    );
    expect(viaTls).to.be.instanceOf(StorageAccessError);
    const viaHttps = await new Promise<unknown>((resolve) =>
      run(() => https.get({ host: ALIAS, port: svcPort, path: "/t" }, () => resolve("answered")).on("error", resolve))
    );
    expect(viaHttps).to.be.instanceOf(StorageAccessError);
    expect(seen).to.deep.equal([]);
  });

  it("refuses the HTTP toolkit, http.request and fetch to that name", async () => {
    const r: any = await run(() => ActiveRequest.send(`http://${ALIAS}:${svcPort}/x`, "GET"));
    expect(r.data).to.equal(null);
    const viaHttp = await new Promise<unknown>((resolve) =>
      run(() => http.get({ host: ALIAS, port: svcPort, path: "/y" }, () => resolve("answered")).on("error", resolve))
    );
    expect(viaHttp).to.be.instanceOf(StorageAccessError);
    let fetched: unknown;
    try {
      fetched = await run(() => fetch(`http://${ALIAS}:${svcPort}/z`));
    } catch (e) {
      fetched = e;
    }
    expect(fetched).to.be.instanceOf(Error);
    expect(seen).to.deep.equal([]);
  });

  it("lets it through when the namespace has allowLocalhost", async () => {
    expect(await socketTo(ALIAS, { denyLocalhost: false })).to.equal("connected");
    const r: any = await run(() => ActiveRequest.send(`http://${ALIAS}:${svcPort}/x`, "GET"), { denyLocalhost: false });
    expect(r.data).to.deep.equal({ svc: true });
  });

  it("lets it through when the allow list names the host or the address with no path", async () => {
    const byName = (d: any) => d.host === ALIAS && Number(d.port) === svcPort && d.path === undefined;
    const byAddress = (d: any) => d.host === "127.0.0.1" && Number(d.port) === svcPort && d.path === undefined;
    expect(await socketTo(ALIAS, { allow: byName })).to.equal("connected");
    expect(await socketTo(ALIAS, { allow: byAddress })).to.equal("connected");
    const r: any = await run(() => ActiveRequest.send(`http://${ALIAS}:${svcPort}/x`, "GET"), { allow: byName });
    expect(r.data).to.deep.equal({ svc: true });
  });

  it("leaves a request outside a contract alone", async () => {
    const r: any = await ActiveRequest.send(`http://${ALIAS}:${svcPort}/x`, "GET");
    expect(r.data).to.deep.equal({ svc: true });
  });

  describe("security.contractEgress.verifyTls", () => {
    let server: https.Server;
    let tlsPort = 0;
    let dir = "";
    before(async function () {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-tls-"));
      try {
        cp.execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
      } catch {
        this.skip();
      }
      server = https.createServer({ key: fs.readFileSync(path.join(dir, "k.pem")), cert: fs.readFileSync(path.join(dir, "c.pem")) }, (q, r) => {
        r.setHeader("content-type", "application/json");
        r.end('{"tls":true}');
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      tlsPort = (server.address() as net.AddressInfo).port;
    });
    after(() => {
      server?.close();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    const inContract = <T>(fn: () => T, verifyTls?: boolean) =>
      runSandboxed({ mode: "storage", customDatabases: true, verifyTls, onBlocked: () => undefined }, fn);

    it("is off by default: a certificate that does not verify is accepted, as before", async () => {
      const r: any = await inContract(() => ActiveRequest.send(`https://localhost:${tlsPort}/`, "GET"));
      expect(r.data).to.deep.equal({ tls: true });
    });

    it("when on, refuses a certificate that does not verify", async () => {
      const r: any = await inContract(() => ActiveRequest.send(`https://localhost:${tlsPort}/`, "GET"), true);
      expect(r.data).to.equal(null);
    });

    it("does not change the node's own requests", async () => {
      const r: any = await ActiveRequest.send(`https://localhost:${tlsPort}/`, "GET");
      expect(r.data).to.deep.equal({ tls: true });
    });
  });
});
