import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as vm from "vm";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import {
  Storage,
  killAll,
  openStream,
  request,
  sleep,
  startStorage,
} from "./cov-storage-harness";

const waitFor = async (
  what: string,
  fn: () => Promise<boolean> | boolean,
  ms = 15000
) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const canConnect = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 1500 });
    sock.on("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
    sock.on("timeout", () => {
      sock.destroy();
      resolve(false);
    });
  });

const externalIPv4 = (): string | undefined => {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return undefined;
};

describe("Storage process lifecycle (selfhost)", function () {
  this.timeout(60000);
  after(() => killAll());

  describe("data folder", () => {
    it("keeps its databases in an absolute data folder as given", async () => {
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), "cov-storage-mount-"));
      const s = await startStorage(["level"], mount);
      try {
        expect((await s.req("POST", "/activeledger_mounted", { _id: "doc", v: 1 })).status).to.be.below(300);
        expect(fs.existsSync(path.join(mount, "activeledger_mounted"))).to.equal(true);
        // Not under the working folder
        expect(fs.existsSync(path.join(s.dir, mount.replace(/^\//, ""), "activeledger_mounted"))).to.equal(false);
      } finally {
        await s.stop();
        s.cleanup();
        fs.rmSync(mount, { recursive: true, force: true });
      }
    });
  });

  describe("data folder from before 5.13", () => {
    // Up to 5.12 an absolute db.selfhost.dir was opened under the working
    // folder (`./<dir>/`). Those databases are seeded there before start.
    const seedEarlier = async (prefix: string) => {
      const { LevelMe } = require("../packages/storage/src/levelme");
      const lm = new LevelMe(prefix, "activeledger_old", "level", false);
      await lm.writeRaw("seeded", { _id: "seeded" });
      await lm.close();
    };

    it("keeps the earlier location, with a warning, when the absolute folder holds no databases", async () => {
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), "cov-storage-mount-"));
      const s = await startStorage(["level"], mount, seedEarlier);
      const earlier = path.join(s.dir, mount);
      try {
        expect(await s.req("GET", "/_all_dbs").then((r) => r.json)).to.include("activeledger_old");
        expect((await s.req("POST", "/activeledger_new", { _id: "doc", v: 1 })).status).to.be.below(300);
        expect(fs.existsSync(path.join(earlier, "activeledger_new"))).to.equal(true);
        expect(fs.existsSync(path.join(mount, "activeledger_new"))).to.equal(false);
        // Nothing moved or copied
        expect(fs.readdirSync(mount)).to.deep.equal([]);
        expect(s.output()).to.contain("holds no databases").and.contain(earlier);
      } finally {
        await s.stop();
        s.cleanup();
        fs.rmSync(mount, { recursive: true, force: true });
      }
    });

    it("uses the absolute folder when it holds databases, whatever is under the working folder", async () => {
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), "cov-storage-mount-"));
      fs.mkdirSync(path.join(mount, "activeledger"));
      const s = await startStorage(["level"], mount, seedEarlier);
      try {
        expect((await s.req("POST", "/activeledger_new", { _id: "doc", v: 1 })).status).to.be.below(300);
        expect(fs.existsSync(path.join(mount, "activeledger_new"))).to.equal(true);
        expect(fs.existsSync(path.join(s.dir, mount, "activeledger_new"))).to.equal(false);
        expect(s.output()).to.not.contain("holds no databases");
      } finally {
        await s.stop();
        s.cleanup();
        fs.rmSync(mount, { recursive: true, force: true });
      }
    });
  });

  describe("shutdown signals", () => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGQUIT"] as const) {
      it(`exits cleanly with status 0 on ${signal} and stops listening`, async () => {
        const s = await startStorage(["level"]);
        try {
          await s.req("POST", "/activeledger", { _id: "persist", v: 1 });
          s.proc.kill(signal);
          const out = await Promise.race([
            s.exit,
            sleep(10000).then(() => "timeout" as const),
          ]);
          expect(out).to.not.equal("timeout");
          expect(out).to.deep.equal({ code: 0, signal: null });
          expect(await canConnect("127.0.0.1", s.port)).to.equal(false);
        } finally {
          await s.stop();
          s.cleanup();
        }
      });
    }

    it("a second signal during shutdown is harmless", async () => {
      const s = await startStorage(["level"]);
      try {
        await s.req("POST", "/activeledger", { _id: "x", v: 1 });
        s.proc.kill("SIGTERM");
        s.proc.kill("SIGINT");
        const out = await s.exit;
        expect(out).to.deep.equal({ code: 0, signal: null });
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("closes the open databases so a restart sees all written data", async () => {
      const s = await startStorage(["level"]);
      try {
        await s.req("POST", "/activeledger", { _id: "survivor", v: "kept" });
        await s.req("POST", "/activeledgerother", { _id: "survivor2", v: "kept2" });
        s.proc.kill("SIGTERM");
        await s.exit;
        // Same data directory, new process
        const { SELFHOST, freePort } = require("./cov-storage-harness");
        const port = await freePort();
        const proc = require("child_process").spawn(
          "node",
          [SELFHOST, "data", `${port}`, "level"],
          { cwd: s.dir, stdio: "ignore" }
        );
        try {
          await waitFor("restart", async () => {
            try {
              return (await request(port, "GET", "/")).status === 200;
            } catch {
              return false;
            }
          });
          const a = await request(port, "GET", "/activeledger/survivor");
          expect(a.json.v).to.equal("kept");
          const b = await request(port, "GET", "/activeledgerother/survivor2");
          expect(b.json.v).to.equal("kept2");
        } finally {
          proc.kill("SIGTERM");
          await new Promise((r) => proc.on("exit", r));
        }
      } finally {
        await s.stop();
        s.cleanup();
      }
    });
  });

  describe("shutdown logging", () => {
    it("closes every open database and says so", async () => {
      const s = await startStorage(["level"]);
      try {
        await s.req("POST", "/activeledger", { _id: "a", v: 1 });
        await s.req("POST", "/activeledgerother", { _id: "b", v: 1 });
        s.proc.kill("SIGTERM");
        expect(await s.exit).to.deep.equal({ code: 0, signal: null });
        expect(s.output()).to.contain("Closed database: activeledger");
        expect(s.output()).to.contain("Closed database: activeledgerother");
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

  });

  describe("a database another process holds", () => {
    let a: Storage;
    let b: Storage;
    before(async () => {
      a = await startStorage(["level"]);
      await a.req("POST", "/activeledger", { _id: "held", v: 1 });
      // A second storage process over the very same data directory: LevelDB
      // takes a lock per database, so it cannot open the one A has.
      const { SELFHOST, freePort } = require("./cov-storage-harness");
      const port = await freePort();
      const proc = require("child_process").spawn(
        "node",
        [SELFHOST, "data", `${port}`, "level"],
        { cwd: a.dir, stdio: ["ignore", "pipe", "pipe"] }
      );
      let out = "";
      proc.stdout.on("data", (d: Buffer) => (out += d));
      proc.stderr.on("data", (d: Buffer) => (out += d));
      const exit = new Promise<any>((resolve) =>
        proc.on("exit", (code: number | null, signal: string | null) => resolve({ code, signal }))
      );
      b = {
        port,
        dir: a.dir,
        proc,
        exit,
        exited: () => false,
        output: () => out,
        req: (m: string, p: string, body?: unknown, h?: any) => request(port, m, p, body, h),
        stop: async () => {
          proc.kill("SIGTERM");
          await exit;
        },
        cleanup: () => undefined,
      };
      await waitFor("second process", async () => {
        try {
          return (await b.req("GET", "/")).status === 200;
        } catch {
          return false;
        }
      });
    });
    after(async () => {
      await b?.stop();
      await a?.stop();
      a?.cleanup();
    });

    it("the holder serves it while the other cannot read it", async () => {
      expect((await a.req("GET", "/activeledger/held")).json.v).to.equal(1);
      const r = await b.req("GET", "/activeledger/held");
      expect(r.status).to.equal(500);
    });

    it("the other cannot write, delete or bulk write to it either", async () => {
      expect((await b.req("POST", "/activeledger", { _id: "x", v: 1 })).status).to.equal(500);
      expect((await b.req("DELETE", "/activeledger/held")).status).to.equal(500);
      expect(
        (await b.req("POST", "/activeledger/_bulk_docs", { docs: [{ _id: "y" }] })).status
      ).to.equal(500);
      // and nothing of that reached the holder's data
      expect((await a.req("GET", "/activeledger/held")).json.v).to.equal(1);
      expect((await a.req("GET", "/activeledger/x")).status).to.equal(500);
    });

    it("the other process still shuts down cleanly", async () => {
      b.proc.kill("SIGTERM");
      expect(await b.exit).to.deep.equal({ code: 0, signal: null });
      // Its open failed, so there is nothing to close and that is not an error
      expect(b.output()).to.not.contain("Error closing database");
    });
  });

  describe("start up arguments", () => {
    it("defaults the engine to level when no provider is given", async () => {
      const s = await startStorage([]);
      try {
        expect((await s.req("GET", "/")).json.engine).to.equal("level");
        const w = await s.req("POST", "/activeledger", { _id: "d", v: 1 });
        expect(w.status).to.equal(200);
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("a database folder that cannot be created is a 500, and recovers once it can", async () => {
      const s = await startStorage(["level"]);
      try {
        const blocker = path.join(s.dir, "data", "activeledgerblocked");
        fs.writeFileSync(blocker, "a file where the folder should go");
        expect((await s.req("GET", "/activeledgerblocked")).status).to.equal(500);
        fs.rmSync(blocker);
        expect((await s.req("PUT", "/x", { name: "activeledgerblocked" })).status).to.equal(200);
        expect((await s.req("GET", "/activeledgerblocked")).status).to.equal(200);
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("reports the engine it was told to use", async () => {
      const s = await startStorage(["rocksdb"]);
      try {
        expect((await s.req("GET", "/")).json.engine).to.equal("rocksdb");
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("listens on loopback only by default", async function () {
      const ext = externalIPv4();
      if (!ext) this.skip();
      const s = await startStorage(["level"]);
      try {
        expect(await canConnect("127.0.0.1", s.port)).to.equal(true);
        expect(await canConnect(ext as string, s.port)).to.equal(false);
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("listens on the interface given as the fourth argument", async function () {
      const ext = externalIPv4();
      if (!ext) this.skip();
      const s = await startStorage(["level", "0.0.0.0"]);
      try {
        expect(await canConnect(ext as string, s.port)).to.equal(true);
        const r = await request(s.port, "GET", "/", undefined, {}, ext);
        expect(r.status).to.equal(200);
      } finally {
        await s.stop();
        s.cleanup();
      }
    });

    it("serves reads of the named cached database consistently across updates", async () => {
      const s = await startStorage(["level", "127.0.0.1", "activeledger"]);
      try {
        const a = await s.req("POST", "/activeledger", { _id: "c1", v: 1 });
        expect((await s.req("GET", "/activeledger/c1")).json.v).to.equal(1);
        const b = await s.req("POST", "/activeledger", { _id: "c1", v: 2 });
        const got = await s.req("GET", "/activeledger/c1");
        expect(got.json.v).to.equal(2);
        expect(got.json._rev).to.equal(b.json.rev);
        expect(b.json.rev).to.not.equal(a.json.rev);
        await s.req("DELETE", "/activeledger/c1");
        expect((await s.req("GET", "/activeledger/c1")).status).to.equal(500);
        await s.req("POST", "/activeledger/_bulk_docs", { docs: [{ _id: "c1", v: 3 }] });
        expect((await s.req("GET", "/activeledger/c1")).json.v).to.equal(3);
        expect((await s.req("GET", "/activeledger/_raw/c1")).json.v).to.equal(3);
        // A write against a revision the store no longer holds is refused, and the answer says why
        const refused = await s.req("POST", "/activeledger/_bulk_docs", { docs: [{ _id: "c1", _rev: "1-not-the-current-one", v: 4 }], options: { new_edits: false } });
        expect(refused.status).to.equal(500);
        expect(refused.json.ok).to.equal(false);
        expect(String(refused.json.error)).to.match(/Revision Mismatch: c1/);
        expect((await s.req("GET", "/activeledger/c1")).json.v).to.equal(3);
      } finally {
        await s.stop();
        s.cleanup();
      }
    });
  });

  describe("backup and restore", () => {
    let s: Storage;
    before(async () => {
      s = await startStorage(["level"]);
      await s.req("POST", "/activeledger", { _id: "bk1", v: "one" });
      await s.req("POST", "/activeledger", { _id: "bk2", v: "two" });
    });
    after(async () => {
      await s?.stop();
      s?.cleanup();
    });

    const exists = (f: string) => fs.existsSync(path.join(s.dir, "_backups", f));

    it("writes the database to the named file in the _backups folder", async () => {
      const r = await s.req("POST", "/activeledger/_backup", { filename: "one.alb" });
      expect(r.status).to.equal(200);
      expect(r.json).to.deep.equal({ status: "started" });
      await waitFor("backup", () => exists("one.alb") && !exists("one.alb.status"));
      expect(fs.statSync(path.join(s.dir, "_backups")).mode & 0o777).to.equal(0o700);
      const text = fs.readFileSync(path.join(s.dir, "_backups", "one.alb"), "utf8");
      const docs = text
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      expect(docs.map((d) => d._id).sort()).to.deep.equal(["bk1", "bk2"]);
      expect(docs.find((d) => d._id === "bk1").v).to.equal("one");
    });

    it("names the file by timestamp when none is given", async () => {
      const dir = path.join(s.dir, "_backups");
      const before = fs.readdirSync(dir).filter((f) => f.endsWith(".alb"));
      const r = await s.req("POST", "/activeledger/_backup", {});
      expect(r.json).to.deep.equal({ status: "started" });
      await waitFor("default backup", () => {
        const now = fs.readdirSync(dir);
        return (
          now.some((f) => /^\d+\.alb$/.test(f) && !before.includes(f)) &&
          !now.some((f) => f.endsWith(".status"))
        );
      });
    });

    it("restores a backup into a database", async () => {
      await s.req("POST", "/activeledger/_backup", { filename: "r.alb" });
      await waitFor("backup", () => exists("r.alb") && !exists("r.alb.status"));
      const r = await s.req("POST", "/activeledgerrestored/_restore", { filename: "r.alb" });
      expect(r.status).to.equal(200);
      expect(r.json).to.deep.equal({ status: "started" });
      await waitFor("restore", async () => {
        const g = await s.req("GET", "/activeledgerrestored/bk2");
        return g.status === 200 && !exists("r.alb.status");
      });
      expect((await s.req("GET", "/activeledgerrestored/bk1")).json.v).to.equal("one");
      expect((await s.req("GET", "/activeledgerrestored/bk2")).json.v).to.equal("two");
      const rev = (await s.req("GET", "/activeledger/bk1")).json._rev;
      expect((await s.req("GET", "/activeledgerrestored/bk1")).json._rev).to.equal(rev);
    });

    for (const [label, filename] of [
      ["a parent directory path", "../escape.alb"],
      ["an absolute path", "/tmp/escape.alb"],
      ["a subdirectory path", "sub/file.alb"],
      ["an empty name", ""],
      ["a number", 5],
      ["null", null],
      ["an object", { a: 1 }],
      ["a dot file name", ".identity"],
      ["a reserved config name", "config.json"],
      ["a reserved config name with a suffix", "config.json.bak"],
      ["a name starting with a dot", ".hidden.alb"],
      ["a name with a space", "a b.alb"],
      ["a name ending .status", "one.alb.status"],
    ] as Array<[string, unknown]>) {
      it(`refuses to back up to ${label}`, async () => {
        const r = await s.req("POST", "/activeledger/_backup", { filename });
        expect(r.status).to.equal(400);
        expect(r.json).to.deep.equal({ status: 400, error: "Invalid backup filename" });
        expect(fs.existsSync(path.join(s.dir, "..", "escape.alb"))).to.equal(false);
        expect(exists("sub")).to.equal(false);
        expect(fs.existsSync("/tmp/escape.alb")).to.equal(false);
        expect(fs.existsSync(path.join(s.dir, ".identity"))).to.equal(false);
        expect(fs.existsSync(path.join(s.dir, "config.json"))).to.equal(false);
      });

      it(`refuses to restore from ${label}`, async () => {
        const r = await s.req("POST", "/activeledgerrefused/_restore", { filename });
        expect(r.status).to.equal(400);
        expect(r.json).to.deep.equal({ status: 400, error: "Invalid restore filename" });
      });
    }

    it("refuses to restore when no filename is given", async () => {
      const r = await s.req("POST", "/activeledgerrefused/_restore", {});
      expect(r.status).to.equal(400);
      expect(r.json).to.deep.equal({ status: 400, error: "Invalid restore filename" });
    });

    it("answers a restore that could not write every document with a 500 and the count, and keeps its status file", async () => {
      fs.writeFileSync(path.join(s.dir, "_backups", "part.alb"), `not json\n${JSON.stringify({ _id: "good", v: 1 })}\n`);
      const r = await s.req("POST", "/activeledgerpart/_restore", { filename: "part.alb" });
      expect(r.status).to.equal(500);
      expect(r.json.error).to.match(/^Restore failed: 1 of 2 documents not written/);
      expect(exists("part.alb.status")).to.equal(true);
      expect((await s.req("GET", "/activeledgerpart/good")).json.v).to.equal(1);
    });

    it("answers a missing restore file with a 404 JSON error and stays alive", async () => {
      const r = await s.req("POST", "/activeledgerrefused/_restore", { filename: "absent.alb" });
      expect(r.status).to.equal(404);
      // and leaves no status file behind
      expect(exists("absent.alb.status")).to.equal(false);
      expect(r.json).to.have.property("error");
      expect(s.exited()).to.equal(false);
      const h = await s.req("GET", "/activeledger/bk1");
      expect(h.status).to.equal(200);
    });

    it("refuses to write over an existing file (409) and leaves it as it was", async () => {
      fs.writeFileSync(path.join(s.dir, "_backups", "kept.alb"), "keep me");
      const r = await s.req("POST", "/activeledger/_backup", { filename: "kept.alb" });
      expect(r.status).to.equal(409);
      expect(fs.readFileSync(path.join(s.dir, "_backups", "kept.alb"), "utf8")).to.equal("keep me");
      expect(exists("kept.alb.status")).to.equal(false);
    });

    it("does not read a file outside the _backups folder", async () => {
      // Same name as a backup, but in the node folder: only _backups is read
      fs.copyFileSync(path.join(s.dir, "_backups", "one.alb"), path.join(s.dir, "outside.alb"));
      const r = await s.req("POST", "/activeledgeroutside/_restore", { filename: "outside.alb" });
      expect(r.status).to.equal(404);
    });

    it("does not write over another job's status file, on backup or restore (409)", async () => {
      const dir = path.join(s.dir, "_backups");
      fs.writeFileSync(path.join(dir, "side.alb.status"), "mine");
      const b = await s.req("POST", "/activeledger/_backup", { filename: "side.alb" });
      expect(b.status).to.equal(409);
      expect(b.json).to.have.property("error");
      expect(fs.readFileSync(path.join(dir, "side.alb.status"), "utf8")).to.equal("mine");
      // the backup file it opened is removed again
      expect(exists("side.alb")).to.equal(false);

      fs.writeFileSync(path.join(dir, "side.alb"), "");
      const r = await s.req("POST", "/activeledgerside/_restore", { filename: "side.alb" });
      expect(r.status).to.equal(409);
      expect(fs.readFileSync(path.join(dir, "side.alb.status"), "utf8")).to.equal("mine");
      expect(s.exited()).to.equal(false);
      expect((await s.req("GET", "/activeledger/bk1")).status).to.equal(200);
    });

    it("answers a backup that cannot be written with a JSON error and stays alive", async function () {
      // A folder it may not write to makes the write fail (root can write anyway)
      if (process.getuid?.() === 0) this.skip();
      const dir = path.join(s.dir, "_backups");
      fs.chmodSync(dir, 0o500);
      try {
        const r = await s.req("POST", "/activeledger/_backup", { filename: "blocked.alb" });
        expect(r.status).to.equal(500);
        expect(r.json).to.have.property("error");
      } finally {
        fs.chmodSync(dir, 0o700);
      }
      expect(s.exited()).to.equal(false);
      expect((await s.req("GET", "/activeledger/bk1")).status).to.equal(200);
    });

    it("says why when the _backups folder cannot be made", async () => {
      const dir = path.join(s.dir, "_backups");
      fs.renameSync(dir, dir + "-aside");
      fs.writeFileSync(dir, "a file");
      try {
        const b = await s.req("POST", "/activeledger/_backup", { filename: "a.alb" });
        expect(b.status).to.equal(409);
        expect(b.json.error).to.match(/^Backup failed: EEXIST/);
        const r = await s.req("POST", "/activeledgerrefused/_restore", { filename: "a.alb" });
        expect(r.json.error).to.match(/^Restore failed: EEXIST/);
      } finally {
        fs.rmSync(dir);
        fs.renameSync(dir + "-aside", dir);
      }
    });

    it("a refused restore does not change the database", async () => {
      await s.req("POST", "/activeledgerrefused/_restore", { filename: "../x" });
      const all = await s.req("GET", "/activeledgerrefused/_all_docs");
      expect(all.json.total_rows).to.equal(0);
    });
  });

  describe("Explorer page", () => {
    let s: Storage;
    before(async () => {
      s = await startStorage(["level"]);
    });
    after(async () => {
      await s?.stop();
      s?.cleanup();
    });

    const page = fs.readFileSync(
      path.join(__dirname, "../packages/storage/lib/explorer/index.html"),
      "utf8"
    );

    it("has a script that parses, and the views it advertises", () => {
      const script = /<script>([\s\S]*)<\/script>/.exec(page)![1];
      // Throws on a syntax error anywhere in the page's script
      new vm.Script(script);
      for (const part of ['id="goto"', 'id="diff"', "Node status", "Export", "Delete selected", "History"]) {
        expect(page, part).to.contain(part);
      }
    });

    it("serves the page at /_explorer and /_explorer/", async () => {
      for (const p of ["/_explorer", "/_explorer/"]) {
        const r = await s.req("GET", p);
        expect(r.status, p).to.equal(200);
        expect(r.headers["content-type"], p).to.equal("text/html");
        expect(r.text, p).to.equal(page);
        expect(r.text, p).to.contain("Activeledger");
      }
    });

    it("answers every path under it with the same page and reads nothing from the path", async () => {
      for (const p of [
        "/_explorer/anything",
        "/_explorer/../../package.json",
        "/_explorer/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
      ]) {
        const r = await s.req("GET", p);
        if (r.status === 200) {
          expect(r.text, p).to.equal(page);
        }
        expect(r.text, p).to.not.match(/root:x:0/);
      }
    });

    it("sends /_utils, and anything under it, to the explorer", async () => {
      for (const p of ["/_utils", "/_utils/", "/_utils/dashboard.assets/js/x.js", "/_utils/../../package.json"]) {
        const r = await s.req("GET", p);
        expect(r.status, p).to.equal(302);
        expect(r.headers["location"], p).to.equal("/_explorer");
      }
    });
  });
});

describe("Storage process /events and longpoll feeds (selfhost)", function () {
  this.timeout(60000);
  let s: Storage;

  before(async () => {
    s = await startStorage(["level"]);
  });
  after(async () => {
    await s?.stop();
    s?.cleanup();
    killAll();
  });

  const sseIds = (body: string) => [...body.matchAll(/^id:(.*)$/gm)].map((m) => m[1]);

  describe("/events server sent events", () => {
    const db = "activeledgerevents";

    it("opens an event stream", async () => {
      const st = await openStream(s.port, `/${db}/events`);
      try {
        expect(st.status).to.equal(200);
        expect(st.headers["content-type"]).to.equal("text/event-stream");
        expect(st.headers["cache-control"]).to.equal("no-cache");
        await st.until((b) => b.startsWith(":\n\n"));
      } finally {
        st.close();
      }
    });

    it("sends new events live, without _id and _rev, and only event documents", async () => {
      const st = await openStream(s.port, `/${db}/events`);
      try {
        await st.until((b) => b.length > 0);
        await s.req("POST", `/${db}`, { _id: "other:1", not: "an event" });
        await s.req("POST", `/${db}`, { _id: "event:live1", name: "first", n: 1 });
        const body = await st.until((b) => b.includes("id:live1"));
        expect(sseIds(body)).to.deep.equal(["live1"]);
        const m = body.match(/id:live1\nevent: message\ndata:(.*)\n\n/);
        expect(m).to.not.equal(null);
        expect(JSON.parse((m as RegExpMatchArray)[1])).to.deep.equal({ name: "first", n: 1 });
        expect(body).to.not.contain("an event");
      } finally {
        st.close();
      }
    });

    it("sends transaction and failed rows live only when asked with ?also=", async () => {
      const plain = await openStream(s.port, `/${db}/events`);
      const asked = await openStream(s.port, `/${db}/events?also=umid,fail,notakind`);
      try {
        await plain.until((b) => b.length > 0);
        await asked.until((b) => b.length > 0);
        await s.req("POST", `/${db}`, { _id: "umid:1700000000000,abc", umid: "abc" });
        await s.req("POST", `/${db}`, { _id: "fail:1700000000001,def", umid: "def" });
        await s.req("POST", `/${db}`, { _id: "resent:ghi", until: 1 });
        await s.req("POST", `/${db}`, { _id: "notakind:1", x: 1 });
        await s.req("POST", `/${db}`, { _id: "event:also1", name: "e" });
        const body = await asked.until((b) => b.includes("id:also1"));
        expect(sseIds(body)).to.deep.equal(["umid:1700000000000,abc", "fail:1700000000001,def", "also1"]);
        const m = body.match(/id:umid:1700000000000,abc\nevent: message\ndata:(.*)\n\n/);
        expect(JSON.parse((m as RegExpMatchArray)[1])).to.deep.equal({ _id: "umid:1700000000000,abc", umid: "abc" });
        // Without it the stream is the events alone
        const old = await plain.until((b) => b.includes("id:also1"));
        expect(sseIds(old)).to.deep.equal(["also1"]);
      } finally {
        plain.close();
        asked.close();
      }
    });

    it("sends the events of a bulk write", async () => {
      const st = await openStream(s.port, `/${db}/events`);
      try {
        await st.until((b) => b.length > 0);
        await s.req("POST", `/${db}/_bulk_docs`, {
          docs: [
            { _id: "event:bulkA", v: 1 },
            { _id: "event:bulkB", v: 2 },
          ],
        });
        const body = await st.until((b) => sseIds(b).length >= 2);
        expect(sseIds(body).sort()).to.deep.equal(["bulkA", "bulkB"]);
      } finally {
        st.close();
      }
    });

    it("stops listening when the client disconnects and keeps serving", async () => {
      const st = await openStream(s.port, `/${db}/events`);
      await st.until((b) => b.length > 0);
      st.close();
      await sleep(200);
      const w = await s.req("POST", `/${db}`, { _id: "event:after-close", v: 1 });
      expect(w.status).to.equal(200);
      expect((await s.req("GET", "/")).status).to.equal(200);
    });

    it("resumes after Last-Event-ID, then carries on live", async () => {
      for (const n of ["r1", "r2", "r3"]) {
        await s.req("POST", `/${db}`, { _id: `event:${n}`, name: n });
      }
      const st = await openStream(s.port, `/${db}/events`, { "Last-Event-ID": "r1" });
      try {
        await st.until((b) => sseIds(b).includes("r3"));
        expect(sseIds(st.body())).to.deep.equal(["r2", "r3"]);
        await s.req("POST", `/${db}`, { _id: "event:r4", name: "r4" });
        await st.until((b) => sseIds(b).includes("r4"));
        expect(sseIds(st.body())).to.deep.equal(["r2", "r3", "r4"]);
      } finally {
        st.close();
      }
    });

    it("sends every event exactly once, in order, when one lands during a long replay", async () => {
      const ids: string[] = [];
      const docs: unknown[] = [];
      for (let i = 1; i <= 1200; i++) {
        const id = `big${String(i).padStart(5, "0")}`;
        ids.push(id);
        docs.push({ _id: `event:${id}`, n: i });
      }
      const w = await s.req("POST", `/${db}/_bulk_docs`, { docs });
      expect(w.json.ok).to.equal(true);
      expect(Object.keys(w.json.revs)).to.have.length(docs.length);
      const st = await openStream(s.port, `/${db}/events`, { "Last-Event-ID": "big00000" });
      try {
        // while the replay is being read and sent
        await s.req("POST", `/${db}`, { _id: "event:big99999", n: -1 });
        await st.until((b) => sseIds(b).includes("big99999"), 20000);
        await sleep(300);
        const got = sseIds(st.body()).filter((i) => i.startsWith("big"));
        expect(got).to.deep.equal([...ids, "big99999"]);
      } finally {
        st.close();
      }
    });

    it("never sends an event twice when events land while a resume is starting", async () => {
      for (let i = 0; i < 12; i++) {
        const tag = `race${String(i).padStart(2, "0")}`;
        const live = `event:${tag}-live`;
        const [st] = await Promise.all([
          openStream(s.port, `/${db}/events`, { "Last-Event-ID": `${tag}-` }),
          s.req("POST", `/${db}`, { _id: live, i }),
          s.req("POST", `/${db}`, { _id: `${live}2`, i }),
        ]);
        try {
          await st.until((b) => sseIds(b).includes(`${tag}-live2`));
          await sleep(60);
          const got = sseIds(st.body()).filter((x) => x.startsWith(tag));
          expect(got.sort()).to.deep.equal([`${tag}-live`, `${tag}-live2`]);
        } finally {
          st.close();
        }
      }
    });

    it("an unknown database name has no event stream", async () => {
      const r = await s.req("GET", "/notadb/events");
      expect(r.status).to.equal(500);
    });
  });

});
