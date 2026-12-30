import { expect } from "chai";
import "mocha";
import * as child from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveHttpd } from "@activeledger/httpd";
import { StorageSocket } from "@activeledger/activeutilities";
import { SELFHOST, Storage, freePort, killAll, request, sleep, startStorage } from "./cov-storage-harness";

/**
 * How the processes a node starts end with it, and what the storage process
 * does when its databases or its port are held by another process. These run
 * the built storage and restore processes (packages/*\/lib).
 */

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 10000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(50);
  return cond();
};

interface Launched {
  proc: child.ChildProcess;
  messages: any[];
  output: () => string;
  exit: Promise<{ code: number | null; signal: string | null }>;
}
const launched: child.ChildProcess[] = [];

/** Runs a script as the node does, with a channel to it */
const launch = (script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Launched => {
  const proc = child.spawn(process.execPath, [script, ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, ...env },
  });
  launched.push(proc);
  let out = "";
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  const messages: any[] = [];
  proc.on("message", (m) => messages.push(m));
  return {
    proc,
    messages,
    output: () => out,
    exit: new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal }))),
  };
};
const launchStorage = (cwd: string, port: number, env: NodeJS.ProcessEnv = {}, host = "127.0.0.1"): Launched =>
  launch(SELFHOST, ["data", `${port}`, "level", host], cwd, {
    ACTIVE_STORAGE_DATABASES: "activeledger,activeledgererrors,activeledgerevents",
    ACTIVE_STORAGE_LEDGER: "activeledger",
    ...env,
  });

/** Status of a read of the ledger over the local socket */
const overSocket = async (socket: string): Promise<number | undefined> => {
  StorageSocket.register("http://storage-start.test:1", socket);
  try {
    return (await StorageSocket.for("http://storage-start.test:1")!.request("GET", "/activeledger", undefined, 5000))?.status;
  } finally {
    StorageSocket.unregisterAll();
  }
};

describe("Processes a node starts end with it (Activestorage, Activerestore)", function () {
  this.timeout(60000);
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"))));
  afterEach(() => {
    for (const proc of launched.splice(0)) proc.kill("SIGKILL");
    killAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the storage process closes its databases and ends when the node is killed with SIGKILL", async () => {
    const port = await freePort();
    // Stands in for the node's main process: it launches the storage as the node does
    const node = path.join(dir, "node.js");
    const lib = (name: string) => JSON.stringify(path.join(__dirname, `../packages/${name}/lib/index.js`));
    fs.writeFileSync(
      node,
      `const { ActiveOptions } = require(${lib("options")});
       const { ActiveDataStore } = require(${lib("storage")});
       ActiveOptions.set("db", { database: "activeledger", selfhost: { dir: "data", port: ${port}, socket: false } });
       const store = new ActiveDataStore();
       store.launch();
       store.whenReady().then(() => process.send({ storage: store.process.pid }));`
    );
    const parent = launch(node, [], dir);
    expect(await until(() => parent.messages.length > 0), parent.output()).to.equal(true);
    const pid: number = parent.messages[0].storage;
    try {
      expect((await request(port, "GET", "/activeledger")).status).to.equal(200);
      parent.proc.kill("SIGKILL");
      // Workers have up to 3 seconds to send their last event rows
      await sleep(3000);
      expect((await request(port, "GET", "/activeledger")).status, "still serving after 3 seconds").to.equal(200);
      expect(await until(() => !alive(pid)), "the storage process is gone").to.equal(true);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    expect(parent.output()).to.contain("Closed database: activeledger");
  });

  it("the restore engine ends when the node is gone", async () => {
    const storage = await startStorage();
    try {
      fs.writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({
          host: "127.0.0.1:5260",
          neighbourhood: [],
          db: { selfhost: { host: "127.0.0.1", port: storage.port }, database: "activeledger", error: "activeledgererrors", event: "activeledgerevents" },
        })
      );
      fs.writeFileSync(path.join(dir, ".identity"), JSON.stringify(new ActiveCrypto.KeyPair().generate()));
      const restore = launch(path.join(__dirname, "../packages/restore/lib/index.js"), [], dir);
      let ended: any;
      restore.exit.then((e) => (ended = e));
      expect(await until(() => /Interagent Started/.test(restore.output())), restore.output()).to.equal(true);
      expect(ended, restore.output()).to.equal(undefined);
      restore.proc.disconnect();
      expect(await until(() => !!ended), "the restore engine is gone").to.equal(true);
      expect(ended).to.deep.equal({ code: 0, signal: null });
    } finally {
      await storage.stop();
      storage.cleanup();
    }
  });
});

