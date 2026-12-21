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
import * as net from "net";
import * as path from "path";
import { X509Certificate, createPrivateKey } from "crypto";
import { readPlainFile, writePlainFile } from "./safefile";
import { makeSelfSigned } from "./x509";

/**
 * HTTPS served by the agent itself. Where the certificate comes from is
 * `mode`: "off" (plain HTTP, loopback only), "self-signed" (made by the
 * agent in `dir` and renewed by it), or "files" (a certificate and key the
 * owner supplies, from certbot, Caddy or a private CA). Further sources
 * (ACME in the agent, a private CA helper) would be further modes.
 */
export type TlsMode = "off" | "self-signed" | "files";

export interface TlsConfig {
  mode: TlsMode;
  /** DNS names the page is reached on; the first is the passkey rp id unless `rpId` is set */
  hostnames: string[];
  /** IP addresses the page is reached on (put in the self-signed certificate) */
  addresses: string[];
  /** "files" mode: absolute paths of the certificate (chain) and key, PEM */
  certFile: string;
  keyFile: string;
  /** "self-signed" mode: where the agent keeps its certificate and key, relative to the node folder */
  dir: string;
}

export const TLS_DEFAULTS: TlsConfig = { mode: "off", hostnames: [], addresses: [], certFile: "", keyFile: "", dir: "agent/tls" };

const MODES: TlsMode[] = ["off", "self-signed", "files"];
const KEYS = Object.keys(TLS_DEFAULTS);
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_NAMES = 16;

/** A self-signed certificate is made again when it has less than this left */
export const RENEW_BEFORE_MS = 30 * 86_400_000;
/** How often the certificate is checked while the agent runs (renewal, or changed files) */
export const TLS_CHECK_MS = 60 * 60 * 1000;

/** The reason the `tls` section of the agent config cannot be used, or undefined */
export const tlsConfigRefusal = (raw: unknown): string | undefined => {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "tls must be an object";
  const t = raw as Record<string, unknown>;
  const unknown = Object.keys(t).filter((k) => !KEYS.includes(k));
  if (unknown.length) return `tls has unknown keys (${unknown.join(", ")})`;
  const mode = t.mode ?? "off";
  if (!MODES.includes(mode as TlsMode)) return `tls.mode must be one of ${MODES.join(", ")}`;
  for (const k of ["hostnames", "addresses"]) {
    const v = t[k] ?? [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return `tls.${k} must be a list of strings`;
    if (v.length > MAX_NAMES) return `tls.${k} has more than ${MAX_NAMES} entries`;
    if (new Set(v).size !== v.length) return `tls.${k} lists an entry twice`;
  }
  const hostnames = (t.hostnames ?? []) as string[];
  const addresses = (t.addresses ?? []) as string[];
  for (const h of hostnames) {
    if (!HOSTNAME.test(h) || net.isIP(h)) return `tls.hostnames entries must be lower-case DNS names, without scheme, port or wildcard (${h})`;
  }
  for (const a of addresses) {
    if (!net.isIP(a)) return `tls.addresses entries must be IP addresses (${a})`;
  }
  for (const k of ["certFile", "keyFile", "dir"]) {
    if (t[k] !== undefined && typeof t[k] !== "string") return `tls.${k} must be a string`;
  }
  if (t.dir === "") return "tls.dir must not be empty";
  if (mode !== "off" && !hostnames.length) return "tls.hostnames must name at least one host name when tls is on";
  if (mode === "files") {
    for (const k of ["certFile", "keyFile"]) {
      if (!t[k] || !path.isAbsolute(String(t[k]))) return `tls.${k} must be an absolute path in files mode`;
    }
  } else if (t.certFile || t.keyFile) {
    return "tls.certFile and tls.keyFile are used in files mode only";
  }
  return undefined;
};

/** The `tls` section with defaults filled in; throws when it cannot be used */
export const parseTls = (raw: unknown): TlsConfig => {
  const refusal = tlsConfigRefusal(raw);
  if (refusal) throw new Error(refusal);
  const t = (raw ?? {}) as Partial<TlsConfig>;
  return {
    ...TLS_DEFAULTS,
    ...t,
    hostnames: [...(t.hostnames ?? [])],
    addresses: [...(t.addresses ?? [])],
  };
};

export const tlsOn = (tls: TlsConfig | undefined): boolean => !!tls && tls.mode !== "off";

const hostWithPort = (name: string, port: number) => {
  const h = net.isIPv6(name) ? `[${name}]` : name;
  return port === 443 ? h : `${h}:${port}`;
};

/** `Host` values for the configured names on `port` (443 is also answered without the port, as browsers send it) */
export const tlsHosts = (tls: TlsConfig, port: number): string[] => {
  const names = [...tls.hostnames, ...tls.addresses];
  return [...names.map((n) => hostWithPort(n, port)), ...(port === 443 ? names.map((n) => `${net.isIPv6(n) ? `[${n}]` : n}:443`) : [])];
};

/**
 * The passkey relying party when the config names none: the first hostname
 * as rp id, and the https origin on `port` of each hostname that is the rp
 * id or under it. IP addresses cannot be an rp id, so they get no origin.
 */
export const tlsLogin = (tls: TlsConfig, port: number): { rpId: string; origins: string[] } => {
  const rpId = tls.hostnames[0];
  const origins = tls.hostnames.filter((h) => h === rpId || h.endsWith(`.${rpId}`)).map((h) => `https://${hostWithPort(h, port)}`);
  return { rpId, origins };
};

/** What the agent serves and shows: never the key */
export interface TlsMaterial {
  mode: Exclude<TlsMode, "off">;
  certPem: string;
  keyPem: string;
  /** SHA-256 of the leaf certificate, colon hex */
  fingerprint: string;
  notBefore: string;
  notAfter: string;
  /** The leaf's subject alternative names, as node prints them */
  names: string;
  certFile: string;
  keyFile: string;
  /** Size, inode and times of both files: a change is noticed by comparing these */
  stamp: string;
}

const fileStamp = (files: string[]) =>
  files
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      } catch {
        return "none";
      }
    })
    .join("|");

