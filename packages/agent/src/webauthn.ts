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

import { KeyObject, createHash, createPublicKey, verify as verifySignature, randomBytes } from "crypto";

/**
 * WebAuthn (passkey) registration and assertion checks with node's own
 * crypto: a minimal CBOR decoder, authenticator data, COSE keys (ES256,
 * EdDSA, RS256), client data, and the signature. Attestation "none" only.
 */

export const b64url = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString("base64url");

/** Base64url text to bytes; anything else (padding, other characters) is refused */
export const fromB64url = (text: unknown, max = 64 * 1024): Buffer => {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length > Math.ceil((max * 4) / 3)) {
    throw new WebAuthnError("not base64url");
  }
  return Buffer.from(text, "base64url");
};

export class WebAuthnError extends Error {}

/**
 * Challenge kinds are told apart by a fixed prefix inside the challenge
 * bytes: a login challenge is the login prefix and 32 random bytes, an
 * approval challenge the approval prefix and the sha256 of its binding, so
 * an assertion made for one kind is never accepted as the other.
 */
export const CHALLENGE_LOGIN = "al-login-v1\n";
export const CHALLENGE_APPROVE = "al-approve-v1\n";

export const loginChallenge = (): string => b64url(Buffer.concat([Buffer.from(CHALLENGE_LOGIN), randomBytes(32)]));

/** The kind a challenge's prefix names, or undefined */
export const challengeKind = (challenge: unknown): "login" | "approve" | undefined => {
  if (typeof challenge !== "string" || challenge.length > 128) return undefined;
  const b = Buffer.from(challenge, "base64url");
  if (b.subarray(0, CHALLENGE_LOGIN.length).toString() === CHALLENGE_LOGIN) return "login";
  if (b.subarray(0, CHALLENGE_APPROVE.length).toString() === CHALLENGE_APPROVE) return "approve";
  return undefined;
};

const fail = (reason: string): never => {
  throw new WebAuthnError(reason);
};

// ---- CBOR (RFC 8949), only what WebAuthn uses: no tags, no floats, no indefinite lengths

const MAX_DEPTH = 8;
const MAX_ITEMS = 256;

/** Decodes one CBOR item at `offset`; maps come back as Map, so integer and text keys stay apart */
export const decodeCborItem = (buf: Buffer, offset = 0, depth = 0): { value: unknown; end: number } => {
  if (depth > MAX_DEPTH) fail("CBOR nested too deep");
  if (offset >= buf.length) fail("CBOR ended early");
  const first = buf[offset];
  const major = first >> 5;
  const info = first & 0x1f;
  let pos = offset + 1;
  const need = (n: number) => {
    if (pos + n > buf.length) fail("CBOR ended early");
  };
  let arg: number;
  if (info < 24) arg = info;
  else if (info === 24) {
    need(1);
    arg = buf[pos];
    pos += 1;
  } else if (info === 25) {
    need(2);
    arg = buf.readUInt16BE(pos);
    pos += 2;
  } else if (info === 26) {
    need(4);
    arg = buf.readUInt32BE(pos);
    pos += 4;
  } else if (info === 27) {
    need(8);
    const big = buf.readBigUInt64BE(pos);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) fail("CBOR integer too large");
    arg = Number(big);
    pos += 8;
  } else {
    return fail("CBOR indefinite length or reserved value");
  }
  switch (major) {
    case 0:
      return { value: arg, end: pos };
    case 1:
      return { value: -1 - arg, end: pos };
    case 2:
      need(arg);
      return { value: Buffer.from(buf.subarray(pos, pos + arg)), end: pos + arg };
    case 3:
      need(arg);
      return { value: buf.subarray(pos, pos + arg).toString("utf8"), end: pos + arg };
    case 4: {
      if (arg > MAX_ITEMS) fail("CBOR array too long");
      const out: unknown[] = [];
      for (let i = 0; i < arg; i++) {
        const item = decodeCborItem(buf, pos, depth + 1);
        out.push(item.value);
        pos = item.end;
      }
      return { value: out, end: pos };
    }
    case 5: {
      if (arg > MAX_ITEMS) fail("CBOR map too long");
      const out = new Map<unknown, unknown>();
      for (let i = 0; i < arg; i++) {
        const key = decodeCborItem(buf, pos, depth + 1);
        if (typeof key.value !== "number" && typeof key.value !== "string") fail("CBOR map key not an integer or text");
        if (out.has(key.value)) fail("CBOR map key repeated");
        const val = decodeCborItem(buf, key.end, depth + 1);
        out.set(key.value, val.value);
        pos = val.end;
      }
      return { value: out, end: pos };
    }
    case 7:
      if (info === 20) return { value: false, end: pos };
      if (info === 21) return { value: true, end: pos };
      if (info === 22) return { value: null, end: pos };
      return fail("CBOR simple value or float not accepted");
    default:
      return fail("CBOR tag not accepted");
  }
};

