/**
 * Live check that no node is left holding different documents from the others
 * after transactions race, on a real 4-node network. After every step each
 * node must hold the same stored documents (the state, its :stream meta, the
 * contract data document and each committed :umid), revision and content, within
 * HEAL_MS of the clients' answers, without waiting for another transaction to
 * touch the streams.
 *
 *  1. two declared contract data writers ($tx.$data) entering at different
 *     nodes, on separate wallets: both lock `<contract>:data`, one node can
 *     time out on the winner (IBL01) and must still end with it
 *  2. a transfer that only reads the data document racing a declared writer,
 *     on a shared wallet
 *  3. four transfers at once on overlapping wallets, one through each node
 *  4. a refused transfer retried through the same entry node commits
 *  5. a node frozen (SIGSTOP) for a few seconds during a burst, then thawed
 *  6. a node killed during a burst and started again
 *  7. seeded rounds mixing transfers, declared writers and readers, with every
 *     node's documents compared at the end
 *
 *   npm run test:network:divergence
 *   (HEAL_MS, DIVERGENCE_ROUNDS and DIVERGENCE_SEEDS adjust it)
 */

import * as path from "path";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { storageGet, submit } from "./http";
import { withNetwork } from "../stress/lib/workload";
import { NetworkHarness, NetworkNode } from "./harness";

const HEAL_MS = Number(process.env.HEAL_MS || 6000);
const ROUNDS = Number(process.env.DIVERGENCE_ROUNDS || 6);
const SEEDS = (process.env.DIVERGENCE_SEEDS || "7,19,31").split(",").map(Number);
/** DIVERGENCE_ONLY=3,5 runs only those steps */
const ONLY = (process.env.DIVERGENCE_ONLY || "").split(",").filter(Boolean).map(Number);
const runs = (n: number) => !ONLY.length || ONLY.includes(n);
const NAMESPACE = "divergence";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const why = (r: any) => JSON.stringify(r?.$summary?.errors ?? r?.$summary ?? r).slice(0, 160);

