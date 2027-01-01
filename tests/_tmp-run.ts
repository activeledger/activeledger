import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Keeps what the tests leave in the temp folder in one place, and removes it.
 *
 * Many tests make a folder with fs.mkdtemp under os.tmpdir() and never remove
 * it, so every run of the suite left several thousand folders in /tmp (and the
 * folders of the programs the tests start, which inherit TMPDIR). These root
 * hooks point TMPDIR at one folder for the run and delete it afterwards.
 *
 * os.tmpdir() reads TMPDIR each time it is called, so this covers everything
 * that asks after the first test starts. A test that names /tmp itself, or
 * asks at import time, is not covered and behaves as before.
 *
 * .mocharc.json loads this file for a run of one test file too. A run that was
 * killed removes nothing, so its folder has its process id, and the next run
 * removes the folders whose process is gone. Only when they are hours old as
 * well: the process of a run in a container is not one this machine can see.
 */
const PREFIX = "activeledger-test-run-";
const LEFT_MS = 6 * 3600 * 1000;
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: any) {
    return e.code === "ESRCH";
  }
};
const removeLeftRuns = (): void => {
  for (const name of fs.readdirSync(os.tmpdir())) {
    const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]);
    if (!pid || !gone(pid)) continue;
    try {
      // The folder's own time is that of the last entry made in it
      if (Date.now() - fs.statSync(path.join(os.tmpdir(), name)).mtimeMs < LEFT_MS) continue;
      fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
    } catch {
      // Another user's, or still open somewhere
    }
  }
};

let runDir: string | undefined;
let savedTmp: string | undefined;

before(function () {
  // Removing thousands of folders may take longer than a test may
  this.timeout(0);
  savedTmp = process.env.TMPDIR;
  removeLeftRuns();
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`));
  process.env.TMPDIR = runDir;
});

after(function () {
  this.timeout(0);
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  if (runDir) {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      // Something still has it open; the next run makes its own
    }
  }
});
