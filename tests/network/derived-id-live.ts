/**
 * Live check of build 51370 on real 4-node networks: with the transaction id
 * check at "log" and at "enforce", every kind of transaction commits as it did
 * below that level, every node stores it under an id its content gives, and no
 * node logs a mismatch.
 *
 *   npx tsx tests/network/derived-id-live.ts [log|enforce|http|mixed|refusing|refusing-http ...]
 *
 * `log` and `enforce` use the stream between nodes; `http` is enforce without
 * it; `mixed` has two nodes at 51360 and two at 51370, as while an operator
 * raises the level. AL_PREVIOUS_DIR (a built checkout of the previous release)
 * puts the two lower nodes on that release. `refusing` has one node
 * that votes no, `refusing-http` the same without the stream. All run when none
 * is named.
 */

import * as fs from "fs";
import * as path from "path";
import { ActiveCrypto } from "../../packages/crypto/src";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { NetworkHarness, NetworkNode } from "./harness";
import { requestJson, storageGet, storagePut, submit } from "./http";
import { withNetwork } from "../stress/lib/workload";

const { TransactionId } = ActiveCrypto;
const LEVEL = TransactionId.DERIVED_BUILD;
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const why = (r: any) => JSON.stringify(r?.$summary ?? r).slice(0, 250);
const committed = (r: any) => r?.$summary?.commit > 0;
const inFiveMinutes = () => new Date(Date.now() + 300_000).toISOString();

async function until(fn: () => Promise<boolean>, ms = 20_000, every = 250): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn().catch(() => false)) return true;
    if (Date.now() > end) return false;
    await sleep(every);
  }
}

