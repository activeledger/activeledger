import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";
import { LevelMe } from "../packages/storage/src/levelme";

/**
 * A backup that fails part way closes the file it was writing.
 */
describe("LevelMe.backup closes its file when the database read fails", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levelme-backup-")) + path.sep;
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("closes the file handle and rejects", async () => {
    const db: any = new LevelMe(dir, "backupfail", "level");
    // A value stream that fails once the backup is under way
    db.driver = {
      open: async () => {},
      createValueStream: () => {
        const stream = new EventEmitter();
        setImmediate(() => stream.emit("error", new Error("read failed")));
        return stream;
      },
    };
    const realOpen = fs.promises.open;
    let handle: any;
    (fs.promises as any).open = async (...args: any[]) => (handle = await (realOpen as any)(...args));
    let err: any;
    try {
      await db.backup(path.join(dir, "fail.alb"));
    } catch (e) {
      err = e;
    } finally {
      (fs.promises as any).open = realOpen;
    }
    expect(err?.message).to.equal("read failed");
    // A closed FileHandle reports fd -1
    await new Promise((r) => setTimeout(r, 50));
    expect(handle.fd).to.equal(-1);
  });
});
