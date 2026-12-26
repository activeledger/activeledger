import { expect } from "chai";
import "mocha";
import { ActiveCrypto } from "../packages/crypto/src";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { NetworkBuild, NetworkBuildOptions, readBuild } from "../packages/hybrid/src/build";
import { ConfigError, validateConfig } from "../packages/hybrid/src/config";
import { Processor } from "../packages/hybrid/src/processor";

const SETUP = "setup-stream";
const keys: { [id: string]: { pair: ActiveCrypto.KeyPair; pem: string } } = {};
for (const id of ["a", "b", "c", "d", "e", "stranger"]) {
  const pair = new ActiveCrypto.KeyPair("rsa");
  keys[id] = { pair, pem: pair.generate().pub.pkcs8pem };
}
let time = 1_000_000;

/** `id`'s signed word for the build it runs at */
const says = (id: string, level: any, at = time, setup = SETUP) => ({
  level,
  time: at,
  sig: ActiveCrypto.signDigest(keys[id].pair, ActiveCrypto.buildDigest(setup, level, at)),
});

/** A supernode at `build` (undefined: an older release, which names none; "down": no answer) */
const node = (id: string, build?: unknown) => {
  const up: any = { id, build, asked: 0 };
  up.says = () => (up.build === undefined || up.build === "down" ? undefined : says(id, up.build));
  up.head = async () => {
    up.asked++;
    if (up.build === "down") throw new Error("down");
    return { cursor: "", time: 1, build: up.says() };
  };
  return up;
};

const verify = (ids: string[]) => ({
  keys: new Map(ids.map((id) => [id, { type: "rsa", public: keys[id].pem }])),
  networkSize: ids.length,
});

