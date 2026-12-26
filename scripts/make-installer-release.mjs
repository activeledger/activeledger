#!/usr/bin/env node
/**
 * Stamps the dashboard installer and wizard for one release. Uploads nothing.
 *
 *   node scripts/make-installer-release.mjs --version x.y.z --out <dir>
 *     (--packed <npm pack dir> | --lock <package-lock.json or {"<pkg>": {"version", "integrity"}}>)
 *     [--sign-key <ed25519 private key PEM>] [--wizard-dir <dir>] [--stamp-docs]
 *
 * Writes into --out: activeledger-dashboard-install.sh and .ps1 (pins and
 * version stamped), their .sig files with --sign-key (raw Ed25519, checked
 * with openssl pkeyutl -verify -rawin), activeledger-dashboard-wizard.js
 * (the RELEASE block stamped), activeledger-dashboard-wizard.html (one file:
 * index.html with wizard.js and ui.js inlined and the CSP pinned to their
 * hashes) and RELEASE-HASHES.md. --stamp-docs also writes the stamped
 * wizard.js into the wizard folder. Key material is never printed.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const PKGS = { agent: "@activeledger/activeagent", updater: "@activeledger/activeupdate" };

const fail = (m) => {
  process.stderr.write(`make-installer-release: ${m}\n`);
  process.exit(1);
};

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--stamp-docs") args.stampDocs = true;
  else if (["--version", "--out", "--packed", "--lock", "--sign-key", "--wizard-dir"].includes(a)) {
    if (i + 1 >= argv.length) fail(`${a} needs a value`);
    args[a.slice(2)] = argv[++i];
  } else fail(`unknown argument ${a}`);
}
const version = args.version;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) fail("--version x.y.z is needed");
if (version === "0.0.0") fail("0.0.0 is the unstamped marker, not a release");
if (!args.out) fail("--out is needed");
if (!!args.packed === !!args.lock) fail("give one of --packed or --lock");
const wizardDir = resolve(args["wizard-dir"] ?? join(repo, "docs/guide/dashboard/wizard"));

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

// The pinned integrity of each package at exactly this version
const pins = {};
if (args.packed) {
  let names;
  try {
    names = readdirSync(args.packed).filter((f) => f.endsWith(".tgz"));
  } catch {
    fail(`cannot read ${args.packed}`);
  }
  const found = {};
  for (const f of names) {
    const file = join(args.packed, f);
    let pkg;
    try {
      pkg = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    } catch {
      continue;
    }
    if (!Object.values(PKGS).includes(pkg.name)) continue;
    (found[pkg.name] ??= []).push({ version: pkg.version, integrity: "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64") });
  }
  for (const name of Object.values(PKGS)) {
    const at = (found[name] ?? []).filter((x) => x.version === version);
    if (!found[name]) fail(`no tarball for ${name} in ${args.packed}`);
    if (at.length !== 1) fail(`${name}: need exactly one tarball at ${version}, found ${(found[name] ?? []).map((x) => x.version).join(", ")}`);
    pins[name] = at[0].integrity;
  }
} else {
  let lock;
  try {
    lock = JSON.parse(readFileSync(args.lock, "utf8"));
  } catch {
    fail(`cannot read ${args.lock} as JSON`);
  }
  for (const name of Object.values(PKGS)) {
    const e = lock.packages ? lock.packages[`node_modules/${name}`] : lock[name];
    if (!e) fail(`${name} is not in ${args.lock}`);
    if (e.version !== version) fail(`${name} is ${e.version} in ${args.lock}, not ${version}`);
    pins[name] = e.integrity;
  }
}
for (const [name, integrity] of Object.entries(pins)) if (typeof integrity !== "string" || !INTEGRITY.test(integrity)) fail(`${name}: no sha512 integrity`);

// Stamp the installers
const replaceBlock = (text, begin, end, body, what) => {
  const a = text.indexOf(begin), b = text.indexOf(end);
  if (a < 0 || b < a || text.indexOf(begin, a + 1) >= 0) fail(`${what}: release markers not found once`);
  return text.slice(0, a + begin.length) + body + text.slice(b);
};
const sh = replaceBlock(
  readFileSync(join(here, "dashboard-install/install.sh"), "utf8"),
  "# RELEASE-PINS-BEGIN\n",
  "# RELEASE-PINS-END",
  `AL_RELEASE_VERSION='${version}'\nAL_PIN_AGENT='${PKGS.agent}@${version} ${pins[PKGS.agent]}'\nAL_PIN_UPDATER='${PKGS.updater}@${version} ${pins[PKGS.updater]}'\n`,
  "install.sh",
);
const ps1 = replaceBlock(
  readFileSync(join(here, "dashboard-install/install.ps1"), "utf8").replace(/\r\n/g, "\n"),
  "# RELEASE-PINS-BEGIN\n",
  "# RELEASE-PINS-END",
  `$AlReleaseVersion = '${version}'\n`,
  "install.ps1",
);

let key = null;
if (args["sign-key"]) {
  try {
    key = createPrivateKey(readFileSync(args["sign-key"]));
  } catch {
    fail("cannot read the signing key (an Ed25519 private key in PEM is needed)");
  }
  if (key.asymmetricKeyType !== "ed25519") fail("the signing key is not Ed25519");
}

const out = resolve(args.out);
mkdirSync(out, { recursive: true });
const written = [];
const put = (name, data) => {
  writeFileSync(join(out, name), data);
  written.push([name, sha256(data)]);
};
const SH = "activeledger-dashboard-install.sh", PS1 = "activeledger-dashboard-install.ps1";
put(SH, sh);
put(PS1, ps1);
if (key) {
  put(`${SH}.sig`, sign(null, Buffer.from(sh), key));
  put(`${PS1}.sig`, sign(null, Buffer.from(ps1), key));
}

// The wizard: RELEASE block, then the single-file page
const release = {
  version,
  stamped: true,
  // This installer takes config.setup, so the page asks for the node's address and the other nodes
  setup: true,
  // It makes the shared folder and the policy file for config changes with or without the updater
  changes: true,
  // It writes the node's name into agent.json, so the dashboard shows it
  names: true,
  sh: { sha256: sha256(sh), sig: !!key },
  ps1: { sha256: sha256(ps1), sig: !!key },
  signerPem: key ? createPublicKey(key).export({ type: "spki", format: "pem" }).toString() : "",
};
const read = (f) => {
  try {
    return readFileSync(join(wizardDir, f), "utf8");
  } catch {
    fail(`cannot read ${join(wizardDir, f)}`);
  }
};
const wizard = read("wizard.js").replace(/\/\*RELEASE-BEGIN\*\/[\s\S]*?\/\*RELEASE-END\*\//, (m) => `/*RELEASE-BEGIN*/${JSON.stringify(release)}/*RELEASE-END*/`);
if (!wizard.includes(`/*RELEASE-BEGIN*/${JSON.stringify(release)}/*RELEASE-END*/`)) fail("wizard.js: RELEASE markers not found");
const ui = read("ui.js");
let html = read("index.html");
const hashes = [];
for (const [file, body] of [["wizard.js", wizard], ["ui.js", ui]]) {
  if (/<\/script/i.test(body) || /<!--/.test(body)) fail(`${file} cannot be inlined: it holds </script or <!--`);
  const tag = new RegExp(`<script\\s+src="${file.replace(".", "\\.")}"\\s*>\\s*</script>`, "g");
  const n = (html.match(tag) || []).length;
  if (n !== 1) fail(`index.html must load ${file} exactly once`);
  html = html.replace(tag, () => `<script>${body}</script>`);
  hashes.push(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
}
if (/<script[^>]*\ssrc=/i.test(html)) fail("index.html loads another script");
if (html.split("script-src 'self'").length !== 2) fail("index.html: the CSP must hold script-src 'self' once");
html = html.replace("script-src 'self'", `script-src ${hashes.join(" ")}`);
put("activeledger-dashboard-wizard.js", wizard);
put("activeledger-dashboard-wizard.html", html);
if (args.stampDocs) writeFileSync(join(wizardDir, "wizard.js"), wizard);

const table = ["# Release hashes", "", `Release ${version}.`, "", "| File | sha256 |", "|---|---|", ...written.map(([f, h]) => `| ${f} | ${h} |`), ""].join("\n");
writeFileSync(join(out, "RELEASE-HASHES.md"), table);
process.stdout.write(`${table}\npins: ${Object.entries(pins).map(([n, i]) => `${n}@${version} ${i}`).join(", ")}\nsigned: ${key ? "yes" : "no"}${args.stampDocs ? `\nstamped ${join(wizardDir, "wizard.js")}` : ""}\n`);
