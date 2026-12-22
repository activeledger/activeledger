#!/usr/bin/env node
/**
 * Fails if any package would publish a tarball that cannot be required.
 *
 * v4.5.11 through v4.5.13 shipped @activeledger/activestorage with no lib/
 * at all. Its package.json still said `main: "./lib/index.js"`, so every
 * one of those releases threw MODULE_NOT_FOUND on require() - the package
 * was on the registry, resolvable, the right version, and unusable.
 *
 * The cause: `packages/.gitignore` ignores `lib` and `es`, and npm falls
 * back to .gitignore when a package has no `files` field and no
 * .npmignore. Every other package declares `files: ["es", "lib"]`, which
 * overrides that. activestorage was the only one that did not, so it was
 * the only one whose build output was silently dropped. Under lerna this
 * never showed, because lerna packed by its own rules; dropping lerna in
 * 4.5.11 handed packing to npm and the latent bug became live.
 *
 * Nothing caught it. The release workflow verifies each version is
 * FETCHABLE from the registry, which it was. Being fetchable is not the
 * same as being usable, and no test imports the published artefact. It
 * took a deploy failing on someone else's machine to notice.
 *
 * So this asserts the weakest thing that would have caught it: whatever
 * `main`, `types` and `module` point at must actually be inside the
 * tarball. Run it after a build - `npm pack` runs `prepack`, not
 * `prepublishOnly`, so it does not build for you.
 *
 * The updater installs engine and agent releases only from the
 * npm-shrinkwrap.json inside the tarball (scripts/make-shrinkwrap.mjs makes
 * it). A package that has one is always checked: npm must ship it, its name
 * and version must be the package's, and every dependency must resolve over
 * https with a sha512 integrity. Without one, an updater-managed package is
 * only listed, so ordinary CI passes; a release run passes
 * `--require-shrinkwrap`, and then a missing one fails the check.
 *
 *   node scripts/check-package-contents.mjs [--require-shrinkwrap]
 */
import { execFileSync } from "child_process";
import { readFileSync, readdirSync, existsSync } from "fs";
import { join } from "path";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// The fields that name an entry point a consumer will actually resolve.
const ENTRY_FIELDS = ["main", "types", "typings", "module"];

const problems = [];
const notBuilt = [];
// Packages the updater installs: without npm-shrinkwrap.json they cannot be updated by it
const UPDATER_MANAGED = ["@activeledger/activeledger", "@activeledger/activeagent"];
const noShrinkwrap = [];
const requireShrinkwrap = process.argv.includes("--require-shrinkwrap");
let checked = 0;

for (const dir of readdirSync("packages")) {
  const manifestPath = join("packages", dir, "package.json");
  if (!existsSync(manifestPath)) continue;

  const pkg = readJson(manifestPath);
  if (!pkg.name || pkg.private) continue;

  const entries = ENTRY_FIELDS.filter((f) => typeof pkg[f] === "string").map(
    (f) => [f, pkg[f].replace(/^\.\//, "")]
  );
  if (!entries.length) continue;

  let listed;
  try {
    // --json gives the exact file list npm would ship, which is the only
    // thing worth asserting against. Reading the directory instead would
    // miss the whole failure mode: the files were on disk, and npm left
    // them out.
    const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: join("packages", dir),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    });
    listed = new Set(JSON.parse(out)[0].files.map((f) => f.path));
  } catch (e) {
    problems.push(`${pkg.name}: could not compute tarball contents (${e.message})`);
    continue;
  }

  checked++;
  // The updater (activeupdate) installs an engine or agent release only from
  // the npm-shrinkwrap.json inside its tarball, whose sha256 the signed
  // catalog entry carries. A package that has one must ship it, and every
  // dependency in it must resolve over https with a sha512 integrity.
  const wrap = join("packages", dir, "npm-shrinkwrap.json");
  if (existsSync(wrap)) {
    if (!listed.has("npm-shrinkwrap.json")) problems.push(`${pkg.name}: npm-shrinkwrap.json exists but npm leaves it OUT of the tarball`);
    const lock = readJson(wrap);
    if (lock.name !== pkg.name || lock.version !== pkg.version || lock.packages?.[""]?.version !== pkg.version) {
      problems.push(`${pkg.name}: npm-shrinkwrap.json is for ${lock.name}@${lock.version}, not ${pkg.version}; make it again after the version is set`);
    }
    for (const [where, entry] of Object.entries(lock.packages ?? {})) {
      if (where === "" || entry.inBundle) continue;
      if (entry.link || !String(entry.resolved ?? "").startsWith("https://") || !/^sha512-/.test(entry.integrity ?? "")) {
        problems.push(`${pkg.name}: npm-shrinkwrap.json entry ${where} must resolve over https with a sha512 integrity`);
      }
    }
  } else if (UPDATER_MANAGED.includes(pkg.name)) {
    if (requireShrinkwrap) problems.push(`${pkg.name}: no npm-shrinkwrap.json; the updater cannot install this release (make it with scripts/make-shrinkwrap.mjs)`);
    else noShrinkwrap.push(pkg.name);
  }
  for (const [field, target] of entries) {
    // Only assert against what has actually been built. A package that is
    // not built yet has nothing to exclude, and failing on it would report
    // the wrong thing: a package built only at publish time has output that
    // is legitimately absent here and a published tarball that is fine.
    //
    // The bug being guarded against is narrower and entirely different:
    // the file is ON DISK and npm leaves it OUT. That is the only case
    // this fails on, which keeps the check quiet enough to be trusted.
    if (!existsSync(join("packages", dir, target))) {
      notBuilt.push(`${pkg.name} (${field} -> ${target})`);
      continue;
    }
    if (!listed.has(target)) {
      problems.push(
        `${pkg.name}: ${field} is "${pkg[field]}" and ${target} exists on disk, ` +
          `but npm leaves it OUT of the tarball (${listed.size} files). Add a ` +
          `"files" entry covering it - a package whose entry point is missing ` +
          `installs fine, resolves fine, and throws MODULE_NOT_FOUND on require.`
      );
    }
  }
}

if (problems.length) {
  console.error("Packages that would publish an unusable tarball:\n");
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    `\n${problems.length} problem(s) across ${checked} package(s) checked.`
  );
  process.exit(1);
}

if (notBuilt.length) {
  // Not a failure: these build themselves at publish time. Printed so an
  // empty pass is never mistaken for full coverage.
  console.log(`Not built here, so not checked (built at publish time):`);
  for (const n of notBuilt) console.log(`  - ${n}`);
}

if (noShrinkwrap.length) {
  console.log(`No npm-shrinkwrap.json, so the updater will not install these releases (a release run passes --require-shrinkwrap):`);
  for (const n of noShrinkwrap) console.log(`  - ${n}`);
}

console.log(`All ${checked} publishable packages ship the entry points they have built.`);