/** Decodes a whole buffer that holds exactly one CBOR item */
export const decodeCbor = (buf: Buffer): unknown => {
  const { value, end } = decodeCborItem(buf, 0);
  if (end !== buf.length) fail("CBOR has bytes after the item");
  return value;
};

// ---- authenticator data

export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_BE = 0x08;
export const FLAG_BS = 0x10;
export const FLAG_AT = 0x40;
export const FLAG_ED = 0x80;

export interface AuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  up: boolean;
  uv: boolean;
  be: boolean;
  bs: boolean;
  signCount: number;
  attested?: { aaguid: Buffer; credentialId: Buffer; publicKey: Map<unknown, unknown> };
}

export const parseAuthenticatorData = (data: Buffer): AuthenticatorData => {
  if (data.length < 37) fail("authenticator data too short");
  const flags = data[32];
  const out: AuthenticatorData = {
    rpIdHash: Buffer.from(data.subarray(0, 32)),
    flags,
    up: !!(flags & FLAG_UP),
    uv: !!(flags & FLAG_UV),
    be: !!(flags & FLAG_BE),
    bs: !!(flags & FLAG_BS),
    signCount: data.readUInt32BE(33),
  };
  let pos = 37;
  if (flags & FLAG_AT) {
    if (data.length < pos + 18) fail("attested credential data too short");
    const aaguid = Buffer.from(data.subarray(pos, pos + 16));
    const idLength = data.readUInt16BE(pos + 16);
    pos += 18;
    if (idLength < 16 || idLength > 1023 || data.length < pos + idLength) fail("credential id length not accepted");
    const credentialId = Buffer.from(data.subarray(pos, pos + idLength));
    pos += idLength;
    const key = decodeCborItem(data, pos);
    if (!(key.value instanceof Map)) fail("credential public key is not a COSE map");
    pos = key.end;
    out.attested = { aaguid, credentialId, publicKey: key.value as Map<unknown, unknown> };
  }
  if (flags & FLAG_ED) {
    const ext = decodeCborItem(data, pos);
    if (!(ext.value instanceof Map)) fail("extensions are not a map");
    pos = ext.end;
  }
  if (pos !== data.length) fail("authenticator data has bytes after its fields");
  if (out.bs && !out.be) fail("backed up but not backup eligible");
  return out;
};

// ---- COSE keys

export const ALG_ES256 = -7;
export const ALG_EDDSA = -8;
export const ALG_RS256 = -257;
export const ACCEPTED_ALGS = [ALG_EDDSA, ALG_ES256, ALG_RS256];

const bytesOf = (key: Map<unknown, unknown>, label: number, length?: number): Buffer => {
  const v = key.get(label);
  if (!Buffer.isBuffer(v) || (length !== undefined && v.length !== length)) fail(`COSE key parameter ${label} not accepted`);
  return v as Buffer;
};

