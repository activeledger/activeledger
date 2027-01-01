import { expect } from "chai";
import "mocha";
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const repo = path.resolve(__dirname, "..");
const SH = path.join(repo, "scripts/dashboard-install/install.sh");
const PS1 = path.join(repo, "scripts/dashboard-install/install.ps1");
const GEN = path.join(repo, "scripts/make-installer-release.mjs");
const V = "5.15.0";
const sha256 = (b: string | Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const canon = (v: any): any =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const signerKey = () => crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
const KEY = signerKey();

const baseConfig = (): any => ({
  v: 1,
  release: V,
  os: "linux",
  expires: new Date(Date.now() + 3600e3).toISOString(),
  expectHost: "",
  nodeDir: "/var/lib/activeledger/node",
  nodeUser: "activeledger",
  name: "Node A",
  ownerLabel: "alice",
  components: ["agent", "updater"],
  claimHash: sha256("ABCD-EFGH-JKMN-PQRS-TVWX-YZ01"),
  listen: { host: "127.0.0.1", port: 5265 },
  tls: { mode: "off", hostnames: [], addresses: [], certFile: "", keyFile: "" },
  windows: null,
  thresholds: "one",
  updates: { catalogUrl: "https://releases.example/catalog.json", signers: [{ id: "r1", key: KEY }], threshold: 1, firstInstall: true },
  profile: null,
  setup: null,
});
const SETUP = () => ({
  v: 1,
  kind: "activeledger.config-change",
  ops: [
    { op: "self", host: "10.0.0.11", port: 5260 },
    { op: "set", key: "chain.id", value: 7 },
    { op: "set", key: "consensus.reached", value: 60 },
    { op: "set", key: "build", value: 51300 },
    { op: "set", key: "dashboard.enabled", value: true },
    { op: "neighbour.add", host: "10.0.0.12", port: 5260, name: "leeds" },
  ],
});
const encode = (c: any, raw?: string) => {
  const json = raw ?? JSON.stringify(canon(c));
  return { b64: Buffer.from(json, "utf8").toString("base64"), sha: sha256(Buffer.from(json, "utf8")) };
};

const SHIMS: Record<string, string> = {
  id: `case "$*" in
  -u) echo "\${SHIM_UID:-0}" ;;
  "-u root"|"-u activeledger") echo "$REAL_UID" ;;
  "-gn activeledger") echo nodegrp ;;
  "-u al-agent") [ -f "$SHIM_STATE/al-agent" ] && echo "\${SHIM_AGENT_UID:-$REAL_UID}" || exit 1 ;;
  "-Gn al-agent") [ -f "$SHIM_STATE/al-agent" ] && echo al-agent || exit 1 ;;
  *) exit 1 ;;
esac`,
  getent: `case "$1 $2" in
  "passwd al-agent") [ -f "$SHIM_STATE/al-agent" ] && echo "al-agent:x:$REAL_UID:$REAL_GID::/:/usr/sbin/nologin" || exit 2 ;;
  "group root"|"group nodegrp") echo "$2:x:$REAL_GID:" ;;
  "group al-agent") [ -f "$SHIM_STATE/al-agent" ] && echo "al-agent:x:$REAL_GID:" || exit 2 ;;
  *) exit 2 ;;
esac`,
  useradd: `touch "$SHIM_STATE/al-agent"`,
  groupadd: `:`,
  userdel: `[ -z "\${SHIM_USERDEL_FAILS:-}" ] || exit 8; rm -f "$SHIM_STATE/al-agent"`,
  systemctl: `case "$1" in
  is-active) [ -f "$SHIM_STATE/on-$3" ] || exit 3
    # An agent that stops at once: up when it is first asked, then waiting to be started again
    if [ -n "\${SHIM_AGENT_STOPS:-}" ] && [ "$3" = activeagent.service ]; then
      echo x >> "$SHIM_STATE/asked"; [ $(( $(wc -l < "$SHIM_STATE/asked") % 3 )) -eq 1 ] || exit 3
    fi ;;
  is-enabled) [ -f "$SHIM_STATE/on-$3" ] ;;
  enable) touch "$SHIM_STATE/on-$3" ;;
  disable) rm -f "$SHIM_STATE/on-$3" ;;
  *) : ;;
esac`,
  runuser: `case "$1 $2 $3" in "-u activeledger --") shift 3; exec "$@" ;; *) echo "tls-info from the shim" ;; esac`,
  npm: `if [ "$1 $2 $3 $4 $5 $6" = "--userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/" ]; then shift 6
elif [ "$1 $2 $3 $4" = "--userconfig /dev/null --registry https://registry.npmjs.org/" ] && [ -n "\${SHIM_NPM_ROOT_CONFIGURED:-}" ]; then shift 4
  case "$1" in root) echo "$SHIM_NPM_ROOT_CONFIGURED" ;; uninstall) rm -rf "$SHIM_NPM_ROOT_CONFIGURED/$4" ;; esac; exit 0
else echo "npm called without --userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/" >&2; exit 9; fi
case "$1" in
  root) echo "$SHIM_NPM_ROOT" ;;
  pack) cp "$SHIM_TARBALLS/$(printf '%s' "$2" | tr -c 'A-Za-z0-9' _).tgz" "$4/" ;;
  install) n=$(tar -xzOf "$4" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).name')
    mkdir -p "$SHIM_NPM_ROOT/$n"; tar -xzOf "$4" package/package.json > "$SHIM_NPM_ROOT/$n/package.json" ;;
  uninstall) rm -rf "$SHIM_NPM_ROOT/$3" ;;
esac`,
  curl: `exit 1`,
  sleep: `:`,
  install: `skip=0
for a in "$@"; do shift; if [ $skip = 1 ]; then skip=0; continue; fi; case $a in -o|-g) skip=1 ;; *) set -- "$@" "$a" ;; esac; done
exec /usr/bin/install "$@"`,
  chown: `:`,
  mkdir: `/bin/mkdir "$@" || exit $?
for last; do :; done
if [ -n "\${SHIM_SWAP:-}" ] && [ "$last" = "$SHIM_SWAP" ]; then /bin/mv "$last" "$last.moved"; /bin/ln -s "$SHIM_SWAP_TO" "$last"; fi`,
};

const worlds: string[] = [];
afterEach(() => { for (const w of worlds.splice(0)) fs.rmSync(w, { recursive: true, force: true }); });

/** A scratch root with a node folder, a shim folder first on PATH and fake npm tarballs */
const makeWorld = () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "al-dash-install-"));
  worlds.push(tmp);
  const root = path.join(tmp, "root");
  for (const d of ["etc/systemd/system", "var/lib/activeledger/node", "var/log", "opt"]) fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o755 });
  fs.chmodSync(path.join(root, "var/lib/activeledger"), 0o755);
  fs.chmodSync(path.join(root, "var/lib/activeledger/node"), 0o755);
  fs.writeFileSync(path.join(root, "var/lib/activeledger/node/config.json"), "{}");
  fs.writeFileSync(path.join(root, "var/lib/activeledger/node/.identity"), "x");
  const shim = path.join(tmp, "shim"), state = path.join(tmp, "state"), npmRoot = path.join(tmp, "npm-root"), tarballs = path.join(tmp, "tarballs");
  for (const d of [shim, state, npmRoot, tarballs]) fs.mkdirSync(d);
  const log = path.join(tmp, "shim.log");
  for (const [name, body] of Object.entries(SHIMS)) {
    fs.writeFileSync(path.join(shim, name), `#!/bin/sh\necho "${name} $*" >> "$SHIM_LOG"\n${body}\n`, { mode: 0o755 });
  }
  for (const pkg of ["@activeledger/activeagent", "@activeledger/activeupdate"]) {
    const src = path.join(tmp, "src", pkg, "package");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "package.json"), JSON.stringify({ name: pkg, version: V }));
    const file = path.join(tarballs, `${`${pkg}@${V}`.replace(/[^A-Za-z0-9]/g, "_")}.tgz`);
    cp.execFileSync("tar", ["-czf", file, "-C", path.dirname(src), "package"]);
  }
  // The addresses of the host the installer sees
  const net = path.join(tmp, "net.js");
  fs.writeFileSync(net, `const at = (address, internal = false) => [{ address, internal }];
    require("os").networkInterfaces = () => ({ lo: at("127.0.0.1", true), eth0: at("192.168.1.10"), eth1: at("10.0.0.11"), eth2: at("fd00:0:0::5"), wan: at("203.0.113.5") });`);
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    NODE_OPTIONS: `--require ${net}`,
    PATH: `${shim}:${process.env.PATH}`,
    AL_ROOT_PREFIX: root,
    SHIM_LOG: log,
    SHIM_STATE: state,
    SHIM_NPM_ROOT: npmRoot,
    SHIM_TARBALLS: tarballs,
    REAL_UID: String(process.getuid!()),
    REAL_GID: String(process.getgid!()),
    ...extra,
  });
  const run = (script: string, args: string[], extra: Record<string, string> = {}) => {
    const r = cp.spawnSync("sh", [script, ...args], { env: env(extra), encoding: "utf8" });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  return { tmp, root, log, npmRoot, tarballs, state, run };
};

