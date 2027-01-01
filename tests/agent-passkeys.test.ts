import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import { EventEmitter } from "events";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { createHash, generateKeyPairSync, randomBytes } from "crypto";
import { AGENT_DEFAULTS, AgentConfig, HostAccess, loadAgentConfig, loginConfigRefusal, nodePath } from "../packages/agent/src/config";
import { AuditBudget, AuditLog, BUDGET_LIMITS } from "../packages/agent/src/audit";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer, nodeName } from "../packages/agent/src/server";
import { CLAIM_RESET, readClaimMarker, resetClaim, STORE_LOCK_STALE_MS, STORE_LOCK_SUFFIX, lockStore, AUTH_ATTEMPTS_ALL_PER_MINUTE, AUTH_ATTEMPTS_PER_MINUTE, AUTH_BEGINS_ALL_PER_MINUTE, AUTH_FAILURES_PER_HOUR, OwnerLogin, addressKey, PasskeyOwner, PasskeyStore, SESSION_IDLE_MS, clientAddress, confirmOwner, personOf } from "../packages/agent/src/login";
import { coseToPublicKey, decodeCbor, verifyAssertion, verifyRegistration } from "../packages/agent/src/webauthn";
import { nextOpening, parseActionWindows, windowOpen, windowRefusal } from "../packages/agent/src/windows";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { UPDATER_DEFAULTS, Updater, UpdaterServer, signCatalog, switchPointer } from "../packages/updater/src/updater";
import { UpdatesClient } from "../packages/agent/src/updates";
import { LiveHub } from "../packages/agent/src/live";
import { Alg, Overrides, SoftAuthenticator, b64u, cbor } from "./helpers/soft-authenticator";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-passkeys-"));

/** A host where the agent runs as its own user and cannot read the node's files */
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

const EXPECTED = { rpId: "node.example", origins: ["https://node.example"] };

