// Live and Explorer views, this node's entry, and the tab bar. Uses $, esc, short,
// signedFetch and signedGet from app.js. Every request is a signed GET to
// this agent; nothing is sent anywhere else.
"use strict";

// ---- tabs
const VIEWS = ["status", "graphs", "live", "explorer", "network", "updates", "owners"];
/** Tabs of an earlier release, now part of another: a kept address still opens */
const MOVED = { entry: "network", neighbours: "network" };
const namedView = () => MOVED[location.hash.slice(1)] || location.hash.slice(1);
/** The view the address names (#explorer), Status when it names none */
const addressView = () => (VIEWS.includes(namedView()) ? namedView() : "status");
let view = addressView();
/** Keeps the open view in the address, so a reload and Back return to it; a release link not yet read stays */
const keepAddress = (chosen) => {
  if (addressView() === view || (linkHash(location.href) && !up.linkTried)) return;
  const url = `${location.pathname}${up.linkTried ? "" : location.search}${view === "status" ? "" : `#${view}`}`;
  history[chosen ? "pushState" : "replaceState"](null, "", url);
};
addEventListener("popstate", () => {
  // Any other fragment (an invite link) is not a view
  if (location.hash && !VIEWS.includes(namedView())) return;
  const next = addressView();
  if ($("tabs").hidden) view = next;
  else if (next !== view) {
    $("nav-drawer").close();
    showView(next, false);
  }
});
const SECTION = { status: "dash", graphs: "graphs", live: "live", explorer: "explorer", network: "network", updates: "updates", owners: "owners" };

