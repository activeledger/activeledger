/**
 * Live check that a contract outside the default namespace can write state
 * holding a value with toJSON (an amount kept as a bigint that writes itself
 * as a string) and its own contract data stream (`<contract id>:data`), and
 * that every node stores the same JSON. Runs a few times so the data stream
 * is created and then updated while it exists.
 *
 *   npx tsx tests/network/state-json-live.ts
 */

import { deployContract, onboard, registerNamespace, runContract } from "./actions";
import { storageGet } from "./http";
import { withNetwork } from "../stress/lib/workload";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<number> {
  await withNetwork({ nodeCount: 4, basePort: 5910, readyTimeoutMs: 60000 }, async (_h, nodes) => {
    const base = nodes[0].baseUrl;
    const admin = await onboard(base);
    await registerNamespace(base, admin, "cdata");
    await sleep(1000);
    const contractId = await deployContract(base, admin, "cdata", "cdata", `${__dirname}/contracts/contract-data-contract.ts`);
    await sleep(1500);
    for (let run = 1; run <= 3; run++) {
      const result = await runContract(base, admin, "cdata", contractId, { run }, undefined, undefined, { $data: true });
      check(result.$summary?.commit > 0 && !result.$summary?.errors, `run ${run} commits (${JSON.stringify(result.$summary)})`);
      await sleep(1200);
    }
    for (const node of nodes) {
      const state: any = await storageGet(node.storageUrl, admin.streamId);
      const data: any = await storageGet(node.storageUrl, `${contractId}:data`);
      check(state?.runs === 3 && state?.total === "300", `node ${node.index} stores the state as JSON (runs ${state?.runs}, total ${JSON.stringify(state?.total)})`);
      check(data?.data?.runs === 3, `node ${node.index} stores the contract data stream (runs ${data?.data?.runs})`);
    }
  });
  console.log(failures ? `${failures} FAILED` : "all ok");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
