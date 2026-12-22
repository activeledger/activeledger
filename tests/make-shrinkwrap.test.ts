import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { lockfileRefusal } from "../packages/updater/src/install";
import { makeTgz } from "./updater/fixtures";

// scripts/make-shrinkwrap.mjs on a fake workspace: package a depends on its sibling b and on third-party packages
const root = path.join(__dirname, "..");
const sri = (s: string) => `sha512-${createHash("sha512").update(s).digest("base64")}`;
const NPMJS = "https://registry.npmjs.org";
const MIRROR = "https://mirror.example/npm";

const workspace = (extra: Record<string, any> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "make-shrinkwrap-"));
  const pkgA = { name: "@x/a", version: "1.2.3", license: "MIT", dependencies: { "@x/b": "1.2.3", left: "^1.0.0", pinned: "1.0.0" }, devDependencies: { tool: "2.0.0" }, bin: { a: "lib/index.js" } };
  const pkgB = { name: "@x/b", version: "1.2.3", dependencies: { left: "^2.0.0", opt: "^1.0.0" } };
  const lock: any = {
    name: "ws",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "ws", workspaces: ["packages/*"] },
      "node_modules/@x/a": { resolved: "packages/a", link: true },
      "node_modules/@x/b": { resolved: "packages/b", link: true },
      "packages/a": { ...pkgA, devDependencies: pkgA.devDependencies },
      "packages/b": { name: "@x/b", version: "1.2.3", dependencies: { left: "^2.0.0" }, optionalDependencies: { opt: "^1.0.0" }, devDependencies: { tool: "2.0.0" } },
      // The hoisted left is 1.x, used by a; b needs 2.x, nested under it
      "node_modules/left": { version: "1.0.0", resolved: `${NPMJS}/left/-/left-1.0.0.tgz`, integrity: sri("left1"), license: "MIT" },
      "packages/b/node_modules/left": { version: "2.0.0", resolved: `${NPMJS}/left/-/left-2.0.0.tgz`, integrity: sri("left2"), license: "MIT", dependencies: { deep: "1.0.0" } },
      "node_modules/deep": { version: "1.0.0", resolved: `${NPMJS}/deep/-/deep-1.0.0.tgz`, integrity: sri("deep"), dev: true },
      "node_modules/opt": { version: "1.0.0", resolved: `${NPMJS}/opt/-/opt-1.0.0.tgz`, integrity: sri("opt"), optional: true, os: ["linux"] },
      "node_modules/pinned": { version: "1.0.0", resolved: `${NPMJS}/pinned/-/pinned-1.0.0.tgz`, integrity: sri("pinned") },
      "node_modules/tool": { version: "2.0.0", resolved: `${NPMJS}/tool/-/tool-2.0.0.tgz`, integrity: sri("tool"), dev: true, dependencies: { helper: "1.0.0" } },
      "node_modules/helper": { version: "1.0.0", resolved: `${NPMJS}/helper/-/helper-1.0.0.tgz`, integrity: sri("helper"), dev: true },
      "node_modules/unused": { version: "9.9.9", resolved: `${NPMJS}/unused/-/unused-9.9.9.tgz`, integrity: sri("unused") },
      ...extra,
    },
  };
  for (const [p, m] of [["a", pkgA], ["b", pkgB]] as const) {
    fs.mkdirSync(path.join(dir, "packages", p), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages", p, "package.json"), JSON.stringify(m));
  }
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lock));
  const packed = path.join(dir, "packed");
  fs.mkdirSync(packed);
  fs.writeFileSync(path.join(packed, "x-b-1.2.3.tgz"), "b tarball bytes");
  return { dir, packed, lock };
};

