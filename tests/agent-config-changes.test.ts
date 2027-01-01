import { expect } from "chai";
import "mocha";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AGENT_DEFAULTS, AgentConfig, HostAccess, loginConfigRefusal } from "../packages/agent/src/config";
import { AuditLog } from "../packages/agent/src/audit";
import { OwnerRole } from "../packages/agent/src/auth";
import { PROPOSED_SETTINGS, readOps, votesFor } from "../packages/agent/src/configchanges";
import { PasskeyStore } from "../packages/agent/src/login";
import { writePublicConfig } from "../packages/agent/src/publicconfig";
import { AgentServer } from "../packages/agent/src/server";
import { EDITABLE, NEIGHBOURS_FILE, applyOps, configCommand, parseChange, writeConfigState } from "../packages/activeledger/src/cli/config";
import { fingerprint, readPublicKey, votesNeeded } from "../packages/activeledger/src/cli/configcheck";
import { SoftAuthenticator } from "./helpers/soft-authenticator";

const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };
const pem = (k: crypto.KeyObject) => k.export({ type: "spki", format: "pem" }).toString().trim();
const rsaKey = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const [OWN, LEEDS, YORK, HULL] = [rsaKey(), rsaKey(), rsaKey(), rsaKey()];
const rsa = (k: { publicKey: crypto.KeyObject }) => ({ type: "rsa", public: pem(k.publicKey) });
const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));
const HOUR = 3600_000;
const DEBUG = { op: "set", key: "debug", value: true };
const ADD_HULL = { op: "neighbour.add", host: "10.0.0.14", port: 5260, name: "hull", identity: rsa(HULL) };

