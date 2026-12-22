/**
 * Fixtures for the updater tests: a tarball builder, a software passkey,
 * approval records made the way the agent makes them, a fake npm, a fake
 * node (control script and status server) and a fake https registry.
 */
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import { execFileSync } from "child_process";
import { KeyObject, createHash, generateKeyPairSync, randomBytes, sign } from "crypto";
import { gzipSync } from "zlib";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { approvalChallenge, bindingOf } from "../../packages/agent/src/approve";

export const b64u = (b: Buffer) => b.toString("base64url");

// ---- tarballs

export interface Member {
  name: string;
  data?: string | Buffer;
  type?: string;
  link?: string;
}

const header = (name: string, size: number, type: string, link: string): Buffer => {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0);
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(link, 157);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
};

export const makeTgz = (members: Member[]): Buffer => {
  const parts: Buffer[] = [];
  for (const m of members) {
    const data = Buffer.from(m.data ?? "");
    parts.push(header(m.name, m.type === "5" || m.type === "2" || m.type === "1" ? 0 : data.length, m.type ?? "0", m.link ?? ""));
    if (data.length && (m.type ?? "0") === "0") parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
};

/** The npm-shrinkwrap.json a test release ships (no dependencies) and its sha256 for the catalog */
export const shrinkwrapJson = (name: string, version: string): string =>
  JSON.stringify({ name, version, lockfileVersion: 3, requires: true, packages: { "": { name, version } } });
export const shrinkwrapOf = (name: string, version: string): string => createHash("sha256").update(shrinkwrapJson(name, version)).digest("hex");

export const packageTgz = (name: string, version: string, withShrinkwrap = true): Buffer =>
  makeTgz([
    { name: "package/package.json", data: JSON.stringify({ name, version }) },
    ...(withShrinkwrap ? [{ name: "package/npm-shrinkwrap.json", data: shrinkwrapJson(name, version) }] : []),
    { name: "package/lib/index.js", data: `module.exports = ${JSON.stringify(version)};\n` },
  ]);

export const integrityOf = (b: Buffer) => `sha512-${createHash("sha512").update(b).digest("base64")}`;

// ---- passkeys and approvals

export class SoftPasskey {
  public readonly id = b64u(randomBytes(32));
  public readonly userId = b64u(randomBytes(16));
  public count = 0;
  private priv: KeyObject;
  public readonly publicPem: string;
  constructor(
    public label: string,
    public origin = "https://node.example",
    public rpId = "node.example"
  ) {
    const pair = generateKeyPairSync("ed25519");
    this.priv = pair.privateKey;
    this.publicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString().trim();
  }
  get keyHash(): string {
    return ActiveCrypto.keyHash(this.publicPem);
  }
  owner(roles = ["read", "approve"]) {
    return { label: this.label, keyHash: this.keyHash, userId: this.userId, roles, created: "", credentials: [{ id: this.id, publicPem: this.publicPem, alg: -8, signCount: 0, label: "", created: "", lastUsed: null, backupEligible: false, backedUp: false }] };
  }
  /** The pin `activeupdate approver-add` prints for this credential */
  approver() {
    return { label: this.label, keyHash: this.keyHash, credentialId: this.id, publicKeyHash: this.keyHash };
  }
  assert(challenge: string, o: { origin?: string; bad?: boolean } = {}) {
    this.count++;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.count);
    const authData = Buffer.concat([createHash("sha256").update(this.rpId).digest(), Buffer.from([0x05]), count]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: o.origin ?? this.origin, crossOrigin: false }));
    let sig = sign(null, Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), this.priv);
    if (o.bad) sig = Buffer.from(sig.map((b, i) => (i === 0 ? b ^ 1 : b)));
    return { authenticatorData: b64u(authData), clientDataJSON: b64u(clientData), signature: b64u(sig), userHandle: null };
  }
}

export const writePasskeys = (file: string, keys: SoftPasskey[], roles?: string[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owners: keys.map((k) => k.owner(roles)), claimUsed: [], seenAddresses: [] }));
};

