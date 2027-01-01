import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const UI = path.join(__dirname, "../packages/agent/src/ui");
const HASH = "ab".repeat(32);
const KEY = { type: "rsa", public: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----" };

/** Runs the Neighbours page script with the sign-in script and stand-ins for the page and the agent */
const page = (data: any, answers: Record<string, any> = {}) => {
  const els: Record<string, any> = {};
  const clicks: any[] = [];
  const el = (id: string) =>
    (els[id] = els[id] ?? { id, className: "", textContent: "", innerHTML: "", value: "", hidden: false, handlers: {}, addEventListener: (t: string, f: any) => (els[id].handlers[t] = f), closest: () => ({ open: false }), cloneNode: () => ({}), querySelectorAll: () => [], focus: () => undefined, open: false, showModal: () => (els[id].open = true), close: () => (els[id].open = false), setAttribute: (k: string, v: string) => (els[id][k] = v), removeAttribute: (k: string) => delete els[id][k] });
  const posts: { route: string; body: any }[] = [];
  const settings: any[] = [];
  const ctx: any = {
    pageSession: 0,
    $: el,
    document: { addEventListener: (t: string, f: any) => t === "click" && clicks.push(f), querySelectorAll: () => settings, activeElement: null },
    addEventListener: () => undefined,
    location: { hash: "", pathname: "/", search: "" },
    history: {},
    ownersApprovals: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    view: "network",
    activityHeaders: () => ({}),
    signedGet: async () => ({ status: 200, body: data }),
  };
  vm.createContext(ctx);
  const app = fs.readFileSync(path.join(UI, "app.js"), "utf8");
  vm.runInContext(["const esc", "const short", "const stamp", "const td", "const UNREACHABLE", "const agentFetch"].map((n) => app.split("\n").find((l) => l.startsWith(n))).join("\n") + app.slice(app.indexOf("const controlKey"), app.indexOf("/** Copies `text`")) + "\nglobalThis.esc = esc; globalThis.short = short; globalThis.td = td; globalThis.agentFetch = agentFetch; globalThis.redraw = redraw;", ctx);
  vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8").replace("const approveDialog =", "let approveDialog =") + "\n" + fs.readFileSync(path.join(UI, "neighbours.js"), "utf8").replace('"use strict";', "") +
    `\nglobalThis.t = { nbRefresh, readEntry, formOps, applyCommand, neighboursClear, approveChange, refreshApprovals, proposeOps, openForm, dialog: (f) => { approveDialog = f; }, set: (o) => { if (o.info) authInfo = o.info; } };`, ctx);
  ctx.t.set({ info: { session: { keyHash: "me", roles: ["read", "config", "approve"] } } });
  // The dialog and the posts, after the script that defines them
  const dialogs: any[] = [];
  ctx.answers = async (route: string, body: any) => {
    posts.push({ route, body });
    return answers[route] ?? { status: 200, body: {} };
  };
  ctx.fetch = async (route: string, o: any) => {
    const r = await ctx.answers(route, JSON.parse(o.body));
    return { status: r.status, json: async () => r.body };
  };
  return { els, ctx, posts, clicks, settings, dialogs };
};

const change = (over: any = {}) => ({
  id: "cc_1", sha256: HASH, by: "Ann", at: "2026-12-24T12:00:00Z", stage: "ready to apply", outdated: false, neighbours: true,
  ops: [{ op: "neighbour.add", host: "10.0.0.14", port: "5260", name: "hull", identity: { type: "rsa", hash: HASH } }],
  after: { nodes: 4, all: 4, needed: 3 }, approvalId: "ap_1", owners: [{ label: "Ann", keyHash: "me" }], approved: 1, needed: 1, applyAfter: "2026-12-24T12:01:00Z", expiresAt: "2026-12-25T12:00:00Z", refusal: null, ...over,
});
const state = (over: any = {}) => ({
  enabled: true, asserted: false, base: "b".repeat(64), settings: { debug: true, "autostart.restore": null, catchUp: false }, quorum: { nodes: 3, all: 3, needed: 2 }, nodeDir: "/var/lib/activeledger/node", problem: null, changes: [],
  neighbours: [
    { host: "10.0.0.11", port: "5260", key: { type: "rsa", hash: HASH }, self: true, home: null },
    { host: "10.0.0.12", port: "5260", name: "leeds", key: { type: "rsa", hash: HASH }, home: true },
    { host: "10.0.0.13", port: "5260", key: null, pending: true, home: null },
  ],
  ...over,
});

