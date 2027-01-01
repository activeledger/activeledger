import { expect } from "chai";
import "mocha";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { execFileSync } from "child_process";
import { parseChange } from "../packages/activeledger/src/cli/config";
import { votesNeeded } from "../packages/activeledger/src/cli/configcheck";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const WIZARD = require.resolve(path.join(__dirname, "../docs/guide/dashboard/wizard/wizard.js"));
// A copy of its own, with what a release stamp switches on set back to off: the tests turn each on where they need it
delete require.cache[WIZARD];
const W = require(WIZARD);
delete require.cache[WIZARD];
delete W.RELEASE.setup;
delete W.RELEASE.changes;
delete W.RELEASE.names;

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const HASH = "a".repeat(64);
const pem = () => crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
const der = (p: string) => crypto.createPublicKey(p).export({ type: "spki", format: "der" }).toString("base64");

const linux = (over: Record<string, unknown> = {}) => ({ ...W.defaults("Europe/London"), name: "node one", hostnames: "node.lan", addresses: "192.168.1.10", listenHost: "192.168.1.10", ...over });

/** Hostile strings: quotes, substitutions, backticks, newlines, backslashes, unicode, smart quotes */
const HOSTILE = [
  "", "'", "''", "'\\''", "\"", "$(id)", "`id`", "${HOME}", "$HOME", "a b", "a\nb", "\n", "\r\n", "\\", "\\'", "'\\",
  "\t", "x; echo injected", "|| true", "& calc", "\u2018smart\u2019", "\u201a\u201b", "\u201cdq\u201d", "\u00e9\u00e8 \u4e2d\u6587 \ud83d\ude00",
  "--config", "-x", "*", "?", "[a]", "~", "!", "#", "%s", "a'b'c", "'''", "\u2019'\u2018", "$'\\x41'", "\u0085", "\u2028",
];

const randomHostile = (n: number) => {
  const pool = ["'", "\"", "$", "(", ")", "`", "\\", "\n", " ", "\u2018", "\u2019", "\u201a", "\u201b", "a", "\u00e9", "\ud83d\ude00", ";", "&", "|", "{", "}"];
  const out: string[] = [];
  let seed = 7;
  for (let i = 0; i < n; i++) {
    let s = "";
    const len = (i % 17) + 1;
    for (let j = 0; j < len; j++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      s += pool[seed % pool.length];
    }
    out.push(s);
  }
  return out;
};

/** Reads one PowerShell single-quoted string from the start of text: two quote marks in a row stand for one */
const psParse = (text: string): { value: string; end: number } => {
  const Q = /['\u2018\u2019\u201a\u201b]/;
  if (!Q.test(text[0] ?? "")) throw new Error("not a single-quoted string");
  let value = "";
  let i = 1;
  for (;;) {
    if (i >= text.length) throw new Error("unterminated");
    const c = text[i];
    if (Q.test(c)) {
      if (i + 1 < text.length && Q.test(text[i + 1])) {
        value += c;
        i += 2;
        continue;
      }
      return { value, end: i + 1 };
    }
    value += c;
    i++;
  }
};

describe("Install wizard: bytes", () => {
  const samples = ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(63), "a".repeat(64), "a".repeat(65), "\u00e9\u4e2d\ud83d\ude00", "lone \ud800 surrogate", "x".repeat(100000)];

  it("sha256 matches node crypto, including unicode, block edges and a long input", () => {
    for (const s of samples) expect(W.sha256Hex(s)).to.equal(crypto.createHash("sha256").update(s, "utf8").digest("hex"));
    for (let n = 0; n < 200; n++) {
      const b = crypto.randomBytes(n);
      expect(W.sha256Hex(new Uint8Array(b))).to.equal(crypto.createHash("sha256").update(b).digest("hex"));
    }
  });

  it("utf8 matches Buffer, lone surrogates included", () => {
    for (const s of samples) expect(Buffer.from(W.utf8(s)).equals(Buffer.from(s, "utf8"))).to.equal(true);
  });

  it("base64 matches Buffer and decodes back; bad text is refused", () => {
    for (let n = 0; n < 70; n++) {
      const b = crypto.randomBytes(n);
      const s = W.base64(new Uint8Array(b));
      expect(s).to.equal(b.toString("base64"));
      expect(Buffer.from(W.base64Decode(s)).equals(b)).to.equal(true);
    }
    expect(W.base64("\u00e9")).to.equal(Buffer.from("\u00e9").toString("base64"));
    for (const bad of ["a", "ab=", "a===", "ab c", "AB==AB==", "QQ=x", "QR==", "-_==", 5]) expect(W.base64Decode(bad)).to.equal(null);
  });

  it("canonical JSON sorts keys at every level, has no whitespace and refuses what JSON cannot hold", () => {
    expect(W.canonicalJson({ b: 1, a: [{ z: null, y: "\u00e9\n" }], c: { e: true, d: false } })).to.equal('{"a":[{"y":"\u00e9\\n","z":null}],"b":1,"c":{"d":false,"e":true}}');
    const v = { k: [1, "x", { b: 2, a: 1 }] };
    expect(JSON.parse(W.canonicalJson(v))).to.deep.equal(v);
    expect(() => W.canonicalJson({ a: undefined })).to.throw();
    expect(() => W.canonicalJson(NaN)).to.throw();
    expect(() => W.canonicalJson(() => 1)).to.throw();
  });
});

describe("Install wizard: claim secret", () => {
  const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const expected = (bytes: number[]) => {
    let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
    let s = "";
    for (let i = 0; i < 24; i++) {
      s = ALPHA[Number(n & 31n)] + s;
      n >>= 5n;
    }
    return s.match(/.{4}/g)!.join("-");
  };

  it("takes 15 bytes from the injected source and writes 24 Crockford characters in 6 groups", () => {
    const asked: number[] = [];
    const bytes = Array.from({ length: 15 }, (_, i) => i * 17 + 3);
    const s = W.claimSecret((n: number) => {
      asked.push(n);
      return new Uint8Array(bytes);
    });
    expect(asked).to.deep.equal([15]);
    expect(s).to.equal(expected(bytes));
    expect(s).to.match(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
    expect(s).to.have.length(29);
    expect(W.claimSecret(() => new Uint8Array(15))).to.equal("0000-0000-0000-0000-0000-0000");
    expect(W.claimSecret(() => new Uint8Array(15).fill(255))).to.equal("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ");
  });

  it("uses all its randomness: different bytes give different codes", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(W.claimSecret((n: number) => new Uint8Array(crypto.randomBytes(n))));
    expect(seen.size).to.equal(500);
    for (let byte = 0; byte < 15; byte++) {
      for (let bit = 0; bit < 8; bit++) {
        const b = new Uint8Array(15);
        b[byte] = 1 << bit;
        expect(W.claimSecret(() => b)).to.not.equal("0000-0000-0000-0000-0000-0000");
      }
    }
  });

  it("refuses a source that gives the wrong number of bytes", () => {
    expect(() => W.claimSecret(() => new Uint8Array(14))).to.throw();
    expect(() => W.claimSecret(() => undefined)).to.throw();
  });

  it("the hash is sha256 of exactly the string shown, as the agent compares it", () => {
    const s = W.claimSecret((n: number) => new Uint8Array(crypto.randomBytes(n)));
    expect(W.claimHash(s)).to.equal(crypto.createHash("sha256").update(s).digest("hex"));
    expect(s.trim()).to.equal(s);
    expect(s.length).to.be.within(16, 256);
  });
});

describe("Install wizard: quoting", function () {
  // Some 300 sh processes, one after another: well past the 2 s default on a busy runner
  this.timeout(30000);
  const all = HOSTILE.concat(randomHostile(300));

  it("shQuote round-trips through a real sh", () => {
    for (const s of all) {
      const out = execFileSync("sh", ["-c", "printf %s " + W.shQuote(s)]).toString("utf8");
      expect(out, JSON.stringify(s)).to.equal(s);
    }
  });

  it("shQuote keeps a quoted word one argument", () => {
    for (const s of HOSTILE) {
      const out = execFileSync("sh", ["-c", 'printf "%s|" ' + W.shQuote(s) + " end"]).toString("utf8");
      expect(out).to.equal(s + "|end|");
    }
  });

  it("psQuote reads back whole with a PowerShell single-quoted string reader (pwsh is not installed here)", () => {
    for (const s of all) {
      const q = W.psQuote(s);
      const r = psParse(q + " -Next");
      expect(r.value, JSON.stringify(s)).to.equal(s);
      expect(r.end).to.equal(q.length);
    }
  });

  it("both refuse NUL", () => {
    expect(() => W.shQuote("a\0b")).to.throw();
    expect(() => W.psQuote("a\0b")).to.throw();
  });
});

