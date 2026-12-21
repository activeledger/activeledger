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

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "crypto";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { Signer } from "./config";

/**
 * The signed catalog of releases. One Ed25519 signature covers the whole
 * catalog without its `signatures` field, so each entry's version, target
 * and integrity are signed together; a threshold of the signers pinned in
 * the updater's config must sign it.
 */
export interface CatalogEntry {
  component: string;
  /** npm-package (engine, agent) or external (a component the operator's profile declares) */
  kind: "npm-package" | "external";
  version: string;
  /** Platform and Node major, such as linux-x64-node24, or the image name */
  target: string;
  /** npm integrity of the tarball: sha512-<base64> */
  integrity?: string;
  /** When this entry may be installed from and until (ISO times); the catalog's own expiry also applies */
  validFrom?: string;
  validUntil?: string;
  /** npm-package: sha256 (hex) of the npm-shrinkwrap.json inside the tarball; dependencies install from it alone */
  shrinkwrap?: string;
  /** For an external component: the https link and the sha256 of its bytes */
  url?: string;
  sha256?: string;
  /** The lowest build the release runs at */
  minBuild?: number;
  /** The highest build the release runs at */
  maxBuild?: number;
  notes: string;
}

export interface Catalog {
  schemaVersion: 0;
  sequence: number;
  issuedAt: string;
  expiresAt: string;
  revoked: { component: string; version: string }[];
  entries: CatalogEntry[];
  signatures: { signer: string; sig: string }[];
}

export const CATALOG_DOMAIN = "activeledger-catalog-v0\n";
/** Skew allowed for `issuedAt` in the future */
const SKEW_MS = 5 * 60_000;
const MAX_ENTRIES = 256;

export type CatalogCode = "SHAPE" | "SIGNATURE" | "THRESHOLD" | "NOT_YET" | "EXPIRED" | "SEQUENCE";

export class CatalogError extends Error {
  constructor(
    public code: CatalogCode | EntryCode,
    message: string
  ) {
    super(message);
  }
}

// ---- versions

const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?$/;

export const isVersion = (v: unknown): v is string => typeof v === "string" && VERSION.test(v);

/** Compares two x.y.z[-pre] versions; a pre-release sorts below its release */
export const compareVersions = (a: string, b: string): number => {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) throw new Error(`not a version (${!x ? a : b})`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return Math.sign(d);
  }
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  const p = x[4].split(".");
  const q = y[4].split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const n = /^\d+$/.test(p[i]) && /^\d+$/.test(q[i]) ? Number(p[i]) - Number(q[i]) : p[i] < q[i] ? -1 : p[i] > q[i] ? 1 : 0;
    if (n) return Math.sign(n);
  }
  return 0;
};

// ---- signing

/** The bytes a catalog signature covers */
export const catalogPayload = (catalog: Omit<Catalog, "signatures"> & { signatures?: unknown }): Buffer => {
  const { signatures: _s, ...rest } = catalog;
  return Buffer.from(CATALOG_DOMAIN + ActiveCrypto.canonicalJson(rest), "utf8");
};

export const catalogHash = (catalog: Catalog): string => createHash("sha256").update(catalogPayload(catalog)).digest("hex");

/** Adds (or replaces) one signer's signature; the key is a PEM string and is not kept */
export const signCatalog = (catalog: Catalog, signer: string, privatePem: string): Catalog => {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the catalog signing key must be Ed25519");
  const sig = sign(null, catalogPayload(catalog), key).toString("base64");
  return { ...catalog, signatures: [...(catalog.signatures ?? []).filter((s) => s.signer !== signer), { signer, sig }] };
};

const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

