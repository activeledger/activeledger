import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import { generateKeyPairSync } from "crypto";
import { ConfigView, FindPackage, configView, packageFinder, readConfigView } from "../packages/agent/src/configview";
import { publicConfig, readPublicPem, removePublicConfig, writePublicConfig } from "../packages/agent/src/publicconfig";

const KEYS = [
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=\n-----END PUBLIC KEY-----",
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=\n-----END PUBLIC KEY-----",
];
const node = (i: number, more: any = {}) => ({ host: `10.0.0.${i + 11}`, port: "5260", identity: { type: "ed25519", public: KEYS[i] }, ...more });
const VERSIONS: Record<string, string> = { dayjs: "1.11.13", "@scope/lib": "2.0.0" };
const findPackage: FindPackage = (_ns, name) => (VERSIONS[name] ? { version: VERSIONS[name], found: "node" } : name === "crypto" ? { version: "built in", found: "nodejs" } : { version: "not installed", found: "" });
const view = (config: any): ConfigView => configView(config, readPublicPem, { engine: "5.20.2", findPackage })!;
const base = (): any => ({
  chain: { id: 7 },
  build: 51360,
  consensus: { reached: 60 },
  host: "10.0.0.11:5260",
  neighbourhood: [node(0), node(1)],
  security: {
    signedConsensus: true,
    deploy: { allowlist: ["b".repeat(64), "a".repeat(64)] },
    namespace: { myorg: { std: ["crypto"], external: ["dayjs", "@scope/lib"], policy: { allowDatabases: ["activeledger_b", "activeledger_a"], allowLocalLibs: true }, allowHttp: ["rates.internal:8080", "10.9.8.7"] } },
  },
});
const row = (v: ConfigView, id: string) => v.rows.find((r) => r.id === id);

