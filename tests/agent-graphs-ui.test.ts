import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { HISTORY_FIELDS, REASON_FIELDS } from "../packages/agent/src/history";

const ALL = [...HISTORY_FIELDS, ...REASON_FIELDS];
const UI = path.join(__dirname, "../packages/agent/src/ui");

/** The Graphs script with stand-ins for the page */
const load = (over: any = {}) => {
  const els: Record<string, any> = {};
  const $ = (id: string) => (els[id] ??= { id, innerHTML: "", textContent: "", hidden: false, open: false, on: {} as any, addEventListener(t: string, f: any) { this.on[t] = f; }, querySelectorAll: () => [], querySelector: () => null });
  const app = fs.readFileSync(path.join(UI, "app.js"), "utf8");
  const ctx: any = vm.createContext({
    $,
    document: { querySelectorAll: () => [], addEventListener: () => undefined },
    addEventListener: () => undefined,
    view: "graphs",
    pageSession: 0,
    ...over,
  });
  vm.runInContext(app.slice(app.indexOf("const esc ="), app.indexOf("const short =")) + app.slice(app.indexOf("const bytes ="), app.indexOf("const ago =")), ctx);
  vm.runInContext(fs.readFileSync(path.join(UI, "graphs.js"), "utf8") + ";Object.assign(globalThis, { gr, CHARTS, chartSvg, chartWords, cardHtml, tipHtml, axis, gaps, graphsRefresh, graphsClear, graphsTable });", ctx);
  return { ctx, els, $ };
};

/** What GET /o/history answers, with `over` in place of the empty series */
const data = (points: number, over: Record<string, Array<number | null>> = {}, partial: Record<string, number[]> = {}) => {
  const series: any = Object.fromEntries(ALL.map((f) => [f, over[f] ?? new Array(points).fill(null)]));
  const stepMinutes = points === 96 ? 15 : 1;
  const to = Date.parse("2026-12-31T12:00:00Z");
  return { stepMinutes, points, from: to - points * stepMinutes * 60000, to, series, partial, behind: null as any, latest: Object.fromEntries(ALL.map((f) => [f, series[f][points - 1]])) };
};

/** The reasons as a node that has them gives them: 0 in every minute but the last */
const why = (points: number, last: Record<string, number>) => Object.fromEntries(REASON_FIELDS.map((f) => [f, [...new Array(points - 1).fill(0), last[f] ?? 0]]));

