// The Graphs tab and the key graphs on Status. Uses $, esc, bytes and
// signedGet from app.js and view from views.js. The charts are drawn here as
// SVG; colours come from classes, as the page's CSP allows no style attribute,
// so a change of theme needs no drawing.
"use strict";

/** The readings held, by the hours they cover, and what the pointer is on */
const gr = { data: {}, hours: 1, asked: 0, at: null };

const count = (n) => (n === null || n === undefined ? "–" : Math.round(n).toLocaleString());
const decimal = (n) => (n === null || n === undefined ? "–" : n.toFixed(n < 10 ? 2 : 1));
/** The sum of what was read; null when nothing was */
const total = (values) => values.reduce((sum, v) => (v === null ? sum : (sum ?? 0) + v), null);
const NOT_COUNTED = "Refused ones are not counted by this node's version";
/** A node from before the count was added gives committed ones alone */
const uncounted = (d) => total(d.series.refused) === null && total(d.series.committed) !== null;
const span = (d) => (d.stepMinutes === 1 ? "in the last hour" : "in the last 24 hours");

const TX = [{ field: "committed", label: "Committed", cls: "s1" }, { field: "refused", label: "Refused", cls: "s2" }, { field: "missed", label: "Missed", cls: "s4" }];
/** Why the refused ones were, a lane each, as the node counts them */
const REASONS = ["contract", "signature", "timeout", "state", "network", "other"].map((field) => ({ field, label: field[0].toUpperCase() + field.slice(1), cls: "s2" }));
/** Each chart: its series, how a value is written, and the figure and note at its head */
const CHARTS = {
  committed: { title: "Transactions committed", bars: true, wide: true, height: 170, whole: true, series: [TX[0]], tip: [TX[0], TX[1]], head: (d) => [count(d.latest.committed), `in the last minute, ${count(total(d.series.committed))} ${span(d)}`] },
  refused: { title: "Refused and missed", bars: true, whole: true, series: [TX[1], TX[2]], head: (d) => [count(total(d.series.refused)), `refused ${span(d)}, ${count(total(d.series.missed))} missed`] },
  reasons: { title: "Refused by reason", lanes: true, bars: true, wide: true, height: 200, whole: true, series: REASONS, head: (d) => [count(total(REASONS.map((s) => total(d.series[s.field])))), `refused ${span(d)}. The highest bar is ${count(Math.max(0, ...REASONS.flatMap((s) => d.series[s.field])))}`], foot: "State: a stream is not on this node, or is at another position here. Network: this node agreed and the vote did not pass." },
  pending: { title: "Waiting in flight", whole: true, series: [{ field: "pending", label: "In flight", cls: "s1" }], head: (d) => [count(d.latest.pending), "transactions on this node now"] },
  home: { title: "Nodes home", whole: true, series: [{ field: "home", label: "Home", cls: "s1" }], top: "configured", line: ["needed", () => "needed"], head: (d) => [`${count(d.latest.home)} of ${count(d.latest.configured)}`, `${count(d.latest.needed)} needed for consensus`] },
  db: { title: "Database size", unit: "bytes", series: [{ field: "db", label: "All databases", cls: "s1" }], head: (d) => [bytes(d.latest.db), "on this node"] },
  load: { title: "CPU load", series: [{ field: "load", label: "Load", cls: "s1" }], line: ["cpus", (n) => `${n} CPUs`], head: (d) => [decimal(d.latest.load), `1 minute load on ${count(d.latest.cpus)} CPUs`] },
  memory: { title: "Memory", unit: "bytes", series: [{ field: "node", label: "Node", cls: "s1" }, { field: "store", label: "Store", cls: "s2" }, { field: "restore", label: "Restore", cls: "s3" }], head: (d) => {
    // A process that has been seen and is not read now: the sum is without it
    const without = known(CHARTS.memory, d).filter((s) => d.latest[s.field] === null).map((s) => s.label.toLowerCase());
    return [bytes(total([d.latest.node, d.latest.store, d.latest.restore])), `of ${bytes(d.latest.memory)}${without.length ? `, ${without.join(" and ")} not read` : ""}. Worker processes included; memory they share is counted in each`];
  } },
  disk: { title: "Disk free", unit: "bytes", series: [{ field: "diskFree", label: "Free", cls: "s1" }], top: "diskTotal", head: (d) => [bytes(d.latest.diskFree), `of ${bytes(d.latest.diskTotal)}`] },
  transactions: { title: "Transactions", bars: true, wide: true, height: 140, whole: true, series: [TX[0], TX[1]], head: (d) => [count(d.latest.committed), `committed in the last minute; ${count(total(d.series.committed))} committed ${uncounted(d) ? `${span(d)}. ${NOT_COUNTED}` : `and ${count(total(d.series.refused))} refused ${span(d)}`}`] },
};
/** Where each chart is shown, with the hours it covers; Status has the last hour only */
const PLACES = {
  "graphs-ledger": { view: "graphs", charts: ["committed", "refused", "pending", "reasons", "home", "db"] },
  "graphs-host": { view: "graphs", charts: ["load", "memory", "disk"] },
  "status-graphs": { view: "status", charts: ["transactions", "load", "memory"], height: 110 },
};
const hoursOf = (place) => (PLACES[place].view === "status" ? 1 : gr.hours);

