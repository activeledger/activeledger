import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { NetworkBuild, NetworkBuildOptions, readBuild } from "../packages/hybrid/src/build";
import { ConfigError, validateConfig } from "../packages/hybrid/src/config";
import { Processor } from "../packages/hybrid/src/processor";

/** A supernode that names `build` (undefined: an older release; "down": no answer) */
const node = (id: string, build?: unknown) => {
  const up: any = { id, build, asked: 0 };
  up.head = async () => {
    up.asked++;
    if (up.build === "down") throw new Error("down");
    return { cursor: "", time: 1, build: up.build };
  };
  return up;
};

describe("NetworkBuild: the build a hybrid runs at", () => {
  const before = ActiveOptions.get<number>("build", 0);
  const warn = ActiveLogger.warn;
  let warnings: string[];
  let time: number;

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
    await b.start([nodes[0]], nodes, nodes[0].build === "down" ? undefined : nodes[0].build);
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
        expect(warnings.filter((w) => /different builds/.test(w))).to.have.length(1);
        expect(warnings[0]).to.contain(`${nodes[at].id}: ${odd}`);
      }
    }
  });

  it("without a majority starts at the followed supernode's, and later stays where it is", async () => {
    const nodes = [node("a", 51350), node("b", 51360)];
    const b = await started(nodes);
    expect(level()).to.equal(51350);
    nodes[0].build = 60000;
    await b.heard(nodes[0], 60000);
    expect(level()).to.equal(51350);
    nodes[0].build = 51360;
    await b.heard(nodes[0], 51360);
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

  it("the supernodes win over hybrid.json, higher or lower, with one warning", async () => {
    for (const configured of [51300, 51370]) {
      warnings = [];
      const nodes = [node("a", 51360), node("b", 51360)];
      const b = await started(nodes, { configured });
      expect(level()).to.equal(51360);
      time += 3_600_000;
      await b.heard(nodes[0], 51360);
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.contain(`hybrid.json has build ${configured}`).and.contain("using 51360");
    }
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

  it("ignores a level out of range, and says so once", async () => {
    const nodes = [node("a", 7), node("b", 51360)];
    const b = await started(nodes);
    expect(level()).to.equal(51360);
    time += 3_600_000;
    await b.heard(nodes[0], 7);
    expect(warnings.filter((w) => /ignored/.test(w))).to.have.length(1);
  });

  it("counts a node of the setup stream once, though its configured address is another", async () => {
    // "a" is followed over P2P, and is in the setup stream by its HTTP address
    const b = make();
    const followed = node("a:p2p", 40300);
    await b.start([followed], [node("a:http", 40300), node("b", 51360), node("c", 51360)], 40300);
    expect(level()).to.equal(51360);
  });

  it("uses the configured upstreams when no node of the setup stream can be asked", async () => {
    const b = make();
    await b.start([node("a:p2p", 51360)], [node("a:http", "down"), node("b", "down")], 51360);
    expect(level()).to.equal(51360);
  });

  it("follows a raise once most supernodes have it, without being told again by the one it follows", async () => {
    const nodes = [node("a", 51360), node("b", 51360), node("c", 51360)];
    const b = await started(nodes);
    nodes[0].build = 51370;
    await b.heard(nodes[0], 51370);
    expect(level()).to.equal(51360);
    nodes[1].build = 51370;
    // Asked again only after a while
    await b.heard(nodes[0], 51370);
    expect(level()).to.equal(51360);
    time += 60_000;
    await b.heard(nodes[0], 51370);
    expect(level()).to.equal(51370);
  });

  it("remembers what a supernode named while it does not answer", async () => {
    const nodes = [node("a", 51360), node("b", 51360), node("c", 51360)];
    const b = await started(nodes);
    nodes[1].build = nodes[2].build = "down";
    nodes[0].build = 40300;
    await b.heard(nodes[0], 40300);
    expect(level()).to.equal(51360);
  });

  it("asks rarely while they agree", async () => {
    const nodes = [node("a", 51360), node("b", 51360)];
    const b = await started(nodes);
    for (let i = 0; i < 59; i++) {
      time += 10_000;
      await b.heard(nodes[0], 51360);
    }
    expect(nodes[1].asked).to.equal(1);
    time += 10_000;
    await b.heard(nodes[0], 51360);
    expect(nodes[1].asked).to.equal(2);
  });

  it("does not wait long for a supernode that never answers", async () => {
    const silent: any = { id: "s", head: () => new Promise(() => undefined) };
    await make({ askTimeoutMs: 20 }).start([node("a", 51360)], [node("a", 51360), silent], 51360);
    expect(level()).to.equal(51360);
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
    const change = b.heard(a, 51370);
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
    await b.heard(a, 51380);
    expect(level()).to.equal(51380);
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
