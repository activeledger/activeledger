/**
 * Live check of a contract written the way token contracts in production are
 * written, on a real 4-node network:
 *
 *  - state holding a BN class (a bigint with toJSON), a Date, a Buffer, a Map,
 *    a nested class instance, arrays and null is stored as its JSON form on
 *    every node (5.12.0 failed every such save)
 *  - many transfers, each also writing the contract's own data stream
 *    (`<contract id>:data`)
 *  - two transfers at once through the same contract, so both write the same
 *    `:data` stream: one may be refused, a retry of it must commit, and every
 *    node must hold the same documents afterwards
 *  - a transaction that writes the data stream declares it ($tx.$data); one that
 *    does not is refused (1241) and nothing of it is applied
 *  - another state shape: a list of mixed values, and a field cleared by
 *    setting it to undefined
 *
 *   npm run test:network:realistic-contracts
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

const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const why = (r: any) => JSON.stringify(r?.$summary?.errors ?? r?.$summary ?? r).slice(0, 200);

async function main(): Promise<number> {
  await withNetwork({ nodeCount: 4, basePort: 6010, readyTimeoutMs: 60000 }, async (_h, nodes) => {
    // open and transfer write the contract data stream, so they declare it ($data); shape only reads
    const send = (node: NetworkNode, signer: Identity, input: string, output: string, payload: Record<string, unknown>, declare = payload.op !== "shape") => {
      const $tx = { $namespace: NAMESPACE, $contract: contractId, $i: { [input]: {} }, $o: { [output]: payload }, ...(declare ? { $data: true } : {}) };
      return submit(node.baseUrl, { $tx, $sigs: { [input]: signer.keyPair.sign($tx) } });
    };

    /** Waits until every node holds the same document, and returns it (or undefined, after saying which differ) */
    const agreed = async (id: string, what: string, until: (doc: any) => boolean = () => true): Promise<any> => {
      let copies: string[] = [];
      for (let attempt = 0; attempt < 60; attempt++) {
        copies = await Promise.all(nodes.map((n) => storageGet(n.storageUrl, id).then((d) => JSON.stringify(d), (e) => `error ${e}`)));
        if (copies.every((c) => c === copies[0]) && !copies[0].startsWith("error") && until(JSON.parse(copies[0]))) return JSON.parse(copies[0]);
        await sleep(250);
      }
      check(false, `${what}: every node holds the same document, as expected`);
      copies.forEach((c, i) => console.log(`     node ${i}: ${c.slice(0, 300)}`));
      return undefined;
    };

    const admin = await onboard(nodes[0].baseUrl);
    await registerNamespace(nodes[0].baseUrl, admin, NAMESPACE);
    await sleep(1000);
    const contractId = await deployContract(nodes[0].baseUrl, admin, NAMESPACE, "wallet", path.join(__dirname, "contracts/wallet-contract.ts"));
    await sleep(1500);
    const dataId = `${contractId}:data`;

    const users: Identity[] = [];
    for (let i = 0; i < 4; i++) users.push(await onboard(nodes[i].baseUrl));
    const balances = users.map(() => 1000n);
    let transfers = 0;
    let volume = 0n;

    console.log("== open four wallets, each state holding a BN, Date, Buffer, Map, class instance, arrays and null");
    for (let i = 0; i < users.length; i++) {
      const r = await send(nodes[i], users[i], users[i].streamId, users[i].streamId, { op: "open", at: AT });
      check(committed(r), `wallet ${i} opens (${why(r)})`);
    }
    const opened = await agreed(users[0].streamId, "an opened wallet");
    if (opened) {
      check(opened.balance === "1000", `the BN balance is stored as the string its toJSON gives (${JSON.stringify(opened.balance)})`);
      check(opened.opened === AT, `the Date is stored as its ISO string (${JSON.stringify(opened.opened)})`);
      check(JSON.stringify(opened.tag) === JSON.stringify(Buffer.from("wallet")), `the Buffer is stored as its JSON form (${JSON.stringify(opened.tag)})`);
      check(JSON.stringify(opened.seen) === "{}", `the Map is stored as JSON writes it (${JSON.stringify(opened.seen)})`);
      check(JSON.stringify(opened.holder) === JSON.stringify({ name: "primary", since: AT, limits: ["1", "2"] }), `the nested class instance is stored by its fields (${JSON.stringify(opened.holder)})`);
      check(JSON.stringify(opened.history) === JSON.stringify([{ kind: "open", amount: "1000" }]), `the array of objects holding a BN is stored (${JSON.stringify(opened.history)})`);
      check(opened.memo === null, "null is stored as null");
    }
    const openData = await agreed(dataId, "the contract data stream after opening", (d) => d?.data?.supply === "4000");
    check(openData?.data?.supply === "4000", `the contract data stream holds a BN supply (${JSON.stringify(openData?.data)})`);

    console.log("== many transfers, one after another, through every node");
    for (let k = 0; k < 16; k++) {
      const from = k % 4;
      const to = (k + 1 + (k >> 2)) % 4 === from ? (from + 1) % 4 : (k + 1 + (k >> 2)) % 4;
      const amount = BigInt(7 + k);
      const r = await send(nodes[(k + 2) % 4], users[from], users[from].streamId, users[to].streamId, { op: "transfer", amount: String(amount), at: AT });
      if (check(committed(r), `transfer ${k + 1}: wallet ${from} sends ${amount} to wallet ${to} (${why(r)})`)) {
        balances[from] -= amount;
        balances[to] += amount;
        transfers++;
        volume += amount;
      }
    }
    const tooMuch = await send(nodes[1], users[0], users[0].streamId, users[1].streamId, { op: "transfer", amount: "999999", at: AT });
    check(!committed(tooMuch), `a transfer of more than the balance is refused (${why(tooMuch)})`);

    console.log("== two transfers at once, both writing the contract data stream");
    for (let round = 1; round <= 4; round++) {
      const pairs: Array<[number, number, bigint, number]> = [
        [0, 1, BigInt(round), 0],
        [2, 3, BigInt(10 + round), 3],
      ];
      const results = await Promise.all(pairs.map(([f, t, a, n]) => send(nodes[n], users[f], users[f].streamId, users[t].streamId, { op: "transfer", amount: String(a), at: AT })));
      // Give every node time to commit, or repair, both
      await sleep(3000);
      for (let p = 0; p < pairs.length; p++) {
        const [f, t, a, n] = pairs[p];
        let r = results[p];
        // What the network did, once every node holds the same sender wallet
        const sender = await agreed(users[f].streamId, `round ${round}: wallet ${f} after the race`);
        const applied = sender?.balance === (balances[f] - a).toString();
        if (committed(r)) {
          check(applied, `round ${round}: wallet ${f} sends ${a} to wallet ${t}, applied on every node (${why(r)}, balance ${sender?.balance})`);
        } else {
          console.log(`     round ${round}: wallet ${f} -> ${t} lost the race (${why(r)})`);
          // A transfer the client was told failed must not have happened, or a retry pays twice
          check(!applied, `round ${round}: the refused transfer from wallet ${f} was not applied (balance ${sender?.balance}, before ${balances[f]})`);
          for (let retry = 0; retry < 5 && !committed(r) && !applied; retry++) {
            await sleep(1000 + retry * 500);
            r = await send(nodes[n], users[f], users[f].streamId, users[t].streamId, { op: "transfer", amount: String(a), at: AT, retry });
          }
          if (!applied) check(committed(r), `round ${round}: a retry of wallet ${f} sending ${a} to wallet ${t} commits (${why(r)})`);
        }
        if (committed(r) || applied) {
          balances[f] -= a;
          balances[t] += a;
          transfers++;
          volume += a;
        }
      }
      const data = await agreed(dataId, `round ${round}: the contract data stream`, (d) => d?.data?.transfers === transfers);
      check(data?.data?.transfers === transfers, `round ${round}: the contract data stream counts every committed transfer (${data?.data?.transfers} of ${transfers})`);
    }

    console.log("== a transfer that writes the contract data stream without declaring it");
    {
      const before = await agreed(users[1].streamId, "wallet 1 before the undeclared transfer");
      const r = await send(nodes[2], users[1], users[1].streamId, users[2].streamId, { op: "transfer", amount: "5", at: AT, undeclared: true }, false);
      check(!committed(r) && /1241|did not declare/.test(why(r)), `it is refused with 1241 (${why(r)})`);
      await sleep(2000);
      const after = await agreed(users[1].streamId, "wallet 1 after the undeclared transfer");
      check(!!before && after?._rev === before._rev && after?.balance === balances[1].toString(), `nothing of it is applied on any node (balance ${after?.balance})`);
    }

    console.log("== another state shape: a list of mixed values, and a field cleared with undefined");
    const shape = await send(nodes[3], users[0], users[0].streamId, users[0].streamId, { op: "shape", at: AT });
    check(committed(shape), `the shape write commits (${why(shape)})`);
    const returned = shape?.$responses?.[0];
    check(returned?.three === "3" && returned?.memo === "absent", `getState after setState reads the stored form (${JSON.stringify(returned)})`);
    const shaped = await agreed(users[0].streamId, "the reshaped wallet", (d) => Array.isArray(d?.list));
    if (shaped) {
      check(JSON.stringify(shaped.list) === JSON.stringify([1, "two", { three: "3" }, [4, null], AT]), `the list is stored as its JSON form (${JSON.stringify(shaped.list)})`);
      check(!("memo" in shaped), `the field set to undefined is cleared (${JSON.stringify(shaped.memo)})`);
      check(shaped.balance === balances[0].toString(), "the balance is unchanged by the reshape");
    }

    console.log("== every node holds the same documents");
    for (let i = 0; i < users.length; i++) {
      const doc = await agreed(users[i].streamId, `wallet ${i}`, (d) => d?.balance === balances[i].toString());
      check(doc?.balance === balances[i].toString(), `wallet ${i} balance is ${balances[i]} on every node (${JSON.stringify(doc?.balance)})`);
    }
    const data = await agreed(dataId, "the contract data stream", (d) => d?.data?.transfers === transfers);
    check(
      data?.data?.transfers === transfers && data?.data?.volume === volume.toString() && data?.data?.supply === "4000",
      `the contract data stream totals ${transfers} transfers, volume ${volume} (${JSON.stringify(data?.data)})`
    );
    const total = balances.reduce((a, b) => a + b, 0n);
    check(total === 4000n, `no value was created or lost (${total})`);
  });
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