async function scenario(mode: string, basePort: number): Promise<void> {
  const mixed = mode === "mixed";
  const enforce = mode === "enforce" || mode === "http";
  const lower = (i: number) => mixed && i >= 2;
  const config = (i: number) => ({
    build: lower(i) ? 51360 : LEVEL,
    security: { transactionIdCheck: enforce ? "enforce" : "log" },
    // A finished transaction is forgotten soon, so a repeat is a new arrival
    releaseHoldSeconds: 4,
    releaseStubSeconds: 1,
    releaseTailSeconds: 1,
    ...(mode === "http" ? { p2pStream: false, p2pStreamServer: false } : {}),
  });
  console.log(`\n== ${mode}: build ${mixed ? `51360 on two nodes, ${LEVEL} on two` : LEVEL}, check at ${enforce ? "enforce" : "log"}`);

  await withNetwork({ nodeCount: 4, basePort, readyTimeoutMs: 60_000, config: config as any }, async (harness: NetworkHarness, nodes: NetworkNode[]) => {
    const previous = process.env.AL_PREVIOUS_DIR;
    if (mixed && previous) {
      for (const i of [2, 3]) {
        await harness.killNode(i);
        await harness.restartNode(i, previous);
      }
      await sleep(3000);
    }
    const live = () => harness.nodes;
    const base = nodes[0].baseUrl;
    const admin = await onboard(base);
    const ns = `d${Date.now().toString(36)}`;
    check(committed(await registerNamespace(base, admin, ns)), "a namespace is registered");
    const deploy = (name: string, file: string) => deployContract(base, admin, ns, name, path.join(__dirname, "contracts", file));
    const contract = await deploy("returner", "returner-contract.ts");
    const leading = await deploy("leading", "returner-leader-contract.ts");
    const users: Identity[] = [];
    for (let i = 0; i < 8; i++) users.push(await onboard(nodes[i % 4].baseUrl, i % 2 ? "secp256k1" : "rsa"));
    await sleep(1500);

    const umids: string[] = [];
    let heldAs = "";
    const build = (user: Identity, message: string, over: any = {}, top: any = {}): any => {
      const $tx = { $namespace: ns, $contract: contract, $i: { [user.streamId]: {} }, $o: { [user.streamId]: { message } }, ...over };
      return { $tx, $sigs: { [user.streamId]: user.keyPair.sign($tx) }, ...top };
    };
    const send = async (node: number, body: any): Promise<any> => {
      const r: any = await submit(live()[node].baseUrl, body).catch((e) => ({ error: String(e) }));
      if (committed(r) && r.$umid) umids.push(r.$umid);
      return r;
    };
    const agree = (user: Identity, message: string, ms?: number) =>
      until(async () => {
        const docs = await Promise.all(live().map((n) => storageGet(n.storageUrl, user.streamId)));
        return docs.every((d) => d?.message === message && d._rev === docs[0]._rev);
      }, ms);
    const all = async (what: string, make: (i: number) => [number, Identity, string, any, any?]) => {
      const sent = Array.from({ length: 8 }, (_, i) => make(i));
      const results = await Promise.all(sent.map(([node, user, message, over, top]) => send(node, build(user, message, over, top))));
      const bad = results.filter((r) => !committed(r));
      check(!bad.length, `${what}: ${results.length} of ${results.length} commit${bad.length ? ` - ${bad.length} did not, ${why(bad[0])}` : ""}`);
      const settled = await Promise.all(sent.map(([, user, message]) => agree(user, message)));
      check(settled.every(Boolean), `${what}: every node holds the same streams`);
    };

    for (const [name, expire] of [["without $expire", () => ({})], ["with $expire", () => ({ $expire: inFiveMinutes() })]] as const) {
      await all(`broadcast ${name}`, (i) => [i % 4, users[i], `b${name}${i}`, expire()]);
      await all(`$unanimous ${name}`, (i) => [(i + 1) % 4, users[i], `u${name}${i}`, expire(), { $unanimous: true }]);
      await all(`leader ${name}`, (i) => [(i + 2) % 4, users[i], `l${name}${i}`, { ...expire(), $contract: leading, $leader: true }]);
      const refs = await Promise.all(live().map(async (n) => (await requestJson(`${n.baseUrl}/a/status`, "GET")).reference));
      await all(`ring ${name}`, (i) => [i % 4, users[i], `t${name}${i}`, expire(), { $territoriality: refs[(i + (i >> 2)) % 4] }]);
    }

    // Two transactions on each stream at once: the locks queue them, or the entry node resends one
    {
      const results = await Promise.all(users.flatMap((user, i) => [0, 1].map((k) => send((i + k) % 4, build(user, `busy${k}`, k ? { $expire: inFiveMinutes() } : {})))));
      const good = results.filter(committed).length;
      console.log(`     two at once on each of 8 streams: ${good} of ${results.length} committed`);
      check(good >= 8, "two at once on a stream: at least one of each commits");
      check(await until(async () => {
        const docs = await Promise.all(users.map((u) => Promise.all(live().map((n) => storageGet(n.storageUrl, u.streamId)))));
        return docs.every((copies) => copies.every((d) => d?._rev === copies[0]._rev));
      }, 30_000), "and every node ends on the same streams");
    }

    // The entry node holds a stream differently: it repairs it and resends
    for (const [name, over] of [["without $expire", {}], ["with $expire", { $expire: inFiveMinutes() }]] as const) {
      const user = users[4];
      // A stream is not repaired twice within 1.5 seconds
      await sleep(3000);
      const held = await storageGet(live()[0].storageUrl, user.streamId);
      await storagePut(live()[0].storageUrl, user.streamId, { ...held, marker: Date.now() });
      const body = build(user, `resent ${name}`, over);
      const r = await send(0, body);
      check(committed(r), `a resend ${name} commits (${why(r)})`);
      const doc = await storageGet(live()[1].storageUrl, `${r.$umid}:umid`).catch(() => undefined);
      check(doc?.umid?.$attempt >= 1 && /^[0-9a-f]{64}$/.test(doc.umid.$replaces), `and is stored with its first id and attempt ${doc?.umid?.$attempt}`);
      check(await agree(user, `resent ${name}`), "and every node holds it");
      if ("$expire" in over) {
        await sleep(6000);
        const again = await Promise.all([0, 1, 2, 3].map((n) => submit(live()[n].baseUrl, body)));
        check(again.every((x: any) => /^Transaction Exists/.test(x.$summary?.errors?.[0] ?? "")), "and is known by its first id through every node");
      }
    }

    // One node holds it under its first id, the others commit the resend: that node follows them, without another write
    {
      const user = users[4], id = user.streamId, last = live()[3].storageUrl;
      await sleep(3000);
      const body = build(user, "held under two ids", { $expire: inFiveMinutes() });
      const first = (heldAs = TransactionId.of(body, LEVEL));
      const held = await storageGet(last, id), meta = await storageGet(last, `${id}:stream`);
      await storagePut(last, `${first}:umid`, { _id: `${first}:umid`, umid: { ...body, $umid: first, $datetime: new Date(), $nodes: {}, $streams: { new: [], updated: [{ id }] } } });
      await storagePut(last, id, { ...held, side: "first" });
      await storagePut(last, `${id}:stream`, { ...meta, umid: first });
      await storagePut(live()[0].storageUrl, id, { ...(await storageGet(live()[0].storageUrl, id)), marker: Date.now() });
      const r = await send(0, body);
      check(committed(r) && r.$umid !== first, `one a node holds under its first id commits as a resend (${why(r)})`);
      check(await agree(user, "held under two ids"), "and that node ends on the same stream as the others");
    }

    // A copy with a wrong signature, then the right one, while the first is still held
    {
      const user = users[1];
      const right = build(user, "right signature", { $expire: inFiveMinutes() });
      const wrong = { ...right, $sigs: { [user.streamId]: "00" + right.$sigs[user.streamId].slice(2) } };
      check(!committed(await send(0, wrong)), "a copy with a wrong signature does not commit");
      const r = await send(0, right);
      check(committed(r), `the right one sent after it commits (${why(r)})`);
      check(await agree(user, "right signature"), "and every node holds it");
    }

    // A node that was away gets the transactions it missed, and their umid documents
    if (!mixed) {
      const user = users[2];
      await harness.killNode(3);
      const from = umids.length;
      for (let i = 0; i < 3; i++) check(committed(await send(i, build(user, `away${i}`, i % 2 ? { $expire: inFiveMinutes() } : {}))), `one of four away: transaction ${i} commits`);
      await harness.restartNode(3);
      await sleep(4000);
      check(committed(await send(1, build(user, "back"))), "the next one after its return commits");
      check(await agree(user, "back", 40_000), "the node that was away holds the same stream");
      const missed = umids.slice(from);
      check(await until(async () => (await Promise.all(missed.map((u) => storageGet(live()[3].storageUrl, `${u}:umid`)))).every((d) => d?._id), 40_000), "and the umid documents it missed");
    }

    // Every stored transaction's id is the id of its content, on every node
    let documents = 0;
    const wrong: string[] = [];
    const missing: string[] = [];
    for (const umid of umids) {
      for (const node of live()) {
        if (lower(node.index)) continue;
        const doc = await storageGet(node.storageUrl, `${umid}:umid`).catch(() => undefined);
        if (!doc?.umid) missing.push(`${umid} on node ${node.index}`);
        else {
          documents++;
          const problem = TransactionId.problem(doc.umid);
          if (problem) wrong.push(`${umid} on node ${node.index}: ${problem}`);
        }
      }
    }
    check(!missing.length, `every committed transaction is stored on every node (${umids.length} transactions${missing.length ? `, missing ${missing.slice(0, 3).join(", ")}` : ""})`);
    const lines = harness.idCheckLines();
    if (mixed) {
      console.log(`     ${wrong.length} of ${documents} stored ids come from nodes below ${LEVEL}; ${lines.length} log line(s)`);
      check(wrong.length > 0 && lines.length > 0, "the log names the transactions entered at the nodes not raised yet");
    } else {
      check(!wrong.length, `every stored id is the id of its content (${documents} documents${wrong.length ? `, not ${wrong.slice(0, 3).join(", ")}` : ""})`);
      const own = (line: string) => line.includes(`it was committed as ${heldAs}`);
      const others = lines.filter((line) => !own(line));
      check(lines.some(own), "the node that held one under its first id says so");
      check(!others.length, `no node logged another${others.length ? `: ${others.slice(0, 3).join(" | ")}` : ""}`);
    }
    if (process.env.NETWORK_KEEP) fs.writeFileSync(path.join(harness.root, "umids.json"), JSON.stringify(umids));
  });
}

