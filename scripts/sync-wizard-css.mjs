#!/usr/bin/env node
/**
 * Copies the styles the dashboard and the setup wizard share from the dashboard (packages/agent/src/ui/app.css) into
 * the wizard (docs/guide/dashboard/wizard/index.html), between the SHARED-BEGIN and SHARED-END lines of each. The
 * wizard is one page that also works offline from a release, so it holds the styles itself and loads no stylesheet.
 *
 *   node scripts/sync-wizard-css.mjs          write the wizard's page
 *   node scripts/sync-wizard-css.mjs --check  exit 1 if it is out of date (the unit suite runs the same check)
 */
import { readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const SHARED = /(\/\* SHARED-BEGIN[^\n]*\n)([\s\S]*?)(\/\* SHARED-END \*\/)/;

/** The wizard's page with the shared styles of `css`, each of which must have the two lines */
export const withShared = (css, page) => {
  const from = SHARED.exec(css);
  if (!from || !SHARED.test(page)) throw new Error("the SHARED-BEGIN and SHARED-END lines are not in both files");
  return page.replace(SHARED, (_all, begin, _old, end) => begin + from[2] + end);
};

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CSS_FILE = path.join(root, "packages/agent/src/ui/app.css");
export const WIZARD_FILE = path.join(root, "docs/guide/dashboard/wizard/index.html");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = readFileSync(WIZARD_FILE, "utf8");
  const out = withShared(readFileSync(CSS_FILE, "utf8"), page);
  if (process.argv.includes("--check")) {
    if (out !== page) {
      console.error("docs/guide/dashboard/wizard/index.html is out of date: run `npm run styles:sync`");
      process.exit(1);
    }
  } else if (out !== page) {
    writeFileSync(WIZARD_FILE, out);
    console.log("wrote docs/guide/dashboard/wizard/index.html");
  }
}
