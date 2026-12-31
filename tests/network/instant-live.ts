/**
 * Live check of `$instant`, on real networks of 3 and 4 nodes: the client is
 * answered once the entry node has voted, and the transaction then commits on
 * every node as a normal one does, or on the ones that are up. In broadcast,
 * territorial and leader mode, with a contract that writes and returns a value
 * and one that does not write.
 *
 *   npm run test:network:instant
 *
 * AL_NODES=4 runs one size. AL_CODE_DIR runs the nodes on another built
 * checkout; AL_MIXED_DIR runs all nodes but the first on it (an upgrade under
 * way), where only transactions the first node runs are sent.
 */
import { hotTransaction, setupWorkload, withNetwork, sleep, Workload } from "../stress/lib/workload";
import { NetworkHarness, NetworkNode } from "./harness";
import { requestJson, storageGet, submit } from "./http";
import { ownerOf } from "../../packages/network/src/network/home";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const brief = (r: any) => JSON.stringify(r?.$summary ?? r).slice(0, 200);
const mixed = process.env.AL_MIXED_DIR;

/** Waits until `done` says so for every node's copy of a document; false after `ms` */
async function onEvery(nodes: NetworkNode[], id: string, done: (doc: any) => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const docs = await Promise.all(nodes.map((n) => storageGet(n.storageUrl, id).catch(() => undefined)));
    if (docs.every((d) => d?._id && done(d)) && new Set(docs.map((d) => d._rev)).size === 1) return true;
    if (Date.now() > end) {
      console.log(`     ${id.slice(0, 12)}: ${docs.map((d) => `${String(d?._rev).slice(0, 8)} ${d?.message ?? ""}`).join(" | ")}`);
      return false;
    }
    await sleep(50);
  }
}

