/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 */

import * as fs from "fs";

/** How the ownership check reads /proc; tests pass their own */
export interface ProcReader {
  readFile(path: string): string;
  readdir(path: string): string[];
  readlink(path: string): string;
}

export const realProc: ProcReader = {
  readFile: (p) => fs.readFileSync(p, "utf8"),
  readdir: (p) => fs.readdirSync(p),
  readlink: (p) => fs.readlinkSync(p),
};

/** The result: the listening socket's inode when the node owns it, or the refusal */
export type OwnerCheck = { ok: true; inode: string } | { ok: false; reason: string };

const V4_ANY = "00000000";
const V6_ANY = "0".repeat(32);

/** The /proc/net address forms that serve a status host: its own address and the wildcards covering it */
function addressesFor(host: string): { v4: Set<string>; v6: Set<string> } | undefined {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  const v4Loop = "0100007F"; // 127.0.0.1, little-endian
  const v6Loop = "00000000000000000000000001000000"; // ::1, per-word little-endian
  const v6Mapped = "0000000000000000FFFF00000100007F"; // ::ffff:127.0.0.1
  if (h === "127.0.0.1") return { v4: new Set([v4Loop, V4_ANY]), v6: new Set([v6Mapped, V6_ANY]) };
  if (h === "::1") return { v4: new Set(), v6: new Set([v6Loop, V6_ANY]) };
  if (h === "localhost") return { v4: new Set([v4Loop, V4_ANY]), v6: new Set([v6Loop, v6Mapped, V6_ANY]) };
  return undefined;
}

/** The parent pid from /proc/<pid>/stat (the field after the parenthesised name) */
function parentOf(proc: ProcReader, pid: string): string | undefined {
  try {
    const stat = proc.readFile(`/proc/${pid}/stat`);
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
  } catch {
    return undefined;
  }
}

/**
 * Whether the node's status URL is served by the process its pid file names.
 * Every listening socket on the status port whose address is the status host
 * or a wildcard covering it is found in /proc/net/tcp and tcp6. There must be
 * exactly one, and every process holding it must be the node or a child of
 * the node. Anything that cannot be read is a refusal.
 */
export function checkStatusOwner(statusUrl: string, pidFile: string, proc: ProcReader = realProc): OwnerCheck {
  let url: URL;
  try {
    url = new URL(statusUrl);
  } catch {
    return { ok: false, reason: "the node status URL cannot be parsed" };
  }
  const addrs = addressesFor(url.hostname);
  if (!addrs) return { ok: false, reason: `the status host ${url.hostname} is not 127.0.0.1, ::1 or localhost` };
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));

  let pid: string;
  try {
    const raw = proc.readFile(pidFile).trim();
    pid = String(/^\d+$/.test(raw) ? Number(raw) : Number(JSON.parse(raw)?.activeledger));
  } catch {
    return { ok: false, reason: "the node's pid file cannot be read" };
  }
  if (!/^[1-9]\d*$/.test(pid)) return { ok: false, reason: "the node's pid file names no process" };

  const inodes = new Set<string>();
  let tables = 0;
  for (const [table, allowed] of [
    ["/proc/net/tcp", addrs.v4],
    ["/proc/net/tcp6", addrs.v6],
  ] as const) {
    let text: string;
    try {
      text = proc.readFile(table);
      tables++;
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== "0A") continue;
      const [addr, portHex] = f[1].split(":");
      if (parseInt(portHex, 16) !== port || !allowed.has(addr.toUpperCase())) continue;
      inodes.add(f[9]);
    }
  }
  if (!tables) return { ok: false, reason: "the socket tables in /proc/net cannot be read" };
  if (!inodes.size) return { ok: false, reason: `no socket listens on ${url.hostname}:${port}` };
  if (inodes.size > 1) return { ok: false, reason: `${inodes.size} sockets listen on ${url.hostname}:${port}; the node's must be the only one` };
  const inode = [...inodes][0];

  let pids: string[];
  try {
    pids = proc.readdir("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return { ok: false, reason: "/proc cannot be read" };
  }
  const holders: string[] = [];
  for (const p of pids) {
    let fds: string[];
    try {
      fds = proc.readdir(`/proc/${p}/fd`);
    } catch {
      if (p === pid) return { ok: false, reason: `the node process ${pid} cannot be read` };
      continue;
    }
    for (const fd of fds) {
      try {
        if (proc.readlink(`/proc/${p}/fd/${fd}`) === `socket:[${inode}]`) {
          holders.push(p);
          break;
        }
      } catch {
        // closed meanwhile
      }
    }
  }
  if (!holders.includes(pid)) return { ok: false, reason: `${url.hostname}:${port} is not served by the node process ${pid}` };
  const others = holders.filter((p) => p !== pid && parentOf(proc, p) !== pid);
  if (others.length) return { ok: false, reason: `${url.hostname}:${port} is also held by process ${others.join(", ")}, not the node's` };
  return { ok: true, inode };
}