/**
 * One node of four votes no to every transaction with an $expire (its clock
 * allowance is next to nothing). Whichever node a transaction enters at, the
 * others are still asked, and nobody waits for a vote that does not come.
 */
async function refusing(mode: string, basePort: number): Promise<void> {
  const http = mode === "refusing-http";
  const REFUSES = 1;
  const config = (i: number) => ({
    build: LEVEL,
    security: { transactionIdCheck: "enforce", ...(i === REFUSES ? { clockDriftMs: 0.0001 } : {}) },
    ...(http ? { p2pStream: false, p2pStreamServer: false } : {}),
  });
  console.log(`\n== ${mode}: build ${LEVEL}, check at enforce, node ${REFUSES} votes no`);
  await withNetwork({ nodeCount: 4, basePort, readyTimeoutMs: 60_000, config: config as any }, async (_harness: NetworkHarness, nodes: NetworkNode[]) => {
    const admin = await onboard(nodes[0].baseUrl);
    const ns = `r${Date.now().toString(36)}`;
    await registerNamespace(nodes[0].baseUrl, admin, ns);
    const contract = await deployContract(nodes[0].baseUrl, admin, ns, "returner", path.join(__dirname, "contracts", "returner-contract.ts"));
    const refs = await Promise.all(nodes.map(async (n) => (await requestJson(`${n.baseUrl}/a/status`, "GET")).reference));
    for (const kind of ["broadcast", "ring", "unanimous"]) {
      for (const [entry, node] of nodes.entries()) {
        const user = await onboard(nodes[0].baseUrl);
        await sleep(400);
        const $tx = { $namespace: ns, $contract: contract, $i: { [user.streamId]: {} }, $o: { [user.streamId]: { message: "m" } }, $expire: inFiveMinutes() };
        const top = kind === "ring" ? { $territoriality: refs[entry] } : kind === "unanimous" ? { $unanimous: true } : {};
        const started = Date.now();
        const answer: any = await submit(node.baseUrl, { $tx, $sigs: { [user.streamId]: user.keyPair.sign($tx) }, ...top }).catch((e) => ({ error: String(e) }));
        const took = Date.now() - started;
        // A node does not hold its own client's transaction to the check
        const expected = kind !== "unanimous" || entry === REFUSES ? undefined : false;
        const ok = expected === false ? !committed(answer) && !answer.error : committed(answer);
        check(ok && took < 5000, `${kind} through node ${entry}: ${ok ? (expected === false ? "not committed" : "committed") : why(answer)}, answered in ${took} ms`);
        if (committed(answer)) {
          const others = nodes.filter((n) => n.index !== REFUSES);
          check(await until(async () => (await Promise.all(others.map((n) => storageGet(n.storageUrl, user.streamId)))).every((d) => d?.message === "m")), `${kind} through node ${entry}: the other nodes hold it`);
        }
      }
    }
  });
}

async function main(): Promise<number> {
  const modes = process.argv.slice(2).length ? process.argv.slice(2) : ["log", "enforce", "http", "mixed", "refusing", "refusing-http"];
  const deadline = setTimeout(() => {
    console.log("FAIL not finished in 10 minutes");
    process.kill(process.pid, "SIGTERM");
  }, 600_000);
  for (const [i, mode] of modes.entries()) {
    await (mode.startsWith("refusing") ? refusing : scenario)(mode, 6310 + i * 50).catch((e) => check(false, `${mode} aborted: ${e?.stack ?? e}`));
  }
  clearTimeout(deadline);
  console.log(failures ? `\n${failures} CHECKS FAILED` : "\nALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });
