/**
 * Live check of a 4-node network configured the way nodes in containers are:
 *
 *  - the storage listens on every interface (`db.selfhost.host: "0.0.0.0"`) and
 *    is reached by a host name (the db.url host name), not 127.0.0.1
 *  - each node's data folder exists before the node starts, with mode 0775 (a
 *    bind mount), and is given as an absolute `db.selfhost.dir`
 *  - `contractIsolation: "inprocess"`, `hybrid: []`, the level engine
 *  - contracts in their own namespace, whose policy lists the custom databases
 *    they may use (`allowDatabases`), write and read those databases through the
 *    contract egress guard, with the body as an object, as a JSON string, and as
 *    text/plain (5.12.1's storage request checks nearly refused that last one)
 *
 * Nodes must start without warnings or errors in their logs.
 *
 *   npm run test:network:docker-style
 */

import * as dns from "dns";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { deployContract, onboard, registerNamespace, runContract } from "./actions";
import { requestJson, requestJsonWithStatus, storageGet } from "./http";
import { withNetwork } from "../stress/lib/workload";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BASE = 6110;
const STORAGE = [0, 1, 2, 3].map((i) => BASE + i * 10 - 1);
const DATABASES = ["activeledger_wallets", "activeledger_deposits", "activeledger_fees"];
const committed = (r: any) => r?.$summary?.commit > 0 && !r?.$summary?.errors?.length;
const why = (r: any) => JSON.stringify(r?.$summary?.errors ?? r?.$summary ?? r).slice(0, 200);

/** The IPv4 address a name resolves to with the system resolver, as the node looks it up */
const lookup4 = (name: string) =>
  new Promise<string | undefined>((resolve) => dns.lookup(name, (e, address, family) => resolve(!e && family === 4 ? address : undefined)));

/**
 * A host name for the storage that resolves to this machine over IPv4, as a
 * container's own name does. `<host>.localdomain` is in most hosts files and
 * is not one of the names the store answers anyway, so it only works through
 * the db.url host name; the others are fallbacks.
 */
async function storageName(): Promise<{ name: string; extra: boolean }> {
  const own = os.hostname();
  for (const [name, extra] of [[`${own}.localdomain`, true], [own, false], ["localhost", false]] as Array<[string, boolean]>) {
    const address = await lookup4(name);
    if (address && address.startsWith("127.")) return { name, extra };
  }
  return { name: "localhost", extra: false };
}

/** This machine's first address on a network (as nodes in containers reach each other) */
function lanAddress(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")) return i.address;
  }
  return undefined;
}

/** Log lines above informational */
const loud = (log: string) => log.split("\n").filter((l) => /\b(WARN|ERROR|FATAL)\b/.test(l));