/** Every path under a folder with its mode and bytes */
const snapshot = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n), s = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)} ${s.mode.toString(8)} ${s.isFile() ? sha256(fs.readFileSync(p)) : ""}`);
      if (s.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
};

const stamp = (w: ReturnType<typeof makeWorld>, extra: string[] = []) => {
  const out = path.join(w.tmp, "release");
  const wiz = path.join(w.tmp, "wizard");
  fs.mkdirSync(wiz, { recursive: true });
  fs.writeFileSync(path.join(wiz, "wizard.js"), `var RELEASE = /*RELEASE-BEGIN*/{"version":"0.0.0","stamped":false}/*RELEASE-END*/;\nvar A = 1;\n`);
  fs.writeFileSync(path.join(wiz, "ui.js"), `document.title = "x";\n`);
  fs.writeFileSync(
    path.join(wiz, "index.html"),
    `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'"></head><body><script src="wizard.js"></script>\n<script src="ui.js"></script></body></html>\n`,
  );
  const r = cp.spawnSync("node", [GEN, "--version", V, "--out", out, "--packed", w.tarballs, "--wizard-dir", wiz, ...extra], { encoding: "utf8" });
  return { status: r.status, out: r.stdout, err: r.stderr, dir: out, wiz };
};

describe("dashboard installer (install.sh)", function () {
  this.timeout(60000);

  it("parses with sh -n (shellcheck is run when it is on PATH)", function () {
    expect(cp.spawnSync("sh", ["-n", SH]).status).to.equal(0);
    const sc = cp.spawnSync("sh", ["-c", "command -v shellcheck"]);
    if (sc.status === 0) expect(cp.spawnSync("shellcheck", ["-s", "sh", SH], { encoding: "utf8" }).status).to.equal(0);
    else this.test!.title += " [shellcheck not installed: skipped]";
  });

  it("dry run plans users, folders, modes, packages and units, and writes nothing", () => {
    const w = makeWorld();
    const before = snapshot(w.root);
    const c = encode(baseConfig());
    const r = w.run(SH, ["--dry-run", "--config", c.b64, "--config-sha256", c.sha]);
    expect(r.status, r.err).to.equal(0);
    expect(r.err).to.match(/AL_ROOT_PREFIX is set/);
    expect(r.err).to.match(/not a stamped release/);
    expect(r.out).to.include(`config sha256 ${c.sha}`);
    for (const line of [
      "would create user al-agent",
      "would create dir /etc/activeledger root:root 0755",
      "unchanged dir /var/lib/activeledger",
      "would create dir /var/lib/activeledger/node/owner activeledger:al-agent 2750",
      "would create dir /var/lib/activeledger/node/agent al-agent:al-agent 0700",
      "would create dir /var/lib/activeledger/agent-share al-agent:al-agent 0755",
      "would create dir /opt/activeledger activeledger:nodegrp 0755",
      "would create dir /var/lib/activeledger/update activeledger:nodegrp 0700",
      "would install npm @activeledger/activeagent (no pin",
      "would install npm @activeledger/activeupdate (no pin",
      "would create file /etc/activeledger/agent.json root:al-agent 0640",
      "would create file /etc/activeledger/config-policy.json root:root 0644",
      "would create file /etc/activeledger/update.json root:nodegrp 0640",
      "would create file /etc/activeledger/updater.npmrc root:root 0644",
      "would create file /etc/systemd/system/activeagent.service root:root 0644",
      "would create file /etc/systemd/system/activeupdate.service root:root 0644",
      "would run systemctl daemon-reload",
      "would enable and start unit activeagent.service",
    ])
      expect(r.out).to.include(line);
    expect(r.out).not.to.include("activeagent.socket");
    expect(r.out).not.to.match(/enable and start unit activeupdate/);
    expect(r.out).to.include('"rpId": "localhost"');
    expect(r.out).to.include("ssh -L 5265:127.0.0.1:5265");
    expect(snapshot(w.root)).to.deep.equal(before);
    expect(fs.existsSync(w.log) ? fs.readFileSync(w.log, "utf8") : "").not.to.match(/^(useradd|install|chown|npm (pack|install))/m);
  });

  it("dry run with a port below 1024 plans the socket unit and the HTTPS claim link", () => {
    const w = makeWorld();
    const cfg = baseConfig();
    cfg.components = ["agent"];
    cfg.updates = null;
    cfg.listen = { host: "192.168.1.10", port: 443 };
    cfg.tls = { mode: "local-ca", hostnames: ["node.lan"], addresses: ["192.168.1.10"], certFile: "", keyFile: "" };
    const c = encode(cfg);
    const r = w.run(SH, ["--dry-run", "--config", c.b64, "--config-sha256", c.sha]);
    expect(r.status, r.err).to.equal(0);
    expect(r.out).to.include("would create file /etc/systemd/system/activeagent.socket root:root 0644");
    expect(r.out).to.include("would enable and start unit activeagent.socket");
    expect(r.out).to.include('"allowPrivateBind": true');
    expect(r.out).to.include("https://node.lan/");
    // Approved config changes go there, with or without the updater
    expect(r.out).to.include("would create dir /var/lib/activeledger/agent-share al-agent:al-agent 0755");
    expect(r.out).to.include('"configChanges": "/var/lib/activeledger/agent-share/changes"');
    expect(r.out).not.to.include("update.json");
  });

  it("accepts the configs the wizard makes (wizard.js plan)", () => {
    const wizFile = path.join(repo, "docs/guide/dashboard/wizard/wizard.js");
    delete require.cache[require.resolve(wizFile)];
    const W = require(wizFile);
    // As make-installer-release stamps it beside this installer
    W.RELEASE.setup = true;
    const pem = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const cases: Record<string, any>[] = [
      { reach: "local", components: "both", catalogUrl: "https://releases.example/catalog.json", updateSigners: pem, windowPreset: "weekdays", thresholds: "two", nodeAddress: "10.0.0.11", otherNodes: "10.0.0.12 leeds", chainId: "7", build: "51300" },
      { components: "agent", hostnames: "york.lan", nodeAddress: "10.0.0.11", chainId: "7" },
      { nodeSetup: "existing", tlsMode: "local-ca", components: "agent", listenHost: "192.168.1.10", port: "443", hostnames: "node.lan", addresses: "192.168.1.10" },
    ];
    for (const extra of cases) {
      const a = { ...W.defaults("Europe/London"), name: "Node A", ...extra };
      const p = W.plan(a, { now: Date.now(), claimHash: "a".repeat(64) });
      expect(p.errors, JSON.stringify(p.errors)).to.equal(undefined);
      const w = makeWorld();
      // A dry run only looks for the engine
      fs.mkdirSync(path.join(w.npmRoot, "@activeledger/activeledger/lib"), { recursive: true });
      fs.writeFileSync(path.join(w.npmRoot, "@activeledger/activeledger/lib/index.js"), "");
      const r = w.run(SH, ["--dry-run", "--config", p.b64, "--config-sha256", p.sha256]);
      expect(r.status, r.err).to.equal(0);
      expect(r.out).to.include(`config sha256 ${p.sha256}`);
      expect(r.out).to.include('"name": "Node A"');
      if (extra.hostnames === "york.lan") expect(r.out).to.include('"host": "10.0.0.11"').and.include('"allowPrivateBind": true');
    }
  });

  describe("refusals", () => {
    const refuse = (mutate: (c: any) => void, re: RegExp, opts: { raw?: string; extra?: Record<string, string>; real?: boolean; script?: string } = {}) => {
      const w = makeWorld();
      const cfg = baseConfig();
      mutate(cfg);
      const c = encode(cfg, opts.raw);
      const r = w.run(opts.script ?? SH, [...(opts.real ? [] : ["--dry-run"]), "--config", c.b64, "--config-sha256", c.sha], opts.extra);
      expect(r.status, r.out).not.to.equal(0);
      expect(r.err).to.match(re);
      return w;
    };
    it("a config hash mismatch", () => {
      const w = makeWorld();
      const c = encode(baseConfig());
      const r = w.run(SH, ["--dry-run", "--config", c.b64, "--config-sha256", "0".repeat(64)]);
      expect(r.status).to.equal(1);
      expect(r.err).to.match(/config hash mismatch/);
    });
    it("bad base64", () => {
      const w = makeWorld();
      for (const bad of ["abc$(id)", "a", "%%%%"]) {
        const r = w.run(SH, ["--dry-run", "--config", bad, "--config-sha256", "0".repeat(64)]);
        expect(r.status).to.equal(1);
        expect(r.err).to.match(/base64/);
      }
    });
    it("unknown arguments and a missing hash", () => {
      const w = makeWorld();
      expect(w.run(SH, ["--dry-run", "--yes"]).err).to.match(/unknown argument/);
      expect(w.run(SH, ["--dry-run", "--config", "e30="]).err).to.match(/both needed/);
    });
    it("an expired config", () => refuse((c) => (c.expires = new Date(Date.now() - 1000).toISOString()), /expired/));
    it("an expiry more than 30 days ahead", () => refuse((c) => (c.expires = new Date(Date.now() + 31 * 86400e3).toISOString()), /more than 30 days/));
    it("the wrong host", () => refuse((c) => (c.expectHost = "not-this-host-x9"), /is for host not-this-host-x9/));
    it("not root", () => refuse(() => undefined, /run as root/, { real: true, extra: { SHIM_UID: "1000" } }));
    it("an unstamped installer on a real run", () => refuse(() => undefined, /not a stamped release/, { real: true }));
    it("the wrong release on a stamped installer", () => {
      const w = makeWorld();
      const s = stamp(w);
      expect(s.status, s.err).to.equal(0);
      const cfg = baseConfig();
      cfg.release = "5.14.0";
      const c = encode(cfg);
      const r = w.run(path.join(s.dir, "activeledger-dashboard-install.sh"), ["--dry-run", "--config", c.b64, "--config-sha256", c.sha]);
      expect(r.status).not.to.equal(0);
      expect(r.err).to.match(/for release 5.14.0, this installer is 5.15.0/);
    });
    it("a node folder without .identity", () => {
      const w = makeWorld();
      fs.unlinkSync(path.join(w.root, "var/lib/activeledger/node/.identity"));
      const c = encode(baseConfig());
      const r = w.run(SH, ["--dry-run", "--config", c.b64, "--config-sha256", c.sha]);
      expect(r.status).not.to.equal(0);
      expect(r.err).to.match(/\.identity not found: install and run the node first/);
    });
    it("a /var/lib/activeledger writable by others", () => {
      const w = makeWorld();
      fs.chmodSync(path.join(w.root, "var/lib/activeledger"), 0o777);
      const c = encode(baseConfig());
      expect(w.run(SH, ["--dry-run", "--config", c.b64, "--config-sha256", c.sha]).err).to.match(/owned by root and not writable/);
    });
    it("non-canonical JSON and unknown keys", () => {
      refuse(() => undefined, /not canonical/, { raw: JSON.stringify(canon(baseConfig()), null, 1) });
      refuse((c) => (c.extra = 1), /unknown key config.extra/);
    });
    const hostile = ["a'b", "$(id)", "`id`", "a\nb", 'a"b', "a;b", "a$b"];
    for (const h of hostile) {
      it(`hostile name and label ${JSON.stringify(h)}`, () => {
        refuse((c) => (c.name = h), /name must be/);
        refuse((c) => (c.ownerLabel = h), /ownerLabel must be/);
      });
      it(`hostile node folder and host name ${JSON.stringify(h)}`, () => {
        refuse((c) => (c.nodeDir = `/var/lib/${h}`), /nodeDir is not a plain absolute path/);
        refuse(
          (c) => {
            c.tls = { mode: "local-ca", hostnames: [`node${h}.lan`], addresses: [], certFile: "", keyFile: "" };
            c.listen.host = "192.168.1.10";
          },
          /hostnames\[0\] is not a lower-case host name/,
        );
        refuse((c) => (c.expectHost = `x${h}`), /expectHost is not a lower-case host name/);
      });
    }
    it("a setup that is not a first setup", () => {
      for (const damage of [
        (s: any) => (s.kind = "x"), (s: any) => (s.ops = []), (s: any) => (s.extra = 1), (s: any) => s.ops.push({ op: "neighbour.remove", host: "10.0.0.1", port: 5260 }),
        (s: any) => (s.ops[0].host = "$(id)"), (s: any) => (s.ops[0].port = "5260"),
      ]) {
        refuse((c) => { c.setup = SETUP(); damage(c.setup); }, /setup/);
      }
    });
    it("an address as a host name", () => {
      const tls = (h: string) => (c: any) => { c.tls = { mode: "local-ca", hostnames: [h], addresses: [], certFile: "", keyFile: "" }; };
      for (const h of ["10.0.0.11", "fd00::5"]) {
        refuse(tls(h), /hostnames\[0\] is not a lower-case host name/);
        refuse((c) => (c.expectHost = h), /expectHost is not a lower-case host name/);
      }
    });
    it("a listen address the host does not have, before anything is changed", () => {
      const lan = (host: string, port = 5265) => (c: any) => {
        c.listen = { host, port };
        c.tls = { mode: "local-ca", hostnames: ["node.lan"], addresses: [], certFile: "", keyFile: "" };
      };
      for (const [host, port] of [["10.0.0.12", 5265], ["10.0.0.12", 443], ["fd00::6", 5265]] as [string, number][])
        refuse(lan(host, port), /is not an address of this host now \(it has 192\.168\.1\.10, 10\.0\.0\.11, fd00:0:0::5\).*More options/);
      const w = makeWorld();
      const s = stamp(w);
      const go = (host: string, components?: string[]) => {
        const cfg = baseConfig();
        lan(host)(cfg);
        if (components) cfg.components = components;
        const c = encode(cfg);
        return w.run(path.join(s.dir, "activeledger-dashboard-install.sh"), ["--config", c.b64, "--config-sha256", c.sha]);
      };
      const before = snapshot(w.root);
      const r = go("10.0.0.12");
      expect(r.status).to.not.equal(0);
      expect(r.err).to.include("listen.host 10.0.0.12 is not an address of this host now");
      expect(snapshot(w.root)).to.deep.equal(before);
      expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(false);
      // The same address written another way; and the updater alone listens nowhere
      expect(go("fd00::5").status).to.equal(0);
      expect(go("10.0.0.12", ["updater"]).status).to.equal(0);
    });
    it("other bad fields", () => {
      refuse((c) => (c.nodeDir = "/var/lib/../etc"), /nodeDir/);
      refuse((c) => (c.nodeUser = "root"), /nodeUser/);
      refuse((c) => (c.listen.host = "8.8.8.8"), /listen.host/);
      refuse((c) => (c.listen.host = "192.168.1.10"), /tls off the agent must listen on 127.0.0.1/);
      refuse((c) => (c.listen.port = 70000), /listen.port/);
      refuse((c) => (c.updates.catalogUrl = "http://x.example/c.json"), /https URL/);
      refuse((c) => (c.updates.signers[0].key = Buffer.alloc(44).toString("base64")), /not an Ed25519 public key/);
      refuse((c) => (c.updates.threshold = 2), /threshold must be/);
      refuse((c) => (c.updates = null), /updates must be set exactly when/);
      refuse((c) => (c.os = "windows"), /not linux/);
      refuse((c) => (c.windows = { timezone: "Mars/Base", windows: [{ days: ["Mon"], hours: "09:00-17:00" }] }), /time zone/);
    });
  });

  it("a shimmed real run, a second run that changes nothing, a changed config, and uninstall", () => {
    const w = makeWorld();
    const s = stamp(w);
    expect(s.status, s.err).to.equal(0);
    const script = path.join(s.dir, "activeledger-dashboard-install.sh");
    const cfg = baseConfig();
    const c = encode(cfg);
    const args = ["--config", c.b64, "--config-sha256", c.sha];
    const r1 = w.run(script, args);
    expect(r1.status, r1.err + r1.out).to.equal(0);
    expect(r1.out).to.include("install npm @activeledger/activeagent@5.15.0");
    const at = (p: string) => path.join(w.root, p);
    // The first owner names themselves at the claim, so the label in the config is not repeated
    expect(r1.out).to.include("Node Node A.").and.not.include("alice");
    const agent = JSON.parse(fs.readFileSync(at("etc/activeledger/agent.json"), "utf8"));
    expect(agent).to.deep.include({ enabled: true, name: "Node A", nodeDir: "/var/lib/activeledger/node", host: "127.0.0.1", port: 5265, allowPrivateBind: false, claimHash: cfg.claimHash, rpId: "localhost" });
    expect(agent.origins).to.deep.equal(["http://localhost:5265"]);
    expect(agent.approvalThresholds).to.deep.equal({});
    expect(agent.updater).to.equal("/run/activeledger/update.sock");
    expect(agent.updaterPasskeys).to.equal("/var/lib/activeledger/agent-share/passkeys.json");
    expect(agent.configChanges).to.equal("/var/lib/activeledger/agent-share/changes");
    const policyFile = at("etc/activeledger/config-policy.json");
    expect(JSON.parse(fs.readFileSync(policyFile, "utf8"))).to.deep.equal({ v: 1, approvals: { passkeys: agent.updaterPasskeys, rpId: "localhost", origins: agent.origins, approvers: [], thresholds: {}, cancelSeconds: 60 } });
    expect(fs.statSync(policyFile).mode & 0o7777).to.equal(0o644);
    const upd = JSON.parse(fs.readFileSync(at("etc/activeledger/update.json"), "utf8"));
    expect(upd.enabled).to.equal(false);
    expect(upd.nodeId).to.equal("");
    expect(upd.approvals.approvers).to.deep.equal([]);
    expect(upd.approvals.thresholds).to.deep.equal({ update: 1, rollback: 1 });
    expect(upd.firstInstall).to.deep.equal(["engine"]);
    expect(upd.components).to.deep.equal({ engine: { package: "@activeledger/activeledger" } });
    expect(upd.catalog.minVersions).to.deep.equal({ engine: V });
    expect(upd.catalog.signers[0].publicPem).to.include("BEGIN PUBLIC KEY");
    expect(crypto.createPublicKey(upd.catalog.signers[0].publicPem).export({ type: "spki", format: "der" }).toString("base64")).to.equal(KEY);
    expect(upd.node.logFormat).to.equal("json");
    expect(upd.node.stop[0]).to.match(/\/systemctl$/);
    expect(upd.health.logFailCodes).to.deep.equal(["EADDRINUSE"]);
    expect(upd.registryExtraHosts).to.deep.equal(["codeload.github.com"]);
    expect(fs.readFileSync(at("etc/activeledger/updater.npmrc"), "utf8")).to.equal("registry=https://registry.npmjs.org/\n");
    const unit = fs.readFileSync(at("etc/systemd/system/activeagent.service"), "utf8");
    expect(unit).to.include(`ExecStart=${process.execPath} ${w.npmRoot}/@activeledger/activeagent/lib/index.js start --config /etc/activeledger/agent.json`);
    for (const l of ["User=al-agent", "Group=al-agent", "NoNewPrivileges=yes", "CapabilityBoundingSet=\n", "ProtectSystem=strict", "ReadWritePaths=/var/lib/activeledger/node/agent /var/lib/activeledger/agent-share", "PrivateTmp=yes"])
      expect(unit).to.include(l);
    const uunit = fs.readFileSync(at("etc/systemd/system/activeupdate.service"), "utf8");
    for (const l of ["User=activeledger", "Group=nodegrp", "SupplementaryGroups=al-agent", "RuntimeDirectory=activeledger", `Environment=XDG_RUNTIME_DIR=/run/user/${process.getuid!()}`, "ReadWritePaths=/opt/activeledger /var/lib/activeledger/update /run/activeledger"])
      expect(uunit).to.include(l);
    expect(fs.statSync(at("etc/activeledger/agent.json")).mode & 0o7777).to.equal(0o640);
    expect(fs.statSync(at("var/lib/activeledger/node/owner")).mode & 0o7777).to.equal(0o2750);
    expect(fs.statSync(at("var/lib/activeledger/node/agent")).mode & 0o7777).to.equal(0o700);
    expect(fs.statSync(at("var/lib/activeledger/update")).mode & 0o7777).to.equal(0o700);
    expect(fs.statSync(at("var/log/activeledger-dashboard-install.log")).mode & 0o777).to.equal(0o600);
    const manifest = fs.readFileSync(at("var/lib/activeledger/.dashboard-install/manifest"), "utf8").trim().split("\n");
    expect(manifest).to.have.members([
      "user al-agent",
      "agent-dir /var/lib/activeledger/node/agent",
      "dir /etc/activeledger",
      "dir /var/lib/activeledger/agent-share",
      "dir /opt/activeledger",
      "dir /var/lib/activeledger/update",
      "npm @activeledger/activeagent",
      "npm @activeledger/activeupdate",
      "file /etc/activeledger/agent.json",
      "file /etc/activeledger/config-policy.json",
      "file /etc/systemd/system/activeagent.service",
      "file /etc/activeledger/update.json",
      "file /etc/activeledger/updater.npmrc",
      "file /etc/systemd/system/activeupdate.service",
    ]);
    expect(fs.statSync(at("var/lib/activeledger/.dashboard-install/manifest")).mode & 0o777).to.equal(0o600);
    const log1 = fs.readFileSync(w.log, "utf8");
    expect(log1).to.include("useradd --system --no-create-home --shell /usr/sbin/nologin --user-group al-agent");
    expect(log1).to.include("systemctl enable --now activeagent.service");
    expect(log1).not.to.include("enable --now activeupdate");

    const r2 = w.run(script, args);
    expect(r2.status, r2.err).to.equal(0);
    const changes = r2.out.split("\n").filter((l) => /^\+ \S+ /.test(l) && !/^\+ \S+ unchanged /.test(l));
    expect(changes).to.deep.equal([]);
    expect(r2.out).to.include("Everything was already in place");
    expect(r2.out).to.include("unchanged npm @activeledger/activeagent@5.15.0 (its files match the checked tarball)");
    // The pinned version already installed is still fetched and checked
    expect(fs.readFileSync(w.log, "utf8").split("\n").filter((l) => l.startsWith("npm --userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/ pack @activeledger/activeagent@"))).to.have.length(2);

    // An installed copy of the pinned version whose files differ is installed again
    const installed = path.join(w.npmRoot, "@activeledger/activeagent/package.json");
    const good = fs.readFileSync(installed, "utf8");
    fs.writeFileSync(installed, good.replace("}", ',"x":1}'));
    const rt = w.run(script, args);
    expect(rt.status, rt.err).to.equal(0);
    expect(rt.out).to.include("install npm @activeledger/activeagent@5.15.0 again: its files differ from the checked tarball");
    expect(fs.readFileSync(installed, "utf8")).to.equal(good);
    expect(w.run(script, args).out).to.include("Everything was already in place");

    // Approvers pinned by the administrator stay when the rest of the policy changes
    const pinned = JSON.parse(fs.readFileSync(policyFile, "utf8"));
    pinned.approvals.approvers = [{ label: "ann", keyHash: "a".repeat(64), credentialId: "c".repeat(32), publicKeyHash: "a".repeat(64) }];
    fs.writeFileSync(policyFile, JSON.stringify(pinned, null, 2) + "\n");
    expect(w.run(script, args).out).to.include("Everything was already in place");

    // So do the rules set there, and a difference from agent.json is said
    cfg.thresholds = "two";
    const c3 = encode(cfg);
    const own = { ...pinned.approvals, thresholds: { "config.change": 3 }, cancelSeconds: 300, actionWindows: { timezone: "UTC", windows: [{ days: ["Mon"], hours: "09:00-10:00" }] }, breakGlass: "" };
    fs.writeFileSync(policyFile, JSON.stringify({ v: 1, approvals: own }, null, 2) + "\n");
    const kept = w.run(script, ["--dry-run", "--config", c3.b64, "--config-sha256", c3.sha]);
    expect(kept.err).to.include("config-policy.json differed from this config, and so from agent.json, in: thresholds, cancelSeconds, actionWindows.");
    expect(JSON.parse(kept.out.slice(kept.out.indexOf("{", kept.out.indexOf("--- /etc/activeledger/config-policy.json")), kept.out.indexOf("\n}\n", kept.out.indexOf("--- /etc/activeledger/config-policy.json")) + 2)).approvals).to.deep.equal({ ...own, thresholds: { update: 2, rollback: 2, "build.raise": 2, "config.change": 3 } });
    // One that cannot be read stops the run before agent.json is written
    // A re-run raises what the file has lower, and says so
    fs.writeFileSync(policyFile, JSON.stringify({ v: 1, approvals: { ...pinned.approvals, thresholds: { rollback: 1, "owner.roles": 2 }, cancelSeconds: 10 } }));
    const raised = w.run(script, ["--dry-run", "--config", c3.b64, "--config-sha256", c3.sha]);
    expect(raised.err).to.include("in: thresholds, cancelSeconds.");
    expect(raised.out).to.match(/"thresholds": \{\s+"update": 2,\s+"rollback": 2,\s+"build\.raise": 2,\s+"config\.change": 2,\s+"owner\.roles": 2\s+\},\s+"cancelSeconds": 60/);
    const agentWas = fs.readFileSync(at("etc/activeledger/agent.json"), "utf8");
    fs.writeFileSync(policyFile, "{");
    expect(w.run(script, ["--config", c3.b64, "--config-sha256", c3.sha]).status).to.not.equal(0);
    expect(fs.readFileSync(at("etc/activeledger/agent.json"), "utf8")).to.equal(agentWas);
    fs.writeFileSync(policyFile, JSON.stringify(pinned, null, 2) + "\n");
    const r3 = w.run(script, ["--config", c3.b64, "--config-sha256", c3.sha]);
    expect(r3.status, r3.err).to.equal(0);
    expect(r3.out).to.match(/replace file \/etc\/activeledger\/agent.json .*bak-/);
    expect(r3.out).to.include("restart unit activeagent.service");
    const policy = JSON.parse(fs.readFileSync(policyFile, "utf8")).approvals;
    expect(policy.approvers).to.deep.equal(pinned.approvals.approvers);
    expect(policy.thresholds).to.deep.equal({ update: 2, rollback: 2, "build.raise": 2, "config.change": 2 });
    expect(r3.err).to.include("in: thresholds.");
    fs.writeFileSync(policyFile, "{");
    const broken = w.run(script, ["--config", c3.b64, "--config-sha256", c3.sha]);
    expect(broken.status).to.not.equal(0);
    expect(broken.err + broken.out).to.include("its approvers would be lost");
    expect(fs.readFileSync(policyFile, "utf8")).to.equal("{");
    fs.writeFileSync(policyFile, JSON.stringify({ v: 1, approvals: policy }, null, 2) + "\n");
    const baks = fs.readdirSync(at("etc/activeledger")).filter((f) => f.startsWith("agent.json.bak-"));
    expect(baks).to.have.length(1);
    expect(JSON.parse(fs.readFileSync(at(`etc/activeledger/${baks[0]}`), "utf8")).approvalThresholds).to.deep.equal({});
    expect(JSON.parse(fs.readFileSync(at("etc/activeledger/agent.json"), "utf8")).approvalThresholds).to.deep.equal({ update: 2, rollback: 2, "build.raise": 2, "config.change": 2 });

    fs.writeFileSync(at("var/lib/activeledger/node/agent/audit.jsonl"), "{}\n");
    const dry = snapshot(w.root);
    const ud = w.run(script, ["--uninstall", "--dry-run"]);
    expect(ud.status, ud.err).to.equal(0);
    expect(snapshot(w.root)).to.deep.equal(dry);
    // A copy left under the folder a global npmrc names is removed as well
    const configured = path.join(w.tmp, "npm-root-configured");
    fs.mkdirSync(path.join(configured, "@activeledger/activeagent"), { recursive: true });
    const u = w.run(script, ["--uninstall"], { SHIM_NPM_ROOT_CONFIGURED: configured });
    expect(u.out).to.include(`uninstall npm @activeledger/activeagent from ${configured}`);
    expect(fs.existsSync(path.join(configured, "@activeledger/activeagent"))).to.equal(false);
    expect(u.status, u.err).to.equal(0);
    for (const gone of ["etc/activeledger/agent.json", "etc/activeledger/config-policy.json", "etc/activeledger/update.json", "etc/systemd/system/activeagent.service", "etc/systemd/system/activeupdate.service", "var/lib/activeledger/.dashboard-install", "opt/activeledger", "var/lib/activeledger/update", "var/lib/activeledger/agent-share"])
      expect(fs.existsSync(at(gone)), gone).to.equal(false);
    expect(fs.existsSync(path.join(w.npmRoot, "@activeledger/activeagent"))).to.equal(false);
    for (const kept of ["var/lib/activeledger/node", "var/lib/activeledger/node/owner", "var/lib/activeledger/node/agent/audit.jsonl", "var/lib/activeledger/node/.identity", `etc/activeledger/${baks[0]}`])
      expect(fs.existsSync(at(kept)), kept).to.equal(true);
    expect(u.out).to.include("kept dir /etc/activeledger: not empty");
    const log = fs.readFileSync(w.log, "utf8");
    expect(log).to.include("systemctl disable --now activeagent.service");
    expect(log).to.include("userdel al-agent");
    expect(w.run(script, ["--uninstall"]).out).to.include("nothing is removed");
  });
});

