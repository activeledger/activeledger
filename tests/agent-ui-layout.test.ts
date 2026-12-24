import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import * as http from "http";
import * as os from "os";
import { AGENT_DEFAULTS, HostAccess } from "../packages/agent/src/config";
import { AgentServer } from "../packages/agent/src/server";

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
    location: { href: "https://node.example/" },
    document: { addEventListener: () => undefined, querySelectorAll: () => [], querySelector: () => null, visibilityState: "visible" },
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

  describe("Updates without an updater", () => {
    it("says so in one line with a link to the guide, and hides the empty log", async () => {
      const { ctx, els } = run("updates.js", { signedGet: async () => ({ status: 200, body: { enabled: false, reason: "no updater is configured (agent config `updater`)" } }) });
      await vm.runInContext("updatesRefresh()", ctx);
      expect(els["up-log-card"].hidden).to.equal(true);
      expect(els["up-list"].innerHTML).to.include("No updater is set up for this node");
      expect(els["up-list"].innerHTML).to.include('href="https://activeledger.github.io/activeledger/guide/dashboard/updates/"');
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
