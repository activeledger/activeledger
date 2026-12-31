import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveClone } from "@activeledger/activeutilities";
import { LevelMe } from "../packages/storage/src/levelme";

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

  describe("from a database of the old revision-tree format", () => {
    const root = (id: string, revs: string[], seqs: number[]) => ({
      _id: id,
      rev_tree: [{ pos: 1, ids: [revs[0], { status: "available" }, []] }],
      rev_map: Object.fromEntries(revs.map((rev, i) => [rev, seqs[i]])),
      winningRev: revs[revs.length - 1],
      deleted: false,
      seq: seqs[seqs.length - 1],
    });
    // In key order: the sequence rows, the documents, then the counters
    const sequence: any[] = [
      { _id: "old", _rev: "1-a", v: 1 },
      { _id: "old", _rev: "2-b", v: 2 },
      { _id: "moved", _rev: "1-c", v: 1 },
    ];
    const documents: any[] = [
      { _id: "moved", _rev: "2-d", v: 2 },
      root("old", ["1-a", "2-b"], [1, 2]),
    ];
    const current = [documents[0], sequence[1]];

    it("an older backup file, which lists the sequence rows and counters too", async () => {
      const target = open();
      await target.restore(write([...sequence, ...documents, 2, 3]));
      expect(await all(target)).to.deep.equal(current);
      expect(await target.get("old")).to.deep.equal(sequence[1]);
    });

    it("says so when an older file does not hold the document's data", async () => {
      const target = open();
      const { message, logged } = await refused(target.restore(write([sequence[0], ...documents])));
      expect(message).to.match(/^1 of 3 documents not written/);
      expect(logged).to.deep.equal(["Restoring old FAILED: its data at 2-b is not in the file"]);
    });

    it("a new backup holds each document once, at its current revision", async () => {
      const db = open();
      await db.open();
      const { SEQ_PREFIX, DOC_PREFIX, META_PREFIX } = LevelMe as any;
      const put = async (key: string, value: unknown) => db.driver.put(key, await ActiveClone.serialize(value));
      for (const [i, doc] of sequence.entries()) await put(SEQ_PREFIX + String(i + 1).padStart(16, "0"), doc);
      for (const doc of documents) await put(DOC_PREFIX + doc._id, doc);
      await put(META_PREFIX + "_local_doc_count", 2);
      const saved = file();
      await db.backup(saved);
      const lines = fs.readFileSync(saved, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines).to.deep.equal(current);

      // One whose data is gone, is another's or cannot be looked up is written as it is
      const broken = [root("x1", ["1-a"], [99]), root("x2", ["1-a"], [1]), { ...root("x3", ["1-a"], [1]), rev_map: { "9-z": 1 } }];
      for (const doc of broken) await put(DOC_PREFIX + doc._id, doc);
      const second = file();
      await db.backup(second);
      const again = fs.readFileSync(second, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(again).to.deep.equal([...current, ...broken]);

      // Restoring over the old format replaces it
      await db.restore(saved);
      expect(await db.get("old", true)).to.deep.equal(sequence[1]);
    });
  });
});