describe("dashboard installer: the agent's service", function () {
  this.timeout(60000);
  const install = (port: number, extra: Record<string, string> = {}) => {
    const w = makeWorld();
    const s = stamp(w);
    const cfg = baseConfig();
    Object.assign(cfg, { components: ["agent"], updates: null, listen: { host: "10.0.0.11", port }, tls: { mode: "local-ca", hostnames: ["node.lan"], addresses: [], certFile: "", keyFile: "" } });
    const c = encode(cfg);
    const r = w.run(path.join(s.dir, "activeledger-dashboard-install.sh"), ["--config", c.b64, "--config-sha256", c.sha], extra);
    return { w, r, unit: (n: string) => fs.readFileSync(path.join(w.root, "etc/systemd/system", n), "utf8") };
  };
  /** The settings under a heading of a unit file */
  const section = (unit: string, name: string) => unit.split(`[${name}]\n`)[1].split("\n\n")[0].trim().split("\n");

  it("waits for the network and is tried again until its address is there", () => {
    const { r, unit } = install(5265);
    expect(r.status, r.err).to.equal(0);
    expect(section(unit("activeagent.service"), "Unit")).to.deep.equal(["Description=Activeledger node agent", "Wants=network-online.target", "After=network-online.target", "StartLimitIntervalSec=0"]);
    expect(section(unit("activeagent.service"), "Service")).to.include.members(["Restart=on-failure", "RestartSec=5"]);
    expect(r.out).to.include("Open port 5265 on this host for your own devices only");
  });

  it("with a port below 1024 keeps its socket, which opens before the address is there", () => {
    const { r, unit } = install(443);
    expect(r.status, r.err).to.equal(0);
    expect(section(unit("activeagent.service"), "Unit")).to.include.members(["Requires=activeagent.socket", "Wants=network-online.target", "After=network-online.target activeagent.socket", "StartLimitIntervalSec=0"]);
    expect(section(unit("activeagent.socket"), "Socket")).to.deep.equal(["ListenStream=10.0.0.11:443", "FreeBind=yes"]);
    expect(unit("activeagent.socket")).to.not.include("network-online");
  });

  it("is seen running for a while, and one that keeps stopping is an error at the end, after the next steps", () => {
    const { r } = install(5265, { SHIM_AGENT_STOPS: "1" });
    expect(r.status).to.equal(1);
    expect(r.err).to.include("activeagent.service does not stay running").and.include("journalctl -u activeagent");
    expect(r.out).to.include("Next steps");
    expect(install(5265).r.err).to.not.include("does not stay running");
  });

  it("is the same in the guide's examples, and the guide's lines for 5.20.2 give the same settings", () => {
    const read = (f: string) => fs.readFileSync(path.join(repo, "docs/guide/dashboard", f), "utf8");
    const wanted = ["Wants=network-online.target", "StartLimitIntervalSec=0", "RestartSec=5"];
    for (const f of ["enable.md", "remote.md"]) {
      const unit = read(f).split("# /etc/systemd/system/activeagent.service\n")[1].split("```")[0];
      expect([...section(unit, "Unit"), ...section(unit, "Service")], f).to.include.members(wanted);
    }
    const dropIn = read("install.md").split("activeagent.service.d/network.conf >/dev/null <<'EOF'\n")[1].split("\nEOF")[0];
    expect([section(dropIn, "Unit"), section(dropIn, "Service")]).to.deep.equal([wanted.slice(0, 2), wanted.slice(2)]);
    expect(read("install.md")).to.include("### The address is not there yet at boot\n");
  });
});

