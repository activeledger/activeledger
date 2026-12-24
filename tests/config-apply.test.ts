import { expect } from "chai";
import "mocha";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { BACKUP_DIR, ConfigDeps, EDITABLE, NEIGHBOURS_FILE, NEVER_EDITABLE, configCommand, editableBase, parseChange, startCheck } from "../packages/activeledger/src/cli/config";
import { fingerprint, readPublicKey, validateConfig, votesNeeded } from "../packages/activeledger/src/cli/configcheck";
import { checkConfigFile } from "../packages/activeledger/src/cli/health";

const pair = (type: "rsa" | "ed25519") => {
  const k = type === "rsa" ? crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }) : crypto.generateKeyPairSync("ed25519" as any);
  return { pub: k.publicKey.export({ type: "spki", format: "pem" }).toString(), prv: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
};
const OWN = pair("rsa"), LEEDS = pair("rsa"), YORK = pair("rsa"), ATTEST = pair("ed25519");
const rsa = (k: { pub: string }) => ({ type: "rsa", public: k.pub });
const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));

const change = (...ops: any[]) => ({ v: 1, kind: "activeledger.config-change", ops });
const SETUP = change(
  { op: "self", host: "10.0.0.11", port: 5260 },
  { op: "set", key: "chain.id", value: 7 },
  { op: "set", key: "consensus.reached", value: 67 },
  { op: "neighbour.add", host: "10.0.0.12", port: 5260, name: "leeds", identity: null },
  { op: "neighbour.add", host: "10.0.0.13", port: 5260 }
);
const key = (host: string, k: { pub: string }, extra: any = {}) => ({ op: "neighbour.key", host, port: 5260, identity: rsa(k), ...extra });

describe("config: the change file", () => {
  const parse = (doc: any, source: "setup" | "local" = "local") => parseChange(typeof doc === "string" ? doc : JSON.stringify(doc), source);

  it("reads the operations in one spelling, whatever way the port and key are written", () => {
    const a = parse(change(key("10.0.0.12", LEEDS)));
    const b = parse(change({ ...key("10.0.0.12", { pub: LEEDS.pub.trim() }), port: "5260" }));
    expect(a.ops).to.deep.equal(b.ops);
    expect(a.sha256).to.equal(b.sha256);
  });

  it("refuses what it does not know, and never drops it", () => {
    const bad: [any, RegExp][] = [
      ["{", /not JSON/],
      ["[]", /one object/],
      [{ ...change(), ops: [] }, /1 to 64/],
      [change(...Array(65).fill({ op: "set", key: "debug", value: true })), /1 to 64/],
      [{ ...change({ op: "set", key: "debug", value: true }), v: 2 }, /"v": 1/],
      [{ ...change({ op: "set", key: "debug", value: true }), extra: 1 }, /unknown field "extra"/],
      [{ ...change({ op: "set", key: "debug", value: true }), base: "x" }, /base must be/],
      [change({ op: "neighbour.rename", host: "10.0.0.1", port: 1 }), /unknown operation/],
      [change({ op: "constructor" }), /unknown operation/],
      [change({ op: "neighbour.remove", host: "10.0.0.1", port: 5260, name: "x" }), /unknown field "name"/],
      [change({ op: "neighbour.add", host: "node.lan", port: 5260 }), /IPv4/],
      [change({ op: "neighbour.add", host: "::1", port: 5260 }), /IPv4/],
      [change({ op: "neighbour.add", host: "10.0.0.1", port: 65535 }), /2 to 65534/],
      [change({ op: "neighbour.add", host: "10.0.0.1", port: "05260" }), /2 to 65534/],
      [change({ op: "neighbour.add", host: "10.0.0.1", port: 5260, name: "a\nb" }), /name must be/],
      [change({ op: "neighbour.add", host: "10.0.0.1", port: 5260, attest: { type: "ed25519", public: ATTEST.pub } }), /attest needs identity/],
      [change({ op: "neighbour.key", host: "10.0.0.1", port: 5260, identity: null }), /identity is missing/],
      [change(key("10.0.0.1", { pub: "nonsense" })), /cannot be read/],
      [change({ ...key("10.0.0.1", ATTEST) }), /ed25519, not rsa/],
    ];
    for (const [doc, reason] of bad) expect(() => parse(doc), JSON.stringify(doc).slice(0, 90)).to.throw(reason);
  });

  it("refuses a private key and does not repeat it", () => {
    try {
      parse(change(key("10.0.0.12", { pub: LEEDS.prv })));
      expect.fail("not refused");
    } catch (e: any) {
      expect(e.message).to.match(/private key/);
      expect(e.message).to.not.contain(LEEDS.prv.split("\n")[1]);
    }
  });

  it("sets only the listed settings: each other key is refused from either source", () => {
    const never = [...NEVER_EDITABLE, "db.url", "db.selfhost.dir", "security.adminToken", "security.trustedProxies", "dashboard.exposeVolatile", "dashboard.storeView", "log.file", "neighbourhood.0", "__proto__.x", "cpus", "debug.x"];
    for (const source of ["setup", "local"] as const) {
      for (const k of never) {
        const ops = [...(source === "setup" ? [{ op: "self", host: "10.0.0.1", port: 5260 }] : []), { op: "set", key: k, value: true }];
        expect(() => parse(change(...ops), source), `${source} ${k}`).to.throw(/never changed by this command|not a setting/);
      }
    }
    for (const [k, s] of EDITABLE) {
      if (s.setupOnly) expect(() => parse(change({ op: "set", key: k, value: 1 })), k).to.throw(/first set up/);
    }
    expect([...EDITABLE.keys()].filter((k) => !EDITABLE.get(k)!.setupOnly)).to.deep.equal(["debug", "autostart.restore", "catchUp"]);
  });

  it("checks each setting's value", () => {
    const self = { op: "self", host: "10.0.0.1", port: 5260 };
    for (const [k, v] of [["chain.id", 0], ["chain.id", "7"], ["chain.id", 1.5], ["consensus.reached", 50], ["consensus.reached", 101], ["dashboard.enabled", "yes"], ["dashboard.agentShare", "../x"], ["dashboard.agentShare", "/a/../b"], ["debug", 1]] as const) {
      expect(() => parse(change(self, { op: "set", key: k, value: v }), "setup"), `${k} ${v}`).to.throw(/must be/);
    }
  });

  it("build is for a setup only, from the first level there was to this release's default", () => {
    const self = { op: "self", host: "10.0.0.1", port: 5260 };
    const op = (value: unknown) => ({ op: "set", key: "build", value });
    for (const v of [40000, 40300, 51300, DEFAULTS.build]) {
      expect(parse(change(self, op(v)), "setup").ops[1]).to.deep.equal(op(v));
      expect(() => parse(change(op(v))), String(v)).to.throw(/build can only be set while the node is first set up/);
    }
    for (const v of [DEFAULTS.build + 1, 39999, 0, -1, 51300.5, "51300", null, true]) {
      expect(() => parse(change(self, op(v)), "setup"), String(v)).to.throw(`build must be a whole number from 40000 to ${DEFAULTS.build}`);
    }
  });

  it("self is for a setup only, and a setup has exactly one", () => {
    const self = { op: "self", host: "10.0.0.1", port: 5260 };
    expect(() => parse(change(self))).to.throw(/first setup/);
    expect(() => parse(change({ op: "set", key: "debug", value: true }), "setup")).to.throw(/exactly one self/);
    expect(() => parse(change(self, self), "setup")).to.throw(/exactly one self/);
  });
});

