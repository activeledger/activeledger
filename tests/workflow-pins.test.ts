import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";

describe("GitHub workflows", () => {
  const dir = path.join(__dirname, "..", ".github", "workflows");
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

  it("pins every action from another repository to a full commit sha with its version", () => {
    const uses: string[] = [];
    for (const file of files) {
      for (const line of fs.readFileSync(path.join(dir, file), "utf8").split("\n")) {
        const m = line.match(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/);
        if (!m || m[1].startsWith("./")) continue;
        uses.push(m[1]);
        expect(m[1], `${file}: ${line.trim()}`).to.match(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
        expect(m[2], `${file}: ${line.trim()}`).to.match(/^\s+#\s+v\d+\.\d+\.\d+\s*$/);
      }
    }
    expect(uses.length).to.be.greaterThan(0);
  });

  it("has dependabot keep the pinned actions up to date", () => {
    const config = fs.readFileSync(path.join(__dirname, "..", ".github", "dependabot.yml"), "utf8");
    expect(config).to.match(/package-ecosystem:\s*"github-actions"/);
  });
});