describe("Install wizard: checks", () => {
  const HOSTILE_FIELDS = HOSTILE.filter((s) => s !== "").concat(["a\0b", " leading", "x".repeat(300)]);

  it("host names: lower case labels, no trailing dot", () => {
    for (const ok of ["node", "node.lan", "a-b.c-d.example", "x1", "a".repeat(63) + ".b"]) expect(W.isHostname(ok), ok).to.equal(true);
    for (const bad of ["", "Node.lan", "node.", ".node", "-a", "a-", "a..b", "a_b", "a".repeat(64), ("a".repeat(60) + ".").repeat(5), "n\u00f6de", ...HOSTILE_FIELDS]) {
      expect(W.isHostname(bad), JSON.stringify(bad)).to.equal(false);
    }
  });

  it("addresses: dotted quads without leading zeros, IPv6 parsed", () => {
    for (const ok of ["0.0.0.0", "192.168.1.10", "255.255.255.255", "::", "::1", "fe80::1", "2001:db8::8:800:200c:417a", "1:2:3:4:5:6:7:8", "::ffff:192.168.1.1", "1::8"]) expect(W.isIP(ok), ok).to.equal(true);
    for (const bad of ["01.2.3.4", "256.1.1.1", "1.2.3", "1.2.3.4.5", "1:2:3:4:5:6:7:8:9", "1::2::3", ":::", "12345::", "fe80::1%eth0", "1.2.3.4::", "::1.2.3", "1:2:3:4:5:6:7::8", ...HOSTILE_FIELDS]) {
      expect(W.isIP(bad), JSON.stringify(bad)).to.equal(false);
    }
  });

  it("listen address: loopback or private only", () => {
    for (const ok of ["127.0.0.1", "::1", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "100.127.1.1", "fd00::1", "fc00::"]) expect(W.isListenHost(ok), ok).to.equal(true);
    for (const bad of ["127.0.0.2", "0.0.0.0", "::", "8.8.8.8", "172.32.0.1", "172.15.0.1", "100.128.0.1", "192.169.0.1", "fe80::1", "2001:db8::1", "localhost", ...HOSTILE_FIELDS]) {
      expect(W.isListenHost(bad), JSON.stringify(bad)).to.equal(false);
    }
  });

  it("paths: absolute, plain, no dot segments", () => {
    for (const ok of ["/var/lib/activeledger/node", "/a", "/opt/x_y-z.1"]) expect(W.isUnixPath(ok), ok).to.equal(true);
    for (const bad of ["/", "", "relative", "/a/", "//a", "/a//b", "/a/./b", "/a/../b", "/..", "/.", "/a b", "/a$b", "/" + "a".repeat(200), "C:\\x", ...HOSTILE_FIELDS]) {
      expect(W.isUnixPath(bad), JSON.stringify(bad)).to.equal(false);
    }
    for (const ok of ["C:\\activeledger\\node", "d:\\x"]) expect(W.isWindowsPath(ok), ok).to.equal(true);
    for (const bad of ["C:\\", "C:\\a\\", "C:\\a\\\\b", "C:\\a\\..\\b", "\\\\server\\share", "C:/a", "/var/x", ...HOSTILE_FIELDS]) {
      expect(W.isWindowsPath(bad), JSON.stringify(bad)).to.equal(false);
    }
  });

  it("users and labels", () => {
    for (const ok of ["activeledger", "_x", "a-b_1"]) expect(W.isUser(ok)).to.equal(true);
    for (const bad of ["root", "al-agent", "Admin", "1abc", "a".repeat(33), "", ...HOSTILE_FIELDS]) expect(W.isUser(bad), JSON.stringify(bad)).to.equal(false);
    for (const ok of ["node one", "N\u00f6de_1.b-c", "\u4e2d\u6587", "x".repeat(64)]) expect(W.isLabel(ok), ok).to.equal(true);
    for (const bad of ["", "x".repeat(65), "a\tb", ...HOSTILE_FIELDS.filter((s) => !/^[\p{L}\p{N} ._-]{1,64}$/u.test(s))]) {
      expect(W.isLabel(bad), JSON.stringify(bad)).to.equal(false);
    }
    expect(HOSTILE_FIELDS.filter((s) => W.isLabel(s))).to.deep.equal(["a b", "--config", "-x", " leading"]);
  });

  it("urls: https, no credentials, at most 512, nothing a shell or file could misread", () => {
    for (const ok of ["https://example.com/catalog.json", "https://x.example:8443/a/b?c=d#e"]) expect(W.isHttpsUrl(ok), ok).to.equal(true);
    for (const bad of ["http://example.com/", "https://user:pw@example.com/", "https://user@example.com/", "ftp://x", "https://", "https://x/" + "a".repeat(510), "https://x/$(id)", "https://x/`id`", "https://x/'", "https://x/a b", "https://x/\n", "https://x/\\", "javascript:alert(1)", ...HOSTILE_FIELDS]) {
      expect(W.isHttpsUrl(bad), JSON.stringify(bad)).to.equal(false);
    }
  });

  it("signer keys: Ed25519 SPKI PEM only, normalised to base64 DER", () => {
    const p = pem();
    expect(W.pemKeys(p)).to.deep.equal({ keys: [der(p)] });
    const two = pem();
    expect(W.pemKeys(p + "\n" + two).keys).to.deep.equal([der(p), der(two)]);
    expect(W.pemKeys("").keys).to.deep.equal([]);
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const ec = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    for (const bad of [rsa, ec, p + "junk", "$(id)" + p, p.replace("MCow", "MCox"), "-----BEGIN PUBLIC KEY-----\n'\n-----END PUBLIC KEY-----", ...HOSTILE_FIELDS.filter((s) => s.trim())]) {
      expect(W.pemKeys(bad).error, JSON.stringify(bad).slice(0, 40)).to.be.a("string");
    }
  });

  it("sha256 text, signer ids and time zones", () => {
    expect(W.isSha256("0".repeat(64))).to.equal(true);
    for (const bad of ["0".repeat(63), "A".repeat(64), "g".repeat(64), ...HOSTILE_FIELDS]) expect(W.isSha256(bad)).to.equal(false);
    expect(W.isSignerId("r1")).to.equal(true);
    for (const bad of ["R1", "-a", "", "a".repeat(33), ...HOSTILE_FIELDS]) expect(W.isSignerId(bad)).to.equal(false);
    for (const ok of ["Europe/London", "UTC", "America/New_York"]) expect(W.isTimezone(ok)).to.equal(true);
    for (const bad of ["Mars/Base", "", "Europe/London'", ...HOSTILE_FIELDS]) expect(W.isTimezone(bad), JSON.stringify(bad)).to.equal(false);
  });

  it("expiry: 1 hour, 24 hours or 7 days, never past 30 days", () => {
    expect(W.expiryFor("1h", NOW)).to.equal("2026-12-22T11:00:00.000Z");
    expect(W.expiryFor("24h", NOW)).to.equal("2026-12-23T10:00:00.000Z");
    expect(W.expiryFor("7d", NOW)).to.equal("2026-12-29T10:00:00.000Z");
    expect(() => W.expiryFor("30d", NOW)).to.throw();
    expect(() => W.expiryFor("constructor", NOW)).to.throw();
    expect(W.expiryOk(new Date(NOW + 1).toISOString(), NOW)).to.equal(true);
    expect(W.expiryOk(new Date(NOW + 30 * 86400000).toISOString(), NOW)).to.equal(true);
    expect(W.expiryOk(new Date(NOW + 30 * 86400000 + 1).toISOString(), NOW)).to.equal(false);
    expect(W.expiryOk(new Date(NOW).toISOString(), NOW)).to.equal(false);
    expect(W.expiryOk("2026-12-22", NOW)).to.equal(false);
    for (const c of ["1h", "24h", "7d"]) expect(W.expiryOk(W.expiryFor(c, NOW), NOW)).to.equal(true);
  });
});

