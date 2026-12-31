import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LevelDBDriver } from "../packages/storage/src/drivers/leveldb";
import { LevelMe } from "../packages/storage/src/levelme";
import { Storage, killAll, startStorage } from "./cov-storage-harness";

/**
 * A database opens on first use. Everything that asks for it while it is
 * opening waits for that same open. Real databases in a temporary folder.
 */
describe("A database that is still opening (Activestorage)", () => {
  let tmp: string;
  const opened: Array<{ close(): Promise<void> }> = [];
  const keep = <T extends { close(): Promise<void> }>(db: T): T => {
    opened.push(db);
    return db;
  };
  const store = (name = "activeledgerwait") => keep(new LevelMe(tmp + path.sep, name, "level"));
  const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: any) => e.code || e.message);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-open-wait-"));
  });
  afterEach(async () => {
    for (const db of opened.splice(0)) await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("LevelMe", () => {
    it("stores every document of concurrent first writes", async () => {
      const db = store();
      const ids = ["a", "b", "c", "d", "e"];
      expect(await Promise.all(ids.map((_id) => outcome(db.post({ _id }))))).to.deep.equal(ids.map(() => "ok"));
      expect(((await db.allDocs({})) as any).rows.map((r: any) => r.id)).to.deep.equal(ids);
    });

    it("stores concurrent first bulk writes", async () => {
      const db = store();
      const write = (_id: string) => outcome(db.bulkDocs([{ _id }, { _id: _id + "2" }], { new_edits: false }));
      expect(await Promise.all([write("a"), write("b"), write("c")])).to.deep.equal(["ok", "ok", "ok"]);
      expect(((await db.allDocs({})) as any).rows).to.have.length(6);
    });

    // Each as the call that arrives while a first write is opening the
    // database, and as the first call of all
    const calls: Array<[string, (db: LevelMe) => Promise<unknown>]> = [
      ["get", (db) => db.get("held")],
      ["getMany", (db) => db.getMany(["held"])],
      ["getSeq", (db) => db.getSeq("0000000000000001").catch((e) => { if (!e.notFound) throw e; })],
      ["allDocs", (db) => db.allDocs({})],
      ["del", (db) => db.del("other")],
      ["writeRaw", (db) => db.writeRaw("raw", { _id: "raw" })],
      ["prune", (db) => db.prune({ kind: "umid", before: 1 } as any)],
      ["compact", (db) => db.compact()],
      ["backup", (db) => db.backup(path.join(tmp, "b.alb"))],
    ];
    for (const [name, call] of calls) {
      it(`${name} waits for the open`, async () => {
        const seed = new LevelMe(tmp + path.sep, "activeledgerwait", "level");
        await seed.post({ _id: "held" });
        await seed.close();

        const busy = store();
        expect(await Promise.all([outcome(busy.post({ _id: "w" })), outcome(call(busy))])).to.deep.equal(["ok", "ok"]);
        await busy.close();
        fs.rmSync(path.join(tmp, "b.alb"), { force: true });
        expect(await outcome(call(store()))).to.equal("ok");
      });
    }

    it("close waits for the open and leaves the database closed", async () => {
      const db = store();
      const write = outcome(db.post({ _id: "a" }));
      await db.close();
      await write;
      // The folder is free: another instance can open it
      const other = store();
      expect(await outcome(other.post({ _id: "b" }))).to.equal("ok");
    });

    it("close of a database nothing opened does nothing", async () => {
      await store().close();
    });
  });

  describe("LevelDBDriver", () => {
    const driver = () => keep(new LevelDBDriver(path.join(tmp, "db"), "level"));

    it("every caller of open finds it open", async () => {
      const d = driver();
      const seen = await Promise.all([1, 2, 3].map(() => d.open().then(() => d.isOpen())));
      expect(seen).to.deep.equal([true, true, true]);
    });

    it("gives every waiting caller the failure, and the next caller a new try", async () => {
      const d = driver();
      fs.rmSync(path.join(tmp, "db"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "db"), "not a folder");
      expect(await Promise.all([outcome(d.open()), outcome(d.open()), outcome(d.batch())])).to.deep.equal(
        Array(3).fill("LEVEL_DATABASE_NOT_OPEN")
      );
      await d.close();
      fs.rmSync(path.join(tmp, "db"));
      fs.mkdirSync(path.join(tmp, "db"));
      expect(await outcome(d.batch())).to.equal("ok");
    });
  });

  describe("storage process", () => {
    let s: Storage;
    before(async function () {
      this.timeout(30000);
      s = await startStorage();
    });
    after(async () => {
      await s.stop();
      s.cleanup();
      killAll();
    });

    it("stores 5 documents posted together to a database not opened yet", async () => {
      const replies = await Promise.all(
        [1, 2, 3, 4, 5].map((n) => s.req("POST", "/activeledgerfresh", { _id: `d${n}` }))
      );
      expect(replies.map((r) => r.json?.ok)).to.deep.equal(Array(5).fill(true));
      expect((await s.req("GET", "/activeledgerfresh/_all_docs")).json.rows).to.have.length(5);
    });

    for (const route of ["_backup", "_compact"]) {
      it(`${route} of a database that does not exist is a 404 and creates nothing`, async () => {
        const r = await s.req("POST", `/activeledgernone/${route}`, { filename: "none.alb" });
        expect(r.status).to.equal(404);
        expect(r.json).to.include({ error: "not_found", reason: "Database does not exist." });
        expect(fs.existsSync(path.join(s.dir, "data", "activeledgernone"))).to.equal(false);
        expect(fs.existsSync(path.join(s.dir, "_backups"))).to.equal(false);
      });
    }

    it("deletes a database that is still opening, and can create it again", async () => {
      const write = s.req("POST", "/activeledgergone", { _id: "a" });
      const gone = s.req("DELETE", "/activeledgergone");
      await write;
      expect((await gone).json).to.deep.equal({ ok: true });
      const again = await s.req("POST", "/activeledgergone", { _id: "b" });
      expect(again.json?.ok, again.text).to.equal(true);
    });
  });
});
