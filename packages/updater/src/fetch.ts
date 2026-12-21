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
import * as https from "https";
import * as path from "path";
import { createHash, randomBytes } from "crypto";

export type FetchCode = "NOT_HTTPS" | "REDIRECT" | "HOST" | "STATUS" | "CONTENT_TYPE" | "TOO_LARGE" | "TIMEOUT" | "INTEGRITY" | "NETWORK";

export class FetchError extends Error {
  constructor(
    public code: FetchCode,
    message: string
  ) {
    super(message);
  }
}

export interface FetchOptions {
  maxBytes: number;
  timeoutMs: number;
  /** Hosts a redirect may reach besides the first URL's own */
  allowHosts: string[];
  /** Content types the answer may have */
  contentTypes: string[];
  /** A CA (PEM) for a private registry */
  ca?: string;
  /** Exactly one of these: the npm integrity (sha512-<base64>) or a sha256 in hex */
  integrity?: string;
  sha256?: string;
}

export const TARBALL_TYPES = ["application/octet-stream", "application/gzip", "application/x-gzip", "application/x-tar", "application/tar+gzip", "binary/octet-stream"];
const MAX_REDIRECTS = 3;

/** The registry URL of a package tarball: <registry>/<name>/-/<base>-<version>.tgz */
export const tarballUrl = (registry: string, name: string, version: string): string => {
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`not an npm package name (${name})`);
  const base = name.split("/").pop();
  return `${registry.replace(/\/+$/, "")}/${name}/-/${base}-${version}.tgz`;
};

/**
 * Downloads a URL to a new file in `dir` (0600), HTTPS only. A redirect
 * stays on https and on the first host or `allowHosts`; the answer must
 * have an expected content type and stay under `maxBytes`; the whole
 * download ends at `timeoutMs`. The bytes' hash must equal the expected
 * integrity before the file is kept: on any refusal the file is removed.
 */
export const fetchVerified = async (url: string, dir: string, opts: FetchOptions): Promise<{ file: string; size: number; sha256: string; integrity: string }> => {
  const first = new URL(url);
  if (first.protocol !== "https:") throw new FetchError("NOT_HTTPS", `only https is fetched (${first.protocol})`);
  if (!opts.integrity === !opts.sha256) throw new Error("give exactly one of integrity or sha256");
  const hosts = new Set([first.host, ...opts.allowHosts]);
  const file = path.join(dir, `download-${randomBytes(8).toString("hex")}.part`);
  const deadline = Date.now() + opts.timeoutMs;
  let target = first;
  try {
    for (let hop = 0; ; hop++) {
      const r = await fetchOnce(target, file, opts, deadline);
      if (!("redirect" in r)) {
        const integrity = `sha512-${r.sha512}`;
        if (opts.integrity && integrity !== opts.integrity) throw new FetchError("INTEGRITY", "the download's sha512 is not the signed integrity");
        if (opts.sha256 && r.sha256 !== opts.sha256) throw new FetchError("INTEGRITY", "the download's sha256 is not the approved hash");
        return { file, size: r.size, sha256: r.sha256, integrity };
      }
      if (hop >= MAX_REDIRECTS) throw new FetchError("REDIRECT", "too many redirects");
      const next = new URL(r.redirect, target);
      if (next.protocol !== "https:") throw new FetchError("NOT_HTTPS", "a redirect left https");
      if (!hosts.has(next.host)) throw new FetchError("HOST", `a redirect went to a host not allowed (${next.host})`);
      target = next;
    }
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
};

const fetchOnce = (url: URL, file: string, opts: FetchOptions, deadline: number): Promise<{ redirect: string } | { size: number; sha256: string; sha512: string }> =>
  new Promise((resolve, reject) => {
    const left = deadline - Date.now();
    if (left <= 0) return reject(new FetchError("TIMEOUT", "the download timed out"));
    let done = false;
    let fd = -1;
    const finish = (e: Error | undefined, value?: any) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (fd >= 0) fs.closeSync(fd);
      fd = -1;
      if (e) {
        req.destroy();
        reject(e);
      } else resolve(value);
    };
    const req = https.get(url, { ca: opts.ca, headers: { accept: opts.contentTypes.join(", ") }, agent: false }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return finish(undefined, { redirect: res.headers.location });
      }
      if (status !== 200) {
        res.resume();
        return finish(new FetchError("STATUS", `the server answered ${status}`));
      }
      const type = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (!opts.contentTypes.includes(type)) {
        res.resume();
        return finish(new FetchError("CONTENT_TYPE", `unexpected content type (${type || "none"})`));
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        res.resume();
        return finish(new FetchError("TOO_LARGE", `the download is ${declared} bytes; the cap is ${opts.maxBytes}`));
      }
      const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
      fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
      const h256 = createHash("sha256");
      const h512 = createHash("sha512");
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size > opts.maxBytes) {
          return finish(new FetchError("TOO_LARGE", `the download passed the cap of ${opts.maxBytes} bytes`));
        }
        h256.update(chunk);
        h512.update(chunk);
        fs.writeSync(fd, chunk);
      });
      res.on("end", () => {
        if (done) return;
        fs.fsyncSync(fd);
        finish(undefined, { size, sha256: h256.digest("hex"), sha512: h512.digest("base64") });
      });
      res.on("error", (e) => finish(new FetchError("NETWORK", e.message)));
    });
    req.on("error", (e) => finish(new FetchError("NETWORK", e.message)));
    const timer = setTimeout(() => finish(new FetchError("TIMEOUT", "the download timed out")), left);
  });

/** A small JSON document over https (the catalog), capped and timed the same way */
export const fetchJson = async (url: string, dir: string, opts: Omit<FetchOptions, "integrity" | "sha256" | "contentTypes">): Promise<unknown> => {
  const first = new URL(url);
  if (first.protocol !== "https:") throw new FetchError("NOT_HTTPS", "only https is fetched");
  const file = path.join(dir, `json-${randomBytes(8).toString("hex")}.part`);
  try {
    const r = await fetchOnce(first, file, { ...opts, contentTypes: ["application/json"] }, Date.now() + opts.timeoutMs);
    if ("redirect" in r) throw new FetchError("REDIRECT", "the catalog URL redirects; give its final address");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } finally {
    fs.rmSync(file, { force: true });
  }
};
