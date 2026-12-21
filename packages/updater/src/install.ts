/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import * as fs from "fs";
import * as path from "path";
import { createHash, randomBytes } from "crypto";
import { readJson, writeJsonAtomic } from "./store";
import { runCommand, tail } from "./run";

/**
 * Side-by-side releases. Each version is installed into a new folder,
 * `<installRoot>/releases/<component>/<version>-<hash>`, and
 * `<installRoot>/current/<component>` is a symbolic link to the running
 * one. Switching, and going back, is replacing that link with a rename.
 * Data folders are never under installRoot (the config check refuses it).
 */
export interface Installed {
  version: string;
  /** The release folder */
  dir: string;
  integrity: string | null;
  maxBuild?: number;
  installedAt: string;
}

export interface InstalledRecord extends Installed {
  previous?: Installed;
}

export interface BackupRecord {
  time: string;
  component: string;
  /** The release that was running before the change */
  version: string | null;
  dir: string | null;
  /** sha256 of the release's recorded integrity and folder, so a later restore can tell it is the same */
  sha256: string;
  action: string;
  approvalId: string;
}

export const releaseDir = (installRoot: string, component: string, version: string, integrity: string): string =>
  path.join(installRoot, "releases", component, `${version}-${createHash("sha256").update(integrity).digest("hex").slice(0, 12)}`);

export const pointerPath = (installRoot: string, component: string): string => path.join(installRoot, "current", component);

/** The release folder the pointer names, or undefined */
export const readPointer = (installRoot: string, component: string): string | undefined => {
  try {
    const target = fs.readlinkSync(pointerPath(installRoot, component));
    return path.resolve(path.dirname(pointerPath(installRoot, component)), target);
  } catch {
    return undefined;
  }
};

/** Points `current/<component>` at a release folder, atomically (a new link renamed over the old) */
export const switchPointer = (installRoot: string, component: string, dir: string): void => {
  const releases = path.resolve(installRoot, "releases", component);
  const rel = path.relative(releases, path.resolve(dir));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) throw new Error(`${dir} is not a release folder of ${component}`);
  if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  const pointer = pointerPath(installRoot, component);
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  const tmp = path.join(path.dirname(pointer), `.${component}.${randomBytes(6).toString("hex")}`);
  fs.symlinkSync(path.relative(path.dirname(pointer), dir), tmp);
  fs.renameSync(tmp, pointer);
  const fd = fs.openSync(path.dirname(pointer), "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

/** Marker written last into a finished release folder */
const MARKER = ".activeupdate.json";

export const releaseComplete = (dir: string): { version: string; integrity: string } | undefined => {
  try {
    return readJson<any>(path.join(dir, MARKER), undefined);
  } catch {
    return undefined;
  }
};

/**
 * Installs a verified tarball into a new release folder with
 * `npm install --ignore-scripts --offline`: no install script runs and
 * nothing is fetched. The folder is built under a temporary name and
 * renamed when complete; an existing complete folder for the same version
 * and integrity is reused.
 */
export const installRelease = async (opts: {
  npm: string[];
  installRoot: string;
  component: string;
  packageName: string;
  version: string;
  integrity: string;
  tarball: string;
  timeoutMs: number;
}): Promise<{ dir: string; already: boolean; output: string[] }> => {
  const dir = releaseDir(opts.installRoot, opts.component, opts.version, opts.integrity);
  const done = releaseComplete(dir);
  if (done && done.version === opts.version && done.integrity === opts.integrity) return { dir, already: true, output: [] };
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o755 });
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const tmp = `${dir}.partial-${randomBytes(6).toString("hex")}`;
  fs.mkdirSync(tmp, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, npm_config_ignore_scripts: "true", npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
  const argv = [...opts.npm, "install", "--ignore-scripts", "--offline", "--no-audit", "--no-fund", "--no-save", "--prefix", tmp, opts.tarball];
  const r = await runCommand(argv, { timeoutMs: opts.timeoutMs, env, cwd: tmp, maxOutputBytes: 4 * 1024 * 1024 });
  const output = tail(`${r.stdout}\n${r.stderr}`);
  if (r.code !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw Object.assign(new Error(`npm install ended with ${r.timedOut ? "a timeout" : `code ${r.code}`}`), { output });
  }
  const pkg = path.join(tmp, "node_modules", ...opts.packageName.split("/"), "package.json");
  const installed = readJson<any>(pkg, {});
  if (installed.name !== opts.packageName || installed.version !== opts.version) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw Object.assign(new Error(`the installed package is ${installed.name}@${installed.version}, not ${opts.packageName}@${opts.version}`), { output });
  }
  writeJsonAtomic(path.join(tmp, MARKER), { version: opts.version, integrity: opts.integrity, installedAt: new Date().toISOString() });
  fs.renameSync(tmp, dir);
  return { dir, already: false, output };
};

/** The installed releases and the last backups, in the updater's state folder */
export class Releases {
  constructor(
    private stateDir: string,
    private installRoot: string,
    private keep: number
  ) {}

  private get file() {
    return path.join(this.stateDir, "installed.json");
  }

  public all(): Record<string, InstalledRecord> {
    return readJson<Record<string, InstalledRecord>>(this.file, {});
  }

  /** The running release: the record, or what the pointer names when there is none */
  public current(component: string, packageName: string): InstalledRecord | undefined {
    const rec = this.all()[component];
    const pointed = readPointer(this.installRoot, component);
    if (rec && pointed && path.resolve(rec.dir) === pointed) return rec;
    if (!pointed) return rec;
    const pkg = readJson<any>(path.join(pointed, "node_modules", ...packageName.split("/"), "package.json"), {});
    const version = typeof pkg.version === "string" ? pkg.version : releaseComplete(pointed)?.version;
    if (!version) return undefined;
    return { version, dir: pointed, integrity: releaseComplete(pointed)?.integrity ?? null, installedAt: "", previous: rec?.dir !== pointed ? rec : rec?.previous };
  }

  public record(component: string, rec: InstalledRecord): void {
    const all = this.all();
    all[component] = rec;
    writeJsonAtomic(this.file, all);
  }

  public backups(): BackupRecord[] {
    return readJson<BackupRecord[]>(path.join(this.stateDir, "backups.json"), []);
  }

  /** Writes a backup record of what runs now, before anything changes; the last `keep` are kept */
  public backup(component: string, running: Installed | undefined, action: string, approvalId: string): BackupRecord {
    const b: BackupRecord = {
      time: new Date().toISOString(),
      component,
      version: running?.version ?? null,
      dir: running?.dir ?? null,
      sha256: createHash("sha256").update(`${running?.integrity ?? ""}\n${running?.dir ?? ""}`).digest("hex"),
      action,
      approvalId,
    };
    writeJsonAtomic(path.join(this.stateDir, "backups.json"), [...this.backups(), b].slice(-this.keep));
    return b;
  }

  /** Removes release folders of a component that neither the pointer, the record, nor a kept backup names */
  public prune(component: string): string[] {
    const base = path.join(this.installRoot, "releases", component);
    if (!fs.existsSync(base)) return [];
    const keep = new Set<string>();
    const rec = this.all()[component];
    for (const d of [readPointer(this.installRoot, component), rec?.dir, rec?.previous?.dir, ...this.backups().filter((b) => b.component === component).map((b) => b.dir)]) {
      if (d) keep.add(path.resolve(d));
    }
    const removed: string[] = [];
    for (const name of fs.readdirSync(base)) {
      const full = path.resolve(base, name);
      if (keep.has(full) || name.includes(".partial-")) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(name);
    }
    return removed;
  }
}