describe("Install wizard: the config", () => {
  const build = (over: Record<string, unknown> = {}) => W.buildConfig(linux(over), { now: NOW, claimHash: HASH });

  it("builds the config in the agreed shape", () => {
    const { config, errors } = build({ windowPreset: "weekdays", thresholds: "two", expectHost: "node1" });
    expect(errors).to.equal(undefined);
    expect(config).to.deep.equal({
      v: 1, release: W.RELEASE.version, os: "linux", expires: "2026-12-23T10:00:00.000Z", expectHost: "node1",
      nodeDir: "/var/lib/activeledger/node", nodeUser: "activeledger", name: "node one", ownerLabel: "owner",
      components: ["agent"], claimHash: HASH, listen: { host: "192.168.1.10", port: 5265 },
      tls: { mode: "local-ca", hostnames: ["node.lan"], addresses: ["192.168.1.10"], certFile: "", keyFile: "" },
      windows: { timezone: "Europe/London", windows: [{ days: ["Mon", "Tue", "Wed", "Thu", "Fri"], hours: "09:00-17:00" }] },
      thresholds: "two", updates: null, profile: null,
    });
  });

  it("with the updater: signers from PEM, threshold and a pinned profile", () => {
    const k1 = pem(), k2 = pem(), p1 = pem();
    const { config } = build({ components: "both", catalogUrl: "https://example.com/c.json", updateSigners: k1 + k2, updateThreshold: "2", firstInstall: false,
      profileUrl: "https://example.com/p.json", profileSha256: "b".repeat(64), profileSigners: p1, profileThreshold: "1" });
    expect(config.components).to.deep.equal(["agent", "updater"]);
    expect(config.updates).to.deep.equal({ catalogUrl: "https://example.com/c.json", signers: [{ id: "r1", key: der(k1) }, { id: "r2", key: der(k2) }], threshold: 2, firstInstall: false });
    expect(config.profile).to.deep.equal({ url: "https://example.com/p.json", sha256: "b".repeat(64), signers: [{ id: "p1", key: der(p1) }], threshold: 1 });
    for (const s of config.updates.signers.concat(config.profile.signers)) {
      expect(W.isSignerId(s.id)).to.equal(true);
      expect(Buffer.from(s.key, "base64").subarray(0, 12).toString("hex")).to.equal("302a300506032b6570032100");
    }
  });

  it("refuses each bad answer against its field, and never fixes one up", () => {
    const k = pem();
    const cases: [Record<string, unknown>, string][] = [
      [{ nodeDir: "/var/lib/../etc" }, "nodeDir"], [{ nodeDir: "/var/lib/node/" }, "nodeDir"], [{ nodeUser: "root" }, "nodeUser"],
      [{ name: "" }, "name"], [{ name: "a$b" }, "name"], [{ name: "   " }, "name"], [{ name: "x".repeat(65) }, "name"], [{ reach: "anywhere" }, "reach"], [{ components: "all" }, "components"],
      [{ hostnames: "Node.lan" }, "hostnames"], [{ hostnames: "node.lan node.lan" }, "hostnames"], [{ hostnames: "" }, "hostnames"],
      [{ addresses: "192.168.01.10" }, "addresses"], [{ tlsMode: "on" }, "tlsMode"], [{ tlsMode: "off" }, "tlsMode"],
      [{ tlsMode: "files", certFile: "", keyFile: "/etc/k.pem" }, "certFile"], [{ tlsMode: "files", certFile: "/etc/c.pem", keyFile: "k.pem" }, "keyFile"],
      [{ reach: "local" }, "listenHost"], [{ listenHost: "", nodeSetup: "existing" }, "listenHost"],
      [{ listenHost: "8.8.8.8" }, "listenHost"], [{ port: "0" }, "port"], [{ port: "65536" }, "port"], [{ port: "52 65" }, "port"], [{ port: "5265.0" }, "port"],
      [{ thresholds: "three" }, "thresholds"], [{ windowPreset: "always" }, "windowPreset"], [{ windowPreset: "weekdays", timezone: "Mars/Base" }, "timezone"],
      [{ components: "both", catalogUrl: "http://x/c", updateSigners: k }, "catalogUrl"], [{ components: "both", catalogUrl: "https://x/c", updateSigners: "" }, "updateSigners"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k + k }, "updateSigners"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k, updateThreshold: "2" }, "updateThreshold"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k, updateThreshold: "0" }, "updateThreshold"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k, profileUrl: "https://x/p", profileSha256: "B".repeat(64), profileSigners: k }, "profileSha256"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k, profileUrl: "https://x/p", profileSha256: "b".repeat(64) }, "profileSigners"],
      [{ components: "both", catalogUrl: "https://x/c", updateSigners: k, profileSha256: "b".repeat(64), profileSigners: k }, "profileUrl"],
      [{ expiry: "30d" }, "expiry"], [{ expectHost: "Node1" }, "expectHost"], [{ dryRun: "yes" }, "dryRun"], [{ os: "bsd" }, "os"],
    ];
    for (const [over, field] of cases) {
      const r = build(over);
      expect(r.config, JSON.stringify(over).slice(0, 80)).to.equal(undefined);
      expect(r.errors, JSON.stringify(over).slice(0, 80)).to.have.property(field);
    }
    expect(W.buildConfig(linux(), { now: NOW, claimHash: "x" }).errors).to.have.property("claim");
  });

  it("refuses hostile strings in every text field", () => {
    const fields = ["nodeDir", "nodeUser", "name", "hostnames", "addresses", "listenHost", "port", "expectHost", "timezone"];
    for (const f of fields) {
      for (const s of HOSTILE) {
        // An empty listen address follows from the node's own, which has its error (see below)
        if (s === "" && ["expectHost", "addresses", "listenHost"].includes(f)) continue;
        // Lists split on spaces and commas: "a b" is two good host names
        if (f === "hostnames" && s.trim() && s.split(/[\s,]+/).filter(Boolean).every((h) => W.isHostname(h))) continue;
        if (f === "addresses" && s.split(/[\s,]+/).filter(Boolean).every((h) => W.isIP(h))) continue;
        if (f === "name" && /^[\p{L}\p{N} ._-]{1,64}$/u.test(s)) continue;
        const r = build({ [f]: s, windowPreset: "weekdays" });
        expect(r.errors, f + " " + JSON.stringify(s)).to.be.an("object");
      }
    }
    for (const f of ["catalogUrl", "updateSigners"]) {
      for (const s of HOSTILE) expect(build({ components: "both", catalogUrl: "https://x/c", updateSigners: pem(), [f]: s }).errors, f + JSON.stringify(s)).to.be.an("object");
    }
  });

  it("opened from other devices, listens on the node's own address, over HTTPS, and never needs it twice", () => {
    W.RELEASE.setup = true;
    try {
      const fresh = (over: Record<string, unknown> = {}) => build({ listenHost: "", nodeAddress: "10.0.0.11", chainId: "7", ...over });
      expect(W.defaults("UTC")).to.include({ reach: "network", tlsMode: "local-ca", listenHost: "" });
      expect(fresh().config.listen).to.deep.equal({ host: "10.0.0.11", port: 5265 });
      expect(fresh().config.tls.mode).to.equal("local-ca");
      expect(fresh({ listenHost: "192.168.1.10" }).config.listen.host).to.equal("192.168.1.10");
      // A public address, a test network on one machine and a node that is set up already: it is asked for
      for (const over of [{ nodeAddress: "203.0.113.5" }, { nodeAddress: "127.0.0.1" }, { nodeSetup: "existing" }]) {
        expect(W.listenNeeded(linux({ listenHost: "", nodeAddress: "10.0.0.11", ...over })), JSON.stringify(over)).to.equal(true);
        expect(fresh(over).errors, JSON.stringify(over)).to.have.all.keys("listenHost");
      }
      // Without the node's address only that is missing
      expect(fresh({ nodeAddress: "" }).errors).to.have.all.keys("nodeAddress");
      const text = JSON.stringify(W.plan(linux({ listenHost: "", nodeAddress: "10.0.0.11", chainId: "7" }), { now: NOW, claimHash: HASH }).summary);
      expect(text).to.include("Claim at https://node.lan:5265/").and.include("node.lan must lead to 10.0.0.11 on your devices");
    } finally {
      delete W.RELEASE.setup;
    }
  });

  it("opened on this machine or through a tunnel, listens on loopback without HTTPS and leaves the other answers out", () => {
    const { config, errors } = build({ reach: "local", listenHost: "", tlsMode: "files", certFile: "bad", hostnames: "NOT A NAME" });
    expect(errors).to.equal(undefined);
    expect(config.listen).to.deep.equal({ host: "127.0.0.1", port: 5265 });
    expect(config.tls).to.deep.equal({ mode: "off", hostnames: [], addresses: [], certFile: "", keyFile: "" });
    expect(build({ reach: "local", listenHost: "::1" }).config.listen.host).to.equal("::1");
    const text = JSON.stringify(W.plan(linux({ reach: "local", listenHost: "" }), { now: NOW, claimHash: HASH }).summary);
    expect(text).to.include("Claim at http://localhost:5265/").and.include("ssh -L 5265:127.0.0.1:5265 <host>");
  });

  it("allows loopback with HTTPS for a proxy, with a warning", () => {
    const proxy = linux({ listenHost: "127.0.0.1" });
    expect(build({ listenHost: "127.0.0.1" }).config).to.deep.include({ listen: { host: "127.0.0.1", port: 5265 } });
    expect(W.loopbackWarning(proxy)).to.match(/^Only programs on this host can reach 127\.0\.0\.1\..*no other device can open the dashboard\.$/);
    expect(JSON.stringify(W.plan(proxy, { now: NOW, claimHash: HASH }).summary)).to.include("must lead to the proxy on this host");
    for (const a of [linux(), linux({ reach: "local", listenHost: "" }), linux({ listenHost: "" })]) expect(W.loopbackWarning(a)).to.equal("");
  });

  it("names the owner in no answer, and sends the installers the label they ask for", () => {
    expect(W.defaults("UTC")).to.not.have.property("ownerLabel");
    expect(build({ ownerLabel: "someone" }).config.ownerLabel).to.equal("owner");
  });

  it("refuses an address as a host name, in both places a name is asked for", () => {
    for (const a of ["10.0.0.11", "fd00::5", "FD00::5", "256.1.1.1", "10.0.0.011", "10.1"]) {
      expect(build({ hostnames: `node.lan ${a}` }).errors, a).to.deep.equal({ hostnames: `${a} is an address, not a host name. Enter a name here, such as node.lan, and put addresses in the field below.` });
    }
    for (const a of ["10.0.0.11", "fd00::5"]) expect(build({ expectHost: a }).errors, a).to.deep.equal({ expectHost: "Enter the host's name, not its address, or leave this empty." });
    expect(W.isHostname("10.0.0.11")).to.equal(false);
    for (const h of ["node1", "10.lan", "3com.example"]) expect(build({ hostnames: h, expectHost: h }).errors, h).to.equal(undefined);
  });

  it("refuses an IPv6 address in upper case, and gives it in lower case", () => {
    const say = "Write the IPv6 address in lower case: fd00::ab.";
    expect(build({ listenHost: "FD00::AB" }).errors).to.deep.equal({ listenHost: say });
    expect(build({ addresses: "192.168.1.10 fd00::AB" }).errors).to.deep.equal({ addresses: say });
    expect(build({ listenHost: "fd00::ab", addresses: "fd00::ab" }).config.listen.host).to.equal("fd00::ab");
  });

  it("refuses more than 16 signers", () => {
    const pems = Array.from({ length: 17 }, () => crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString());
    const both = { components: "both", catalogUrl: "https://releases.example/c.json", updateSigners: pems.slice(0, 16).join("") };
    expect(build(both).config.updates.signers).to.have.length(16);
    expect(build({ ...both, updateSigners: pems.join("") }).errors).to.deep.equal({ updateSigners: "Paste at most 16 public keys." });
    const profile = { ...both, profileUrl: "https://releases.example/p.json", profileSha256: HASH };
    expect(build({ ...profile, profileSigners: pems.join("") }).errors).to.deep.equal({ profileSigners: "Paste at most 16 public keys." });
  });

  it("points a host with only a public address to the SSH tunnel", () => {
    W.RELEASE.setup = true;
    try {
      const a = { nodeSetup: "new", nodeAddress: "203.0.113.5", chainId: "7" };
      for (const over of [{ ...a, listenHost: "" }, { ...a, listenHost: "203.0.113.5" }, { nodeSetup: "existing", listenHost: "" }])
        expect(build(over).errors.listenHost, JSON.stringify(over)).to.match(/If it has only a public one, choose This machine or an SSH tunnel above\.$/);
      expect(build({ ...a, reach: "local", listenHost: "" }).config.listen.host).to.equal("127.0.0.1");
      expect(build({ ...a, reach: "local", listenHost: "203.0.113.5" }).errors.listenHost).to.not.include("choose");
      expect(fs.readFileSync(path.join(path.dirname(WIZARD), "index.html"), "utf8")).to.include(">This machine or an SSH tunnel</button>");
    } finally {
      delete W.RELEASE.setup;
    }
  });

  it("says in the next steps which port to open, and how to keep 5.20.2 trying after a boot", () => {
    const next = (over: Record<string, unknown> = {}) => W.plan(linux(over), { now: NOW, claimHash: HASH }).summary.find((s: any) => s.title.startsWith("Next steps")).items.join("\n");
    expect(next({ port: "8443" })).to.include("Open port 8443 on this host for your own devices only");
    expect(next()).to.include("https://activeledger.github.io/activeledger/dashboard/install/#the-address-is-not-there-yet-at-boot");
    // systemd holds a low port, and loopback is always there
    expect(next({ port: "443" })).to.include("Open port 443").and.not.include("not-there-yet");
    for (const over of [{ listenHost: "127.0.0.1" }, { reach: "local", listenHost: "" }]) expect(next(over)).to.not.include("Open port").and.not.include("not-there-yet");
    W.RELEASE.names = true;
    try {
      expect(next()).to.include("Open port 5265").and.not.include("not-there-yet");
    } finally {
      delete W.RELEASE.names;
    }
  });

  it("writes every error as a sentence", () => {
    W.RELEASE.setup = true;
    try {
      const bad = Object.fromEntries(Object.keys(W.defaults("UTC")).map((k) => [k, "\u0000"]));
      const all: Record<string, string>[] = [
        {}, bad, { ...bad, os: "linux", components: "both" }, { ...bad, os: "windows", components: "both", nodeSetup: "new", purpose: "production", tlsMode: "files", reach: "network", windowPreset: "weekdays" },
        { name: "a$b" }, { nodeSetup: "new", nodeAddress: "10.0.0.1", port: "5260" }, { nodeSetup: "new", otherNodes: "x" }, { nodeSetup: "new", otherNodes: "10.0.0.2:x" }, { nodeSetup: "new", otherNodes: "10.0.0.2 a;b" },
        { nodeSetup: "new", otherNodes: "10.0.0.2\n10.0.0.2" }, { nodeSetup: "new", nodeAddress: "10.0.0.2", otherNodes: "10.0.0.2" }, { nodeSetup: "new", nodeAddress: "127.0.0.1", otherNodes: "10.0.0.2" },
        { hostnames: "a a", addresses: "10.0.0.1 10.0.0.1" }, { reach: "local", listenHost: "10.0.0.1" }, { listenHost: "8.8.8.8" }, { components: "both", updateSigners: "x" }, { os: "bsd" }, { os: "macos" },
      ];
      const seen = new Set<string>();
      for (const a of all) for (const [k, text] of Object.entries(W.buildConfig({ ...W.defaults("UTC"), ...a }, { now: NOW, claimHash: "" }).errors as Record<string, string>)) {
        expect(text, k).to.match(/^(macOS|[A-Z]).*\.$/s);
        expect(text.split(" ").length, `${k}: ${text}`).to.be.greaterThan(3);
        seen.add(k);
      }
      expect(seen.size).to.be.greaterThan(25);
      expect(W.buildConfig(W.defaults("UTC"), { now: NOW, claimHash: HASH }).errors).to.include({ name: "Enter a name for this node." });
    } finally {
      delete W.RELEASE.setup;
    }
  });

  it("macOS gives no config and no command", () => {
    const r = W.plan(linux({ os: "macos" }), { now: NOW, claimHash: HASH });
    expect(r.command).to.equal(undefined);
    expect(r.errors.os).to.match(/not supported/);
  });
});

