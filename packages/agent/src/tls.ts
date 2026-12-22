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
import { X509Certificate, createHash, createPrivateKey } from "crypto";
import { readPlainFile, writePlainFile } from "./safefile";
import { constraintsPermit, makeLeaf, makeLocalCa, makeSelfSigned, nameConstraintsOf } from "./x509";

/**
 * HTTPS served by the agent itself. Where the certificate comes from is
 * `mode`: "off" (plain HTTP, loopback only), "local-ca" (a small CA the agent
 * makes in `dir`, limited by name constraints to the configured names, which
 * the owner trusts once on each device; it signs the server certificate),
 * "self-signed" (a certificate made by the agent in `dir`, for a network the
 * owner controls, checked by fingerprint), or "files" (a certificate and key
 * the owner supplies, from certbot, Caddy or another CA). Further sources
 * (ACME in the agent) would be further modes.
 */
export type TlsMode = "off" | "local-ca" | "self-signed" | "files";

export interface TlsConfig {
  mode: TlsMode;
  /** DNS names the page is reached on; the first is the passkey rp id unless `rpId` is set */
  hostnames: string[];
  /** IP addresses the page is reached on (put in the self-signed certificate) */
  addresses: string[];
  /** "files" mode: absolute paths of the certificate (chain) and key, PEM */
  certFile: string;
  keyFile: string;
  /** "local-ca" and "self-signed" modes: where the agent keeps its certificates and keys, relative to the node folder */
  dir: string;
  /**
   * "local-ca" mode: "keep" (default) stores the CA's key in `dir` (0600), so
   * the server certificate is renewed each year from the same CA and devices
   * trust it once; "discard" never writes it, so every renewal or name change
   * makes a new CA that each device must trust again.
   */
  caKey: "keep" | "discard";
}

export const TLS_DEFAULTS: TlsConfig = { mode: "off", hostnames: [], addresses: [], certFile: "", keyFile: "", dir: "agent/tls", caKey: "keep" };

const MODES: TlsMode[] = ["off", "local-ca", "self-signed", "files"];
const KEYS = Object.keys(TLS_DEFAULTS);
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_NAMES = 16;

/** A self-signed or local-CA server certificate is made again when it has less than this left */
export const RENEW_BEFORE_MS = 30 * 86_400_000;
/** A local CA is replaced (devices must trust the new one) when it has less than this left */
export const CA_RENEW_BEFORE_MS = 60 * 86_400_000;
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
  if (t.caKey !== undefined && t.caKey !== "keep" && t.caKey !== "discard") return 'tls.caKey must be "keep" or "discard"';
  if (t.caKey === "discard" && mode !== "local-ca") return "tls.caKey is used in local-ca mode only";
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

/** The local CA behind a "local-ca" certificate: public */
export interface LocalCaInfo {
  certPem: string;
  /** SHA-256 of the CA certificate, colon hex: what a device's certificate details show */
  fingerprint: string;
  notAfter: string;
  certFile: string;
}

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
  /** "local-ca" mode: the CA that signed the certificate */
  ca?: LocalCaInfo;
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

/** The paths of the local CA's certificate (public) and key in `dir` */
export const localCaFiles = (dir: string) => ({ caCertFile: path.join(dir, "ca.pem"), caKeyFile: path.join(dir, "ca.key") });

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

/**
 * Why a reused certificate must be made again, or undefined when it can be
 * kept: `issuer` is the local CA that must have signed it, or undefined for a
 * self-signed one.
 */
