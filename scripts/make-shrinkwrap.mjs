#!/usr/bin/env node
/**
 * Makes the npm-shrinkwrap.json an engine or agent release ships, and prints
 * its sha256 for the signed catalog entry.
 *
 * The updater (activeupdate) installs @activeledger/activeledger and
 * @activeledger/activeagent only from the npm-shrinkwrap.json inside the
 * release tarball: its sha256 must equal the catalog entry's `shrinkwrap`,
 * and every dependency in it must come from the updater's registry over
 * https with a sha512 integrity, so `npm ci --ignore-scripts` verifies
 * every byte it installs.
 *
 * The workspace's own package-lock.json already pins every third-party
 * package (resolved and integrity). What it cannot say is where the
 * workspace siblings (@activeledger/activecrypto and the rest) come from:
 * in the workspace they are links. Here each sibling is resolved to its
 * registry tarball by exact version, with the sha512 of the tarball npm
 * pack made for it (`--packed`, a folder of `npm pack` output). npm pack is
 * reproducible, so the tarball npm publish uploads has the same bytes; check
 * after publishing with --verify.
 *
 * Production dependencies are what `npm ci --omit=dev` installs. The
 * package's devDependencies are written too, marked "dev": true: npm ci
 * checks the lockfile against every dependency the package.json lists and
 * asks the registry for any it lacks, even when it will not install them.
 * A dependency the lockfile resolves outside the registry (a git
 * URL) is refused, unless `--packed` holds a tarball for it by name and
 * version, which is then pinned like a sibling (the release holder must
 * publish that tarball to the registry too).
 *
 *   node scripts/make-shrinkwrap.mjs --package packages/agent --packed <dir> [--registry https://registry.npmjs.org] [--out <file>]
 *   node scripts/make-shrinkwrap.mjs --verify packages/agent/npm-shrinkwrap.json [--registry https://registry.npmjs.org]
 *
 * Without --out the file is written into the package folder. The sha256
 * (hex) is printed on stdout as `<sha256>  <file>`.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join, relative, resolve } from "path";
import { pathToFileURL } from "url";

const NPMJS = "https://registry.npmjs.org/";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** The file name npm pack gives a package: @scope/name -> scope-name-<version>.tgz */
export const packedName = (name, version) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

/** The registry URL of a package's tarball, as npm publish puts it */
export const tarballUrl = (registry, name, version) => `${registry.replace(/\/+$/, "")}/${name}/-/${name.split("/").pop()}-${version}.tgz`;

export const integrityOf = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** Where node finds `name` from the lockfile location `from`: the nearest node_modules above it */
const resolveIn = (packages, from, name) => {
  let base = from;
  for (;;) {
    const at = `${base ? `${base}/` : ""}node_modules/${name}`;
    if (packages[at]) return at;
    if (!base) return undefined;
    const i = base.lastIndexOf("/node_modules/");
    base = i < 0 ? "" : base.slice(0, i);
  }
};

const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

/**
 * Builds the shrinkwrap for one workspace package. Returns the JSON text,
 * its sha256, and the dependencies pinned from `packed` instead of the lockfile.
 */