async function suite(nodeCount: number, basePort: number): Promise<void> {
  const options = { nodeCount, basePort, readyTimeoutMs: 90000, discoveryTimeoutMs: 30000, codeDir: process.env.AL_CODE_DIR };
  await withNetwork(options, async (harness: NetworkHarness, nodes) => {
    console.log(`== ${nodeCount} nodes`);
    if (mixed) {
      for (let i = 1; i < nodeCount; i++) {
        await harness.killNode(i);
        await harness.restartNode(i, mixed);
      }
      nodes = harness.nodes;
      await sleep(5000);
    }
    const w = await setupWorkload(nodes, "returner", 8);
    await sleep(1000);
    const stream = (client: number) => w.identities[client].streamId;
    const refs: string[] = [];
    for (const n of nodes) refs.push((await requestJson(`${n.baseUrl}/a/status`, "GET")).reference);

    /** A client whose stream the first node owns, so a $leader transaction stays there and is not passed on */
    const ownedByFirst = (on: Workload) => {
      const at = on.identities.findIndex((one) => ownerOf(one.streamId, [...refs].sort()) === refs[0]);
      if (at < 0) console.log("skip the first node owns none of the streams, no $leader transaction sent");
      return at;
    };

    const written = async (what: string, on: Workload, client: number, message: string, entry: number, extra: object, leader = false, answered = true) => {
      const r = await submit(nodes[entry].baseUrl, { ...(hotTransaction(on, client, message, leader) as object), ...extra });
      if (answered) check(!r?.$summary?.errors && r?.$summary?.vote > 0 && r?.$summary?.commit === 0, `${what}: answered before the commit ${brief(r)}`);
      check(await onEvery(nodes, stream(client), (d) => d.message === message), `${what}: every node is at it`);
      if (r?.$umid) check(await onEvery(nodes, `${r.$umid}:umid`, () => true).catch(() => false), `${what}: every node holds the transaction`);
      return r;
    };

    await written("without $instant", w, 0, "plain", 0, {}, false, false);
    for (let i = 0; i < (mixed ? 4 : nodeCount); i++) {
      await written(`broadcast, entry ${mixed ? 0 : i}`, w, i, `instant-${i}`, mixed ? 0 : i, { $instant: true });
    }

    // One that follows on the same stream waits for the one before it
    for (let i = 0; i < 5; i++) {
      const a = await submit(nodes[0].baseUrl, { ...(hotTransaction(w, 0, `first-${i}`) as object), $instant: true });
      const b = await submit(nodes[0].baseUrl, hotTransaction(w, 0, `second-${i}`));
      check(!a.$summary.errors && b.$summary.commit > 0 && !b.$summary.errors, `same stream straight after, ${i}: ${brief(b)}`);
      check(await onEvery(nodes, stream(0), (d) => d.message === `second-${i}`), `same stream straight after, ${i}: every node is at the second`);
      check(await onEvery(nodes, `${a.$umid}:umid`, () => true), `same stream straight after, ${i}: every node holds the first`);
    }
    // Several at once, all on one stream
    const burst = await Promise.all([0, 1, 2, 3].map((i) => submit(nodes[0].baseUrl, { ...(hotTransaction(w, 1, `burst-${i}`) as object), $instant: true })));
    for (const [i, r] of burst.entries()) check(!!r.$umid && (await onEvery(nodes, `${r.$umid}:umid`, () => true)), `four at once on one stream, ${i}: every node holds it ${brief(r)}`);
    check(await onEvery(nodes, stream(1), (d) => /^burst-/.test(d.message)), "four at once on one stream: every node is at the same revision");

    // The entry node votes no: not answered early, nothing is written
    const no = await submit(nodes[0].baseUrl, { ...(hotTransaction(w, 2, "") as object), $instant: true });
    check(no?.$summary?.commit === 0 && no.$summary.errors?.length > 0, `refused: ${brief(no)}`);
    await written("after a refused one", w, 2, "after", 0, { $instant: true });

    // A contract that writes nothing
    const none = await setupWorkload(nodes, "no-write", 1);
    await sleep(1000);
    const quiet = await submit(nodes[0].baseUrl, { ...(hotTransaction(none, 0, "x") as object), $instant: true });
    check(quiet?.$summary?.vote > 0 && !quiet.$summary.errors, `no-write contract: ${brief(quiet)}`);
    const normal = await submit(nodes[0].baseUrl, hotTransaction(none, 0, "x"));
    check(normal?.$summary?.commit > 0 && !normal.$summary.errors, `no-write contract, a normal one after it: ${brief(normal)}`);

    // Territorial: each node named, and entering at the node named or at another
    for (let i = 0; i < nodeCount; i++) {
      await written(`territorial, entry 0 named ${i}`, w, 2, `terri-${i}`, 0, { $instant: true, $territoriality: refs[i] });
    }
    // Leader mode where the contract does not take it (votes decide)
    const votes = mixed ? ownedByFirst(w) : 3;
    if (votes >= 0) await written("$leader the contract does not take", w, votes, "leader-no", 0, { $instant: true }, true, false);
    // A signed transaction with $unanimous
    await written("$unanimous", w, 3, "all", 0, { $instant: true, $unanimous: true });

    const lead = await setupWorkload(nodes, "returner-leader", 8);
    await sleep(1000);
    const led = mixed ? ownedByFirst(lead) : 0;
    if (led >= 0) {
      const r = await submit(nodes[0].baseUrl, { ...(hotTransaction(lead, led, "lead", true) as object), $instant: true });
      check(r?.$summary?.commit > 0, `leader: committed in the answer ${brief(r)}`);
      check(await onEvery(nodes, lead.identities[led].streamId, (d) => d.message === "lead"), "leader: every node is at it");
    }

    // Consensus does not need every node
    if (nodeCount === 4 && !mixed) {
      await harness.killNode(3);
      const up = nodes.slice(0, 3);
      const down = await submit(nodes[0].baseUrl, { ...(hotTransaction(w, 2, "one-down") as object), $instant: true });
      check(await onEvery(up, stream(2), (d) => d.message === "one-down"), `one node down: the other three are at it ${brief(down)}`);
    }
  });
}

(async () => {
  const sizes = process.env.AL_NODES ? [Number(process.env.AL_NODES)] : [3, 4];
  for (const [i, size] of sizes.entries()) await suite(size, 7310 + i * 100);
  console.log(failures ? `FAILED (${failures})` : "PASSED");
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
