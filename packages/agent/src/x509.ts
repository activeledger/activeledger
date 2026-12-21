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
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign } from "crypto";

/*
 * A self-signed X.509 v3 server certificate made with node's crypto alone: a
 * minimal DER writer, an ECDSA P-256 key and an ecdsa-with-SHA256 signature.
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
  if (!Number.isInteger(days) || days < 1 || days > MAX_CERT_DAYS) throw new Error(`days must be a whole number from 1 to ${MAX_CERT_DAYS}`);
  const now = options.now ?? new Date();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  // The key identifier: SHA-1 of the subjectPublicKey bits (RFC 5280 4.2.1.2, method 1); the uncompressed point is the last 65 bytes
  const keyId = createHash("sha1").update(spki.subarray(spki.length - 65)).digest();
  const serial = randomBytes(9);
  // Positive and not starting with zero: 70 random bits
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const name = seq(set(seq(oid(OID.commonName), utf8(hostnames[0]))));
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  const san = seq(
    ...hostnames.map((h) => der(0x82, Buffer.from(h, "ascii"))),
    ...addresses.map((a) => der(0x87, addressBytes(a)))
  );
  const extensions = seq(
    extension(OID.basicConstraints, true, seq()),
    extension(OID.keyUsage, true, der(0x03, Buffer.from([0x07, 0x80]))),
    extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
    extension(OID.subjectAltName, false, san),
    extension(OID.subjectKeyIdentifier, false, octets(keyId)),
    extension(OID.authorityKeyIdentifier, false, seq(der(0x80, keyId)))
  );
  const notBefore = new Date(Math.floor(now.getTime() / 1000) * 1000 - 60_000);
  const notAfter = new Date(notBefore.getTime() + days * 86_400_000);
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    explicit(3, extensions)
  );
  const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const cert = seq(tbs, algorithm, bits(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n?$/, "\n")}-----END CERTIFICATE-----\n`;
  return { certPem, keyPem: String(privateKey.export({ type: "pkcs8", format: "pem" })) };
};

/** SHA-256 of the certificate's DER, upper-case colon hex: what a browser's certificate details show */
export const certFingerprint = (certPem: string): string => new X509Certificate(certPem).fingerprint256;
