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

import * as net from "net";
import { KeyObject, X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "crypto";

/*
 * X.509 v3 certificates made with node's crypto alone: a minimal DER writer,
 * ECDSA P-256 keys and ecdsa-with-SHA256 signatures. A self-signed server
 * certificate, or a local CA limited by name constraints and the server
 * certificates it signs.
 */

/** A DER element: tag, then the length (short or long form), then the content */
const der = (tag: number, content: Buffer): Buffer => {
  const n = content.length;
  let length: Buffer;
  if (n < 0x80) length = Buffer.from([n]);
  else {
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, content]);
};

const seq = (...items: Buffer[]) => der(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => der(0x31, Buffer.concat(items));
const octets = (b: Buffer) => der(0x04, b);
const bits = (b: Buffer) => der(0x03, Buffer.concat([Buffer.from([0]), b]));
const bool = (v: boolean) => der(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s: string) => der(0x0c, Buffer.from(s, "utf8"));
/** Context-specific explicit tag [n] around one element */
const explicit = (n: number, inner: Buffer) => der(0xa0 | n, inner);

/** A non-negative INTEGER from big-endian bytes, in its shortest form */
const integer = (b: Buffer): Buffer => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
  const v = b.subarray(i);
  return der(0x02, v[0] & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
};

const oid = (dotted: string): Buffer => {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return der(0x06, Buffer.from(out));
};

/** UTCTime up to 2049, GeneralizedTime from 2050 (RFC 5280 4.1.2.5), to the second */
const time = (d: Date): Buffer => {
  const iso = d.toISOString();
  const digits = iso.slice(0, 19).replace(/[-T:]/g, "");
  return d.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(`${digits.slice(2)}Z`)) : der(0x18, Buffer.from(`${digits}Z`));
};

/** An IPv4 or IPv6 address as its 4 or 16 bytes */
export const addressBytes = (address: string): Buffer => {
  if (net.isIPv4(address)) return Buffer.from(address.split(".").map(Number));
  if (!net.isIPv6(address)) throw new Error(`not an IP address (${address})`);
  let text = address.toLowerCase();
  // An IPv4 tail (::ffff:10.0.0.1) as two groups
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const b = v4[1].split(".").map(Number);
    text = text.slice(0, -v4[1].length) + `${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
};

const OID = {
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  subjectKeyIdentifier: "2.5.29.14",
  keyUsage: "2.5.29.15",
  subjectAltName: "2.5.29.17",
  basicConstraints: "2.5.29.19",
  authorityKeyIdentifier: "2.5.29.35",
  extKeyUsage: "2.5.29.37",
  nameConstraints: "2.5.29.30",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

export interface SelfSignedOptions {
  /** DNS names; the first is also the subject's common name */
  hostnames: string[];
  /** IP addresses for IP SAN entries */
  addresses?: string[];
  /** Days from `now`; at most 365 */
  days?: number;
  now?: Date;
}

/** The most days a certificate made here is valid: Safari refuses server certificates valid for longer than about 13 months */
export const MAX_CERT_DAYS = 365;
/** How long a local CA made here is valid: three years, renewed (a new CA, trusted again on each device) 60 days before the end */
export const CA_DAYS = 3 * 365;

const pem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n?$/, "\n")}-----END CERTIFICATE-----\n`;

/** The key identifier: SHA-1 of the subjectPublicKey bits (RFC 5280 4.2.1.2, method 1); the uncompressed P-256 point is the last 65 bytes */
const keyIdOf = (spki: Buffer) => createHash("sha1").update(spki.subarray(spki.length - 65)).digest();

const commonName = (cn: string) => seq(set(seq(oid(OID.commonName), utf8(cn))));

/** Subject alternative names: dNSName and iPAddress entries */
const altNames = (hostnames: string[], addresses: string[]) =>
  seq(...hostnames.map((h) => der(0x82, Buffer.from(h, "ascii"))), ...addresses.map((a) => der(0x87, addressBytes(a))));

/**
 * A signed v3 certificate: a random positive serial (70 bits), valid from a
 * minute before `now` until `notAfter` (or `days` days), ecdsa-with-SHA256
 * by `signingKey`.
 */
const certificate = (o: { issuer: Buffer; subject: Buffer; spki: Buffer; extensions: Buffer[]; signingKey: KeyObject; now: Date; days: number; notAfter?: Date }): Buffer => {
  const serial = randomBytes(9);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  const notBefore = new Date(Math.floor(o.now.getTime() / 1000) * 1000 - 60_000);
  const byDays = new Date(notBefore.getTime() + o.days * 86_400_000);
  const notAfter = o.notAfter && o.notAfter.getTime() < byDays.getTime() ? new Date(Math.floor(o.notAfter.getTime() / 1000) * 1000) : byDays;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    o.issuer,
    seq(time(notBefore), time(notAfter)),
    o.subject,
    o.spki,
    explicit(3, seq(...o.extensions))
  );
  return seq(tbs, algorithm, bits(sign("sha256", tbs, { key: o.signingKey, dsaEncoding: "der" })));
};

