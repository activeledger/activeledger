import { expect } from "chai";
import "mocha";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { BACKUP_DIR, ConfigDeps, NEIGHBOURS_FILE, NEVER_EDITABLE, RESULTS_DIR, STATE_FILE, configCommand, editableBase, parseChange, writeConfigState } from "../packages/activeledger/src/cli/config";
import { fingerprint, readPublicKey } from "../packages/activeledger/src/cli/configcheck";
import { SoftPasskey, makeApproval, writePasskeys } from "./updater/fixtures";

const rsaKey = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (k: crypto.KeyObject) => k.export({ type: "spki", format: "pem" }).toString();
const OWN = rsaKey(), LEEDS = rsaKey(), YORK = rsaKey(), HULL = rsaKey();
const rsa = (k: { publicKey: crypto.KeyObject }) => ({ type: "rsa", public: pem(k.publicKey) });
const NODE = fingerprint(readPublicKey(rsa(OWN)));
const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));
const HOUR = 3600_000;
const START = Date.parse("2026-12-24T12:00:00.000Z");
const sha = (doc: any) => crypto.createHash("sha256").update(ActiveCrypto.canonicalJson(doc)).digest("hex");
const DEBUG = { op: "set", key: "debug", value: true };
const ADD_HULL = { op: "neighbour.add", host: "10.0.0.14", port: 5260, name: "hull", identity: rsa(HULL) };

