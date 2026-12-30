/**
 * Live check of $tx.$expire while many writers meet on one stream: a node starts
 * no attempt at a transaction after its date, and one still waiting for the stream
 * on the node it was sent to is not started either. So once the attempts the other
 * nodes had at the date have had their time the network commits nothing more, and
 * every client has its answer. For broadcast and for territorial transactions:
 *  - the stream has no more new revisions than there were transactions (how many
 *    commit before the date varies, and with this many writers can be none);
 *  - transactions still waiting for the stream are told `Transaction Expired`;
 *  - no node takes the stream to a new revision later than the time allowed. A node
 *    that copies a revision others already have is not a new one;
 *  - every node ends on the same revision, given the time a node that gave up
 *    waiting takes to copy what the others committed;
 *  - a new transaction on the stream then commits.
 *
 *   npm run test:network:expire
 */
import { hotTransaction, setupWorkload, sleep, timedSubmit, withNetwork } from "../stress/lib/workload";
import { requestJson, storageGet } from "./http";

const NODES = 4;
// A node gives up on a stream after 7 seconds, and looks at that at least every 2 seconds
const WAIT = 9_000;
// The entry node can ask the others for 3 seconds before it answers. Some to spare on top.
const ANSWER = 3_000 + 2_000;
// The entry node has the stream when an attempt is under way at the date. The others can still wait
// for it: all at once when it is broadcast, each in turn when it is territorial.
const MODES = [
  { mode: "broadcast", ttl: 10_000, copies: 4, allowed: WAIT + ANSWER },
  { mode: "territorial", ttl: 25_000, copies: 1, allowed: (NODES - 1) * WAIT + ANSWER },
];
// The last time a node that gave up looks at what the others committed (GIVEN_UP_DELAYS), and some to spare
const REPAIR = 30_000 + 5_000;

withNetwork({ nodeCount: NODES, basePort: 5790, readyTimeoutMs: 60000 }, async (_h, nodes) => {
  let failures = 0;
  const check = (ok: boolean, message: string) => {
    console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
    if (!ok) failures++;
  };
  const refs: string[] = [];
  for (const n of nodes) refs.push((await requestJson(`${n.baseUrl}/a/status`, "GET")).reference);

  const streams = 8;
  const w = await setupWorkload(nodes, "returner", streams * 2);
  for (const [m, { mode, ttl, copies, allowed }] of MODES.entries()) {
    console.log(`\n${mode}`);
    const mine = Array.from({ length: streams }, (_, s) => m * streams + s);
    const position = async (node: number, s: number) =>
      parseInt((await storageGet(nodes[node].storageUrl, w.identities[s].streamId))._rev, 10);
    // The furthest any node is on each stream
    const total = async () =>
      (await Promise.all(mine.map(async (s) => Math.max(...(await Promise.all(nodes.map((_, n) => position(n, s)))))))).reduce((a, b) => a + b, 0);
    const notTheSame = async () => {
      const apart: number[] = [];
      for (const s of mine) {
        const revs = await Promise.all(nodes.map(async (n) => (await storageGet(n.storageUrl, w.identities[s].streamId))._rev));
        if (new Set(revs).size !== 1) apart.push(s);
      }
      return apart;
    };

    const before = await total();
    const expire = Date.now() + ttl;
    const $expire = new Date(expire).toISOString();
    const sends: Promise<any>[] = [];
    for (const s of mine) {
      for (let n = 0; n < NODES; n++) {
        for (let copy = 0; copy < copies; copy++) {
          const $tx = { ...hotTransaction(w, s, `${mode}-${s}-${n}-${copy}`, false).$tx, $expire };
          const id = w.identities[s];
          const body = { ...(mode === "territorial" ? { $territoriality: refs[n] } : {}), $tx, $sigs: { [id.streamId]: id.keyPair.sign($tx) } };
          sends.push(requestJson(nodes[n].baseUrl, "POST", body, 400_000));
        }
      }
    }
    let answered = 0;
    const answers = Promise.all(sends.map((s) => s.finally(() => (answered = Date.now()))));
    await sleep(expire + allowed - Date.now());
    const atLimit = await total();
    const replies = await answers;
    await sleep(8000);
    let apart = await notTheSame();
    while (apart.length && Date.now() < expire + allowed + REPAIR) {
      await sleep(1000);
      apart = await notTheSame();
    }
    const final = await total();

    const committed = replies.filter((r) => r.$summary?.commit > 0).length;
    const expired = replies.filter((r) => String(r.$summary?.errors?.[0]).startsWith("Transaction Expired : ")).length;
    console.log(`  ${replies.length} sent, ${committed} told committed, ${expired} told expired, ${final - before} revisions, last answer ${((answered - expire) / 1000).toFixed(1)} s after the date`);
    check(final - before <= replies.length, "no more revisions than transactions");
    check(expired > 0, "some transactions were told they had expired");
    check(final === atLimit, `nothing new was committed later than ${allowed / 1000} s after the date (${final - atLimit})`);
    check(answered - expire <= allowed, "every client was answered by then");
    check(!apart.length, `every node is on the same revision of each stream${apart.length ? ` (not ${apart})` : ""}`);
    const next = await timedSubmit(nodes[0].baseUrl, hotTransaction(w, mine[0], `${mode}-after`, false));
    check(next.committed, `a new transaction commits afterwards${next.committed ? "" : `: ${next.reason}`}`);
  }
  console.log(failures ? `\nFAILED (${failures})` : "\nPASSED");
  if (failures) process.exitCode = 1;
}).then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e); process.exit(2); });