const shapeRefusal = (c: any): string | undefined => {
  if (!c || typeof c !== "object" || Array.isArray(c)) return "the catalog is not an object";
  if (c.schemaVersion !== 0) return "schemaVersion must be 0";
  if (!Number.isSafeInteger(c.sequence) || c.sequence < 1) return "sequence must be a whole number from 1";
  if (!isIso(c.issuedAt) || !isIso(c.expiresAt)) return "issuedAt and expiresAt must be ISO times";
  if (!Array.isArray(c.revoked) || !c.revoked.every((r: any) => typeof r?.component === "string" && typeof r?.version === "string")) return "revoked must list {component, version}";
  if (!Array.isArray(c.entries) || c.entries.length > MAX_ENTRIES) return `entries must be a list of at most ${MAX_ENTRIES}`;
  for (const e of c.entries) {
    if (!e || typeof e.component !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(e.component)) return "an entry has no valid component";
    if (e.kind !== "npm-package" && e.kind !== "external") return `entry ${e.component}: kind must be npm-package or external`;
    if (!isVersion(e.version)) return `entry ${e.component}: version is not x.y.z`;
    if (typeof e.target !== "string" || !e.target || e.target.length > 128) return `entry ${e.component}: target is required`;
    if (e.kind === "npm-package" && !(typeof e.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(e.integrity))) return `entry ${e.component}: integrity must be sha512-<base64>`;
    for (const t of ["validFrom", "validUntil"] as const) if (e[t] !== undefined && (typeof e[t] !== "string" || Number.isNaN(Date.parse(e[t])))) return `entry ${e.component}: ${t} must be an ISO time`;
    if (e.kind === "npm-package" && !(typeof e.shrinkwrap === "string" && /^[0-9a-f]{64}$/.test(e.shrinkwrap))) return `entry ${e.component}: shrinkwrap must be the sha256 (hex) of the package's npm-shrinkwrap.json`;
    if (e.kind === "external" && !(typeof e.sha256 === "string" && /^[0-9a-f]{64}$/.test(e.sha256))) return `entry ${e.component}: sha256 must be 64 hex characters`;
    if (e.url !== undefined && !(typeof e.url === "string" && e.url.startsWith("https://"))) return `entry ${e.component}: url must be https`;
    for (const b of ["minBuild", "maxBuild"]) if (e[b] !== undefined && !Number.isSafeInteger(e[b])) return `entry ${e.component}: ${b} must be a whole number`;
    if (typeof e.notes !== "string" || e.notes.length > 4000) return `entry ${e.component}: notes must be text of at most 4000 characters`;
  }
  if (!Array.isArray(c.signatures) || !c.signatures.every((s: any) => typeof s?.signer === "string" && typeof s?.sig === "string")) return "signatures must list {signer, sig}";
  return undefined;
};

/** Signers whose valid signature the payload carries, counted once each */
export const validSigners = (payload: Buffer, signatures: { signer: string; sig: string }[], pinned: Signer[]): string[] => {
  const ok = new Set<string>();
  for (const s of signatures) {
    const signer = pinned.find((p) => p.id === s.signer);
    if (!signer || ok.has(signer.id)) continue;
    try {
      const key = createPublicKey(signer.publicPem);
      if (key.asymmetricKeyType === "ed25519" && verify(null, payload, key, Buffer.from(s.sig, "base64"))) ok.add(signer.id);
    } catch {
      // a key or signature that cannot be read does not count
    }
  }
  return [...ok];
};

export interface StoredSequence {
  sequence: number;
  hash: string;
}

/**
 * Verifies a catalog: shape, the signature threshold, freshness, and a
 * sequence that only goes up. The same sequence is accepted again only for
 * the same catalog (the same hash). Throws CatalogError.
 */
export const verifyCatalog = (raw: unknown, opts: { signers: Signer[]; threshold: number; now: number; stored?: StoredSequence }): { catalog: Catalog; hash: string; signers: string[] } => {
  const shape = shapeRefusal(raw);
  if (shape) throw new CatalogError("SHAPE", shape);
  const catalog = raw as Catalog;
  const payload = catalogPayload(catalog);
  const signers = validSigners(payload, catalog.signatures, opts.signers);
  if (!signers.length && catalog.signatures.length) throw new CatalogError("SIGNATURE", "no catalog signature verifies against the pinned signers");
  if (signers.length < opts.threshold) throw new CatalogError("THRESHOLD", `the catalog has ${signers.length} valid signatures; ${opts.threshold} are required`);
  if (Date.parse(catalog.issuedAt) > opts.now + SKEW_MS) throw new CatalogError("NOT_YET", "the catalog's issuedAt is in the future");
  if (Date.parse(catalog.expiresAt) <= opts.now) throw new CatalogError("EXPIRED", `the catalog expired at ${catalog.expiresAt}; the operator must publish a new one`);
  const hash = createHash("sha256").update(payload).digest("hex");
  if (opts.stored) {
    if (catalog.sequence < opts.stored.sequence) throw new CatalogError("SEQUENCE", `catalog sequence ${catalog.sequence} is below the stored ${opts.stored.sequence}`);
    if (catalog.sequence === opts.stored.sequence && hash !== opts.stored.hash) throw new CatalogError("SEQUENCE", `a different catalog with the stored sequence ${catalog.sequence}`);
  }
  return { catalog, hash, signers };
};