describe("Config view: the node's matching code", () => {
  it("gives a fixed config fixed codes, so every release of one format agrees", () => {
    const v = view(base());
    expect(v.format).to.equal(1);
    expect({ code: v.code.slice(0, 8), ...Object.fromEntries(Object.entries(v.groups).map(([k, h]) => [k, h.slice(0, 8)])) }).to.deep.equal(EXPECTED);
  });

  it("does not change for order, spacing, repeats, a setting written out at its default, or what belongs to one machine", () => {
    const want = view(base()).code;
    const same: Array<[string, (c: any) => void]> = [
      ["order of the nodes", (c) => c.neighbourhood.reverse()],
      ["line ends and spaces in a key", (c) => (c.neighbourhood[0].identity.public = `  ${KEYS[0].replace(/\n/g, "\r\n")}\n\n`)],
      ["addresses and names of nodes", (c) => c.neighbourhood.forEach((n: any, i: number) => Object.assign(n, { host: `node${i}.example`, port: 1 + i, name: `n${i}` }))],
      ["order of lists", (c) => { c.security.deploy.allowlist.reverse(); c.security.namespace.myorg.external.reverse(); c.security.namespace.myorg.policy.allowDatabases.reverse(); }],
      ["a package named twice, or as a Node.js one", (c) => { c.security.namespace.myorg.external.push("dayjs", "crypto"); c.security.namespace.myorg.std = []; }],
      ["defaults written out", (c) => Object.assign(c.security, { hardenedKeys: false, territorial: true, contractIsolation: "inprocess", contractEgress: { storage: "deny", timeoutSeconds: 5, maxResponseBytes: 2097152, verifyTls: false } })],
      ["a namespace with nothing set", (c) => (c.security.namespace.other = { external: [], policy: { allowEval: false } })],
      ["a number written as text", (c) => { c.chain.id = "7"; c.consensus.reached = "60"; c.build = "51360"; }],
      ["this machine", (c) => Object.assign(c, { host: "192.168.1.1:1", debug: true, db: { url: "http://u:p@x:1" }, log: { format: "json" }, autostart: { restore: true }, p2pStream: false, remote: true, name: "York" })],
      ["limits, proxies, the token and storage ports", (c) => Object.assign(c.security, { maxRequestBytes: 1, trustedProxies: ["10.0.0.2"], adminToken: "hunter2", contractEgress: { protect: [5984] } })],
      ["contract time limits at their defaults, as text too", (c) => Object.assign(c, { contractCheckTimeout: 10000, contractMaxTimeout: "20" })],
      ["a namespace's limits set to the general ones", (c) => Object.assign(c.security.namespace.myorg.policy, { requestTimeoutSeconds: 5, maxResponseBytes: 2097152 })],
      ["a switch the engine reads as on", (c) => { c.security.signedConsensus = 1; c.security.namespace.myorg.policy.allowLocalLibs = "yes"; }],
      ["hosts without TLS", (c) => (c.security.namespace.myorg.allowHttp = ["elsewhere:1"])],
    ];
    for (const [what, change] of same) {
      const c = base();
      change(c);
      expect(view(c).code, what).to.equal(want);
    }
  });

  it("changes the code of the group a setting is in, and the whole one, for each thing it covers", () => {
    const want = view(base());
    const cases: Array<[string, (c: any) => void]> = [
      ["network", (c) => (c.chain.id = 8)],
      ["network", (c) => (c.build = 51350)],
      ["network", (c) => (c.consensus.reached = 61)],
      ["nodes", (c) => c.neighbourhood.pop()],
      ["nodes", (c) => (c.neighbourhood[0].attest = { type: "ed25519", public: KEYS[1] })],
      ["packages", (c) => c.security.namespace.myorg.external.push("not-there")],
      ["packages", (c) => (c.security.namespace.other = { external: ["dayjs"] })],
      ["security", (c) => c.security.deploy.allowlist.pop()],
      ["security", (c) => (c.security.namespace.myorg.policy.allowDatabases = true)],
      ["security", (c) => (c.security.namespace.myorg.policy.requestTimeoutSeconds = 9)],
      ...["encryptedConsensus", "hardenedKeys", "signedOutputs"].map((k): [string, (c: any) => void] => ["security", (c) => (c.security[k] = true)]),
      ["security", (c) => (c.security.signedConsensus = false)],
      ["security", (c) => (c.security.territorial = false)],
      ["security", (c) => (c.security.contractIsolation = "isolate")],
      ["security", (c) => (c.contractCheckTimeout = 5000)],
      ["security", (c) => (c.contractMaxTimeout = 10)],
      ["security", (c) => (c.security.namespace.myorg.policy.allowEval = 1)],
      // Its own limit is what counts, so the general one's default is a change here
      ["security", (c) => { c.security.contractEgress = { timeoutSeconds: 9 }; c.security.namespace.myorg.policy.requestTimeoutSeconds = 5; }],
      ["security", (c) => (c.security.deploy.enforceContractOwnership = true)],
      ...Object.entries({ storage: "open", verifyTls: true, timeoutSeconds: 6, maxResponseBytes: 1 }).map(([k, v]): [string, (c: any) => void] => ["security", (c) => (c.security.contractEgress = { [k]: v })]),
    ];
    for (const [group, change] of cases) {
      const c = base();
      change(c);
      const got = view(c);
      expect(Object.keys(got.groups).filter((g) => (got.groups as any)[g] !== (want.groups as any)[g]), String(change)).to.deep.equal([group]);
      expect(got.code).to.not.equal(want.code);
    }
    VERSIONS.dayjs = "1.11.14";
    try {
      expect(view(base()).groups.packages).to.not.equal(want.groups.packages);
    } finally {
      VERSIONS.dayjs = "1.11.13";
    }
  });

  it("names what no code covers, without its value, and never holds a secret", () => {
    const c = base();
    const key = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    Object.assign(c.security, { adminToken: "hunter2", trustedProxies: ["10.7.7.7"], newSetting: "hunter3", "10.6.6.6": 1, contractEgress: { allow: { myorg: ["127.0.0.1:5259/activeledger_w", "u:hunter4@x"] }, later: "hunter5" } });
    Object.assign(c.security.namespace.myorg, { extra: "hunter6", external: ["/opt/hunter7", "dayjs"] });
    c.security.namespace.myorg.policy.allowNew = "hunter8";
    c.neighbourhood.push({ host: "10.0.0.13", port: 1, identity: { type: "ed25519", public: key } });
    c.hybrid = { enabled: true, token: "hunter9" };
    const v = view(c);
    expect(v.rows.filter((r) => r.group === "note").map((r) => [r.id, r.value])).to.have.deep.members([
      ["hybrid", null], ["security.newSetting", null], ["security.?", null], ["security.contractEgress.later", null], ["security.contractEgress.allow.myorg", 2],
      ["neighbourhood", null], ["security.namespace.myorg.external.?", null], ["security.namespace.myorg.policy.allowNew", null], ["security.namespace.myorg.extra", null], ["security.namespace.myorg.allowHttp", 2],
    ]);
    const all = JSON.stringify(v);
    expect(all).to.not.match(/hunter|PRIVATE|10\.6\.6\.6|10\.7\.7\.7/);
    expect(all).to.not.include(key.split("\n")[1]);
    expect(v.rows.filter((r) => r.group === "nodes").map((r) => r.id)).to.include("unreadable key");
    // Addresses are apart, so the rest can go to an owner who may not see them
    expect(JSON.stringify({ ...v, addresses: undefined })).to.not.match(/\d+\.\d+\.\d+\.\d+|rates\.internal/);
    expect(v.addresses!.lists["security.namespace.myorg.allowHttp"]).to.deep.equal(["10.9.8.7", "rates.internal:8080"]);
  });

  it("does not repeat or hash a value that is in the wrong place: it is a row in no code", () => {
    const notes = (change: (c: any) => void) => {
      const c = base();
      change(c);
      const v = view(c);
      expect(JSON.stringify(v)).to.not.match(/hunter|192\.168|db\.internal/);
      return v.rows.filter((r) => r.group === "note" && r.value === null).map((r) => r.id);
    };
    expect(notes((c) => c.security.namespace.myorg.external.push("192.168.1.9", "db.internal"))).to.deep.equal(Array(2).fill("security.namespace.myorg.external.?"));
    for (const list of [["hunter2"], ["a".repeat(64), "hunter2"], ["a".repeat(64), 5], "hunter2", { hunter: 1 }]) expect(notes((c) => (c.security.deploy.allowlist = list))).to.deep.equal(["security.deploy.allowlist"]);
    expect(notes((c) => (c.security.contractIsolation = "hunter2"))).to.deep.equal(["security.contractIsolation"]);
    expect(notes((c) => (c.security.namespace.myorg.policy.allowDatabases = ["hunter2"]))).to.deep.equal(["security.namespace.myorg.policy.allowDatabases"]);
    expect(notes((c) => (c.contractMaxTimeout = "hunter2"))).to.deep.equal(["contractMaxTimeout"]);
    // A dotted name that is installed is a package, and a prefixed id is a stream's
    VERSIONS["socket.io"] = "4.8.1";
    try {
      expect(notes((c) => { c.security.namespace.myorg.external.push("socket.io"); c.security.deploy.allowlist = [`al${"a".repeat(64)}`]; })).to.deep.equal([]);
    } finally {
      delete VERSIONS["socket.io"];
    }
  });

  it("tells keys of other types apart, and never hashes one that may be private", () => {
    const nodes = (type: string, key: string) => {
      const c = base();
      c.neighbourhood[1].identity = { type, public: key };
      const v = view(c);
      return { code: v.groups.nodes, id: v.rows.filter((r) => r.group === "nodes")[1].id, noted: v.rows.some((r) => r.id === "neighbourhood") };
    };
    const pq = (byte: number) => Buffer.alloc(1952, byte).toString("base64");
    const seen = [
      nodes("secp256k1", `0x02${"ab".repeat(32)}`), nodes("secp256k1", `0x03${"ab".repeat(32)}`), nodes("secp256k1", `0x04${"ab".repeat(64)}`),
      nodes("ml-dsa-65", pq(1)), nodes("ml-dsa-65", pq(2)), nodes("other", KEYS[1]),
    ];
    expect(new Set(seen.map((s) => s.code)).size).to.equal(seen.length);
    for (const s of seen) expect([/^[0-9a-f]{64}$/.test(s.id), s.noted]).to.deep.equal([true, false]);
    expect(nodes("secp256k1", `  0x02${"AB".repeat(32)}\n`).code).to.equal(seen[0].code);
    const secret = generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey;
    for (const key of [`0x${"cd".repeat(32)}`, "cd".repeat(32), Buffer.alloc(4032, 3).toString("base64"), String(secret.export({ type: "sec1", format: "pem" })), "hunter2"]) {
      expect(nodes("secp256k1", key)).to.include({ id: "unreadable key", noted: true });
    }
  });

  it("says nothing while a network that keeps its settings on the ledger has not given them, and is in the public config beside what older agents read", () => {
    expect(configView({ network: "abc@1", build: 51360 }, readPublicPem)).to.equal(null);
    expect(configView({ ...base(), network: "abc@1" }, readPublicPem)).to.not.equal(null);
    const pub = publicConfig(base());
    expect(pub.schema).to.equal(1);
    expect(pub.fingerprint).to.match(/^[0-9a-f]{8}$/);
    expect(pub.view!.groups.network).to.equal(view(base()).groups.network);
  });

  it("keeps the addresses in a file of their own, removed with the public config", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-view-"));
    const file = path.join(dir, "owner", "config.public.json");
    const other = path.join(dir, "owner", "config.addresses.json");
    writePublicConfig(base(), file);
    expect(fs.readFileSync(file, "utf8")).to.not.match(/10\.0\.0\.12|rates\.internal/);
    const kept = JSON.parse(fs.readFileSync(other, "utf8"));
    expect(kept.code).to.equal(JSON.parse(fs.readFileSync(file, "utf8")).view.code);
    expect(kept.nodes).to.have.length(2);
    expect(fs.statSync(other).mode & 0o007).to.equal(0);
    writePublicConfig({ ...base(), network: "abc@1", neighbourhood: undefined }, file);
    expect(fs.existsSync(other)).to.equal(false);
    writePublicConfig(base(), file);
    removePublicConfig({}, file);
    expect(fs.readdirSync(path.dirname(file))).to.deep.equal([]);
  });

  it("finds a package where a contract would, without loading it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-view-"));
    const put = (at: string, name: string, version: string, more: any = {}) => {
      fs.mkdirSync(path.join(dir, at, name), { recursive: true });
      fs.writeFileSync(path.join(dir, at, name, "package.json"), JSON.stringify({ name, version, main: "index.js", ...more }));
      fs.writeFileSync(path.join(dir, at, name, "index.js"), 'throw new Error("loaded")');
    };
    put("node/contracts/node_modules", "near", "3.0.0");
    put("node/node_modules", "near", "2.0.0");
    put("node/node_modules", "beside", "2.1.0");
    put("engine/node_modules", "beside", "9.0.0");
    put("engine/node_modules", "withengine", "1.0.0");
    put("node/node_modules", "esmonly", "1.0.0", { exports: { import: "./index.js" } });
    fs.writeFileSync(path.join(dir, "engine", "run.js"), "");
    const find = packageFinder(path.join(dir, "engine", "run.js"), path.join(dir, "node"));
    expect(["near", "beside", "withengine", "esmonly", "absent", "crypto", "node:fs"].map((n) => find("myorg", n))).to.deep.equal([
      { version: "3.0.0", found: "contracts" },
      { version: "2.1.0", found: "node" },
      { version: "1.0.0", found: "engine" },
      { version: "cannot be loaded", found: "" },
      { version: "not installed", found: "" },
      { version: "built in", found: "nodejs" },
      { version: "built in", found: "nodejs" },
    ]);
  });
});