export const makeShrinkwrap = ({ root, packageDir, packed, registry = NPMJS }) => {
  const base = registry.replace(/\/+$/, "") + "/";
  if (!base.startsWith("https://")) throw new Error(`the registry must be https (${registry})`);
  const lock = readJson(join(root, "package-lock.json"));
  if (!(lock.lockfileVersion >= 2) || !lock.packages) throw new Error("package-lock.json must be lockfileVersion 2 or later");
  const packages = lock.packages;
  const selfKey = relative(resolve(root), resolve(packageDir)).split("\\").join("/");
  const self = packages[selfKey];
  if (!self || !self.name) throw new Error(`${packageDir} is not a workspace package in package-lock.json`);
  const manifest = readJson(join(packageDir, "package.json"));
  if (manifest.name !== self.name || manifest.version !== self.version) {
    throw new Error(`package-lock.json has ${self.name}@${self.version} for ${selfKey}; package.json says ${manifest.name}@${manifest.version}; run npm install first`);
  }

  // A link in node_modules stands for the workspace folder it points at
  const nodeOf = (key) => (packages[key]?.link ? packages[key].resolved : key);
  // A workspace package is what a link points at; anything under its node_modules is an ordinary package
  const workspaceDirs = new Set(Object.values(packages).filter((e) => e.link).map((e) => e.resolved));
  const isSibling = (key) => workspaceDirs.has(key);
  const fromPacked = (name, version) => {
    const file = packed ? join(packed, packedName(name, version)) : undefined;
    return file && existsSync(file) ? integrityOf(readFileSync(file)) : undefined;
  };

  /** The production edges of a node: [name, spec, optional] */
  const edgesOf = (key) => {
    const e = packages[key];
    const out = [];
    for (const [n, spec] of Object.entries(e.dependencies ?? {})) out.push([n, spec, false]);
    for (const [n, spec] of Object.entries(e.optionalDependencies ?? {})) out.push([n, spec, true]);
    // npm installs peers that are not optional
    if (!isSibling(key)) for (const [n, spec] of Object.entries(e.peerDependencies ?? {})) if (!e.peerDependenciesMeta?.[n]?.optional) out.push([n, spec, false]);
    return out;
  };

  // Placement: each package as high as it resolves correctly, as npm hoists.
  // Production first, then the package's devDependencies: npm ci checks the
  // lockfile against every dependency package.json lists, dev ones too, even
  // with --omit=dev, and would ask the registry for any it lacks. They are
  // written with "dev": true and never installed.
  const placed = new Map([["", selfKey]]);
  const edges = [];
  const lookup = (from, name) => {
    let b = from;
    for (;;) {
      const at = `${b ? `${b}/` : ""}node_modules/${name}`;
      if (placed.has(at)) return at;
      if (!b) return undefined;
      const i = b.lastIndexOf("/node_modules/");
      b = i < 0 ? "" : b.slice(0, i);
    }
  };
  /** Places everything reachable from the root's `rootEdges`; returns the packages reached, and those reached without an optional edge */
  const walk = (rootEdges) => {
    const reached = new Set();
    const required = new Set();
    const queue = [["", selfKey, true, rootEdges]];
    while (queue.length) {
      const [where, key, req, own] = queue.shift();
      for (const [name, spec, optional] of own ?? edgesOf(key)) {
        const found = resolveIn(packages, key, name);
        if (!found) {
          if (optional) continue;
          throw new Error(`${key} needs ${name}, which package-lock.json does not have; run npm install`);
        }
        const target = nodeOf(found);
        const top = `node_modules/${name}`;
        const near = `${where ? `${where}/` : ""}node_modules/${name}`;
        const seen = lookup(where, name);
        let at;
        if (placed.get(top) === target || (!placed.has(top) && seen === undefined)) at = top;
        else if (seen && placed.get(seen) === target) at = seen;
        else if (!placed.has(near)) at = near;
        else throw new Error(`cannot place ${name} for ${where || "the package"}: ${near} holds another version`);
        edges.push([where, name, target]);
        placed.set(at, target);
        const nowRequired = req && !optional;
        if (!reached.has(target) || (nowRequired && !required.has(target))) {
          reached.add(target);
          if (nowRequired) required.add(target);
          queue.push([at, target, nowRequired]);
        }
      }
    }
    return { reached, required };
  };
  const prod = walk(edgesOf(selfKey));
  const dev = walk(Object.entries(self.devDependencies ?? {}).map(([n, spec]) => [n, spec, false]));
  // Every edge resolves, from where its parent sits, to the package the lockfile resolved
  for (const [where, name, target] of edges) {
    const got = lookup(where, name);
    if (!got || placed.get(got) !== target) throw new Error(`${name} from ${where || "the package"} would resolve to ${got ? placed.get(got) : "nothing"}, not ${target}`);
  }

  const substituted = [];
  const out = {};
  const exactSpecs = new Map();
  for (const [at, key] of placed) {
    if (at === "") continue;
    const e = packages[key];
    const name = at.slice(at.lastIndexOf("node_modules/") + "node_modules/".length);
    let entry;
    if (isSibling(key)) {
      const integrity = fromPacked(e.name, e.version);
      if (!integrity) throw new Error(`no packed tarball for ${e.name}@${e.version} in ${packed ?? "(no --packed folder)"}; run npm pack for it first`);
      entry = { version: e.version, resolved: tarballUrl(base, e.name, e.version), integrity };
      for (const k of ["license", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bin", "engines", "os", "cpu"]) if (e[k] !== undefined) entry[k] = e[k];
    } else {
      entry = { ...e };
      for (const k of ["dev", "devOptional", "peer", "optional", "extraneous", "inBundle", "link"]) delete entry[k];
      const realName = e.name ?? name;
      if (typeof e.resolved === "string" && e.resolved.startsWith(NPMJS) && /^sha512-/.test(e.integrity ?? "")) {
        entry.resolved = base + e.resolved.slice(NPMJS.length);
      } else {
        const integrity = fromPacked(realName, e.version);
        if (!integrity) throw new Error(`${name}@${e.version} resolves to ${e.resolved ?? "nothing"}, not the registry; the updater installs only registry packages with a sha512 integrity. Publish it to the registry, or give its npm pack tarball in --packed`);
        entry.resolved = tarballUrl(base, realName, e.version);
        entry.integrity = integrity;
        exactSpecs.set(key, e.version);
        substituted.push(`${realName}@${e.version} (was ${e.resolved})`);
      }
    }
    if (!prod.reached.has(key)) {
      entry.dev = true;
      if (!dev.required.has(key)) entry.optional = true;
    } else if (!prod.required.has(key)) entry.optional = true;
    out[at] = entry;
  }
  // A dependency pinned from --packed is named by its exact version where it was a URL
  const pinSpecs = (deps, from) => {
    if (!deps) return deps;
    const copy = { ...deps };
    for (const n of Object.keys(copy)) {
      const found = resolveIn(packages, from, n);
      if (found && exactSpecs.has(nodeOf(found))) copy[n] = exactSpecs.get(nodeOf(found));
    }
    return copy;
  };
  for (const [at, key] of placed) {
    if (at === "" || !out[at]) continue;
    out[at].dependencies = pinSpecs(out[at].dependencies, key);
    if (!out[at].dependencies) delete out[at].dependencies;
  }

  const rootEntry = { name: self.name, version: self.version };
  for (const k of ["license", "dependencies", "optionalDependencies", "peerDependencies", "devDependencies", "bin", "engines"]) if (self[k] !== undefined) rootEntry[k] = self[k];
  const sorted = { "": rootEntry, ...sortKeys(out) };
  const doc = { name: self.name, version: self.version, lockfileVersion: 3, requires: true, packages: sorted };
  const json = JSON.stringify(doc, null, 2) + "\n";
  const devCount = Object.values(out).filter((e) => e.dev).length;
  return { json, sha256: createHash("sha256").update(json).digest("hex"), substituted, count: Object.keys(out).length - devCount, devCount };
};

/**
 * After publishing: every @activeledger entry of a shrinkwrap must have the
 * integrity the registry serves. Returns the mismatches.
 */
export const verifyShrinkwrap = async ({ file, registry = NPMJS, fetchJson = defaultFetchJson }) => {
  const doc = readJson(file);
  const problems = [];
  for (const [at, e] of Object.entries(doc.packages ?? {})) {
    if (!at || !String(e.resolved ?? "").includes("/@activeledger/")) continue;
    const name = at.slice(at.lastIndexOf("node_modules/") + "node_modules/".length);
    let meta;
    try {
      meta = await fetchJson(`${registry.replace(/\/+$/, "")}/${name.replace("/", "%2f")}/${e.version}`);
    } catch (err) {
      problems.push(`${name}@${e.version}: the registry did not answer (${err.message})`);
      continue;
    }
    if (meta?.dist?.integrity !== e.integrity) problems.push(`${name}@${e.version}: the registry has ${meta?.dist?.integrity ?? "no integrity"}, the shrinkwrap ${e.integrity}`);
  }
  return problems;
};

const defaultFetchJson = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json", "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`answered ${r.status}`);
  return r.json();
};

