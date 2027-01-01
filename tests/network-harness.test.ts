import { expect } from "chai";
import "mocha";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

describe("The live checks' node folders (tests/network/harness.ts)", function () {
  this.timeout(30000);

  /** A check that makes its folder and ends as `end` says; with what it printed, and its folder */
  const check = (end: string, env: Record<string, string> = {}) => {
    const code = `const { NetworkHarness } = require(${JSON.stringify(path.join(__dirname, "network/harness.ts"))});
      const h = new NetworkHarness(); console.log("root " + h.root); h.cleanupIfPassed(); ${end}`;
    const r = spawnSync(process.execPath, ["--import", "tsx", "-e", code], { cwd: path.join(__dirname, ".."), env: { ...process.env, NETWORK_KEEP: "", ...env }, encoding: "utf8" });
    return { out: r.stdout, root: /root (.*)/.exec(r.stdout)![1] };
  };

  it("go when the check passes, and stay, with their place printed, when it fails or throws", () => {
    expect(fs.existsSync(check("process.exit(0)").root)).to.equal(false);
    for (const end of ["process.exit(1)", 'throw new Error("aborted")']) {
      const { root, out } = check(end);
      expect(fs.existsSync(root), end).to.equal(true);
      expect(out).to.include(`Kept ${root}`);
    }
    expect(fs.existsSync(check("process.exit(0)", { NETWORK_KEEP: "1" }).root)).to.equal(true);
  });
});
