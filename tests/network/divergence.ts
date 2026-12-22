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
 *  4. a refused transfer retried through the same entry node commits
 *  5. a node frozen (SIGSTOP) for a few seconds during a burst, then thawed
 *  6. a node killed during a burst and started again
 *  7. seeded rounds of two transfers at once on separate wallets, declared
 *     writers and readers mixed, with every node's documents compared at the end
 *
 *  3. four transfers at once on overlapping wallets, one through each node:
 *     below build 51400 a known limit (measured, printed, not failed), they
 *     can form a lock cycle; with AL_TEST_BUILD=51400 no round may diverge.
 *     See docs/design/2026-12-20-lock-cycle-ordering.md. DIVERGENCE_ONLY=3
 *     runs it alone, CYCLE_ROUNDS sets its rounds.
 *
 *   npm run test:network:divergence
 *   (HEAL_MS, DIVERGENCE_ROUNDS and DIVERGENCE_SEEDS adjust it)
 */

import * as fs from "fs";
import * as path from "path";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { storageGet, submit } from "./http";
import { withNetwork } from "../stress/lib/workload";
import { NetworkHarness, NetworkNode } from "./harness";

// A node that gave up a transaction looks again 1, 3, 7, 15 and 30 s later;
// the first look that finds the network's commit can be the one at 7 s
const HEAL_MS = Number(process.env.HEAL_MS || 12000);
/** How long a client waits for its answer (20 s by default) */
const SUBMIT_TIMEOUT_MS = Number(process.env.SUBMIT_TIMEOUT_MS || 20000);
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
      const r = await submit(nodes[n].baseUrl, { $tx, $sigs: { [users[f].streamId]: users[f].keyPair.sign($tx) } }, SUBMIT_TIMEOUT_MS).catch((e) => ({ error: String(e) }));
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
    const identical = async (what: string, within = HEAL_MS, known = false): Promise<number> => {
      const start = Date.now();
      let differ: string[] = [];
      let differing: { id: string; copies: string[] }[] = [];
      while (true) {
        differ = [];
        differing = [];
        for (const id of ids()) {
          const copies = await Promise.all(nodes.map((n) => read(n, id)));
          if (!copies.every((c) => c === copies[0]) || copies[0] === "missing") {
            const revs = copies.map((c, i) => `n${i}:${c === "missing" ? "missing" : JSON.parse(c)._rev?.split("-")[0] ?? "?"}`);
            differ.push(`${id.slice(0, 12)}..${id.slice(-8)} ${revs.join(" ")}`);
            differing.push({ id, copies });
          }
        }
        if (!differ.length) {
          const took = Date.now() - start;
          if (known) console.log(`     ${what}: every node holds the same documents (${took} ms)`);
          else check(true, `${what}: every node holds the same documents (${took} ms)`);
          return took;
        }
        if (Date.now() - start > within) break;
        await sleep(250);
      }
      if (known) console.log(`     ${what}: nodes still differ after ${within} ms (known limit, not counted)`);
      else check(false, `${what}: every node holds the same documents within ${within} ms`);
      differ.slice(0, 6).forEach((d) => console.log(`     ${d}`));
      // DIVERGENCE_DUMP=<folder> keeps every node's copy of each document that differs
      if (process.env.DIVERGENCE_DUMP) {
        fs.mkdirSync(process.env.DIVERGENCE_DUMP, { recursive: true });
        const name = what.replace(/[^a-z0-9]+/gi, "-").slice(0, 60);
        for (const { id, copies } of differing) {
          const file = path.join(process.env.DIVERGENCE_DUMP, `${name}-${id.replace(/[^a-z0-9:]+/gi, "_").replace(/:/g, "~")}.json`);
          fs.writeFileSync(file, JSON.stringify(copies.map((c) => (c === "missing" ? null : JSON.parse(c))), null, 2));
        }
      }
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
    const logSizes = nodes.map((n) => fs.statSync(n.logPath).size);
    /** Given-up and adopted umids per node since step 1 started, from the node logs */
    const repairs = () =>
      nodes.map((n, i) => {
        const text = fs.readFileSync(n.logPath, "utf8").slice(logSizes[i]).replace(/\x1b\[[0-9;]*m/g, "");
        const given = [...text.matchAll(/Given up ([0-9a-f]{64}) waiting for its locks/g)].map((m) => m[1]);
        // Adopted by the repair, or by SPI before the repair looked (it then
        // finds the streams current and writes nothing); the documents check
        // after each round decides whether the streams caught up
        const adopted = [
          ...text.matchAll(/Given up ([0-9a-f]{64}): the network committed it/g),
          ...text.matchAll(/SPI UMID ADDED ([0-9a-f]{64})/g),
        ].map((m) => m[1]);
        return { given, adopted };
      });
    const gaveUp = () => repairs().some((r) => r.given.length);
    // The race is timing dependent: up to 3 more rounds when it did not happen
    for (let round = 1; round <= ROUNDS || (round <= ROUNDS + 3 && !gaveUp()); round++) {
      if (round > ROUNDS) console.log(`     WARNING: the race did not trigger (no node gave up a transaction) in ${round - 1} rounds, one more`);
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
    // Every transaction a node gave up and the network committed was adopted by that node
    const seen = repairs();
    const owed = seen.flatMap((r, i) => r.given.filter((u) => umids.includes(u) && !r.adopted.includes(u)).map((u) => `n${i}:${u.slice(0, 12)}`));
    const given = seen.reduce((a, r) => a + r.given.length, 0);
    const adopted = seen.reduce((a, r) => a + r.adopted.length, 0);
    if (!given) console.log("     WARNING: the race did not trigger: no node gave up a transaction, the repair was not exercised");
    else check(!owed.length, `each committed transaction a node gave up was adopted by it (${given} given up, ${adopted} adopted${owed.length ? `, not adopted: ${owed.join(" ")}` : ""})`);

    }

    if (runs(2)) {
    console.log("== 2. a reader of the data document racing a declared writer on a shared wallet");
    for (let round = 1; round <= ROUNDS; round++) {
      await Promise.all([send(1, 1, 4, { op: "transfer", amount: 1, round }, true), send(2, 4, 1, { op: "transfer", amount: 1, round }, false)]);
      await step(`reader and writer, round ${round}`);
    }

    }

    if (runs(5)) {
    console.log("== 5. a node frozen during a burst, then thawed");
    {
      harness.freezeNode(2);
      // Separate wallets in each wave: a chain of overlapping ones is the lock
      // cycle measured as a known limit at the end, not what this step is about
      for (const wave of [0, 1]) {
        await Promise.all([[0, 1], [2, 3], [4, 5]].map(([f, t], k) => send([0, 1, 3][k], wave ? t : f, wave ? f : t, { op: "transfer", amount: 1, burst: wave * 3 + k }, k === wave)));
      }
      await sleep(3000);
      harness.thawNode(2);
      // KNOWN LIMIT (measured, printed, not failed): a node can stay a
      // revision behind on a stream until the next transaction on it, as in
      // step 6. Diverged in 1 of 10 full runs on 5.13.1 and 0 of 10 on
      // v5.13.0; see docs/design/2026-12-20-restart-catch-up-limit.md. Whether
      // the next transfer brings every node level is a hard check.
      // Catching up from a freeze takes the node's own time: allow more
      const within = HEAL_MS + 15000;
      if ((await identical("after node 2 was frozen and thawed", within, true)) < 0) {
        console.log(
          `KNOWN LIMIT: after a node was frozen mid-burst the nodes still differed ${within} ms later; the next transaction on the stream heals it, see docs/design/2026-12-20-restart-catch-up-limit.md`
        );
        for (const [k, [f, t]] of [[0, 1], [2, 3], [4, 5]].entries()) await send([0, 1, 3][k], f, t, { op: "transfer", amount: 1 }, true);
        await identical("after the freeze, the next transfer on each wallet brings every node level");
      }
    }

    }

    if (runs(6)) {
    console.log("== 6. a node killed during a burst and started again");
    {
      // Separate wallets, as in step 5
      const burst = [[1, 0], [3, 2], [5, 4]].map(([f, t], k) => send([0, 2, 3][k], f, t, { op: "transfer", amount: 1, crash: k }, k === 1));
      await sleep(150);
      await harness.crashNode(1);
      await Promise.all(burst);
      await harness.restartNode(1);
      // KNOWN LIMIT (measured, printed, not failed): a node restarted in the
      // middle of a burst can stay behind on a stream until the next
      // transaction on it. v5.13.0 failed this in every run; see
      // docs/design/2026-12-20-restart-catch-up-limit.md. Whether the next
      // transfer brings every node level is a hard check.
      const within = HEAL_MS + 30000;
      if ((await identical("after node 1 was killed and restarted", within, true)) < 0) {
        console.log(
          `KNOWN LIMIT: after a node restart mid-burst the nodes still differed ${within} ms later; the next transaction on the stream heals it, see docs/design/2026-12-20-restart-catch-up-limit.md`
        );
        for (const [k, [f, t]] of [[1, 0], [3, 2], [5, 4]].entries()) await send([0, 2, 3][k], f, t, { op: "transfer", amount: 1 }, true);
        await identical("after the restart, the next transfer on each wallet brings every node level");
      }
    }

    }

    if (runs(7)) {
    console.log("== 7. seeded rounds: two transfers at once on separate wallets, declared writers and readers mixed");
    for (const seed of SEEDS) {
      let s = seed;
      const rnd = (n: number) => ((s = (s * 1103515245 + 12345) & 0x7fffffff), s % n);
      for (let round = 1; round <= ROUNDS; round++) {
        const wallets = [0, 1, 2, 3, 4, 5];
        for (let k = wallets.length - 1; k > 0; k--) {
          const j = rnd(k + 1);
          [wallets[k], wallets[j]] = [wallets[j], wallets[k]];
        }
        const first = rnd(4);
        const second = (first + 1 + rnd(3)) % 4;
        await Promise.all([
          send(first, wallets[0], wallets[1], { op: "transfer", amount: 1, seed, round }, rnd(2) === 0),
          send(second, wallets[2], wallets[3], { op: "transfer", amount: 1, seed, round }, rnd(2) === 0),
        ]);
        await step(`seed ${seed}, round ${round}`);
      }
    }
    }

    console.log("== every node holds the same documents, and no value was created or lost");
    await identical("at the end");
    for (const [i, n] of nodes.entries()) {
      const balances = await Promise.all(users.map((u) => storageGet(n.storageUrl, u.streamId).then((d: any) => Number(d.balance), () => NaN)));
      check(balances.reduce((a, b) => a + b, 0) === 6000, `node ${i}: the wallets hold 6000 between them (${balances.join(", ")})`);
    }

    // Three or more transactions on overlapping streams entered at different
    // nodes can form a lock cycle that every node gives up on, and the resends
    // meet the same cycle (also on 5.12.2); see
    // docs/design/2026-12-20-lock-cycle-ordering.md. Below build 51400 this is
    // a known limit: measured, printed, not failed. From 51400 (AL_TEST_BUILD=51400)
    // the nodes order contended transactions by umid and no round may diverge.
    // CYCLE_ROUNDS sets the rounds (3 by default, at most DIVERGENCE_ROUNDS
    // when that is set lower).
    if (runs(3)) {
      // The build the nodes run at: AL_TEST_BUILD, else a new node's default
      const build = Number(process.env.AL_TEST_BUILD || 0) || JSON.parse(fs.readFileSync(path.join(__dirname, "../../packages/activeledger/src/default.config.json"), "utf8")).build;
      const ordered = build >= 51400;
      console.log(`== ${ordered ? "" : "known limit: "}four transfers at once on overlapping wallets, one through each node`);
      const logSizes = nodes.map((n) => fs.statSync(n.logPath).size);
      let diverged = 0;
      let slowest = 0;
      let refused = 0;
      const answers: number[] = [];
      const rounds = Number(process.env.CYCLE_ROUNDS || Math.min(ROUNDS, 3));
      for (let round = 1; round <= rounds; round++) {
        const pairs = [[0, 1], [1, 2], [2, 0], [3, 1]];
        const started = Date.now();
        const rs = await Promise.all(pairs.map(([f, t], n) => send(n, f, t, { op: "transfer", amount: 1, cycle: round }, false)));
        const answered = Date.now() - started;
        answers.push(answered);
        refused += rs.filter((r) => !committed(r)).length;
        const took = await identical(`overlapping transfers, round ${round} (answered in ${answered} ms)`, HEAL_MS, true);
        if (took < 0) {
          diverged++;
          await settle();
        } else slowest = Math.max(slowest, took);
      }
      // From the node logs: transactions a node gave up waiting for (IBL01) and SPI lines
      const logs = nodes.map((n, i) => fs.readFileSync(n.logPath, "utf8").slice(logSizes[i]).replace(/\x1b\[[0-9;]*m/g, ""));
      const givenUp = logs.reduce((a, t) => a + (t.match(/Given up [0-9a-f]{64} waiting for its locks/g) || []).length, 0);
      const spi = logs.reduce((a, t) => a + (t.match(/SPI /g) || []).length, 0);
      const yielded = logs.reduce((a, t) => a + (t.match(/Yielding [0-9a-f]{64} after/g) || []).length, 0);
      const sorted = [...answers].sort((a, b) => a - b);
      console.log(
        `     build ${build}: ${rounds} rounds, answered median ${sorted[Math.floor(sorted.length / 2)]} ms, max ${sorted[sorted.length - 1]} ms; ` +
          `${refused} of ${rounds * 4} refused; ${givenUp} given up (IBL01) across nodes, ${yielded} of them early (lockOrder.yieldMs); ${spi} SPI log lines; ${diverged} rounds diverged past ${HEAL_MS} ms (slowest heal otherwise ${slowest} ms)`
      );
      if (ordered) check(!diverged, `4-way overlapping transfers: no round diverged (${diverged} of ${rounds})`);
      else
        console.log(
          `KNOWN LIMIT: 4-way overlapping transfers diverged in ${diverged} of ${rounds} rounds past ${HEAL_MS} ms (slowest heal otherwise ${slowest} ms); ordering fix from build 51400, docs/design/2026-12-20-lock-cycle-ordering.md`
        );
    }
  });
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