describe("config: the validator", () => {
  const good = (): any => ({
    ...structuredClone(DEFAULTS),
    host: "10.0.0.11:5260",
    neighbourhood: [
      { identity: rsa(OWN), host: "10.0.0.11", port: "5260" },
      { identity: rsa(LEEDS), attest: { type: "ed25519", public: ATTEST.pub }, host: "10.0.0.12", port: "5260" },
    ],
  });
  const own = () => readPublicKey(rsa(OWN)).public;

  it("accepts a good config", () => expect(validateConfig(good(), own())).to.deep.equal({ errors: [], warnings: [] }));

  it("names each thing that is wrong", () => {
    const cases: [(c: any) => void, RegExp][] = [
      [(c) => { delete c.host; delete c.db; }, /missing host, db/],
      [(c) => (c.host = "10.0.0.11"), /host must be/],
      [(c) => (c.host = "10.0.0.11:65535"), /host must be/],
      [(c) => (c.db = "x"), /db must be/],
      [(c) => delete c.chain, /chain.id is required/],
      [(c) => (c.chain.id = 0), /chain.id must be/],
      [(c) => (c.hybrid = { admission: "x" }), /hybrid/],
      [(c) => delete c.consensus, /consensus.reached/],
      [(c) => (c.neighbourhood = []), /must list the nodes/],
      [(c) => delete c.neighbourhood[1].identity, /10\.0\.0\.12:5260: a key needs/],
      [(c) => (c.neighbourhood[1].identity.public = LEEDS.prv), /private key/],
      [(c) => (c.neighbourhood[1].attest.public = "x"), /attest: /],
      [(c) => (c.neighbourhood[1].port = "x"), /entry 2 needs/],
      [(c) => (c.neighbourhood[1] = null), /entry 2 needs/],
      [(c) => (c.neighbourhood[1].host = "10.0.0.11"), /listed twice/],
      [(c) => (c.neighbourhood[1].identity = rsa({ pub: OWN.pub.trim() })), /same key/],
      [(c) => (c.neighbourhood[0].identity = rsa(YORK)), /does not have the key/],
      [(c) => (c.host = "10.0.0.99:5260"), /no usable entry for this node/],
    ];
    for (const [damage, reason] of cases) {
      const c = good();
      damage(c);
      expect(validateConfig(c, own()).errors.join("; "), String(damage)).to.match(reason);
    }
    expect(validateConfig(null).errors).to.have.length(1);
  });

  it("warns about a node alone, a name for an address and a low percentage, without refusing", () => {
    const c = good();
    c.neighbourhood.pop();
    c.consensus.reached = 40;
    expect(validateConfig(c).warnings.join("; ")).to.match(/two halves.*lists only itself/);
    const n = good();
    n.neighbourhood[1].host = "node.lan";
    expect(validateConfig(n)).to.deep.include({ errors: [] });
    expect(validateConfig(n).warnings[0]).to.match(/node\.lan/);
  });

  it("does not ask an asserted node for what is on the ledger", () => {
    const c = good();
    c.network = "abc@1-x";
    delete c.neighbourhood;
    delete c.consensus;
    expect(validateConfig(c).errors).to.deep.equal([]);
  });

  it("votes needed is the least count the vote check accepts", () => {
    expect([1, 2, 3, 4, 5].map((n) => votesNeeded(n, 60))).to.deep.equal([1, 2, 2, 3, 3]);
    expect(votesNeeded(4, 100)).to.equal(4);
  });

  it("check-config uses it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "al-cfgcheck-"));
    const log = console.log;
    const lines: string[] = [];
    try {
      console.log = (s: string) => void lines.push(s);
      const f = path.join(dir, "c.json");
      fs.writeFileSync(f, JSON.stringify(good()));
      expect(checkConfigFile(f, false)).to.equal(0);
      fs.writeFileSync(f, "{}");
      expect(checkConfigFile(f, false)).to.equal(2);
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true });
    }
    expect(lines[0]).to.match(/is valid$/);
    expect(lines[1]).to.match(/is not valid: missing host, db/);
  });
});

