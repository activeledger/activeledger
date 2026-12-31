import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveClone } from "@activeledger/activeutilities";
import { LevelMe } from "../packages/storage/src/levelme";
import { Endpoints } from "../packages/network/src/network/endpoints";

/**
 * A restore from a backup file puts every document back at the revision it
 * had: a node that holds another revision than the others fails its votes.
 */
describe("LevelMe restore() keeps the revisions in the backup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levelme-revs-")) + path.sep;
  const opened: LevelMe[] = [];
  let n = 0;
  const open = (name = `r${++n}`, cache = false): any => {
    const db = new LevelMe(dir, name, "level", cache);
    opened.push(db);
    return db;
  };
  after(async () => {
    for (const db of opened) await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const edit = { new_edits: true };
  const file = () => path.join(dir, `f${++n}.alb`);
  /** Every stored document, as it is stored, in key order */
  const all = async (db: any): Promise<any[]> =>
    ((await db.allDocs({ include_docs: true })) as any).rows;
  const write = (lines: unknown[]) => {
    const name = file();
    fs.writeFileSync(name, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    return name;
  };
  const refused = async (work: Promise<unknown>): Promise<any> => {
    const realError = ActiveLogger.error;
    const logged: string[] = [];
    (ActiveLogger as any).error = (text: string) => logged.push(text);
    try {
      await work;
    } catch (error) {
      return { message: (error as Error).message, logged };
    } finally {
      (ActiveLogger as any).error = realError;
    }
    throw new Error("was not refused");
  };

  /** A store as a node leaves it: a stream at position 3, its meta, a transaction, volatile data */
  const ledger = async (name?: string) => {
    const db = open(name);
    let state: any = { _id: "aa", v: 0, text: "é\n\u2028" };
    let meta: any = { _id: "aa:stream", public: "key" };
    for (let v = 1; v <= 3; v++) {
      state = { ...state, v };
      meta = { ...meta, txs: v };
      await db.bulkDocs([state, meta], edit);
    }
    await db.bulkDocs([{ _id: "tx:umid", umid: "tx", big: "z".repeat(20000) }], edit);
    await db.bulkDocs([{ _id: "aa:volatile", _rev: null, seen: 1 }], edit);
    // Written at the network's revision, which is not the md5 of the content here
    await db.bulkDocs([{ _id: "bb", _rev: "7-abc", v: 1 }], { new_edits: false });
    return db;
  };

  for (const [what, name] of [
    ["the ledger", undefined],
    ["the events database", "activeledgerevents"],
    ["the errors database", "activeledgererrors"],
  ] as Array<[string, string | undefined]>) {
    it(`into an empty database (${what})`, async () => {
      const db = await ledger(name);
      const saved = file();
      await db.backup(saved);
      const target = open(name && `${name}restored`);
      await target.restore(saved);

      const before = await all(db);
      expect(before.find((d) => d._id === "aa")._rev).to.match(/^3-/);
      expect(before).to.have.length(5);
      expect(JSON.stringify(await all(target))).to.equal(JSON.stringify(before));
    });
  }

  it("so the next write of a restored document gets the revision the other nodes give it", async () => {
    const db = await ledger();
    const saved = file();
    await db.backup(saved);
    const target = open();
    await target.restore(saved);
    const revs: string[] = [];
    for (const store of [db, target]) {
      const doc = await store.get("aa");
      revs.push((await store.bulkDocsRevs([{ ...doc, v: 9 }], { new_edits: false })).revs.aa);
    }
    expect(revs[0]).to.match(/^4-/);
    expect(revs[1]).to.equal(revs[0]);
  });

  for (const cache of [false, true]) {
    it(`over documents at a later, an earlier and another revision (cache ${cache})`, async () => {
      const db = await ledger();
      const saved = file();
      await db.backup(saved);
      const target = open(undefined, cache);
      await target.bulkDocs(
        [
          { _id: "aa", _rev: "5-later", v: 5 },
          { _id: "aa:stream", _rev: "1-earlier", txs: 1 },
          { _id: "bb", _rev: "7-other", v: 2 },
          // The revision of the backup with other content
          { _id: "tx:umid", _rev: (await db.get("tx:umid"))._rev, umid: "changed" },
          { _id: "kept", _rev: "2-kept", v: 1 },
        ],
        { new_edits: false }
      );
      for (const id of ["aa", "bb"]) await target.get(id);
      await target.restore(saved);

      const now = await all(target);
      expect(now.find((d) => d._id === "kept")._rev).to.equal("2-kept");
      expect(now.filter((d) => d._id !== "kept")).to.deep.equal(await all(db));
      expect((await target.get("aa"))._rev).to.equal((await db.get("aa"))._rev);
    });
  }

  it("and announces no change for a document that is already as in the backup", async () => {
    const db = await ledger();
    const saved = file();
    await db.backup(saved);
    const rev = (await db.get("bb"))._rev;
    await db.bulkDocs([{ _id: "bb", _rev: rev, v: 2 }], edit);
    const changed: string[] = [];
    db.changes().on("change", (c: any) => changed.push(`${c.id} ${c.changes[0].rev}`));
    await db.restore(saved);
    expect(changed).to.deep.equal(["bb 7-abc"]);
  });

  it("gives a document that has no revision in the file a first one", async () => {
    const target = open();
    await target.restore(write([{ _id: "n", v: 1 }]));
    expect((await target.get("n"))._rev).to.match(/^1-[0-9a-f]{32}$/);
  });

  it("refuses a line that is not a document with an id", async () => {
    const target = open();
    const { message, logged } = await refused(target.restore(write([{ v: 1 }, { _id: "n", v: 1 }])));
    expect(message).to.match(/^1 of 2 documents not written/);
    expect(logged).to.deep.equal(["Restoring line 1 FAILED: no document id"]);
    expect((await all(target)).map((d) => d._id)).to.deep.equal(["n"]);
  });

  it("a document with fields named as in the old revision-tree format is a document", async () => {
    const db = open();
    const named = { winningRev: "1-x", rev_map: { "1-x": 1 }, rev_tree: [1], seq: 1 };
    await db.bulkDocs([{ _id: "c", ...named }, { _id: "d", ...named, rev_map: {} }], edit);
    await db.bulkDocs([{ ...(await db.get("c", true)), v: 2 }], edit);
    const before = await all(db);
    expect(await db.get("c")).to.deep.equal(before[0]);
    expect(before[0]).to.deep.include({ ...named, v: 2 });
    const saved = file();
    await db.backup(saved);
    const target = open();
    await target.restore(saved);
    expect(await all(target)).to.deep.equal(before);
    expect(await target.get("d")).to.deep.equal(before[1]);
  });

  it("says what is wrong with a line that is not an object", async () => {
    const target = open();
    const { message, logged } = await refused(target.restore(write([null, [1], true, { _id: "n", v: 1 }])));
    expect(message).to.match(/^3 of 4 documents not written/);
    expect(logged).to.deep.equal([1, 2, 3].map((line) => `Restoring line ${line} FAILED: not a document`));
  });

  // PouchDB wrote the document id as `id`, later versions of this store as `_id`
  for (const key of ["id", "_id"]) {
    describe(`from a database of the old revision-tree format (roots with ${key})`, () => {
      const { SEQ_PREFIX, DOC_PREFIX, META_PREFIX } = LevelMe as any;
      const root = (id: string, revs: string[], seqs: number[]): any => ({
        [key]: id,
        rev_tree: [{ pos: 1, ids: [revs[0], { status: "available" }, []] }],
        rev_map: Object.fromEntries(revs.map((rev, i) => [rev, seqs[i]])),
        winningRev: revs[revs.length - 1],
        deleted: false,
        seq: seqs[seqs.length - 1],
      });
      // In key order: the sequence rows, the documents, then the counters.
      // The last row of "fork" is not the revision that won.
      const sequence: any[] = [
        { _id: "old", _rev: "1-a", v: 1 },
        { _id: "old", _rev: "2-b", v: 2 },
        { _id: "moved", _rev: "1-c", v: 1 },
        { _id: "fork", _rev: "1-z", v: "won" },
        { _id: "fork", _rev: "1-y", v: "lost" },
      ];
      const documents: any[] = [
        { ...root("fork", ["1-y", "1-z"], [5, 4]) },
        { _id: "moved", _rev: "2-d", v: 2 },
        root("old", ["1-a", "2-b"], [1, 2]),
      ];
      const counters = [5, 3, "D3A1B2C4-uuid"];
      const current = [sequence[3], documents[1], sequence[1]];

      /** The store as the old version left it: JSON text values */
      const old = async (extra: any[] = []) => {
        const db = open();
        await db.open();
        const put = (at: string, value: unknown) => db.driver.put(at, Buffer.from(JSON.stringify(value)));
        for (const [i, doc] of sequence.entries()) await put(SEQ_PREFIX + String(i + 1).padStart(16, "0"), doc);
        for (const doc of [...documents, ...extra]) await put(DOC_PREFIX + (doc._id ?? doc.id), doc);
        for (const [i, value] of counters.entries()) await put(META_PREFIX + i, value);
        return db;
      };
      const linesOf = (name: string) =>
        fs.readFileSync(name, "utf8").trim().split("\n").map((l) => JSON.parse(l));

      it("a new backup holds each document once, at its current revision", async () => {
        const saved = file();
        await (await old()).backup(saved);
        expect(linesOf(saved)).to.deep.equal(current);
        const target = open();
        await target.restore(saved);
        expect(await all(target)).to.deep.equal(current);
      });

      it("a backup fails, and says which, when the data of a document cannot be found", async () => {
        const broken = [
          root("x1", ["1-a"], [99]),
          // Another document's data
          root("x2", ["1-a"], [1]),
          { ...root("x3", ["1-a"], [1]), rev_map: { "9-z": 1 } },
        ];
        const db = await old(broken);
        const saved = file();
        const { message, logged } = await refused(db.backup(saved));
        expect(message).to.match(/^the data of 3 documents was not found.* a restore will report the same documents$/);
        expect(logged).to.deep.equal(["x1", "x2", "x3"].map((id) => `Backup of ${id} FAILED: its data was not found`));
        expect(fs.existsSync(`${saved}.status`)).to.equal(true);
        // The rest is in the file, and a restore of it names the same three
        expect(linesOf(saved)).to.deep.equal([...current, ...broken]);
        fs.unlinkSync(`${saved}.status`);
        const target = open();
        expect((await refused(target.restore(saved))).message).to.match(/^3 of 6 documents not written/);
        expect(await all(target)).to.deep.equal(current);
      });

      it("an older backup file, which lists the sequence rows and counters too", async () => {
        const target = open();
        const changed: string[] = [];
        target.changes().on("change", (c: any) => changed.push(`${c.id} ${c.changes[0].rev}`));
        await target.restore(write([...sequence, ...documents, ...counters]));
        expect(await all(target)).to.deep.equal(current);
        expect(await target.get("old")).to.deep.equal(sequence[1]);
        // Not the earlier revisions of a document whose current one is known
        expect(changed).to.deep.equal(["old 2-b", "moved 1-c", "fork 1-z", "moved 2-d"]);
      });

      it("says so when an older file does not hold the document's data", async () => {
        const target = open();
        const lines = [sequence[0], sequence[3], ...documents, ...counters];
        const { message, logged } = await refused(target.restore(write(lines)));
        expect(message).to.match(/^1 of 3 documents not written/);
        expect(logged).to.deep.equal(["Restoring old FAILED: its data at 2-b is not in the file"]);
      });

      it("over the old database itself, from a new and from an older file", async () => {
        for (const older of [false, true]) {
          const db = await old();
          const saved = older ? write([...sequence, ...documents, ...counters]) : file();
          if (!older) await db.backup(saved);
          await db.restore(saved);
          for (const doc of current) expect(await db.get(doc._id, true)).to.deep.equal(doc);
        }
      });

      it("its documents are listed with their id, revision and data", async () => {
        // The data of the first is gone, and of the second is another document's
        const db = await old([root("a1", ["1-a"], [99]), root("a2", ["1-a"], [1])]);
        expect(await all(db)).to.deep.equal([{ _id: "a1" }, { _id: "a2" }, ...current]);
        const { rows } = (await db.allDocs({})) as any;
        expect(rows).to.deep.equal(
          [["a1"], ["a2"], ["fork", "1-z"], ["moved", "2-d"], ["old", "2-b"]].map(([id, rev]) => ({
            _id: id,
            id,
            key: id,
            value: { rev },
          }))
        );
        // The list another node restores from, a page at a time from the last id
        const pages: any[] = [];
        const paged: any = { allDocs: (options: any) => db.allDocs({ ...options, limit: 2 }) };
        for (let start: string | undefined; ; start = pages[pages.length - 1].id) {
          const { content } = await Endpoints.all(paged, start);
          if (!content.length) break;
          pages.push(...content);
        }
        expect(pages).to.deep.equal(rows.map((r: any) => ({ id: r.id, rev: r.value.rev })));
      });

      it("a document of it is read with others and updated from its revision", async () => {
        const db = await old();
        expect(await db.getMany(["old", "moved", "gone"])).to.deep.equal([sequence[1], documents[1]]);
        const next = { _id: "old", _rev: "2-b", v: 3 };
        for (const docs of [[{ ...next, _rev: "1-a" }], [{ ...next, _rev: "1-a" }, { _id: "n1" }]]) {
          const error = await db.bulkDocs(docs, { new_edits: false }).catch((e: Error) => e);
          expect(error.message).to.equal("Revision Mismatch: old @ 1-a !== 2-b");
        }
        // Alone and in a batch, which read the stored documents differently
        const { revs } = await db.bulkDocsRevs([{ ...next }], { new_edits: false });
        expect(revs.old).to.match(/^3-[0-9a-f]{32}$/);
        expect(await db.get("old", true)).to.deep.equal({ ...next, _rev: revs.old });
        const batch = await db.bulkDocsRevs([{ _id: "fork", _rev: "1-z", v: 2 }, { _id: "n2" }], { new_edits: false });
        expect(batch.revs.fork).to.match(/^2-/);
        expect((await db.getMany(["fork"]))[0].v).to.equal(2);
        expect((await (await old()).post({ _id: "old", v: 4 })).rev).to.match(/^3-/);
      });
    });
  }
});