describe("Storage process start with its data or port in use (Activestorage)", function () {
  this.timeout(60000);
  let holder: Storage;
  beforeEach(async () => {
    holder = await startStorage();
    await holder.req("POST", "/activeledger", { _id: "held", v: 1 });
  });
  afterEach(async () => {
    for (const proc of launched.splice(0)) proc.kill("SIGKILL");
    await holder.stop();
    holder.cleanup();
  });

  it("gives up with the reason, and leaves the other process and its port alone", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(other, "data"));
    try {
      const port = await freePort();
      // Same data folder on another port, and another data folder on the same port
      const sameData = launchStorage(holder.dir, port);
      const samePort = launchStorage(other, holder.port);
      await sleep(3000);
      let refused = "";
      await request(port, "GET", "/").catch((e) => (refused = e.code));
      expect(refused, "not listening without its databases").to.equal("ECONNREFUSED");

      expect(await sameData.exit).to.deep.equal({ code: 1, signal: null });
      expect(sameData.messages).to.have.length(1);
      expect(sameData.messages[0].storage).to.equal("failed");
      expect(sameData.messages[0].reason).to.match(/^Database activeledger in .*data.* is open in another process$/);

      expect(await samePort.exit).to.deep.equal({ code: 1, signal: null });
      expect(samePort.messages).to.have.length(1);
      expect(samePort.messages[0].storage).to.equal("failed");
      expect(samePort.messages[0].reason).to.contain(`Cannot listen on 127.0.0.1:${holder.port}`);

      expect(holder.exited()).to.equal(false);
      expect((await holder.req("GET", "/activeledger/held")).json.v).to.equal(1);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("does not start while another program keeps the port, with a local socket either", async function () {
    if (process.platform === "win32") this.skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(dir, "data"));
    let connections = 0;
    const program = net.createServer((client) => {
      connections++;
      client.destroy();
    });
    await new Promise<void>((r) => program.listen(0, "127.0.0.1", r));
    try {
      const socket = path.join(dir, "run", "ds.sock");
      const port = (program.address() as net.AddressInfo).port;
      const began = Date.now();
      const store = launchStorage(dir, port, { ACTIVE_STORAGE_SOCKET: socket });
      expect(await store.exit).to.deep.equal({ code: 1, signal: null });
      expect(Date.now() - began, "waits for the port first").to.be.greaterThan(14000);
      expect(store.messages).to.deep.equal([
        {
          storage: "failed",
          reason:
            `Cannot listen on 127.0.0.1:${port}, the port is in use by another process. ` +
            "Give this node's storage a free port (db.selfhost.port), or stop that process",
        },
      ]);
      expect(fs.existsSync(socket)).to.equal(false);
      expect(connections).to.equal(0);
    } finally {
      program.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never takes the local socket another storage process serves on", async function () {
    if (process.platform === "win32") this.skip();
    const dirs = [0, 1, 2].map(() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
      fs.mkdirSync(path.join(dir, "data"));
      return dir;
    });
    try {
      const socket = path.join(dirs[0], "run", "ds.sock");
      const port = await freePort();
      const env = { ACTIVE_STORAGE_SOCKET: socket };
      const first = launchStorage(dirs[0], port, env);
      expect(await until(() => first.messages.length > 0), first.output()).to.equal(true);
      const file = fs.lstatSync(socket).ino;
      // With a port to listen on, and with a host it cannot
      const began = Date.now();
      const free = await freePort();
      const listening = launchStorage(dirs[1], free, env);
      const elsewhere = launchStorage(dirs[2], port, env, "203.0.113.1");
      const inUse = `another storage process answers on the local socket ${socket}`;
      for (const store of [listening, elsewhere]) {
        expect(await store.exit).to.deep.equal({ code: 1, signal: null });
      }
      expect(Date.now() - began, "waits for the socket first").to.be.greaterThan(14000);
      expect(listening.messages[0].reason).to.equal(inUse);
      expect(elsewhere.messages[0].reason).to.equal(
        `Cannot listen on 203.0.113.1:${port} (db.selfhost.host and port): EADDRNOTAVAIL, and ${inUse}`
      );
      expect(fs.lstatSync(socket).ino).to.equal(file);
      expect(await overSocket(socket)).to.equal(200);
    } finally {
      for (const proc of launched.splice(0)) proc.kill("SIGKILL");
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not connect to a socket in a folder others can write to, and starts without one", async function () {
    if (process.platform === "win32") this.skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(dir, "data"));
    const run = path.join(dir, "run");
    fs.mkdirSync(run);
    fs.chmodSync(run, 0o777);
    const socket = path.join(run, "ds.sock");
    let connections = 0;
    const answering = net.createServer((client) => {
      connections++;
      client.destroy();
    });
    await new Promise<void>((r) => answering.listen(socket, r));
    try {
      const file = fs.lstatSync(socket).ino;
      const port = await freePort();
      const store = launchStorage(dir, port, { ACTIVE_STORAGE_SOCKET: socket });
      expect(await until(() => store.messages.length > 0), store.output()).to.equal(true);
      expect(store.messages).to.deep.equal([{ storage: "ready" }]);
      expect(connections).to.equal(0);
      expect(store.output()).to.contain("is not a private folder of this user");
      expect(fs.lstatSync(socket).ino).to.equal(file);
      expect((await request(port, "GET", "/activeledger")).status).to.equal(200);
    } finally {
      answering.close();
      for (const proc of launched.splice(0)) proc.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes over a local socket that a killed process left behind", async function () {
    if (process.platform === "win32") this.skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(dir, "data"));
    try {
      const socket = path.join(dir, "run", "ds.sock");
      const port = await freePort();
      for (let i = 0; i < 2; i++) {
        const store = launchStorage(dir, port, { ACTIVE_STORAGE_SOCKET: socket });
        expect(await until(() => store.messages.length > 0), store.output()).to.equal(true);
        expect(await overSocket(socket)).to.equal(200);
        store.proc.kill("SIGKILL");
        await store.exit;
        expect(fs.existsSync(socket)).to.equal(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a process that is still closing, then serves its data on its port", async () => {
    const next = launchStorage(holder.dir, holder.port);
    await sleep(2000);
    expect(next.messages).to.deep.equal([]);
    await holder.stop();
    expect(await until(() => next.messages.length > 0), next.output()).to.equal(true);
    expect(next.messages).to.deep.equal([{ storage: "ready" }]);
    expect((await request(holder.port, "GET", "/activeledger/held")).json.v).to.equal(1);
  });

  it("waits the whole time for the port, however long the database took", async () => {
    // Another folder on the same port, so what is waited for first (its own
    // database, held by a second process) is not what is waited for next
    const other = await startStorage();
    await other.req("POST", "/activeledger", { _id: "x", v: 1 });
    try {
      const next = launchStorage(other.dir, holder.port);
      await sleep(8000);
      await other.stop();
      await sleep(10000);
      expect(next.messages, "18 seconds on, 10 of them for the port").to.deep.equal([]);
      await holder.stop();
      expect(await until(() => next.messages.length > 0), next.output()).to.equal(true);
      expect(next.messages).to.deep.equal([{ storage: "ready" }]);
    } finally {
      await other.stop();
      other.cleanup();
    }
  });

  it("carries on without a damaged events or errors database, and says which folder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    const damaged = ["activeledgerevents", "activeledgererrors"].map((n) => path.join(dir, "data", n));
    for (const folder of damaged) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "CURRENT"), "not a manifest\n");
    }
    try {
      const port = await freePort();
      const store = launchStorage(dir, port);
      expect(await until(() => store.messages.length > 0), store.output()).to.equal(true);
      expect(store.messages).to.deep.equal([{ storage: "ready" }]);
      expect((await request(port, "POST", "/activeledger", { _id: "x", v: 1 })).status).to.equal(200);
      for (const folder of damaged) {
        expect(store.output()).to.contain(folder);
        expect(fs.readFileSync(path.join(folder, "CURRENT"), "utf8")).to.equal("not a manifest\n");
      }
    } finally {
      for (const proc of launched.splice(0)) proc.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an events database open in another process stops the start", async () => {
    await holder.req("POST", "/activeledgerevents", { _id: "event:x", v: 1 });
    await holder.req("DELETE", "/activeledger");
    const next = launchStorage(holder.dir, await freePort());
    expect(await next.exit).to.deep.equal({ code: 1, signal: null });
    expect(next.messages[0].reason).to.match(/^Database activeledgerevents .* is open in another process$/);
  });

  it("says that a database is still opening", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(dir, "data"));
    // Every open takes 11 seconds longer than it does
    const slow = path.join(dir, "slow.js");
    fs.writeFileSync(
      slow,
      `const { ClassicLevel } = require(${JSON.stringify(require.resolve("classic-level"))});
       const open = ClassicLevel.prototype.open;
       ClassicLevel.prototype.open = function (...a) {
         return new Promise((r) => setTimeout(r, 11000)).then(() => open.apply(this, a));
       };`
    );
    try {
      const store = launchStorage(dir, await freePort(), { NODE_OPTIONS: `--require ${slow}`, ACTIVE_STORAGE_DATABASES: "activeledger" });
      expect(await until(() => store.messages.length > 0, 20000), store.output()).to.equal(true);
      expect(store.output()).to.match(/Database activeledger is still opening \(10 seconds\)/);
    } finally {
      for (const proc of launched.splice(0)) proc.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("an address that is not this machine's", () => {
    // From the range kept for documentation
    const ELSEWHERE = "203.0.113.1";
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
      fs.mkdirSync(path.join(dir, "data"));
    });
    afterEach(() => {
      for (const proc of launched.splice(0)) proc.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("warns and serves over the local socket, without waiting", async function () {
      if (process.platform === "win32") this.skip();
      const began = Date.now();
      const socket = path.join(dir, "run", "ds.sock");
      const store = launchStorage(dir, await freePort(), { ACTIVE_STORAGE_SOCKET: socket }, ELSEWHERE);
      expect(await until(() => store.messages.length > 0), store.output()).to.equal(true);
      expect(Date.now() - began).to.be.lessThan(8000);
      expect(store.messages).to.deep.equal([{ storage: "ready" }]);
      expect(store.output()).to.contain(`Cannot listen on ${ELSEWHERE}:`).and.contain("over the local socket");
      expect(await overSocket(socket)).to.equal(200);
    });

    it("gives up at once, naming the address, when there is no local socket", async () => {
      const began = Date.now();
      const port = await freePort();
      const store = launchStorage(dir, port, {}, ELSEWHERE);
      expect(await store.exit).to.deep.equal({ code: 1, signal: null });
      expect(Date.now() - began).to.be.lessThan(8000);
      expect(store.messages[0].reason).to.equal(
        `Cannot listen on ${ELSEWHERE}:${port} (db.selfhost.host and port): EADDRNOTAVAIL, ` +
          "and there is no local socket (db.selfhost.socket) to use instead"
      );
    });
  });

  it("gives up at once on a ledger database that cannot be opened", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activeledger-start-"));
    fs.mkdirSync(path.join(dir, "data", "activeledger"), { recursive: true });
    fs.writeFileSync(path.join(dir, "data", "activeledger", "CURRENT"), "not a manifest\n");
    try {
      const began = Date.now();
      const broken = launchStorage(dir, await freePort());
      expect(await broken.exit).to.deep.equal({ code: 1, signal: null });
      expect(Date.now() - began).to.be.lessThan(10000);
      expect(broken.messages[0].reason).to.contain("cannot be opened");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ActiveHttpd.listen exclusive (Activehttpd)", () => {
  it("refuses a port that is in use, and can be called again once it is free", async () => {
    const port = await freePort();
    const first = new ActiveHttpd();
    const second = new ActiveHttpd();
    expect(first.listen(port, false, "127.0.0.1")).to.equal(true);
    try {
      expect(second.listen(port, false, "127.0.0.1", true)).to.equal(false);
    } finally {
      first.shutdown(false);
    }
    expect(second.listen(port, false, "127.0.0.1", true)).to.equal(true);
    second.shutdown(false);
  });
});
