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

/** The package every contract needs; the directory holding it is what contracts/node_modules links to */
export const CONTRACTS_PACKAGE = "@activeledger/activecontracts";

/** Every package the default contracts import (src/contracts/default) */
export const DEFAULT_CONTRACT_PACKAGES = [
  CONTRACTS_PACKAGE,
  "@activeledger/activeoptions",
  "@activeledger/activecrypto",
  "typescript-api",
];

/** Where a changed link, or one that could not be changed, is reported */
export interface ILinkLog {
  info(message: string): unknown;
  warn(message: string): unknown;
}

const isLink = (file: string): boolean =>
  !!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();

/** Both paths exist and are the same place */
const same = (a: string, b: string): boolean =>
  fs.existsSync(a) && fs.existsSync(b) && fs.realpathSync(a) === fs.realpathSync(b);

/** Every package is reached through `folder` at the directory it should be */
const leadsTo = (folder: string, entries: [string, string][]): boolean =>
  entries.every(([pkg, dir]) => same(path.join(folder, pkg), dir));

const temporary = (link: string): string => {
  const tmp = `${link}.${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  return tmp;
};

/**
 * Put a link to `target` at `link`, over a link that is there. Renamed into
 * place, so a contract loading meanwhile, or a second start in the same
 * directory, always finds a link.
 */
function replaceLink(target: string, link: string): void {
  const tmp = temporary(link);
  // A junction needs no special right on Windows; other systems ignore the type
  fs.symlinkSync(target, tmp, "junction");
  try {
    fs.renameSync(tmp, link);
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (same(link, target)) return; // Another start got there first
    if (process.platform !== "win32" || !isLink(link)) throw error;
    // Windows may refuse to rename over a link
    fs.unlinkSync(link);
    fs.symlinkSync(target, link, "junction");
  }
}

/** Put a folder with one link for each package at `link`, over a link that is there */
function replaceWithFolder(link: string, entries: [string, string][]): void {
  const old = isLink(link) ? fs.readlinkSync(link) : undefined;
  const tmp = temporary(link);
  try {
    // Complete before the old link goes: a folder cannot be renamed over a link
    for (const [pkg, dir] of entries) {
      fs.mkdirSync(path.dirname(path.join(tmp, pkg)), { recursive: true });
      fs.symlinkSync(fs.realpathSync(dir), path.join(tmp, pkg), "junction");
    }
    if (isLink(link)) fs.unlinkSync(link);
    fs.renameSync(tmp, link);
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (leadsTo(link, entries)) return; // Another start got there first
    if (old !== undefined && !fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(old, link, "junction");
    throw error;
  }
}

/**
 * Run a change to `link` and log it. Where something is there already and may
 * not be written (a read-only mount, another owner), the node starts with what
 * it has.
 */
function change(link: string, target: string, log: ILinkLog, run: () => void): void {
  const there = fs.lstatSync(link, { throwIfNoEntry: false });
  const old = there?.isSymbolicLink() ? fs.readlinkSync(link) : undefined;
  try {
    run();
  } catch (error: any) {
    if (!there || !["EROFS", "EACCES", "EPERM"].includes(error?.code)) throw error;
    log.warn(`Could not change ${link} -> ${old} to ${target} (${error.code}), contracts may fail to load`);
    return;
  }
  if (old !== undefined) log.info(`Changed ${link}: ${old} -> ${target}`);
}

/**
 * The first of the node_modules directories Node would search (`searched`,
 * from require.resolve.paths()) that holds `pkg`.
 */
export function findModulesDir(pkg: string, searched: string[]): string {
  for (const dir of searched) {
    if (fs.existsSync(path.join(dir, pkg))) return fs.realpathSync(dir);
  }
  throw new Error(
    `Could not find a node_modules containing ${pkg} (searched ${searched.length} locations) - contracts would have nothing to require`
  );
}

/** What another start changing the same link at the same moment can raise */
const MOVED = ["ENOENT", "EEXIST", "EINVAL", "ENOTDIR", "EISDIR", "ENOTEMPTY"];

/** Run `step` again, from a fresh look, while another start is changing the same links */
function settle(step: () => void): void {
  for (let attempt = 1; ; attempt++) {
    try {
      return step();
    } catch (error: any) {
      if (attempt >= 10 || !MOVED.includes(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
    }
  }
}

/**
 * Link contracts/node_modules to `modules`. A link whose target exists is
 * always left alone: the operator may have packages there, and what it lacks a
 * contract finds where the engine does (contractmodules.ts in the protocol
 * package). Only a link to something that is gone is replaced.
 */
export function linkContractModules(contracts: string, modules: string, log: ILinkLog): void {
  settle(() => contractLink(contracts, modules, log));
}

function contractLink(contracts: string, modules: string, log: ILinkLog): void {
  const link = path.join(contracts, "node_modules");
  if (fs.existsSync(link)) return;
  change(link, modules, log, () => replaceLink(modules, link));
}

/**
 * Make default_contracts/node_modules lead to exactly the packages the engine
 * itself resolves. `packages` is package name to directory.
 *
 * Checked at every start, because the link outlives the install it was made
 * for: npm lays the tree out differently from release to release (5.16.0's
 * shrinkwrap moved every dependency under the engine's own folder).
 *
 * When one node_modules holds all of them it is one link to `modules`. npm can
 * also split them between directories; then it is a folder with one link for
 * each package. Only default_contracts/ is changed, so a user contract can
 * resolve nothing it could not before.
 */
export function linkDefaultContractModules(
  defaults: string,
  modules: string,
  packages: Record<string, string>,
  log: ILinkLog
): void {
  settle(() => defaultLinks(defaults, modules, packages, log));
}

function defaultLinks(defaults: string, modules: string, packages: Record<string, string>, log: ILinkLog): void {
  const link = path.join(defaults, "node_modules");
  const entries = Object.entries(packages);
  if (leadsTo(link, entries)) return;

  // One look: another start may put a link back between two, and its target must not be written into
  const there = fs.lstatSync(link, { throwIfNoEntry: false });
  if (!there || there.isSymbolicLink()) {
    if (leadsTo(modules, entries)) change(link, modules, log, () => replaceLink(modules, link));
    else change(link, "a folder with a link for each package", log, () => replaceWithFolder(link, entries));
    return;
  }

  // A real folder: only the links in it are ours to change
  for (const [pkg, dir] of entries) {
    const entry = path.join(link, pkg);
    if (same(entry, dir)) continue;
    const scope = path.dirname(entry);
    if (scope !== link && isLink(scope)) {
      log.warn(`${scope} is a link, so ${pkg} in it was not changed to ${dir}`);
      continue;
    }
    if (fs.existsSync(entry) && !isLink(entry)) continue;
    const target = fs.realpathSync(dir);
    // The folder is there, so not being able to add to it does not stop the node either
    try {
      fs.mkdirSync(scope, { recursive: true });
      change(entry, target, log, () => replaceLink(target, entry));
    } catch (error: any) {
      if (!["EROFS", "EACCES", "EPERM"].includes(error?.code)) throw error;
      log.warn(`Could not link ${entry} to ${target} (${error.code}), contracts may fail to load`);
    }
  }
}