describe("Node agent passkeys and approvals", () => {
  describe("CBOR", () => {
    it("reads what WebAuthn uses and refuses tags, floats, indefinite lengths, repeated keys and trailing bytes", () => {
      const v = decodeCbor(cbor(new Map<unknown, unknown>([[1, 2], [-1, Buffer.from("ab")], ["t", [true, null]]]))) as Map<unknown, unknown>;
      expect(v.get(1)).to.equal(2);
      expect((v.get(-1) as Buffer).toString()).to.equal("ab");
      expect(v.get("t")).to.deep.equal([true, null]);
      expect(() => decodeCbor(Buffer.from([0xc0, 0x01]))).to.throw("tag");
      expect(() => decodeCbor(Buffer.from([0xf9, 0x3c, 0x00]))).to.throw("float");
      expect(() => decodeCbor(Buffer.from([0x9f, 0xff]))).to.throw("indefinite");
      expect(() => decodeCbor(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]))).to.throw("repeated");
      expect(() => decodeCbor(Buffer.from([0x01, 0x02]))).to.throw("after");
      expect(() => decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff]))).to.throw("early");
    });
  });

  describe("registration and assertion", () => {
    for (const alg of ["es256", "eddsa", "rs256"] as Alg[]) {
      it(`accepts a ${alg} passkey with attestation none, and its assertions while the counter rises`, () => {
        const a = new SoftAuthenticator(alg);
        const reg = verifyRegistration(a.create({ challenge: "c1", user: { id: "u1" } }) as any, { ...EXPECTED, challenge: "c1" });
        expect(reg.credentialId).to.equal(b64u(a.id));
        const stored = { credentialId: reg.credentialId, publicPem: reg.publicPem, alg: reg.alg, signCount: reg.signCount, userHandle: "u1" };
        const r1 = verifyAssertion(a.get({ challenge: "c2" }) as any, { ...EXPECTED, challenge: "c2" }, stored);
        expect(r1.signCount).to.equal(1);
        // The same assertion again: the counter has not risen
        const again = a.get({ challenge: "c3" }, { count: 1 });
        expect(() => verifyAssertion(again as any, { ...EXPECTED, challenge: "c3" }, { ...stored, signCount: 1 })).to.throw("counter");
      });
    }

    it("takes an RSA key only with a 2048 to 4096-bit modulus and an odd exponent of at least 3", () => {
      const jwk = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" }) as any;
      const n = Buffer.from(jwk.n, "base64url");
      const cose = (mod: Buffer, e: Buffer) => new Map<unknown, unknown>([[1, 3], [3, -257], [-1, mod], [-2, e]]);
      expect(coseToPublicKey(cose(n, Buffer.from([1, 0, 1]))).alg).to.equal(-257);
      expect(coseToPublicKey(cose(n, Buffer.from([3]))).alg).to.equal(-257);
      for (const e of [[1], [2], [1, 0, 0], [0], []]) expect(() => coseToPublicKey(cose(n, Buffer.from(e))), String(e)).to.throw("exponent");
      // Leading zero bytes do not make a short modulus long enough
      expect(() => coseToPublicKey(cose(Buffer.concat([Buffer.alloc(200), n.subarray(0, 128)]), Buffer.from([1, 0, 1])))).to.throw("size");
      expect(() => coseToPublicKey(cose(Buffer.alloc(600, 0xff), Buffer.from([1, 0, 1])))).to.throw("size");
    });

    it("refuses a wrong origin, rp id, challenge or type, missing user verification or presence, cross-origin, and other attestation formats", () => {
      const a = new SoftAuthenticator();
      const ok = { ...EXPECTED, challenge: "c" };
      const cases: [Overrides, string][] = [
        [{ origin: "https://evil.example" }, "origin"],
        [{ rpId: "evil.example" }, "rp id"],
        [{ challenge: "other" }, "challenge"],
        [{ type: "webauthn.get" }, "type"],
        [{ uv: false }, "verification"],
        [{ up: false }, "presence"],
        [{ crossOrigin: true }, "cross-origin"],
        [{ fmt: "packed" }, "format"],
      ];
      for (const [o, msg] of cases) expect(() => verifyRegistration(a.create({ challenge: "c" }, o) as any, ok), msg).to.throw(msg);
      expect(() => verifyRegistration(a.create({ challenge: "c" }) as any, ok)).to.not.throw();
    });

    it("refuses an assertion with a bad signature, no user verification, a wrong origin, rp id or type, or a counter that went back", () => {
      const a = new SoftAuthenticator("eddsa");
      const reg = verifyRegistration(a.create({ challenge: "c", user: { id: "u" } }) as any, { ...EXPECTED, challenge: "c" });
      const stored = { credentialId: reg.credentialId, publicPem: reg.publicPem, alg: reg.alg, signCount: 5, userHandle: "u" };
      const exp = { ...EXPECTED, challenge: "g" };
      const cases: [Overrides, string][] = [
        [{ badSignature: true, count: 9 }, "signature"],
        [{ uv: false, count: 9 }, "verification"],
        [{ origin: "https://node.example:8443", count: 9 }, "origin"],
        [{ rpId: "example", count: 9 }, "rp id"],
        [{ type: "webauthn.create", count: 9 }, "type"],
        [{ count: 4 }, "counter"],
        [{ count: 0 }, "counter"],
      ];
      for (const [o, msg] of cases) expect(() => verifyAssertion(a.get({ challenge: "g" }, o) as any, exp, stored), msg).to.throw(msg);
      expect(verifyAssertion(a.get({ challenge: "g" }, { count: 6 }) as any, exp, stored).signCount).to.equal(6);
      // An authenticator that keeps no counter: zero on both sides is accepted
      expect(verifyAssertion(a.get({ challenge: "g" }, { count: 0 }) as any, exp, { ...stored, signCount: 0 }).signCount).to.equal(0);
      // Another user handle
      a.userHandle = "someone-else";
      expect(() => verifyAssertion(a.get({ challenge: "g" }, { count: 7 }) as any, exp, stored)).to.throw("user handle");
    });
  });

  describe("action windows", () => {
    const w = parseActionWindows({ timezone: "UTC", windows: [{ days: ["Tue", "Wed"], hours: "09:00-16:00" }, { days: ["Fri"], hours: "22:00-02:00" }] })!;
    it("opens only on its days and hours, across midnight too, and names the next opening", () => {
      expect(windowOpen(w, new Date("2026-12-22T10:00:00Z"))).to.equal(true); // Tue
      expect(windowOpen(w, new Date("2026-12-22T16:00:00Z"))).to.equal(false);
      expect(windowOpen(w, new Date("2026-12-21T10:00:00Z"))).to.equal(false); // Mon
      expect(windowOpen(w, new Date("2026-12-25T23:00:00Z"))).to.equal(true); // Fri night
      expect(windowOpen(w, new Date("2026-12-26T01:30:00Z"))).to.equal(true); // Sat early, from Fri
      expect(windowOpen(w, new Date("2026-12-26T02:00:00Z"))).to.equal(false);
      expect(nextOpening(w, new Date("2026-12-21T10:00:00Z"))!.toISOString()).to.equal("2026-12-22T09:00:00.000Z");
      const r = windowRefusal(w, "test-noop", new Date("2026-12-21T10:00:00Z"))!;
      expect(r.next).to.equal("2026-12-22T09:00:00.000Z");
      expect(r.reason).to.include("UTC");
      expect(windowRefusal(w, "read", new Date("2026-12-21T10:00:00Z"))).to.equal(undefined);
    });
    it("follows the timezone, and refuses a config it cannot read", () => {
      const ny = parseActionWindows({ timezone: "America/New_York", windows: [{ days: ["Mon"], hours: "09:00-10:00" }] })!;
      expect(windowOpen(ny, new Date("2026-12-21T14:30:00Z"))).to.equal(true);
      expect(windowOpen(ny, new Date("2026-12-21T09:30:00Z"))).to.equal(false);
      for (const bad of [{ timezone: "Nowhere/City", windows: [{ days: ["Mon"], hours: "09:00-10:00" }] }, { timezone: "UTC", windows: [{ days: ["Monday"], hours: "09:00-10:00" }] }, { timezone: "UTC", windows: [{ days: ["Mon"], hours: "9-10" }] }, { timezone: "UTC", windows: [] }]) {
        expect(() => parseActionWindows(bad)).to.throw();
      }
    });
  });

  describe("config and client address", () => {
    it("takes X-Forwarded-For only from a trusted proxy on loopback", () => {
      expect(clientAddress("127.0.0.1", "203.0.113.9", [])).to.equal("127.0.0.1");
      expect(clientAddress("127.0.0.1", "203.0.113.9", ["127.0.0.1"])).to.equal("203.0.113.9");
      expect(clientAddress("::ffff:127.0.0.1", "1.1.1.1, 203.0.113.9", ["127.0.0.1"])).to.equal("203.0.113.9");
      expect(clientAddress("127.0.0.1", "203.0.113.9, 127.0.0.1", ["127.0.0.1"])).to.equal("203.0.113.9");
      expect(clientAddress("127.0.0.1", "not-an-address", ["127.0.0.1"])).to.equal("unknown");
      expect(clientAddress("10.0.0.5", "203.0.113.9", ["127.0.0.1"])).to.equal("10.0.0.5");
    });
    it("refuses origins off https or off the rp id, proxies off loopback, and unreadable allowFrom entries", () => {
      const base = { ...AGENT_DEFAULTS, rpId: "node.example", origins: ["https://node.example"] };
      expect(loginConfigRefusal(base)).to.equal(undefined);
      expect(loginConfigRefusal({ ...base, origins: ["http://node.example"] })).to.include("https");
      expect(loginConfigRefusal({ ...base, origins: ["https://evil.example"] })).to.include("not on the rpId");
      expect(loginConfigRefusal({ ...base, origins: ["https://node.example/path"] })).to.include("scheme, host and port");
      expect(loginConfigRefusal({ ...base, rpId: "https://node.example" })).to.include("rpId");
      expect(loginConfigRefusal({ ...base, origins: [] })).to.include("origins");
      expect(loginConfigRefusal({ ...base, trustedProxies: ["10.0.0.1"] })).to.include("loopback");
      expect(loginConfigRefusal({ ...base, allowFrom: ["10.0.0.0/33"] })).to.include("allowFrom");
      expect(loginConfigRefusal({ ...base, allowFrom: ["10.0.0.0/8", "2001:db8::1"] })).to.equal(undefined);
      expect(loginConfigRefusal({ ...base, approvalThresholds: { "test-noop": 9 } })).to.include("1 to 5");
      expect(loginConfigRefusal({ ...base, claimHash: "abc" })).to.include("claimHash");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, origins: ["http://localhost:5265"], rpId: "localhost" })).to.equal(undefined);
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ rpId: "node.example", origins: ["http://node.example"] }));
      expect(() => loadAgentConfig(path.join(dir, "c.json"))).to.throw("https");
      fs.writeFileSync(path.join(dir, "c.json"), JSON.stringify({ actionWindows: { timezone: "UTC", windows: [{ days: ["Mon"], hours: "25:00-26:00" }] } }));
      expect(() => loadAgentConfig(path.join(dir, "c.json"))).to.throw("HH:MM");
    });
  });

  describe("sign-in rate limits", () => {
    const loginAt = (now: () => number, knownSource?: (address: string) => boolean) => {
      const d = tmp();
      const config: AgentConfig = { ...AGENT_DEFAULTS, nodeDir: d, rpId: "node.example", origins: ["https://node.example"] };
      return new OwnerLogin(config, new AuditLog(path.join(d, "agent", "audit.jsonl")), { ownersChanged: () => {}, now, knownSource });
    };

    it("does not let one address over its own limit use up the budget of every address", () => {
      const login = loginAt(() => 60_000 * 1000 + 5);
      const flood = Array.from({ length: AUTH_ATTEMPTS_ALL_PER_MINUTE + 30 }, () => login.loginFinish({ credential: { id: "x" } }, "192.0.2.1").status);
      expect(flood.slice(0, AUTH_ATTEMPTS_PER_MINUTE).every((s) => s === 401)).to.equal(true);
      expect(flood.slice(AUTH_ATTEMPTS_PER_MINUTE).every((s) => s === 429)).to.equal(true);
      for (let i = 2; i < 40; i++) expect(login.loginFinish({ credential: { id: "x" } }, `192.0.2.${i}`).status, `192.0.2.${i}`).to.equal(401);
    });

    it("does not let begins, or other addresses' finishes, lock out an owner signing in from loopback or a fresh address", () => {
      const login = loginAt(() => 60_000 * 4000 + 5);
      const addresses = Array.from({ length: 12 }, (_, i) => `192.0.2.${i + 1}`);
      for (const a of addresses) for (let i = 0; i < 10; i++) expect(login.loginBegin(a).status).to.equal(200);
      // Begins never count towards the shared budget: a fresh owner still gets through to verification
      expect(login.loginBegin("198.51.100.200").status).to.equal(200);
      expect(login.loginFinish({ credential: { id: "x" } }, "198.51.100.200").status).to.equal(401);
      // 120 failed finishes from others use up the shared budget for new addresses, not loopback's own
      for (const a of addresses) for (let i = 0; i < 10; i++) login.loginFinish({ credential: { id: "x" } }, a);
      expect(login.loginFinish({ credential: { id: "x" } }, "198.51.100.201").status).to.equal(429);
      expect(login.loginBegin("127.0.0.1").status).to.equal(200);
      expect(login.loginFinish({ credential: { id: "x" } }, "127.0.0.1").status).to.equal(401);
    });

    it("lets a known owner and, the next minute, a new address sign in through a flood of a million begins", () => {
      let now = 60_000 * 5000 + 5;
      // Known: an exact address with a live passkey session, as the agent tells it
      const login = loginAt(() => now, (a) => a === "198.51.100.50");
      let ok = 0;
      for (let i = 0; i < 1_000_000; i++) if (login.loginBegin(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`).status === 200) ok++;
      expect(ok).to.equal(AUTH_BEGINS_ALL_PER_MINUTE);
      const unknownHeld = [...(login as any).challenges.values()].filter((c: any) => c.unknown).length;
      expect(unknownHeld).to.equal(AUTH_BEGINS_ALL_PER_MINUTE);
      // The known owner, and loopback, begin and finish within their own budget
      expect(login.loginBegin("198.51.100.50").status).to.equal(200);
      expect(login.loginFinish({ credential: { id: "x" } }, "198.51.100.50").status).to.equal(401);
      expect(login.loginBegin("127.0.0.1").status).to.equal(200);
      // A new address waits for the next minute, then gets through
      expect(login.loginBegin("203.0.113.77").status).to.equal(429);
      now += 60_000;
      expect(login.loginBegin("203.0.113.77").status).to.equal(200);
      expect(login.loginFinish({ credential: { id: "x" } }, "203.0.113.77").status).to.equal(401);
    });

    it("keeps known addresses' share of the challenge store", () => {
      const login = loginAt(() => 60_000 * 5100 + 5);
      for (let i = 0; i < 600; i++) login.issue("login", {}, undefined, true);
      expect([...(login as any).challenges.values()].filter((c: any) => c.unknown)).to.have.length(512);
      expect(login.issue("login", {}, undefined, true)).to.equal(undefined);
      expect(login.issue("login", {}, undefined, false)).to.not.equal(undefined);
    });

    it("does not lock new addresses out when the failure table fills; evicts its oldest and counts it", () => {
      let now = 60_000 * 5200 + 5;
      const login = loginAt(() => now);
      // Failures from many new addresses enter the table; the shared finish budget bounds how many a minute
      const first = Array.from({ length: AUTH_ATTEMPTS_ALL_PER_MINUTE + 10 }, (_, i) => login.loginFinish({ credential: { id: "x" } }, `10.1.${i >> 8}.${i & 255}`).status);
      expect(first.filter((c) => c === 401)).to.have.length(AUTH_ATTEMPTS_ALL_PER_MINUTE);
      expect((login as any).failures.perAddress.size).to.equal(AUTH_ATTEMPTS_ALL_PER_MINUTE);
      // An address that failed 20 times is refused for the hour; a new one is not
      for (let i = 0; i < AUTH_FAILURES_PER_HOUR; i++) (login as any).failed("login.failed", "192.0.2.66", "passkey not registered on this node");
      now += 60_000;
      expect(login.loginBegin("192.0.2.66").status).to.equal(429);
      expect(login.loginBegin("203.0.113.200").status).to.equal(200);
      // A full table evicts its oldest entry, and the eviction is counted for the audit summary
      const table: Map<string, number> = (login as any).failures.perAddress;
      for (let i = table.size; i < 4096; i++) table.set(`fill-${i}`, 1);
      const oldest = table.keys().next().value;
      expect(login.loginFinish({ credential: { id: "x" } }, "203.0.113.201").status).to.equal(401);
      expect(table.size).to.equal(4096);
      expect(table.has(oldest!)).to.equal(false);
      expect(table.get("203.0.113.201")).to.equal(1);
      expect(login.budget.evictedFailures).to.equal(1);
      login.budget.flush(true);
      const summary = AuditLog.verify((login as any).audit.file).entries.filter((e: any) => e.action === "refused.summary").pop() as any;
      expect(summary.summary.failuresEvicted).to.equal(1);
      expect(login.loginBegin("203.0.113.202").status).to.equal(200);
    });

    it("never evicts a locked-out address from the failure table, whatever floods it", function () {
      this.timeout(60_000);
      let now = 60_000 * 5300 + 5;
      const login = loginAt(() => now);
      const fail = (a: string) => (login as any).failed("login.failed", a, "passkey not registered on this node");
      // The hour's table starts at the first sign-in step
      expect(login.loginBegin("198.51.100.1").status).to.equal(200);
      // The oldest entry is an address at its failure limit
      for (let i = 0; i < AUTH_FAILURES_PER_HOUR; i++) fail("192.0.2.66");
      // 100k distinct addresses turn the rest of the table over
      for (let i = 0; i < 100_000; i++) fail(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
      const table: Map<string, number> = (login as any).failures.perAddress;
      expect(table.size).to.equal(4096);
      expect(table.get("192.0.2.66")).to.equal(AUTH_FAILURES_PER_HOUR);
      expect(login.budget.evictedFailures).to.equal(100_000 - 4095);
      expect(login.loginBegin("192.0.2.66").status).to.equal(429);
      // A new real address still begins and finishes within the shared budgets
      expect(login.loginBegin("203.0.113.9").status).to.equal(200);
      expect(login.loginFinish({ credential: { id: "x" } }, "203.0.113.9").status).to.equal(401);
      // A table full of lockouts takes no new address and evicts none, and new addresses are not refused for it
      for (const k of [...table.keys()]) table.set(k, AUTH_FAILURES_PER_HOUR);
      const evicted = login.budget.evictedFailures;
      fail("203.0.113.10");
      expect(table.has("203.0.113.10")).to.equal(false);
      expect(login.budget.evictedFailures).to.equal(evicted);
      now += 60_000;
      expect(login.loginBegin("203.0.113.10").status).to.equal(200);
    });

    it("still caps many addresses together", () => {
      const login = loginAt(() => 60_000 * 2000 + 5);
      const codes: number[] = [];
      for (let i = 0; i < AUTH_BEGINS_ALL_PER_MINUTE + 5; i++) codes.push(login.loginBegin(`10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`).status);
      expect(codes.slice(0, AUTH_BEGINS_ALL_PER_MINUTE).every((s) => s === 200)).to.equal(true);
      expect(codes.slice(AUTH_BEGINS_ALL_PER_MINUTE)).to.deep.equal([429, 429, 429, 429, 429]);
      // Failed finishes from new addresses share AUTH_ATTEMPTS_ALL_PER_MINUTE
      const finishes = Array.from({ length: AUTH_ATTEMPTS_ALL_PER_MINUTE + 5 }, (_, i) => login.loginFinish({ credential: { id: "x" } }, `10.9.${i >> 8}.${(i & 255) + 1}`).status);
      expect(finishes.filter((c) => c === 401)).to.have.length(AUTH_ATTEMPTS_ALL_PER_MINUTE);
    });
  });

  describe("audit budget for unauthenticated entries", () => {
    const at = (t: string) => {
      const d = tmp();
      const clock = { now: Date.parse(t) };
      const log = new AuditLog(path.join(d, "audit.jsonl"));
      const read = () => AuditLog.verify(path.join(d, "audit.jsonl")).entries;
      return { clock, log, read, budget: new AuditBudget(log, () => clock.now) };
    };

    it("bounds detailed entries by day with one cap for each pool, writing a ceiling entry once an hour", () => {
      const d = tmp();
      const file = path.join(d, "audit.jsonl");
      const clock = { now: Date.parse("2026-12-22T00:00:00Z") };
      const budget = new AuditBudget(new AuditLog(file), () => clock.now, { ...BUDGET_LIMITS, dailyBytes: 8 * 1024, perKeyAddressPerHour: 100 });
      const take = (reason: string, who: { key?: string; address?: string }) => ((clock.now += 1000), budget.take(reason, who));
      // One reason from new addresses: the pool's 8 entries a day, less the quarter kept for first entries
      const flood = Array.from({ length: 50 }, (_, i) => take("flood", { address: `192.0.2.${i}` }));
      expect(flood.filter(Boolean)).to.have.length(6);
      // The first of another reason uses the reserve; another from it does not
      expect(take("other", { address: "192.0.2.200" })).to.equal(true);
      expect(take("other", { address: "192.0.2.201" })).to.equal(false);
      // Entries naming a key have a pool of their own the flood did not touch
      const key = "k".repeat(64);
      const keyed = Array.from({ length: 12 }, (_, i) => take("bad signature", { key, address: `198.51.100.${i}` }));
      // Six, and the key's first in the next minute from the reserve
      expect(keyed.filter(Boolean)).to.have.length(7);
      budget.flush(true);
      const entries = AuditLog.verify(file).entries as any[];
      // One ceiling entry in the hour, whichever pool reached it
      const ceilings = entries.filter((e) => e.action === "audit.ceiling");
      expect(ceilings).to.have.length(1);
      expect(ceilings[0].summary.top[0].reason).to.equal("flood");
      expect(entries.filter((e) => e.action === "refused.summary").every((e) => Object.keys(e.summary.notLogged).length <= BUDGET_LIMITS.top + 1)).to.equal(true);
      // A new day starts again
      clock.now = Date.parse("2026-12-23T00:00:30Z");
      expect(take("flood", { address: "192.0.2.1" })).to.equal(true);
    });

    it("keeps a flood built for first entries (new addresses and reasons every hour, 48 hours) under each pool's daily cap", function () {
      this.timeout(60_000);
      const d = tmp();
      const file = path.join(d, "audit.jsonl");
      const clock = { now: Date.parse("2026-12-22T00:00:00Z") };
      const limits = { ...BUDGET_LIMITS, dailyBytes: 256 * 1024 };
      const budget = new AuditBudget(new AuditLog(file, { maxBytes: 64 * 1024 * 1024 }), () => clock.now, limits);
      const perDay = new Map<string, number>();
      for (let hour = 0; hour < 48; hour++) {
        for (let i = 0; i < 2000; i++) {
          clock.now = Date.parse("2026-12-22T00:00:00Z") + hour * 3600_000 + i * 1500;
          const key = i % 2 ? "k".repeat(64) : undefined;
          const at = `${Math.floor(clock.now / 86_400_000)} ${key ? "keyed" : "unkeyed"}`;
          if (budget.take(`reason ${hour} ${i % 50}`, { key, address: `10.${hour}.${i >> 8}.${i & 255}` })) perDay.set(at, (perDay.get(at) ?? 0) + 1);
        }
      }
      for (const n of perDay.values()) expect(n * limits.entryBytes).to.be.at.most(limits.dailyBytes);
      expect(Math.max(...perDay.values()) * limits.entryBytes).to.equal(limits.dailyBytes);
      budget.flush(true);
      const entries = AuditLog.verify(file).entries as any[];
      expect(entries.filter((e) => e.action === "audit.ceiling").length).to.be.at.least(2);
      // Within the cap, every minute's summary accounts for what was not written
      expect(entries.filter((e) => e.action === "refused.summary").reduce((n, e) => n + e.summary.overCeiling, 0)).to.be.greaterThan(0);
    });

    it("writes a key's first failure in each minute ahead of its allowance", () => {
      const d = tmp();
      const clock = { now: Date.parse("2026-12-22T10:00:00Z") };
      const budget = new AuditBudget(new AuditLog(path.join(d, "audit.jsonl")), () => clock.now);
      const key = "k".repeat(64);
      // One address past its allowance for the key in the hour
      for (let i = 0; i < 10; i++) budget.take("bad signature", { key, address: "203.0.113.1" });
      expect(budget.take("bad signature", { key, address: "203.0.113.1" })).to.equal(false);
      // And the first of the next minute, whoever it is from
      clock.now += 60_000;
      expect(budget.take("bad signature", { key, address: "203.0.113.1" })).to.equal(true);
      expect(budget.take("bad signature", { key, address: "203.0.113.1" })).to.equal(false);
    });

    it("keeps keyed address counts apart from the anonymous ones, so a full anonymous map does not silence a key", () => {
      const d = tmp();
      const clock = { now: Date.parse("2026-12-22T10:00:00Z") };
      const budget = new AuditBudget(new AuditLog(path.join(d, "audit.jsonl")), () => clock.now, { ...BUDGET_LIMITS, maxMarkers: 10, addressesPerKey: 4 });
      for (let i = 0; i < 50; i++) budget.take(`anon ${i % 3}`, { address: `203.0.113.${i}` });
      expect(budget.size.markers).to.equal(10);
      const key = "k".repeat(64);
      // Different addresses naming the key: the first of the reason, then each new address's first, up to addressesPerKey
      const keyed = Array.from({ length: 8 }, (_, i) => budget.take("bad signature", { key, address: `198.51.100.${i}` }));
      expect(keyed.filter(Boolean)).to.have.length(4);
      // Another key has its own room
      expect(budget.take("bad signature", { key: "j".repeat(64), address: "198.51.100.200" })).to.equal(true);
    });

    it("logs failure reasons from a fixed list, so a client's text cannot create reason keys", () => {
      const d = tmp();
      const login = new OwnerLogin({ ...AGENT_DEFAULTS, nodeDir: d, rpId: "node.example", origins: ["https://node.example"] }, new AuditLog(path.join(d, "a.jsonl")), { ownersChanged: () => {} }) as any;
      expect(login.boundedReason("signature does not verify")).to.equal("signature does not verify");
      expect(login.boundedReason("passkey not registered on this node")).to.equal("passkey not registered on this node");
      expect(login.boundedReason("<script>\u0000")).to.equal("passkey not accepted");
      // A WebAuthn reason not on the list, and anything else, is one reason
      expect(login.boundedReason("CBOR map key repeated")).to.equal("passkey not accepted");
      const out = new Set(Array.from({ length: 500 }, (_, i) => login.boundedReason(`reason ${i}`)));
      expect([...out]).to.deep.equal(["passkey not accepted"]);
    });

    it("knows an address only through the agent's live sessions; an address signed in from before is not known, and counts as new after 90 days", () => {
      let now = Date.parse("2026-12-22T10:00:00Z");
      const d = tmp();
      const login = new OwnerLogin({ ...AGENT_DEFAULTS, nodeDir: d, rpId: "node.example", origins: ["https://node.example"] }, new AuditLog(path.join(d, "a.jsonl")), { ownersChanged: () => {}, now: () => now });
      const hash = createHash("sha256").update("198.51.100.5").digest("hex");
      login.store.update((s) => void s.seenAddresses.push({ hash, at: new Date(now).toISOString() }));
      expect(login.seenBefore("198.51.100.5")).to.equal(true);
      expect((login as any).knownSource("198.51.100.5")).to.equal(false);
      expect((login as any).knownSource("127.0.0.1")).to.equal(true);
      now += 91 * 24 * 3600_000;
      expect(login.seenBefore("198.51.100.5")).to.equal(false);
    });

    it("gives each reason its own first entry and hourly allowance, with a backstop for all together each minute", () => {
      const { budget, clock } = at("2026-12-22T10:00:00Z");
      const flood = Array.from({ length: 500 }, (_, i) => budget.take("flood", { address: `a${i}` })).filter(Boolean).length;
      // Its first, then the minute's backstop for every reason together
      expect(flood).to.equal(1 + BUDGET_LIMITS.unkeyedPerMinute);
      expect(budget.take("other", { address: "a1" })).to.equal(true);
      expect(budget.take("other", { address: "b1" })).to.equal(false);
      // The next minute, the other reason has room again; the flooded one only up to its own hour's allowance
      clock.now += 60_000;
      expect(budget.take("other", { address: "b2" })).to.equal(true);
      expect(budget.take("other", { address: "b2" })).to.equal(false);
      const more = Array.from({ length: 500 }, (_, i) => budget.take("flood", { address: `c${i}` })).filter(Boolean).length;
      // Every attempt from a new address counts towards its reason's hour, so the flooded one has used its allowance
      expect(more).to.equal(0);
    });

    it("keeps a quarter of each pool for first entries: a flood that fills the rest in the first hour leaves the day's firsts written", function () {
      this.timeout(60_000);
      const d = tmp();
      const file = path.join(d, "audit.jsonl");
      const clock = { now: Date.parse("2026-12-22T00:00:00Z") };
      // A small pool, and allowances wide enough for the flood to fill its ordinary three quarters within the hour
      const limits = { ...BUDGET_LIMITS, dailyBytes: 400 * 1024, perReasonPerHour: 100_000, unkeyedPerMinute: 100_000, unkeyedPerHour: 100_000, perKeyPerHour: 100_000, perKeyAddressPerHour: 100_000 };
      const budget = new AuditBudget(new AuditLog(file, { maxBytes: 64 * 1024 * 1024 }), () => clock.now, limits);
      const attacker = "a".repeat(64);
      for (let i = 0; i < 5000; i++) {
        clock.now += 100;
        budget.take("flood", { address: `10.0.${i >> 8}.${i & 255}` });
        budget.take("bad signature", { key: attacker, address: `10.1.${i >> 8}.${i & 255}` });
      }
      expect(budget.take("flood", { address: "192.0.2.1" })).to.equal(false);
      // For the rest of the day: a real owner's first failure in a minute, and the first entry of a new reason, are written
      const owner = "o".repeat(64);
      for (let hour = 1; hour < 24; hour++) {
        clock.now = Date.parse("2026-12-22T00:00:00Z") + hour * 3600_000 + 5000;
        // The attacker keeps flooding, by key and without one
        for (let i = 0; i < 200; i++) {
          budget.take("bad signature", { key: attacker, address: `10.2.${hour}.${i}` });
          budget.take("flood", { address: `10.3.${hour}.${i}` });
        }
        expect(budget.take("bad signature", { key: owner, address: "198.51.100.7" }), `owner hour ${hour}`).to.equal(true);
        expect(budget.take(`new reason ${hour}`, { address: "203.0.113.5" }), `reason hour ${hour}`).to.equal(true);
        // Ordinary entries stay out of the reserve
        expect(budget.take("flood", { address: `192.0.2.${hour + 1}` })).to.equal(false);
      }
    });

    it("does not let one source use up a key's allowance for other sources", () => {
      const { budget } = at("2026-12-22T10:00:00Z");
      const one = Array.from({ length: 200 }, () => budget.take("bad signature", { key: "K", address: "evil" })).filter(Boolean).length;
      expect(one).to.equal(BUDGET_LIMITS.perKeyAddressPerHour);
      expect(budget.take("bad signature", { key: "K", address: "owner-phone" })).to.equal(true);
      // A new reason for the key is written whatever the source did
      expect(budget.take("counter went back", { key: "K", address: "evil" })).to.equal(true);
      // Nor can traffic naming no key, or another key, touch it
      for (let i = 0; i < 1000; i++) budget.take("bad signature", { key: "J", address: `x${i}` });
      expect(budget.take("bad signature", { key: "K", address: "owner-laptop" })).to.equal(true);
    });

    it("names the most recent sources in the summary, so an attacker filling it first does not hide a real one", () => {
      const { budget, clock, read } = at("2026-12-22T10:00:00Z");
      for (let i = 0; i < 1000; i++) budget.take("bad", { address: `attacker-${i}` });
      for (let i = 0; i < 3; i++) budget.take("bad", { key: "K", address: "real-owner" });
      budget.take("bad", { key: "K", address: "real-owner" });
      clock.now += 60_000;
      budget.flush();
      const s = read().filter((e) => e.action === "refused.summary")[0].summary as any;
      expect(s.recentAddresses[0]).to.equal("real-owner");
      expect(s.recentAddresses).to.have.length(BUDGET_LIMITS.top);
      expect(s.recentKeys).to.deep.equal(["K"]);
      // 1 + unkeyedPerMinute of the attacker's written, and the real owner's fourth from one address in the hour not
      expect(s.notLogged).to.deep.equal({ bad: 1000 - (1 + BUDGET_LIMITS.unkeyedPerMinute) + 1 });
      // Nothing more was dropped: no summary for the next minute
      clock.now += 60_000;
      budget.flush();
      expect(read().filter((e) => e.action === "refused.summary")).to.have.length(1);
    });

    it("stays bounded under a flood of a million addresses without resetting a limit or passing the daily cap", function () {
      this.timeout(60000);
      const { budget, clock, read } = at("2026-12-22T10:00:00Z");
      let written = 0;
      for (let i = 0; i < 1_000_000; i++) {
        if (i % 1000 === 0) clock.now += 100;
        if (budget.take(`flood-${i % 50}`, { address: `2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::/64` })) written++;
      }
      const size = budget.size;
      expect(size.aggregates).to.be.at.most(BUDGET_LIMITS.maxAggregates);
      expect(size.markers).to.be.at.most(BUDGET_LIMITS.maxMarkers);
      expect(size.counters).to.be.at.most(BUDGET_LIMITS.maxCounters);
      // No reason got past its own 60 in the hour, and the day's cap holds
      expect(written).to.be.at.most(50 * BUDGET_LIMITS.perReasonPerHour);
      expect(written * BUDGET_LIMITS.entryBytes).to.be.at.most(BUDGET_LIMITS.dailyBytes);
      expect(budget.take("flood-0", { address: "fresh" })).to.equal(false);
      // A real owner's key still has its own allowance
      expect(budget.take("bad signature", { key: "K", address: "owner-phone" })).to.equal(true);
      clock.now += 60_000;
      budget.flush();
      const last = read().filter((e) => e.action === "refused.summary").at(-1)!.summary as any;
      expect(last.overCeiling).to.be.a("number");
    });

    it("writes failures against a real owner however much else floods the log, and accounts for every one", () => {
      let now = Date.parse("2026-12-22T10:00:00Z");
      const d = tmp();
      const config: AgentConfig = { ...AGENT_DEFAULTS, nodeDir: d, rpId: "node.example", origins: ["https://node.example"] };
      const log = new AuditLog(path.join(d, "agent", "audit.jsonl"));
      const login = new OwnerLogin(config, log, { ownersChanged: () => {}, now: () => now });
      let failed = 0;
      for (let i = 0; i < 2000; i++) {
        now += 50;
        if (login.loginFinish({ credential: { id: "x" } }, `10.${(i >> 8) & 255}.${i & 255}.1`).status === 401) failed++;
      }
      const owner = { label: "o", keyHash: "K".repeat(10) } as PasskeyOwner;
      (login as any).failed("login.failed", "198.51.100.7", "bad signature", owner);
      now += 60_000;
      login.budget.flush();
      const entries = AuditLog.verify(path.join(d, "agent", "audit.jsonl")).entries;
      const anon = entries.filter((e) => e.action === "login.failed" && e.owner.keyHash === null);
      expect(anon.length).to.be.greaterThan(0);
      expect(anon.length).to.be.at.most(1 + BUDGET_LIMITS.perReasonPerHour);
      expect(entries.some((e) => e.action === "login.failed" && e.owner.keyHash === owner.keyHash)).to.equal(true);
      const notLogged = entries.filter((e) => e.action === "refused.summary").reduce((n, e) => n + Number(e.result), 0);
      expect(anon.length + notLogged).to.equal(failed);
    });
  });

  describe("people for thresholds", () => {
    const o = (keyHash: string, invitedBy: string | null, confirmedAt: string | null = null) => ({ keyHash, invitedBy, confirmedAt }) as PasskeyOwner;
    it("follows unconfirmed invites back to a claimed or confirmed owner, or to an inviter no longer listed", () => {
      const owners = [o("a", null), o("b", "a"), o("c", "b"), o("d", "a", "2026-12-22T00:00:00Z"), o("e", "d"), o("f", "gone"), o("x", "y"), o("y", "x")];
      expect(["a", "b", "c"].map((k) => personOf(owners, k))).to.deep.equal(["a", "a", "a"]);
      expect(personOf(owners, "d")).to.equal("d");
      expect(personOf(owners, "e")).to.equal("d");
      expect(personOf(owners, "f")).to.equal("gone");
      // A loop cannot hang it
      expect(["x", "y"]).to.include(personOf(owners, "x"));
    });
  });

  describe("HTTP", () => {
    let dir: string;
    let agent: AgentServer;
    let port: number;
    let config: AgentConfig;
    let offset = 0;
    let calls = 0;
    const SECRET = randomBytes(24).toString("base64url");
    const owner1 = new SoftAuthenticator("es256");
    const owner2 = new SoftAuthenticator("eddsa");
    let cookie1 = "";
    let cookie2 = "";

    const freePort = (): Promise<number> =>
      new Promise((resolve) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as any).port;
          s.close(() => resolve(p));
        });
      });

    const call = (
      urlPath: string,
      opts: { method?: string; body?: any; cookie?: string; origin?: string | null; from?: string; contentType?: string; host?: string; activity?: boolean } = {}
    ): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
        const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
        // Each call from its own address unless one is named, so the per-address limits are met only where a test means to
        const headers: Record<string, string> = { host: opts.host ?? `localhost:${port}`, "x-forwarded-for": opts.from ?? `198.51.100.${(++calls % 250) + 1}` };
        if (opts.origin !== null) headers.origin = opts.origin ?? `http://localhost:${port}`;
        if (opts.cookie) headers.cookie = opts.cookie;
        if (opts.activity) headers["x-owner-activity"] = "1";
        if (text !== undefined) {
          headers["content-type"] = opts.contentType ?? "application/json";
          headers["content-length"] = String(Buffer.byteLength(text));
        }
        const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const t = Buffer.concat(chunks).toString("utf8");
            let body: any = t;
            try {
              body = JSON.parse(t);
            } catch {
              // not JSON
            }
            resolve({ status: res.statusCode!, body, headers: res.headers });
          });
        });
        req.on("error", reject);
        req.end(text);
      });

    const cookieOf = (r: { headers: http.IncomingHttpHeaders }) => String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0];
    const audit = () => AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries;

    /** Begins and finishes a step-up approval with `auth` in `cookie`'s session */
    const approve = async (cookie: string, auth: SoftAuthenticator, body: any) => {
      const begin = await call("/o/approve/begin", { body, cookie });
      if (begin.status !== 200) return begin;
      return call("/o/approve/finish", { body: { credential: auth.get(begin.body.publicKey) }, cookie });
    };

    before(async () => {
      dir = tmp();
      port = await freePort();
      writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
      owner1.origin = owner2.origin = `http://localhost:${port}`;
      owner1.rpId = owner2.rpId = "localhost";
      config = {
        ...AGENT_DEFAULTS,
        enabled: true,
        name: "York",
        port,
        nodeDir: dir,
        node: "http://127.0.0.1:1",
        rpId: "localhost",
        origins: [`http://localhost:${port}`],
        trustedProxies: ["127.0.0.1"],
        claimHash: createHash("sha256").update(SECRET).digest("hex"),
        enableTestNoop: true,
        approvalCancelSeconds: 30,
      };
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => Date.now() + offset });
      await agent.listen();
    });

    after(async () => {
      await agent.close();
    });

    it("claims the node once with the install secret and the first passkey, then closes the claim", async () => {
      expect((await call("/o/auth/state")).body).to.include({ passkeys: true, claimOpen: true, signedIn: false, nodeName: "York" });
      // Without a name the host's name is not given to someone who has not signed in
      config.name = "";
      expect((await call("/o/auth/state")).body.nodeName).to.equal("");
      expect((await call("/o/auth/state", { cookie: `__Host-al-session=${"A".repeat(43)}` })).body.nodeName).to.equal("");
      config.name = "York";
      expect((await call("/o/hello")).body).to.have.all.keys("agentId", "time", "version");
      const wrong = await call("/o/auth/claim/begin", { body: { secret: "x".repeat(32) } });
      expect(wrong.status).to.equal(403);
      expect(audit().at(-1)).to.include({ action: "claim.failed" });
      const begin = await call("/o/auth/claim/begin", { body: { secret: SECRET, label: "tablet" } });
      expect(begin.status).to.equal(200);
      expect(begin.body.publicKey).to.deep.include({ attestation: "none" });
      expect(begin.body.publicKey.authenticatorSelection.userVerification).to.equal("required");
      const finish = await call("/o/auth/claim/finish", { body: { secret: SECRET, credential: owner1.create(begin.body.publicKey) } });
      expect(finish.status, JSON.stringify(finish.body)).to.equal(200);
      const set = String(finish.headers["set-cookie"]?.[0]);
      expect(set).to.match(/^__Host-al-session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800$/);
      cookie1 = cookieOf(finish);
      const state = (await call("/o/auth/state", { cookie: cookie1 })).body;
      expect(state).to.include({ claimOpen: false, signedIn: true });
      expect(state.session.label).to.equal("tablet");
      expect(state.nodeName).to.equal("York");
      config.name = "";
      for (const p of ["/o/auth/state", "/o/whoami"]) expect((await call(p, { cookie: cookie1 })).body.nodeName, p).to.equal(nodeName({ name: "" }));
      expect((await call("/o/auth/state")).body.nodeName).to.equal("");
      config.name = "York";
      expect((await call("/o/auth/claim/begin", { body: { secret: SECRET } })).status).to.equal(403);
      const store = path.join(dir, "agent", "passkeys.json");
      expect(fs.statSync(store).mode & 0o777).to.equal(0o600);
      expect(fs.readFileSync(store, "utf8")).to.not.include(SECRET);
      const actions = audit().map((e) => e.action);
      expect(actions).to.include.members(["owner.add", "claim.used", "login.ok"]);
      expect(audit().find((e) => e.action === "owner.add" && e.subject?.label === "tablet")!.detail).to.equal("enrolled (claim)");
      // A passkey written into the file by anything but an enrolment here stands out in its owner.add
      const other = new SoftAuthenticator("es256");
      const reg = verifyRegistration(other.create({ challenge: "c", user: { id: "u9" } }) as any, { ...EXPECTED, challenge: "c" });
      const at = new Date().toISOString();
      const inserted: PasskeyOwner = { label: "inserted", keyHash: ActiveCrypto.keyHash(reg.publicPem), userId: "u9", roles: ["read", "approve"], created: at, invitedBy: null, confirmedAt: null, credentials: [{ id: reg.credentialId, publicPem: reg.publicPem, alg: reg.alg, signCount: 0, label: "x", created: at, lastUsed: null, backupEligible: false, backedUp: false }] };
      new PasskeyStore(store).update((d) => void d.owners.push(inserted));
      (agent as any).ownersRead = 0;
      (agent as any).currentOwners();
      expect(audit().filter((e) => e.action === "owner.add" && e.subject?.label === "inserted").map((e) => e.detail)).to.deep.equal(["found in file, no enrolment"]);
      new PasskeyStore(store).update((d) => void (d.owners = d.owners.filter((o) => o.label !== "inserted")));
      (agent as any).ownersRead = 0;
      (agent as any).currentOwners();
      expect(audit().at(-1)).to.deep.include({ action: "owner.remove", subject: { label: "inserted", keyHash: inserted.keyHash } });
      // The session value is never written down
      expect(fs.readFileSync(path.join(dir, "agent", "audit.jsonl"), "utf8")).to.not.include(cookie1.split("=")[1]);
    });

    it("answers reads with a valid session, and 401 for a session it does not hold", async () => {
      const who = await call("/o/whoami", { cookie: cookie1 });
      expect(who.status).to.equal(200);
      expect(who.body).to.include({ label: "tablet", via: "session" });
      // The claim gives every role
      expect(who.body.roles).to.deep.equal(["read", "entry", "update", "config", "approve", "owners"]);
      const bad = await call("/o/whoami", { cookie: `__Host-al-session=${"A".repeat(43)}` });
      expect(bad.status).to.equal(401);
      expect(String(bad.headers["set-cookie"])).to.include("Max-Age=0");
      expect((await call("/o/whoami")).status).to.equal(401);
    });

    it("signs in with a passkey once per challenge; a replayed or regressed assertion is refused and audited", async () => {
      const begin = await call("/o/auth/login/begin", { body: {} });
      expect(begin.body.publicKey.userVerification).to.equal("required");
      const assertion = owner1.get(begin.body.publicKey);
      const ok = await call("/o/auth/login/finish", { body: { credential: assertion } });
      expect(ok.status).to.equal(200);
      expect(cookieOf(ok)).to.match(/^__Host-al-session=/);
      // The same assertion again: its challenge is used
      expect((await call("/o/auth/login/finish", { body: { credential: assertion } })).status).to.equal(401);
      // A counter that does not rise
      const b2 = await call("/o/auth/login/begin", { body: {} });
      const stale = owner1.get(b2.body.publicKey, { count: owner1.count });
      expect((await call("/o/auth/login/finish", { body: { credential: stale } })).status).to.equal(401);
      const failed = audit().filter((e) => e.action === "login.failed");
      expect(failed.at(-1)!.detail).to.include("counter");
      expect(failed.at(-1)!.owner.keyHash).to.be.a("string");
      // While another writer holds passkeys.json the agent answers 503 at once, without waiting for the lock
      const lock = path.join(dir, "agent", "passkeys.json") + STORE_LOCK_SUFFIX;
      fs.writeFileSync(lock, `${process.pid} ${Date.now()}`);
      try {
        const b = await call("/o/auth/login/begin", { body: {} });
        const started = Date.now();
        const busy = await call("/o/auth/login/finish", { body: { credential: owner1.get(b.body.publicKey) } });
        expect(Date.now() - started).to.be.below(1000);
        expect(busy.status).to.equal(503);
        expect(busy.body.error).to.equal("busy, try again");
        expect(busy.headers["retry-after"]).to.equal("1");
      } finally {
        fs.rmSync(lock, { force: true });
      }
    });

    it("refuses a sign-in from another origin or without user verification, and marks a new address", async () => {
      for (const o of [{ origin: "https://evil.example" }, { uv: false }, { type: "webauthn.create" }] as Overrides[]) {
        const begin = await call("/o/auth/login/begin", { body: {}, from: "203.0.113.50" });
        const r = await call("/o/auth/login/finish", { body: { credential: owner1.get(begin.body.publicKey, o) }, from: "203.0.113.50" });
        expect(r.status, JSON.stringify(o)).to.equal(401);
      }
      const last = audit().filter((e) => e.action === "login.failed").at(-1)!;
      expect(last.client).to.deep.equal({ address: "203.0.113.50", newAddress: true });
    });

    it("refuses an expired challenge", async () => {
      const begin = await call("/o/auth/login/begin", { body: {} });
      offset += 61_000;
      const r = await call("/o/auth/login/finish", { body: { credential: owner1.get(begin.body.publicKey) } });
      offset -= 61_000;
      expect(r.status).to.equal(401);
    });

    it("limits sign-in attempts per client address", async () => {
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) codes.push((await call("/o/auth/login/begin", { body: {}, from: "192.0.2.77" })).status);
      expect(codes.slice(0, 10).every((c) => c === 200)).to.equal(true);
      expect(codes.slice(10)).to.deep.equal([429, 429]);
      // Another address is not held up
      expect((await call("/o/auth/login/begin", { body: {}, from: "192.0.2.78" })).status).to.equal(200);
    });

    it("needs POST with JSON from this page's origin", async () => {
      expect((await call("/o/auth/login/begin", { body: {}, origin: null })).status).to.equal(403);
      expect((await call("/o/auth/login/begin", { body: {}, origin: "https://evil.example" })).status).to.equal(403);
      expect((await call("/o/auth/login/begin", { body: {}, contentType: "text/plain" })).status).to.equal(415);
      expect((await call("/o/auth/login/begin", { method: "GET" })).status).to.equal(405);
    });

    it("approves test-noop with step-up once: a second apply is refused", async () => {
      const r = await approve(cookie1, owner1, { action: "test-noop", target: "node", params: { version: "1.2.3", sha256: "ab".repeat(32), before: "a", after: "b" } });
      expect(r.status, JSON.stringify(r.body)).to.equal(200);
      const a = r.body.approval;
      expect(a).to.include({ action: "test-noop", target: "node", version: "1.2.3", state: "approved" });
      expect(a.nonce).to.be.a("string");
      const grant = audit().find((e) => e.action === "approval.grant" && (e.approval as any)?.id === a.id)!;
      expect((grant.approval as any).assertion.signature).to.be.a("string");
      expect((await call("/o/approve/apply", { body: { id: a.id }, cookie: cookie1 })).status).to.equal(200);
      const second = await call("/o/approve/apply", { body: { id: a.id }, cookie: cookie1 });
      expect(second.status).to.equal(409);
      expect(second.body.error).to.include("already used");
      expect(audit().map((e) => e.action)).to.include("test-noop");
    });

    it("refuses a step-up challenge finished in another session, or one used twice", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      const other = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      const begin = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie1 });
      const credential = owner1.get(begin.body.publicKey);
      const cross = await call("/o/approve/finish", { body: { credential }, cookie: other });
      expect(cross.status).to.equal(403);
      // Taken by that attempt: not usable in its own session now
      expect((await call("/o/approve/finish", { body: { credential }, cookie: cookie1 })).status).to.equal(400);
    });

    it("lets an approval expire", async () => {
      const r = await approve(cookie1, owner1, { action: "test-noop", target: "node" });
      offset += 6 * 60_000;
      const a = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: cookie1 });
      offset -= 6 * 60_000;
      expect(a.status).to.equal(409);
      expect(a.body.error).to.include("expired");
      expect(audit().some((e) => e.action === "approval.expire" && (e.approval as any)?.id === r.body.approval.id)).to.equal(true);
    });

    it("refuses outside the action window with the next opening, at begin and at apply", async () => {
      const r = await approve(cookie1, owner1, { action: "test-noop", target: "node" });
      expect(r.status).to.equal(200);
      // A window that is never open now: the day before today, UTC
      const yesterday = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"][new Date().getUTCDay()];
      config.actionWindows = parseActionWindows({ timezone: "UTC", windows: [{ days: [yesterday], hours: "00:00-00:01" }] });
      try {
        const begin = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie1 });
        expect(begin.status).to.equal(409);
        expect(begin.body.error).to.include("action window");
        expect(Date.parse(begin.body.next)).to.be.greaterThan(Date.now());
        const apply = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: cookie1 });
        expect(apply.status).to.equal(409);
        expect(apply.body.next).to.be.a("string");
        // Reads are never limited
        expect((await call("/o/whoami", { cookie: cookie1 })).status).to.equal(200);
        expect((await call("/o/windows", { cookie: cookie1 })).body).to.include({ configured: true, openNow: false });
      } finally {
        config.actionWindows = undefined;
      }
    });

    it("adds a second owner by an approved invite and a one-time code", async () => {
      const r = await approve(cookie1, owner1, { action: "owner.invite", target: "phone", params: { roles: ["approve", "owners"] } });
      expect(r.status, JSON.stringify(r.body)).to.equal(200);
      const applied = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: cookie1 });
      expect(applied.status).to.equal(200);
      const code = applied.body.inviteCode;
      expect(code).to.be.a("string");
      expect(fs.readFileSync(path.join(dir, "agent", "audit.jsonl"), "utf8")).to.not.include(code);
      expect((await call("/o/auth/invite/begin", { body: { code: "y".repeat(24) } })).status).to.equal(403);
      const begin = await call("/o/auth/invite/begin", { body: { code } });
      expect(begin.status).to.equal(200);
      const finish = await call("/o/auth/invite/finish", { body: { code, credential: owner2.create(begin.body.publicKey) } });
      expect(finish.status, JSON.stringify(finish.body)).to.equal(200);
      expect(finish.body).to.include({ label: "phone" });
      expect(finish.body.roles).to.deep.equal(["read", "approve", "owners"]);
      cookie2 = cookieOf(finish);
      // The code works once
      expect((await call("/o/auth/invite/begin", { body: { code } })).status).to.equal(403);
    });

    it("does not count an owner one owner invited as another person until the host confirms it", async () => {
      const store = path.join(dir, "agent", "passkeys.json");
      const phone = () => JSON.parse(fs.readFileSync(store, "utf8")).owners.find((o: any) => o.label === "phone");
      const tablet = JSON.parse(fs.readFileSync(store, "utf8")).owners.find((o: any) => o.label === "tablet");
      expect(phone()).to.include({ invitedBy: tablet.keyHash, confirmedAt: null });
      expect(tablet).to.include({ invitedBy: null });
      const yesterday = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"][new Date().getUTCDay()];
      config.approvalThresholds = { "test-noop": 2 };
      try {
        // The owner and the approver it invited for itself are one person: two-owner actions and break-glass stay out of reach
        const two = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie1 });
        expect(two.status).to.equal(409);
        expect(two.body.error).to.include("this node has 1").and.include("owner-confirm");
        expect((await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie2 })).status).to.equal(409);
        config.actionWindows = parseActionWindows({ timezone: "UTC", windows: [{ days: [yesterday], hours: "00:00-00:01" }] });
        expect((await call("/o/approve/begin", { body: { action: "test-noop", target: "node", breakGlass: true }, cookie: cookie1 })).status).to.equal(409);
        config.actionWindows = undefined;
        // With one person, an approver invite needs that one person only, and the new owner counts as them too
        const invite = await approve(cookie2, owner2, { action: "owner.invite", target: "laptop", params: { roles: ["approve"] } });
        expect(invite.body.approval).to.include({ state: "approved", needed: 1 });
        // The host confirms the phone as another person
        expect(() => confirmOwner(new PasskeyStore(store), "tablet", undefined, new Date())).to.throw("claimed");
        expect(() => confirmOwner(new PasskeyStore(store), "nobody", undefined, new Date())).to.throw("no passkey owner");
        const confirmed = confirmOwner(new PasskeyStore(store), "phone", undefined, new Date());
        expect(confirmed.confirmedAt).to.be.a("string");
        expect(() => confirmOwner(new PasskeyStore(store), "phone", undefined, new Date())).to.throw("already confirmed");
        (agent as any).ownersRead = 0;
        (agent as any).currentOwners();
        expect(audit().filter((e) => e.action === "owner.confirm").map((e) => e.subject?.label)).to.deep.equal(["phone"]);
        // Two people now: an approver invite needs both, as test-noop does
        const pair = await approve(cookie1, owner1, { action: "owner.invite", target: "laptop", params: { roles: ["approve"] } });
        expect(pair.body.approval).to.include({ state: "pending", needed: 2 });
        const readOnly = await approve(cookie1, owner1, { action: "owner.invite", target: "viewer", params: { roles: ["read"] } });
        expect(readOnly.body.approval).to.include({ state: "approved", needed: 1 });
        const both = await approve(cookie2, owner2, { id: pair.body.approval.id });
        expect(both.body.approval.state).to.equal("approved");
        offset += 31_000;
        const applied = await call("/o/approve/apply", { body: { id: pair.body.approval.id }, cookie: cookie1 });
        offset -= 31_000;
        const owner3 = new SoftAuthenticator("es256");
        owner3.origin = owner1.origin;
        owner3.rpId = "localhost";
        const code = applied.body.inviteCode;
        const begin = await call("/o/auth/invite/begin", { body: { code } });
        const cookie3 = cookieOf(await call("/o/auth/invite/finish", { body: { code, credential: owner3.create(begin.body.publicKey) } }));
        // The laptop was begun by the tablet: it may sign, but counts as the tablet until confirmed
        const noop = await approve(cookie1, owner1, { action: "test-noop", target: "node" });
        const laptop = await approve(cookie3, owner3, { id: noop.body.approval.id });
        expect(laptop.status).to.equal(200);
        expect(laptop.body).to.include({ people: 1 });
        expect(laptop.body.approval.state).to.equal("pending");
        const phoneToo = await approve(cookie2, owner2, { id: noop.body.approval.id });
        expect(phoneToo.body).to.include({ people: 2 });
        expect(phoneToo.body.approval.state).to.equal("approved");
      } finally {
        config.approvalThresholds = {};
        config.actionWindows = undefined;
      }
    });

    it("needs two different owners when the threshold says so, with a cancel window any owner can use", async () => {
      config.approvalThresholds = { "test-noop": 2 };
      try {
        const first = await approve(cookie1, owner1, { action: "test-noop", target: "node" });
        expect(first.body.approval).to.include({ state: "pending", needed: 2 });
        const id = first.body.approval.id;
        expect((await call("/o/approve/apply", { body: { id }, cookie: cookie1 })).status).to.equal(409);
        expect((await call("/o/approve/begin", { body: { id }, cookie: cookie1 })).status).to.equal(409);
        // A grant from an owner no longer listed (removed in the cancel window) is dropped at apply, and the approval waits again
        const record = (agent as any).approvals.records.get(id);
        record.owners.push({ keyHash: "f".repeat(64), label: "removed", at: new Date().toISOString() });
        Object.assign(record, { state: "approved", applyAfter: new Date(0).toISOString() });
        const gone = await call("/o/approve/apply", { body: { id }, cookie: cookie1 });
        expect(gone.status).to.equal(409);
        expect(gone.body.error).to.include("was removed");
        expect(record).to.include({ state: "pending", applyAfter: null });
        expect(record.owners.map((o: any) => o.label)).to.not.include("removed");
        const pending = await call("/o/approve/pending", { cookie: cookie2 });
        expect(pending.body.approvals.map((a: any) => a.id)).to.include(id);
        const second = await approve(cookie2, owner2, { id });
        expect(second.status, JSON.stringify(second.body)).to.equal(200);
        expect(second.body.approval.state).to.equal("approved");
        expect(Date.parse(second.body.approval.applyAfter)).to.be.greaterThan(Date.now());
        const early = await call("/o/approve/apply", { body: { id }, cookie: cookie1 });
        expect(early.status).to.equal(409);
        expect(early.body.error).to.include("cancel window");
        expect((await call("/o/approve/cancel", { body: { id }, cookie: cookie2 })).status).to.equal(200);
        expect((await call("/o/approve/apply", { body: { id }, cookie: cookie1 })).body.error).to.include("cancelled");
        // Past the cancel window, another one applies
        const again = await approve(cookie1, owner1, { action: "test-noop", target: "node" });
        await approve(cookie2, owner2, { id: again.body.approval.id });
        offset += 31_000;
        const applied = await call("/o/approve/apply", { body: { id: again.body.approval.id }, cookie: cookie1 });
        offset -= 31_000;
        expect(applied.status).to.equal(200);
        // Break-glass outside a window needs two owners whatever the threshold
        config.approvalThresholds = {};
        const yesterday = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"][new Date().getUTCDay()];
        config.actionWindows = parseActionWindows({ timezone: "UTC", windows: [{ days: [yesterday], hours: "00:00-00:01" }] });
        const glass = await approve(cookie1, owner1, { action: "test-noop", target: "node", breakGlass: true });
        expect(glass.body.approval).to.include({ state: "pending", needed: 2, breakGlass: true });
        const glass2 = await approve(cookie2, owner2, { id: glass.body.approval.id });
        expect(glass2.body.approval.state).to.equal("approved");
        expect(audit().some((e) => e.action === "window.break-glass" && e.result === "two owners")).to.equal(true);
      } finally {
        config.approvalThresholds = {};
        config.actionWindows = undefined;
      }
    });

    it("ends a session after 15 minutes idle", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      const c = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      offset += SESSION_IDLE_MS + 1000;
      const r = await call("/o/whoami", { cookie: c });
      offset -= SESSION_IDLE_MS + 1000;
      expect(r.status).to.equal(401);
      expect(audit().some((e) => e.action === "session.end" && e.detail === "15 minutes idle")).to.equal(true);
      // Re-sign in owner 1 and 2: their sessions went idle too
      const l1 = await call("/o/auth/login/begin", { body: {} });
      cookie1 = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(l1.body.publicKey) } }));
      const l2 = await call("/o/auth/login/begin", { body: {} });
      cookie2 = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner2.get(l2.body.publicKey) } }));
    });

    it("keeps a session open only for requests the page marks as the owner's own use, or a POST", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      const c = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      const start = offset;
      try {
        // Refreshes alone: valid, and they do not move the idle end
        offset += 10 * 60_000;
        expect((await call("/o/whoami", { cookie: c })).status).to.equal(200);
        const state = await call("/o/auth/state", { cookie: c });
        // Still 15 minutes from sign-in, so about 5 from now
        expect(Date.parse(state.body.session.idleEndsAt) - (Date.now() + offset)).to.be.within(4 * 60_000, 5 * 60_000 + 1000);
        // A marked request moves it
        expect((await call("/o/whoami", { cookie: c, activity: true })).status).to.equal(200);
        offset += 10 * 60_000;
        expect((await call("/o/status", { cookie: c })).status).to.equal(200);
        // A POST counts as use
        expect((await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: c })).status).to.equal(200);
        offset += 10 * 60_000;
        expect((await call("/o/whoami", { cookie: c })).status).to.equal(200);
        // Then 15 minutes of refreshes only: the session ends
        offset += 6 * 60_000;
        expect((await call("/o/whoami", { cookie: c })).status).to.equal(401);
        expect(audit().filter((e) => e.action === "session.end").at(-1)!.detail).to.equal("15 minutes idle");
      } finally {
        offset = start;
      }
      const l1 = await call("/o/auth/login/begin", { body: {} });
      cookie1 = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(l1.body.publicKey) } }));
    });

    it("ends a session 8 hours after login, however it is used", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      const c = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      const start = offset;
      let status = 200;
      while (status === 200 && offset - start < 9 * 3600_000) {
        offset += 14 * 60_000;
        status = (await call("/o/whoami", { cookie: c, activity: true })).status;
      }
      const ran = offset - start;
      offset = start;
      expect(status).to.equal(401);
      expect(ran).to.be.within(8 * 3600_000, 8 * 3600_000 + 14 * 60_000);
      expect(audit().some((e) => e.action === "session.end" && e.detail === "8 hours since login")).to.equal(true);
      const l1 = await call("/o/auth/login/begin", { body: {} });
      cookie1 = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(l1.body.publicKey) } }));
      const l2 = await call("/o/auth/login/begin", { body: {} });
      cookie2 = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner2.get(l2.body.publicKey) } }));
    });

    it("passes an update approval to the updater, which verifies every owner's assertion itself and refuses it a second time", async function () {
      this.timeout(20000);
      const ud = path.join(dir, "updater");
      const root = path.join(ud, "install");
      const release = path.join(root, "releases", "engine", "5.14.0-000000000000");
      fs.mkdirSync(release, { recursive: true });
      fs.writeFileSync(path.join(release, ".activeupdate.json"), JSON.stringify({ version: "5.14.0", integrity: null }));
      switchPointer(root, "engine", release);
      const integrity = `sha512-${"A".repeat(86)}==`;
      const signer = generateKeyPairSync("ed25519");
      const catalog = signCatalog(
        {
          schemaVersion: 0,
          sequence: 1,
          issuedAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
          revoked: [],
          entries: [{ component: "engine", kind: "npm-package", version: "5.15.0", target: "linux-x64-node24", integrity, shrinkwrap: "ab".repeat(32), notes: "fixes" }],
          signatures: [],
        },
        "r1",
        signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
      );
      fs.writeFileSync(path.join(ud, "catalog.json"), JSON.stringify(catalog));
      const uconfig = {
        ...UPDATER_DEFAULTS,
        enabled: true,
        socket: path.join(ud, "update.sock"),
        socketGroup: "",
        stateDir: path.join(ud, "state"),
        installRoot: root,
        nodeId: "unknown",
        target: "linux-x64-node24",
        registry: "https://127.0.0.1:1",
        catalog: { file: path.join(ud, "catalog.json"), url: "", signers: [{ id: "r1", publicPem: signer.publicKey.export({ type: "spki", format: "pem" }).toString() }], threshold: 1, minVersions: {} },
        approvals: { ...UPDATER_DEFAULTS.approvals, passkeys: path.join(dir, "agent-share", "passkeys.json"), rpId: "localhost", origins: config.origins, thresholds: {}, approvers: agent.login.owners().flatMap((o) => o.credentials.map((c) => ({ label: o.label, keyHash: o.keyHash, credentialId: c.id, publicKeyHash: ActiveCrypto.keyHash(c.publicPem) }))) },
        node: { ...UPDATER_DEFAULTS.node, stop: ["/bin/true"], start: ["/bin/true"], status: "http://127.0.0.1:1/a/status" },
        preflight: { minFreeBytes: 1 },
      };
      // Made as root at install (owner the agent's user, 0755); here the test user owns it
      if (!fs.existsSync(path.join(dir, "agent-share"))) fs.mkdirSync(path.join(dir, "agent-share"), { mode: 0o755 });
      const updater = new Updater(uconfig);
      const server = new UpdaterServer(uconfig, updater);
      await server.listen();
      config.updater = uconfig.socket;
      try {
        const offered = await call("/o/updates", { cookie: cookie1 });
        expect(offered.body.catalog).to.include({ ok: true, sequence: 1 });
        expect(offered.body.components[0].available).to.include({ version: "5.15.0" });
        const proposal = await call("/o/updates/propose", { body: { component: "engine" }, cookie: cookie1 });
        // A release link must carry the hash of the entry the signed catalog offers
        const hex = Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
        const wrongLink = await call("/o/updates/link", { body: { url: `https://releases.example/al?component=engine#sha256=${"0".repeat(64)}` }, cookie: cookie1 });
        expect(wrongLink.status).to.equal(409);
        expect(wrongLink.body.code).to.equal("URL_CHECKSUM");
        const goodLink = await call("/o/updates/link", { body: { url: `https://releases.example/al?component=engine#sha256=${hex}` }, cookie: cookie1 });
        expect(goodLink.body).to.include({ version: "5.15.0", linkSha256: hex });
        expect(proposal.body).to.include({ version: "5.15.0", integrity, from: "5.14.0" });
        const r = await approve(cookie1, owner1, { action: "update", target: proposal.body.target, params: { component: "engine", version: "5.15.0", integrity } });
        expect(r.body.approval.state).to.equal("approved");
        expect(r.body.approval.grants[0]).to.include.keys("salt", "challenge", "assertion");
        // The agent's own apply route does not run it
        expect((await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: cookie1 })).status).to.equal(409);
        const started = await call("/o/updates/start", { body: { id: r.body.approval.id }, cookie: cookie1 });
        expect(started.status).to.equal(202);
        await updater.settled();
        expect((await call("/o/updates/start", { body: { id: r.body.approval.id }, cookie: cookie1 })).status).to.equal(409);
        // Straight to the updater, the same record is a replay
        const copy = JSON.parse(JSON.stringify(agent.approvals.get(r.body.approval.id)));
        let replay = "";
        await updater.start(copy).catch((e: any) => (replay = e.code));
        expect(replay).to.equal("REPLAY");
        // A copy with one bound field changed has no owner whose assertion verifies
        const changed = { ...copy, state: "approved", nonce: "other-nonce", version: "5.15.0", params: { ...copy.params, integrity } };
        let forged = "";
        await updater.start(changed).catch((e: any) => (forged = e.code));
        expect(forged).to.equal("THRESHOLD");
        // Cancelled by an owner: the agent tells the updater, which refuses the record even when it claims approved
        const second = await approve(cookie1, owner1, { action: "update", target: proposal.body.target, params: { component: "engine", version: "5.15.0", integrity } });
        const cancelled = await call("/o/approve/cancel", { body: { id: second.body.approval.id }, cookie: cookie1 });
        expect(cancelled.body).to.include({ updaterNotified: true });
        expect((await call("/o/updates/start", { body: { id: second.body.approval.id }, cookie: cookie1 })).status).to.equal(409);
        const revived = { ...JSON.parse(JSON.stringify(agent.approvals.get(second.body.approval.id))), state: "approved" };
        let revoked = "";
        await updater.start(revived).catch((e: any) => (revoked = e.code));
        expect(revoked).to.equal("REVOKED");
        // The updater started on it before the owner's cancel reached the agent: the cancel says so, and the record stays cancelled
        const third = await approve(cookie1, owner1, { action: "update", target: proposal.body.target, params: { component: "engine", version: "5.15.0", integrity } });
        const raced = agent.approvals.get(third.body.approval.id)!;
        // The agent showed the completed approval to the updater, which recorded when it first saw it
        const seenFile = JSON.parse(fs.readFileSync(path.join((updater as any).config.stateDir, "first-seen.json"), "utf8"));
        expect(seenFile.entries[raced.nonce].v).to.be.a("number");
        await updater.start(JSON.parse(JSON.stringify(raced))).catch(() => undefined);
        // The updater's /revoke bucket is full at first: the agent tries again until the cancel gets through
        const over = (server as any).overRate.bind(server);
        let refusedOnce = 0;
        (server as any).overRate = (route: string) => (route === "/revoke" && refusedOnce++ < 2 ? true : over(route));
        const retry = UpdatesClient.RETRY_MS;
        UpdatesClient.RETRY_MS = 20;
        const late = await call("/o/approve/cancel", { body: { id: third.body.approval.id }, cookie: cookie1 });
        UpdatesClient.RETRY_MS = retry;
        expect(refusedOnce).to.be.at.least(3);
        expect(late.body.updater).to.include({ used: true });
        agent.approvals.markUsed({ label: "t", keyHash: "k", roles: ["approve"] } as any, raced);
        expect(agent.approvals.get(third.body.approval.id)!.state).to.equal("cancelled");
        await updater.settled();
        const view = await call("/o/updates", { cookie: cookie1 });
        expect(view.body.run).to.include({ approvalId: third.body.approval.id });
        expect(view.body.logChain).to.include({ ok: true, mirrorBroken: false });
        expect(audit().some((e) => e.action === "update.step" && String(e.detail).startsWith("update.approved"))).to.equal(true);
        expect(audit().some((e) => e.action === "update" && String(e.detail).includes("updater run"))).to.equal(true);
        const copyFile = JSON.parse(fs.readFileSync(path.join(dir, "agent-share", "passkeys.json"), "utf8"));
        expect(copyFile.owners[0].credentials[0].signCount).to.equal(0);
      } finally {
        config.updater = "";
        await server.close();
      }
    });

    it("keeps login and approval challenges apart: each kind has its own prefix, and an approval assertion does not sign in", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      expect(Buffer.from(login.body.publicKey.challenge, "base64url").subarray(0, 12).toString()).to.equal("al-login-v1\n");
      const begin = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie1 });
      expect(Buffer.from(begin.body.publicKey.challenge, "base64url").subarray(0, 14).toString()).to.equal("al-approve-v1\n");
      const asApproval = owner1.get(begin.body.publicKey);
      expect((await call("/o/auth/login/finish", { body: { credential: asApproval } })).status).to.be.oneOf([400, 401]);
      // A login assertion is not an approval
      const asLogin = owner1.get(login.body.publicKey);
      expect((await call("/o/approve/finish", { body: { credential: asLogin }, cookie: cookie1 })).status).to.be.oneOf([400, 401, 403]);
    });

    it("refuses every approval and update route to an owner without the approve role, through one gate, and writes the refusal", async () => {
      const store = path.join(dir, "agent", "passkeys.json");
      const before = fs.readFileSync(store, "utf8");
      const data = JSON.parse(before);
      const o2 = data.owners.find((o: any) => o.credentials.some((c: any) => c.id === owner2.id.toString("base64url")));
      o2.roles = ["read"];
      fs.writeFileSync(store, JSON.stringify(data));
      try {
        const routes = ["/o/approve/begin", "/o/approve/finish", "/o/approve/cancel", "/o/approve/apply", "/o/updates/propose", "/o/updates/start", "/o/updates/cancel"];
        for (const route of routes) {
          const r = await call(route, { body: { id: "ap_x", action: "test-noop", target: "node", component: "engine", runId: "r" }, cookie: cookie2 });
          expect(r.status, route).to.equal(403);
          expect(r.body.error).to.match(route.startsWith("/o/updates/") ? /does not have the update role/ : /does not have the approve role/);
        }
        expect(audit().filter((e) => e.result === 403 && String(e.detail ?? e.request?.path ?? "").length >= 0 && e.owner.keyHash === o2.keyHash).length).to.be.at.least(1);
        // Reading stays open to every owner
        expect((await call("/o/approve/pending", { cookie: cookie2 })).status).to.equal(200);
      } finally {
        fs.writeFileSync(store, before);
      }
      expect((await call("/o/approve/pending", { cookie: cookie1 })).status).to.equal(200);
    });

    it("ends an owner's sessions when the owner is removed from the store", async function () {
      this.timeout(10000);
      expect((await call("/o/whoami", { cookie: cookie2 })).status).to.equal(200);
      const store = path.join(dir, "agent", "passkeys.json");
      const data = JSON.parse(fs.readFileSync(store, "utf8"));
      data.owners = data.owners.filter((o: any) => o.label !== "phone");
      fs.writeFileSync(store + ".new", JSON.stringify(data));
      fs.renameSync(store + ".new", store);
      await new Promise((r) => setTimeout(r, 2500));
      expect(audit().some((e) => e.action === "session.end" && e.detail === "owner or passkey removed")).to.equal(true);
      expect(audit().some((e) => e.action === "owner.remove" && e.subject?.label === "phone")).to.equal(true);
      expect((await call("/o/whoami", { cookie: cookie2 })).status).to.equal(401);
      expect((await call("/o/whoami", { cookie: cookie1 })).status).to.equal(200);
    });

    it("logs out", async () => {
      const login = await call("/o/auth/login/begin", { body: {} });
      const c = cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      const out = await call("/o/auth/logout", { body: {}, cookie: c });
      expect(out.status).to.equal(200);
      expect(String(out.headers["set-cookie"])).to.include("Max-Age=0");
      expect((await call("/o/whoami", { cookie: c })).status).to.equal(401);
    });

    it("ends a Live viewer when its session ends: sign out, idle, or 8 hours", async () => {
      const signIn = async () => {
        const login = await call("/o/auth/login/begin", { body: {} });
        return cookieOf(await call("/o/auth/login/finish", { body: { credential: owner1.get(login.body.publicKey) } }));
      };
      /** Opens /o/live in `cookie`'s session; `ended` settles when the agent ends the stream */
      const watch = (cookie: string) =>
        new Promise<{ status: number; ended: Promise<void> }>((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port, path: "/o/live", headers: { host: `localhost:${port}`, origin: `http://localhost:${port}`, cookie } }, (res) => {
            res.resume();
            resolve({ status: res.statusCode!, ended: new Promise((r) => res.on("close", () => r())) });
          });
          req.on("error", reject);
          req.end();
        });
      const within = (p: Promise<void>, ms: number) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

      const a = await signIn();
      const viewer = await watch(a);
      expect(viewer.status).to.equal(200);
      expect(await within(viewer.ended, 200)).to.equal(false);
      expect((await call("/o/auth/logout", { body: {}, cookie: a })).status).to.equal(200);
      expect(await within(viewer.ended, 2000)).to.equal(true);

      // Idle: the sweep ends the session, and the viewer with it, though the stream itself is busy
      const b = await signIn();
      const idle = await watch(b);
      offset += SESSION_IDLE_MS + 1000;
      try {
        agent.login.sweep();
        expect(await within(idle.ended, 2000)).to.equal(true);
      } finally {
        offset -= SESSION_IDLE_MS + 1000;
      }

      // A viewer opened in a session never outlives the session's 8 hours, whatever the hub's own hour
      const hub = new LiveHub(() => ({ close: () => {} }), () => false);
      const ends: number[] = [];
      hub.join({ send: () => true, end: () => ends.push(1) }, "k", { id: "s1", until: Date.now() - 1 });
      hub.join({ send: () => true, end: () => ends.push(2) }, "k");
      expect(hub.endWhere((_k, until) => until <= Date.now())).to.equal(1);
      expect(hub.endWhere((_k, _u, session) => session === "s1")).to.equal(0);
      hub.shutdown();
      // The idle step ended the other sessions too
      cookie1 = await signIn();
    });

    it("refuses every approval while the audit chain is broken", async () => {
      const file = path.join(dir, "agent", "audit.jsonl");
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines[1] = lines[1].replace('"result":', '"result":"edited","was":');
      fs.writeFileSync(file, lines.join("\n"));
      const begin = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: cookie1 });
      expect(begin.status).to.equal(423);
    });
  });

  describe("allowFrom", () => {
    it("closes connections from addresses not listed, before anything is answered", async () => {
      const dir = tmp();
      writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      const agent = new AgentServer(
        { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1", trustedProxies: ["127.0.0.1"], allowFrom: ["203.0.113.0/24"] },
        path.join(__dirname, "../packages/agent/src"),
        SEPARATE_USER
      );
      const server = await agent.listen();
      const p = (server.address() as any).port;
      const get = (from: string) =>
        new Promise<number | string>((resolve) => {
          const req = http.request({ host: "127.0.0.1", port: p, path: "/", headers: { host: `127.0.0.1:${p}`, "x-forwarded-for": from } }, (res) => {
            res.resume();
            resolve(res.statusCode!);
          });
          req.on("error", (e: any) => resolve(e.code));
          req.end();
        });
      try {
        expect(await get("203.0.113.4")).to.equal(200);
        expect(await get("198.51.100.4")).to.equal("ECONNRESET");
      } finally {
        await agent.close();
      }
    });
  });

  describe("connection limits", () => {
    const start = async (extra: Partial<AgentConfig>) => {
      const dir = tmp();
      writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1", ...extra }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      const server = await agent.listen();
      return { agent, port: (server.address() as any).port as number };
    };
    /** Opens `n` idle connections; for each, whether the agent closed it within 300 ms */
    const open = async (port: number, n: number) => {
      const sockets: net.Socket[] = [];
      const closed: boolean[] = [];
      for (let i = 0; i < n; i++) {
        const s = net.connect(port, "127.0.0.1");
        s.on("error", () => {});
        closed.push(false);
        s.on("close", () => (closed[i] = true));
        await new Promise((r) => (s.once("connect", r), s.once("close", r)));
        sockets.push(s);
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 300));
      return { closed, done: () => sockets.forEach((s) => s.destroy()) };
    };

    it("refuses connection limits it cannot use", () => {
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, maxConnections: 0 })).to.include("maxConnections");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, maxConnectionsPerAddress: 2000 })).to.include("maxConnectionsPerAddress");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, maxConnections: 10, maxConnectionsPerAddress: 10, localConnections: 2 })).to.equal(undefined);
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, localConnections: 1024 })).to.include("localConnections");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, localConnections: -1 })).to.include("localConnections");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, ipv6PrefixBits: 16 })).to.include("ipv6PrefixBits");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, ipv6AggregateBits: 80 })).to.include("ipv6AggregateBits");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, maxConnectionsPerAggregate: 2 })).to.include("maxConnectionsPerAggregate");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, maxRequestsPerSocket: 0 })).to.include("maxRequestsPerSocket");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, connectionLifetimeSeconds: 1 })).to.include("connectionLifetimeSeconds");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, sessionConnectionLifetimeSeconds: 30 })).to.include("sessionConnectionLifetimeSeconds");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, requestsPerSecond: 0 })).to.include("requestsPerSecond");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, requestBurst: 5 })).to.include("requestBurst");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, signatureChecksPerSecond: 0 })).to.include("signatureChecksPerSecond");
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, signatureChecksPerKeyPerSecond: 501 })).to.include("signatureChecksPerKeyPerSecond");
    });

    let fakePort = 1000;
    /** A socket from `address` as limitConnection sees it */
    const fake = (address: string) => {
      const e = new EventEmitter() as any;
      e.remoteAddress = address;
      e.remotePort = ++fakePort;
      e.ended = false;
      e.end = () => (e.ended = true);
      e.destroyed = false;
      e.destroy = () => (e.destroyed = true);
      return e;
    };
    const agentWith = (extra: Partial<AgentConfig>) => new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: tmp(), ...extra }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);

    it("counts IPv4 by address, IPv4-mapped IPv6 as IPv4, and IPv6 by its prefix", () => {
      expect(addressKey("203.0.113.9", 64)).to.equal("203.0.113.9");
      expect(addressKey("::ffff:203.0.113.9", 64)).to.equal("203.0.113.9");
      expect(addressKey("::FFFF:203.0.113.9", 64)).to.equal("203.0.113.9");
      expect(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd", 64)).to.equal("2001:db8:1:2:0:0:0:0/64");
      expect(addressKey("2001:db8:1:2::1", 64)).to.equal(addressKey("2001:db8:1:2:ffff::9", 64));
      expect(addressKey("2001:db8:1:3::1", 64)).to.not.equal(addressKey("2001:db8:1:2::1", 64));
      expect(addressKey("2001:db8:1:2::1", 48)).to.equal("2001:db8:1:0:0:0:0:0/48");
      expect(addressKey("2001:db8::1", 128)).to.equal("2001:db8:0:0:0:0:0:1/128");
      expect(addressKey("2001:db8:1:2::1", 60)).to.equal("2001:db8:1:0:0:0:0:0/60");
      expect(addressKey("2001:db8:1:1f::1", 60)).to.equal("2001:db8:1:10:0:0:0:0/60");
      expect(addressKey("fe80::1%eth0", 64)).to.equal("fe80:0:0:0:0:0:0:0/64");
      expect(addressKey("unknown", 64)).to.equal("unknown");
    });

    it("caps one IPv6 /64 however many addresses it uses, and one IPv4 address, and frees a place when one closes", () => {
      const agent = agentWith({ maxConnections: 100, maxConnectionsPerAddress: 3 });
      const v6 = Array.from({ length: 5 }, (_, i) => fake(`2001:db8:1:2::${i + 1}`));
      expect(v6.map((s) => agent.limitConnection(s))).to.deep.equal([true, true, true, false, false]);
      expect(agent.limitConnection(fake("2001:db8:1:3::1"))).to.equal(true);
      const v4 = ["203.0.113.9", "::ffff:203.0.113.9", "203.0.113.9", "203.0.113.9"].map(fake);
      expect(v4.map((s) => agent.limitConnection(s))).to.deep.equal([true, true, true, false]);
      v6[0].emit("close");
      expect(agent.limitConnection(fake("2001:db8:1:2::77"))).to.equal(true);
    });

    it("gives an address with a live session four times the per-address cap, and loopback and proxies local places of their own", () => {
      const agent = agentWith({ maxConnections: 30, maxConnectionsPerAddress: 2, localConnections: 4, trustedProxies: ["127.0.0.1"] });
      const a = agent as any;
      const value = "v".repeat(43);
      const idHash = createHash("sha256").update(value).digest("hex");
      a.markKnown("2001:db8:ffff:1::5", `__Host-al-session=${value}; Path=/`);
      // The known address is not exempt from its prefix's cap: four times it, no more
      const knownGeneral = Array.from({ length: 10 }, () => agent.limitConnection(fake("2001:db8:ffff:1::5")));
      expect(knownGeneral.filter(Boolean)).to.have.length(8);
      // Another address in the same /64 is not known: the prefix is already past its own cap
      expect(agent.limitConnection(fake("2001:db8:ffff:1::6"))).to.equal(false);
      // Many /64s fill the general pool (30 - 4 = 26; 8 are the known address's)
      const flood = Array.from({ length: 40 }, (_, i) => agent.limitConnection(fake(`2001:db8:${i.toString(16)}::1`)));
      expect(flood.filter(Boolean)).to.have.length(18);
      expect(agent.limitConnection(fake("198.51.100.4"))).to.equal(false);
      // With the general pool full, a known address waits like any other; loopback and the proxy still have their own places
      a.markKnown("198.51.100.77", `__Host-al-session=${"w".repeat(43)}; Path=/`);
      expect(agent.limitConnection(fake("198.51.100.77"))).to.equal(false);
      expect([agent.limitConnection(fake("::1")), agent.limitConnection(fake("::ffff:127.0.0.1")), agent.limitConnection(fake("127.0.0.1")), agent.limitConnection(fake("127.0.0.1"))]).to.deep.equal([true, true, true, true]);
      expect(agent.limitConnection(fake("127.0.0.1"))).to.equal(false);
      // The session ends (sign out, expiry or the owner removed all go through this hook): the address is no longer known
      a.login.hooks.sessionEnded(idHash);
      expect(a.known.has("2001:db8:ffff:1::5")).to.equal(false);
      expect(agent.limitConnection(fake("2001:db8:ffff:1::5"))).to.equal(false);
    });

    it("limits authenticated requests per address and per /48 with token buckets; a flood cannot reset or starve them", function () {
      this.timeout(60_000);
      let now = 2_000_000;
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: tmp() }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => now });
      const a = agent as any;
      const { requestBurst: burst, requestsPerSecond: rate } = AGENT_DEFAULTS;
      const first = Array.from({ length: burst + 1 }, () => a.rateLimited("198.51.100.1"));
      expect(first.filter((x: boolean) => !x)).to.have.length(burst);
      expect(a.rateLimited("198.51.100.2")).to.equal(false);
      // The same /64 shares a bucket
      for (let i = 0; i < burst; i++) a.rateLimited(`2001:db8:9:9::${i + 1}`);
      expect(a.rateLimited("2001:db8:9:9::ffff")).to.equal(true);
      // Many /64s of one /48 share its bucket (four times as large)
      let passed = 0;
      for (let i = 0; i < 400; i++) if (!a.rateLimited(`2001:db8:a:${i.toString(16)}::1`)) passed++;
      expect(passed).to.equal(4 * burst);
      now += 1000;
      const refilled = Array.from({ length: rate + 1 }, () => a.rateLimited("198.51.100.1"));
      expect(refilled.filter((x: boolean) => !x)).to.have.length(rate);
      // A drained bucket is never evicted, so draining it and flooding cannot reset it
      for (let i = 0; i < burst; i++) a.rateLimited("198.51.100.66");
      expect(a.rateLimited("198.51.100.66")).to.equal(true);
      a.markKnown("198.51.100.77", `__Host-al-session=${"q".repeat(43)}; Path=/`);
      // A flood of a million addresses, each draining its bucket: the table stays bounded (plus the shared buckets)
      for (let i = 0; i < 1_000_000; i++) {
        const addr = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
        if (i < 4096) for (let j = 0; j < burst; j++) a.rateLimited(addr);
        else a.rateLimited(addr);
      }
      expect(a.buckets.size).to.be.at.most(4096 + 64);
      expect(a.rateLimited("198.51.100.66")).to.equal(true);
      // Known sources keep their own space
      expect(Array.from({ length: burst }, () => a.rateLimited("198.51.100.77")).every((x: boolean) => !x)).to.equal(true);
      expect(a.rateLimited("127.0.0.1")).to.equal(false);
      // A fresh address is not starved by one bucket for all: it shares one of 64 by its prefix, and after a
      // second the refilled buckets are evicted and it has its own
      now += 5000;
      expect(a.rateLimited("203.0.113.9")).to.equal(false);
      expect(a.auditBudget.evictedBuckets).to.be.greaterThan(0);
      expect(a.buckets.has("203.0.113.9")).to.equal(true);
    });

    it("keeps both writers' changes to passkeys.json under the shared lock, and takes over a stale lock", () => {
      const file = path.join(tmp(), "agent", "passkeys.json");
      const agentSide = new PasskeyStore(file);
      const cliSide = new PasskeyStore(file);
      agentSide.reload();
      cliSide.reload();
      // Interleaved: each holds what it read before the other wrote
      agentSide.update((d) => void d.claimUsed.push("a".repeat(64)));
      cliSide.update((d) => void d.claimUsed.push("b".repeat(64)));
      agentSide.update((d) => void d.seenAddresses.push({ hash: "c".repeat(64), at: new Date().toISOString() }));
      const final = new PasskeyStore(file);
      final.reload();
      expect(final.claimUsed("a".repeat(64)) && final.claimUsed("b".repeat(64)) && final.seenAt("c".repeat(64)) > 0).to.equal(true);
      expect(fs.existsSync(file + STORE_LOCK_SUFFIX)).to.equal(false);
      // A lock held by a running process is waited for, then refused
      fs.writeFileSync(file + STORE_LOCK_SUFFIX, `${process.pid} ${Date.now()}`);
      let t = Date.now();
      expect(() => lockStore(file, () => (t += 1000))).to.throw(/locked by pid/);
      // A stale lock replaced by a live writer after it was judged is left alone (compared by inode and content before removal, as ext4 reuses inodes)
      fs.writeFileSync(file + STORE_LOCK_SUFFIX, `${process.pid} 0`);
      let calls = 0;
      const swap = () => {
        if (++calls === 2) {
          fs.rmSync(file + STORE_LOCK_SUFFIX);
          fs.writeFileSync(file + STORE_LOCK_SUFFIX, `${process.pid} ${Date.now()}`);
        }
        return Date.now();
      };
      expect(() => lockStore(file, swap, 0)).to.throw(/locked by pid/);
      expect(fs.readFileSync(file + STORE_LOCK_SUFFIX, "utf8")).to.not.match(/ 0$/);
      // A lock left by a process that is gone, or too old, is taken over
      fs.writeFileSync(file + STORE_LOCK_SUFFIX, `2147483646 ${Date.now()}`);
      lockStore(file)();
      fs.writeFileSync(file + STORE_LOCK_SUFFIX, `${process.pid} ${Date.now() - STORE_LOCK_STALE_MS - 1}`);
      cliSide.update((d) => void d.claimUsed.push("d".repeat(64)));
      expect(cliSide.claimUsed("d".repeat(64))).to.equal(true);
    });

    it("caps one IPv6 /48 however many /64s it uses", () => {
      const agent = agentWith({ maxConnections: 1000, maxConnectionsPerAddress: 4, maxConnectionsPerAggregate: 10 });
      const from48 = Array.from({ length: 20 }, (_, i) => agent.limitConnection(fake(`2001:db8:7:${i.toString(16)}::1`)));
      expect(from48.filter(Boolean)).to.have.length(10);
      expect(agent.limitConnection(fake("2001:db8:8::1"))).to.equal(true);
      expect(agent.limitConnection(fake("203.0.113.1"))).to.equal(true);
      // A known exact address in that /48 is not held back by its neighbours
      const a = agent as any;
      a.markKnown("2001:db8:7:ff::9", `__Host-al-session=${"k".repeat(43)}; Path=/`);
      expect(agent.limitConnection(fake("2001:db8:7:ff::9"))).to.equal(true);
    });

    it("closes a connection after its lifetime, once its request is answered, later for a session, never under a Live stream", () => {
      let now = 1_000_000;
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, nodeDir: tmp() }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => now });
      const a = agent as any;
      const idOf = (s: any) => `${s.remoteAddress}|${s.remotePort}`;
      const idle = fake("198.51.100.1");
      const busy = fake("198.51.100.2");
      const live = fake("198.51.100.3");
      const owner = fake("198.51.100.4");
      for (const s of [idle, busy, live, owner]) expect(agent.limitConnection(s)).to.equal(true);
      a.markKnown("198.51.100.4", `__Host-al-session=${"o".repeat(43)}; Path=/`);
      const res = new EventEmitter() as any;
      a.trackRequest({ socket: busy }, res);
      a.sockets.get(idOf(live)).streaming = true;
      now += AGENT_DEFAULTS.connectionLifetimeSeconds * 1000;
      for (const s of [idle, busy, live, owner]) agent.expireConnection(idOf(s));
      expect([idle.ended, busy.ended, live.ended, owner.ended]).to.deep.equal([true, false, false, false]);
      // The request in hand is answered without keep-alive, then the connection is closed
      expect(res.shouldKeepAlive).to.equal(undefined);
      const next = new EventEmitter() as any;
      a.trackRequest({ socket: busy }, next);
      expect(next.shouldKeepAlive).to.equal(false);
      res.emit("close");
      expect(busy.ended).to.equal(false);
      next.emit("close");
      expect(busy.ended).to.equal(true);
      // The session's connection lasts sessionConnectionLifetimeSeconds
      now = 1_000_000 + AGENT_DEFAULTS.sessionConnectionLifetimeSeconds * 1000;
      agent.expireConnection(idOf(owner));
      expect(owner.ended).to.equal(true);
      // The stream ends; its connection is closed at the next check
      a.sockets.get(idOf(live)).streaming = false;
      agent.expireConnection(idOf(live));
      expect(live.ended).to.equal(true);
      // A closed connection is forgotten
      idle.emit("close");
      expect(a.sockets.has(idOf(idle))).to.equal(false);
    });

    it("counts sign-in limits by IPv6 prefix, so one /64 cannot spread its attempts over many addresses", () => {
      const d = tmp();
      const login = new OwnerLogin({ ...AGENT_DEFAULTS, nodeDir: d, rpId: "node.example", origins: ["https://node.example"] }, new AuditLog(path.join(d, "a.jsonl")), { ownersChanged: () => {}, now: () => 60_000 * 3000 + 5 });
      const codes = Array.from({ length: AUTH_ATTEMPTS_PER_MINUTE + 3 }, (_, i) => login.loginBegin(`2001:db8:5:6::${(i + 1).toString(16)}`).status);
      expect(codes.slice(0, AUTH_ATTEMPTS_PER_MINUTE).every((c) => c === 200)).to.equal(true);
      expect(codes.slice(AUTH_ATTEMPTS_PER_MINUTE)).to.deep.equal([429, 429, 429]);
      expect(login.loginBegin("2001:db8:5:7::1").status).to.equal(200);
    });

    it("closes connections past the pools on a real socket", async () => {
      const { agent, port } = await start({ maxConnections: 3, maxConnectionsPerAddress: 2, localConnections: 1 });
      try {
        const a = await open(port, 4);
        // Loopback: the two general places and the one local place
        expect(a.closed).to.deep.equal([false, false, false, true]);
        a.done();
      } finally {
        await agent.close();
      }
    });
  });

  describe("claim marker and claim-reset", () => {
    it("removes the claim marker again when the first owner cannot be stored, so the claim stays open", () => {
      const d = tmp();
      const secret = randomBytes(24).toString("base64url");
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: d, rpId: "node.example", origins: ["https://node.example"], claimHash: createHash("sha256").update(secret).digest("hex") };
      const login = new OwnerLogin(config, new AuditLog(path.join(d, "agent", "audit.jsonl")), { ownersChanged: () => {} });
      const a = new SoftAuthenticator("es256");
      const update = login.store.update.bind(login.store);
      login.store.update = () => {
        throw new Error("disk full");
      };
      const begin = login.claimBegin({ secret }, "127.0.0.1");
      expect(() => login.claimFinish({ secret, credential: a.create(begin.body.publicKey) }, "127.0.0.1")).to.throw("disk full");
      expect(readClaimMarker(login.store.file)).to.equal(undefined);
      expect(login.claimOpen()).to.equal(true);
      login.store.update = update;
      const again = login.claimBegin({ secret }, "127.0.0.1");
      expect(login.claimFinish({ secret, credential: a.create(again.body.publicKey) }, "127.0.0.1").status).to.equal(200);
      expect(readClaimMarker(login.store.file)!.claimHash).to.equal(config.claimHash);
    });

    it("takes the wizard's claim code in lower case or without its dashes, and any other secret only as it is", () => {
      const login = (secret: string) => {
        const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: tmp(), rpId: "node.example", origins: ["https://node.example"], claimHash: createHash("sha256").update(secret).digest("hex") };
        return new OwnerLogin(config, new AuditLog(path.join(config.nodeDir, "agent", "audit.jsonl")));
      };
      const status = (secret: string, typed: unknown) => login(secret).claimBegin({ secret: typed }, "127.0.0.1").status;
      const code = "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01";
      for (const typed of [code, code.toLowerCase(), code.replace(/-/g, ""), "abcdefgh jkmnpqrs tvwxyz01"]) expect(status(code, typed), typed).to.equal(200);
      for (const typed of ["ABCD-EFGH-JKMN-PQRS-TVWX-YZ02", "ABCD-EFGH-JKMN-PQRS-TVWX", `${code}0`, "", null, [code]]) expect(status(code, typed), String(typed)).to.equal(403);
      // Made by hand: 24 characters that could be a code, and a longer one
      for (const secret of ["0123456789abcdef01234567", "ab".repeat(16)]) {
        expect(status(secret, secret)).to.equal(200);
        expect(status(secret, secret.toUpperCase())).to.equal(403);
      }
    });

    it("keeps the claim closed when passkeys.json is lost, until claim-reset with a new claimHash", () => {
      const d = tmp();
      const secret = randomBytes(24).toString("base64url");
      const hash = (x: string) => createHash("sha256").update(x).digest("hex");
      const config: AgentConfig = { ...AGENT_DEFAULTS, enabled: true, nodeDir: d, rpId: "node.example", origins: ["https://node.example"], claimHash: hash(secret) };
      const make = (c: AgentConfig) => new OwnerLogin(c, new AuditLog(path.join(d, "agent", "audit.jsonl")), { ownersChanged: () => {} });
      const login = make(config);
      const auth = new SoftAuthenticator("es256", "https://node.example", "node.example");
      const begin = login.claimBegin({ secret, label: "first" }, "198.51.100.1");
      expect(login.claimFinish({ secret, credential: auth.create(begin.body.publicKey) }, "198.51.100.1").status).to.equal(200);
      const storeFile = nodePath(config, config.passkeys);
      expect(readClaimMarker(storeFile)?.claimHash).to.equal(config.claimHash);
      expect(() => resetClaim(storeFile, "b".repeat(64), new Date())).to.throw(/owners are stored/);
      // The owners are lost: the claim stays closed with the old secret
      fs.rmSync(storeFile);
      const after = make(config);
      expect(after.claimOpen()).to.equal(false);
      expect(after.ownersLost()).to.equal(true);
      expect(after.claimBegin({ secret, label: "again" }, "198.51.100.2").status).to.equal(403);
      // claim-reset needs a new claimHash
      expect(() => resetClaim(storeFile, config.claimHash, new Date())).to.throw(/new claimHash/);
      const fresh = randomBytes(24).toString("base64url");
      resetClaim(storeFile, hash(fresh), new Date());
      expect(readClaimMarker(storeFile)).to.equal(undefined);
      expect(fs.existsSync(path.join(path.dirname(storeFile), CLAIM_RESET))).to.equal(true);
      expect(make({ ...config, claimHash: hash(fresh) }).claimOpen()).to.equal(true);
      // The agent enters the reset in its audit log at its next start, then removes the record
      const agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER) as any;
      agent.enterClaimReset();
      const entry = (AuditLog.verify(path.join(d, "agent", "audit.jsonl")).entries as any[]).find((e) => e.action === "claim.reset");
      expect(entry.summary.newHash).to.equal(hash(fresh));
      expect(fs.existsSync(path.join(path.dirname(storeFile), CLAIM_RESET))).to.equal(false);
    });
  });

  describe("the updater's passkey copy", () => {
    it("lists a passkey as soon as it is registered, so the host operator can pin it without restarting the agent", async () => {
      const dir = tmp();
      writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      fs.mkdirSync(path.join(dir, "agent-share"), { mode: 0o755 });
      const secret = randomBytes(24).toString("base64url");
      const agent = new AgentServer(
        { ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1", rpId: "localhost", origins: ["http://localhost:1"], trustedProxies: ["127.0.0.1"], claimHash: createHash("sha256").update(secret).digest("hex"), updater: path.join(dir, "update.sock") },
        path.join(__dirname, "../packages/agent/src"),
        SEPARATE_USER
      );
      const server = await agent.listen();
      const p = (server.address() as any).port;
      const auth = new SoftAuthenticator("es256", "http://localhost:1", "localhost");
      const post = (urlPath: string, body: any) =>
        new Promise<any>((resolve, reject) => {
          const text = JSON.stringify(body);
          const req = http.request({ host: "127.0.0.1", port: p, path: urlPath, method: "POST", headers: { host: "localhost:1", origin: "http://localhost:1", "x-forwarded-for": "198.51.100.7", "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } }, (res) => {
            const parts: Buffer[] = [];
            res.on("data", (c) => parts.push(c));
            res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
          });
          req.on("error", reject);
          req.end(text);
        });
      try {
        const copy = path.join(dir, "agent-share", "passkeys.json");
        expect(JSON.parse(fs.readFileSync(copy, "utf8")).owners).to.deep.equal([]);
        const begin = await post("/o/auth/claim/begin", { secret, label: "first" });
        expect((await post("/o/auth/claim/finish", { secret, credential: auth.create(begin.body.publicKey) })).status).to.equal(200);
        const owners = JSON.parse(fs.readFileSync(copy, "utf8")).owners;
        expect(owners.map((o: any) => o.credentials.map((c: any) => c.id)).flat()).to.deep.equal([b64u(auth.id)]);
      } finally {
        await agent.close();
      }
    });
  });
});
