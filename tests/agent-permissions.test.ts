import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { createHash, generateKeyPairSync, randomBytes } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AGENT_DEFAULTS, AgentConfig, HostAccess } from "../packages/agent/src/config";
import { AuditLog } from "../packages/agent/src/audit";
import { OWNER_ROLES, OwnerRole, ROLES_VERSION, addOwner, cleanRoles, loadOwners } from "../packages/agent/src/auth";
import { PasskeyStore, confirmOwner, redactAddress } from "../packages/agent/src/login";
import { ACTION_PERMISSION, OWNER_CANCEL_SECONDS, actionPermission } from "../packages/agent/src/approve";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer } from "../packages/agent/src/server";
import { SoftAuthenticator } from "./helpers/soft-authenticator";
import { verifyRegistration } from "../packages/agent/src/webauthn";
import { parseActionWindows } from "../packages/agent/src/windows";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-permissions-"));
const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

describe("Node agent owner roles and invites", () => {
  describe("roles and the stored formats", () => {
    it("reads a file written before roles beyond read and approve with the rights its owners had", () => {
      expect(cleanRoles(["read", "approve"], true)).to.deep.equal(["read", "entry", "update", "approve", "owners"]);
      expect(cleanRoles(["read"], true)).to.deep.equal(["read", "entry"]);
      expect(cleanRoles(undefined, true)).to.deep.equal(["read", "entry"]);
      // An old file cannot carry the new names: they are not taken from it
      expect(cleanRoles(["read", "owners", "update", "config"], true)).to.deep.equal(["read", "entry"]);
      expect(cleanRoles(["approve", "owners", "nonsense"], false)).to.deep.equal(["approve", "owners"]);
      expect(cleanRoles(["read"], false)).to.deep.equal(["read"]);
    });

    it("keeps an old passkeys.json owner's rights and writes the file back with rolesVersion", () => {
      const d = tmp();
      const file = path.join(d, "passkeys.json");
      const a = new SoftAuthenticator("es256");
      const b = new SoftAuthenticator("eddsa");
      // The 5.15.0 format: roles read and approve only, no rolesVersion
      const owner = (x: SoftAuthenticator, label: string, roles: string[]) => {
        const reg = verifyRegistration(x.create({ challenge: "c", user: { id: `u-${label}` } }) as any, { rpId: "node.example", origins: ["https://node.example"], challenge: "c" });
        return { label, keyHash: ActiveCrypto.keyHash(reg.publicPem), userId: `u-${label}`, roles, created: "2026-12-01T00:00:00Z", invitedBy: null, confirmedAt: null, credentials: [{ id: reg.credentialId, publicPem: reg.publicPem, alg: reg.alg, signCount: 0, label, created: "2026-12-01T00:00:00Z", lastUsed: null, backupEligible: false, backedUp: false }] };
      };
      fs.writeFileSync(file, JSON.stringify({ owners: [owner(a, "tablet", ["read", "approve"]), owner(b, "viewer", ["read"])], claimUsed: [], seenAddresses: [] }));
      const store = new PasskeyStore(file);
      store.reload();
      expect(store.owners().map((o) => o.roles)).to.deep.equal([["read", "entry", "update", "approve", "owners"], ["read", "entry"]]);
      // Any write keeps those rights, now stated in full
      store.update(() => undefined);
      const written = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(written.rolesVersion).to.equal(ROLES_VERSION);
      expect(written.owners.map((o: any) => o.roles)).to.deep.equal([["read", "entry", "update", "approve", "owners"], ["read", "entry"]]);
      const again = new PasskeyStore(file);
      again.reload();
      expect(again.owners()[1].roles).to.deep.equal(["read", "entry"]);
    });

    it("keeps an old owners.json key's rights, and owner-add writes rolesVersion without changing them", () => {
      const d = tmp();
      const file = path.join(d, "owners.json");
      const pem = (generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) as string).trim();
      fs.writeFileSync(file, JSON.stringify({ owners: [{ label: "laptop", keyHash: ActiveCrypto.keyHash(pem), type: "ed25519", publicPem: pem, roles: ["read"] }] }));
      expect(loadOwners(file)[0].roles).to.deep.equal(["read", "entry"]);
      const pem2 = (generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) as string).trim();
      addOwner(file, { label: "phone", type: "ed25519", publicPem: pem2 });
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(raw.rolesVersion).to.equal(ROLES_VERSION);
      expect(loadOwners(file).map((o) => [o.label, o.roles])).to.deep.equal([
        ["laptop", ["read", "entry"]],
        ["phone", ["read", "entry"]],
      ]);
    });

    it("names the role each action needs, and redacts addresses for the Owners list", () => {
      expect(ACTION_PERMISSION).to.deep.equal({ "owner.invite": "owners", "owner.remove": "owners", "owner.roles": "owners", update: "update", rollback: "update", "config.change": "config", "test-noop": "approve" });
      expect(actionPermission("something-else")).to.equal("approve");
      // Owner changes keep to the action windows by default, as invites do
      expect(parseActionWindows({ timezone: "UTC", windows: [{ days: ["Mon"], hours: "09:00-10:00" }] })!.actions).to.include.members(["owner.invite", "owner.remove", "owner.roles"]);
      expect(redactAddress("203.0.113.9")).to.equal("203.0.x.x");
      expect(redactAddress("::ffff:198.51.100.7")).to.equal("198.51.x.x");
      expect(redactAddress("2001:db8:1:2::9")).to.equal("2001:db8::/32");
      expect(redactAddress("not an address")).to.equal("unknown");
    });
  });

  describe("HTTP", function () {
    // Each step waits on a real agent over HTTP, slower than mocha's default on a busy runner
    this.timeout(20000);
    let dir = "";
    let port = 0;
    let agent: AgentServer;
    let config: AgentConfig;
    let offset = 0;
    let calls = 0;
    const SECRET = randomBytes(24).toString("base64url");
    const root = new SoftAuthenticator("es256");
    let rootCookie = "";
    /** One owner for each role alone (with read, which every invited owner has), and one with no role at all */
    const LEVELS = ["read", "entry", "update", "config", "approve", "owners"] as const;
    const people: Record<string, { auth: SoftAuthenticator; cookie: string; keyHash: string }> = {};

    const freePort = (): Promise<number> =>
      new Promise((resolve) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as any).port;
          s.close(() => resolve(p));
        });
      });

    const call = (urlPath: string, opts: { body?: any; cookie?: string; from?: string } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
        const headers: Record<string, string> = { host: `localhost:${port}`, origin: `http://localhost:${port}`, "x-forwarded-for": opts.from ?? `198.51.100.${(++calls % 250) + 1}` };
        if (opts.cookie) headers.cookie = opts.cookie;
        if (text !== undefined) {
          headers["content-type"] = "application/json";
          headers["content-length"] = String(Buffer.byteLength(text));
        }
        const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: text === undefined ? "GET" : "POST", headers }, (res) => {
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
    const storeFile = () => path.join(dir, "agent", "passkeys.json");
    const approve = async (cookie: string, auth: SoftAuthenticator, body: any) => {
      const begin = await call("/o/approve/begin", { body, cookie });
      if (begin.status !== 200) return begin;
      return call("/o/approve/finish", { body: { credential: auth.get(begin.body.publicKey) }, cookie });
    };
    const newAuth = () => {
      const a = new SoftAuthenticator("es256");
      a.origin = root.origin;
      a.rpId = "localhost";
      return a;
    };
    /** An invite approved and applied by the root owner; returns the code */
    const inviteCode = async (label: string, roles: OwnerRole[], extra: Record<string, unknown> = {}) => {
      const r = await approve(rootCookie, root, { action: "owner.invite", target: label, params: { roles, ...extra } });
      expect(r.status, JSON.stringify(r.body)).to.equal(200);
      const applied = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: rootCookie });
      expect(applied.status, JSON.stringify(applied.body)).to.equal(200);
      return { code: applied.body.inviteCode as string, id: r.body.approval.id as string, expiresAt: applied.body.inviteExpiresAt as string };
    };
    /** Applies an owner removal or role change after its shortest cancel window */
    const applyAfterWindow = async (id: string, cookie: string) => {
      offset += (OWNER_CANCEL_SECONDS + 1) * 1000;
      try {
        return await call("/o/approve/apply", { body: { id }, cookie });
      } finally {
        offset -= (OWNER_CANCEL_SECONDS + 1) * 1000;
      }
    };
    const join = async (code: string, auth: SoftAuthenticator) => {
      const begin = await call("/o/auth/invite/begin", { body: { code } });
      if (begin.status !== 200) return begin;
      return call("/o/auth/invite/finish", { body: { code, credential: auth.create(begin.body.publicKey) } });
    };

    before(async function () {
      this.timeout(20000);
      dir = tmp();
      port = await freePort();
      writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
      fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
      root.origin = `http://localhost:${port}`;
      root.rpId = "localhost";
      config = {
        ...AGENT_DEFAULTS,
        enabled: true,
        port,
        nodeDir: dir,
        node: "http://127.0.0.1:1",
        rpId: "localhost",
        origins: [`http://localhost:${port}`],
        trustedProxies: ["127.0.0.1"],
        claimHash: createHash("sha256").update(SECRET).digest("hex"),
        enableTestNoop: true,
        approvalCancelSeconds: 0,
        configChanges: "agent-share/changes",
      };
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => Date.now() + offset });
      await agent.listen();
      const begin = await call("/o/auth/claim/begin", { body: { secret: SECRET, label: "root" } });
      const finish = await call("/o/auth/claim/finish", { body: { secret: SECRET, credential: root.create(begin.body.publicKey) } });
      // The claim gives every role but config, which is granted by an approved role change
      expect(finish.body.roles).to.deep.equal(OWNER_ROLES.filter((r) => r !== "config"));
      rootCookie = cookieOf(finish);
      // Given in the store here, as the host could
      new PasskeyStore(storeFile()).update((d) => void (d.owners[0].roles = [...OWNER_ROLES]));
      for (const level of LEVELS) {
        const auth = newAuth();
        const { code } = await inviteCode(level, [level]);
        const r = await join(code, auth);
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        // An invite always gives read (view), and the roles it names
        expect(r.body.roles).to.deep.equal(level === "read" ? ["read"] : ["read", level]);
        people[level] = { auth, cookie: cookieOf(r), keyHash: r.body.keyHash };
      }
      // An owner with no role at all, written by the host
      const auth = newAuth();
      const { code } = await inviteCode("none", ["read"]);
      const r = await join(code, auth);
      people.none = { auth, cookie: cookieOf(r), keyHash: r.body.keyHash };
      new PasskeyStore(storeFile()).update((d) => void (d.owners.find((o) => o.keyHash === r.body.keyHash)!.roles = []));
      // The tests begin with the whole of the approvals an owner may begin in an hour
      (agent.approvals as any).begins.owners.clear();
    });

    after(async () => {
      await agent.close();
    });

    it("gives a new invite view only unless it names more", async () => {
      const r = await approve(rootCookie, root, { action: "owner.invite", target: "default" });
      expect(r.body.approval.params).to.deep.equal({ roles: ["read"], hours: 8 });
      await call("/o/approve/cancel", { body: { id: r.body.approval.id }, cookie: rootCookie });
    });

    it("answers each read route by role: view for all, entry and owners for their own", async () => {
      const reads = ["/o/whoami", "/o/status", "/o/version", "/o/role", "/o/connections", "/o/sync", "/o/store", "/o/resources", "/o/transactions", "/o/config", "/o/logs/summary", "/o/approve/pending", "/o/updates", "/o/windows", "/o/audit?limit=1", "/o/entry", "/o/owners", "/o/neighbours", "/o/_dbs"];
      const needs = (route: string): OwnerRole => (route === "/o/entry" ? "entry" : route === "/o/owners" ? "owners" : route === "/o/neighbours" ? "config" : "read");
      for (const who of [...LEVELS, "none"]) {
        const roles = who === "none" ? [] : who === "read" ? ["read"] : ["read", who];
        for (const route of reads) {
          const r = await call(route, { cookie: people[who].cookie });
          const allowed = roles.includes(needs(route));
          if (allowed) expect(r.status, `${who} ${route}`).to.not.equal(403);
          else {
            expect(r.status, `${who} ${route}`).to.equal(403);
            expect(r.body).to.deep.equal({ error: `this owner does not have the ${needs(route)} role`, permission: [needs(route)] });
          }
        }
      }
      // The root owner, with every role, reads them all
      for (const route of reads) expect((await call(route, { cookie: rootCookie })).status, route).to.not.equal(403);
    });

    it("refuses each POST route by role through one gate, with a plain reason and permission.denied in the audit log", async () => {
      // A real approval to join, cancel and apply: an owners action begun by the root owner and waiting for a second
      config.approvalThresholds = { "test-noop": 1, "owner.invite": 2 };
      try {
        // Two people with approve are needed for an invite threshold of 2: confirm the approve-only owner
        confirmOwner(new PasskeyStore(storeFile()), "approve", undefined, new Date());
        const waiting = await approve(rootCookie, root, { action: "owner.invite", target: "matrix" });
        expect(waiting.body.approval).to.include({ state: "pending", needed: 2 });
        const noop = await approve(rootCookie, root, { action: "test-noop", target: "node" });
        expect(noop.body.approval.state).to.equal("approved");
        const routes: [string, any, OwnerRole[]][] = [
          ["/o/approve/begin", { action: "test-noop", target: "node" }, ["approve"]],
          ["/o/approve/begin", { action: "owner.invite", target: "x" }, ["owners"]],
          ["/o/approve/begin", { action: "update", target: "x" }, ["update"]],
          ["/o/approve/begin", { id: waiting.body.approval.id }, ["approve"]],
          ["/o/approve/finish", { credential: { response: { clientDataJSON: "" } } }, ["approve"]],
          ["/o/approve/cancel", { id: waiting.body.approval.id }, ["approve", "owners"]],
          ["/o/approve/cancel", { id: "ap_unknown" }, ["approve"]],
          ["/o/approve/apply", { id: waiting.body.approval.id }, ["owners"]],
          ["/o/approve/apply", { id: noop.body.approval.id }, ["approve"]],
          ["/o/updates/propose", { component: "engine" }, ["update"]],
          ["/o/updates/link", { url: "https://x/" }, ["update"]],
          ["/o/updates/start", { id: "ap_x" }, ["update"]],
          ["/o/updates/cancel", { runId: "r" }, ["update"]],
          ["/o/owners/invite/revoke", { id: "ap_none" }, ["owners"]],
          ["/o/config/propose", { ops: [] }, ["config"]],
          ["/o/config/cancel", { id: "cc_x" }, ["config"]],
          ["/o/approve/begin", { action: "config.change", target: "cc_x" }, ["config"]],
        ];
        for (const who of [...LEVELS, "none"]) {
          const roles: string[] = who === "none" ? [] : who === "read" ? ["read"] : ["read", who];
          for (const [route, body, allowed] of routes) {
            const before = audit().length;
            const r = await call(route, { body, cookie: people[who].cookie });
            const may = allowed.some((x) => roles.includes(x));
            if (!may) {
              expect(r.status, `${who} ${route} ${JSON.stringify(body)}`).to.equal(403);
              expect(r.body.permission).to.deep.equal(allowed);
              expect(r.body.error).to.match(/^this owner does not have the /);
              // The first of each owner, route and reason in a minute is written; repeats are counted.
              // A request that starts a new minute also writes the last minute's counts, for
              // whichever routes were repeated: those end "more in the minute" and are not this one's
              const entries = audit().slice(before).filter((e) => e.action === "permission.denied" && !/ more in the minute$/.test(e.detail ?? ""));
              for (const entry of entries) expect(entry).to.deep.include({ result: 403, request: { method: "POST", path: route } });
            } else {
              expect(r.status, `${who} ${route} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`).to.not.equal(403);
            }
          }
        }
        const denied = audit().filter((e) => e.action === "permission.denied" && e.owner.keyHash === people.read.keyHash);
        expect(denied.length).to.be.at.least(5);
        // No code, session or secret in them
        expect(JSON.stringify(denied)).to.not.include(people.read.cookie.split("=")[1]);
      } finally {
        config.approvalThresholds = {};
      }
    });

    it("checks the role again inside the approvals, not only at the agent's gate", async () => {
      const owners = (agent as any).approvals;
      const viewer = new PasskeyStore(storeFile());
      viewer.reload();
      const o = viewer.owners().find((x) => x.keyHash === people.read.keyHash)!;
      const r = owners.begin({ idHash: "x" }, o, { action: "test-noop", target: "node" });
      expect(r.status).to.equal(403);
      expect(owners.cancel(o, { id: "ap_x" }).status).to.equal(403);
      expect(owners.apply(o, { id: "ap_x" }).status).to.equal(403);
    });

    it("lets an owners-only owner begin an invite that counts for no one until an approver grants it, then apply it", async () => {
      const o = people.owners;
      const begun = await approve(o.cookie, o.auth, { action: "owner.invite", target: "guest", params: { roles: ["entry"], hours: 2 } });
      expect(begun.status, JSON.stringify(begun.body)).to.equal(200);
      // Its grant is kept, signed, but adds no person
      expect(begun.body).to.include({ people: 0 });
      expect(begun.body.approval).to.include({ state: "pending", needed: 1 });
      expect(begun.body.approval.owners.map((x: any) => x.keyHash)).to.deep.equal([o.keyHash]);
      expect((await call("/o/approve/apply", { body: { id: begun.body.approval.id }, cookie: o.cookie })).body.error).to.include("pending");
      // An update-only owner cannot grant it
      expect((await approve(people.update.cookie, people.update.auth, { id: begun.body.approval.id })).status).to.equal(403);
      const granted = await approve(people.approve.cookie, people.approve.auth, { id: begun.body.approval.id });
      expect(granted.body).to.include({ people: 1 });
      expect(granted.body.approval.state).to.equal("approved");
      // The approver may not run an owners action; the owners owner can
      expect((await call("/o/approve/apply", { body: { id: begun.body.approval.id }, cookie: people.approve.cookie })).status).to.equal(403);
      const applied = await call("/o/approve/apply", { body: { id: begun.body.approval.id }, cookie: o.cookie });
      expect(applied.status).to.equal(200);
      // Valid for the hours asked for
      expect(Date.parse(applied.body.inviteExpiresAt) - Date.now()).to.be.within(2 * 3600_000 - 60_000, 2 * 3600_000 + 60_000);
      const guest = newAuth();
      const joined = await join(applied.body.inviteCode, guest);
      expect(joined.body.roles).to.deep.equal(["read", "entry"]);
      // Counted as the person who began the invite (the owners owner, or its own inviter while it is unconfirmed) until the host confirms it
      const owners = JSON.parse(fs.readFileSync(storeFile(), "utf8")).owners;
      const stored = owners.find((x: any) => x.keyHash === joined.body.keyHash);
      const beginner = owners.find((x: any) => x.keyHash === o.keyHash);
      expect(stored).to.include({ invitedBy: beginner.confirmedAt ? o.keyHash : beginner.invitedBy, confirmedAt: null });
    });

    it("refuses invite hours outside 1 to 24 and roles it does not know", async () => {
      const made = (agent as any).login.createInvite("tablet", ["read"], "ap_x", "k", ["k"]);
      expect((Date.parse(made.expiresAt) - Date.now()) / 3600_000).to.be.closeTo(8, 0.1);
      for (const params of [{ hours: 0 }, { hours: 25 }, { hours: 1.5 }, { roles: ["root"] }]) {
        const r = await call("/o/approve/begin", { body: { action: "owner.invite", target: "x", params }, cookie: rootCookie });
        expect(r.status, JSON.stringify(params)).to.equal(400);
      }
    });

    it("lists open invites without their codes, revokes one, and lets an invite expire or work once", async () => {
      const a = await inviteCode("tablet-2", ["read", "entry"], { hours: 1 });
      const b = await inviteCode("tablet-3", ["read"]);
      const list = await call("/o/owners", { cookie: rootCookie });
      const ids = list.body.invites.map((i: any) => i.id);
      expect(ids).to.include.members([a.id, b.id]);
      const shown = list.body.invites.find((i: any) => i.id === a.id);
      expect(shown).to.include({ label: "tablet-2", invitedByLabel: "root" });
      expect(shown.roles).to.deep.equal(["read", "entry"]);
      const text = JSON.stringify(list.body);
      for (const code of [a.code, b.code]) {
        expect(text).to.not.include(code);
        expect(text).to.not.include(createHash("sha256").update(code).digest("hex"));
      }
      // Revoked: the code no longer works, and the revoke is in the audit log without it
      const revoked = await call("/o/owners/invite/revoke", { body: { id: a.id }, cookie: people.owners.cookie });
      expect(revoked.status).to.equal(200);
      expect((await call("/o/owners/invite/revoke", { body: { id: a.id }, cookie: rootCookie })).status).to.equal(404);
      expect((await call("/o/auth/invite/begin", { body: { code: a.code } })).status).to.equal(403);
      const entry = audit().find((e) => e.action === "invite.revoke")!;
      expect(entry.detail).to.equal(`invite ${a.id} for tablet-2`);
      // Expired after its hours
      offset += 25 * 3600_000;
      try {
        expect((await call("/o/auth/invite/begin", { body: { code: b.code } })).status).to.equal(403);
      } finally {
        offset -= 25 * 3600_000;
      }
      // Single use
      const c = await inviteCode("tablet-4", ["read"]);
      expect((await join(c.code, newAuth())).status).to.equal(200);
      expect((await join(c.code, newAuth())).status).to.equal(403);
      const log = fs.readFileSync(path.join(dir, "agent", "audit.jsonl"), "utf8");
      for (const code of [a.code, b.code, c.code]) expect(log).to.not.include(code);
    });

    it("lists owners with roles, confirmation and a redacted last sign-in, and the keys pinned on the host", async () => {
      const r = await call("/o/owners", { cookie: rootCookie });
      expect(r.body.roles).to.deep.equal(OWNER_ROLES);
      expect(r.body.inviteHours).to.deep.equal({ min: 1, max: 24, default: 8 });
      const rootRow = r.body.owners.find((o: any) => o.label === "root");
      expect(rootRow).to.include({ confirmed: true, invitedBy: null, passkeys: 1 });
      expect(rootRow.lastSeen.address).to.match(/^198\.51\.x\.x$/);
      const viewer = r.body.owners.find((o: any) => o.keyHash === people.read.keyHash);
      expect(viewer).to.include({ confirmed: false, invitedByLabel: "root" });
      expect(viewer.roles).to.deep.equal(["read"]);
      expect(r.body.keys).to.deep.equal([]);
      expect(JSON.stringify(r.body)).to.not.match(/publicPem|userId|198\.51\.100\./);
    });

    it("changes an owner's roles by approval: the session takes them at once", async () => {
      const target = people.read;
      expect((await call("/o/entry", { cookie: target.cookie })).status).to.equal(403);
      const r = await approve(people.owners.cookie, people.owners.auth, { action: "owner.roles", target: "ignored", params: { keyHash: target.keyHash, roles: ["entry"] } });
      expect(r.body.approval).to.include({ target: "read", state: "pending" });
      expect(r.body.approval.params).to.deep.equal({ keyHash: target.keyHash, roles: ["read", "entry"], from: ["read"] });
      await approve(people.approve.cookie, people.approve.auth, { id: r.body.approval.id });
      const applied = await applyAfterWindow(r.body.approval.id, people.owners.cookie);
      expect(applied.status, JSON.stringify(applied.body)).to.equal(200);
      expect((await call("/o/whoami", { cookie: target.cookie })).body.roles).to.deep.equal(["read", "entry"]);
      expect((await call("/o/entry", { cookie: target.cookie })).status).to.not.equal(403);
      expect(audit().some((e) => e.action === "owner.roles" && e.result === "ok")).to.equal(true);
      // The same roles again is refused
      expect((await call("/o/approve/begin", { body: { action: "owner.roles", target: "x", params: { keyHash: target.keyHash, roles: ["entry"] } }, cookie: rootCookie })).status).to.equal(400);
      expect((await call("/o/approve/begin", { body: { action: "owner.roles", target: "x", params: { keyHash: "f".repeat(64), roles: ["entry"] } }, cookie: rootCookie })).status).to.equal(400);
    });

    it("gives approve by owner.roles only with the invite rule, and never leaves no approver or no owners owner", async () => {
      config.approvalThresholds = { "test-noop": 2 };
      try {
        // Two people with approve now (root, and the confirmed approve owner): giving approve needs both
        const gives = await approve(rootCookie, root, { action: "owner.roles", target: "x", params: { keyHash: people.entry.keyHash, roles: ["entry", "approve"] } });
        expect(gives.body.approval).to.include({ needed: 2, state: "pending" });
        await call("/o/approve/cancel", { body: { id: gives.body.approval.id }, cookie: rootCookie });
        // Taking approve from the other approver needs the full threshold too: no fewer approvals than configured
        const takes = await approve(rootCookie, root, { action: "owner.roles", target: "x", params: { keyHash: people.approve.keyHash, roles: ["read"] } });
        expect(takes.body.approval).to.include({ needed: 2, state: "pending" });
        await call("/o/approve/cancel", { body: { id: takes.body.approval.id }, cookie: rootCookie });
        const removes = await approve(rootCookie, root, { action: "owner.remove", target: "x", params: { keyHash: people.approve.keyHash } });
        expect(removes.body.approval).to.include({ needed: 2, state: "pending" });
        // The owner it is about can consent with their own grant, which counts as the second person
        const consent = await approve(people.approve.cookie, people.approve.auth, { id: removes.body.approval.id });
        expect(consent.body).to.include({ people: 2 });
        expect(consent.body.approval.state).to.equal("approved");
        await call("/o/approve/cancel", { body: { id: removes.body.approval.id }, cookie: rootCookie });
      } finally {
        config.approvalThresholds = {};
      }
      // The last owner with owners (other than the owners-only one) and approve: a change that leaves none is refused
      const store = new PasskeyStore(storeFile());
      store.reload();
      const others = store.owners().filter((o) => o.keyHash !== (store.owners().find((x) => x.label === "root")!.keyHash));
      const approvers = others.filter((o) => o.roles.includes("approve")).map((o) => o.keyHash);
      const managers = others.filter((o) => o.roles.includes("owners")).map((o) => o.keyHash);
      // Take approve and owners from everyone else by the store, as the host could
      store.update((d) => d.owners.forEach((o) => o.label !== "root" && (o.roles = o.roles.filter((r) => r !== "approve" && r !== "owners"))));
      try {
        const rootHash = store.owners().find((x) => x.label === "root")!.keyHash;
        const noApprover = await call("/o/approve/begin", { body: { action: "owner.roles", target: "x", params: { keyHash: rootHash, roles: ["owners"] } }, cookie: rootCookie });
        expect(noApprover.status).to.equal(409);
        expect(noApprover.body.error).to.include("no owner with the approve role");
        const noManager = await call("/o/approve/begin", { body: { action: "owner.roles", target: "x", params: { keyHash: rootHash, roles: ["approve"] } }, cookie: rootCookie });
        expect(noManager.body.error).to.include("no owner with the owners role");
        expect((await call("/o/approve/begin", { body: { action: "owner.remove", target: "x", params: { keyHash: rootHash } }, cookie: rootCookie })).status).to.equal(409);
      } finally {
        store.update((d) =>
          d.owners.forEach((o) => {
            if (approvers.includes(o.keyHash)) o.roles = OWNER_ROLES.filter((r) => r === "approve" || o.roles.includes(r));
            if (managers.includes(o.keyHash)) o.roles = OWNER_ROLES.filter((r) => r === "owners" || o.roles.includes(r));
          })
        );
      }
    });

    it("drops a grant whose owner lost approve in the cancel window, and removes an owner by approval, ending its sessions", async () => {
      config.approvalThresholds = { "test-noop": 2 };
      config.approvalCancelSeconds = 30;
      try {
        const first = await approve(rootCookie, root, { action: "test-noop", target: "node" });
        const second = await approve(people.approve.cookie, people.approve.auth, { id: first.body.approval.id });
        expect(second.body.approval.state).to.equal("approved");
        new PasskeyStore(storeFile()).update((d) => void (d.owners.find((o) => o.keyHash === people.approve.keyHash)!.roles = ["read"]));
        offset += 31_000;
        const apply = await call("/o/approve/apply", { body: { id: first.body.approval.id }, cookie: rootCookie });
        offset -= 31_000;
        expect(apply.status).to.equal(409);
        expect(apply.body.error).to.include("no longer has the approve role");
        new PasskeyStore(storeFile()).update((d) => void (d.owners.find((o) => o.keyHash === people.approve.keyHash)!.roles = ["read", "approve"]));
      } finally {
        config.approvalThresholds = {};
        config.approvalCancelSeconds = 0;
      }
      const gone = people.update;
      expect((await call("/o/whoami", { cookie: gone.cookie })).status).to.equal(200);
      const r = await approve(rootCookie, root, { action: "owner.remove", target: "x", params: { keyHash: gone.keyHash } });
      expect(r.body.approval).to.include({ target: "update", state: "approved" });
      expect((await applyAfterWindow(r.body.approval.id, rootCookie)).status).to.equal(200);
      expect((await call("/o/whoami", { cookie: gone.cookie })).status).to.equal(401);
      expect(JSON.parse(fs.readFileSync(storeFile(), "utf8")).owners.map((o: any) => o.keyHash)).to.not.include(gone.keyHash);
      expect(audit().some((e) => e.action === "session.end" && e.owner.keyHash === gone.keyHash)).to.equal(true);
      expect(audit().some((e) => e.action === "owner.remove" && e.subject?.keyHash === gone.keyHash)).to.equal(true);
    });

    it("gives a removal or role change the cancel window even when one approval is enough", async () => {
      config.approvalCancelSeconds = 30;
      try {
        const r = await approve(rootCookie, root, { action: "owner.roles", target: "x", params: { keyHash: people.none.keyHash, roles: ["read"] } });
        expect(r.body.approval).to.include({ needed: 1, state: "approved" });
        expect(Date.parse(r.body.approval.applyAfter)).to.be.greaterThan(Date.now() + 20_000);
        const early = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: rootCookie });
        expect(early.status).to.equal(409);
        expect(early.body.error).to.include("cancel window");
        offset += 31_000;
        const later = await call("/o/approve/apply", { body: { id: r.body.approval.id }, cookie: rootCookie });
        offset -= 31_000;
        expect(later.status, JSON.stringify(later.body)).to.equal(200);
        // An invite with one approval has none, as before
        const inv = await approve(rootCookie, root, { action: "owner.invite", target: "quick" });
        expect(Date.parse(inv.body.approval.applyAfter)).to.be.at.most(Date.now() + 1000);
        await call("/o/approve/cancel", { body: { id: inv.body.approval.id }, cookie: rootCookie });
      } finally {
        config.approvalCancelSeconds = 0;
      }
    });

    it("refuses an approved owner change when the owners changed between approval and apply", async () => {
      const store = () => new PasskeyStore(storeFile());
      // The target's roles changed on the host after the approval
      const roles = await approve(rootCookie, root, { action: "owner.roles", target: "x", params: { keyHash: people.read.keyHash, roles: ["read"] } });
      expect(roles.body.approval.state).to.equal("approved");
      store().update((d) => void (d.owners.find((o) => o.keyHash === people.read.keyHash)!.roles = ["read", "entry", "update"]));
      const stale = await applyAfterWindow(roles.body.approval.id, rootCookie);
      expect(stale.status).to.equal(409);
      expect(stale.body.error).to.include("roles changed since this was approved");
      expect(audit().at(-1)).to.deep.include({ action: "approval.refused", result: 409 });
      store().update((d) => void (d.owners.find((o) => o.keyHash === people.read.keyHash)!.roles = ["read", "entry"]));
      // Another approver was added after the approval: giving approve now needs more than it was given
      config.approvalThresholds = { "test-noop": 3 };
      try {
        const gives = await approve(rootCookie, root, { action: "owner.roles", target: "x", params: { keyHash: people.owners.keyHash, roles: ["owners", "approve"] } });
        expect(gives.body.approval).to.include({ needed: 2, state: "pending" });
        expect((await approve(people.approve.cookie, people.approve.auth, { id: gives.body.approval.id })).body.approval.state).to.equal("approved");
        store().update((d) => {
          const o = d.owners.find((x) => x.keyHash === people.entry.keyHash)!;
          o.roles = ["read", "entry", "approve"];
          o.confirmedAt = new Date().toISOString();
        });
        const more = await applyAfterWindow(gives.body.approval.id, rootCookie);
        expect(more.status).to.equal(409);
        expect(more.body.error).to.include("now needs more approvals");
      } finally {
        config.approvalThresholds = {};
        store().update((d) => void (d.owners.find((x) => x.keyHash === people.entry.keyHash)!.roles = ["read", "entry"]));
      }
      // The target was removed on the host after the approval
      // Begun by the owners owner (the root owner has used its approvals for the hour) and granted by an approver
      const removal = await approve(people.owners.cookie, people.owners.auth, { action: "owner.remove", target: "x", params: { keyHash: people.none.keyHash } });
      expect((await approve(people.approve.cookie, people.approve.auth, { id: removal.body.approval.id })).body.approval.state).to.equal("approved");
      store().update((d) => void (d.owners = d.owners.filter((o) => o.keyHash !== people.none.keyHash)));
      const gone = await applyAfterWindow(removal.body.approval.id, people.owners.cookie);
      expect(gone.status).to.equal(409);
      expect(gone.body.error).to.include("no passkey owner has this key hash");
    });

    it("serves the Owners card's script, and the page loads it", async () => {
      const page = await call("/");
      expect(String(page.body)).to.include('<script src="owners.js" defer></script>').and.include('id="owners-card"');
      const script = await call("/owners.js");
      expect(script.status).to.equal(200);
      expect(script.headers["content-type"]).to.include("text/javascript");
    });

    it("tells the page each owner's roles in the sign-in state", async () => {
      const s = await call("/o/auth/state", { cookie: people.entry.cookie });
      expect(s.body.session.roles).to.deep.equal(["read", "entry"]);
    });
  });
});
