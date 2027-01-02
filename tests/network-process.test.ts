import { expect } from "chai";
import "mocha";
import * as crypto from "crypto";
import * as path from "path";
import * as v8 from "v8";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { VirtualMachine } from "../packages/protocol/src/protocol/vm";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { Home } from "../packages/network/src/network/home";
import { Host } from "../packages/network/src/network/host";
import { Neighbour } from "../packages/network/src/network/neighbour";
import { P2PClient } from "../packages/network/src/network/p2pClient";
import { TransactionId } from "../packages/crypto/src/crypto/txid";

// The worker Processor lives in a module that starts itself on import: it
// registers its IPC handler on the global process object. The handler is
// captured while it registers (so it is never wired to mocha's own process)
// and driven with the same messages the host sends over IPC.
describe("Network worker Processor (process.ts)", () => {
  type Msg = { type: string; data: any };
  let handler: (m: any) => void;
  let disconnect: () => void;
  let sent: Msg[];
  let timers: { fn: () => void; ms: number }[];
  let logged: { level: string; obj: any; msg?: string }[];

  const originals: any = {};
  const proto: any = ActiveProtocol.Process.prototype;

  // Calls made to the stubbed protocol process
  let started: any[];
  let destroyed: string[];
  let broadcasts: any[];

  const rejectionListeners = () => process.listeners("unhandledRejection");

  const entryFor = (umid: string, extra: any = {}): any => ({
    $umid: umid,
    $tx: { $namespace: "ns", $contract: "contractid", $i: {}, $o: {} },
    $nodes: {},
    $sigs: {},
    ...extra,
  });

  const lastSent = (type: string): Msg | undefined =>
    [...sent].reverse().find((m) => m.type === type);

  // Live transactions (so each test can clean up) and the unhandledRejection
  // listener each one registered
  const live = new Set<string>();
  const rejection: { [umid: string]: (reason: any) => void } = {};

  // The processor keeps one process listener for all transactions; a rejection
  // reaches a given transaction through it when it comes from that
  // transaction's contract code, so this fires that listener as the contract would.
  const baselineListeners = new Set(rejectionListeners());
  const processListener = () =>
    rejectionListeners().find((l) => !baselineListeners.has(l)) as any;

  const tx = (entry: any): any => {
    handler({ type: "tx", entry });
    live.add(entry.$umid);
    rejection[entry.$umid] = (reason: any) =>
      ActiveProtocol.runAsTransaction(entry.$umid, () => processListener()(reason));
    return lastProtocol;
  };

  // The Processor keeps its protocols private; the stubbed constructor path
  // is observed through the prototype stub on start()
  let lastProtocol: any;

  before(async () => {
    originals.on = process.on;
    originals.send = (process as any).send;
    originals.exit = process.exit;
    originals.init = ActiveOptions.init;
    originals.parseConfig = ActiveOptions.parseConfig;
    originals.extendConfig = ActiveOptions.extendConfig;
    originals.setTimeout = global.setTimeout;
    for (const l of ["info", "warn", "error", "debug", "fatal"]) {
      originals[l] = (ActiveLogger as any)[l];
    }

    ActiveOptions.init = () => undefined;
    ActiveOptions.parseConfig = () => undefined;
    (process as any).on = function (event: string, fn: any) {
      if (event === "message") handler = fn;
      else if (event === "disconnect") disconnect = fn;
      else return originals.on.call(process, event, fn);
      return process;
    };
    try {
      // Constructing the Processor is the import side effect
      const mod = await import("../packages/network/src/network/process");
      void mod;
    } finally {
      process.on = originals.on;
    }
  });

  beforeEach(() => {
    sent = [];
    timers = [];
    logged = [];
    started = [];
    destroyed = [];
    broadcasts = [];
    (process as any).send = (m: Msg) => {
      sent.push(m);
      return true;
    };
    (global as any).setTimeout = (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return 0 as any;
    };
    for (const l of ["info", "warn", "error", "debug", "fatal"]) {
      (ActiveLogger as any)[l] = (obj: any, msg?: string) => {
        logged.push({ level: l, obj, msg });
        return new Error(msg);
      };
    }
    originals.start = proto.start;
    originals.destroy = proto.destroy;
    originals.updated = proto.updatedFromBroadcast;
    originals.clearCache = (ActiveProtocol.Process as any)
      .clearContractPathCache;
    proto.start = function (...args: any[]) {
      lastProtocol = this;
      started.push(args);
    };
    proto.destroy = function (umid: string) {
      destroyed.push(umid);
    };
    proto.updatedFromBroadcast = function (nodes: any) {
      broadcasts.push(nodes);
    };
    Home.reference = "self-ref";
    Home.host = "localhost:5260";
    Home.right = { host: "r", port: 1 } as any;
  });

  afterEach(() => {
    process.send = originals.send;
    (global as any).setTimeout = originals.setTimeout;
    for (const l of ["info", "warn", "error", "debug", "fatal"]) {
      (ActiveLogger as any)[l] = originals[l];
    }
    proto.start = originals.start;
    proto.destroy = originals.destroy;
    proto.updatedFromBroadcast = originals.updated;
    (ActiveProtocol.Process as any).clearContractPathCache =
      originals.clearCache;
    // Leave no protocol or rejection listener behind
    for (const umid of live) {
      handler({ type: "destory", data: { umid, skipTimeout: true } });
    }
    live.clear();
    ActiveOptions.extendConfig = originals.extendConfig;
    process.exit = originals.exit;
  });

  after(() => {
    ActiveOptions.init = originals.init;
    ActiveOptions.parseConfig = originals.parseConfig;
  });

  // The Processor is one object per process and is not set up until the host's setup message has been
  // handled, so this comes first: what arrives before that is held, and the setup at the end of it is
  // what makes the rest of this file (which drives a ready worker) valid.
  describe("before its setup is done", () => {
    const keys = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const setupMsg = () => ({
      type: "setup",
      data: {
        db: { url: "http://127.0.0.1:1", database: "d", error: "e", event: "v" },
        __base: "/tmp/base",
        reference: "ref-1",
        self: "10.0.0.1:5260",
        pubPem: keys.publicKey,
        privPem: keys.privateKey,
        right: { host: "10.0.0.2", port: 5260, isHome: false },
        neighbours: {},
      },
    });
    const finishSetup = async () => {
      ActiveOptions.extendConfig = () => Promise.resolve({});
      handler(setupMsg());
      await new Promise((r) => setImmediate(r));
    };

    it("holds a transaction: no protocol process is built (it would get no database), nothing is sent or logged", () => {
      handler({ type: "tx", entry: entryFor("early-1") });
      expect(started).to.have.length(0);
      expect(sent).to.deep.equal([]);
      expect(logged.filter((l) => l.level === "fatal" || l.level === "error")).to.deep.equal([]);
    });

    it("holds every other message too, including a batch, an unknown type and a housekeeping update", () => {
      handler({ type: "hk", data: { right: { host: "x", port: 1 }, neighbourhood: {} } });
      handler({ type: "contractData", data: { contract: "c", data: 1 } });
      handler({ type: "nonsense" });
      handler({ type: "batch", data: { messages: [{ type: "tx", entry: entryFor("early-2") }] } });
      expect(started).to.have.length(0);
      expect(sent).to.deep.equal([]);
      expect(logged.some((l) => l.msg === "Unknown Processor Call")).to.equal(false);
    });

    it("runs what it held, in the order it came, after it has said it is ready, with its connections in place", async () => {
      const order: string[] = [];
      const realSend = (process as any).send;
      (process as any).send = (m: Msg) => { order.push(m.type); return realSend(m); };
      const realStart = proto.start;
      proto.start = function (...args: any[]) {
        order.push("start:" + this.entry.$umid);
        expect((this as any).db, "db").to.not.equal(undefined);
        expect((this as any).dbev, "dbev").to.not.equal(undefined);
        return realStart.apply(this, args);
      };
      try {
        await finishSetup();
      } finally {
        proto.start = realStart;
        (process as any).send = realSend;
      }
      expect(order[0]).to.equal("ready");
      // The held transactions (early-1, early-2) run in the order they came
      expect(order.filter((o) => o.startsWith("start:"))).to.deep.equal(["start:early-1", "start:early-2"]);
      expect(order.indexOf("ready")).to.be.lessThan(order.indexOf("start:early-1"));
      expect(logged.some((l) => /arrived before its setup was done/.test(String(l.obj)))).to.equal(true);
      live.add("early-1");
      live.add("early-2");
    });

    it("runs a message at once when the setup is done", async () => {
      await finishSetup();
      const before = started.length;
      handler({ type: "tx", entry: entryFor("late-1") });
      live.add("late-1");
      expect(started.length).to.equal(before + 1);
    });
  });

  describe("lifecycle", () => {
    it("exits when the host disconnects, once pending event rows have been given their moment", async () => {
      let code: number | undefined;
      process.exit = ((c?: number) => {
        code = c;
      }) as any;
      const flushed: string[] = [];
      const real = (ActiveProtocol.Process as any).flushEventRecords;
      (ActiveProtocol.Process as any).flushEventRecords = () => {
        flushed.push("flush");
        return Promise.resolve();
      };
      try {
        disconnect();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        (ActiveProtocol.Process as any).flushEventRecords = real;
      }
      expect(flushed).to.deep.equal(["flush"]);
      expect(code).to.equal(0);
    });

    it("exits even if flushing the event rows fails", async () => {
      let code: number | undefined;
      process.exit = ((c?: number) => {
        code = c;
      }) as any;
      const real = (ActiveProtocol.Process as any).flushEventRecords;
      (ActiveProtocol.Process as any).flushEventRecords = () => Promise.reject(new Error("storage gone"));
      try {
        disconnect();
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        (ActiveProtocol.Process as any).flushEventRecords = real;
      }
      expect(code).to.equal(0);
    });

    it("rejects an unknown message type without touching state", () => {
      handler({ type: "nonsense" });
      expect(logged.some((l) => l.level === "fatal" && l.msg === "Unknown Processor Call")).to.equal(true);
      expect(sent).to.deep.equal([]);
    });

    it("looks at its memory at most every 100 ms", () => {
      const rss = process.memoryUsage.rss;
      const now = performance.now;
      let clock = now.call(performance) + 100_000;
      let looks = 0;
      (process.memoryUsage as any).rss = () => (looks++, 1);
      performance.now = () => clock;
      try {
        for (let i = 0; i < 50; i++) {
          handler({ type: "contractData", data: { contract: "c", data: i } });
          clock += 1;
        }
        clock += 200;
        handler({ type: "contractData", data: { contract: "c", data: "later" } });
      } finally {
        (process.memoryUsage as any).rss = rss;
        performance.now = now;
      }
      // 50 messages in 50 ms: one look; one more after the pause
      expect(looks).to.equal(2);
    });

    it("keeps looking at its memory when the wall clock steps back", () => {
      const rss = process.memoryUsage.rss;
      const perf = performance.now;
      const wall = Date.now;
      let clock = perf.call(performance) + 10_000_000;
      let looks = 0;
      (process.memoryUsage as any).rss = () => (looks++, 1);
      performance.now = () => clock;
      Date.now = () => 1; // the wall clock went back to the start of time
      try {
        handler({ type: "contractData", data: { contract: "c", data: 1 } });
        clock += 200;
        Date.now = () => 0;
        handler({ type: "contractData", data: { contract: "c", data: 2 } });
      } finally {
        (process.memoryUsage as any).rss = rss;
        performance.now = perf;
        Date.now = wall;
      }
      expect(looks).to.equal(2);
    });

    it("reports memory pressure to the host once only", () => {
      const rss = process.memoryUsage.rss;
      const now = performance.now;
      let clock = now.call(performance) + 100_000_000;
      (process.memoryUsage as any).rss = () => Number.MAX_SAFE_INTEGER;
      // The worker looks at its memory at most every 100 ms, and earlier tests
      // have just messaged it, so move the clock on
      performance.now = () => clock;
      try {
        handler({ type: "contractData", data: { contract: "c", data: 1 } });
        clock += 1000;
        handler({ type: "contractData", data: { contract: "c", data: 2 } });
      } finally {
        (process.memoryUsage as any).rss = rss;
        performance.now = now;
      }
      expect(sent.filter((m) => m.type === "memory")).to.have.length(1);
      expect(lastSent("memory")!.data).to.have.property("rss");
    });
  });

  describe("setup", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const setupData = () => ({
      db: { url: "http://127.0.0.1:1", database: "d", error: "e", event: "v" },
      __base: "/tmp/base",
      reference: "ref-1",
      self: "10.0.0.1:5260",
      pubPem: publicKey,
      privPem: privateKey,
      right: { host: "10.0.0.2", port: 5260, isHome: false },
      neighbours: { a: { reference: "a" } },
    });

    it("builds the connections and home, then tells the host it is ready", async () => {
      ActiveOptions.extendConfig = () => Promise.resolve({});
      handler({ type: "setup", data: setupData() });
      await new Promise((r) => setImmediate(r));

      expect(ActiveOptions.get<string>("__base", "")).to.equal("/tmp/base");
      expect(Home.reference).to.equal("ref-1");
      expect(Home.host).to.equal("10.0.0.1:5260");
      expect(Home.publicPem).to.equal(publicKey);
      expect(Home.identity).to.not.equal(undefined);
      expect(ActiveProtocol.Attestation.key).to.equal(Home.identity);
      expect(Home.right.host).to.equal("10.0.0.2");
      expect(Home.right.port).to.equal(5260);
      expect(lastSent("ready")!.data).to.deep.equal({ pid: process.pid });
    });

    it("never says ready when the configuration cannot be extended", async () => {
      ActiveOptions.extendConfig = () => Promise.reject(new Error("no db"));
      handler({ type: "setup", data: setupData() });
      await new Promise((r) => setImmediate(r));
      expect(lastSent("ready")).to.equal(undefined);
      expect(
        logged.some((l) => l.level === "fatal" && l.msg === "Config Extension Issues")
      ).to.equal(true);
    });
  });

  describe("housekeeping (hk)", () => {
    it("replaces the right neighbour and keeps the neighbourhood", () => {
      const neighbours: any = { x: {} };
      handler({
        type: "hk",
        data: {
          right: { host: "10.1.1.1", port: 6000, isHome: false },
          neighbourhood: neighbours,
        },
      });
      expect(Home.right.host).to.equal("10.1.1.1");
      expect(Home.right.port).to.equal(6000);
    });

    it("accepts a neighbourhood-less update and marks the right as home", () => {
      const neighbours: any = { keep: {} };
      handler({
        type: "hk",
        data: { right: { host: "10.1.1.2", port: 6001, isHome: true } },
      });
      expect(Home.right.host).to.equal("10.1.1.2");
      expect(Home.right.isHome).to.equal(true);
    });

    it("rebuilds the right neighbour's identity key when one is sent", () => {
      const { privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      handler({
        type: "hk",
        data: {
          right: {
            host: "10.1.1.3",
            port: 6002,
            isHome: false,
            identity: { type: "rsa", pem: privateKey },
          },
        },
      });
      expect(Home.right.identity).to.not.equal(undefined);
    });

    it("falls back to the current right neighbour when the message has none", () => {
      Home.right = { host: "10.9.9.9", port: 7000, isHome: false } as any;
      handler({ type: "hk", data: {} });
      expect(Home.right.host).to.equal("10.9.9.9");
      expect(Home.right.port).to.equal(7000);
    });
  });

  describe("reload", () => {
    const data = () => ({
      reference: "new-ref",
      right: { host: "10.2.2.2", port: 6100, isHome: false },
      neighbourhood: { n: {} },
    });

    it("re-reads config and applies the new neighbourhood and reference", async () => {
      let parsed = 0;
      ActiveOptions.parseConfig = () => {
        parsed++;
      };
      ActiveOptions.extendConfig = () =>
        Promise.resolve({ neighbourhood: { some: "thing" } });
      try {
        handler({ type: "reload", data: data() });
        await new Promise((r) => setImmediate(r));
      } finally {
        ActiveOptions.parseConfig = () => undefined;
      }
      expect(parsed).to.equal(1);
      expect(Home.reference).to.equal("new-ref");
      expect(Home.right.host).to.equal("10.2.2.2");
    });

    it("takes the security settings the host sends, also with an unreadable config.json", () => {
      let read = 0;
      ActiveOptions.extendConfig = () => Promise.resolve({});
      ActiveOptions.parseConfig = () => { throw new Error("unreadable"); };
      try {
        handler({ type: "reload", data: { ...data(), security: { get namespace() { read++; return {}; } } } });
      } finally {
        ActiveOptions.parseConfig = () => undefined;
      }
      expect(read).to.equal(1);
    });

    it("leaves the neighbourhood alone when the config carries none", async () => {
      ActiveOptions.extendConfig = () => Promise.resolve({});
      handler({ type: "reload", data: data() });
      await new Promise((r) => setImmediate(r));
      expect(Home.reference).to.equal("self-ref");
      expect(Home.right.host).to.not.equal("10.2.2.2");
    });

    it("survives an unreadable config.json and still reloads the neighbourhood", async () => {
      ActiveOptions.parseConfig = () => {
        throw new Error("bad json");
      };
      ActiveOptions.extendConfig = () =>
        Promise.resolve({ neighbourhood: true });
      try {
        handler({ type: "reload", data: data() });
        await new Promise((r) => setImmediate(r));
      } finally {
        ActiveOptions.parseConfig = () => undefined;
      }
      expect(
        logged.some((l) => l.level === "error" && l.msg === "Child process failed to re-parse config.json")
      ).to.equal(true);
      expect(Home.reference).to.equal("new-ref");
    });

    it("logs and carries on when the neighbourhood cannot be loaded", async () => {
      ActiveOptions.extendConfig = () => Promise.reject(new Error("db down"));
      handler({ type: "reload", data: data() });
      await new Promise((r) => setImmediate(r));
      expect(
        logged.some((l) => l.level === "info" && l.msg === "Failed to reload Neighbourhood")
      ).to.equal(true);
      expect(Home.reference).to.equal("self-ref");
    });
  });

  // What the host really sends, encoded as it is between the processes, for
  // each of the two values of ipcSerialization
  for (const [encoding, wire] of [
    ["json", (m: any) => JSON.parse(JSON.stringify(m))],
    ["advanced", (m: any) => v8.deserialize(v8.serialize(m))],
  ] as [string, (m: any) => any][]) {
    describe(`the host's messages about its neighbours (${encoding})`, () => {
      const keys = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      const signature = crypto.sign("sha256", Buffer.from("data"), keys.privateKey).toString("base64");
      const real = { identity: Home.identity, publicPem: Home.publicPem };
      let reconnects: NodeJS.Timeout[];
      let host: any;
      let right: Neighbour;
      let removed: Neighbour;
      let toWorker: any[];

      /** A neighbour that is down: its connection is waiting to be tried again */
      const down = (address: string) => {
        const neighbour = new Neighbour(address, 5260, true, new ActiveCrypto.KeyPair("rsa", keys.publicKey));
        const client: any = new P2PClient(address, 5261);
        client.reconnectTimer = originals.setTimeout.call(global, () => undefined, 60_000);
        reconnects.push(client.reconnectTimer);
        neighbour.p2pClient = client;
        // Used already, so its key is held parsed
        expect(neighbour.verifySignature(signature, "data")).to.equal(true);
        return neighbour;
      };

      beforeEach(() => {
        reconnects = [];
        toWorker = [];
        right = down("10.3.0.1");
        removed = down("10.3.0.2");
        removed.graceStop = true;
        Home.right = right;
        Home.identity = new ActiveCrypto.KeyPair("rsa", keys.privateKey);
        Home.publicPem = keys.publicKey;
        const hood = { [right.reference]: right, [removed.reference]: removed };
        const processor = { send: (m: any) => toWorker.push(wire(m)) };
        host = Object.create(Host.prototype);
        Object.assign(host, {
          neighbourhood: { get: (ref?: string) => (ref ? hood[ref] : hood) },
          processors: [processor],
          standbyProcess: processor,
        });
      });

      afterEach(() => {
        reconnects.forEach((timer) => clearTimeout(timer));
        Home.identity = real.identity;
        Home.publicPem = real.publicPem;
        (ActiveProtocol.Process as any).members = undefined;
      });

      const applied = () => {
        expect(Home.right).to.not.equal(right);
        expect(Home.right.reference).to.equal(right.reference);
        expect(Home.right.isHome).to.equal(true);
        expect(Home.right.verifySignature(signature, "data")).to.equal(true);
      };
      const members = () => [...(ActiveProtocol.Process as any).members];

      it("sets a worker up while a neighbour is down", async () => {
        const setup = wire(host.getLatestSetup());
        ActiveOptions.extendConfig = () => Promise.resolve({});
        handler(setup);
        await new Promise((r) => setImmediate(r));
        expect(lastSent("ready")).to.not.equal(undefined);
        applied();
        expect(members()).to.deep.equal([right.reference]);
      });

      it("reloads the workers while a neighbour is down", async () => {
        ActiveOptions.extendConfig = () => Promise.resolve({});
        host.reload();
        await new Promise((r) => setImmediate(r));
        expect(toWorker.map((m) => m.type)).to.deep.equal(["reload", "reload"]);
        ActiveOptions.extendConfig = () => Promise.resolve({ neighbourhood: true });
        handler(toWorker[0]);
        await new Promise((r) => setImmediate(r));
        applied();
        expect(members()).to.deep.equal([right.reference]);
      });

      it("tells the workers of a new right neighbour", () => {
        host.setRight(right.reference);
        expect(toWorker.map((m) => m.type)).to.deep.equal(["hk", "hk"]);
        handler(toWorker[0]);
        applied();
      });
    });
  }

  // What the Processor has cached for a contract is only visible through what
  // it hands the next protocol it starts for that contract
  let probeCount = 0;
  const cachedFor = (contract: string): { version: any; data: any } => {
    started.length = 0;
    tx(entryFor(`probe-${probeCount++}`, {
      $tx: { $namespace: "ns", $contract: contract, $i: {}, $o: {} },
    }));
    return { version: started[0][0], data: started[0][1] };
  };

  describe("contract caches", () => {
    beforeEach(() => {
      handler({ type: "contractLatestVersion", data: { refresh: true } });
    });

    it("remembers the latest version the host announces", () => {
      handler({
        type: "contractLatestVersion",
        data: { contract: "abc", file: "abc@1.0.0" },
      });
      expect(cachedFor("abc").version).to.equal("abc@1.0.0");
      expect(cachedFor("other").version).to.equal(undefined);
    });

    it("a refresh for one contract drops it and anything that references it", () => {
      const cleared: any[] = [];
      (ActiveProtocol.Process as any).clearContractPathCache = (c?: string) =>
        cleared.push(c);
      for (const [contract, file] of [
        ["abc", "abc@1.0.0"],
        ["abc@=1.0.0", "abc@1.0.0"],
        ["other", "other@2.0.0"],
        ["refs", "x-abc@1.0.0"],
      ]) {
        handler({ type: "contractLatestVersion", data: { contract, file } });
      }
      handler({
        type: "contractLatestVersion",
        data: { refresh: true, contract: "abc", file: "abc@1.1.0" },
      });
      expect(cachedFor("abc").version).to.equal("abc@1.1.0");
      expect(cachedFor("abc@=1.0.0").version).to.equal(undefined);
      expect(cachedFor("refs").version).to.equal(undefined);
      expect(cachedFor("other").version).to.equal("other@2.0.0");
      expect(cleared).to.deep.equal(["abc"]);
    });

    it("a refresh without a contract empties the whole cache", () => {
      const cleared: any[] = [];
      (ActiveProtocol.Process as any).clearContractPathCache = (c?: string) =>
        cleared.push(c);
      handler({ type: "contractLatestVersion", data: { contract: "a", file: "a@1" } });
      handler({ type: "contractLatestVersion", data: { contract: "b", file: "b@1" } });
      handler({ type: "contractLatestVersion", data: { refresh: true } });
      expect(cachedFor("a").version).to.equal(undefined);
      expect(cachedFor("b").version).to.equal(undefined);
      expect(cleared).to.deep.equal([undefined]);
    });

    it("stores contract data pushed by the host", () => {
      handler({ type: "contractData", data: { contract: "cd1", data: { n: 1 } } });
      expect(cachedFor("cd1").data).to.deep.equal({ n: 1 });
    });
  });

  describe("contract data", () => {
    // The worker's document, the position check, the contract VM and the step after the write, together
    it("a contract's data moves on only when a write drops the worker's document", async () => {
      const build = ActiveOptions.get<any>("build", 0);
      const security = ActiveOptions.get<any>("security", {});
      ActiveOptions.set("build", 51300);
      ActiveOptions.set("security", {});
      const id = "racedata";
      const key = `${id}:data`;
      let stored = JSON.stringify({ _id: key, _rev: "5-a", data: { transfers: 5 } });
      let reads = 0;
      const vm = new VirtualMachine("localhost:5260", {} as any, {} as any);
      const wallet = (name: string) => ({ meta: { _id: `${name}:stream`, _rev: "1-m" }, state: { _id: name, _rev: "1-s", balance: 1000 } });

      // As Process.start does: check the position of the worker's document, then hand it to the contract
      const begin = async (umid: string, writeData: boolean, $o: any = {}) => {
        const entry = entryFor(umid, {
          $tx: { $namespace: "ns", $contract: id, $i: { [`${umid}a`]: {} }, $o: { [`${umid}b`]: { op: "transfer", amount: 1, writeData } }, ...(writeData ? { $data: true } : {}) },
          $revs: { $i: {}, $o },
        });
        const p = tx(entry);
        const [, kept] = started[started.length - 1];
        p.contractId = id;
        p.db = { exists: async () => true };
        p.permissionChecker = { process: async () => (reads++, [{ state: JSON.parse(stored) }]) };
        const contractData = await p.getContractDate(kept);
        await vm.initialise(
          {
            contractLocation: path.join(__dirname, "network/contracts/race-wallet-contract.ts"),
            umid, date: new Date(0), remoteAddress: "127.0.0.1", signatures: {}, readonly: {}, key: 1, contractData,
            transaction: entry.$tx, inputs: [wallet(`${umid}a`)], outputs: [wallet(`${umid}b`)],
          } as any,
          "race"
        );
        await vm.vote({} as any, umid);
        return { p, entry };
      };
      const seen = (umid: string) =>
        (vm.getActivityStreamsFromVM(umid) as any[]).map((s) => s.state).find((s) => s?._id === `${umid}a`).seenTransfers;

      try {
        await begin("warm", false);
        expect(reads).to.equal(1);
        const reader = await begin("reader", false);
        const writer = await begin("writer", true);
        expect(reads).to.equal(1);
        expect(reader.entry.$revs.$o[key]).to.equal("0-context:5-a");

        // The writer has run and not yet written: the reader's position is still 5-a, and so is what it reads
        await vm.commit({} as any, false, "writer");
        await vm.commit({} as any, false, "reader");
        expect(seen("reader")).to.equal(5);
        expect(cachedFor(id).data).to.deep.equal(JSON.parse(stored));

        // The writer's real step around the write
        const updater: any = Object.create(StreamUpdater.prototype);
        Object.assign(updater, {
          entry: writer.entry, virtualMachine: vm, emitter: writer.p, contractId: id, reference: "self-ref",
          nodeResponse: {}, refStreams: { new: [], updated: [] }, docs: [], db: {},
          shared: { clearAllComms: () => writer.entry, raiseLedgerError: (code: number, e: Error) => { throw e; } },
          reconcileVolatile: async () => undefined,
          recordAfterCommit: () => undefined,
          saveDocs: async () => {
            const doc = (vm.getActivityStreamsFromVM("writer") as any[]).find((s) => s._id === key);
            stored = JSON.stringify({ ...doc, _rev: "6-b" });
            return {};
          },
        });
        await updater.append();
        expect(cachedFor(id).data).to.equal(null);

        // The next transaction reads the new document with its new revision
        const next = await begin("next", false);
        expect(reads).to.equal(2);
        await vm.commit({} as any, false, "next");
        expect(seen("next")).to.equal(6);
        expect(cachedFor(id).data).to.deep.equal({ _id: key, _rev: "6-b", data: { transfers: 6 } });
        expect(next.p).to.not.equal(reader.p);

        // One that comes with the earlier position is refused, not run on newer data
        let refused: any;
        await begin("late", false, { [key]: "0-context:5-a" }).catch((e) => (refused = e));
        expect(refused?.code).to.equal(1200);
      } finally {
        handler({ type: "contractData", data: { contract: id, data: null } });
        ActiveOptions.set("build", build);
        ActiveOptions.set("security", security);
      }
    });
  });

  describe("tx", () => {
    it("starts the protocol with the cached version and data for the contract", () => {
      handler({
        type: "contractLatestVersion",
        data: { contract: "contractid", file: "contractid@1.2.3" },
      });
      handler({
        type: "contractData",
        data: { contract: "contractid", data: { _id: "x", data: {} } },
      });
      started.length = 0;
      const p = tx(entryFor("u1"));
      expect(p).to.be.instanceOf(ActiveProtocol.Process);
      expect(started).to.have.length(1);
      expect(started[0][0]).to.equal("contractid@1.2.3");
      expect(started[0][1]).to.deep.equal({ _id: "x", data: {} });
      handler({ type: "contractData", data: { contract: "contractid", data: null } });
    });

    it("looks contract data up by the first 64 characters of the contract id", () => {
      const long = "a".repeat(64) + "@=1.0.0";
      handler({ type: "contractData", data: { contract: "a".repeat(64), data: { d: 1 } } });
      const c = cachedFor(long);
      expect(c.data).to.deep.equal({ d: 1 });
      expect(c.version).to.equal(undefined);
      handler({ type: "contractData", data: { contract: "a".repeat(64), data: null } });
    });

    it("keeps one rejection listener however many transactions are in flight, and stops serving one on destroy", () => {
      const p = tx(entryFor("u3"));
      const before = rejectionListeners().length;
      tx(entryFor("u3b"));
      tx(entryFor("u3c"));
      expect(rejectionListeners().length).to.equal(before);
      handler({ type: "destory", data: { umid: "u3", skipTimeout: true } });
      expect(rejectionListeners().length).to.equal(before);
      expect(destroyed).to.deep.equal(["u3"]);
      // And its protocol no longer reports to the host
      p.emit("broadcast");
      expect(sent).to.deep.equal([]);
    });

    it("unpacks a batch of messages from the host and handles each in the order sent", () => {
      tx(entryFor("bt1"));
      broadcasts.length = 0;
      handler({
        type: "batch",
        data: {
          messages: [
            { type: "broadcast", data: { umid: "bt1", nodes: { a: 1 } } },
            { type: "broadcast", data: { umid: "bt1", nodes: { b: 2 } } },
            { type: "broadcast", data: { umid: "gone", nodes: { c: 3 } } },
            { type: "broadcast", data: { umid: "bt1", nodes: { d: 4 } } },
          ],
        },
      });
      expect(broadcasts).to.deep.equal([{ a: 1 }, { b: 2 }, { d: 4 }]);
    });

    it("ends the wait for votes of the transaction the host names, when it has it", () => {
      const p = tx(entryFor("few1"));
      const ended: string[] = [];
      p.endVoteWait = (home: string[]) => ended.push(...home);
      for (const umid of ["few1", "gone"]) handler({ type: "tooFewNodes", data: { umid, home: ["a", "b"] } });
      expect(ended).to.deep.equal(["a", "b"]);
    });

    it("fails a transaction it cannot start, and no other", () => {
      sent.length = 0;
      expect(() => handler({ type: "tx", entry: { $umid: "no-start", $tx: {} } })).to.not.throw();
      const reply = lastSent("commited") || lastSent("failed");
      expect(reply?.data.umid).to.equal("no-start");
    });

    describe("commited", () => {
      it("sends the outcome to the host and schedules a delayed clear", () => {
        const e = entryFor("c1", {
          $nodes: { n: { vote: true } },
          $streams: { new: [] },
          $territoriality: "t",
          response: { ok: 1 },
        });
        const p = tx(e);
        p.emit("commited", true);
        expect(lastSent("commited")!.data).to.deep.equal({
          umid: "c1",
          nodes: { n: { vote: true } },
          entry: { $streams: { new: [] }, $territoriality: "t", response: { ok: 1 } },
        });
        expect(timers.map((t) => t.ms)).to.deep.equal([5000]);
        expect(destroyed).to.deep.equal([]);
        timers[0].fn();
        expect(destroyed).to.deep.equal(["c1"]);
        p.emit("broadcast");
        expect(sent.filter((m) => m.type === "broadcast")).to.have.length(0);
      });

      it("tells the host the client can be answered, and keeps the transaction", () => {
        const p = tx(entryFor("a1", { $nodes: { n: { vote: true } } }));
        p.emit("answered");
        expect(sent).to.deep.equal([{ type: "answered", data: { umid: "a1", nodes: { n: { vote: true } } } }]);
        expect(timers).to.deep.equal([]);
        handler({ type: "broadcast", data: { umid: "a1", nodes: { b: { vote: true } } } });
        expect(broadcasts).to.deep.equal([{ b: { vote: true } }]);
      });

      describe("the broadcast of its own commit", () => {
        const savedRef = Home.reference;
        beforeEach(() => (Home.reference = "me"));
        afterEach(() => (Home.reference = savedRef));
        const committing = (umid: string) =>
          entryFor(umid, { $revs: { $i: {}, $o: { s: "1-a" } }, $nodes: { me: { vote: true, commit: true } } });
        const types = () => sent.map((m) => m.type);

        it("travels in the commit message, which carries the revisions, as one message", () => {
          const p = tx(committing("m1"));
          p.emit("broadcast");
          p.emit("commited");
          expect(types()).to.deep.equal(["commited"]);
          expect(lastSent("commited")!.data.broadcast).to.equal(true);
          expect(lastSent("commited")!.data.revs).to.deep.equal({ $i: {}, $o: { s: "1-a" } });
        });

        it("goes by itself, after the step it was held to, when no commit message follows", async () => {
          const p = tx(committing("m2"));
          p.emit("broadcast");
          expect(sent).to.deep.equal([]);
          await Promise.resolve();
          expect(types()).to.deep.equal(["broadcast"]);
          expect(lastSent("broadcast")!.data.early).to.equal(false);
        });

        it("goes first when the transaction fails in the same step", () => {
          const p = tx(committing("m3"));
          p.emit("broadcast");
          p.emit("failed", { error: new Error("no") });
          expect(types()).to.deep.equal(["broadcast", "commited"]);
          expect(lastSent("commited")!.data.broadcast).to.equal(undefined);
        });

        it("is not carried again by a later commit message", async () => {
          const p = tx(committing("m4"));
          p.emit("broadcast");
          await Promise.resolve();
          p.emit("commited");
          expect(lastSent("commited")!.data.broadcast).to.equal(undefined);
        });
      });

      describe("broadcasts that start or drive a commit", () => {
        const savedRef = Home.reference;
        beforeEach(() => (Home.reference = "me"));
        afterEach(() => (Home.reference = savedRef));

        it("go at once: a vote, and the early broadcast that starts the other nodes", () => {
          const vote = tx(entryFor("v1", { $nodes: { me: { vote: true, commit: false } } }));
          vote.emit("broadcast");
          expect(sent.map((m) => m.type)).to.deep.equal(["broadcast"]);
          const early = tx(entryFor("v2", { $nodes: { me: { vote: true, commit: true } } }));
          early.emit("broadcast", true);
          expect(sent.map((m) => [m.type, m.data.early])).to.deep.equal([["broadcast", false], ["broadcast", true]]);
        });
      });

      it("tells the host about a contract upgrade so caches refresh", () => {
        const e = entryFor("c2", {
          $tx: {
            $namespace: "default",
            $contract: "contract",
            $entry: "update",
            $i: { owner: { version: "2.0.0" } },
            $o: { newcontractid: {} },
          },
        });
        tx(e).emit("commited", true);
        expect(lastSent("contractLatestVersion")!.data).to.deep.equal({
          contract: "newcontractid",
          file: "newcontractid@2.0.0",
          refresh: true,
        });
        expect(lastSent("commited")).to.not.equal(undefined);
      });

      it("does not announce a version for other contract calls", () => {
        tx(entryFor("c3")).emit("commited", true);
        expect(lastSent("contractLatestVersion")).to.equal(undefined);
      });
    });

    describe("failed", () => {
      it("records the error against this node and clears a non-broadcast tx", () => {
        const e = entryFor("f1");
        tx(e).emit("failed", { error: new Error("boom") });
        expect(e.$nodes["self-ref"]).to.deep.equal({
          vote: false,
          commit: false,
          error: "Error: boom",
        });
        expect(lastSent("commited")!.data).to.deep.equal({
          umid: "f1",
          nodes: e.$nodes,
          reason: "other",
        });
        expect(timers).to.have.length(1);
      });

      it("says why beside the record of the nodes, never in it, and only for one with an error here", () => {
        const reasonOf = (umid: string, event: string, over: any, own?: any) => {
          const e = entryFor(umid, own && { $nodes: { "self-ref": own } });
          Object.assign(tx(e), over).emit(event, { error: new Error("x") });
          expect(JSON.stringify(e)).to.not.include("state");
          return lastSent("commited")!.data.reason;
        };
        expect(reasonOf("w1", "failed", { refusalReason: "state" })).to.equal("state");
        expect(reasonOf("w2", "commited", { refusalReason: "contract" }, { vote: false, commit: false, error: "Init Contract Error" })).to.equal("contract");
        expect(reasonOf("w3", "commited", { refusalReason: "network" }, { vote: true, commit: true })).to.equal(undefined);
        // A promise the contract left unhandled: what ends it is the phase's time
        expect(reasonOf("w4", "failed", { refusalReason: "timeout", unhandled: true })).to.equal("contract");
        expect(reasonOf("w5", "failed", { refusalReason: "network", unhandled: true })).to.equal("network");
      });

      it("overwrites an error this node already recorded without resetting its vote", () => {
        const e = entryFor("f2", {
          $nodes: { "self-ref": { vote: true, commit: false, error: "old" } },
        });
        tx(e).emit("failed", { error: "new failure" });
        expect(e.$nodes["self-ref"]).to.deep.equal({
          vote: true,
          commit: false,
          error: "new failure",
        });
      });

      it("keeps a broadcast transaction alive for the rest of the network", () => {
        const e = entryFor("f3", { $broadcast: true });
        tx(e).emit("failed", { error: new Error("x") });
        expect(lastSent("commited")).to.not.equal(undefined);
        expect(timers).to.have.length(0);
      });

      it("records nothing against a node when the reference is unknown", () => {
        Home.reference = undefined as any;
        const e = entryFor("f4");
        tx(e).emit("failed", { error: new Error("x") });
        expect(e.$nodes).to.deep.equal({});
        expect(lastSent("commited")).to.not.equal(undefined);
      });

      it("drops the cached contract data so the next run refetches it", () => {
        handler({ type: "contractData", data: { contract: "contractid", data: { data: 1 } } });
        sent.length = 0;
        tx(entryFor("f5")).emit("failed", { error: new Error("x") });
        expect(
          sent.find((m) => m.type === "contractData")!.data
        ).to.deep.equal({ contract: "contractid", data: null });
      });

      it("does not send a data reset when nothing was cached", () => {
        handler({ type: "contractData", data: { contract: "contractid", data: null } });
        sent.length = 0;
        tx(entryFor("f6")).emit("failed", { error: new Error("x") });
        expect(sent.some((m) => m.type === "contractData")).to.equal(false);
      });
    });

    describe("events relayed to the host", () => {
      it("broadcast carries nodes, revs and the early flag", () => {
        const e = entryFor("b1", { $nodes: { a: {} }, $revs: { s: "1-x" } });
        const p = tx(e);
        p.emit("broadcast", true);
        p.emit("broadcast");
        const bs = sent.filter((m) => m.type === "broadcast");
        expect(bs.map((b) => b.data)).to.deep.equal([
          { umid: "b1", nodes: { a: {} }, revs: { s: "1-x" }, early: true },
          { umid: "b1", nodes: { a: {} }, revs: { s: "1-x" }, early: false },
        ]);
      });

      it("reload asks the host to reload for this transaction", () => {
        tx(entryFor("r1")).emit("reload");
        expect(lastSent("reload")!.data).to.deep.equal({ umid: "r1" });
      });

      it("contractLatestVersion is cached and forwarded", () => {
        const r = { contract: "k", file: "k@1.0.0" };
        tx(entryFor("v1")).emit("contractLatestVersion", r);
        expect(cachedFor("k").version).to.equal("k@1.0.0");
        handler({ type: "contractLatestVersion", data: { refresh: true } });
        expect(lastSent("contractLatestVersion")!.data).to.deep.equal(r);
      });

      it("contractData is cached and forwarded", () => {
        const r = { contract: "k", data: { d: 1 } };
        tx(entryFor("v2")).emit("contractData", r);
        expect(cachedFor("k").data).to.deep.equal({ d: 1 });
        handler({ type: "contractData", data: { contract: "k", data: null } });
        expect(lastSent("contractData")!.data).to.deep.equal(r);
      });

      it("empty contract responses are ignored", () => {
        const p = tx(entryFor("v3"));
        p.emit("contractLatestVersion", undefined);
        p.emit("contractData", undefined);
        expect(sent).to.deep.equal([]);
      });
    });

    describe("unhandled rejections", () => {
      const listenerFor = (umid: string) => rejection[umid];

      it("starts a transaction, and takes its broadcasts, as that transaction", () => {
        const seen: any[] = [];
        proto.start = function () {
          lastProtocol = this;
          seen.push(["start", this.entry.$umid, ActiveProtocol.transactionOfRejection()]);
        };
        proto.updatedFromBroadcast = function () {
          seen.push(["broadcast", ActiveProtocol.transactionOfRejection()]);
        };
        tx(entryFor("ctx1"));
        tx(entryFor("ctx2"));
        handler({ type: "broadcast", data: { umid: "ctx1", nodes: {} } });
        expect(seen).to.deep.equal([
          ["start", "ctx1", "ctx1"],
          ["start", "ctx2", "ctx2"],
          ["broadcast", "ctx1"],
        ]);
        expect(ActiveProtocol.transactionOfRejection()).to.equal(undefined);
      });

      it("is reported once, recoverably, with the error recorded for this node", () => {
        const e = entryFor("x1");
        tx(e);
        const err = new Error("kaboom");
        listenerFor("x1")(err);
        listenerFor("x1")(err);

        const out = sent.filter((m) => m.type === "unhandledrejection");
        expect(out).to.have.length(1);
        expect(out[0].data.umid).to.equal("x1");
        expect(out[0].data.recoverable).to.equal(true);
        expect(e.$nodes["self-ref"].vote).to.equal(false);
        expect(e.$nodes["self-ref"].commit).to.equal(false);
        expect(e.$nodes["self-ref"].error).to.match(
          /^\(Unhandled Contract Error\) \{/
        );
        expect(logged.filter((l) => l.level === "warn")).to.have.length(1);
        expect(logged[0].obj.message).to.equal("kaboom");
        expect(logged[0].msg).to.equal("UnhandledRejection - x1");
        expect(timers).to.have.length(1);
      });

      it("overwrites an existing node error but keeps its vote", () => {
        const e = entryFor("x2", {
          $nodes: { "self-ref": { vote: true, commit: false, error: "e" } },
        });
        tx(e);
        listenerFor("x2")(new Error("again"));
        expect(e.$nodes["self-ref"].vote).to.equal(true);
        expect(e.$nodes["self-ref"].error).to.contain("(Unhandled Contract Error)");
      });

      it("keeps a broadcast transaction in memory", () => {
        tx(entryFor("x3", { $broadcast: true }));
        listenerFor("x3")(new Error("b"));
        expect(timers).to.have.length(0);
        expect(lastSent("unhandledrejection")).to.not.equal(undefined);
      });

      it("is not recoverable once the node reference is lost and uses a placeholder node", () => {
        Home.reference = undefined as any;
        const e = entryFor("x4");
        tx(e);
        listenerFor("x4")(new Error("lost"));
        const keys = Object.keys(e.$nodes);
        expect(keys).to.have.length(1);
        expect(keys[0]).to.match(/^NoRef-/);
        expect(e.$nodes[keys[0]].vote).to.equal(false);
        expect(lastSent("unhandledrejection")!.data.recoverable).to.equal(false);
      });

      it("copes with a non-error reason", () => {
        const e = entryFor("x5");
        tx(e);
        listenerFor("x5")(undefined);
        expect(logged[0].obj).to.deep.equal({
          name: "Unknown",
          message: "Unknown",
          stack: "Unknown",
        });
        expect(e.$nodes["self-ref"].error).to.equal(
          '(Unhandled Contract Error) "unknown"'
        );
      });

      it("copes with an entry that has no nodes", () => {
        const e = entryFor("x6");
        tx(e);
        // The Processor's entry can lose its nodes after the protocol is built
        delete e.$nodes;
        listenerFor("x6")(new Error("n"));
        const out = lastSent("unhandledrejection")!.data;
        expect(out.nodes).to.equal(undefined);
        expect(out.recoverable).to.equal(false);
      });

      it("fails only the transaction whose contract code it came from", () => {
        const a = entryFor("x9");
        const b = entryFor("x10");
        const c = entryFor("x11");
        tx(a);
        tx(b);
        tx(c);
        listenerFor("x10")(new Error("only mine"));
        const out = sent.filter((m) => m.type === "unhandledrejection");
        expect(out.map((m) => m.data.umid)).to.deep.equal(["x10"]);
        expect(a.$nodes).to.deep.equal({});
        expect(c.$nodes).to.deep.equal({});
        expect(b.$nodes["self-ref"].error).to.match(/^\(Unhandled Contract Error\)/);
      });

      it("fails none and says so when it came from no contract call, whatever is in flight", () => {
        const a = entryFor("x12");
        tx(a);
        tx(entryFor("x13"));
        logged.length = 0;
        processListener()(new Error("not a contract's"));
        expect(sent.some((m) => m.type === "unhandledrejection")).to.equal(false);
        expect(a.$nodes).to.deep.equal({});
        expect(logged.some((l: any) => l.level === "error" && /not from a transaction's work/.test(String(l.msg)))).to.equal(true);
        expect(sent.filter((m) => m.type === "unattributedRejection").map((m) => m.data)).to.deep.equal([{ umid: null }]);
        expect(logged.some((l: any) => / in this worker$/.test(String(l.msg)))).to.equal(true);
      });

      it("says so, rather than swallowing it, when its transaction is no longer in flight", () => {
        tx(entryFor("x8"));
        tx(entryFor("x14"));
        handler({ type: "destory", data: { umid: "x8", skipTimeout: true } });
        logged.length = 0;
        listenerFor("x8")(new Error("late rejection"));
        expect(sent.some((m) => m.type === "unhandledrejection")).to.equal(false);
        expect(logged.some((l: any) => l.level === "error" && /transaction x8 no longer in flight/.test(String(l.msg)))).to.equal(true);
        expect(sent.filter((m) => m.type === "unattributedRejection").map((m) => m.data)).to.deep.equal([{ umid: "x8" }]);
      });

      it("does nothing once the transaction was destroyed", () => {
        tx(entryFor("x7"));
        handler({ type: "destory", data: { umid: "x7", skipTimeout: true } });
        listenerFor("x7")(new Error("late"));
        expect(sent.some((m) => m.type === "unhandledrejection")).to.equal(false);
      });
    });
  });

  describe("broadcast", () => {
    it("passes the network's node votes on to the running protocol", () => {
      tx(entryFor("bc1"));
      handler({ type: "broadcast", data: { umid: "bc1", nodes: { a: { vote: true } } } });
      expect(broadcasts).to.deep.equal([{ a: { vote: true } }]);
    });

    it("ignores a broadcast for a transaction this worker does not hold", () => {
      handler({ type: "broadcast", data: { umid: "nope", nodes: {} } });
      expect(broadcasts).to.deep.equal([]);
    });
  });

  describe("destory", () => {
    it("with a timeout defers removal by five seconds", () => {
      tx(entryFor("d1"));
      handler({ type: "destory", data: { umid: "d1" } });
      expect(timers.map((t) => t.ms)).to.deep.equal([5000]);
      expect(destroyed).to.deep.equal([]);
      timers[0].fn();
      expect(destroyed).to.deep.equal(["d1"]);
    });

    it("is harmless for an unknown transaction", () => {
      handler({ type: "destory", data: { umid: "ghost", skipTimeout: true } });
      expect(destroyed).to.deep.equal([]);
    });

    it("strips listeners so a destroyed protocol can no longer report", () => {
      const p = tx(entryFor("d2"));
      handler({ type: "destory", data: { umid: "d2", skipTimeout: true } });
      p.emit("commited", true);
      p.emit("broadcast");
      expect(sent).to.deep.equal([]);
    });
  });

  describe("a refusal (INodeResponse.refused)", () => {
    const end = (umid: string, own: any) => {
      tx(entryFor(umid, { $broadcast: true, $nodes: { "self-ref": own } })).emit("failed", { error: new Error("why") });
      return sent.find((m) => m.data?.umid === umid && m.data.nodes)!.data.nodes["self-ref"];
    };

    it("stays in the record a failed transaction ends with", () => {
      expect(end("refused-1", { vote: true, commit: false, refused: "why" })).to.deep.equal({ vote: false, commit: false, error: "Error: why", refused: "why" });
      expect(end("refused-2", { vote: true, commit: false })).to.deep.equal({ vote: false, commit: false, error: "Error: why" });
      expect(end("refused-3", { vote: false, commit: false, error: "x", refused: "x" })).to.deep.include({ refused: "x" });
    });

    it("goes to the host with the engine's error code when there is one", () => {
      tx(entryFor("code-1")).emit("failed", { status: 1505, error: new Error("why") });
      expect(lastSent("commited")!.data.code).to.equal(1505);
      tx(entryFor("code-2")).emit("failed", { error: new Error("why") });
      expect(lastSent("commited")!.data).to.not.have.property("code");
    });

    it("is handed to the host for the other nodes", () => {
      const record = { vote: true, commit: false, refused: "why" };
      tx(entryFor("refused-4", { $broadcast: true })).emit("refused", record);
      expect(lastSent("refused")!.data).to.deep.equal({ umid: "refused-4", record });
    });
  });

  describe("an answer given after the transaction was written", () => {
    const { DERIVED_BUILD } = TransactionId;
    const base: any = {
      $tx: { $namespace: "ns", $contract: "contractid", $i: {}, $o: { s: { n: 1 } } },
      $sigs: { s: "sig" },
      $datetime: "2026-01-01T00:00:00.000Z",
      $origin: "them",
      $broadcast: true,
    };
    const first = TransactionId.derive(base);
    const resent: any = { ...base, $replaces: first, $attempt: 1 };
    resent.$umid = TransactionId.derive(resent);

    for (const [how, fail] of [
      ["failed()", (p: any) => p.emit("failed", { error: new Error("after the write") })],
      ["an unhandled rejection", (_p: any) => rejection[first](new Error("after the write"))],
    ] as const) {
      it(`${how}: is a no from the worker, and a resend is still voted down by what the database holds`, async () => {
        const own = { "self-ref": { vote: true, commit: true } };
        fail(tx({ ...base, $umid: first, $nodes: own }));
        const said = sent.find((m) => m.data?.umid === first && m.data.nodes)!;
        expect(said.data.nodes["self-ref"].vote === false || said.data.nodes["self-ref"].error !== undefined).to.equal(true);

        const config = ActiveOptions.fetch(false);
        const { build, security } = config;
        try {
          ActiveOptions.set("build", DERIVED_BUILD);
          ActiveOptions.set("security", { transactionIdCheck: "enforce" });
          const queued: any[] = [];
          const host: any = Object.assign(Object.create(Host.prototype), {
            reference: "self-ref",
            host: "1.1.1.1:5260",
            processPending: { [first]: { entry: { ...base, $umid: first, $nodes: said.data.nodes }, pid: 1, finished: true, responded: true } },
            processQueue: (e: any) => queued.push(e),
            dbConnection: { get: async (id: string) => (id === `${first}:umid` ? { _id: id } : { notFound: true }) },
            resentAs: async () => undefined,
            release: () => undefined,
            neighbourhood: { isMember: () => true, checkFirewall: () => true },
          });
          void host.pending(resent, "2.2.2.2", true);
          await new Promise((done) => setImmediate(() => setImmediate(() => setImmediate(done))));
          expect(resent.$nodes["self-ref"].error).to.equal(`Transaction Exists : ${first}`);
          expect(queued).to.deep.equal([]);
        } finally {
          delete resent.$nodes;
          for (const [name, value] of Object.entries({ build, security })) {
            if (value === undefined) delete config[name];
            else ActiveOptions.set(name, value);
          }
        }
      });
    }
  });
});
