import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveOptions } from "@activeledger/activeoptions";
import { CLIHandler } from "../packages/activeledger/src/cli/cli";

// Build 51400 is what a new node's config.json gets. A node that already has
// a config.json keeps its build: the default config is only read to create a
// missing config.json, and nothing rewrites an existing one's build.
describe("Build 51400 for new nodes only", () => {
  const realConfig = ActiveOptions.get<string>("config", "./config.json");
  afterEach(() => ActiveOptions.set("config", realConfig));

  it("is the build of a new node's config.json", () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8"));
    expect(config.build).to.equal(51400);
  });

  it("leaves an existing config.json as it is, its build and a missing build included", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "al-build-"));
    for (const config of [{ build: 51300, host: "127.0.0.1:5260" }, { host: "127.0.0.1:5260" }]) {
      const file = path.join(dir, "config.json");
      const text = JSON.stringify(config);
      fs.writeFileSync(file, text);
      ActiveOptions.set("config", file);
      (CLIHandler as any).checkConfig();
      expect(fs.readFileSync(file, "utf8")).to.equal(text);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads a missing build as 0, so every build-gated change stays off as before", () => {
    const real = ActiveOptions.get<number>("build", 0);
    ActiveOptions.set("build", undefined);
    expect(ActiveOptions.get<number>("build", 0)).to.equal(0);
    ActiveOptions.set("build", real);
  });
});
