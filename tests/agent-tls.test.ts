import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import { X509Certificate, createHash, createPrivateKey, randomBytes } from "crypto";
import { AGENT_DEFAULTS, AgentConfig, HostAccess, bindRefusal, loadAgentConfig } from "../packages/agent/src/config";
import { AuditLog } from "../packages/agent/src/audit";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer } from "../packages/agent/src/server";
import { CA_DAYS, MAX_CERT_DAYS, addressBytes, caCommonName, certFingerprint, constraintsPermit, makeLeaf, makeLocalCa, makeSelfSigned, nameConstraintsOf } from "../packages/agent/src/x509";
import {
  CA_RENEW_BEFORE_MS,
  RENEW_BEFORE_MS,
  TLS_DEFAULTS,
  TlsConfig,
  localCa,
  localCaFiles,
  mobileconfig,
  ownerFiles,
  rotateLocalCa,
  pathChainRefusal,
  selfSigned,
  selfSignedFiles,
  systemdListenFd,
  tlsConfigRefusal,
  tlsHosts,
  tlsInfo,
  tlsLogin,
} from "../packages/agent/src/tls";
import { SoftAuthenticator } from "./helpers/soft-authenticator";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-tls-"));
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };
const UI = path.join(__dirname, "../packages/agent/src");
const ROOT = path.join(__dirname, "..");
const DAY = 86_400_000;

const tlsOf = (t: Partial<TlsConfig>): TlsConfig => ({ ...TLS_DEFAULTS, mode: "self-signed", hostnames: ["node.test"], ...t });

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

/** A node folder the agent can start on, with the given tls section */
const nodeDir = (): string => {
  const dir = tmp();
  writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
  fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
  fs.mkdirSync(path.join(dir, "agent"), { mode: 0o700 });
  return dir;
};

interface Answer {
  status: number;
  body: any;
  headers: http.IncomingHttpHeaders;
  cert?: string;
}

/** An https request to 127.0.0.1:port that trusts only `ca`, with SNI and Host for `name` */
const call = (
  port: number,
  ca: string,
  urlPath: string,
  opts: { method?: string; body?: unknown; origin?: string | null; host?: string; cookie?: string; name?: string } = {}
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const name = opts.name ?? "node.test";
    const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { host: opts.host ?? `${name}:${port}` };
    if (opts.origin !== null) headers.origin = opts.origin ?? `https://${name}:${port}`;
    if (opts.cookie) headers.cookie = opts.cookie;
    if (text !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(text));
    }
    const req = https.request(
      { host: "127.0.0.1", port, servername: name, ca, path: urlPath, method: opts.method ?? (text ? "POST" : "GET"), headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        const peer = (res.socket as any).getPeerCertificate?.(true);
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const t = Buffer.concat(chunks).toString("utf8");
          let body: any = t;
          try {
            body = JSON.parse(t);
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode!, body, headers: res.headers, cert: peer?.fingerprint256 });
        });
      }
    );
    req.on("error", reject);
    req.end(text);
  });

const auditOf = (dir: string) => AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries;

