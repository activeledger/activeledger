/**
 * Run by contract-egress-resolved.test.ts in a process of its own: the
 * resolver is replaced BEFORE the sandbox loads (the sandbox keeps the
 * resolver it finds at load), so a few names can resolve to this machine.
 * Prints one JSON object: scenario name to how it ended.
 */
const dns = require("dns");

const ALIAS = "alias-of-this-machine.test";
const MIXED = "mixed-addresses.test";
const ACCESSOR = "accessor-addresses.test";
// Resolves to this machine's address on its network, which is not a loopback address
const ELSEWHERE = "network-address.test";
const os = require("os");
const NETWORK_ADDRESS: string | undefined = (Object.values(os.networkInterfaces()).flat() as any[]).find(
  (a) => a && !a.internal && a.family === "IPv4"
)?.address;

const original = dns.lookup;
dns.lookup = function (host: string, options: any, callback: any) {
  if (![ALIAS, MIXED, ACCESSOR, ELSEWHERE].includes(host)) return original.apply(this, arguments);
  if (typeof options === "function") (callback = options), (options = {});
  let list: any[];
  if (host === MIXED) {
    list = [{ address: "192.0.2.10", family: 4 }, { address: "127.0.0.1", family: 4 }];
  } else if (host === ACCESSOR) {
    // An address elsewhere on the first read, this machine after
    let reads = 0;
    const entry: any = { family: 4 };
    Object.defineProperty(entry, "address", { enumerable: true, get: () => (reads++ === 0 ? "192.0.2.10" : "127.0.0.1") });
    list = [entry];
  } else if (host === ELSEWHERE) {
    list = [{ address: NETWORK_ADDRESS ?? "192.0.2.10", family: 4 }];
  } else {
    list = [{ address: "127.0.0.1", family: 4 }];
  }
  process.nextTick(() => (options?.all ? callback(null, list) : callback(null, list[0].address, list[0].family)));
};