const checkDays = (days: number, max: number) => {
  if (!Number.isInteger(days) || days < 1 || days > max) throw new Error(`days must be a whole number from 1 to ${max}`);
};

/** The extensions of a server certificate: CA:FALSE, digitalSignature, serverAuth, the names, its key id and its issuer's */
const serverExtensions = (hostnames: string[], addresses: string[], keyId: Buffer, issuerKeyId: Buffer) => [
  extension(OID.basicConstraints, true, seq()),
  extension(OID.keyUsage, true, der(0x03, Buffer.from([0x07, 0x80]))),
  extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
  extension(OID.subjectAltName, false, altNames(hostnames, addresses)),
  extension(OID.subjectKeyIdentifier, false, octets(keyId)),
  extension(OID.authorityKeyIdentifier, false, seq(der(0x80, issuerKeyId))),
];

/**
 * A new ECDSA P-256 key and a self-signed v3 certificate for it: subject CN
 * the first hostname, every hostname and address in the subject alternative
 * names, basicConstraints CA:FALSE, keyUsage digitalSignature, extKeyUsage
 * serverAuth, valid from a minute before `now` for `days` days, a random
 * positive serial, signed with ecdsa-with-SHA256. Both returned as PEM.
 */
export const makeSelfSigned = (options: SelfSignedOptions): { certPem: string; keyPem: string } => {
  const hostnames = options.hostnames;
  const addresses = options.addresses ?? [];
  const days = options.days ?? MAX_CERT_DAYS;
  if (!hostnames.length) throw new Error("a certificate needs at least one hostname");
  checkDays(days, MAX_CERT_DAYS);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyId = keyIdOf(spki);
  const name = commonName(hostnames[0]);
  const cert = certificate({ issuer: name, subject: name, spki, extensions: serverExtensions(hostnames, addresses, keyId, keyId), signingKey: privateKey, now: options.now ?? new Date(), days });
  return { certPem: pem(cert), keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })) };
};

/** The most a CA's common name holds (ub-common-name, RFC 5280) */
const MAX_CN = 64;

/** The local CA's common name: `Activeledger node <hostname> local CA <yyyy-mm-dd>`, the hostname cut to fit 64 characters */
export const caCommonName = (hostname: string, now: Date): string => {
  const head = "Activeledger node ";
  const tail = ` local CA ${now.toISOString().slice(0, 10)}`;
  const room = MAX_CN - head.length - tail.length;
  return `${head}${hostname.length > room ? hostname.slice(0, room) : hostname}${tail}`;
};

/**
 * A new local certificate authority for one node: an ECDSA P-256 key and a
 * self-signed v3 CA certificate, CN `Activeledger node <first hostname> local
 * CA <date>`, basicConstraints CA:TRUE pathLen 0 (critical), keyUsage
 * keyCertSign and cRLSign (critical), extKeyUsage serverAuth (clients that
 * read it on a CA limit what it signs to TLS servers), a key identifier, and
 * critical name constraints: permitted dNSName subtrees for each hostname (the
 * name and the names under it) and permitted iPAddress entries for each
 * address (that one address); with no address, every IPv4 and IPv6 address is
 * excluded, so an address cannot be signed at all. Valid `days` (default 3
 * years) from a minute before `now`. Both returned as PEM.
 */
