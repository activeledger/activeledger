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

/** What the ownership checks need from the host; a seam for tests */
export interface FileAccess {
  uid: () => number | undefined;
  canWrite: (file: string) => boolean;
  exists: (file: string) => boolean;
  /** Owner, mode and kind; leave out to check writability only */
  stat?: (file: string) => { uid: number; mode: number; dir: boolean } | undefined;
  realpath?: (file: string) => string;
  /** A user's id from its name (or a number), undefined when unknown */
  uidOf?: (user: string) => number | undefined;
  /** Like stat, without following a symbolic link: undefined when missing, throws when it cannot be examined */
  lstat?: (file: string) => { uid: number; mode: number; dir: boolean; link: boolean } | undefined;
}

const writable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

export const PROCESS_FILE_ACCESS: FileAccess = {
  uid: () => process.getuid?.(),
  canWrite: writable,
  exists: (file) => fs.existsSync(file),
  stat: (file) => {
    try {
      const st = fs.statSync(file);
      return { uid: st.uid, mode: st.mode, dir: st.isDirectory() };
    } catch {
      return undefined;
    }
  },
  realpath: (file) => fs.realpathSync(file),
  uidOf: (user) => {
    if (/^\d+$/.test(user)) return Number(user);
    try {
      for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
        const f = line.split(":");
        if (f[0] === user && /^\d+$/.test(f[2] ?? "")) return Number(f[2]);
      }
    } catch {
      // no passwd file
    }
    return undefined;
  },
  lstat: (file) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch (e: any) {
      // Missing is an answer; anything else (no permission, a loop) is thrown and refused by the caller
      if (e?.code === "ENOENT") return undefined;
      throw e;
    }
    return { uid: st.uid, mode: st.mode, dir: st.isDirectory(), link: st.isSymbolicLink() };
  },
};

/** One chain from a path up to /: the first entry that is writable by this user, not root-owned, or group/other writable (sticky folders allowed), or cannot be examined */
const unsafeInChain = (start: string, access: FileAccess, named: boolean): string | undefined => {
  let p = start;
  for (;;) {
    let st: { uid: number; mode: number; dir: boolean; link?: boolean } | undefined;
    let present: boolean;
    try {
      // On the path as named a symbolic link is judged as itself (lstat): it must be root-owned, in folders checked the same way
      if (named && access.lstat) {
        st = access.lstat(p);
        present = st !== undefined;
      } else {
        present = access.exists(p);
        st = present ? access.stat?.(p) : undefined;
      }
    } catch {
      return p;
    }
    if (present) {
      if (!(st?.link && st.uid === 0) && access.canWrite(p)) return p;
      if (st && (st.uid !== 0 || (!st.link && st.mode & 0o022 && !(st.dir && st.mode & 0o1000)))) return p;
    }
    const up = path.dirname(p);
    if (up === p) return undefined;
    p = up;
  }
};

/**
 * Where a trusted file is not safe, or undefined. Both chains are checked:
 * every entry above the path as named (symbolic links not followed, each
 * link root-owned) and every folder above the target the links resolve to.
 * Unsafe means writable by this user, or (where the host can stat)
 * not owned by root or writable by group or others; a sticky folder may be.
 * Anything that cannot be examined or resolved (a dangling link, a loop, no
 * permission) is unsafe. A file that does not exist yet is judged by the
 * deepest folder above it that does.
 */
export const writableInChain = (file: string, access: FileAccess): string | undefined => {
  const named = path.resolve(file);
  const bad = unsafeInChain(named, access, true);
  if (bad) return bad;
  if (!access.realpath) return undefined;
  // The deepest entry that exists, as named
  let existing = named;
  for (;;) {
    let here: boolean;
    try {
      here = access.lstat ? access.lstat(existing) !== undefined : access.exists(existing);
    } catch {
      return existing;
    }
    if (here) break;
    const up = path.dirname(existing);
    if (up === existing) return named;
    existing = up;
  }
  let real: string;
  try {
    real = access.realpath(existing);
  } catch {
    return existing;
  }
  return real === existing ? undefined : unsafeInChain(real, access, false);
};

/**
 * A file the agent writes for another program, and its folder: each owned by
 * root or the agent's user, never by the reading program's own user, not
 * writable by that user, group or others; a link on the way must be
 * root-owned, with safe folders above what it resolves to. `whose` names the
 * reading program's user in the reason ("the updater's").
 */
export const agentFileRefusal = (file: string, what: string, agentUser: string, access: FileAccess, whose: string): string | undefined => {
  const agentUid = access.uidOf?.(agentUser);
  if (agentUid === undefined) return `approvals.agentUser (${agentUser || "not set"}) is not a known user on this host`;
  const me = access.uid();
  const check = (p: string, what: string): string | undefined => {
    let st: { uid: number; mode: number; dir: boolean; link?: boolean } | undefined;
    try {
      st = access.lstat ? access.lstat(p) : access.stat?.(p);
    } catch {
      return `${what} (${p}) cannot be examined`;
    }
    if (st?.link) {
      if (st.uid !== 0) return `${what} (${p}) is a link not owned by root`;
      let real: string;
      try {
        real = access.realpath ? access.realpath(p) : p;
      } catch {
        return `${what} (${p}) is a link that does not resolve`;
      }
      return check(real, what) ?? writableInChain(path.dirname(real), access);
    }
    if (access.canWrite(p)) return `${what} (${p}) is writable by ${whose} user`;
    if (st && (st.uid === me || (st.uid !== 0 && st.uid !== agentUid))) return `${what} (${p}) must be owned by the agent's user or root, not ${whose}`;
    if (st && st.mode & 0o022) return `${what} (${p}) is writable by group or others`;
    return undefined;
  };
  return check(file, what) ?? check(path.dirname(file), `${what}'s folder`);
};

/** The passkey copy, its folder (see agentFileRefusal), and every folder above that, checked as for other trusted files */
export const agentPasskeysRefusal = (passkeys: string, agentUser: string, access: FileAccess, whose: string): string | undefined => {
  const bad = agentFileRefusal(passkeys, "the passkey copy", agentUser, access, whose);
  if (bad) return bad;
  const above = writableInChain(path.dirname(path.dirname(passkeys)), access);
  return above ? `a folder above the passkey copy (${above}) is not root-owned or is writable by ${whose} user, group or others` : undefined;
};
