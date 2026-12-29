import { expect } from "chai";
import "mocha";
import * as child from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveHttpd } from "@activeledger/httpd";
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
const launchStorage = (cwd: string, port: number): Launched =>
  launch(SELFHOST, ["data", `${port}`, "level"], cwd, { ACTIVE_STORAGE_DATABASES: "activeledger" });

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

  it("waits for a process that is still closing, then serves its data on its port", async () => {
    const next = launchStorage(holder.dir, holder.port);
    await sleep(2000);
    expect(next.messages).to.deep.equal([]);
    await holder.stop();
    expect(await until(() => next.messages.length > 0), next.output()).to.equal(true);
    expect(next.messages).to.deep.equal([{ storage: "ready" }]);
    expect((await request(holder.port, "GET", "/activeledger/held")).json.v).to.equal(1);
  });

  it("gives up at once on a database that cannot be opened", async () => {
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