export const makeLocalCa = (options: SelfSignedOptions): { certPem: string; keyPem: string } => {
  const hostnames = options.hostnames;
  const addresses = options.addresses ?? [];
  const days = options.days ?? CA_DAYS;
  if (!hostnames.length) throw new Error("a local CA needs at least one hostname");
  checkDays(days, CA_DAYS);
  const now = options.now ?? new Date();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyId = keyIdOf(spki);
  const name = commonName(caCommonName(hostnames[0], now));
  const permitted = [
    ...hostnames.map((h) => seq(der(0x82, Buffer.from(h, "ascii")))),
    ...addresses.map((a) => {
      const b = addressBytes(a);
      return seq(der(0x87, Buffer.concat([b, Buffer.alloc(b.length, 0xff)])));
    }),
  ];
  // Constraints bind only the name forms they name: with no address, both address families are excluded outright
  const excluded = addresses.length ? [] : [seq(der(0x87, Buffer.alloc(8))), seq(der(0x87, Buffer.alloc(32)))];
  const constraints = seq(der(0xa0, Buffer.concat(permitted)), ...(excluded.length ? [der(0xa1, Buffer.concat(excluded))] : []));
  const extensions = [
    extension(OID.basicConstraints, true, seq(bool(true), integer(Buffer.from([0])))),
    extension(OID.keyUsage, true, der(0x03, Buffer.from([0x01, 0x06]))),
    extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
    extension(OID.nameConstraints, true, constraints),
    extension(OID.subjectKeyIdentifier, false, octets(keyId)),
  ];
  const cert = certificate({ issuer: name, subject: name, spki, extensions, signingKey: privateKey, now, days });
  return { certPem: pem(cert), keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })) };
};

export interface LeafOptions extends SelfSignedOptions {
  /** The CA's certificate and key, PEM */
  caCertPem: string;
  caKeyPem: string;
}

/**
 * A new ECDSA P-256 key and a server certificate for it signed by the local
 * CA: subject CN the first hostname, the issuer the CA's subject, the names in
 * the subject alternative names, CA:FALSE, digitalSignature, serverAuth, its
 * own key id and the CA's as authority key id; valid `days` (at most 365) but
 * never past the CA's own end. The names are not checked against the CA's
 * constraints here: a client does that.
 */
export const makeLeaf = (options: LeafOptions): { certPem: string; keyPem: string } => {
  const hostnames = options.hostnames;
  const addresses = options.addresses ?? [];
  const days = options.days ?? MAX_CERT_DAYS;
  if (!hostnames.length) throw new Error("a certificate needs at least one hostname");
  checkDays(days, MAX_CERT_DAYS);
  const ca = new X509Certificate(options.caCertPem);
  const caKey = createPrivateKey(options.caKeyPem);
  if (!ca.ca || !ca.checkPrivateKey(caKey)) throw new Error("the CA certificate and key do not belong together, or it is not a CA");
  const caSpki = ca.publicKey.export({ type: "spki", format: "der" });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const cert = certificate({
    issuer: subjectOf(ca.raw),
    subject: commonName(hostnames[0]),
    spki,
    extensions: serverExtensions(hostnames, addresses, keyIdOf(spki), keyIdOf(caSpki)),
    signingKey: caKey,
    now: options.now ?? new Date(),
    days,
    notAfter: new Date(ca.validTo),
  });
  return { certPem: pem(cert), keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })) };
};

/* A minimal DER reader: enough to take the subject and the name constraints out of a certificate made here */

interface Tlv {
  tag: number;
  /** The whole element, from its tag */
  start: number;
  /** Where its content starts and ends */
  body: number;
  end: number;
}

