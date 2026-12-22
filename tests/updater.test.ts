import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { createHash, generateKeyPairSync, sign } from "crypto";
import { execFileSync } from "child_process";
import { parseActionWindows, AuditLog, AGENT_DEFAULTS, UpdatesClient, loginChallenge } from "../packages/agent/src/agent";
import {
  Catalog,
  CatalogEntry,
  UPDATER_DEFAULTS,
  UpdaterConfig,
  Updater,
  UpdaterServer,
  ApprovalError,
  NonceStore,
  attestPayload,
  availableUpdate,
  compareVersions,
  entryRefusal,
  fetchVerified,
  installRelease,
  listTarball,
  loadProfile,
  profilePayload,
  readPointer,
  releaseDir,
  runHandler,
  runCommand,
  writableInChain,
  PROCESS_UPDATER_ACCESS,
  entryHash,
  handlerTimeoutMs,
  lockfileRefusal,
  engineLogLine,
  checkStatusOwner,
  signCatalog,
  switchPointer,
  tarballUrl,
  updaterStartRefusal,
  testHostChecksOff,
  TEST_HOST_CHECKS_OFF,
  loadUpdaterConfig,
  verifyApproval,
  verifyCatalog,
} from "../packages/updater/src/updater";
import { FAKE_CTL, FAKE_NPM, STUB_HANDLER, SoftPasskey, shrinkwrapOf, integrityOf, listen, makeApproval, makeTgz, packageTgz, selfSignedCert, writePasskeys } from "./updater/fixtures";
import { ActiveLogger, JsonLog } from "../packages/logger/src/index";
import { startCodeloadProxy } from "./helpers/codeload-proxy";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "activeupdate-"));
const ed = () => {
  const p = generateKeyPairSync("ed25519");
  return { priv: p.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), pub: p.publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const TARGET = "linux-x64-node24";
const ENGINE = "@activeledger/activeledger";
const REGISTRY = "https://registry.example";
const NPMRC = "/etc/activeledger/updater.npmrc";

const r1 = ed();
const r2 = ed();
const r3 = ed();
const SIGNERS = [
  { id: "r1", publicPem: r1.pub },
  { id: "r2", publicPem: r2.pub },
];

/** /proc socket tables and processes for the ownership check */
const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const row = (addr: string, port: number, inode: string, st = "0A") => `   0: ${addr}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1\n`;
const LOOP4 = "0100007F";
const ANY6 = "0".repeat(32);
/** A /proc with the given socket rows and processes (pid -> socket inodes held, parent) */
const fakeProc = (v4: string, v6: string, procs: Record<string, { sockets: string[]; ppid?: string }>, pidFile = "4000") => ({
  readFile: (p: string) => {
    if (p === "/run/node.pid") return pidFile;
    if (p === "/proc/net/tcp") return HEAD + v4;
    if (p === "/proc/net/tcp6") return HEAD + v6;
    const m = /^\/proc\/(\d+)\/stat$/.exec(p);
    if (m && procs[m[1]]) return `${m[1]} (node) S ${procs[m[1]].ppid ?? "1"} 0 0`;
    throw new Error("ENOENT");
  },
  readdir: (p: string) => {
    if (p === "/proc") return [...Object.keys(procs), "self", "net"];
    const m = /^\/proc\/(\d+)\/fd$/.exec(p);
    if (m && procs[m[1]]) return procs[m[1]].sockets.map((_, i) => String(i + 3));
    throw new Error("EACCES");
  },
  readlink: (p: string) => {
    const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(p)!;
    return `socket:[${procs[m[1]].sockets[Number(m[2]) - 3]}]`;
  },
});

/** A host where the updater can write nothing above its handlers */
const SEALED = { uid: () => 1000, canWrite: () => false, exists: () => true };

/** Configs the updater refuses, each with the words of its refusal */
const CONFIG_REFUSALS = (ok: any): [any, string][] => [
  [{ ...ok, approvals: { ...ok.approvals, thresholds: { update: 1 } } }, "approvals.thresholds.rollback is required"],
  [{ ...ok, agent: { stop: [], start: [], restart: [] } }, "agent updates need agent.restart"],
  [{ ...ok, agent: { stop: ["/bin/systemctl", "stop", "a"], start: [], restart: [] } }, "agent updates need agent.restart"],
  [{ ...ok, agent: { stop: [], start: [], restart: ["systemctl restart a"] } }, "agent updates need agent.restart"],
  [{ ...ok, catalog: { ...ok.catalog, minVersions: { engine: "5.13", agent: "1.0.0" } } }, "catalog.minVersions.engine must be x.y.z"],
  [{ ...ok, catalog: { ...ok.catalog, minVersions: { engine: "5.0.0" } } }, "catalog.minVersions.agent must be x.y.z"],
  [{ ...ok, approvals: { ...ok.approvals, thresholds: { rollback: 2 } } }, "approvals.thresholds.update is required"],
  [{ ...ok, catalog: { ...ok.catalog, signers: [SIGNERS[0], { id: "r9", publicPem: SIGNERS[0].publicPem }], threshold: 1 } }, "catalog.signers must not repeat"],
  [{ ...ok, catalog: { ...ok.catalog, signers: [SIGNERS[0], { ...SIGNERS[1], id: "r1" }], threshold: 1 } }, "catalog.signers must not repeat"],
  [{ ...ok, approvals: { ...ok.approvals, approvers: [ok.approvals.approvers[0], { ...ok.approvals.approvers[0], credentialId: "d".repeat(43) }] } }, "approvals.approvers must not repeat"],
  [{ ...ok, approvals: { ...ok.approvals, approvers: [ok.approvals.approvers[0], { ...ok.approvals.approvers[0], publicKeyHash: "e".repeat(64) }] } }, "approvals.approvers must not repeat"],
  [{ ...ok, approvals: { ...ok.approvals, cancelSeconds: 300 } }, "approvals.cancelSeconds must be"],
  [{ ...ok, health: { logFailCodes: [] } }, "logFailCodes"],
  [{ ...ok, node: { ...ok.node, pidFile: "" } }, "node.pidFile is required"],
  [{ ...ok, node: { ...ok.node, logFormat: "text" } }, 'node.logFormat must be "json"'],
  [{ ...ok, node: { ...ok.node, logFormat: undefined } }, 'node.logFormat must be "json"'],
  [{ ...ok, preflight: { minFreeBytes: "1G" } }, "preflight.minFreeBytes must be a whole number"],
  [{ ...ok, preflight: { minFreeBytes: 1, minFreeMemBytes: "1G" } }, "preflight.minFreeMemBytes must be a whole number"],
  [{ ...ok, health: { ...ok.health, timeoutSeconds: "x" } }, "health.timeoutSeconds must be a number"],
  [{ ...ok, profile: { file: "/etc/activeledger/profile.json", signers: SIGNERS, threshold: "x" } }, "profile.signers and profile.threshold are required"],
  [{ ...ok, roll: { start: "02:00", timezone: "UTC", order: ["n"], slotMinutes: "x" } }, "roll.slotMinutes must be"],
  [{ ...ok, health: { ...ok.health, ownerCheck: "no" } }, "health.ownerCheck must be true or false"],
  [{ ...ok, socket: "", host: "127.0.0.1", port: 7000 }, "tcpSecret (32 characters or more) is required"],
  [{ ...ok, socket: "", host: "127.0.0.1", port: 7000, tcpSecret: "short" }, "tcpSecret (32 characters or more) is required"],
  [{ ...ok, registryExtraHosts: "codeload.github.com" }, "registryExtraHosts must be a list of host names"],
  [{ ...ok, registryExtraHosts: ["https://codeload.github.com"] }, "registryExtraHosts must be a list of host names"],
  [{ ...ok, registryExtraHosts: ["codeload.github.com:443"] }, "registryExtraHosts must be a list of host names"],
  [{ ...ok, registryExtraHosts: ["*.github.com"] }, "registryExtraHosts must be a list of host names"],
  [{ ...ok, registryExtraHosts: ["127.0.0.1"] }, "registryExtraHosts must be a list of host names"],
];

const baseCatalog = (entries: Partial<CatalogEntry>[], over: Partial<Catalog> = {}): Catalog => ({
  schemaVersion: 0,
  sequence: 5,
  issuedAt: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
  revoked: [],
  entries: entries.map((e) => ({ component: "engine", kind: "npm-package", version: "5.15.0", target: TARGET, integrity: `sha512-${"A".repeat(86)}==`, notes: "notes", ...(e.kind === "external" ? {} : { shrinkwrap: shrinkwrapOf(ENGINE, e.version ?? "5.15.0") }), ...e }) as CatalogEntry),
  signatures: [],
  ...over,
});
const signed = (c: Catalog, keys = [["r1", r1.priv], ["r2", r2.priv]]) => keys.reduce((acc, [id, k]) => signCatalog(acc, id, k), c);

describe("Updater (activeupdate)", () => {
  describe("versions and the catalog", () => {
    it("orders versions, pre-releases below their release", () => {
      expect(compareVersions("5.15.0", "5.14.9")).to.equal(1);
      expect(compareVersions("5.15.0-rc.1", "5.15.0")).to.equal(-1);
      expect(compareVersions("5.15.0-rc.2", "5.15.0-rc.10")).to.equal(-1);
      expect(compareVersions("1.2.3", "1.2.3")).to.equal(0);
      expect(() => compareVersions("1.2", "1.2.3")).to.throw("not a version");
    });

    const verify = (c: unknown, o: any = {}) => verifyCatalog(c, { signers: SIGNERS, threshold: 2, now: Date.now(), ...o });
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
        return "OK";
      } catch (e: any) {
        return e.code;
      }
    };

    it("refuses an npm-package entry without the sha256 of its npm-shrinkwrap.json", () => {
      let why = "";
      try {
        verify(signed(baseCatalog([{ shrinkwrap: undefined }])));
      } catch (e: any) {
        why = e.message;
      }
      expect(why).to.include("shrinkwrap must be the sha256");
      let bad = "";
      try {
        verify(signed(baseCatalog([{ validUntil: "someday" }])));
      } catch (e: any) {
        bad = e.message;
      }
      expect(bad).to.include("validUntil must be an ISO time");
      expect(codeOf(() => verify(signed(baseCatalog([{ shrinkwrap: "ab".repeat(32) }]))))).to.equal("OK");
    });

    it("accepts a catalog signed by the threshold, and refuses a bad signature, too few signers, unknown signers and a repeated signer", () => {
      const c = signed(baseCatalog([{}]));
      expect(verify(c).signers).to.have.members(["r1", "r2"]);
      expect(codeOf(() => verify(signed(baseCatalog([{}]), [["r1", r1.priv]])))).to.equal("THRESHOLD");
      const bad = { ...c, signatures: c.signatures.map((s) => ({ ...s, sig: Buffer.from(s.sig, "base64").map((b, i) => (i === 3 ? b ^ 1 : b)).toString("base64") })) };
      expect(codeOf(() => verify(bad))).to.equal("SIGNATURE");
      expect(codeOf(() => verify(signed(baseCatalog([{}]), [["r1", r3.priv], ["r2", r3.priv]])))).to.equal("SIGNATURE");
      const twice = { ...c, signatures: [c.signatures[0], c.signatures[0]] };
      expect(codeOf(() => verify(twice))).to.equal("THRESHOLD");
      expect(codeOf(() => verify(signed(baseCatalog([{}]), [["r3", r3.priv], ["r1", r1.priv]])))).to.equal("THRESHOLD");
    });

    it("refuses a stale catalog, one from the future, and a sequence that goes back or repeats with other content", () => {
      expect(codeOf(() => verify(signed(baseCatalog([{}], { expiresAt: new Date(Date.now() - 1000).toISOString() }))))).to.equal("EXPIRED");
      expect(codeOf(() => verify(signed(baseCatalog([{}], { issuedAt: new Date(Date.now() + 3600_000).toISOString() }))))).to.equal("NOT_YET");
      const c = signed(baseCatalog([{}]));
      const v = verify(c);
      expect(codeOf(() => verify(c, { stored: { sequence: 5, hash: v.hash } }))).to.equal("OK");
      expect(codeOf(() => verify(c, { stored: { sequence: 6, hash: "x" } }))).to.equal("SEQUENCE");
      expect(codeOf(() => verify(signed(baseCatalog([{ notes: "other" }])), { stored: { sequence: 5, hash: v.hash } }))).to.equal("SEQUENCE");
    });

    it("refuses any change to a signed entry's fields", () => {
      const c = signed(baseCatalog([{}]));
      for (const change of [{ version: "5.15.1" }, { target: "linux-arm64-node24" }, { integrity: `sha512-${"B".repeat(86)}==` }, { notes: "changed" }, { minBuild: 1 }]) {
        const t = { ...c, entries: [{ ...c.entries[0], ...change }] };
        expect(codeOf(() => verify(t)), JSON.stringify(change)).to.equal("SIGNATURE");
      }
      expect(codeOf(() => verify({ ...c, sequence: 6 }))).to.equal("SIGNATURE");
      expect(codeOf(() => verify({ ...c, revoked: [] as any, entries: [] }))).to.equal("SIGNATURE");
    });

    it("refuses revoked, downgrade, same version, below the pinned minimum, another target, and a build the node does not run", () => {
      const c = baseCatalog([{ version: "5.15.0" }], { revoked: [{ component: "engine", version: "5.15.1" }] });
      const e = c.entries[0];
      const check = { component: "engine", target: TARGET, installed: "5.14.0" };
      expect(entryRefusal(c, e, check)).to.equal(undefined);
      expect(entryRefusal(c, { ...e, version: "5.15.1" }, check)?.code).to.equal("REVOKED");
      expect(entryRefusal(c, { ...e, version: "5.13.0" }, check)?.code).to.equal("DOWNGRADE");
      expect(entryRefusal(c, { ...e, version: "5.14.0" }, check)?.code).to.equal("DOWNGRADE");
      expect(entryRefusal(c, e, { ...check, installed: undefined, firstInstall: true, minVersion: "5.16.0" })?.code).to.equal("BELOW_MINIMUM");
      // No installed version recorded, or one that is not x.y.z: refused unless the host allows a first install
      expect(entryRefusal(c, e, { ...check, installed: undefined })?.code).to.equal("DOWNGRADE");
      expect(entryRefusal(c, e, { ...check, installed: "garbage" })?.code).to.equal("DOWNGRADE");
      expect(entryRefusal(c, e, { ...check, installed: undefined, firstInstall: true })).to.equal(undefined);
      // An entry's own validity times
      const past = new Date(Date.now() - 1000).toISOString();
      const later = new Date(Date.now() + 3600_000).toISOString();
      expect(entryRefusal(c, { ...e, validUntil: past }, check)?.code).to.equal("EXPIRED");
      expect(entryRefusal(c, { ...e, validFrom: later }, check)?.code).to.equal("NOT_YET");
      expect(entryRefusal(c, { ...e, validFrom: past, validUntil: later }, check)).to.equal(undefined);
      expect(entryHash({ sha256: null as any, integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` })).to.equal("01".repeat(64));
      expect(entryRefusal(c, { ...e, target: "linux-arm64-node24" }, check)?.code).to.equal("WRONG_TARGET");
      expect(entryRefusal(c, { ...e, minBuild: 51500 }, { ...check, currentBuild: 51400 })?.code).to.equal("BUILD");
      const many = baseCatalog([{ version: "5.15.0" }, { version: "5.16.0" }, { version: "5.17.0", target: "other" }]);
      expect(availableUpdate(many, check).entry?.version).to.equal("5.16.0");
      expect(availableUpdate(many, check).refused.map((r) => r.code)).to.deep.equal(["WRONG_TARGET"]);
    });
  });

  describe("registry fetch (fake https registry)", function () {
    this.timeout(20000);
    let dir: string;
    let port: number;
    let server: https.Server;
    let ca: string;
    const tgz = packageTgz(ENGINE, "5.15.0");
    const sockets = new Set<any>();

    before(async () => {
      dir = tmp();
      const tls = selfSignedCert(dir);
      ca = tls.cert;
      server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
        const u = req.url ?? "";
        if (u.endsWith("activeledger-5.15.0.tgz")) {
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": tgz.length });
          return res.end(tgz);
        }
        if (u === "/html") return res.writeHead(200, { "content-type": "text/html" }).end("<html>");
        if (u === "/big") return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 10_000_000 }).end();
        if (u === "/stream-big") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.write(Buffer.alloc(300_000));
          return res.end(Buffer.alloc(300_000));
        }
        if (u === "/to-http") return res.writeHead(302, { location: `http://127.0.0.1:${port}/x.tgz` }).end();
        if (u === "/to-other") return res.writeHead(302, { location: `https://localhost:${port}/@activeledger/activeledger/-/activeledger-5.15.0.tgz` }).end();
        if (u === "/slow") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          return res.write("x");
        }
        res.writeHead(404).end();
      });
      server.on("connection", (s) => sockets.add(s));
      port = await listen(server);
    });
    after(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });

    const opts = (o: any = {}) => ({ maxBytes: 1_000_000, timeoutMs: 3000, allowHosts: [], contentTypes: ["application/octet-stream"], ca, integrity: integrityOf(tgz), ...o });
    const code = async (url: string, o: any = {}) => {
      try {
        await fetchVerified(url, dir, opts(o));
        return "OK";
      } catch (e: any) {
        return e.code;
      }
    };
    const registry = () => `https://127.0.0.1:${port}`;

    it("fetches the exact tarball and checks its sha512 against the signed integrity", async () => {
      const r = await fetchVerified(tarballUrl(registry(), ENGINE, "5.15.0"), dir, opts());
      expect(r.integrity).to.equal(integrityOf(tgz));
      expect(fs.statSync(r.file).mode & 0o777).to.equal(0o600);
      expect(await code(tarballUrl(registry(), ENGINE, "5.15.0"), { integrity: `sha512-${"A".repeat(86)}==` })).to.equal("INTEGRITY");
      // A refused download leaves no file behind
      expect(fs.readdirSync(dir).filter((f) => f.endsWith(".part")).length).to.equal(1);
    });

    it("refuses http, a wrong content type, an oversize answer (declared or streamed), a redirect to http or another host, and a timeout", async () => {
      expect(await code(`http://127.0.0.1:${port}/x.tgz`)).to.equal("NOT_HTTPS");
      expect(await code(`${registry()}/html`)).to.equal("CONTENT_TYPE");
      expect(await code(`${registry()}/big`)).to.equal("TOO_LARGE");
      expect(await code(`${registry()}/stream-big`, { maxBytes: 500_000 })).to.equal("TOO_LARGE");
      expect(await code(`${registry()}/to-http`)).to.equal("NOT_HTTPS");
      expect(await code(`${registry()}/to-other`)).to.equal("HOST");
      expect(await code(`${registry()}/to-other`, { allowHosts: [`localhost:${port}`] })).to.equal("OK");
      expect(await code(`${registry()}/slow`, { timeoutMs: 300 })).to.equal("TIMEOUT");
      expect(() => tarballUrl(registry(), "../x", "1.0.0")).to.throw("not an npm package name");
    });
  });

  describe("tarball members", () => {
    let dir: string;
    before(() => (dir = tmp()));
    const check = (members: any[]) => {
      const f = path.join(dir, `t${Math.random()}.tgz`);
      fs.writeFileSync(f, makeTgz(members));
      try {
        return listTarball(f).length;
      } catch (e: any) {
        return e.message as string;
      }
    };
    const pkg = { name: "package/package.json", data: "{}" };

    it("lists an npm pack tarball and refuses names outside package/, absolute paths, .., links, devices, duplicates and a missing package.json", () => {
      expect(check([pkg, { name: "package/lib", type: "5" }, { name: "package/lib/a.js", data: "1" }])).to.equal(3);
      expect(check([pkg, { name: "other/a.js", data: "1" }])).to.include("outside package/");
      expect(check([pkg, { name: "/etc/passwd", data: "1" }])).to.include("absolute");
      expect(check([pkg, { name: "package/../../x", data: "1" }])).to.include("..");
      expect(check([pkg, { name: "package/link", type: "2", link: "/etc/passwd" }])).to.include("link");
      expect(check([pkg, { name: "package/hard", type: "1", link: "package/package.json" }])).to.include("link");
      expect(check([pkg, { name: "package/dev", type: "3" }])).to.include("special");
      expect(check([pkg, { name: "package/.npmrc", data: "registry=http://x" }])).to.include("npm or yarn config");
      expect(check([pkg, { name: "package/lib/.npmrc", data: "x" }])).to.include("npm or yarn config");
      expect(check([pkg, { name: "package/.yarnrc.yml", data: "x" }])).to.include("npm or yarn config");
      expect(check([pkg, { name: "package/package.json", data: "{}" }])).to.include("duplicate");
      expect(check([{ name: "package/a.js", data: "1" }])).to.include("no package/package.json");
      fs.writeFileSync(path.join(dir, "plain.tgz"), "not gzip");
      expect(() => listTarball(path.join(dir, "plain.tgz"))).to.throw("not gzip");
      expect(() => {
        fs.writeFileSync(path.join(dir, "cap.tgz"), makeTgz([pkg, { name: "package/big", data: Buffer.alloc(4096) }]));
        listTarball(path.join(dir, "cap.tgz"), { maxUnpackedBytes: 1000, maxMembers: 10 });
      }).to.throw("past the cap");
    });
  });

  describe("side-by-side install and the pointer", function () {
    this.timeout(20000);
    it("installs into a new versioned folder with scripts off and offline, switches the pointer atomically, and switches back", async () => {
      const dir = tmp();
      const npm = path.join(dir, "npm.js");
      fs.writeFileSync(npm, FAKE_NPM);
      const root = path.join(dir, "install");
      fs.mkdirSync(root);
      const installed: string[] = [];
      for (const v of ["5.14.0", "5.15.0"]) {
        const t = path.join(dir, `${v}.tgz`);
        fs.writeFileSync(t, packageTgz(ENGINE, v));
        const r = await installRelease({ npm: [process.execPath, npm], installRoot: root, component: "engine", packageName: ENGINE, version: v, integrity: integrityOf(fs.readFileSync(t)), shrinkwrap: shrinkwrapOf(ENGINE, v), registry: REGISTRY, npmrc: NPMRC, tarball: t, timeoutMs: 10000 });
        expect(r.dir).to.equal(releaseDir(root, "engine", v, integrityOf(fs.readFileSync(t))));
        expect(JSON.parse(fs.readFileSync(path.join(r.dir, "node_modules/@activeledger/activeledger/package.json"), "utf8")).version).to.equal(v);
        installed.push(r.dir);
        const again = await installRelease({ npm: [process.execPath, npm], installRoot: root, component: "engine", packageName: ENGINE, version: v, integrity: integrityOf(fs.readFileSync(t)), shrinkwrap: shrinkwrapOf(ENGINE, v), registry: REGISTRY, npmrc: NPMRC, tarball: t, timeoutMs: 10000 });
        expect(again.already).to.equal(true);
      }
      switchPointer(root, "engine", installed[0]);
      expect(readPointer(root, "engine")).to.equal(installed[0]);
      switchPointer(root, "engine", installed[1]);
      expect(readPointer(root, "engine")).to.equal(installed[1]);
      expect(fs.lstatSync(path.join(root, "current", "engine")).isSymbolicLink()).to.equal(true);
      switchPointer(root, "engine", installed[0]);
      expect(readPointer(root, "engine")).to.equal(installed[0]);
      expect(() => switchPointer(root, "engine", dir)).to.throw("not a release folder");
      // A package that is not the one named is refused and leaves no folder
      const wrong = path.join(dir, "wrong.tgz");
      fs.writeFileSync(wrong, packageTgz("other", "5.16.0"));
      let err = "";
      await installRelease({ npm: [process.execPath, npm], installRoot: root, component: "engine", packageName: ENGINE, version: "5.16.0", integrity: integrityOf(fs.readFileSync(wrong)), shrinkwrap: shrinkwrapOf("other", "5.16.0"), registry: REGISTRY, npmrc: NPMRC, tarball: wrong, timeoutMs: 10000 }).catch((e) => (err = e.message));
      expect(err).to.include("not @activeledger/activeledger@5.16.0");
      expect(fs.readdirSync(path.join(root, "releases", "engine")).length).to.equal(2);
      // npm ci ran in the package with the pinned npmrc
      expect(JSON.parse(fs.readFileSync(path.join(installed[0], "node_modules", ...ENGINE.split("/"), "node_modules", ".ci"), "utf8"))).to.deep.equal({ userconfig: NPMRC, registry: REGISTRY });
      // No shrinkwrap, or one that is not the signed one: refused, no folder left
      const refusedWith = async (tgz: Buffer, shrinkwrap: string) => {
        const f = path.join(dir, "r.tgz");
        fs.writeFileSync(f, tgz);
        let m = "";
        await installRelease({ npm: [process.execPath, npm], installRoot: root, component: "engine", packageName: ENGINE, version: "5.16.0", integrity: integrityOf(tgz), shrinkwrap, registry: REGISTRY, npmrc: NPMRC, tarball: f, timeoutMs: 10000 }).catch((e) => (m = e.message));
        return m;
      };
      expect(await refusedWith(packageTgz(ENGINE, "5.16.0", false), shrinkwrapOf(ENGINE, "5.16.0"))).to.include("has no npm-shrinkwrap.json");
      expect(await refusedWith(packageTgz(ENGINE, "5.16.0"), "0".repeat(64))).to.include("does not match the signed catalog entry");
      expect(fs.readdirSync(path.join(root, "releases", "engine")).length).to.equal(2);
    });

    it("runs the real npm ci with the pinned npmrc as its only config (npm 11 refuses one file as both user and global config)", async () => {
      const dir = tmp();
      const root = path.join(dir, "install");
      fs.mkdirSync(root);
      const npmrc = path.join(dir, "updater.npmrc");
      fs.writeFileSync(npmrc, `registry=${REGISTRY}/\n`);
      const t = path.join(dir, "r.tgz");
      fs.writeFileSync(t, packageTgz(ENGINE, "5.15.0"));
      let output: string[] = [];
      const r = await installRelease({ npm: ["npm"], installRoot: root, component: "engine", packageName: ENGINE, version: "5.15.0", integrity: integrityOf(fs.readFileSync(t)), shrinkwrap: shrinkwrapOf(ENGINE, "5.15.0"), registry: REGISTRY, npmrc, tarball: t, timeoutMs: 60000 }).catch((e) => {
        output = e.output ?? [];
        throw new Error(`${e.message}: ${output.join(" | ")}`);
      });
      expect(r.already).to.equal(false);
      expect(fs.existsSync(path.join(r.dir, "node_modules", ...ENGINE.split("/"), "package.json"))).to.equal(true);
    });

    it("installs with the real npm ci a dependency pinned to a codeload.github.com archive, from that exact URL, and refuses changed bytes", async function () {
      this.timeout(60000);
      const dir = tmp();
      // A TLS server named codeload.github.com, 127.0.0.1 and localhost, trusted only by this npmrc's cafile, reached
      // through a CONNECT proxy that tunnels codeload.github.com:443 and nothing else (tests/helpers/codeload-proxy.ts)
      const key = path.join(dir, "key.pem");
      const cert = path.join(dir, "cert.pem");
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:codeload.github.com"], { stdio: "ignore" });
      const commit = "9ec36de7709996c58dce03d63796216c90a17136";
      const archive = makeTgz([
        { name: `sock-${commit}/package.json`, data: JSON.stringify({ name: "sock", version: "20.71.0" }) },
        { name: `sock-${commit}/index.js`, data: "module.exports = 'sock';\n" },
      ]);
      let serve = archive;
      const seen: string[] = [];
      const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
        seen.push(`${req.headers.host} ${req.url}`);
        if (req.url === `/example/sock/tar.gz/${commit}`) return res.end(serve);
        res.writeHead(404).end();
      });
      const port = await listen(server);
      const proxy = await startCodeloadProxy(port);
      try {
        const registry = `https://127.0.0.1:${port}`;
        const url = `https://codeload.github.com/example/sock/tar.gz/${commit}`;
        const npmrc = path.join(dir, "updater.npmrc");
        fs.writeFileSync(npmrc, `registry=${registry}/\ncafile=${cert}\nhttps-proxy=${proxy.url}\nnoproxy=127.0.0.1,localhost\nfetch-retries=0\n`);
        const release = (v: string) => {
          const shrinkwrap = JSON.stringify({ name: ENGINE, version: v, lockfileVersion: 3, requires: true, packages: { "": { name: ENGINE, version: v, dependencies: { sock: url } }, "node_modules/sock": { version: "20.71.0", resolved: url, integrity: integrityOf(archive) } } });
          const t = path.join(dir, `${v}.tgz`);
          fs.writeFileSync(t, makeTgz([{ name: "package/package.json", data: JSON.stringify({ name: ENGINE, version: v, dependencies: { sock: url } }) }, { name: "package/npm-shrinkwrap.json", data: shrinkwrap }]));
          return { tarball: t, integrity: integrityOf(fs.readFileSync(t)), shrinkwrap: createHash("sha256").update(shrinkwrap).digest("hex") };
        };
        const root = path.join(dir, "install");
        fs.mkdirSync(root);
        const install = (v: string, extra: string[]) => installRelease({ npm: ["npm"], installRoot: root, component: "engine", packageName: ENGINE, version: v, ...release(v), registry, npmrc, registryExtraHosts: extra, timeoutMs: 50000 });
        // Not on the allow-list: refused before npm runs
        let m = "";
        await install("5.15.0", []).catch((e) => (m = e.message));
        expect(m).to.include("does not resolve to");
        expect(seen).to.deep.equal([]);
        const r = await install("5.15.0", ["codeload.github.com"]).catch((e) => {
          throw new Error(`${e.message}: ${(e.output ?? []).join(" | ")}`);
        });
        expect(fs.readFileSync(path.join(r.dir, "node_modules", ...ENGINE.split("/"), "node_modules", "sock", "index.js"), "utf8")).to.include("sock");
        // npm asked codeload.github.com for the archive by its own URL, through the tunnel; nothing was moved onto the registry host
        expect(seen.filter((l) => l.includes("/tar.gz/"))).to.deep.equal([`codeload.github.com /example/sock/tar.gz/${commit}`]);
        expect(proxy.log).to.deep.equal(["CONNECT codeload.github.com:443"]);
        // The archive changed upstream: npm ci fails on the sha512 and no release folder is left
        serve = Buffer.concat([archive, Buffer.from("x")]);
        m = "";
        await install("5.16.0", ["codeload.github.com"]).catch((e) => (m = `${e.message} ${(e.output ?? []).join(" ")}`));
        expect(m).to.include("npm ci ended with code");
        expect(m).to.match(/EINTEGRITY|integrity/i);
        expect(fs.readdirSync(path.join(root, "releases", "engine")).filter((d) => d.startsWith("5.16.0") && !d.includes(".cache-"))).to.deep.equal([]);
      } finally {
        server.close();
        proxy.server.close();
      }
    });

    it("accepts only a lockfile whose every dependency comes from the registry over https with a sha512 integrity", () => {
      const sri = `sha512-${"A".repeat(86)}==`;
      const lock = (dep: any) => ({ lockfileVersion: 3, packages: { "": { name: "x" }, "node_modules/dep": dep } });
      expect(lockfileRefusal(lock({ resolved: `${REGISTRY}/dep/-/dep-1.0.0.tgz`, integrity: sri }), REGISTRY)).to.equal(undefined);
      expect(lockfileRefusal(lock({ resolved: "https://elsewhere.example/dep.tgz", integrity: sri }), REGISTRY)).to.include("does not resolve to");
      expect(lockfileRefusal(lock({ resolved: `${REGISTRY}/dep/-/dep-1.0.0.tgz` }), REGISTRY)).to.include("no sha512 integrity");
      expect(lockfileRefusal(lock({ resolved: `${REGISTRY}/dep/-/dep-1.0.0.tgz`, integrity: "sha1-abc" }), REGISTRY)).to.include("no sha512 integrity");
      expect(lockfileRefusal(lock({ link: true, resolved: "../dep" }), REGISTRY)).to.include("is a link");
      expect(lockfileRefusal(lock({ resolved: "git+ssh://git@example/dep.git", integrity: sri }), REGISTRY)).to.include("does not resolve to");
      expect(lockfileRefusal({ lockfileVersion: 1, dependencies: {} }, REGISTRY)).to.include("lockfileVersion 2 or later");
      expect(lockfileRefusal(lock({}), "http://registry.example")).to.equal("the registry must be https");
      // registryExtraHosts: a listed host with sha512; on codeload.github.com only the archive of a full commit
      const commit = "9ec36de7709996c58dce03d63796216c90a17136";
      const codeload = `https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/${commit}`;
      const extra = ["codeload.github.com"];
      expect(lockfileRefusal(lock({ resolved: codeload, integrity: sri }), REGISTRY)).to.include("does not resolve to");
      expect(lockfileRefusal(lock({ resolved: codeload, integrity: sri }), REGISTRY, extra)).to.equal(undefined);
      expect(lockfileRefusal(lock({ resolved: codeload }), REGISTRY, extra)).to.include("no sha512 integrity");
      for (const bad of [
        codeload.replace("https:", "http:"),
        codeload.replace("codeload.github.com", "codeload.github.com:8443"),
        codeload.replace("https://", "https://user@"),
        `${codeload}?x=1`,
        `${codeload}#x`,
        codeload.slice(0, -1),
        codeload.replace("/tar.gz/", "/zip/"),
        `https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/master`,
        `https://codeload.github.com/a/b/c/tar.gz/${commit}`,
        `https://github.com/uNetworking/uWebSockets.js/archive/${commit}.tar.gz`,
        `https://codeload.github.com.evil.example/uNetworking/uWebSockets.js/tar.gz/${commit}`,
      ]) {
        expect(lockfileRefusal(lock({ resolved: bad, integrity: sri }), REGISTRY, extra), bad).to.include("does not resolve to");
      }
      // Another listed host: any plain https URL on it
      expect(lockfileRefusal(lock({ resolved: "https://files.example/dep.tgz", integrity: sri }), REGISTRY, ["files.example"])).to.equal(undefined);
      expect(lockfileRefusal(lock({ resolved: "https://files.example/dep.tgz", integrity: sri }), REGISTRY, extra)).to.include("or an allowed archive on codeload.github.com");
    });
  });

  describe("approvals, verified by the updater itself", () => {
    let dir: string;
    let config: UpdaterConfig;
    let nonces: NonceStore;
    const a = new SoftPasskey("tablet");
    const b = new SoftPasskey("phone");
    const reader = new SoftPasskey("reader");
    const expect1 = { action: "update" as const, component: "engine", version: "5.15.0", target: TARGET, integrity: `sha512-${"A".repeat(86)}==`, sha256: null };
    const fields = { params: { component: "engine", integrity: expect1.integrity } };

    beforeEach(() => {
      dir = tmp();
      const passkeys = path.join(dir, "passkeys.json");
      writePasskeys(passkeys, [a, b]);
      const data = JSON.parse(fs.readFileSync(passkeys, "utf8"));
      data.owners.push(reader.owner(["read"]));
      fs.writeFileSync(passkeys, JSON.stringify(data));
      config = { ...UPDATER_DEFAULTS, nodeId: "node1", approvals: { ...UPDATER_DEFAULTS.approvals, passkeys, rpId: "node.example", origins: ["https://node.example"], thresholds: {}, cancelSeconds: 0, approvers: [a.approver(), b.approver()] } };
      nonces = new NonceStore(path.join(dir, "nonces.json"));
    });
    const code = (rec: any, ex: any = expect1, now = Date.now(), firstSeen?: number) => {
      try {
        verifyApproval(rec, ex, config, nonces, now, undefined, firstSeen);
        return "OK";
      } catch (e: any) {
        return e instanceof ApprovalError ? e.code : `other: ${e.message}`;
      }
    };

    it("accepts an approval whose assertions verify, and refuses the same approval once its nonce is used", () => {
      const rec = makeApproval([a], fields);
      expect(code(rec)).to.equal("OK");
      nonces.add(rec.nonce);
      expect(code(rec)).to.equal("REPLAY");
      expect(new NonceStore(path.join(dir, "nonces.json")).has(rec.nonce)).to.equal(true);
    });

    it("refuses an assertion made for a login challenge: approval challenges carry their own prefix", () => {
      expect(Buffer.from(makeApproval([a], fields).grants[0].challenge, "base64url").subarray(0, 14).toString()).to.equal("al-approve-v1\n");
      expect(code(makeApproval([a], fields, Date.now(), { challenge: loginChallenge() }))).to.equal("THRESHOLD");
    });

    it("refuses an approval the agent does not hold as approved, and one an owner revoked", () => {
      expect(code(makeApproval([a], { ...fields, state: "cancelled" }))).to.equal("NOT_APPROVED");
      // A flood does not push a revocation out: old nonces go by age, and a full store refuses new ones
      {
        let t = Date.now();
        let mono = 0;
        const store = new NonceStore(path.join(dir, `flood-${t}.json`), () => t, () => mono);
        store.add("keep-this-nonce");
        const max = NonceStore.MAX;
        NonceStore.MAX = 50;
        try {
          for (let i = 0; i < 49; i++) store.add(`junk-nonce-${i}`);
          expect(() => store.add("one-more-nonce")).to.throw("full");
          expect(store.has("keep-this-nonce")).to.equal(true);
          // The wall clock jumping forward prunes nothing; time that really passed does
          t += 10 * NonceStore.KEEP_MS;
          expect(() => store.add("one-more-nonce")).to.throw("full");
          t -= 10 * NonceStore.KEEP_MS;
          // Store time alone is not enough: the approval's wall-clock expiry plus skew must pass too
          mono += NonceStore.KEEP_MS + 1000;
          expect(() => store.add("one-more-nonce")).to.throw("full");
          t += NonceStore.KEEP_MS + NonceStore.SKEW_MS + 1000;
          store.add("one-more-nonce");
          expect(store.has("keep-this-nonce")).to.equal(false);
          // The wall clock stepping below the highest time seen (here after the forward jump) refuses approvals, also after a restart
          expect(store.clockRefusal()).to.equal(undefined);
          const file = (store as any).file;
          t -= 2 * NonceStore.BACKWARD_TOLERANCE_MS;
          expect(store.clockRefusal()).to.include("fix the clock first");
          expect(new NonceStore(file, () => t, () => mono).clockRefusal()).to.include("fix the clock first");
          t += 2 * NonceStore.BACKWARD_TOLERANCE_MS;
          expect(new NonceStore(file, () => t, () => mono).clockRefusal()).to.equal(undefined);
        } finally {
          NonceStore.MAX = max;
        }
      }
      expect(code(makeApproval([a], { ...fields, nonce: "bad nonce!" }))).to.equal("NOT_APPROVED");
      const revoked = new NonceStore(path.join(dir, "revoked.json"));
      const rec = makeApproval([a], fields);
      revoked.add(rec.nonce);
      let c = "";
      try {
        verifyApproval(rec, expect1, config, nonces, Date.now(), revoked);
      } catch (e: any) {
        c = e.code;
      }
      expect(c).to.equal("REVOKED");
    });

    it("refuses another action, component, version, target, hash or node", () => {
      const rec = makeApproval([a], fields);
      expect(code(rec, { ...expect1, action: "rollback" })).to.equal("MISMATCH");
      expect(code(rec, { ...expect1, target: "linux-arm64-node24" })).to.equal("MISMATCH");
      expect(code(rec, { ...expect1, version: "5.16.0" })).to.equal("MISMATCH");
      expect(code(rec, { ...expect1, component: "agent" })).to.equal("MISMATCH");
      expect(code(rec, { ...expect1, integrity: `sha512-${"B".repeat(86)}==` })).to.equal("MISMATCH");
      expect(code(makeApproval([a], { ...fields, node: "node2" }))).to.equal("MISMATCH");
      // A field changed after the owner signed: the challenge no longer matches, so no owner counts
      const changed = makeApproval([a], fields);
      changed.params.integrity = `sha512-${"B".repeat(86)}==`;
      expect(code(changed, { ...expect1, integrity: changed.params.integrity })).to.equal("THRESHOLD");
    });

    it("refuses an expired approval, one with too long a life, a bad signature, another origin, an unknown or read-only key, and a key not pinned here", () => {
      const old = Date.now() - 10 * 60_000;
      expect(code(makeApproval([a], fields, old))).to.equal("EXPIRED");
      expect(code(makeApproval([a], { ...fields, expiresAt: new Date(Date.now() + 3600_000).toISOString() }))).to.equal("NOT_APPROVED");
      expect(code(makeApproval([a], fields, Date.now(), { bad: true }))).to.equal("THRESHOLD");
      expect(code(makeApproval([a], fields, Date.now(), { origin: "https://evil.example" }))).to.equal("THRESHOLD");
      expect(code(makeApproval([new SoftPasskey("stranger")], fields))).to.equal("THRESHOLD");
      expect(code(makeApproval([reader], fields))).to.equal("THRESHOLD");
      config.approvals.approvers = [b.approver()];
      expect(code(makeApproval([a], fields))).to.equal("THRESHOLD");
      expect(code(makeApproval([b], fields))).to.equal("OK");
      // No credential pinned: no approval counts, whatever the passkey copy holds
      config.approvals.approvers = [];
      expect(code(makeApproval([a, b], fields))).to.equal("THRESHOLD");
    });

    it("refuses an approval whose signed fields were changed after the owners signed: times, owners needed, break-glass, cancel window", () => {
      config.approvals.thresholds = { update: 2 };
      const rec = makeApproval([a, b], { ...fields, needed: 2 });
      expect(code(rec)).to.equal("OK");
      for (const change of [
        { issuedAt: new Date(Date.now() - 1000).toISOString() },
        { expiresAt: new Date(Date.now() + 4.5 * 60_000).toISOString() },
        { needed: 1 },
        { breakGlass: true },
        { cancelSeconds: 1 },
      ]) {
        expect(code({ ...structuredClone(rec), ...change }), JSON.stringify(change)).to.equal("THRESHOLD");
      }
      // A grant whose signed time is outside the approval's life does not count
      const stale = makeApproval([a, b], { ...fields, needed: 2 }, Date.now(), { at: new Date(Date.now() - 3600_000).toISOString() });
      expect(code(stale)).to.equal("THRESHOLD");
      const moved = structuredClone(rec);
      moved.grants[0].at = new Date(Date.now() + 1000).toISOString();
      expect(code(moved)).to.equal("THRESHOLD");
    });

    it("refuses a two-owner approval inside its cancel window, counted from the last signed grant", () => {
      config.approvals.thresholds = { update: 2 };
      config.approvals.cancelSeconds = 60;
      expect(code(makeApproval([a, b], { ...fields, needed: 2 }))).to.equal("CANCEL_WINDOW");
      const older = Date.now() - 2 * 60_000;
      expect(code(makeApproval([a, b], { ...fields, needed: 2 }, older))).to.equal("OK");
      // The longer of the signed window and the updater's own applies
      expect(code(makeApproval([a, b], { ...fields, needed: 2, cancelSeconds: 600 }, older))).to.equal("CANCEL_WINDOW");

      // The window also runs from when the updater first saw it, whatever the signed times say
      expect(code(makeApproval([a, b], { ...fields, needed: 2 }, older), expect1, Date.now(), Date.now() - 1000)).to.equal("CANCEL_WINDOW");
      expect(code(makeApproval([a, b], { ...fields, needed: 2 }, older), expect1, Date.now(), older)).to.equal("OK");
    });

    it("counts only credentials pinned on the host: a credential or key added to the agent's copy, and an approve role given there, count for nothing", () => {
      const passkeys = config.approvals.passkeys;
      const data = JSON.parse(fs.readFileSync(passkeys, "utf8"));
      // A second credential injected under owner a
      const injected = new SoftPasskey("injected");
      data.owners[0].credentials.push(injected.owner().credentials[0]);
      // The reader given approve in the copy
      data.owners.find((o: any) => o.label === "reader").roles = ["read", "approve"];
      fs.writeFileSync(passkeys, JSON.stringify(data));
      const viaInjected = makeApproval([injected], fields);
      viaInjected.grants[0].keyHash = a.keyHash;
      expect(code(viaInjected)).to.equal("THRESHOLD");
      expect(code(makeApproval([reader], fields))).to.equal("THRESHOLD");
      // The pinned credential id with another public key in the copy
      const swapped = JSON.parse(fs.readFileSync(passkeys, "utf8"));
      swapped.owners[1].credentials[0].publicPem = injected.publicPem;
      fs.writeFileSync(passkeys, JSON.stringify(swapped));
      expect(code(makeApproval([b], fields))).to.equal("THRESHOLD");
      expect(code(makeApproval([a], fields))).to.equal("OK");
    });

    it("needs two distinct owners when the threshold says so; the same owner twice counts once", () => {
      config.approvals.thresholds = { update: 2 };
      expect(code(makeApproval([a], fields))).to.equal("THRESHOLD");
      expect(code(makeApproval([a, a], fields))).to.equal("THRESHOLD");
      expect(code(makeApproval([a, b], fields))).to.equal("OK");
      // The agent's own count cannot lower the updater's
      config.approvals.thresholds = {};
      expect(code(makeApproval([a], { ...fields, needed: 2 }))).to.equal("THRESHOLD");
    });

    it("refuses outside the action window, with the next opening; two owners on a break-glass approval, or the host file, open it", () => {
      const yesterday = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"][new Date().getUTCDay()];
      config.approvals.actionWindows = parseActionWindows({ timezone: "UTC", windows: [{ days: [yesterday], hours: "00:00-00:01" }] });
      let next: string | null = null;
      try {
        verifyApproval(makeApproval([a], fields), expect1, config, nonces, Date.now());
      } catch (e: any) {
        expect(e.code).to.equal("OUTSIDE_WINDOW");
        next = e.next;
      }
      expect(next).to.be.a("string");
      expect(code(makeApproval([a], { ...fields, breakGlass: true }))).to.equal("OUTSIDE_WINDOW");
      expect(code(makeApproval([a, b], { ...fields, breakGlass: true }))).to.equal("OK");
      config.configFile = path.join(dir, "update.json");
      fs.writeFileSync(path.join(dir, "break-glass.json"), JSON.stringify({ until: new Date(Date.now() + 3600_000).toISOString(), reason: "incident" }));
      fs.chmodSync(path.join(dir, "break-glass.json"), 0o444);
      // The test runs as the file's owner: a read-only file is still writable by root only, so this holds unless the suite runs as root
      if (process.getuid?.() !== 0) expect(code(makeApproval([a], fields))).to.equal("OK");
    });
  });

  describe("agent routes", () => {
    it("refuse propose, start and cancel from an owner without the update role, before anything reaches the updater", async () => {
      const dir = tmp();
      const audit = new AuditLog(path.join(dir, "audit.jsonl"));
      let called = 0;
      const client = new UpdatesClient({ ...AGENT_DEFAULTS, nodeDir: dir, updater: path.join(dir, "none.sock") } as any, audit, { ready: () => ((called++, { status: 500, body: {} })) } as any, { owners: () => [] } as any);
      (client as any).call = async () => {
        called++;
        return { status: 200, body: {} };
      };
      const reader = { label: "reader", keyHash: "k".repeat(64), roles: ["read"] } as any;
      for (const route of ["/o/updates/propose", "/o/updates/start", "/o/updates/cancel"]) {
        expect((await client.post(route, reader, { component: "engine", runId: "r", id: "a" })).status, route).to.equal(403);
      }
      expect(called).to.equal(0);
      expect(AuditLog.verify(path.join(dir, "audit.jsonl")).entries.filter((e) => e.action === "update.refused").length).to.equal(3);
      // approve alone is not enough: updates need the update role
      expect((await client.post("/o/updates/cancel", { ...reader, roles: ["read", "approve"] }, { runId: "r" })).status).to.equal(403);
      const updater = { ...reader, roles: ["read", "update"] };
      expect((await client.post("/o/updates/cancel", updater, { runId: "r" })).status).to.equal(200);
      expect(called).to.equal(1);
    });
  });

  describe("status ownership", () => {
    const URL4 = "http://127.0.0.1:5260/a/status";

    it("accepts the node's own listener on the status address or a wildcard covering it", () => {
      expect(checkStatusOwner(URL4, "/run/node.pid", fakeProc(row(LOOP4, 5260, "111"), "", { "4000": { sockets: ["111"] } }))).to.deep.equal({ ok: true, inode: "111" });
      expect(checkStatusOwner(URL4, "/run/node.pid", fakeProc("", row(ANY6, 5260, "222"), { "4000": { sockets: ["222"] }, "4001": { sockets: ["222"], ppid: "4000" } }))).to.deep.equal({ ok: true, inode: "222" });
      // A listener on another address or port is not the status socket
      const other = fakeProc(row("0101A8C0", 5260, "333") + row(LOOP4, 5261, "334"), "", { "4000": { sockets: ["333", "334"] } });
      expect(checkStatusOwner(URL4, "/run/node.pid", other)).to.deep.include({ ok: false, reason: "no socket listens on 127.0.0.1:5260" });
    });

    it("refuses a listener held by another process, a second listener, a wildcard not the node's, and /proc it cannot read", () => {
      const refusal = (v4: string, v6: string, procs: any) => (checkStatusOwner(URL4, "/run/node.pid", fakeProc(v4, v6, procs)) as any).reason as string;
      expect(refusal(row(LOOP4, 5260, "111"), "", { "4000": { sockets: [] }, "5000": { sockets: ["111"] } })).to.include("not served by the node process 4000");
      expect(refusal(row(LOOP4, 5260, "111"), "", { "4000": { sockets: ["111"] }, "5000": { sockets: ["111"] } })).to.include("also held by process 5000");
      // SO_REUSEPORT: two sockets on one address and port
      expect(refusal(row(LOOP4, 5260, "111") + row(LOOP4, 5260, "112"), "", { "4000": { sockets: ["111"] }, "5000": { sockets: ["112"] } })).to.include("2 sockets listen");
      // A wildcard owned elsewhere next to the node's loopback listener
      expect(refusal(row(LOOP4, 5260, "111"), row(ANY6, 5260, "900"), { "4000": { sockets: ["111"] }, "5000": { sockets: ["900"] } })).to.include("2 sockets listen");
      expect(refusal(row(LOOP4, 5260, "111", "01"), "", { "4000": { sockets: ["111"] } })).to.include("no socket listens");
      const blind = { readFile: () => { throw new Error("EACCES"); }, readdir: () => { throw new Error("EACCES"); }, readlink: () => "" };
      expect((checkStatusOwner(URL4, "/run/node.pid", blind) as any).ok).to.equal(false);
      expect((checkStatusOwner("http://10.0.0.5:5260/a/status", "/run/node.pid", fakeProc("", "", {})) as any).reason).to.include("is not 127.0.0.1");
    });
  });

  describe("commands", function () {
    this.timeout(10000);
    it("answer when the process exits even if a grandchild keeps the pipes open, and after a timeout kill", async () => {
      const t0 = Date.now();
      const r = await runCommand([process.execPath, "-e", "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'inherit', detached: true }).unref(); process.exit(3)"], { timeoutMs: 20000 });
      expect(r.code).to.equal(3);
      expect(Date.now() - t0).to.be.below(5000);
      const t1 = Date.now();
      const slow = await runCommand([process.execPath, "-e", "setTimeout(()=>{}, 30000)"], { timeoutMs: 300 });
      expect(slow.timedOut).to.equal(true);
      expect(Date.now() - t1).to.be.below(3000);
    });
  });

  describe("start check", () => {
    it("approver-add prints the pin for one credential of the passkey copy, for the host operator to add", function () {
      this.timeout(20000);
      const dir = tmp();
      const k = new SoftPasskey("tablet");
      writePasskeys(path.join(dir, "passkeys.json"), [k]);
      const out = execFileSync(process.execPath, ["--import", "tsx", path.join(__dirname, "../packages/updater/src/index.ts"), "approver-add", "--passkeys", path.join(dir, "passkeys.json"), "--credential", k.id], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      expect(JSON.parse(out)).to.deep.equal(k.approver());
    });

    it("refuses an enabled config that pins no approvers", () => {
      const dir = tmp();
      const base: any = { enabled: true, nodeId: "n", target: TARGET, catalog: { file: "c.json", signers: SIGNERS, threshold: 1 }, node: { stop: ["/bin/true"], start: ["/bin/true"] }, approvals: { passkeys: "/p.json", rpId: "node.example", origins: ["https://node.example"] } };
      fs.writeFileSync(path.join(dir, "u.json"), JSON.stringify(base));
      expect(() => loadUpdaterConfig(path.join(dir, "u.json"))).to.throw("approvals.approvers");
      const ok = { ...base, agent: { stop: [], start: [], restart: ["/bin/systemctl", "restart", "activeagent"] }, catalog: { ...base.catalog, minVersions: { engine: "5.0.0", agent: "1.0.0" } }, node: { ...base.node, log: "/var/log/al.log", logFormat: "json", pidFile: "/srv/node/.PID" }, health: { logFailCodes: ["E_FATAL"] }, approvals: { ...base.approvals, thresholds: { update: 1, rollback: 1 }, approvers: [{ label: "t", keyHash: "a".repeat(64), credentialId: "c".repeat(43), publicKeyHash: "b".repeat(64) }] } };
      fs.writeFileSync(path.join(dir, "u.json"), JSON.stringify(ok));
      expect(loadUpdaterConfig(path.join(dir, "u.json")).approvals.approvers).to.have.length(1);
      for (const [change, why] of CONFIG_REFUSALS(ok)) {
        fs.writeFileSync(path.join(dir, "u.json"), JSON.stringify(change));
        expect(() => loadUpdaterConfig(path.join(dir, "u.json")), why).to.throw(why);
      }
    });

    it("turns the host checks off only for a test: NODE_ENV=test, the exact flag value, and every path in the temp folder", () => {
      const t = fs.realpathSync(os.tmpdir());
      const c: UpdaterConfig = { ...UPDATER_DEFAULTS, configFile: path.join(t, "e2e", "etc", "update.json"), stateDir: path.join(t, "e2e", "state"), installRoot: path.join(t, "e2e", "install"), npmrc: path.join(t, "e2e", "etc", "npmrc"), catalog: { ...UPDATER_DEFAULTS.catalog, file: path.join(t, "e2e", "etc", "catalog.json") }, approvals: { ...UPDATER_DEFAULTS.approvals, passkeys: path.join(t, "e2e", "node", "agent-share", "passkeys.json") } };
      const env = { NODE_ENV: "test", ACTIVEUPDATE_TEST_HOST_CHECKS: TEST_HOST_CHECKS_OFF };
      expect(testHostChecksOff(c, env, t)).to.equal(true);
      expect(testHostChecksOff(c, { ...env, NODE_ENV: "production" }, t)).to.equal(false);
      expect(testHostChecksOff(c, { ACTIVEUPDATE_TEST_HOST_CHECKS: TEST_HOST_CHECKS_OFF }, t)).to.equal(false);
      expect(testHostChecksOff(c, { ...env, ACTIVEUPDATE_TEST_HOST_CHECKS: "1" }, t)).to.equal(false);
      // One path outside the temp folder, a relative one, or the temp folder itself: the checks stay on
      expect(testHostChecksOff({ ...c, installRoot: "/opt/activeledger" }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, npmrc: "/etc/activeledger/updater.npmrc" }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, configFile: "/etc/activeledger/update.json" }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, stateDir: path.join(t, "..", "state") }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, stateDir: "state" }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, stateDir: t }, env, t)).to.equal(false);
      expect(testHostChecksOff({ ...c, approvals: { ...c.approvals, passkeys: "/var/lib/activeledger/node/agent-share/passkeys.json" } }, env, t)).to.equal(false);
      // The production defaults never qualify
      expect(testHostChecksOff({ ...UPDATER_DEFAULTS, configFile: "/etc/activeledger/update.json" }, env, t)).to.equal(false);
    });

    it("refuses root, a config or its folder the updater can write, a writable or missing passkey copy, and an install folder it cannot write", () => {
      const npmrcDir = tmp();
      const npmrc = path.join(npmrcDir, "updater.npmrc");
      fs.writeFileSync(npmrc, "registry=https://registry.npmjs.org/\n");
      const c: UpdaterConfig = { ...UPDATER_DEFAULTS, npmrc, configFile: "/etc/activeledger/update.json", installRoot: "/opt/al", approvals: { ...UPDATER_DEFAULTS.approvals, passkeys: "/srv/agent-share/passkeys.json" } };
      const host = (o: any = {}) => ({ uid: () => 1001, uidOf: (u: string) => (u === "al-agent" ? 1002 : undefined), canWrite: (f: string) => f === "/opt/al", exists: () => true, ...o });
      expect(updaterStartRefusal(c, host())).to.equal(undefined);
      expect(updaterStartRefusal(c, host({ uid: () => 0 }))).to.include("must not run as root");
      expect(updaterStartRefusal(c, host({ canWrite: (f: string) => f === "/etc/activeledger" || f === "/opt/al" }))).to.include("config file");
      // Every folder above counts, and the catalog file and registry CA too
      expect(updaterStartRefusal(c, host({ canWrite: (f: string) => f === "/etc" || f === "/opt/al" }))).to.include("a folder above it (/etc)");
      expect(updaterStartRefusal({ ...c, catalog: { ...c.catalog, file: "/srv/cat/catalog.json" } }, host({ canWrite: (f: string) => f === "/srv/cat" || f === "/opt/al" }))).to.include("the catalog file");
      expect(updaterStartRefusal({ ...c, registryCa: "/srv/ca/ca.pem" }, host({ canWrite: (f: string) => f === "/srv" || f === "/opt/al" }))).to.include("the registry CA");
      // Read-only to the user but owned by it: refused on the real host check
      const own = path.join(npmrcDir, "ro.json");
      fs.writeFileSync(own, "{}", { mode: 0o444 });
      expect(writableInChain(own, PROCESS_UPDATER_ACCESS)).to.equal(own);
      // A symbolic link is followed to where it points
      const statOf = (uid: number, mode: number, dir = true) => ({ uid, mode, dir });
      const linked = { ...host({ canWrite: (f: string) => f === "/opt/al" }), realpath: (f: string) => (f === "/etc/al/profile.json" ? "/srv/w/profile.json" : f), stat: (f: string) => (f === "/srv/w" ? statOf(1001, 0o40755) : statOf(0, 0o40755)) };
      expect(writableInChain("/etc/al/profile.json", linked)).to.equal("/srv/w");
      // Group or other write is refused, except on a sticky folder; root-owned 0755 is fine
      const modes = (m: number) => ({ ...host({ canWrite: () => false }), stat: (f: string) => (f === "/srv" ? statOf(0, m) : statOf(0, 0o40755)) });
      expect(writableInChain("/srv/a.json", modes(0o40775))).to.equal("/srv");
      expect(writableInChain("/srv/a.json", modes(0o41777))).to.equal(undefined);
      expect(writableInChain("/srv/a.json", modes(0o40755))).to.equal(undefined);
      // Both chains: the path as named (links judged as themselves) and the folders above the resolved target
      const L = (links: Record<string, number>, writable: string[], real: Record<string, string>) => ({
        ...host({ canWrite: (f: string) => writable.includes(f) }),
        realpath: (f: string) => real[f] ?? f,
        stat: () => statOf(0, 0o40755),
        lstat: (f: string) => (f in links ? { uid: links[f], mode: 0o120777, dir: false, link: true } : { ...statOf(0, 0o40755), link: false }),
      });
      // A root-owned link in a folder the user can write, pointing at a safe file: refused at the folder
      expect(writableInChain("/srv/w/profile.json", L({ "/srv/w/profile.json": 0 }, ["/srv/w"], { "/srv/w/profile.json": "/etc/al/profile.json" }))).to.equal("/srv/w");
      // A link the user owns, as an ancestor: refused
      expect(writableInChain("/etc/al/profile.json", L({ "/etc/al": 1001 }, [], { "/etc/al/profile.json": "/etc/real/profile.json" }))).to.equal("/etc/al");
      // A root-owned link in root-owned folders, to a safe target: accepted; to a target under a writable folder: refused
      expect(writableInChain("/etc/al/profile.json", L({ "/etc/al/profile.json": 0 }, [], { "/etc/al/profile.json": "/etc/real/profile.json" }))).to.equal(undefined);
      expect(writableInChain("/etc/al/profile.json", L({ "/etc/al/profile.json": 0 }, ["/home/u"], { "/etc/al/profile.json": "/home/u/profile.json" }))).to.equal("/home/u");
      // Fail closed: a dangling link or a loop (realpath fails), or a component that cannot be examined
      const fail = (over: any) => ({ ...L({ "/etc/al/profile.json": 0 }, [], {}), ...over });
      const thrower = (code: string) => () => {
        throw Object.assign(new Error(code), { code });
      };
      expect(writableInChain("/etc/al/profile.json", fail({ realpath: thrower("ENOENT") }))).to.equal("/etc/al/profile.json");
      expect(writableInChain("/etc/al/profile.json", fail({ realpath: thrower("ELOOP") }))).to.equal("/etc/al/profile.json");
      const noAccess = fail({ lstat: (f: string) => (f === "/etc/al" ? thrower("EACCES")() : { ...statOf(0, 0o40755), link: false }) });
      expect(writableInChain("/etc/al/profile.json", noAccess)).to.equal("/etc/al");
      // A file not there yet is judged by the folders above it
      const missing = (writable: string[]) => ({ ...L({}, writable, {}), lstat: (f: string) => (f.endsWith("new.json") ? undefined : { ...statOf(0, 0o40755), link: false }) });
      expect(writableInChain("/etc/al/new.json", missing([]))).to.equal(undefined);
      expect(writableInChain("/srv/w/new.json", missing(["/srv/w"]))).to.equal("/srv/w");
      expect(updaterStartRefusal(c, host({ canWrite: (f: string) => f.endsWith("passkeys.json") || f === "/opt/al" }))).to.include("passkey copy");
      expect(updaterStartRefusal(c, host({ exists: (f: string) => !f.endsWith("passkeys.json") }))).to.include("was not found");
      expect(updaterStartRefusal(c, host({ canWrite: (f: string) => f === "/srv/agent-share" || f === "/opt/al" }))).to.include("the passkey copy's folder");
      expect(updaterStartRefusal(c, host({ stat: (f: string) => (f === "/srv/agent-share" ? { uid: 1001, mode: 0o40755, dir: true } : undefined) }))).to.include("the passkey copy's folder");
      expect(updaterStartRefusal(c, host({ stat: (f: string) => (f === "/srv/agent-share" ? { uid: 1002, mode: 0o40755, dir: true } : undefined) }))).to.equal(undefined);
      // The copy and its folder: root or the agent may own them; links must be root's; every folder above is root's and closed
      const lst = (m: Record<string, any>) => host({ lstat: (f: string) => m[f] ?? { uid: 0, mode: 0o40755, dir: true, link: false }, stat: (f: string) => m[f] ?? { uid: 0, mode: 0o40755, dir: true }, realpath: (f: string) => f });
      const file = "/srv/agent-share/passkeys.json";
      expect(updaterStartRefusal(c, lst({ [file]: { uid: 1002, mode: 0o100644, dir: false, link: false }, "/srv/agent-share": { uid: 1002, mode: 0o40755, dir: true, link: false } }))).to.equal(undefined);
      expect(updaterStartRefusal(c, lst({}))).to.equal(undefined);
      expect(updaterStartRefusal(c, lst({ "/srv/agent-share": { uid: 1002, mode: 0o120777, dir: false, link: true } }))).to.include("a link not owned by root");
      expect(updaterStartRefusal(c, lst({ "/srv/agent-share": { uid: 1001, mode: 0o40755, dir: true, link: false } }))).to.include("must be owned by the agent's user or root");
      expect(updaterStartRefusal(c, lst({ [file]: { uid: 1002, mode: 0o100664, dir: false, link: false } }))).to.include("writable by group or others");
      expect(updaterStartRefusal(c, lst({ "/srv": { uid: 0, mode: 0o40777, dir: true, link: false } }))).to.include("a folder above the passkey copy (/srv)");
      expect(updaterStartRefusal({ ...c, approvals: { ...c.approvals, agentUser: "nobody-here" } }, host())).to.include("is not a known user");
      expect(updaterStartRefusal(c, host({ canWrite: () => false }))).to.include("install folder");
      // The npmrc pins the registry and is not the updater's to change
      expect(updaterStartRefusal(c, host({ exists: (f: string) => f !== npmrc }))).to.include("was not found; it pins the registry");
      expect(updaterStartRefusal(c, host({ canWrite: (f: string) => f === "/opt/al" || f === npmrcDir }))).to.include("must be owned by root");
      expect(updaterStartRefusal({ ...c, registry: "https://mirror.example" }, host())).to.include("must set registry=https://mirror.example");
      expect(updaterStartRefusal({ ...c, profile: { file: "/etc/al/profile.json", signers: SIGNERS, threshold: 1 } }, host({ canWrite: (f: string) => f === "/opt/al" || f === "/etc/al" }))).to.include("the profile");
    });
  });

  describe("external handler protocol v0 (stub handler)", function () {
    this.timeout(20000);
    let dir: string;
    let handler: string[];
    let mode: string;
    let calls: string;
    before(() => {
      dir = tmp();
      fs.writeFileSync(path.join(dir, "stub.js"), STUB_HANDLER);
      mode = path.join(dir, "mode");
      calls = path.join(dir, "calls.jsonl");
      handler = [process.execPath, path.join(dir, "stub.js"), mode, calls];
    });
    const req = (phase: any) => ({
      phase,
      component: { id: "gateway", kind: "external" },
      currentVersion: "2.3.0",
      targetVersion: "2.4.0",
      target: "example/gateway",
      sha256: "a".repeat(64),
      integrity: null,
      entry: null,
      approval: { id: "ap_1", action: "update", component: "gateway", version: "2.4.0", target: "example/gateway", sha256: "a".repeat(64) },
      nonce: "n",
      slot: null,
      deadline: new Date().toISOString(),
      artifact: null,
    });
    const run = async (m: string, phase = "apply", timeoutSeconds = 5, maxOutputBytes = 64 * 1024) => {
      fs.writeFileSync(mode, m);
      return runHandler(handler, req(phase), { timeoutSeconds, maxOutputBytes });
    };

    it("sends one JSON request on stdin and takes the matching response", async () => {
      const r = await run("ok", "preflight");
      expect(r).to.include({ ok: true, code: "OK", phase: "preflight" });
      expect(r.output?.tail).to.deep.equal(["stub preflight"]);
      const seen = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(seen.at(-1)).to.deep.include({ phase: "preflight", targetVersion: "2.4.0" });
    });

    it("answers TIMEOUT for a handler past its timeout, INTERNAL for bad JSON, a flood of output or a mismatched answer, and passes a failure code", async () => {
      const t0 = Date.now();
      expect((await run("slow", "apply", 0.5)).code).to.equal("TIMEOUT");
      expect(Date.now() - t0).to.be.below(5000);
      expect((await run("badjson")).code).to.equal("INTERNAL");
      expect((await run("flood")).result?.reason).to.include("passed");
      expect((await run("mismatch")).result?.reason).to.include("does not match");
      expect((await run("bad-backup", "apply")).result?.reason).to.include("backup must be");
      expect((await run("ok", "apply")).backup?.sha256).to.equal("b".repeat(64));
      expect(await run("fail-health", "health")).to.include({ ok: false, code: "HEALTH_FAILED" });
    });

    it("loads a profile only when signed by the pinned profile signers, at schemaVersion 0, with handlers as argument arrays", () => {
      const file = path.join(dir, "profile.json");
      const body: any = { schemaVersion: 0, sequence: 1, components: { gateway: { kind: "external", handler, order: 2 } } };
      const sig = (b: any, k = r1.priv) => sign(null, profilePayload(b), k).toString("base64");
      fs.writeFileSync(file, JSON.stringify({ ...body, signatures: [{ signer: "r1", sig: sig(body) }] }));
      expect(Object.keys(loadProfile(file, SIGNERS, 1).components)).to.deep.equal(["gateway"]);
      expect(() => loadProfile(file, SIGNERS, 2)).to.throw("2 are required");
      fs.writeFileSync(file, JSON.stringify({ ...body, signatures: [{ signer: "r1", sig: sig(body, r3.priv) }] }));
      expect(() => loadProfile(file, SIGNERS, 1)).to.throw("valid signatures");
      const shell = { ...body, components: { gateway: { kind: "external", handler: ["sh -c 'x'"] } } };
      fs.writeFileSync(file, JSON.stringify({ ...shell, signatures: [{ signer: "r1", sig: sig(shell) }] }));
      expect(() => loadProfile(file, SIGNERS, 1)).to.throw("argument array");
      const v1 = { ...body, schemaVersion: 1 };
      fs.writeFileSync(file, JSON.stringify({ ...v1, signatures: [{ signer: "r1", sig: sig(v1) }] }));
      expect(() => loadProfile(file, SIGNERS, 1)).to.throw("schemaVersion");
      expect(() => loadProfile(file, SIGNERS, "x" as any)).to.throw("whole number");
      for (const t of ["x", 0, 121]) {
        const timed = { ...body, components: { gateway: { kind: "external", handler, timeouts: { preflight: t } } } };
        fs.writeFileSync(file, JSON.stringify({ ...timed, signatures: [{ signer: "r1", sig: sig(timed) }] }));
        expect(() => loadProfile(file, SIGNERS, 1)).to.throw("timeouts.preflight must be a whole number of seconds from 1 to 120");
      }
    });
  });

  describe("the update state machine (fake registry, fake npm, fake node)", function () {
    this.timeout(60000);
    let dir: string;
    let registry: https.Server;
    let regPort: number;
    let ca: string;
    let nodeServer: http.Server;
    let nodePort: number;
    const node = { broken: "" as string, build: 51400, failed: 0, committed: 3 };
    const tarballs = new Map<string, Buffer>();
    const owner = new SoftPasskey("tablet");
    let stopped: string;
    let base: () => UpdaterConfig;

    const pointedVersion = (root: string) => {
      const d = readPointer(root, "engine");
      return d ? JSON.parse(fs.readFileSync(path.join(d, ".activeupdate.json"), "utf8")).version : undefined;
    };

    before(async () => {
      dir = tmp();
      const tls = selfSignedCert(dir);
      ca = tls.cert;
      for (const v of ["5.14.0", "5.15.0"]) tarballs.set(v, packageTgz(ENGINE, v));
      registry = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
        const m = /activeledger-(\d+\.\d+\.\d+)\.tgz$/.exec(req.url ?? "");
        const t = m && tarballs.get(m[1]);
        if (!t) return res.writeHead(404).end();
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": t.length });
        res.end(t);
      });
      regPort = await listen(registry);
      stopped = path.join(dir, "node.stopped");
      nodeServer = http.createServer((req, res) => {
        const root = path.join(currentDir, "install");
        const version = fs.existsSync(stopped) ? undefined : pointedVersion(root);
        if (!version || version === node.broken) return res.writeHead(503).end();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ node: { version, build: node.build }, transactions: { sinceStart: { committed: node.committed, failed: node.failed } } }));
      });
      nodePort = await listen(nodeServer);
      fs.writeFileSync(path.join(dir, "npm.js"), FAKE_NPM);
      fs.writeFileSync(path.join(dir, "ctl.js"), FAKE_CTL);
    });
    after(() => {
      registry.close();
      nodeServer.close();
    });

    let currentDir = "";
    /** A fresh node: 5.14.0 installed and pointed at, a signed catalog offering 5.15.0 */
    const setup = async (catalogOver: Partial<CatalogEntry> = {}, configOver: Partial<UpdaterConfig> = {}) => {
      currentDir = fs.mkdtempSync(path.join(dir, "n-"));
      const root = path.join(currentDir, "install");
      fs.mkdirSync(root);
      const t = path.join(currentDir, "5.14.0.tgz");
      fs.writeFileSync(t, tarballs.get("5.14.0")!);
      const first = await installRelease({ npm: [process.execPath, path.join(dir, "npm.js")], installRoot: root, component: "engine", packageName: ENGINE, version: "5.14.0", integrity: integrityOf(tarballs.get("5.14.0")!), shrinkwrap: shrinkwrapOf(ENGINE, "5.14.0"), registry: REGISTRY, npmrc: NPMRC, tarball: t, timeoutMs: 10000 });
      switchPointer(root, "engine", first.dir);
      const catalogFile = path.join(currentDir, "catalog.json");
      fs.writeFileSync(catalogFile, JSON.stringify(signed(baseCatalog([{ version: "5.15.0", integrity: integrityOf(tarballs.get("5.15.0")!), ...catalogOver }]))));
      const passkeys = path.join(currentDir, "share", "passkeys.json");
      writePasskeys(passkeys, [owner]);
      const ctl = (cmd: string) => [process.execPath, path.join(dir, "ctl.js"), cmd, stopped];
      const config: UpdaterConfig = {
        ...UPDATER_DEFAULTS,
        enabled: true,
        socket: path.join(currentDir, "update.sock"),
        stateDir: path.join(currentDir, "state"),
        installRoot: root,
        nodeId: "node1",
        target: TARGET,
        registry: `https://127.0.0.1:${regPort}`,
        npm: [process.execPath, path.join(dir, "npm.js")],
        catalog: { file: catalogFile, url: "", signers: SIGNERS, threshold: 2, minVersions: {} },
        approvals: { ...UPDATER_DEFAULTS.approvals, passkeys, rpId: "node.example", origins: ["https://node.example"], thresholds: {}, approvers: [owner.approver()] },
        node: { stop: ctl("stop"), start: ctl("start"), status: `http://127.0.0.1:${nodePort}/a/status`, commandTimeoutMs: 5000, log: path.join(currentDir, "node.log"), logFormat: "json", pidFile: path.join(currentDir, ".PID") },
        health: { timeoutSeconds: 1.5, cleanLogSeconds: 0.2, logFailCodes: ["EDQUOT"], maxFailed: 0, pollMs: 50 },
        preflight: { minFreeBytes: 1 },
        backupsKeep: 3,
        ...configOver,
      };
      fs.writeFileSync(config.node.log, "");
      // The fake node's status server runs in this process
      fs.writeFileSync(config.node.pidFile, JSON.stringify({ activeledger: process.pid }));
      base = () => config;
      return config;
    };
    const approvalFor = (fieldsOver: any = {}, keys = [owner]) =>
      makeApproval(keys, { params: { component: "engine", integrity: integrityOf(tarballs.get("5.15.0")!) }, ...fieldsOver });

    beforeEach(() => {
      node.broken = "";
      node.failed = 0;
      node.committed = 3;
      node.build = 51400;
      fs.rmSync(stopped, { force: true });
    });

    it("proposes the newest allowed release, runs approved -> preflight -> stage -> apply -> health -> done, and records the backup and the previous release", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      const status = await u.status();
      expect(status.catalog).to.include({ ok: true, sequence: 5 });
      expect(status.components[0]).to.deep.include({ id: "engine" });
      expect(status.components[0].available.version).to.equal("5.15.0");
      const proposal = await u.propose("engine", "update");
      expect(proposal).to.include({ version: "5.15.0", target: TARGET, from: "5.14.0" });
      const { runId } = await u.start(approvalFor());
      await u.settled();
      const s = await u.status();
      expect(s.run).to.include({ id: runId, outcome: "done", phase: "done" });
      expect(s.run.steps.map((x: any) => x.phase)).to.deep.equal(["approved", "window-check", "preflight", "stage", "apply", "health", "done"]);
      expect(pointedVersion(config.installRoot)).to.equal("5.15.0");
      expect(s.components[0].installed.version).to.equal("5.15.0");
      expect(s.components[0].previous.version).to.equal("5.14.0");
      expect(s.backups.at(-1)).to.include({ component: "engine", version: "5.14.0", action: "update" });
      expect(fs.existsSync(stopped)).to.equal(false);
      // Every step is in the updater's own hash-chained log
      const log = AuditLog.verify(path.join(config.stateDir, "update-log.jsonl"));
      expect(log.chain.ok).to.equal(true);
      expect(log.entries.map((e) => e.action)).to.include.members(["catalog.accept", "update.approved", "update.stage", "update.backup", "update.apply", "update.health", "update.done", "update.end"]);
      // The same approval again is a replay
      let code = "";
      await u.start(approvalFor()).catch((e) => (code = e.code));
      expect(code).to.equal("DOWNGRADE");
      // Nothing under the data folders: the release folders are side by side
      expect(fs.readdirSync(path.join(config.installRoot, "releases", "engine")).length).to.equal(2);
    });

    it("refuses a replayed approval, an approval for another version, one entry not in the catalog, and a second run while one runs", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      const rec = approvalFor();
      node.broken = "5.15.0";
      await u.start(rec);
      let busy = "";
      await u.start(approvalFor()).catch((e) => (busy = e.code));
      expect(busy).to.equal("BUSY");
      await u.settled();
      let replay = "";
      await u.start(rec).catch((e) => (replay = e.code));
      expect(replay).to.equal("REPLAY");
      let other = "";
      await u.start(approvalFor({ version: "5.16.0" })).catch((e) => (other = e.code));
      expect(other).to.equal("NOT_IN_CATALOG");
      // A link checksum bound into the approval must be the entry's hash
      await u.settled();
      let link = "";
      await u.start(approvalFor({ params: { component: "engine", integrity: integrityOf(tarballs.get("5.15.0")!), linkSha256: "0".repeat(64) } })).catch((e) => (link = e.code));
      expect(link).to.equal("URL_CHECKSUM");
    });

    it("rolls back automatically when the health gate fails: the pointer flips back, the node restarts on the previous release", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      node.broken = "5.15.0";
      await u.start(approvalFor());
      await u.settled();
      const s = await u.status();
      expect(s.run).to.include({ outcome: "rolled-back" });
      expect(s.run.error.code).to.equal("HEALTH_FAILED");
      expect(s.run.steps.map((x: any) => x.phase)).to.include.members(["health", "rolling-back", "rolled-back"]);
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
      expect(s.components[0].installed.version).to.equal("5.14.0");
      expect(fs.existsSync(stopped)).to.equal(false);
    });

    it("halts with the node stopped when a first install fails its health gate, and never calls it rolled back", async () => {
      const config = await setup();
      // No installed release: remove the pointer and the record
      fs.rmSync(path.join(config.installRoot, "current"), { recursive: true, force: true });
      // With no installed version recorded the run is refused until the host allows a first install
      let first = "";
      await new Updater(config, { ca }).start(approvalFor()).catch((e: any) => (first = e.code));
      expect(first).to.equal("DOWNGRADE");
      config.firstInstall = ["engine"];
      const u = new Updater(config, { ca });
      node.broken = "5.15.0";
      await u.start(approvalFor());
      await u.settled();
      const run = (await u.status()).run;
      expect(run).to.include({ outcome: "halted" });
      expect(run.error.code).to.equal("NO_PREVIOUS");
      // halted.json is written before the state: a crash between them still leaves the host halted
      const crashing = new Updater(config, { ca });
      fs.rmSync(path.join(config.stateDir, "halted.json"));
      (crashing as any).save = () => {
        throw new Error("crash");
      };
      expect(() => (crashing as any).end({ ...run, outcome: "running", reachedApply: true }, "halted", { code: "ROLLBACK_FAILED", message: "x" })).to.throw("crash");
      expect(fs.existsSync(path.join(config.stateDir, "halted.json"))).to.equal(true);
      // Halted stays halted: no new run until clear-halt on the host
      let again = "";
      await u.start(approvalFor()).catch((e: any) => (again = e.code));
      expect(again).to.equal("HALTED");
      const cfgFile = path.join(path.dirname(config.stateDir), "update.json");
      fs.writeFileSync(cfgFile, JSON.stringify({ ...config, agent: { stop: [], start: [], restart: ["/bin/true"] }, catalog: { ...config.catalog, minVersions: { engine: "5.0.0", agent: "1.0.0" } }, approvals: { ...config.approvals, thresholds: { update: 1, rollback: 1 } } }));
      const out = execFileSync(process.execPath, ["--import", "tsx", path.join(__dirname, "../packages/updater/src/index.ts"), "clear-halt", "--config", cfgFile], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(out).to.include("cleared: run");
      expect(fs.existsSync(path.join(config.stateDir, "halted.json"))).to.equal(false);
      const cli = (cmd: string, cfg: string) => {
        try {
          return { code: 0, out: execFileSync(process.execPath, ["--import", "tsx", path.join(__dirname, "../packages/updater/src/index.ts"), cmd, "--config", cfg], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
        } catch (e: any) {
          return { code: e.status, out: String(e.stderr) };
        }
      };
      // A halted.json that is a link is not read or followed
      const elsewhere = path.join(path.dirname(config.stateDir), "elsewhere.json");
      fs.writeFileSync(elsewhere, JSON.stringify({ runId: "x" }));
      fs.symlinkSync(elsewhere, path.join(config.stateDir, "halted.json"));
      expect(cli("clear-halt", cfgFile)).to.deep.include({ code: 2 });
      fs.rmSync(path.join(config.stateDir, "halted.json"));
      // clear-clock writes through a random name, never a planted predictable one
      const planted = path.join(path.dirname(config.stateDir), "planted.json");
      fs.writeFileSync(planted, "keep");
      fs.symlinkSync(planted, path.join(config.stateDir, "nonces.json.tmp"));
      fs.writeFileSync(path.join(config.stateDir, "nonces.json"), JSON.stringify({ hwm: 1, wallHwm: Date.now() + 86400_000, entries: {} }));
      expect(cli("clear-clock", cfgFile).code).to.equal(0);
      expect(fs.readFileSync(planted, "utf8")).to.equal("keep");
      expect(JSON.parse(fs.readFileSync(path.join(config.stateDir, "nonces.json"), "utf8")).wallHwm).to.be.below(Date.now() + 1000);
      // A state folder that is a link, or not owned by this user, is refused
      const linkDir = path.join(path.dirname(config.stateDir), "state-link");
      fs.symlinkSync(config.stateDir, linkDir);
      for (const stateDir of [linkDir, "/"]) {
        const other = path.join(path.dirname(config.stateDir), `u-${path.basename(stateDir) || "root"}.json`);
        fs.writeFileSync(other, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, "utf8")), stateDir }));
        const r = cli("clear-halt", other);
        expect(r.code).to.equal(2);
        expect(r.out).to.match(stateDir === "/" ? /not owned by this user/ : /not a link/);
      }
      expect(fs.existsSync(stopped)).to.equal(true);
    });

    it("refuses the status when the node's socket changes between the checks before and after the read", async () => {
      const config = await setup();
      config.health.timeoutSeconds = 1;
      config.health.pollMs = 50;
      fs.writeFileSync(config.node.pidFile, "4000");
      let reads = 0;
      const base = fakeProc(row(LOOP4, Number(new URL(config.node.status).port), "111"), "", { "4000": { sockets: ["111", "112"] } });
      const flipping = { ...base, readFile: (p: string) => {
        if (p === config.node.pidFile) return "4000";
        // Every second check sees a different listening socket
        if (p === "/proc/net/tcp") return HEAD + row(LOOP4, Number(new URL(config.node.status).port), reads++ % 2 ? "112" : "111");
        return base.readFile(p);
      } };
      const u = new Updater(config, { ca, proc: flipping });
      await u.start(approvalFor());
      await u.settled();
      expect((await u.status()).run.error.message).to.include("changed during the status read");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
    });

    it("rolls back when the status port is not served by the process the pid file names, or the status has no counters", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      fs.writeFileSync(config.node.pidFile, JSON.stringify({ activeledger: process.ppid }));
      await u.start(approvalFor());
      await u.settled();
      expect((await u.status()).run.error.message).to.include("not served by the node process");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
    });

    it("reads codes only from the engine's own JSON lines: not from a contract's line, not from a line of another shape", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      // A contract logging an object with the listed code, while contract code runs, in JSON mode
      const lines: string[] = [];
      JsonLog.configure({ format: "json" }, { write: (l) => lines.push(l) });
      try {
        JsonLog.asContract(() => {
          ActiveLogger.error({ code: "EDQUOT" }, "from a contract");
          ActiveLogger.error({ code: "EDQUOT" }, 'x"}\n{"ts":"2026-12-21T00:00:00.000Z","level":"ERROR","pid":1,"msg":"forged","code":"EDQUOT"}');
        });
      } finally {
        JsonLog.reset();
        ActiveLogger.sink = undefined;
      }
      expect(lines.every((l) => JSON.parse(l).vm === true && JSON.parse(l).code === undefined)).to.equal(true);
      const others = [...lines, JSON.stringify({ level: "error", code: "EDQUOT" }), JSON.stringify({ ts: "x", level: "ERROR", pid: 1, msg: "m", code: "EDQUOT" }), JSON.stringify({ ts: new Date().toISOString(), level: "ERROR", pid: "1", msg: "m", code: "EDQUOT" })];
      const write = setInterval(() => {
        if (pointedVersion(config.installRoot) === "5.15.0") fs.appendFileSync(config.node.log, others.join("\n") + "\n");
      }, 20);
      try {
        await u.start(approvalFor());
        await u.settled();
      } finally {
        clearInterval(write);
      }
      expect((await u.status()).run).to.include({ outcome: "done" });
      expect(engineLogLine(JSON.parse(JsonLog.line("INFO", "m")))).to.equal(true);

      // A node that logs text: no line is read as JSON, not even one in the engine's shape (a contract's text could
      // have printed it)
      const c2 = await setup();
      c2.node.logFormat = "text";
      const u2 = new Updater(c2, { ca });
      const engineShaped = JsonLog.line("ERROR", { code: "EDQUOT" }, "looks like the engine's");
      const write2 = setInterval(() => {
        if (pointedVersion(c2.installRoot) === "5.15.0") fs.appendFileSync(c2.node.log, engineShaped + "\n");
      }, 20);
      try {
        await u2.start(approvalFor());
        await u2.settled();
      } finally {
        clearInterval(write2);
      }
      expect((await u2.status()).run).to.include({ outcome: "done" });
      expect(engineLogLine({ ts: new Date().toISOString(), level: "info", pid: 1, msg: "m" })).to.equal(false);
      expect(engineLogLine(null)).to.equal(false);
    });

    it("rolls back on a listed error code in the node's log and on failed transactions after the start", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      const write = setInterval(() => {
        if (pointedVersion(config.installRoot) === "5.15.0") fs.appendFileSync(config.node.log, JsonLog.line("ERROR", { code: "EDQUOT" }, "a line as the engine writes it with log.format json") + "\n");
      }, 20);
      try {
        await u.start(approvalFor());
        await u.settled();
      } finally {
        clearInterval(write);
      }
      expect((await u.status()).run.error.message).to.include("EDQUOT");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");

      const c2 = await setup();
      const u2 = new Updater(c2, { ca });
      node.failed = 4;
      await u2.start(approvalFor());
      await u2.settled();
      expect((await u2.status()).run).to.deep.include({ outcome: "rolled-back" });
      expect((await u2.status()).run.error.message).to.include("4 failed transactions");

      // When required, a transaction must have committed since the start
      node.failed = 0;
      node.committed = 0;
      const c3 = await setup({}, { health: { ...c2.health, requireCommitted: true } });
      const u3 = new Updater(c3, { ca });
      await u3.start(approvalFor());
      await u3.settled();
      expect((await u3.status()).run.error.message).to.include("no transaction has committed");
      // Preflight refuses a host short of memory
      const c4 = await setup({}, { preflight: { minFreeBytes: 1, minFreeMemBytes: Number.MAX_SAFE_INTEGER } });
      const u4 = new Updater(c4, { ca });
      await u4.start(approvalFor());
      await u4.settled();
      expect((await u4.status()).run.error.message).to.include("bytes of memory free");
    });

    it("refuses a release whose download does not match the signed integrity, before anything is changed", async () => {
      const config = await setup({ integrity: integrityOf(Buffer.from("other bytes")) });
      const u = new Updater(config, { ca });
      await u.start(makeApproval([owner], { params: { component: "engine", integrity: integrityOf(Buffer.from("other bytes")) } }));
      await u.settled();
      const s = await u.status();
      expect(s.run).to.include({ outcome: "refused" });
      expect(s.run.error.code).to.equal("INTEGRITY");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
      expect(fs.readdirSync(path.join(config.installRoot, "releases", "engine")).length).to.equal(1);
    });

    it("resumes after a restart: a run in health is checked again and completes, a run before apply ends as interrupted", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      await u.start(approvalFor());
      await u.settled();
      // Rewind the saved state to the moment after the switch, as if the updater had stopped there
      const stateFile = path.join(config.stateDir, "state.json");
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      state.run = { ...state.history.at(-1), phase: "health", outcome: "running", endedAt: null, steps: state.history.at(-1).steps.slice(0, 5) };
      state.history = state.history.slice(0, -1);
      fs.writeFileSync(stateFile, JSON.stringify(state));
      fs.writeFileSync(stopped, "stopped");
      const again = new Updater(config, { ca });
      again.resume();
      await again.settled();
      const s = await again.status();
      expect(s.run).to.include({ outcome: "done" });
      expect(fs.existsSync(stopped)).to.equal(false);
      expect(AuditLog.verify(path.join(config.stateDir, "update-log.jsonl")).entries.some((e) => e.action === "update.resume")).to.equal(true);

      state.run = { ...state.run, phase: "stage", outcome: "running", steps: [] };
      fs.writeFileSync(stateFile, JSON.stringify(state));
      const third = new Updater(config, { ca });
      third.resume();
      expect((await third.status()).run).to.include({ outcome: "interrupted" });
      expect(pointedVersion(config.installRoot)).to.equal("5.15.0");
    });

    it("starts a paused component again after a restart that came between recording it and stopping it", async () => {
      const marker = path.join(currentDir || dir, "paused-started");
      const config = await setup({}, {});
      config.pauseComponents = [{ id: "gateway", stop: ["/bin/true"], start: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "1")`] }];
      const stateFile = path.join(config.stateDir, "state.json");
      fs.mkdirSync(config.stateDir, { recursive: true });
      const run = { id: "run_x", action: "update", component: "engine", kind: "npm-package", approvalId: "ap", nonce: "n", owners: [], breakGlass: null, from: null, to: { version: "5.15.0", target: TARGET, integrity: null, sha256: null, dir: null, notes: "", entry: null }, phase: "stage", outcome: "running", steps: [], startedAt: new Date().toISOString(), endedAt: null, error: null, switched: false, artifact: null, logOffset: 0, paused: ["gateway"], cancelRequested: false, attested: null };
      fs.writeFileSync(stateFile, JSON.stringify({ run, history: [] }));
      const u = new Updater(config, { ca });
      u.resume();
      for (let i = 0; i < 40 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50));
      expect(fs.existsSync(marker)).to.equal(true);
      expect((await u.status()).run.outcome).to.equal("interrupted");
    });

    it("resumes a run that stopped while rolling back by rolling back again", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      await u.start(approvalFor());
      await u.settled();
      const stateFile = path.join(config.stateDir, "state.json");
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      state.run = { ...state.history.at(-1), phase: "rolling-back", outcome: "running", switched: true, endedAt: null };
      fs.writeFileSync(stateFile, JSON.stringify(state));
      const again = new Updater(config, { ca });
      again.resume();
      await again.settled();
      expect((await again.status()).run).to.include({ outcome: "rolled-back" });
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
    });

    it("returns to the previous release with a rollback approval, and refuses it when the previous release cannot run at the node's build", async () => {
      const config = await setup({ maxBuild: 51400 });
      const u = new Updater(config, { ca });
      await u.start(approvalFor());
      await u.settled();
      const inst = u.installed("engine")!;
      expect(inst.previous?.version).to.equal("5.14.0");
      const back = await u.propose("engine", "rollback");
      expect(back).to.include({ action: "rollback", version: "5.14.0" });
      await u.start(makeApproval([owner], { action: "rollback", version: "5.14.0", params: { component: "engine", integrity: back.integrity } }));
      await u.settled();
      expect((await u.status()).run).to.include({ outcome: "done", action: "rollback" });
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");

      // 5.15.0 (now previous) runs up to 51400; at build 51500 going back to it is refused
      node.build = 51500;
      let code = "";
      await u.propose("engine", "rollback").catch((e) => (code = e.code));
      expect(code).to.equal("BUILD");
      expect((await u.status()).components[0].previous.rollback).to.include("runs up to build 51400");
      // A previous release below the pinned minimum, or revoked in the catalog, is refused too
      node.build = 51400;
      const prev = u.installed("engine")!.previous!;
      expect((u as any).rollbackRefusal("engine", prev, 51400, { revoked: [{ component: "engine", version: prev.version }] })).to.include("is revoked");
      // When the catalog cannot be read, the revocations of the last verified one still apply; with none ever seen, refused
      const last = path.join(config.stateDir, "last-catalog.json");
      expect(JSON.parse(fs.readFileSync(last, "utf8")).sequence).to.equal(5);
      // Kept signed: an expired one still counts, an unsigned edit does not
      const expired = signed(baseCatalog([], { sequence: 6, revoked: [{ component: "engine", version: prev.version }], issuedAt: new Date(Date.now() - 9 * 86400_000).toISOString(), expiresAt: new Date(Date.now() - 86400_000).toISOString() }));
      fs.writeFileSync(last, JSON.stringify(expired));
      expect((u as any).rollbackRefusal("engine", prev, 51400, undefined)).to.include("is revoked");
      fs.writeFileSync(last, JSON.stringify({ ...expired, revoked: [] }));
      expect((u as any).rollbackRefusal("engine", prev, 51400, undefined)).to.include("no verified catalog");
      fs.rmSync(last);
      expect((u as any).rollbackRefusal("engine", prev, 51400, undefined)).to.include("no verified catalog has been seen");
      config.catalog.minVersions = { engine: "5.16.0" };
      code = "";
      await u.propose("engine", "rollback").catch((e) => (code = e.code));
      expect(code).to.equal("BUILD");
      expect((await u.status()).components[0].previous.rollback).to.include("below the pinned minimum 5.16.0");
      // Operator rollbacks are inside the action windows by default; the automatic one after a failed health gate is not an approval
      expect(parseActionWindows({ timezone: "UTC", windows: [{ days: ["Mon"], hours: "00:00-01:00" }] }).actions).to.include("rollback");
    });

    it("restarts the agent with its own unit commands: restart, or stop then start", async () => {
      const config = await setup();
      const marks = path.join(path.dirname(config.stateDir), "agent-unit.log");
      const unit = (what: string) => [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(what + "\n")})`];
      config.agent = { stop: unit("stop"), start: unit("start"), restart: [] };
      await (new Updater(config, { ca }) as any).restartAgent();
      config.agent = { stop: [], start: [], restart: unit("restart") };
      await (new Updater(config, { ca }) as any).restartAgent();
      expect(fs.readFileSync(marks, "utf8").trim().split("\n")).to.deep.equal(["stop", "start", "restart"]);
      config.agent = { stop: [], start: [], restart: [process.execPath, "-e", "process.exit(3)"] };
      let failed = "";
      await (new Updater(config, { ca }) as any).restartAgent().catch((e: any) => (failed = e.message));
      expect(failed).to.include("agent restart ended with code 3");
    });

    it("after an agent update, waits for the agent's /o/hello to answer with the new version", async () => {
      let version = "1.0.0";
      const hello = http.createServer((_req, res) => res.end(JSON.stringify({ agentId: "a", time: Date.now(), version })));
      const port = await listen(hello);
      try {
        const config = await setup({}, { agentHello: `http://127.0.0.1:${port}/o/hello` });
        const u = new Updater(config, { ca });
        const run: any = { component: "agent", kind: "npm-package", to: { version: "1.1.0" }, steps: [] };
        (u as any).step = (_r: any, _p: string, _ok: boolean, detail: string) => run.steps.push(detail);
        let failed = "";
        await (u as any).health(run).catch((e: any) => (failed = e.message));
        expect(failed).to.include("gave version 1.0.0, not 1.1.0");
        setTimeout(() => (version = "1.1.0"), 200);
        await (u as any).health(run);
        expect(run.steps).to.include("the agent answers with 1.1.0");
      } finally {
        hello.close();
      }
    });

    it("ends an unexpected error before apply as refused, without halting the host", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      (u as any).preflight = async () => {
        throw new TypeError("unexpected");
      };
      await u.start(approvalFor());
      await u.settled();
      expect((await u.status()).run).to.include({ outcome: "refused" });
      expect(fs.existsSync(path.join(config.stateDir, "halted.json"))).to.equal(false);
    });

    it("checks the roll slot again before apply, gives handlers the slot, and refuses a slot outside every action window", async () => {
      const now = new Date();
      const hhmm = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      const roll = { start: hhmm(now), timezone: "UTC", order: ["node1"], slotMinutes: 30 };
      const config = await setup({}, { roll });
      let shift = 0;
      const u = new Updater(config, { ca, now: () => Date.now() + shift });
      const slot = u.slot()!;
      expect(Date.parse(slot.start)).to.be.at.most(Date.now());
      expect(Date.parse(slot.end) - Date.parse(slot.start)).to.equal(30 * 60_000);
      // Staging ran past the end of the slot
      const stage = (u as any).stage.bind(u);
      (u as any).stage = async (run: any) => {
        await stage(run);
        shift = 2 * 3600_000;
      };
      await u.start(approvalFor());
      await u.settled();
      expect((await u.status()).run.error.code).to.equal("OUTSIDE_SLOT");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
      // An action window that never meets the slot
      const away = new Date(now.getTime() + 6 * 3600_000);
      const c2 = await setup({}, { roll, approvals: { ...config.approvals, actionWindows: parseActionWindows({ timezone: "UTC", windows: [{ days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], hours: `${hhmm(away)}-${hhmm(new Date(away.getTime() + 60_000))}` }] }) } });
      let refused = "";
      await new Updater(c2, { ca }).start(approvalFor()).catch((e: any) => (refused = e.message));
      expect(refused).to.include("falls outside every update action window");
    });

    it("refuses outside this node's roll slot and never raises the build", async () => {
      const now = new Date();
      const later = `${String((now.getUTCHours() + 2) % 24).padStart(2, "0")}:00`;
      const config = await setup({}, { roll: { start: later, timezone: "UTC", order: ["node1"], slotMinutes: 30 } });
      const u = new Updater(config, { ca });
      await u.start(approvalFor());
      await u.settled();
      const s = await u.status();
      expect(s.run).to.include({ outcome: "refused" });
      expect(s.run.error.code).to.equal("OUTSIDE_SLOT");
      expect(pointedVersion(config.installRoot)).to.equal("5.14.0");
      expect(() => u.buildRaise()).to.throw("its own approved action");
      // A release that needs a higher build than the node runs is not offered
      const c2 = await setup({ minBuild: 51500 });
      const u2 = new Updater(c2, { ca });
      expect((await u2.status()).components[0].refused[0].code).to.equal("BUILD");
    });

    it("waits for an operator attestation when configured, and rolls back without one", async () => {
      const op = ed();
      const config = await setup({}, {});
      config.health = { ...config.health, attestation: { signers: [{ id: "op", publicPem: op.pub }], timeoutSeconds: 1 } };
      const u = new Updater(config, { ca });
      const { runId } = await u.start(approvalFor());
      const sendAttest = setInterval(() => {
        const run = (u as any).state.run;
        if (run?.phase === "health" && !run.attested) {
          clearInterval(sendAttest);
          expect(() => u.attest({ runId, signer: "op", sig: sign(null, attestPayload(run, "node1"), ed().priv).toString("base64") })).to.throw("does not verify");
          u.attest({ runId, signer: "op", sig: sign(null, attestPayload(run, "node1"), op.priv).toString("base64") });
        }
      }, 20);
      await u.settled();
      clearInterval(sendAttest);
      expect((await u.status()).run).to.include({ outcome: "done", attested: "op" });

      const c2 = await setup();
      c2.health = { ...c2.health, attestation: { signers: [{ id: "op", publicPem: op.pub }], timeoutSeconds: 0.3 } };
      const u2 = new Updater(c2, { ca });
      await u2.start(approvalFor());
      await u2.settled();
      expect((await u2.status()).run.error.message).to.include("no operator attestation");
    });

    it("runs an external component through the handler phases and rolls it back when its health fails", async () => {
      const config = await setup();
      fs.writeFileSync(path.join(dir, "stub.js"), STUB_HANDLER);
      const mode = path.join(currentDir, "mode");
      const calls = path.join(currentDir, "calls.jsonl");
      fs.writeFileSync(mode, "fail-health");
      const profileFile = path.join(currentDir, "profile.json");
      let profileSeq = 0;
      const writeProfile = (gateway: any, sequence = ++profileSeq) => {
        const body: any = { schemaVersion: 0, sequence, components: { gateway: { kind: "external", handler: [process.execPath, path.join(dir, "stub.js"), mode, calls], order: 2, timeouts: { apply: 5 }, ...gateway } } };
        fs.writeFileSync(profileFile, JSON.stringify({ ...body, signatures: [{ signer: "r1", sig: sign(null, profilePayload(body), r1.priv).toString("base64") }] }));
      };
      config.profile = { file: profileFile, signers: SIGNERS, threshold: 1 };
      config.firstInstall = ["gateway"];
      const sha = "c".repeat(64);
      fs.writeFileSync(config.catalog.file, JSON.stringify(signed(baseCatalog([{ component: "gateway", kind: "external", version: "2.4.0", target: TARGET, integrity: undefined, sha256: sha }], { sequence: 6 }))));
      const u = new Updater(config, { ca, access: SEALED });
      const gatewayApproval = () => makeApproval([owner], { version: "2.4.0", sha256: sha, params: { component: "gateway", integrity: null } });
      // No signers pinned for the component, or signers that did not sign the catalog: refused
      for (const [gateway, why] of [[{}, "pins no signers"], [{ signers: ["r3"] }, "the catalog has 0"], [{ signers: ["r1", "r2", "r3"], threshold: 3 }, "needs 3"]] as const) {
        writeProfile(gateway);
        let refused = "";
        await u.propose("gateway", "update").catch((e: any) => (refused = `${e.code} ${e.message}`));
        expect(refused).to.include("SIGNERS").and.include(why);
        refused = "";
        await u.start(gatewayApproval()).catch((e: any) => (refused = `${e.code} ${e.message}`));
        expect(refused).to.include("SIGNERS");
      }
      writeProfile({ signers: ["r1", "r2"], threshold: 2 });
      expect((await u.propose("gateway", "update")).version).to.equal("2.4.0");
      expect((await u.status()).components.map((c: any) => c.id)).to.deep.equal(["engine", "agent", "gateway"]);
      await u.start(gatewayApproval());
      await u.settled();
      const run = (await u.status()).run;
      expect(run).to.include({ outcome: "rolled-back", kind: "external" });
      const phases = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l).phase);
      expect(phases).to.deep.equal(["preflight", "apply", "health", "rollback"]);
      // The deadline each request names is the timeout the runner enforces: apply 5 s, preflight the 120 s cap
      const reqs = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const span = (r: any) => Date.parse(r.deadline) - Date.now();
      expect(span(reqs[1])).to.be.below(5_000);
      expect(span(reqs[0])).to.be.within(100_000, 120_000);
      expect(handlerTimeoutMs("preflight")).to.equal(120_000);
      expect(JSON.parse(fs.readFileSync(calls, "utf8").split("\n")[0]).approval).to.include({ version: "2.4.0", sha256: sha });

      // After a restart in health: health is sent again, then rollback when it fails; with a passing handler the run completes
      const stateFile = path.join(config.stateDir, "state.json");
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      for (const [m, outcome, tailPhases] of [["fail-health", "rolled-back", ["health", "rollback"]], ["ok", "done", ["health"]]] as const) {
        fs.writeFileSync(mode, m);
        fs.writeFileSync(calls, "");
        state.run = { ...state.history.at(-1), phase: "health", outcome: "running", endedAt: null, error: null };
        fs.writeFileSync(stateFile, JSON.stringify(state));
        const again = new Updater(config, { ca, access: SEALED });
        again.resume();
        await again.settled();
        expect((await again.status()).run.outcome).to.equal(outcome);
        expect(fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l).phase)).to.deep.equal(tailPhases);
      }
      // Return to previous for an external component: 2.5.0 replaces 2.4.0, then the owners go back; the handler gets action rollback and the backup it answered
      fs.writeFileSync(mode, "ok");
      const sha25 = "d".repeat(64);
      fs.writeFileSync(config.catalog.file, JSON.stringify(signed(baseCatalog([{ component: "gateway", kind: "external", version: "2.5.0", target: TARGET, integrity: undefined, sha256: sha25 }], { sequence: 7 }))));
      const u2 = new Updater(config, { ca, access: SEALED });
      await u2.start(makeApproval([owner], { version: "2.5.0", sha256: sha25, params: { component: "gateway", integrity: null } }));
      await u2.settled();
      expect((await u2.status()).run).to.include({ outcome: "done" });
      const back = await u2.propose("gateway", "rollback");
      expect(back).to.include({ version: "2.4.0" });
      fs.writeFileSync(calls, "");
      await u2.start(makeApproval([owner], { action: "rollback", version: "2.4.0", sha256: null, params: { component: "gateway", integrity: null } }));
      await u2.settled();
      expect((await u2.status()).run).to.include({ outcome: "done", action: "rollback" });
      const applied = fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.phase === "apply");
      expect(applied.approval.action).to.equal("rollback");
      expect(applied.backup).to.deep.equal({ sha256: "b".repeat(64), id: "before-2.5.0" });
      // A handler in a folder the updater's user can write is refused
      expect(() => (new Updater(config, { ca }) as any).profile()).to.throw("is writable by the updater's user");
      // An older signed profile, or the same sequence with other content, is refused
      writeProfile({}, 1);
      expect(() => (u as any).profile()).to.throw("lower than");
      writeProfile({ order: 9 }, profileSeq);
      expect(() => (u as any).profile()).to.throw("seen with other content");
    });

    it("serves the agent over a Unix socket of mode 0660, and refuses a build raise there", async () => {
      const config = await setup();
      config.socketGroup = "no-such-group-here";
      const u = new Updater(config, { ca });
      const server = new UpdaterServer(config, u);
      await server.listen();
      try {
        expect(fs.statSync(config.socket).mode & 0o777).to.equal(0o660);
        const call = (method: string, p: string, body?: any): Promise<{ status: number; body: any }> =>
          new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : undefined;
            const req = http.request({ socketPath: config.socket, method, path: p, headers: { "content-type": "application/json" } }, (res) => {
              let t = "";
              res.on("data", (c) => (t += c));
              res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(t) }));
            });
            req.on("error", reject);
            req.end(data);
          });
        expect((await call("GET", "/status")).body.catalog.ok).to.equal(true);
        expect((await call("POST", "/propose", { component: "engine" })).body.version).to.equal("5.15.0");
        expect((await call("POST", "/build-raise", {})).status).to.equal(400);
        const bad = await call("POST", "/start", { approval: makeApproval([new SoftPasskey("x")], { params: { component: "engine", integrity: integrityOf(tarballs.get("5.15.0")!) } }) });
        expect(bad).to.deep.include({ status: 403 });
        expect(bad.body.code).to.equal("THRESHOLD");
        const ok = await call("POST", "/start", { approval: approvalFor() });
        expect(ok.status).to.equal(202);
        await u.settled();
        const log = await call("GET", "/log?after=0");
        expect(log.body.chain.ok).to.equal(true);
        expect(log.body.entries.at(-1).action).to.equal("update.end");
      } finally {
        await server.close();
      }
    });

    it("limits /seen and /revoke to a rate, and a first-seen file it cannot read does not stop starts", async () => {
      const config = await setup();
      const u = new Updater(config, { ca });
      const server = new UpdaterServer(config, u);
      let over = 0;
      for (let i = 0; i <= UpdaterServer.RATE_PER_MINUTE; i++) if ((server as any).overRate("/seen")) over++;
      expect(over).to.equal(1);
      // /revoke has its own bucket
      expect((server as any).overRate("/revoke")).to.equal(false);
      fs.writeFileSync(path.join(config.stateDir, "first-seen.json"), "x".repeat(5 * 1024 * 1024));
      expect(u.firstSeen("a-fresh-nonce")).to.be.a("number");
    });

    it("on a loopback port, answers only requests that carry the shared secret, and the agent sends it from its secret file", async () => {
      const config = await setup();
      config.socket = "";
      config.host = "127.0.0.1";
      config.port = 0;
      config.tcpSecret = "s".repeat(40);
      const u = new Updater(config, { ca });
      const server = new UpdaterServer(config, u);
      const where = await server.listen();
      try {
        const port = Number(where.split(":").pop());
        const get = (auth?: string): Promise<number> =>
          new Promise((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port, path: "/status", headers: auth ? { authorization: auth } : {} }, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
            req.on("error", reject);
            req.end();
          });
        expect(await get()).to.equal(401);
        expect(await get("Bearer wrong")).to.equal(401);
        expect(await get(`Bearer ${config.tcpSecret}`)).to.equal(200);
        const secretFile = path.join(dir, "updater-secret");
        fs.writeFileSync(secretFile, config.tcpSecret, { mode: 0o600 });
        const client = new UpdatesClient({ ...AGENT_DEFAULTS, nodeDir: dir, updater: `http://127.0.0.1:${port}`, updaterSecretFile: secretFile } as any, {} as any, {} as any, {} as any);
        expect((await client.call("GET", "/status")).status).to.equal(200);
      } finally {
        await server.close();
      }
    });
  });
});
