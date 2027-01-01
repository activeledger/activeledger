import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { createHash, randomBytes } from "crypto";
import { AuditLog } from "../packages/agent/src/audit";
import { AGENT_DEFAULTS, AgentConfig, HostAccess } from "../packages/agent/src/config";
import { OwnerRole } from "../packages/agent/src/auth";
import { PasskeyStore } from "../packages/agent/src/login";
import { OWNER_CANCEL_SECONDS } from "../packages/agent/src/approve";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer, POST_ROUTES, redactEntry } from "../packages/agent/src/server";
import { SoftAuthenticator } from "./helpers/soft-authenticator";
import { parseActionWindows } from "../packages/agent/src/windows";

const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

/** Owner changes on a node of its own, so the counts of people start from one claimed owner */
describe("Node agent owner chains", () => {
  let dir = "";
  let port = 0;
  let agent: AgentServer;
  let config: AgentConfig;
  let offset = 0;
  let calls = 0;
  const SECRET = randomBytes(24).toString("base64url");
  const a = new SoftAuthenticator("es256");
  let aCookie = "";
  let aHash = "";

  const freePort = (): Promise<number> =>
    new Promise((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as any).port;
        s.close(() => resolve(p));
      });
    });
  const call = (urlPath: string, opts: { body?: any; cookie?: string } = {}): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const headers: Record<string, string> = { host: `localhost:${port}`, origin: `http://localhost:${port}`, "x-forwarded-for": `203.0.113.${(++calls % 250) + 1}` };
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
  const storeFile = () => path.join(dir, "agent", "passkeys.json");
  const stored = (keyHash: string) => {
    const s = new PasskeyStore(storeFile());
    s.reload();
    return s.owners().find((o) => o.keyHash === keyHash);
  };
  const approve = async (cookie: string, auth: SoftAuthenticator, body: any) => {
    const begin = await call("/o/approve/begin", { body, cookie });
    if (begin.status !== 200) return begin;
    return call("/o/approve/finish", { body: { credential: auth.get(begin.body.publicKey) }, cookie });
  };
  /** Applies an approval after its cancel window */
  const apply = async (id: string, cookie: string) => {
    offset += 61_000;
    try {
      return await call("/o/approve/apply", { body: { id }, cookie });
    } finally {
      offset -= 61_000;
    }
  };
  const newAuth = () => {
    const x = new SoftAuthenticator("es256");
    x.origin = a.origin;
    x.rpId = "localhost";
    return x;
  };
  const join = async (code: string, auth: SoftAuthenticator) => {
    const begin = await call("/o/auth/invite/begin", { body: { code } });
    const r = await call("/o/auth/invite/finish", { body: { code, credential: auth.create(begin.body.publicKey) } });
    expect(r.status, JSON.stringify(r.body)).to.equal(200);
    return { auth, cookie: cookieOf(r), keyHash: r.body.keyHash as string };
  };
  /** An invite begun by `by`, granted by `grant` when given, and applied by `by` */
  const invite = async (by: { cookie: string; auth: SoftAuthenticator }, label: string, roles: OwnerRole[], grant?: { cookie: string; auth: SoftAuthenticator }) => {
    let r = await approve(by.cookie, by.auth, { action: "owner.invite", target: label, params: { roles } });
    if (grant) r = await approve(grant.cookie, grant.auth, { id: r.body.approval.id });
    expect(r.body.approval?.state, JSON.stringify(r.body)).to.equal("approved");
    const applied = await apply(r.body.approval.id, by.cookie);
    expect(applied.status, JSON.stringify(applied.body)).to.equal(200);
    return join(applied.body.inviteCode, newAuth());
  };

  beforeEach(async function () {
    this.timeout(20000);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-chains-"));
    port = await freePort();
    writePublicConfig({ build: 51300, dashboard: { enabled: true } }, path.join(dir, "owner", "config.public.json"));
    fs.writeFileSync(path.join(dir, ".PID"), JSON.stringify({ activeledger: process.pid }));
    a.origin = `http://localhost:${port}`;
    a.rpId = "localhost";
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
    };
    agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now: () => Date.now() + offset });
    await agent.listen();
    const begin = await call("/o/auth/claim/begin", { body: { secret: SECRET, label: "A" } });
    const finish = await call("/o/auth/claim/finish", { body: { secret: SECRET, credential: a.create(begin.body.publicKey) } });
    aCookie = cookieOf(finish);
    aHash = finish.body.keyHash;
  });

  afterEach(async () => {
    await agent.close();
  });

  it("keeps an invitee counted as the person who invited it when the owner between them is removed", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    // A invites X with the owners role only; X invites N with approve, which A grants
    const X = await invite(A, "X", ["owners"]);
    const N = await invite(X, "N", ["approve"], A);
    // The invite names the person X counts as, A, not X
    expect(stored(N.keyHash)).to.include({ invitedBy: aHash, confirmedAt: null });
    // As an older agent wrote it: N invited by X
    new PasskeyStore(storeFile()).update((d) => void (d.owners.find((o) => o.keyHash === N.keyHash)!.invitedBy = X.keyHash));

    const removal = await approve(A.cookie, A.auth, { action: "owner.remove", target: "X", params: { keyHash: X.keyHash } });
    expect(removal.body.approval.state).to.equal("approved");
    expect((await apply(removal.body.approval.id, A.cookie)).status).to.equal(200);
    expect(stored(X.keyHash)).to.equal(undefined);
    expect(stored(N.keyHash)).to.include({ invitedBy: aHash });

    // A and N are one person: a threshold of two cannot be begun
    config.approvalThresholds = { "test-noop": 2 };
    const two = await call("/o/approve/begin", { body: { action: "test-noop", target: "node" }, cookie: A.cookie });
    expect(two.status).to.equal(409);
    expect(two.body.error).to.include("this node has 1");
    // and N's grant does not make the two owners break-glass needs outside a window
    config.approvalThresholds = {};
    const today = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date().getUTCDay()];
    config.actionWindows = parseActionWindows({ timezone: "UTC", windows: [{ days: [today], hours: "00:00-00:01" }] });
    const glass = await call("/o/approve/begin", { body: { action: "test-noop", target: "node", breakGlass: true }, cookie: A.cookie });
    expect(glass.status).to.equal(409);
    expect(glass.body.error).to.include("this node has 1");
    config.actionWindows = undefined;
  });

  describe("open invites need their makers to hold owners", () => {
    type Person = { cookie: string; auth: SoftAuthenticator; keyHash: string };
    const A = (): Person => ({ cookie: aCookie, auth: a, keyHash: aHash });
    /** An open invite begun by `by`, granted by A, and run by `runner`; its code */
    const open = async (by: Person, runner: Person, label: string) => {
      let r = await approve(by.cookie, by.auth, { action: "owner.invite", target: label, params: { roles: ["read"] } });
      if (r.body.approval.state === "pending") r = await approve(aCookie, a, { id: r.body.approval.id });
      const applied = await apply(r.body.approval.id, runner.cookie);
      expect(applied.status, JSON.stringify(applied.body)).to.equal(200);
      return { id: r.body.approval.id as string, code: applied.body.inviteCode as string };
    };
    const begin = (code: string) => call("/o/auth/invite/begin", { body: { code } });
    const change = async (action: string, target: Person, params: object = {}) => {
      const r = await approve(aCookie, a, { action, target: "x", params: { keyHash: target.keyHash, ...params } });
      expect((await apply(r.body.approval.id, aCookie)).status).to.equal(200);
    };
    const revoked = () => AuditLog.verify(path.join(dir, "agent", "audit.jsonl")).entries.filter((e) => e.action === "invite.revoke").map((e) => String(e.detail).split(" ")[1]);
    const listed = async () => (await call("/o/owners", { cookie: aCookie })).body.invites.map((i: any) => i.id);

    it("revokes the invites an owner began or ran when that owner is removed, and keeps the others", async function () {
      this.timeout(20000);
      const X = await invite(A(), "X", ["owners"]);
      const began = await open(X, A(), "began");
      const ran = await open(A(), X, "ran");
      const other = await open(A(), A(), "other");
      // Begun before the removal and finished after it
      const auth = newAuth();
      const half = await begin(began.code);
      expect(half.status).to.equal(200);
      await change("owner.remove", X);
      expect(revoked()).to.have.members([began.id, ran.id]);
      expect(await listed()).to.deep.equal([other.id]);
      expect((await begin(began.code)).status).to.equal(403);
      expect((await begin(ran.code)).status).to.equal(403);
      expect((await call("/o/auth/invite/finish", { body: { code: began.code, credential: auth.create(half.body.publicKey) } })).status).to.equal(403);
      await join(other.code, newAuth());
    });

    it("revokes them when the owner loses the owners role, and not when another role changes", async function () {
      this.timeout(20000);
      const X = await invite(A(), "X", ["owners"]);
      const made = await open(X, X, "made");
      await change("owner.roles", X, { roles: ["owners", "entry"] });
      expect(revoked()).to.deep.equal([]);
      expect((await begin(made.code)).status).to.equal(200);
      await change("owner.roles", X, { roles: ["entry"] });
      expect(revoked()).to.deep.equal([made.id]);
      expect((await begin(made.code)).status).to.equal(403);
    });

    it("follows a change made on the host, and ends no invite while the store cannot be read", async function () {
      this.timeout(20000);
      const X = await invite(A(), "X", ["owners"]);
      const made = await open(X, X, "made");
      const other = await open(A(), A(), "other");
      const good = fs.readFileSync(storeFile());
      fs.writeFileSync(storeFile(), "{");
      expect((await begin(other.code)).status).to.equal(403);
      agent.login.sweep();
      expect(revoked()).to.deep.equal([]);
      fs.writeFileSync(storeFile(), good);
      new PasskeyStore(storeFile()).update((d) => void (d.owners = d.owners.filter((o) => o.keyHash !== X.keyHash)));
      expect((await begin(made.code)).status).to.equal(403);
      agent.login.sweep();
      expect(revoked()).to.deep.equal([made.id]);
      expect((await begin(other.code)).status).to.equal(200);
    });

    it("does not run an approved invite once the owner who began it no longer holds owners", async function () {
      this.timeout(20000);
      const X = await invite(A(), "X", ["owners"]);
      const r = await approve(X.cookie, X.auth, { action: "owner.invite", target: "late", params: { roles: ["read"] } });
      expect((await approve(aCookie, a, { id: r.body.approval.id })).body.approval.state).to.equal("approved");
      await change("owner.remove", X);
      const applied = await apply(r.body.approval.id, aCookie);
      expect(applied.status).to.equal(409);
      expect(applied.body.error).to.include("the owner who began this invite no longer has the owners role");
      expect(await listed()).to.deep.equal([]);
    });
  });

  it("passes the updater only the grants of owners who hold approve", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const U = await invite(A, "U", ["update"]);
    // A stand-in updater that keeps what it is sent
    const sent: any[] = [];
    const socket = path.join(dir, "update.sock");
    const updater = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/start") sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(req.url === "/start" ? 202 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url === "/start" ? { runId: "r1" } : {}));
      });
    });
    await new Promise<void>((resolve) => updater.listen(socket, resolve));
    config.updater = socket;
    try {
      // The update owner begins it (its grant counts for no one), A grants it
      const begun = await approve(U.cookie, U.auth, { action: "update", target: "engine 5.15.0", params: { component: "engine", version: "5.15.0", sha256: "c".repeat(64) } });
      expect(begun.body.approval, JSON.stringify(begun.body)).to.include({ state: "pending", needed: 1 });
      const granted = await approve(A.cookie, A.auth, { id: begun.body.approval.id });
      expect(granted.body.approval.state).to.equal("approved");
      expect(granted.body.approval.grants.map((g: any) => g.keyHash)).to.deep.equal([U.keyHash, aHash]);
      offset += 61_000;
      const started = await call("/o/updates/start", { body: { id: begun.body.approval.id }, cookie: U.cookie });
      offset -= 61_000;
      expect(started.status, JSON.stringify(started.body)).to.equal(202);
      expect(sent).to.have.length(1);
      expect(sent[0].approval.grants.map((g: any) => g.keyHash)).to.deep.equal([aHash]);
      expect(sent[0].approval.owners.map((o: any) => o.keyHash)).to.deep.equal([aHash]);
    } finally {
      config.updater = undefined as any;
      await new Promise((resolve) => updater.close(resolve));
    }
  });

  it("refuses an owner change that leaves fewer people with approve than an owner change needs", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const B = await invite(A, "B", ["approve"]);
    new PasskeyStore(storeFile()).update((d) => void (d.owners.find((o) => o.keyHash === B.keyHash)!.confirmedAt = new Date().toISOString()));
    config.approvalThresholds = { "owner.invite": 2 };
    try {
      for (const body of [
        { action: "owner.roles", target: "B", params: { keyHash: B.keyHash, roles: ["read"] } },
        { action: "owner.remove", target: "B", params: { keyHash: B.keyHash } },
      ]) {
        const r = await call("/o/approve/begin", { body, cookie: A.cookie });
        expect(r.status).to.equal(409);
        expect(r.body.error).to.equal("this would leave 1 person with the approve role, and an owner change needs 2");
      }
      // A change that keeps both approvers is not refused
      const keeps = await call("/o/approve/begin", { body: { action: "owner.roles", target: "B", params: { keyHash: B.keyHash, roles: ["approve", "update"] } }, cookie: A.cookie });
      expect(keeps.status, JSON.stringify(keeps.body)).to.equal(200);
    } finally {
      config.approvalThresholds = {};
    }
    // With no owner-change threshold above one, the same change can be begun
    expect((await call("/o/approve/begin", { body: { action: "owner.remove", target: "B", params: { keyHash: B.keyHash } }, cookie: A.cookie })).status).to.equal(200);
  });

  it("does not let the owner a removal or role change is about cancel it, and gives it a cancel window of at least ten seconds", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const R = await invite(A, "R", ["read", "entry"]);
    config.approvalCancelSeconds = 0;
    try {
      const change = await approve(A.cookie, A.auth, { action: "owner.roles", target: "R", params: { keyHash: R.keyHash, roles: ["read"] } });
      expect(change.body.approval.state).to.equal("approved");
      expect(Date.parse(change.body.approval.applyAfter) - Date.now()).to.be.within((OWNER_CANCEL_SECONDS - 2) * 1000, (OWNER_CANCEL_SECONDS + 2) * 1000);
      // The window is for the other owners: the owner it is about cannot veto it
      const own = await call("/o/approve/cancel", { body: { id: change.body.approval.id }, cookie: R.cookie });
      expect(own.status).to.equal(403);
      const removal = await approve(A.cookie, A.auth, { action: "owner.remove", target: "R", params: { keyHash: R.keyHash } });
      expect((await call("/o/approve/cancel", { body: { id: removal.body.approval.id }, cookie: R.cookie })).status).to.equal(403);
      // An action that is not an owner change keeps the configured window
      const noop = await approve(A.cookie, A.auth, { action: "test-noop", target: "node" });
      expect(Date.parse(noop.body.approval.applyAfter)).to.be.at.most(Date.now() + 1000);
    } finally {
      config.approvalCancelSeconds = AGENT_DEFAULTS.approvalCancelSeconds;
    }
  });

  it("names at least one role for every POST route that changes more than the caller's own session", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const R = await invite(A, "R", ["read"]);
    const removal = await approve(A.cookie, A.auth, { action: "owner.remove", target: "R", params: { keyHash: R.keyHash } });
    const id = removal.body.approval.id;
    const bodies = [undefined, {}, { id }, { id: "ap_unknown" }, { action: "owner.remove" }, { action: "nonsense" }, { credential: {} }];
    const routes = [...POST_ROUTES].filter((r) => !r.startsWith("/o/auth/"));
    expect(routes).to.include.members(["/o/approve/begin", "/o/approve/finish", "/o/approve/cancel", "/o/approve/apply", "/o/updates/start", "/o/owners/invite/revoke"]);
    for (const route of routes) for (const body of bodies) expect(agent.postPermission(route, body), `${route} ${JSON.stringify(body)}`).to.not.be.empty;
  });
  it("shows client addresses in the audit log in full only to owners with the owners role", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const R = await invite(A, "R", ["read", "approve", "update", "entry"]);
    const full = await call("/o/audit?limit=500", { cookie: A.cookie });
    const shown = await call("/o/audit?limit=500", { cookie: R.cookie });
    expect(full.body.addressesRedacted).to.equal(false);
    expect(shown.body.addressesRedacted).to.equal(true);
    const clients = (r: any) => r.body.entries.filter((e: any) => e.client).map((e: any) => e.client.address);
    expect(clients(full)).to.not.be.empty;
    expect(clients(full).every((x: string) => /^203\.0\.113\.\d+$/.test(x))).to.equal(true);
    expect(clients(shown)).to.have.length(clients(full).length);
    expect(clients(shown).every((x: string) => x === "203.0.x.x")).to.equal(true);
    // The owners view keeps full entries, with hashes and the head the page keeps
    expect(full.body.entries.every((e: any) => /^[0-9a-f]{64}$/.test(e.hash) && typeof e.prev === "string")).to.equal(true);
    expect(full.body.chain.head.hash).to.equal(full.body.entries.at(-1).hash);
    expect(full.body.chain.first).to.be.a("string");
    // The redacted view holds no hash at all (each would let the hidden end of an address be found by trying each value),
    // only the agent's own check
    expect(shown.body).to.include({ verifiedBy: "agent" });
    expect(shown.body.chain).to.deep.equal({ ok: true, count: shown.body.chain.count, breaks: [] });
    expect(Object.keys(shown.body.fullVerify.chain)).to.have.members(["ok", "count", "breaks"]);
    const text = JSON.stringify(shown.body);
    for (const e of full.body.entries) expect(text).to.not.include(e.hash);
    expect(text).to.not.match(/"(hash|prev|head|first)"/);
    expect(text).to.not.match(/203\.0\.113\./);
    // A refused.summary's addresses too
    const summary = { seq: 1, time: "", prev: "", hash: "h", owner: { keyHash: null }, action: "refused.summary", result: "summary", summary: { top: [{ reason: "x", key: null, address: "2001:db8:1:2::9", count: 3 }, { reason: "y", key: "k", address: null, count: 1 }], recentAddresses: ["198.51.100.7"] } } as any;
    expect(redactEntry(summary).summary).to.deep.include({ recentAddresses: ["198.51.x.x"] });
    expect((redactEntry(summary).summary as any).top.map((t: any) => t.address)).to.deep.equal(["2001:db8::/32", null]);
    expect(summary.summary.recentAddresses).to.deep.equal(["198.51.100.7"]);
  });

  it("says of an entry with a hidden address only whether it is the same in full as the one before it that is not a read", async function () {
    this.timeout(20000);
    const A = { cookie: aCookie, auth: a };
    const R = await invite(A, "R", ["read"]);
    const owner = { label: "", keyHash: null };
    const add = (address: string, over: any = {}) => agent.audit.append({ owner, action: "login.failed", result: 401, client: { address }, ...over } as any).seq;
    const read = () => agent.audit.append({ owner: { label: "A", keyHash: null }, action: "read", result: 200 } as any).seq;
    const one = add("203.0.113.9");
    read();
    const same = add("203.0.113.9");
    const other = add("203.0.113.10");
    const apart = add("203.0.113.9");
    const shown = async (query: string, seq: number) => (await call(`/o/audit?${query}`, { cookie: R.cookie })).body.entries.find((e: any) => e.seq === seq);
    for (const query of ["limit=500", "limit=500&events=1", `after=${one - 1}&limit=10`]) {
      const got = await Promise.all([one, same, other, apart].map((seq) => shown(query, seq)));
      expect(got.map((e) => e.repeat), query).to.deep.equal([false, true, false, false]);
      expect(got.map((e) => e.client.address)).to.deep.equal(Array(4).fill("203.0.x.x"));
      // The first and the last came from one address and are not adjacent: nothing but their place tells them apart, or links them
      const text = ({ seq, time, ...e }: any) => JSON.stringify(e);
      expect(text(got[3])).to.equal(text(got[0])).and.equal(text(got[2]));
    }
    // The first entry of a page is compared with the one before the page, however the page is asked for
    for (const [seq, repeat] of [[same, true], [other, false], [apart, false]] as const)
      for (const query of [`after=${seq - 1}&limit=1`, `before=${seq + 1}&limit=1`, `before=${seq + 1}&limit=1&events=1`]) expect((await shown(query, seq)).repeat, query).to.equal(repeat);
    // An owner who sees the addresses has them to compare
    const full = await call("/o/audit?limit=500", { cookie: A.cookie });
    expect(full.body.entries.some((e: any) => "repeat" in e)).to.equal(false);
    const entry = (over: any) => ({ seq: 1, time: "t", prev: "p", hash: "h", owner, action: "refused.summary", result: "summary", ...over }) as any;
    const summary = (address: string) => entry({ summary: { recentAddresses: [address] } });
    expect(redactEntry(summary("203.0.113.9"), { ...summary("203.0.113.9"), seq: 0, hash: "i" }).repeat).to.equal(true);
    expect(redactEntry(summary("203.0.113.9"), summary("203.0.113.10")).repeat).to.equal(false);
    // Nothing hidden, or a read (folded by what was read)
    expect(redactEntry(entry({}), entry({}))).to.not.have.property("repeat");
    expect(redactEntry(entry({ action: "read", client: { address: "203.0.113.9" } }))).to.not.have.property("repeat");
  });
});
