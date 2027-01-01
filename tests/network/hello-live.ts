import { ActiveCrypto } from "@activeledger/activecrypto";
import { NetworkHarness } from "./harness";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";

const ok = (m: string) => console.log("  ✔ " + m);
let failed = false;
const check = (cond: boolean, m: string) => {
  if (cond) ok(m);
  else {
    failed = true;
    console.log("  ✘ " + m);
  }
};
const get = (url: string, headers: { [name: string]: string } = {}): Promise<any> =>
  new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The signed hello between real nodes: neighbours pair through it, a direct
 * ask gets an answer signed by that node's key, and a node that behaves like
 * one from before the hello (it neither asks nor answers) still pairs.
 */
(async () => {
  const harness = new NetworkHarness({ nodeCount: 4, basePort: 7950, readyTimeoutMs: 40000, config: { remote: true } } as any);
  try {
    const nodes: any[] = await harness.start();
    const status = (i: number) => get(`${(harness as any).nodes[i].baseUrl}/a/status`);

    console.log("== Neighbours pair through the hello ==");
    const s0: any = await status(0);
    const others = Object.entries<any>(s0.neighbourhood.neighbours).filter(([ref]) => ref !== s0.reference);
    check(others.length === 3 && others.every(([, n]) => n.isHome), "node 1 has its three neighbours home");
    check(
      others.every(([, n]) => n.peer && typeof n.peer.build === "number" && n.peer.version),
      "each carries the version and build it reported in its hello"
    );

    console.log("== A direct ask is answered, signed by the node's key ==");
    const s1: any = await status(1);
    const nonce = "abcdef0123456789";
    const reply: any = await get(`${(harness as any).nodes[1].baseUrl}/a/hello`, {
      "X-Activeledger": s0.reference,
      "X-Activeledger-Nonce": nonce,
    });
    check(reply?.hello?.nonce === nonce, "the nonce comes back");
    check(reply?.hello?.reference === s1.reference && reply?.hello?.knows === true && reply?.hello?.ready === true, "it names itself, knows the asker and is ready");
    const key = new ActiveCrypto.KeyPair("rsa", Buffer.from(s1.pem, "base64").toString());
    check(key.verify(JSON.stringify(reply.hello), reply.signature) === true, "the signature verifies against the node's public key");
    check(key.verify(JSON.stringify({ ...reply.hello, knows: false }), reply.signature) === false, "and not against an altered answer");
    const stranger: any = await get(`${(harness as any).nodes[1].baseUrl}/a/hello`, {
      "X-Activeledger": "not-a-neighbour",
      "X-Activeledger-Nonce": "n",
    });
    check(stranger?.hello?.knows === false && stranger.hello.version === undefined, "a stranger is told it is not known, and nothing else");

    console.log("== A build raised by a reload shows on the others without pairing again ==");
    const configFile = path.join(nodes[2].dataDir, "config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    const s2: any = await status(2);
    const built = config.build;
    const seen2 = async () => (await status(0) as any).neighbourhood.neighbours[s2.reference];
    const earlier: any = await seen2();
    check(earlier.peer.build === built, `node 1 shows node 3 at build ${built}`);
    fs.writeFileSync(configFile, JSON.stringify({ ...config, build: built + 1 }, null, 2));
    await get(`${nodes[2].baseUrl}/a/admin-reload`).catch(() => undefined); // the answer is not JSON
    await sleep(11000);
    const later: any = await seen2();
    check((await status(2) as any).node.build === built + 1, "node 3 runs at the new build");
    check(later.peer.build === built + 1, "node 1 shows it on the first read");
    check(later.isHome && later.since === earlier.since, "and node 3 stayed home on node 1 all along");
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    await get(`${nodes[2].baseUrl}/a/admin-reload`).catch(() => undefined);

    console.log("== A node from before the hello still pairs ==");
    await harness.killNode(3);
    const nodeEnv = process.env.NODE_ENV;
    process.env.AL_NO_HELLO = "1";
    process.env.NODE_ENV = "test";
    try {
      await harness.restartNode(3);
    } finally {
      delete process.env.AL_NO_HELLO;
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
    }
    // Node 1 asks everyone afresh when it starts
    await harness.killNode(0);
    await harness.restartNode(0);
    await sleep(6000);
    const after: any = await status(0);
    const entries = Object.entries<any>(after.neighbourhood.neighbours).filter(([ref]) => ref !== after.reference);
    check(entries.length === 3 && entries.every(([, n]) => n.isHome), "node 1 sees all three neighbours home again");
    check(entries.filter(([, n]) => !n.peer).length === 1, "exactly one has no hello on record: the one that does not answer it");
    const s3: any = await status(3);
    const seen3 = Object.entries<any>(s3.neighbourhood.neighbours).filter(([ref]) => ref !== s3.reference);
    check(seen3.length === 3 && seen3.every(([, n]) => n.isHome), "and that node has all three home too");
  } finally {
    await harness.stop();
    harness.cleanupIfPassed();
  }
  console.log(failed ? "FAILED" : "PASSED");
  process.exit(failed ? 1 : 0);
})();
