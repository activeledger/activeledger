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
import * as zlib from "zlib";

/**
 * Lists the members of an npm package tarball (gzip over ustar) without
 * unpacking it, and refuses anything an npm pack does not make: a name
 * outside `package/`, an absolute path or `..`, a link or a device, a
 * duplicate name, or a size past the caps.
 */
export interface TarMember {
  name: string;
  type: "file" | "dir";
  size: number;
}

export class TarballError extends Error {}

export interface TarLimits {
  maxUnpackedBytes: number;
  maxMembers: number;
}

export const TAR_LIMITS: TarLimits = { maxUnpackedBytes: 512 * 1024 * 1024, maxMembers: 50_000 };

const text = (b: Buffer, start: number, len: number): string => {
  const raw = b.subarray(start, start + len);
  const end = raw.indexOf(0);
  return (end < 0 ? raw : raw.subarray(0, end)).toString("utf8");
};

const octal = (b: Buffer, start: number, len: number): number => {
  const t = text(b, start, len).trim();
  if (!/^[0-7]*$/.test(t)) throw new TarballError("a header number is not octal");
  return t ? parseInt(t, 8) : 0;
};

/** The pax records of an extended header: only `path` and `size` are used */
const paxRecords = (data: Buffer): Record<string, string> => {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = Number(data.subarray(i, space).toString());
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) throw new TarballError("a pax record is malformed");
    const rec = data.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
};

const checkName = (name: string): void => {
  if (!name.startsWith("package/")) throw new TarballError(`member outside package/ (${name.slice(0, 200)})`);
  if (name.includes("\\") || name.includes("\0")) throw new TarballError(`member name with a backslash or NUL (${name.slice(0, 200)})`);
  const parts = name.split("/");
  // npm ci runs in the package folder and would read a project config shipped in it
  if (parts.some((p) => p === ".npmrc" || p.startsWith(".yarnrc"))) throw new TarballError(`member is an npm or yarn config file (${name.slice(0, 200)})`);
  if (parts.some((p, i) => p === ".." || p === "." || (p === "" && i !== parts.length - 1))) throw new TarballError(`member path with . or .. or an empty part (${name.slice(0, 200)})`);
};

export const listTarball = (file: string, limits: TarLimits = TAR_LIMITS, extractTo?: string): TarMember[] => {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: limits.maxUnpackedBytes + 1024 * 1024 });
  } catch (e: any) {
    throw new TarballError(e?.code === "ERR_BUFFER_TOO_LARGE" || /larger than|maxOutputLength/i.test(String(e?.message)) ? "the tarball unpacks past the cap" : "the tarball is not gzip");
  }
  const members: TarMember[] = [];
  const seen = new Set<string>();
  let total = 0;
  let pax: Record<string, string> = {};
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const sum = octal(header, 148, 8);
    let check = 0;
    for (let i = 0; i < 512; i++) check += i >= 148 && i < 156 ? 32 : header[i];
    if (check !== sum) throw new TarballError("a header checksum does not match");
    const flag = String.fromCharCode(header[156] || 48);
    const size = octal(header, 124, 12);
    const dataStart = offset + 512;
    const next = dataStart + Math.ceil(size / 512) * 512;
    if (next > tar.length) throw new TarballError("the tarball ends inside a member");
    if (flag === "x") {
      pax = paxRecords(tar.subarray(dataStart, dataStart + size));
      offset = next;
      continue;
    }
    if (flag === "g") {
      offset = next;
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = pax.path ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    pax = {};
    if (flag !== "0" && flag !== "5") throw new TarballError(`member ${name.slice(0, 200)} is a link or special file (type ${flag})`);
    if (name.startsWith("/")) throw new TarballError(`member with an absolute path (${name.slice(0, 200)})`);
    checkName(name);
    const key = name.replace(/\/$/, "");
    if (seen.has(key)) throw new TarballError(`duplicate member (${name.slice(0, 200)})`);
    seen.add(key);
    total += size;
    if (total > limits.maxUnpackedBytes) throw new TarballError("the tarball unpacks past the cap");
    members.push({ name: key, type: flag === "5" ? "dir" : "file", size });
    // Written under extractTo with package/ taken off; the caller removes the folder when a later member is refused
    if (extractTo) {
      const out = path.join(extractTo, key.slice("package/".length));
      if (flag === "5") fs.mkdirSync(out, { recursive: true, mode: 0o755 });
      else {
        fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o755 });
        fs.writeFileSync(out, tar.subarray(dataStart, dataStart + size), { mode: 0o644, flag: "wx" });
      }
    }
    if (members.length > limits.maxMembers) throw new TarballError(`more than ${limits.maxMembers} members`);
    offset = next;
  }
  if (!members.some((m) => m.name === "package/package.json" && m.type === "file")) throw new TarballError("the tarball has no package/package.json");
  return members;
};