describe("config: apply, show-diff and rollback", () => {
  let dir: string;
  let out: string[];
  const at = (f: string) => path.join(dir, f);
  const read = (f: string) => JSON.parse(fs.readFileSync(at(f), "utf8"));
  const write = (doc: any, name = "change.json") => {
    fs.writeFileSync(at(name), typeof doc === "string" ? doc : JSON.stringify(doc), { mode: 0o600 });
    return name;
  };
  const run = async (args: string[], options: any = {}, deps: Partial<ConfigDeps> = {}) => {
    out = [];
    const code = await configCommand(args, { yes: true, ...options }, {
      dir, uid: () => process.getuid?.(), interactive: false, confirm: async () => false, out: { log: (s) => void out.push(s), error: (s) => void out.push(s) }, ...deps,
    });
    return { code, text: out.join("\n") };
  };
  const local = (...ops: any[]) => run(["apply"], { local: write(change(...ops)) });
  const setup = (doc: any = SETUP) => run(["apply"], { setup: write(doc, "setup.json") });

  // Root owns nothing here that the command would accept
  before(function () {
    if (process.geteuid?.() !== 0) return;
    console.warn("      NOTICE: the config command tests are skipped: they cannot run as root. Run them as another user.");
    this.skip();
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "al-cfg-"));
    fs.writeFileSync(at(".identity"), JSON.stringify({ pub: { pkcs8pem: OWN.pub }, prv: { pkcs8pem: OWN.prv } }), { mode: 0o600 });
    const fresh = structuredClone(DEFAULTS);
    fresh.neighbourhood.push({ identity: rsa(OWN), attest: { type: "ed25519", public: ATTEST.pub }, host: "127.0.0.1", port: "5260" });
    fs.writeFileSync(at("config.json"), JSON.stringify(fresh), { mode: 0o644 });
    fs.chmodSync(at("config.json"), 0o644);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a first setup sets the address and settings together, and keeps nodes without a key out of the neighbourhood", async () => {
    const r = await setup();
    expect(r.code, r.text).to.equal(0);
    const c = read("config.json");
    expect(c.host).to.equal("10.0.0.11:5260");
    expect(c.db.selfhost.port).to.equal("5259");
    expect(c.chain.id).to.equal(7);
    expect(c.consensus.reached).to.equal(67);
    expect(c.neighbourhood).to.have.length(1);
    expect(Object.keys(c.neighbourhood[0])).to.deep.equal(["identity", "attest", "host", "port"]);
    expect(c.neighbourhood[0]).to.deep.include({ host: "10.0.0.11", port: "5260" });
    const n = read(NEIGHBOURS_FILE);
    expect(n.pending).to.deep.equal([{ host: "10.0.0.12", port: "5260" }, { host: "10.0.0.13", port: "5260" }]);
    expect(n.names).to.deep.equal({ "10.0.0.12:5260": "leeds" });
    expect(n.setup.state).to.equal("waiting");
    expect(n).to.not.have.property("writing");
    expect(r.text).to.match(/leeds \(10\.0\.0\.12:5260\): key needed/).and.match(/With every key in: 3 of 3/).and.match(/not set up yet/);
    // Nothing but the editable settings changed
    expect(c.security).to.deep.equal(DEFAULTS.security);
    expect(c.build).to.equal(DEFAULTS.build);
  });

  it("a setup can set the network's build; a local change cannot, and a setup without it leaves it", async () => {
    const joining = structuredClone(SETUP);
    joining.ops.push({ op: "set", key: "build", value: 51300 });
    let r = await setup(joining);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.contain(`build: ${DEFAULTS.build} -> 51300`);
    expect(read("config.json").build).to.equal(51300);
    r = await local({ op: "set", key: "build", value: DEFAULTS.build });
    expect(r.code).to.equal(1);
    expect(r.text).to.match(/first set up/);
    r = await setup();
    expect(r.code, r.text).to.equal(0);
    expect(read("config.json").build).to.equal(51300);
  });

  it("the node does not start until every key is in, then starts; a later add never stops it", async () => {
    await setup();
    expect(startCheck(read("config.json"), dir).refuse).to.match(/leeds \(10\.0\.0\.12:5260\), 10\.0\.0\.13:5260/);
    let r = await local(key("10.0.0.12", LEEDS, { attest: { type: "ed25519", public: ATTEST.pub } }));
    // The same attest key as this node's is allowed by the file format; the identity is what must differ
    expect(r.code, r.text).to.equal(0);
    expect(startCheck(read("config.json"), dir).refuse).to.match(/missing for 10\.0\.0\.13:5260/);
    r = await local(key("10.0.0.13", YORK));
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.contain(fingerprint(readPublicKey(rsa(YORK)))).and.match(/2 of 2 -> 3 of 3/);
    expect(startCheck(read("config.json"), dir)).to.deep.equal({});
    r = await local({ op: "neighbour.add", host: "10.0.0.14", port: 5260 });
    expect(r.code, r.text).to.equal(0);
    expect(startCheck(read("config.json"), dir).refuse).to.equal(undefined);
    expect(startCheck(read("config.json"), dir).warn).to.match(/10\.0\.0\.14:5260/);
    const c = read("config.json");
    expect(c.neighbourhood.map((e: any) => e.host)).to.deep.equal(["10.0.0.11", "10.0.0.12", "10.0.0.13"]);
    expect(JSON.stringify(c.neighbourhood)).to.not.contain("leeds");
  });

  it("the start check: a node alone is warned, an asserted one is left alone, an unreadable file refuses", () => {
    expect(startCheck(read("config.json"), dir).warn).to.match(/complete network of one/);
    fs.mkdirSync(at("owner"));
    fs.writeFileSync(at(NEIGHBOURS_FILE), "{");
    expect(startCheck(read("config.json"), dir).refuse).to.match(/cannot be read/);
    expect(startCheck({ network: "a@1" }, dir)).to.deep.equal({});
  });

  it("the same setup again changes nothing; another one is refused once there is a ledger or other nodes", async () => {
    await setup();
    const before = fs.readFileSync(at("config.json"), "utf8");
    const again = await setup();
    expect(again.code).to.equal(0);
    expect(again.text).to.match(/already applied/);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(before);
    const other = structuredClone(SETUP);
    other.ops[0].host = "10.0.0.21";
    fs.mkdirSync(at(".ds/activeledger"), { recursive: true });
    expect((await setup(other)).text).to.match(/already has ledger data/);
    fs.rmSync(at(".ds"), { recursive: true });
    // Never started: a corrected setup replaces the first
    const r = await setup(other);
    expect(r.code, r.text).to.equal(0);
    expect(read("config.json").host).to.equal("10.0.0.21:5260");
    await local(key("10.0.0.12", LEEDS));
    expect((await setup()).text).to.match(/already lists other nodes/);
  });

  it("a node with a separate database that has started is not set up again", async () => {
    const c = read("config.json");
    delete c.db.selfhost;
    fs.writeFileSync(at("config.json"), JSON.stringify(c));
    fs.writeFileSync(at(".chain"), "7\n");
    expect((await setup()).text).to.match(/already has ledger data/);
  });

  it("a recorded chain that differs is refused", async () => {
    fs.writeFileSync(at(".chain"), "3\n");
    const r = await setup();
    expect(r.code).to.equal(1);
    expect(r.text).to.match(/started as chain 3/);
    fs.writeFileSync(at(".chain"), "7\n");
    expect((await setup()).code).to.equal(0);
  });

  it("refuses root, another user's config, links and files everyone can write", async () => {
    const before = fs.readFileSync(at("config.json"), "utf8");
    for (const args of [["apply"], ["show-diff"], ["validate"], ["rollback"]]) {
      const r = await run(args, args[0].match(/apply|show/) ? { setup: write(SETUP) } : {}, { uid: () => 0 });
      expect(r.code, args[0]).to.equal(1);
      expect(r.text).to.match(/do not run this as root/);
    }
    expect((await run(["validate"], {}, { uid: () => process.getuid!() + 1 })).text).to.match(/belongs to another user/);
    write(SETUP, "real.json");
    fs.symlinkSync("real.json", at("link.json"));
    expect((await run(["apply"], { setup: "link.json" })).text).to.match(/is a link/);
    fs.linkSync(at("real.json"), at("hard.json"));
    expect((await run(["apply"], { setup: "hard.json" })).text).to.match(/one link/);
    fs.chmodSync(at(write(SETUP, "open.json")), 0o666);
    expect((await run(["apply"], { setup: "open.json" })).text).to.match(/written by its group or by everyone/);
    fs.chmodSync(at(write(SETUP, "group.json")), 0o660);
    expect((await run(["apply"], { setup: "group.json" })).text).to.match(/written by its group or by everyone/);
    expect((await run(["apply"], { setup: write(" ".repeat(65537), "big.json") })).text).to.match(/larger than/);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(before);
    expect(fs.existsSync(at(BACKUP_DIR))).to.equal(false);
  });

  it("show-diff writes nothing; apply asks, and only yes writes", async () => {
    const before = fs.readdirSync(dir).length;
    const r = await run(["show-diff"], { setup: write(SETUP), yes: false });
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.match(/host: "127\.0\.0\.1:5260" -> "10\.0\.0\.11:5260"/).and.match(/chain\.id: 1 -> 7/);
    expect(fs.readdirSync(dir)).to.have.length(before + 1);
    expect((await run(["apply"], { setup: "change.json", yes: false })).text).to.match(/say --yes/);
    const no = await run(["apply"], { setup: "change.json", yes: false }, { interactive: true, confirm: async () => false });
    expect(no.code).to.equal(1);
    expect(no.text).to.match(/Nothing changed/);
    expect(read("config.json").host).to.equal("127.0.0.1:5260");
    expect((await run(["apply"], { setup: "change.json", yes: false }, { interactive: true, confirm: async () => true })).code).to.equal(0);
  });

  it("a config changed while the question waits is not overwritten", async () => {
    const r = await run(["apply"], { local: write(change({ op: "set", key: "debug", value: true })), yes: false }, {
      interactive: true,
      confirm: async () => {
        fs.writeFileSync(at("config.json"), JSON.stringify({ ...read("config.json"), cpus: 3 }));
        return true;
      },
    });
    expect(r.text).to.match(/changed while this was waiting/);
    expect(read("config.json")).to.deep.include({ cpus: 3, debug: false });
  });

  it("node and base bind a change to this node and this config", async () => {
    const debug = (extra: any) => run(["apply"], { local: write({ ...change({ op: "set", key: "debug", value: true }), ...extra }) });
    expect((await debug({ node: "a".repeat(64) })).text).to.match(/another node/);
    expect((await debug({ base: "a".repeat(64) })).text).to.match(/changed since/);
    const base = JSON.parse((await run(["validate"], { json: true })).text).base;
    expect((await debug({ node: fingerprint(readPublicKey(rsa(OWN))), base })).code).to.equal(0);
    expect(JSON.parse((await run(["validate"], { json: true })).text).base).to.not.equal(base);
    // A secret outside the editable settings is not part of it
    const s = { config: read("config.json"), neighbours: { v: 1 as const, names: {}, pending: [] } };
    expect(editableBase({ ...s, config: { ...s.config, security: { adminToken: "t" } } })).to.equal(editableBase(s));
  });

  it("keeps the mode, except that a first setup closes the file to others", async () => {
    await local({ op: "set", key: "debug", value: true });
    expect(fs.statSync(at("config.json")).mode & 0o777).to.equal(0o644);
    expect(fs.existsSync(at("owner"))).to.equal(false);
    await setup();
    expect(fs.statSync(at("config.json")).mode & 0o777).to.equal(0o640);
    expect(fs.statSync(at(NEIGHBOURS_FILE)).mode & 0o777).to.equal(0o600);
    expect(fs.statSync(at(BACKUP_DIR)).mode & 0o777).to.equal(0o700);
    for (const f of fs.readdirSync(at(BACKUP_DIR))) expect(fs.statSync(at(path.join(BACKUP_DIR, f))).mode & 0o777).to.equal(0o600);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).to.deep.equal([]);
  });

  it("this node's entry, unknown nodes, repeats and the last other node are refused", async () => {
    await setup();
    expect((await local({ op: "neighbour.remove", host: "10.0.0.11", port: 5260 })).text).to.match(/is this node/);
    expect((await local(key("10.0.0.11", YORK))).text).to.match(/is this node/);
    expect((await local({ op: "neighbour.remove", host: "10.0.0.99", port: 5260 })).text).to.match(/not listed/);
    expect((await local({ op: "neighbour.add", host: "10.0.0.12", port: 5260 })).text).to.match(/already listed/);
    expect((await local(key("10.0.0.12", OWN))).text).to.match(/same key/);
    expect((await local({ op: "neighbour.remove", host: "10.0.0.13", port: 5260 })).code).to.equal(0);
    expect((await local({ op: "neighbour.remove", host: "10.0.0.12", port: 5260 })).text).to.match(/leave only this node/);
  });

  it("an asserted node: nodes are refused, a setting is not, and no neighbourhood appears", async () => {
    const c = read("config.json");
    c.network = "abc@1-x";
    delete c.neighbourhood;
    fs.writeFileSync(at("config.json"), JSON.stringify(c));
    expect((await local({ op: "neighbour.add", host: "10.0.0.12", port: 5260 })).text).to.match(/on the ledger/);
    expect((await setup()).text).to.match(/on the ledger/);
    const r = await local({ op: "set", key: "debug", value: true });
    expect(r.code, r.text).to.equal(0);
    expect(read("config.json")).to.not.have.property("neighbourhood");
  });

  it("rollback goes back one change at a time, and can itself be undone by id", async () => {
    const first = fs.readFileSync(at("config.json"), "utf8");
    // A setup of one node: going back from it leaves a node that starts alone, as it did before
    await setup(change({ op: "self", host: "10.0.0.11", port: 5260 }));
    await local({ op: "neighbour.add", host: "10.0.0.12", port: 5260 });
    let r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(first);
    expect(fs.existsSync(at(NEIGHBOURS_FILE))).to.equal(false);
    expect((await run(["rollback"])).text).to.match(/no earlier config/);
    for (const id of ["../../etc/passwd", "20000101T000000000Z"]) expect((await run(["rollback", id])).code).to.equal(1);
  });

  it("rollback never leaves a node that would start as a network of its own when it did not before", async () => {
    await setup();
    const second = fs.readFileSync(at("config.json"), "utf8");
    await local(key("10.0.0.12", LEEDS));
    const third = fs.readFileSync(at("config.json"), "utf8");
    let r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(second);
    expect(read(NEIGHBOURS_FILE).pending).to.have.length(2);
    const ids = fs.readdirSync(at(BACKUP_DIR)).sort().map((f) => f.slice(0, -5));
    const refused = async (args: string[]) => {
      const was = [fs.readFileSync(at("config.json"), "utf8"), fs.readFileSync(at(NEIGHBOURS_FILE), "utf8")];
      const back = await run(args);
      expect(back.code, back.text).to.equal(1);
      expect(back.text).to.match(/network of its own, so it is not restored/);
      expect([fs.readFileSync(at("config.json"), "utf8"), fs.readFileSync(at(NEIGHBOURS_FILE), "utf8")]).to.deep.equal(was);
    };
    // Waiting for keys, back to before the setup: by default and by id
    await refused(["rollback"]);
    await refused(["rollback", ids[0]]);
    expect(startCheck(read("config.json"), dir).refuse).to.match(/key is missing/);
    // The same with a config.json that cannot be read
    const good = fs.readFileSync(at("config.json"), "utf8");
    fs.writeFileSync(at("config.json"), "{broken");
    await refused(["rollback", ids[0]]);
    fs.writeFileSync(at("config.json"), good);
    // Undone by id
    r = await run(["rollback", ids[2]]);
    expect(r.code, r.text).to.equal(0);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(third);
    // Every key in: nothing waits any more, and the first config is still refused
    expect((await local(key("10.0.0.13", YORK))).code).to.equal(0);
    expect(startCheck(read("config.json"), dir)).to.deep.equal({});
    await refused(["rollback", ids[0]]);
  });

  it("rollback says when it takes back a setting every node must share, and not for debug", async () => {
    await local({ op: "set", key: "debug", value: true });
    expect((await run(["rollback"])).text).to.not.match(/every other node/);
    await local({ op: "set", key: "debug", value: true });
    // Changed by hand since the backup
    const c = read("config.json");
    fs.writeFileSync(at("config.json"), JSON.stringify({ ...c, build: 1, consensus: { reached: 90 } }));
    const r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.match(/also changes build, consensus: every other node needs the same/);
  });

  it("rollback puts back the build of the setup before, and says so", async () => {
    const at51300 = structuredClone(SETUP), at51200 = structuredClone(SETUP);
    at51300.ops.push({ op: "set", key: "build", value: 51300 });
    at51200.ops.push({ op: "set", key: "build", value: 51200 });
    await setup(at51300);
    await setup(at51200);
    expect(read("config.json").build).to.equal(51200);
    const r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.contain("build: 51200 -> 51300").and.contain("this also changes build: every other node needs the same");
    expect(read("config.json").build).to.equal(51300);
  });

  it("the default rollback skips a damaged backup and says so", async () => {
    const first = fs.readFileSync(at("config.json"), "utf8");
    await local({ op: "set", key: "debug", value: true });
    await local({ op: "set", key: "debug", value: false });
    const newest = fs.readdirSync(at(BACKUP_DIR)).sort().pop()!;
    fs.writeFileSync(at(path.join(BACKUP_DIR, newest)), "{");
    // Something else to go back from
    fs.writeFileSync(at("config.json"), JSON.stringify({ ...read("config.json"), debug: true }));
    const r = await run(["rollback"]);
    expect(r.code, r.text).to.equal(0);
    expect(r.text).to.contain(`backup ${newest.slice(0, -5)} is damaged and is skipped`);
    expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(first);
  });

  it("rollback works when config.json is damaged, and refuses a damaged backup or one from before an assert", async () => {
    await local({ op: "set", key: "debug", value: true });
    const good = read("config.json");
    fs.writeFileSync(at("config.json"), "{broken");
    expect((await run(["rollback"])).code).to.equal(0);
    expect(read("config.json").debug).to.equal(false);
    fs.writeFileSync(at("config.json"), JSON.stringify({ ...good, network: "abc@1-x" }));
    const newest = fs.readdirSync(at(BACKUP_DIR)).sort()[0];
    expect((await run(["rollback", newest.slice(0, -5)])).text).to.match(/moved to the ledger/);
    fs.writeFileSync(at(path.join(BACKUP_DIR, newest)), JSON.stringify({ ...read(path.join(BACKUP_DIR, newest)), config: "{}" }));
    expect((await run(["rollback", newest.slice(0, -5)])).text).to.match(/damaged/);
  });

  it("keeps the last ten backups", async () => {
    for (let i = 0; i < 13; i++) expect((await local({ op: "set", key: "debug", value: i % 2 === 0 })).code).to.equal(0);
    expect(fs.readdirSync(at(BACKUP_DIR)).filter((f) => f.endsWith(".json"))).to.have.length(10);
  });

  it("a lock held by a running command refuses; one left by a process that is gone does not", async () => {
    fs.mkdirSync(at(BACKUP_DIR));
    fs.writeFileSync(at(`${BACKUP_DIR}/lock`), String(process.pid));
    expect((await local({ op: "set", key: "debug", value: true })).text).to.match(/another config command/);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(at(`${BACKUP_DIR}/lock`), String(gone));
    expect((await local({ op: "set", key: "debug", value: true })).code).to.equal(0);
    expect(fs.existsSync(at(`${BACKUP_DIR}/lock`))).to.equal(false);
  });

  it("stopped after any write, the node does not start as a network of one, and the same command finishes the change", async () => {
    // The last key arriving: neighbours.json marked, then config.json, then neighbours.json
    const steps: (() => Promise<any>)[] = [() => setup(), () => local(key("10.0.0.12", LEEDS), key("10.0.0.13", YORK))];
    const real = fs.renameSync;
    const realRm = fs.rmSync;
    // The module itself, so the command sees the change
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const module = require("fs");
    for (const [i, step] of steps.entries()) {
      for (let stopAt = 1; stopAt <= 4; stopAt++) {
        fs.rmSync(at("owner"), { recursive: true, force: true });
        fs.rmSync(at(BACKUP_DIR), { recursive: true, force: true });
        const fresh = structuredClone(DEFAULTS);
        fresh.neighbourhood.push({ identity: rsa(OWN), host: "127.0.0.1", port: "5260" });
        fs.writeFileSync(at("config.json"), JSON.stringify(fresh));
        if (i === 1) await setup();
        const start = fs.readFileSync(at("config.json"), "utf8");
        let n = 0;
        module.renameSync = (a: string, b: string) => {
          if (++n >= stopAt) throw new Error("stopped here");
          return real(a, b);
        };
        // A process that is gone cannot tidy up either
        module.rmSync = (f: string, o: any) => {
          if (n >= stopAt && String(f).endsWith("neighbours.json")) throw new Error("stopped here");
          return realRm(f, o);
        };
        let r;
        try {
          r = await step();
        } finally {
          module.renameSync = real;
          module.rmSync = realRm;
        }
        expect(r.code, `step ${i} write ${stopAt}`).to.equal(1);
        const config = read("config.json");
        const check = startCheck(config, dir);
        // Before the first write nothing has happened; after it, it must say why it will not start
        if (i === 1 || stopAt > 2) expect(check.refuse, `step ${i} write ${stopAt}`).to.be.a("string");
        else expect(fs.readFileSync(at("config.json"), "utf8")).to.equal(start);
        r = await step();
        expect(r.code, r.text).to.equal(0);
        expect(read("config.json").neighbourhood).to.have.length(i === 0 ? 1 : 3);
        expect(read(NEIGHBOURS_FILE)).to.not.have.property("writing");
        expect(read(NEIGHBOURS_FILE).setup.state).to.equal(i === 0 ? "waiting" : "done");
      }
    }
  });

  it("when config.json cannot be written, nothing is left changed and the node can restart", async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const module = require("fs");
    const real = fs.renameSync;
    const failing = async (step: () => Promise<any>) => {
      module.renameSync = (a: string, b: string) => {
        if (b.endsWith("config.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return real(a, b);
      };
      try {
        return await step();
      } finally {
        module.renameSync = real;
      }
    };
    expect((await failing(setup)).text).to.match(/ENOSPC/);
    expect(fs.existsSync(at(NEIGHBOURS_FILE))).to.equal(false);
    await setup();
    const before = [fs.readFileSync(at("config.json"), "utf8"), fs.readFileSync(at(NEIGHBOURS_FILE), "utf8")];
    expect((await failing(() => local(key("10.0.0.12", LEEDS)))).code).to.equal(1);
    expect([fs.readFileSync(at("config.json"), "utf8"), fs.readFileSync(at(NEIGHBOURS_FILE), "utf8")]).to.deep.equal(before);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).to.deep.equal([]);
    expect(fs.existsSync(at(`${BACKUP_DIR}/lock`))).to.equal(false);
  });

  it("a setup prints this node's entry as the operation the other nodes apply, and prints it again", async () => {
    for (const r of [await setup(), await setup()]) {
      const op = JSON.parse(r.text.split("\n").pop()!);
      expect(op).to.deep.equal({ op: "neighbour.key", ...read("config.json").neighbourhood[0] });
      expect(() => parseChange(JSON.stringify(change(op)), "local")).to.not.throw();
      expect(r.text).to.not.contain("PRIVATE");
    }
  });

  it("a dashboard change id, a missing file name and unknown words are refused", async () => {
    const policyFile = at("no-policy.json");
    expect((await run(["apply", "cc_abc"], {}, { policyFile })).text).to.match(/no change from the dashboard can be applied/);
    expect((await run(["apply"], {}, { policyFile })).text).to.match(/usage/);
    expect((await run(["apply", "cc_abc"], { local: "b" })).text).to.match(/usage/);
    expect((await run(["rollback"], { dryRun: true })).text).to.match(/--dry-run is for apply/);
    expect((await run(["apply"], { setup: true })).text).to.match(/needs a file/);
    expect((await run(["apply"], { setup: "a", local: "b" })).text).to.match(/usage/);
    expect((await run(["edit"])).text).to.match(/usage/);
  });

  it("the built program: --setup-only, then config apply, then a refused start", function () {
    this.timeout(30000);
    fs.rmSync(at("config.json"));
    fs.rmSync(at(".identity"));
    const ledger = path.join(__dirname, "../packages/activeledger/lib/index.js");
    const cli = (...args: string[]) => {
      const r = spawnSync(process.execPath, [ledger, ...args], { cwd: dir, encoding: "utf8", timeout: 20000 });
      return { code: r.status, text: r.stdout + r.stderr };
    };
    expect(cli("config", "validate").text).to.match(/--setup-only/);
    expect(fs.existsSync(at(".identity"))).to.equal(false);
    expect(cli("--setup-only").code).to.equal(0);
    expect(fs.existsSync(at(".chain"))).to.equal(false);
    write(SETUP, "setup.json");
    const r = cli("config", "apply", "--setup", "setup.json", "--yes");
    expect(r.code, r.text).to.equal(0);
    const started = cli("start");
    expect(started.code).to.equal(1);
    expect(started.text).to.match(/not set up yet: the public key is missing for leeds/);
    expect(fs.existsSync(at(".ds"))).to.equal(false);
    expect(fs.existsSync(at(".chain"))).to.equal(false);
  });
});