(async () => {
  const http = require("http");
  const https = require("https");
  const net = require("net");
  const tls = require("tls");
  const { ActiveRequest, StorageAccessError } = require("@activeledger/activeutilities");
  const { runSandboxed, RESOLVED_HOSTS_BUILD } = require("../../packages/protocol/src/protocol/sandbox");
  const { ActiveOptions } = require("@activeledger/activeoptions");
  ActiveOptions.set("build", RESOLVED_HOSTS_BUILD);

  const seen: string[] = [];
  const svc = http.createServer((q: any, r: any) => {
    seen.push(`${q.method} ${q.url}`);
    r.setHeader("content-type", "application/json");
    r.end('{"svc":true}');
  });
  await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
  const port = svc.address().port;
  // The same service on the machine's network address
  const outer = http.createServer((q: any, r: any) => {
    r.setHeader("content-type", "application/json");
    r.end('{"outer":true}');
  });
  let outerPort = 0;
  if (NETWORK_ADDRESS) {
    await new Promise<void>((r) => outer.listen(0, NETWORK_ADDRESS, r));
    outerPort = outer.address().port;
  }

  const run = (fn: () => any, opts: any = {}) =>
    runSandboxed({ mode: "storage", denyLocalhost: opts.denyLocalhost ?? true, allow: opts.allow, customDatabases: true, onBlocked: () => undefined }, fn);
  const ended = (e: unknown) => (e instanceof StorageAccessError ? "refused" : `error ${(e as any)?.code ?? (e as any)?.message}`);

  const socketTo = (host: string, opts: any = {}, setup?: (s: any) => void) =>
    new Promise<string>((resolve) =>
      run(() => {
        const s = net.connect({ host, port });
        setup?.(s);
        s.setTimeout(1500, () => (s.destroy(), resolve("timeout")));
        s.on("connect", () => (s.destroy(), resolve("connected")));
        s.on("error", (e: unknown) => resolve(ended(e)));
      }, opts)
    );

  const results: Record<string, unknown> = {};
  const startSeen = () => seen.splice(0);

  startSeen();
  results.alias = await socketTo(ALIAS);
  results.mixed = await socketTo(MIXED);
  results.accessor = await socketTo(ACCESSOR);
  results.listeners = await socketTo(ALIAS, {}, (s) => {
    s.removeAllListeners("lookup");
    s.on("lookup", () => undefined);
  });
  // The contract replaces the resolver while it runs: the node's own is still used
  results.replacedResolver = await new Promise<string>((resolve) =>
    run(() => {
      const before = dns.lookup;
      dns.lookup = (h: string, o: any, cb: any) => {
        if (typeof o === "function") cb = o;
        process.nextTick(() => (o?.all ? cb(null, [{ address: "192.0.2.10", family: 4 }]) : cb(null, "192.0.2.10", 4)));
      };
      const s = net.connect({ host: ALIAS, port });
      dns.lookup = before;
      s.setTimeout(1500, () => (s.destroy(), resolve("timeout")));
      s.on("connect", () => (s.destroy(), resolve("connected")));
      s.on("error", (e: unknown) => resolve(ended(e)));
    })
  );
  results.tls = await new Promise<string>((resolve) =>
    run(() => {
      const s = tls.connect({ host: ALIAS, port, rejectUnauthorized: false });
      s.on("secureConnect", () => (s.destroy(), resolve("connected")));
      s.on("error", (e: unknown) => resolve(ended(e)));
    })
  );
  results.https = await new Promise<string>((resolve) =>
    run(() => https.get({ host: ALIAS, port, path: "/t" }, () => resolve("answered")).on("error", (e: unknown) => resolve(ended(e))))
  );
  results.http = await new Promise<string>((resolve) =>
    run(() => http.get({ host: ALIAS, port, path: "/y" }, () => resolve("answered")).on("error", (e: unknown) => resolve(ended(e))))
  );
  results.toolkit = ((await run(() => ActiveRequest.send(`http://${ALIAS}:${port}/x`, "GET"))) as any).data;
  try {
    await run(() => fetch(`http://${ALIAS}:${port}/z`));
    results.fetch = "answered";
  } catch (e) {
    results.fetch = "failed";
  }
  results.refusedSeen = startSeen();

  results.allowLocalhost = await socketTo(ALIAS, { denyLocalhost: false });
  results.allowLocalhostToolkit = ((await run(() => ActiveRequest.send(`http://${ALIAS}:${port}/x`, "GET"), { denyLocalhost: false })) as any).data;
  const byName = (d: any) => d.host === ALIAS && Number(d.port) === port && d.path === undefined;
  const byAddress = (d: any) => d.host === "127.0.0.1" && Number(d.port) === port && d.path === undefined;
  results.allowByName = await socketTo(ALIAS, { allow: byName });
  results.allowByAddress = await socketTo(ALIAS, { allow: byAddress });
  results.allowByNameToolkit = ((await run(() => ActiveRequest.send(`http://${ALIAS}:${port}/x`, "GET"), { allow: byName })) as any).data;
  results.literal = ((await run(() => ActiveRequest.send(`http://127.0.0.1:${port}/x`, "GET"), { denyLocalhost: false })) as any).data;
  results.outside = ((await ActiveRequest.send(`http://${ALIAS}:${port}/x`, "GET")) as any).data;

  // A name for an address that is not this machine's loopback connects as before
  results.networkAddress = NETWORK_ADDRESS ?? null;
  if (NETWORK_ADDRESS) {
    results.elsewhereToolkit = ((await run(() => ActiveRequest.send(`http://${ELSEWHERE}:${outerPort}/x`, "GET"))) as any).data;
    try {
      const res: any = await run(() => fetch(`http://${ELSEWHERE}:${outerPort}/x`));
      results.elsewhereFetch = await res.json();
    } catch (e) {
      results.elsewhereFetch = String((e as any)?.cause?.message ?? e);
    }
    outer.close();
  }

  // Below the build a name is judged by its text alone, as 5.12 nodes judge it
  ActiveOptions.set("build", RESOLVED_HOSTS_BUILD - 99);
  results.belowAlias = await socketTo(ALIAS);
  results.belowToolkit = ((await run(() => ActiveRequest.send(`http://${ALIAS}:${port}/x`, "GET"))) as any).data;

  process.stdout.write(JSON.stringify(results));
  svc.close();
  process.exit(0);
})().catch((e) => {
  process.stderr.write(String(e?.stack ?? e));
  process.exit(1);
});
