import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import * as http from "http";
import * as os from "os";
import { AGENT_DEFAULTS, HostAccess, loadAgentConfig } from "../packages/agent/src/config";
import { AgentServer, nodeName } from "../packages/agent/src/server";

const UI = path.join(__dirname, "../packages/agent/src/ui");

/** Runs a page script with stand-ins for the page elements and the agent */
const run = (file: string, extra: Record<string, any> = {}) => {
  const els: Record<string, any> = {};
  const el = (id: string) =>
    (els[id] = els[id] ?? { id, className: "", textContent: "", innerHTML: "", hidden: false, value: "", placeholder: "", dataset: {}, addEventListener: () => undefined, setAttribute: () => undefined, removeAttribute: () => undefined, focus: () => undefined, querySelector: () => null });
  const timers: any[] = [];
  const ctx: any = {
    URL,
    URLSearchParams,
    setTimeout: (f: any, ms: number) => (timers.push(ms), 0),
    clearTimeout: () => undefined,
    TextDecoder,
    AbortController,
    requestAnimationFrame: () => 0,
    location: { href: "https://node.example/", hash: "", pathname: "/", search: "" },
    addEventListener: () => undefined,
    document: { documentElement: { setAttribute: () => undefined }, addEventListener: () => undefined, querySelectorAll: () => [], querySelector: () => null, visibilityState: "visible" },
    $: el,
    esc: (v: any) => String(v ?? ""),
    short: (v: any) => String(v ?? ""),
    td: (l: string, h: string) => `<td>${h}</td>`,
    liveStop: () => undefined,
    updatesClose: () => undefined,
    updatesOpen: () => undefined,
    view: "updates",
    ...extra,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(UI, file), "utf8"), ctx);
  return { ctx, els, timers };
};