describe("Install wizard: the node's setup", () => {
  // A release whose installer takes config.setup; 5.17.0 and before do not
  before(() => { W.RELEASE.setup = true; });
  after(() => { delete W.RELEASE.setup; });
  const answers = { nodeAddress: "10.0.0.11", otherNodes: "10.0.0.12 leeds\n\n 10.0.0.13:5300 york two \n10.0.0.14", chainId: "7" };
  const build = (over: Record<string, unknown> = {}) => W.buildConfig(linux({ ...answers, ...over }), { now: NOW, claimHash: HASH });

  it("a release that does not take it is not sent it, and asks nothing about it", () => {
    delete W.RELEASE.setup;
    try {
      expect(build({ nodeAddress: "" }).config).to.not.have.property("setup");
    } finally {
      W.RELEASE.setup = true;
    }
  });

  it("makes a change file the command accepts, with every node kept without a key", () => {
    const { config, errors } = build({ consensus: "67" });
    expect(errors).to.equal(undefined);
    expect(config.setup).to.deep.equal({
      v: 1, kind: "activeledger.config-change",
      ops: [
        { op: "self", host: "10.0.0.11", port: 5260 },
        { op: "set", key: "chain.id", value: 7 },
        { op: "set", key: "consensus.reached", value: 67 },
        { op: "set", key: "dashboard.enabled", value: true },
        { op: "neighbour.add", host: "10.0.0.12", port: 5260, name: "leeds" },
        { op: "neighbour.add", host: "10.0.0.13", port: 5300, name: "york two" },
        { op: "neighbour.add", host: "10.0.0.14", port: 5260 },
      ],
    });
    // Through the canonical JSON the installer hands over
    const doc = JSON.stringify(JSON.parse(W.encodeConfig(config).json).setup);
    expect(parseChange(doc, "setup").ops).to.have.length(7);
    const both = build({ components: "both", catalogUrl: "https://x/c", updateSigners: pem(), purpose: "test", chainId: "" }).config.setup;
    expect(both.ops).to.deep.include({ op: "set", key: "dashboard.agentShare", value: "/var/lib/activeledger/agent-share" });
    expect(both.ops).to.deep.include({ op: "set", key: "chain.id", value: 1 });
    expect(() => parseChange(JSON.stringify(both), "setup")).to.not.throw();
    expect(build({ dashboardOn: false, otherNodes: "" }).config.setup.ops).to.have.length(3);
  });

  it("names the shared folder and the policy file only for an installer that makes them without the updater", () => {
    const share = { op: "set", key: "dashboard.agentShare", value: "/var/lib/activeledger/agent-share" };
    const made = () => {
      const r = W.plan(linux(answers), { now: NOW, claimHash: HASH });
      return { ops: r.config.setup.ops, text: JSON.stringify(r.summary) };
    };
    expect(made().ops).to.not.deep.include(share);
    expect(made().text).to.not.match(/agent-share|config-policy/);
    W.RELEASE.changes = true;
    try {
      expect(made().ops).to.deep.include(share);
      expect(made().text).to.include("/agent-share al-agent:al-agent 0755").and.include("config-policy.json root:root 0644");
      expect(build({ os: "windows", nodeDir: "C:\\activeledger\\node" }).config.setup.ops).to.not.deep.include(share);
    } finally {
      delete W.RELEASE.changes;
    }
  });

  it("the page and the node take the same build levels, and blank sends none", () => {
    // The page follows the last release, which can be a level behind the code
    const level = Number(/MAX_BUILD = (\d+)/.exec(fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard/wizard.js"), "utf8"))![1]);
    const nodeLevel = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8")).build;
    expect(level).to.be.at.most(nodeLevel);
    const ops = (setup: any) => setup.ops.filter((o: any) => o.key === "build");
    expect(ops(build().config.setup)).to.deep.equal([]);
    for (const [value, ok] of [[40000, true], [40300, true], [51300, true], [level, true], [level + 1, false], [39999, false], [0, false], [5130, false], [513000, false], [51300.5, false], [-51300, false]] as [number, boolean][]) {
      const r = build({ build: String(value) });
      const op = { op: "set", key: "build", value };
      const doc = JSON.stringify({ v: 1, kind: "activeledger.config-change", ops: [{ op: "self", host: "10.0.0.11", port: 5260 }, op] });
      if (ok) {
        expect(ops(r.config.setup), String(value)).to.deep.equal([op]);
        expect(() => parseChange(doc, "setup"), String(value)).to.not.throw();
      } else {
        expect(r.config, String(value)).to.equal(undefined);
        expect(r.errors, String(value)).to.have.property("build");
        if (value !== level + 1 || level === nodeLevel) expect(() => parseChange(doc, "setup"), String(value)).to.throw(/build must be/);
      }
    }
    for (const s of [...HOSTILE.filter(Boolean), "051300", " 51300", "5e4", undefined, null]) expect(build({ build: s }).errors, JSON.stringify(s)).to.have.property("build");
  });

  it("an existing node gets no setup", () => {
    expect(build({ nodeSetup: "existing", nodeAddress: "", chainId: "" }).config.setup).to.equal(null);
  });

  it("refuses each bad answer against its field", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ nodeAddress: "" }, "nodeAddress"], [{ nodeAddress: "node.lan" }, "nodeAddress"], [{ nodeAddress: "::1" }, "nodeAddress"], [{ nodeAddress: "0.0.0.0" }, "nodeAddress"], [{ nodeAddress: "127.0.0.1" }, "nodeAddress"],
      [{ nodePort: "1" }, "nodePort"], [{ nodePort: "65535" }, "nodePort"], [{ nodePort: "5264" }, "nodePort"], [{ port: "5261" }, "nodePort"],
      [{ otherNodes: "leeds 10.0.0.12" }, "otherNodes"], [{ otherNodes: "10.0.0.12:" }, "otherNodes"], [{ otherNodes: "10.0.0.12:x" }, "otherNodes"], [{ otherNodes: "10.0.0.12 a;b" }, "otherNodes"],
      [{ otherNodes: "10.0.0.12\n10.0.0.12:5260" }, "otherNodes"], [{ otherNodes: "10.0.0.11" }, "otherNodes"], [{ otherNodes: Array.from({ length: 51 }, (_, i) => `10.0.1.${i}`).join("\n") }, "otherNodes"],
      [{ purpose: "x" }, "purpose"], [{ chainId: "" }, "chainId"], [{ chainId: "1" }, "chainId"], [{ chainId: "2147483648" }, "chainId"], [{ chainId: "07" }, "chainId"],
      [{ consensus: "50" }, "consensus"], [{ consensus: "101" }, "consensus"], [{ consensus: "60%" }, "consensus"], [{ dashboardOn: "yes" }, "dashboardOn"], [{ nodeSetup: "x" }, "nodeSetup"],
    ];
    for (const [over, field] of cases) {
      const r = build(over);
      expect(r.config, JSON.stringify(over)).to.equal(undefined);
      expect(r.errors, JSON.stringify(over)).to.have.property(field);
    }
    for (const f of ["nodeAddress", "nodePort", "chainId", "consensus"]) for (const s of HOSTILE) expect(build({ [f]: s }).errors, f + JSON.stringify(s)).to.have.property(f);
  });

  it("the page and the node agree on addresses, ports, names and votes", () => {
    for (const host of ["10.0.0.1", "255.255.255.255", "010.0.0.1", "10.0.0", "0.0.0.0", "a.b", "1.2.3.256"]) {
      for (const port of ["2", "1", "65534", "65535", "0", "5260", "052"]) {
        for (const name of ["leeds", "a b", "\u4e2d", "x".repeat(65), "a/b"]) {
          const op = { op: "neighbour.add", host, port, name };
          let node = true;
          try {
            parseChange(JSON.stringify({ v: 1, kind: "activeledger.config-change", ops: [op] }), "local");
          } catch {
            node = false;
          }
          expect(!W.nodeLines(`${host}:${port} ${name}`).error, `${host}:${port} ${name}`).to.equal(node);
        }
      }
    }
    for (let n = 1; n < 40; n++) for (const p of [51, 60, 67, 75, 100]) expect(W.votesNeeded(n, p)).to.equal(votesNeeded(n, p));
  });

  it("keeps the addresses inside the base64, and the summary says what happens", () => {
    for (const os of ["linux", "windows"]) {
      const r = W.plan(linux({ ...answers, os, ...(os === "windows" ? { nodeDir: "C:\\activeledger\\node" } : {}) }), { now: NOW, claimHash: HASH });
      expect(r.errors).to.equal(undefined);
      for (const m of ["10.0.0.11", "10.0.0.12", "leeds"]) expect(r.command.replace(r.b64, "")).to.not.contain(m);
      const text = JSON.stringify(r.summary);
      if (os === "windows") expect(text).to.contain("setup.json");
      else for (const s of ["never as root", "leeds 10.0.0.12:5260", "3 of 4 nodes must agree", "does not start until every one is in", "chain.id 7", "Build: not changed (a new node has its release's default)"]) expect(text, s).to.contain(s);
      if (os === "linux") expect(JSON.stringify(W.plan(linux({ ...answers, build: "51300" }), { now: NOW, claimHash: HASH }).summary)).to.contain("Build 51300: the same on every node");
    }
  });

  it("every field of the page has its error line, and the page still allows no connection", () => {
    const html = fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard/index.html"), "utf8");
    for (const f of ["nodeAddress", "nodePort", "otherNodes", "chainId", "consensus", "build"]) expect(html, f).to.include(`data-f="${f}"`).and.include(`id="e-${f}"`);
    expect(html).to.include("connect-src 'none'").and.include("default-src 'none'").and.include("form-action 'none'");
    for (const f of ["wizard.js", "ui.js"]) expect(fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard", f), "utf8")).to.not.match(/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/);
  });
});