describe("Dashboard graphs", () => {
  it("draws a lane for each reason, named and with its total, all to one scale", () => {
    const { ctx } = load();
    const d = data(4, { ...why(4, { state: 8, contract: 4, behind: 8 }), refused: [0, 0, 0, 12] });
    const svg = ctx.chartSvg(ctx.CHARTS.reasons, d, 400, 200);
    expect([...svg.matchAll(/class="name"[^>]*>([^<]*)</g)].map((m) => m[1])).to.deep.equal(["Contract", "4", "Signature", "0", "Timeout", "0", "State", "8", "Network", "0", "Other", "0"]);
    const bars = [...svg.matchAll(/class="fill s2" d="M([\d.]+) ([\d.]+)v(-[\d.]+)q0 (-[\d.]+)/g)].map((m) => Math.round(-Number(m[3]) - Number(m[4])));
    expect(bars).to.have.length(2);
    expect(bars[1]).to.be.closeTo(bars[0] * 2, 1);
    const card = ctx.cardHtml("reasons", ctx.CHARTS.reasons, d);
    expect(card).to.include("<strong>12</strong>").and.include("The highest bar is 8").and.not.include('class="key"');
    expect(ctx.tipHtml(ctx.CHARTS.reasons, d, 3)).to.include("<strong>8</strong> state").and.not.include("behind");
    expect(ctx.chartSvg(ctx.CHARTS.reasons, data(4, why(4, {})), 400, 200)).to.not.match(/NaN|undefined|Infinity|class="fill/);
  });

  it("leaves the reasons out for a node that does not give them", async () => {
    let answer: any = { status: 200, body: data(60, { committed: new Array(60).fill(1), refused: new Array(60).fill(1) }) };
    const { ctx, els } = load({ signedGet: async () => answer });
    await ctx.graphsRefresh();
    expect(els["graphs-ledger"].innerHTML).to.include("Refused and missed").and.not.include("Refused by reason");
    answer = { status: 200, body: data(60, why(60, {})) };
    await ctx.graphsRefresh();
    expect(els["graphs-ledger"].innerHTML).to.include("Refused by reason");
  });

  it("says on Status and on Graphs that the node looks behind, while it does", async () => {
    for (const view of ["status", "graphs"]) {
      const body = data(60, why(60, { state: 7, behind: 7 }));
      const { ctx, els } = load({ view, signedGet: async () => ({ status: 200, body }) });
      await ctx.graphsRefresh();
      expect(els[`${view}-behind`].hidden).to.equal(true);
      body.behind = { transactions: 7, minutes: 15 };
      await ctx.graphsRefresh();
      expect(els[`${view}-behind`].hidden).to.equal(false);
      expect(els[`${view}-behind`].textContent).to.match(/^This node looks behind\. In the last 15 minutes it refused 7 transactions because streams here are missing.* this goes away up to about 15 minutes after such refusals stop\.$/);
      ctx.graphsClear();
      expect([els[`${view}-behind`].hidden, els[`${view}-behind`].innerHTML]).to.deep.equal([true, ""]);
      await ctx.graphsRefresh();
      body.behind = null;
      await ctx.graphsRefresh();
      expect(els[`${view}-behind`].hidden).to.equal(true);
    }
  });

  it("draws a line only through what was read: a gap breaks it, is shaded, and is never a 0", () => {
    const { ctx } = load();
    const d = data(6, { load: [1, 2, null, null, 3, 2] });
    const svg = ctx.chartSvg(ctx.CHARTS.load, d, 400, 150);
    expect(svg.match(/class="stroke s1" d="([^"]*)"/)![1].match(/M/g)).to.have.length(2);
    expect(svg.match(/class="stroke s1" d="([^"]*)"/)![1].match(/L/g)).to.have.length(2);
    expect(svg.match(/class="gap"/g)).to.have.length(1);
    expect(svg).to.not.match(/NaN|undefined|Infinity/);
    expect(ctx.tipHtml(ctx.CHARTS.load, d, 2)).to.include("not read").and.not.include("<strong>0");
    expect(ctx.chartWords(ctx.CHARTS.load, d)).to.include("lowest 1.00, highest 3.00, last 2.00").and.include("No reading for 2 of 6 points");
  });

  it("draws no bar for 0, one for each count, and shades only what was not read", () => {
    const { ctx } = load();
    const d = data(4, { committed: [0, 5000, 1, null], refused: [0, 2, 0, null] });
    const svg = ctx.chartSvg(ctx.CHARTS.transactions, d, 400, 150);
    expect(svg.match(/class="fill s1"/g)).to.have.length(2);
    expect(svg.match(/class="fill s2"/g)).to.have.length(1);
    expect(svg.match(/class="gap"/g)).to.have.length(1);
    expect(ctx.cardHtml("transactions", ctx.CHARTS.transactions, d)).to.include("5,001 committed and 2 refused in the last hour").and.include("No reading");
  });

  it("says a count the node does not give is unknown, and leaves out a series without any reading", () => {
    const { ctx } = load();
    const d = data(3, { committed: [1, 1, 1], node: [5, 5, 5], store: [6, 6, 6] });
    expect(ctx.cardHtml("refused", ctx.CHARTS.refused, d)).to.include("<strong>–</strong>").and.include("Refused ones are not counted by this node's version").and.not.include('class="plot"');
    expect(ctx.cardHtml("transactions", ctx.CHARTS.transactions, d)).to.include("3 committed in the last hour. Refused ones are not counted by this node");
    expect(ctx.cardHtml("refused", ctx.CHARTS.refused, data(3))).to.include("Nothing read");
    const memory = ctx.cardHtml("memory", ctx.CHARTS.memory, d);
    expect(memory).to.include("Node").and.include("Store").and.not.include("Restore").and.not.include("No reading");
    expect(ctx.tipHtml(ctx.CHARTS.committed, d, 1)).to.not.include("refused");
  });

  it("marks where one of several series was not read, and says which the figure is without", () => {
    const { ctx } = load();
    const d = data(3, { node: [5, 5, 5], store: [6, 6, null], memory: [100, 100, 100] });
    expect(ctx.gaps(ctx.CHARTS.memory, d).map((g: any) => [...g])).to.deep.equal([[2, 2, true]]);
    expect(ctx.cardHtml("memory", ctx.CHARTS.memory, d)).to.include("Read in part").and.include("store not read").and.not.include("No reading");
    expect(ctx.tipHtml(ctx.CHARTS.memory, d, 2)).to.include("read in part").and.include("not read");
  });

  it("shows the card on Status before it measures the charts, and says there when the readings cannot be read", async () => {
    let answer: any = { status: 200, body: data(60, { load: new Array(60).fill(1) }) };
    const { ctx, $ } = load({ view: "status", signedGet: async () => answer });
    $("status-graphs-card").hidden = true;
    const plot: any = { dataset: { chart: "load" }, innerHTML: "", get clientWidth() { return $("status-graphs-card").hidden ? 0 : 540; } };
    $("status-graphs").querySelectorAll = () => [plot] as any;
    await ctx.graphsRefresh();
    expect(plot.innerHTML).to.include('<svg width="540"');
    answer = { status: 502, body: {} };
    await ctx.graphsRefresh();
    expect($("status-graphs-msg").hidden).to.equal(false);
    expect($("status-graphs-msg").textContent).to.match(/cannot be read now\. Those shown end at /);
    // Also when nothing was read since sign-in
    ctx.graphsClear();
    expect([$("status-graphs-card").hidden, $("status-graphs-msg").hidden]).to.deep.equal([true, true]);
    await ctx.graphsRefresh();
    expect([$("status-graphs-card").hidden, $("status-graphs-msg").textContent]).to.deep.equal([false, "The readings cannot be read now."]);
  });

  it("takes the charts of the other choice away when the hours chosen cannot be read, and keeps those it holds", async () => {
    let answer: any = { status: 200, body: data(60, { load: new Array(60).fill(1) }) };
    const { ctx, $ } = load({ signedGet: async () => answer });
    $("graphs-table").open = true;
    await ctx.graphsRefresh();
    answer = { status: 502, body: {} };
    await ctx.graphsRefresh();
    for (const id of ["graphs-ledger", "graphs-host", "graphs-rows"]) expect($(id).innerHTML, id).to.not.equal("");
    ctx.gr.hours = 24;
    await ctx.graphsRefresh();
    for (const id of ["graphs-ledger", "graphs-host", "graphs-rows"]) expect($(id).innerHTML, id).to.equal("");
    expect($("graphs-msg").textContent).to.equal("The readings cannot be read now.");
  });

  it("gives the day on the 24 hours, and says that the last point is not over", () => {
    const { ctx } = load();
    const d = data(96, { load: new Array(96).fill(1) });
    d.to -= 5 * 60000;
    const day = (i: number) => new Date(d.from + i * 15 * 60000).toLocaleDateString([], { weekday: "short" });
    expect(ctx.tipHtml(ctx.CHARTS.load, d, 0)).to.include(`${day(0)} `).and.not.include("so far");
    expect(ctx.tipHtml(ctx.CHARTS.load, d, 95)).to.include(`${day(95)} `).and.include("so far");
  });

  it("marks a point of 24 hours that was read in part", () => {
    const { ctx } = load();
    const d = data(96, { load: new Array(96).fill(1) }, { load: [3, 4] });
    expect(ctx.gaps(ctx.CHARTS.load, d).map((g: any) => [...g])).to.deep.equal([[3, 4, true]]);
    expect(ctx.cardHtml("load", ctx.CHARTS.load, d)).to.include("Read in part");
    expect(ctx.tipHtml(ctx.CHARTS.load, d, 3)).to.include("read in part").and.include(" to ");
    expect(ctx.tipHtml(ctx.CHARTS.load, d, 5)).to.not.include("read in part");
  });

  it("gives each axis round numbers with their unit, and the needed and CPU lines a place on it", () => {
    const { ctx } = load();
    const top = (id: string, over: any) => {
      const a = ctx.axis(ctx.CHARTS[id], data(1, over));
      return [a.top, a.text(a.top / 2), a.text(a.top)];
    };
    expect(top("pending", { pending: [0] })).to.deep.equal([2, "1", "2"]);
    expect(top("pending", { pending: [15] })).to.deep.equal([20, "10", "20"]);
    expect(top("home", { home: [3], needed: [2], configured: [3] })).to.deep.equal([3, "", "3"]);
    expect(top("load", { load: [0.5], cpus: [8] })).to.deep.equal([10, "5", "10"]);
    expect(top("db", { db: [300 * 1024 ** 2] })).to.deep.equal([400 * 1024 ** 2, "200 MiB", "400 MiB"]);
    expect(top("disk", { diskFree: [40 * 1024 ** 3], diskTotal: [100 * 1024 ** 3] })[2]).to.equal("100 GiB");
    const svg = ctx.chartSvg(ctx.CHARTS.home, data(2, { home: [4, 3], needed: [3, 3], configured: [4, 4] }), 400, 150);
    expect(svg).to.include('class="limit"').and.include(">needed</text>");
  });

  it("writes no style attribute or colour into the page, which its CSP would refuse, and has both themes' colours", () => {
    const { ctx } = load();
    const d = data(96, Object.fromEntries(ALL.map((f) => [f, new Array(96).fill(2)])));
    for (const [id, c] of Object.entries<any>(ctx.CHARTS)) expect(ctx.cardHtml(id, c, d) + ctx.chartSvg(c, d, 320, 150) + ctx.tipHtml(c, d, 1), id).to.not.match(/style=|#[0-9a-f]{3,6}|<script|NaN|undefined/);
    const css = fs.readFileSync(path.join(UI, "app.css"), "utf8");
    expect(css.match(/--s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #6a4ce2;/g)).to.have.length(1);
    expect(css.match(/--s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #9887ef;/g)).to.have.length(2);
  });

  it("writes every reading in the table, newest first, only while it is open", () => {
    const { ctx, els } = load();
    ctx.gr.data[1] = data(60, { committed: Array.from({ length: 60 }, (_, i) => i) });
    ctx.graphsTable();
    expect(ctx.$("graphs-rows").innerHTML).to.equal("");
    els["graphs-table"].open = true;
    ctx.graphsTable();
    const rows = els["graphs-rows"].innerHTML.split("<tr>").slice(1);
    expect(rows).to.have.length(60);
    expect(rows[0]).to.include("<td>59</td><td>not read</td>");
    const html = fs.readFileSync(path.join(UI, "index.html"), "utf8");
    const head = html.slice(html.indexOf('id="graphs-table"'), html.indexOf('id="graphs-rows"'));
    // And the column that is there only when the node says why
    expect(head.match(/<th /g)).to.have.length(rows[0].match(/<t[hd]/g)!.length + 1);
    expect(els["graphs-why"].hidden).to.equal(true);
    ctx.gr.data[1] = data(60, why(60, { state: 2, contract: 1000 }));
    ctx.graphsTable();
    const told = els["graphs-rows"].innerHTML.split("<tr>").slice(1);
    expect(els["graphs-why"].hidden).to.equal(false);
    expect(told[0]).to.include(`<td>${(1000).toLocaleString()} contract, 2 state</td>`);
    expect(told[1]).to.include("<td>0</td></tr>");
    expect(head.match(/<th /g)).to.have.length(told[0].match(/<t[hd]/g)!.length);
  });

  it("drops an answer that comes after sign-out or after another choice, and holds nothing after sign-out", async () => {
    const waiting: Array<{ url: string; answer: (r: any) => void }> = [];
    const { ctx, els } = load({ signedGet: (url: string) => new Promise((answer) => waiting.push({ url, answer })) });
    const late = ctx.graphsRefresh();
    ctx.pageSession++;
    ctx.graphsClear();
    waiting[0].answer({ status: 200, body: data(60, { load: new Array(60).fill(1) }) });
    await late;
    expect([Object.keys(ctx.gr.data), els["graphs-host"].innerHTML]).to.deep.equal([[], ""]);

    const hour = ctx.graphsRefresh();
    ctx.gr.hours = 24;
    const day = ctx.graphsRefresh();
    expect(waiting.slice(1).map((w) => w.url)).to.deep.equal(["/o/history?hours=1", "/o/history?hours=24"]);
    waiting[2].answer({ status: 200, body: data(96, { load: new Array(96).fill(1) }) });
    waiting[1].answer({ status: 200, body: data(60) });
    await Promise.all([hour, day]);
    expect(Object.keys(ctx.gr.data)).to.deep.equal(["24"]);
    expect(els["graphs-host"].innerHTML).to.include("CPU load");
    ctx.graphsClear();
    expect([Object.keys(ctx.gr.data), els["graphs-host"].innerHTML, els["graphs-ledger"].innerHTML]).to.deep.equal([[], "", ""]);
  });

  it("says when the readings cannot be read, and keeps those shown", async () => {
    let answer: any = { status: 200, body: data(60, { load: new Array(60).fill(1) }) };
    const { ctx, els } = load({ signedGet: async () => { if (!answer) throw new Error("x"); return answer; } });
    await ctx.graphsRefresh();
    expect(els["graphs-msg"].hidden).to.equal(true);
    const at = new Date(answer.body.to).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    answer = null;
    await ctx.graphsRefresh();
    expect([els["graphs-msg"].hidden, els["graphs-msg"].textContent]).to.deep.equal([false, "The readings cannot be read now. Those shown end at 12:00 PM."].map((x: any) => (typeof x === "string" ? x.replace(/12:00 PM/, at) : x)));
    expect(els["graphs-host"].innerHTML).to.include("CPU load");
  });
});
