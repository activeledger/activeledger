/**
 * Live check of a node's admin routes and request limits, on a real 4-node
 * network:
 *
 *  - `security.adminToken`: with it set, the loopback admin routes
 *    (`/a/hybrid/status`, `/a/hybrid/ban`, `/a/hybrid/unban`) need the
 *    `X-Activeledger-Admin` header, and `activeledger hybrid ban|unban` sends it
 *    from the config; without it they answer loopback callers as before. The
 *    token is then removed from one node and set on another, each restarted.
 *  - the encrypted request path (`X-Activeledger-Encrypt`): an ordinary
 *    encrypted transaction commits, one over the client limit (128 KiB of
 *    base64 plaintext by default) is refused, and the node still serves after
 *  - the storage: `GET /<database that does not exist>` does not create it
 *
 *   npm run test:network:admin-and-limits
 */

import { spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { ActiveCrypto } from "../../packages/crypto/src";
import { onboard } from "./actions";
import { NetworkNode } from "./harness";
import { withNetwork } from "../stress/lib/workload";

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
};

const LEDGER = path.join(__dirname, "../../packages/activeledger/lib/index.js");
// Made for this run only, and never printed
const TOKEN = crypto.randomBytes(24).toString("hex");
const KEY_HASH = crypto.createHash("sha256").update("admin-and-limits").digest("hex");

/** One HTTP request with the headers given; resolves with the status and body text, never rejects */
function raw(url: string, method: string, headers: Record<string, string> = {}, body?: string, timeoutMs = 60000): Promise<{ status: number; text: string }> {
  return new Promise((resolve) => {
    const target = new URL(url);
    const data = body !== undefined ? Buffer.from(body) : undefined;
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method,
        timeout: timeoutMs,
        headers: { ...headers, ...(data ? { "Content-Length": String(data.length) } : {}) },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, text }));
        res.on("error", (e) => resolve({ status: res.statusCode || 0, text: String(e) }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, text: String(e) }));
    if (data) req.write(data);
    req.end();
  });
}

const json = (headers: Record<string, string> = {}) => ({ "Content-Type": "application/json", ...headers });
const admin = (token: string) => ({ "X-Activeledger-Admin": token });

/** `activeledger hybrid <sub> <arg>` run in a node's folder, as an operator runs it */
function cli(node: NetworkNode, sub: string, arg: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [LEDGER, "hybrid", sub, arg], { cwd: node.dataDir, encoding: "utf8", timeout: 30000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim().split("\n").pop() || "" };
}