// ---- entries

export type EntryCode = "NOT_IN_CATALOG" | "EXPIRED" | "NOT_YET" | "REVOKED" | "DOWNGRADE" | "BELOW_MINIMUM" | "WRONG_TARGET" | "BUILD";

export interface EntryCheck {
  component: string;
  target: string;
  installed?: string;
  minVersion?: string;
  currentBuild?: number;
  /** Now, for the entry's own validity times */
  now?: number;
  /** The host allows installing this component with no installed version recorded */
  firstInstall?: boolean;
}

/** The hash a deep link names for an entry: its sha256, or the hex of its sha512 integrity */
export const entryHash = (entry: Pick<CatalogEntry, "sha256" | "integrity">): string =>
  entry.sha256 ?? Buffer.from(String(entry.integrity ?? "").replace(/^sha512-/, ""), "base64").toString("hex");

/** Why an entry may not be installed here, or undefined */
export const entryRefusal = (catalog: Catalog, entry: CatalogEntry, check: EntryCheck): { code: EntryCode; reason: string } | undefined => {
  if (entry.component !== check.component) return { code: "NOT_IN_CATALOG", reason: `the entry is for ${entry.component}, not ${check.component}` };
  if (entry.target !== check.target) return { code: "WRONG_TARGET", reason: `the entry is for ${entry.target}; this node runs ${check.target}` };
  if (catalog.revoked.some((r) => r.component === entry.component && r.version === entry.version)) return { code: "REVOKED", reason: `${entry.component} ${entry.version} is revoked` };
  const now = check.now ?? Date.now();
  if (entry.validUntil && Date.parse(entry.validUntil) <= now) return { code: "EXPIRED", reason: `${entry.version} was valid until ${entry.validUntil}` };
  if (entry.validFrom && Date.parse(entry.validFrom) > now + 60_000) return { code: "NOT_YET", reason: `${entry.version} is valid from ${entry.validFrom}` };
  if (check.installed !== undefined && !isVersion(check.installed)) return { code: "DOWNGRADE", reason: `the installed version (${String(check.installed).slice(0, 40)}) cannot be read as x.y.z` };
  if (check.installed === undefined && !check.firstInstall) return { code: "DOWNGRADE", reason: "no installed version is recorded; list the component in firstInstall on the host for a first install" };
  if (check.installed && compareVersions(entry.version, check.installed) <= 0) {
    return { code: "DOWNGRADE", reason: `${entry.version} is not newer than the installed ${check.installed}` };
  }
  if (check.minVersion && compareVersions(entry.version, check.minVersion) < 0) return { code: "BELOW_MINIMUM", reason: `${entry.version} is below the pinned minimum ${check.minVersion}` };
  if (entry.minBuild !== undefined && check.currentBuild !== undefined && entry.minBuild > check.currentBuild) {
    // A raise is its own approved action that the node performs; an update never raises the build
    return { code: "BUILD", reason: `${entry.version} needs build ${entry.minBuild}; the node runs ${check.currentBuild}, and a build raise is a separate action` };
  }
  return undefined;
};

/** The newest entry this node may install for a component, with the reasons the others were left out */
export const availableUpdate = (catalog: Catalog, check: EntryCheck): { entry?: CatalogEntry; refused: { version: string; code: EntryCode; reason: string }[] } => {
  const refused: { version: string; code: EntryCode; reason: string }[] = [];
  let best: CatalogEntry | undefined;
  for (const e of catalog.entries.filter((x) => x.component === check.component)) {
    const r = entryRefusal(catalog, e, check);
    if (r) {
      refused.push({ version: e.version, ...r });
      continue;
    }
    if (!best || compareVersions(e.version, best.version) > 0) best = e;
  }
  return { entry: best, refused };
};

/** The entry with exactly these fields, the way an approval binds them */
export const findEntry = (catalog: Catalog, ref: { component: string; version: string; target: string; integrity?: string | null; sha256?: string | null }): CatalogEntry | undefined =>
  catalog.entries.find(
    (e) =>
      e.component === ref.component &&
      e.version === ref.version &&
      e.target === ref.target &&
      (e.integrity ?? null) === (ref.integrity ?? null) &&
      (e.sha256 ?? null) === (ref.sha256 ?? null)
  );