describe("Node agent config changes", () => {
  describe("the operations", () => {
    it("reads and refuses what the config command does", () => {
      const ed = pem(crypto.generateKeyPairSync("ed25519").publicKey);
      const at = { host: "10.0.0.12", port: 5260 };
      const vectors: any[] = [
        [DEBUG], [ADD_HULL], [{ op: "neighbour.add", ...at }], [{ op: "neighbour.add", ...at, identity: null }],
        [{ op: "neighbour.key", ...at, identity: rsa(HULL), attest: { type: "ed25519", public: ed } }],
        [{ op: "neighbour.address", ...at, to: { host: "10.0.0.99", port: "5261" } }], [{ op: "neighbour.name", ...at, name: "a b" }], [{ op: "neighbour.remove", ...at }],
        [], Array(65).fill(DEBUG), [{ op: "nope" }], [{ op: "constructor" }], [{ op: "self", ...at }], [null], ["x"],
        [{ ...DEBUG, extra: 1 }], [{ ...DEBUG, value: 1 }], [{ op: "set", key: "chain.id", value: 7 }], [{ op: "set", key: "security.adminToken", value: "x" }], [{ op: "set", key: "build", value: 1 }],
        [{ op: "neighbour.add", host: "node.lan", port: 5260 }], [{ op: "neighbour.add", host: "::1", port: 5260 }], [{ op: "neighbour.add", host: "0.0.0.0", port: 5260 }],
        [{ op: "neighbour.add", ...at, port: 1 }], [{ op: "neighbour.add", ...at, port: 65535 }], [{ op: "neighbour.add", ...at, port: "05260" }], [{ op: "neighbour.add", ...at, port: 5260.5 }],
        [{ op: "neighbour.add", ...at, name: "" }], [{ op: "neighbour.add", ...at, name: "a\nb" }], [{ op: "neighbour.add", ...at, name: "x".repeat(65) }], [{ op: "neighbour.add", ...at, name: "\u202eabc" }],
        [{ op: "neighbour.add", ...at, attest: { type: "ed25519", public: ed } }], [{ op: "neighbour.key", ...at }], [{ op: "neighbour.key", ...at, identity: { type: "rsa", public: ed } }],
        [{ op: "neighbour.key", ...at, identity: { type: "rsa", public: LEEDS.privateKey.export({ type: "pkcs8", format: "pem" }).toString() } }], [{ op: "neighbour.key", ...at, identity: { ...rsa(HULL), more: 1 } }],
        [{ op: "neighbour.address", ...at }], [{ op: "neighbour.address", ...at, to: { host: "10.0.0.1" } }], [{ op: "neighbour.address", ...at, to: { host: "10.0.0.1", port: 5260, x: 1 } }], [{ op: "neighbour.name", ...at }],
      ];
      for (const ops of vectors) {
        const read = (f: () => any) => {
          try {
            return f();
          } catch {
            return "refused";
          }
        };
        const command = read(() => parseChange(JSON.stringify({ v: 1, kind: "activeledger.config-change", id: "cc_x", node: "a".repeat(64), base: "b".repeat(64), ops }), "approval").ops);
        expect(read(() => readOps(ops)), JSON.stringify(ops).slice(0, 120)).to.deep.equal(command);
      }
      expect(PROPOSED_SETTINGS).to.deep.equal([...EDITABLE.keys()].filter((k) => !EDITABLE.get(k)!.setupOnly));
      for (let n = 1; n <= 12; n++) for (const p of [51, 60, 67, 75, 100]) expect(votesFor(n, p)).to.equal(votesNeeded(n, p));
    });

    it("takes the changes folder only next to the passkey copy", () => {
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, configChanges: "agent-share/changes" })).to.equal(undefined);
      expect(loginConfigRefusal({ ...AGENT_DEFAULTS, configChanges: "elsewhere/changes" })).to.match(/next to the updaterPasskeys/);
    });
  });

  describe("HTTP", () => {
    let dir: string;
    let host: string;
    let port: number;
    let offset: number;
    let agent: AgentServer;
    let config: AgentConfig;
    const SECRET = "s".repeat(32);
    let people: Record<string, { auth: SoftAuthenticator; cookie: string; keyHash: string }>;

    const at = (f: string) => path.join(dir, f);
    const now = () => Date.now() + offset;
    const audit = () => AuditLog.verify(at("agent/audit.jsonl")).entries;
    const file = (id: string) => at(`agent-share/changes/${id}.json`);
    const call = (urlPath: string, who: string | undefined, body?: any): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        const text = body === undefined ? undefined : JSON.stringify(body);
        const headers: Record<string, string> = { host: `localhost:${port}`, origin: `http://localhost:${port}` };
        if (who) headers.cookie = people[who].cookie;
        if (text !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
        const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: text === undefined ? "GET" : "POST", headers, agent: false }, (res) => {
          let t = "";
          res.on("data", (c) => (t += c));
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(t), headers: res.headers }));
        });
        req.on("error", reject);
        req.end(text);
      });
    const cookieOf = (r: { headers: http.IncomingHttpHeaders }) => String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0];
    const newAuth = () => Object.assign(new SoftAuthenticator("es256"), { origin: `http://localhost:${port}`, rpId: "localhost" });
    const approve = async (who: string, body: any) => {
      const begin = await call("/o/approve/begin", who, body);
      return begin.status !== 200 ? begin : call("/o/approve/finish", who, { credential: people[who].auth.get(begin.body.publicKey) });
    };
    const view = async (who = "ann") => (await call("/o/neighbours", who)).body;
    const propose = async (ops: any[], who = "ann") => call("/o/config/propose", who, { base: (await view(who)).base, ops });
    const change = async (id: string) => (await view()).changes.find((c: any) => c.id === id);
    const start = async () => {
      agent = new AgentServer(config, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER, { now });
      await agent.listen();
    };
    /** The config command, as the node's user with this policy: every file here belongs to this test */
    const command = async (args: string[], pins: string[], deps: any = {}) => {
      const store = new PasskeyStore(at("agent-share/passkeys.json"));
      store.reload();
      const approvers = pins.map((w) => store.owners().find((o) => o.keyHash === people[w].keyHash)!).map((o) => ({ label: o.label, keyHash: o.keyHash, credentialId: o.credentials[0].id, publicKeyHash: ActiveCrypto.keyHash(o.credentials[0].publicPem) }));
      const policyFile = path.join(host, "config-policy.json");
      fs.writeFileSync(policyFile, JSON.stringify({ v: 1, approvals: { passkeys: at("agent-share/passkeys.json"), rpId: "localhost", origins: config.origins, approvers, thresholds: config.approvalThresholds, cancelSeconds: 0 } }));
      const stat = (f: string) => {
        const st = fs.lstatSync(f);
        return { uid: f.startsWith(at("agent-share")) ? 4242 : 0, mode: f.startsWith(at("agent-share")) ? st.mode : 0o755, dir: st.isDirectory(), link: st.isSymbolicLink() };
      };
      const access = { uid: () => process.getuid?.(), canWrite: () => false, exists: fs.existsSync, stat, lstat: (f: string) => (fs.existsSync(f) ? stat(f) : undefined), realpath: fs.realpathSync, uidOf: () => 4242 };
      const out: string[] = [];
      const log = (s: string) => void out.push(s);
      const code = await configCommand(args, { yes: true }, { dir, uid: () => process.getuid?.(), interactive: false, confirm: async () => false, out: { log, error: log }, policyFile, access, now, ...deps });
      return { code, text: out.join("\n") };
    };

    before(function () {
      if (process.geteuid?.() === 0) this.skip();
    });
    beforeEach(async function () {
      this.timeout(20000);
      offset = 0;
      people = {};
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-")));
      host = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-host-")));
      fs.mkdirSync(at("agent-share"), { mode: 0o755 });
      fs.writeFileSync(at(".identity"), JSON.stringify({ pub: { pkcs8pem: pem(OWN.publicKey) } }), { mode: 0o600 });
      const node = structuredClone(DEFAULTS);
      Object.assign(node, { host: "10.0.0.11:5260", dashboard: { enabled: true } });
      node.neighbourhood = [["10.0.0.11", OWN], ["10.0.0.12", LEEDS], ["10.0.0.13", YORK]].map(([h, k]: any) => ({ identity: rsa(k), host: h, port: "5260" }));
      fs.writeFileSync(at("config.json"), JSON.stringify(node, null, 2), { mode: 0o600 });
      writeConfigState(at("config.json"), at(".identity"), dir);
      port = await new Promise((resolve) => {
        const s = net.createServer().listen(0, "127.0.0.1", () => {
          const p = (s.address() as any).port;
          s.close(() => resolve(p));
        });
      });
      config = { ...AGENT_DEFAULTS, enabled: true, port, nodeDir: dir, node: "http://127.0.0.1:1", rpId: "localhost", origins: [`http://localhost:${port}`], claimHash: crypto.createHash("sha256").update(SECRET).digest("hex"), approvalCancelSeconds: 0, configChanges: "agent-share/changes", requestsPerSecond: 1000, requestBurst: 1000 };
      await start();
      const ann = newAuth();
      const begin = await call("/o/auth/claim/begin", undefined, { secret: SECRET, label: "Ann" });
      const done = await call("/o/auth/claim/finish", undefined, { secret: SECRET, credential: ann.create(begin.body.publicKey) });
      people.ann = { auth: ann, cookie: cookieOf(done), keyHash: done.body.keyHash };
    });
    afterEach(async () => {
      await agent.close();
      for (const d of [dir, host]) fs.rmSync(d, { recursive: true, force: true });
    });
    const invite = async (label: string, roles: OwnerRole[]) => {
      const r = await approve("ann", { action: "owner.invite", target: label, params: { roles } });
      const code = (await call("/o/approve/apply", "ann", { id: r.body.approval.id })).body.inviteCode;
      const auth = newAuth();
      const begin = await call("/o/auth/invite/begin", undefined, { code });
      const done = await call("/o/auth/invite/finish", undefined, { code, credential: auth.create(begin.body.publicKey) });
      people[label] = { auth, cookie: cookieOf(done), keyHash: done.body.keyHash };
      new PasskeyStore(at("agent/passkeys.json")).update((d) => void (d.owners.find((o) => o.keyHash === done.body.keyHash)!.confirmedAt = new Date().toISOString()));
    };

    it("proposes, approves, hands over, applies on the host and reports it in use, with no address in the audit log", async () => {
      const seen = await view();
      expect(seen).to.deep.include({ enabled: true, asserted: false, quorum: { nodes: 3, all: 3, needed: 2 } });
      expect(seen.neighbours.map((n: any) => [`${n.host}:${n.port}`, !!n.self])).to.deep.equal([["10.0.0.11:5260", true], ["10.0.0.12:5260", false], ["10.0.0.13:5260", false]]);
      const p = await propose([ADD_HULL]);
      expect(p.status, JSON.stringify(p.body)).to.equal(200);
      const id = p.body.id;
      expect(await change(id)).to.deep.include({ stage: "proposed", neighbours: true, after: { nodes: 4, all: 4, needed: 3 }, needed: 1 });
      expect((await change(id)).ops[0].identity).to.deep.equal({ type: "rsa", hash: fingerprint(readPublicKey(rsa(HULL))) });
      const a = await approve("ann", { action: "config.change", target: id, params: { neighbours: false } });
      expect(a.status, JSON.stringify(a.body)).to.equal(200);
      // Bound to the change the agent holds, not to what the page sent; a day to apply it, and a minute to cancel it
      expect(a.body.approval).to.deep.include({ target: id, sha256: p.body.sha256, params: { neighbours: true, counts: { "neighbour.add": 1 } }, node: fingerprint(readPublicKey(rsa(OWN))), cancelSeconds: 60 });
      expect(Date.parse(a.body.approval.expiresAt) - Date.parse(a.body.approval.issuedAt)).to.equal(24 * HOUR);
      expect((await change(id)).stage).to.equal("cancel window");
      expect(fs.statSync(file(id)).mode & 0o777).to.equal(0o644);
      expect(fs.statSync(path.dirname(file(id))).mode & 0o777).to.equal(0o755);
      expect((await command(["apply", id], ["ann"])).text).to.match(/owners can cancel until/);
      expect((await change(id)).refusal.code).to.equal("CANCEL_WINDOW");
      offset += 61_000;
      expect((await change(id)).stage).to.equal("ready to apply");
      const onHost = await call("/o/approve/apply", "ann", { id: a.body.approval.id });
      expect(onHost.status).to.equal(409);
      expect(onHost.body.error).to.include(`activeledger config apply ${id}`);
      const applied = await command(["apply", id], ["ann"]);
      expect(applied.code, applied.text).to.equal(0);
      const c = await change(id);
      expect(c).to.deep.include({ stage: "restart needed", refusal: null });
      expect(fs.existsSync(file(id))).to.equal(false);
      const starts = (when: number, base?: string) => {
        writeConfigState(at("config.json"), at(".identity"), dir, true);
        const s = JSON.parse(fs.readFileSync(at("owner/config.state.json"), "utf8"));
        s.started = { at: new Date(when).toISOString(), base: base ?? s.started.base };
        fs.writeFileSync(at("owner/config.state.json"), JSON.stringify(s));
      };
      starts(now() - 10 * 60_000);
      expect((await change(id)).stage).to.equal("restart needed");
      // A child process of the running node writes .PID again: that is not a start of the node
      fs.writeFileSync(at(".PID"), "{}");
      fs.utimesSync(at(".PID"), now() / 1000 + 5, now() / 1000 + 5);
      expect((await change(id)).stage).to.equal("restart needed");
      starts(now() + 5_000);
      expect((await change(id)).stage).to.equal("in use");
      await view();
      const entries = audit();
      const actions = entries.map((e) => e.action).filter((x) => x.startsWith("config.") || x === "approval.use");
      expect(actions).to.deep.equal(["config.view", "config.propose", "config.queued", "config.refused", "config.applied", "approval.use", "config.in-use"]);
      expect(entries.find((e) => e.action === "config.applied")!.detail).to.match(/source approval, base [0-9a-f]{12} to [0-9a-f]{12}, backup /);
      expect(fs.readFileSync(at("agent/audit.jsonl"), "utf8")).to.not.match(/10\.0\.0\./);
      const pending = await call("/o/approve/pending", "ann");
      expect(JSON.stringify(pending.body)).to.not.match(/10\.0\.0\./);
    });

    it("takes every change applied before a start of the node out of \"restart needed\"", async () => {
      const apply = async (op: any) => {
        const { id } = (await propose([op])).body;
        await approve("ann", { action: "config.change", target: id });
        const r = await command(["apply", id], ["ann"]);
        expect(r.code, r.text).to.equal(0);
        expect((await change(id)).stage).to.equal("restart needed");
        offset += 1000;
        return id;
      };
      const starts = () => {
        writeConfigState(at("config.json"), at(".identity"), dir, true);
        const s = JSON.parse(fs.readFileSync(at("owner/config.state.json"), "utf8"));
        s.started.at = new Date(now()).toISOString();
        fs.writeFileSync(at("owner/config.state.json"), JSON.stringify(s));
        offset += 1000;
      };
      const first = await apply(DEBUG);
      const second = await apply({ op: "set", key: "catchUp", value: false });
      starts();
      expect([(await change(first)).stage, (await change(second)).stage]).to.deep.equal(["in use", "in use"]);
      // Rolled back on the host before the restart: nothing waits for one, and it is not in use
      const third = await apply({ ...DEBUG, value: false });
      expect((await command(["rollback"], ["ann"])).code).to.equal(0);
      expect((await change(third)).stage).to.equal("restart needed");
      starts();
      expect((await change(third)).stage).to.equal("superseded");
      // Rolled back, then another change applied, and one start: only the one made on what was there is in use
      const fourth = await apply({ ...DEBUG, value: false });
      expect((await command(["rollback"], ["ann"])).code).to.equal(0);
      const fifth = await apply({ op: "set", key: "catchUp", value: true });
      starts();
      expect([(await change(fourth)).stage, (await change(fifth)).stage]).to.deep.equal(["superseded", "in use"]);
      const entries = audit().filter((e) => e.action === "config.in-use").map((e) => [e.detail, e.result]);
      expect(entries).to.deep.equal([[first, "ok"], [second, "ok"], [third, "superseded"], [fourth, "superseded"], [fifth, "ok"]]);
    });

    it("keeps a change and its approval over a restart of the agent", async () => {
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      await agent.close();
      const written = fs.readFileSync(file(id), "utf8");
      await start();
      // Sessions end with the agent
      const login = await call("/o/auth/login/begin", undefined, {});
      people.ann.cookie = cookieOf(await call("/o/auth/login/finish", undefined, { credential: people.ann.auth.get(login.body.publicKey) }));
      expect((await change(id)).stage).to.equal("ready to apply");
      expect(fs.readFileSync(file(id), "utf8")).to.equal(written);
      expect(fs.statSync(at("agent/config-changes.json")).mode & 0o777).to.equal(0o600);
      expect((await command(["apply"], ["ann"])).code).to.equal(0);
      expect((await change(id)).stage).to.equal("restart needed");
    });

    describe("a draft, as the page makes one", () => {
      const draft = async (who = "ann") => call("/o/config/propose", who, { base: (await view(who)).base, ops: [DEBUG], draft: true });
      const target = (id: string) => ({ action: "config.change", target: id });
      beforeEach(() => invite("raj", ["read", "config", "approve"]));

      it("is seen and approved by its proposer only, and leaves nothing when it is cancelled", async () => {
        const { id } = (await draft()).body;
        expect(await change(id)).to.deep.include({ stage: "proposed", draft: true });
        expect((await view("raj")).changes).to.deep.equal([]);
        expect((await approve("raj", target(id))).status).to.equal(400);
        expect((await call("/o/config/cancel", "raj", { id })).status).to.equal(404);
        expect((await call("/o/config/propose", "raj", { id })).status).to.equal(404);
        // The proposer asked for a challenge, then cancelled before it was answered
        const begin = await call("/o/approve/begin", "ann", target(id));
        expect((await call("/o/config/cancel", "ann", { id })).status).to.equal(200);
        const late = await call("/o/approve/finish", "ann", { credential: people.ann.auth.get(begin.body.publicKey) });
        expect(late.status).to.equal(409);
        expect((await view()).changes).to.deep.equal([]);
        expect((await call("/o/approve/pending", "ann")).body.approvals.filter((a: any) => a.action === "config.change")).to.deep.equal([]);
        expect(audit().filter((e) => e.action === "config.propose").map((e) => e.result)).to.deep.equal(["draft", "cancelled"]);
      });

      it("is open to every owner once its proposer approves it, bound to the same id and hash", async () => {
        const made = (await draft()).body;
        const a = await approve("ann", target(made.id));
        expect(a.body.approval).to.include({ target: made.id, sha256: made.sha256, state: "approved" });
        expect((await view("raj")).changes[0]).to.include({ id: made.id, draft: false, stage: "ready to apply" });
        expect(fs.existsSync(file(made.id))).to.equal(true);
      });

      it("is open to every owner once its proposer leaves it to them", async () => {
        const made = (await draft()).body;
        expect((await call("/o/config/propose", "ann", { id: made.id })).body).to.include({ id: made.id, sha256: made.sha256 });
        expect((await call("/o/config/propose", "ann", { id: made.id })).status).to.equal(404);
        expect((await approve("raj", target(made.id))).body.approval.state).to.equal("approved");
      });

      it("does not count toward the open changes, and cannot be opened past their limit", async () => {
        expect((await draft("raj")).status).to.equal(200);
        for (let i = 0; i < 7; i++) expect((await propose([DEBUG])).status).to.equal(200);
        const { id } = (await draft()).body;
        expect((await propose([DEBUG], "raj")).status).to.equal(200);
        expect((await approve("ann", target(id))).body.error).to.match(/8 changes are already open/);
        expect((await call("/o/config/propose", "ann", { id })).status).to.equal(409);
        expect((await call("/o/config/cancel", "ann", { id })).status).to.equal(200);
      });

      it("ends when its page was closed: by the owner's next one, after ten minutes, and at a restart", async () => {
        const first = (await draft()).body.id;
        const second = (await draft()).body.id;
        expect((await view()).changes.map((c: any) => c.id)).to.deep.equal([second]);
        expect(first).to.not.equal(second);
        offset += 10 * 60_000 + 1000;
        agent.changes.tick();
        expect((agent.changes as any).stored.changes).to.deep.equal([]);
        await draft();
        await agent.close();
        await start();
        expect((agent.changes as any).stored.changes).to.deep.equal([]);
      });
    });

    it("withdraws the file when an owner cancels, either way, and when the approval expires", async () => {
      for (const how of ["/o/config/cancel", "/o/approve/cancel", "expire"]) {
        const { id } = (await propose([DEBUG])).body;
        const a = await approve("ann", { action: "config.change", target: id });
        expect(fs.existsSync(file(id)), how).to.equal(true);
        if (how === "expire") offset += 24 * HOUR + 1000;
        else expect((await call(how, "ann", { id: how === "/o/config/cancel" ? id : a.body.approval.id })).status).to.equal(200);
        if (how === "expire") agent.changes.tick();
        expect(fs.existsSync(file(id)), how).to.equal(false);
        if (how !== "expire") expect((await change(id)).stage, how).to.equal("cancelled");
        expect((await approve("ann", { action: "config.change", target: id })).status, how).to.not.equal(200);
      }
    });

    const setRoles = (who: string, roles: OwnerRole[]) => new PasskeyStore(at("agent/passkeys.json")).update((d) => void (d.owners.find((o) => o.keyHash === people[who].keyHash)!.roles = roles));

    it("counts only owners who are shown the change: approve and config together", async () => {
      await invite("raj", ["read", "approve"]);
      config.approvalThresholds = { update: 2 };
      const { id } = (await propose([ADD_HULL])).body;
      // Two approvers, so two owners are needed; one of them is not shown the change
      expect((await approve("ann", { action: "config.change", target: id })).body.error).to.match(/needs 2 owners with the approve and config roles; this node has 1/);
      setRoles("raj", ["read", "config", "approve"]);
      const first = await approve("ann", { action: "config.change", target: id });
      expect(first.body.approval.state).to.equal("pending");
      setRoles("raj", ["read", "approve"]);
      expect((await approve("raj", { id: first.body.approval.id })).status).to.equal(403);
      setRoles("raj", ["read", "config"]);
      expect((await approve("raj", { id: first.body.approval.id })).status).to.equal(403);
      setRoles("raj", ["read", "config", "approve"]);
      expect((await approve("raj", { id: first.body.approval.id })).body.approval.state).to.equal("approved");
      expect(fs.existsSync(file(id))).to.equal(true);
      setRoles("raj", ["read", "approve"]);
      expect(await change(id)).to.deep.include({ stage: "cancelled" });
      expect((await change(id)).refusal.reason).to.match(/approve or config role: propose the change again/);
      expect(fs.existsSync(file(id))).to.equal(false);
    });

    it("hands nothing to the host while the audit log's chain is broken, and ends what was approved", async () => {
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      const waiting = (await propose([DEBUG])).body.id;
      expect(fs.existsSync(file(id))).to.equal(true);
      const log = fs.readFileSync(at("agent/audit.jsonl"), "utf8");
      fs.writeFileSync(at("agent/audit.jsonl"), log.replace('"config.propose"', '"config.prop0se"'));
      agent.changes.tick();
      expect(fs.existsSync(file(id))).to.equal(false);
      expect(await change(id)).to.deep.include({ stage: "cancelled" });
      expect((await change(id)).refusal.reason).to.match(/chain is broken: propose the change again/);
      expect((await approve("ann", { action: "config.change", target: waiting })).status).to.equal(423);
      expect((await change(waiting)).stage).to.equal("proposed");
      expect((await command(["apply", id], ["ann"])).code).to.not.equal(0);
    });

    /** As on a full disk: neither the audit log nor the store of changes can be written */
    const full = async (work: () => Promise<any>) => {
      const log = (agent as any).audit;
      const append = log.append;
      const changes = agent.changes as any;
      const save = changes.save;
      log.append = changes.save = () => {
        throw new Error("ENOSPC");
      };
      try {
        await work();
      } finally {
        log.append = append;
        changes.save = save;
      }
    };

    it("takes a change back from the host first, also when nothing can be written", async () => {
      for (const how of ["/o/config/cancel", "/o/approve/cancel", "expire", "removed"]) {
        if (how === "removed") {
          await invite("raj", ["config", "approve"]);
          config.approvalThresholds = { "config.change": 2 };
        }
        const { id } = (await propose([DEBUG])).body;
        const a = await approve("ann", { action: "config.change", target: id });
        if (how === "removed") await approve("raj", { id: a.body.approval.id });
        expect(fs.existsSync(file(id)), how).to.equal(true);
        await full(async () => {
          if (how === "expire") offset += 24 * HOUR + 1000;
          if (how === "removed") new PasskeyStore(at("agent/passkeys.json")).update((d) => void (d.owners = d.owners.filter((o) => o.keyHash !== people.raj.keyHash)));
          if (how.startsWith("/")) await call(how, "ann", { id: how === "/o/config/cancel" ? id : a.body.approval.id });
          else expect(() => agent.changes.tick()).to.throw();
          expect(fs.existsSync(file(id)), how).to.equal(false);
        });
        agent.changes.tick();
        expect(fs.existsSync(file(id)), how).to.equal(false);
        if (how === "expire") {
          const login = await call("/o/auth/login/begin", undefined, {});
          people.ann.cookie = cookieOf(await call("/o/auth/login/finish", undefined, { credential: people.ann.auth.get(login.body.publicKey) }));
        }
        expect((await change(id)).stage, how).to.equal(how === "expire" ? "expired" : "cancelled");
      }
    });

    it("does not hand a change over again after a restart when it was taken back and that was not saved", async () => {
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      const saved = fs.readFileSync(at("agent/config-changes.json"), "utf8");
      await call("/o/config/cancel", "ann", { id });
      await agent.close();
      fs.writeFileSync(at("agent/config-changes.json"), saved, { mode: 0o600 });
      await start();
      agent.changes.tick();
      expect(fs.existsSync(file(id))).to.equal(false);
      expect((agent.changes as any).stored.changes[0].state).to.equal("cancelled");
    });

    it("shows a change the host applied as applied, also when it expired or was cancelled before the result was read", async () => {
      for (const how of ["expire", "/o/config/cancel", "/o/approve/cancel", "after"]) {
        const value = ["expire", "/o/approve/cancel"].includes(how);
        const { id } = (await propose([{ ...DEBUG, value }])).body;
        const a = await approve("ann", { action: "config.change", target: id });
        const r = await command(["apply", id], ["ann"]);
        expect(r.code, r.text).to.equal(0);
        const result = at(`owner/changes/${id}.json`);
        const text = fs.readFileSync(result, "utf8");
        if (how === "after") {
          // The result is there only after the cancellation
          fs.rmSync(result);
          expect((await call("/o/config/cancel", "ann", { id })).status).to.equal(200);
          expect((await change(id)).stage).to.equal("cancelled");
          fs.writeFileSync(result, text);
        } else if (how === "expire") {
          offset += 24 * HOUR + 1000;
          agent.changes.tick();
          const login = await call("/o/auth/login/begin", undefined, {});
          people.ann.cookie = cookieOf(await call("/o/auth/login/finish", undefined, { credential: people.ann.auth.get(login.body.publicKey) }));
        } else {
          const c = await call(how, "ann", { id: how === "/o/config/cancel" ? id : a.body.approval.id });
          if (how === "/o/config/cancel") expect(c.body.error).to.match(/already reported this change as applied/);
        }
        expect((await change(id)).stage, how).to.equal("restart needed");
      }
      // Another change's result under this id is not taken for it
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      fs.writeFileSync(at(`owner/changes/${id}.json`), JSON.stringify({ v: 1, id, source: "approval", outcome: "applied", sha256: "0".repeat(64), at: new Date(now()).toISOString(), needs: "none" }));
      expect((await change(id)).stage).to.equal("ready to apply");
    });

    it("takes a new proposal after the config was edited by hand and the host refused one made before", async () => {
      const first = (await propose([DEBUG])).body.id;
      await approve("ann", { action: "config.change", target: first });
      const node = JSON.parse(fs.readFileSync(at("config.json"), "utf8"));
      node.neighbourhood.pop();
      fs.writeFileSync(at("config.json"), JSON.stringify(node, null, 2));
      expect((await command(["apply", first], ["ann"])).text).to.match(/config changed since/);
      expect((await change(first)).stage).to.equal("refused");
      const second = (await propose([DEBUG])).body.id;
      await approve("ann", { action: "config.change", target: second });
      const r = await command(["apply", second], ["ann"]);
      expect(r.code, r.text).to.equal(0);
    });

    it("counts in \"N of M owners\" only the owners whose approval counts", async () => {
      await invite("raj", ["config"]);
      await invite("eve", ["config", "approve"]);
      config.approvalThresholds = { "config.change": 2 };
      const { id } = (await propose([DEBUG])).body;
      const a = await approve("raj", { action: "config.change", target: id });
      expect(a.status, JSON.stringify(a.body)).to.equal(200);
      expect(await change(id)).to.deep.include({ stage: "waiting for owners", needed: 2, approved: 0, owners: [] });
      expect((await call("/o/approve/pending", "ann")).body.approvals.find((x: any) => x.target === id)).to.deep.include({ people: 0 });
      await approve("ann", { id: a.body.approval.id });
      expect(await change(id)).to.deep.include({ approved: 1, owners: [{ label: "Ann", keyHash: people.ann.keyHash }] });
    });

    it("needs the most owners any action does for the nodes, and one for a setting; one open approval for a change", async () => {
      await invite("raj", ["config", "approve"]);
      config.approvalThresholds = { update: 2 };
      const nodes = (await propose([ADD_HULL])).body.id;
      const first = await approve("ann", { action: "config.change", target: nodes });
      expect(first.body.approval).to.include({ state: "pending", needed: 2 });
      expect(fs.existsSync(file(nodes))).to.equal(false);
      expect((await approve("ann", { action: "config.change", target: nodes })).body.error).to.match(/already has an open approval/);
      const second = await approve("raj", { id: first.body.approval.id });
      expect(second.body.approval.state).to.equal("approved");
      offset += 61_000;
      expect((await command(["apply", nodes], ["ann", "raj"], { now: () => now() - 60_500 })).text).to.match(/owners can cancel until/);
      const r = await command(["apply", nodes], ["ann", "raj"]);
      expect(r.code, r.text).to.equal(0);
      const setting = (await propose([DEBUG])).body.id;
      expect((await approve("ann", { action: "config.change", target: setting })).body.approval).to.include({ state: "approved", needed: 1 });
    });

    it("ends a change whose approver was removed: the host would not take that approval again", async () => {
      await invite("raj", ["config", "approve"]);
      config.approvalThresholds = { "config.change": 2 };
      const { id } = (await propose([DEBUG])).body;
      const a = await approve("ann", { action: "config.change", target: id });
      await approve("raj", { id: a.body.approval.id });
      expect(fs.existsSync(file(id))).to.equal(true);
      new PasskeyStore(at("agent/passkeys.json")).update((d) => void (d.owners = d.owners.filter((o) => o.keyHash !== people.raj.keyHash)));
      expect(await change(id)).to.deep.include({ stage: "cancelled" });
      expect((await change(id)).refusal.reason).to.match(/removed: propose the change again/);
      expect(fs.existsSync(file(id))).to.equal(false);
    });

    it("refuses what does not fit the node's list, another base, and too many open changes", async () => {
      const at12 = { host: "10.0.0.12", port: 5260 };
      const bad: [any[], RegExp][] = [
        [[{ op: "neighbour.add", ...at12 }], /already listed/],
        [[{ op: "neighbour.remove", host: "10.0.0.99", port: 5260 }], /not listed/],
        [[{ op: "neighbour.remove", host: "10.0.0.11", port: 5260 }], /this node/],
        [[{ op: "neighbour.key", host: "10.0.0.11", port: 5260, identity: rsa(HULL) }], /this node/],
        [[{ op: "neighbour.name", host: "10.0.0.11", port: 5260, name: "me" }], /this node/],
        [[{ op: "neighbour.address", ...at12, to: { host: "10.0.0.13", port: 5260 } }], /already listed/],
        [[{ op: "neighbour.remove", ...at12 }, { op: "neighbour.remove", host: "10.0.0.13", port: 5260 }], /only this node/],
        [[{ op: "set", key: "host", value: true }], /cannot be changed from the dashboard/],
      ];
      const node0 = { config: JSON.parse(fs.readFileSync(at("config.json"), "utf8")), neighbours: { v: 1 as const, names: {}, pending: [] } };
      for (const [ops, why] of bad) {
        const r = await propose(ops);
        expect(r.status).to.equal(400);
        expect(r.body.error).to.match(why);
        // The command refuses each of them as well
        const text = JSON.stringify({ v: 1, kind: "activeledger.config-change", id: "cc_x", node: "a".repeat(64), base: "b".repeat(64), ops });
        expect(() => applyOps(node0, parseChange(text, "approval"), "approval", readPublicKey(rsa(OWN))), text).to.throw();
      }
      expect((await call("/o/config/propose", "ann", { base: "0".repeat(64), ops: [DEBUG] })).status).to.equal(409);
      for (let i = 0; i < 8; i++) expect((await propose([DEBUG])).status).to.equal(200);
      expect((await propose([DEBUG])).body.error).to.match(/8 changes are already open/);
      const node = JSON.parse(fs.readFileSync(at("config.json"), "utf8"));
      delete node.neighbourhood;
      fs.writeFileSync(at("config.json"), JSON.stringify({ ...node, network: "abc" }));
      writeConfigState(at("config.json"), at(".identity"), dir);
      const s = await view();
      expect(s).to.deep.include({ asserted: true, neighbours: [], quorum: null });
      expect((await propose([ADD_HULL])).body.error).to.match(/on the ledger/);
      expect(s.changes.every((c: any) => c.outdated)).to.equal(true);
    });

    it("shows the addresses only to an owner with the config role, and logs each session's first look", async () => {
      await invite("raj", ["approve", "update", "owners", "entry"]);
      const r = await call("/o/neighbours", "raj");
      expect(r.status).to.equal(403);
      expect(JSON.stringify(r.body)).to.not.match(/10\.0\.0\./);
      for (let i = 0; i < 3; i++) await view();
      expect(audit().filter((e) => e.action === "config.view")).to.have.length(1);
    });

    it("names the nodes in Connections for every owner, with their addresses for the config role only, and marks this node", async () => {
      await invite("raj", ["read"]);
      const ref = (h: string) => ActiveCrypto.Hash.getHash(`${h}5260`, "sha1");
      const neighbours = Object.fromEntries(["10.0.0.11", "10.0.0.12", "10.0.0.13"].map((h) => [ref(h), { isHome: true, peer: h.endsWith("11") ? undefined : { version: "5.20.0", build: 51360 } }]));
      const status = { status: 4, reference: ref("10.0.0.11"), node: { version: "5.20.2", build: 51360 }, neighbourhood: { neighbours } };
      (agent.collect as any).node = { get: async () => status, readAt: Date.now() };
      const s = JSON.parse(fs.readFileSync(at("owner/config.state.json"), "utf8"));
      s.neighbours[0].name = "York";
      s.neighbours[1].name = "old 10.0.0.12";
      fs.writeFileSync(at("owner/config.state.json"), JSON.stringify(s));
      const rows = async (who: string) => (await call("/o/connections", who)).body.neighbours;
      const raj = await rows("raj");
      expect(raj.map((n: any) => [n.self, n.name, n.version])).to.deep.equal([[true, "York", "5.20.2"], [false, null, "5.20.0"], [false, null, "5.20.0"]]);
      expect(JSON.stringify(raj)).to.not.match(/10\.0\.0\./);
      expect(audit().filter((e) => e.action === "config.view")).to.have.length(0);
      for (let i = 0; i < 2; i++) expect((await rows("ann")).map((n: any) => [n.name, n.address])).to.deep.equal([["York", "10.0.0.11:5260"], ["old 10.0.0.12", "10.0.0.12:5260"], [null, "10.0.0.13:5260"]]);
      // One entry for the session's first look, here or on the Network tab
      expect(audit().filter((e) => e.action === "config.view").map((e) => [e.owner.label, e.request.path])).to.deep.equal([["Ann", "/o/connections"]]);
      await view();
      expect(audit().filter((e) => e.action === "config.view")).to.have.length(1);
      // A node that has not said what it lists: the references, as before
      fs.rmSync(at("owner/config.state.json"));
      expect((await rows("ann")).map((n: any) => [n.name, n.address])).to.deep.equal([[null, undefined], [null, undefined], [null, undefined]]);
    });

    it("says a node has no P2P connection only once it has been down for 10 seconds, as Status does", async () => {
      const ref = ActiveCrypto.Hash.getHash("10.0.0.125260", "sha1");
      const status = { status: 4, neighbourhood: { neighbours: { [ref]: { isHome: true, state: "home", p2p: "disconnected" } } } };
      (agent.collect as any).node = { get: async () => status, readAt: Date.now() };
      const leeds = async () => (await view()).neighbours.find((n: any) => n.host === "10.0.0.12");
      const now = Date.now();
      agent.collect.p2pDown.note(status, now - 9000);
      agent.collect.p2pDown.note(status, now);
      expect(await leeds()).to.include({ home: true, p2p: "disconnected", p2pDown: false });
      agent.collect.p2pDown.note(status, now + 1000);
      expect(await leeds()).to.include({ home: true, p2p: "disconnected", p2pDown: true });
    });

    it("gives every owner the config view, its addresses to the config role only, and an older node's file as before", async () => {
      await invite("raj", ["read"]);
      const file = at("owner/config.public.json");
      const node = { build: 51360, chain: { id: 7 }, consensus: { reached: 60 }, neighbourhood: [{ host: "10.0.0.11", port: 5260 }], security: { namespace: { myorg: { allowHttp: ["rates.internal:80"] } } }, dashboard: { enabled: true } };
      writePublicConfig(node, file);
      const raj = (await call("/o/config", "raj")).body;
      expect(raj.view.code).to.match(/^[0-9a-f]{64}$/);
      expect(raj.view.rows.find((r: any) => r.id === "security.namespace.myorg.allowHttp").value).to.equal(1);
      expect(JSON.stringify(raj)).to.not.match(/10\.0\.0\.|rates\.internal|addresses/);
      expect(audit().filter((e) => e.action === "config.view")).to.have.length(0);
      const ann = (await call("/o/config", "ann")).body;
      expect(ann.view.code).to.equal(raj.view.code);
      expect(ann.view.addresses).to.deep.equal({ lists: { "security.namespace.myorg.allowHttp": ["rates.internal:80"] }, nodes: [{ key: "unreadable key", address: "10.0.0.11:5260" }] });
      expect(audit().filter((e) => e.action === "config.view")).to.have.length(1);
      // The name goes into a report, so not one that is an address
      for (const [name, given] of [["York", "York"], ["10.0.0.11", ""], ["york:5260", ""], ["york.internal", ""], ["", ""]]) {
        config.name = name;
        expect((await call("/o/config", "raj")).body.reportName).to.equal(given);
      }
      // Addresses of another config than the one shown are left out
      const beside = at("owner/config.addresses.json");
      const kept = fs.readFileSync(beside, "utf8");
      fs.writeFileSync(beside, JSON.stringify({ ...JSON.parse(kept), code: "0".repeat(64) }));
      const unread = (await call("/o/config", "ann")).body;
      expect(unread.view).to.not.have.property("addresses");
      expect(unread.addressesUnread).to.equal(true);
      expect((await call("/o/config", "raj")).body).to.not.have.property("addressesUnread");
      fs.writeFileSync(beside, kept);
      const { view, ...older } = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify(older));
      const old = (await call("/o/config", "ann")).body;
      expect(old).to.not.have.property("view");
      expect(old.fingerprint).to.equal(raj.fingerprint);
      // Its settings are on the ledger, and not read yet
      writePublicConfig({ ...node, network: "abc@1", neighbourhood: undefined }, file);
      expect((await call("/o/config", "ann")).body.view).to.equal(null);
    });

    it("gives an owner's passkeys with what the host needs to pin them, as the approver-pin command prints it", async () => {
      const r = (await call("/o/owners", "ann")).body;
      expect(r.passkeysCopy).to.equal(at("agent-share/passkeys.json"));
      const store = new PasskeyStore(at("agent-share/passkeys.json"));
      store.reload();
      const c = store.owners()[0].credentials[0];
      expect(r.owners[0].credentials).to.have.length(1);
      expect(r.owners[0].credentials[0]).to.include({ id: c.id, publicKeyHash: ActiveCrypto.keyHash(c.publicPem), created: c.created });
      // The owners role is enough: no config role is needed for it
      await invite("olga", ["read", "owners"]);
      const olga = (await call("/o/owners", "olga")).body;
      expect(olga.owners.find((o: any) => o.label === r.owners[0].label).credentials[0].publicKeyHash).to.equal(ActiveCrypto.keyHash(c.publicPem));
      expect(olga.passkeysCopy).to.equal(r.passkeysCopy);
      config.configChanges = "";
      expect((await call("/o/owners", "ann")).body.passkeysCopy).to.equal(null);
    });

    it("takes up a refusal and changes made on the host, each once, and a bounded number of them", async () => {
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      for (let i = 0; i < 3; i++) {
        await command(["apply", id], []);
        await view();
      }
      expect((await change(id)).refusal.code).to.equal("POLICY");
      expect((await change(id)).stage).to.equal("ready to apply");
      expect(audit().filter((e) => e.action === "config.refused")).to.have.length(1);
      const result = (n: number) => ({ v: 1, id: `cc_host-${n}`, source: "local", outcome: "applied", at: new Date().toISOString(), needs: "none" });
      for (let n = 0; n < 40; n++) fs.writeFileSync(at(`owner/changes/cc_host-${n}.json`), JSON.stringify(result(n)));
      await view();
      await view();
      expect(audit().filter((e) => e.action === "config.applied")).to.have.length(30);
      offset += HOUR;
      agent.changes.tick();
      expect(audit().filter((e) => e.action === "config.applied")).to.have.length(40);
    });

    it("says so, and writes nothing, when the shared folder is not the agent's alone to write", async () => {
      fs.chmodSync(at("agent-share"), 0o777);
      const { id } = (await propose([DEBUG])).body;
      await approve("ann", { action: "config.change", target: id });
      expect((await view()).problem).to.match(/writable by group or others/);
      expect(fs.existsSync(file(id))).to.equal(false);
      fs.chmodSync(at("agent-share"), 0o755);
      expect((await view()).problem).to.equal(null);
      expect(fs.existsSync(file(id))).to.equal(true);
    });

    it("is off without configChanges, and says why without the node's state file", async () => {
      fs.rmSync(at("owner/config.state.json"));
      expect((await view()).reason).to.match(/dashboard\.enabled/);
      expect((await call("/o/config/propose", "ann", { ops: [DEBUG] })).status).to.equal(409);
      config.configChanges = "";
      expect(await view()).to.deep.include({ enabled: false });
      expect((await call("/o/config/propose", "ann", { ops: [DEBUG] })).status).to.equal(404);
      expect((await call("/o/approve/begin", "ann", { action: "config.change", target: "cc_x" })).status).to.equal(400);
    });
  });
});
