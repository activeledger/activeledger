/**
 * Live check that a contract which throws inside an async Promise executor
 * (`new Promise(async (resolve, reject) => { ... throw ... })`, an unhandled
 * rejection) fails only its own transaction. Transactions in flight beside it
 * on the same workers commit on every node.
 *
 *   npx tsx tests/network/unhandled-rejection-live.ts
 */

import { deployContract, onboard, registerNamespace } from "./actions";
import { requestJson, storageGet } from "./http";
import { withNetwork } from "../stress/lib/workload";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NODES = 3;
const TXS = 12;
const BAD = 5;

async function main(): Promise<number> {
  await withNetwork({ nodeCount: NODES, basePort: 5830, readyTimeoutMs: 60000 }, async (_h, nodes) => {
    const base = nodes[0].baseUrl;
    const admin = await onboard(base);
    await registerNamespace(base, admin, "rej");
    const contractId = await deployContract(base, admin, "rej", "asyncthrow", `${__dirname}/contracts/async-throw-contract.ts`);
    const users = [];
    for (let i = 0; i < TXS; i++) users.push(await onboard(nodes[i % NODES].baseUrl));
    await sleep(1500);

    for (let round = 0; round < 2; round++) {
      // All sent at once, to one node, so they share its workers
      const results = await Promise.all(
        users.map((user, i) => {
          const body = {
            $namespace: "rej",
            $contract: contractId,
            $i: { [user.streamId]: { message: i === BAD ? "boom" : `ok-${i}` } },
            $o: {},
          };
          return requestJson(base, "POST", { $tx: body, $sigs: { [user.streamId]: user.keyPair.sign(body) } }) as Promise<any>;
        })
      );
      await sleep(1500);
      const counts: number[][] = [];
      for (const user of users) {
        const c: number[] = [];
        for (let n = 0; n < NODES; n++) c.push(((await storageGet(nodes[n].storageUrl, user.streamId)) as any).count || 0);
        counts.push(c);
      }
      const bad = results[BAD];
      check(bad.$summary?.commit === 0 && counts[BAD].every((c) => c === 0), `round ${round}: the throwing transaction fails (${JSON.stringify(bad.$summary)})`);
      const good = results.map((r, i) => ({ r, i })).filter(({ i }) => i !== BAD);
      const committed = good.filter(({ r, i }) => r.$summary?.commit >= 1 && r.$summary.commit === r.$summary.total && !r.$summary.errors && counts[i].every((c) => c === round + 1));
      check(
        committed.length === good.length,
        `round ${round}: every other transaction commits on all ${NODES} nodes (${committed.length}/${good.length}; ${JSON.stringify(
          good.filter((g) => !committed.includes(g)).map(({ r, i }) => ({ i, summary: r.$summary, counts: counts[i] }))
        )})`
      );
    }
  });
  console.log(failures ? `${failures} FAILED` : "all ok");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