describe("Config view: what the agent gives out", () => {
  it("leaves the addresses out unless asked, and takes nothing it does not know from the node's file", () => {
    const file = JSON.parse(JSON.stringify(view(base())));
    file.extra = "x";
    file.rows.push({ group: "nodes" }, { group: "else", id: "x", value: 1 }, null, { group: "note", id: "n".repeat(9999), value: { a: 1 }, more: 1 });
    const out = readConfigView(file)!;
    expect(out).to.not.have.any.keys("addresses", "extra");
    expect(JSON.stringify(out)).to.not.match(/10\.0\.0\.|rates\.internal/);
    expect(out.rows).to.have.length(view(base()).rows.length + 1);
    expect(out.rows.at(-1)).to.deep.equal({ group: "note", id: "n".repeat(400), value: null });
    const addresses = { code: file.code, ...file.addresses };
    expect(readConfigView(file, { ...addresses, code: "0".repeat(64) })).to.not.have.property("addresses");
    expect(readConfigView(file, addresses)!.addresses!.nodes.map((n) => n.address)).to.deep.equal(["10.0.0.11:5260", "10.0.0.12:5260"]);
  });
  it("gives none for an older node's file, or one that is not whole", () => {
    for (const raw of [undefined, null, 1, {}, { ...view(base()), code: "<b>" }, { ...view(base()), groups: {} }, { ...view(base()), rows: "x" }]) expect(readConfigView(raw, {})).to.equal(undefined);
  });
});