/** The paths of the agent's own certificate and key in `dir` */
export const selfSignedFiles = (dir: string) => ({ certFile: path.join(dir, "cert.pem"), keyFile: path.join(dir, "key.pem") });

const material = (mode: TlsMaterial["mode"], certPem: string, keyPem: string, certFile: string, keyFile: string): TlsMaterial => {
  const leaf = new X509Certificate(certPem);
  return {
    mode,
    certPem,
    keyPem,
    fingerprint: leaf.fingerprint256,
    notBefore: new Date(leaf.validFrom).toISOString(),
    notAfter: new Date(leaf.validTo).toISOString(),
    names: leaf.subjectAltName ?? "",
    certFile,
    keyFile,
    stamp: fileStamp([certFile, keyFile]),
  };
};

/** A key file must be readable by its owner alone */
const keyModeRefusal = (file: string): string | undefined => {
  const st = fs.lstatSync(file);
  return st.mode & 0o077 ? `the key file (${file}) is readable or writable by group or others (mode ${(st.mode & 0o777).toString(8)}); it must be 0600 or 0400` : undefined;
};

/** Why a reused self-signed certificate must be made again, or undefined when it can be kept */
const renewReason = (certPem: string, keyPem: string, tls: TlsConfig, now: number): string | undefined => {
  const leaf = new X509Certificate(certPem);
  if (!leaf.checkPrivateKey(createPrivateKey(keyPem))) return "the key does not match the certificate";
  if (Date.parse(leaf.validFrom) > now) return "the certificate is not valid yet";
  if (Date.parse(leaf.validTo) - now < RENEW_BEFORE_MS) return "the certificate expires within 30 days";
  const names = (leaf.subjectAltName ?? "").split(", ").filter(Boolean);
  const covers = tls.hostnames.every((h) => leaf.checkHost(h, { wildcards: false }) === h) && tls.addresses.every((a) => leaf.checkIP(a) !== undefined);
  if (!covers || names.length !== tls.hostnames.length + tls.addresses.length) return "the configured hostnames or addresses changed";
  return undefined;
};

/** The folder of the self-signed certificate: made 0700 when missing; it must be a folder (not a link) of this user, closed to others */
const ownFolder = (dir: string, uid = process.getuid?.()): void => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`the tls folder (${dir}) is not a folder`);
  if (uid !== undefined && st.uid !== uid) throw new Error(`the tls folder (${dir}) does not belong to the agent's user`);
  if (st.mode & 0o077) throw new Error(`the tls folder (${dir}) is open to group or others (mode ${(st.mode & 0o777).toString(8)}); it must be 0700`);
};

