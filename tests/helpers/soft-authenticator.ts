/**
 * A software WebAuthn authenticator for tests: a CBOR encoder, COSE keys,
 * "none" attestation (create) and assertions (get), with overrides to make
 * each kind of bad answer. Used by tests/agent-passkeys.test.ts and the
 * updater end to end test (tests/network/updater-e2e.ts).
 */
import { KeyObject, createHash, generateKeyPairSync, randomBytes, sign } from "crypto";

// ---- a software authenticator: CBOR encoder, COSE keys, "none" attestation and assertions

const head = (major: number, n: number): Buffer => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
};
export const cbor = (v: unknown): Buffer => {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v === true) return Buffer.from([0xf5]);
  if (v === false) return Buffer.from([0xf4]);
  return Buffer.from([0xf6]);
};

export type Alg = "es256" | "eddsa" | "rs256";
export const b64u = (b: Buffer) => b.toString("base64url");

export interface Overrides {
  origin?: string;
  rpId?: string;
  type?: string;
  challenge?: string;
  up?: boolean;
  uv?: boolean;
  crossOrigin?: boolean;
  fmt?: string;
  count?: number;
  badSignature?: boolean;
}

export class SoftAuthenticator {
  public readonly id = randomBytes(32);
  public count = 0;
  public userHandle?: string;
  private priv: KeyObject;
  private pub: KeyObject;
  constructor(public alg: Alg = "es256", public origin = "https://node.example", public rpId = "node.example") {
    const pair =
      alg === "es256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : alg === "eddsa" ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.priv = pair.privateKey;
    this.pub = pair.publicKey;
  }
  private cose(): Map<number, unknown> {
    const j: any = this.pub.export({ format: "jwk" });
    const B = (x: string) => Buffer.from(x, "base64url");
    if (this.alg === "es256") return new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, B(j.x)], [-3, B(j.y)]]);
    if (this.alg === "eddsa") return new Map<number, unknown>([[1, 1], [3, -8], [-1, 6], [-2, B(j.x)]]);
    return new Map<number, unknown>([[1, 3], [3, -257], [-1, B(j.n)], [-2, B(j.e)]]);
  }
  private authData(o: Overrides, attested: boolean): Buffer {
    const flags = (o.up === false ? 0 : 0x01) | (o.uv === false ? 0 : 0x04) | (attested ? 0x40 : 0);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(o.count ?? this.count);
    const parts = [createHash("sha256").update(o.rpId ?? this.rpId).digest(), Buffer.from([flags]), count];
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(this.id.length);
      parts.push(Buffer.alloc(16), len, this.id, cbor(this.cose()));
    }
    return Buffer.concat(parts);
  }
  private clientData(type: string, challenge: string, o: Overrides): Buffer {
    return Buffer.from(JSON.stringify({ type: o.type ?? type, challenge: o.challenge ?? challenge, origin: o.origin ?? this.origin, crossOrigin: o.crossOrigin ?? false }));
  }
  create(options: any, o: Overrides = {}) {
    this.userHandle = options.user?.id;
    const attestationObject = cbor(new Map<string, unknown>([["fmt", o.fmt ?? "none"], ["attStmt", new Map()], ["authData", this.authData(o, true)]]));
    return { id: b64u(this.id), rawId: b64u(this.id), type: "public-key", response: { clientDataJSON: b64u(this.clientData("webauthn.create", options.challenge, o)), attestationObject: b64u(attestationObject) } };
  }
  get(options: any, o: Overrides = {}) {
    if (o.count === undefined) this.count++;
    const authData = this.authData(o, false);
    const clientData = this.clientData("webauthn.get", options.challenge, o);
    const data = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    let sig = this.alg === "es256" ? sign("sha256", data, { key: this.priv, dsaEncoding: "der" }) : sign(this.alg === "eddsa" ? null : "sha256", data, this.priv);
    if (o.badSignature) sig = Buffer.from(sig.map((b, i) => (i === sig.length - 1 ? b ^ 1 : b)));
    return {
      id: b64u(this.id),
      rawId: b64u(this.id),
      type: "public-key",
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig), userHandle: this.userHandle ?? null },
    };
  }
}

