import { expect } from "chai";
import "mocha";
import {
  isValidDbName,
  checkDoc,
  prepareAllDocs,
  filterPrefix,
  backupFilePath,
  dataDirPrefix,
  chooseDataDirPrefix,
  holdsDatabases,
} from "../packages/storage/src/selfhost-helpers";

describe("selfhost-helpers dataDirPrefix", () => {
  it("keeps a relative folder relative to the working folder", () => {
    expect(dataDirPrefix(".ds")).to.equal("./.ds/");
    expect(dataDirPrefix("data/store")).to.equal("./data/store/");
  });

  it("uses an absolute folder as given", () => {
    expect(dataDirPrefix("/var/lib/activeledger")).to.equal("/var/lib/activeledger/");
    expect(dataDirPrefix("/var/lib/activeledger/")).to.equal("/var/lib/activeledger/");
  });
});

describe("selfhost-helpers chooseDataDirPrefix", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  let cwd: string;
  let mount: string;
  let earlier: string;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "choose-cwd-"));
    mount = fs.mkdtempSync(path.join(os.tmpdir(), "choose-mount-"));
    earlier = path.join(cwd, mount);
    fs.mkdirSync(earlier, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(mount, { recursive: true, force: true });
  });

  it("keeps a relative folder relative, with no check", () => {
    expect(chooseDataDirPrefix(".ds", cwd)).to.deep.equal({ prefix: "./.ds/" });
  });

  it("uses an absolute folder as given when neither place holds databases", () => {
    expect(chooseDataDirPrefix(mount, cwd)).to.deep.equal({ prefix: mount + "/" });
  });

  it("uses an absolute folder as given when it holds databases, even if the earlier place does too", () => {
    fs.mkdirSync(path.join(mount, "activeledger"));
    fs.mkdirSync(path.join(earlier, "activeledger"));
    expect(chooseDataDirPrefix(mount, cwd)).to.deep.equal({ prefix: mount + "/" });
  });

  it("keeps the earlier place under the working folder when only it holds databases", () => {
    fs.mkdirSync(path.join(earlier, "activeledgerevents"));
    expect(chooseDataDirPrefix(mount, cwd)).to.deep.equal({
      prefix: "./" + mount + "/",
      legacy: { given: mount + "/", used: earlier + path.sep },
    });
  });

  it("counts only folders named as databases", () => {
    fs.writeFileSync(path.join(earlier, "activeledger"), "a file");
    fs.mkdirSync(path.join(earlier, "_backups"));
    expect(holdsDatabases(earlier)).to.equal(false);
    expect(holdsDatabases(path.join(cwd, "missing"))).to.equal(false);
    expect(chooseDataDirPrefix(mount, cwd)).to.deep.equal({ prefix: mount + "/" });
  });
});

describe("selfhost-helpers backupFilePath", () => {
  const DIR = "/node/_backups";

  it("puts a plain name inside the backup folder", () => {
    expect(backupFilePath(DIR, "ledger-2026.alb")).to.equal("/node/_backups/ledger-2026.alb");
    expect(backupFilePath(DIR, "1797631390324.alb")).to.equal("/node/_backups/1797631390324.alb");
    // Only the exact device names are refused
    expect(backupFilePath(DIR, "console.alb")).to.equal("/node/_backups/console.alb");
    expect(backupFilePath(DIR, "com10.alb")).to.equal("/node/_backups/com10.alb");
  });

  for (const name of [".identity", "config.json", "CONFIG.JSON", "config.json.bak", "..", ".", "../x", "/etc/passwd", "a/b", "a\\b", "", "a b", "x".repeat(201), "x.alb.status", "X.STATUS", "backup.", "backup-", "CON", "con.alb", "Nul", "aux.txt", "prn", "COM1", "com9.alb", "LPT1", "lpt9.x"]) {
    it(`refuses ${JSON.stringify(name.length > 20 ? name.slice(0, 10) + "..." : name)}`, () => {
      expect(backupFilePath(DIR, name)).to.equal(null);
    });
  }

  it("refuses a value that is not a string", () => {
    for (const value of [undefined, null, 5, {}, ["a"]]) {
      expect(backupFilePath(DIR, value)).to.equal(null);
    }
  });
});

