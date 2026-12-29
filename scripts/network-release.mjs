#!/usr/bin/env node
/**
 * Runs every live network suite, one after another, and stops at the first
 * that fails. Run it before every release, on a quiet machine, after
 * `npm run build` (the suites start the built nodes):
 *
 *   npm run test:network:release
 *   npm run test:network:release -- --from docker-style   resume at a suite
 *
 * Each suite starts its own nodes and needs the machine to itself, so they
 * never run in parallel. Takes an hour or more; rolling-upgrade builds the
 * previous release with `npm ci`, so it needs network access.
 */
import { spawnSync } from "child_process";

// Quick, broad suites first so a plainly broken build fails early; the long
// restore and upgrade runs last. Every pass/fail suite in tests/network is
// here ("contracts" is contract-entries.ts, "selfsign" is
// selfsign-impersonation.ts). Left out on purpose, as they measure or hunt
// rather than pass or fail: replay-live, soak-staggered, lost-tx-trace,
// behaviour-snapshot/compare, measure-pairing, perf-degraded, profile*.
const SUITES = [
  ["network", "npm run test:network"],
  ["chain", "npx tsx tests/network/chain-live.ts"],
  ["hello", "npx tsx tests/network/hello-live.ts"],
  ["catchup", "npx tsx tests/network/catchup-live.ts"],
  ["pq", "npm run test:network:pq"],
  ["contracts", "npm run test:network:contracts"],
  ["restore", "npm run test:network:restore"],
  ["lifecycle", "npm run test:network:lifecycle"],
  ["restore:resume", "npm run test:network:restore:resume"],
  ["selfsign", "npm run test:network:selfsign"],
  ["storage-guard", "npm run test:network:storage-guard"],
  ["volatile-upsert", "npm run test:network:volatile-upsert"],
  ["expiry", "npm run test:network:expiry"],
  ["hybrid", "npm run test:network:hybrid"],
  ["hybrid-enable", "npm run test:network:hybrid-enable"],
  ["leader", "npm run test:network:leader"],
  ["leader-edge", "npm run test:network:leader-edge"],
  ["territorial-order", "npm run test:network:territorial-order"],
  ["expire", "npm run test:network:expire"],
  ["node-down", "npm run test:network:node-down"],
  ["project", "npm run test:network:project"],
  ["transaction-id", "npm run test:network:transaction-id"],
  ["prefix", "npm run test:network:prefix"],
  ["unhandled-rejection", "npm run test:network:unhandled-rejection"],
  ["prune", "npm run test:network:prune"],
  ["resend-replay", "npm run test:network:resend-replay"],
  ["resend-replay-canonical", "npm run test:network:resend-replay-canonical"],
  ["missed-umids", "npm run test:network:missed-umids"],
  ["faults", "npm run test:network:faults"],
  ["node-killed", "npm run test:network:node-killed"],
  ["restore-delayed", "npm run test:network:restore-delayed"],
  ["restore:load", "npm run test:network:restore:load"],
  ["state-json", "npm run test:network:state-json"],
  ["realistic-contracts", "npm run test:network:realistic-contracts"],
  ["divergence", "npm run test:network:divergence"],
  ["contract-data-below-gate", "npm run test:network:contract-data-below-gate"],
  ["docker-style", "npm run test:network:docker-style"],
  ["admin-and-limits", "npm run test:network:admin-and-limits"],
  ["dashboard-agent", "npm run test:network:dashboard-agent"],
  ["updater", "npm run test:network:updater"],
  ["rolling-upgrade", "npm run test:network:rolling-upgrade"],
];

const fromArg = process.argv.indexOf("--from");
const from = fromArg !== -1 ? process.argv[fromArg + 1] : undefined;
let start = 0;
if (from !== undefined) {
  start = SUITES.findIndex(([name]) => name === from);
  if (start === -1) {
    console.error(`No suite named ${from}. Suites: ${SUITES.map(([name]) => name).join(", ")}`);
    process.exit(2);
  }
}

const minutes = (ms) => `${(ms / 60000).toFixed(1)} min`;
const results = [];
const began = Date.now();
for (const [name, command] of SUITES.slice(start)) {
  console.log(`\n==== ${name}: ${command}`);
  const t = Date.now();
  const r = spawnSync(command, { stdio: "inherit", shell: true });
  const ok = r.status === 0;
  results.push([name, ok ? "passed" : `FAILED (exit ${r.status ?? r.signal})`, Date.now() - t]);
  if (!ok) break;
}

console.log("\nlive suites:");
for (const [name, outcome, ms] of results) console.log(`  ${outcome.padEnd(18)} ${name.padEnd(24)} ${minutes(ms)}`);
const notRun = SUITES.slice(start + results.length).map(([name]) => name);
if (notRun.length) console.log(`  not run: ${notRun.join(", ")}`);
const failed = results.some(([, outcome]) => outcome !== "passed");
console.log(`\n${failed ? "STOPPED AT A FAILING SUITE" : "ALL SUITES PASSED"} in ${minutes(Date.now() - began)}`);
process.exit(failed ? 1 : 0);