describe("config: changes approved in the dashboard", () => {
  let dir: string;
  let host: string;
  let now: number;
  let ann: SoftPasskey, raj: SoftPasskey, eve: SoftPasskey;
  let access: any;
  const at = (f: string) => path.join(dir, f);
  const read = (f: string) => JSON.parse(fs.readFileSync(at(f), "utf8"));
  const policyFile = () => path.join(host, "config-policy.json");
  const folder = () => path.join(host, "share", "changes");
  const file = (id: string) => path.join(folder(), `${id}.json`);
  const result = (id: string) => read(`${RESULTS_DIR}/${id}.json`);
  const base = () => editableBase({ config: read("config.json"), neighbours: fs.existsSync(at(NEIGHBOURS_FILE)) ? read(NEIGHBOURS_FILE) : { v: 1, names: {}, pending: [] } });

  const policy = (approvals: any = {}, keys = [ann, raj]) =>
    fs.writeFileSync(policyFile(), JSON.stringify({ v: 1, approvals: { passkeys: path.join(host, "share", "passkeys.json"), rpId: "node.example", origins: ["https://node.example"], approvers: keys.map((k) => k.approver()), ...approvals } }));

  const run = async (args: string[], options: any = {}, deps: Partial<ConfigDeps> = {}) => {
    const out: string[] = [];
    const log = (s: string) => void out.push(s);
    const code = await configCommand(args, { yes: true, ...options }, { dir, uid: () => process.getuid?.(), interactive: false, confirm: async () => false, out: { log, error: log }, policyFile: policyFile(), access, now: () => now, ...deps });
    return { code, text: out.join("\n") };
  };

  /** Writes a change as the agent does once enough owners approved it */
  const propose = (id: string, ops: any[], keys = [ann, raj], fields: any = {}, doc: any = {}, o: any = {}) => {
    const change = { v: 1, kind: "activeledger.config-change", id, node: NODE, base: base(), ops, ...doc };
    const approval = makeApproval(keys, { action: "config.change", target: id, version: null, sha256: sha(change), params: {}, node: NODE, needed: keys.length || 1, cancelSeconds: 60, expiresAt: new Date(now + 24 * HOUR).toISOString(), ...fields }, now, o);
    fs.writeFileSync(file(id), JSON.stringify({ change, approval }));
    return { change, approval };
  };

  /** The command sees the approval, then its cancel window passes on this host's clock */
  const wait = async (ms = 61_000) => {
    await run(["pending"]);
    now += ms;
  };
  /** Back to the start with nothing remembered */
  const rewind = () => {
    now = START;
    fs.rmSync(at(`${BACKUP_DIR}/used-approvals.json`), { force: true });
  };

  before(function () {
    if (process.geteuid?.() !== 0) return;
    console.warn("      NOTICE: the config command tests are skipped: they cannot run as root. Run them as another user.");
    this.skip();
  });
  beforeEach(() => {
    now = START;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "al-cfg-"));
    host = fs.mkdtempSync(path.join(os.tmpdir(), "al-cfg-host-"));
    fs.mkdirSync(folder(), { recursive: true });
    [ann, raj, eve] = ["Ann", "Raj", "Eve"].map((l) => new SoftPasskey(l));
    writePasskeys(path.join(host, "share", "passkeys.json"), [ann, raj, eve]);
    policy();
    fs.writeFileSync(at(".identity"), JSON.stringify({ pub: { pkcs8pem: pem(OWN.publicKey) } }), { mode: 0o600 });
    const config = structuredClone(DEFAULTS);
    config.host = "10.0.0.11:5260";
    config.dashboard = { enabled: true };
    config.neighbourhood = [["10.0.0.11", OWN], ["10.0.0.12", LEEDS], ["10.0.0.13", YORK]].map(([h, k]: any) => ({ identity: rsa(k), host: h, port: "5260" }));
    fs.writeFileSync(at("config.json"), JSON.stringify(config, null, 2), { mode: 0o600 });
    // The policy and its folder as root's, the shared folder as the agent's: this test owns all of them
    const AGENT = 4242;
    const stat = (f: string) => {
      const st = fs.lstatSync(f);
      return { uid: f.startsWith(path.join(host, "share")) ? AGENT : 0, mode: f.startsWith(host) ? st.mode : 0o755, dir: st.isDirectory(), link: st.isSymbolicLink() };
    };
    access = { uid: () => process.getuid?.(), canWrite: () => false, exists: fs.existsSync, stat, lstat: (f: string) => (fs.existsSync(f) ? stat(f) : undefined), realpath: fs.realpathSync, uidOf: () => AGENT };
  });
  afterEach(() => {
    for (const d of [dir, host]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("applies a change two owners approved, writes its result and the state, and takes the approval once", async () => {
    const before = base();
    const { change } = propose("cc_add", [ADD_HULL]);
    await wait();
    const pending = await run(["pending"]);
    expect(pending.text).to.match(/cc_add {2}ready to apply, approved by Ann, Raj/).and.match(/add hull \(10\.0\.0\.14:5260\), rsa key [0-9a-f]{64}/);
    const r = await run(["apply"]);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.contain(fingerprint(readPublicKey(rsa(HULL)))).and.match(/every other node needs the same change/);
    expect(read("config.json").neighbourhood).to.have.length(4);
    expect(read(NEIGHBOURS_FILE)).to.not.have.property("writing");
    const done = result("cc_add");
    expect(done).to.deep.include({ v: 1, id: "cc_add", source: "approval", outcome: "applied", sha256: sha(change), counts: { "neighbour.add": 1 }, needs: "restart", base: { before, after: base() } });
    expect(JSON.stringify(done)).to.not.contain("10.0.0.");
    expect(read(STATE_FILE).base).to.equal(base());
    expect(read(STATE_FILE).backups).to.deep.equal([done.backup]);
    expect((await run(["apply", "cc_add"])).text).to.match(/already applied/);
    expect((await run(["pending"])).text).to.match(/No approved change/);
    expect(result("cc_add").outcome).to.equal("applied");
  });

  it("moves and names a node, and sets each setting the dashboard may change", async () => {
    propose("cc_ops", [
      { op: "neighbour.name", host: "10.0.0.12", port: 5260, name: "leeds" },
      { op: "neighbour.address", host: "10.0.0.12", port: 5260, to: { host: "10.0.0.22", port: 5270 } },
      DEBUG,
      { op: "set", key: "autostart.restore", value: false },
      { op: "set", key: "catchUp", value: false },
    ]);
    await wait();
    const r = await run(["apply", "cc_ops"]);
    expect(r.code, r.text).to.equal(0);
    const c = read("config.json");
    expect(c.neighbourhood[1]).to.deep.equal({ identity: rsa(LEEDS), host: "10.0.0.22", port: "5270" });
    expect([c.debug, c.autostart.restore, c.catchUp]).to.deep.equal([true, false, false]);
    expect(read(NEIGHBOURS_FILE).names).to.deep.equal({ "10.0.0.22:5270": "leeds" });
  });

  it("refuses in a proposal what only a setup or a person at the host may do", async () => {
    const parse = (...ops: any[]) => parseChange(JSON.stringify({ v: 1, kind: "activeledger.config-change", id: "cc_x", node: NODE, base: base(), ops }), "approval");
    for (const k of NEVER_EDITABLE) expect(() => parse({ op: "set", key: k, value: 1 }), k).to.throw();
    for (const k of ["chain.id", "consensus.reached", "dashboard.enabled", "dashboard.agentShare"]) expect(() => parse({ op: "set", key: k, value: 1 }), k).to.throw(/first set up/);
    expect(() => parse({ op: "self", host: "10.0.0.1", port: 5260 })).to.throw();
    for (const op of [
      { op: "neighbour.remove", host: "10.0.0.11", port: 5260 },
      { op: "neighbour.address", host: "10.0.0.11", port: 5260, to: { host: "10.0.0.50", port: 5260 } },
      { op: "neighbour.address", host: "10.0.0.12", port: 5260, to: { host: "10.0.0.13", port: 5260 } },
      { op: "neighbour.address", host: "10.0.0.99", port: 5260, to: { host: "10.0.0.98", port: 5260 } },
      { op: "neighbour.key", host: "10.0.0.11", port: 5260, identity: rsa(HULL) },
    ]) {
      rewind();
      propose("cc_own", [op]);
      await wait();
      const r = await run(["apply", "cc_own"]);
      expect(r.code, JSON.stringify(op)).to.equal(1);
      expect(result("cc_own"), r.text).to.deep.include({ outcome: "refused", code: "INVALID", final: true });
    }
    rewind();
    propose("cc_all", ["10.0.0.12", "10.0.0.13"].map((h) => ({ op: "neighbour.remove", host: h, port: 5260 })));
    await wait();
    expect((await run(["apply", "cc_all"])).text).to.match(/only this node/);
    expect(read("config.json").neighbourhood).to.have.length(3);
  });

  it("checks every approval itself: owners, credentials, signatures, times and what was signed", async () => {
    const original = fs.readFileSync(at("config.json"), "utf8");
    const refused = async (code: string, reason: RegExp, ms = 61_000) => {
      await wait(ms);
      const r = await run(["apply", "cc_a"]);
      expect(r.code, r.text).to.equal(1);
      expect(r.text).to.match(reason);
      expect(result("cc_a").code).to.equal(code);
      expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(original);
      rewind();
    };
    propose("cc_a", [ADD_HULL], [ann, eve]); // Eve is in the agent's copy, not pinned
    await refused("THRESHOLD", /1 owner approvals verify here; 2 are required/);
    propose("cc_a", [ADD_HULL], [ann, raj], {}, {}, { bad: true });
    await refused("THRESHOLD", /0 owner approvals/);
    propose("cc_a", [DEBUG], [ann], { state: "pending" });
    await refused("NOT_APPROVED", /pending/);
    propose("cc_a", [DEBUG], [ann], { node: "f".repeat(64) });
    await refused("MISMATCH", /another node/);
    propose("cc_a", [DEBUG], [ann], {}, { node: "f".repeat(64) });
    await refused("MISMATCH", /another node/);
    propose("cc_a", [DEBUG], [ann], { action: "update" });
    await refused("MISMATCH", /approval is for update/);
    propose("cc_a", [DEBUG], [ann], { target: "cc_b" });
    await refused("MISMATCH", /target/);
    propose("cc_a", [DEBUG], [ann], { expiresAt: new Date(now + 25 * HOUR).toISOString() });
    await refused("NOT_APPROVED", /times are not valid/);
    propose("cc_a", [DEBUG], [ann]);
    await refused("EXPIRED", /expired/, 24 * HOUR + 1);
    // The change is replaced after it was signed
    const { change, approval } = propose("cc_a", [DEBUG], [ann]);
    fs.writeFileSync(file("cc_a"), JSON.stringify({ change: { ...change, ops: [{ ...DEBUG, value: false }] }, approval }));
    await refused("MISMATCH", /another hash/);
    fs.writeFileSync(file("cc_a"), JSON.stringify({ change: { ...change, id: "cc_b" }, approval }));
    await refused("MISMATCH", /another change/);
  });

  it("a change to the nodes needs as many owners as the strictest action, as far as there are approvers, and can be cancelled for 60 seconds", async () => {
    policy({ thresholds: { update: 2 }, cancelSeconds: 10 });
    propose("cc_one", [ADD_HULL], [ann]);
    await wait();
    expect((await run(["apply", "cc_one"])).text).to.match(/2 are required/);
    rewind();
    policy({ thresholds: { update: 2 }, cancelSeconds: 0 }, [ann]);
    propose("cc_one", [ADD_HULL], [ann], { cancelSeconds: 0 });
    await wait(59_000);
    expect((await run(["apply", "cc_one"])).text).to.match(/owners can cancel until/);
    expect(result("cc_one")).to.deep.include({ code: "CANCEL_WINDOW", final: false });
    now += 2_000;
    expect((await run(["apply", "cc_one"])).code).to.equal(0);
    // A setting needs only its own threshold, with no wait for one owner
    now = START + 62_000;
    propose("cc_set", [DEBUG], [ann], { cancelSeconds: 0 });
    const r = await run(["apply", "cc_set"]);
    expect(r.code, r.text).to.equal(0);
  });

  it("names the approvers as the policy file does, not as the agent's copy does", async () => {
    policy({ approvers: [{ ...ann.approver(), label: "Ann Host" }, { ...raj.approver(), label: undefined }] });
    propose("cc_n", [DEBUG]);
    await wait();
    const r = await run(["apply", "cc_n"]);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.include(`approved by Ann Host, ${raj.approver().keyHash}.`).and.not.match(/Ann,/);
  });

  it("refuses an approval whose nonce is a name every object has", async () => {
    for (const nonce of ["constructor", "__proto__", "hasOwnProperty"]) {
      rewind();
      propose("cc_c", [DEBUG], [ann, raj], { nonce });
      await wait();
      const r = await run(["apply", "cc_c"]);
      expect(r.code, nonce).to.equal(1);
      expect(result("cc_c").code, r.text).to.equal("FILE");
      expect(read("config.json").debug).to.equal(false);
    }
  });

  it("remembers a withdrawal of a change that was begun and not finished", async () => {
    const { change, approval } = propose("cc_h", [DEBUG]);
    await wait();
    const used = read(`${BACKUP_DIR}/used-approvals.json`);
    used.used[approval.nonce] = { id: "cc_h", expires: Date.parse(approval.expiresAt), began: [], done: false };
    fs.writeFileSync(at(`${BACKUP_DIR}/used-approvals.json`), JSON.stringify(used));
    fs.rmSync(file("cc_h"));
    await run(["pending"]);
    fs.writeFileSync(file("cc_h"), JSON.stringify({ change, approval }));
    expect((await run(["apply", "cc_h"])).code).to.equal(1);
    expect(result("cc_h").code).to.equal("REVOKED");
  });

  it("says which file holds a time that is ahead, and when it may be removed", async () => {
    propose("cc_t", [DEBUG]);
    await wait();
    now -= HOUR;
    const r = await run(["apply", "cc_t"]);
    expect(r.code).to.equal(1);
    expect(r.text).to.match(/already seen in config-backups\/used-approvals\.json/).and.match(/Remove config-backups\/used-approvals\.json only when no change was approved in the last 24 hours/);
  });

  it("follows the action windows of the policy file", async () => {
    policy({ actionWindows: { timezone: "UTC", windows: [{ days: ["Sat"], hours: "10:00-11:00" }] } });
    propose("cc_w", [DEBUG]);
    await wait();
    const r = await run(["apply", "cc_w"]);
    expect(r.code).to.equal(1);
    expect(result("cc_w"), r.text).to.deep.include({ code: "OUTSIDE_WINDOW", final: false });
  });

  it("refuses without a policy only root can write, or with one it does not understand", async () => {
    propose("cc_p", [DEBUG]);
    await wait();
    const refused = async (reason: RegExp) => {
      const r = await run(["apply", "cc_p"]);
      expect(r.code).to.equal(1);
      expect(r.text).to.match(reason);
    };
    const seen = access.canWrite;
    access.canWrite = (f: string) => f === policyFile();
    await refused(/not owned by root/);
    access.canWrite = seen;
    policy({}, []);
    await refused(/no approver is pinned: .*approver-pin/);
    policy({ extra: 1 });
    await refused(/unknown field "extra"/);
    policy({ thresholds: { "config.change": 0 } });
    await refused(/thresholds/);
    policy({}, [ann, ann]);
    await refused(/repeat/);
    fs.writeFileSync(policyFile(), "{");
    await refused(/cannot be read/);
    fs.rmSync(policyFile());
    await refused(/not found.*approver-pin/);
    expect(read("config.json").debug).to.not.equal(true);
  });

  it("refuses links, files with a second name, files others can write and files over the limit", async () => {
    await wait();
    const refused = async (reason: RegExp) => {
      const r = await run(["apply", "cc_f"]);
      expect(r.code).to.equal(1);
      expect(r.text).to.match(reason);
      fs.rmSync(file("cc_f"), { force: true });
    };
    propose("cc_f", [DEBUG]);
    fs.renameSync(file("cc_f"), path.join(host, "elsewhere"));
    fs.symlinkSync(path.join(host, "elsewhere"), file("cc_f"));
    await refused(/link/);
    propose("cc_f", [DEBUG]);
    fs.linkSync(file("cc_f"), path.join(host, "second"));
    await refused(/one link/);
    propose("cc_f", [DEBUG]);
    fs.chmodSync(file("cc_f"), 0o666);
    await refused(/writable by group or others/);
    fs.writeFileSync(file("cc_f"), " ".repeat(129 * 1024));
    await refused(/larger than/);
    propose("cc_f", [DEBUG]);
    fs.chmodSync(folder(), 0o777);
    await refused(/folder .*writable by group or others/);
    fs.chmodSync(folder(), 0o755);
    expect((await run(["apply", "../cc_f"])).text).to.match(/not a change id/);
    expect((await run(["apply", "cc_none"])).text).to.match(/no approved change cc_none/);
  });

  it("refuses when the config changed after the approval, and when the same approval comes back", async () => {
    const first = propose("cc_1", [DEBUG]);
    propose("cc_2", [ADD_HULL]);
    await wait();
    expect((await run(["apply"])).text).to.match(/name one: cc_1, cc_2/);
    expect((await run(["apply", "cc_1"])).code).to.equal(0);
    expect((await run(["pending"])).text).to.match(/cc_2 {2}cannot be applied: the config changed/);
    expect((await run(["apply", "cc_2"])).text).to.match(/config changed since/);
    expect(result("cc_2")).to.deep.include({ code: "BASE", final: true });
    // The change is undone at the host; the approval used for it does not apply it again
    expect((await run(["rollback"])).code).to.equal(0);
    fs.writeFileSync(file("cc_1"), JSON.stringify(first));
    expect((await run(["apply", "cc_1"])).text).to.match(/already applied/);
    expect(read("config.json").debug).to.not.equal(true);
    // Nor with a record of used approvals that cannot be read, or a clock set back
    propose("cc_3", [DEBUG]);
    const used = at(`${BACKUP_DIR}/used-approvals.json`);
    expect(fs.statSync(used).mode & 0o777).to.equal(0o600);
    const text = fs.readFileSync(used, "utf8");
    fs.writeFileSync(used, "{");
    expect((await run(["apply", "cc_3"])).text).to.match(/not known which approvals were used/);
    fs.writeFileSync(used, text);
    now = START - HOUR;
    propose("cc_3", [DEBUG]);
    await wait();
    expect((await run(["apply", "cc_3"])).text).to.match(/set the clock right/);
  });

  it("looks again after the question: a change cancelled meanwhile is not applied", async () => {
    propose("cc_q", [DEBUG]);
    await wait();
    const r = await run(["apply", "cc_q"], { yes: false }, { interactive: true, confirm: async () => (fs.rmSync(file("cc_q")), true) });
    expect(r.code).to.equal(1);
    expect(r.text).to.match(/may have been cancelled/);
    expect(read("config.json").debug).to.not.equal(true);
  });

  it("--dry-run and show-diff check everything and change nothing", async () => {
    propose("cc_d", [ADD_HULL]);
    await wait();
    const files = () => fs.readdirSync(dir, { recursive: true }).sort();
    const before = files();
    for (const [args, options] of [[["apply", "cc_d"], { dryRun: true }], [["show-diff", "cc_d"], {}]] as const) {
      const r = await run([...args], options);
      expect(r.code, r.text).to.equal(0);
      expect(r.text).to.match(/10\.0\.0\.14:5260/);
    }
    expect(files()).to.deep.equal(before);
    expect(read("config.json").neighbourhood).to.have.length(3);
  });

  it("stopped after any write, the same command finishes the change and the approval is used once", async () => {
    const original = fs.readFileSync(at("config.json"), "utf8");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const module = require("fs");
    const real = fs.renameSync;
    const realRm = fs.rmSync;
    let writes = 0;
    for (let stop = 1; ; stop++) {
      for (const f of [BACKUP_DIR, "owner"]) fs.rmSync(at(f), { recursive: true, force: true });
      fs.writeFileSync(at("config.json"), original);
      rewind();
      propose("cc_s", [ADD_HULL]);
      await wait();
      // As if the process ended: nothing after this write is written, clean-up included
      let n = 0;
      module.rmSync = (f: string, o: any) => {
        if (n >= stop && String(f).startsWith(dir)) throw new Error("stopped");
        return realRm(f, o);
      };
      module.renameSync = (a: string, b: string) => {
        if (n >= stop) throw Object.assign(new Error("stopped"), { code: "EIO" });
        real(a, b);
        n++;
      };
      let first: { code: number; text: string };
      try {
        first = await run(["apply", "cc_s"]);
      } finally {
        module.renameSync = real;
        module.rmSync = realRm;
      }
      fs.rmSync(at(`${BACKUP_DIR}/lock`), { force: true });
      writes = n;
      const again = await run(["apply", "cc_s"]);
      expect(again.code === 0 || /already applied/.test(again.text), `after write ${stop}: ${first.text} / ${again.text}`).to.equal(true);
      expect(read("config.json").neighbourhood, `after write ${stop}`).to.have.length(4);
      expect(read(NEIGHBOURS_FILE)).to.not.have.property("writing");
      expect((await run(["apply", "cc_s"])).text).to.match(/already applied/);
      if (n < stop) break;
    }
    expect(writes).to.be.greaterThan(4);
  });

  it("the state file holds what the dashboard shows and no key; an asserted node lists no nodes; off removes it", () => {
    writeConfigState(at("config.json"), at(".identity"), dir);
    const s = read(STATE_FILE);
    expect(fs.statSync(at(STATE_FILE)).mode & 0o777).to.equal(0o640);
    expect(s).to.deep.include({ v: 1, node: NODE, base: base(), asserted: false });
    expect(s.neighbours[0]).to.deep.equal({ host: "10.0.0.11", port: "5260", key: { type: "rsa", hash: NODE }, self: true });
    expect(s.neighbours[1].key.hash).to.equal(fingerprint(readPublicKey(rsa(LEEDS))));
    expect(JSON.stringify(s)).to.not.match(/PUBLIC KEY|adminToken/);
    const config = read("config.json");
    fs.writeFileSync(at("config.json"), JSON.stringify({ ...config, network: "abc", neighbourhood: undefined }));
    writeConfigState(at("config.json"), at(".identity"), dir);
    expect(read(STATE_FILE)).to.deep.include({ asserted: true, neighbours: [], quorum: null });
    fs.writeFileSync(at("config.json"), JSON.stringify({ ...config, dashboard: { enabled: false } }));
    writeConfigState(at("config.json"), at(".identity"), dir);
    expect(fs.existsSync(at(STATE_FILE))).to.equal(false);
  });

  it("the cancel window also runs from when this host first saw the approval, whatever times the approval carries", async () => {
    now = START + 2 * HOUR;
    const old = new Date(START).toISOString();
    propose("cc_w", [ADD_HULL], [ann, raj], { issuedAt: old, expiresAt: new Date(START + 24 * HOUR).toISOString() }, {}, { at: old });
    const first = await run(["apply", "cc_w"]);
    expect(first.code).to.equal(1);
    expect(first.text).to.contain(`owners can cancel until ${new Date(now + 60_000).toISOString()}`);
    now += 59_000;
    expect((await run(["apply", "cc_w"])).text).to.match(/owners can cancel until/);
    now += 1_000;
    const r = await run(["apply", "cc_w"]);
    expect(r.code, r.text).to.equal(0);
  });

  it("an approval withdrawn after this host saw it is not taken when its file comes back", async () => {
    const doc = propose("cc_back", [ADD_HULL]);
    await wait();
    fs.rmSync(file("cc_back"));
    expect((await run(["pending"])).text).to.match(/No approved change/);
    fs.writeFileSync(file("cc_back"), JSON.stringify(doc));
    const r = await run(["apply", "cc_back"]);
    expect(r.code).to.equal(1);
    expect(r.text).to.match(/cancelled this approval/);
    expect(result("cc_back")).to.deep.include({ code: "REVOKED", final: true });
    // Nor when it went while the question waited
    const again = propose("cc_q", [ADD_HULL]);
    await wait();
    expect((await run(["apply", "cc_q"], { yes: false }, { interactive: true, confirm: async () => (fs.rmSync(file("cc_q")), true) })).code).to.equal(1);
    fs.writeFileSync(file("cc_q"), JSON.stringify(again));
    expect((await run(["apply", "cc_q"])).text).to.match(/cancelled this approval/);
  });

  it("remembers only approvals that verify", async () => {
    propose("cc_bad", [ADD_HULL], [ann, eve]);
    await run(["pending"]);
    expect(fs.existsSync(at(`${BACKUP_DIR}/used-approvals.json`))).to.equal(false);
  });

  it("prints no control or bidirectional character from a file the agent wrote, and not much of it", async () => {
    const odd = "\u001b[2J\u0007\u202e\u2066\u009b\r\nready";
    const long = odd + "x".repeat(5000);
    const seen: string[] = [];
    const show = async (id: string) => {
      for (const args of [["pending"], ["apply", id], ["apply", id, "json"]]) seen.push((await run(args.slice(0, 2), { json: args[2] === "json" })).text);
      seen.push(JSON.stringify(result(id)));
      fs.rmSync(file(id));
      rewind();
    };
    propose("cc_a", [DEBUG], [ann], { state: long });
    await show("cc_a");
    propose("cc_a", [DEBUG], [ann], { action: long });
    await show("cc_a");
    propose("cc_a", [DEBUG], [ann], { issuedAt: "2026-12-23T12:00:00Z", expiresAt: `2026-12-24 (${odd})` });
    await show("cc_a");
    propose("cc_a", [{ ...DEBUG, [long]: 1 }], [ann]);
    await show("cc_a");
    propose("cc_a", [{ ...DEBUG, key: long }], [ann]);
    await show("cc_a");
    propose("cc_a", [{ op: "neighbour.add", host: "10.0.0.14", port: 5260, identity: { type: long, public: "x" } }], [ann]);
    await show("cc_a");
    fs.writeFileSync(file("cc_a"), `{"change": ${long}`);
    await show("cc_a");
    for (const text of seen) {
      expect(text).to.not.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
      expect(text).to.not.match(/^ready/m);
      expect(text.length).to.be.lessThan(1500);
    }
  });

  it("records a change made at the host and a rollback for the dashboard", async () => {
    fs.writeFileSync(at("change.json"), JSON.stringify({ v: 1, kind: "activeledger.config-change", ops: [DEBUG] }), { mode: 0o600 });
    expect((await run(["apply"], { local: "change.json" })).code).to.equal(0);
    expect((await run(["rollback"])).code).to.equal(0);
    const all = fs.readdirSync(at(RESULTS_DIR)).sort().map((f) => read(`${RESULTS_DIR}/${f}`));
    expect(all.map((r) => [r.source, r.outcome])).to.deep.equal([["local", "applied"], ["rollback", "rolled-back"]]);
  });

  it("activeagent approver-pin prints one pin for the policy file and what to confirm with its owner", () => {
    const agent = path.join(__dirname, "../packages/agent/lib/index.js");
    const store = path.join(host, "share", "passkeys.json");
    const pin = (...args: string[]) => spawnSync(process.execPath, [agent, "approver-pin", "--passkeys", store, ...args], { encoding: "utf8" });
    // Only an owner who is shown the changes belongs in the policy file
    expect(pin("--credential", raj.id).stderr).to.match(/does not have both the approve and config roles/);
    const roles = { ...JSON.parse(fs.readFileSync(store, "utf8")), rolesVersion: 2 };
    for (const o of roles.owners) o.roles = ["read", "config", "approve"];
    fs.writeFileSync(store, JSON.stringify(roles));
    const r = pin("--credential", raj.id);
    expect(JSON.parse(r.stdout)).to.deep.equal(raj.approver());
    expect(r.stderr).to.contain(raj.id).and.contain(raj.keyHash).and.match(/confirm with the owner, not through this dashboard/).and.not.match(/Warning/);
    // One line at a time, named by the administrator
    expect(pin().status).to.equal(2);
    expect(pin("--credential", "none").status).to.equal(1);
    const doc = JSON.parse(fs.readFileSync(store, "utf8"));
    doc.owners[1].credentials.push(eve.owner().credentials[0]);
    doc.owners.pop();
    fs.writeFileSync(store, JSON.stringify(doc));
    expect(pin("--credential", eve.id).stderr).to.match(/has 2 passkeys/).and.match(/differs from keyHash/);
  });
});
