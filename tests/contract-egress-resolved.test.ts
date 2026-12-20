import { expect } from "chai";
import "mocha";
import * as https from "https";
import * as net from "net";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveRequest } from "@activeledger/activeutilities";
import { runSandboxed } from "../packages/protocol/src/protocol/sandbox";

// From build 51300 a contract's connection to a name is checked by the
// address the name resolves to as well: a name for this machine is refused like localhost
// is, under the same allowLocalhost and allow list rules. And with
// security.contractEgress.verifyTls the HTTP toolkit checks certificates.
describe("Contract egress: resolved addresses and TLS (Activeprotocol)", () => {
  // The sandbox keeps the resolver it finds when it loads, so the names are
  // made to resolve to this machine in a process of its own, before it loads
  let r: Record<string, any> = {};
  before(function () {
    this.timeout(60000);
    const out = cp.execFileSync(process.execPath, ["--import", "tsx", path.join(__dirname, "helpers/egress-resolve-child.ts")], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      timeout: 55000,
    });
    r = JSON.parse(out);
  });

  it("refuses a raw socket to a name that resolves to this machine", () => {
    expect(r.alias).to.equal("refused");
  });

  it("refuses a name that resolves to an address elsewhere and to this machine", () => {
    expect(r.mixed).to.equal("refused");
  });

  it("refuses a resolver answer that is not plain data", () => {
    expect(r.accessor).to.equal("refused");
  });

  it("refuses it however the contract treats the socket's events", () => {
    expect(r.listeners).to.equal("refused");
  });

  it("refuses it when the contract replaces the resolver", () => {
    expect(r.replacedResolver).to.equal("refused");
  });

  it("refuses tls.connect, https.get, http.get, the HTTP toolkit and fetch to that name, before connecting", () => {
    expect(r.tls).to.equal("refused");
    expect(r.https).to.equal("refused");
    expect(r.http).to.equal("refused");
    expect(r.toolkit).to.equal(null);
    expect(r.fetch).to.equal("failed");
    expect(r.refusedSeen).to.deep.equal([]);
  });

  it("lets it through when the namespace has allowLocalhost", () => {
    expect(r.allowLocalhost).to.equal("connected");
    expect(r.allowLocalhostToolkit).to.deep.equal({ svc: true });
  });

  it("lets it through when the allow list names the host or the address with no path", () => {
    expect(r.allowByName).to.equal("connected");
    expect(r.allowByAddress).to.equal("connected");
    expect(r.allowByNameToolkit).to.deep.equal({ svc: true });
  });

  it("connects a name for an address that is not loopback, through the HTTP toolkit and fetch", function () {
    if (!r.networkAddress) this.skip();
    expect(r.elsewhereToolkit).to.deep.equal({ outer: true });
    expect(r.elsewhereFetch).to.deep.equal({ outer: true });
  });

  it("below build 51300 judges a name by its text alone, as 5.12 nodes do", () => {
    expect(r.belowAlias).to.equal("connected");
    expect(r.belowToolkit).to.deep.equal({ svc: true });
  });

  it("leaves an address given as such, and a request outside a contract, alone", () => {
    expect(r.literal).to.deep.equal({ svc: true });
    expect(r.outside).to.deep.equal({ svc: true });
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