const write = (c, v) => (v === null ? "not read" : c.unit === "bytes" ? bytes(v) : c.whole ? count(v) : decimal(v));
/** The next round number up, whose half is whole when only whole numbers are counted */
const niceTop = (max, whole) => {
  if (!(max > 0)) return whole ? 2 : 1;
  const p = 10 ** Math.floor(Math.log10(max));
  const top = (whole ? [2, 4, 10, 20] : [1, 2, 2.5, 4, 5, 10]).map((k) => k * p).find((s) => s >= max);
  return whole ? Math.max(2, Math.ceil(top)) : top;
};
/** The top of the axis, and the text of a value on it */
const axis = (c, d) => {
  const drawn = c.series.map((s) => d.series[s.field]);
  let max = 0;
  for (let i = 0; i < d.points; i++) max = Math.max(max, c.bars ? total(drawn.map((v) => v[i])) ?? 0 : Math.max(...drawn.map((v) => v[i] ?? 0)));
  if (c.line) max = Math.max(max, d.latest[c.line[0]] ?? 0);
  const fixed = c.top && Math.max(max, ...d.series[c.top].map((v) => v ?? 0));
  if (c.unit !== "bytes") {
    const top = fixed || niceTop(max * (c.whole ? 1 : 1.05), c.whole);
    return { top, text: (v) => (c.whole && !Number.isInteger(v) ? "" : v.toLocaleString(undefined, { maximumFractionDigits: 2 })) };
  }
  const power = Math.min(4, Math.max(0, Math.floor(Math.log2(fixed || max || 1) / 10)));
  const size = 1024 ** power;
  return { top: fixed || niceTop((max / size) * 1.05, false) * size, text: (v) => (v ? `${(v / size).toLocaleString(undefined, { maximumFractionDigits: v / size < 10 ? 2 : 0 })} ${["B", "KiB", "MiB", "GiB", "TiB"][power]}` : "0") };
};
/** The series that have any reading: one with none (no restore process, an older node) is left out */
const known = (c, d) => c.series.filter((s) => d.series[s.field].some((v) => v !== null));
const inPart = (d, s, i) => d.series[s.field][i] === null || !!d.partial[s.field]?.includes(i);
/** The points nothing was read in, and those read in part (in time, or without one of the series), as [first, last, partly] */
const gaps = (c, d) => {
  const shown = known(c, d);
  const runs = [];
  for (let i = 0; i < d.points; i++) {
    const none = shown.every((s) => d.series[s.field][i] === null);
    if (!none && !shown.some((s) => inPart(d, s, i))) continue;
    const last = runs[runs.length - 1];
    if (last && last[1] === i - 1 && last[2] === !none) last[1] = i;
    else runs.push([i, i, !none]);
  }
  return runs;
};
const PAD = { right: 6, top: 8, bottom: 20 };
/** Each lane has its name and total before its bars, and all have one scale */
const LANES = 112;
const layout = (c, d, w, h) => {
  if (c.lanes) {
    const step = (w - LANES - PAD.right) / d.points;
    return { left: LANES, step, x: (i) => +(LANES + step * (i + 0.5)).toFixed(1) };
  }
  const { top, text } = axis(c, d);
  const ticks = [0, top / 2, top].map((v) => [v, text(v)]);
  const left = Math.max(28, 10 + 6.5 * Math.max(...ticks.map(([, t]) => t.length)));
  const step = (w - left - PAD.right) / d.points;
  const y = (v) => +(h - PAD.bottom - (v / top) * (h - PAD.top - PAD.bottom)).toFixed(1);
  return { ticks, left, step, y, x: (i) => +(left + step * (i + 0.5)).toFixed(1) };
};

