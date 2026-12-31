/**
 * Live check of what a client is told while nodes are down, on four nodes of
 * which three are needed for consensus:
 *  - no transaction is sent and a node stops, then another: the others see each
 *    as away within 5 seconds, the first $instant transaction after that is
 *    refused, and both are home again once they are restarted;
 *  - clients that write the same streams through every node: no answer has
 *    `Bad Neighbour Payload`;
 *  - one node down: ordinary transactions commit, and one the contract votes
 *    against is answered, and its stream free, without waiting for that node;
 *  - one node down, and a worker process of another ends, then its standby one:
 *    each is replaced, and that node stays up and commits on all its workers;
 *  - two down: a transaction under way is answered with a failure soon after
 *    `tooFewNodesSeconds`, and later ones at once, all but one in each such
 *    period, saying they were not sent;
 *  - the nodes back: transactions commit again;
 *  - after the conflict and at the end every node has the same revisions.
 *
 * The time limits are far above what a quiet machine needs, and below the waits
 * for a node that does not answer (10 seconds after a refusal, 73 for votes).
 *
 *   npm run test:network:node-down
 *   npm run test:network:node-down -- <directory>   with the nodes of another built checkout
 */
import { hotTransaction, isCommitted, reasonOf, setupWorkload, sleep, withNetwork } from "../stress/lib/workload";
import * as fs from "fs";
import { collectDescendantPids } from "./harness";
import { requestJson, storageGet } from "./http";

const NODES = 4;
const TOO_FEW_SECONDS = 4;
/** An answer that waits for no node that is down */
const AT_ONCE = 6_000;
/** How soon a node that stopped is seen as away when nothing is sent to it */
const NOTICED = 5_000;
/** One that waits for tooFewNodesSeconds, and then up to 3 seconds to confirm */
const AFTER_TOO_FEW = 40_000;
/** Longer than any answer takes, so that a slow one is measured and not cut off */
const ANSWER = 180_000;
const CONFLICT_MS = 30_000;
const WRITERS = 12;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