/** A COSE public key as a node KeyObject and SPKI PEM, for ES256 (P-256), EdDSA (Ed25519) and RS256 only */
export const coseToPublicKey = (key: Map<unknown, unknown>): { alg: number; key: KeyObject; spkiPem: string } => {
  const kty = key.get(1);
  const alg = key.get(3);
  let jwk: any;
  if (kty === 2 && alg === ALG_ES256) {
    if (key.get(-1) !== 1) fail("EC key is not P-256");
    jwk = { kty: "EC", crv: "P-256", x: b64url(bytesOf(key, -2, 32)), y: b64url(bytesOf(key, -3, 32)) };
  } else if (kty === 1 && alg === ALG_EDDSA) {
    if (key.get(-1) !== 6) fail("OKP key is not Ed25519");
    jwk = { kty: "OKP", crv: "Ed25519", x: b64url(bytesOf(key, -2, 32)) };
  } else if (kty === 3 && alg === ALG_RS256) {
    const n = bytesOf(key, -1);
    const e = bytesOf(key, -2);
    // The modulus 2048 to 4096 bits (leading zero bytes not counted); the exponent odd and at least 3
    const bits = BigInt(`0x${n.toString("hex") || "0"}`).toString(2).length;
    if (bits < 2048 || bits > 4096) fail("RSA key size not accepted");
    const exponent = e.length && e.length <= 8 ? BigInt(`0x${e.toString("hex")}`) : 0n;
    if (exponent < 3n || exponent % 2n === 0n) fail("RSA exponent not accepted");
    jwk = { kty: "RSA", n: b64url(n), e: b64url(e) };
  } else {
    return fail("key type or algorithm not accepted (ES256, EdDSA or RS256)");
  }
  let keyObject: KeyObject;
  try {
    keyObject = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return fail("public key does not parse");
  }
  return { alg: alg as number, key: keyObject, spkiPem: String(keyObject.export({ type: "spki", format: "pem" })).trim() };
};

/** Checks a signature made with the credential's algorithm */
export const verifyWithAlg = (alg: number, publicPem: string, data: Buffer, signature: Buffer): boolean => {
  try {
    const key = createPublicKey(publicPem);
    if (alg === ALG_ES256) return verifySignature("sha256", data, { key, dsaEncoding: "der" }, signature);
    if (alg === ALG_EDDSA) return verifySignature(null, data, key, signature);
    if (alg === ALG_RS256) return verifySignature("sha256", data, key, signature);
  } catch {
    return false;
  }
  return false;
};

// ---- client data

export interface Expected {
  /** base64url, as issued */
  challenge: string;
  rpId: string;
  origins: string[];
}

const checkClientData = (raw: Buffer, type: "webauthn.create" | "webauthn.get", expected: Expected): void => {
  let c: any;
  try {
    c = JSON.parse(raw.toString("utf8"));
  } catch {
    return fail("client data is not JSON");
  }
  if (!c || typeof c !== "object") fail("client data is not an object");
  if (c.type !== type) fail("client data type is wrong");
  if (typeof c.challenge !== "string" || c.challenge !== expected.challenge) fail("challenge does not match");
  if (typeof c.origin !== "string" || !expected.origins.includes(c.origin)) fail("origin not allowed");
  if (c.crossOrigin === true) fail("cross-origin request");
  if (c.topOrigin !== undefined) fail("top origin set");
};

/** The challenge a client data JSON names, read before the checks so the issued challenge can be found */
export const clientDataChallenge = (clientDataJSON: unknown): string | undefined => {
  try {
    const c = JSON.parse(fromB64url(clientDataJSON).toString("utf8"));
    return typeof c?.challenge === "string" && c.challenge.length <= 128 ? c.challenge : undefined;
  } catch {
    return undefined;
  }
};

const rpIdHash = (rpId: string) => createHash("sha256").update(rpId, "utf8").digest();

/** The parts of a PublicKeyCredential the page sends, base64url-encoded */
export interface RegistrationResponse {
  id: string;
  rawId?: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string };
}