const renewReason = (certPem: string, keyPem: string, tls: TlsConfig, now: number, issuer?: X509Certificate): string | undefined => {
  const leaf = new X509Certificate(certPem);
  if (!leaf.checkPrivateKey(createPrivateKey(keyPem))) return "the key does not match the certificate";
  if (issuer) {
    if (!leaf.checkIssued(issuer) || !leaf.verify(issuer.publicKey)) return "the certificate is not signed by the local CA";
    if (Date.parse(leaf.validTo) > Date.parse(issuer.validTo)) return "the certificate outlives the local CA";
  } else if (leaf.issuer !== leaf.subject || !leaf.verify(leaf.publicKey)) return "the certificate is not self-signed";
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

/** Why the stored local CA cannot sign for the configured names, or undefined when it can (its key is judged apart) */
const caReason = (caPem: string, tls: TlsConfig, now: number): string | undefined => {
  const ca = new X509Certificate(caPem);
  if (!ca.ca || ca.issuer !== ca.subject || !ca.verify(ca.publicKey)) return "the stored CA certificate is not a self-signed CA";
  if (Date.parse(ca.validFrom) > now) return "the local CA is not valid yet";
  if (Date.parse(ca.validTo) - now < CA_RENEW_BEFORE_MS) return "the local CA expires within 60 days";
  const nc = nameConstraintsOf(caPem);
  if (!nc || !constraintsPermit(nc, tls.hostnames, tls.addresses)) return "the local CA's name constraints do not permit the configured hostnames or addresses";
  return undefined;
};

/**
 * The agent's local CA and the server certificate it signed, in `dir`.
 *
 * - The CA (`ca.pem`, public, 0644) is kept while it is a CA valid for more
 *   than 60 days whose name constraints permit every configured name;
 *   otherwise a new one is made (`caMade` says why): every device must then
 *   trust the new one.
 * - Its key (`ca.key`, 0600) is written only when `tls.caKey` is "keep";
 *   with "discard" it is used once and dropped (a stale `ca.key` is removed).
 * - The server certificate (`cert.pem`, `key.pem`, 0600) is kept while it
 *   matches its key, was signed by the CA, covers exactly the configured
 *   names and has more than 30 days left; otherwise a new one is signed by
 *   the CA (`made` says why), which needs the CA's key: with none kept (or a
 *   kept one that cannot be used) a new CA is made for it.
 */
export const localCa = (tls: TlsConfig, dir: string, now = Date.now()): { material: TlsMaterial; made?: string; caMade?: string } => {
  ownFolder(dir);
  const { certFile, keyFile } = selfSignedFiles(dir);
  const { caCertFile, caKeyFile } = localCaFiles(dir);
  const keep = tls.caKey !== "discard";
  let caPem: string | undefined;
  let caKeyPem: string | undefined;
  let caMade: string | undefined;
  try {
    caPem = readPlainFile(caCertFile);
    caMade = caReason(caPem, tls, now);
  } catch (e: any) {
    caMade = fs.existsSync(caCertFile) ? `the stored CA certificate could not be used (${String(e?.message ?? e).slice(0, 120)})` : "no local CA yet";
  }
  let made: string | undefined = caMade ? "a new local CA" : undefined;
  if (!made) {
    try {
      made = renewReason(readPlainFile(certFile), readPlainFile(keyFile), tls, now, new X509Certificate(caPem!));
      if (!made) made = keyModeRefusal(keyFile);
    } catch (e: any) {
      made = fs.existsSync(certFile) || fs.existsSync(keyFile) ? `the stored certificate could not be used (${String(e?.message ?? e).slice(0, 120)})` : "no certificate yet";
    }
  }
  if (made && !caMade) {
    // A new server certificate needs the CA's key
    if (!keep) caMade = "the CA key is not kept (tls.caKey is discard), so a new certificate needs a new CA";
    else {
      try {
        const refusal = keyModeRefusal(caKeyFile);
        if (refusal) throw new Error(refusal);
        caKeyPem = readPlainFile(caKeyFile);
        if (!new X509Certificate(caPem!).checkPrivateKey(createPrivateKey(caKeyPem))) throw new Error("it does not match the CA certificate");
      } catch (e: any) {
        caMade = `the CA key cannot be used (${String(e?.message ?? e).slice(0, 160)})`;
        caKeyPem = undefined;
      }
    }
  }
  if (caMade) {
    const ca = makeLocalCa({ hostnames: tls.hostnames, addresses: tls.addresses, now: new Date(now) });
    caPem = ca.certPem;
    caKeyPem = ca.keyPem;
    if (keep) writePlainFile(caKeyFile, ca.keyPem, 0o600);
    writePlainFile(caCertFile, ca.certPem, 0o644);
  }
  if (!keep) fs.rmSync(caKeyFile, { force: true });
  if (made) {
    const leaf = makeLeaf({ hostnames: tls.hostnames, addresses: tls.addresses, now: new Date(now), caCertPem: caPem!, caKeyPem: caKeyPem! });
    writePlainFile(keyFile, leaf.keyPem, 0o600);
    writePlainFile(certFile, leaf.certPem, 0o600);
  }
  // Dropped here: the CA's key is not held in memory past this call
  caKeyPem = undefined;
  const m = material("local-ca", readPlainFile(certFile), readPlainFile(keyFile), certFile, keyFile);
  m.ca = caInfo(readPlainFile(caCertFile), caCertFile);
  return { material: m, made, caMade };
};

const caInfo = (certPem: string, certFile: string): LocalCaInfo => {
  const ca = new X509Certificate(certPem);
  return { certPem, fingerprint: ca.fingerprint256, notAfter: new Date(ca.validTo).toISOString(), certFile };
};

/**
 * Replaces the local CA and the certificate it signed, whatever their state
 * (`activeagent tls-rotate-ca`): after a CA key may have leaked, or to start
 * again. Every device must then trust the new CA, and should remove the old.
 */
export const rotateLocalCa = (tls: TlsConfig, dir: string, now = Date.now()): { material: TlsMaterial; caMade?: string; made?: string } => {
  ownFolder(dir);
  const { caCertFile, caKeyFile } = localCaFiles(dir);
  fs.rmSync(caKeyFile, { force: true });
  fs.rmSync(caCertFile, { force: true });
  const r = localCa(tls, dir, now);
  return { ...r, caMade: "replaced on request (tls-rotate-ca)" };
};

/** A UUID-shaped text taken from a hash, so the same CA gives the same profile */
const uuidFrom = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();

const xmlText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * An unsigned Apple configuration profile (.mobileconfig) that installs the
 * local CA's certificate as a root (payload com.apple.security.root, the DER
 * in its data): for iPad, iPhone and macOS. Installing it is not enough on
 * iOS: full trust is then switched on in Settings.
 */
