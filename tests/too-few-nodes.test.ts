import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { validateConfig } from "../packages/activeledger/src/cli/configcheck";
import { configView } from "../packages/agent/src/configview";
import { reduceConfig } from "../packages/agent/src/publicconfig";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";
import { Host } from "../packages/network/src/network/host";
import { Maintain } from "../packages/network/src/network/maintain";
import { NodesHome, tooFewNodesMs, tooFewNodesProblem } from "../packages/network/src/network/nodeshome";
import { Process } from "../packages/protocol/src/protocol/process";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// When fewer nodes than consensus needs have been available for
// tooFewNodesSeconds, a node refuses a transaction before it sends it, and
// ends the wait for votes of those it has sent.
describe("Too few nodes for consensus", () => {
  const saved: any = {};
  const setting = (value: unknown) => ActiveOptions.set("tooFewNodesSeconds", value);
  beforeEach(() => {
    saved.consensus = ActiveOptions.get("consensus", undefined);
    ActiveOptions.set("consensus", { reached: 60 });
    setting(undefined);
  });
  afterEach(() => {
    ActiveOptions.set("consensus", saved.consensus);
    setting(undefined);
  });

  /** Values that are not a number of seconds of 0 or more */
  const BAD = [-1, "soon", "", " ", true, {}, []];

  describe("tooFewNodesSeconds", () => {
    it("is 15 unless set, in the default config too", () => {
      expect(tooFewNodesMs()).to.equal(15_000);
      expect(tooFewNodesProblem()).to.equal(undefined);
      expect(require("../packages/activeledger/src/default.config.json").tooFewNodesSeconds).to.equal(15);
    });

    it("takes a number of 0 or more, as text too", () => {
      for (const [value, ms] of [[4, 4000], [0, 0], [0.5, 500], ["20", 20_000]]) {
        setting(value);
        expect(tooFewNodesMs()).to.equal(ms);
        expect(tooFewNodesProblem()).to.equal(undefined);
      }
    });

    it("uses the default for anything else, and says so", () => {
      for (const bad of [...BAD, NaN, Infinity]) {
        setting(bad);
        expect(tooFewNodesMs(), String(bad)).to.equal(15_000);
        expect(tooFewNodesProblem(), String(bad)).to.match(/^tooFewNodesSeconds is .*, so 15 is used$/);
      }
    });

    it("check-config warns of the same values, and the dashboard shows what is used", () => {
      const warned = (tooFewNodesSeconds: any) => validateConfig({ host: "10.0.0.1:5260", db: {}, network: "x@1", tooFewNodesSeconds }).warnings;
      const shown = (tooFewNodesSeconds: any) =>
        configView({ neighbourhood: [], tooFewNodesSeconds }, () => undefined as any, { engine: "1", findPackage: () => ({ version: "", found: "" }) })!
          .local.find((row) => row.id === "tooFewNodesSeconds")!.value;
      for (const [value, used] of [[undefined, 15], [null, 15], [0, 0], [4, 4], ["20", 20]]) {
        expect(warned(value), String(value)).to.deep.equal([]);
        expect(shown(value), String(value)).to.equal(used);
        // Compared between nodes: one without the key is the same as one with the default
        expect(reduceConfig({ tooFewNodesSeconds: value }).tooFewNodesSeconds, String(value)).to.equal(used);
      }
      for (const bad of BAD) {
        expect(warned(bad), String(bad)).to.deep.equal(["tooFewNodesSeconds is not a number of seconds of 0 or more, so the default is used"]);
        expect(shown(bad), String(bad)).to.equal(15);
      }
    });
  });

  /** A neighbourhood of `size` nodes, all home but the ones named in `away`, and a clock */
  const watch = (size: number, reached = 60) => {
    ActiveOptions.set("consensus", { reached });
    const nodes: any = {};
    for (let i = 0; i < size; i++) nodes[i] = { isHome: true };
    let at = 0;
    const home = new NodesHome((heard) => Endpoints.quorum(nodes, Object.keys(nodes), heard), () => at);
    return {
      home,
      away: (...refs: number[]) => {
        for (const ref of Object.keys(nodes)) nodes[ref].isHome = !refs.includes(Number(ref));
        home.look();
      },
      pass: (seconds: number) => (at += seconds * 1000),
    };
  };

  describe("NodesHome", () => {
    it("is so once they have been away for the time set, and no more when one is back", () => {
      const w = watch(4);
      w.away();
      w.away(2, 3);
      w.pass(14.9);
      expect(w.home.tooFew()).to.equal(false);
      w.pass(0.1);
      expect(w.home.tooFew()).to.equal(true);
      w.away(3);
      expect(w.home.tooFew()).to.equal(false);
      // The time starts again
      w.away(2, 3);
      w.pass(14);
      expect(w.home.tooFew()).to.equal(false);
    });

    it("goes by the time set on this node, and is never so at 0", () => {
      const w = watch(4);
      w.away();
      w.away(2, 3);
      setting(4);
      w.pass(4);
      expect(w.home.tooFew()).to.equal(true);
      setting(0);
      w.pass(1000);
      expect(w.home.tooFew()).to.equal(false);
    });

    it("has 60 seconds to find enough nodes after a start, and then counts", () => {
      for (const unanimous of [false, true]) {
        const w = watch(4);
        w.away(1, 2, 3);
        for (let second = 0; second < 75; second++) {
          expect(w.home.tooFew(unanimous), String(second)).to.equal(false);
          w.pass(1);
        }
        expect(w.home.tooFew(unanimous)).to.equal(true);
        w.away();
        expect(w.home.tooFew(unanimous)).to.equal(false);
      }
    });

    it("counts at once when it has found enough nodes sooner", () => {
      const w = watch(4);
      w.away(1, 2, 3);
      w.away(3);
      w.away(2, 3);
      w.pass(15);
      expect(w.home.tooFew()).to.equal(true);
      // A new neighbourhood is looked for again
      w.home.restart();
      for (let second = 0; second < 75; second++) {
        expect(w.home.tooFew(), String(second)).to.equal(false);
        w.pass(1);
      }
      expect(w.home.tooFew()).to.equal(true);
    });

    it("counts in small neighbourhoods as consensus does", () => {
      // Nodes, how many are away, and whether that is too few
      for (const [size, gone, few] of [[1, [], false], [2, [1], true], [3, [2], false], [3, [1, 2], true], [4, [3], false], [5, [3, 4], false], [5, [2, 3, 4], true]] as [number, number[], boolean][]) {
        const w = watch(size);
        w.away();
        w.away(...gone);
        w.pass(15);
        expect(w.home.tooFew(), `${gone.length} of ${size}`).to.equal(few);
      }
    });

    describe("when nodes this one cannot reach may still answer", () => {
      const cut = (...refs: number[]) => {
        const w = watch(4);
        w.away();
        w.away(...refs);
        return w;
      };

      it("lets one transaction through in every tooFewNodesSeconds", () => {
        const w = cut(2, 3);
        w.pass(10);
        expect(w.home.refuses()).to.equal(false);
        w.pass(5);
        // One was sent 5 seconds ago
        expect(w.home.refuses()).to.equal(true);
        w.pass(10);
        expect([w.home.refuses(), w.home.refuses(), w.home.refuses()]).to.deep.equal([false, true, true]);
        w.pass(15);
        expect([w.home.refuses(), w.home.refuses()]).to.deep.equal([false, true]);
      });

      it("refuses none once enough of them were heard from, however long ago", () => {
        const w = cut(2, 3);
        w.pass(20);
        expect([w.home.refuses(), w.home.refuses()]).to.deep.equal([false, true]);
        w.home.hear("2");
        for (let i = 0; i < 5; i++) {
          expect([w.home.refuses(), w.home.tooFew()]).to.deep.equal([false, false]);
          w.pass(i * 10);
        }
        // Not every node, for $unanimous
        expect(w.home.tooFew(true)).to.equal(true);
        w.home.hear("3");
        expect(w.home.tooFew(true)).to.equal(false);
      });

      it("refuses again at once when a transaction waited for one of them in vain", () => {
        const w = cut(2, 3);
        w.pass(20);
        w.home.hear("2");
        expect(w.home.refuses()).to.equal(false);
        // It was sent at 10 seconds, and the node has sent something since
        w.home.forget("2", 10_000);
        expect(w.home.refuses()).to.equal(false);
        w.pass(1);
        w.home.forget("2", 20_500);
        expect(w.home.refuses()).to.equal(true);
      });

      it("does not let an $instant transaction through for that", () => {
        const w = cut(2, 3);
        expect(w.home.refuses(false, true)).to.equal(false);
        w.pass(20);
        expect([w.home.refuses(false, true), w.home.refuses(), w.home.refuses()]).to.deep.equal([true, false, true]);
      });

      it("looks for all of them again after a restart, those it heard from too", () => {
        const w = cut(2, 3);
        w.home.hear("2");
        expect(w.home.available().home).to.equal(3);
        w.home.restart();
        expect(w.home.available().home).to.equal(2);
      });

      it("counts none twice, nor one that is not among the nodes", () => {
        const w = cut(2, 3);
        w.pass(20);
        w.home.hear("1");
        w.home.hear("other");
        expect(w.home.tooFew()).to.equal(true);
        expect(w.home.available().home).to.equal(2);
      });

      it("a node is heard from when its vote arrives, and it is not available", async () => {
        const heard: string[] = [];
        const host: any = Object.assign(Object.create(Host.prototype), {
          reference: "me", processPending: {}, nodesHome: { hear: (ref: string) => heard.push(ref) },
          neighbourhood: { checkFirewall: (_: string, ref: string) => ref !== "false", isMember: () => true, get: (ref: string) => ({ isHome: ref === "home" }) },
        });
        for (const ref of ["home", "cut", "false"]) {
          // A vote alone, for a transaction that is not held here
          await Promise.race([host.pending({ $umid: "u", $broadcast: true, $nodes: { [ref]: { vote: true } } }, true, ref).catch(() => undefined), tick()]);
        }
        expect(heard).to.deep.equal(["cut"]);
      });
    });

    it("needs every node for $unanimous", () => {
      const w = watch(4);
      w.away();
      w.away(3);
      w.pass(15);
      expect(w.home.tooFew()).to.equal(false);
      expect(w.home.tooFew(true)).to.equal(true);
    });
  });

  describe("a transaction sent to this node", () => {
    const S = "a".repeat(64);
    const submit = async (body: any = {}, over: any = {}, tx: any = {}) => {
      const sent: any[] = [], asked: boolean[][] = [];
      const host: any = {
        reference: "me",
        resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined, release: () => undefined,
        nodesHome: { refuses: (...how: boolean[]) => (asked.push(how), true) },
        inFlight: () => undefined,
        terriMap: (ref: string) => ref,
        leaderOwner: () => "me",
        pending: async (entry: any) => (sent.push(entry), { status: 200, data: { $umid: entry.$umid, $nodes: { me: { vote: true, commit: true } } } }),
        neighbourhood: {
          isMember: () => true, keys: () => [], count: () => 4,
          get: () => ({ knock: async (_: string, sentOn: any) => (sent.push(sentOn), { status: 200, data: { $umid: "x", $summary: { commit: 1 } } }) }),
        },
        ...over,
      };
      const { content } = await Endpoints.ExternalInitalise(
        host, { $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { [S]: {} }, ...tx }, $sigs: { [S]: "s" }, ...body }, "1.2.3.4", { exists: async () => false } as any
      );
      return { content, sent, asked };
    };

    it("is refused, and no node is sent it", async () => {
      for (const body of [{}, { $instant: true }]) {
        const r = await submit(body);
        expect(r.sent).to.deep.equal([]);
        expect(r.content).to.deep.include({ $umid: "", $summary: { total: 1, vote: 0, commit: 0, errors: ["Not enough nodes are available, the transaction was not sent"], counter: 0 } });
      }
    });

    it("says whether it is $unanimous and $instant", async () => {
      expect((await submit()).asked).to.deep.equal([[false, false]]);
      expect((await submit({ $instant: true })).asked).to.deep.equal([[false, true]]);
      expect((await submit({ $unanimous: true })).asked).to.deep.equal([[true, false]]);
    });

    it("runs when enough are available, or this node does not listen yet", async () => {
      expect((await submit({}, { nodesHome: { refuses: () => false } })).sent).to.have.length(1);
      expect((await submit({}, { nodesHome: undefined })).sent).to.have.length(1);
    });

    it("runs when this node leads it, it is passed on, on the ring, only read, or here already", async () => {
      const leader = { $leader: true };
      for (const [what, body, over, tx] of [
        ["led by this node", {}, {}, leader],
        ["led by another", {}, { leaderOwner: () => "other" }, leader],
        ["territorial, another node", { $territoriality: "other" }, {}, {}],
        ["territorial, this node", { $territoriality: "me" }, {}, {}],
        ["only read", {}, {}, { $i: undefined, $entry: "read" }],
        ["here already", {}, { inFlight: () => ({}) }, {}],
      ] as [string, any, any, any][]) {
        expect((await submit(body, over, tx)).sent, what).to.have.length(1);
      }
    });
  });

  describe("a transaction that was tried and would be sent again", () => {
    const S = "a".repeat(64);
    const REFUSED = "Not enough nodes are available, the transaction was not sent again";
    const reference = Home.reference;
    beforeEach(() => (Home.reference = "me"));
    afterEach(() => (Home.reference = reference));

    /** The nodes go once it has been sent; `reply` answers the only attempt */
    const resend = async (reply: (entry: any) => any) => {
      const sent: any[] = [];
      const host: any = {
        reference: "me", resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined, release: () => undefined, repairAfterGivingUp: () => undefined,
        nodesHome: { refuses: () => sent.length > 0 }, inFlight: () => undefined, terriMap: (ref: string) => ref, leaderOwner: () => undefined,
        pending: async (entry: any) => (sent.push(entry), reply(entry)),
        neighbourhood: { isMember: () => true, keys: () => [], count: () => 4, get: () => ({}) },
      };
      const { content } = await Endpoints.ExternalInitalise(
        host, { $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { [S]: {} } }, $sigs: { [S]: "s" } }, "1.2.3.4", { exists: async () => false } as any
      );
      expect(sent).to.have.length(1);
      return { content, umid: sent[0].$umid };
    };

    it("is answered with the votes and errors of that attempt, under its id", async () => {
      const no = { vote: false, commit: false, error: "Busy Locks" };
      const { content, umid } = await resend((entry) => ({ status: 200, data: { ...entry, $nodes: { me: no, a: no, b: { vote: true, commit: false } } } }));
      expect(content.$umid).to.equal(umid);
      expect(content.$summary).to.deep.include({ total: 3, vote: 1, commit: 0 });
      expect(content.$summary.errors).to.deep.equal(["Busy Locks", "Busy Locks", REFUSED]);
    });

    it("is answered with the reason this node could not run it", async () => {
      const { content } = await resend(() => Promise.reject({ status: 100, error: "Busy Locks" }));
      expect(content.$summary.errors).to.deep.equal(["Busy Locks", REFUSED]);
    });

    it("is not confirmed when it has no result and keeps its id", async () => {
      const { content, umid } = await resend(() => ({ status: 200, data: undefined }));
      expect(content.$umid).to.equal(umid);
      expect(content.$summary.errors).to.deep.equal([`Result not confirmed, check ${umid} before sending this transaction again`, REFUSED]);
    });
  });

  describe("the watch a node keeps", () => {
    const real = { setInterval: global.setInterval, now: performance.now, info: ActiveLogger.info, warn: ActiveLogger.warn };
    afterEach(() => {
      global.setInterval = real.setInterval;
      performance.now = real.now;
      ActiveLogger.info = real.info;
      ActiveLogger.warn = real.warn;
    });

    /** Host.watchNodes with a clock the test moves; the only interval is its own */
    const keep = () => {
      let at = 0, each: () => void = () => undefined, home = 4, every = 0;
      const said: string[] = [], told: string[] = [];
      performance.now = () => at;
      (global as any).setInterval = (fn: () => void, ms: number) => ((each = fn), (every = ms), { unref: () => undefined });
      (ActiveLogger as any).info = (line: string) => said.push(`info ${line}`);
      (ActiveLogger as any).warn = (line: string) => said.push(`warn ${line}`);
      const refs = ["me", "a", "b", "c"];
      const host: any = Object.assign(Object.create(Host.prototype), {
        neighbourhood: { keys: () => refs, get: () => Object.fromEntries(refs.map((ref, i) => [ref, { isHome: i < home }])) },
        processPending: { u: { pid: 7, finished: false, dispatched: 0, entry: { $broadcast: true } } },
        findProcessor: () => ({ send: (m: any) => told.push(`${m.type} ${m.data.umid} ${m.data.home}`) }),
      });
      host.watchNodes();
      return {
        host, said, told,
        nodes: (count: number) => (home = count),
        pass: (seconds: number) => {
          for (let i = 0; i < seconds * 1000; i += every) (at += every), each();
        },
      };
    };

    it("looks every second, tells the workers, and says when it refuses and when it stops", () => {
      const w = keep();
      w.pass(1);
      w.nodes(2);
      // Seen as too few after 1 second, refused 15 after that
      w.pass(15);
      expect([w.host.nodesHome.tooFew(), w.told, w.said]).to.deep.equal([false, [], []]);
      w.pass(2);
      expect(w.host.nodesHome.tooFew()).to.equal(true);
      expect(w.told).to.deep.equal(["tooFewNodes u me,a", "tooFewNodes u me,a"]);
      expect(w.said).to.deep.equal(["warn 2 of 4 nodes are available, consensus needs 3: transactions are refused"]);
      w.nodes(3);
      w.pass(2);
      expect(w.told).to.have.length(2);
      expect(w.said.slice(1)).to.deep.equal(["info 3 of 4 nodes are available, consensus needs 3: transactions are accepted"]);
    });

    it("says why it stops when there are still too few", () => {
      for (const [stop, line] of [
        [() => setting(0), "info 2 of 4 nodes are available, consensus needs 3, tooFewNodesSeconds is 0: transactions are accepted"],
        [(host: any) => host.nodesHome.restart(), "info 2 of 4 nodes are available, consensus needs 3, but not for long enough yet: transactions are sent and wait for votes"],
        [() => setting(100), "info 2 of 4 nodes are available, consensus needs 3, but not for long enough yet: transactions are sent and wait for votes"],
      ] as [(host: any) => void, string][]) {
        setting(undefined);
        const w = keep();
        w.pass(1);
        w.nodes(2);
        w.pass(17);
        stop(w.host);
        w.pass(1);
        expect(w.said.slice(1)).to.deep.equal([line]);
      }
    });
  });

  it("a new neighbourhood is looked for again from the reload", async () => {
    const real = { extendConfig: ActiveOptions.extendConfig, restart: Maintain.restart, left: Home.left, right: Home.right, reference: Home.reference };
    const did: string[] = [];
    (ActiveOptions as any).extendConfig = async () => ({ neighbourhood: [] });
    Maintain.restart = () => void did.push("pairing");
    try {
      (Host.prototype as any).reload.call({
        host: "127.0.0.1", port: "5260", processors: [], standbyProcess: { send: () => did.push("workers") }, terriBuildMap: () => undefined,
        neighbourhood: { reset: () => did.push("nodes"), get: () => ({}) }, nodesHome: { restart: () => did.push("watch") },
        networkForWorker: (Host.prototype as any).networkForWorker,
      });
      await tick();
      expect(did).to.deep.equal(["nodes", "watch", "pairing", "workers"]);
    } finally {
      ActiveOptions.extendConfig = real.extendConfig;
      Maintain.restart = real.restart;
      Object.assign(Home, { left: real.left, right: real.right, reference: real.reference });
    }
  });

  describe("transactions under way", () => {
    const told = (entries: any, few: boolean, notAll = true, forgot: string[] = []) => {
      const sent: any[] = [];
      const host: any = { heardFrom: (Host.prototype as any).heardFrom, processPending: entries, findProcessor: (pid: number) => ({ send: (m: any) => sent.push([pid, m.type, m.data.umid, m.data.home.join()]) }),
        neighbourhood: { keys: () => ["me", "a", "b", "c"], get: () => ({ me: { isHome: true }, a: { isHome: true }, b: { isHome: false }, c: { isHome: true, graceStop: true } }) } };
      (Host.prototype as any).endVoteWaits.call(host, { away: (unanimous = false) => (unanimous ? notAll : few), forget: (ref: string) => forgot.push(ref) });
      return sent;
    };
    const held = (over: any = {}, entry: any = {}) => ({ pid: 7, finished: false, dispatched: performance.now() - 15_000, entry: { $broadcast: true, ...entry }, ...over });

    it("the workers are told of the ones that wait for votes", () => {
      const entries = {
        a: held(), b: held({ pid: 8 }), all: held({}, { $unanimous: true }),
        done: held({ finished: true }), kept: held({ voteOnly: true }), queued: held({ pid: 0 }), ring: held({}, { $broadcast: false }),
      };
      expect(told(entries, true)).to.deep.equal([[7, "tooFewNodes", "a", "me,a"], [8, "tooFewNodes", "b", "me,a"], [7, "tooFewNodes", "all", "me,a"]]);
      expect(told(entries, false)).to.deep.equal([[7, "tooFewNodes", "all", "me,a"]]);
      expect(told(entries, false, false)).to.deep.equal([]);
    });

    it("not of one that has waited for less than tooFewNodesSeconds", () => {
      expect(told({ a: held({ dispatched: performance.now() - 14_000 }) }, true)).to.deep.equal([]);
    });

    it("the nodes that did not vote on it are not counted as heard from", () => {
      const forgot: string[] = [];
      told({ a: held({ sentNodes: { a: "signature" } }, { $nodes: { me: { vote: true }, b: { vote: false } } }) }, true, true, forgot);
      expect(forgot).to.deep.equal(["c"]);
    });

    describe("Process.endVoteWait", () => {
      const made: any[] = [];
      let length: number;
      beforeEach(() => (length = (Process as any).networkNodeLength));
      afterEach(() => {
        (Process as any).networkNodeLength = length;
        for (const proc of made.splice(0)) (clearTimeout(proc.willEmit), clearTimeout(proc.broadcastTimeout));
      });
      const waiting = async (nodes: any = { me: { vote: true, commit: false } }) => {
        const tx: any = { $umid: "u", $origin: "me", $broadcast: true, $nodes: nodes, $sigs: {}, $revs: { $i: {}, $o: {} }, $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { s: {} }, $o: {} } };
        const proc: any = new Process(tx, "h", "me", { reference: "a" } as any, {} as any, { post: async () => ({ ok: true, id: "e" }) } as any, {} as any);
        made.push(proc);
        (Process as any).networkNodeLength = 4;
        const failed: string[] = [];
        proc.on("failed", (e: any) => failed.push(e.error));
        proc.voting = false;
        await proc.commit({});
        return { proc, failed };
      };
      const FEW = "Failed Network Voting Timeout - Too Few Nodes Available - Error e";

      it("answers at once, one time, a transaction that waits for votes", async () => {
        const { proc, failed } = await waiting();
        expect(failed).to.deep.equal([]);
        proc.endVoteWait(["me", "a"]);
        proc.endVoteWait(["me", "a"]);
        await tick();
        proc.endVoteWait(["me", "a"]);
        // The second gives its answer while the first is still being stored
        expect(failed).to.deep.equal([FEW.replace("Error e", "Error Default Error Id")]);
      });

      it("counts the votes that are in from nodes that have gone, and waits for the ones that can still come", async () => {
        const yes = { vote: true, commit: false }, no = { vote: false, commit: false, error: "Failed to save streams" };
        // Three of four are needed; a is available, b and c are not
        for (const [others, home, ended] of [
          [{ b: yes }, ["me", "a"], 0],
          [{ b: yes }, ["me"], 1],
          [{ b: no }, ["me", "a"], 1],
          [{ a: yes }, ["me", "a"], 1],
          [{ b: { ...yes, early: true } }, ["me", "a"], 1],
        ] as [any, string[], number][]) {
          const { proc, failed } = await waiting({ me: { ...yes }, ...others });
          proc.endVoteWait(home);
          await tick();
          expect(failed, JSON.stringify([others, home])).to.have.length(ended);
        }
      });

      it("gives no failure when the commit begins while the error is stored", async () => {
        for (const fails of [false, true]) {
          let stored: () => void = () => undefined;
          const { proc, failed } = await waiting();
          proc.dbe.post = () => new Promise((resolve, reject) => (stored = () => (fails ? reject(new Error("no database")) : resolve({ id: "e" }))));
          proc.endVoteWait(["me", "a"]);
          proc.commiting = true;
          stored();
          await tick();
          expect(failed).to.deep.equal([]);
          expect(proc.isCommiting()).to.equal(true);
        }
      });

      it("gives a failure that is being held", async () => {
        const { proc, failed } = await waiting();
        proc.emitFailed({ status: 1, error: "held" });
        expect(failed).to.deep.equal([]);
        proc.endVoteWait(["me", "a"]);
        expect(failed).to.deep.equal(["held"]);
      });

      it("does nothing while this node votes or commits, or once it has committed", async () => {
        const { proc, failed } = await waiting();
        for (const [key, value] of [["voting", true], ["commiting", true]]) {
          proc[key as string] = value;
          proc.endVoteWait(["me", "a"]);
          proc[key as string] = false;
        }
        proc.nodeResponse.commit = true;
        proc.endVoteWait(["me", "a"]);
        await tick();
        expect(failed).to.deep.equal([]);
      });
    });
  });
});
