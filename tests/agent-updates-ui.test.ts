import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

/** Runs the Updates page script with stand-ins for the page, the server and the approval dialog */
const page = (href: string, answer: { status: number; body: any }) => {
  const posts: { route: string; body: any }[] = [];
  const dialogs: any[] = [];
  const els: Record<string, any> = {};
  const el = (id: string) => (els[id] = els[id] ?? { id, className: "", textContent: "", hidden: false, addEventListener: () => undefined });
  const ctx: any = {
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    location: { href },
    document: { addEventListener: () => undefined },
    $: el,
    view: "updates",
    postJson: async (route: string, body: any) => {
      posts.push({ route, body });
      return route === "/o/updates/link" ? answer : { status: 200, body: {} };
    },
    approveDialog: async (d: any) => {
      dialogs.push(d);
      return null;
    },
    getJson: async () => ({ status: 200, body: {} }),
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../packages/agent/src/ui/updates.js"), "utf8") + "\n;this.updateFlow = updateFlow; this.linkHash = linkHash;", ctx);
  return { ctx, posts, dialogs, els };
};

describe("Updates page: release links", () => {
  const sha = "AB".repeat(32);

  it("reads the sha256 from the fragment or the query, lower-cased", () => {
    const { ctx } = page("https://node/", { status: 200, body: {} });
    expect(ctx.linkHash(`https://node/?component=engine#sha256=${sha}`)).to.equal(sha.toLowerCase());
    expect(ctx.linkHash(`https://node/?sha256=${sha}`)).to.equal(sha.toLowerCase());
    expect(ctx.linkHash("https://node/")).to.equal(null);
  });

  it("shows a refusal and opens no approval when the link's checksum is not the signed release", async () => {
    const href = `https://node/?component=engine#sha256=${sha}`;
    const { ctx, posts, dialogs, els } = page(href, { status: 409, body: { error: "x", code: "URL_CHECKSUM" } });
    await ctx.updateFlow("engine", "update", href);
    expect(posts.map((p) => p.route)).to.deep.equal(["/o/updates/link"]);
    expect(posts[0].body).to.deep.equal({ url: href });
    expect(dialogs).to.have.length(0);
    expect(els["up-msg"].textContent).to.include("Refused");
  });

  it("passes the link's checksum into the approval it asks for", async () => {
    const href = `https://node/?component=engine#sha256=${sha}`;
    const body = { target: "t", version: "5.15.0", integrity: "sha512-x", from: "5.14.0", linkSha256: sha.toLowerCase() };
    const { ctx, dialogs } = page(href, { status: 200, body });
    await ctx.updateFlow("engine", "update", href);
    expect(dialogs).to.have.length(1);
    expect(dialogs[0].params).to.include({ component: "engine", version: "5.15.0", linkSha256: sha.toLowerCase() });
  });
});
