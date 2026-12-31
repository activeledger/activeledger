import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";

const E: any = Endpoints;
const POSITION = "Input Stream Position Incorrect (1-a !== 2-b - Local)";
const yes = { vote: true, commit: false };
const no = (error: string) => ({ vote: false, commit: false, error });
const commitFailed = no("Failed Commit Transaction - Error 1234");

// The entry node sends a transaction again under a new id only when the votes
// show the id it has cannot commit. Otherwise it asks the other nodes whether
// they committed it, and answers with what it can show.
describe("Endpoints - before a transaction is sent again (Activenetwork)", () => {
  const real = { reference: Home.reference, wait: E.confirmWaitMs, poll: E.confirmPollMs, max: E.confirmMax, history: E.repairHistoryInBackground };

  beforeEach(() => {
    Home.reference = "me";
    ActiveOptions.set("consensus", { reached: 60 });
    E.confirmWaitMs = 150;
    E.confirmPollMs = 10;
    E.repairHistoryInBackground = () => undefined;
  });
  afterEach(() => {
    Home.reference = real.reference;
    ActiveOptions.set("consensus", undefined);
    E.confirmWaitMs = real.wait;
    E.confirmPollMs = real.poll;
    E.confirmMax = real.max;
    E.repairHistoryInBackground = real.history;
  });

  describe("cannotCommit", () => {
    const host: any = { neighbourhood: { count: () => 4, isMember: (ref: string) => "abc".includes(ref) } };
    const cannot = ($nodes: any, over: any = {}) => Endpoints.cannotCommit(host, { $umid: "u", $nodes, ...over } as any);

    for (const error of [
      POSITION,
      "Output Stream Position Incorrect",
      "Stream Position Incorrect",
      "Stream(s) not found",
      "Stream(s) not found - Error u:1",
      "Stream contract locked",
      "Stream namespace locked",
      "Input Signature Incorrect",
      "Output Signature Expired",
      "Input Incorrect Signature List Length",
      "Inputs Security Hardened Key Transactions Only",
      "Output Security Hardened Key Transactions Only",
      "Signatures Name The Same Stream More Than Once",
      "Signatures Use A Reserved Key",
      "Contract Not Found",
      "Init Contract Error - Contract Global Lock",
      'VM Init Failure - "no worker"',
      'Verify Failure - "not allowed"',
      'Vote Failure - "not allowed"',
      "IBL01",
      "Busy Locks",
      `Transaction Exists : ${"f".repeat(64)}`,
      "Transaction id not accepted, its id is not the id of its content",
      "Transaction id not accepted, its $expire is not a date",
    ]) {
      it(`counts "${error.slice(0, 46)}" as a no, from this node and from another`, () => {
        expect(cannot({ me: no(error), a: no(error), b: yes })).to.equal(true);
        expect(cannot({ me: yes, a: no(error), b: yes })).to.equal(false);
      });
    }

    for (const [what, node] of [
      ["a commit that failed", commitFailed],
      ["a commit that failed with a reason", no('Commit Failure - "Stream Position Incorrect"')],
      ["a write that failed", no("Failed to save streams")],
      ["a stream name that is taken", no("Deterministic Stream Name Exists")],
      ["a voting round that ended", no("Failed Network Voting Round - No More Voters - Error 1")],
      ["a voting round that timed out", no("Failed Network Voting Timeout - Voters Timed Out")],
      ["a ring that broke", no("Bad Knock Transaction")],
      ["an unhandled contract error", no('(Unhandled Contract Error) {"a":"Vote Failure - "}')],
      ["a time of submission too far from the node's clock", no("Transaction id not accepted, its $datetime is more than 300000 ms from this node's clock")],
      ["an id the node could not look up", no("Transaction id not accepted, could not read whether it was committed")],
      ["a vote still being taken", { vote: false, commit: false, early: true }],
      ["a node that holds this transaction", no("Transaction Exists : u")],
      ["a vote of no without a reason", { vote: false, commit: false }],
      ["a yes with an error", { vote: true, commit: false, error: "IBL01" }],
      ["a commit with an error", { vote: false, commit: true, error: "IBL01" }],
    ] as [string, any][]) {
      it(`counts ${what} as a possible yes`, () => {
        expect(cannot({ me: node, a: node, b: node, c: node })).to.equal(false);
        expect(cannot({ me: no("IBL01"), a: node, b: node, c: node })).to.equal(false);
      });
    }

    it("counts a node that did not answer as a possible yes", () => {
      expect(cannot({ me: no("IBL01") })).to.equal(false);
      expect(cannot({ me: no("IBL01"), a: no("IBL01") })).to.equal(true);
      expect(cannot(undefined)).to.equal(false);
    });

    it("does not count a node outside the neighbourhood", () => {
      expect(cannot({ me: no("IBL01"), other: no("IBL01") })).to.equal(false);
    });

    it("needs every vote for $unanimous, where another node may repair its copy and vote again", () => {
      const all = { $unanimous: true };
      expect(cannot({ me: yes, a: no("IBL01") }, all)).to.equal(true);
      for (const again of [POSITION, "Stream(s) not found"]) {
        expect(cannot({ me: yes, a: no(again), b: no(again), c: no(again) }, all)).to.equal(false);
        expect(cannot({ me: no(again), a: yes }, all)).to.equal(true);
      }
    });

    it("is never certain for a leader transaction", () => {
      expect(cannot({ me: no("IBL01"), a: no("IBL01"), b: no("IBL01"), c: no("IBL01") }, { $leaderOk: true })).to.equal(false);
    });
  });

  describe("ExternalInitalise", () => {
    const streams = { new: [], updated: [{ id: "s", name: "n" }] };
    /** What a node has of the transaction `id`: its document and the :stream document of stream s */
    type Node = (id: string) => { doc?: any; meta?: any };
    let $tx: any;
    const doc = (id: string) => ({ _id: `${id}:umid`, umid: { $umid: id, $tx }, streams });
    const meta = (umid: string, _rev = "2-x") => ({ _id: "s:stream", umid, _rev });
    const at: Node = (id) => ({ doc: doc(id), meta: meta(id) });
    const missing: Node = () => ({ meta: meta("before", "1-x") });
    const copied: Node = (id) => ({ doc: doc(id), meta: meta("before", "1-x") });

    /** `first` and then committed; `peers` is what a, b and c have, `mine` what this node has */
    const submit = async (first: any, peers: Node[], { over = {}, body = {}, reply = {}, mine = missing, stream = "", hood = {}, node = {} }: any = {}) => {
      const sent: string[] = [], asked: string[] = [], repairs: string[] = [], released: string[] = [];
      const refs = ["me", "a", "b", "c"];
      const tx = { $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { signer: {} } }, $sigs: { signer: "s" }, ...body };
      $tx = JSON.parse(JSON.stringify(tx.$tx));
      const host: any = {
        reference: "me", terriMap: (node: string) => node,
        refusals: () => ({}),
        resentAs: async () => undefined, mayBeStored: () => true, rememberResent: () => undefined,
        release: (id: string) => released.push(id),
        repairAfterGivingUp: (entry: any) => repairs.push(entry.$umid),
        pending: async (entry: any) => {
          sent.push(entry.$umid);
          if (sent.length > 1) return { status: 200, data: { $umid: entry.$umid, $nodes: { me: { vote: true, commit: true } } } };
          Object.assign(entry, { $nodes: JSON.parse(JSON.stringify(first)) });
          return { status: 200, data: entry, ...reply };
        },
        neighbourhood: {
          count: () => 4, keys: () => refs, isMember: (ref: string) => refs.includes(ref),
          get: (ref: string) => ({
            isHome: true,
            knock: async (path: string, params: any) => {
              asked.push(ref);
              const has = await peers["abc".indexOf(ref)](path === "stream" ? params.$umid : path.replace("umid/", ""));
              return { data: path === "stream" ? [has.meta].flat().filter((one) => one && params.$streams.includes(one._id)) : has.doc ?? { error: "not_found" } };
            },
            ...node[ref],
          }),
          knockAll: async () => Array(3).fill([{ _id: stream, _rev: "2-new" }]),
          ...hood,
        },
        dbConnection: {
          get: async (id: string) => {
            if (id === "s:stream") return mine(sent[0]).meta ?? {};
            if (id.endsWith(":umid")) return mine(id.replace(":umid", "")).doc ?? {};
            return { _id: stream, _rev: "1-old" };
          },
          bulkDocs: async () => ({ ok: true }),
        },
        ...over,
      };
      const started = Date.now();
      const { content } = await Endpoints.ExternalInitalise(host, tx, "1.2.3.4", { exists: async () => false } as any);
      return { content, sent, asked, repairs, released, ms: Date.now() - started };
    };
    /** After a stream lookup that rewrote a document: a stream of its own each time, one is only rewritten once */
    let n = 0;
    const onStream: typeof submit = (first, peers, more = {}) => {
      const id = `${++n}`.padStart(64, "9");
      return submit(first, peers, { ...more, stream: id, body: { $tx: { $namespace: "n", $contract: "c".repeat(64), $i: { [id]: {} } }, $sigs: { [id]: "s" }, ...more.body } });
    };
    const notConfirmed = (r: any, id = r.sent[0]) => {
      expect(r.content.$umid).to.equal(id);
      expect(r.content.$summary.commit).to.equal(0);
      expect(r.content.$summary.errors.pop()).to.equal(`Result not confirmed, check ${id} before sending this transaction again`);
    };
    /** Votes that do not settle it */
    const open = { me: commitFailed, a: yes, b: yes, c: no("IBL01") };

    it("sends it again when busy nodes leave too few votes, and asks nobody", async () => {
      const r = await submit({ me: yes, a: no("IBL01"), b: no("IBL01"), c: yes }, [at, at, at]);
      expect(r.sent).to.have.length(2);
      expect(r.asked).to.deep.equal([]);
      expect(r.content.$summary.commit).to.equal(1);
    });

    describe("the transaction it sends again", () => {
      const busy = { me: yes, a: no("IBL01"), b: no("IBL01"), c: yes };
      const behind = { me: no(POSITION), a: no(POSITION), b: no(POSITION), c: yes };
      for (const [what, run, answer] of [
        ["after a busy node", submit, (entry: any) => ({ status: 200, data: Object.assign(entry, { $nodes: { ...busy } }) })],
        ["after a repair", onStream, (entry: any) => ({ status: 200, data: Object.assign(entry, { $nodes: { ...behind } }) })],
        ["after its own busy locks", submit, () => Promise.reject({ status: 100, error: "Busy Locks" })],
        ["after an empty answer", submit, () => ({ status: 200 })],
      ] as [string, typeof submit, (entry: any) => any][]) {
        it(`${what} is an object of its own: what is added to the attempt before stays there`, async () => {
          const entries: any[] = [], ids: string[] = [];
          let seen: any;
          await run({}, [at, at, at], { over: { pending: async (entry: any) => {
            entries.push(entry);
            ids.push(entry.$umid);
            if (entries.length === 1) return answer(entry);
            Object.assign(entries[0], { $nodes: { ...busy }, $revs: { $i: {}, $o: {} }, $streams: { new: [], updated: [] } });
            seen = { ...entry };
            return { status: 200, data: { $umid: entry.$umid, $nodes: { me: { vote: true, commit: true } } } };
          } } });
          expect(entries).to.have.length(2);
          expect(seen).to.not.have.any.keys("$nodes", "$revs", "$streams");
          // The attempt before keeps its id, and the values are the same objects
          expect(entries[0].$umid).to.equal(ids[0]);
          expect(seen.$tx).to.equal(entries[0].$tx);
        });
      }
    });

    it("does not send it again when a node has it under another id", async () => {
      const exists = `Transaction Exists : ${"f".repeat(64)}`;
      const r = await submit({ me: no("IBL01"), a: no(exists), b: no("IBL01"), c: yes }, [at, at, at]);
      expect(r.sent).to.have.length(1);
      expect(r.content.$summary.errors).to.have.members(["IBL01", exists, "IBL01"]);
    });

    for (const [path, run, nodes] of [
      ["a busy node", submit, open],
      ["a stream lookup that rewrote a document", onStream, { ...open, c: no(POSITION) }],
    ] as [string, typeof submit, any][]) {
      it(`after ${path}: answers as committed under the id it has when the streams of enough nodes are at it`, async () => {
        const r = await run(nodes, [at, at, missing], { mine: at });
        expect(r.sent).to.have.length(1);
        expect(r.content).to.deep.equal({
          $umid: r.sent[0],
          $summary: { total: 4, vote: 2, commit: 3 },
          $streams: streams,
        });
        // The locks are let go and this node adopts what it lacks
        expect(r.released).to.deep.equal(r.sent);
        expect(r.repairs).to.deep.equal(r.sent);
      });

      it(`after ${path}: says the result is not confirmed, with the id, when that cannot be shown in time`, async () => {
        const r = await run(nodes, [at, at, missing]);
        expect(r.sent).to.have.length(1);
        notConfirmed(r);
        expect(r.content.$summary).to.deep.include({ total: 4, vote: 2 });
        expect(r.content.$summary.errors).to.have.length(2);
        expect(r.ms).to.be.within(140, 1000);
        expect(r.repairs).to.deep.equal(r.sent);
      });
    }

    it("sends it again after a stream lookup when the votes show it cannot commit", async () => {
      for (const error of [POSITION, "Stream(s) not found"]) {
        const r = await onStream({ me: no(POSITION), a: no(error), b: no(error), c: yes }, [at, at, at]);
        expect(r.sent).to.have.length(2);
        expect(r.asked).to.deep.equal([]);
      }
    });

    describe("what shows that the network committed it", () => {
      const other = (change: (has: any) => void): Node => (id) => {
        const has = JSON.parse(JSON.stringify(at(id)));
        change(has);
        return has;
      };

      it("needs a consensus share of the nodes, this one included once", async () => {
        expect((await submit(open, [at, at, at])).content.$summary.commit).to.equal(3);
        expect((await submit(open, [at, at, missing], { mine: at })).content.$summary.commit).to.equal(3);
        notConfirmed(await submit(open, [at, missing, missing], { mine: at }));
        // Its own yes, or its own commit that failed, is not its streams
        notConfirmed(await submit({ ...open, me: yes }, [at, at, missing]));
      });

      it("is not the transaction's document alone, which a node may have copied", async () => {
        notConfirmed(await submit(open, [copied, copied, copied], { mine: copied }));
        notConfirmed(await submit(open, [at, copied, copied], { mine: copied }));
      });

      for (const [what, node] of [
        ["a stream that another transaction has moved on", other((has) => (has.meta = meta("after", "3-x")))],
        ["a stream that is locked", other((has) => (has.meta = { _id: "s:stream", locked: true }))],
        ["another revision", other((has) => (has.meta._rev = "2-y"))],
        ["other streams", other((has) => (has.doc.streams = { new: [], updated: [{ id: "s", name: "m" }] }))],
        ["another document", other((has) => (has.doc._id = "other:umid"))],
        ["a document of another id", other((has) => (has.doc.umid.$umid = "other"))],
        ["another transaction under the id", other((has) => (has.doc.umid.$tx.$contract = "other"))],
      ] as [string, Node][]) {
        it(`does not count ${what}`, async () => {
          notConfirmed(await submit(open, [at, at, node]));
        });
      }

      it("is not a transaction that lists no stream", async () => {
        const none = other((has) => (has.doc.streams = { new: [], updated: [] }));
        notConfirmed(await submit(open, [none, none, none], { mine: none }));
      });

      it("needs every stream it lists to be at it", async () => {
        const two = (umid?: string) => other((has) => {
          has.doc.streams.updated.push({ id: "t", name: "n" });
          has.meta = [has.meta, { _id: "t:stream", umid: umid ?? has.meta.umid, _rev: "5-x" }];
        });
        expect((await submit(open, [two(), two(), two()])).content.$summary.commit).to.equal(3);
        notConfirmed(await submit(open, [two("after"), two("after"), two("after")]));
        notConfirmed(await submit(open, [two(), two(), two("after")]));
      });

      it("reads a new stream listed with a prefix under its id", async () => {
        const id = "d".repeat(64);
        const created = { new: [{ id: `zz${id}`, name: "n" }], updated: [] };
        const made = other((has) => { has.doc.streams = created; has.meta._id = `${id}:stream`; });
        const r = await submit(open, [made, made, made]);
        expect(r.content.$summary.commit).to.equal(3);
        expect(r.content.$streams).to.deep.equal(created);
      });
    });

    it("does not ask a node that is not home, or that is leaving the neighbourhood", async () => {
      const away = await submit(open, [at, at, at], { node: { c: { isHome: false } } });
      notConfirmed(away);
      expect(away.asked).to.not.include("c");
      const leaving = await submit(open, [at, at, at], { hood: { isMember: (ref: string) => "ab".includes(ref) } });
      notConfirmed(leaving);
      expect(leaving.asked).to.not.include("c");
    });

    it("goes on after a node that refuses the question", async () => {
      const knock = () => Promise.reject(new Error("refused"));
      const stray: any[] = [];
      const note = (error: any) => stray.push(error);
      process.on("unhandledRejection", note);
      expect((await submit(open, [at, at, at], { mine: at, node: { a: { knock } } })).content.$summary.commit).to.equal(3);
      notConfirmed(await submit(open, [at, at, at], { node: { a: { knock } } }));
      process.off("unhandledRejection", note);
      expect(stray).to.deep.equal([]);
    });

    it("finds a commit that lands while it asks", async () => {
      const from = Date.now() + 60;
      const later: Node = (id) => (Date.now() < from ? missing(id) : at(id));
      const r = await submit(open, [later, later, later]);
      expect(r.content.$summary.commit).to.equal(3);
    });

    it("is not held up by a node that does not answer, and asks it once", async () => {
      const silent: any = () => new Promise(() => undefined);
      E.confirmWaitMs = 5000;
      const r = await submit(open, [at, silent, at], { mine: at });
      expect(r.content.$summary.commit).to.equal(3);
      expect(r.ms).to.be.lessThan(1000);
      E.confirmWaitMs = 150;
      expect((await submit(open, [missing, silent, missing])).asked.filter((ref) => ref === "b")).to.have.length(1);
    });

    it("waits longer between looks each time", async () => {
      const { asked } = await submit(open, [missing, missing, missing]);
      // At 0, 10, 30 and 70 ms, not every 10 ms
      expect(asked.filter((ref) => ref === "a")).to.have.length.within(3, 5);
    });

    it("answers without asking when it is already asking about as many as it may", async () => {
      E.confirmMax = 0;
      const r = await submit(open, [at, at, at]);
      notConfirmed(r);
      expect(r.asked).to.deep.equal([]);
      // And lets go of its place
      E.confirmMax = 1;
      for (let i = 0; i < 2; i++) expect((await submit(open, [at, at, at])).content.$summary.commit).to.equal(3);
    });

    describe("whichever way it failed on this node", () => {
      for (const error of [
        "Failed Commit Transaction - Error 1",
        "Failed to save streams",
        "Failed Network Voting Round - No Quorum",
        "Failed Network Voting Timeout - Voters Timed Out",
        "Deterministic Stream Name Exists",
        "(Contract Thread Error) Unknown - Try Again",
      ]) {
        it(`${error}: asks, and says which it is`, async () => {
          const nodes = { me: no(error), a: yes, b: yes, c: yes };
          const r = await submit(nodes, [at, at, at]);
          expect(r.content.$summary).to.deep.equal({ total: 4, vote: 3, commit: 3 });
          expect(r.content.$streams).to.deep.equal(streams);
          notConfirmed(await submit(nodes, [missing, missing, missing]));
        });
      }

      it("Bad Knock Transaction, with only its own answer ($territoriality): the same", async () => {
        const body = { $territoriality: "me" };
        const nodes = { me: no("Bad Knock Transaction") };
        const r = await submit(nodes, [at, at, at], { body });
        expect(r.content.$summary).to.deep.equal({ total: 3, vote: 0, commit: 3 });
        const not = await submit(nodes, [at, missing, missing], { body });
        notConfirmed(not);
        expect(not.sent).to.have.length(1);
      });
    });

    describe("when enough nodes refused it (INodeResponse.refused)", () => {
      const why = "Deterministic Stream Name Exists";
      const own = { ...no(`${why} - Error 1`), refused: why };
      const told = (...refs: string[]) => ({ refusals: () => Object.fromEntries(refs.map((ref) => [ref, why])) });

      it("answers at once, with the reason of each, and asks nobody", async () => {
        const r = await submit({ me: own, a: yes, b: yes }, [at, at, at], { over: told("a", "b") });
        expect(r.content.$summary).to.deep.equal({ total: 3, vote: 2, commit: 0, errors: [own.error, why, why] });
        expect(r.asked).to.deep.equal([]);
        expect(r.repairs).to.deep.equal([]);
      });

      it("answers as soon as they have said so", async () => {
        E.confirmWaitMs = 5000;
        const from = Date.now() + 60;
        const over = { refusals: () => (Date.now() < from ? {} : told("a", "b").refusals()) };
        const r = await submit({ me: own, a: yes, b: yes, c: yes }, [missing, missing, missing], { over });
        expect(r.content.$summary.errors).to.deep.equal([own.error, why, why]);
        expect(r.ms).to.be.within(50, 1000);
      });

      it("stops looking once it has answered", async () => {
        let looked = 0;
        const over = { refusals: () => (looked++, {}) };
        notConfirmed(await submit({ me: own, a: yes, b: yes, c: yes }, [missing, missing, missing], { over }));
        const then = looked;
        expect(then).to.be.greaterThan(2);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(looked).to.equal(then);
      });

      it("needs more than that the rest are not consensus: two that have it are enough for the others to take it", async () => {
        notConfirmed(await submit({ me: own, a: yes, b: yes, c: yes }, [missing, missing, missing], { over: told("a") }));
      });

      it("counts a certain vote of no, and what is in the votes themselves (the ring)", async () => {
        const r = await submit({ me: no("IBL01"), a: { ...yes, refused: why }, c: yes }, [missing, missing, missing], { over: told("b") });
        expect(r.content.$summary.errors).to.deep.equal(["IBL01", why]);
      });

      it("on the ring counts what the nodes say of themselves, and not a vote of no: that node can still reconcile", async () => {
        const body = { $territoriality: "me" };
        const refused = { ...yes, refused: why };
        const r = await submit({ me: own, a: refused, b: refused, c: yes }, [missing, missing, missing], { body });
        expect(r.content.$summary.errors).to.deep.equal([own.error]);
        expect(r.asked).to.deep.equal([]);
        notConfirmed(await submit({ me: own, a: refused, b: no('Vote Failure - "no"'), c: yes }, [missing, missing, missing], { body }));
      });

      it("gives the reason of a node once", async () => {
        const r = await submit({ me: own, a: no(why), b: no(why) }, [missing, missing, missing], { over: told("a", "b") });
        expect(r.content.$summary.errors).to.have.members([own.error, why, why]).and.to.have.length(3);
      });

      it("does not count a node outside the neighbourhood", async () => {
        notConfirmed(await submit({ me: own, a: yes, x: { ...yes, refused: why } }, [missing, missing, missing], { over: told("a", "y") }));
      });

      it("is no reason to send it again", async () => {
        const r = await submit({ me: own, a: yes, b: yes, c: no("IBL01") }, [at, at, at], { over: told("a", "b") });
        expect(r.sent).to.have.length(1);
        expect(r.content.$summary.errors).to.include("IBL01").and.to.include(why);
      });
    });

    describe("answers at once with the votes", () => {
      const atOnce = async (nodes: any, more: any = {}) => {
        const r = await submit(nodes, [at, at, at], more);
        expect(r.sent).to.have.length(1);
        expect(r.asked).to.deep.equal([]);
        expect(r.repairs).to.deep.equal([]);
        const errors = Object.values(nodes).map((one: any) => one.error).filter(Boolean);
        expect(r.content.$summary.errors).to.have.members(errors);
        return r;
      };

      it("when the contract refused it", async () => {
        const refused = no('Vote Failure - "no"');
        await atOnce({ me: refused, a: refused, b: refused, c: refused });
      });

      it("when it ended before any other node was sent it", async () => {
        for (const error of ["Init Contract Error - Contract not found", "Self signed signature not found", "Contract data is read by the contract's id: use <contract id>:data"]) {
          await atOnce({ me: no(error) });
        }
        // On the ring, before this node's vote
        await atOnce({ me: no('Verify Failure - "no"') }, { body: { $territoriality: "me" } });
        // Not when another node has answered, or for what a contract says
        notConfirmed(await submit({ me: no("Self signed signature not found"), a: yes }, [missing, missing, missing]));
        notConfirmed(await submit({ me: no('Verify Failure - "Self signed "') }, [missing, missing, missing]));
      });

      it("when there is no other node", async () => {
        await atOnce({ me: commitFailed }, { hood: { count: () => 1, keys: () => ["me"] } });
      });

      it("when this node refused to lead a leader transaction", async () => {
        const body = { $tx: { $namespace: "n", $contract: "c".repeat(64), $leader: true, $i: { ["7".repeat(64)]: {} }, $o: { ["8".repeat(64)]: {} } } };
        const over = { leaderOwner: () => "me" };
        await atOnce({ me: no('Vote Failure - "no"') }, { body, over });
        for (const error of ["IBL01", "Failed Commit Transaction"]) {
          notConfirmed(await submit({ me: no(error) }, [missing, missing, missing], { body, over }));
        }
      });

      it("when this node holds the transaction already", async () => {
        await atOnce({ me: no(`Transaction Exists : ${"f".repeat(64)}`), a: yes });
      });

      it("when $instant asked for this node's yes alone", async () => {
        await atOnce({ me: yes, a: no("IBL01") }, { body: { $instant: true } });
        // Its yes is not there yet, or it is a no
        notConfirmed(await submit({ me: { ...yes, early: true }, a: no("IBL01") }, [missing, missing, missing], { body: { $instant: true } }));
        notConfirmed(await submit({ me: no("IBL01"), a: yes }, [missing, missing, missing], { body: { $instant: true } }));
      });

      it("when it is answered before it commits, with no repair lookup started, and nothing sent again or let go", async () => {
        const early = { dontRelease: true, early: true };
        for (const error of ["IBL01", POSITION]) {
          let lookups = 0;
          const hood = { knockAll: async () => (lookups++, []) };
          const r = await onStream({ me: yes, a: no(error), b: no(error), c: no(error) }, [at, at, at], { body: { $instant: true }, reply: early, hood });
          expect(lookups).to.equal(0);
          expect(r.sent).to.have.length(1);
          expect(r.asked).to.deep.equal([]);
          expect(r.released).to.deep.equal([]);
          expect(r.content.$summary.errors).to.deep.equal([error, error, error]);
        }
      });

      it("lets nothing go when the early answer cannot be made, as the transaction is still under way", async () => {
        const real = (Endpoints as any).buildClientResponse;
        const released: string[] = [];
        const failing = async (reply: any) => {
          released.length = 0;
          (Endpoints as any).buildClientResponse = () => {
            throw new Error("no answer");
          };
          try {
            const error = await submit({ me: yes }, [at, at, at], { body: { $instant: true }, reply, over: { release: (id: string) => released.push(id) } }).then(() => undefined, (e) => e);
            expect(error.statusCode).to.equal(500);
          } finally {
            (Endpoints as any).buildClientResponse = real;
          }
          return released.length;
        };
        expect(await failing({ dontRelease: true, early: true })).to.equal(0);
        expect(await failing({})).to.be.greaterThan(0);
      });

      it("when $instant and the votes show it cannot commit, and does not send it again", async () => {
        await atOnce({ me: no("IBL01"), a: no("IBL01"), b: no("IBL01"), c: yes }, { body: { $instant: true } });
      });
    });

    it("sends a $unanimous transaction again on one certain no", async () => {
      const body = { $unanimous: true };
      expect((await submit({ me: yes, a: yes, b: yes, c: no("IBL01") }, [at, at, at], { body })).sent).to.have.length(2);
      const r = await onStream({ me: yes, a: yes, b: yes, c: no(POSITION) }, [missing, missing, missing], { body });
      expect(r.sent).to.have.length(1);
      notConfirmed(r);
    });

    describe("a request for a transaction that another request sent", () => {
      const again = "e".repeat(64);
      const refused = { me: no("IBL01"), a: no("IBL01"), b: no("IBL01"), c: yes };
      const reply = { dontRelease: true };
      const underAgain: Node = (id) => (id === again ? at(id) : missing(id));

      it("does not send it again, and answers with the id it ended under", async () => {
        const from = Date.now() + 60;
        const over = { resentAs: async (id: string) => (id === again || Date.now() < from ? undefined : again) };
        const r = await submit(refused, [underAgain, underAgain, underAgain], { reply, over });
        expect(r.sent).to.have.length(1);
        expect(r.released).to.deep.equal([]);
        expect(r.repairs).to.deep.equal([]);
        expect(r.content.$umid).to.equal(again);
        expect(r.content.$summary.commit).to.equal(3);
      });

      it("names the id it was sent again under when that one is not confirmed", async () => {
        const over = { resentAs: async (id: string) => (id === again ? undefined : again) };
        notConfirmed(await submit(refused, [missing, missing, missing], { reply, over }), again);
      });

      it("answers with the votes and the refusals once enough refused it and it is not sent again", async () => {
        const over = { refusals: () => ({ a: "why", b: "why" }) };
        const r = await submit({ me: { ...no("Failed Commit Transaction"), refused: "x" }, a: yes, b: yes, c: yes }, [missing, missing, missing], { reply, over });
        expect(r.content.$summary.errors).to.deep.equal(["Failed Commit Transaction", "why", "why"]);
      });

      describe("sent again already, and then enough refused the first id", () => {
        const first = { me: no("Failed Commit Transaction"), a: yes, b: yes, c: yes };
        const from = () => {
          const start = Date.now();
          return {
            over: {
              resentAs: async (id: string) => (id === again ? undefined : again),
              refusals: () => (Date.now() < start + 30 ? {} : { me: "x", a: "x", b: "x", c: "x" }),
            },
            later: ((id) => (Date.now() < start + 80 ? missing(id) : underAgain(id))) as Node,
          };
        };

        it("goes on looking at the id it was sent again under", async () => {
          E.confirmWaitMs = 1500;
          E.confirmPollMs = 10;
          const { over, later } = from();
          const r = await submit(first, [later, later, later], { reply, over });
          expect(r.content.$umid).to.equal(again);
          expect(r.content.$summary.commit).to.equal(3);
        });

        it("and names that id when it is not confirmed", async () => {
          const { over } = from();
          notConfirmed(await submit(first, [missing, missing, missing], { reply, over }), again);
        });
      });

      it("looks up the id once in a round", async () => {
        let times = 0;
        const { asked } = await submit(refused, [missing, missing, missing], { reply, over: { resentAs: async () => void times++ } });
        expect(times).to.equal(asked.filter((ref) => ref === "a").length);
      });

      it("answers with the votes when it was not sent again", async () => {
        const r = await submit(refused, [missing, missing, missing], { reply });
        expect(r.sent).to.have.length(1);
        expect(r.content.$summary.errors).to.deep.equal(["IBL01", "IBL01", "IBL01"]);
      });

      it("answers at once when it would not be sent again", async () => {
        const no2 = no('Vote Failure - "no"');
        const r = await submit({ me: no2, a: no2, b: no2, c: no2 }, [at, at, at], { reply });
        expect(r.asked).to.deep.equal([]);
      });
    });
  });
});