/** The page with its selects read back from what was drawn, as a browser has them */
const openSettings = async (data: any, answers: any = {}) => {
  const p = page(data, answers);
  const box = p.ctx.$("nb-settings");
  let html = "", draws = 0;
  Object.defineProperty(box, "innerHTML", { get: () => html, set: (v: string) => {
    html = v;
    draws++;
    p.settings.splice(0, Infinity, ...[...v.matchAll(/data-nb-setting="([^"]+)">(.*?)<\/select>/g)].map(([, key, options]) => ({ dataset: { nbSetting: key }, value: /value="(\w*)" selected/.exec(options)?.[1] ?? "true" })));
  } });
  await p.ctx.t.nbRefresh();
  const select = (key: string) => p.settings.find((s) => s.dataset.nbSetting === key);
  const note = (key: string) => new RegExp(`id="nb-chosen-${key}">([^<]*)<`).exec(html)![1];
  const choose = (key: string, value: string) => {
    select(key).value = value;
    box.handlers.change({ target: select(key) });
  };
  return { ...p, select, note, choose, draws: () => draws };
};

describe("Neighbours page script", () => {
  it("says a home node has no P2P connection only once that has lasted, as on Status", async () => {
    for (const [p2pDown, text] of [[false, "Home"], [true, "Home, no P2P connection"]] as const) {
      const { ctx, els } = page(state({ neighbours: [{ host: "10.0.0.12", port: "5260", name: "leeds", key: null, home: true, p2p: "disconnected", p2pDown }] }));
      await ctx.t.nbRefresh();
      expect(els["nb-rows"].innerHTML.includes("no P2P connection"), text).to.equal(p2pDown);
      expect(els["nb-rows"].innerHTML).to.include(text);
    }
  });

  it("lists the nodes, their state and the votes needed, with nothing to press on this node's own row", async () => {
    const { ctx, els } = page(state());
    await ctx.t.nbRefresh();
    const rows = els["nb-rows"].innerHTML.split("<tr>").slice(1);
    expect(rows[0]).to.include("This node").and.not.include("data-nb-");
    expect(rows[1]).to.include("leeds").and.include("Home").and.include('data-nb-remove="10.0.0.12:5260"').and.include("Change key");
    expect(rows[2]).to.include("Key needed: not in use yet").and.include("Add key");
    expect(els["nb-votes"].textContent).to.equal("2 of 3 needed to agree");
    expect(els["nb-few"].hidden).to.equal(false);
    expect(els["nb-settings"].innerHTML).to.include("Not set (the node's default)").and.match(/data-nb-setting="debug"><option value="true" selected>/);
  });

  it("shows a change that is ready with its command, the full key hash and what to do next", async () => {
    const { ctx, els } = page(state({ changes: [change()] }));
    await ctx.t.nbRefresh();
    const html = els["nb-changes"].innerHTML;
    expect(html).to.include(`Add hull (10.0.0.14:5260), key rsa ${HASH}`);
    expect(html).to.include("cd /var/lib/activeledger/node &amp;&amp; activeledger config apply cc_1");
    expect(html).to.include("Votes needed: 2 of 3 now, 3 of 4 after.").and.include("each of the 3 other nodes").and.include("wait a minute");
  });

  it("offers approval only while it can count, and no command for a change that is outdated or not ready", async () => {
    const show = async (over: any) => {
      const { ctx, els } = page(state({ changes: [change(over)] }));
      await ctx.t.nbRefresh();
      return els["nb-changes"].innerHTML;
    };
    expect(await show({ stage: "proposed", owners: [], approvalId: null })).to.include("data-nb-approve").and.not.include("config apply");
    expect(await show({ stage: "waiting for owners", needed: 2 })).to.not.include("data-approve-id");
    expect(await show({ stage: "waiting for owners", needed: 2, owners: [{ label: "Raj", keyHash: "x" }] })).to.include('data-approve-id="ap_1"').and.include("1 of 2 owners approved (Raj)");
    expect(await show({ outdated: true })).to.include("propose it again").and.not.include("activeledger config apply");
    expect(await show({ stage: "refused", refusal: { code: "BASE", reason: "changed", at: "2026-12-24T12:00:00Z" } })).to.include("The host refused it").and.not.include("data-nb-cancel");
    expect(await show({ stage: "restart needed" })).to.include("Restart the node");
  });

  it("replaces the buttons on a network whose list is on the ledger", async () => {
    const { ctx, els } = page(state({ asserted: true, neighbours: [], quorum: null }));
    await ctx.t.nbRefresh();
    expect([els["nb-ledger"].hidden, els["nb-table"].hidden, els["nb-add"].hidden, els["nb-settings-card"].hidden]).to.deep.equal([false, true, true, false]);
  });

  it("says beside a setting that a change to it is waiting, approved or needs a restart, and nothing for a draft or one that ended", async () => {
    const note = async (over: any) => {
      const { ctx, els } = page(state({ changes: [change({ ops: [{ op: "set", key: "debug", value: false }], ...over })] }));
      await ctx.t.nbRefresh();
      return /Debug logging(?: <span class="tag warn">([^<]*)<\/span>)? <span class="tag warn" id=/.exec(els["nb-settings"].innerHTML)![1];
    };
    expect(await note({ stage: "waiting for owners" })).to.equal("Off, waiting for approval");
    expect(await note({ stage: "ready to apply" })).to.equal("Off, approved, not applied on the host yet");
    expect(await note({ stage: "restart needed" })).to.equal("Off, applied, used after a restart");
    for (const over of [{ stage: "proposed", draft: true }, { stage: "cancelled" }, { stage: "in use" }, { stage: "ready to apply", outdated: true }]) expect(await note(over), JSON.stringify(over)).to.equal(undefined);
  });

  describe("a setting chosen and not proposed yet", () => {
    it("stays when the page reads the node again, says so, and follows the node in the others", async () => {
      const data = state();
      const p = await openSettings(data);
      p.choose("debug", "false");
      expect(p.els["nb-chosen-debug"].textContent).to.equal("Not proposed yet. The node has On");
      // Focus elsewhere, and another setting changed at the node
      data.settings = { ...data.settings, catchUp: true };
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug"), p.select("catchUp").value, p.note("catchUp")]).to.deep.equal(["false", "Not proposed yet. The node has On", "true", ""]);
      // The same setting changed at the node: the choice stays, and the node's value is said
      data.settings = { ...data.settings, debug: null };
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug")]).to.deep.equal(["false", "Not proposed yet. The node has no value"]);
      data.settings = { ...data.settings, debug: false };
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug")]).to.deep.equal(["false", ""]);
      // Nothing is held any more: the next change at the node shows
      data.settings = { ...data.settings, debug: true };
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug")]).to.deep.equal(["true", ""]);
    });

    it("is not drawn again when nothing changed, so an open list of choices stays open", async () => {
      const p = await openSettings(state());
      await p.ctx.t.nbRefresh();
      expect(p.draws()).to.equal(1);
    });

    it("stays when its approval is cancelled, goes back to the node's once proposed, and is gone at sign-out", async () => {
      const data = state({ changes: [change({ stage: "proposed", draft: true, owners: [], ops: [{ op: "set", key: "debug", value: false }] })] });
      const p = await openSettings(data, { "/o/config/propose": { status: 200, body: { id: "cc_1" } } });
      for (const [button, value, note] of [["approve-cancel", "false", "Not proposed yet. The node has On"], ["approve-leave", "true", ""]]) {
        p.choose("debug", "false");
        const going = p.els["nb-settings-go"].handlers.click();
        await new Promise((r) => setTimeout(r, 20));
        p.els[button].handlers.click();
        await going;
        expect([p.select("debug").value, p.note("debug")], button).to.deep.equal([value, note]);
      }
      p.choose("debug", "false");
      p.ctx.t.neighboursClear();
      expect([p.els["nb-settings"].innerHTML, p.settings.length]).to.deep.equal(["", 0]);
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug")]).to.deep.equal(["true", ""]);
    });
  });

  describe("a setting chosen that a change already holds", () => {
    const debugOff = (over: any = {}) => change({ stage: "proposed", owners: [], approvalId: null, ops: [{ op: "set", key: "debug", value: false }], ...over });

    it("is said to wait under Changes, and is not proposed again", async () => {
      for (const stage of ["proposed", "waiting for owners", "cancel window", "ready to apply", "restart needed"]) {
        const data = state({ changes: [debugOff({ stage })] });
        const p = await openSettings(data, { "/o/config/propose": { status: 400, body: { error: "not valid" } } });
        p.choose("debug", "false");
        expect(p.els["nb-chosen-debug"].textContent, stage).to.equal("Already waiting under Changes");
        await p.ctx.t.nbRefresh();
        expect([p.select("debug").value, p.note("debug")], stage).to.deep.equal(["false", "Already waiting under Changes"]);
        await p.els["nb-settings-go"].handlers.click();
        expect([p.posts.length, p.els["nb-settings-msg"].textContent], stage).to.deep.equal([0, "Already waiting under Changes: see it there to approve or cancel it."]);
        // With another setting, only that one is proposed
        p.choose("catchUp", "true");
        await p.els["nb-settings-go"].handlers.click();
        expect(p.posts.map((x) => x.body.ops), stage).to.deep.equal([[{ op: "set", key: "catchUp", value: true }]]);
      }
    });

    it("stays chosen when another setting is proposed and the change that held it ends meanwhile", async () => {
      const data = state({ changes: [debugOff({ id: "cc_2" })] });
      const p = await openSettings(data, { "/o/config/propose": { status: 200, body: { id: "cc_1" } } });
      const sent = change({ stage: "proposed", draft: true, owners: [], ops: [{ op: "set", key: "catchUp", value: true }] });
      p.ctx.answers = async (route: string, body: any) => {
        p.posts.push({ route, body });
        data.changes = [debugOff({ id: "cc_2" }), sent];
        return { status: 200, body: { id: "cc_1" } };
      };
      p.ctx.t.dialog(async () => {
        data.changes = [debugOff({ id: "cc_2", stage: "cancelled" }), { ...sent, draft: false, stage: "ready to apply" }];
        return { id: "ap_1", state: "approved", applyAfter: "2020-01-01T00:00:00Z" };
      });
      p.choose("debug", "false");
      p.choose("catchUp", "true");
      await p.els["nb-settings-go"].handlers.click();
      expect(p.posts.map((x) => x.body.ops)).to.deep.equal([[{ op: "set", key: "catchUp", value: true }]]);
      expect([p.select("debug").value, p.note("debug"), p.select("catchUp").value, p.note("catchUp")]).to.deep.equal(["false", "Not proposed yet. The node has On", "false", ""]);
    });

    it("is not proposed yet when the change ended, is outdated, or is a draft", async () => {
      for (const over of [{ stage: "cancelled" }, { outdated: true }, { draft: true }]) {
        const p = await openSettings(state({ changes: [debugOff(over)] }), { "/o/config/propose": { status: 400, body: { error: "not valid" } } });
        p.choose("debug", "false");
        expect(p.els["nb-chosen-debug"].textContent, JSON.stringify(over)).to.equal("Not proposed yet. The node has On");
        await p.els["nb-settings-go"].handlers.click();
        expect(p.posts.length, JSON.stringify(over)).to.equal(1);
      }
    });
  });

  it("keeps a granted approval as granted, and holds no choice, when the node cannot be read again after it", async () => {
    const failures: [string, () => Promise<any>][] = [
      ["unreachable", async () => { throw new Error("The agent cannot be reached"); }],
      ["refused", async () => ({ status: 503, body: { error: "The node's list cannot be read now." } })],
    ];
    for (const [name, fail] of failures) {
      const draft = change({ stage: "proposed", draft: true, owners: [], ops: [{ op: "set", key: "debug", value: false }] });
      const data = state({ changes: [draft] });
      const p = await openSettings(data, { "/o/config/propose": { status: 200, body: { id: "cc_1" } } });
      const read = p.ctx.signedGet;
      p.ctx.t.dialog(async () => {
        p.ctx.signedGet = fail;
        return { id: "ap_1", state: "approved", applyAfter: "2020-01-01T00:00:00Z" };
      });
      p.choose("debug", "false");
      await p.els["nb-settings-go"].handlers.click();
      expect([p.els["nb-settings-msg"].textContent, p.els["nb-msg"].className], name).to.deep.equal(["", "ok"]);
      expect(p.els["nb-msg"].textContent, name).to.match(/^Approved\./);
      // Read again: what the node has, the change beside it, and still no failure
      p.ctx.signedGet = read;
      data.changes = [change({ ...draft, draft: false, stage: "ready to apply" })];
      await p.ctx.t.nbRefresh();
      expect([p.select("debug").value, p.note("debug"), p.els["nb-msg"].textContent.slice(0, 9)], name).to.deep.equal(["true", "", "Approved."]);
      // and gone once the change goes on
      data.changes = [change({ ...draft, draft: false, stage: "restart needed" })];
      await p.ctx.t.nbRefresh();
      expect(p.els["nb-msg"].textContent, name).to.equal("");
    }
  });

  it("says Approved after a failed read only while the change still goes on", async () => {
    for (const [stage, kept] of [["waiting for owners", true], ["cancel window", true], ["ready to apply", true], ["restart needed", false], ["in use", false], ["cancelled", false], ["refused", false], [null, false]] as const) {
      const data = state({ changes: [change({ stage: "proposed", owners: [] })] });
      const { ctx, els } = page(data);
      await ctx.t.nbRefresh();
      const read = ctx.signedGet;
      ctx.t.dialog(async () => {
        ctx.signedGet = async () => { throw new Error("The agent cannot be reached"); };
        return { id: "ap_1", state: "approved", applyAfter: "2020-01-01T00:00:00Z" };
      });
      await ctx.t.approveChange("cc_1");
      ctx.signedGet = read;
      data.changes = stage ? [change({ stage })] : [];
      await ctx.t.nbRefresh();
      expect(els["nb-msg"].textContent.startsWith("Approved."), String(stage)).to.equal(kept);
    }
  });

  it("does not say that no change is proposed when the changes cannot be read", async () => {
    const { ctx, els } = page(state());
    await ctx.t.nbRefresh();
    expect([els["nb-changes-card"].hidden, els["nb-changes"].innerHTML]).to.deep.equal([false, '<li class="muted appr">No changes proposed.</li>']);
    ctx.signedGet = async () => ({ status: 503, body: { error: "The node's list cannot be read now." } });
    await ctx.t.nbRefresh();
    expect([els["nb-changes-card"].hidden, els["nb-changes"].innerHTML, els["nb-why"].textContent]).to.deep.equal([true, "", "The node's list cannot be read now."]);
  });

  it("escapes every text that comes from the agent", async () => {
    const bad = `<img src=x onerror="a">'`;
    const { ctx, els } = page(state({
      nodeDir: `/x/${bad}`, neighbours: [{ host: bad, port: bad, name: bad, key: { type: bad, hash: bad }, home: false, connection: bad }], settings: { [bad]: null },
      changes: [change({ by: bad, owners: [{ label: bad, keyHash: "x" }], id: bad, refusal: { reason: bad, at: "2026-12-24T12:00:00Z" }, ops: [{ op: "neighbour.name", host: bad, port: bad, name: bad }] })],
    }));
    await ctx.t.nbRefresh();
    for (const id of ["nb-rows", "nb-changes", "nb-settings"]) expect(els[id].innerHTML, id).to.not.include("<img").and.not.include('"a"');
  });

  it("quotes the node's folder in the command when it needs it", async () => {
    const { ctx } = page(state({ nodeDir: "/srv/my node's" }));
    await ctx.t.nbRefresh();
    expect(ctx.t.applyCommand("cc_1")).to.equal(`cd '/srv/my node'\\''s' && activeledger config apply cc_1`);
  });

  it("reads a pasted entry in either form, and says what is wrong with another", () => {
    const { ctx } = page(state());
    const entry = { identity: KEY, attest: { type: "ed25519", public: "x" }, host: "10.0.0.14", port: 5260 };
    const plain = (v: any) => JSON.parse(JSON.stringify(v));
    expect(plain(ctx.t.readEntry(JSON.stringify(entry)))).to.deep.equal({ ...entry, port: "5260" });
    expect(plain(ctx.t.readEntry(JSON.stringify({ op: "neighbour.key", ...entry })))).to.deep.equal({ ...entry, port: "5260" });
    expect(() => ctx.t.readEntry("{")).to.throw(/not complete/);
    expect(() => ctx.t.readEntry("[]")).to.throw(/not a node's entry/);
    expect(() => ctx.t.readEntry(JSON.stringify({ ...entry, identity: { type: "rsa", public: "-----BEGIN PRIVATE KEY-----" } }))).to.throw(/private key/);
  });

  it("makes the operations of each form, and refuses an entry for another address", () => {
    const { ctx } = page(state());
    const ops = (form: any, v: any) => JSON.parse(JSON.stringify(ctx.t.formOps(form, { host: "", port: "", name: "", entry: "", ...v })));
    const entry = JSON.stringify({ identity: KEY, host: "10.0.0.14", port: 5260 });
    const node = { host: "10.0.0.12", port: "5260", name: "leeds" };
    expect(ops({ kind: "add" }, { host: "10.0.0.15", name: "x" })).to.deep.equal([{ op: "neighbour.add", host: "10.0.0.15", port: "5260", name: "x" }]);
    expect(ops({ kind: "add" }, { entry })).to.deep.equal([{ op: "neighbour.add", host: "10.0.0.14", port: "5260", identity: KEY }]);
    expect(ops({ kind: "edit", node }, { host: "10.0.0.22", port: "5260", name: "leeds-2" })).to.deep.equal([
      { op: "neighbour.name", host: "10.0.0.12", port: "5260", name: "leeds-2" },
      { op: "neighbour.address", host: "10.0.0.12", port: "5260", to: { host: "10.0.0.22", port: "5260" } },
    ]);
    expect(ops({ kind: "key", node: { host: "10.0.0.14", port: "5260" } }, { entry })).to.deep.equal([{ op: "neighbour.key", host: "10.0.0.14", port: "5260", identity: KEY }]);
    expect(() => ops({ kind: "key", node }, { entry })).to.throw(/for 10\.0\.0\.14:5260, not 10\.0\.0\.12:5260/);
    expect(() => ops({ kind: "add" }, { host: "10.0.0.15", entry })).to.throw(/not 10\.0\.0\.15/);
    expect(() => ops({ kind: "edit", node }, node)).to.throw(/Nothing is different/);
  });

  it("proposes against the base the page read, and shows the change in full in the approval", async () => {
    const { ctx, posts, els } = page(state({ changes: [change({ stage: "proposed" })] }), { "/o/config/propose": { status: 200, body: { id: "cc_1" } } });
    await ctx.t.nbRefresh();
    void ctx.t.proposeOps([{ op: "set", key: "debug", value: false }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts[0]).to.deep.equal({ route: "/o/config/propose", body: { base: "b".repeat(64), ops: [{ op: "set", key: "debug", value: false }], draft: true } });
    expect(els["approve"].open).to.equal(true);
    expect(els["approve-leave"].hidden).to.equal(false);
    expect(els["approve-what"].innerHTML).to.include(HASH).and.include("Add hull (10.0.0.14:5260)");
    expect(els["approve-life"].textContent).to.equal("24 hours");
  });

  it("takes the draft back on Cancel, keeps it for the others on request, and never lists it", async () => {
    const proposed = { "/o/config/propose": { status: 200, body: { id: "cc_1" } } };
    for (const [button, last] of [["approve-cancel", { route: "/o/config/cancel", body: { id: "cc_1" } }], ["approve-leave", { route: "/o/config/propose", body: { id: "cc_1" } }]] as const) {
      const { ctx, posts, els } = page(state({ changes: [change({ stage: "proposed", draft: true, owners: [] })] }), proposed);
      await ctx.t.nbRefresh();
      expect(els["nb-changes"].innerHTML).to.include("No changes proposed.");
      const stays = ctx.t.proposeOps([{ op: "set", key: "debug", value: false }]);
      await new Promise((r) => setTimeout(r, 20));
      els[button].handlers.click();
      expect(await stays).to.equal(button === "approve-leave");
      expect(posts[posts.length - 1]).to.deep.equal(last);
    }
    // One already open to every owner is not touched by Cancel
    const open = page(state({ changes: [change({ stage: "proposed", owners: [] })] }));
    const asked = open.ctx.t.approveChange("cc_1");
    await new Promise((r) => setTimeout(r, 20));
    expect(open.els["approve-leave"].hidden).to.equal(true);
    open.els["approve-cancel"].handlers.click();
    await asked;
    expect(open.posts).to.deep.equal([]);
  });

  it("keeps the form when leaving a change is refused, and takes a draft already gone as cancelled", async () => {
    for (const [button, status, text] of [["approve-leave", 409, "8 changes are already open"], ["approve-cancel", 404, "Cancelled: nothing was proposed."]] as const) {
      const { ctx, els } = page(state({ changes: [change({ stage: "proposed", draft: true, owners: [] })] }));
      ctx.answers = async (route: string, body: any) => (body.ops ? { status: 200, body: { id: "cc_1" } } : { status, body: { error: "8 changes are already open" } });
      const stays = ctx.t.proposeOps([{ op: "set", key: "debug", value: false }]);
      await new Promise((r) => setTimeout(r, 20));
      els[button].handlers.click();
      expect(await stays).to.equal(false);
      expect(els["nb-msg"].textContent).to.equal(text);
    }
  });

  it("asks for the key comparison only when a key changes", async () => {
    const risk = async (over: any) => {
      const { ctx, els } = page(state({ changes: [change(over)] }));
      void ctx.t.approveChange("cc_1");
      await new Promise((r) => setTimeout(r, 20));
      return els["approve-notes"].innerHTML;
    };
    expect(await risk({})).to.include("Compare each key hash");
    expect(await risk({ ops: [{ op: "neighbour.remove", host: "10.0.0.14", port: "5260" }] })).to.include("Votes needed").and.not.include("Compare");
  });

  it("says what is wrong at its field, before anything is sent, and the agent's own answer in plain words", async () => {
    const { ctx, els, posts } = page(state(), { "/o/config/propose": { status: 400, body: { error: "operation 1: 10.0.0.12:5260 is already listed" } } });
    await ctx.t.nbRefresh();
    ctx.t.openForm("add");
    const go = async (host: string, port = "") => {
      els["nb-host"].value = host;
      els["nb-port"].value = port;
      await els["nb-form-go"].handlers.click();
    };
    for (const host of ["node2.lan", "10.0.0.256", "0.0.0.0", "10.0.0"]) {
      await go(host);
      expect(els["nb-host-err"].textContent, host).to.include("IPv4 address");
      expect(els["nb-host"]["aria-invalid"]).to.equal("true");
    }
    await go("10.0.0.12", "70000");
    expect(els["nb-host-err"].hidden).to.equal(true);
    expect(els["nb-host"]["aria-invalid"]).to.equal(undefined);
    expect(els["nb-port-err"].textContent).to.include("2 to 65534");
    expect(posts).to.deep.equal([]);
    await go("10.0.0.12", "5260");
    expect(els["nb-form-msg"].textContent).to.equal("10.0.0.12:5260 is already listed");
    expect(els["nb-form"].hidden).to.equal(false);
  });

  it("asks a second owner only with the change in view, wherever they press Approve", async () => {
    const { ctx, els } = page(state({ changes: [change({ stage: "waiting for owners", needed: 2, owners: [{ label: "Raj", keyHash: "x" }] })] }));
    void ctx.t.approveChange("cc_1", "ap_1");
    await new Promise((r) => setTimeout(r, 20));
    expect(els["approve-what"].innerHTML).to.include("Add hull (10.0.0.14:5260)").and.include(HASH);
    const unknown = page(state());
    await unknown.ctx.t.approveChange("cc_9", "ap_9");
    expect(unknown.els["approve"].open).to.equal(false);
  });

  it("shows how many approvals count, not how many owners signed", async () => {
    const { ctx, els } = page(state({ changes: [change({ stage: "waiting for owners", needed: 2, approved: 1, owners: [{ label: "Ann", keyHash: "a" }, { label: "Raj, invited by Ann", keyHash: "b" }] })] }));
    await ctx.t.nbRefresh();
    expect(els["nb-changes"].innerHTML).to.include("1 of 2 owners approved");
  });

  it("leaves nothing of the node's neighbours in the page at sign-out, nor puts back an answer still on its way", async () => {
    expect(fs.readFileSync(path.join(UI, "views.js"), "utf8")).to.match(/function signedOut\(\) \{[\s\S]*?\n  \$\("drawer"\)\.close\(\);[^}]*\$\("drawer-body"\)\.innerHTML = "";\n  approvalsClear\(\);\n  neighboursClear\(\);\n  ownersClear\(\);\n  statusClear\(\);\n\}/);
    const { ctx, els } = page(state({ changes: [change({ stage: "proposed" })] }));
    await ctx.t.nbRefresh();
    void ctx.t.approveChange("cc_1");
    for (const id of ["nb-host", "nb-port", "nb-name", "nb-entry"]) els[id] = Object.assign(ctx.$(id), { value: "10.0.0.14" });
    const late = ctx.t.nbRefresh();
    ctx.t.neighboursClear();
    await late;
    await new Promise((r) => setTimeout(r, 20));
    expect(els["approve"].open).to.equal(false);
    for (const id of ["nb-rows", "nb-changes", "nb-settings", "approve-what"]) expect(els[id].innerHTML, id).to.not.match(/10\.0\.0\./);
    for (const id of ["nb-host", "nb-port", "nb-name", "nb-entry"]) expect(els[id].value, id).to.equal("");
  });

  it("says in Approvals what a config change does: in full to an owner who sees the addresses, and in kind to another, never by its id alone", async () => {
    const approval = { id: "ap_1", action: "config.change", target: "cc_1", params: { neighbours: true, counts: { "neighbour.add": 1, set: 2 } }, state: "pending", needed: 2, people: 1, owners: [], expiresAt: "2026-12-25T12:00:00Z" };
    const show = async (roles: string[], changes: any[]) => {
      const { ctx, els } = page(null);
      const asked: string[] = [];
      ctx.signedGet = async (p: string) => (asked.push(p), { status: 200, body: p === "/o/neighbours" ? state({ changes }) : { actions: [], approvals: [approval] } });
      ctx.t.set({ info: { session: { keyHash: "me", roles } } });
      ctx.sessionMode = true;
      vm.runInContext("sessionMode = true", ctx);
      await ctx.t.refreshApprovals();
      await ctx.t.refreshApprovals();
      expect(els["approvals"].innerHTML).to.not.include("cc_1");
      return { html: els["approvals"].innerHTML, asked: asked.filter((p) => p === "/o/neighbours").length };
    };
    const full = await show(["read", "approve", "config"], [change()]);
    expect(full.html).to.include("Add hull (10.0.0.14:5260)");
    expect(full.asked).to.equal(1);
    const kinds = await show(["read", "approve"], [change()]);
    expect(kinds.html).to.include("Add a node, 2 settings to change").and.not.include("10.0.0.14");
    expect(kinds.asked).to.equal(0);
  });

  it("asks before an approved change is cancelled, and not before one that still waits", async () => {
    const { ctx, posts, clicks } = page(state({ changes: [change()] }));
    await ctx.t.nbRefresh();
    const asked: string[] = [];
    let answer = false;
    ctx.confirm = (text: string) => (asked.push(text), answer);
    const press = async (approved: boolean) => {
      const button = { dataset: approved ? { cancelApproved: "" } : {}, getAttribute: () => "cc_1" };
      for (const f of clicks) await f({ target: { closest: (q: string) => (q === "[data-nb-cancel]" ? button : null) } });
    };
    await press(true);
    expect([asked.length, posts.length]).to.deep.equal([1, 0]);
    answer = true;
    await press(true);
    await press(false);
    expect([asked.length, posts.map((p) => p.route)]).to.deep.equal([2, ["/o/config/cancel", "/o/config/cancel"]]);
  });

  it("offers the approval of a config change only to an owner with both roles", async () => {
    const list = { actions: [], approvals: [{ id: "ap_1", action: "config.change", target: "cc_1", params: {}, state: "pending", needed: 2, owners: [], expiresAt: "2026-12-25T12:00:00Z" }] };
    const show = async (roles: string[]) => {
      const { ctx, els } = page(list);
      ctx.t.set({ info: { session: { keyHash: "me", roles } } });
      ctx.sessionMode = true;
      await ctx.t.refreshApprovals();
      return els["approvals"].innerHTML;
    };
    expect(await show(["read", "approve"])).to.include("Change nodes or settings").and.not.include("data-approve-id");
    expect(await show(["read", "approve", "config"])).to.include("data-approve-id");
  });
});
