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
import { Cli } from "@activeledger/activeoptions";
import { validateConfig } from "./configcheck";

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A process that has ended keeps its pid until its parent collects it, which
  // some never do (a container's `sleep infinity`). It is not running.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch {
    return true; // No /proc on this system
  }
};

/**
 * Wait for a process to exit, true if it did within the timeout
 */
export const waitForExit = async (
  pid: number,
  timeoutSeconds: number
): Promise<boolean> => {
  const end = Date.now() + timeoutSeconds * 1000;
  while (alive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
};

/**
 * `status`: ready means the node's process is running
 */
export const status = async (json: boolean): Promise<number> => {
  // Read the PID file directly: PIDHandler.init creates it, and status must not
  let pid = 0;
  try {
    pid = JSON.parse(fs.readFileSync(".PID", "utf8")).activeledger || 0;
  } catch {
    // No PID file means not running
  }
  const ready = !!pid && alive(pid);
  Cli.printResult(
    { ready, pid: ready ? pid : null },
    json,
    (d) => (d.ready ? `ready (pid ${d.pid})` : "not running")
  );
  return ready ? Cli.ExitCode.OK : Cli.ExitCode.STATE;
};

/** Build level from which a contract called by its label has no contract data (Process.CONTRACT_ACCESS_BUILD) */
const LABEL_DATA_BUILD = 51360;

/**
 * For `check-config` on a node below LABEL_DATA_BUILD: the contract data kept
 * under a label, which that build leaves unread. The labels are the links in
 * the node folder's contracts/; their documents are asked of the node's
 * storage, so the node has to be running.
 */
export const labelDataNotes = async (file: string): Promise<string[]> => {
  let config: any;
  const labels = new Map<string, string[]>();
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!(Number(config.build ?? 0) < LABEL_DATA_BUILD)) return [];
    const root = path.join(path.dirname(path.resolve(file)), "contracts");
    for (const namespace of fs.readdirSync(root)) {
      if (namespace === "default" || !fs.statSync(path.join(root, namespace)).isDirectory()) continue;
      for (const name of fs.readdirSync(path.join(root, namespace))) {
        const label = name.replace(/\.js$/, "");
        if (label === name || label.includes("@") || label.startsWith("_LOCK.") || /^[0-9a-f]{64}$/.test(label)) continue;
        labels.set(label, [...(labels.get(label) ?? []), namespace]);
      }
    }
  } catch {
    // No config (reported by the check itself) or no contracts yet
    return [];
  }
  if (!labels.size) return [];
  try {
    const { url, selfhost, database } = config.db;
    const host = !selfhost?.host || selfhost.host === "0.0.0.0" ? "127.0.0.1" : selfhost.host;
    const base = new URL(selfhost ? `http://${host}:${selfhost.port}` : url).origin;
    const response = await fetch(`${base}/${database}/_all_docs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keys: [...labels.keys()].map((label) => `${label}:data`), include_docs: true }),
      signal: AbortSignal.timeout(5000),
    });
    const { rows } = (await response.json()) as any;
    // Asked for by key, storage answers with the documents themselves: { doc }
    const held = new Set(rows.map((row: any) => (row?.doc?._deleted ? undefined : row?.doc?._id)));
    return [...labels].flatMap(([label, namespaces]) =>
      held.has(`${label}:data`) ? namespaces.map((n) => `${n}/${label} is a label with contract data: it is not read from build ${LABEL_DATA_BUILD}`) : []
    );
  } catch {
    return [`contracts have labels, and the storage did not answer: start the node and run this again to list contract data kept under a label (not read from build ${LABEL_DATA_BUILD})`];
  }
};

/**
 * `check-config`: the file must exist, parse, and hold the sections a node needs
 */
export const checkConfigFile = (file: string, json: boolean, notes: string[] = []): number => {
  let reason = "";
  let warnings: string[] = [];
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    const result = validateConfig(config);
    reason = result.errors.join("; ");
    warnings = result.warnings;
  } catch (e: any) {
    reason = e.code === "ENOENT" ? `${file} not found` : `${file}: ${e.message}`;
  }
  Cli.printResult(
    { valid: !reason, file, reason: reason || undefined, ...(warnings.length ? { warnings } : {}), ...(notes.length ? { notes } : {}) },
    json,
    (d) => [d.valid ? `${file} is valid` : `${file} is not valid: ${d.reason}`, ...warnings.map((w) => `warning: ${w}`), ...notes.map((n) => `note: ${n}`)].join("\n")
  );
  return reason ? Cli.ExitCode.STATE : Cli.ExitCode.OK;
};
