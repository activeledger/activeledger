"use strict";
// The rules the released 5.20.2 installer (install.sh) applies to a config,
// copied word for word from the canonical JSON check up to "The machine". The
// published wizard is stamped for that release, which cannot change, so what
// the wizard makes must pass these. Do not edit the copied part: add the
// rules of another release in a file of its own.
const crypto = require("crypto"), net = require("net");

/** Throws the installer's message when it would refuse the config's text */
module.exports = (text) => {
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const fail = (m) => { throw new Error(m); };
const c = JSON.parse(text);
// Copied from here
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
if (JSON.stringify(canon(c)) !== text) fail("the config is not canonical JSON");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const shape = (v, where, keys) => {
  if (!isObj(v)) fail(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`unknown key ${where}.${k}`);
  for (const k of keys) if (!own(v, k)) fail(`missing ${where}.${k}`);
};
const str = (v, where) => { if (typeof v !== "string") fail(`${where} must be a string`); return v; };
const ipv4 = (s) => /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
const v6words = (s) => {
  if (typeof s !== "string" || s !== s.toLowerCase() || s.includes("%") || !net.isIPv6(s)) return null;
  let t = s, tail = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) { if (!ipv4(m[2])) return null; const q = m[2].split(".").map(Number); tail = [(q[0] << 8) | q[1], (q[2] << 8) | q[3]]; t = m[1].endsWith("::") ? m[1] : m[1].slice(0, -1); }
  const halves = t.split("::");
  if (halves.length > 2) return null;
  const part = (h) => (h === "" ? [] : h.split(":").map((x) => parseInt(x, 16)));
  const a = part(halves[0]), b = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - tail.length - a.length - b.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const w = [...a, ...Array(halves.length === 2 ? fill : 0).fill(0), ...b, ...tail];
  return w.length === 8 && w.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? w : null;
};
const isIp = (s) => ipv4(s) || v6words(s) !== null;
const loopback = (s) => s === "127.0.0.1" || (v6words(s) || []).join(",") === "0,0,0,0,0,0,0,1";
const privateIp = (s) => {
  if (ipv4(s)) {
    const [a, b] = s.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const w = v6words(s);
  return w !== null && (w[0] & 0xfe00) === 0xfc00;
};
const hostname = (s, where) => {
  str(s, where);
  if (s.length > 253 || ipv4(s) || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(s)) fail(`${where} is not a lower-case host name`);
  return s;
};
const absPath = (s, where) => {
  str(s, where);
  if (s.length > 200 || !/^\/[A-Za-z0-9._\/-]+$/.test(s) || s.includes("//") || s.endsWith("/") || s.split("/").slice(1).some((x) => x === "." || x === "..")) fail(`${where} is not a plain absolute path`);
  return s;
};
const label = (s, where) => {
  str(s, where);
  const n = [...s].length;
  if (n < 1 || n > 64 || !/^[\p{L}\p{N} ._-]+$/u.test(s)) fail(`${where} must be 1 to 64 letters, digits, spaces, dots, dashes or underscores`);
  return s;
};
const hex64 = (s, where) => { if (typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s)) fail(`${where} must be 64 lower-case hex characters`); return s; };
const httpsUrl = (s, where) => {
  str(s, where);
  let u;
  try { u = new URL(s); } catch { fail(`${where} is not a URL`); }
  if (s.length > 512 || !/^https:\/\/[A-Za-z0-9._~:\/?#\[\]@!&()*+,;=%-]+$/.test(s) || u.protocol !== "https:" || u.username || u.password || !u.hostname) fail(`${where} must be an https URL without credentials, at most 512 characters`);
  return s;
};
const SPKI_PREFIX = "302a300506032b6570032100";
const signers = (list, where) => {
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) fail(`${where} must list 1 to 16 signers`);
  const ids = new Set(), keys = new Set();
  return list.map((s, i) => {
    shape(s, `${where}[${i}]`, ["id", "key"]);
    if (typeof s.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s.id)) fail(`${where}[${i}].id is not a valid signer id`);
    if (typeof s.key !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(s.key)) fail(`${where}[${i}].key is not base64`);
    const der = Buffer.from(s.key, "base64");
    if (der.length !== 44 || der.toString("base64") !== s.key || der.subarray(0, 12).toString("hex") !== SPKI_PREFIX) fail(`${where}[${i}].key is not an Ed25519 public key`);
    try { crypto.createPublicKey({ key: der, format: "der", type: "spki" }); } catch { fail(`${where}[${i}].key is not an Ed25519 public key`); }
    if (ids.has(s.id) || keys.has(s.key)) fail(`${where} repeats a signer id or key`);
    ids.add(s.id); keys.add(s.key);
    return { id: s.id, publicPem: `-----BEGIN PUBLIC KEY-----\n${s.key}\n-----END PUBLIC KEY-----\n` };
  });
};
const threshold = (t, n, where) => { if (!Number.isInteger(t) || t < 1 || t > n) fail(`${where} must be a whole number from 1 to ${n}`); return t; };