/** One chart as SVG text: numbers, and words of this file */
const chartSvg = (c, d, w, h) => {
  const { ticks = [], left, step, y, x } = layout(c, d, w, h);
  const right = w - PAD.right;
  const base = h - PAD.bottom;
  const text = (at, down, anchor, words, cls) => `<text${cls ? ` class="${cls}"` : ""} x="${at}" y="${down}" text-anchor="${anchor}">${esc(words)}</text>`;
  let s = "";
  for (const [first, last, partly] of gaps(c, d)) s += `<rect class="gap" x="${(left + step * first).toFixed(1)}" width="${(step * (last - first + 1)).toFixed(1)}" y="${partly ? base - 6 : PAD.top}" height="${partly ? 6 : base - PAD.top}"/>`;
  for (const [v, words] of ticks) s += `<line class="rule" x1="${left}" x2="${right}" y1="${y(v)}" y2="${y(v)}"/>${text(left - 6, y(v) + 4, "end", words)}`;
  const hour = d.stepMinutes === 1;
  s += text(left, h - 4, "start", hour ? "60 min ago" : "24 h ago") + text((left + right) / 2, h - 4, "middle", hour ? "30" : "12") + text(right, h - 4, "end", "now");
  const shown = known(c, d);
  const wide = Math.max(1, step - (step > 5 ? 2 : 0.75));
  const bar = (i, from, tall, cls) => {
    const r = Math.min(3, wide / 2, tall);
    return `<path class="fill ${cls}" d="M${(x(i) - wide / 2).toFixed(1)} ${from.toFixed(1)}v${(r - tall).toFixed(1)}q0 ${-r} ${r} ${-r}h${(wide - 2 * r).toFixed(1)}q${r} 0 ${r} ${r}v${(tall - r).toFixed(1)}z"/>`;
  };
  if (c.lanes) {
    const high = (base - PAD.top) / shown.length;
    const most = Math.max(1, ...shown.flatMap(({ field }) => d.series[field]));
    shown.forEach(({ field, label, cls }, n) => {
      const foot = PAD.top + high * (n + 1);
      s += `<line class="rule" x1="0" x2="${right}" y1="${foot.toFixed(1)}" y2="${foot.toFixed(1)}"/>${text(0, foot - 8, "start", label, "name")}${text(left - 10, foot - 8, "end", count(total(d.series[field])), "name")}`;
      d.series[field].forEach((v, i) => {
        if (v) s += bar(i, foot, Math.max(2, (v / most) * (high - 6)), cls);
      });
    });
  } else if (c.bars) {
    for (let i = 0; i < d.points; i++) {
      let from = base;
      for (const { field, cls } of shown) {
        const v = d.series[field][i];
        if (!v) continue;
        // At least 2 px, so one transaction beside thousands is seen
        const tall = Math.max(2, base - y(v));
        s += bar(i, from, tall, cls);
        from -= tall + 1;
      }
    }
  } else {
    for (const { field, cls } of shown) {
      const v = d.series[field];
      let path = "";
      for (let i = 0; i < d.points; i++) {
        if (v[i] === null) continue;
        const alone = (v[i - 1] ?? null) === null && (v[i + 1] ?? null) === null;
        if (alone || i === d.points - 1) s += `<circle class="fill ${cls}" cx="${x(i)}" cy="${y(v[i])}" r="${i === d.points - 1 ? 3.5 : 1.5}"/>`;
        path += `${(v[i - 1] ?? null) === null ? "M" : "L"}${x(i)} ${y(v[i])}`;
      }
      s += `<path class="stroke ${cls}" d="${path}"/>`;
    }
  }
  const at = c.line && d.latest[c.line[0]];
  if (at) s += `<line class="limit" x1="${left}" x2="${right}" y1="${y(at)}" y2="${y(at)}"/>${text(right, y(at) < PAD.top + 14 ? y(at) + 14 : y(at) - 5, "end", c.line[1](at))}`;
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(chartWords(c, d))}">${s}<line class="cross" y1="${PAD.top}" y2="${base}" visibility="hidden"/></svg>`;
};
/** What a screen reader says for a chart; every reading is in the table on the Graphs tab */
const chartWords = (c, d) => {
  const parts = known(c, d).map(({ field, label }) => {
    const read = d.series[field].filter((v) => v !== null);
    return `${label}: lowest ${write(c, Math.min(...read))}, highest ${write(c, Math.max(...read))}, last ${write(c, d.latest[field])}`;
  });
  const none = gaps(c, d).filter((g) => !g[2]).reduce((n, [a, b]) => n + b - a + 1, 0);
  return `${c.title} ${span(d)}, ${d.stepMinutes === 1 ? "each minute" : "each 15 minutes"}. ${parts.join(". ")}.${none ? ` No reading for ${none} of ${d.points} points.` : ""}`;
};

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const pointTime = (d, i) => {
  const from = d.from + i * d.stepMinutes * 60000;
  if (d.stepMinutes === 1) return clock(from);
  const to = from + d.stepMinutes * 60000;
  return `${new Date(from).toLocaleDateString([], { weekday: "short" })} ${clock(from)} to ${clock(Math.min(to, d.to))}${to > d.to ? ", so far" : ""}`;
};
const cardHtml = (id, c, d) => {
  const [now, note] = c.head(d);
  const shown = known(c, d);
  const gap = shown.length ? gaps(c, d) : [];
  const keys = (c.series.length > 1 && !c.lanes ? shown.map((s) => `<span class="key"><i class="${s.cls}"></i>${esc(s.label)}</span>`) : []).concat([[false, "No reading"], [true, "Read in part"]].filter(([partly]) => gap.some((g) => g[2] === partly)).map(([, words]) => `<span class="key"><i class="gap"></i>${words}</span>`));
  return `<section class="card pad graph${c.wide ? " wide" : ""}"><h3>${esc(c.title)}</h3><p class="now"><strong>${esc(now)}</strong> <span class="muted">${esc(note)}</span></p>${keys.length ? `<p class="legend">${keys.join("")}</p>` : ""}${shown.length ? `<div class="plot" data-chart="${esc(id)}"></div>` : id === "refused" && uncounted(d) ? `<p class="muted small">${NOT_COUNTED}.</p>` : `<p class="muted small">Nothing read ${span(d)}. A reading is taken each minute; an older node, or one set to give no details, leaves this empty.</p>`}${c.foot ? `<p class="muted small">${esc(c.foot)}</p>` : ""}</section>`;
};

