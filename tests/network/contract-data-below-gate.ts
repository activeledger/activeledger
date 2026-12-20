/**
 * Live check of contract data writes on a network below build 51300, as a
 * 5.12 network runs until its build is raised:
 *
 *  - a transfer that writes the contract data stream without declaring it
 *    ($tx.$data) commits on every node, as before
 *  - two declared transfers at once through one contract are locked on every
 *    node: the data stream counts both, or one is refused and its retry commits
 *
 *   npm run test:network:contract-data-below-gate
 */

import * as path from "path";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { storageGet, submit } from "./http";
import { withNetwork } from "../stress/lib/workload";
import { NetworkNode } from "./harness";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const AT = "2026-12-19T10:00:00.000Z";
const NAMESPACE = "wallets";
// The level a 5.12 network runs at until it is raised
const BUILD = 51201;
const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const why = (r: any) => JSON.stringify(r?.$summary?.errors ?? r?.$summary ?? r).slice(0, 200);

async function main(): Promise<number> {
  await withNetwork({ nodeCount: 4, basePort: 6110, readyTimeoutMs: 60000, config: { build: BUILD } }, async (_h, nodes) => {
    let contractId = "";
    const send = (node: NetworkNode, signer: Identity, input: string, output: string, payload: Record<string, unknown>, declare: boolean) => {
      const $tx = { $namespace: NAMESPACE, $contract: contractId, $i: { [input]: {} }, $o: { [output]: payload }, ...(declare ? { $data: true } : {}) };
      return submit(node.baseUrl, { $tx, $sigs: { [input]: signer.keyPair.sign($tx) } });
    };
    const agreed = async (id: string, until: (doc: any) => boolean): Promise<any> => {
      let copies: string[] = [];
      for (let attempt = 0; attempt < 60; attempt++) {
        copies = await Promise.all(nodes.map((n) => storageGet(n.storageUrl, id).then((d) => JSON.stringify(d), (e) => `error ${e}`)));
        if (copies.every((c) => c === copies[0]) && !copies[0].startsWith("error") && until(JSON.parse(copies[0]))) return JSON.parse(copies[0]);
        await sleep(250);
      }
      copies.forEach((c, i) => console.log(`     node ${i}: ${c.slice(0, 200)}`));
      return undefined;
    };

    const admin = await onboard(nodes[0].baseUrl);
    await registerNamespace(nodes[0].baseUrl, admin, NAMESPACE);
    await sleep(1000);
    contractId = await deployContract(nodes[0].baseUrl, admin, NAMESPACE, "wallet", path.join(__dirname, "contracts/wallet-contract.ts"));
    await sleep(1500);
    const dataId = `${contractId}:data`;
    const users: Identity[] = [];
    for (let i = 0; i < 4; i++) users.push(await onboard(nodes[i].baseUrl));
    for (let i = 0; i < 4; i++) {
      const r = await send(nodes[i], users[i], users[i].streamId, users[i].streamId, { op: "open", at: AT }, false);
      check(committed(r), `wallet ${i} opens without declaring the data write, at build ${BUILD} (${why(r)})`);
    }
    check(!!(await agreed(dataId, (d) => d?.data?.supply === "4000")), "every node holds the contract data stream after opening");

    console.log(`== an undeclared transfer at build ${BUILD}`);
    const r = await send(nodes[1], users[0], users[0].streamId, users[1].streamId, { op: "transfer", amount: "7", at: AT }, false);
    check(committed(r), `it commits, as below the build it always did (${why(r)})`);
    let transfers = committed(r) ? 1 : 0;
    const counted = await agreed(dataId, (d) => d?.data?.transfers === transfers);
    check(counted?.data?.transfers === transfers, `every node counts it (${counted?.data?.transfers})`);

    console.log("== two declared transfers at once");
    for (let round = 1; round <= 3; round++) {
      const pairs: Array<[number, number, number]> = [[0, 1, 0], [2, 3, 3]];
      const results = await Promise.all(pairs.map(([f, t, n]) => send(nodes[n], users[f], users[f].streamId, users[t].streamId, { op: "transfer", amount: String(round), at: AT }, true)));
      await sleep(3000);
      for (let p = 0; p < pairs.length; p++) {
        const [f, t, n] = pairs[p];
        let result = results[p];
        for (let retry = 0; retry < 5 && !committed(result); retry++) {
          console.log(`     round ${round}: wallet ${f} -> ${t} refused (${why(result)}), sending again`);
          await sleep(1000 + retry * 500);
          result = await send(nodes[n], users[f], users[f].streamId, users[t].streamId, { op: "transfer", amount: String(round), at: AT, retry }, true);
        }
        if (check(committed(result), `round ${round}: wallet ${f} sends ${round} to wallet ${t} (${why(result)})`)) transfers++;
      }
      const data = await agreed(dataId, (d) => d?.data?.transfers === transfers);
      check(data?.data?.transfers === transfers, `round ${round}: every node counts every committed transfer (${data?.data?.transfers} of ${transfers})`);
    }
  });
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
