/*
 * MIT License (MIT)
 * Copyright (c) 2026 Activeledger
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

// The module object itself is patched, not an interop copy of it
const Module = require("module");

/** Whether `file` is a contract: in contracts/, and not in a package installed below it */
const isContract = (file: unknown): boolean => {
  if (typeof file !== "string") return false;
  try {
    const inside = path.relative(fs.realpathSync(path.resolve("contracts")), file);
    return (
      !!inside &&
      !path.isAbsolute(inside) &&
      !inside.split(path.sep).some((part) => part === ".." || part === "node_modules")
    );
  } catch {
    return false;
  }
};

let installed = false;

/**
 * Where a contract's packages are found.
 *
 * Node looks from the contract's own folder: contracts/node_modules, then the
 * node folder's node_modules. That is unchanged. Only when it finds nothing is
 * the package looked for from here, as the engine finds its own: in the
 * engine's dependencies, then next to the engine (its project, or the global
 * folder). Up to 5.15.0 one link led to all of those; since 5.16.0 npm keeps
 * the engine's dependencies in a folder of their own, and one link cannot.
 *
 * Nothing is linked or written, so an install is never changed and a package
 * added later is found without a restart. Which packages a contract may name is
 * decided when it is deployed, not here.
 */
export function installContractModules(): void {
  if (installed) return;
  installed = true;
  const original = Module._resolveFilename;
  Module._resolveFilename = function (request: string, parent: any, isMain: boolean, options: any) {
    try {
      return original.call(this, request, parent, isMain, options);
    } catch (error: any) {
      if (
        error?.code !== "MODULE_NOT_FOUND" ||
        options?.paths ||
        /^[.#]/.test(request) ||
        path.isAbsolute(request) ||
        !isContract(parent?.filename)
      ) throw error;
      try {
        return require.resolve(request);
      } catch {
        throw error; // It names the contract that asked
      }
    }
  };
}