async function main(): Promise<number> {
  await withNetwork({ nodeCount: 4, basePort: 6210, readyTimeoutMs: 60000 }, async (harness: NetworkHarness, nodes: NetworkNode[]) => {
    const admin = await onboard(nodes[0].baseUrl);
    await registerNamespace(nodes[0].baseUrl, admin, NAMESPACE);
    await sleep(1000);
    // The namespace can take a moment to reach every node on a busy machine
    let contractId = "";
    for (let attempt = 1; !contractId; attempt++) {
      try {
        contractId = await deployContract(nodes[0].baseUrl, admin, NAMESPACE, "racewallet", path.join(__dirname, "contracts/race-wallet-contract.ts"));
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(2000);
      }
    }
    await sleep(1500);
    const dataId = `${contractId}:data`;
    const users: Identity[] = [];
    for (let i = 0; i < 6; i++) users.push(await onboard(nodes[i % 4].baseUrl));
    const umids: string[] = [];

    /** A transfer (or open) through node n; `write` declares and writes the contract data document */
    const send = async (n: number, f: number, t: number, payload: any, write: boolean) => {
      const $tx = {
        $namespace: NAMESPACE,
        $contract: contractId,
        $i: { [users[f].streamId]: {} },
        $o: { [users[t].streamId]: { ...payload, writeData: write } },
        ...(write ? { $data: true } : {}),
      };
      const r = await submit(nodes[n].baseUrl, { $tx, $sigs: { [users[f].streamId]: users[f].keyPair.sign($tx) } }).catch((e) => ({ error: String(e) }));
      if (committed(r) && r.$umid) umids.push(r.$umid);
      return r;
    };

    const ids = () => [...users.flatMap((u) => [u.streamId, `${u.streamId}:stream`]), dataId, ...umids.map((u) => `${u}:umid`)];
    const read = (n: NetworkNode, id: string) =>
      storageGet(n.storageUrl, id).then(
        (d: any) => (d && d._id ? JSON.stringify(d) : "missing"),
        () => "missing"
      );
    /** Ms until every node holds identical documents, or -1 after `within` ms (saying which differ) */
    const identical = async (what: string, within = HEAL_MS): Promise<number> => {
      const start = Date.now();
      let differ: string[] = [];
      while (true) {
        differ = [];
        for (const id of ids()) {
          const copies = await Promise.all(nodes.map((n) => read(n, id)));
          if (!copies.every((c) => c === copies[0]) || copies[0] === "missing") {
            const revs = copies.map((c, i) => `n${i}:${c === "missing" ? "missing" : JSON.parse(c)._rev?.split("-")[0] ?? "?"}`);
            differ.push(`${id.slice(0, 12)}..${id.slice(-8)} ${revs.join(" ")}`);
          }
        }
        if (!differ.length) {
          const took = Date.now() - start;
          check(true, `${what}: every node holds the same documents (${took} ms)`);
          return took;
        }
        if (Date.now() - start > within) break;
        await sleep(250);
      }
      check(false, `${what}: every node holds the same documents within ${within} ms`);
      differ.slice(0, 6).forEach((d) => console.log(`     ${d}`));
      return -1;
    };
    /** After a failed heal check, wait for the network to agree so the next step starts clean */
    const settle = async () => {
      for (let i = 0; i < 60; i++) {
        const all = await Promise.all(ids().map((id) => Promise.all(nodes.map((n) => read(n, id)))));
        if (all.every((c) => c.every((x) => x === c[0]))) return;
        await sleep(500);
      }
    };
    const step = async (what: string) => {
      if ((await identical(what)) < 0) await settle();
    };

    console.log("== open six wallets");
    for (let i = 0; i < users.length; i++) {
      const r = await send(i % 4, i, i, { op: "open" }, i === 0);
      check(committed(r), `wallet ${i} opens (${why(r)})`);
    }
    await step("after opening");

    if (runs(1)) {
    console.log("== 1. two declared data writers at once, entering at different nodes");
    for (let round = 1; round <= ROUNDS; round++) {
      const rs = await Promise.all([send(0, 0, 1, { op: "transfer", amount: 1, round }, true), send(3, 2, 3, { op: "transfer", amount: 1, round }, true)]);
      // 4. a refused one is retried through its own entry node and commits
      for (const [k, [n, f, t]] of ([[0, 0, 1], [3, 2, 3]] as const).entries()) {
        if (committed(rs[k])) continue;
        let r = rs[k];
        for (let retry = 0; retry < 5 && !committed(r); retry++) {
          await sleep(1000);
          r = await send(n, f, t, { op: "transfer", amount: 1, round, retry }, true);
        }
        check(committed(r), `round ${round}: wallet ${f} refused first (${why(rs[k])}), a retry through node ${n} commits (${why(r)})`);
      }
      await step(`declared writers, round ${round}`);
    }

    }

    if (runs(2)) {
    console.log("== 2. a reader of the data document racing a declared writer on a shared wallet");
    for (let round = 1; round <= ROUNDS; round++) {
      await Promise.all([send(1, 1, 4, { op: "transfer", amount: 1, round }, true), send(2, 4, 1, { op: "transfer", amount: 1, round }, false)]);
      await step(`reader and writer, round ${round}`);
    }

    }

    if (runs(3)) {
    console.log("== 3. four transfers at once on overlapping wallets, one through each node");
    for (let round = 1; round <= ROUNDS; round++) {
      const pairs = [[0, 1], [1, 2], [2, 0], [3, 1]];
      await Promise.all(pairs.map(([f, t], n) => send(n, f, t, { op: "transfer", amount: 1, round }, false)));
      await step(`overlapping transfers, round ${round}`);
    }

    }

    if (runs(5)) {
    console.log("== 5. a node frozen during a burst, then thawed");
    {
      harness.freezeNode(2);
      const burst: Promise<any>[] = [];
      for (let k = 0; k < 6; k++) burst.push(send([0, 1, 3][k % 3], k % 6, (k + 1) % 6, { op: "transfer", amount: 1, burst: k }, k % 2 === 0));
      await Promise.all(burst);
      await sleep(3000);
      harness.thawNode(2);
      // Catching up from a freeze takes the node's own time: allow more
      if ((await identical("after node 2 was frozen and thawed", HEAL_MS + 15000)) < 0) await settle();
    }

    }

    if (runs(6)) {
    console.log("== 6. a node killed during a burst and started again");
    {
      const burst: Promise<any>[] = [];
      for (let k = 0; k < 6; k++) burst.push(send([0, 2, 3][k % 3], (k + 2) % 6, (k + 3) % 6, { op: "transfer", amount: 1, crash: k }, k % 2 === 1));
      await sleep(150);
      await harness.crashNode(1);
      await Promise.all(burst);
      await harness.restartNode(1);
      if ((await identical("after node 1 was killed and restarted", HEAL_MS + 30000)) < 0) await settle();
    }

    }

    if (runs(7)) {
    console.log("== 7. seeded rounds of transfers, declared writers and readers");
    for (const seed of SEEDS) {
      let s = seed;
      const rnd = (n: number) => ((s = (s * 1103515245 + 12345) & 0x7fffffff), s % n);
      for (let round = 1; round <= ROUNDS; round++) {
        const txs = Array.from({ length: 4 }, (_, n) => {
          const f = rnd(6);
          const t = (f + 1 + rnd(5)) % 6;
          return send(n, f, t, { op: "transfer", amount: 1, seed, round }, rnd(3) === 0);
        });
        await Promise.all(txs);
        await step(`seed ${seed}, round ${round}`);
      }
    }

    }

    console.log("== every node holds the same documents, and no value was created or lost");
    await identical("at the end");
    const balances = await Promise.all(users.map((u) => storageGet(nodes[0].storageUrl, u.streamId).then((d: any) => Number(d.balance))));
    check(balances.reduce((a, b) => a + b, 0) === 6000, `the wallets hold 6000 between them (${balances.join(", ")})`);
  });
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