describe("dashboard installer: setting the node up", function () {
  this.timeout(60000);
  const ENGINE = path.join(repo, "packages/activeledger");
  const node = "var/lib/activeledger/node";
  const world = (engine = true) => {
    const w = makeWorld();
    const s = stamp(w);
    expect(s.status, s.err).to.equal(0);
    for (const f of ["config.json", ".identity"]) fs.rmSync(path.join(w.root, node, f));
    if (engine) {
      fs.mkdirSync(path.join(w.npmRoot, "@activeledger"), { recursive: true });
      fs.symlinkSync(ENGINE, path.join(w.npmRoot, "@activeledger/activeledger"));
    }
    return { ...w, script: path.join(s.dir, "activeledger-dashboard-install.sh"), at: (p: string) => path.join(w.root, p) };
  };
  const args = (setup: any) => {
    const c = baseConfig();
    c.components = ["agent"];
    c.updates = null;
    c.setup = setup;
    const e = encode(c);
    return ["--config", e.b64, "--config-sha256", e.sha];
  };

  it("runs the engine's own commands as the node's user, and a second run changes nothing", function () {
    if (process.getuid?.() === 0) this.skip();
    const w = world();
    const r = w.run(w.script, args(SETUP()));
    expect(r.status, r.err + r.out).to.equal(0);
    const calls = fs.readFileSync(w.log, "utf8").split("\n").filter((l) => l.startsWith("runuser -u activeledger"));
    expect(calls.map((l) => l.split("lib/index.js ")[1].replace(/\S*al-setup\S*/, "FILE"))).to.deep.equal(["help config", "--setup-only", "config apply --setup FILE --yes"]);
    const c = JSON.parse(fs.readFileSync(w.at(`${node}/config.json`), "utf8"));
    expect(c).to.deep.include({ host: "10.0.0.11:5260", chain: { id: 7 }, build: 51300, dashboard: { enabled: true } });
    expect(c.neighbourhood).to.have.length(1);
    for (const f of ["config.json", ".identity"]) expect(fs.statSync(w.at(`${node}/${f}`)).mode & 0o007, f).to.equal(0);
    // The agent reads it
    expect(fs.statSync(w.at(`${node}/.PID`)).mode & 0o004).to.equal(0o004);
    expect(JSON.parse(fs.readFileSync(w.at(`${node}/owner/neighbours.json`), "utf8")).pending).to.deep.equal([{ host: "10.0.0.12", port: "5260" }]);
    expect(r.out).to.include('{"op":"neighbour.key","identity":{"type":"rsa","public":"-----BEGIN PUBLIC KEY-----');
    expect(r.out).to.include("does not start until the keys of all 1 other nodes are in").and.not.include("In the node's config.json, as");
    expect(fs.readdirSync("/tmp").filter((f) => f.startsWith("al-setup."))).to.deep.equal([]);
    const r2 = w.run(w.script, args(SETUP()));
    expect(r2.status, r2.err).to.equal(0);
    expect(r2.out).to.include('{"op":"neighbour.key"').and.include("this setup is already applied").and.include("Everything was already in place");
  });

  it("a dry run says what it would run and runs nothing of the node's", () => {
    const w = world();
    const before = snapshot(w.root);
    const r = w.run(w.script, [...args(SETUP()), "--dry-run"]);
    expect(r.status, r.err).to.equal(0);
    expect(r.out).to.include("would run activeledger --setup-only").and.include("would run activeledger config apply --setup").and.include('"10.0.0.12"');
    expect(snapshot(w.root)).to.deep.equal(before);
    expect(fs.readFileSync(w.log, "utf8")).to.not.include("runuser");
  });

  it("changes nothing without an engine that has the command", () => {
    const none = world(false);
    const before = snapshot(path.join(none.root, "etc"));
    let r = none.run(none.script, args(SETUP()), { PATH: `${path.join(none.tmp, "shim")}:/usr/bin:/bin:${path.dirname(process.execPath)}` });
    expect(r.status).to.equal(1);
    expect(r.err).to.match(/engine is not installed|no config command/);
    const old = world(false);
    fs.mkdirSync(path.join(old.npmRoot, "@activeledger/activeledger/lib"), { recursive: true });
    fs.writeFileSync(path.join(old.npmRoot, "@activeledger/activeledger/lib/index.js"), `console.log('Unknown command "config"');`);
    r = old.run(old.script, args(SETUP()));
    expect(r.status).to.equal(1);
    expect(r.err).to.match(/no config command/);
    expect(snapshot(path.join(none.root, "etc"))).to.deep.equal(before);
    expect(fs.existsSync(path.join(old.state, "al-agent"))).to.equal(false);
  });

  it("stops when the node already has a ledger", function () {
    if (process.getuid?.() === 0) this.skip();
    const w = world();
    fs.mkdirSync(w.at(`${node}/.ds/activeledger`), { recursive: true });
    const r = w.run(w.script, args(SETUP()));
    expect(r.status).to.equal(1);
    expect(r.err).to.include("already has ledger data").and.include("Already set up");
    expect(fs.existsSync(w.at("etc/activeledger/agent.json"))).to.equal(false);
  });
});