const readTlv = (b: Buffer, at: number): Tlv => {
  if (at + 2 > b.length) throw new Error("DER: truncated");
  const tag = b[at];
  let n = b[at + 1];
  let body = at + 2;
  if (n & 0x80) {
    const count = n & 0x7f;
    if (count < 1 || count > 3 || body + count > b.length) throw new Error("DER: bad length");
    n = 0;
    for (let i = 0; i < count; i++) n = n * 256 + b[body + i];
    body += count;
  }
  if (body + n > b.length) throw new Error("DER: truncated");
  return { tag, start: at, body, end: body + n };
};

/** The elements inside a constructed element */
const children = (b: Buffer, t: Tlv): Tlv[] => {
  const out: Tlv[] = [];
  for (let at = t.body; at < t.end; ) {
    const c = readTlv(b, at);
    out.push(c);
    at = c.end;
  }
  return out;
};

/** The fields of a certificate's tbsCertificate, from its DER */
const tbsFields = (cert: Buffer): Tlv[] => children(cert, children(cert, readTlv(cert, 0))[0]);

/** The subject Name of a certificate, as its DER bytes (the issuer of what it signs) */
export const subjectOf = (cert: Buffer): Buffer => {
  const f = tbsFields(cert);
  // version [0], serial, signature algorithm, issuer, validity, subject
  const i = f[0].tag === 0xa0 ? 5 : 4;
  return cert.subarray(f[i].start, f[i].end);
};

export interface NameConstraints {
  /** Permitted dNSName subtrees */
  dns: string[];
  /** Permitted iPAddress entries, as address and mask bytes */
  ip: { address: Buffer; mask: Buffer }[];
  /** Excluded iPAddress entries */
  excludedIp: { address: Buffer; mask: Buffer }[];
}

/** The name constraints of a CA certificate (PEM), or undefined when it has none */
export const nameConstraintsOf = (certPem: string): NameConstraints | undefined => {
  const cert = new X509Certificate(certPem).raw;
  const extensionsField = tbsFields(cert).find((t) => t.tag === 0xa3);
  if (!extensionsField) return undefined;
  const target = oid(OID.nameConstraints);
  for (const e of children(cert, children(cert, extensionsField)[0])) {
    const parts = children(cert, e);
    if (!cert.subarray(parts[0].start, parts[0].end).equals(target)) continue;
    const value = parts[parts.length - 1];
    const nc = readTlv(cert, value.body);
    const out: NameConstraints = { dns: [], ip: [], excludedIp: [] };
    for (const subtrees of children(cert, nc)) {
      for (const subtree of children(cert, subtrees)) {
        const base = children(cert, subtree)[0];
        const bytes = cert.subarray(base.body, base.end);
        if (base.tag === 0x82 && subtrees.tag === 0xa0) out.dns.push(bytes.toString("ascii"));
        if (base.tag === 0x87) {
          const half = bytes.length / 2;
          (subtrees.tag === 0xa0 ? out.ip : out.excludedIp).push({ address: Buffer.from(bytes.subarray(0, half)), mask: Buffer.from(bytes.subarray(half)) });
        }
      }
    }
    return out;
  }
  return undefined;
};

/** True when a CA's constraints permit every hostname (the name itself or one under it) and every address */
export const constraintsPermit = (nc: NameConstraints, hostnames: string[], addresses: string[]): boolean => {
  const inRange = (a: Buffer, r: { address: Buffer; mask: Buffer }) => a.length === r.address.length && a.every((x, i) => (x & r.mask[i]) === (r.address[i] & r.mask[i]));
  return (
    hostnames.every((h) => nc.dns.some((d) => h === d || h.endsWith(`.${d}`))) &&
    addresses.every((a) => {
      const b = addressBytes(a);
      return nc.ip.some((r) => inRange(b, r)) && !nc.excludedIp.some((r) => inRange(b, r));
    })
  );
};

/** A PEM certificate as DER */
export const certDer = (certPem: string): Buffer => new X509Certificate(certPem).raw;

/** SHA-256 of the certificate's DER, upper-case colon hex: what a browser's certificate details show */
export const certFingerprint = (certPem: string): string => new X509Certificate(certPem).fingerprint256;
