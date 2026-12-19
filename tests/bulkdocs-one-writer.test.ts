import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LevelMe } from "../packages/storage/src/levelme";

// Two commits that both write a contract's data document from one revision
// reached the store together; both passed the revision check (it reads, then
// writes later) and the second replaced the first. One of them must be refused.
describe("Bulk writes from one revision of a document (Activestorage)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bulk-one-writer-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // As streamUpdater sends it: no options, so revisions are checked
  const opts = {} as any;

  it("accepts one of two overlapping writes and refuses the other", async () => {
    const db = new LevelMe(dir + path.sep, "w1", "level", true);
    await db.bulkDocsRevs([{ _id: "c:data", data: { n: 0 } }] as any, opts);
    for (let k = 0; k < 10; k++) {
      const rev = (await db.get("c:data"))._rev;
      const write = (by: string) =>
        db
          .bulkDocsRevs([{ _id: `w${k}${by}`, v: 1 }, { _id: "c:data", data: { n: k, by }, _rev: rev }] as any, opts)
          .then((r) => r.ok, () => false);
      const [a, b] = await Promise.all([write("a"), write("b")]);
      expect([a, b].filter(Boolean)).to.have.length(1);
      // Nothing of the refused write is stored
      const lost = a ? "b" : "a";
      expect(await db.get(`w${k}${lost}`).then(() => true, () => false)).to.equal(false);
    }
  });

  it("still writes documents that do not overlap side by side", async () => {
    const db = new LevelMe(dir + path.sep, "w2", "level", true);
    await db.bulkDocsRevs([{ _id: "open", v: 0 }] as any, opts);
    const results = await Promise.all(
      [0, 1, 2, 3].map((i) => db.bulkDocsRevs([{ _id: `d${i}`, v: i }] as any, opts))
    );
    expect(results.every((r) => r.ok)).to.equal(true);
  });
});
