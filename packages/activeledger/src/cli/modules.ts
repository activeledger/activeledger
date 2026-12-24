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

const isLink = (file: string): boolean =>
  !!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();

/** Both paths exist and are the same place */
const same = (a: string, b: string): boolean =>
  fs.existsSync(a) && fs.existsSync(b) && fs.realpathSync(a) === fs.realpathSync(b);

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

/**
 * Link contracts/node_modules to `modules`. A link that still leads to the
 * contracts package is left alone, wherever it points. One that does not (the
 * install it was made for was upgraded to another layout, moved or removed)
 * is replaced.
 */
export function linkContractModules(contracts: string, modules: string): void {
  const link = path.join(contracts, "node_modules");
  if (isLink(link)) {
    if (fs.existsSync(path.join(link, CONTRACTS_PACKAGE))) return;
    fs.unlinkSync(link);
  } else if (fs.existsSync(link)) return;
  fs.symlinkSync(modules, link, "dir");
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
 * also split them between directories; then it is a directory with one link
 * for each package. Only default_contracts/ is changed, so a user contract
 * can resolve nothing it could not before.
 */
export function linkDefaultContractModules(
  defaults: string,
  modules: string,
  packages: Record<string, string>
): void {
  const link = path.join(defaults, "node_modules");
  const entries = Object.entries(packages);
  const together = entries.every(([pkg, dir]) => same(path.join(modules, pkg), dir));

  if (isLink(link)) {
    if (together && same(link, modules)) return;
    fs.unlinkSync(link);
  }
  if (together && !fs.existsSync(link)) {
    fs.symlinkSync(modules, link, "dir");
    return;
  }

  for (const [pkg, dir] of entries) {
    const entry = path.join(link, pkg);
    if (isLink(entry)) {
      if (same(entry, dir)) continue;
      fs.unlinkSync(entry);
    } else if (fs.existsSync(entry)) continue;
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(fs.realpathSync(dir), entry, "dir");
  }
}
