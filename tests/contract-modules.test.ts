import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import {
  DEFAULT_CONTRACT_PACKAGES,
  findModulesDir,
  linkContractModules,
  linkDefaultContractModules,
} from "../packages/activeledger/src/cli/modules";

describe("contract node_modules links", () => {
  let root: string;
  let node: string;
  let infos: string[];
  let warnings: string[];
  const log = { info: (m: string) => infos.push(m), warn: (m: string) => warnings.push(m) };
  const nodeFs = require("fs");
  const restores: (() => void)[] = [];
  const refuse = (method: string, code: string) => {
    const real = nodeFs[method];
    restores.push(() => (nodeFs[method] = real));
    nodeFs[method] = () => {
      throw Object.assign(new Error(code), { code });
    };
  };

  beforeEach(() => {
    infos = [];
    warnings = [];
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "contract-modules-")));
    node = path.join(root, "node");
    for (const dir of ["contracts", "default_contracts"]) fs.mkdirSync(path.join(node, dir), { recursive: true });
  });
  afterEach(() => {
    restores.splice(0).forEach((restore) => restore());
    fs.rmSync(root, { recursive: true, force: true });
  });

  const install = (modules: string, packages: string[]) => {
    for (const pkg of packages) {
      fs.mkdirSync(path.join(modules, pkg), { recursive: true });
      fs.writeFileSync(path.join(modules, pkg, "index.js"), "module.exports = __dirname;");
    }
    return modules;
  };
  // In its own process: Node caches what it resolved, which would hide a changed link
  const from = (dir: string, pkg: string): string => {
    const code = "process.stdout.write(require('module').createRequire(process.argv[1]).resolve(process.argv[2]))";
    const run = spawnSync(process.execPath, ["-e", code, path.join(node, dir, "x.js"), pkg], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout;
  };
  const engine = () => path.join(root, "app/node_modules/@activeledger/activeledger");
  const link = () => {
    // Node's own search order from the engine's folder
    const searched = [path.join(engine(), "node_modules"), path.join(root, "app/node_modules")];
    const modules = findModulesDir("@activeledger/activecontracts", searched);
    linkDefaultContractModules(
      path.join(node, "default_contracts"),
      modules,
      Object.fromEntries(DEFAULT_CONTRACT_PACKAGES.map((p) => [p, path.join(findModulesDir(p, searched), p)])),
      log
    );
    linkContractModules(path.join(node, "contracts"), modules, log);
  };

  it("lists every package the default contracts import", () => {
    const dir = path.join(__dirname, "../packages/activeledger/src/contracts/default");
    const imported = new Set<string>();
    for (const file of fs.readdirSync(dir)) {
      for (const [, spec] of fs.readFileSync(path.join(dir, file), "utf8").matchAll(/^(?:import|\}) .*from "([^"]+)";/gm)) {
        if (spec !== "fs") imported.add(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"));
      }
    }
    expect([...imported].sort()).to.deep.equal([...DEFAULT_CONTRACT_PACKAGES].sort());
  });

  it("follows the packages when an upgrade nests them under the engine", () => {
    const top = install(path.join(root, "app/node_modules"), DEFAULT_CONTRACT_PACKAGES);
    link();
    for (const pkg of DEFAULT_CONTRACT_PACKAGES) fs.rmSync(path.join(top, pkg), { recursive: true });
    const nested = install(path.join(engine(), "node_modules"), DEFAULT_CONTRACT_PACKAGES);
    link();
    for (const pkg of DEFAULT_CONTRACT_PACKAGES) {
      expect(from("default_contracts", pkg)).to.equal(path.join(nested, pkg, "index.js"));
    }
    // Where an operator's packages may be: contracts find the rest through the engine
    expect(fs.readlinkSync(modulesLink("contracts"))).to.equal(top);
  });

  it("resolves packages split between folders, without giving user contracts the nested one", () => {
    const top = install(path.join(root, "app/node_modules"), DEFAULT_CONTRACT_PACKAGES.slice(0, 3));
    const nested = install(path.join(engine(), "node_modules"), ["typescript-api"]);
    link();
    link(); // and again over what the first start made
    expect(from("default_contracts", "typescript-api")).to.equal(path.join(nested, "typescript-api/index.js"));
    expect(from("default_contracts", "@activeledger/activeoptions")).to.contain(top);
    expect(() => from("contracts", "typescript-api")).to.throw(/Cannot find module/);
    // The packages themselves are never written to
    expect(fs.existsSync(path.join(top, "typescript-api"))).to.equal(false);

    // Back to one folder: the links made for the split layout follow
    install(top, ["typescript-api"]);
    fs.rmSync(nested, { recursive: true });
    link();
    expect(from("default_contracts", "typescript-api")).to.equal(path.join(top, "typescript-api/index.js"));
  });

  it("replaces links to an install that has been removed", () => {
    for (const dir of ["contracts", "default_contracts"]) {
      fs.symlinkSync(path.join(root, "removed"), path.join(node, dir, "node_modules"), "dir");
    }
    install(path.join(root, "app/node_modules"), DEFAULT_CONTRACT_PACKAGES);
    link();
    expect(from("default_contracts", "typescript-api")).to.contain("app");
    expect(from("contracts", "@activeledger/activecontracts")).to.contain("app");
  });

  it("leaves a contracts link that still works, and a real folder, as the operator made them", () => {
    install(path.join(root, "app/node_modules"), DEFAULT_CONTRACT_PACKAGES);
    const own = install(path.join(root, "own"), ["@activeledger/activecontracts", "lodash"]);
    const target = path.join(node, "contracts/node_modules");
    fs.symlinkSync(own, target, "dir");
    link();
    expect(fs.readlinkSync(target)).to.equal(own);
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    link();
    expect(fs.readdirSync(target)).to.deep.equal([]);
  });

  const app = () => path.join(root, "app/node_modules");
  const modulesLink = (dir: string) => path.join(node, dir, "node_modules");
  const leftovers = () => ["contracts", "default_contracts"].flatMap((d) => fs.readdirSync(path.join(node, d))).filter((f) => f.endsWith(".tmp"));

  it("keeps a contracts link for as long as its target exists", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    const own = install(path.join(root, "own"), ["lodash"]);
    fs.symlinkSync(own, modulesLink("contracts"), "dir");
    link();
    expect(fs.readlinkSync(modulesLink("contracts"))).to.equal(own);
    expect(from("contracts", "lodash")).to.contain(own);
    // Its target gone, it is no use to anyone
    fs.rmSync(own, { recursive: true });
    link();
    expect(fs.readlinkSync(modulesLink("contracts"))).to.equal(app());
  });

  it("logs one line for a changed link, and nothing when there is nothing to change", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    link();
    link();
    expect(infos).to.deep.equal([]);
    fs.unlinkSync(modulesLink("contracts"));
    fs.symlinkSync("/removed", modulesLink("contracts"), "dir");
    link();
    expect(infos).to.deep.equal([`Changed ${modulesLink("contracts")}: /removed -> ${app()}`]);
    expect(warnings).to.deep.equal([]);
    expect(leftovers()).to.deep.equal([]);
  });

  for (const code of ["EROFS", "EACCES", "EPERM"]) {
    it(`warns and goes on when a link may not be replaced (${code})`, () => {
      install(app(), DEFAULT_CONTRACT_PACKAGES);
      for (const dir of ["contracts", "default_contracts"]) fs.symlinkSync("/removed", modulesLink(dir), "dir");
      refuse("symlinkSync", code);
      link();
      expect(warnings).to.have.length(2);
      expect(warnings[0]).to.contain(code).and.to.contain("/removed").and.to.contain(app());
      expect(infos).to.deep.equal([]);
      expect(fs.readlinkSync(modulesLink("contracts"))).to.equal("/removed");
    });
  }

  it("still fails on any other error, and when there is no link at all", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    refuse("symlinkSync", "EACCES");
    expect(() => link()).to.throw("EACCES");
    restores.splice(0).forEach((restore) => restore());
    fs.symlinkSync("/removed", modulesLink("default_contracts"), "dir");
    refuse("symlinkSync", "ENOSPC");
    expect(() => link()).to.throw("ENOSPC");
  });

  it("writes nothing when a link of another shape already leads to the engine's packages", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    const other = path.join(root, "other");
    for (const pkg of DEFAULT_CONTRACT_PACKAGES) {
      fs.mkdirSync(path.dirname(path.join(other, pkg)), { recursive: true });
      fs.symlinkSync(path.join(app(), pkg), path.join(other, pkg), "dir");
    }
    for (const dir of ["contracts", "default_contracts"]) fs.symlinkSync(other, modulesLink(dir), "dir");
    for (const method of ["symlinkSync", "renameSync", "unlinkSync", "mkdirSync"]) refuse(method, "EROFS");
    link();
    expect(warnings).to.deep.equal([]);
  });

  it("does not write through a scope folder that is a link", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    const theirs = install(path.join(root, "theirs"), ["activecontracts"]);
    fs.symlinkSync("/elsewhere", path.join(theirs, "activeoptions"), "dir");
    fs.mkdirSync(modulesLink("default_contracts"));
    fs.symlinkSync(theirs, path.join(modulesLink("default_contracts"), "@activeledger"), "dir");
    link();
    expect(fs.readdirSync(theirs).sort()).to.deep.equal(["activecontracts", "activeoptions"]);
    expect(fs.readlinkSync(path.join(theirs, "activeoptions"))).to.equal("/elsewhere");
    expect(warnings).to.have.length(3);
    expect(warnings[0]).to.contain("is a link");
    expect(from("default_contracts", "typescript-api")).to.contain(app());
  });

  it("looks again when a link changes while it is being read", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    fs.rmSync(modulesLink("default_contracts"), { recursive: true, force: true });
    fs.symlinkSync("/removed", modulesLink("default_contracts"), "dir");
    const raw = require("fs");
    const real = raw.readlinkSync;
    let failed = 0;
    raw.readlinkSync = (...args: any[]) => {
      if (!failed++) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return real(...args);
    };
    try {
      link();
    } finally {
      raw.readlinkSync = real;
    }
    expect(failed).to.be.greaterThan(1);
    expect(from("default_contracts", "typescript-api")).to.contain(app());
  });

  it("does not write through a link another start puts back while it looks", () => {
    install(app(), DEFAULT_CONTRACT_PACKAGES);
    const old = path.join(node, "..", "old-install");
    fs.mkdirSync(old, { recursive: true });
    const at = modulesLink("default_contracts");
    fs.rmSync(at, { recursive: true, force: true });
    const raw = require("fs");
    const real = raw.lstatSync;
    let looked = 0;
    raw.lstatSync = (file: any, ...rest: any[]) => {
      const seen = real(file, ...rest);
      // Put back just after the first look found nothing there
      if (file === at && !looked++) fs.symlinkSync(old, at, "dir");
      return seen;
    };
    try {
      link();
    } finally {
      raw.lstatSync = real;
    }
    expect(fs.readdirSync(old)).to.deep.equal([]);
    expect(from("default_contracts", "typescript-api")).to.contain(app());
  });

  for (const layout of ["together", "split"]) {
    it(`many starts at once all succeed over stale links (${layout})`, async function () {
      this.timeout(60000);
      const lib = path.join(__dirname, "../packages/activeledger/lib/cli/modules.js");
      install(app(), DEFAULT_CONTRACT_PACKAGES.slice(0, 3));
      const ts = install(layout === "split" ? path.join(engine(), "node_modules") : app(), ["typescript-api"]);
      const packages = Object.fromEntries(DEFAULT_CONTRACT_PACKAGES.map((p) => [p, path.join(p === "typescript-api" ? ts : app(), p)]));
      const code = `const m = require(${JSON.stringify(lib)}), fs = require("fs");
        const log = { info() {}, warn(w) { throw new Error(w); } };
        const [dir, modules, packages, at] = JSON.parse(process.argv[1]);
        while (Date.now() < at);
        for (let i = 0; i < 40; i++) {
          m.linkDefaultContractModules(dir + "/default_contracts", modules, packages, log);
          m.linkContractModules(dir + "/contracts", modules, log);
        }`;
      for (let round = 0; round < 3; round++) {
        for (const dir of ["contracts", "default_contracts"]) {
          fs.rmSync(modulesLink(dir), { recursive: true, force: true });
          fs.symlinkSync("/removed", modulesLink(dir), "dir");
        }
        const arg = JSON.stringify([node, app(), packages, Date.now() + 700]);
        const errors = await Promise.all(
          Array.from({ length: 6 }, () => new Promise<string>((done) => {
            const child = spawn(process.execPath, ["-e", code, arg]);
            let err = "";
            child.stderr.on("data", (d) => (err += d));
            child.on("close", (status) => done(status ? err : ""));
          }))
        );
        expect(errors.filter(Boolean)).to.deep.equal([]);
        expect(from("default_contracts", "typescript-api")).to.equal(path.join(ts, "typescript-api/index.js"));
        expect(leftovers()).to.deep.equal([]);
      }
    });
  }

  it("the hybrid takes typescript-api from the contracts package when npm nests it there", () => {
    const top = install(path.join(root, "hybrid/node_modules"), DEFAULT_CONTRACT_PACKAGES);
    const nested = install(path.join(top, "@activeledger/activecontracts/node_modules"), ["typescript-api"]);
    const put = (from: string, to: string) => {
      fs.mkdirSync(path.dirname(path.join(top, "@activeledger", to)), { recursive: true });
      fs.cpSync(path.join(__dirname, "../packages", from), path.join(top, "@activeledger", to), { recursive: true });
    };
    put("activeledger/lib/cli/modules.js", "activeledger/lib/cli/modules.js");
    put("activeledger/lib/contracts/default", "activeledger/lib/contracts/default");
    put("hybrid/lib/workspace.js", "activehybrid/lib/workspace.js");
    fs.mkdirSync(path.join(top, "@activeledger/activelogger"));
    fs.writeFileSync(path.join(top, "@activeledger/activelogger/index.js"), "exports.ActiveLogger = { info() {}, warn() {} };");
    const run = spawnSync(process.execPath, ["-e", "require(process.argv[1]).prepareWorkspace()", path.join(top, "@activeledger/activehybrid/lib/workspace.js")], { cwd: node, encoding: "utf8" });
    expect(run.status, run.stderr).to.equal(0);
    expect(from("default_contracts", "typescript-api")).to.equal(path.join(nested, "typescript-api/index.js"));
    expect(from("default_contracts", "@activeledger/activeoptions")).to.equal(path.join(top, "@activeledger/activeoptions/index.js"));
    expect(from("contracts", "typescript-api")).to.equal(path.join(top, "typescript-api/index.js"));
  });

  it("a real start repairs a node directory whose links went stale", function () {
    this.timeout(60000);
    const cli = path.join(__dirname, "../packages/activeledger/lib/index.js");
    const start = () => spawnSync(process.execPath, [cli, "--setup-only"], { cwd: node, encoding: "utf8" });
    const stale = path.join(root, "app/node_modules");
    fs.mkdirSync(stale, { recursive: true });
    for (const dir of ["contracts", "default_contracts"]) fs.symlinkSync(stale, path.join(node, dir, "node_modules"), "dir");
    const run = start();
    expect(run.status, run.stdout + run.stderr).to.equal(0);
    const load = spawnSync(process.execPath, ["-e", "require('./default_contracts/contract.js')"], { cwd: node, encoding: "utf8" });
    expect(load.status, load.stderr).to.equal(0);
  });
});
