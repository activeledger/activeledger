import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { lockfileRefusal } from "../packages/updater/src/install";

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
