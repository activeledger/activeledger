import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import {
  DEFAULT_CONTRACT_PACKAGES,
  findModulesDir,
  linkContractModules,
  linkDefaultContractModules,
} from "../packages/activeledger/src/cli/modules";

describe("contract node_modules links", () => {
  let root: string;
  let node: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "contract-modules-")));
    node = path.join(root, "node");
    for (const dir of ["contracts", "default_contracts"]) fs.mkdirSync(path.join(node, dir), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const install = (modules: string, packages: string[]) => {
    for (const pkg of packages) {
      fs.mkdirSync(path.join(modules, pkg), { recursive: true });
      fs.writeFileSync(path.join(modules, pkg, "index.js"), "module.exports = __dirname;");
    }
    return modules;
  };
  const from = (dir: string, pkg: string) => createRequire(path.join(node, dir, "x.js")).resolve(pkg);
  const engine = () => path.join(root, "app/node_modules/@activeledger/activeledger");
  const link = () => {
    // Node's own search order from the engine's folder
    const searched = [path.join(engine(), "node_modules"), path.join(root, "app/node_modules")];
    const modules = findModulesDir("@activeledger/activecontracts", searched);
    linkDefaultContractModules(
      path.join(node, "default_contracts"),
      modules,
      Object.fromEntries(DEFAULT_CONTRACT_PACKAGES.map((p) => [p, path.join(findModulesDir(p, searched), p)]))
    );
    linkContractModules(path.join(node, "contracts"), modules);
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
    expect(from("contracts", "@activeledger/activecontracts")).to.contain(nested);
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
    expect(from("default_contracts", "typescript-api")).to.contain(top);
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