describe("NetworkBuild: the build a hybrid runs at", () => {
  const before = ActiveOptions.get<number>("build", 0);
  const warn = ActiveLogger.warn;
  let warnings: string[];

  beforeEach(() => {
    ActiveOptions.set("build", 40300);
    warnings = [];
    time = 1_000_000;
    (ActiveLogger as any).warn = (m: any) => void warnings.push(String(m));
  });
  afterEach(() => {
    (ActiveLogger as any).warn = warn;
    ActiveOptions.set("build", before);
  });

  const make = (over: NetworkBuildOptions = {}) => new NetworkBuild({ now: () => time, ...over });
  const level = () => ActiveOptions.get<number>("build", 0);
  /** Started with these nodes, following the first */
  const started = async (nodes: any[], over: NetworkBuildOptions = {}) => {
    const b = make(over);
    await b.start({ ask: nodes, setupId: SETUP, verify: verify(nodes.map((n) => n.id)), followed: nodes[0].says() });
    return b;
  };

  it("reads whole numbers from 40300 to 999999 and nothing else", () => {
    for (const ok of [40300, 51360, 51370, 999999]) expect(readBuild(ok)).to.equal(ok);
    for (const bad of [40299, 0, -1, 1000000, 51360.5, NaN, Infinity, "51360", null, undefined, {}, [51360], true]) {
      expect(readBuild(bad), String(bad)).to.equal(undefined);
    }
  });

  it("hybrid.json takes the same range, and may leave it out", () => {
    expect(validateConfig({ build: 51360 }).build).to.equal(51360);
    expect("build" in validateConfig({})).to.equal(false);
    for (const build of ["51360", 40299, 1000000, 51360.5, null]) {
      expect(() => validateConfig({ build }), String(build)).to.throw(ConfigError, /build: expected an integer/);
    }
  });

  it("uses the level the supernodes name, whatever it is, and tells the node", async () => {
    const levels: number[] = [];
    await started([node("a", 51370), node("b", 51370), node("c", 51370)], { onLevel: (l) => levels.push(l) });
    expect(level()).to.equal(51370);
    expect(levels).to.deep.equal([51370]);
    expect(warnings).to.deep.equal([]);
  });

  it("goes with more than half: one of three can neither lower nor raise it", async () => {
    for (const odd of [40300, 60000]) {
      for (const at of [0, 1, 2]) {
        const nodes = ["a", "b", "c"].map((id, i) => node(id, i === at ? odd : 51360));
        warnings = [];
        await started(nodes);
        expect(level(), `${odd} from ${at}`).to.equal(51360);
        expect(warnings.filter((w) => /Not every supernode/.test(w))).to.have.length(1);
        expect(warnings[0]).to.contain(`${odd} by 1`).and.contain("51360 by 2");
      }
    }
  });

  it("without a majority starts at the followed supernode's, and later stays where it is", async () => {
    const nodes = [node("a", 51350), node("b", 51360)];
    const b = await started(nodes);
    expect(level()).to.equal(51350);
    nodes[0].build = 60000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51350);
    nodes[0].build = 51360;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51360);
  });

  it("without a majority and nothing from the followed one, starts at the lowest", async () => {
    await started([node("a"), node("b", 51360), node("c", 51350)]);
    expect(level()).to.equal(51350);
  });

  it("without a majority stays at hybrid.json's", async () => {
    await started([node("a", 51350), node("b", 51360)], { configured: 51360 });
    expect(level()).to.equal(51360);
  });

  it("supernodes that name none: hybrid.json's level, or 40300 with a warning", async () => {
    await started([node("a"), node("b")], { configured: 51360 });
    expect(level()).to.equal(51360);
    expect(warnings).to.deep.equal([]);
    await started([node("a"), node("b", "down")]);
    expect(level()).to.equal(40300);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.contain("hybrid.json");
  });

  it("takes the word of the only one that names a level, when the others are older or down", async () => {
    await started([node("a", 51360), node("b"), node("c", "down")]);
    expect(level()).to.equal(51360);
  });

  it("the supernodes win over hybrid.json, higher or lower, with one warning", async () => {
    for (const configured of [51300, 51370]) {
      warnings = [];
      const nodes = [node("a", 51360), node("b", 51360)];
      const b = await started(nodes, { configured });
      expect(level()).to.equal(51360);
      time += 3_600_000;
      await b.heard(nodes[0].says());
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.contain(`hybrid.json has build ${configured}`).and.contain("using 51360");
    }
  });

  describe("leaving hybrid.json's level needs more than half of all the nodes of the setup stream", () => {
    it("from hybrid.json's level: one of three, or two of five, that are all that answer do not", async () => {
      await started([node("a", 51350), node("b", "down"), node("c")], { configured: 51360 });
      expect(level()).to.equal(51360);
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.contain("51350 by 1, of 3 nodes").and.contain("more than half of all 3 nodes");
      await started([node("a", 51350), node("b", 51350), node("c", "down"), node("d", "down"), node("e", "down")], { configured: 51360 });
      expect(level()).to.equal(51360);
      await started([node("a", 51350), node("b", 51350), node("c", "down")], { configured: 51360 });
      expect(level()).to.equal(51350);
    });

    it("half is not more than half", async () => {
      await started([node("a", 51350), node("b", "down")], { configured: 51360 });
      expect(level()).to.equal(51360);
    });
  });

  it("an agreed level outlives its statements: one node cannot move it when the others are long silent", async () => {
    const nodes = ["a", "b", "c", "d", "e"].map((id) => node(id, 51360));
    const b = await started(nodes);
    for (const n of nodes.slice(1)) n.build = "down";
    time += 2 * 60 * 60_000;
    for (const odd of [60000, 40300]) {
      nodes[0].build = odd;
      time += 60_000;
      await b.heard(nodes[0].says());
      expect(level(), `${odd}`).to.equal(51360);
      expect(warnings[warnings.length - 1]).to.contain(`${odd} by 1, of 5 nodes`).and.contain("more than half of all 5 nodes");
    }
    // More than half of all move it, up as well as down
    nodes[1].build = nodes[2].build = 51370;
    nodes[0].build = 51370;
    time += 60_000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51370);
    nodes[0].build = nodes[1].build = nodes[2].build = 51350;
    time += 60_000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51350);
  });

  it("hybrid.json's level holds against the only node it reaches, above it as well", async () => {
    const nodes = [node("a", 60000), node("b", "down"), node("c", "down")];
    const b = await started(nodes, { configured: 51360 });
    expect(level()).to.equal(51360);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.contain("60000 by 1, of 3 nodes").and.contain("hybrid.json");
    nodes[1].build = 60000;
    time += 60_000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(60000);
  });

  it("without an agreed level follows the one supernode it reaches, up and down", async () => {
    const nodes = [node("a", 51360), node("b", "down"), node("c")];
    const b = await started(nodes);
    for (const next of [51370, 51350]) {
      nodes[0].build = next;
      time += 1;
      await b.heard(nodes[0].says());
      expect(level()).to.equal(next);
    }
  });

  it("remembers what a node named while it does not answer", async () => {
    const nodes = [node("a", 51360), node("b", 51360), node("c", 51360)];
    const b = await started(nodes);
    nodes[1].build = nodes[2].build = "down";
    nodes[0].build = 60000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51360);
  });

  it("does not wait long for a supernode that never answers", async () => {
    const silent: any = { id: "s", head: () => new Promise(() => undefined) };
    const a = node("a", 51360);
    await make({ askTimeoutMs: 20 }).start({ ask: [a, silent], setupId: SETUP, verify: verify(["a"]), followed: a.says() });
    expect(level()).to.equal(51360);
  });

  describe("only a node's own recent signature counts", () => {
    /** At 51360 by its one node; then this statement arrives */
    const after = async (statement: unknown) => {
      const a = node("a", 51360);
      const b = await started([a]);
      a.build = "down";
      await b.heard(statement);
      return level();
    };

    it("not a plain number, nor a statement nobody or a stranger signed", async () => {
      expect(await after(51370)).to.equal(51360);
      expect(await after({ level: 51370, time })).to.equal(51360);
      expect(await after({ ...says("a", 51360), level: 51370 })).to.equal(51360);
      expect(await after({ ...says("a", 51370), time: time - 1 })).to.equal(51360);
      expect(await after(says("stranger", 51370))).to.equal(51360);
      expect(warnings.some((w) => /no node of the setup stream signed/.test(w))).to.equal(true);
      expect(await after(says("a", 51370, time, "another-network"))).to.equal(51360);
      expect(await after(says("a", 51370))).to.equal(51370);
    });

    it("not an old one sent again, nor one from another time", async () => {
      const a = node("a", 51360);
      const b = await started([a]);
      a.build = "down";
      const old = says("a", 51370, time - 1);
      await b.heard(old);
      expect(level()).to.equal(51360);
      expect(await after(says("a", 51370, time + 5 * 60_000 + 1))).to.equal(51360);
      const c = make();
      await c.start({ ask: [], setupId: SETUP, verify: verify(["a"]), followed: says("a", 51370, time - 5 * 60_000 - 1) });
      expect(level()).to.equal(40300);
    });

    it("counts a node once, whoever carries its word", async () => {
      const carried = says("a", 51350);
      const relay = (id: string) => ({ id, head: async () => ({ cursor: "", time: 1, build: carried }) }) as any;
      await make({ configured: 51360 }).start({ ask: [relay("1"), relay("2"), relay("3")], setupId: SETUP, verify: verify(["a", "b", "c"]), followed: carried });
      expect(level()).to.equal(51360);
    });
  });

  it("ignores a level out of range, and says so once", async () => {
    const nodes = [node("a", 7), node("b", 51360)];
    const b = await started(nodes);
    expect(level()).to.equal(51360);
    await b.heard(nodes[0].says());
    expect(warnings.filter((w) => /ignored/.test(w))).to.have.length(1);
  });

  it("follows a raise once most supernodes have it, without being told again by the one it follows", async () => {
    const nodes = [node("a", 51360), node("b", 51360), node("c", 51360)];
    const b = await started(nodes);
    nodes[0].build = 51370;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51360);
    nodes[1].build = 51370;
    // Asked again only after a while
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51360);
    time += 60_000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51370);
  });

  it("asks every minute, also while they agree", async () => {
    const nodes = [node("a", 51360), node("b", 51360)];
    const b = await started(nodes);
    for (let i = 0; i < 5; i++) {
      time += 10_000;
      await b.heard(nodes[0].says());
    }
    expect(nodes[1].asked).to.equal(1);
    time += 10_000;
    await b.heard(nodes[0].says());
    expect(nodes[1].asked).to.equal(2);
  });

  it("changes the level only between executions: running ones finish first, later ones wait", async () => {
    const a = node("a", 51360);
    const b = await started([a]);
    const seen: string[] = [];
    let finish!: () => void;
    const running = b.run(async () => {
      seen.push(`one ${level()}`);
      await new Promise<void>((r) => (finish = r));
      seen.push(`one ${level()}`);
    });
    a.build = 51370;
    const change = b.heard(a.says());
    await new Promise((r) => setTimeout(r, 20));
    const later = b.run(async () => void seen.push(`two ${level()}`));
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).to.deep.equal(["one 51360"]);
    finish();
    await Promise.all([running, change, later]);
    expect(seen).to.deep.equal(["one 51360", "one 51360", "two 51370"]);
    // An execution that throws does not hold the next change back
    await b.run(async () => { throw new Error("x"); }).catch(() => undefined);
    a.build = 51380;
    await b.heard(a.says());
    expect(level()).to.equal(51380);
  });

  it("a level heard while a change waits is settled too, without another heartbeat", async () => {
    const a = node("a", 51360);
    const b = await started([a]);
    let finish!: () => void;
    const running = b.run(() => new Promise<void>((r) => (finish = r)));
    a.build = 51370;
    const first = b.heard(a.says());
    await new Promise((r) => setTimeout(r, 20));
    a.build = 51380;
    time += 1;
    const second = b.heard(a.says());
    await new Promise((r) => setTimeout(r, 20));
    finish();
    await Promise.all([running, first, second]);
    expect(level()).to.equal(51380);
  });

  it("a level heard while the supernodes are being asked is settled too", async () => {
    const a = node("a", 51360);
    const answers: (() => void)[] = [];
    const slow: any = { id: "slow", head: () => new Promise((r) => answers.push(() => r({ cursor: "", time: 1 }))) };
    const b = make();
    const start = b.start({ ask: [slow], setupId: SETUP, verify: verify(["a"]), followed: a.says() });
    a.build = 51370;
    time += 1;
    const heard = b.heard(a.says());
    answers.forEach((f) => f());
    await Promise.all([start, heard]);
    expect(level()).to.equal(51370);
  });

  it("logs a change that waits long for an execution", async () => {
    const a = node("a", 51360);
    const b = await started([a], { slowChangeMs: 10 });
    let finish!: () => void;
    const running = b.run(() => new Promise<void>((r) => (finish = r)));
    a.build = 51370;
    const change = b.heard(a.says());
    await new Promise((r) => setTimeout(r, 40));
    expect(warnings.filter((w) => /change to build 51370 is waiting for 1 /.test(w))).to.have.length(1);
    finish();
    await Promise.all([running, change]);
  });

  it("does not log a change that did not wait long", async () => {
    const a = node("a", 51360);
    const b = await started([a], { slowChangeMs: 60 });
    let finish!: () => void;
    const running = b.run(() => new Promise<void>((r) => (finish = r)));
    a.build = 51370;
    const change = b.heard(a.says());
    await new Promise((r) => setTimeout(r, 5));
    finish();
    await Promise.all([running, change]);
    await new Promise((r) => setTimeout(r, 90));
    expect(level()).to.equal(51370);
    expect(warnings).to.deep.equal([]);
  });

  it("a supernode that names no level any more stops counting after an hour, and moves nothing itself", async () => {
    // Two of five: provisional, so what counts shows in the level
    const nodes = [node("a", 51360), node("b", 51360), node("c", "down"), node("d", "down"), node("e", "down")];
    const b = await started(nodes);
    nodes[1].build = undefined;
    nodes[0].build = 51370;
    time += 60_000;
    await b.heard(nodes[0].says());
    expect(level(), "the other still counts").to.equal(51360);
    time += 60 * 60_000;
    await b.heard(nodes[0].says());
    expect(level()).to.equal(51370);
    nodes[0].build = undefined;
    time += 2 * 60 * 60_000;
    await b.heard(undefined);
    expect(level(), "with nobody naming one it stays").to.equal(51370);
  });

  it("says when a statement is off its clock, once", async () => {
    const a = node("a", 51360);
    const b = await started([a]);
    await b.heard(says("a", 51370, time - 6 * 60_000));
    await b.heard(says("a", 51370, time + 6 * 60_000));
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.contain("5 minutes").and.contain("clock");
  });

  it("logs how many nodes named the level it goes to", async () => {
    const info = ActiveLogger.info;
    const lines: string[] = [];
    (ActiveLogger as any).info = (m: any) => void lines.push(String(m));
    try {
      await started([node("a", 51360), node("b", "down"), node("c")]);
    } finally {
      (ActiveLogger as any).info = info;
    }
    expect(lines).to.deep.equal(["Running at build 51360, named by 1 of 3 nodes (was 40300)"]);
  });

  it("the processor executes inside it", async () => {
    const order: string[] = [];
    const p: any = new Processor({
      store: {} as any,
      sources: { supernodes: [], peers: [] },
      lookup: {} as any,
      events: {} as any,
      context: () => undefined,
      contracts: null,
      execute: async () => (order.push("execute"), {} as any),
      build: { run: async (work: any) => { order.push("hold"); const r = await work(); order.push("release"); return r; } },
    });
    await p.run({});
    expect(order).to.deep.equal(["hold", "execute", "release"]);
  });
});