export const mobileconfig = (caPem: string, hostname: string): string => {
  const ca = new X509Certificate(caPem);
  const hash = createHash("sha256").update(ca.raw).digest("hex");
  const name = xmlText(ca.subject.replace(/^CN=/, ""));
  const host = xmlText(hostname);
  const b64 = ca.raw.toString("base64").replace(/(.{52})/g, "$1\n\t\t\t").trimEnd();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>PayloadContent</key>
\t<array>
\t\t<dict>
\t\t\t<key>PayloadCertificateFileName</key>
\t\t\t<string>activeledger-local-ca.cer</string>
\t\t\t<key>PayloadContent</key>
\t\t\t<data>
\t\t\t${b64}
\t\t\t</data>
\t\t\t<key>PayloadDescription</key>
\t\t\t<string>The certificate authority of the Activeledger node at ${host}. It can sign certificates for this node's own names only.</string>
\t\t\t<key>PayloadDisplayName</key>
\t\t\t<string>${name}</string>
\t\t\t<key>PayloadIdentifier</key>
\t\t\t<string>org.activeledger.node-ca.${hash.slice(0, 16)}.cert</string>
\t\t\t<key>PayloadType</key>
\t\t\t<string>com.apple.security.root</string>
\t\t\t<key>PayloadUUID</key>
\t\t\t<string>${uuidFrom(hash.slice(32))}</string>
\t\t\t<key>PayloadVersion</key>
\t\t\t<integer>1</integer>
\t\t</dict>
\t</array>
\t<key>PayloadDescription</key>
\t<string>Lets this device open the dashboard of the Activeledger node at ${host} over HTTPS without a warning. Check that the SHA-256 fingerprint ${ca.fingerprint256} is the one activeagent tls-info prints on the node's host before you trust it.</string>
\t<key>PayloadDisplayName</key>
\t<string>${name}</string>
\t<key>PayloadIdentifier</key>
\t<string>org.activeledger.node-ca.${hash.slice(0, 16)}</string>
\t<key>PayloadRemovalDisallowed</key>
\t<false/>
\t<key>PayloadType</key>
\t<string>Configuration</string>
\t<key>PayloadUUID</key>
\t<string>${uuidFrom(hash)}</string>
\t<key>PayloadVersion</key>
\t<integer>1</integer>
</dict>
</plist>
`;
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

/** The certificate for the configured mode; `dir` is the agent's tls folder, already resolved */
export const loadTls = (tls: TlsConfig, dir: string, now = Date.now()): { material: TlsMaterial; made?: string; caMade?: string } =>
  tls.mode === "files" ? { material: ownerFiles(tls, now) } : tls.mode === "local-ca" ? localCa(tls, dir, now) : selfSigned(tls, dir, now);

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

/** The local CA part of tls-info: where its certificate is, its fingerprint, and how to install it on a device */
const caInfoLines = (tls: TlsConfig, dir: string, port: number): string[] => {
  const { caCertFile, caKeyFile } = localCaFiles(dir);
  if (!fs.existsSync(caCertFile)) return ["", "no local CA yet: the agent makes it at its first start with tls on"];
  const ca = new X509Certificate(readPlainFile(caCertFile));
  const left = Math.floor((Date.parse(ca.validTo) - Date.now()) / 86_400_000);
  const nc = nameConstraintsOf(ca.toString());
  const url = `https://${hostWithPort(tls.hostnames[0], port)}`;
  return [
    "",
    `local CA: ${ca.subject.replace(/^CN=/, "")}`,
    `CA certificate (public): ${caCertFile}`,
    `CA key: ${tls.caKey === "discard" ? "not kept (tls.caKey discard): each renewal makes a new CA" : `${caKeyFile} (0600; keep it secret)`}`,
    `CA made: ${new Date(ca.validFrom).toISOString()}`,
    `CA valid until: ${new Date(ca.validTo).toISOString()} (${left} days)`,
    `CA may sign for: ${nc ? [...nc.dns, ...nc.ip.map((r) => (r.address.length === 4 ? [...r.address].join(".") : r.address.toString("hex").replace(/(.{4})(?!$)/g, "$1:")))].join(", ") : "anything (no name constraints)"}`,
    `CA SHA-256 fingerprint: ${ca.fingerprint256}`,
    "",
    "Trust this CA once on each device (iPad, phone, laptop); then the page opens with no warning.",
    "1. Export the CA certificate on this host:",
    "     activeagent tls-ca-export --format mobileconfig --out node-ca.mobileconfig   (iPad, iPhone, Mac)",
    "     activeagent tls-ca-export --format der --out node-ca.crt                     (Android, Windows)",
    "     activeagent tls-ca-export --format pem --out node-ca.pem                     (Linux, Firefox)",
    "2. Move the file to the device by a channel you control: AirDrop, USB, your own file share.",
    `   The agent also serves it at ${url}/ca.crt and ${url}/ca.mobileconfig, but that download`,
    "   comes over a connection the device does not trust yet: anyone in the middle can swap it.",
    "3. Before you trust it, compare the CA's SHA-256 fingerprint on the device with the one above, all of it.",
    "4. Install and trust it: see the dashboard guide, 'Reaching it from another device'.",
    `If a device trusts an older CA of this node (another fingerprint), remove that one and trust this one.`,
  ];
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
    lines.push(tls.mode === "files" ? "the certificate file is not there" : "no certificate yet: the agent makes it at its first start with tls on");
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
  if (tls.mode === "local-ca") lines.push(...caInfoLines(tls, dir, port));
  return lines;
};