describe("Install wizard: the command", () => {
  const make = (over: Record<string, unknown> = {}) => W.plan(linux({ name: "Marker Qzx", ...over }), { now: NOW, claimHash: HASH });

  it("the config sha256 is of the base64's bytes, and any change changes it", () => {
    const r = make();
    const json = Buffer.from(r.b64, "base64").toString("utf8");
    expect(crypto.createHash("sha256").update(Buffer.from(r.b64, "base64")).digest("hex")).to.equal(r.sha256);
    expect(JSON.parse(json)).to.deep.equal(r.config);
    expect(json).to.equal(W.canonicalJson(r.config));
    const others = [{ port: "5266" }, { name: "Marker Qzy" }, { expiry: "1h" }, { thresholds: "two" }, { addresses: "" }, { expectHost: "n" }];
    const hashes = new Set([r.sha256, ...others.map((o) => make(o).sha256)]);
    expect(hashes.size).to.equal(others.length + 1);
    expect(W.plan(linux({ name: "Marker Qzx" }), { now: NOW, claimHash: "b".repeat(64) }).sha256).to.not.equal(r.sha256);
  });

  it("Linux: one line, the release URL, the pinned hash, the config and its hash, sh-checked", () => {
    const r = make();
    const url = "https://github.com/activeledger/activeledger/releases/download/v" + W.RELEASE.version + "/activeledger-dashboard-install.sh";
    expect(r.url).to.equal(url);
    expect(r.command).to.not.match(/\n/);
    expect(r.command).to.contain(W.shQuote(url));
    expect(r.command).to.contain("[ \"$h\" != " + W.shQuote(W.RELEASE.sh.sha256) + " ]");
    expect(r.command).to.contain("--config " + W.shQuote(r.b64) + " --config-sha256 " + W.shQuote(r.sha256));
    expect(r.command).to.contain("--proto '=https'");
    expect(r.command).to.not.contain("--dry-run");
    expect(make({ dryRun: true }).command).to.contain("sh \"$d/i.sh\" --dry-run --config ");
    execFileSync("sh", ["-n", "-c", r.command]);
  });

  it("Windows: the release URL, the pinned hash, -DryRun only when asked", () => {
    const r = make({ os: "windows", nodeDir: "C:\\activeledger\\node" });
    expect(r.config.os).to.equal("windows");
    expect(r.url).to.match(/\/v[0-9.]+\/activeledger-dashboard-install\.ps1$/);
    expect(r.command).to.contain("-Uri " + W.psQuote(r.url));
    expect(r.command).to.contain("-ne " + W.psQuote(W.RELEASE.ps1.sha256));
    expect(r.command).to.contain("-Config " + W.psQuote(r.b64) + " -ConfigSha256 " + W.psQuote(r.sha256));
    expect(r.command).to.not.contain("-DryRun");
    expect(make({ os: "windows", nodeDir: "C:\\activeledger\\node", dryRun: true }).command).to.contain(" -DryRun -Config ");
    expect(r.command).to.not.contain("Invoke-Expression");
    expect(r.command).to.not.match(/\n/);
    expect(make({ os: "windows" }).errors).to.have.property("nodeDir");
  });

  it("puts no answer in the command outside the base64", () => {
    for (const os of ["linux", "windows"]) {
      const k = pem();
      const r = make({ os, nodeDir: os === "windows" ? "C:\\nodedirqq" : "/nodedirqq", components: "both", catalogUrl: "https://catalogqq.example/c", updateSigners: k,
        hostnames: "hostqq.lan", addresses: "10.9.8.7", listenHost: "10.9.8.7", expectHost: "expectqq", nodeUser: "userqq" });
      const outside = r.command.replace(r.b64, "");
      for (const marker of ["Marker Qzx", "nodedirqq", "catalogqq", "hostqq", "10.9.8.7", "expectqq", "userqq", der(k).slice(20, 40)]) {
        expect(outside, os + " " + marker).to.not.contain(marker);
      }
    }
  });

  it("signature check only when the release is signed", () => {
    expect(make().command).to.not.contain("openssl");
    const saved = JSON.parse(JSON.stringify(W.RELEASE));
    try {
      W.RELEASE.sh.sig = true;
      W.RELEASE.signerPem = pem();
      const r = make();
      expect(r.command).to.contain("openssl pkeyutl -verify -pubin -inkey \"$d/k.pem\" -rawin");
      expect(r.command).to.contain(W.shQuote(r.url + ".sig"));
      expect(r.command).to.not.match(/\n/);
      execFileSync("sh", ["-n", "-c", r.command]);
    } finally {
      W.RELEASE.sh.sig = saved.sh.sig;
      W.RELEASE.signerPem = saved.signerPem;
    }
  });

  it("the summary names the users, folders, packages, units and what it will not do", () => {
    const r = make({ components: "both", catalogUrl: "https://example.com/c.json", updateSigners: pem() });
    const text = JSON.stringify(r.summary);
    for (const s of ["al-agent", "/var/lib/activeledger/node/owner", "2750", "0700", "@activeledger/activeagent@", "@activeledger/activeupdate@", "activeagent.service", "activeupdate.service", "not enabled", "It will not", "https://node.lan:5265/", "--uninstall"]) {
      expect(text, s).to.contain(s);
    }
    expect(text).to.not.contain(HASH);
    const low = JSON.stringify(make({ port: "443" }).summary);
    expect(low).to.contain("activeagent.socket");
    const win = JSON.stringify(make({ os: "windows", nodeDir: "C:\\activeledger\\node" }).summary);
    expect(win).to.contain("configuration only");
    expect(win).to.contain("not supported or tested");
  });
});

