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
    (els[id] = els[id] ?? { id, className: "", textContent: "", innerHTML: "", hidden: false, value: "", placeholder: "", dataset: {}, addEventListener: () => undefined, setAttribute: () => undefined, removeAttribute: () => undefined, focus: () => undefined, close: () => undefined, querySelector: () => null, querySelectorAll: () => [], cloneNode: () => ({}) });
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
    stamp: (v: any) => String(v),
    redraw: (id: string, html: string) => (el(id).innerHTML = html),
    short: (v: any) => String(v ?? ""),
    td: (l: string, h: string, c?: string) => `<td${c ? ` class="${c}"` : ""}>${h}</td>`,
    liveStop: () => undefined,
    updatesClose: () => undefined,
    updatesOpen: () => undefined,
    graphsOpen: () => undefined,
    graphsRefresh: async () => undefined,
    view: "updates",
    pageSession: 0,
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

  it("keeps the status and the buttons of the Approve dialog outside the part that scrolls", () => {
    const dialog = html.slice(html.indexOf('id="approve"'), html.indexOf("</dialog>"));
    const body = dialog.slice(dialog.indexOf('class="modal-body"'), dialog.indexOf('class="modal-foot"'));
    expect(body).to.include('id="approve-what"').and.include('id="approve-notes"').and.not.include('id="approve-msg"');
    expect(dialog.slice(dialog.indexOf('class="modal-foot"'))).to.include('id="approve-msg"').and.include('id="approve-cancel"');
    expect(css).to.match(/\.modal-body \{[^}]*overflow-y: auto/).and.match(/\.modal-foot \{ flex: none/);
  });

  it("hides what is marked hidden, keeps scrolled-to parts clear of the header, and follows the theme in form controls", () => {
    expect(css).to.include("[hidden] { display: none !important; }").and.match(/html \{ scroll-padding: 76px/);
    const wizard = fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard/index.html"), "utf8");
    for (const page of [css, wizard]) {
      expect(page).to.match(/:root \{\s*color-scheme: light; accent-color: var\(--accent\)/);
      expect(page.match(/color-scheme: dark;/g)).to.have.length(2);
    }
  });

  it("gives every entry of the audit log the same places on a narrow screen, and cuts no message about the chain or address in the release notes", () => {
    const narrow = css.slice(css.indexOf("table.early td { white-space: normal; }"), css.indexOf("/* Views: in the header row"));
    expect(narrow).to.match(/#audit tr \{ display: grid;/);
    for (const [cell, area] of [[3, "1 / 1"], [5, "1 / 2"], [4, "2 / 1 / auto / -1"], [2, "3 / 1"], [1, "3 / 2"]]) expect(narrow).to.include(`#audit td:nth-child(${cell}) { grid-area: ${area};`);
    expect(html).to.match(/<table class="stack early wrap">.*<tbody id="audit">/);
    expect(css).to.match(/#chain[^{]*\{ white-space: normal;/).and.match(/\.release \.notes \{[^}]*overflow-wrap: anywhere/).and.match(/\.drawer \.bar \{[^}]*position: sticky; top: 0;/);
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

  it("closes the header menu on a press outside, Escape and Tab out of it, and not when the browser itself loses focus", () => {
    const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
    const on: Record<string, any> = {}, els: Record<string, any> = {};
    const $ = (id: string) => (els[id] ??= { hidden: true, setAttribute: () => undefined, querySelector: () => null, focus: () => undefined, addEventListener: () => undefined });
    const ctx: any = vm.createContext({ $, document: { addEventListener: (t: string, f: any) => (on[t] = f) } });
    vm.runInContext(code.slice(code.indexOf("const menuOpen"), code.indexOf("// ---- small helpers")) + ";globalThis.menuOpen = menuOpen;", ctx);
    const inside = { closest: () => ({}) }, outside = { closest: () => null };
    const after = (type: string, event: any) => {
      ctx.menuOpen(true);
      on[type](event);
      return !els.menu.hidden;
    };
    for (const type of ["pointerdown", "click"]) expect([after(type, { target: inside }), after(type, { target: outside })], type).to.deep.equal([true, false]);
    expect(after("keydown", { key: "Escape" })).to.equal(false);
    expect([after("focusout", { relatedTarget: inside }), after("focusout", { relatedTarget: null }), after("focusout", { relatedTarget: outside })]).to.deep.equal([true, true, false]);
  });

  it("does not show an empty database selector or an empty pill", () => {
    expect(html).to.match(/<select id="ex-db" class="input" hidden>/);
    expect(html).to.match(/id="up-log-chain" hidden/);
    expect(css).to.include(".tag:empty, .field .tag:empty, .seg:empty { display: none; }");
  });

  describe("the Activeledger mark", () => {
    const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f: string) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

    it("replaces the placeholder square in the header, the sign-in card, the icon and the install wizard", () => {
      expect(html).to.match(/<div class="brand"><img class="logo" src="logo.png" alt=""/);
      expect(html).to.match(/class="login-mark" src="logo.png"/);
      expect(html).to.include('<link rel="icon" type="image/png" href="favicon.png">');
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
        for (const icon of ["/logo.png", "/favicon.png"]) {
          const res = await new Promise<http.IncomingMessage & { body: Buffer }>((resolve, reject) =>
            http.get({ host: "127.0.0.1", port, path: icon, headers: { host: `127.0.0.1:${port}` } }, (r) => {
              const chunks: Buffer[] = [];
              r.on("data", (c) => chunks.push(c));
              r.on("end", () => resolve(Object.assign(r, { body: Buffer.concat(chunks) })));
            }).on("error", reject)
          );
          expect(res.statusCode).to.equal(200);
          expect(res.headers["content-type"]).to.equal("image/png");
          expect(res.body.subarray(1, 4).toString()).to.equal("PNG");
          expect(String(res.headers["content-security-policy"])).to.include("img-src 'self' data:");
        }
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

  it("draws a list again only when it is different, and gives focus back to the same control", () => {
    const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
    let focused: string[] = [], writes = 0, html = "";
    const controls = (text: string) => [...text.matchAll(/<button data-(\w+)="(\w+)"( data-more)?>/g)].map(([, k, v, more]) => ({ id: "", dataset: { [k]: v, ...(more ? { more: "" } : {}) }, closest: (q: string) => (q === "#list *" ? controls(text).find((x) => x.dataset[k] === v) : null), focus: () => focused.push(v) }));
    const box = { cloneNode: () => ({}), get innerHTML() { return html; }, set innerHTML(v: string) { writes++; html = v; }, querySelectorAll: () => controls(html) };
    const ctx: any = vm.createContext({ $: () => box, document: { activeElement: null } });
    vm.runInContext(code.slice(code.indexOf("const controlKey"), code.indexOf("/** Copies `text`")) + ";globalThis.redraw = redraw;", ctx);
    ctx.redraw("list", '<button data-edit="a"><button data-edit="b">');
    expect([writes, focused]).to.deep.equal([1, []]);
    ctx.document.activeElement = controls(html)[1];
    ctx.redraw("list", '<button data-edit="a"><button data-edit="b">');
    expect([writes, focused]).to.deep.equal([1, []]);
    // Its other data may change; what it is for does not
    ctx.redraw("list", '<button data-edit="c"><button data-edit="b" data-more>');
    expect([writes, focused]).to.deep.equal([2, ["b"]]);
    ctx.redraw("list", '<button data-edit="c">');
    expect([writes, focused]).to.deep.equal([3, ["b"]]);
    // Cleared at sign-out: the same list is drawn for the next owner
    box.innerHTML = "";
    ctx.document.activeElement = null;
    ctx.redraw("list", '<button data-edit="c">');
    expect(html).to.include('data-edit="c"');
  });

  it("looks like the setup wizard, which has its own copy of the styles they share", async () => {
    const wizard = fs.readFileSync(path.join(__dirname, "../docs/guide/dashboard/wizard/index.html"), "utf8");
    const rule = (text: string, selector: string) => text.split("\n").find((l) => l.startsWith(`${selector} {`))?.replace(/^.*?\{/, "").split(";").map((d) => d.trim());
    const same = ['.seg', '.seg button', '.seg button[aria-pressed="true"]', ".btn", ".btn.ghost", ".btn.wide", ".strip", ".strip.bad", ".strip.warn", ".card h2", ".field", ".check input", "main"];
    for (const selector of same) for (const text of [css, wizard]) expect(rule(text, selector), selector).to.not.equal(undefined);
    for (const selector of same.filter((s) => s !== "main" && s !== ".check input")) expect(rule(wizard, selector), selector).to.deep.equal(rule(css, selector));
    for (const size of ["width: 20px", "height: 20px"]) for (const text of [css, wizard]) expect(rule(text, ".check input")).to.include(size);
    const colours = (text: string) => [...text.matchAll(/--(bg|panel|ink|muted|line|accent|accent-ink|soft|ok|warn|bad): (#\w+)/g)].map((m) => m[0]);
    expect(colours(wizard)).to.have.length(33).and.to.deep.equal(colours(css));
    const { withShared } = await import(path.join(__dirname, "../scripts/sync-wizard-css.mjs"));
    expect(wizard === withShared(css, wizard), "run npm run styles:sync").to.equal(true);
    expect(() => withShared(css, "no lines")).to.throw(/SHARED-BEGIN/);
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

  const app = (answer: () => any) => {
    const calls: string[] = [];
    const ctx: any = run("audithead.js", { localStorage: { getItem: () => null }, addEventListener: () => undefined, setInterval: () => 0, TextEncoder, view: "live", cvRender: () => undefined, cvClear: () => undefined, cvRefresh: async () => undefined, authInfo: null, logoutOwed: false }).ctx;
    vm.runInContext(fs.readFileSync(path.join(UI, "app.js"), "utf8").replace("const $ =", "const unused =").replace("const esc =", "const unusedEsc =").replace("const short =", "const unusedShort =").replace("const td =", "const unusedTd =").replace("const signedGet =", "var signedGet =") + `
      ;sessionMode = true; Object.assign(globalThis, { poll, refresh, showStale, renderHeader, render, auditAdd, statusClear, refreshApprovals: async () => void approvals.n++, approvals: { n: 0 }, auditLog });`, ctx);
    ctx.fetch = async (p: string) => {
      calls.push(p);
      const r = answer();
      return { status: r.status, json: async () => r.body };
    };
    return { ctx, calls };
  };
  const up = { up: true, status: 4, statusName: "stable", sentence: "The node is up.", quorum: { reached: true } };

  describe("the header's status and the view in the address", () => {
    it("reads only the status on a tab other than Status, and shows a node that went down or a broken chain", async () => {
      let body: any = { ...up, chainBroken: false };
      const { ctx, calls } = app(() => ({ status: 200, body }));
      await ctx.poll();
      expect(calls).to.deep.equal(["/o/status"]);
      expect(ctx.approvals.n).to.equal(1);
      expect([ctx.$("pill").textContent, ctx.$("pill").className]).to.deep.equal(["Up · stable", "tag ok"]);
      expect(ctx.$("chain-warn").hidden).to.equal(true);
      body = { up: false, sentence: "The node does not answer.", chainBroken: true };
      await ctx.poll();
      expect([ctx.$("pill").textContent, ctx.$("pill").className]).to.deep.equal(["Down", "tag bad"]);
      expect(ctx.$("chain-warn").hidden).to.equal(false);
    });

    it("reads the config again on the Network tab", async () => {
      const { ctx } = app(() => ({ status: 200, body: { ...up } }));
      let read = 0;
      ctx.cvRefresh = async () => void read++;
      await ctx.poll();
      expect(read).to.equal(0);
      ctx.view = "network";
      await ctx.poll();
      expect(read).to.equal(1);
      ctx.cvRefresh = async () => { throw new Error("not readable"); };
      await ctx.poll();
      expect(ctx.$("pill").textContent).to.equal("Up · stable");
    });

    it("is amber when a node that is home has no P2P connection, on the tile and in Connections too", async () => {
      const status = { ...up, homeUnconnected: 2, quorum: { home: 4, configured: 4, needed: 3, reached: true } };
      const { ctx } = app(() => ({ status: 200, body: status }));
      await ctx.poll();
      expect([ctx.$("pill").className, ctx.$("sentence").className]).to.deep.equal(["tag warn", "strip warn"]);
      ctx.render({ status, connections: { neighbours: [{ reference: "a", isHome: true, p2p: "disconnected", p2pDown: true }, { reference: "b", isHome: true, p2p: "disconnected", p2pDown: false }] }, logs: { source: "file", byLevel: {}, byCode: {}, patterns: { stuck: 0 } } });
      expect(ctx.$("tiles").innerHTML).to.include('class="tile warn"').and.include("2 without a P2P connection; 3 needed for consensus");
      // A connection that is down for a moment only is not marked
      expect(ctx.$("conn").innerHTML.match(/class="warn"/g)).to.have.length(1);
      expect(ctx.$("logs").innerHTML).to.include("<dt>Watched messages</dt><dd>none</dd>");
    });

    it("says what to check when the agent cannot be reached at the first load", async () => {
      const { ctx } = app(() => { throw new TypeError("Failed to fetch"); });
      ctx.$("tabs").hidden = true;
      Object.assign(ctx, { authState: async () => { throw new Error("x"); }, idb: async () => undefined });
      vm.runInContext("sessionMode = false", ctx);
      let said = "";
      await ctx.refresh().catch((e: any) => (said = e.message));
      expect(said).to.match(/^The dashboard agent cannot be reached\. Check /);
    });

    it("signs out when the session's time is over, also in a background tab or when the agent does not answer", async () => {
      const session = (left: number) => ({ expiresAt: new Date(Date.now() + 3600000).toISOString(), idleEndsAt: new Date(Date.now() + left).toISOString(), idleMinutes: 15 });
      const { ctx, calls } = app(() => ({ status: 200, body: up }));
      const did: string[] = [];
      Object.assign(ctx, { signedOut: () => did.push("signed out"), showLogin: () => did.push("login"), showSession: () => undefined });
      ctx.document = { ...ctx.document, visibilityState: "hidden" };
      ctx.authInfo = { session: session(60000) };
      ctx.authState = async () => { did.push("asked"); throw new Error("network"); };
      await ctx.poll();
      expect([did, calls]).to.deep.equal([[], []]);
      ctx.authInfo = { session: session(-1000) };
      await ctx.poll();
      expect(did).to.deep.equal(["asked", "signed out"]);
      // Kept open by the owner's use elsewhere: the agent says so
      did.length = 0;
      ctx.authState = async () => ({ signedIn: true });
      await ctx.poll();
      expect([did, calls]).to.deep.equal([[], []]);
    });

    it("is amber without a quorum, and says how old the status is when it cannot be read", async () => {
      let status = 200;
      const { ctx } = app(() => ({ status, body: status === 200 ? { ...up, quorum: { reached: false } } : { error: "x" } }));
      await ctx.poll();
      expect(ctx.$("pill").className).to.equal("tag warn");
      status = 500;
      await ctx.poll();
      expect(ctx.$("pill").textContent).to.match(/^\d+ s old$/);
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
        const { ctx } = run("views.js", { scrollTo: () => undefined, history, linkHash: () => link, up: {}, location: { href: "", hash, pathname: "/", search: "" }, view: undefined, neighboursOpen: () => undefined, neighboursClose: () => undefined });
        return (code: string) => vm.runInContext(code, ctx);
      };
      const at = views("#updates");
      expect(at("view")).to.equal("updates");
      at('showView("network")');
      at('showView("status", false)');
      expect(urls).to.deep.equal(["push /#network", "replace /"]);
      expect(views("#invite=x")("view")).to.equal("status");
      // Tabs of an earlier release
      for (const old of ["#entry", "#neighbours"]) expect(views(old)("view")).to.equal("network");
      views("#sha256=ab", "ab")('showView("owners")');
      expect(urls).to.have.length(2);
    });
  });

  describe("the menu of a phone", () => {
    /** views.js with the bar, the drawer and the header's menu as lists of children */
    const phone = () => {
      const all: Record<string, any> = {};
      const doc: any = { activeElement: null };
      const make = (id: string, over: any = {}): any => {
        const on: Record<string, any> = {}, attrs: Record<string, string> = {};
        const e: any = {
          id, attrs, hidden: false, open: false, dataset: {}, offsetWidth: 60, children: [], textContent: "", innerHTML: "", classList: { toggle: () => undefined },
          addEventListener: (t: string, f: any) => (on[t] = f),
          fire: (t: string, event: any = {}) => on[t]?.({ target: e, preventDefault: () => undefined, ...event }),
          setAttribute: (k: string, v: string) => (attrs[k] = v),
          removeAttribute: (k: string) => delete attrs[k],
          getBoundingClientRect: () => ({ left: 80 }),
          querySelector: () => null,
          focus: () => (doc.activeElement = e),
          closest: (q: string) => (q === "[data-view]" && e.dataset.view ? e : null),
          remove: () => { if (e.parent) e.parent.children = e.parent.children.filter((c: any) => c !== e); },
          append: (...more: any[]) => more.forEach((c) => { c.remove(); c.parent = e; e.children = [...e.children, c]; }),
          before: (...more: any[]) => more.forEach((c) => { c.remove(); c.parent = e.parent; e.parent.children = e.parent.children.flatMap((x: any) => (x === e ? [c, x] : [x])); }),
          showModal: () => { e.open = true; },
          // As the browser does it: focus goes back to what opened it, and the event comes after
          close: () => { if (e.open) { e.open = false; $("nav-menu").focus(); e.closed = true; } },
          ...over,
        };
        return e;
      };
      const $ = (id: string) => (all[id] ??= make(id));
      const views = ["status", "graphs", "live", "explorer", "network", "updates", "owners"].map((v) => make(`tab-${v}`, { dataset: { view: v } }));
      $("tabs").append(...views, $("nav-menu"));
      $("menu").append($("who"), $("theme"), $("signout"));
      const shown: string[] = [];
      const window: Record<string, any> = {};
      const { ctx } = run("views.js", {
        $, view: undefined, scrollTo: () => undefined, up: {}, linkHash: () => null, history: { pushState: () => undefined, replaceState: () => undefined },
        menuOpen: (open: boolean) => ($("menu").hidden = !open), addEventListener: (t: string, f: any) => (window[t] = f),
        neighboursOpen: () => shown.push("network"), neighboursClose: () => undefined,
        document: Object.assign(doc, {
          body: make("body"), visibilityState: "visible", addEventListener: () => undefined, querySelector: () => null,
          querySelectorAll: (q: string) => (q === "#tabs .in-menu" ? views.slice(3) : q === "[data-view]" ? views : q === "#tabs button" ? $("tabs").children : []),
        }),
      });
      const ids = (id: string) => $(id).children.map((c: any) => c.id);
      const settle = () => { if ($("nav-drawer").closed) { $("nav-drawer").closed = false; $("nav-drawer").fire("close"); } };
      const before = { tabs: ids("tabs"), menu: ids("menu") };
      return { $, ids, settle, window, views, doc, shown, before, js: (code: string) => vm.runInContext(code, ctx) };
    };

    it("has Status, Graphs, Live and Menu in the bar, and the rest in a modal drawer with a Close button", () => {
      const tabs = html.slice(html.indexOf('<nav class="tabs"'), html.indexOf("</nav>"));
      expect([...tabs.matchAll(/class="in-menu" data-view="(\w+)"/g)].map((m) => m[1])).to.deep.equal(["explorer", "network", "updates", "owners"]);
      expect(tabs).to.match(/id="nav-menu" aria-haspopup="dialog" aria-expanded="false" aria-controls="nav-drawer"/).and.include('id="menu-count" hidden');
      expect(html).to.match(/<dialog class="drawer nav-drawer" id="nav-drawer" aria-labelledby="nav-drawer-h">/);
      expect(html).to.match(/<button [^>]*id="nav-close">Close</);
      const phoneCss = css.slice(css.indexOf("/* The menu of a phone"));
      expect(css).to.match(/\.tabs #nav-menu, \.tabs #network-count \{ display: none; \}/);
      expect(phoneCss).to.match(/@media \(max-width: 700px\), \(max-width: 960px\) and \(max-height: 500px\) \{\s*\.tabs \.in-menu, \.tabs:not\(\[hidden\]\) ~ \.menu-wrap \{ display: none; \}/);
      // A phone on its side has the bar along the bottom too, up to the same width
      expect(css).to.match(/@media \(max-width: 900px\), \(max-width: 960px\) and \(max-height: 500px\) \{\s*html \{ scroll-padding-bottom: 80px; \}/);
      expect(css).to.match(/html:has\(#nav-drawer\[open\]\) \{ overflow: hidden; \}/).and.match(/\.nav-views button \{[^}]*min-height: 48px/);
      expect(css).to.match(/\.nav-drawer \{[^}]*env\(safe-area-inset-right\)/);
    });

    it("takes the other views and what the header's menu holds while it is open, and puts them back in their order", () => {
      const p = phone();
      p.$("nav-menu").fire("click");
      expect([p.$("nav-drawer").open, p.$("nav-menu").attrs["aria-expanded"]]).to.deep.equal([true, "true"]);
      expect(p.ids("nav-views")).to.deep.equal(["tab-explorer", "tab-network", "tab-updates", "tab-owners"]);
      expect([p.ids("nav-own"), p.ids("menu")]).to.deep.equal([["who", "theme", "signout"], []]);
      p.$("nav-close").fire("click");
      p.settle();
      expect([p.$("nav-drawer").open, p.$("nav-menu").attrs["aria-expanded"], p.doc.activeElement.id]).to.deep.equal([false, "false", "nav-menu"]);
      expect({ tabs: p.ids("tabs"), menu: p.ids("menu") }).to.deep.equal(p.before);
    });

    it("keeps what it holds when it is opened again before the browser says that it closed", () => {
      const p = phone();
      p.$("nav-menu").fire("click");
      p.$("nav-close").fire("click");
      p.$("nav-menu").fire("click");
      p.settle();
      expect([p.ids("nav-views").length, p.ids("menu").length, p.$("nav-menu").attrs["aria-expanded"]]).to.deep.equal([4, 0, "true"]);
      p.$("nav-close").fire("click");
      p.settle();
      expect({ tabs: p.ids("tabs"), menu: p.ids("menu") }).to.deep.equal(p.before);
    });

    it("closes on a press beside it, not on one in it, and gives Menu the focus when the browser had none to give back", () => {
      const p = phone();
      p.$("nav-menu").fire("click");
      p.$("nav-drawer").fire("click", { clientX: 200 });
      expect(p.$("nav-drawer").open).to.equal(true);
      p.$("nav-drawer").fire("click", { clientX: 20 });
      expect(p.$("nav-drawer").open).to.equal(false);
      p.doc.activeElement = p.doc.body;
      p.settle();
      expect(p.doc.activeElement.id).to.equal("nav-menu");
    });

    it("opens the view chosen in it, with focus there, and shows Menu as current only for a view it holds", () => {
      const p = phone();
      p.js('showView("status")');
      expect(p.$("nav-menu").attrs).to.not.have.property("aria-current");
      p.$("nav-menu").fire("click");
      p.$("nav-drawer").fire("click", { target: p.views[4], clientX: 200 });
      p.settle();
      expect([p.$("nav-drawer").open, p.shown, p.doc.activeElement.id]).to.deep.equal([false, ["network"], "network"]);
      expect([p.$("nav-menu").attrs["aria-current"], p.views[4].attrs["aria-current"]]).to.deep.equal(["true", "page"]);
      p.js('showView("live")');
      expect(p.$("nav-menu").attrs).to.not.have.property("aria-current");
    });

    it("closes at the end of the session and when the window grows past a phone, and stays open when the page reads the node again", () => {
      const p = phone();
      p.$("nav-menu").fire("click");
      p.js("signedIn()");
      p.window.resize();
      expect(p.$("nav-drawer").open).to.equal(true);
      p.$("nav-menu").offsetWidth = 0;
      p.window.resize();
      expect(p.$("nav-drawer").open).to.equal(false);
      p.settle();
      expect(p.doc.activeElement.id).to.equal("main");
      for (const f of ["neighboursClear", "ownersClear", "approvalsClear", "updatesClear", "graphsClear", "statusClear", "showNodeName"]) p.js(`globalThis.${f} = () => undefined`);
      p.js("globalThis.authInfo = null; globalThis.pageSession = 0");
      p.$("nav-menu").offsetWidth = 60;
      p.$("nav-menu").fire("click");
      p.js("signedOut()");
      expect(p.$("nav-drawer").open).to.equal(false);
    });

    it("moves the arrow keys along the buttons that are shown, Menu with them", () => {
      const p = phone();
      for (const v of p.views.slice(3)) v.offsetWidth = 0;
      p.views[2].focus();
      p.$("tabs").fire("keydown", { key: "ArrowRight" });
      expect(p.doc.activeElement.id).to.equal("nav-menu");
      p.$("tabs").fire("keydown", { key: "ArrowRight" });
      expect(p.doc.activeElement.id).to.equal("tab-status");
    });
  });

  describe("where things are", () => {
    const section = (id: string) => html.slice(html.indexOf(`<section id="${id}"`), html.indexOf("\n  </section>", html.indexOf(`<section id="${id}"`)));

    it("puts waiting approvals first on Status, and owners and the audit log on their own tab", () => {
      const dash = section("dash");
      expect(dash.indexOf('id="approvals-card"')).to.be.greaterThan(0).and.lessThan(dash.indexOf('id="tiles"'));
      for (const id of ["owners-card", "audit", "cfg", "nb-rows"]) expect(dash, id).to.not.include(`id="${id}"`);
      for (const id of ["owners-card", "audit"]) expect(section("owners"), id).to.include(`id="${id}"`);
      for (const id of ["nb-list-card", "nb-changes", "entry-copy", "cfg"]) expect(section("network"), id).to.include(`id="${id}"`);
      expect([...html.matchAll(/data-view="(\w+)"/g)].map((m) => m[1])).to.deep.equal(["status", "graphs", "live", "explorer", "network", "updates", "owners"]);
      // The warning about the log is over every tab
      expect(html.indexOf('id="audit-warn"')).to.be.lessThan(html.indexOf('<section id="login"'));
    });

    it("counts the open approvals on the Status tab, and on Menu only what it holds: the config changes counted on Network", async () => {
      const code = fs.readFileSync(path.join(UI, "login.js"), "utf8");
      const { ctx, els } = run("audithead.js", { window: {}, location: { hash: "" }, history: {}, signedGet: async () => ({ status: 200, body: { actions: [], approvals: ctx.list } }), ownersApprovals: () => undefined, sessionMode: true, nbRefresh: async () => undefined, nb: {}, authInfo: undefined });
      vm.runInContext(code + ";Object.assign(globalThis, { refreshApprovals, setRoles: (roles) => (authInfo = { session: { roles } }) });", ctx);
      const labels: Record<string, string> = {};
      for (const id of ["approvals-count", "menu-count", "network-count"]) ctx.$(id).setAttribute = (k: string, v: string) => (labels[`${id} ${k}`] = v);
      const counts = () => ["approvals-count", "menu-count", "network-count"].map((id) => (els[id].hidden ? null : els[id].textContent));
      const a = (id: string, state: string) => ({ id, state, action: "owner.invite", target: "x", owners: [], needed: 1, people: 0, applyAfter: "2020-01-01T00:00:00Z", expiresAt: "2030-01-01T00:00:00Z" });
      ctx.list = [a("1", "pending"), a("2", "approved"), a("3", "used")];
      await ctx.refreshApprovals();
      expect([els["approvals-count"].hidden, els["approvals-count"].textContent, els["approvals-card"].hidden]).to.deep.equal([false, 2, false]);
      expect(counts()).to.deep.equal([2, null, null]);
      ctx.list = [a("1", "pending"), { ...a("2", "approved"), action: "config.change" }];
      await ctx.refreshApprovals();
      // Without the config role Network does not show the change
      expect(counts()).to.deep.equal([2, null, null]);
      ctx.setRoles(["read", "config"]);
      await ctx.refreshApprovals();
      expect(counts()).to.deep.equal([2, 1, 1]);
      // Each says what it counts, as part of its button's name
      expect(labels).to.include({ "approvals-count aria-label": "2 waiting under Approvals", "menu-count aria-label": "1 config change waiting on Network", "network-count aria-label": "1 config change waiting" });
      expect(html.match(/<span class="badge" role="img" id="[\w-]+-count" hidden>/g)).to.have.length(3);
      ctx.list = [{ ...a("1", "pending"), action: "config.change" }, { ...a("2", "approved"), action: "config.change" }];
      await ctx.refreshApprovals();
      expect([counts(), labels["menu-count aria-label"]]).to.deep.equal([[2, 2, 2], "2 config changes waiting on Network"]);
      ctx.list = [];
      await ctx.refreshApprovals();
      expect(counts()).to.deep.equal([null, null, null]);
      expect([els["approvals-count"].hidden, els["approvals-card"].hidden]).to.deep.equal([true, true]);
    });

    it("has four main tiles, coloured only when something needs attention, and names this node in Connections", () => {
      const { ctx } = app(() => ({ status: 200, body: {} }));
      const show = (over: any = {}) => {
        ctx.render({
          status: { ...up, version: "5.21.0", build: 51360, quorum: { home: 4, configured: 4, needed: 3, reached: true }, ...over.status },
          resources: { disk: { freeBytes: 50, totalBytes: 100 } }, transactions: { counters: { lastHour: { committed: 3, failed: over.failed ?? 0, ...("refused" in over ? { refused: over.refused } : {}) } } }, logs: { source: "file", byLevel: { ERROR: over.errors ?? 0, FATAL: over.fatal }, firstAt: Date.now() - 3 * 86400000, lastErrorAt: over.errorAt, lastFatalAt: over.fatalAt },
          connections: { neighbours: [{ reference: "a".repeat(40), self: true, name: "<b>York</b>", address: "10.0.0.1:5260", isHome: true, version: "5.21.0" }, { reference: "b".repeat(40), isHome: true }] },
          config: { known: true, fingerprint: "ab12cd34", writtenAt: "2026-12-26T10:00:00Z", fields: {} },
        });
        return ctx.$("tiles").innerHTML;
      };
      const good = show();
      expect(good.match(/<li/g)).to.have.length(4);
      expect(good).to.not.match(/class="tile (ok|warn|bad)/);
      expect(show({ status: { quorum: { home: 3, configured: 4, needed: 3, reached: true } } })).to.include('class="tile warn"');
      expect(show({ status: { quorum: { home: 1, configured: 4, needed: 3, reached: false } }, errors: 2 }).match(/class="tile (bad|warn)"/g)).to.deep.equal(['class="tile bad"', 'class="tile warn"']);
      expect(show({ errors: 2, fatal: 1, errorAt: Date.now() - 60000, fatalAt: Date.now() - 60000 })).to.include('class="tile bad"').and.include(`Since ${new Date(Date.now() - 3 * 86400000).toLocaleDateString()}`).and.include("Last one 60 s ago");
      // Red is for a fatal error within the hour, not for one from before with an ordinary error since
      expect(show({ errors: 2, fatal: 1, errorAt: Date.now() - 60000, fatalAt: Date.now() - 2 * 3600000 })).to.include('class="tile warn"').and.not.include('class="tile bad"');
      // A fatal error with no time known, and nothing dated after it: it may be the last thing the node said
      expect(show({ fatal: 1 })).to.include('class="tile bad"').and.include("The last one has no time.");
      // Errors the log still holds from long before
      expect(show({ errors: 2, fatal: 1, errorAt: Date.now() - 2 * 3600000 })).to.include("Last one 2 h ago").and.not.match(/class="tile (ok|warn|bad)/);
      // Refused transactions are ordinary (a client's mistake), so they do not colour the tile
      expect(show({ refused: 2 })).to.include("2 refused by this node").and.not.match(/class="tile (ok|warn|bad)/);
      // A node from before the count was added
      expect(show()).to.include("Refused ones are not counted by this node's version");
      const rows = ctx.$("conn").innerHTML.split("<tr>");
      expect(rows[1]).to.include("this node").and.include("York").and.include("10.0.0.1:5260");
      expect(rows[2]).to.not.include("this node");
    });
  });

  describe("the audit log", () => {
    const entry = (seq: number, action = "owner.invite", time = "2026-01-02T03:04:05Z") => ({ seq, action, time, owner: { label: "Ann", keyHash: "ab".repeat(32) }, result: "ok" });

    it("asks without reads until they are asked for, names actions in words, and gives the date of another day", async () => {
      let body: any = { entries: [entry(5), entry(6, "own.kind"), entry(7, "login.ok", new Date().toISOString())], next: 5 };
      const { ctx, calls } = app(() => ({ status: 200, body }));
      const handlers: any = {};
      for (const id of ["audit-older", "audit-reads"]) ctx.$(id).addEventListener = (_t: string, f: any) => (handlers[id] = f);
      const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
      vm.runInContext(code.slice(code.indexOf('$("audit-older").addEventListener'), code.indexOf("/** At sign-out: nothing of the log")), ctx);
      ctx.auditAdd(body);
      const html = ctx.$("audit").innerHTML;
      expect(html).to.include("Invite made").and.include("own.kind").and.include("Signed in");
      expect(html).to.include(new Date("2026-01-02T03:04:05Z").toLocaleString());
      expect(ctx.$("audit-older").hidden).to.equal(false);
      body = { entries: [], next: 3 };
      await handlers["audit-older"]();
      expect(calls.pop()).to.equal("/o/audit?limit=100&events=1&before=5");
      expect(ctx.$("audit-msg").textContent).to.include("Only reads");
      body = { entries: [entry(1), entry(2)], next: null };
      await handlers["audit-older"]();
      expect(calls.pop()).to.equal("/o/audit?limit=100&events=1&before=3");
      expect([...ctx.auditLog.rows.keys()].sort()).to.deep.equal([1, 2, 5, 6, 7]);
      expect(ctx.$("audit-older").hidden).to.equal(true);
      // A refresh keeps the older pages; a log that started again does not
      ctx.auditAdd({ entries: [entry(7), entry(8)], next: 7 });
      expect([ctx.auditLog.rows.size, ctx.auditLog.next]).to.deep.equal([6, null]);
      ctx.auditAdd({ entries: [entry(1)], next: null });
      expect([...ctx.auditLog.rows.keys()]).to.deep.equal([1]);
      body = { entries: [{ ...entry(9, "read"), request: { path: "/o/status" } }], next: null };
      await handlers["audit-reads"]();
      expect(calls.pop()).to.equal("/o/audit?limit=100");
      expect([...ctx.auditLog.rows.keys()]).to.deep.equal([9]);
      // More was written since than the latest page holds: Older goes on from that page, over the gap
      ctx.auditAdd({ entries: [entry(30), entry(31)], next: 30 });
      expect([[...ctx.auditLog.rows.keys()], ctx.auditLog.next, ctx.$("audit-older").hidden]).to.deep.equal([[30, 31], 30, false]);
      // Nothing between (the page begins at the entry after the last held), or only reads in the latest: what is shown stays
      ctx.auditAdd({ entries: [entry(32)], next: 32 });
      ctx.auditAdd({ entries: [], next: 20 });
      expect([[...ctx.auditLog.rows.keys()], ctx.auditLog.next]).to.deep.equal([[30, 31, 32], 30]);
      ctx.auditAdd({ entries: [], next: 600 });
      expect([ctx.auditLog.rows.size, ctx.auditLog.next]).to.deep.equal([0, 600]);
      ctx.statusClear();
      expect([ctx.auditLog.rows.size, ctx.$("audit").innerHTML, ctx.$("conn").innerHTML]).to.deep.equal([0, "", ""]);
    });
  });

  it("words the audit log, and folds only the same thing again straight after itself", () => {
    const { ctx } = app(() => ({ status: 200, body: {} }));
    vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8").replace(/^takeInviteLink\(\);$/m, ""), Object.assign(ctx, { window: {}, nb: {}, short: (v: string) => v.slice(0, 4) }));
    const at = (min: number) => new Date(Date.parse("2026-01-02T03:00:00Z") + min * 60000).toISOString();
    const ann = { label: "Ann", keyHash: "ab" };
    const watched = (seq: number) => ({ seq, time: at(seq), owner: ann, action: "live.watch", request: { method: "GET", path: "/o/live?x=1" }, result: 200 });
    const invite = (seq: number, id: string) => ({ seq, time: at(seq), owner: ann, action: "approval.grant", result: "approved", approval: { id, action: "owner.invite", target: "Sam's phone" } });
    const agent = { label: "agent", keyHash: null };
    ctx.auditAdd({ next: null, entries: [
      { seq: 1, time: at(1), owner: agent, action: "owners.unreadable", result: "no owners pinned", detail: "missing" },
      { seq: 2, time: at(2), owner: agent, action: "owners.unreadable", result: "no owners pinned", detail: "not JSON" },
      watched(3), watched(4), watched(5), invite(6, "a"), invite(7, "b"), watched(8),
      { seq: 9, time: at(9), owner: ann, action: "config.propose", result: "draft", detail: `cc_1 ${"0123456789abcdef".repeat(4)}: neighbour.add 1` },
      { seq: 10, time: at(10), owner: ann, action: "entry.copy", request: { path: "/o/entry" }, result: 404 },
      { seq: 11, time: at(11), owner: agent, action: "owner.add", result: "ok", subject: { label: "<Raj>", keyHash: "cd" } },
    ] });
    const rows = ctx.$("audit").innerHTML.split("<tr").slice(1);
    expect(rows).to.have.length(9);
    expect(rows[0]).to.include("Owner added").and.include("<Raj>").and.include("OK");
    expect(rows[1]).to.include("This node's entry").and.include("Not found (404)");
    expect(rows[2]).to.include("cc_1 0123: neighbour.add 1").and.include("Draft").and.include('data-audit="9"');
    expect(rows[3]).to.include("Watched Live").and.include(">Live<").and.not.include("×");
    // Two approvals, not one twice
    for (const i of [4, 5]) expect(rows[i]).to.include("Invite owner: Sam's phone").and.not.include("×");
    expect(rows[6]).to.include("×3").and.include(new Date(at(5)).toLocaleString()).and.include(`first ${new Date(at(3)).toLocaleString()}`);
    expect(rows[7]).to.include("Owners file not readable").and.include("not JSON");
    expect(rows[8]).to.include("Owners file not there").and.not.include(">missing<");
  });

  describe("the audit log's rows", () => {
    /** The rows of these entries, newest first, and what a press on one opens */
    const audit = (entries: any[]) => {
      const { ctx } = app(() => ({ status: 200, body: {} }));
      vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8").replace(/^takeInviteLink\(\);$/m, ""), Object.assign(ctx, { window: {}, nb: {} }));
      let press: any;
      const opened: any[] = [];
      ctx.openDrawer = (...a: any[]) => opened.push(a);
      const el = ctx.$("audit");
      el.addEventListener = (_: string, f: any) => (press = f);
      const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
      vm.runInContext(code.slice(code.indexOf('$("audit").addEventListener'), code.indexOf('$("audit-older").addEventListener')), ctx);
      ctx.auditAdd({ next: null, entries: entries.map((e, i) => ({ seq: i + 1, time: new Date(Date.parse("2026-01-02T03:00:00Z") + i * 60000).toISOString(), prev: `p${i}`, hash: `h${i}`, ...e })) });
      return { rows: el.innerHTML.split("<tr").slice(1) as string[], press: (seq: string) => (press({ target: { closest: () => ({ dataset: { audit: seq } }) } }), opened.pop()) };
    };
    const refused = { owner: { keyHash: null }, action: "login.failed", request: { method: "POST", path: "/o/login/finish" }, result: 401, detail: "wrong passkey", client: { address: "192.0.2.1", newAddress: false } };

    it("folds entries that are the same in all but their time and place, and says where each came from", () => {
      const { rows } = audit([refused, refused, { ...refused, client: { address: "192.0.2.2", newAddress: true } }]);
      expect(rows).to.have.length(2);
      expect(rows[0]).to.include("from 192.0.2.2 (new address)").and.not.include("×");
      expect(rows[1]).to.include("from 192.0.2.1").and.include("×2").and.not.include("new address");
    });

    it("keeps entries apart that differ in any other part", () => {
      for (const over of [
        { client: { address: "192.0.2.1", newAddress: true } },
        { owner: { keyHash: null, claimed: true } },
        { request: { method: "GET", path: "/o/login/finish" } },
        { summary: { notLogged: { x: 1 } } },
      ]) expect(audit([refused, { ...refused, ...over }]).rows, JSON.stringify(over)).to.have.length(2);
    });

    it("says a count of refusals as a count, not as an HTTP status", () => {
      const { rows } = audit([
        { owner: { keyHash: null }, action: "refused", result: 403, detail: "403 refusals not logged" },
        { owner: { keyHash: null }, action: "refused.summary", result: 200, detail: "200 refusals or failures not logged in full" },
        { ...refused, action: "refused", result: 403 },
      ]);
      expect(rows[0]).to.include("Not allowed (403)");
      expect(rows[1]).to.include("200 times").and.not.include(">OK<");
      expect(rows[2]).to.include("403 times").and.not.include("Not allowed");
    });

    it("keeps keyboard focus on the button that had it when the list is drawn again, and after the entry it opened is closed", () => {
      const { ctx } = app(() => ({ status: 200, body: {} }));
      vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8").replace(/^takeInviteLink\(\);$/m, ""), Object.assign(ctx, { window: {}, nb: {}, openDrawer: () => undefined }));
      const on: any = {};
      for (const id of ["audit", "drawer"]) ctx.$(id).addEventListener = (type: string, f: any) => (on[`${id} ${type}`] = f);
      const code = fs.readFileSync(path.join(UI, "app.js"), "utf8");
      vm.runInContext(code.slice(code.indexOf('$("audit").addEventListener'), code.indexOf('$("audit-older").addEventListener')), ctx);
      const body = {};
      const button = (seq: number) => ({ dataset: { audit: String(seq) }, closest: () => button(seq) });
      let focused: string[] = [];
      ctx.document.body = body;
      ctx.$("audit").querySelector = (q: string) => {
        const seq = /data-audit="(\d+)"/.exec(q)?.[1];
        return ctx.$("audit").innerHTML.includes(`data-audit="${seq}"`) ? { focus: () => focused.push(seq!) } : null;
      };
      const entry = (seq: number, action = "logout") => ({ seq, action, time: "2026-01-02T03:04:05Z", owner: { keyHash: null }, result: "ok" });
      const draw = (active: any, ...entries: any[]) => {
        ctx.document.activeElement = active;
        focused = [];
        ctx.auditAdd({ next: null, entries });
        return focused;
      };
      expect(draw(body, entry(1, "start"), entry(2))).to.deep.equal([]);
      expect(draw(button(1), entry(3, "start"))).to.deep.equal(["1"]);
      // The same thing again joins the row, whose button is now the newer entry's
      expect(draw(button(3), entry(4, "start"))).to.deep.equal(["4"]);
      expect(draw({}, entry(5))).to.deep.equal([]);
      // Opened, drawn again behind the dialog, closed: the browser has no button left to go back to
      on["audit click"]({ target: button(4) });
      expect(draw({}, entry(6))).to.deep.equal([]);
      on["drawer close"]();
      expect(focused).to.deep.equal(["4"]);
      on["drawer close"]();
      expect(focused).to.deep.equal(["4"]);
    });

    it("folds an entry with a hidden address only when the agent says that it repeats the one before it, over pages and refreshes", () => {
      const hidden = { ...refused, client: { address: "192.0.x.x" } };
      const { rows, press } = audit([{ ...hidden, repeat: false }, { ...hidden, repeat: true }, { ...hidden, repeat: false }, { ...hidden, repeat: true }]);
      expect(rows).to.have.length(2);
      for (const row of rows) expect(row).to.include("×2");
      expect(press("2")[2]).to.include("192.0.x.x").and.not.include("repeat");
      const { ctx } = app(() => ({ status: 200, body: {} }));
      vm.runInContext(fs.readFileSync(path.join(UI, "login.js"), "utf8").replace(/^takeInviteLink\(\);$/m, ""), Object.assign(ctx, { window: {}, nb: {} }));
      const entry = (seq: number, repeat: boolean) => ({ ...hidden, seq, time: new Date(Date.parse("2026-01-02T03:00:00Z") + seq * 60000).toISOString(), repeat });
      const shown = () => ctx.$("audit").innerHTML.split("<tr").slice(1).map((r: string) => `${/data-audit="(\d+)"/.exec(r)![1]}${/×\d+/.exec(r)?.[0] ?? ""}`);
      ctx.auditAdd({ next: 4, entries: [entry(4, true), entry(5, true)] });
      expect(shown()).to.deep.equal(["5×2"]);
      ctx.auditAdd({ next: null, entries: [entry(1, false), entry(2, false), { ...entry(3, true), action: "read", repeat: undefined }] }, true);
      expect(shown().filter((x: string) => x !== "3")).to.deep.equal(["5×3", "1"]);
      ctx.auditAdd({ next: 5, entries: [entry(5, true), entry(6, true), entry(7, false)] });
      expect(shown().filter((x: string) => x !== "3")).to.deep.equal(["7", "6×4", "1"]);
    });

    it("opens the entries of a row as they were written, from a button", () => {
      const { rows, press } = audit([refused, refused, { ...refused, detail: "ab".repeat(32) }]);
      expect(rows[1]).to.match(/<button type="button" class="link" data-audit="2"/);
      const [title, , text] = press("2");
      expect(title).to.equal("Sign-in failed");
      expect(text.match(/"seq": \d/g)).to.deep.equal(['"seq": 2', '"seq": 1']);
      expect(text).to.include('"hash": "h1"').and.include('"action": "login.failed"').and.include('"path": "/o/login/finish"');
      expect(press("3")[2]).to.include("ab".repeat(32));
      expect(press("9")).to.equal(undefined);
    });
  });

  describe("at sign-out", () => {
    /** Every page script together, with an element for each id of the page */
    const whole = () => {
      const { ctx, els } = run("audithead.js", { localStorage: { getItem: () => null }, setInterval: () => 0, TextEncoder, history: { replaceState: () => undefined }, window: {}, AbortSignal });
      const name = { textContent: "", title: "" };
      ctx.document.title = "";
      ctx.document.querySelectorAll = (q: string) => (q === ".node-name" ? [name] : []);
      ctx.document.querySelector = (q: string) => (q === ".login-node" ? { hidden: false } : null);
      const known = new Set([...html.matchAll(/ id="([\w-]+)"/g)].map((m) => m[1]));
      ctx.document.getElementById = (id: string) => {
        expect(known.has(id), id).to.equal(true);
        if (els[id]) return els[id];
        const on: Record<string, any> = {};
        let text = "";
        // One content, read and written as text or as HTML
        const e: any = { id, className: "", hidden: false, value: "", dataset: {}, open: false, classList: { toggle: () => undefined }, addEventListener: (t: string, f: any) => (on[t] = f), click: () => on.click?.({ target: e }), setAttribute: () => undefined, removeAttribute: () => undefined, focus: () => undefined, close: () => undefined, showModal: () => undefined, cloneNode: () => ({}), querySelector: () => null, querySelectorAll: () => [], closest: () => ({}) };
        for (const k of ["textContent", "innerHTML"]) Object.defineProperty(e, k, { get: () => text, set: (v) => (text = String(v)) });
        return (els[id] = e);
      };
      delete ctx.$; delete ctx.esc; delete ctx.short; delete ctx.td; delete ctx.liveStop; delete ctx.updatesClose; delete ctx.updatesOpen; delete ctx.graphsOpen; delete ctx.graphsRefresh; delete ctx.view; delete ctx.pageSession;
      for (const f of ["app", "config", "login", "views", "updates", "owners", "neighbours", "graphs"]) vm.runInContext(fs.readFileSync(path.join(UI, `${f}.js`), "utf8"), ctx);
      return { ctx, els, name, js: (code: string) => vm.runInContext(code, ctx) };
    };

    it("leaves nothing read from the node in any element the page fills", () => {
      const { ctx, els, js, name } = whole();
      js('sessionMode = true; authInfo = { session: { label: "Ann" } }; showNodeName("from the node")');
      expect([name.textContent, name.title, ctx.document.title]).to.deep.equal(["from the node", "from the node", "from the node · Activeledger"]);
      // Empty in the page as it comes, so filled by a script; the rest is fixed text
      const filled = [...html.matchAll(/<(\w+)[^>]*? id="([\w-]+)"[^>]*>(?=(<\/\1>)?)/g)].filter((m) => m[3] || ["input", "textarea"].includes(m[1])).map((m) => ({ id: m[2], prop: ["input", "textarea"].includes(m[1]) ? "value" : "textContent" }));
      expect(filled.map((x) => x.id)).to.include.members(["ex-rows", "ex-q", "live-tree", "audit", "owners-list", "nb-rows", "cv-rows", "approvals", "tiles", "drawer-body", "up-list", "entry-out", "graphs-ledger", "graphs-host", "status-graphs", "graphs-rows"]);
      for (const id of ["sentence", "pill", "who", "drawer-h", "approve-h"]) filled.push({ id, prop: "textContent" });
      for (const { id, prop } of filled) ctx.document.getElementById(id)[prop] = "from the node";
      js('ex.dbs = ["a"]; ex.rows = [{ id: "x" }]; live.trees.set("u", {}); up.data = {}; gr.data[1] = {}; statusText = "from the node"; signedOut()');
      js("drawLive()");
      // This browser's own key, what is typed to sign in, and the agent's answer to it
      const own = ["key-pem", "key-hash", "key-err", "claim-secret", "claim-secret-err", "claim-label", "invite-code", "invite-code-err", "pk-msg", "pk-wait-text"];
      // Only ever hold the page's own buttons, moved there while the drawer is open
      own.push("nav-views", "nav-own");
      const kept = filled.filter(({ id, prop }) => !own.includes(id) && els[id][prop].includes("from the node"));
      expect(kept.map((x) => x.id)).to.deep.equal([]);
      expect([name.textContent, name.title, ctx.document.title, js("authInfo.session")]).to.deep.equal(["Node", "", "Activeledger Node", null]);
      expect(js("[ex.dbs, ex.rows.length, live.trees.size, up.data, Object.keys(gr.data).length, statusText, pageSession]")).to.deep.equal([null, 0, 0, null, 0, "", 1]);
    });

    /** A fetch that settles only when its time limit ends it */
    const silent = (ctx: any) => {
      const limits: number[] = [];
      const asked: string[] = [];
      let end: any;
      ctx.AbortSignal = { timeout: (ms: number) => (limits.push(ms), { onend: (f: any) => (end = f) }) };
      ctx.fetch = (p: string, init: any) => (asked.push(p), new Promise((_, reject) => init.signal?.onend(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })))));
      const tick = () => new Promise((r) => setTimeout(r, 1));
      return { limits, asked, tick, timeUp: async () => { end(); await tick(); } };
    };
    const signedInPage = (js: any, els: any) => {
      js('sessionMode = true; agentId = "a"; authInfo = { signedIn: true, session: { label: "Ann", roles: ["read"] } }; showNodeName("host-1"); $("tabs").hidden = false; $("setup").hidden = $("login").hidden = true; $("tiles").innerHTML = "from the node"');
      expect(els.tiles.innerHTML).to.equal("from the node");
    };

    it("clears the page at once on Sign out when the agent never answers, says the session may stay open, and ends it at the next refresh", async () => {
      const { ctx, els, js, name } = whole();
      signedInPage(js, els);
      const { limits, asked, tick, timeUp } = silent(ctx);
      els.signout.click();
      expect([els.tiles.innerHTML, els.tabs.hidden, name.textContent, ctx.document.title]).to.deep.equal(["", true, "Node", "Activeledger Node"]);
      await tick();
      expect([asked, limits]).to.deep.equal([["/o/auth/logout"], [8000]]);
      await timeUp();
      expect(els.sentence.textContent).to.include("the session on the node may stay open until it expires");
      expect([els.setup.hidden, els.login.hidden, asked.length]).to.deep.equal([true, true, 1]);
      // Refresh does not open the page with that session: it is ended first
      asked.length = 0;
      let open = true;
      ctx.fetch = async (p: string) => {
        asked.push(p);
        if (p === "/o/auth/logout") open = false;
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ passkeys: true, signedIn: open, nodeName: "York node" }) };
      };
      ctx.indexedDB = { open: () => { const r: any = {}; setTimeout(() => { r.result = { transaction: () => ({ objectStore: () => ({ get: () => { const q: any = {}; setTimeout(() => q.onsuccess(), 0); return q; } }) }) }; r.onsuccess(); }, 0); return r; } };
      await js("refresh()");
      expect(asked).to.deep.equal(["/o/auth/logout", "/o/auth/state"]);
      expect([els.tabs.hidden, els.login.hidden, name.textContent]).to.deep.equal([true, false, "York node"]);
    });

    it("clears the page when the session's time is over and the agent never answers, within a time limit", async () => {
      const { ctx, els, js, name } = whole();
      signedInPage(js, els);
      js("Object.assign(authInfo.session, { expiresAt: new Date(Date.now() - 1000).toISOString(), idleEndsAt: new Date(Date.now() - 1000).toISOString(), idleMinutes: 15 })");
      const { limits, asked, tick, timeUp } = silent(ctx);
      const polled = js("poll()");
      await tick();
      expect([asked, limits]).to.deep.equal([["/o/auth/state"], [8000]]);
      await timeUp();
      await polled;
      expect([els.tiles.innerHTML, els.tabs.hidden, name.textContent, name.title, ctx.document.title]).to.deep.equal(["", true, "Node", "", "Activeledger Node"]);
      // Refresh says that the agent cannot be reached, and does not offer to set up a browser key
      const again = js("refresh().catch(refreshFailed)");
      await tick();
      await timeUp();
      await again;
      expect(els.sentence.textContent).to.match(/^The dashboard agent cannot be reached\. Check /);
      expect(els.setup.hidden).to.equal(true);
    });

    it("does not show an answer that was still on its way", async () => {
      const { els, js, ctx } = whole();
      const waiting: any[] = [];
      ctx.fetch = () => new Promise((resolve) => waiting.push(resolve));
      js('sessionMode = true; view = "explorer"; ex.db = "a"; authInfo = { session: { roles: ["read", "owners", "config"] } };');
      const late = js("Promise.all([exOpen(), exLoad(), updatesRefresh(), refreshApprovals(), refreshOwners(), cvRefresh(), nbRefresh()])");
      const secret = "from the node";
      js("signedOut()");
      while (waiting.length) {
        waiting.shift()({ status: 200, json: async () => [secret] });
        await new Promise((r) => setTimeout(r, 1));
      }
      await late;
      expect(Object.values(els).filter((e: any) => e.textContent.includes(secret))).to.deep.equal([]);
      expect(["ex-rows", "up-list", "approvals", "owners-list", "nb-rows"].map((id) => els[id].innerHTML)).to.deep.equal(["", "", "", "", ""]);
    });
  });

  it("shows each passkey of an owner with the command for the host, escaped", () => {
    const { ctx, els } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, nb: {}, sessionMode: true, hasRole: () => true });
    const nbCode = fs.readFileSync(path.join(UI, "neighbours.js"), "utf8");
    ctx.esc = (v: any) => String(v ?? "").replace(/</g, "&lt;");
    vm.runInContext(nbCode.slice(nbCode.indexOf("const shellText"), nbCode.indexOf("/** The command for the host */")) + fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";Object.assign(globalThis, { owners, openEditor, ownersClear });", ctx);
    const o = { label: "Ann", keyHash: "k", roles: [], credentials: [{ id: "-abc_DEF", publicKeyHash: "cd".repeat(32), created: "2026-01-02T03:04:05Z", lastUsed: null }, { id: "<img>", publicKeyHash: "x", created: null, lastUsed: null }] };
    ctx.owners.data = { owners: [o], passkeysCopy: "/srv/my node/passkeys.json" };
    ctx.openEditor("k");
    const html = els["owner-edit-keys"].innerHTML;
    expect(html).to.include("activeagent approver-pin --passkeys '/srv/my node/passkeys.json' --credential -abc_DEF").and.include("cd".repeat(32)).and.include("another channel").and.include("never");
    expect(html).to.not.include("<img>");
    ctx.owners.data.passkeysCopy = null;
    ctx.openEditor("k");
    expect(els["owner-edit-keys"].innerHTML).to.include("-abc_DEF").and.not.include("approver-pin");
    els["inv-done"].click = () => undefined;
    ctx.ownersClear();
    expect([els["owner-edit-keys"].innerHTML, ctx.owners.data]).to.deep.equal(["", null]);
  });

  it("keeps the roles ticked when the approval of a role change or removal is cancelled, and closes the editor once approved", async () => {
    const on: Record<string, any> = {};
    let focused: string[] = [], answer: any = null;
    const { ctx, els } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, nb: {}, sessionMode: true, hasRole: () => false, approveDialog: async () => answer, postJson: async () => ({ status: 200, body: {} }), refreshApprovals: async () => undefined });
    for (const id of ["owner-edit-save", "owner-edit-remove", "owner-edit-close"]) ctx.$(id).addEventListener = (_: string, f: any) => (on[id] = f);
    vm.runInContext(fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";Object.assign(globalThis, { owners, openEditor });", ctx);
    ctx.$("owner-edit-h").focus = () => focused.push("heading");
    ctx.$("owners-list").querySelector = (q: string) => ({ focus: () => focused.push(q) });
    ctx.owners.data = { owners: [{ label: "Ann", keyHash: "ab", roles: [], credentials: [] }] };
    for (const button of ["owner-edit-save", "owner-edit-remove"]) {
      focused = [];
      answer = null;
      ctx.openEditor("ab");
      els["owner-edit-roles"].innerHTML = "ticked";
      await on[button]();
      expect([els["owner-edit"].hidden, els["owner-edit-roles"].innerHTML, ctx.owners.editing?.label, focused], button).to.deep.equal([false, "ticked", "Ann", ["heading"]]);
      answer = { id: "x", state: "approved", applyAfter: "2020-01-01T00:00:00Z" };
      await on[button]();
      expect([els["owner-edit"].hidden, ctx.owners.editing, focused], button).to.deep.equal([true, null, ["heading", '[data-owner-edit="ab"]']]);
    }
    focused = [];
    ctx.openEditor("ab");
    on["owner-edit-close"]();
    expect([els["owner-edit"].hidden, focused.length]).to.deep.equal([true, 2]);
  });

  it("says in the open editor that the owner's roles changed, or that the owner is gone, and nothing once it is opened again", async () => {
    let list: any[] = [{ label: "Ann", keyHash: "ab", roles: ["read", "config"], credentials: [] }];
    const { ctx, els } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, roleNames: (r: string[]) => r.join(", "), authInfo: null, nb: {}, sessionMode: true, hasRole: () => true, signedGet: async () => ({ status: 200, body: { owners: list, keys: [], invites: [] } }) });
    vm.runInContext(fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";Object.assign(globalThis, { owners, openEditor, refreshOwners, ownersClear });", ctx);
    const note = () => els["owner-edit-note"].textContent;
    await ctx.refreshOwners();
    ctx.openEditor("ab");
    els["owner-edit-roles"].innerHTML = "ticked";
    await ctx.refreshOwners();
    expect(note()).to.equal("");
    list = [{ ...list[0], roles: ["read", "owners"] }];
    await ctx.refreshOwners();
    expect([note(), els["owner-edit-roles"].innerHTML]).to.deep.equal(["The roles of Ann changed since you opened this. They are now: read, owners. To start from them, close this and choose Change again.", "ticked"]);
    ctx.openEditor("ab");
    expect(note()).to.equal("");
    list = [];
    await ctx.refreshOwners();
    expect(note()).to.equal("Ann is no longer an owner of this node. Close this: there is nothing to change.");
    ctx.$("inv-done").click = () => undefined;
    ctx.ownersClear();
    expect(note()).to.equal("");
  });

  it("clears the nodes when the config role is lost, also after a read that failed", () => {
    for (const [nb, cleared] of [[{ data: {}, shown: {} }, 1], [{ data: null, shown: { debug: true } }, 1], [{ data: null, shown: null }, 0]] as const) {
      let n = 0;
      const { ctx } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, nb, sessionMode: true, hasRole: () => false, neighboursClear: () => n++ });
      vm.runInContext(fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";applyRoles();", ctx);
      expect(n, JSON.stringify(nb)).to.equal(cleared);
    }
  });

  it("shows the owners and their passkeys to an owner without the config role, and the nodes and entry only to their own", () => {
    let roles: string[] = [];
    const { ctx, els } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, nb: { data: null }, sessionMode: true, hasRole: (r: string) => roles.includes(r) });
    vm.runInContext(fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";Object.assign(globalThis, { applyRoles });", ctx);
    const hidden = (...r: string[]) => {
      roles = r;
      ctx.applyRoles();
      return ["owners-card", "nb", "entry-card"].map((id) => els[id].hidden);
    };
    expect(hidden("read", "owners")).to.deep.equal([false, true, true]);
    expect(hidden("read", "config")).to.deep.equal([true, false, true]);
    expect(hidden("read", "entry")).to.deep.equal([true, true, false]);
    const card = html.slice(html.indexOf('id="owners-card"'));
    expect(card.slice(0, card.indexOf("</section>"))).to.include('id="owner-edit-keys"');
  });

  it("says to an owner who cannot see the owners why only the audit log is there", () => {
    let roles = ["read"];
    const { ctx, els } = run("audithead.js", { document: { addEventListener: () => undefined, querySelectorAll: () => [] }, ROLE_TEXT: {}, nb: { data: null }, sessionMode: true, hasRole: (r: string) => roles.includes(r) });
    vm.runInContext(fs.readFileSync(path.join(UI, "owners.js"), "utf8") + ";Object.assign(globalThis, { applyRoles });", ctx);
    ctx.applyRoles();
    expect(els["owners-none"].hidden).to.equal(false);
    roles = ["read", "owners"];
    ctx.applyRoles();
    expect(els["owners-none"].hidden).to.equal(true);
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

    it("keeps the key of each node event when older ones are dropped, so focus and details stay with it", () => {
      const { ctx, els } = run("audithead.js");
      let click: any;
      ctx.$("live-tree").addEventListener = (t: string, f: any) => t === "click" && (click = f);
      ctx.$("drawer").showModal = () => undefined;
      delete ctx.view;
      vm.runInContext(fs.readFileSync(path.join(UI, "views.js"), "utf8") + ";live.open.add('node-events')", ctx);
      const send = (i: number) => vm.runInContext(`onLive({ type: "node", item: { kind: "node", name: "event-${i}", id: "${i}" } }); drawLive()`, ctx);
      const keyOf = (i: number) => new RegExp(`event-${i}</span>.*?data-detail="([^"]+)"`).exec(els["live-tree"].innerHTML)?.[1];
      for (let i = 1; i <= 50; i++) send(i);
      const key = keyOf(30);
      expect(key).to.be.a("string");
      for (let i = 51; i <= 60; i++) send(i);
      expect([keyOf(30), keyOf(10)]).to.deep.equal([key, undefined]);
      expect(new Set([...els["live-tree"].innerHTML.matchAll(/data-detail="([^"]+)"/g)].map((m) => m[1])).size).to.equal(50);
      // The button opens the event it is beside
      click({ target: { closest: (q: string) => (q === "[data-detail]" ? { dataset: { detail: key } } : null) } });
      expect(els["drawer-body"].innerHTML).to.include("event-30");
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

    it("shows a failed transaction in Live with its error code, and without one when the node gave none", () => {
      const { ctx } = run("views.js");
      const line = vm.runInContext("childLine", ctx);
      expect(line({ kind: "failed", umid: "u1", code: 1505, seen: 1 })).to.include("Failed").and.include("error 1505");
      expect(line({ kind: "failed", umid: "u1", seen: 1 })).to.include("Failed").and.not.include("error");
    });

    it("tells the transactions of the events apart by their time and id, and searches them by a date", async () => {
      const ms = Date.parse("2026-12-30T10:00:00Z");
      const asked: string[] = [];
      const { ctx, els } = views({
        view: "explorer", stamp: (v: number) => `at ${v}`, short: (v: string) => v.slice(0, 6),
        signedGet: async (p: string) => {
          asked.push(decodeURIComponent(p.replace(/\+/g, " ")));
          if (p === "/o/db/_all_dbs") return { status: 200, body: ["ledger", "events"] };
          if (p === "/o/config") return { status: 200, body: { store: { databases: ["ledger"], events: "events" } } };
          return { status: 200, body: { rows: [`umid:${ms},aaaaaaaaaaaa`, `umid:${ms + 1},bbbbbbbbbbbb`, "another", `event:${ms + 2}-7,cccccccccccc`].map((id) => ({ id, doc: { _id: id, _rev: "1-x" } })) } };
        },
      });
      await vm.runInContext('exOpen()', ctx);
      expect(els["ex-head"].innerHTML).to.include("Revision").and.not.include("Time");
      await vm.runInContext('ex.db = "events"; exSelect(); exLoad()', ctx);
      const rows = els["ex-rows"].innerHTML.split("<tr>").slice(1);
      expect(els["ex-head"].innerHTML).to.include("Time").and.not.include("Revision");
      expect(rows[0]).to.include(">aaaaaa<").and.include(`at ${ms}`);
      expect(rows[1]).to.include(">bbbbbb<").and.include(`at ${ms + 1}`);
      expect(rows[2]).to.include(">anothe<");
      expect(rows[3]).to.include(">cccccc<").and.include(`at ${ms + 2}`);
      const range = async (q: string, mode = "umid") => {
        els["ex-q"].value = q;
        await vm.runInContext(`ex.mode = "${mode}"; exLoad()`, ctx);
        return asked.splice(0).pop();
      };
      const start = (text: string) => `startkey="umid:${new Date(text).getTime()}"&endkey="umid:~"`;
      expect(await range("2026-12-30 10:30")).to.include(start("2026-12-30T10:30"));
      expect(await range("2026-12-30")).to.include(start("2026-12-30T00:00"));
      expect(await range("2028-02-29 23:59")).to.include(start("2028-02-29T23:59"));
      for (const q of ["2026-02-30", "2026-13-01", "2026-12-30 24:00", "2026-12-30 10:60"]) {
        expect(await range(q), q).to.equal(undefined);
        expect(els["ex-rows"].innerHTML).to.include(`There is no such date or time as ${q}.`);
      }
      expect(await range("1798")).to.include('startkey="umid:1798"&endkey="umid:1798~"');
      expect(await range("2026-12-30", "docs")).to.include('startkey="2026-12-30"');
    });

    /** The Explorer open on a list of transactions, where each read of rows waits until the test answers it */
    const waiting = async () => {
      const reads: { path: string; answer: (ids: string[], status?: number) => Promise<void> }[] = [];
      const opens: any[] = [];
      let hold = false;
      const { ctx, els } = views({
        view: "explorer",
        signedGet: (p: string) => {
          if (p === "/o/db/_all_dbs") return hold ? new Promise((r) => opens.push(r)) : Promise.resolve({ status: 200, body: ["ledger", "events"] });
          if (p === "/o/config") return Promise.resolve({ status: 200, body: { store: { databases: ["ledger"], events: "events" } } });
          return new Promise((r) => reads.push({ path: decodeURIComponent(p), answer: async (ids, status = 200) => (r({ status, body: { rows: ids.map((id) => ({ id, doc: { _id: id } })) } }), void (await new Promise((done) => setTimeout(done, 0)))) }));
        },
      });
      const js = (code: string) => vm.runInContext(code, ctx);
      await js("exOpen()");
      js('ex.db = "events"; exSelect()');
      return { js, els, reads, opens, hold: () => (hold = true) };
    };

    it("shows the rows of the last search, whichever answer comes last", async () => {
      const { js, els, reads } = await waiting();
      els["ex-q"].value = "2026-12-30";
      js("exLoad()");
      els["ex-q"].value = "2026-12-31";
      js("exLoad()");
      const [older, newer] = reads.slice(-2);
      await newer.answer(["umid:1798675200000,newer"]);
      await older.answer(Array.from({ length: 51 }, (_, i) => `umid:17985888${10000 + i},older`));
      expect(els["ex-rows"].innerHTML).to.include("newer").and.not.include("older");
      expect([els["ex-next"].disabled, js("ex.rows.length"), js("ex.cursor.length")]).to.deep.equal([true, 1, 1]);
      // A date that is not one asks for nothing, and what was asked before it does not take its message away
      js("exLoad()");
      els["ex-q"].value = "2026-02-30";
      js("exLoad()");
      await reads.pop()!.answer(["umid:1798675200000,older"]);
      expect(els["ex-rows"].innerHTML).to.include("There is no such date");
    });

    it("goes on to the next page only from one that was read, and opens a row with the database it was read from", async () => {
      const { js, els, reads } = await waiting();
      const ids = Array.from({ length: 51 }, (_, i) => `umid:${1798675200000 + i},x`);
      await reads.pop()!.answer(ids);
      const asked = reads.length;
      js("exPage(1); exPage(1)");
      expect([js("ex.page"), reads.length - asked]).to.deep.equal([1, 1]);
      expect(reads.at(-1)!.path).to.include(`startkey="${ids[50]}"`);
      await reads.pop()!.answer(ids.slice(50));
      js('ex.db = "ledger"; exSelect()');
      expect(js("ex.rowsDb")).to.equal("events");
      js("exPage(1)");
      expect(js("ex.page")).to.equal(0);
    });

    it("leaves Previous to go back with when the next page cannot be read", async () => {
      const { js, els, reads } = await waiting();
      const ids = Array.from({ length: 51 }, (_, i) => `umid:${1798675200000 + i},x`);
      await reads.pop()!.answer(ids);
      js("exPage(1)");
      await reads.pop()!.answer([], 502);
      expect(els["ex-rows"].innerHTML).to.include('class="bad"');
      expect([els["ex-prev"].disabled, els["ex-next"].disabled]).to.deep.equal([false, true]);
      js("exPage(-1)");
      await reads.pop()!.answer(ids);
      expect([js("ex.page"), els["ex-prev"].disabled, els["ex-next"].disabled]).to.deep.equal([0, true, false]);
    });

    it("keeps the database chosen when the list of databases is answered a second time", async () => {
      const { js, els, opens, hold } = await waiting();
      hold();
      js("exClear()");
      const both = [js("exOpen()"), js("exOpen()")];
      opens[0]({ status: 200, body: ["ledger", "events"] });
      await both[0];
      js('ex.db = "events"; exSelect()');
      opens[1]({ status: 502, body: { error: "store not readable" } });
      await both[1];
      expect([js("ex.db"), els["ex-db"].hidden, els["ex-note"].textContent]).to.deep.equal(["events", false, ""]);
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

    it("says in the Explorer and on Updates that the agent cannot be reached, with nothing left to press", async () => {
      const signedGet = async () => { throw new Error("The dashboard agent cannot be reached. Check this."); };
      const { ctx, els } = views({ view: "explorer", signedGet });
      await vm.runInContext("exOpen()", ctx);
      expect(els["ex-note"].textContent).to.equal("The dashboard agent cannot be reached. Check this.");
      expect([els["ex-prev"].disabled, els["ex-next"].disabled]).to.deep.equal([true, true]);
      els["ex-prev"].disabled = els["ex-next"].disabled = false;
      await vm.runInContext('ex.db = "activeledger"; exLoad()', ctx);
      expect(els["ex-rows"].innerHTML).to.include("cannot be reached");
      expect([els["ex-prev"].disabled, els["ex-next"].disabled]).to.deep.equal([true, true]);
      const updates = run("updates.js", { signedGet, linkHash: () => null });
      updates.els.tabs = { hidden: false };
      vm.runInContext("up.linkTried = true; updatesOpen()", updates.ctx);
      await new Promise((r) => setTimeout(r, 5));
      expect(updates.els["up-list"].innerHTML).to.include("cannot be reached");
      expect(updates.els["up-log-card"].hidden).to.equal(true);
      expect(updates.timers).to.deep.equal([10000]);
    });
  });
});
