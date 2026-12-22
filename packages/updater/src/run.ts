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

import { spawn } from "child_process";

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** stdout or stderr passed maxOutputBytes; the process was ended */
  overflow: boolean;
}

export interface RunOptions {
  timeoutMs: number;
  maxOutputBytes?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/**
 * Runs an argument array with no shell, in its own process group. At the
 * timeout, or when its output passes the cap, the whole group is killed.
 */
export const runCommand = (argv: string[], opts: RunOptions): Promise<RunResult> =>
  new Promise((resolve) => {
    if (!argv.length || argv.some((a) => typeof a !== "string" || a.includes("\0"))) {
      return resolve({ code: null, signal: null, stdout: "", stderr: "not an argument array", timedOut: false, overflow: false });
    }
    const max = opts.maxOutputBytes ?? 1024 * 1024;
    const child = spawn(argv[0], argv.slice(1), { shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"], env: opts.env ?? process.env, cwd: opts.cwd });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    // A grandchild holding the pipes open must not keep the run waiting: after the kill, or after
    // the process exits, the answer comes within GRACE_MS whether or not the pipes close
    const GRACE_MS = 1000;
    let grace: NodeJS.Timeout | undefined;
    const settleSoon = (code: number | null, signal: string | null) => {
      if (grace) return;
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        done(code, signal);
      }, GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      settleSoon(null, "SIGKILL");
    }, opts.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      outBytes += b.length;
      if (outBytes > max) {
        overflow = true;
        return killGroup();
      }
      out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      errBytes += b.length;
      if (errBytes > max) {
        overflow = true;
        return killGroup();
      }
      err.push(b);
    });
    const done = (code: number | null, signal: string | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: error ? error.message : Buffer.concat(err).toString("utf8"),
        timedOut,
        overflow,
      });
    };
    child.on("error", (e) => done(null, null, e));
    child.on("close", (code, signal) => done(code, signal));
    child.on("exit", (code, signal) => settleSoon(code, signal));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
  });

/** The last lines of a command's output, for the log */
export const tail = (text: string, lines = 50): string[] =>
  text
    .split("\n")
    .filter((l) => l.trim())
    .slice(-lines)
    .map((l) => l.slice(0, 500));