describe("dashboard installer: no path can be swapped under it", function () {
  this.timeout(60000);
  const real = () => {
    const w = makeWorld();
    const s = stamp(w);
    expect(s.status, s.err).to.equal(0);
    const c = encode(baseConfig());
    const script = path.join(s.dir, "activeledger-dashboard-install.sh");
    const go = (extra: string[] = [], env: Record<string, string> = {}) => w.run(script, ["--config", c.b64, "--config-sha256", c.sha, ...extra], env);
    return { w, go, at: (p: string) => path.join(w.root, p) };
  };

  it("refuses when a folder it just made is swapped for a link before its owner and mode are set", () => {
    const { w, go, at } = real();
    const victim = path.join(w.tmp, "victim");
    fs.mkdirSync(victim, { mode: 0o700 });
    const r = go([], { SHIM_SWAP: at("var/lib/activeledger/node/owner"), SHIM_SWAP_TO: victim });
    expect(r.status, r.err).not.to.equal(0);
    expect(r.err, r.err).to.match(/node\/owner is a symbolic link; refused/);
    expect(fs.statSync(victim).mode & 0o7777).to.equal(0o700);
  });

  it("refuses a target that is a link, a file with other hard links, and a parent others can write", () => {
    const a = real();
    fs.symlinkSync(path.join(a.w.tmp), a.at("var/lib/activeledger/node/owner"));
    let r = a.go();
    expect(r.status).not.to.equal(0);
    expect(r.err).to.match(/node\/owner is a symbolic link; refused/);

    const b = real();
    expect(b.go().status).to.equal(0);
    fs.linkSync(b.at("etc/activeledger/agent.json"), path.join(b.w.tmp, "hard"));
    r = b.go();
    expect(r.status).not.to.equal(0);
    expect(r.err).to.match(/agent.json has other hard links; refused/);

    const c = real();
    fs.chmodSync(c.at("etc"), 0o777);
    r = c.go();
    expect(r.status).not.to.equal(0);
    expect(r.err).to.match(/\/etc is writable by group or others; refused/);

    const d = real();
    fs.chmodSync(d.at("var/lib/activeledger/node"), 0o777);
    r = d.go();
    expect(r.status).not.to.equal(0);
    expect(r.err).to.match(/node is writable by group or others; refused/);
  });

  it("only reports owner/ and agent/ that differ, and fixes them with --fix-modes", () => {
    const { go, at } = real();
    fs.mkdirSync(at("var/lib/activeledger/node/owner"), { mode: 0o755 });
    fs.chmodSync(at("var/lib/activeledger/node/owner"), 0o755);
    fs.chmodSync(at("var/lib/activeledger/node"), 0o750);
    let r = go();
    expect(r.status, r.err).to.equal(0);
    expect(r.err).to.match(/node\/owner is not activeledger:al-agent 2750: not changed.*--fix-modes/);
    expect(fs.statSync(at("var/lib/activeledger/node/owner")).mode & 0o7777).to.equal(0o755);
    expect(fs.statSync(at("var/lib/activeledger/node")).mode & 0o7777).to.equal(0o751);
    r = go(["--fix-modes"]);
    expect(r.status, r.err).to.equal(0);
    expect(r.out).to.include("fix dir /var/lib/activeledger/node/owner activeledger:al-agent 2750");
    expect(fs.statSync(at("var/lib/activeledger/node/owner")).mode & 0o7777).to.equal(0o2750);
  });
});