describe("Config view: the page", () => {
  const UI = path.join(__dirname, "../packages/agent/src/ui");
  const page = () => {
    const els: Record<string, any> = {};
    const el = (id: string) => (els[id] ??= { id, hidden: false, textContent: "", innerHTML: "", value: "", className: "", addEventListener: (_e: string, f: any) => (els[id].on = f), focus: () => undefined });
    const ctx: any = {
      $: el,
      esc: (v: any) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
      short: (v: string) => String(v).slice(0, 8),
      td: (l: string, h: string) => `<td data-label="${l}">${h}</td>`,
      kv: (rows: any[]) => rows.map((r) => r.join("=")).join(";"),
      fieldText: String,
      stamp: String,
      bytes: (n: number) => `${n / 1048576} MiB`,
      pageSession: 0,
      redraw: (id: string, html: string) => (el(id).innerHTML = html),
      document: { addEventListener: () => undefined, querySelector: () => null, querySelectorAll: () => [] },
    };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(UI, "config.js"), "utf8") + "\nObject.assign(globalThis, { cv, cvRender, cvReport, cvRead, cvCompare, cvClear, cvRefresh });", ctx);
    return { ctx, els };
  };
  const cfg = (config = base(), addresses = false, name = "Leeds") => ({ known: true, writtenAt: "2026-12-26T12:00:00.000Z", fingerprint: "abcd1234", fields: { build: 1 }, reportName: name, view: JSON.parse(JSON.stringify(readConfigView(view(config), addresses ? { code: view(config).code, ...view(config).addresses } : undefined))) });
  const report = (ctx: any, config: any, name = "York") => JSON.stringify(ctx.cvReport(cfg(config, true, name)));

  it("shows the short codes, and what differs from the default", () => {
    const { ctx, els } = page();
    ctx.cvRender(cfg());
    expect(els["cv-code"].textContent).to.match(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(els["cfg-line"].innerHTML).to.include(els["cv-code"].textContent);
    expect(els["cfg-line"].innerHTML).to.not.include("abcd1234");
    expect(els["cfg-card"].hidden).to.equal(true);
    expect(els["cv-rows"].innerHTML).to.match(/Sign messages between nodes.*?On <span class="tag">changed from default/).and.include("60%, 2 of 2 nodes").and.include("2 entries");
    expect(els["cv-rows"].innerHTML).to.include("2 MiB (2097152 bytes)").and.include("<span>10 s").and.include("<span>20 min").and.not.match(/\((ms|seconds|minutes)/);
    expect(els["cv-rows"].innerHTML).to.not.match(/rates\.internal|10\.0\.0\./);
    ctx.cvRender(cfg(base(), true));
    expect(els["cv-rows"].innerHTML).to.include("rates.internal:8080").and.include("10.0.0.12:5260");
  });

  it("does not plainly say that nodes match while either has a setting in no code, and lists it beside the differences", () => {
    const cases: Array<[string, (c: any) => void, string]> = [
      ["hybrid.admission", (c) => (c.hybrid = { admission: "open" }), "Hybrid rules"],
      ["hybrid.admission, not enabled", (c) => (c.hybrid = { enabled: false, admission: { allowlist: [] } }), "Hybrid rules"],
      ["an unknown security setting", (c) => (c.security.newSetting = true), "security.newSetting"],
      ["allowHttp", (c) => (c.security.namespace.myorg.allowHttp = ["a:1"]), "Hosts without TLS"],
    ];
    for (const [what, change, label] of cases) {
      for (const sides of [["mine"], ["theirs"], ["mine", "theirs"]]) {
        const plain = base();
        delete plain.security.namespace.myorg.allowHttp;
        const [mine, theirs] = ["mine", "theirs"].map((side) => {
          const c = JSON.parse(JSON.stringify(plain));
          if (sides.includes(side)) change(c);
          return c;
        });
        const { ctx, els } = page();
        ctx.cvRender(cfg(mine));
        ctx.cvCompare(report(ctx, theirs));
        const says = els["cv-result-text"].textContent;
        expect(says, `${what} ${sides}`).to.match(/^The codes match York\. 1 setting is not covered by the code: compare it by hand/);
        expect(els["cv-result"].className).to.include("warn");
        expect(els["cv-rows"].innerHTML).to.include(label);
        expect(els["cv-rows"].innerHTML.match(/<tr/g)).to.have.length(1);
        expect(els["cv-seg"].innerHTML).to.include(`Differences (${sides.length === 2 ? 0 : 1}), by hand (1)`);
      }
    }
  });

  it("compares with a report: what matches, and only the rows that differ", () => {
    const { ctx, els } = page();
    const plain = base();
    delete plain.security.namespace.myorg.allowHttp;
    ctx.cvRender(cfg(plain));
    ctx.cvCompare(report(ctx, plain));
    expect(els["cv-result-text"].textContent).to.equal("This node matches York. The nodes' addresses are in no code: compare them too.");
    expect(els["cv-result"].className).to.not.include("warn");
    // Another engine is named, and does not make the codes differ
    ctx.cvCompare(JSON.stringify({ ...JSON.parse(report(ctx, plain)), engine: "5.20.1" }));
    expect(els["cv-result-text"].textContent).to.match(/^This node matches York\..* York runs engine 5\.20\.1, this node 5\.20\.2\.$/);
    ctx.cvRender(cfg());
    expect(els["cv-groups"].innerHTML.match(/Matches York/g)).to.have.length(4);
    const other = base();
    other.security.contractEgress = { verifyTls: true };
    other.security.namespace.myorg.external = ["dayjs"];
    other.security.namespace.myorg.allowHttp = ["a:1"];
    ctx.cvCompare(report(ctx, other));
    expect(els["cv-result-text"].textContent).to.match(/^This node does not match York: its code is [0-9A-F-]{9}\. 1 setting is not covered/);
    expect(els["cv-seg"].innerHTML).to.include("Differences (3)");
    expect(els["cv-rows"].innerHTML.match(/<tr/g)).to.have.length(3);
    expect(els["cv-rows"].innerHTML).to.include("Verify TLS for contract requests").and.include("Not approved").and.include("1 entry");
    ctx.cvClear();
    expect(ctx.cv.other).to.equal(null);
    expect(els["cv-rows"].textContent + els["cv-code"].textContent).to.equal("");
  });

  it("does not call two formats different: it asks for both nodes to be updated", () => {
    const { ctx, els } = page();
    ctx.cvRender(cfg());
    ctx.cvCompare(JSON.stringify({ ...JSON.parse(report(ctx, base())), format: 2 }));
    expect(els["cv-result-text"].textContent).to.match(/^York cannot be compared.*Update both nodes/);
    expect(els["cv-groups"].innerHTML).to.not.match(/differ|Matches/);
  });

  it("puts no address in a report, and refuses or shows as text whatever is in another's", () => {
    const { ctx, els } = page();
    expect(report(ctx, base())).to.not.match(/10\.0\.0\.|10\.9\.8|rates\.internal|addresses/);
    ctx.cvRender(cfg());
    const good = JSON.parse(report(ctx, base()));
    for (const [text, says] of [
      ["", /not a report/], ["[]", /not a config report/], ["null", /not a config report/], ["x".repeat(1024 * 1024 + 1), /too large/],
      [JSON.stringify({ ...good, rows: [{ group: "__proto__", id: "x", value: 1 }] }), /not complete/],
      [JSON.stringify({ ...good, rows: [{ group: "note", id: "x", value: { a: 1 } }] }), /not complete/],
      [JSON.stringify({ ...good, code: "7F3A-91C2" }), /not complete/],
    ] as Array<[string, RegExp]>) {
      ctx.cvCompare(text);
      expect(els["cv-msg"].textContent).to.match(says);
      expect(ctx.cv.other).to.equal(null);
    }
    const evil = "<img src=x onerror=alert(1)>";
    ctx.cvCompare(JSON.stringify({ ...good, node: evil, engine: evil, rows: [...good.rows, { group: "note", id: evil, value: evil }, { group: "packages", id: `${evil} ${evil}`, value: evil }] }));
    const drawn = Object.values(els).map((e: any) => e.innerHTML).join("");
    expect(drawn).to.include("&#60;img");
    expect(drawn).to.not.include("<img");
  });

  it("draws the config again only when it changed, and says when the addresses cannot be read", async () => {
    const { ctx, els } = page();
    let body: any = { ...cfg(), asOf: "1" };
    ctx.signedGet = async () => ({ status: 200, body });
    ctx.cvRender(body);
    els["cv-rows"].innerHTML = "kept";
    body = { ...cfg(), asOf: "2" };
    await ctx.cvRefresh();
    expect([els["cv-rows"].innerHTML, els["cv-unread"].hidden]).to.deep.equal(["kept", true]);
    body = { ...cfg(), addressesUnread: true };
    await ctx.cvRefresh();
    expect(els["cv-rows"].innerHTML).to.include("<tr");
    expect(els["cv-unread"].hidden).to.equal(false);
  });

  it("shows an older node's fields and fingerprint as before, and says when the ledger's settings are awaited", () => {
    const { ctx, els } = page();
    ctx.cvRender({ ...cfg(), view: undefined });
    expect([els.cv.hidden, els["cv-match"].hidden, els["cfg-card"].hidden]).to.deep.equal([true, true, false]);
    expect(els["cfg-line"].innerHTML).to.include("Config fingerprint").and.include("abcd1234").and.include('href="#network"');
    expect(els.cfg.innerHTML).to.include("build=1");
    ctx.cvRender({ ...cfg(), view: null });
    expect(els.cfg.innerHTML).to.include("from the ledger");
    ctx.cvRender({ known: false, reason: "no public config" });
    expect(els.cfg.innerHTML).to.include("no public config");
  });
});

const EXPECTED = { code: "6ea44624", network: "03f4bc4f", security: "6befcaa2", nodes: "2407940a", packages: "b1b11021" };