describe("selfhost-helpers isValidDbName", () => {
  it("accepts the base name and suffixed names", () => {
    expect(isValidDbName("activeledger")).to.equal(true);
    expect(isValidDbName("activeledgerevents")).to.equal(true);
    expect(isValidDbName("activeledger_a-B-9")).to.equal(true);
  });

  it("accepts a suffix of exactly 64 characters and rejects 65", () => {
    expect(isValidDbName("activeledger" + "a".repeat(64))).to.equal(true);
    expect(isValidDbName("activeledger" + "a".repeat(65))).to.equal(false);
  });

  it("rejects names without the prefix", () => {
    expect(isValidDbName("")).to.equal(false);
    expect(isValidDbName("other")).to.equal(false);
    expect(isValidDbName("Activeledger")).to.equal(false);
    expect(isValidDbName("xactiveledger")).to.equal(false);
  });

  it("rejects path traversal and separators", () => {
    expect(isValidDbName("activeledger/../etc")).to.equal(false);
    expect(isValidDbName("activeledger..")).to.equal(false);
    expect(isValidDbName("activeledger\\x")).to.equal(false);
    expect(isValidDbName("activeledger/x")).to.equal(false);
    expect(isValidDbName("../activeledger")).to.equal(false);
  });

  it("rejects trailing newline and other whitespace", () => {
    expect(isValidDbName("activeledger\n")).to.equal(false);
    expect(isValidDbName("activeledger x")).to.equal(false);
  });
});

describe("selfhost-helpers checkDoc", () => {
  it("adds a generated _id when missing", () => {
    const doc: any = { a: 1 };
    const out = checkDoc(doc);
    expect(out).to.equal(doc);
    expect(out._id).to.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });

  it("generates distinct ids", () => {
    expect(checkDoc({})._id).to.not.equal(checkDoc({})._id);
  });

  it("keeps an existing _id", () => {
    expect(checkDoc({ _id: "mine" })._id).to.equal("mine");
  });
});

describe("selfhost-helpers filterPrefix", () => {
  const long = "a".repeat(70);

  it("returns a plain id unchanged", () => {
    expect(filterPrefix("abc")).to.equal("abc");
  });

  it("keeps a suffix", () => {
    expect(filterPrefix("abc:volatile")).to.equal("abc:volatile");
    expect(filterPrefix("abc:umid")).to.equal("abc:umid");
  });

  it("trims ids longer than 64 characters to their last 64", () => {
    const id = "x".repeat(6) + "b".repeat(64);
    expect(filterPrefix(id)).to.equal("b".repeat(64));
  });

  it("trims the id but keeps the suffix", () => {
    expect(filterPrefix(long + ":stream")).to.equal(long.slice(-64) + ":stream");
  });

  it("does not trim 0x ids", () => {
    const id = "0x" + "f".repeat(70);
    expect(filterPrefix(id)).to.equal(id);
  });

  it("leaves a 64 character id alone", () => {
    const id = "c".repeat(64);
    expect(filterPrefix(id)).to.equal(id);
  });

  it("only filters the activeledger database", () => {
    expect(filterPrefix(long, "activeledgerevents")).to.equal(long);
    expect(filterPrefix(long, "activeledger")).to.equal(long.slice(-64));
  });
});

describe("selfhost-helpers prepareAllDocs", () => {
  it("parses limit to a number, or null when not numeric", () => {
    expect(prepareAllDocs({ limit: "25" }).limit).to.equal(25);
    expect(prepareAllDocs({ limit: "abc" }).limit).to.equal(null);
  });

  it("strips quotes from startkey", () => {
    expect(prepareAllDocs({ startkey: '"abc"' }).startkey).to.equal("abc");
  });

  it("strips quotes from endkey and replaces its last character with the unicode high marker", () => {
    expect(prepareAllDocs({ endkey: '"abc"' }).endkey).to.equal("ab香");
  });

  it("filters prefixes on keys", () => {
    const out = prepareAllDocs({ keys: ["a".repeat(70), "b:umid"] });
    expect(out.keys).to.deep.equal(["a".repeat(64), "b:umid"]);
  });

  it("leaves absent options absent", () => {
    expect(prepareAllDocs({})).to.deep.equal({});
  });
});
