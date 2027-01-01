import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const UI = path.join(__dirname, "../packages/agent/src/ui");

/** Runs the sign-in and approvals script with stand-ins for the page; esc and short are the page's own */
const page = (hash = "") => {
  const clicks: any[] = [];
  const els: Record<string, any> = {};
  const el = (id: string) =>
    (els[id] = els[id] ?? { id, className: "", textContent: "", innerHTML: "", value: "", hidden: false, open: false, handlers: {}, classes: new Set(), classList: { toggle: (c: string, on: boolean) => els[id].classes[on ? "add" : "delete"](c) }, focus: () => undefined, showModal: () => (els[id].open = true), close: () => (els[id].open = false), addEventListener: (t: string, f: any) => (els[id].handlers[t] = f), closest: () => ({ open: false }), setAttribute: (k: string, v: string) => (els[id][k] = v), removeAttribute: (k: string) => delete els[id][k] });
  const replaced: string[] = [];
  const ctx: any = {
    $: el,
    document: { addEventListener: (t: string, f: any) => t === "click" && clicks.push(f), querySelectorAll: () => [] },
    window: { PublicKeyCredential: true },
    setTimeout: () => 0,
    pageSession: 0,
    redraw: (id: string, html: string) => (el(id).innerHTML = html),
    clearTimeout: () => undefined,
    AbortController, AbortSignal, atob, btoa, Uint8Array,
    addEventListener: () => undefined,
    location: { hash, pathname: "/", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
    fetch: async () => ({ status: 401, json: async () => ({}) }),
  };
  vm.createContext(ctx);
  const app = fs.readFileSync(path.join(UI, "app.js"), "utf8");
  vm.runInContext(["const esc", "const short", "const stamp", "const UNREACHABLE", "const agentFetch"].map((name) => app.split("\n").find((l) => l.startsWith(name))).join("\n") + "\nglobalThis.esc = esc; globalThis.short = short; globalThis.agentFetch = agentFetch;", ctx);
  vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8") + "\nObject.assign(globalThis, { renderApprove, approveDialog, showLogin, refreshApprovals, set: (o) => { if (o.info) authInfo = o.info; } });", ctx);
  return { els, ctx, replaced, clicks };
};

describe("Node agent sign-in page script", () => {
  const keyHash = "ab".repeat(32);

  it("opens the Owners tab with an approved invite's code, and stays where it is for anything else", async () => {
    const { els, ctx, clicks } = page();
    const seen: any[] = [];
    let body: any = { inviteCode: "code-1", inviteExpiresAt: "2030-01-01T00:00:00Z" };
    Object.assign(ctx, { showView: (v: string) => seen.push(v), showInvite: (...a: string[]) => seen.push(a), inviteInView: () => seen.push("in view"), refreshOwners: async () => undefined, fetch: async () => ({ status: 200, json: async () => body }), refresh: async () => undefined, ownersApprovals: () => undefined, signedGet: async () => ({ status: 200, body: { actions: [], approvals: [] } }) });
    const press = () => Promise.all(clicks.map((f) => f({ target: { closest: (s: string) => (s === "[data-apply-id]" ? { dataset: { applyId: "x", applyTarget: "Ann", applyAction: body.inviteCode ? "owner.invite" : "owner.roles" } } : null) } })));
    await press();
    expect(seen).to.deep.equal(["owners", ["code-1", "2030-01-01T00:00:00Z"], "in view"]);
    expect(els["approvals-msg"].textContent).to.include("on the Owners tab");
    body = {};
    await press();
    expect(seen).to.have.length(3);
    expect(els["approvals-msg"].textContent).to.equal("Ann: roles changed.");
  });

  it("shows a joining approver the owner change the node holds, escaped", () => {
    const { els, ctx } = page();
    ctx.renderApprove({ id: "x", action: "owner.roles", target: "<b>Ann</b>", params: { keyHash, roles: ["read", "approve"], from: ["read"] } });
    const what = els["approve-what"].innerHTML;
    expect(what).to.include("&lt;b&gt;Ann&lt;/b&gt;").and.not.include("<b>Ann</b>");
    expect(what).to.include("abababab…ababab").and.include(`title="${keyHash}"`);
    expect(what).to.include("<dt>Adds</dt><dd>Approve</dd>").and.include("<dt>Takes away</dt><dd>none</dd>").and.include("<dt>Roles after</dt><dd>View, Approve</dd>").and.include("<dt>Action</dt><dd>Change roles</dd>");
    expect(els["approve-diff"].hidden).to.equal(true);

    ctx.renderApprove({ id: "y", action: "owner.invite", target: "phone", params: { roles: ["read", "update"], hours: 8 } });
    expect(els["approve-what"].innerHTML).to.include("<dt>Roles</dt><dd>View, Update</dd>").and.include("<dt>Valid for</dt><dd>8 hours</dd>");

    ctx.renderApprove({ id: "z", action: "owner.remove", target: "Bob", params: { keyHash } });
    expect(els["approve-what"].innerHTML).to.include("<dt>Target</dt><dd>Bob</dd>").and.include("abababab…ababab").and.not.include("Roles");
  });

  it("takes the record's params over the page's once an approval is begun", () => {
    const { els, ctx } = page();
    ctx.renderApprove({ action: "owner.roles", target: "x", params: { keyHash, roles: ["read", "owners"], from: ["read"] } }, { target: "Ann", params: { keyHash, roles: ["read", "owners"], from: ["read", "entry"] }, owners: [], needed: 1 });
    const what = els["approve-what"].innerHTML;
    expect(what).to.include("<dt>Target</dt><dd>Ann</dd>").and.include("<dt>Adds</dt><dd>Owners</dd>").and.include("<dt>Takes away</dt><dd>Entry</dd>");
    expect(els["approve-diff"].hidden).to.equal(true);
  });

  it("names the node first in the Approve dialog, escaped and bounded, before and after the approval is begun", () => {
    const { els, ctx } = page();
    ctx.set({ info: { nodeName: "<img src=x>" + "y".repeat(100) } });
    ctx.renderApprove({ action: "owner.remove", target: "Bob", params: { keyHash } });
    const what = () => els["approve-what"].innerHTML;
    expect(what()).to.match(/^<dt>Node<\/dt><dd><strong>&lt;img src=x&gt;y+<\/strong><\/dd>/).and.not.include("<img").and.not.include("y".repeat(60));
    ctx.renderApprove({ action: "owner.remove", target: "Bob", params: { keyHash } }, { target: "Bob", node: "cd".repeat(32), params: {}, owners: [], needed: 1 });
    expect(what()).to.include("</strong> <span").and.include("cdcdcdcd…cdcdcd");
    ctx.set({ info: {} });
    ctx.renderApprove({ action: "owner.remove", target: "Bob", params: { keyHash } });
    expect(what()).to.not.include("<dt>Node</dt>");
  });

  it("shows the agent's errors at a claim as sentences, and says what to check when it cannot be reached", async () => {
    const { els, ctx } = page();
    ctx.$("claim-secret").value = "x";
    ctx.fetch = async () => ({ status: 403, json: async () => ({ error: "the claim code is not valid, or this node is already claimed" }) });
    await els["claim-go"].handlers.click();
    expect(els["pk-msg"].textContent).to.equal("The claim code is not valid, or this node is already claimed.");
    ctx.fetch = async () => { throw new TypeError("Failed to fetch"); };
    await els["claim-go"].handlers.click();
    expect(els["pk-msg"].textContent).to.match(/^The dashboard agent cannot be reached\. Check .*\.$/);
  });

  it("says at the field that a code is missing, goes to it, and takes that back as the code is typed", async () => {
    for (const [button, field, text] of [["claim-go", "claim-secret", "Enter the claim code from the install step."], ["invite-go", "invite-code", "Enter the invite code an owner gave you."]]) {
      const { els, ctx } = page();
      const asked: string[] = [];
      ctx.fetch = async (p: string) => (asked.push(p), { status: 403, json: async () => ({}) });
      let focused = 0;
      ctx.$(field).focus = () => focused++;
      await els[button].handlers.click();
      const said = () => [els[`${field}-err`].textContent, els[`${field}-err`].hidden, els[field]["aria-invalid"]];
      expect(said()).to.deep.equal([text, false, "true"]);
      expect([els["pk-msg"].textContent, focused, asked]).to.deep.equal(["", 1, []]);
      els[field].handlers.input();
      expect(said()).to.deep.equal(["", true, undefined]);
    }
  });

  it("takes an invite link from the address, and a malformed one as it is", () => {
    const ok = page("#invite=abc%2Bdef");
    expect(ok.els["invite-code"].value).to.equal("abc+def");
    expect(ok.replaced).to.deep.equal(["/"]);
    const bad = page("#invite=abc%E0%A4%A");
    expect(bad.els["invite-code"].value).to.equal("abc%E0%A4%A");
  });

  it("opens an invite link on joining, and the claim on claiming, with sign-in second", () => {
    const { els, ctx } = page("#invite=abc");
    ctx.signedOut = () => undefined;
    ctx.showLogin({ passkeys: true });
    expect(els["login-h"].textContent).to.equal("Join this node");
    expect([els["pk-signin-row"].hidden, els["signin-instead"].hidden, els["invite-go"].className]).to.deep.equal([true, false, "btn wide"]);
    els["signin-instead-go"].handlers.click();
    expect(els["login-h"].textContent).to.equal("Sign in");
    expect([els["pk-signin-row"].hidden, els["signin-instead"].hidden]).to.deep.equal([false, true]);
    ctx.showLogin({ passkeys: true, claimOpen: true });
    expect(els["login-h"].textContent).to.equal("Claim this node");
  });

  describe("Cancel in the Approve dialog", () => {
    const begun = { status: 200, body: { publicKey: { challenge: "AAAA" }, approval: { id: "ap_1", params: {}, owners: [], needed: 1 } } };
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const dialog = (get: (o: any) => Promise<any>) => {
      const p = page();
      const posts: string[] = [];
      p.ctx.fetch = async (route: string) => {
        posts.push(route);
        return { status: 200, json: async () => (route === "/o/approve/begin" ? begun.body : { approval: { id: "ap_1", state: "approved", needed: 1, owners: [] } }) };
      };
      p.ctx.navigator = { credentials: { get } };
      p.ctx.refreshApprovals = async () => undefined;
      p.ctx.signedGet = async () => ({ status: 401, body: {} });
      p.ctx.ownersApprovals = () => undefined;
      return { ...p, posts };
    };
    const cred = { id: "c", rawId: new ArrayBuffer(1), type: "public-key", response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1) } };

    it("ends the passkey prompt, and sends nothing when the passkey answers all the same", async () => {
      let signal: AbortSignal | undefined;
      let answer: (v: any) => void = () => undefined;
      const { els, ctx, posts } = dialog((o) => ((signal = o.signal), new Promise((r) => (answer = r))));
      const result = ctx.approveDialog({ action: "owner.invite", target: "x", params: {} });
      void els["approve-go"].handlers.click();
      await tick();
      els["approve-cancel"].handlers.click();
      expect(await result).to.equal(null);
      expect(signal!.aborted).to.equal(true);
      answer(cred);
      await tick();
      expect(posts).to.deep.equal(["/o/approve/begin"]);
      expect(els["approve"].open).to.equal(false);
    });

    it("takes back an approval that was sent and got no answer", async () => {
      const { els, ctx, posts } = dialog(async () => cred);
      const answer = ctx.fetch;
      ctx.fetch = (route: string) => (route === "/o/approve/finish" ? Promise.reject(new Error("network error")) : answer(route));
      const result = ctx.approveDialog({ action: "owner.invite", target: "x", params: {} });
      await els["approve-go"].handlers.click();
      expect(els["approve-msg"].textContent).to.equal("network error");
      // Trying again takes the first back before a new one is begun
      await els["approve-go"].handlers.click();
      els["approve-cancel"].handlers.click();
      expect(await result).to.equal(null);
      expect(posts).to.deep.equal(["/o/approve/begin", "/o/approve/cancel", "/o/approve/begin", "/o/approve/cancel"]);
    });

    it("cannot be pressed while the approval is recorded, and an approval already given is not lost", async () => {
      const { els, ctx, posts } = dialog(async () => cred);
      const result = ctx.approveDialog({ action: "owner.invite", target: "x", params: {} });
      const going = els["approve-go"].handlers.click();
      await tick();
      expect(els["approve-cancel"].disabled).to.equal(true);
      let kept = false;
      els["approve"].handlers.cancel({ preventDefault: () => (kept = true) });
      expect(kept).to.equal(true);
      await going;
      els["approve"].close();
      els["approve"].handlers.close();
      expect(await result).to.include({ id: "ap_1", state: "approved" });
      expect(posts).to.deep.equal(["/o/approve/begin", "/o/approve/finish"]);
    });
  });
});
