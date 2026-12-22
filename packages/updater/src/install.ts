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
import { TAR_LIMITS, listTarball } from "./tarball";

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
  /** External components: the backup the handler answered at apply */
  backup?: { sha256: string; id: string };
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

/** The global npm config npm ci is given: always empty */
const EMPTY_CONFIG = "/dev/null";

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
/** GitHub's archive of one commit: https://codeload.github.com/<owner>/<repo>/tar.gz/<40-hex commit> */
const CODELOAD_PATH = /^\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/tar\.gz\/[0-9a-f]{40}$/;

/** Whether `resolved` is a plain https URL on one of `extraHosts` (for codeload.github.com, the archive of a full commit) */
const onExtraHost = (resolved: string, extraHosts: string[]): boolean => {
  if (!extraHosts.length) return false;
  let u: URL;
  try {
    u = new URL(resolved);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash || !extraHosts.includes(u.hostname)) return false;
  if (`https://${u.hostname}${u.pathname}` !== resolved) return false;
  return u.hostname !== "codeload.github.com" || CODELOAD_PATH.test(u.pathname);
};

/**
 * Why a lockfile is refused: every dependency must come from the configured
 * registry over HTTPS with a sha512 integrity, so npm ci verifies each fetch.
 * A host in `extraHosts` (the root-owned registryExtraHosts) is accepted
 * too, with the same sha512 rule; on codeload.github.com only the archive
 * of a full 40-hex commit.
 */
export const lockfileRefusal = (lock: any, registry: string, extraHosts: string[] = []): string | undefined => {
  if (!lock || typeof lock !== "object" || !lock.packages || typeof lock.packages !== "object") return "the lockfile has no packages (lockfileVersion 2 or later is required)";
  const base = registry.replace(/\/+$/, "") + "/";
  if (!base.startsWith("https://")) return "the registry must be https";
  for (const [where, entry] of Object.entries<any>(lock.packages)) {
    if (where === "") continue;
    if (entry?.link) return `${where.slice(0, 200)} is a link, not a registry package`;
    if (entry?.inBundle) continue;
    if (typeof entry?.resolved !== "string" || !(entry.resolved.startsWith(base) || onExtraHost(entry.resolved, extraHosts))) {
      return `${where.slice(0, 200)} does not resolve to ${base}${extraHosts.length ? ` or an allowed archive on ${extraHosts.join(", ")}` : ""}`;
    }
    if (typeof entry?.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) return `${where.slice(0, 200)} has no sha512 integrity`;
  }
  return undefined;
};

export const installRelease = async (opts: {
  npm: string[];
  installRoot: string;
  component: string;
  packageName: string;
  version: string;
  integrity: string;
  /** sha256 (hex) of the package's npm-shrinkwrap.json, from the signed catalog entry */
  shrinkwrap: string;
  /** The registry dependencies come from, and the root-owned npmrc that pins it */
  registry: string;
  npmrc: string;
  /** registryExtraHosts from the root-owned config */
  registryExtraHosts?: string[];
  tarball: string;
  timeoutMs: number;
}): Promise<{ dir: string; already: boolean; output: string[] }> => {
  const dir = releaseDir(opts.installRoot, opts.component, opts.version, opts.integrity);
  const done = releaseComplete(dir);
  if (done && done.version === opts.version && done.integrity === opts.integrity) return { dir, already: true, output: [] };
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o755 });
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const tmp = `${dir}.partial-${randomBytes(6).toString("hex")}`;
  // A fresh npm cache for this run alone, removed afterwards
  const cache = `${dir}.cache-${randomBytes(6).toString("hex")}`;
  const fail = (message: string, output: string[] = []): never => {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw Object.assign(new Error(message), { output });
  };
  try {
    fs.mkdirSync(tmp, { mode: 0o755 });
    fs.mkdirSync(cache, { mode: 0o700 });
    const pkgDir = path.join(tmp, "node_modules", ...opts.packageName.split("/"));
    try {
      listTarball(opts.tarball, TAR_LIMITS, pkgDir);
    } catch (e: any) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
    const installed = readJson<any>(path.join(pkgDir, "package.json"), {});
    if (installed.name !== opts.packageName || installed.version !== opts.version) fail(`the package is ${installed.name}@${installed.version}, not ${opts.packageName}@${opts.version}`);
    const lockFile = path.join(pkgDir, "npm-shrinkwrap.json");
    if (!fs.existsSync(lockFile)) fail("the package has no npm-shrinkwrap.json; a release must ship one");
    const lockBytes = fs.readFileSync(lockFile);
    if (createHash("sha256").update(lockBytes).digest("hex") !== opts.shrinkwrap) fail("the package's npm-shrinkwrap.json does not match the signed catalog entry");
    let lock: any;
    try {
      lock = JSON.parse(lockBytes.toString("utf8"));
    } catch {
      fail("the package's npm-shrinkwrap.json is not JSON");
    }
    const refused = lockfileRefusal(lock, opts.registry, opts.registryExtraHosts ?? []);
    if (refused) fail(`npm-shrinkwrap.json: ${refused}`);
    // npm reads only the root-owned npmrc (as its user config): no other user or global config, no npm_config_* from the environment.
    // The global config is the empty /dev/null: npm 11 refuses to load one file as both user and global config.
    // --replace-registry-host=never: npm fetches each URL as the checked lockfile names it. With "always" npm would move
    // every https URL, a codeload.github.com archive too, onto the registry host, where it does not exist.
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^npm_/i.test(k)) env[k] = v;
    Object.assign(env, { npm_config_userconfig: opts.npmrc, npm_config_globalconfig: EMPTY_CONFIG, npm_config_cache: cache, npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" });
    const argv = [...opts.npm, "ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--userconfig", opts.npmrc, "--globalconfig", EMPTY_CONFIG, "--registry", opts.registry, "--replace-registry-host=never", "--cache", cache];
    const r = await runCommand(argv, { timeoutMs: opts.timeoutMs, env, cwd: pkgDir, maxOutputBytes: 4 * 1024 * 1024 });
    const output = tail(`${r.stdout}\n${r.stderr}`);
    if (r.code !== 0) fail(`npm ci ended with ${r.timedOut ? "a timeout" : `code ${r.code}`}`, output);
    writeJsonAtomic(path.join(tmp, MARKER), { version: opts.version, integrity: opts.integrity, shrinkwrap: opts.shrinkwrap, installedAt: new Date().toISOString() });
    fs.renameSync(tmp, dir);
    return { dir, already: false, output };
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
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