describe("Dashboard layout and messages", () => {
  const html = fs.readFileSync(path.join(UI, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(UI, "app.css"), "utf8");

  it("keeps the header to one row: the views, Refresh and a menu holding the theme and Sign out", () => {
    const header = html.slice(html.indexOf("<header>"), html.indexOf("</header>"));
    expect(header).to.include('id="tabs"');
    expect(header).to.match(/id="refresh"[^>]*aria-label="Refresh"/);
    expect(header).to.match(/id="menu-btn"[^>]*aria-haspopup="true"[^>]*aria-expanded="false"[^>]*aria-controls="menu"/);
    const menu = header.slice(header.indexOf('id="menu"'));
    expect(menu).to.include("data-theme-choice");
    expect(menu).to.include('id="signout"');
    expect(css).to.not.match(/header \{[^}]*flex-wrap: wrap/);
    // Touch targets
    expect(css).to.match(/\.btn \{[^}]*min-height: 44px/);
    expect(css).to.match(/\.tabs button \{[^}]*min-height: 44px/);
  });

  it("on a phone keeps a node's buttons on one line, and the approve button's text", () => {
    const phone = css.slice(css.lastIndexOf("@media (max-width: 700px)"));
    expect(phone).to.match(/#nb-rows td:last-child \{ display: block; \}/).and.match(/#approve-cancel, #approve-go \{ flex: 1 0 auto; \}/);
  });

  it("gives the search field its own clear button instead of the browser's, which sat over the text", () => {
    expect(html).to.match(/<span class="search grow"><input id="ex-q"/);
    expect(html).to.match(/id="ex-clear" aria-label="Clear the search"/);
    expect(css).to.include("::-webkit-search-cancel-button");
    expect(css).to.match(/\.search \.input \{[^}]*padding-right: 48px/);
  });

  it("does not show an empty database selector or an empty pill", () => {
    expect(html).to.match(/<select id="ex-db" class="input" hidden>/);
    expect(html).to.match(/id="up-log-chain" hidden/);
    expect(css).to.include(".tag:empty, .seg:empty { display: none; }");
  });

  describe("the Activeledger mark", () => {
    const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f: string) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

    it("replaces the placeholder square in the header, the sign-in card, the icon and the install wizard", () => {
      expect(html).to.match(/<div class="brand"><img class="logo" src="logo.png" alt=""/);
      expect(html).to.match(/class="login-mark" src="logo.png"/);
      expect(html).to.include('<link rel="icon" type="image/png" href="logo.png">');
      expect(html).to.include('<link rel="apple-touch-icon" href="logo.png">');
      expect(css).to.not.match(/\.logo \{[^}]*gradient/);
      const wizard = fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard/index.html"), "utf8");
      expect(wizard).to.include('src="../../assets/activeledger-mark.png"');
      expect(wizard).to.not.match(/\.logo \{[^}]*gradient/);
      expect(fs.existsSync(path.join(__dirname, "../docs/guide/assets/activeledger-mark.png"))).to.equal(true);
    });

    it("is served by the agent itself as a PNG, and the page names nothing outside it", async () => {
      // Every src and href in the page is a file of the agent's own, or a fragment
      for (const [, url] of html.matchAll(/(?:src|href)="([^"]*)"/g)) expect(url, url).to.match(/^(#|[a-z]+\.(png|css|js)$)/);
      expect(css).to.not.match(/url\(|@import/);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-ui-"));
      const agent = new AgentServer({ ...AGENT_DEFAULTS, enabled: true, port: 0, nodeDir: dir, node: "http://127.0.0.1:1" }, path.join(__dirname, "../packages/agent/src"), SEPARATE_USER);
      const port = ((await agent.listen()).address() as any).port;
      try {
        const res = await new Promise<http.IncomingMessage & { body: Buffer }>((resolve, reject) =>
          http.get({ host: "127.0.0.1", port, path: "/logo.png", headers: { host: `127.0.0.1:${port}` } }, (r) => {
            const chunks: Buffer[] = [];
            r.on("data", (c) => chunks.push(c));
            r.on("end", () => resolve(Object.assign(r, { body: Buffer.concat(chunks) })));
          }).on("error", reject)
        );
        expect(res.statusCode).to.equal(200);
        expect(res.headers["content-type"]).to.equal("image/png");
        expect(res.body.subarray(1, 4).toString()).to.equal("PNG");
        expect(String(res.headers["content-security-policy"])).to.include("img-src 'self' data:");
      } finally {
        await agent.close();
      }
    });
  });

  describe("the node's name", () => {
    it("is the one in the agent's config, or the host's name", () => {
      const host = "york-1.lan";
      expect(nodeName({ name: "York" }, host)).to.equal("York");
      for (const name of ["", "  "]) expect(nodeName({ name }, host)).to.equal(host);
      expect(nodeName({ name: "" }, "a\u202eb\n" + "x".repeat(100))).to.equal("ab" + "x".repeat(62));
      expect(nodeName({ name: "" }, "")).to.equal("node");
      expect(nodeName(AGENT_DEFAULTS)).to.be.a("string").and.not.equal("");
    });

    it("is refused in the config when it is not plain text of at most 64 characters", () => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-name-")), "agent.json");
      const load = (raw: any) => (fs.writeFileSync(file, JSON.stringify(raw)), loadAgentConfig(file).name);
      expect(load({})).to.equal("");
      for (const ok of ["York 1.a_b-c", "\u4e2d\u6587", "x".repeat(64), ""]) expect(load({ name: ok })).to.equal(ok);
      for (const bad of ["<b>York</b>", "a\nb", "a\u202eb", "x".repeat(65), 7, null, ["York"]]) expect(() => load({ name: bad }), JSON.stringify(bad)).to.throw(/name in .* must be at most 64/);
    });

    it("is shown as text in the header, the sign-in page and the browser's tab, bounded", () => {
      const els = [{ textContent: "Node", title: "" }, { textContent: "", title: "" }];
      const line = { hidden: true };
      const document: any = { title: "Activeledger Node", querySelectorAll: () => els, querySelector: (q: string) => (q === ".login-node" ? line : null) };
      const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
      const ctx: any = vm.createContext({ document });
      vm.runInContext(code.slice(code.indexOf("const showNodeName"), code.indexOf("const refresh = async")) + ";globalThis.show = showNodeName;", ctx);
      ctx.show("<b>York</b>");
      expect(els.map((e) => e.textContent)).to.deep.equal(["<b>York</b>", "<b>York</b>"]);
      expect(document.title).to.equal("<b>York</b> · Activeledger");
      ctx.show("\u{1F600}".repeat(100));
      expect([...els[0].textContent]).to.have.length(64);
      expect(line.hidden).to.equal(false);
      // Without a name nothing of the last one stays: it may be the host's, shown while signed in
      for (const none of [undefined, "", 5, {}]) {
        ctx.show("host-1");
        ctx.show(none);
        expect([els[0].textContent, els[0].title, document.title, line.hidden]).to.deep.equal(["Node", "", "Activeledger Node", true]);
      }
      expect(html).to.include('<p class="login-node" hidden>').and.include("<title>Activeledger Node</title>");
      expect(html.match(/class="node-name"/g)).to.have.length(2);
      expect(html.slice(html.indexOf('<section id="login"'), html.indexOf('<section id="setup"'))).to.include('class="node-name"');
      expect(css).to.match(/\.brand-name \.node-name \{[^}]*text-overflow: ellipsis/);
      expect(css).to.not.match(/\.brand-name \{ display: none/);
    });
  });

  it("links to guide pages that the guide has", () => {
    const mk = fs.readFileSync(path.join(__dirname, "../mkdocs.yml"), "utf8");
    const site = mk.match(/^site_url: (\S+)/m)![1];
    const pages = [...mk.matchAll(/: ([\w./-]+)\.md$/gm)].map((m) => `${site}${m[1].replace(/(^|\/)index$/, "$1")}`.replace(/\/?$/, "/"));
    const links = fs.readdirSync(UI).filter((f) => /\.(js|html)$/.test(f)).flatMap((f) => fs.readFileSync(path.join(UI, f), "utf8").match(/https:\/\/activeledger\.github\.io[^"'`\s]*/g) ?? []);
    expect(links).to.not.be.empty;
    for (const link of links) expect(pages, link).to.include(link);
    expect(css).to.match(/^a \{ color: var\(--accent\); \}/m);
  });

  it("uses the browser's modal dialogs, so keyboard focus stays in them, and keeps hidden labels in their table", () => {
    expect(html).to.match(/<dialog class="modal" id="approve"/).and.match(/<dialog class="drawer" id="drawer"/);
    expect(html).to.not.include("aria-modal");
    expect(css).to.match(/\.scroll \{[^}]*position: relative/);
  });

  describe("the header's status and the view in the address", () => {
    const app = (answer: () => any) => {
      const calls: string[] = [];
      const ctx: any = run("audithead.js", { localStorage: { getItem: () => null }, addEventListener: () => undefined, setInterval: () => 0, TextEncoder, view: "live" }).ctx;
      vm.runInContext(fs.readFileSync(path.join(UI, "app.js"), "utf8").replace("const $ =", "const unused =").replace("const esc =", "const unusedEsc =").replace("const short =", "const unusedShort =").replace("const td =", "const unusedTd =").replace("const signedGet =", "var signedGet =") + `
        ;sessionMode = true; Object.assign(globalThis, { poll, refresh, showStale, renderHeader });`, ctx);
      ctx.fetch = async (p: string) => {
        calls.push(p);
        const r = answer();
        return { status: r.status, json: async () => r.body };
      };
      return { ctx, calls };
    };
    const up = { up: true, status: 4, statusName: "stable", sentence: "The node is up.", quorum: { reached: true } };

    it("reads only the status on a tab other than Status, and shows a node that went down or a broken chain", async () => {
      let body: any = { ...up, chainBroken: false };
      const { ctx, calls } = app(() => ({ status: 200, body }));
      await ctx.poll();
      expect(calls).to.deep.equal(["/o/status"]);
      expect([ctx.$("pill").textContent, ctx.$("pill").className]).to.deep.equal(["Up · stable", "tag ok"]);
      expect(ctx.$("chain-warn").hidden).to.equal(true);
      body = { up: false, sentence: "The node does not answer.", chainBroken: true };
      await ctx.poll();
      expect([ctx.$("pill").textContent, ctx.$("pill").className]).to.deep.equal(["Down", "tag bad"]);
      expect(ctx.$("chain-warn").hidden).to.equal(false);
    });

    it("is amber without a quorum, and says how old the status is when it cannot be read", async () => {
      let status = 200;
      const { ctx } = app(() => ({ status, body: status === 200 ? { ...up, quorum: { reached: false } } : { error: "x" } }));
      await ctx.poll();
      expect(ctx.$("pill").className).to.equal("tag warn");
      status = 500;
      await ctx.poll();
      expect(ctx.$("pill").textContent).to.match(/^Last read \d+ s ago$/);
      expect(ctx.$("pill").className).to.equal("tag warn");
      expect(ctx.$("sentence").textContent).to.include("cannot be read now").and.include("The node is up.");
    });

    it("keeps the page of a signed-in owner when the agent cannot be read on Status, and signs out when it says so", async () => {
      const { ctx } = app(() => ({ status: 200, body: up }));
      let shown = "";
      Object.assign(ctx, { view: "status", authState: async () => { throw new Error("network"); }, showLogin: () => (shown = "login"), showSession: () => undefined, signedOut: () => undefined });
      await ctx.poll().catch(ctx.showStale);
      expect(shown).to.equal("");
      expect(ctx.$("pill").className).to.equal("tag warn");
      expect(ctx.$("sentence").textContent).to.include("cannot be read now");
      ctx.authState = async () => null;
      let failed = "";
      await ctx.refresh().catch((e: any) => (failed = e.message));
      expect([failed, shown]).to.deep.equal(["The agent cannot be read now.", ""]);
      Object.assign(ctx, { authState: async () => ({ passkeys: true, signedIn: false }) });
      vm.runInContext('agentId = "a"', ctx);
      ctx.indexedDB = { open: () => { const r: any = {}; setTimeout(() => { r.result = { transaction: () => ({ objectStore: () => ({ get: () => { const q: any = {}; setTimeout(() => q.onsuccess(), 0); return q; } }) }) }; r.onsuccess(); }, 0); return r; } };
      const name = { textContent: "host-1", title: "host-1" }, line = { hidden: false };
      ctx.document = { title: "host-1 · Activeledger", querySelectorAll: (q: string) => (q === ".node-name" ? [name] : []), querySelector: () => line };
      await ctx.refresh();
      expect(shown).to.equal("login");
      // The name shown while signed in is taken away
      expect([name.textContent, name.title, ctx.document.title, line.hidden]).to.deep.equal(["Node", "", "Activeledger Node", true]);
      // This browser's key signs in: the agent's signed answer gives the name, for the approval dialog too
      const state: any = { passkeys: true, signedIn: false, nodeName: "" };
      Object.assign(ctx, { authState: async () => state, signedIn: () => { throw new Error("far enough"); }, applyRoles: () => undefined });
      vm.runInContext('owner = { keyHash: "k" }; signedGet = async () => ({ status: 200, body: { nodeName: "host-1" } });', ctx);
      await ctx.refresh().catch(() => undefined);
      expect([name.textContent, ctx.document.title, state.nodeName]).to.deep.equal(["host-1", "host-1 · Activeledger", "host-1"]);
    });

    it("opens the view the address names, keeps it there, and leaves a release link alone", () => {
      const urls: string[] = [];
      const history = { pushState: (_a: any, _b: any, u: string) => urls.push(`push ${u}`), replaceState: (_a: any, _b: any, u: string) => urls.push(`replace ${u}`) };
      const views = (hash: string, link: string | null = null) => {
        const { ctx } = run("views.js", { history, linkHash: () => link, up: {}, location: { href: "", hash, pathname: "/", search: "" }, view: undefined, neighboursOpen: () => undefined, neighboursClose: () => undefined });
        return (code: string) => vm.runInContext(code, ctx);
      };
      const at = views("#updates");
      expect(at("view")).to.equal("updates");
      at('showView("neighbours")');
      at('showView("status", false)');
      expect(urls).to.deep.equal(["push /#neighbours", "replace /"]);
      expect(views("#invite=x")("view")).to.equal("status");
      views("#sha256=ab", "ab")('showView("entry")');
      expect(urls).to.have.length(2);
    });
  });

  it("copies with an answer, and selects the text when the browser refuses", async () => {
    const said: any[] = [];
    const spoken: any = {};
    const shown = { textContent: "short", title: "the full text" };
    const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
    const { ctx } = run("audithead.js", { navigator: { clipboard: { writeText: async () => undefined } }, document: { addEventListener: () => undefined, querySelector: () => ({}) }, getSelection: () => ({ selectAllChildren: (x: any) => said.push(x) }) });
    vm.runInContext(code.slice(code.indexOf("const copyText"), code.indexOf('document.addEventListener("click", (e) => {\n  const b = e.target.closest("[data-copy]")')) + ";globalThis.copyText = copyText;", ctx);
    const button: any = { textContent: "Copy", dataset: {}, closest: () => ({ querySelectorAll: () => [shown], querySelector: () => spoken }) };
    expect(await ctx.copyText("the full text", button)).to.equal(true);
    expect([button.textContent, spoken.textContent]).to.deep.equal(["Copied", "Copied"]);
    for (const id of ["approve", "drawer"]) expect(html).to.match(new RegExp(`<dialog[^>]*id="${id}"[^>]*>\\s*<p class="sr copy-msg" role="status">`));
    ctx.navigator = {};
    expect(await ctx.copyText("the full text", button)).to.equal(false);
    expect([button.textContent, shown.textContent, said[0], button.dataset.label]).to.deep.equal(["Text selected: copy it", "the full text", shown, "Copy"]);
  });

  describe("Updates without an updater", () => {
    it("says so in one line with a link to the guide, and hides the empty log", async () => {
      const { ctx, els } = run("updates.js", { signedGet: async () => ({ status: 200, body: { enabled: false, reason: "no updater is configured (agent config `updater`)" } }) });
      await vm.runInContext("updatesRefresh()", ctx);
      expect(els["up-log-card"].hidden).to.equal(true);
      expect(els["up-list"].innerHTML).to.include("No updater is set up for this node");
      expect(els["up-list"].innerHTML).to.include('href="https://activeledger.github.io/activeledger/dashboard/updates/"');
      expect(els["up-list"].innerHTML).to.not.include("`updater`");
    });
  });

  describe("Live and Explorer say why they show nothing", () => {
    const views = (extra: Record<string, any>) => run("views.js", { view: "live", ...extra });

    it("shows the reason the node's events cannot be read, and clears it when live", () => {
      const { ctx, els } = views({});
      vm.runInContext(`onLive({ type: "state", state: "reconnecting", reason: "the store at 127.0.0.1:5259 refused the agent's connection (ECONNREFUSED)" })`, ctx);
      expect(els["live-chip"].textContent).to.equal("Reconnecting…");
      expect(els["live-why"].hidden).to.equal(false);
      expect(els["live-why"].textContent).to.include("127.0.0.1:5259 refused");
      vm.runInContext(`onLive({ type: "state", state: "live" })`, ctx);
      expect(els["live-why"].hidden).to.equal(true);
    });

    it("says that Live polls in node mode, as a note rather than a warning", () => {
      const { ctx, els } = views({});
      vm.runInContext(`onLive({ type: "state", state: "live", note: "Live updates use polling in node mode: the agent asks the node for new rows every 2 s." })`, ctx);
      expect(els["live-chip"].textContent).to.equal("Live");
      expect(els["live-why"].hidden).to.equal(false);
      expect(els["live-why"].textContent).to.equal("Live updates use polling in node mode: the agent asks the node for new rows every 2 s.");
      expect(els["live-why"].className).to.equal("strip");
      vm.runInContext(`onLive({ type: "state", state: "reconnecting", reason: "the node's store view is off" })`, ctx);
      expect(els["live-why"].className).to.equal("strip warn");
    });

    it("stops asking when Live is not available with this agent's settings", async () => {
      const { ctx, els, timers } = views({
        signedFetch: async () => ({ status: 503, json: async () => ({ error: "Live is not available with this agent's settings", unavailable: true }) }),
      });
      els.tabs.hidden = false;
      await vm.runInContext('view = "live"; liveStart()', ctx);
      expect(els["live-chip"].textContent).to.equal("Not available");
      expect(els["live-why"].textContent).to.equal("Live is not available with this agent's settings");
      expect(timers).to.deep.equal([]);
    });

    it("says what failed, where, and what to set, when the store cannot be read", async () => {
      const { ctx, els } = views({
        view: "explorer",
        signedGet: async (p: string) =>
          p === "/o/db/_all_dbs"
            ? { status: 502, body: { error: "store not readable", detail: "the store at 127.0.0.1:5259 refused the agent's connection (ECONNREFUSED)", hint: 'set "storage": { "mode": "node" }' } }
            : { status: 200, body: {} },
      });
      await vm.runInContext("exOpen()", ctx);
      expect(els["ex-db"].hidden).to.equal(true);
      expect(els["ex-note"].textContent).to.equal(`The store cannot be read. The store at 127.0.0.1:5259 refused the agent's connection (ECONNREFUSED). set "storage": { "mode": "node" }`);
    });
  });
});