describe("Install wizard: what it makes for release 5.20.2", () => {
  // The published page is stamped for 5.20.2, whose installer cannot change: its own rules, copied
  const accept = require("./fixtures/dashboard-installer-5.20.2-rules.js");
  const flags = { setup: true, changes: true };
  before(() => Object.assign(W.RELEASE, flags));
  after(() => Object.keys(flags).forEach((k) => delete W.RELEASE[k]));
  const pem = () => crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  const pems = Array.from({ length: 17 }, pem);
  const base = () => ({ ...W.defaults("Europe/London"), name: "York", hostnames: "node.lan", nodeAddress: "10.0.0.11", chainId: "7" });
  const make = (over: Record<string, unknown>) => W.plan({ ...base(), ...over }, { now: NOW, claimHash: HASH });
  const updater = { components: "both", catalogUrl: "https://releases.example/c.json", updateSigners: pems[0] };

  it("passes that installer's rules", () => {
    for (const over of [
      {}, { reach: "local" }, { reach: "local", listenHost: "::1" }, { listenHost: "127.0.0.1" }, { listenHost: "fd00::5", addresses: "fd00::5 10.0.0.11", port: "443" },
      { nodeSetup: "existing", listenHost: "192.168.1.10" }, { tlsMode: "files", certFile: "/etc/ssl/a.pem", keyFile: "/etc/ssl/a.key" }, { tlsMode: "files" , certFile: "/etc/ssl/a.pem", keyFile: "/etc/ssl/a.key", reach: "local" },
      { otherNodes: Array.from({ length: 50 }, (_, i) => `10.0.1.${i + 1}:5300 ${"\u4e2d".repeat(64)}`).join("\n"), build: "51300" }, { purpose: "test", dashboardOn: false },
      { windowPreset: "weekdays", thresholds: "two", expectHost: "york-1", expiry: "7d" }, updater, { ...updater, components: "updater" },
      { ...updater, updateSigners: pems.slice(0, 16).join(""), updateThreshold: "16", profileUrl: "https://releases.example/p.json", profileSha256: HASH, profileSigners: pems[1] },
    ]) {
      const p = make(over);
      expect(p.errors, JSON.stringify(over)).to.equal(undefined);
      expect(() => accept(Buffer.from(p.b64, "base64").toString("utf8")), JSON.stringify(over)).to.not.throw();
      expect(p.b64.length).to.be.at.most(65536);
    }
  });

  it("is refused on the page whenever that installer would refuse it", () => {
    const odd = ["", " ", "x", "X", "a b", "10.0.0.11", "010.0.0.1", "256.1.1.1", "10.0.0", "0.0.0.0", "203.0.113.5", "127.0.0.2", "::1", "0:0:0:0:0:0:0:1", "::", "FD00::5", "fd00::5", "fd00::5%eth0", "::ffff:10.0.0.1", "fd00:1:2:3:4:5:6::", "fd00::10.0.0.1", "fd00::1::2",
      "node.lan", "Node.lan", "node.lan.", "-a", "a_b", "a".repeat(64), `${"a".repeat(60)}.`.repeat(5) + "a", "/", "/a", "/a/", "/a//b", "/a/../b", "root", "al-agent", "\u4e2d\u6587", "x".repeat(65), "x".repeat(33), "a\u0000", "a\nb",
      "0", "1", "01", "+1", "1e3", "1.5", "2", "17", "65535", "65536", "UTC", "Mars/Base", "http://x.example/", "https://x.example/", "https://u:p@x.example/", "https://", "https://x.example/" + "a".repeat(600), "f".repeat(64), "F".repeat(64), pems[0], pems[0] + pems[0], pems.slice(0, 16).join(""), pems.join("")];
    const full = { ...updater, windowPreset: "weekdays", tlsMode: "files", certFile: "/a/b", keyFile: "/a/c", otherNodes: "10.0.0.12", profileUrl: "https://releases.example/p.json", profileSha256: HASH, profileSigners: pems[1] };
    let taken = 0, checked = 0;
    for (const start of [{}, full, { ...full, reach: "local" }, { nodeSetup: "existing", listenHost: "192.168.1.10" }]) {
      for (const field of Object.keys(base()).filter((k) => k !== "os")) for (const value of [...odd, true, false]) {
        checked++;
        if (typeof value === "boolean" && typeof (base() as any)[field] !== "boolean") continue;
        const p = make({ ...start, [field]: value });
        if (p.errors) continue;
        taken++;
        const said = `${field} = ${JSON.stringify(value).slice(0, 80)} on ${Object.keys(start).length ? JSON.stringify(start).slice(0, 60) : "the defaults"}`;
        expect(() => accept(Buffer.from(p.b64, "base64").toString("utf8")), said).to.not.throw();
      }
    }
    expect(checked).to.be.greaterThan(5000);
    expect(taken).to.be.greaterThan(500);
  });

  it("the copied rules do refuse", () => {
    const text = (change: (c: any) => void) => { const c = make({}).config; change(c); return W.canonicalJson(c); };
    for (const [change, re] of [
      [(c: any) => (c.name2 = 1), /unknown key config.name2/], [(c: any) => delete c.ownerLabel, /missing config.ownerLabel/], [(c: any) => (c.tls.hostnames = ["10.0.0.11"]), /not a lower-case host name/],
      [(c: any) => (c.tls.addresses = ["FD00::5"]), /not an IP address/], [(c: any) => (c.expectHost = "10.0.0.11"), /expectHost/],
    ] as [(c: any) => void, RegExp][]) expect(() => accept(text(change))).to.throw(re);
    expect(() => accept(JSON.stringify(make({}).config, null, 1))).to.throw(/canonical/);
  });
});