shape(c, "config", ["v", "release", "os", "expires", "expectHost", "nodeDir", "nodeUser", "name", "ownerLabel", "components", "claimHash", "listen", "tls", "windows", "thresholds", "updates", "profile", "setup"]);
if (c.v !== 1) fail("config v must be 1");
if (typeof c.release !== "string" || !/^\d+\.\d+\.\d+$/.test(c.release)) fail("config release must be x.y.z");
if (c.os !== "linux") fail(`this config is for ${String(c.os).slice(0, 16)}, not linux`);
str(c.expires, "expires");
if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(c.expires) || Number.isNaN(Date.parse(c.expires))) fail("expires must be an ISO time in UTC");
if (c.expectHost !== "") hostname(c.expectHost, "expectHost");
absPath(c.nodeDir, "nodeDir");
if (typeof c.nodeUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(c.nodeUser) || c.nodeUser === "root" || c.nodeUser === "al-agent") fail("nodeUser is not a usable user name (not root, not al-agent)");
label(c.name, "name");
label(c.ownerLabel, "ownerLabel");
const comps = JSON.stringify(c.components);
if (![`["agent"]`, `["agent","updater"]`, `["updater"]`].includes(comps)) fail("components must be [agent], [agent, updater] or [updater]");
const wantAgent = c.components.includes("agent"), wantUpdater = c.components.includes("updater");
if (wantAgent || c.claimHash !== "") hex64(c.claimHash, "claimHash");
shape(c.listen, "listen", ["host", "port"]);
str(c.listen.host, "listen.host");
if (!loopback(c.listen.host) && !privateIp(c.listen.host)) fail("listen.host must be 127.0.0.1, ::1 or a private address");
if (!Number.isInteger(c.listen.port) || c.listen.port < 1 || c.listen.port > 65535) fail("listen.port must be a whole number from 1 to 65535");
shape(c.tls, "tls", ["mode", "hostnames", "addresses", "certFile", "keyFile"]);
if (!["off", "local-ca", "self-signed", "files"].includes(c.tls.mode)) fail("tls.mode must be off, local-ca, self-signed or files");
if (!Array.isArray(c.tls.hostnames) || c.tls.hostnames.length > 20 || !Array.isArray(c.tls.addresses) || c.tls.addresses.length > 20) fail("tls.hostnames and tls.addresses must be lists of at most 20");
c.tls.hostnames.forEach((h, i) => hostname(h, `tls.hostnames[${i}]`));
c.tls.addresses.forEach((a, i) => { if (!isIp(a)) fail(`tls.addresses[${i}] is not an IP address`); });
if (new Set(c.tls.hostnames).size !== c.tls.hostnames.length || new Set(c.tls.addresses).size !== c.tls.addresses.length) fail("tls lists repeat a name or address");
const tlsOn = c.tls.mode !== "off";
if (tlsOn && c.tls.hostnames.length < 1) fail("tls needs at least one host name");
if (!tlsOn && (c.tls.hostnames.length || c.tls.addresses.length)) fail("tls is off, so hostnames and addresses must be empty");
if (!tlsOn && !loopback(c.listen.host)) fail("with tls off the agent must listen on 127.0.0.1 or ::1");
if (c.tls.mode === "files") { absPath(c.tls.certFile, "tls.certFile"); absPath(c.tls.keyFile, "tls.keyFile"); }
else if (c.tls.certFile !== "" || c.tls.keyFile !== "") fail("tls.certFile and tls.keyFile are only for files mode");
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
if (c.windows !== null) {
  shape(c.windows, "windows", ["timezone", "windows"]);
  if (typeof c.windows.timezone !== "string" || !/^[A-Za-z0-9_+\/-]{1,64}$/.test(c.windows.timezone)) fail("windows.timezone is not a time zone name");
  try { new Intl.DateTimeFormat("en", { timeZone: c.windows.timezone }); } catch { fail("windows.timezone is not a known time zone"); }
  if (!Array.isArray(c.windows.windows) || c.windows.windows.length < 1 || c.windows.windows.length > 16) fail("windows.windows must list 1 to 16 windows");
  c.windows.windows.forEach((w, i) => {
    shape(w, `windows.windows[${i}]`, ["days", "hours"]);
    if (!Array.isArray(w.days) || w.days.length < 1 || new Set(w.days).size !== w.days.length || !w.days.every((d) => DAYS.includes(d))) fail(`windows.windows[${i}].days must be day names like Mon`);
    if (typeof w.hours !== "string" || !/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(w.hours)) fail(`windows.windows[${i}].hours must be HH:MM-HH:MM`);
  });
}
if (c.thresholds !== "one" && c.thresholds !== "two") fail("thresholds must be one or two");
let catalogSigners = null, profileSigners = null;
if (c.updates !== null) {
  shape(c.updates, "updates", ["catalogUrl", "signers", "threshold", "firstInstall"]);
  httpsUrl(c.updates.catalogUrl, "updates.catalogUrl");
  catalogSigners = signers(c.updates.signers, "updates.signers");
  threshold(c.updates.threshold, catalogSigners.length, "updates.threshold");
  if (typeof c.updates.firstInstall !== "boolean") fail("updates.firstInstall must be true or false");
}
if (c.profile !== null) {
  shape(c.profile, "profile", ["url", "sha256", "signers", "threshold"]);
  httpsUrl(c.profile.url, "profile.url");
  hex64(c.profile.sha256, "profile.sha256");
  profileSigners = signers(c.profile.signers, "profile.signers");
  threshold(c.profile.threshold, profileSigners.length, "profile.threshold");
}
// The node's own setup: `config apply --setup` checks every field; here only
// that it is that file, and that it does nothing but a first setup
if (c.setup !== null) {
  shape(c.setup, "setup", ["v", "kind", "ops"]);
  if (c.setup.v !== 1 || c.setup.kind !== "activeledger.config-change") fail("setup is not a config change file");
  if (!Array.isArray(c.setup.ops) || c.setup.ops.length < 1 || c.setup.ops.length > 64) fail("setup.ops must list 1 to 64 operations");
  c.setup.ops.forEach((o, i) => {
    if (!isObj(o) || !["self", "set", "neighbour.add"].includes(o.op)) fail(`setup.ops[${i}] is not a setup operation`);
    if (o.op !== "set" && !ipv4(o.host)) fail(`setup.ops[${i}].host must be an IPv4 address`);
    if (o.op !== "set" && (!Number.isInteger(o.port) || o.port < 2 || o.port > 65534)) fail(`setup.ops[${i}].port must be a whole number from 2 to 65534`);
  });
}
if (wantUpdater !== (c.updates !== null)) fail("updates must be set exactly when the updater is a component");
if (c.profile !== null && !wantUpdater) fail("profile needs the updater");
// to here
return c;
};