describe("scripts/make-shrinkwrap.mjs", () => {
  let mod: any;
  before(async () => {
    mod = await import(path.join(root, "scripts", "make-shrinkwrap.mjs"));
  });

  it("pins siblings to their registry tarballs by the packed bytes, keeps third-party pins, nests a conflicting version, and leaves out what is not needed", () => {
    const { dir, packed } = workspace();
    const r = mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed, registry: MIRROR });
    const doc = JSON.parse(r.json);
    expect(r.sha256).to.equal(createHash("sha256").update(r.json).digest("hex"));
    expect(doc).to.include({ name: "@x/a", version: "1.2.3", lockfileVersion: 3 });
    expect(doc.packages[""]).to.deep.equal({ name: "@x/a", version: "1.2.3", license: "MIT", dependencies: { "@x/b": "1.2.3", left: "^1.0.0", pinned: "1.0.0" }, devDependencies: { tool: "2.0.0" }, bin: { a: "lib/index.js" } });
    expect(doc.packages["node_modules/@x/b"]).to.include({ version: "1.2.3", resolved: `${MIRROR}/@x/b/-/b-1.2.3.tgz`, integrity: sri("b tarball bytes") });
    expect(doc.packages["node_modules/@x/b"]).to.not.have.key("devDependencies");
    expect(doc.packages["node_modules/left"]).to.include({ version: "1.0.0", resolved: `${MIRROR}/left/-/left-1.0.0.tgz`, integrity: sri("left1") });
    expect(doc.packages["node_modules/@x/b/node_modules/left"]).to.include({ version: "2.0.0", resolved: `${MIRROR}/left/-/left-2.0.0.tgz` });
    // deep was dev in the workspace lock, but a production package needs it here
    expect(doc.packages["node_modules/deep"]).to.not.have.any.keys("dev", "optional");
    expect(doc.packages["node_modules/opt"]).to.include({ optional: true });
    expect(doc.packages["node_modules/tool"]).to.include({ dev: true });
    expect(doc.packages["node_modules/helper"]).to.include({ dev: true });
    expect(doc.packages).to.not.have.any.keys("node_modules/unused", "node_modules/@x/a", "packages/a", "packages/b");
    expect(r.count).to.equal(6);
    expect(r.devCount).to.equal(2);
    // What the updater requires of the shrinkwrap it installs from
    expect(lockfileRefusal(doc, MIRROR)).to.equal(undefined);
    expect(lockfileRefusal(doc, NPMJS)).to.include("does not resolve to");
    // The same inputs give the same bytes
    expect(mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed, registry: MIRROR }).sha256).to.equal(r.sha256);
    expect(mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed }).json).to.include(`${NPMJS}/@x/b/-/b-1.2.3.tgz`);
  });

  it("refuses a sibling with no packed tarball, an http registry, and a package.json the lockfile does not match", () => {
    const { dir, packed } = workspace();
    fs.rmSync(path.join(packed, "x-b-1.2.3.tgz"));
    expect(() => mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed })).to.throw("no packed tarball for @x/b@1.2.3");
    expect(() => mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed, registry: "http://registry.example" })).to.throw("must be https");
    const w = workspace();
    fs.writeFileSync(path.join(w.dir, "packages", "a", "package.json"), JSON.stringify({ name: "@x/a", version: "1.2.4" }));
    expect(() => mod.makeShrinkwrap({ root: w.dir, packageDir: path.join(w.dir, "packages", "a"), packed: w.packed })).to.throw("run npm install first");
  });

  it("refuses a dependency resolved outside the registry, unless its tarball is packed, then pins it by version", () => {
    const git = "git+ssh://git@github.com/example/sock.git#0123456789abcdef";
    const extra = { "packages/b": { name: "@x/b", version: "1.2.3", dependencies: { left: "^2.0.0", sock: "github:example/sock#0123456789abcdef" } }, "node_modules/sock": { version: "3.0.0", resolved: git } };
    const { dir, packed } = workspace(extra);
    expect(() => mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed })).to.throw("sock@3.0.0 resolves to git+ssh");
    fs.writeFileSync(path.join(packed, "sock-3.0.0.tgz"), "sock bytes");
    const r = mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed, registry: MIRROR });
    const doc = JSON.parse(r.json);
    expect(r.substituted[0]).to.include("sock@3.0.0");
    expect(doc.packages["node_modules/sock"]).to.include({ resolved: `${MIRROR}/sock/-/sock-3.0.0.tgz`, integrity: sri("sock bytes") });
    expect(doc.packages["node_modules/@x/b"].dependencies.sock).to.equal("3.0.0");
    expect(lockfileRefusal(doc, MIRROR)).to.equal(undefined);
  });

  describe("a git dependency pinned to a commit on github.com", () => {
    const commit = "9ec36de7709996c58dce03d63796216c90a17136";
    const url = `https://codeload.github.com/example/sock/tar.gz/${commit}`;
    const archive = (name = "sock", version = "3.0.0") =>
      makeTgz([
        { name: `sock-${commit}/package.json`, data: JSON.stringify({ name, version }) },
        { name: `sock-${commit}/index.js`, data: "x" },
      ]);
    const gitWorkspace = (resolved = `git+ssh://git@github.com/example/sock.git#${commit}`) =>
      workspace({ "packages/b": { name: "@x/b", version: "1.2.3", dependencies: { left: "^2.0.0", sock: `github:example/sock#${commit}` } }, "node_modules/sock": { version: "3.0.0", resolved, license: "Apache-2.0" } });

    it("reads the pin from the lockfile's git URL forms, and only for a full commit on github.com", () => {
      const pin = { owner: "example", repo: "sock", commit, url };
      expect(mod.githubPin(`git+ssh://git@github.com/example/sock.git#${commit}`)).to.deep.equal(pin);
      expect(mod.githubPin(`git+https://github.com/example/sock.git#${commit}`)).to.deep.equal(pin);
      expect(mod.githubPin(`github:example/sock#${commit}`)).to.deep.equal(pin);
      expect(mod.githubPin("git+ssh://git@github.com/example/sock.git#0123456789abcdef")).to.equal(undefined);
      expect(mod.githubPin(`git+ssh://git@gitlab.com/example/sock.git#${commit}`)).to.equal(undefined);
      expect(mod.githubPin(`git+ssh://git@github.com/example/sock.git#v1.0.0`)).to.equal(undefined);
      expect(mod.githubPin(undefined)).to.equal(undefined);
    });

    it("pins GitHub's archive of the commit by its sha512 and names it by that URL where the dependants named the git spec", async () => {
      const { dir, packed } = gitWorkspace();
      const pkg = path.join(dir, "packages", "a");
      // Without the archive's hash the sync form says which archives it needs
      let needed: any;
      try {
        mod.makeShrinkwrap({ root: dir, packageDir: pkg, packed, registry: MIRROR });
      } catch (e: any) {
        needed = e;
      }
      expect(needed.code).to.equal("GIT_TARBALLS_NEEDED");
      expect(needed.needed).to.deep.equal([{ name: "sock", version: "3.0.0", owner: "example", repo: "sock", commit, url }]);
      // Downloaded twice, the same bytes both times
      const asked: string[] = [];
      const bytes = archive();
      const r = await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, registry: MIRROR, fetchBytes: async (u: string) => (asked.push(u), bytes) });
      expect(asked).to.deep.equal([url, url]);
      const doc = JSON.parse(r.json);
      expect(doc.packages["node_modules/sock"]).to.deep.equal({ version: "3.0.0", resolved: url, license: "Apache-2.0", integrity: sri(bytes as any) });
      expect(doc.packages["node_modules/@x/b"].dependencies.sock).to.equal(url);
      expect(r.gitPins).to.deep.equal([{ name: "sock", version: "3.0.0", owner: "example", repo: "sock", commit, url, integrity: sri(bytes as any) }]);
      expect(r.substituted).to.deep.equal([]);
      // The updater takes it only with codeload.github.com in registryExtraHosts
      expect(lockfileRefusal(doc, MIRROR)).to.include("node_modules/sock does not resolve to");
      expect(lockfileRefusal(doc, MIRROR, ["codeload.github.com"])).to.equal(undefined);
      // The same bytes from a file, offline: the same shrinkwrap; with or without the owner/repo#commit prefix
      const file = path.join(dir, "sock.tar.gz");
      fs.writeFileSync(file, bytes);
      const none = async () => {
        throw new Error("no download expected");
      };
      for (const gitTarballs of [[{ file }], [{ pin: `example/sock#${commit}`, file }]]) {
        expect((await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, registry: MIRROR, gitTarballs, fetchBytes: none })).json).to.equal(r.json);
      }
    });

    it("refuses an archive that changed between two downloads, holds another package, or is not a tarball", async () => {
      const { dir, packed } = gitWorkspace(`github:example/sock#${commit}`);
      const pkg = path.join(dir, "packages", "a");
      let n = 0;
      const changing = async () => (n++ ? Buffer.concat([archive(), Buffer.from([n])]) : archive());
      let m = "";
      await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, fetchBytes: changing }).catch((e: any) => (m = e.message));
      expect(m).to.include("gave different bytes on two downloads");
      m = "";
      await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, fetchBytes: async () => archive("other", "3.0.0") }).catch((e: any) => (m = e.message));
      expect(m).to.include("holds other@3.0.0, not sock@3.0.0");
      const file = path.join(dir, "junk.tgz");
      fs.writeFileSync(file, "not a tarball");
      m = "";
      await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, gitTarballs: [{ file }] }).catch((e: any) => (m = e.message));
      expect(m).to.include("cannot be read");
      m = "";
      await mod.makeShrinkwrapFetching({ root: dir, packageDir: pkg, packed, gitTarballs: [{ file }, { file }] }).catch((e: any) => (m = e.message));
      expect(m).to.include("is for one archive");
    });

    it("the command line takes --git-tarball and writes --report", () => {
      const { dir, packed } = gitWorkspace();
      const file = path.join(dir, "sock.tar.gz");
      fs.writeFileSync(file, archive());
      const out = path.join(dir, "sw.json");
      const report = path.join(dir, "report.json");
      const r = spawnSync(process.execPath, [path.join(root, "scripts", "make-shrinkwrap.mjs"), "--root", dir, "--package", path.join(dir, "packages", "a"), "--packed", packed, "--out", out, "--git-tarball", `example/sock#${commit}=${file}`, "--report", report], { encoding: "utf8" });
      expect(r.status, r.stderr).to.equal(0);
      expect(r.stderr).to.include(`pinned to GitHub's archive (not published anywhere): sock@3.0.0 = example/sock commit ${commit}`);
      const rep = JSON.parse(fs.readFileSync(report, "utf8"));
      expect(rep.sha256).to.equal(r.stdout.split(" ")[0]);
      expect(rep.gitPins[0]).to.include({ owner: "example", repo: "sock", commit, url });
    });
  });

  it("verifies after publishing that every sibling's integrity is the registry's", async () => {
    const { dir, packed } = workspace();
    const file = path.join(dir, "npm-shrinkwrap.json");
    fs.writeFileSync(file, mod.makeShrinkwrap({ root: dir, packageDir: path.join(dir, "packages", "a"), packed }).json);
    const asked: string[] = [];
    const answer = (integrity: string) => async (url: string) => {
      asked.push(url);
      return { dist: { integrity } };
    };
    // Only @activeledger siblings are checked against the registry; @x/b stands for none here
    expect(await mod.verifyShrinkwrap({ file, fetchJson: answer("x") })).to.deep.equal([]);
    expect(asked).to.deep.equal([]);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    doc.packages["node_modules/@activeledger/c"] = { version: "1.2.3", resolved: `${NPMJS}/@activeledger/c/-/c-1.2.3.tgz`, integrity: sri("c") };
    fs.writeFileSync(file, JSON.stringify(doc));
    expect(await mod.verifyShrinkwrap({ file, fetchJson: answer(sri("c")) })).to.deep.equal([]);
    expect(asked).to.deep.equal([`${NPMJS}/@activeledger%2fc/1.2.3`]);
    const bad = await mod.verifyShrinkwrap({ file, fetchJson: answer(sri("other")) });
    expect(bad[0]).to.include("@activeledger/c@1.2.3: the registry has");
  });

  it("names tarballs as npm pack does", () => {
    expect(mod.packedName("@activeledger/activeagent", "5.14.0")).to.equal("activeledger-activeagent-5.14.0.tgz");
    expect(mod.packedName("uWebSockets.js", "20.71.0")).to.equal("uWebSockets.js-20.71.0.tgz");
    expect(mod.tarballUrl("https://registry.npmjs.org/", "@activeledger/activeagent", "5.14.0")).to.equal("https://registry.npmjs.org/@activeledger/activeagent/-/activeagent-5.14.0.tgz");
  });
});