function signedIn() {
  $("tabs").hidden = false;
  showView(view, false);
}
/** Every way out of a session comes here: nothing read from the node stays in the page */
function signedOut() {
  if (!$("tabs").hidden) {
    pageSession++;
    // It may be the host's name, which is for signed-in owners; refresh shows a configured one again
    showNodeName("");
  }
  if (authInfo) authInfo.session = null;
  $("tabs").hidden = true;
  for (const v of VIEWS) $(SECTION[v]).hidden = true;
  graphsClear();
  liveStop();
  liveClear();
  liveWhy("");
  exClear();
  entryClear();
  updatesClear();
  $("nav-drawer").close();
  $("drawer").close();
  $("drawer-h").textContent = "";
  $("drawer-body").innerHTML = "";
  approvalsClear();
  neighboursClear();
  ownersClear();
  statusClear();
}
function showView(next, focus = true) {
  view = next;
  for (const v of VIEWS) $(SECTION[v]).hidden = v !== view;
  for (const b of document.querySelectorAll("[data-view]")) {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (inMenu.some((b) => b.dataset.view === view)) $("nav-menu").setAttribute("aria-current", "true");
  else $("nav-menu").removeAttribute("aria-current");
  if (view === "status" || view === "graphs") graphsOpen();
  if (view === "live") liveStart();
  else liveStop();
  if (view === "explorer") exOpen();
  if (view === "updates") updatesOpen();
  else updatesClose();
  if (view === "network") neighboursOpen();
  else neighboursClose();
  if (focus) {
    $(SECTION[view]).focus?.({ preventScroll: true });
    scrollTo(0, 0);
  }
  keepAddress(focus);
}
for (const v of VIEWS) $(SECTION[v]).tabIndex = -1;
$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-view]");
  if (b) showView(b.dataset.view);
});
// Left and right arrows move along the buttons the tab bar shows
$("tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const buttons = [...document.querySelectorAll("#tabs button")].filter((b) => b.offsetWidth);
  const i = buttons.indexOf(document.activeElement);
  if (i < 0) return;
  buttons[(i + (e.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length].focus();
  e.preventDefault();
});

// ---- the menu of a phone: the views with no room in the bar, and what the header's menu holds.
// They are moved into the drawer while it is open, so there is one of each
const inMenu = [...document.querySelectorAll("#tabs .in-menu")];
$("nav-menu").addEventListener("click", () => {
  menuOpen(false);
  $("nav-views").append(...inMenu);
  $("nav-own").append(...$("menu").children);
  $("nav-menu").setAttribute("aria-expanded", "true");
  $("nav-drawer").showModal();
});
// However it was closed: Close, a press beside it, Escape, a view chosen, the end of the session
$("nav-drawer").addEventListener("close", () => {
  // Opened again before this was told
  if ($("nav-drawer").open) return;
  $("nav-menu").before(...inMenu);
  $("menu").append(...$("nav-own").children);
  $("nav-menu").setAttribute("aria-expanded", "false");
  // The bar is gone when signed out or in a wider window. A browser that does not focus what is tapped has nothing to go back to
  if (!$("nav-menu").offsetWidth) $("main").focus({ preventScroll: true });
  else if (document.activeElement === document.body) $("nav-menu").focus();
});
$("nav-close").addEventListener("click", () => $("nav-drawer").close());
$("nav-drawer").addEventListener("click", (e) => {
  const b = e.target.closest("[data-view]");
  if (!b && (e.target !== $("nav-drawer") || e.clientX >= $("nav-drawer").getBoundingClientRect().left)) return;
  $("nav-drawer").close();
  if (b) showView(b.dataset.view);
});
addEventListener("resize", () => { if ($("nav-drawer").open && !$("nav-menu").offsetWidth) $("nav-drawer").close(); });

// ---- drawer: the details of one row
const openDrawer = (title, rows, pre) => {
  $("drawer-h").textContent = title;
  $("drawer-body").innerHTML = rows ? `<dl class="kv">${rows.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join("")}</dl>` : "";
  if (pre !== undefined) {
    const p = document.createElement("pre");
    p.className = "mono box";
    p.textContent = pre;
    $("drawer-body").append(p);
  }
  $("drawer").showModal();
};
$("drawer-close").addEventListener("click", () => $("drawer").close());
// The browser goes back to the button that opened it, unless Live was drawn again behind it
$("drawer").addEventListener("close", () => {
  const key = live.detail;
  live.detail = "";
  if (key) $("live-tree").querySelector(`[data-detail="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
});
// A click beside the drawer is one on its backdrop
$("drawer").addEventListener("click", (e) => { if (e.target === $("drawer") && e.clientX < $("drawer").getBoundingClientRect().left) $("drawer").close(); });

// ---- Live: a signed fetch read as a stream, one JSON message a line
const KIND = { committed: ["Committed", "ok"], failed: ["Failed", "bad"], event: ["Event", ""], resent: ["Resent", "warn"], node: ["Node", ""], seen: ["Seen", ""] };
const MAX_TREES = 100;
// node: the node's own events, each with a running number (n), its key while older ones are dropped
const live = { ctl: null, paused: false, trees: new Map(), node: [], open: new Set(), dropped: 0, seen: 0, retry: null, drawn: false, wait: 0, detail: "" };

const chip = (state, text) => {
  const names = { live: "Live", reconnecting: "Reconnecting…", paused: "Paused", closed: "Paused", unavailable: "Not available" };
  $("live-chip").textContent = text || names[state] || state;
  $("live-chip").className = `tag ${state === "live" ? "ok" : state === "reconnecting" ? "warn" : ""}`;
};
/** Why Live is not showing rows, under the bar; while it is live, only a note (node mode polls) */
const liveWhy = (text, note = false) => {
  $("live-why").hidden = !text;
  $("live-why").className = note ? "strip" : "strip warn";
  $("live-why").textContent = text ? `${text[0].toUpperCase()}${text.slice(1)}` : "";
};

async function liveStart() {
  clearTimeout(live.retry);
  if (live.ctl || live.paused || view !== "live" || document.visibilityState !== "visible" || $("tabs").hidden) return;
  const ctl = new AbortController();
  live.ctl = ctl;
  chip("reconnecting");
  try {
    const res = await signedFetch("/o/live", ctl.signal);
    if (res.status !== 200) {
      const body = await res.json().catch(() => ({}));
      if (body.unavailable) {
        // Not available with this agent's settings (node mode): said once, not asked again until the tab is opened again
        chip("unavailable");
        liveWhy(body.error || "Live is not available.");
        if (live.ctl === ctl) live.ctl = null;
        return;
      }
      // Refused (a limit, or the store is not there): wait longer each time, up to 2 minutes
      live.wait = Math.min(live.wait ? live.wait * 2 : 5000, 120000);
      chip("reconnecting", `Waiting (${res.status})`);
      liveWhy(`${body.error || `The agent answered ${res.status}`}; trying again in ${Math.round(live.wait / 1000)} s.`);
    } else {
      // A session the agent ended (its length, or a key removed) is asked for again soon, newly signed
      live.wait = 1000;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) { try { onLive(JSON.parse(line)); } catch {} }
        }
      }
      chip("reconnecting");
      liveWhy("The stream ended (the agent, or a proxy in front of it, closed it); connecting again.");
    }
  } catch {
    // Aborted, or the connection dropped: retried below unless stopped, waiting longer each time
    live.wait = Math.min(live.wait ? live.wait * 2 : 5000, 120000);
    if (!ctl.signal.aborted) {
      chip("reconnecting");
      liveWhy(`The connection to the agent dropped; trying again in ${Math.round(live.wait / 1000)} s. Behind a proxy, check that it does not buffer or cut the stream.`);
    }
  }
  if (live.ctl === ctl) live.ctl = null;
  if (!ctl.signal.aborted && !live.paused && view === "live") live.retry = setTimeout(liveStart, live.wait || 5000);
}
function liveStop() {
  clearTimeout(live.retry);
  live.ctl?.abort();
  live.ctl = null;
}
document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? liveStart() : liveStop()));

const onLive = (m) => {
  if (m.type === "state") {
    chip(m.state);
    if (m.state === "live") liveWhy(m.note || "", true);
    else liveWhy(m.reason ? `The node's events cannot be read: ${m.reason}.` : "");
  }
  else if (m.type === "dropped") live.dropped += m.count;
  else if (m.type === "node") {
    live.seen++;
    live.node.push({ ...m.item, n: live.seen });
    if (live.node.length > 50) live.node.shift();
  } else if (m.type === "tree") {
    live.seen++;
    const t = m.tree;
    live.trees.delete(t.umid);
    live.trees.set(t.umid, t);
    while (live.trees.size > MAX_TREES) live.trees.delete(live.trees.keys().next().value);
  }
  if (!live.drawn) { live.drawn = true; requestAnimationFrame(drawLive); }
};

const childLine = (c) => {
  const [label, tone] = KIND[c.kind] || [c.kind, ""];
  const what = c.kind === "event" ? [c.name, c.phase].filter(Boolean).join(" · ") : c.kind === "resent" ? `sent again as ${short(c.to)}` : c.kind === "committed" ? (c.votes ? `${c.votes.yes} yes, ${c.votes.no} no` : "") : c.kind === "failed" ? (c.code ? `error ${c.code}` : "") : c.kind === "node" ? c.name || short(c.id) : "";
  return `<span class="tag ${tone}">${esc(label)}</span> <span>${esc(what)}</span>${c.note ? ` <span class="muted">${esc(c.note)}</span>` : ""}<span class="muted when">${esc(stamp(c.seen || c.time))}</span>`;
};
const details = (key) => `<button type="button" class="btn ghost small" data-detail="${esc(key)}">Details</button>`;

const drawLive = () => {
  live.drawn = false;
  const items = [];
  if (live.node.length) items.push(treeHtml("node-events", "Node events", `${live.node.length}`, "", live.node.map((c) => `<li class="child">${childLine(c)}${details(`n:${c.n}`)}</li>`)));
  for (const t of [...live.trees.values()].reverse()) {
    const [label, tone] = KIND[t.outcome] || ["Seen", ""];
    const head = `<span class="tag ${tone}">${esc(label)}</span> <span class="mono" title="${esc(t.umid)}">${esc(short(t.umid))}</span>${t.contract ? ` <span class="muted contract">${esc(short(t.contract))}</span>` : ""}`;
    const kids = t.children.map((c, i) => `<li class="child">${childLine(c)}${details(`t:${t.umid}:${i}`)}</li>`);
    if (t.streams.length) kids.push(`<li class="child"><span class="muted">Streams</span> <span class="mono">${t.streams.map((s) => esc(short(s))).join(", ")}</span></li>`);
    items.push(treeHtml(t.umid, head, `${t.children.length}`, stamp(t.last), kids, true));
  }
  redraw("live-tree", items.length ? items.join("") : `<li class="empty muted">Nothing yet. Rows appear here as the node writes them.</li>`);
  $("live-count").textContent = `${live.trees.size} transactions, ${live.seen} updates seen${live.dropped ? `, ${live.dropped} not shown (too many at once)` : ""}`;
};
const treeHtml = (key, head, count, at, kids, isHtml) => {
  const open = live.open.has(key);
  return `<li class="tnode"><div class="trow"><button type="button" class="twist" aria-expanded="${open}" data-toggle="${esc(key)}"><span aria-hidden="true">${open ? "▾" : "▸"}</span><span class="sr">${open ? "Collapse" : "Expand"}</span></button><span class="thead">${isHtml ? head : esc(head)}</span><span class="count">${esc(count)}</span><span class="muted when">${esc(at)}</span></div>${open ? `<ul class="kids">${kids.join("")}</ul>` : ""}</li>`;
};

$("live-tree").addEventListener("click", (e) => {
  const t = e.target.closest("[data-toggle]");
  if (t) {
    const key = t.dataset.toggle;
    if (live.open.has(key)) live.open.delete(key);
    else live.open.add(key);
    drawLive();
    document.querySelector(`[data-toggle="${CSS.escape(key)}"]`)?.focus();
    return;
  }
  const d = e.target.closest("[data-detail]");
  if (!d) return;
  const key = d.dataset.detail;
  let c;
  if (key.startsWith("n:")) c = live.node.find((x) => x.n === Number(key.slice(2)));
  else {
    const i = key.lastIndexOf(":");
    c = live.trees.get(key.slice(2, i))?.children[Number(key.slice(i + 1))];
  }
  if (!c) return;
  live.detail = key;
  openDrawer(KIND[c.kind]?.[0] || c.kind, [
    ["Time", c.time ? stamp(c.time) : ""],
    ["Kind", c.kind],
    ["Transaction", c.umid],
    ["Row", c.id],
    ["Contract", c.contract],
    ["Event", c.name],
    ["Phase", c.phase],
    ["Error code", c.code],
    ["Votes", c.votes ? `${c.votes.yes} yes, ${c.votes.no} no` : ""],
    ["Streams", (c.streams || []).join(", ")],
    ["Sent again as", c.to],
    ["Note", c.note],
  ]);
});
$("live-pause").addEventListener("click", () => {
  live.paused = !live.paused;
  $("live-pause").setAttribute("aria-pressed", String(live.paused));
  $("live-pause").textContent = live.paused ? "Resume" : "Pause";
  if (live.paused) { liveStop(); chip("paused"); } else liveStart();
});
/** Clear, and at sign-out */
const liveClear = () => {
  live.trees.clear(); live.node = []; live.open.clear(); live.dropped = 0; live.seen = 0;
  drawLive();
};
$("live-clear").addEventListener("click", liveClear);

// ---- Explorer: read only, through the agent's allow-listed proxy
// asked: the last read of rows asked for, whose answer alone is shown; rowsDb: the database the rows shown came from
const ex = { dbs: null, db: "", mode: "", cursor: [null], page: 0, rows: [], rowsDb: "", roles: {}, asked: 0 };
const MODES = { ledger: [["streams", "Streams"], ["docs", "All documents"]], events: [["umid", "Transactions"], ["fail", "Failed"], ["docs", "All documents"]], other: [["docs", "Documents"]] };

/** A failed read as one sentence: the agent's error, the address it tried, and what to set */
const readError = (r) => {
  const b = r.body || {};
  const what = b.detail ? `${b.detail[0].toUpperCase()}${b.detail.slice(1)}.` : b.error ? `${b.error[0].toUpperCase()}${b.error.slice(1)}${/[.!?]$/.test(b.error) ? "" : "."}` : `Not readable (${r.status}).`;
  return `${what}${b.hint ? ` ${b.hint}` : ""}`;
};
const PAGE = 50;
/** A signed read whose failure to reach the agent is an answer too */
const exGet = (path) => signedGet(path).catch((e) => ({ status: 0, body: { error: String(e.message || e) } }));

/** At sign-out: no row, search or database name stays in the page, and the next owner's Explorer starts afresh */
const exClear = () => {
  clearTimeout(exTimer);
  Object.assign(ex, { dbs: null, db: "", mode: "", cursor: [null], page: 0, rows: [], rowsDb: "", roles: {} });
  for (const id of ["ex-rows", "ex-note", "ex-db", "ex-modes", "ex-head"]) $(id).innerHTML = "";
  $("ex-q").value = "";
  $("ex-db").hidden = $("ex-clear").hidden = $("ex-prev").disabled = $("ex-next").disabled = true;
};

async function exOpen() {
  if (ex.dbs) return;
  const session = pageSession;
  const [dbs, cfg] = await Promise.all([exGet("/o/db/_all_dbs"), exGet("/o/config")]);
  // Opened meanwhile by another call: what was chosen since stays
  if (session !== pageSession || ex.dbs) return;
  if (dbs.status !== 200 || !Array.isArray(dbs.body)) {
    $("ex-db").hidden = true;
    $("ex-note").className = "small bad";
    $("ex-note").textContent = `${dbs.status ? "The store cannot be read. " : ""}${readError(dbs)}`;
    $("ex-rows").innerHTML = "";
    $("ex-prev").disabled = $("ex-next").disabled = true;
    return;
  }
  $("ex-note").className = "muted small";
  ex.dbs = dbs.body;
  const store = cfg.body?.store || {};
  ex.roles = { [store.databases?.[0] ?? "activeledger"]: "ledger", [store.events ?? "activeledgerevents"]: "events" };
  // A choice only when there is one to make
  $("ex-db").hidden = ex.dbs.length < 2;
  $("ex-db").innerHTML = ex.dbs.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");
  ex.db = ex.dbs.includes(store.databases?.[0]) ? store.databases[0] : ex.dbs[0] || "";
  $("ex-db").value = ex.db;
  exSelect();
}
const exSelect = () => {
  const modes = MODES[ex.roles[ex.db] || "other"];
  if (!modes.find((m) => m[0] === ex.mode)) ex.mode = modes[0][0];
  const events = ex.roles[ex.db] === "events";
  $("ex-head").innerHTML = ["Id", events ? "Time" : "Revision", "Fields"].map((h) => `<th scope="col">${h}</th>`).join("");
  $("ex-q").placeholder = exTimed() ? "From a date, such as 2026-12-31 14:00" : "Type the start of an id";
  redraw("ex-modes", modes.map(([k, l]) => `<button type="button" data-mode="${k}" aria-pressed="${k === ex.mode}">${esc(l)}</button>`).join(""));
  ex.cursor = [null];
  ex.page = 0;
  exLoad();
};
/** An event's id is its kind, its time (ms) and, for a transaction, the transaction's id */
const eventId = (id) => {
  const [, kind, ms, of] = /^(\w+):(\d{13})(?:-\d+)?,(.+)$/.exec(id) || [];
  return kind ? { kind, time: Number(ms), of } : null;
};
/** The lists of transactions are in order of time, so they are searched by it */
const exTimed = () => ex.mode === "umid" || ex.mode === "fail";
const exRange = () => {
  const q = $("ex-q").value.trim();
  const prefix = ex.mode === "umid" ? "umid:" : ex.mode === "fail" ? "fail:" : "";
  if (prefix && /^\d{4}-\d\d-\d\d([ T]\d\d:\d\d)?$/.test(q)) {
    const text = `${q.replace(" ", "T")}${q.length === 10 ? "T00:00" : ""}`;
    // The browser may read 30 February as 2 March
    const day = new Date(`${text}Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 16) !== text) return { wrong: `There is no such date or time as ${q}.` };
    const date = Date.parse(text);
    return { startkey: `${prefix}${date}`, endkey: `${prefix}~` };
  }
  const start = prefix && !q.startsWith(prefix) ? prefix + q : q;
  return start ? { startkey: start, endkey: `${start}~` } : {};
};
async function exLoad() {
  const asked = ++ex.asked;
  $("ex-clear").hidden = !$("ex-q").value;
  if (!ex.db) return;
  const range = exRange();
  if (range.wrong) {
    $("ex-rows").innerHTML = `<tr><td colspan="3" class="bad">${esc(range.wrong)}</td></tr>`;
    $("ex-prev").disabled = $("ex-next").disabled = true;
    return;
  }
  const p = new URLSearchParams({ include_docs: "true", limit: String(ex.mode === "streams" ? 201 : PAGE + 1) });
  const startkey = ex.cursor[ex.page] ?? range.startkey;
  if (startkey != null) p.set("startkey", JSON.stringify(startkey));
  if (range.endkey) p.set("endkey", JSON.stringify(range.endkey));
  const session = pageSession;
  const r = await exGet(`/o/db/${encodeURIComponent(ex.db)}/_all_docs?${p}`);
  if (session !== pageSession || asked !== ex.asked) return;
  if (r.status !== 200) {
    $("ex-rows").innerHTML = `<tr><td colspan="3" class="bad">${esc(readError(r))}</td></tr>`;
    // Back to the page before is still there
    $("ex-prev").disabled = ex.page === 0;
    $("ex-next").disabled = true;
    return;
  }
  let rows = (r.body.rows || []).map((x) => ({ id: x._id ?? x.id, doc: x._id ? x : x.doc }));
  const more = rows.length > (ex.mode === "streams" ? 200 : PAGE);
  if (more) ex.cursor[ex.page + 1] = rows[rows.length - 1].id;
  rows = rows.slice(0, ex.mode === "streams" ? 200 : PAGE);
  // A stream's state is the document with no ":" in its id
  if (ex.mode === "streams") rows = rows.filter((x) => !String(x.id).includes(":"));
  ex.rows = rows;
  ex.rowsDb = ex.db;
  $("ex-rows").innerHTML = rows.length
    ? rows.map((x, i) => {
        const event = ex.roles[ex.db] === "events" && (eventId(String(x.id)) || {});
        return `<tr>${td("Id", `<button type="button" class="link mono" data-row="${i}" title="${esc(x.id)}">${esc(event?.kind ? `${exTimed() ? "" : `${event.kind} `}${short(event.of)}` : short(String(x.id)))}</button>`)}${event ? td("Time", esc(stamp(event.time))) : td("Revision", esc(x.doc?._rev ?? ""), "mono muted")}${td("Fields", esc(Object.keys(x.doc || {}).filter((k) => !k.startsWith("_")).slice(0, 5).join(", ")) || "–", "muted")}</tr>`;
      }).join("")
    : `<tr><td colspan="3" class="muted">No rows.${exTimed() && $("ex-q").value ? " This list is searched by a date, or a date and time, such as 2026-12-31 14:00." : ""}</td></tr>`;
  $("ex-note").textContent = "";
  $("ex-prev").disabled = ex.page === 0;
  $("ex-next").disabled = !more;
}
$("ex-clear").addEventListener("click", () => {
  $("ex-q").value = "";
  ex.cursor = [null];
  ex.page = 0;
  exLoad();
  $("ex-q").focus();
});
$("ex-db").addEventListener("change", (e) => { ex.db = e.target.value; exSelect(); });
$("ex-modes").addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b) return;
  ex.mode = b.dataset.mode;
  exSelect();
});
let exTimer;
$("ex-q").addEventListener("input", () => { $("ex-clear").hidden = !$("ex-q").value; clearTimeout(exTimer); exTimer = setTimeout(() => { ex.cursor = [null]; ex.page = 0; exLoad(); }, 300); });
/** One page on or back. Where the next one starts is known once the page before it is read */
const exPage = (step) => {
  const page = ex.page + step;
  if (page < 0 || (page && ex.cursor[page] == null)) return;
  ex.page = page;
  exLoad();
};
$("ex-prev").addEventListener("click", () => exPage(-1));
$("ex-next").addEventListener("click", () => exPage(1));
$("ex-rows").addEventListener("click", (e) => {
  const b = e.target.closest("[data-row]");
  if (!b) return;
  const x = ex.rows[Number(b.dataset.row)];
  const event = eventId(String(x.id));
  openDrawer(String(x.id), [["Database", ex.rowsDb], ["Id", x.id], ["Time", event && stamp(event.time)], ["Revision", x.doc?._rev]], JSON.stringify(x.doc ?? null, null, 2));
});

// ---- Entry: this node's own neighbourhood entry, on a tap only
const entryClear = () => {
  $("entry-out").textContent = $("entry-msg").textContent = "";
  $("entry-out").hidden = true;
};
$("entry-copy").addEventListener("click", async () => {
  $("entry-msg").textContent = "Reading…";
  const session = pageSession;
  const r = await signedGet("/o/entry");
  if (session !== pageSession) return;
  if (r.status !== 200 || !r.body.entry) {
    $("entry-out").hidden = true;
    $("entry-msg").textContent = r.body?.error || `Not available (${r.status})`;
    return;
  }
  const text = JSON.stringify(r.body.entry, null, 2);
  $("entry-out").textContent = text;
  $("entry-out").hidden = false;
  $("entry-msg").textContent = (await copyText(text, $("entry-copy"))) ? "Copied. Send it to the operator of the node that will add this one." : "The browser did not copy it. The text below is selected: copy it from there.";
});
