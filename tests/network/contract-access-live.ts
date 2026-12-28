/**
 * Live check, on four nodes, of what a contract may use on both sides of
 * build 51360:
 *
 *  - below it a contract gets an http address on another machine and each node
 *    logs it, and a contract called by its label keeps contract data
 *  - at it the same transactions are refused by every node with the reason,
 *    https and a call by id work, and so does http to a host in allowHttp
 *
 *   npm run test:network:contract-access
 */

import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { makeSelfSigned } from "../../packages/agent/src/x509";
import { withNetwork } from "../stress/lib/workload";
import { Identity, deployContract, onboard, registerNamespace } from "./actions";
import { storageGet, submit } from "./http";
import { NetworkNode } from "./harness";

const LEVEL = 51360;
const NAMESPACE = "access";
const DATA_REFUSED = "Contract data needs the contract's id, not its label";
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const said = (r: any) => JSON.stringify(r?.$summary ?? r).slice(0, 400);

async function main(): Promise<number> {
  // This machine's address on its network: another machine, as a contract sees it
  const address = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
  if (!address) throw new Error("This check needs a network address besides loopback");
  const answer = (_q: any, r: any) => (r.setHeader("content-type", "application/json"), r.end('{"rate":7}'));
  const { certPem, keyPem } = makeSelfSigned({ hostnames: ["rates.test"], addresses: [address] } as any);
  const listen = (server: any): Promise<number> => new Promise((done) => server.listen(0, address, () => done(server.address().port)));
  const plain = await listen(http.createServer(answer)), listed = await listen(http.createServer(answer));
  const secure = await listen(https.createServer({ cert: certPem, key: keyPem }, answer));

  await withNetwork({ nodeCount: 4, basePort: 6210, readyTimeoutMs: 60000, config: { build: LEVEL - 1 } }, async (harness, nodes) => {
    const admin: Identity = await onboard(nodes[0].baseUrl);
    await registerNamespace(nodes[0].baseUrl, admin, NAMESPACE);
    await sleep(1000);
    const id = await deployContract(nodes[0].baseUrl, admin, NAMESPACE, "access", path.join(__dirname, "contracts/contract-access-contract.ts"));
    await sleep(1500);
    const link = { $namespace: "default", $contract: "contract", $entry: "link", $i: { [admin.streamId]: { namespace: NAMESPACE, contract: id, link: "desk" } }, $o: { [id]: {} } };
    const linked = await submit(nodes[0].baseUrl, { $tx: link, $sigs: { [admin.streamId]: admin.keyPair.sign(link) } });
    check(committed(linked), `the contract gets the label desk (${said(linked)})`);
    const user = await onboard(nodes[1].baseUrl);
    await sleep(1000);

    let sent = 0;
    const send = async ($contract: string, order: any, $data = false) => {
      const $tx = { $namespace: NAMESPACE, $contract, $i: { [user.streamId]: {} }, $o: { [user.streamId]: { ...order, n: ++sent } }, ...($data ? { $data: true } : {}) };
      const r = await submit(nodes[sent % 4].baseUrl, { $tx, $sigs: { [user.streamId]: user.keyPair.sign($tx) } });
      await sleep(400);
      return r;
    };
    const agree = async (doc: string, what: string, until: (d: any) => boolean) => {
      let copies: string[] = [];
      for (let i = 0; i < 40; i++) {
        copies = await Promise.all(nodes.map((n) => storageGet(n.storageUrl, doc).then((d) => JSON.stringify(d), (e) => `error ${e}`)));
        if (copies.every((c) => c === copies[0]) && until(JSON.parse(copies[0]))) return check(true, what);
        await sleep(250);
      }
      check(false, `${what}: ${copies.map((c) => c.slice(0, 160)).join(" | ")}`);
    };
    const refusedBy = (r: any, reason: string) => {
      const errors: string[] = (r?.$summary?.errors ?? []).map(String);
      return !r?.$summary?.commit && errors.length > 0 && errors.every((e) => e.includes(reason));
    };
    const logs = () => nodes.map((n) => fs.readFileSync(n.logPath, "utf8"));
    const get = (port: number, scheme = "http") => ({ op: "get", url: `${scheme}://${address}:${port}/rate` });
    let r: any;

    console.log(`== at build ${LEVEL - 1}`);
    r = await send("desk", get(plain));
    check(committed(r), `http commits (${said(r)})`);
    r = await send("desk", get(secure, "https"));
    check(committed(r), `https commits (${said(r)})`);
    check(logs().every((l) => l.includes(`connects to ${address}:${plain} without TLS`) && !l.includes(`${address}:${secure} without TLS`)), "every node logged the http address, and not the https one");
    check(logs().every((l) => l.includes(`Contract label ${NAMESPACE}/desk: labels are deprecated; call the contract by its id (${id})`)), "every node logged that the label is deprecated");
    r = await send("desk", { op: "count" }, true);
    check(committed(r), `a label writes contract data (${said(r)})`);
    await agree("desk:data", "every node holds desk:data", (d) => d.data?.count === 1);

    console.log(`== raising every node to ${LEVEL}`);
    for (const node of nodes as NetworkNode[]) {
      const file = path.join(path.dirname(node.logPath), "config.json");
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      config.build = LEVEL;
      config.security = { ...(config.security ?? {}), namespace: { ...(config.security?.namespace ?? {}), [NAMESPACE]: { allowHttp: [`${address}:${listed}`] } } };
      fs.writeFileSync(file, JSON.stringify(config));
    }
    await Promise.all(nodes.map((_n, i) => harness.killNode(i)));
    await Promise.all(nodes.map((_n, i) => harness.restartNode(i)));
    await sleep(5000);

    r = await send("desk", { op: "write" });
    check(committed(r), `a label without contract data commits (${said(r)})`);
    r = await send("desk", get(plain));
    check(refusedBy(r, `A connection to ${address}:${plain} without TLS`), `http is refused, naming the host (${said(r)})`);
    check(logs().every((l) => l.includes(`refused a connection to ${address}:${plain} without TLS`)), "by every node");
    r = await send("desk", get(secure, "https"));
    check(committed(r), `https commits (${said(r)})`);
    r = await send("desk", get(listed));
    check(committed(r), `http to a host in allowHttp commits (${said(r)})`);
    r = await send("desk", { op: "count" }, true);
    check(refusedBy(r, DATA_REFUSED), `a declared label write is refused (${said(r)})`);
    r = await send("desk", { op: "count" });
    check(!r?.$summary?.commit && said(r).includes(DATA_REFUSED), `an undeclared one, which also reads, too (${said(r)})`);
    const began = Date.now();
    r = await send(id, { op: "count" }, true);
    check(committed(r) && Date.now() - began < 5000, `by id it is written, and nothing waits on the refused ones (${said(r)})`);
    r = await send(id, { op: "count" }, true);
    check(committed(r), `and read and written again (${said(r)})`);
    await agree(`${id}:data`, "every node holds the id's data", (d) => d.data?.count === 2);
    await agree("desk:data", "desk:data is left as it was", (d) => d.data?.count === 1);
    await agree(user.streamId, "every node holds the same stream", (d) => d.count === 2);
    await agree(`${user.streamId}:stream`, "and its meta", (d) => !!d._rev);
  });
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