/** Does the node say why it refused any? One from before the count does not */
const hasReasons = (d) => known(CHARTS.reasons, d).length > 0;
/** The strip on Status and Graphs, while the readings say that the node looks behind (see history.ts) */
const behindText = (b) => `This node looks behind. In the last ${b.minutes} minutes it refused ${count(b.transactions)} transactions because streams here are missing, or at another position than on the other nodes. It copies what it lacks from them; this goes away up to about ${b.minutes} minutes after such refusals stop.`;

/** Draws what is held for the view that is open; the charts take the width the page gives them */
const graphsDraw = () => {
  // Shown first: a hidden chart has no width to draw to
  if (view === "status" && gr.data[1]) $("status-graphs-card").hidden = false;
  for (const [place, p] of Object.entries(PLACES)) {
    const d = gr.data[hoursOf(place)];
    if (p.view !== view || !d) continue;
    const strip = $(`${view}-behind`);
    strip.hidden = !d.behind;
    // Only when it changed: a status region is read out again
    const words = d.behind ? behindText(d.behind) : "";
    if (strip.textContent !== words) strip.textContent = words;
    $(place).innerHTML = p.charts.filter((id) => id !== "reasons" || hasReasons(d)).map((id) => cardHtml(id, CHARTS[id], d)).join("");
    for (const plot of $(place).querySelectorAll(".plot")) {
      const c = CHARTS[plot.dataset.chart];
      plot.innerHTML = `${chartSvg(c, d, Math.max(200, plot.clientWidth), c.height || p.height || 150)}<div class="tip" hidden></div>`;
    }
  }
  if (view === "graphs") graphsTable();
  if (gr.at) tipShow(gr.at.place, gr.at.chart, gr.at.i);
};
/** The table's columns after the time, as in its head in the page: the chart whose way of writing a value is used, and the reading */
const TABLE = [["committed", "committed"], ["refused", "refused"], ["refused", "missed"], ["pending", "pending"], ["home", "home"], ["db", "db"], ["load", "load"], ["memory", "node"], ["memory", "store"], ["memory", "restore"], ["disk", "diskFree"]];
/** The same readings in rows, newest first, while the table is open */
const graphsTable = () => {
  const d = gr.data[gr.hours];
  if (!d || !$("graphs-table").open) return;
  const reasons = hasReasons(d);
  $("graphs-why").hidden = !reasons;
  const why = (i) => {
    if (d.series.contract[i] === null) return "not read";
    return REASONS.filter((s) => d.series[s.field][i]).map((s) => `${count(d.series[s.field][i])} ${s.field}`).join(", ") || "0";
  };
  $("graphs-rows").innerHTML = Array.from({ length: d.points }, (_, n) => d.points - 1 - n)
    .map((i) => `<tr><th scope="row">${esc(pointTime(d, i))}</th>${TABLE.map(([chart, field]) => `<td>${esc(write(CHARTS[chart], d.series[field][i]))}</td>`).join("")}${reasons ? `<td>${esc(why(i))}</td>` : ""}</tr>`)
    .join("");
};
$("graphs-table").addEventListener("toggle", graphsTable);