describe("Node agent HTTPS", () => {
  describe("self-signed certificate maker", () => {
    const madeAt = Date.now();
    const made = makeSelfSigned({ hostnames: ["node.test", "b.node.test"], addresses: ["127.0.0.1", "192.168.1.10", "fd12:3456::1"] });
    const cert = new X509Certificate(made.certPem);

    it("parses, is signed by its own key, and holds the names, usages and a 365-day validity", () => {
      expect(cert.subject).to.equal("CN=node.test");
      expect(cert.issuer).to.equal("CN=node.test");
      expect(cert.verify(cert.publicKey)).to.equal(true);
      expect(cert.checkPrivateKey(createPrivateKey(made.keyPem))).to.equal(true);
      expect(cert.ca).to.equal(false);
      expect(cert.keyUsage).to.deep.equal(["1.3.6.1.5.5.7.3.1"]);
      expect(cert.subjectAltName).to.equal("DNS:node.test, DNS:b.node.test, IP Address:127.0.0.1, IP Address:192.168.1.10, IP Address:FD12:3456:0:0:0:0:0:1");
      expect(cert.checkHost("b.node.test")).to.equal("b.node.test");
      expect(cert.checkHost("other.test")).to.equal(undefined);
      expect(cert.checkIP("fd12:3456::1")).to.equal("fd12:3456::1");
      const from = Date.parse(cert.validFrom);
      const to = Date.parse(cert.validTo);
      // Against the time it was made: the other test files may run for minutes in between
      expect(from).to.be.at.most(madeAt);
      expect(madeAt - from).to.be.below(2 * 60_000);
      expect(to - from).to.equal(MAX_CERT_DAYS * DAY);
      expect(cert.publicKey.asymmetricKeyDetails).to.deep.equal({ namedCurve: "prime256v1" });
      // A positive serial with no leading zero byte
      expect(cert.serialNumber).to.match(/^[4-7][0-9A-F]{17}$/);
      expect(certFingerprint(made.certPem)).to.match(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
      expect(certFingerprint(made.certPem)).to.equal(createHash("sha256").update(cert.raw).digest("hex").toUpperCase().match(/../g)!.join(":"));
    });

    it("makes a new key and serial each time, and refuses no hostname or more than 365 days", () => {
      const again = makeSelfSigned({ hostnames: ["node.test"] });
      expect(new X509Certificate(again.certPem).serialNumber).to.not.equal(cert.serialNumber);
      expect(again.keyPem).to.not.equal(made.keyPem);
      expect(() => makeSelfSigned({ hostnames: [] })).to.throw("at least one hostname");
      expect(() => makeSelfSigned({ hostnames: ["a.test"], days: 366 })).to.throw("1 to 365");
      // GeneralizedTime from 2050
      const late = new X509Certificate(makeSelfSigned({ hostnames: ["a.test"], now: new Date("2049-12-01T00:00:00Z"), days: 60 }).certPem);
      expect(new Date(late.validTo).getUTCFullYear()).to.equal(2050);
    });

    it("writes IPv4 and IPv6 addresses as their bytes", () => {
      expect(addressBytes("10.0.0.1").toString("hex")).to.equal("0a000001");
      expect(addressBytes("::1").toString("hex")).to.equal("00000000000000000000000000000001");
      expect(addressBytes("fe80::1:2").toString("hex")).to.equal("fe800000000000000000000000010002");
      expect(addressBytes("::ffff:10.0.0.1").toString("hex")).to.equal("00000000000000000000ffff0a000001");
      expect(() => addressBytes("node.test")).to.throw("not an IP");
    });

    it("is read the same way by openssl", function () {
      const probe = spawnSync("openssl", ["version"], { encoding: "utf8" });
      if (probe.error || probe.status !== 0) {
        console.log("      openssl is not available here: the openssl cross-check is skipped");
        return this.skip();
      }
      const dir = tmp();
      const file = path.join(dir, "cert.pem");
      fs.writeFileSync(file, made.certPem);
      const text = spawnSync("openssl", ["x509", "-in", file, "-noout", "-text"], { encoding: "utf8" });
      expect(text.status, text.stderr).to.equal(0);
      expect(text.stdout).to.match(/Version: 3 \(0x2\)/);
      expect(text.stdout).to.include("Signature Algorithm: ecdsa-with-SHA256");
      expect(text.stdout).to.match(/Subject: CN\s?=\s?node\.test/);
      expect(text.stdout).to.match(/X509v3 Basic Constraints: critical\s+CA:FALSE/);
      expect(text.stdout).to.match(/X509v3 Key Usage: critical\s+Digital Signature/);
      expect(text.stdout).to.match(/Extended Key Usage:\s+TLS Web Server Authentication/);
      expect(text.stdout).to.include("DNS:node.test, DNS:b.node.test, IP Address:127.0.0.1, IP Address:192.168.1.10, IP Address:FD12:3456:0:0:0:0:0:1");
      // Self-signed: it verifies as its own issuer
      const verify = spawnSync("openssl", ["verify", "-CAfile", file, file], { encoding: "utf8" });
      expect(verify.stdout.trim()).to.equal(`${file}: OK`);
      const fp = spawnSync("openssl", ["x509", "-in", file, "-noout", "-fingerprint", "-sha256"], { encoding: "utf8" });
      expect(fp.stdout.trim().split("=")[1]).to.equal(cert.fingerprint256);
      // Strict DER: openssl reads it back byte for byte
      const der = spawnSync("openssl", ["x509", "-in", file, "-outform", "DER"]);
      expect(Buffer.compare(der.stdout, cert.raw)).to.equal(0);
    });

    it("serves a TLS handshake a client trusting only this certificate accepts, for its names alone", async () => {
      const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (_q, r) => r.end("ok"));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const port = (server.address() as net.AddressInfo).port;
      const get = (servername: string, ca?: string) =>
        new Promise<string>((resolve, reject) => {
          https
            .get({ host: "127.0.0.1", port, servername, ca, headers: { host: servername }, agent: false }, (res) => {
              let t = "";
              res.on("data", (c) => (t += c));
              res.on("end", () => resolve(t));
            })
            .on("error", (e: any) => reject(e));
        });
      try {
        expect(await get("node.test", made.certPem)).to.equal("ok");
        expect(await get("b.node.test", made.certPem)).to.equal("ok");
        const wrongName = await get("other.test", made.certPem).catch((e) => e.code);
        expect(wrongName).to.equal("ERR_TLS_CERT_ALTNAME_INVALID");
        const untrusted = await get("node.test").catch((e) => e.code);
        expect(untrusted).to.equal("DEPTH_ZERO_SELF_SIGNED_CERT");
      } finally {
        server.close();
      }
    });
  });

  describe("config", () => {
    it("accepts the modes and refuses anything else in the tls section", () => {
      const ok: unknown[] = [
        undefined,
        {},
        { mode: "off" },
        { mode: "self-signed", hostnames: ["node.test"] },
        { mode: "self-signed", hostnames: ["node.test", "n2.example"], addresses: ["192.168.1.10", "fd00::1"], dir: "agent/tls" },
        { mode: "files", hostnames: ["node.example"], certFile: "/etc/al/cert.pem", keyFile: "/etc/al/key.pem" },
      ];
      for (const t of ok) expect(tlsConfigRefusal(t), JSON.stringify(t)).to.equal(undefined);
      const refused: [unknown, string][] = [
        [null, "must be an object"],
        [[], "must be an object"],
        ["self-signed", "must be an object"],
        [{ mode: "on" }, "tls.mode must be one of"],
        [{ mode: "self-signed" }, "at least one host name"],
        [{ mode: "self-signed", hostnames: [] }, "at least one host name"],
        [{ mode: "self-signed", hostnames: "node.test" }, "list of strings"],
        [{ mode: "self-signed", hostnames: ["Node.Test"] }, "lower-case DNS"],
        [{ mode: "self-signed", hostnames: ["*.node.test"] }, "lower-case DNS"],
        [{ mode: "self-signed", hostnames: ["node.test:443"] }, "lower-case DNS"],
        [{ mode: "self-signed", hostnames: ["https://node.test"] }, "lower-case DNS"],
        [{ mode: "self-signed", hostnames: ["10.0.0.1"] }, "lower-case DNS"],
        [{ mode: "self-signed", hostnames: ["a.test", "a.test"] }, "twice"],
        [{ mode: "self-signed", hostnames: ["a.test"], addresses: ["node.test"] }, "IP addresses"],
        [{ mode: "self-signed", hostnames: ["a.test"], addresses: [1] }, "list of strings"],
        [{ mode: "self-signed", hostnames: Array.from({ length: 17 }, (_, i) => `n${i}.test`) }, "more than 16"],
        [{ mode: "self-signed", hostnames: ["a.test"], certFile: "/x" }, "files mode only"],
        [{ mode: "self-signed", hostnames: ["a.test"], dir: "" }, "must not be empty"],
        [{ mode: "self-signed", hostnames: ["a.test"], dir: 3 }, "must be a string"],
        [{ mode: "files", hostnames: ["a.test"] }, "absolute path"],
        [{ mode: "files", hostnames: ["a.test"], certFile: "cert.pem", keyFile: "/k" }, "absolute path"],
        [{ mode: "self-signed", hostnames: ["a.test"], port: 443 }, "unknown keys (port)"],
      ];
      for (const [t, msg] of refused) expect(tlsConfigRefusal(t), JSON.stringify(t)).to.include(msg);
    });

    it("is off by default and in an existing config without the section; a bad section stops the config loading", () => {
      expect(AGENT_DEFAULTS.tls.mode).to.equal("off");
      const dir = tmp();
      const file = path.join(dir, "agent.json");
      fs.writeFileSync(file, JSON.stringify({ enabled: true }));
      expect(loadAgentConfig(file).tls).to.deep.equal(TLS_DEFAULTS);
      fs.writeFileSync(file, JSON.stringify({ enabled: true, tls: { mode: "self-signed", hostnames: ["node.test"], addresses: ["127.0.0.1"] } }));
      expect(loadAgentConfig(file).tls).to.deep.equal({ ...TLS_DEFAULTS, mode: "self-signed", hostnames: ["node.test"], addresses: ["127.0.0.1"] });
      fs.writeFileSync(file, JSON.stringify({ enabled: true, tls: { mode: "self-signed" } }));
      expect(() => loadAgentConfig(file)).to.throw(`at least one host name when tls is on in ${file}`);
    });

    it("answers the configured names as Host values, and derives the passkey rp id and origins from them", () => {
      const tls = tlsOf({ hostnames: ["node.test", "tab.node.test", "other.example"], addresses: ["192.168.1.10", "fd00::1"] });
      expect(tlsHosts(tls, 5265)).to.deep.equal(["node.test:5265", "tab.node.test:5265", "other.example:5265", "192.168.1.10:5265", "[fd00::1]:5265"]);
      expect(tlsHosts(tls, 443)).to.include.members(["node.test", "node.test:443", "[fd00::1]", "[fd00::1]:443"]);
      // other.example is not under the rp id, and an address cannot be one
      expect(tlsLogin(tls, 5265)).to.deep.equal({ rpId: "node.test", origins: ["https://node.test:5265", "https://tab.node.test:5265"] });
      expect(tlsLogin(tls, 443)).to.deep.equal({ rpId: "node.test", origins: ["https://node.test", "https://tab.node.test"] });
    });

    it("warns once, in the audit log and in status, when it listens off loopback with allowFrom unset", async () => {
      const dir = nodeDir();
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, tls: { ...AGENT_DEFAULTS.tls, mode: "local-ca" } };
      const agent = new AgentServer(config, UI, SEPARATE_USER);
      const a = agent as any;
      const errors: string[] = [];
      const original = console.error;
      console.error = (m: string) => void errors.push(m);
      try {
        a.listenExposed("127.0.0.1");
        expect(agent.exposed).to.equal(false);
        a.listenExposed("192.0.2.10");
      } finally {
        console.error = original;
      }
      expect(agent.exposed).to.equal(true);
      expect(errors).to.have.length(1);
      expect(errors[0]).to.include("WARNING").and.include("192.0.2.10").and.include("allowFrom not set");
      const entry = agent.audit.read(undefined, 10).entries.find((e) => e.action === "listen.exposed")!;
      expect(entry.detail).to.include("192.0.2.10").and.include("tls local-ca").and.include("allowFrom not set");
      // /o/status carries it as exposedWithoutAllowFrom, and the Status page shows it as a tile
      expect(fs.readFileSync(path.join(__dirname, "../packages/agent/src/server.ts"), "utf8")).to.include("exposedWithoutAllowFrom: agent.exposed");
      expect(fs.readFileSync(path.join(__dirname, "../packages/agent/src/ui/app.js"), "utf8")).to.include("s.exposedWithoutAllowFrom");
      // With allowFrom set it is not exposed
      a.allowFrom = new net.BlockList();
      a.listenExposed("192.0.2.10");
      expect(agent.exposed).to.equal(false);
    });

    it("warns once when a proxy on loopback forwards requests and trustedProxies is empty, without changing the address", async () => {
      const dir = nodeDir();
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, tls: { ...AGENT_DEFAULTS.tls, mode: "local-ca" } };
      const agent = new AgentServer(config, UI, SEPARATE_USER);
      const a = agent as any;
      const req = (remoteAddress: string, headers: any) => ({ socket: { remoteAddress }, headers }) as any;
      const errors: string[] = [];
      const original = console.error;
      console.error = (m: string) => void errors.push(m);
      try {
        // Not from loopback, or no proxy header: nothing said
        expect(a.address(req("192.0.2.7", { "x-forwarded-for": "198.51.100.1" }))).to.equal("192.0.2.7");
        expect(a.address(req("127.0.0.1", {}))).to.equal("127.0.0.1");
        expect(agent.undeclaredProxy).to.equal(false);
        // The address used is still the socket's
        expect(a.address(req("127.0.0.1", { "x-forwarded-for": "198.51.100.1" }))).to.equal("127.0.0.1");
        expect(a.address(req("::1", { forwarded: "for=198.51.100.2" }))).to.equal("::1");
        expect(a.address(req("127.0.0.1", { "x-real-ip": "198.51.100.3" }))).to.equal("127.0.0.1");
      } finally {
        console.error = original;
      }
      expect(agent.undeclaredProxy).to.equal(true);
      expect(errors).to.have.length(1);
      expect(errors[0]).to.include("WARNING").and.include("trustedProxies");
      const entries = agent.audit.read(undefined, 20).entries.filter((e) => e.action === "proxy.undeclared");
      expect(entries).to.have.length(1);
      expect(fs.readFileSync(path.join(__dirname, "../packages/agent/src/server.ts"), "utf8")).to.include("undeclaredProxy: agent.undeclaredProxy");
      expect(fs.readFileSync(path.join(__dirname, "../packages/agent/src/ui/app.js"), "utf8")).to.include("s.undeclaredProxy");

      // With the proxy declared, nothing is said and the forwarded address is used
      const declared = new AgentServer({ ...config, trustedProxies: ["127.0.0.1"] }, UI, SEPARATE_USER) as any;
      expect(declared.address(req("127.0.0.1", { "x-forwarded-for": "198.51.100.1" }))).to.equal("198.51.100.1");
      expect(declared.undeclaredProxy).to.equal(false);
    });

    it("refuses to listen off loopback without tls, even with allowPrivateBind", async () => {
      const dir = nodeDir();
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: dir, host: "192.168.77.1", allowPrivateBind: true };
      const agent = new AgentServer(config, UI, SEPARATE_USER);
      const err = await agent.listen().then(() => undefined, (e) => e);
      expect(String(err?.message)).to.include("tls is off");
      // Nothing was opened or written
      expect(fs.existsSync(path.join(dir, "agent", "audit.jsonl"))).to.equal(false);
      expect(bindRefusal({ host: "192.168.77.1", allowPrivateBind: true, tls: tlsOf({}) })).to.equal(undefined);
      expect(bindRefusal({ host: "0.0.0.0", allowPrivateBind: true, tls: tlsOf({}) })).to.be.a("string");
      expect(bindRefusal({ host: "203.0.113.9", allowPrivateBind: true, tls: tlsOf({}) })).to.be.a("string");
    });
  });

  describe("the agent's own certificate", () => {
    it("is made 0600 in a 0700 folder, kept while it fits, and made again for new names, near expiry, a bad key or a key others can read", () => {
      const dir = path.join(tmp(), "tls");
      const tls = tlsOf({ addresses: ["127.0.0.1"] });
      const first = selfSigned(tls, dir);
      expect(first.made).to.equal("no certificate yet");
      const { certFile, keyFile } = selfSignedFiles(dir);
      expect(fs.statSync(dir).mode & 0o777).to.equal(0o700);
      expect(fs.statSync(certFile).mode & 0o777).to.equal(0o600);
      expect(fs.statSync(keyFile).mode & 0o777).to.equal(0o600);
      expect(fs.readdirSync(dir).sort()).to.deep.equal(["cert.pem", "key.pem"]);
      // The material carries what is served; the key stays in the file and the TLS context
      expect(first.material.fingerprint).to.equal(certFingerprint(fs.readFileSync(certFile, "utf8")));

      const again = selfSigned(tls, dir);
      expect(again.made).to.equal(undefined);
      expect(again.material.fingerprint).to.equal(first.material.fingerprint);

      const renamed = selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"], addresses: ["127.0.0.1"] }), dir);
      expect(renamed.made).to.include("hostnames or addresses changed");
      expect(new X509Certificate(renamed.material.certPem).subjectAltName).to.equal("DNS:node.test, DNS:n2.test, IP Address:127.0.0.1");
      // An address removed is a change too
      const fewer = selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"] }), dir);
      expect(fewer.made).to.include("changed");

      const late = Date.parse(fewer.material.notAfter) - RENEW_BEFORE_MS + DAY;
      const renewed = selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"] }), dir, late);
      expect(renewed.made).to.include("expires within 30 days");
      expect(Date.parse(renewed.material.notAfter)).to.be.above(late + 300 * DAY);

      fs.chmodSync(keyFile, 0o644);
      const loose = selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"] }), dir, late);
      expect(loose.made).to.include("readable or writable by group or others");
      expect(fs.statSync(keyFile).mode & 0o777).to.equal(0o600);

      fs.writeFileSync(keyFile, makeSelfSigned({ hostnames: ["x.test"] }).keyPem, { mode: 0o600 });
      expect(selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"] }), dir, late).made).to.include("key does not match");

      fs.writeFileSync(certFile, "not a certificate");
      expect(selfSigned(tlsOf({ hostnames: ["node.test", "n2.test"] }), dir, late).made).to.include("could not be used");
    });

    it("refuses a folder open to others or a link in its place", () => {
      const base = tmp();
      const open = path.join(base, "open");
      fs.mkdirSync(open, { mode: 0o755 });
      fs.chmodSync(open, 0o755);
      expect(() => selfSigned(tlsOf({}), open)).to.throw("must be 0700");
      const link = path.join(base, "link");
      fs.symlinkSync(open, link);
      expect(() => selfSigned(tlsOf({}), link)).to.throw("is not a folder");
    });

    it("prints its names, validity, fingerprint and URL with tls-info, from the function and the command", () => {
      const dir = nodeDir();
      const tls = tlsOf({ addresses: ["192.168.1.10"] });
      expect(tlsInfo(TLS_DEFAULTS, path.join(dir, "agent/tls"), 5265)[0]).to.include("tls is off");
      expect(tlsInfo(tls, path.join(dir, "agent/tls"), 5265).join("\n")).to.include("no certificate yet");
      const { material } = selfSigned(tls, path.join(dir, "agent/tls"));
      const lines = tlsInfo(tls, path.join(dir, "agent/tls"), 5265);
      expect(lines).to.include(`SHA-256 fingerprint: ${material.fingerprint}`);
      expect(lines).to.include("url: https://node.test:5265/");
      expect(lines).to.include("hostnames: node.test");
      expect(lines).to.include("addresses: 192.168.1.10");
      expect(lines.join("\n")).to.match(/valid until: \S+ \(36[45] days\)/);
      expect(lines.join("\n")).to.not.include("PRIVATE KEY");

      // The command, from the built package
      const bin = path.join(ROOT, "packages/agent/lib/index.js");
      if (!fs.existsSync(bin)) return;
      const config = path.join(dir, "agent.json");
      fs.writeFileSync(config, JSON.stringify({ nodeDir: dir, port: 8443, tls }));
      const run = spawnSync(process.execPath, [bin, "tls-info", "--config", config], { encoding: "utf8" });
      expect(run.status, run.stderr).to.equal(0);
      expect(run.stdout).to.include(`SHA-256 fingerprint: ${material.fingerprint}`);
      expect(run.stdout).to.include("url: https://node.test:8443/");
      expect(run.stdout).to.not.include("PRIVATE KEY");
    });
  });

  describe("the owner's files", () => {
    const write = (dir: string, made = makeSelfSigned({ hostnames: ["node.example"] })) => {
      const certFile = path.join(dir, "fullchain.pem");
      const keyFile = path.join(dir, "privkey.pem");
      fs.writeFileSync(certFile, made.certPem, { mode: 0o644 });
      fs.writeFileSync(keyFile, made.keyPem, { mode: 0o600 });
      return { certFile, keyFile, made };
    };

    it("reads a matching certificate and key that cover the names, and refuses a loose key, a mismatch, a missing name, an expired certificate, a link or a writable folder", () => {
      const dir = tmp();
      const { certFile, keyFile, made } = write(dir);
      const tls = tlsOf({ mode: "files", hostnames: ["node.example"], certFile, keyFile });
      expect(ownerFiles(tls).fingerprint).to.equal(certFingerprint(made.certPem));

      expect(() => ownerFiles({ ...tls, hostnames: ["other.example"] })).to.throw("does not cover other.example");
      expect(() => ownerFiles({ ...tls, addresses: ["10.0.0.9"] })).to.throw("does not cover 10.0.0.9");
      expect(() => ownerFiles(tls, Date.now() + 400 * DAY)).to.throw("expired");

      fs.chmodSync(keyFile, 0o640);
      expect(() => ownerFiles(tls)).to.throw("must be 0600 or 0400");
      fs.chmodSync(keyFile, 0o600);

      fs.writeFileSync(keyFile, makeSelfSigned({ hostnames: ["node.example"] }).keyPem);
      expect(() => ownerFiles(tls)).to.throw("does not match the certificate");

      fs.writeFileSync(certFile, "garbage");
      expect(() => ownerFiles(tls)).to.throw("not a PEM certificate");

      // A link, even one the agent's user made: the safe reader refuses it
      const other = tmp();
      const real = write(other);
      fs.rmSync(certFile);
      fs.symlinkSync(real.certFile, certFile);
      expect(() => ownerFiles({ ...tls, keyFile: real.keyFile })).to.throw("not a plain file");

      // A folder others can write
      fs.chmodSync(other, 0o777);
      expect(pathChainRefusal(real.certFile)).to.include("writable by group or others");
      expect(() => ownerFiles({ ...tls, certFile: real.certFile, keyFile: real.keyFile })).to.throw("tls file refused");
      fs.chmodSync(other, 0o700);
      expect(pathChainRefusal(real.certFile)).to.equal(undefined);
    });
  });

  describe("socket activation", () => {
    it("reads LISTEN_PID and LISTEN_FDS as sd_listen_fds does", () => {
      expect(systemdListenFd({}, 100)).to.equal(undefined);
      expect(systemdListenFd({ LISTEN_PID: "100", LISTEN_FDS: "1" }, 100)).to.equal(3);
      // For another process: ignored
      expect(systemdListenFd({ LISTEN_PID: "101", LISTEN_FDS: "1" }, 100)).to.equal(undefined);
      expect(systemdListenFd({ LISTEN_PID: "x", LISTEN_FDS: "1" }, 100)).to.equal(undefined);
      expect(systemdListenFd({ LISTEN_FDS: "1" }, 100)).to.equal(undefined);
      expect(systemdListenFd({ LISTEN_PID: "100", LISTEN_FDS: "0" }, 100)).to.equal(undefined);
      expect(() => systemdListenFd({ LISTEN_PID: "100", LISTEN_FDS: "2" }, 100)).to.throw("exactly one");
      expect(() => systemdListenFd({ LISTEN_PID: "100", LISTEN_FDS: "one" }, 100)).to.throw("not a number");
    });

    it("serves HTTPS on a socket passed as fd 3, in its own process, and derives the passkey origin from that socket's port", async function () {
      this.timeout(30000);
      const dir = nodeDir();
      const config = path.join(dir, "agent.json");
      fs.writeFileSync(config, JSON.stringify({ enabled: true, nodeDir: dir, node: "http://127.0.0.1:1", port: 1, tls: { mode: "self-signed", hostnames: ["node.test"] } }));
      // The socket systemd would make: open here, handed to the child as fd 3, then closed here
      const listener = net.createServer();
      await new Promise<void>((r) => listener.listen(0, "127.0.0.1", () => r()));
      const port = (listener.address() as net.AddressInfo).port;
      const fd = (listener as any)._handle.fd as number;
      expect(fd).to.be.a("number").above(2);
      // LISTEN_PID must be the agent's own pid: the shell sets it to its pid, then execs node in its place, as systemd does
      const child = spawn("sh", ["-c", 'LISTEN_PID=$$ LISTEN_FDS=1 exec "$0" --import tsx tests/helpers/agent-fd-child.ts "$1"', process.execPath, config], {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe", fd],
        env: { ...process.env, LISTEN_PID: undefined, LISTEN_FDS: undefined },
      });
      listener.close();
      try {
        const line = await new Promise<string>((resolve, reject) => {
          let out = "";
          let err = "";
          child.stdout!.on("data", (c) => {
            out += c;
            // The agent's own log lines come first; the helper's line is JSON
            const json = out.split("\n").slice(0, -1).find((l) => l.startsWith("{"));
            if (json) resolve(json);
          });
          child.stderr!.on("data", (c) => (err += c));
          child.on("exit", (code) => reject(new Error(`child exited ${code}: ${err.slice(0, 500)}`)));
        });
        const ready = JSON.parse(line);
        expect(ready.error).to.equal(undefined);
        expect(ready.listening).to.equal(`127.0.0.1:${port}`);
        expect(ready.envLeft).to.equal(null);
        expect(ready.rpId).to.equal("node.test");
        expect(ready.origins).to.deep.equal([`https://node.test:${port}`]);
        const ca = fs.readFileSync(path.join(dir, "agent", "tls", "cert.pem"), "utf8");
        const state = await call(port, ca, "/o/auth/state");
        expect(state.status).to.equal(200);
        expect(state.body.certificateFingerprint).to.equal(ready.fingerprint);
        expect(state.cert).to.equal(ready.fingerprint);
      } finally {
        child.kill("SIGTERM");
      }
    });
  });

  describe("HTTPS end to end (self-signed)", () => {
    let dir: string;
    let port: number;
    let agent: AgentServer;
    let config: AgentConfig;
    let ca: string;
    let calls = 0;
    const SECRET = randomBytes(24).toString("base64url");
    const owner = new SoftAuthenticator("es256");
    const ask = (urlPath: string, opts: Parameters<typeof call>[3] = {}) => call(port, ca, urlPath, { ...opts });

    before(async () => {
      dir = nodeDir();
      port = await freePort();
      config = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port,
        nodeDir: dir,
        node: "http://127.0.0.1:1",
        claimHash: createHash("sha256").update(SECRET).digest("hex"),
        tls: tlsOf({ addresses: ["127.0.0.1"] }),
      };
      agent = new AgentServer(config, UI, SEPARATE_USER);
      await agent.listen();
      ca = agent.tlsMaterial!.certPem;
      owner.origin = `https://node.test:${port}`;
      owner.rpId = "node.test";
      calls++;
    });

    after(async () => {
      await agent.close();
    });

    it("makes its certificate at the first start, writes that to the audit log with the fingerprint, and serves it", async () => {
      const made = auditOf(dir).filter((e) => e.action === "tls.certificate");
      expect(made).to.have.length(1);
      expect(made[0].result).to.equal("made");
      expect(made[0].detail).to.include(agent.tlsMaterial!.fingerprint);
      expect(JSON.stringify(auditOf(dir))).to.not.include("PRIVATE KEY");
      const page = await ask("/", { origin: null });
      expect(page.status).to.equal(200);
      expect(page.body).to.include("This node's certificate fingerprint");
      expect(page.cert).to.equal(agent.tlsMaterial!.fingerprint);
      // No HSTS for a self-signed certificate
      expect(page.headers["strict-transport-security"]).to.equal(undefined);
      // The rp id and origin follow the configured name and the port
      expect(config.rpId).to.equal("node.test");
      expect(config.origins).to.deep.equal([`https://node.test:${port}`]);
    });

    it("tells the sign-in page and the Status route the fingerprint; /o/hello is unchanged", async () => {
      const state = await ask("/o/auth/state");
      expect(state.body).to.include({ passkeys: true, claimOpen: true, signedIn: false, certificateFingerprint: agent.tlsMaterial!.fingerprint });
      const hello = await ask("/o/hello");
      expect(Object.keys(hello.body).sort()).to.deep.equal(["agentId", "time", "version"]);
    });

    it("claims the node with a passkey over https, and the session works for the Status route", async () => {
      const begin = await ask("/o/auth/claim/begin", { body: { secret: SECRET, label: "ipad" } });
      expect(begin.status, JSON.stringify(begin.body)).to.equal(200);
      expect(begin.body.publicKey.rp.id).to.equal("node.test");
      const finish = await ask("/o/auth/claim/finish", { body: { secret: SECRET, credential: owner.create(begin.body.publicKey) } });
      expect(finish.status, JSON.stringify(finish.body)).to.equal(200);
      const set = String(finish.headers["set-cookie"]?.[0]);
      expect(set).to.match(/; HttpOnly; Secure; SameSite=Strict;/);
      const cookie = set.split(";")[0];
      const status = await ask("/o/status", { cookie });
      expect(status.status).to.equal(200);
      expect(status.body.certificateFingerprint).to.equal(agent.tlsMaterial!.fingerprint);
      // Signing in again works on the same origin
      const login = await ask("/o/auth/login/begin", { body: {} });
      const ok = await ask("/o/auth/login/finish", { body: { credential: owner.get(login.body.publicKey) } });
      expect(ok.status).to.equal(200);
      // An assertion made for another port is refused
      const login2 = await ask("/o/auth/login/begin", { body: {} });
      const wrong = await ask("/o/auth/login/finish", { body: { credential: owner.get(login2.body.publicKey, { origin: `https://node.test:${port + 1}` }) } });
      expect(wrong.status).to.equal(401);
    });

    it("accepts the https origin of a configured name and port, and refuses http, another port, another name and no origin on POST", async () => {
      const post = (origin: string | null, host?: string) => ask("/o/auth/login/begin", { body: {}, origin, host });
      expect((await post(`https://node.test:${port}`)).status).to.equal(200);
      expect((await post(`https://127.0.0.1:${port}`, `127.0.0.1:${port}`)).status).to.equal(200);
      expect((await post(`http://node.test:${port}`)).status).to.equal(403);
      expect((await post(`https://node.test:${port + 1}`)).status).to.equal(403);
      expect((await post(`https://evil.example:${port}`)).status).to.equal(403);
      expect((await post("null")).status).to.equal(403);
      expect((await post(null)).status).to.equal(403);
      // A Host that is not configured: 421 before anything else
      expect((await post(`https://evil.example:${port}`, `evil.example:${port}`)).status).to.equal(421);
    });

    it("keeps the certificate across a restart, with no new audit entry", async () => {
      const before = agent.tlsMaterial!.fingerprint;
      await agent.close();
      agent = new AgentServer({ ...config, rpId: "", origins: [] }, UI, SEPARATE_USER);
      await agent.listen();
      expect(agent.tlsMaterial!.fingerprint).to.equal(before);
      expect(auditOf(dir).filter((e) => e.action === "tls.certificate")).to.have.length(1);
      expect((await ask("/o/auth/state")).cert).to.equal(before);
    });

    it("makes a new certificate when the names change while it runs, serves it to new connections, and audits it", async () => {
      const before = agent.tlsMaterial!.fingerprint;
      (agent as any).config.tls.hostnames.push("n2.node.test");
      agent.checkTls(false);
      const after = agent.tlsMaterial!.fingerprint;
      expect(after).to.not.equal(before);
      const entries = auditOf(dir).filter((e) => e.action === "tls.certificate");
      expect(entries).to.have.length(2);
      expect(entries[1].detail).to.include("hostnames or addresses changed").and.include(after);
      ca = agent.tlsMaterial!.certPem;
      expect((await ask("/o/auth/state")).cert).to.equal(after);
      // Nothing to do when nothing changed
      agent.checkTls(true);
      expect(auditOf(dir).filter((e) => e.action === "tls.certificate")).to.have.length(2);
    });
  });

  describe("HTTPS with the owner's files", () => {
    it("serves them with HSTS, reloads them on request, and keeps the one in use when new ones do not match", async () => {
      const dir = nodeDir();
      const files = tmp();
      const certFile = path.join(files, "fullchain.pem");
      const keyFile = path.join(files, "privkey.pem");
      const put = (m: { certPem: string; keyPem: string }) => {
        fs.writeFileSync(certFile, m.certPem, { mode: 0o644 });
        fs.writeFileSync(keyFile, m.keyPem, { mode: 0o600 });
      };
      const first = makeSelfSigned({ hostnames: ["node.example"] });
      put(first);
      const port = await freePort();
      const config: AgentConfig = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port,
        nodeDir: dir,
        node: "http://127.0.0.1:1",
        tls: tlsOf({ mode: "files", hostnames: ["node.example"], certFile, keyFile }),
      };
      const agent = new AgentServer(config, UI, SEPARATE_USER);
      await agent.listen();
      try {
        const opts = { name: "node.example" };
        const one = await call(port, first.certPem, "/o/auth/state", opts);
        expect(one.headers["strict-transport-security"]).to.equal("max-age=31536000");
        expect(one.body.certificateFingerprint).to.equal(certFingerprint(first.certPem));
        // Nothing made in files mode
        expect(fs.existsSync(path.join(dir, "agent", "tls"))).to.equal(false);

        const second = makeSelfSigned({ hostnames: ["node.example"] });
        put(second);
        agent.checkTls(true);
        expect(agent.tlsMaterial!.fingerprint).to.equal(certFingerprint(second.certPem));
        expect((await call(port, second.certPem, "/o/auth/state", opts)).cert).to.equal(certFingerprint(second.certPem));
        expect(auditOf(dir).at(-1)).to.include({ action: "tls.certificate", result: "reloaded" });

        // A key that does not match: refused, the certificate in use stays
        fs.writeFileSync(keyFile, first.keyPem);
        agent.checkTls(false);
        expect(agent.tlsMaterial!.fingerprint).to.equal(certFingerprint(second.certPem));
        const refused = auditOf(dir).at(-1)!;
        expect(refused).to.include({ action: "tls.certificate", result: "refused" });
        expect(refused.detail).to.include("does not match");
        expect((await call(port, second.certPem, "/o/auth/state", opts)).status).to.equal(200);
      } finally {
        await agent.close();
      }

      // At start, a mismatch stops the agent with the reason
      const again = new AgentServer({ ...config, rpId: "", origins: [] }, UI, SEPARATE_USER);
      const err = await Promise.resolve()
        .then(() => again.listen())
        .then(() => undefined, (e) => e);
      expect(String(err?.message)).to.include("does not match the certificate");
      await again.close();
    });
  });

  describe("local CA", () => {
    const hasOpenssl = () => {
      const probe = spawnSync("openssl", ["version"], { encoding: "utf8" });
      return !probe.error && probe.status === 0;
    };
    const ca = makeLocalCa({ hostnames: ["node.test", "n2.example"], addresses: ["127.0.0.1", "fd00::1"] });
    const caCert = new X509Certificate(ca.certPem);
    const leaf = makeLeaf({ hostnames: ["node.test", "tab.node.test"], addresses: ["127.0.0.1"], caCertPem: ca.certPem, caKeyPem: ca.keyPem });
    const leafCert = new X509Certificate(leaf.certPem);

    it("makes a CA limited by name constraints, and a server certificate it signs", () => {
      expect(caCert.ca).to.equal(true);
      expect(caCert.subject).to.equal(`CN=${caCommonName("node.test", new Date())}`);
      expect(caCert.subject).to.match(/^CN=Activeledger node node\.test local CA \d{4}-\d\d-\d\d$/);
      expect(caCert.verify(caCert.publicKey)).to.equal(true);
      expect(caCert.checkPrivateKey(createPrivateKey(ca.keyPem))).to.equal(true);
      expect(Date.parse(caCert.validTo) - Date.parse(caCert.validFrom)).to.equal(CA_DAYS * DAY);
      const nc = nameConstraintsOf(ca.certPem)!;
      expect(nc.dns).to.deep.equal(["node.test", "n2.example"]);
      expect(nc.ip.map((r) => r.address.toString("hex"))).to.deep.equal(["7f000001", "fd000000000000000000000000000001"]);
      expect(nc.excludedIp).to.deep.equal([]);
      expect(constraintsPermit(nc, ["node.test", "x.node.test"], ["127.0.0.1"])).to.equal(true);
      expect(constraintsPermit(nc, ["other.test"], [])).to.equal(false);
      expect(constraintsPermit(nc, ["xnode.test"], [])).to.equal(false);
      expect(constraintsPermit(nc, ["node.test"], ["10.0.0.1"])).to.equal(false);
      // No address configured: every address is excluded
      const noIp = nameConstraintsOf(makeLocalCa({ hostnames: ["node.test"] }).certPem)!;
      expect(noIp.excludedIp.map((r) => r.mask.length)).to.deep.equal([4, 16]);
      expect(constraintsPermit(noIp, ["node.test"], ["127.0.0.1"])).to.equal(false);
      // Long names are cut to fit 64 characters
      expect(caCommonName(`${"a".repeat(60)}.test`, new Date()).length).to.equal(64);

      expect(leafCert.ca).to.equal(false);
      expect(leafCert.subject).to.equal("CN=node.test");
      expect(leafCert.issuer).to.equal(caCert.subject);
      expect(leafCert.checkIssued(caCert)).to.equal(true);
      expect(leafCert.verify(caCert.publicKey)).to.equal(true);
      expect(leafCert.verify(leafCert.publicKey)).to.equal(false);
      expect(leafCert.checkPrivateKey(createPrivateKey(leaf.keyPem))).to.equal(true);
      expect(leafCert.subjectAltName).to.equal("DNS:node.test, DNS:tab.node.test, IP Address:127.0.0.1");
      expect(Date.parse(leafCert.validTo) - Date.parse(leafCert.validFrom)).to.equal(MAX_CERT_DAYS * DAY);
      // Never past the CA's end
      const lateCa = makeLocalCa({ hostnames: ["node.test"], days: 100 });
      const short = new X509Certificate(makeLeaf({ hostnames: ["node.test"], caCertPem: lateCa.certPem, caKeyPem: lateCa.keyPem }).certPem);
      expect(Date.parse(short.validTo)).to.equal(Date.parse(new X509Certificate(lateCa.certPem).validTo));
      expect(() => makeLeaf({ hostnames: ["node.test"], caCertPem: leaf.certPem, caKeyPem: leaf.keyPem })).to.throw("not a CA");
      expect(() => makeLocalCa({ hostnames: [] })).to.throw("at least one hostname");
    });

    it("is read by openssl with its constraints, verifies the server certificate, and refuses one for a name or address outside them", function () {
      if (!hasOpenssl()) {
        console.log("      openssl is not available here: the openssl cross-check is skipped");
        return this.skip();
      }
      const dir = tmp();
      const write = (name: string, text: string) => {
        fs.writeFileSync(path.join(dir, name), text);
        return path.join(dir, name);
      };
      const caFile = write("ca.pem", ca.certPem);
      const text = spawnSync("openssl", ["x509", "-in", caFile, "-noout", "-text"], { encoding: "utf8" });
      expect(text.stdout).to.match(/X509v3 Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
      expect(text.stdout).to.match(/X509v3 Key Usage: critical\s+Certificate Sign, CRL Sign/);
      expect(text.stdout).to.match(/X509v3 Name Constraints: critical\s+Permitted:\s+DNS:node\.test\s+DNS:n2\.example\s+IP:127\.0\.0\.1\/255\.255\.255\.255\s+IP:FD00:0:0:0:0:0:0:1\/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF/);
      expect(text.stdout).to.include("X509v3 Subject Key Identifier");
      const verify = (ca: string, cert: string) => spawnSync("openssl", ["verify", "-purpose", "sslserver", "-CAfile", ca, cert], { encoding: "utf8" });
      const good = verify(caFile, write("leaf.pem", leaf.certPem));
      expect(good.stdout.trim(), good.stderr).to.match(/leaf\.pem: OK$/);
      const leafText = spawnSync("openssl", ["x509", "-in", path.join(dir, "leaf.pem"), "-noout", "-text"], { encoding: "utf8" }).stdout;
      expect(leafText).to.match(/Authority Key Identifier:\s+(keyid:)?[0-9A-F:]+/);
      expect(leafText).to.match(/X509v3 Basic Constraints: critical\s+CA:FALSE/);
      // Outside the permitted names: openssl refuses the chain
      const badName = verify(caFile, write("bad-name.pem", makeLeaf({ hostnames: ["evil.example"], caCertPem: ca.certPem, caKeyPem: ca.keyPem }).certPem));
      expect(badName.status).to.not.equal(0);
      expect(badName.stdout + badName.stderr).to.include("permitted subtree violation");
      const badIp = verify(caFile, write("bad-ip.pem", makeLeaf({ hostnames: ["node.test"], addresses: ["10.0.0.1"], caCertPem: ca.certPem, caKeyPem: ca.keyPem }).certPem));
      expect(badIp.status).to.not.equal(0);
      expect(badIp.stdout + badIp.stderr).to.include("permitted subtree violation");
      // A CA made with no address can sign none
      const noIp = makeLocalCa({ hostnames: ["node.test"] });
      const noIpFile = write("ca-noip.pem", noIp.certPem);
      const anyIp = verify(noIpFile, write("any-ip.pem", makeLeaf({ hostnames: ["node.test"], addresses: ["127.0.0.1"], caCertPem: noIp.certPem, caKeyPem: noIp.keyPem }).certPem));
      expect(anyIp.stdout + anyIp.stderr).to.include("excluded subtree violation");
      expect(verify(noIpFile, write("name-only.pem", makeLeaf({ hostnames: ["a.node.test"], caCertPem: noIp.certPem, caKeyPem: noIp.keyPem }).certPem)).status).to.equal(0);
    });

    it("serves a TLS handshake a client trusting only the CA accepts, with no click-through", async () => {
      const server = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (_q, r) => r.end("ok"));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const port = (server.address() as net.AddressInfo).port;
      const get = (servername: string, ca?: string) =>
        new Promise<string>((resolve, reject) => {
          https
            .get({ host: "127.0.0.1", port, servername, ca, headers: { host: servername }, agent: false }, (res) => {
              let t = "";
              res.on("data", (c) => (t += c));
              res.on("end", () => resolve(t));
            })
            .on("error", (e: any) => reject(e));
        });
      try {
        expect(await get("node.test", ca.certPem)).to.equal("ok");
        expect(await get("tab.node.test", ca.certPem)).to.equal("ok");
        expect(await get("other.test", ca.certPem).catch((e) => e.code)).to.equal("ERR_TLS_CERT_ALTNAME_INVALID");
        expect(await get("node.test").catch((e) => e.code)).to.equal("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
        // Another CA is not trusted for it
        expect(await get("node.test", makeLocalCa({ hostnames: ["node.test"] }).certPem).catch((e) => e.code)).to.equal("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      } finally {
        server.close();
      }
    });

    it("builds an Apple profile that is a well-formed plist holding the CA's DER", function () {
      const xml = mobileconfig(ca.certPem, "node.test");
      expect(xml).to.match(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist/);
      expect(xml).to.include("<string>com.apple.security.root</string>");
      expect(xml).to.include(caCert.fingerprint256);
      expect(xml).to.not.include("PRIVATE KEY");
      const data = /<data>([\s\S]*?)<\/data>/.exec(xml)![1].replace(/\s/g, "");
      expect(Buffer.compare(Buffer.from(data, "base64"), caCert.raw)).to.equal(0);
      // The same CA gives the same profile
      expect(mobileconfig(ca.certPem, "node.test")).to.equal(xml);
      const py = spawnSync("python3", ["-I", "-c", "import plistlib,sys,json,base64;p=plistlib.loads(sys.stdin.buffer.read());c=p['PayloadContent'][0];print(json.dumps({'type':p['PayloadType'],'uuid':p['PayloadUUID'],'inner':c['PayloadType'],'name':c['PayloadDisplayName'],'der':base64.b64encode(c['PayloadContent']).decode()}))"], { input: xml, encoding: "utf8" });
      if (py.error || py.status !== 0) {
        if (py.error) return this.skip();
        throw new Error(py.stderr);
      }
      const parsed = JSON.parse(py.stdout);
      expect(parsed.type).to.equal("Configuration");
      expect(parsed.uuid).to.match(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-8[0-9A-F]{3}-[0-9A-F]{12}$/);
      expect(parsed.inner).to.equal("com.apple.security.root");
      expect(parsed.name).to.equal(caCert.subject.slice(3));
      expect(Buffer.compare(Buffer.from(parsed.der, "base64"), caCert.raw)).to.equal(0);
    });

    it("accepts local-ca and caKey in the config, and refuses a bad caKey or one outside local-ca", () => {
      expect(tlsConfigRefusal({ mode: "local-ca", hostnames: ["node.test"] })).to.equal(undefined);
      expect(tlsConfigRefusal({ mode: "local-ca", hostnames: ["node.test"], caKey: "keep" })).to.equal(undefined);
      expect(tlsConfigRefusal({ mode: "local-ca", hostnames: ["node.test"], caKey: "discard" })).to.equal(undefined);
      expect(tlsConfigRefusal({ mode: "local-ca", hostnames: ["node.test"], caKey: "store" })).to.include('"keep" or "discard"');
      expect(tlsConfigRefusal({ mode: "self-signed", hostnames: ["node.test"], caKey: "keep" })).to.equal(undefined);
      expect(tlsConfigRefusal({ mode: "self-signed", hostnames: ["node.test"], caKey: "discard" })).to.include("local-ca mode only");
      expect(tlsConfigRefusal({ mode: "local-ca" })).to.include("at least one host name");
      expect(TLS_DEFAULTS.caKey).to.equal("keep");
    });

    const caOf = (t: Partial<TlsConfig>) => tlsOf({ mode: "local-ca", ...t });

    it("keeps the CA (key 0600, certificate 0644), renews the certificate from it, and makes a new CA only when it must", () => {
      const dir = path.join(tmp(), "tls");
      const tls = caOf({ addresses: ["127.0.0.1"] });
      const first = localCa(tls, dir);
      expect(first.caMade).to.equal("no local CA yet");
      expect(first.made).to.equal("a new local CA");
      const { caCertFile, caKeyFile } = localCaFiles(dir);
      const { certFile, keyFile } = selfSignedFiles(dir);
      expect(fs.readdirSync(dir).sort()).to.deep.equal(["ca.key", "ca.pem", "cert.pem", "key.pem"]);
      expect(fs.statSync(dir).mode & 0o777).to.equal(0o700);
      expect(fs.statSync(caKeyFile).mode & 0o777).to.equal(0o600);
      expect(fs.statSync(caCertFile).mode & 0o777).to.equal(0o644);
      expect(fs.statSync(keyFile).mode & 0o777).to.equal(0o600);
      expect(first.material.mode).to.equal("local-ca");
      expect(first.material.ca!.fingerprint).to.equal(certFingerprint(fs.readFileSync(caCertFile, "utf8")));
      expect(new X509Certificate(first.material.certPem).checkIssued(new X509Certificate(first.material.ca!.certPem))).to.equal(true);
      expect(JSON.stringify(first.material.ca)).to.not.include("PRIVATE KEY");
      const caFp = first.material.ca!.fingerprint;

      // Kept across a restart
      const again = localCa(tls, dir);
      expect([again.made, again.caMade]).to.deep.equal([undefined, undefined]);
      expect(again.material.fingerprint).to.equal(first.material.fingerprint);

      // Near the certificate's end: a new certificate from the same CA
      const late = Date.parse(first.material.notAfter) - RENEW_BEFORE_MS + DAY;
      const renewed = localCa(tls, dir, late);
      expect(renewed.made).to.include("expires within 30 days");
      expect(renewed.caMade).to.equal(undefined);
      expect(renewed.material.ca!.fingerprint).to.equal(caFp);

      // A name under a permitted one: same CA, new certificate
      const sub = localCa(caOf({ hostnames: ["node.test", "tab.node.test"], addresses: ["127.0.0.1"] }), dir, late);
      expect(sub.made).to.include("hostnames or addresses changed");
      expect(sub.caMade).to.equal(undefined);
      expect(sub.material.ca!.fingerprint).to.equal(caFp);

      // A name the CA does not permit: a new CA, said why
      const other = localCa(caOf({ hostnames: ["node.test", "other.example"], addresses: ["127.0.0.1"] }), dir, late);
      expect(other.caMade).to.include("name constraints do not permit");
      expect(other.material.ca!.fingerprint).to.not.equal(caFp);
      expect(nameConstraintsOf(other.material.ca!.certPem)!.dns).to.deep.equal(["node.test", "other.example"]);
      const caFp2 = other.material.ca!.fingerprint;

      // A CA key others can read: not used; a new CA
      fs.chmodSync(caKeyFile, 0o644);
      fs.rmSync(certFile);
      const loose = localCa(caOf({ hostnames: ["node.test", "other.example"], addresses: ["127.0.0.1"] }), dir, late);
      expect(loose.made).to.include("could not be used");
      expect(loose.caMade).to.include("CA key cannot be used").and.include("readable or writable by group or others");
      expect(fs.statSync(caKeyFile).mode & 0o777).to.equal(0o600);
      expect(loose.material.ca!.fingerprint).to.not.equal(caFp2);

      // A self-signed certificate left from that mode is replaced by one the CA signs, and back
      const wide = caOf({ hostnames: ["node.test", "other.example"], addresses: ["127.0.0.1"] });
      const back = selfSigned({ ...wide, mode: "self-signed" }, dir, late);
      expect(back.made).to.include("not self-signed");
      const forth = localCa(wide, dir, late);
      expect(forth.made).to.include("not signed by the local CA");
      expect(forth.caMade).to.equal(undefined);
      expect(forth.material.ca!.fingerprint).to.equal(loose.material.ca!.fingerprint);

      // Near the CA's end: a new CA
      const caLate = Date.parse(loose.material.ca!.notAfter) - CA_RENEW_BEFORE_MS + DAY;
      const old = localCa(wide, dir, caLate);
      expect(old.caMade).to.include("expires within 60 days");
    });

    it("with caKey discard never writes the CA key, and makes a new CA for any new certificate", () => {
      const dir = path.join(tmp(), "tls");
      fs.mkdirSync(dir, { mode: 0o700 });
      // A stale key from keep mode is removed
      fs.writeFileSync(path.join(dir, "ca.key"), "stale", { mode: 0o600 });
      const tls = caOf({ caKey: "discard" });
      const first = localCa(tls, dir);
      expect(fs.readdirSync(dir).sort()).to.deep.equal(["ca.pem", "cert.pem", "key.pem"]);
      const again = localCa(tls, dir);
      expect([again.made, again.caMade]).to.deep.equal([undefined, undefined]);
      const late = Date.parse(first.material.notAfter) - RENEW_BEFORE_MS + DAY;
      const renewed = localCa(tls, dir, late);
      expect(renewed.made).to.include("expires within 30 days");
      expect(renewed.caMade).to.include("not kept");
      expect(renewed.material.ca!.fingerprint).to.not.equal(first.material.ca!.fingerprint);
      expect(fs.existsSync(path.join(dir, "ca.key"))).to.equal(false);
    });

    it("rotates the CA on request", () => {
      const dir = path.join(tmp(), "tls");
      const first = localCa(caOf({}), dir);
      const rotated = rotateLocalCa(caOf({}), dir);
      expect(rotated.caMade).to.include("tls-rotate-ca");
      expect(rotated.material.ca!.fingerprint).to.not.equal(first.material.ca!.fingerprint);
      expect(rotated.material.fingerprint).to.not.equal(first.material.fingerprint);
      expect(new X509Certificate(rotated.material.certPem).checkIssued(new X509Certificate(rotated.material.ca!.certPem))).to.equal(true);
    });

    it("prints the CA's fingerprint, file and install steps with tls-info, and exports it in three formats with tls-ca-export", () => {
      const dir = nodeDir();
      const tls = caOf({ addresses: ["192.168.1.10"] });
      expect(tlsInfo(tls, path.join(dir, "agent/tls"), 5265).join("\n")).to.include("no certificate yet");
      const { material } = localCa(tls, path.join(dir, "agent/tls"));
      const lines = tlsInfo(tls, path.join(dir, "agent/tls"), 5265);
      const text = lines.join("\n");
      expect(lines).to.include(`CA SHA-256 fingerprint: ${material.ca!.fingerprint}`);
      expect(lines).to.include(`SHA-256 fingerprint: ${material.fingerprint}`);
      expect(lines).to.include(`CA certificate (public): ${path.join(dir, "agent/tls/ca.pem")}`);
      expect(lines).to.include("CA may sign for: node.test, 192.168.1.10");
      expect(text).to.include("https://node.test:5265/ca.mobileconfig");
      expect(text).to.include("tls-ca-export --format mobileconfig");
      expect(text).to.match(/CA valid until: \S+ \(109[45] days\)/);
      expect(text).to.not.include("PRIVATE KEY");

      const bin = path.join(ROOT, "packages/agent/lib/index.js");
      if (!fs.existsSync(bin)) return;
      const config = path.join(dir, "agent.json");
      fs.writeFileSync(config, JSON.stringify({ nodeDir: dir, port: 8443, tls }));
      const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args, "--config", config]);
      const info = run("tls-info");
      expect(info.status, String(info.stderr)).to.equal(0);
      expect(String(info.stdout)).to.include(`CA SHA-256 fingerprint: ${material.ca!.fingerprint}`);
      const pemOut = run("tls-ca-export");
      expect(String(pemOut.stdout)).to.equal(material.ca!.certPem);
      const out = tmp();
      const der = run("tls-ca-export", "--format", "der", "--out", path.join(out, "ca.crt"));
      expect(der.status, String(der.stderr)).to.equal(0);
      expect(String(der.stderr)).to.include(material.ca!.fingerprint);
      const derBytes = fs.readFileSync(path.join(out, "ca.crt"));
      expect(new X509Certificate(derBytes).fingerprint256).to.equal(material.ca!.fingerprint);
      expect(fs.statSync(path.join(out, "ca.crt")).mode & 0o777).to.equal(0o644);
      expect(run("tls-ca-export", "--format", "mobileconfig", "--out", path.join(out, "ca.mobileconfig")).status).to.equal(0);
      expect(fs.readFileSync(path.join(out, "ca.mobileconfig"), "utf8")).to.equal(mobileconfig(material.ca!.certPem, "node.test"));
      // Never over an existing file, an unknown format, or outside local-ca
      expect(run("tls-ca-export", "--format", "der", "--out", path.join(out, "ca.crt")).status).to.equal(1);
      expect(run("tls-ca-export", "--format", "p12").status).to.equal(2);
      for (const r of [info, pemOut, der]) expect(String(r.stdout) + String(r.stderr)).to.not.include("PRIVATE KEY");
      fs.writeFileSync(config, JSON.stringify({ nodeDir: dir, port: 8443, tls: { ...tls, mode: "self-signed", caKey: undefined } }));
      expect(String(run("tls-ca-export").stderr)).to.include('needs tls.mode "local-ca"');
    });
  });

  describe("HTTPS end to end (local CA)", () => {
    let dir: string;
    let port: number;
    let agent: AgentServer;
    let config: AgentConfig;
    let ca: string;
    const SECRET = randomBytes(24).toString("base64url");
    const owner = new SoftAuthenticator("es256");
    const ask = (urlPath: string, opts: Parameters<typeof call>[3] = {}) => call(port, ca, urlPath, { ...opts });

    before(async () => {
      dir = nodeDir();
      port = await freePort();
      config = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port,
        nodeDir: dir,
        node: "http://127.0.0.1:1",
        claimHash: createHash("sha256").update(SECRET).digest("hex"),
        tls: tlsOf({ mode: "local-ca", addresses: ["127.0.0.1"] }),
      };
      agent = new AgentServer(config, UI, SEPARATE_USER);
      await agent.listen();
      // The client trusts the CA alone, as a device that installed it
      ca = fs.readFileSync(path.join(dir, "agent", "tls", "ca.pem"), "utf8");
      owner.origin = `https://node.test:${port}`;
      owner.rpId = "node.test";
    });

    after(async () => {
      await agent.close();
    });

    it("makes the CA and the certificate at the first start and audits both with fingerprints, never keys", async () => {
      const entries = auditOf(dir);
      const caEntry = entries.filter((e) => e.action === "tls.ca");
      expect(caEntry).to.have.length(1);
      expect(caEntry[0].detail).to.include("no local CA yet").and.include(agent.tlsMaterial!.ca!.fingerprint).and.include("devices must trust");
      expect(caEntry[0].result).to.equal("made");
      const cert = entries.filter((e) => e.action === "tls.certificate");
      expect(cert).to.have.length(1);
      expect(cert[0].detail).to.include(agent.tlsMaterial!.fingerprint).and.include(`issued by local CA sha256 ${agent.tlsMaterial!.ca!.fingerprint}`);
      expect(JSON.stringify(entries)).to.not.include("PRIVATE KEY");
      const page = await ask("/", { origin: null });
      expect(page.status).to.equal(200);
      expect(page.cert).to.equal(agent.tlsMaterial!.fingerprint);
      expect(page.headers["strict-transport-security"]).to.equal(undefined);
    });

    it("serves the CA certificate, unauthenticated, as DER and as an Apple profile, within the request rate", async function () {
      this.timeout(10_000);
      const crt = await new Promise<{ status: number; type?: string; body: Buffer }>((resolve, reject) => {
        https
          .get({ host: "127.0.0.1", port, servername: "node.test", ca, path: "/ca.crt", headers: { host: `node.test:${port}` }, agent: false }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], body: Buffer.concat(chunks) }));
          })
          .on("error", reject);
      });
      expect(crt.status).to.equal(200);
      expect(crt.type).to.equal("application/x-x509-ca-cert");
      expect(new X509Certificate(crt.body).fingerprint256).to.equal(agent.tlsMaterial!.ca!.fingerprint);
      const profile = await ask("/ca.mobileconfig", { origin: null });
      expect(profile.status).to.equal(200);
      expect(profile.headers["content-type"]).to.equal("application/x-apple-aspen-config");
      expect(profile.body).to.equal(mobileconfig(ca, "node.test"));
      // Another Host is still refused, and nothing else is public
      expect((await ask("/ca.crt", { origin: null, host: `evil.example:${port}` })).status).to.equal(421);
      expect((await ask("/ca.key", { origin: null })).status).to.equal(404);
      expect((await ask("/ca.crt", { method: "POST", body: {} })).status).to.not.equal(200);
      // Made once when the certificate was loaded, and limited by the per-address request bucket like any request
      expect((agent as any).caDownloads.mobileconfig.toString()).to.equal(profile.body);
      const burst = await Promise.all(Array.from({ length: 3 * AGENT_DEFAULTS.requestBurst }, () => ask("/ca.mobileconfig", { origin: null })));
      expect(burst.some((r) => r.status === 429)).to.equal(true);
      expect(burst.filter((r) => r.status === 200).length).to.be.at.least(AGENT_DEFAULTS.requestBurst - 1);
      // The bucket refills before the next test
      await new Promise((r) => setTimeout(r, (AGENT_DEFAULTS.requestBurst / AGENT_DEFAULTS.requestsPerSecond) * 1000 + 200));
    });

    it("claims the node with a passkey over a connection the client trusts through the CA, and signs in again", async () => {
      const begin = await ask("/o/auth/claim/begin", { body: { secret: SECRET, label: "ipad" } });
      expect(begin.status, JSON.stringify(begin.body)).to.equal(200);
      expect(begin.body.publicKey.rp.id).to.equal("node.test");
      const finish = await ask("/o/auth/claim/finish", { body: { secret: SECRET, credential: owner.create(begin.body.publicKey) } });
      expect(finish.status, JSON.stringify(finish.body)).to.equal(200);
      const cookie = String(finish.headers["set-cookie"]?.[0]).split(";")[0];
      expect((await ask("/o/status", { cookie })).status).to.equal(200);
      const login = await ask("/o/auth/login/begin", { body: {} });
      expect((await ask("/o/auth/login/finish", { body: { credential: owner.get(login.body.publicKey) } })).status).to.equal(200);
    });

    it("takes a rotated CA on reload, audits it, and serves a certificate the old CA does not verify", async () => {
      const before = agent.tlsMaterial!;
      rotateLocalCa(config.tls, path.join(dir, "agent", "tls"));
      agent.checkTls(true);
      const now = agent.tlsMaterial!;
      expect(now.ca!.fingerprint).to.not.equal(before.ca!.fingerprint);
      const entries = auditOf(dir).filter((e) => e.action === "tls.ca");
      expect(entries).to.have.length(2);
      expect(entries[1].detail).to.include("changed on disk").and.include(now.ca!.fingerprint);
      const err = await ask("/o/auth/state").then(
        () => undefined,
        (e) => e.code
      );
      expect(err).to.equal("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
      ca = now.ca!.certPem;
      expect((await ask("/o/auth/state")).cert).to.equal(now.fingerprint);
      // Nothing more when nothing changed
      agent.checkTls(true);
      expect(auditOf(dir).filter((e) => e.action === "tls.ca")).to.have.length(2);
    });

    it("makes a new CA when a name it does not permit is added while it runs, and says so", async () => {
      const before = agent.tlsMaterial!.ca!.fingerprint;
      (agent as any).config.tls.hostnames.push("other.example");
      agent.checkTls(false);
      expect(agent.tlsMaterial!.ca!.fingerprint).to.not.equal(before);
      const last = auditOf(dir).filter((e) => e.action === "tls.ca").at(-1)!;
      expect(last.detail).to.include("do not permit").and.include("devices must trust");
      (agent as any).config.tls.hostnames.pop();
    });
  });

  describe("the CA download in other modes", () => {
    it("is not served in self-signed mode, nor over plain HTTP", async () => {
      for (const tls of [tlsOf({}), TLS_DEFAULTS]) {
        const dir = nodeDir();
        const port = await freePort();
        const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port, nodeDir: dir, node: "http://127.0.0.1:1", tls: { ...tls, hostnames: [...tls.hostnames] } }, UI, SEPARATE_USER);
        await agent.listen();
        try {
          if (tls.mode === "off") {
            const status = await new Promise<number>((resolve, reject) =>
              http.get({ host: "127.0.0.1", port, path: "/ca.crt", headers: { host: `127.0.0.1:${port}` } }, (res) => (res.resume(), resolve(res.statusCode!))).on("error", reject)
            );
            expect(status).to.equal(404);
          } else {
            expect((await call(port, agent.tlsMaterial!.certPem, "/ca.crt", { origin: null })).status).to.equal(404);
            expect((await call(port, agent.tlsMaterial!.certPem, "/ca.mobileconfig", { origin: null })).status).to.equal(404);
          }
        } finally {
          await agent.close();
        }
      }
    });
  });
});