/** An approval record as the agent passes it, granted by `keys` */
export const makeApproval = (keys: SoftPasskey[], fields: Record<string, any>, now = Date.now(), o: { bad?: boolean; origin?: string; at?: string; challenge?: string } = {}) => {
  const rec: any = {
    id: `ap_${b64u(randomBytes(9))}`,
    action: "update",
    target: "linux-x64-node24",
    version: "5.15.0",
    sha256: null,
    params: { component: "engine", integrity: null },
    node: "node1",
    nonce: b64u(randomBytes(16)),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 4 * 60_000).toISOString(),
    needed: 1,
    breakGlass: false,
    cancelSeconds: 0,
    owners: [],
    state: "approved",
    applyAfter: new Date(now).toISOString(),
    usedAt: null,
    grants: [],
    ...structuredClone(fields),
  };
  for (const k of keys) {
    const salt = b64u(randomBytes(16));
    const at = o.at ?? rec.issuedAt;
    const challenge = o.challenge ?? approvalChallenge(bindingOf(rec), salt, at);
    rec.grants.push({ keyHash: k.keyHash, credentialId: k.id, salt, at, challenge, assertion: k.assert(challenge, o) });
    rec.owners.push({ keyHash: k.keyHash, label: k.label, at: rec.issuedAt });
  }
  return rec;
};

// ---- fake npm, node control, handler

/** Extracts package/ of the tarball into <prefix>/node_modules/<name>, as npm would; checks the flags it is given */
export const FAKE_NPM = `
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
const need = ["ci", "--ignore-scripts", "--omit=dev", "--userconfig", "--globalconfig", "--registry", "--cache"];
if (a[0] !== "ci" || need.some((x) => !a.includes(x)) || a.includes("--offline")) { console.error("unexpected arguments"); process.exit(3); }
const stray = Object.keys(process.env).filter((k) => /^npm_/i.test(k) && !["npm_config_userconfig", "npm_config_globalconfig", "npm_config_cache", "npm_config_ignore_scripts", "npm_config_audit", "npm_config_fund", "npm_config_update_notifier"].includes(k));
if (stray.length) { console.error("stray npm environment " + stray.join(",")); process.exit(4); }
if (!fs.existsSync("npm-shrinkwrap.json") || !fs.existsSync(a[a.indexOf("--cache") + 1])) { console.error("no lockfile or cache"); process.exit(5); }
fs.mkdirSync("node_modules", { recursive: true });
fs.writeFileSync(path.join("node_modules", ".ci"), JSON.stringify({ userconfig: a[a.indexOf("--userconfig") + 1], registry: a[a.indexOf("--registry") + 1] }));
`;

/** node ctl.js <stop|start> <flag file> */
export const FAKE_CTL = `
const fs = require("fs");
const [cmd, flag] = process.argv.slice(2);
if (cmd === "stop") fs.writeFileSync(flag, "stopped");
else fs.rmSync(flag, { force: true });
`;

/**
 * A stub external handler: answers each phase as the env file says.
 * mode ok | badjson | slow | flood | mismatch | fail-health
 */
export const STUB_HANDLER = `
const fs = require("fs");
const mode = fs.readFileSync(process.argv[2], "utf8").trim();
let input = "";
process.stdin.on("data", (b) => (input += b));
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  fs.appendFileSync(process.argv[3], JSON.stringify({ phase: req.phase, approval: req.approval, targetVersion: req.targetVersion, deadline: req.deadline, backup: req.backup }) + "\\n");
  if (mode === "slow") return setTimeout(() => {}, 60000);
  if (mode === "badjson") return process.stdout.write("not json\\n");
  if (mode === "flood") return process.stdout.write("x".repeat(2 * 1024 * 1024));
  const ok = !(mode === "fail-health" && req.phase === "health");
  const res = { schemaVersion: 0, requestId: mode === "mismatch" ? "other" : req.requestId, phase: req.phase, ok, code: ok ? "OK" : "HEALTH_FAILED", result: { from: req.currentVersion, to: req.targetVersion }, ...(req.phase === "apply" ? { backup: mode === "bad-backup" ? { sha256: "x", id: "y".repeat(1000) } : { sha256: "b".repeat(64), id: "before-" + req.targetVersion } } : {}), output: { tail: ["stub " + req.phase] } };
  process.stdout.write(JSON.stringify(res) + "\\n");
});
`;

// ---- servers

export const selfSignedCert = (dir: string): { key: string; cert: string } => {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
};

export type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void;

export const listen = (server: http.Server | https.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)));