describe("dashboard installer: running it again, and removing it", function () {
  this.timeout(60000);
  const AGENT = "etc/activeledger/agent.json";
  const FOLDER = "var/lib/activeledger/node/agent";
  const MARK = `${FOLDER}/.kept-by-uninstall`;
  const world = () => {
    const w = makeWorld();
    const s = stamp(w);
    expect(s.status, s.err).to.equal(0);
    const script = path.join(s.dir, "activeledger-dashboard-install.sh");
    const at = (p: string) => path.join(w.root, p);
    const cfg = baseConfig();
    cfg.components = ["agent"];
    cfg.updates = null;
    const go = (extra: string[] = [], env: Record<string, string> = {}) => {
      const c = encode(cfg);
      return w.run(script, ["--config", c.b64, "--config-sha256", c.sha, ...extra], env);
    };
    // Every owner change node makes, with its real path
    const chowns = path.join(w.tmp, "chowns.log");
    const hook = path.join(w.tmp, "hook.cjs");
    fs.writeFileSync(
      hook,
      `const fs = require("fs"), path = require("path");
const log = (p, u, g) => fs.appendFileSync(${JSON.stringify(chowns)}, p + " " + u + ":" + g + "\\n");
const f = fs.fchownSync, l = fs.lchownSync, fst = fs.fstatSync, lst = fs.lstatSync;
// Owners the test gives to some paths, as only root could
const uids = JSON.parse(process.env.SHIM_UIDS || "{}");
const as = (p, s) => { if (p in uids) s.uid = uids[p]; return s; };
fs.fstatSync = (fd, ...o) => { let p = ""; try { p = fs.readlinkSync("/proc/self/fd/" + fd); } catch {} return as(p, fst(fd, ...o)); };
fs.lstatSync = (p, ...o) => { const s = lst(p, ...o), q = String(p); return q.startsWith("/proc/self/fd/") ? as(path.join(fs.readlinkSync(path.dirname(q)), path.basename(q)), s) : s; };
fs.fchownSync = (fd, u, g) => { log(fs.readlinkSync("/proc/self/fd/" + fd), u, g); f(fd, u, g); };
fs.lchownSync = (p, u, g) => { const q = String(p); log(path.join(fs.realpathSync(path.dirname(q)), path.basename(q)), u, g); l(p, u, g); };`,
    );
    const env = { NODE_OPTIONS: `--require ${hook}` };
    const changed = () => {
      const lines = fs.existsSync(chowns) ? fs.readFileSync(chowns, "utf8").trim().split("\n") : [];
      fs.rmSync(chowns, { force: true });
      return lines.map((x) => path.relative(fs.realpathSync(at(FOLDER)), x.split(" ")[0]) || ".");
    };
    const uninstall = (extra: string[] = [], more: Record<string, string> = {}) => w.run(script, ["--uninstall", ...extra], { ...env, ...more });
    /** al-agent as user 4242, owning these paths of agent/, and others as given */
    const owned = (mine: string[], others: Record<string, number> = {}) => {
      const real = (p: string) => path.join(fs.realpathSync(at(FOLDER)), p);
      const uids = Object.fromEntries([...mine.map((p) => [real(p), 4242]), ...Object.entries(others).map(([p, u]) => [real(p), u])]);
      return { SHIM_AGENT_UID: "4242", SHIM_UIDS: JSON.stringify(uids) };
    };
    return { w, at, cfg, go, env, changed, uninstall, owned, read: (p: string) => JSON.parse(fs.readFileSync(at(p), "utf8")) };
  };
  /** An install whose agent/ holds a local CA, a link and a folder in a folder */
  const installed = () => {
    const x = world();
    const r = x.go();
    expect(r.status, r.err).to.equal(0);
    fs.mkdirSync(x.at(`${FOLDER}/tls`), { mode: 0o700 });
    fs.writeFileSync(x.at(`${FOLDER}/tls/ca.key`), "key", { mode: 0o600 });
    fs.writeFileSync(x.at(`${FOLDER}/audit.jsonl`), "{}\n");
    const outside = path.join(x.w.tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "file"), "x");
    fs.symlinkSync(outside, x.at(`${FOLDER}/link`));
    return x;
  };
  const ALL = [".", "audit.jsonl", "link", "tls", "tls/ca.key"];

  it("keeps allowFrom, trustedProxies and stricter thresholds, and names the settings the new file does not carry", () => {
    const { at, go, cfg, read } = world();
    expect(go().status).to.equal(0);
    const own = { ...read(AGENT), allowFrom: ["10.0.0.0/24"], trustedProxies: ["127.0.0.1"], approvalCancelSeconds: 300, requestBurst: 80 };
    own.approvalThresholds = { rollback: 3, update: 1, "owner.roles": 2 };
    own.tls = { ...own.tls, caKey: "discard", dir: "agent/tls" };
    fs.writeFileSync(at(AGENT), JSON.stringify(own));
    cfg.thresholds = "two";
    const before = fs.readFileSync(at(AGENT), "utf8");
    const dry = go(["--dry-run"]);
    expect(dry.err).to.include("leaves them out: approvalCancelSeconds, requestBurst, tls.caKey, tls.dir.");
    expect(fs.readFileSync(at(AGENT), "utf8")).to.equal(before);
    const r = go();
    expect(r.status, r.err).to.equal(0);
    expect(r.err).to.include("leaves them out: approvalCancelSeconds, requestBurst, tls.caKey, tls.dir.");
    expect(r.out).to.include("Kept from the existing /etc/activeledger/agent.json: approvalThresholds.rollback (3), approvalThresholds.owner.roles (2), allowFrom, trustedProxies");
    const now = read(AGENT);
    expect(now).to.deep.include({ allowFrom: ["10.0.0.0/24"], trustedProxies: ["127.0.0.1"] });
    const thresholds = { update: 2, rollback: 3, "build.raise": 2, "config.change": 2, "owner.roles": 2 };
    expect(now.approvalThresholds).to.deep.equal(thresholds);
    // The policy of config changes says the same
    expect(read("etc/activeledger/config-policy.json").approvals.thresholds).to.deep.equal(thresholds);
    const again = go();
    expect(again.out).to.include("Everything was already in place");
    expect(again.err).to.not.include("leaves them out");
    // Choosing one owner lowers none
    cfg.thresholds = "one";
    expect(go().status).to.equal(0);
    expect(read(AGENT).approvalThresholds).to.deep.equal(thresholds);
  });

  it("stops before it changes anything when agent.json cannot be read", () => {
    for (const text of ["{", "[]", '{"allowFrom":"10.0.0.1"}', '{"approvalThresholds":{"update":"2"}}']) {
      const { w, at, go } = world();
      fs.mkdirSync(at("etc/activeledger"));
      fs.writeFileSync(at(AGENT), text);
      const before = snapshot(at("etc"));
      const r = go();
      expect(r.status, text).to.equal(1);
      expect(r.err).to.include("/etc/activeledger/agent.json cannot be read, so its settings would be lost").and.include("Nothing was changed");
      expect(snapshot(at("etc"))).to.deep.equal(before);
      expect(fs.existsSync(at(FOLDER))).to.equal(false);
      expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(false);
    }
  });

  it("gives the kept agent folder to root before it removes the user, and a new install gives it back", () => {
    const { w, at, go, env, changed, uninstall } = installed();
    const before = snapshot(w.root);
    const dry = uninstall(["--dry-run"]);
    expect(dry.out).to.include("would give /var/lib/activeledger/node/agent and everything in it to root");
    expect(snapshot(w.root)).to.deep.equal(before);
    expect(changed()).to.deep.equal([]);

    const u = uninstall();
    expect(u.status, u.err).to.equal(0);
    expect(u.out.indexOf("everything in it to root")).to.be.within(0, u.out.indexOf("remove user al-agent"));
    expect(u.out).to.include("agent/tls/ca.key").and.include("remove the CA from each device");
    // The top folder first; the link itself, never what it leads to
    const taken = changed();
    expect(taken[0]).to.equal(".");
    expect(taken).to.have.members(ALL);
    expect(fs.existsSync(at(MARK))).to.equal(true);
    expect(fs.statSync(at(FOLDER)).mode & 0o7777).to.equal(0o700);
    expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(false);

    const plan = go(["--dry-run"], env);
    expect(plan.out).to.include("would give /var/lib/activeledger/node/agent and everything in it back to al-agent");
    expect(changed()).to.deep.equal([]);
    const r = go([], env);
    expect(r.status, r.err).to.equal(0);
    const given = changed().filter((p) => !p.startsWith(".."));
    expect(given.at(-1)).to.equal(".");
    expect(given).to.have.members(ALL);
    expect(fs.existsSync(at(MARK))).to.equal(false);
    expect(fs.readFileSync(at(`${FOLDER}/tls/ca.key`), "utf8")).to.equal("key");
    expect(go().out).to.include("Everything was already in place");
  });

  it("keeps the user when the folder cannot be given to root, and finishes when run again", () => {
    const { w, at, uninstall } = installed();
    const extra = path.join(w.tmp, "extra");
    fs.linkSync(at(`${FOLDER}/tls/ca.key`), extra);
    const u = uninstall();
    expect(u.status, u.err).to.equal(0);
    expect(u.err).to.include("node/agent/tls/ca.key has other hard links; refused").and.include("al-agent is kept");
    expect(u.out).to.not.include("remove user al-agent");
    expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(true);
    fs.unlinkSync(extra);
    const again = uninstall();
    expect(again.status, again.err).to.equal(0);
    expect(again.out).to.include("remove user al-agent");
    expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(false);
    expect(uninstall().out).to.include("nothing is removed");
  });

  it("takes only a folder and entries that belong to al-agent, changing nothing when it refuses, and closes the folders in it to group and others", () => {
    const mine = ["", "tls", "tls/ca.key", "audit.jsonl", "link"];
    const ok = installed();
    fs.chmodSync(ok.at(`${FOLDER}/tls`), 0o777);
    const u = ok.uninstall([], ok.owned(mine));
    expect(u.out, u.err).to.include("remove user al-agent");
    expect(ok.changed()).to.have.members(ALL);
    expect(fs.statSync(ok.at(`${FOLDER}/tls`)).mode & 0o7777).to.equal(0o755);

    for (const [other, re] of [["", /node\/agent does not belong to al-agent/], ["tls", /agent\/tls does not belong/], ["tls/ca.key", /ca\.key does not belong/], ["link", /agent\/link does not belong/]] as [string, RegExp][]) {
      const x = installed();
      const r = x.uninstall([], x.owned(mine, { [other]: 5353 }));
      expect(r.err).to.match(re).and.include("al-agent is kept");
      expect(x.changed()).to.deep.equal([]);
      expect(fs.existsSync(x.at(MARK))).to.equal(false);
      expect(fs.existsSync(path.join(x.w.state, "al-agent"))).to.equal(true);
    }
    // One of root's is refused each time, not only the first
    const x = installed();
    for (const _ of [1, 2]) expect(x.uninstall([], x.owned(mine.filter((p) => p !== "tls/ca.key"))).err).to.include("ca.key does not belong to al-agent; refused");
    expect(x.changed()).to.deep.equal([]);
  });

  it("takes names that are not UTF-8 or not printable, and prints none of their control characters", () => {
    const x = installed();
    const raw = Buffer.concat([Buffer.from(x.at(`${FOLDER}/`)), Buffer.from([0x61, 0xff, 0x1b, 0x07, 0x62])]);
    fs.writeFileSync(raw, "x");
    const extra = path.join(x.w.tmp, "extra");
    fs.linkSync(raw, extra);
    const r = x.uninstall();
    expect(r.err).to.include("node/agent/a???b has other hard links; refused");
    expect(r.err).to.not.include("\x1b");
    fs.unlinkSync(extra);
    expect(x.uninstall().out).to.include("remove user al-agent");
    expect(x.changed()).to.have.length(ALL.length + 1);
    expect(x.go([], x.env).status).to.equal(0);
    expect(fs.readFileSync(raw, "utf8")).to.equal("x");
  });

  it("moves aside a folder that has the marker's name", () => {
    const x = installed();
    fs.mkdirSync(x.at(`${MARK}/sub`), { recursive: true });
    const u = x.uninstall();
    expect(u.out, u.err).to.include("remove user al-agent");
    expect(fs.statSync(x.at(MARK)).isFile()).to.equal(true);
    expect(fs.readdirSync(x.at(FOLDER)).filter((n) => n.startsWith(".kept-by-uninstall-"))).to.have.length(1);
  });

  it("checks inside a folder that has the marker's name before it changes anything", () => {
    const x = installed();
    fs.mkdirSync(x.at(MARK), { recursive: true });
    fs.writeFileSync(x.at(`${MARK}/held`), "x");
    fs.linkSync(x.at(`${MARK}/held`), path.join(x.w.tmp, "held"));
    for (const _ of [1, 2]) expect(x.uninstall().err).to.include("held has other hard links; refused");
    expect(x.changed()).to.deep.equal([]);
    expect(fs.statSync(x.at(MARK)).isDirectory()).to.equal(true);
  });

  it("can be run again when the user could not be removed", () => {
    const x = installed();
    const u = x.uninstall([], { SHIM_USERDEL_FAILS: "1" });
    expect(u.status, u.err).to.equal(0);
    expect(u.err).to.include("userdel al-agent failed, so the user is kept");
    const again = x.uninstall();
    expect(again.out, again.err).to.include("remove user al-agent");
    expect(fs.existsSync(path.join(x.w.state, "al-agent"))).to.equal(false);
    expect(x.uninstall().out).to.include("nothing is removed");
  });

  it("takes a folder that is root's only with the uninstall's own marker in it", () => {
    const x = installed();
    const plain = x.uninstall([], x.owned([]));
    expect(plain.err).to.include("was not left by an uninstall; refused").and.include("al-agent is kept");
    expect(x.changed()).to.deep.equal([]);
    fs.writeFileSync(x.at(MARK), "");
    // Not root's marker
    expect(x.uninstall([], x.owned([".kept-by-uninstall"])).err).to.include("was not left by an uninstall; refused");
    // A run that stopped half way
    const resumed = x.uninstall([], x.owned(["audit.jsonl", "link"]));
    expect(resumed.out, resumed.err).to.include("remove user al-agent");
    expect(x.changed()).to.have.members(ALL);
  });

  it("gives back only a marked folder whose entries belong to root or al-agent", () => {
    const x = installed();
    expect(x.uninstall().status).to.equal(0);
    const other = x.go([], { ...x.env, SHIM_UIDS: x.owned([], { "tls/ca.key": 5353 }).SHIM_UIDS });
    expect(other.status).to.equal(1);
    expect(other.err).to.include("ca.key belongs to neither al-agent nor root; refused");
    expect(fs.existsSync(x.at(MARK))).to.equal(true);
    const mark = x.go([], { ...x.env, SHIM_UIDS: x.owned([], { ".kept-by-uninstall": 5353 }).SHIM_UIDS });
    expect(mark.status).to.equal(1);
    expect(mark.err).to.include("was not left by an uninstall; refused");
    const r = x.go([], x.env);
    expect(r.status, r.err).to.equal(0);
    expect(fs.existsSync(x.at(MARK))).to.equal(false);
  });

  it("leaves the folder as it is when al-agent is gone already", () => {
    const x = installed();
    fs.rmSync(path.join(x.w.state, "al-agent"));
    const u = x.uninstall();
    expect(u.status, u.err).to.equal(0);
    expect(u.err).to.include("al-agent is gone already");
    expect(x.changed()).to.deep.equal([]);
  });

  it("finds the agent folder from agent.json when the manifest does not name it, and keeps the user when neither does", () => {
    for (const readable of [true, false]) {
      const { w, at, uninstall } = installed();
      const mf = at("var/lib/activeledger/.dashboard-install/manifest");
      fs.writeFileSync(mf, fs.readFileSync(mf, "utf8").replace(/^agent-dir .*\n/m, ""));
      if (!readable) fs.writeFileSync(at(AGENT), "{");
      const u = uninstall();
      expect(u.status, u.err).to.equal(0);
      expect(fs.existsSync(at(MARK))).to.equal(readable);
      expect(fs.existsSync(path.join(w.state, "al-agent"))).to.equal(!readable);
      if (!readable) expect(u.err).to.include("al-agent is kept");
    }
  });
});