/**
 * The agent's self-signed certificate in `dir`: kept when it matches its
 * key, covers exactly the configured names and has more than 30 days left;
 * otherwise a new key and certificate are written (key first, each through
 * the safe writer, 0600). `made` says why one was made.
 */
export const selfSigned = (tls: TlsConfig, dir: string, now = Date.now()): { material: TlsMaterial; made?: string } => {
  ownFolder(dir);
  const { certFile, keyFile } = selfSignedFiles(dir);
  let reason: string | undefined = "no certificate yet";
  if (fs.existsSync(certFile) || fs.existsSync(keyFile)) {
    try {
      const refusal = keyModeRefusal(keyFile);
      reason = refusal ?? renewReason(readPlainFile(certFile), readPlainFile(keyFile), tls, now);
    } catch (e: any) {
      reason = `the stored certificate could not be used (${String(e?.message ?? e).slice(0, 120)})`;
    }
  }
  if (reason) {
    const made = makeSelfSigned({ hostnames: tls.hostnames, addresses: tls.addresses, now: new Date(now) });
    writePlainFile(keyFile, made.keyPem, 0o600);
    writePlainFile(certFile, made.certPem, 0o600);
  }
  return { material: material("self-signed", readPlainFile(certFile), readPlainFile(keyFile), certFile, keyFile), made: reason };
};

/**
 * Every entry from `file` up to `/`, as named and after links are followed:
 * owned by root or this user, and not writable by group or others (a sticky
 * folder may be). A link is judged as itself (its owner) and then followed.
 */
export const pathChainRefusal = (file: string, uid = process.getuid?.()): string | undefined => {
  const judge = (p: string): string | undefined => {
    const st = fs.lstatSync(p);
    if (uid !== undefined && st.uid !== 0 && st.uid !== uid) return `${p} belongs to another user (uid ${st.uid}); it must be root's or the agent's`;
    if (st.isSymbolicLink()) return undefined;
    if (st.mode & 0o022 && !(st.isDirectory() && st.mode & 0o1000)) return `${p} is writable by group or others (mode ${(st.mode & 0o7777).toString(8)})`;
    return undefined;
  };
  const walk = (p: string): string | undefined => {
    for (let d = p; ; d = path.dirname(d)) {
      const r = judge(d);
      if (r) return r;
      if (d === path.dirname(d)) return undefined;
    }
  };
  try {
    return walk(path.resolve(file)) ?? walk(fs.realpathSync(file));
  } catch (e: any) {
    return `${file} cannot be checked (${String(e?.code ?? e?.message ?? e)})`;
  }
};

/**
 * The owner's certificate and key ("files" mode): each through the safe
 * reader (a plain file, not a link); the key readable by its owner alone; both
 * paths owned by root or this user and closed to others up to `/`; the key
 * matching the first certificate, which must be valid now and cover every
 * configured hostname and address. Throws with the reason otherwise.
 */
export const ownerFiles = (tls: TlsConfig, now = Date.now()): TlsMaterial => {
  for (const f of [tls.certFile, tls.keyFile]) {
    const refusal = pathChainRefusal(f);
    if (refusal) throw new Error(`tls file refused: ${refusal}`);
  }
  const keyRefusal = keyModeRefusal(tls.keyFile);
  if (keyRefusal) throw new Error(keyRefusal);
  const certPem = readPlainFile(tls.certFile);
  const keyPem = readPlainFile(tls.keyFile);
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certPem);
  } catch (e: any) {
    throw new Error(`the certificate file (${tls.certFile}) is not a PEM certificate (${String(e?.message ?? e).slice(0, 80)})`);
  }
  let key;
  try {
    key = createPrivateKey(keyPem);
  } catch {
    throw new Error(`the key file (${tls.keyFile}) is not a PEM private key`);
  }
  if (!leaf.checkPrivateKey(key)) throw new Error(`the key (${tls.keyFile}) does not match the certificate (${tls.certFile})`);
  if (Date.parse(leaf.validFrom) > now) throw new Error(`the certificate (${tls.certFile}) is not valid until ${leaf.validFrom}`);
  if (Date.parse(leaf.validTo) <= now) throw new Error(`the certificate (${tls.certFile}) expired on ${leaf.validTo}`);
  for (const h of tls.hostnames) {
    if (leaf.checkHost(h) === undefined) throw new Error(`the certificate (${tls.certFile}) does not cover ${h}`);
  }
  for (const a of tls.addresses) {
    if (leaf.checkIP(a) === undefined) throw new Error(`the certificate (${tls.certFile}) does not cover ${a}`);
  }
  return material("files", certPem, keyPem, tls.certFile, tls.keyFile);
};

