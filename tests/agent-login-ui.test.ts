import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const UI = path.join(__dirname, "../packages/agent/src/ui");

/** Runs the sign-in and approvals script with stand-ins for the page; esc and short are the page's own */
const page = (hash = "") => {
  const els: Record<string, any> = {};
  const el = (id: string) =>
    (els[id] = els[id] ?? { id, className: "", textContent: "", innerHTML: "", value: "", hidden: false, addEventListener: () => undefined, closest: () => ({ open: false }) });
  const replaced: string[] = [];
  const ctx: any = {
    $: el,
    document: { addEventListener: () => undefined },
    addEventListener: () => undefined,
    location: { hash, pathname: "/", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
    fetch: async () => ({ status: 401, json: async () => ({}) }),
  };
  vm.createContext(ctx);
  const app = fs.readFileSync(path.join(UI, "app.js"), "utf8");
  vm.runInContext(["const esc", "const short"].map((name) => app.split("\n").find((l) => l.startsWith(name))).join("\n") + "\nglobalThis.esc = esc; globalThis.short = short;", ctx);
  vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8") + "\nglobalThis.renderApprove = renderApprove;", ctx);
  return { els, ctx, replaced };
};

describe("Node agent sign-in page script", () => {
  const keyHash = "ab".repeat(32);

  it("shows a joining approver the owner change the node holds, escaped", () => {
    const { els, ctx } = page();
    ctx.renderApprove({ id: "x", action: "owner.roles", target: "<b>Ann</b>", params: { keyHash, roles: ["read", "approve"], from: ["read"] } });
    const what = els["approve-what"].innerHTML;
    expect(what).to.include("&lt;b&gt;Ann&lt;/b&gt;").and.not.include("<b>Ann</b>");
    expect(what).to.include("abababab…ababab").and.include(`title="${keyHash}"`);
    expect(what).to.include("<dt>Roles now</dt><dd>read</dd>").and.include("<dt>Roles after</dt><dd>read, approve</dd>");
    expect(els["approve-diff"].hidden).to.equal(true);

    ctx.renderApprove({ id: "y", action: "owner.invite", target: "phone", params: { roles: ["read", "update"], hours: 8 } });
    expect(els["approve-what"].innerHTML).to.include("<dt>Roles</dt><dd>read, update</dd>").and.include("<dt>Valid for</dt><dd>8 hours</dd>");

    ctx.renderApprove({ id: "z", action: "owner.remove", target: "Bob", params: { keyHash } });
    expect(els["approve-what"].innerHTML).to.include("<dt>Target</dt><dd>Bob</dd>").and.include("abababab…ababab").and.not.include("Roles");
  });

  it("takes the record's params over the page's once an approval is begun", () => {
    const { els, ctx } = page();
    ctx.renderApprove({ action: "owner.roles", target: "x", params: { keyHash, roles: ["read", "owners"], before: "View", after: "View, Owners" } }, { target: "Ann", params: { keyHash, roles: ["read", "owners"], from: ["read", "entry"] }, owners: [], needed: 1 });
    const what = els["approve-what"].innerHTML;
    expect(what).to.include("<dt>Target</dt><dd>Ann</dd>").and.include("<dt>Roles now</dt><dd>read, entry</dd>");
    expect(els["approve-diff"].hidden).to.equal(true);
  });

  it("takes an invite link from the address, and a malformed one as it is", () => {
    const ok = page("#invite=abc%2Bdef");
    expect(ok.els["invite-code"].value).to.equal("abc+def");
    expect(ok.replaced).to.deep.equal(["/"]);
    const bad = page("#invite=abc%E0%A4%A");
    expect(bad.els["invite-code"].value).to.equal("abc%E0%A4%A");
  });
});