/** The page itself: ui.js on stand-ins for the elements of index.html, with the wizard as a release stamps it */
const page = (release: Record<string, unknown> = {}) => {
  const dir = path.dirname(WIZARD);
  const all: any[] = [];
  const make = (tag: string, attrs: Record<string, string> = {}, parents: any[] = []): any => {
    const classes = new Set((attrs.class ?? "").split(" ").filter(Boolean));
    const el: any = {
      tag, attrs, parents, hidden: "hidden" in attrs, value: "", checked: false, type: attrs.type ?? "", open: false, disabled: false, inert: false, own: "", kids: [] as any[], handlers: {} as Record<string, any>, style: {},
      classList: { toggle: (c: string, on: boolean) => classes[on ? "add" : "delete"](c), contains: (c: string) => classes.has(c) },
      getAttribute: (k: string) => attrs[k] ?? null, setAttribute: (k: string, v: string) => (attrs[k] = v), removeAttribute: (k: string) => delete attrs[k],
      addEventListener: (t: string, f: any) => (el.handlers[t] = f),
      querySelectorAll: (q: string) => all.filter((x) => x.parents.includes(el) && x.tag === q),
      closest: (q: string) => [el, ...[...parents].reverse()].find((x) => x.tag === q.split("[")[0] && (!q.includes("[") || q.slice(q.indexOf("[") + 1, -1) in x.attrs)) ?? null,
      compareDocumentPosition: (o: any) => (all.indexOf(o) < all.indexOf(el) ? 2 : 4),
      appendChild: (k: any) => el.kids.push(k), focus: () => (doc.activeElement = el), scrollIntoView: () => undefined,
      get textContent() { return el.own + el.kids.map((k: any) => k.textContent).join("\n"); },
      set textContent(v: string) { el.own = v; el.kids = []; },
    };
    return el;
  };
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  const stack: any[] = [];
  for (const [, close, tag, rest] of html.slice(html.indexOf("<body>")).matchAll(/<(\/?)([a-z0-9]+)([^>]*)>/g)) {
    if (close) { stack.pop(); continue; }
    const el = make(tag, Object.fromEntries([...rest.matchAll(/([a-z-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] ?? ""])), [...stack]);
    all.push(el);
    if (!["input", "img", "br"].includes(tag)) stack.push(el);
  }
  expect(stack, "every tag of the page is closed").to.have.length(0);
  const doc: any = {
    documentElement: make("html"), handlers: {}, activeElement: null, body: make("body"),
    getElementById: (id: string) => all.find((e) => e.attrs.id === id) ?? null,
    createElement: (t: string) => make(t),
    addEventListener: (t: string, f: any) => (doc.handlers[t] = f),
    querySelectorAll: (q: string) => all.filter((e) => (q.startsWith(".err") ? e.classList.contains("err") && e.attrs.id?.startsWith("e-") : q.split(", ").some((x) => x.slice(1, -1) in e.attrs))),
  };
  const timers: any[] = [];
  const copied: string[] = [];
  const ctx: any = { document: doc, localStorage: { getItem: () => null, setItem: () => undefined }, Intl, Uint8Array, URL, Node: { DOCUMENT_POSITION_PRECEDING: 2 }, setTimeout: (f: any) => timers.push(f),
    crypto: { getRandomValues: (b: Uint8Array) => crypto.randomFillSync(b) }, navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } }, isSecureContext: true, matchMedia: () => ({ matches: false }) };
  ctx.window = ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(WIZARD, "utf8"), ctx);
  Object.assign(ctx.ALWizard.RELEASE, release);
  vm.runInContext(fs.readFileSync(path.join(dir, "ui.js"), "utf8"), ctx);
  const $ = (id: string) => doc.getElementById(id);
  return {
    $, doc, ctx, copied, all,
    type: (f: string, v: string) => { $(`f-${f}`).value = v; $(`f-${f}`).handlers.input(); },
    leave: (f: string) => $(`f-${f}`).handlers.focusout(),
    choose: (seg: string, v: string) => { const g = all.find((e) => e.attrs["data-seg"] === seg); g.handlers.click({ target: all.find((e) => e.attrs["data-v"] === v && e.parents.includes(g)) }); },
    make: () => $("form").handlers.submit({ preventDefault: () => undefined }),
    press: () => doc.handlers.pointerdown(), release: () => { doc.handlers.pointerup(); timers.splice(0).forEach((f) => f()); },
  };
};