/** The certificate for the configured mode; `dir` is the self-signed folder, already resolved */
export const loadTls = (tls: TlsConfig, dir: string, now = Date.now()): { material: TlsMaterial; made?: string } =>
  tls.mode === "files" ? { material: ownerFiles(tls, now) } : selfSigned(tls, dir, now);

/** True when the files behind `m` changed since it was read */
export const tlsFilesChanged = (m: TlsMaterial): boolean => fileStamp([m.certFile, m.keyFile]) !== m.stamp;

/** The first file descriptor systemd passes (SD_LISTEN_FDS_START) */
export const SD_LISTEN_FDS_START = 3;

/**
 * The listening socket systemd passed (socket activation), read as
 * sd_listen_fds(3) does: LISTEN_PID must be this process, or the variables
 * are not for it and are ignored; LISTEN_FDS is how many, from fd 3. The
 * agent takes exactly one. Returns its fd, or undefined when none was passed.
 */
export const systemdListenFd = (env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): number | undefined => {
  const pidText = env.LISTEN_PID;
  const fdsText = env.LISTEN_FDS;
  if (pidText === undefined || fdsText === undefined) return undefined;
  if (!/^[0-9]+$/.test(pidText) || Number(pidText) !== pid) return undefined;
  if (!/^[0-9]+$/.test(fdsText)) throw new Error(`LISTEN_FDS is not a number (${fdsText.slice(0, 20)})`);
  const n = Number(fdsText);
  if (n === 0) return undefined;
  if (n !== 1) throw new Error(`systemd passed ${n} sockets; the agent takes exactly one (one ListenStream= in the .socket unit)`);
  return SD_LISTEN_FDS_START;
};

/**
 * What `activeagent tls-info` prints: the names, the certificate's validity
 * and SHA-256 fingerprint, the page's URL, and how to check the fingerprint
 * in a browser. Reads the certificate only (never the key) and makes none.
 */
export const tlsInfo = (tls: TlsConfig, dir: string, port: number): string[] => {
  if (!tlsOn(tls)) return ["tls is off: the agent serves plain HTTP on loopback. Set tls.mode in its config to serve HTTPS."];
  const certFile = tls.mode === "files" ? tls.certFile : selfSignedFiles(dir).certFile;
  const lines = [`mode: ${tls.mode}`, `hostnames: ${tls.hostnames.join(", ")}`, `addresses: ${tls.addresses.join(", ") || "none"}`, `certificate: ${certFile}`];
  if (!fs.existsSync(certFile)) {
    lines.push(tls.mode === "self-signed" ? "no certificate yet: the agent makes it at its first start with tls on" : "the certificate file is not there");
    return lines;
  }
  const leaf = new X509Certificate(readPlainFile(certFile));
  const left = Math.floor((Date.parse(leaf.validTo) - Date.now()) / 86_400_000);
  lines.push(
    `names in it: ${leaf.subjectAltName ?? "none"}`,
    `valid from: ${new Date(leaf.validFrom).toISOString()}`,
    `valid until: ${new Date(leaf.validTo).toISOString()} (${left} days)`,
    `SHA-256 fingerprint: ${leaf.fingerprint256}`,
    `url: https://${hostWithPort(tls.hostnames[0], port)}/`,
    "",
    "To check it in a browser: open the URL, open the certificate's details (the padlock or the",
    "'Not secure' label, then the certificate), and compare its SHA-256 fingerprint with the one",
    "above, all of it. Then compare it with the fingerprint at the foot of the sign-in page."
  );
  if (tls.mode === "self-signed") lines.push("The agent makes a new certificate 30 days before this one expires, or when the hostnames change; the fingerprint then changes.");
  return lines;
};
