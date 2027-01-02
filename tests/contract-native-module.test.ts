import { expect } from "chai";
import "mocha";
import * as cp from "child_process";
import * as path from "path";

// What decides who may use native libraries is read once in a process, before its first contract:
// these tests have their own process, with their own config
describe("Native libraries for contracts, in a process of its own (Activeprotocol)", () => {
  it("passes tests/helpers/native-module-suite.ts", function () {
    this.timeout(60000);
    const mocha = path.join(path.dirname(require.resolve("mocha/package.json")), "bin", "mocha.js");
    const args = [mocha, "--no-package", "--no-config", "--node-option", "import=tsx", "--reporter", "json", "--exit", "tests/helpers/native-module-suite.ts"];
    const { stdout, stderr } = cp.spawnSync(process.execPath, args, { cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 55000 });
    const start = stdout.indexOf('{\n  "stats"');
    expect(start, stdout + stderr).to.be.greaterThan(-1);
    const { stats, failures } = JSON.parse(stdout.slice(start, stdout.lastIndexOf("}") + 1));
    expect(failures.map((f: any) => `${f.fullTitle}: ${f.err.message}`)).to.deep.equal([]);
    expect(stats.passes).to.be.greaterThan(20);
  });
});