const flag = (args, name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const main = async (args) => {
  const registry = flag(args, "registry") ?? NPMJS;
  if (flag(args, "verify")) {
    const problems = await verifyShrinkwrap({ file: flag(args, "verify"), registry });
    for (const p of problems) console.error(`  - ${p}`);
    if (problems.length) {
      console.error(`${problems.length} sibling(s) in ${flag(args, "verify")} do not match the registry`);
      return 1;
    }
    console.log(`every @activeledger entry of ${flag(args, "verify")} matches ${registry}`);
    return 0;
  }
  const packageDir = flag(args, "package");
  if (!packageDir) {
    console.error("usage: make-shrinkwrap.mjs --package <workspace package folder> --packed <npm pack folder> [--registry <https url>] [--out <file>]\n       make-shrinkwrap.mjs --verify <npm-shrinkwrap.json> [--registry <url>]");
    return 2;
  }
  const r = makeShrinkwrap({ root: flag(args, "root") ?? ".", packageDir, packed: flag(args, "packed"), registry });
  const out = flag(args, "out") ?? join(packageDir, "npm-shrinkwrap.json");
  writeFileSync(out, r.json);
  for (const s of r.substituted) console.error(`pinned from --packed instead of the lockfile: ${s}`);
  console.error(`${r.count} production dependencies (and ${r.devCount} dev entries npm ci checks but --omit=dev never installs) in ${out}`);
  console.log(`${r.sha256}  ${out}`);
  return 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(String(e?.message ?? e));
      process.exit(1);
    }
  );
}