export interface AssertionResponse {
  id: string;
  rawId?: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string | null };
}

export interface RegisteredCredential {
  credentialId: string;
  publicPem: string;
  alg: number;
  signCount: number;
  backupEligible: boolean;
  backedUp: boolean;
}

/**
 * A new credential (navigator.credentials.create). Requires attestation
 * "none", user presence and user verification, the rp id hash, the issued
 * challenge, an allowed origin, and a key type the agent accepts.
 */
export const verifyRegistration = (body: RegistrationResponse, expected: Expected): RegisteredCredential => {
  if (!body || body.type !== "public-key" || !body.response) fail("not a public-key credential");
  const clientDataJSON = fromB64url(body.response.clientDataJSON);
  checkClientData(clientDataJSON, "webauthn.create", expected);
  const att = decodeCbor(fromB64url(body.response.attestationObject));
  if (!(att instanceof Map)) return fail("attestation object is not a map");
  if (att.get("fmt") !== "none") fail("attestation format not accepted (none only)");
  const stmt = att.get("attStmt");
  if (!(stmt instanceof Map) || stmt.size !== 0) fail("attestation statement must be empty for none");
  const authData = att.get("authData");
  if (!Buffer.isBuffer(authData)) return fail("authenticator data missing");
  const ad = parseAuthenticatorData(authData);
  if (!ad.rpIdHash.equals(rpIdHash(expected.rpId))) fail("rp id hash does not match");
  if (!ad.up) fail("user presence flag not set");
  if (!ad.uv) fail("user verification flag not set");
  if (!ad.attested) return fail("no attested credential data");
  const credentialId = b64url(ad.attested.credentialId);
  if (body.id !== credentialId || (body.rawId !== undefined && body.rawId !== credentialId)) fail("credential id does not match");
  const key = coseToPublicKey(ad.attested.publicKey);
  return { credentialId, publicPem: key.spkiPem, alg: key.alg, signCount: ad.signCount, backupEligible: ad.be, backedUp: ad.bs };
};

/**
 * An assertion (navigator.credentials.get) by a stored credential. Requires
 * user presence and user verification, the rp id hash, the issued challenge,
 * an allowed origin, a valid signature over authenticator data and the
 * client data hash, and a signature counter above the stored one unless
 * both are zero. Returns the new counter and backup state.
 */
export const verifyAssertion = (
  body: AssertionResponse,
  expected: Expected,
  credential: { credentialId: string; publicPem: string; alg: number; signCount: number; userHandle?: string }
): { signCount: number; backedUp: boolean } => {
  if (!body || body.type !== "public-key" || !body.response) fail("not a public-key credential");
  if (body.id !== credential.credentialId || (body.rawId !== undefined && body.rawId !== credential.credentialId)) fail("credential id does not match");
  const clientDataJSON = fromB64url(body.response.clientDataJSON);
  checkClientData(clientDataJSON, "webauthn.get", expected);
  const authData = fromB64url(body.response.authenticatorData);
  const ad = parseAuthenticatorData(authData);
  if (ad.attested) fail("attested credential data in an assertion");
  if (!ad.rpIdHash.equals(rpIdHash(expected.rpId))) fail("rp id hash does not match");
  if (!ad.up) fail("user presence flag not set");
  if (!ad.uv) fail("user verification flag not set");
  const userHandle = body.response.userHandle;
  if (userHandle !== undefined && userHandle !== null && credential.userHandle !== undefined && userHandle !== credential.userHandle) {
    fail("user handle does not match");
  }
  const signed = Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]);
  if (!verifyWithAlg(credential.alg, credential.publicPem, signed, fromB64url(body.response.signature))) fail("signature does not verify");
  if ((ad.signCount !== 0 || credential.signCount !== 0) && ad.signCount <= credential.signCount) fail("signature counter did not increase");
  return { signCount: ad.signCount, backedUp: ad.bs };
};