/** Reads the hours the open view shows. An answer after sign-out, or after another choice, is dropped */
const graphsRefresh = async () => {
  if (view !== "graphs" && view !== "status") return;
  const hours = view === "graphs" ? gr.hours : 1;
  const session = pageSession;
  const ask = ++gr.asked;
  const r = await signedGet(`/o/history?hours=${hours}`).catch(() => ({ status: 0 }));
  if (session !== pageSession || ask !== gr.asked) return;
  const held = gr.data[hours];
  for (const id of ["graphs-msg", "status-graphs-msg"]) {
    $(id).hidden = r.status === 200;
    $(id).textContent = r.status === 200 ? "" : `The readings cannot be read now.${held ? ` Those shown end at ${clock(held.to)}.` : ""}`;
  }
  if (view === "status") $("status-graphs-card").hidden = false;
  if (r.status !== 200) {
    // Nothing held for the hours chosen: the charts of the other choice do not stay under it
    if (view === "graphs" && !held) for (const id of ["graphs-ledger", "graphs-host", "graphs-rows"]) $(id).innerHTML = "";
    return;
  }
  gr.data[hours] = r.body;
  graphsDraw();
};
/** The view with charts was opened: what is held is shown at once */
const graphsOpen = () => {
  graphsDraw();
  graphsRefresh();
};
const graphsRange = (hours) => {
  gr.hours = hours;
  gr.at = null;
  for (const b of document.querySelectorAll("[data-hours]")) b.setAttribute("aria-pressed", String(Number(b.dataset.hours) === hours));
  $("graphs-note").textContent = hours === 1 ? "One reading a minute, taken by the dashboard agent whether or not anyone is signed in, and kept for 24 hours." : "Each point is 15 minutes, and the last is not over yet: the total for transactions, the highest for in flight, load and memory, and the lowest for nodes home and free disk.";
};
$("graphs-range").addEventListener("click", (e) => {
  const b = e.target.closest("[data-hours]");
  if (!b) return;
  graphsRange(Number(b.dataset.hours));
  graphsOpen();
});
graphsRange(1);
/** At sign-out: no reading stays in the page, drawn or held */
const graphsClear = () => {
  gr.data = {};
  gr.at = null;
  for (const id of ["graphs-ledger", "graphs-host", "status-graphs", "graphs-rows", "graphs-msg", "status-graphs-msg", "graphs-behind", "status-behind"]) $(id).innerHTML = "";
  $("graphs-behind").hidden = $("status-behind").hidden = $("status-graphs-card").hidden = $("graphs-msg").hidden = $("status-graphs-msg").hidden = true;
};