describe("Install wizard: the page", () => {
  const filled = (p: ReturnType<typeof page>) => { p.type("name", "York"); p.type("nodeAddress", "10.0.0.11"); p.type("chainId", "7"); p.type("hostnames", "york.lan"); };

  it("checks a field when it is left, not before, and ties the error to it", () => {
    const p = page();
    expect(p.$("e-name").textContent).to.equal("");
    expect(p.$("f-name").attrs["aria-describedby"]).to.equal("e-name");
    p.leave("name");
    expect(p.$("e-name").textContent).to.equal("Enter a name for this node.");
    expect(p.$("f-name").attrs["aria-invalid"]).to.equal("true");
    expect(p.$("e-chainId").textContent).to.equal("");
    p.type("name", "York");
    expect(p.$("e-name").textContent).to.equal("");
    expect(p.$("f-name").attrs).to.not.have.property("aria-invalid");
    for (const e of p.all.filter((x) => "data-f" in x.attrs && p.$("e-" + x.attrs["data-f"]))) expect(e.attrs["aria-describedby"]).to.equal("e-" + e.attrs["data-f"]);
  });

  it("keeps the theme choice in a header menu, as the dashboard does", () => {
    const html = fs.readFileSync(path.join(path.dirname(WIZARD), "index.html"), "utf8");
    const header = html.slice(html.indexOf("<header>"), html.indexOf("</header>"));
    expect(header.indexOf('id="menu" hidden')).to.be.greaterThan(-1).and.lessThan(header.indexOf('aria-label="Theme"'));
    const p = page();
    p.$("menu").hidden = true;
    p.$("menu-btn").handlers.click();
    expect(p.$("menu").hidden).to.equal(false);
    expect(p.$("menu-btn").attrs["aria-expanded"]).to.equal("true");
    p.$("menu-btn").handlers.click();
    expect(p.$("menu").hidden).to.equal(true);
  });

  it("closes the header menu on Tab out of it, not when the browser itself loses focus, and keeps focused parts clear of the header", () => {
    const p = page();
    p.$("menu").hidden = true;
    const after = (relatedTarget: any) => {
      if (p.$("menu").hidden) p.$("menu-btn").handlers.click();
      p.doc.handlers.focusout({ relatedTarget });
      return !p.$("menu").hidden;
    };
    expect([after(null), after({ closest: () => ({}) }), after({ closest: () => null })]).to.deep.equal([true, true, false]);
    expect(fs.readFileSync(path.join(path.dirname(WIZARD), "index.html"), "utf8")).to.include("html { scroll-padding: 76px 0 16px; }");
  });

  it("goes on to the command once the claim code is written down, or to a new code when the command is of earlier answers", () => {
    for (const edited of [false, true]) {
      const p = page();
      filled(p);
      p.make();
      if (edited) p.type("name", "Leeds");
      p.$("wrote").handlers.click();
      expect([p.$("claimshow").hidden, p.$("secret").textContent, p.doc.activeElement.attrs.id]).to.deep.equal([true, "", edited ? "newclaim" : "copy"]);
    }
  });

  it("holds an error back while a button is pressed, so the button does not move away", () => {
    const p = page();
    p.press();
    p.leave("name");
    expect(p.$("e-name").textContent).to.equal("");
    p.release();
    expect(p.$("e-name").textContent).to.equal("Enter a name for this node.");
  });

  it("shows the answers so far, and what is left to do", () => {
    const p = page();
    expect(p.$("livecard").hidden).to.equal(false);
    expect(p.$("live").textContent).to.include("No name yet").and.include("No host name yet");
    expect(p.$("todo").textContent).to.include("Enter a name for this node.").and.not.include("claim code");
    filled(p);
    p.type("otherNodes", "10.0.0.12\n10.0.0.13\n10.0.0.14");
    expect(p.$("live").textContent).to.include("York, in /var/lib/activeledger/node").and.include("4 nodes, 3 must agree").and.include("https://york.lan:5265/, listening on 10.0.0.11");
    expect(p.$("todo").textContent).to.equal("");
    expect(p.$("todo-h").textContent).to.include("Every answer is in");
  });

  it("keeps the old command after an edit, greyed and with Copy off", async () => {
    const p = page();
    filled(p);
    p.make();
    const command = p.$("cmd").textContent;
    expect(command).to.include("--config-sha256");
    expect([p.$("cmdcard").hidden, p.$("copy").disabled, p.$("stale").hidden, p.$("sumcard").hidden, p.$("livecard").hidden]).to.deep.equal([false, false, true, false, true]);
    p.$("copy").handlers.click();
    expect(p.copied).to.deep.equal([command]);
    await new Promise((r) => setTimeout(r, 1));
    expect([p.$("copy").textContent, p.$("copied").className]).to.deep.equal(["Copied", "sr"]);
    p.type("name", "Leeds");
    expect([p.$("cmdcard").hidden, p.$("copy").disabled, p.$("stale").hidden, p.$("sumcard").hidden, p.$("livecard").hidden]).to.deep.equal([false, true, false, true, false]);
    expect(p.$("cmd").textContent).to.equal(command);
    expect([p.$("cmd").inert, p.$("cmdcard").classList.contains("old")]).to.deep.equal([true, true]);
    p.type("name", "");
    p.make();
    expect([p.$("copy").disabled, p.$("formerr").textContent, p.doc.activeElement]).to.deep.equal([true, "One answer needs fixing.", p.$("f-name")]);
    p.type("name", "Leeds");
    expect(p.$("formerr").textContent).to.equal("");
    p.make();
    expect([p.$("copy").disabled, p.$("cmd").inert, p.$("cmdcard").classList.contains("old")]).to.deep.equal([false, false, false]);
    expect(p.$("cmd").textContent).to.not.equal(command);
  });

  it("holds the rare fields under More options, and opens it when one is needed or wrong", () => {
    const p = page();
    for (const f of ["listenHost", "port", "build", "expectHost"]) expect(p.$(`f-${f}`).closest("details"), f).to.not.equal(null);
    expect(p.$("more-reach").open).to.equal(false);
    filled(p);
    expect([p.$("more-reach").open, p.$("f-listenHost").placeholder]).to.deep.equal([false, "10.0.0.11"]);
    // Seen without opening it, with the port to open
    expect(p.$("hint-address").closest("details")).to.equal(null);
    expect(p.$("hint-address").textContent).to.include("will listen on 10.0.0.11, the node's address. It must be an address of this host");
    p.type("port", "8443");
    expect(p.$("hint-reach").textContent).to.include("Open port 8443 on this host");
    p.type("listenHost", "10.0.0.99");
    expect(p.$("hint-address").textContent).to.equal("The dashboard will listen on 10.0.0.99. It must be an address of this host.");
    p.type("listenHost", "");
    p.choose("reach", "local");
    expect([p.$("hint-address").textContent, p.$("hint-reach").textContent.includes("Open port")]).to.deep.equal(["", false]);
    p.choose("reach", "network");
    p.choose("nodeSetup", "existing");
    expect(p.$("more-reach").open).to.equal(true);
    expect(p.$("hint-address").textContent).to.equal("");
    p.choose("nodeSetup", "new");
    p.type("build", "1");
    expect(p.$("f-build").closest("details").open).to.equal(false);
    p.make();
    expect(p.$("f-build").closest("details").open).to.equal(true);
    expect(p.doc.activeElement).to.equal(p.$("f-build"));
  });

  it("asks where the dashboard is opened, hides the names for this machine, and warns of loopback with HTTPS", () => {
    const p = page();
    filled(p);
    p.type("listenHost", "127.0.0.1");
    expect(p.$("note-loopback").hidden).to.equal(false);
    p.choose("reach", "local");
    expect([p.$("names").hidden, p.$("f-listenHost").value, p.$("note-loopback").hidden]).to.deep.equal([true, "", true]);
    expect(p.$("live").textContent).to.include("http://localhost:5265/");
    expect(p.$("hint-listen").textContent).to.include("127.0.0.1 or ::1").and.not.include("private address");
    p.make();
    expect(p.$("cmdcard").hidden).to.equal(false);
    p.choose("reach", "network");
    expect(p.$("names").hidden).to.equal(false);
  });

  it("says that the dashboard shows the name only for a release whose installer passes it on, and sends the same config", () => {
    const now = page({ names: false }), next = page({ names: true });
    expect(now.$("hint-name").textContent).to.include("does not show it in the dashboard");
    expect(next.$("hint-name").textContent).to.include("before signing in too");
    const plan = (names: boolean) => { W.RELEASE.names = names; return W.plan(linux(), { now: NOW, claimHash: HASH }); };
    try {
      const a = plan(false), b = plan(true);
      expect(b.b64).to.equal(a.b64);
      expect(JSON.stringify(a.summary)).to.not.include("name node one");
      expect(JSON.stringify(b.summary)).to.include("name node one");
    } finally {
      delete W.RELEASE.names;
    }
  });
});