function editConfig(node: NetworkNode, change: (config: any) => void): void {
  const file = path.join(node.dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  change(config);
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

async function main(): Promise<number> {
  await withNetwork(
    {
      nodeCount: 4,
      basePort: 6310,
      readyTimeoutMs: 60000,
      // The token is set on the first node only
      config: (i: number) => (i === 0 ? { security: { adminToken: TOKEN } } : {}),
    },
    async (harness, nodes) => {
      const [withToken, without] = nodes;

      console.log("== a node with security.adminToken");
      check((await raw(`${withToken.baseUrl}/a/hybrid/status`, "GET")).status === 403, "status without the header is refused (403)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/status`, "GET", admin("not-the-token"))).status === 403, "status with a wrong token is refused (403)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/status`, "GET", admin(TOKEN))).status === 200, "status with the token is answered (200)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/status`, "GET", admin(` ${TOKEN} `))).status === 200, "the sent token is compared trimmed");
      const body = JSON.stringify({ keyHash: KEY_HASH });
      check((await raw(`${withToken.baseUrl}/a/hybrid/ban`, "POST", json(), body)).status === 403, "ban without the header is refused (403)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/ban`, "POST", json(admin(TOKEN)), body)).status === 200, "ban with the token is applied (200)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/unban`, "POST", json(), body)).status === 403, "unban without the header is refused (403)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/unban`, "POST", json(admin(TOKEN)), body)).status === 200, "unban with the token is applied (200)");
      check((await raw(`${withToken.baseUrl}/a/hybrid/ban`, "POST", json(admin(TOKEN)), JSON.stringify({ keyHash: "nothex" }))).status === 400, "ban of an invalid key hash is refused (400)");
      let r = cli(withToken, "ban", KEY_HASH);
      check(r.code === 0, `activeledger hybrid ban sends the token from the config (exit ${r.code}: ${r.out})`);
      r = cli(withToken, "unban", KEY_HASH);
      check(r.code === 0, `activeledger hybrid unban sends the token from the config (exit ${r.code}: ${r.out})`);

      console.log("== a node without security.adminToken");
      check((await raw(`${without.baseUrl}/a/hybrid/status`, "GET")).status === 200, "status from loopback without a header is answered (200)");
      check((await raw(`${without.baseUrl}/a/hybrid/ban`, "POST", json(), body)).status === 200, "ban from loopback without a header is applied (200)");
      r = cli(without, "unban", KEY_HASH);
      check(r.code === 0, `activeledger hybrid unban works with no token (exit ${r.code}: ${r.out})`);

      console.log("== the token removed from one node and set on another, each restarted");
      editConfig(withToken, (c) => delete c.security.adminToken);
      editConfig(without, (c) => (c.security = { ...(c.security || {}), adminToken: TOKEN }));
      for (const node of [withToken, without]) {
        await harness.killNode(node.index);
        await harness.restartNode(node.index);
      }
      check((await raw(`${nodes[0].baseUrl}/a/hybrid/status`, "GET")).status === 200, "the node whose token was removed answers without a header");
      check((await raw(`${nodes[1].baseUrl}/a/hybrid/status`, "GET")).status === 403, "the node given a token refuses a request without it");
      check((await raw(`${nodes[1].baseUrl}/a/hybrid/status`, "GET", admin(TOKEN))).status === 200, "the node given a token answers with it");
      // The CLI reads the token from the config it runs with
      editConfig(nodes[1], (c) => delete c.security.adminToken);
      r = cli(nodes[1], "ban", KEY_HASH);
      check(r.code !== 0, `activeledger hybrid ban without the node's token fails (exit ${r.code}: ${r.out})`);
      editConfig(nodes[1], (c) => (c.security.adminToken = TOKEN));

      console.log("== the encrypted request path");
      const entry = nodes[2];
      const config = JSON.parse(fs.readFileSync(path.join(entry.dataDir, "config.json"), "utf8"));
      const self = config.neighbourhood.find((n: any) => Number(n.port) === entry.port);
      const nodeKey = new ActiveCrypto.KeyPair("rsa", self.identity.public);
      const encrypted = (tx: unknown) => nodeKey.encrypt(Buffer.from(JSON.stringify(tx)).toString("base64"));
      const encHeaders = { "X-Activeledger-Encrypt": "true", "Content-Type": "text/plain" };

      const keyPair = new ActiveCrypto.KeyPair("rsa");
      const keys = keyPair.generate();
      const $tx = { $namespace: "default", $contract: "onboard", $i: { identity: { type: "rsa", publicKey: keys.pub.pkcs8pem } }, $o: {} };
      const honest = await raw(`${entry.baseUrl}/`, "POST", encHeaders, encrypted({ $tx, $selfsign: true, $sigs: { identity: keyPair.sign($tx) } }));
      let honestBody: any = {};
      try {
        honestBody = JSON.parse(honest.text);
      } catch {
        // reported below
      }
      check(honest.status === 200 && !!honestBody?.$streams?.new?.[0]?.id, `an encrypted onboarding commits (${honest.status} ${honest.text.slice(0, 160)})`);

      // Over the client limit: 160 KiB of base64 plaintext
      const pad = "x".repeat(120 * 1024);
      const big = { $tx: { ...$tx, $i: { identity: { ...$tx.$i.identity, pad } } }, $selfsign: true, $sigs: { identity: "x" } };
      const plaintext = Buffer.from(JSON.stringify(big)).toString("base64");
      const oversize = await raw(`${entry.baseUrl}/`, "POST", encHeaders, nodeKey.encrypt(plaintext));
      check(oversize.status >= 400 && oversize.status < 600, `an encrypted request of ${Math.round(plaintext.length / 1024)} KiB plaintext is refused (${oversize.status} ${oversize.text.slice(0, 80)})`);
      const after = await onboard(entry.baseUrl).then(() => true, () => false);
      check(after, "the node still takes transactions afterwards");
      const afterStatus = await raw(`${entry.baseUrl}/a/status`, "GET");
      check(afterStatus.status === 200, "the node still answers its status afterwards");

      console.log("== the storage does not create a database that is only read");
      const store = path.join(entry.dataDir, ".ds");
      const before = fs.readdirSync(store).sort();
      const missing = await raw(`${entry.storageUrl}/activeledger_nosuchdatabase`, "GET");
      const afterInfo = fs.readdirSync(store).sort();
      check(!afterInfo.includes("activeledger_nosuchdatabase"), `GET /<missing database> leaves no folder (${missing.status}; folders ${afterInfo.join(", ")})`);
      const missingDoc = await raw(`${entry.storageUrl}/activeledger_nosuchdatabase/some-id`, "GET");
      const afterRead = fs.readdirSync(store).sort();
      check(!afterRead.includes("activeledger_nosuchdatabase"), `GET /<missing database>/<id> leaves no folder (${missingDoc.status}; folders ${afterRead.join(", ")})`);
      check(JSON.stringify(before) === JSON.stringify(afterRead), "the data folder is unchanged");
    }
  );
  console.log(failures ? `${failures} CHECKS FAILED` : "ALL CHECKS PASSED");
  return failures ? 1 : 0;
}

main().then((code) => process.exit(code), (error) => { console.error(error); console.log("FAILED"); process.exit(1); });