describe("dashboard installer (install.ps1, static checks only: pwsh is not installed here)", () => {
  const ps = fs.readFileSync(PS1, "utf8");
  it("takes the documented parameters and checks the hash, expiry, host and release", () => {
    for (const p of ["[string]$Config", "[string]$ConfigSha256", "[switch]$DryRun", "[switch]$Uninstall"]) expect(ps).to.include(p);
    expect(ps).to.include("config hash mismatch");
    expect(ps).to.include("has expired");
    expect(ps).to.include("more than 30 days ahead");
    expect(ps).to.include("GetHostName()");
    expect(ps).to.include("this installer is not a stamped release");
    expect(ps).to.include("$c.os -cne 'windows'");
    expect(ps).to.match(/# RELEASE-PINS-BEGIN\n\$AlReleaseVersion = '0\.0\.0'\n# RELEASE-PINS-END/);
  });
  it("creates folders and files with an Administrators and SYSTEM only ACL from the start", () => {
    expect(ps).to.include("[IO.Directory]::CreateDirectory($Dir, (New-DirSecurity))");
    expect(ps).to.include("[IO.File]::Create($tmp, 4096, [IO.FileOptions]::None, (New-FileSecurity))");
    expect(ps).to.include("Move-Item -LiteralPath $tmp -Destination $f -Force");
    expect(ps.match(/SetAccessRuleProtection\(\$true, \$false\)/g)).to.have.length(2);
    expect(ps).to.include("'S-1-5-32-544'");
    expect(ps).to.include("'S-1-5-18'");
    expect(ps).not.to.match(/WriteAllText|Set-Content|Out-File|New-Item/);
    expect(ps).not.to.include("Set-Acl");
    for (const m of ["is a link or junction; refused", "not Administrators or SYSTEM; refused", "inherits access from its parent; refused", "grants access to"]) expect(ps).to.include(m);
    expect(ps).to.match(/Assert-AdminOnly \$Dir/);
    expect(ps).to.match(/Assert-AdminOnly \$f\n/);
    expect(ps).to.include("UNTESTED: this script has never been run on a real Windows host");
  });
  it("writes the node's setup file for the owner to apply, and removes it again", () => {
    expect(ps).to.include("$files['setup.json'] = ($c.setup | ConvertTo-Json -Depth 8)");
    expect(ps).to.include("activeledger config apply --setup setup.json");
    expect(ps).to.include("$Known = @('agent.json', 'update.json', 'setup.json')");
  });
  it("writes the node's name for the dashboard, after checking it", () => {
    expect(ps).to.include("$a = [ordered]@{ enabled = $true; name = $c.name; nodeDir = $c.nodeDir;");
    expect(ps.indexOf("$c.name -cnotmatch $labelRe")).to.be.within(1, ps.indexOf("name = $c.name;"));
  });
  it("refuses an address as a host name, in the certificate and as the host it runs on", () => {
    const ipv4 = new RegExp(/\$ipv4Re = '([^']+)'/.exec(ps)![1]);
    for (const a of ["10.0.0.11", "255.255.255.255", "0.0.0.0"]) expect(ipv4.test(a), a).to.equal(true);
    for (const n of ["node.lan", "10.0.0", "a.10.0.0.1", "10.0.0.11.lan", "256.0.0.1"]) expect(ipv4.test(n), n).to.equal(false);
    expect(ps).to.include("if ($c.expectHost -cmatch $ipv4Re -or $c.expectHost -cnotmatch $hostRe");
    expect(ps).to.include("if ($hn -cmatch $ipv4Re -or $hn -cnotmatch $hostRe) { Fail");
  });
  it("checks that the listen address is on the host before it writes anything", () => {
    const at = ps.indexOf("is not an address of this host now");
    expect(at).to.be.within(ps.indexOf("GetAllNetworkInterfaces()"), ps.indexOf("CreateDirectory($Dir"));
    expect(ps).to.include("if ($wantAgent -and -not $loop) {");
  });
  it("never evaluates strings and registers no service", () => {
    expect(ps).not.to.match(/Invoke-Expression|\biex\b|New-Service|sc\.exe|Start-Process/i);
    expect(ps).to.include("not supported or tested");
  });
});