async function main(): Promise<number> {
  const { name, extra } = await storageName();
  const lan = lanAddress();
  console.log(`storage host name: ${name}${extra ? " (answered only because it is the db.url host name)" : ""}; network address: ${lan ?? "none"}`);

  // The data folders exist before the nodes start, group writable, as a bind mount is
  const mounts = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-docker-style-"));
  const dataDirs = STORAGE.map((_p, i) => {
    const dir = path.join(mounts, `data-${i}`);
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o775);
    return dir;
  });

  try {
    await withNetwork(
      {
        nodeCount: 4,
        basePort: BASE,
        readyTimeoutMs: 60000,
        config: (i: number) => ({
          hybrid: [],
          db: {
            url: `http://${name}:${STORAGE[i]}`,
            selfhost: { host: "0.0.0.0", engine: "level", dir: dataDirs[i] },
          },
          security: {
            contractIsolation: "inprocess",
            // Every node is on this one machine: each keeps contracts off the others' storage too, as its own
            contractEgress: { protect: STORAGE },
            // The network address is not localhost, so plain http to it has to be listed
            namespace: { varnir: { policy: { allowDatabases: DATABASES }, allowHttp: [name, ...(lan ? [lan] : [])].flatMap((h) => STORAGE.map((p) => `${h}:${p}`)) } },
          },
        }),
      },
      async (_h, nodes) => {
        console.log("== the nodes start cleanly");
        for (const node of nodes) {
          const lines = loud(fs.readFileSync(node.logPath, "utf8"));
          check(lines.length === 0, `node ${node.index} logged no warnings or errors starting${lines.length ? `:\n       ${lines.slice(0, 5).join("\n       ")}` : ""}`);
        }
        for (let i = 0; i < dataDirs.length; i++) {
          const mode = fs.statSync(dataDirs[i]).mode & 0o777;
          check(mode === 0o775, `node ${i} kept its data folder at 0775 (${mode.toString(8)})`);
        }

        console.log("== the storage answers by its host name and by network address");
        for (const node of nodes) {
          const byName = await requestJsonWithStatus(`http://${name}:${node.storagePort}/activeledger`, "GET").catch((e) => ({ statusCode: 0, data: String(e) }));
          check(byName.statusCode === 200, `node ${node.index} storage answers http://${name}:${node.storagePort} (${byName.statusCode})`);
          if (lan) {
            const byAddress = await requestJsonWithStatus(`http://${lan}:${node.storagePort}/activeledger`, "GET").catch((e) => ({ statusCode: 0, data: String(e) }));
            check(byAddress.statusCode === 200, `node ${node.index} storage answers on ${lan} (${byAddress.statusCode})`);
          }
          for (const db of DATABASES) await requestJson(`${node.storageUrl}/${db}`, "PUT");
        }

        console.log("== a namespace contract writes its custom databases through the egress guard");
        const base = nodes[0].baseUrl;
        const owner = await onboard(base);
        await registerNamespace(base, owner, "varnir");
        await sleep(1000);
        const contractId = await deployContract(base, owner, "varnir", "customdb", path.join(__dirname, "contracts/custom-db-contract.ts"));
        await sleep(1500);

        const urls: Array<[string, string]> = [[name, `http://${name}:${STORAGE[0]}`]];
        if (lan) urls.push([lan, `http://${lan}:${STORAGE[0]}`]);
        let n = 0;
        for (const [label, url] of urls) {
          for (const mode of ["object", "json-string", "text-plain"]) {
            const db = DATABASES[n % DATABASES.length];
            const id = `doc-${++n}`;
            const value = `${mode} via ${label}`;
            const r = await runContract(nodes[n % 4].baseUrl, owner, "varnir", contractId, { url, db, id, value, mode });
            check(committed(r), `${mode} body to ${db} via ${label} (${why(r)})`);
            const stored: any = await storageGet(nodes[0].storageUrl, id, db).catch((e) => String(e));
            check(stored?.value === value, `${db}/${id} holds what was written (${JSON.stringify(stored?.value ?? stored)})`);
          }
        }

        console.log("== what the policy does not list stays closed");
        const other = await runContract(base, owner, "varnir", contractId, { url: urls[0][1], db: "activeledger_other", id: "x", value: "x", mode: "object" });
        check(!committed(other), `a custom database the namespace does not list is refused (${why(other)})`);
        const ledger = await runContract(base, owner, "varnir", contractId, { url: urls[0][1], db: "activeledger", id: "x", value: "x", mode: "text-plain" });
        check(!committed(ledger), `the ledger database is refused (${why(ledger)})`);

        console.log("== the network carries on");
        for (const node of nodes) {
          const after = await onboard(node.baseUrl).then(() => true, () => false);
          check(after, `a transaction commits through node ${node.index}`);
        }
        for (let i = 0; i < dataDirs.length; i++) {
          check(fs.readdirSync(dataDirs[i]).length > 0, `node ${i} keeps its databases in the given folder (${fs.readdirSync(dataDirs[i]).join(", ")})`);
        }
      }
    );
  } finally {
    fs.rmSync(mounts, { recursive: true, force: true });
  }
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