withNetwork(
  { nodeCount: NODES, basePort: 6410, readyTimeoutMs: 60000, codeDir: process.argv[2], config: { tooFewNodesSeconds: TOO_FEW_SECONDS } },
  async (harness, nodes) => {
    let failures = 0;
    const check = (ok: boolean, message: string) => {
      console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
      if (!ok) failures++;
    };

    const w = await setupWorkload(nodes, "returner", 6);
    const ALL = w.identities.map((_, s) => s);
    // The conflict has streams of its own
    const SHARED = [0, 1, 2], OWN = [3, 4, 5];
    let sent = 0;

    /** Writes a stream through a node. The contract votes against one without a message */
    const send = async (stream: number, node: number, { message = `m${++sent}`, ...body }: any = {}) => {
      const at = Date.now();
      const tx: any = { ...(hotTransaction(w, stream, message) as any), ...body };
      const reply = await requestJson(nodes[node].baseUrl, "POST", tx, ANSWER).catch((error) => error);
      return { committed: isCommitted(reply) && reply.$summary?.commit > 0, why: reasonOf(reply), ms: Date.now() - at };
    };
    const refused = { message: "" };

    const revisions = (stream: number, of: number[]) =>
      Promise.all(of.map((n) => storageGet(nodes[n].storageUrl, w.identities[stream].streamId).then((doc) => String(doc?._rev), () => "none")));
    /** The streams that still differ between nodes, given time to be brought level */
    const apart = async (streams: number[], of = nodes.map((n) => n.index)) => {
      const until = Date.now() + 60_000;
      for (;;) {
        const differ: string[] = [];
        for (const s of streams) {
          const revs = await revisions(s, of);
          if (new Set(revs).size > 1 || revs[0] === "none" || revs[0] === "undefined") differ.push(`stream ${s}: ${revs.map((rev) => rev.slice(0, 8))}`);
        }
        if (!differ.length || Date.now() > until) return differ;
        await sleep(500);
      }
    };
    /** Sends until one commits, for up to a minute */
    const commits = async (stream: number, node: number) => {
      const until = Date.now() + 60_000;
      for (;;) {
        const r = await send(stream, node);
        if (r.committed || Date.now() > until) return r;
        await sleep(500);
      }
    };

    console.log("\nan idle network");
    const status = (node: number): Promise<any> => requestJson(nodes[node].baseUrl + "/a/status", "GET", undefined, 5_000);
    const references = await Promise.all(nodes.map(async (n) => (await status(n.index)).reference));
    /** Waits until each of these nodes sees this one as home, or as away, and says how long that took and which do not */
    const seen = async (node: number, home: boolean, by: number[], limit: number) => {
      const at = Date.now();
      for (;;) {
        const views = await Promise.all(by.map((n) => status(n).then((s) => s.neighbourhood.neighbours[references[node]].isHome, () => undefined)));
        const not = by.filter((_, i) => views[i] !== home);
        if (!not.length || Date.now() - at > limit) return { not, ms: Date.now() - at };
        await sleep(100);
      }
    };
    await sleep(3_000);
    for (const [node, how, by] of [[3, "stopped", [0, 1, 2]], [2, "killed", [0, 1]]] as [number, string, number[]][]) {
      await (how === "stopped" ? harness.killNode(node) : harness.crashNode(node));
      const { not, ms } = await seen(node, false, by, NOTICED);
      check(!not.length, `node ${node} is ${how}: the others see it as away within ${seconds(NOTICED)} (${not.length ? `not nodes ${not}` : seconds(ms)})`);
    }
    await sleep((TOO_FEW_SECONDS + 1) * 1000);
    for (const node of [0, 1]) {
      const r = await send(OWN[node], node, { $instant: true });
      check(!r.committed && r.why.includes("the transaction was not sent") && r.ms < AT_ONCE, `with two down the first $instant transaction sent to node ${node} is refused (${seconds(r.ms)}, ${r.why})`);
    }
    for (const node of [2, 3]) await harness.restartNode(node);
    for (const node of [2, 3]) {
      const { not, ms } = await seen(node, true, [0, 1], 30_000);
      check(!not.length, `node ${node} is restarted: it is home again${not.length ? `, but not for nodes ${not}` : ` (${seconds(ms)})`}`);
    }
    const back = await Promise.all(OWN.map((s) => commits(s, s % NODES)));
    check(back.every((a) => a.committed), `and ${back.filter((a) => a.committed).length} of ${back.length} streams take a transaction`);

    console.log(`\nconflict: ${WRITERS} clients on ${SHARED.length} streams for ${seconds(CONFLICT_MS)}`);
    const end = Date.now() + CONFLICT_MS;
    const answers: Awaited<ReturnType<typeof send>>[] = [];
    await Promise.all(
      Array.from({ length: WRITERS }, async (_, c) => {
        while (Date.now() < end) answers.push(await send(SHARED[c % SHARED.length], c % NODES));
      })
    );
    const bad = answers.filter((a) => a.why.includes("Bad Neighbour Payload")).length;
    const wrote = answers.filter((a) => a.committed).length;
    console.log(`  ${answers.length} sent, ${wrote} committed`);
    check(wrote > 0, "some of them commit");
    check(bad === 0, `none is answered with "Bad Neighbour Payload"${bad ? ` (${bad} were)` : ""}`);
    let differ = await apart(SHARED);
    check(!differ.length, `every node has the same revision of each stream${differ.length ? ` (${differ.join("; ")})` : ""}`);

    console.log("\none node down");
    await harness.crashNode(3);
    // The $unanimous one first: later it would be refused, as it needs every node
    for (const [what, body] of [["a $unanimous vote refusal", { $unanimous: true }], ["a vote refusal", {}]] as [string, any][]) {
      const refusal = send(OWN[0], 0, { ...refused, ...body });
      await sleep(100);
      const [no, behind] = await Promise.all([refusal, send(OWN[0], 1)]);
      check(!no.committed && no.why.includes("Vote Failure"), `${what} is answered with the reason${no.why.includes("Vote Failure") ? "" : `: ${no.why}`}`);
      check(no.ms < AT_ONCE, `  within ${seconds(AT_ONCE)} (${seconds(no.ms)})`);
      check(behind.committed && behind.ms < AT_ONCE, `  and a write behind it on the stream commits within ${seconds(AT_ONCE)} (${seconds(behind.ms)}${behind.committed ? "" : `, ${behind.why}`})`);
    }
    const ordinary = [];
    for (let i = 0; i < 15; i++) ordinary.push(await send(OWN[i % OWN.length], i % 3));
    const failed = ordinary.filter((a) => !a.committed);
    check(!failed.length, `${ordinary.length - failed.length} of ${ordinary.length} ordinary transactions commit, the slowest in ${seconds(Math.max(...ordinary.map((a) => a.ms)))}${failed.length ? `: ${failed[0].why}` : ""}`);

    console.log("\none node down, and worker processes of another end");
    const main = nodes[0].child;
    /** The worker processes of node 0 in the order they were started: the standby one is last */
    const workers = () =>
      collectDescendantPids(main.pid!).filter((pid) => {
        try {
          return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("network/process");
        } catch {
          return false;
        }
      });
    const count = workers().length;
    for (const [which, index] of [["a worker", 0], ["the standby worker", -1]] as [string, number][]) {
      const ended = workers().at(index);
      if (ended) process.kill(ended, "SIGKILL");
      // It is replaced a second later, and the new one set up a second after that
      await sleep(5_000);
      const replaced = workers();
      check(!!ended && main.exitCode === null, `${which} ends: the node stays up${main.exitCode === null ? "" : ` (it exited with code ${main.exitCode})`}`);
      check(replaced.length === count && !replaced.includes(ended!), `  and has ${count} worker processes again${replaced.length === count ? "" : ` (${replaced.length})`}`);
      // Each worker in turn is given a transaction
      const after = [];
      for (let i = 0; i < count * 2; i++) after.push(await send(OWN[i % OWN.length], 0));
      const not = after.filter((a) => !a.committed);
      check(!not.length, `  and ${after.length - not.length} of ${after.length} transactions sent to it commit${not.length ? `: ${not[0].why}` : ""}`);
    }

    console.log("\ntwo nodes down");
    const level = await apart(OWN, [0, 1]);
    check(!level.length, `nodes 0 and 1 have the same revisions before it${level.length ? ` (${level.join("; ")})` : ""}`);
    const before = await Promise.all(OWN.map((s) => revisions(s, [0, 1])));
    await harness.crashNode(2);
    const under = await send(OWN[0], 0);
    check(!under.committed && under.why.includes("Too Few Nodes Available"), `a transaction under way fails, as too few nodes are available${under.why.includes("Too Few") ? "" : `: ${under.why}`}`);
    check(under.ms < AFTER_TOO_FEW, `  within ${seconds(AFTER_TOO_FEW)} (${seconds(under.ms)})`);
    // Each node goes by its own view, and this one may not have sent the other anything yet
    await Promise.all([0, 1].map((n) => send(OWN[n + 1], n)));
    await sleep((TOO_FEW_SECONDS + 1) * 1000);
    for (const node of [0, 1]) {
      // One is let through in every tooFewNodesSeconds
      const later = await Promise.all(OWN.map((stream) => send(stream, node)));
      const unsent = later.filter((a) => a.why.includes("the transaction was not sent"));
      const slow = Math.max(0, ...unsent.map((a) => a.ms));
      check(later.every((a) => !a.committed) && unsent.length >= later.length - 1, `node ${node} says at least ${later.length - 1} of ${later.length} later ones were not sent${unsent.length >= later.length - 1 ? "" : `: ${later.map((a) => a.why).join(" | ")}`}`);
      check(unsent.length > 0 && slow < AT_ONCE, `  within ${seconds(AT_ONCE)} (${unsent.length ? seconds(slow) : "none were"})`);
      check(later.every((a) => a.ms < AFTER_TOO_FEW), `  and all are answered within ${seconds(AFTER_TOO_FEW)} (${seconds(Math.max(...later.map((a) => a.ms)))})`);
    }
    const now = await Promise.all(OWN.map((s) => revisions(s, [0, 1])));
    check(JSON.stringify(now) === JSON.stringify(before), "none of them is written");

    console.log("\nthe nodes back");
    await harness.restartNode(2);
    const third = await commits(OWN[0], 0);
    check(third.committed, `with three nodes a transaction commits${third.committed ? "" : `: ${third.why}`}`);
    await harness.restartNode(3);
    const again = await Promise.all(ALL.map((s) => commits(s, s % NODES)));
    check(again.every((a) => a.committed), `with all four ${again.filter((a) => a.committed).length} of ${again.length} streams take a new transaction`);
    differ = await apart(ALL);
    check(!differ.length, `every node has the same revision of each stream${differ.length ? ` (${differ.join("; ")})` : ""}`);

    console.log(failures ? `\nFAILED (${failures})` : "\nPASSED");
    if (failures) process.exitCode = 1;
  }
).then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e); process.exit(2); });