describe("make-installer-release", function () {
  this.timeout(60000);

  it("stamps pins, hashes and the single-file page", () => {
    const w = makeWorld();
    const s = stamp(w);
    expect(s.status, s.err).to.equal(0);
    const sh = fs.readFileSync(path.join(s.dir, "activeledger-dashboard-install.sh"), "utf8");
    const integ = (pkg: string) => "sha512-" + crypto.createHash("sha512").update(fs.readFileSync(path.join(w.tarballs, `${`${pkg}@${V}`.replace(/[^A-Za-z0-9]/g, "_")}.tgz`))).digest("base64");
    expect(sh).to.include(`AL_RELEASE_VERSION='${V}'`);
    expect(sh).to.include(`AL_PIN_AGENT='@activeledger/activeagent@${V} ${integ("@activeledger/activeagent")}'`);
    expect(sh).to.include(`AL_PIN_UPDATER='@activeledger/activeupdate@${V} ${integ("@activeledger/activeupdate")}'`);
    expect(cp.spawnSync("sh", ["-n", path.join(s.dir, "activeledger-dashboard-install.sh")]).status).to.equal(0);
    expect(fs.readFileSync(path.join(s.dir, "activeledger-dashboard-install.ps1"), "utf8")).to.include(`$AlReleaseVersion = '${V}'`);
    const md = fs.readFileSync(path.join(s.dir, "RELEASE-HASHES.md"), "utf8");
    const rows = [...md.matchAll(/^\| (\S+) \| ([0-9a-f]{64}) \|$/gm)];
    expect(rows.map((m) => m[1])).to.have.members(["activeledger-dashboard-install.sh", "activeledger-dashboard-install.ps1", "activeledger-dashboard-wizard.js", "activeledger-dashboard-wizard.html"]);
    for (const [, f, h] of rows) expect(sha256(fs.readFileSync(path.join(s.dir, f))), f).to.equal(h);
    const wiz = fs.readFileSync(path.join(s.dir, "activeledger-dashboard-wizard.js"), "utf8");
    const rel = JSON.parse(/\/\*RELEASE-BEGIN\*\/(.*?)\/\*RELEASE-END\*\//.exec(wiz)![1]);
    expect(rel).to.deep.equal({ version: V, stamped: true, setup: true, changes: true, names: true, sh: { sha256: sha256(sh), sig: false }, ps1: { sha256: rows.find((m) => m[1].endsWith(".ps1"))![2], sig: false }, signerPem: "" });
    const html = fs.readFileSync(path.join(s.dir, "activeledger-dashboard-wizard.html"), "utf8");
    expect(html).not.to.match(/<script[^>]*src=/);
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(inline).to.have.length(2);
    expect(inline[0]).to.equal(wiz);
    const csp = /script-src ([^;"]+)/.exec(html)![1].trim().split(" ");
    expect(csp).to.deep.equal(inline.map((b) => `'sha256-${crypto.createHash("sha256").update(b).digest("base64")}'`));
    expect(fs.readFileSync(path.join(s.wiz, "wizard.js"), "utf8")).to.include(`"stamped":false`);
  });

  it("signs with --sign-key, verifiable with openssl, and never prints the key", () => {
    const w = makeWorld();
    const kp = crypto.generateKeyPairSync("ed25519");
    const keyFile = path.join(w.tmp, "signer.pem");
    const pem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    fs.writeFileSync(keyFile, pem, { mode: 0o600 });
    const s = stamp(w, ["--sign-key", keyFile, "--stamp-docs"]);
    expect(s.status, s.err).to.equal(0);
    const body = pem.split("\n")[1];
    for (const o of [s.out, s.err]) {
      expect(o).not.to.include("PRIVATE KEY");
      expect(o).not.to.include(body);
    }
    const f = path.join(s.dir, "activeledger-dashboard-install.sh");
    const sig = fs.readFileSync(`${f}.sig`);
    expect(crypto.verify(null, fs.readFileSync(f), kp.publicKey, sig)).to.equal(true);
    const rel = JSON.parse(/\/\*RELEASE-BEGIN\*\/(.*?)\/\*RELEASE-END\*\//.exec(fs.readFileSync(path.join(s.wiz, "wizard.js"), "utf8"))![1]);
    expect(rel.sh.sig).to.equal(true);
    expect(rel.signerPem).to.equal(kp.publicKey.export({ type: "spki", format: "pem" }).toString());
    const pub = path.join(w.tmp, "k.pem");
    fs.writeFileSync(pub, rel.signerPem);
    const v = cp.spawnSync("openssl", ["pkeyutl", "-verify", "-pubin", "-inkey", pub, "-rawin", "-in", f, "-sigfile", `${f}.sig`], { encoding: "utf8" });
    if (v.error) return; // openssl missing
    expect(v.status, v.stderr).to.equal(0);
  });

  it("refuses a bad key without echoing it", () => {
    const w = makeWorld();
    const keyFile = path.join(w.tmp, "bad.pem");
    fs.writeFileSync(keyFile, "-----BEGIN PRIVATE KEY-----\nSECRETSECRETSECRET\n-----END PRIVATE KEY-----\n");
    const s = stamp(w, ["--sign-key", keyFile]);
    expect(s.status).to.equal(1);
    expect(s.err + s.out).not.to.include("SECRETSECRET");
  });

  it("refuses a missing package or a wrong version", () => {
    const w = makeWorld();
    fs.unlinkSync(path.join(w.tarballs, fs.readdirSync(w.tarballs).find((f) => f.includes("activeupdate"))!));
    const s = stamp(w);
    expect(s.status).to.equal(1);
    expect(s.err).to.match(/no tarball for @activeledger\/activeupdate/);
    const w2 = makeWorld();
    const r = cp.spawnSync("node", [GEN, "--version", "5.16.0", "--out", path.join(w2.tmp, "o"), "--packed", w2.tarballs, "--wizard-dir", w2.tmp], { encoding: "utf8" });
    expect(r.status).to.equal(1);
    expect(r.stderr).to.match(/need exactly one tarball at 5.16.0, found 5.15.0/);
    const lock = path.join(w2.tmp, "lock.json");
    fs.writeFileSync(lock, JSON.stringify({ "@activeledger/activeagent": { version: "5.14.0", integrity: "sha512-x" } }));
    const r2 = cp.spawnSync("node", [GEN, "--version", V, "--out", path.join(w2.tmp, "o"), "--lock", lock, "--wizard-dir", w2.tmp], { encoding: "utf8" });
    expect(r2.status).to.equal(1);
    expect(r2.stderr).to.match(/is 5.14.0 in/);
  });
});