// ---- the line and the values under the pointer or finger
const tipHide = () => {
  gr.at = null;
  for (const t of document.querySelectorAll(".plot .tip")) t.hidden = true;
  for (const l of document.querySelectorAll(".plot .cross")) l.setAttribute("visibility", "hidden");
};
const tipHtml = (c, d, i) => {
  const rows = (c.tip || c.series).filter((s) => d.series[s.field].some((v) => v !== null)).map((s) => `<div>${c.series.length > 1 && !c.lanes ? `<i class="${s.cls}"></i>` : ""}<strong>${esc(write(c, d.series[s.field][i]))}</strong> ${esc(s.label.toLowerCase())}</div>`);
  const shown = known(c, d);
  const partly = shown.some((s) => inPart(d, s, i)) && shown.some((s) => d.series[s.field][i] !== null);
  return `${rows.join("")}<div class="muted">${esc(pointTime(d, i))}${partly ? ", read in part" : ""}</div>`;
};
const tipShow = (place, chart, i) => {
  tipHide();
  const plot = $(place).querySelector(`[data-chart="${chart}"]`);
  const d = gr.data[hoursOf(place)];
  if (!plot || !d) return;
  gr.at = { place, chart, i };
  const c = CHARTS[chart];
  const svg = plot.querySelector("svg");
  const width = Number(svg.getAttribute("width"));
  const at = layout(c, d, width, Number(svg.getAttribute("height"))).x(i);
  const cross = plot.querySelector(".cross");
  cross.setAttribute("x1", at);
  cross.setAttribute("x2", at);
  cross.setAttribute("visibility", "visible");
  const tip = plot.querySelector(".tip");
  tip.innerHTML = tipHtml(c, d, i);
  tip.hidden = false;
  // Beside the line, on the side with room
  tip.style.left = `${Math.max(0, at + 10 + tip.offsetWidth > width ? at - 10 - tip.offsetWidth : at + 10)}px`;
};
const tipMove = (e) => {
  const plot = e.target.closest?.(".plot");
  if (!plot) return void (gr.at && tipHide());
  const place = plot.closest(".graphs").id;
  const d = gr.data[hoursOf(place)];
  if (!d) return;
  const svg = plot.querySelector("svg");
  const { left, step } = layout(CHARTS[plot.dataset.chart], d, Number(svg.getAttribute("width")), Number(svg.getAttribute("height")));
  const i = Math.min(d.points - 1, Math.max(0, Math.floor((e.clientX - svg.getBoundingClientRect().left - left) / step)));
  if (gr.at?.place !== place || gr.at.chart !== plot.dataset.chart || gr.at.i !== i) tipShow(place, plot.dataset.chart, i);
};
// A finger's values stay after it lifts, until a touch elsewhere
for (const ev of ["pointermove", "pointerdown"]) document.addEventListener(ev, tipMove);

let graphsSized = 0;
addEventListener("resize", () => {
  cancelAnimationFrame(graphsSized);
  graphsSized = requestAnimationFrame(graphsDraw);
});
$("graphs-link").addEventListener("click", (e) => {
  e.preventDefault();
  showView("graphs");
});
