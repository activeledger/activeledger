import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";

/** The built lookup, copied into installs laid out as npm lays them out */
describe("where contracts find their packages", () => {
  const lib = path.join(__dirname, "../packages/protocol/lib/protocol/contractmodules.js");
  const TOOLKITS = "@activeledger/activetoolkits";
  const CONTRACTS = "@activeledger/activecontracts";
  let root: string;
  let node: string;
  let app: string;
  let nested: string;

  const install = (modules: string, name: string, code = `module.exports = ${JSON.stringify(`${name} in `)} + __dirname;`) => {
    fs.mkdirSync(path.join(modules, name), { recursive: true });
    fs.writeFileSync(path.join(modules, name, "index.js"), code);
  };
  const contract = (code: string, file = "contracts/ns/c.js") => {
    fs.mkdirSync(path.dirname(path.join(node, file)), { recursive: true });
    fs.writeFileSync(path.join(node, file), code);
    return file;
  };
  const load = (file: string) => {
    const engine = path.join(nested, "@activeledger/activeprotocol/lib/protocol/contractmodules.js");
    const code = "require(process.argv[1]).installContractModules(); process.stdout.write(String(require(require('fs').realpathSync(process.argv[2]))))";
    const run = spawnSync(process.execPath, ["-e", code, engine, file], { cwd: node, encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout;
  };
  const linkTo = (target: string) => {
    fs.mkdirSync(path.join(node, "contracts"), { recursive: true });
    fs.symlinkSync(target, path.join(node, "contracts/node_modules"), "dir");
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "contract-lookup-")));
    node = path.join(root, "node");
    app = path.join(root, "app/node_modules");
    nested = path.join(app, "@activeledger/activeledger/node_modules");
    install(nested, TOOLKITS);
    install(nested, CONTRACTS);
    fs.mkdirSync(path.join(nested, "@activeledger/activeprotocol/lib/protocol"), { recursive: true });
    fs.copyFileSync(lib, path.join(nested, "@activeledger/activeprotocol/lib/protocol/contractmodules.js"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const [state, target] of [["fresh", () => nested], ["upgraded", () => app]] as const) {
    it(`${state} node: engine packages, one next to the engine and one in the node folder`, () => {
      linkTo(target());
      install(app, "beside");
      install(path.join(node, "node_modules"), "infolder");
      for (const [name, dir] of [[CONTRACTS, nested], [TOOLKITS, nested], ["beside", app], ["infolder", path.join(node, "node_modules")]]) {
        expect(load(contract(`module.exports = require(${JSON.stringify(name)});`))).to.equal(`${name} in ${path.join(dir, name)}`);
      }
    });
  }

  it("changes nothing for a package Node finds from the contract's folder", () => {
    linkTo(nested);
    install(app, "both");
    install(path.join(node, "node_modules"), "both");
    expect(load(contract("module.exports = require('both');"))).to.contain(path.join(node, "node_modules"));
  });

  it("finds a package's own dependencies, but only looks further for contracts", () => {
    linkTo(nested);
    install(app, "beside");
    install(path.join(node, "node_modules"), "greedy", "module.exports = require('beside');");
    expect(() => load(contract("module.exports = require('greedy');"))).to.throw(/Cannot find module 'beside'/);
    expect(() => load(contract("module.exports = require('beside');", "elsewhere/c.js"))).to.throw(/Cannot find module 'beside'/);
    expect(() => load(contract("module.exports = require('beside');", "default_contracts/c.js"))).to.throw(/Cannot find module 'beside'/);
  });

  it("names the contract when a package is nowhere, and leaves relative files alone", () => {
    linkTo(nested);
    expect(() => load(contract("require('nowhere');"))).to.throw(/Cannot find module 'nowhere'\nRequire stack:\n- .*contracts\/ns\/c\.js/);
    expect(() => load(contract("require('./contractmodules.js');"))).to.throw(/Cannot find module '\.\/contractmodules\.js'/);
  });
});
