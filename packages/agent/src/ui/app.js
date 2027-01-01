// Activeledger node agent page. No framework and no requests to anywhere
// but this agent. Every /o/ request is signed with a key held in this
// browser (WebCrypto Ed25519, not extractable), as ActiveCrypto.signBoundRequest
// version 2 signs: key hash, timestamp, method, Host, path with query, body
// sha256 and the agent id (from GET /o/hello), each as its byte length, ":"
// and the field, one per line. The key and the audit head are kept under the
// agent id, so two agents served from one origin do not share them; the
// browser still holds them for the page's origin.
"use strict";

const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();

// ---- theme: dark on first visit, then the owner's choice
const applyTheme = (choice) => {
  if (choice === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", choice);
  for (const b of document.querySelectorAll("[data-theme-choice]")) {
    b.setAttribute("aria-pressed", String(b.dataset.themeChoice === choice));
  }
};
applyTheme(localStorage.getItem("agent-theme") || "dark");
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-theme-choice]");
  if (!b) return;
  localStorage.setItem("agent-theme", b.dataset.themeChoice);
  applyTheme(b.dataset.themeChoice);
});

// ---- the header menu: theme, who is signed in, Sign out. Escape, a press outside (a scroll by touch begins with one) or Tab out of it closes it
const menuOpen = (open, focusButton) => {
  $("menu").hidden = !open;
  $("menu-btn").setAttribute("aria-expanded", String(open));
  if (open) $("menu").querySelector("button:not([hidden])")?.focus();
  else if (focusButton) $("menu-btn").focus();
};
$("menu-btn").addEventListener("click", () => menuOpen($("menu").hidden));
for (const type of ["pointerdown", "click"]) {
  document.addEventListener(type, (e) => {
    if (!$("menu").hidden && !e.target.closest(".menu-wrap")) menuOpen(false);
  });
}
document.addEventListener("focusout", (e) => {
  // Without a next element the browser itself lost focus, or what was pressed takes none
  if (!$("menu").hidden && e.relatedTarget && !e.relatedTarget.closest(".menu-wrap")) menuOpen(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("menu").hidden) menuOpen(false, true);
});

// ---- small helpers
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const sha256hex = async (text) => hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (h) => (h && h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h || "");
const bytes = (n) => {
  if (n === null || n === undefined) return "–";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const ago = (ms) => {
  if (!ms) return "–";
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};
/** A time everywhere on the page, with the date when it is not today */
const stamp = (time) => (!time ? "–" : new Date(time)[new Date(time).toDateString() === new Date().toDateString() ? "toLocaleTimeString" : "toLocaleString"]());
const duration = (s) => (s === null || s === undefined ? "–" : s < 3600 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

/** What tells a control from the others of its list: its id, or its first data attribute */
const controlKey = (el) => el.id || String(Object.entries(el.dataset)[0]);
/** Draws a list again only when it is different, and gives keyboard focus back to the control that had it */
const redraw = (id, html) => {
  const box = $(id);
  const next = box.cloneNode(false);
  next.innerHTML = html;
  // Compared with the page itself: nothing of the node is kept beside it, for sign-out to leave behind
  if (next.innerHTML === box.innerHTML) return;
  const held = document.activeElement?.closest?.(`#${id} *`);
  const key = held && controlKey(held);
  box.innerHTML = html;
  if (held) [...box.querySelectorAll("button, a, select")].find((x) => controlKey(x) === key)?.focus({ preventScroll: true });
};

/** Copies `text` and says so on the button; when the browser refuses, selects the text on the page instead */
const copyText = async (text, button) => {
  let said = "Copied";
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const shown = [...button.closest("dialog, .card").querySelectorAll(".mono")].find((x) => x.textContent === text || x.title === text);
    if (shown) {
      shown.textContent = text;
      getSelection().selectAllChildren(shown);
    }
    said = shown ? "Text selected: copy it" : "Not copied";
  }
  button.dataset.label ??= button.textContent;
  // Behind an open dialog nothing is announced, so each dialog has a line of its own
  const live = (button.closest("dialog") || document).querySelector(".copy-msg");
  button.textContent = live.textContent = said;
  setTimeout(() => {
    button.textContent = button.dataset.label;
    live.textContent = "";
  }, 2500);
  return said === "Copied";
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) copyText(b.dataset.copy, b);
});

/** What a request says when nothing answers at all, in place of the browser's own words */
const UNREACHABLE = "The dashboard agent cannot be reached. Check that this device is online, that activeagent is running on the node's machine, and that any SSH tunnel or VPN you use is open.";
const agentFetch = (path, init) => fetch(path, init).catch((e) => { throw e?.name === "TypeError" ? new Error(UNREACHABLE) : e; });
/** Longest wait for the answers sign-in and sign-out depend on */
const AUTH_MS = 8000;

// ---- the key, in IndexedDB
const db = () => new Promise((resolve, reject) => {
  const r = indexedDB.open("activeagent", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("keys");
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const idb = async (mode, fn) => {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction("keys", mode);
    const req = fn(tx.objectStore("keys"));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
};
const toPem = (spki) => {
  const body = b64(spki).match(/.{1,64}/g).join("\n");
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
};
let owner = null;
// This agent's id, read unsigned from /o/hello
let agentId = "";
// Set while another agent id answers than the one this browser kept state for; the scope does not change until it is acknowledged
let agentWarning = "";
let pendingAgentId = "";
const hello = async () => {
  const res = await agentFetch("/o/hello", { cache: "no-store" });
  const id = res.headers.get("x-agent-id") || "";
  if (!/^[0-9a-f]{32,128}$/.test(id)) throw new Error("The agent did not give its id.");
  const last = await idb("readonly", (s) => s.get("lastAgentId")).catch(() => undefined);
  const held = last ? await idb("readonly", (s) => s.get(`owner:${last}`)).catch(() => undefined) : undefined;
  agentWarning = agentIdChange(last, id, !!held);
  if (agentWarning) {
    pendingAgentId = id;
    return id;
  }
  agentId = id;
  await idb("readwrite", (s) => s.put(id, "lastAgentId"));
  return id;
};
const stateKey = (name) => {
  if (!agentId) throw new Error("No agent id yet, so there is no state key.");
  return `${name}:${agentId}`;
};
const loadKey = async () => {
  if (!agentId) await hello();
  if (agentWarning) return null;
  owner = (await idb("readonly", (s) => s.get(stateKey("owner")))) || null;
  return owner;
};
const makeKey = async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const pem = toPem(await crypto.subtle.exportKey("spki", pair.publicKey));
  const record = { privateKey: pair.privateKey, pem, hash: await sha256hex(pem) };
  if (!agentId) await hello();
  if (!agentId) throw new Error("The agent id is not acknowledged, so the key is not saved.");
  await idb("readwrite", (s) => s.put(record, stateKey("owner")));
  owner = record;
  return record;
};

// ---- signed GET, or a plain GET carrying the passkey session cookie
let lastTs = 0;
let skew = 0;
/** Signed in with a passkey: requests carry the HttpOnly session cookie instead of a signature */
let sessionMode = false;
/** The owner chose this browser's own key (the SSH prototype) over a passkey */
let useKey = false;
/** Goes up at each sign-out: an answer asked for before it is not shown after it */
let pageSession = 0;
// The owner's own use keeps a passkey session open; refreshes alone do not. A click, key or touch
// since the last marked request marks the next one (at most every 30 s) with x-owner-activity
let activeAt = 0;
let activitySent = 0;
for (const ev of ["pointerdown", "keydown", "touchstart"]) addEventListener(ev, () => (activeAt = Date.now()), { capture: true, passive: true });
const activityHeaders = () => {
  if (activeAt <= activitySent || Date.now() - activitySent < 30000) return {};
  activitySent = Date.now();
  return { "x-owner-activity": "1" };
};
// The response itself, so a caller can read a stream (EventSource cannot send these headers)
const signedFetch = async (path, signal, retry = true) => {
  if (sessionMode) return agentFetch(path, { cache: "no-store", credentials: "same-origin", signal, headers: activityHeaders() });
  // One timestamp per request: the agent accepts each key:timestamp once
  const ts = Math.max(Date.now() + skew, lastTs + 1);
  lastTs = ts;
  const fields = [owner.hash, String(ts), "GET", location.host.toLowerCase(), path, await sha256hex(""), agentId];
  const text = ["bound-request-v2", ...fields.map((f) => `${enc.encode(f).length}:${f}`)].join("\n");
  const sig = b64(await crypto.subtle.sign({ name: "Ed25519" }, owner.privateKey, enc.encode(text)));
  const res = await agentFetch(path, {
    headers: {
      "x-owner-key": owner.hash,
      "x-owner-timestamp": String(ts),
      "x-owner-request-signature": sig,
      "x-owner-signature-version": "2",
    },
    cache: "no-store",
    signal,
  });
  const id = res.headers.get("x-agent-id");
  if (res.status === 401 && id && id !== agentId) {
    // Another agent answers here now: /o/hello is read again at the next refresh, which asks before the scope changes
    agentId = "";
    owner = null;
    return res;
  }
  if (res.status === 401 && retry && res.headers.get("x-agent-time")) {
    // Clock skew, or the agent restarted after the timestamp: try once on its clock
    skew = Number(res.headers.get("x-agent-time")) - Date.now();
    return signedFetch(path, signal, false);
  }
  return res;
};
const signedGet = async (path) => {
  const res = await signedFetch(path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

// ---- rendering
const tile = (label, value, note, tone) =>
  `<li class="tile ${tone || ""}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="note">${esc(note || "")}</div></li>`;
// One wrapper per cell, so a narrow layout that labels each cell keeps its content together
const td = (label, html, cls) => `<td data-label="${esc(label)}"${cls ? ` class="${cls}"` : ""}><span>${html}</span></td>`;
const kv = (rows) => rows.map(([k, v, tone]) => `<dt>${esc(k)}</dt><dd${tone ? ` class="${tone}"` : ""}>${esc(v)}</dd>`).join("");
const fieldText = (v) => {
  if (v === null || v === undefined) return "–";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "object") return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(", ") || "none";
  return String(v);
};

/** When the node's status was last read, and what it said */
let statusAt = 0;
let statusText = "";
/** The status line and the header's tag, on every tab. Green only when the node is stable, has enough nodes home, and has a P2P connection to those */
const renderHeader = (s) => {
  if (typeof s?.up !== "boolean") return showStale();
  statusAt = Date.now();
  statusText = s.sentence || "No status.";
  $("sentence").textContent = statusText;
  // Home, with no P2P connection: reached over HTTP only, so its P2P port may be closed
  const sure = s.quorum?.reached !== false && !s.homeUnconnected;
  $("sentence").className = `strip ${!s.up ? "bad" : sure ? "" : "warn"}`;
  $("pill").textContent = s.up ? `Up · ${s.statusName}` : "Down";
  $("pill").className = `tag ${s.up ? (s.status === 4 && sure ? "ok" : "warn") : "bad"}`;
};
/** The status could not be read: says how old the one shown is */
const showStale = () => {
  if ($("tabs").hidden) return;
  $("pill").textContent = statusAt ? ago(statusAt).replace(" ago", " old") : "Not read";
  $("pill").className = "tag warn";
  $("sentence").textContent = `The status cannot be read now.${statusAt ? ` ${ago(statusAt)} it was: ${statusText}` : ""}`;
  $("sentence").className = "strip warn";
};

const render = (d) => {
  const s = d.status || {};
  const known = typeof s.up === "boolean";
  const q = s.quorum || {};
  const r = d.resources || {};
  const t = d.transactions || {};
  const c = t.counters || null;
  const logs = d.logs || {};
  const err = (logs.byLevel?.ERROR || 0) + (logs.byLevel?.FATAL || 0);
  // The node logs an error for a client's mistake too, and old ones stay in the log: only recent ones colour the tile
  const errNow = err && !(logs.lastErrorAt && Date.now() - logs.lastErrorAt > 3600000);
  // A fatal error without a time is one the log has nothing dated after: it counts as recent
  const fatalNow = logs.byLevel?.FATAL && (logs.lastFatalAt ? Date.now() - logs.lastFatalAt <= 3600000 : errNow);
  const diskFree = r.disk ? r.disk.freeBytes / r.disk.totalBytes : null;
  const memAvail = r.memory ? (r.memory.availableBytes ?? r.memory.freeBytes) : null;

  renderHeader(s);

  // What says whether the node is well; the rest is in the list under them. Coloured only when it needs attention
  $("tiles").innerHTML = [
    tile("Nodes home", q.configured ? `${q.home} of ${q.configured}` : "–", [s.homeUnconnected && `${s.homeUnconnected} without a P2P connection`, q.needed && `${q.needed} needed for consensus`].filter(Boolean).join("; "), q.reached === false ? "bad" : q.home < q.configured || s.homeUnconnected ? "warn" : ""),
    tile("Last hour", c ? `${c.lastHour.committed} ok` : "–", c ? `${c.lastHour.failed ? `${c.lastHour.failed} failed, ` : ""}${c.lastHour.refused === undefined ? "Refused ones are not counted by this node's version" : `${c.lastHour.refused} refused by this node`}` : "No counters from the node", c && c.lastHour.failed ? "warn" : ""),
    tile("Disk free", r.disk ? bytes(r.disk.freeBytes) : "–", r.disk ? `of ${bytes(r.disk.totalBytes)}` : "", diskFree !== null && diskFree < 0.1 ? "bad" : ""),
    tile("Log errors", logs.source === "file" ? err : "–", logs.source === "file" ? `${logs.firstAt ? `Since ${stamp(logs.firstAt)}. ` : ""}${logs.lastErrorAt ? `Last one ${ago(logs.lastErrorAt)}. ` : err ? "The last one has no time. " : ""}${logs.byLevel?.WARN || 0} warnings` : "No log file set", fatalNow ? "bad" : errNow ? "warn" : ""),
    ...(s.exposedWithoutAllowFrom ? [tile("Access", "Exposed without allowFrom", "Set allowFrom, or a firewall or front proxy", "warn")] : []),
    ...(s.undeclaredProxy ? [tile("Proxy", "Not in trustedProxies", "Clients behind it share one sign-in budget; add it to trustedProxies", "warn")] : []),
  ].join("");
  $("node").innerHTML = kv([
    ["State", `${!known ? "Status not read" : s.up ? s.statusName : "Not answering"}${s.readAt ? `, read ${ago(Date.parse(s.readAt))}` : ""}`, !known || !s.up ? "bad" : ""],
    ["Version", `${s.version || "–"}, build ${s.build ?? "–"}`],
    ["Role", d.role?.known ? `${d.role.supernode ? "Supernode" : "Node"}, hybrids ${d.role.hybrid ? "on" : "off"}` : "No public config"],
    ["Uptime", duration(s.uptimeSeconds)],
    ["Pending", t.pending === undefined || t.pending === null ? "–" : `${t.pending} transactions in flight on this node`],
    ["Memory available", `${bytes(memAvail)}, the node and its workers use ${bytes(r.rss?.node)}`],
    ["Load", r.load ? `${r.load[0]}${r.cpus ? ` on ${r.cpus} CPUs` : ""}` : "–"],
    ["Restarts", r.restarts ? `${r.restarts.all}, ${r.restarts.auto} automatic` : "No stats file", r.restarts?.auto ? "warn" : ""],
  ]);

  const conn = [...(d.connections?.neighbours || [])].sort((a, b) => !!b.self - !!a.self);
  $("conn").innerHTML = conn.length
    ? conn.map((n) => `<tr>${td("Node", nodeText(n))}${td("State", `<span class="${n.isHome ? "ok" : "bad"}">${n.isHome ? "Home" : esc(n.state || "Away")}</span>${n.reason ? ` <span class="muted">(${esc(n.reason)})</span>` : ""}`)}${td("Version", `${esc(n.version || "–")}${n.build ? ` <span class="muted">${esc(n.build)}</span>` : ""}`)}${td("P2P", esc(n.p2p || "–"), n.isHome && !n.self && n.p2pDown ? "warn" : "")}</tr>`).join("")
    : `<tr><td colspan="4" class="muted">No other nodes reported.</td></tr>`;

  const st = d.store || {};
  $("store-age").textContent = st.readAt ? `read ${ago(Date.parse(st.readAt))}` : "";
  // One failure for every database is said once, with what to set
  $("store-note").hidden = !st.error;
  $("store-note").innerHTML = st.error ? `<span class="bad">${esc(storeText(st))}</span>${st.hint ? ` <span class="muted">${esc(st.hint)}</span>` : ""}` : "";
  $("store").innerHTML = st.error
    ? (st.databases || []).map((x) => `<tr>${td("Database", esc(x.name), "mono")}${td("Size", `<span class="muted">–</span>`)}</tr>`).join("")
    : (st.databases || []).length
      ? st.databases.map((x) => `<tr>${td("Database", esc(x.name), "mono")}${td("Size", x.error ? `<span class="bad">${esc(x.error)}</span>` : bytes(x.dataSize))}</tr>`).join("")
      : `<tr><td colspan="2" class="muted">${esc(st.reason || st.error || "No store information.")}</td></tr>`;

  cvRender(d.config || {});

  $("logs").innerHTML = logs.source === "file"
    ? kv([
        ["Lines read", `${logs.lines}${logs.firstAt ? `, from ${stamp(logs.firstAt)} to ${stamp(logs.lastAt)}` : ""}`],
        ...Object.entries(logs.byLevel || {}).map(([k, v]) => [k, v]),
        ["Error codes", fieldText(logs.byCode)],
        ["Watched messages", fieldText(Object.fromEntries(Object.entries(logs.patterns || {}).filter(([, v]) => v)))],
        ["SPI / catch-up", `${logs.sync?.spi ?? 0} / ${logs.sync?.catchUp ?? 0}`],
        ["Last warning", ago(logs.lastWarnAt)],
        ["Last error", ago(logs.lastErrorAt)],
      ])
    : kv([["Logs", "No log file is set in the agent config."]]);

  const a = d.audit || {};
  // Broken by the full check (start and hourly) or by this read's check
  $("chain-warn").hidden = !(a.chainBroken || a.chain?.ok === false || a.fullVerify?.chain?.ok === false);
  const breaks = a.chain?.breaks || [];
  // Without the owners role the page gets no hashes (they would reveal the hidden end of client addresses): the agent's check only
  const by = a.verifiedBy === "agent" ? " · verified by the agent" : "";
  $("chain").textContent = a.chain ? (a.chain.ok ? `chain intact · ${a.chain.count}${by}` : `chain broken · ${breaks.length} ${breaks.length === 1 ? "break" : "breaks"}, first at ${breaks[0]?.file} line ${breaks[0]?.line}${by}`) : "";
  $("chain").className = `tag ${a.chain?.ok ? "ok" : "bad"}`;
  $("audit-note").textContent = d.auditWarning || "";
  $("audit-warn").hidden = !d.auditWarning;
  auditAdd(a);
};

/** A node of the Connections list: its name or address when the agent gives one, else the short form of its reference */
const nodeText = (n) => {
  const called = n.name || n.address;
  // Not the key hash the Network tab shows: a node keeps it while its key changes
  const ref = `<span title="Reference: a hash of the node's address and port, ${esc(n.reference)}">ref ${esc(short(n.reference))}</span>`;
  const under = [n.name && n.address && esc(n.address), ref].filter(Boolean).join(" · ");
  const self = n.self ? ` <span class="tag">this node</span>` : "";
  return called ? `<strong>${esc(called)}</strong>${self}<div class="muted small mono">${under}</div>` : `<span class="mono">${ref}</span>${self}`;
};

// ---- the audit log: the owners' reads are left out until they are asked for
const auditLog = { rows: new Map(), reads: false, next: null, opened: undefined };
/** What each action is called on the page; one not listed is shown as it is */
const AUDIT_TEXT = {
  read: "Read", start: "Agent started", refused: "Request refused", "refused.summary": "Refused requests, summary", "permission.denied": "Not allowed by role", recovered: "Log recovered after a stop",
  "login.ok": "Signed in", "login.failed": "Sign-in failed", logout: "Signed out", "session.end": "Session ended",
  "claim.used": "Node claimed", "claim.failed": "Claim failed", "claim.reset": "Claim reset on the host", "invite.failed": "Invite failed", "invite.revoke": "Invite revoked",
  "audit.ceiling": "Log is full", "owner.add": "Owner added", "owner.remove": "Owner removed", "owner.invite": "Invite made", "owner.roles": "Roles changed", "owner.confirm": "Owner confirmed on the host", "owners.snapshot": "Owners restated", "owners.unreadable": "Owners file not readable", "passkeys.unreadable": "Passkeys file not readable",
  "approval.grant": "Approved", "approval.use": "Approval used", "approval.cancel": "Approval cancelled", "approval.expire": "Approval expired", "approval.refused": "Approval refused",
  "config.view": "Saw the nodes' addresses", "config.propose": "Config change proposed", "config.queued": "Config change ready for the host", "config.applied": "Config change applied", "config.refused": "Config change refused on the host", "config.rolled-back": "Config rolled back on the host", "config.in-use": "Config change in use",
  "entry.copy": "Entry copied", "live.watch": "Watched Live", "volatile.read": "Read volatile data", "listen.exposed": "Listening beyond this machine", "proxy.undeclared": "Proxy not declared", "audit.size": "Log is large", "tls.ca": "Local CA", "tls.certificate": "Certificate",
  "update.propose": "Update looked up", "update.link": "Release link checked", "update.step": "Update step", "update.cancel": "Update cancelled", "update.refused": "Update refused", "update.revoke": "Update approval taken back", "update.log": "Updater's log", "update.passkey-copy": "Passkey copy for the host", "window.break-glass": "Action windows opened on the host",
};
/** Not there is not the same as not readable: a new node has neither file, but one can also have been removed */
const NO_FILE = { "owners.unreadable": "Owners file not there", "passkeys.unreadable": "Passkeys file not there" };
const auditText = (e) => (/^(missing|ENOENT)$/.test(e.detail) && NO_FILE[e.action]) || (Object.prototype.hasOwnProperty.call(AUDIT_TEXT, e.action) ? AUDIT_TEXT[e.action] : e.action);
/** What an entry's request asked for, in words; another is shown as it is */
const PATH_TEXT = {
  "/o/status": "Status", "/o/role": "Role", "/o/connections": "Connections", "/o/transactions": "Transactions", "/o/store": "Store", "/o/resources": "Resources", "/o/config": "Config", "/o/logs/summary": "Logs", "/o/history": "Graphs",
  "/o/live": "Live", "/o/entry": "This node's entry", "/o/neighbours": "Nodes", "/o/owners": "Owners", "/o/audit": "Audit log", "/o/updates": "Updates", "/o/approve/pending": "Approvals", "/o/whoami": "Sign-in state", "/o/windows": "Action windows", "/o/version": "Version", "/o/sync": "Sync",
};
/** What an entry is about: the approval's action and target, the owner, the page read, the agent's own words with their hashes cut short, and where it came from */
const auditDetail = (e) => {
  const path = e.request?.path?.split("?")[0];
  const a = e.approval;
  return [
    a && approvalText(a), e.subject?.label,
    path && (Object.prototype.hasOwnProperty.call(PATH_TEXT, path) ? PATH_TEXT[path] : path.replace(/^\/o\/db\//, "Explorer: ")),
    NO_FILE[e.action] && auditText(e) === NO_FILE[e.action] ? "" : e.detail,
    e.client?.address && `from ${e.client.address}${e.client.newAddress ? " (new address)" : ""}`,
  ].filter(Boolean).join(" · ").replace(/[0-9a-f]{32,}/g, short);
};
const RESULT_TEXT = { ok: "OK", allowed: "OK", 200: "OK", 202: "OK", 400: "Not valid", 401: "Not signed in", 403: "Not allowed", 404: "Not found", 409: "Refused", 429: "Too many", 502: "Not readable", 503: "Not available" };
/** The result in words. A summary of refusals has a count there, not an HTTP status */
const auditResult = ({ action, request, result: r }) => (action === "refused.summary" || (action === "refused" && !request) ? (r === 1 ? "Once" : `${r} times`) : Object.prototype.hasOwnProperty.call(RESULT_TEXT, r) ? `${RESULT_TEXT[r]}${r > 299 ? ` (${r})` : ""}` : String(r ?? "").replace(/^[a-z]/, (c) => c.toUpperCase()));
const auditPath = (before) => `/o/audit?limit=100${auditLog.reads ? "" : "&events=1"}${before ? `&before=${before}` : ""}`;
/**
 * Adds a page of entries to those shown. The latest page also takes away what
 * a log that started again no longer has, and starts afresh when it does not
 * reach back to the last entry held: Older then goes on from it, over what
 * was written between.
 */
const auditAdd = (page, older) => {
  const entries = page.entries || [];
  if (!older) {
    const last = Math.max(0, ...entries.map((e) => e.seq));
    const held = Math.max(0, ...auditLog.rows.keys());
    if (held > last && (entries.length || page.next === null)) auditLog.rows.clear();
    if (held && page.next > held + 1) auditLog.rows.clear();
  }
  if (older || !auditLog.rows.size) auditLog.next = page.next ?? null;
  for (const e of entries) auditLog.rows.set(e.seq, e);
  auditDraw();
};
const auditRows = () => groupAudit([...auditLog.rows.values()].sort((a, b) => a.seq - b.seq));
/** To the button of the row that holds this entry: a newer one may have joined it, whose button it then is */
const auditFocus = (seq) => {
  const row = auditRows().find((r) => r.all.some((e) => String(e.seq) === seq));
  if (row) $("audit").querySelector(`[data-audit="${row.e.seq}"]`)?.focus({ preventScroll: true });
};
const auditDraw = () => {
  const held = document.activeElement?.closest?.("#audit [data-audit]")?.dataset.audit;
  const rows = auditRows();
  $("audit-older").hidden = !auditLog.next;
  $("audit").innerHTML = rows.length
    ? rows.map(({ e, count, first }) => {
        const who = e.owner?.keyHash ? `${esc(e.owner?.label || "")} <span class="mono muted" title="${esc(e.owner.keyHash)}">${esc(short(e.owner.keyHash))}</span>` : e.owner?.claimed ? "key not pinned" : esc(e.owner?.label || "–");
        return `<tr class="${auditLog.reads && e.action !== "read" ? "event" : ""}">${td("Time", `${esc(stamp(e.time))}${count > 1 ? `<div class="muted small">first ${esc(stamp(first))}</div>` : ""}`)}${td("Owner", who)}${td("Action", `<button type="button" class="link" data-audit="${esc(e.seq)}" aria-haspopup="dialog">${esc(auditText(e))}</button>${count > 1 ? `<span class="count" aria-label="${count} times">×${count}</span>` : ""}`)}${td("Detail", esc(auditDetail(e)))}${td("Result", esc(auditResult(e)))}</tr>`;
      }).join("")
    : `<tr><td colspan="5" class="muted">Nothing but reads in the latest entries.</td></tr>`;
  if (held) auditFocus(held);
};
// The entries of a row as they were written, for whoever needs them to the letter
$("audit").addEventListener("click", (event) => {
  const seq = event.target.closest("[data-audit]")?.dataset.audit;
  const row = seq && auditRows().find((r) => String(r.e.seq) === seq);
  if (!row) return;
  auditLog.opened = seq;
  // `repeat` is what the agent says for folding, not part of the entry
  openDrawer(auditText(row.e), null, row.all.map(({ repeat, ...e }) => JSON.stringify(e, null, 2)).join("\n"));
});
// The browser goes back to the button that opened the dialog, unless the list was drawn again behind it
$("drawer").addEventListener("close", () => {
  const seq = auditLog.opened;
  auditLog.opened = undefined;
  if (seq) auditFocus(seq);
});
$("audit-older").addEventListener("click", async () => {
  const session = pageSession;
  const { next, reads } = auditLog;
  if (!next) return;
  $("audit-older").disabled = true;
  $("audit-msg").textContent = "Reading…";
  try {
    const r = await signedGet(auditPath(next));
    if (r.status !== 200) throw new Error(r.body.error || `Not readable (${r.status})`);
    // Asked for something else meanwhile, or signed out
    if (session !== pageSession || reads !== auditLog.reads || next !== auditLog.next || $("tabs").hidden) return;
    auditAdd(r.body, true);
    $("audit-msg").textContent = r.body.entries.length ? "" : auditLog.next ? "Only reads in that part. Press Older to look further back." : "This is the start of the log.";
  } catch (e) {
    $("audit-msg").textContent = String(e.message || e);
  } finally {
    $("audit-older").disabled = false;
  }
});
$("audit-reads").addEventListener("click", async () => {
  auditLog.reads = !auditLog.reads;
  $("audit-reads").setAttribute("aria-pressed", String(auditLog.reads));
  $("audit-reads").textContent = auditLog.reads ? "Hide reads" : "Show reads";
  $("audit-msg").textContent = "";
  const session = pageSession;
  const { reads } = auditLog;
  const r = await signedGet(auditPath()).catch(() => ({ body: {} }));
  if (session !== pageSession) return;
  if (r.status !== 200) return void ($("audit-msg").textContent = r.body.error || "The log cannot be read now.");
  if (reads !== auditLog.reads || $("tabs").hidden) return;
  auditLog.rows.clear();
  auditAdd(r.body);
});
/** At sign-out: nothing of the log, or of what Status and the header showed, stays in the page */
const statusClear = () => {
  for (const id of ["tiles", "conn", "node", "store", "logs", "store-age", "store-note", "chain", "audit-note", "who"]) $(id).innerHTML = "";
  $("store-note").hidden = $("chain-warn").hidden = $("who").hidden = $("signout").hidden = true;
  $("pill").textContent = "Not signed in";
  $("pill").className = "tag";
  $("sentence").textContent = "Not signed in. Press Refresh to sign in.";
  $("sentence").className = "strip";
  statusAt = 0;
  statusText = "";
  cvClear();
  auditLog.rows.clear();
  auditLog.next = null;
  $("audit").innerHTML = "";
  $("audit-older").hidden = true;
  $("audit-msg").textContent = "";
  $("audit-warn").hidden = true;
};

/** The store panel's one line: a failure shared by every database (its hint follows, muted) */
const storeText = (st) => {
  return st.error ? `${st.error[0].toUpperCase()}${st.error.slice(1)}.` : "";
};

// Repeated reads of one route by one owner with one result fold into one
// row with a count, so starts, refusals, volatile reads and owner changes stand out.
// Anything else folds only with the same again straight after it: the same in all but its time and place in the log.
// Where the agent hides part of an address, its `repeat` says whether an entry is the same in full as the one before it
const groupAudit = (entries) => {
  const rows = [];
  const reads = new Map();
  let last;
  for (const e of entries.slice().reverse()) {
    const { seq, time, prev, hash, repeat, ...rest } = e;
    const key = JSON.stringify(e.action === "read" ? [e.owner?.keyHash, e.owner?.label, String(e.request?.path || "").split("?")[0], e.result] : rest);
    const row = e.action === "read" ? reads.get(key) : last?.key === key && last.all.at(-1).repeat !== false ? last : undefined;
    if (row) { row.count++; row.first = e.time; row.all.push(e); continue; }
    const r = { e, key, count: 1, all: [e] };
    rows.push(r);
    if (e.action === "read") reads.set(key, r);
    else last = r;
  }
  return rows;
};

// The audit head this browser saw last ({first, seq, hash}), kept in IndexedDB.
// The chain cannot show lines cut from its end; a head that goes backwards
// can, and `first` (the hash of entry 1) shows a log that started again. A
// warning stays until it is acknowledged, which keeps the head now seen. An
// anchor kept off this machine is slice 3.
let pendingHead;
// A check already running is shared, so two refreshes do not race on pendingHead
let headCheck;
const checkAuditHead = (audit) => {
  if (!headCheck) headCheck = checkAuditHeadOnce(audit).finally(() => (headCheck = undefined));
  return headCheck;
};
const checkAuditHeadOnce = async (audit) => {
  const head = audit?.chain?.head;
  pendingHead = undefined;
  if (!head) return "";
  const seen = await idb("readonly", (s) => s.get(stateKey("auditHead"))).catch(() => undefined);
  const now = { first: audit.chain.first, seq: head.seq, hash: head.hash };
  const warning = await auditHeadWarning(seen, audit.chain, async (seq) => {
    const held = (audit.entries || []).find((e) => e.seq === seq);
    return held || (await signedGet(`/o/audit?after=${seq - 1}&limit=1`)).body?.entries?.[0];
  });
  if (warning) pendingHead = now;
  else await idb("readwrite", (s) => s.put(now, stateKey("auditHead")));
  return warning;
};

document.addEventListener("click", async (e) => {
  if (e.target.closest("#agent-ack") && agentWarning) {
    agentId = pendingAgentId;
    await idb("readwrite", (s) => s.put(agentId, "lastAgentId"));
    agentWarning = "";
    $("agent-ack").hidden = true;
    return refresh().catch((err) => ($("sentence").textContent = String(err.message || err)));
  }
  if (!e.target.closest("#audit-ack") || !pendingHead) return;
  await idb("readwrite", (s) => s.put(pendingHead, stateKey("auditHead")));
  pendingHead = undefined;
  $("audit-warn").hidden = true;
});

const ROUTES = ["status", "role", "connections", "transactions", "store", "resources", "config", "logs/summary"];

/** The certificate's fingerprint the agent reports, at the foot of the sign-in page and the Status page; text only */
const showFingerprint = (fp) => {
  for (const el of document.querySelectorAll(".tls-fp")) {
    el.hidden = !fp;
    el.querySelector("span").textContent = fp || "";
  }
};

/** The node's name the agent reports, in the header, the sign-in page and the browser's tab; bounded, and text only. Without one, what the page came with */
const showNodeName = (name) => {
  const text = [...(typeof name === "string" ? name : "")].slice(0, 64).join("");
  document.title = text ? `${text} · Activeledger` : "Activeledger Node";
  for (const el of document.querySelectorAll(".node-name")) {
    el.textContent = text || "Node";
    el.title = text;
  }
  document.querySelector(".login-node").hidden = !text;
};

const refresh = async () => {
  $("agent-ack").hidden = true;
  const session = pageSession;
  // A sign-out the agent has not confirmed is asked for again first: its session would open the page
  if (logoutOwed) await logout();
  const state = await authState().catch(() => null);
  if (session !== pageSession) return;
  // Signed in, and the agent did not answer: not a sign-out, so the page stays, with its status marked as old
  const unread = () => {
    if (!$("tabs").hidden) throw new Error("The agent cannot be read now.");
  };
  if (!state) {
    unread();
    throw new Error(UNREACHABLE);
  }
  showFingerprint(typeof state.certificateFingerprint === "string" ? state.certificateFingerprint : "");
  sessionMode = !!state.signedIn;
  // A page opened again with a session still open: the agent id scopes this browser's saved state (the audit head)
  if (sessionMode && !agentId) {
    await hello();
    if (agentWarning) return showAgentWarning();
  }
  if (sessionMode) showNodeName(state.nodeName);
  if (!sessionMode) {
    // Without a session: this browser's pinned key, or the sign-in screen when passkeys are on
    const noAuth = () => {
      if (agentWarning) showAgentWarning();
      else if (state.passkeys && !useKey) showLogin(state);
      else showSetup();
      // The name set for anyone to see, after the one owners saw is gone
      showNodeName(state.nodeName);
    };
    if (!owner && !(await loadKey())) return noAuth();
    const who = await signedGet("/o/whoami");
    if (session !== pageSession) return;
    if (who.status !== 200 && who.status !== 401 && who.status !== 403) unread();
    if (who.status !== 200) return noAuth();
    // Signed in with this browser's key: the state above has no session to show the host's name to
    state.nodeName = who.body.nodeName;
    showNodeName(who.body.nodeName);
  }
  $("setup").hidden = true;
  $("login").hidden = true;
  showSession(state);
  applyRoles();
  signedIn();
  refreshApprovals().catch(() => {});
  refreshOwners().catch(() => {});
  const d = {};
  await Promise.all(ROUTES.map(async (r) => {
    const res = await signedGet(`/o/${r}`);
    d[r === "logs/summary" ? "logs" : r] = res.status === 200 ? res.body : { error: res.body?.error };
  }));
  const audit = await signedGet(auditPath());
  d.audit = audit.body;
  d.auditWarning = await checkAuditHead(audit.body);
  if (session !== pageSession) return;
  render(d);
};

const showAgentWarning = () => {
  $("dash").hidden = true;
  $("setup").hidden = true;
  signedOut();
  $("pill").textContent = "Not signed in";
  $("pill").className = "tag";
  $("sentence").textContent = agentWarning;
  $("sentence").className = "strip bad";
  $("agent-ack").hidden = false;
};

const showSetup = () => {
  $("dash").hidden = true;
  $("login").hidden = true;
  showSession(null);
  signedOut();
  $("setup").hidden = false;
  $("pill").textContent = "Not signed in";
  $("pill").className = "tag";
  $("sentence").textContent = owner ? "This browser's key is not pinned at the node yet." : "This browser has no key yet.";
  $("sentence").className = "strip warn";
  if (owner) showKey();
};
const showKey = () => {
  $("key-out").hidden = false;
  $("key-pem").textContent = owner.pem;
  $("key-hash").textContent = owner.hash;
};

$("make-key").addEventListener("click", async () => {
  try {
    $("key-err").hidden = true;
    await makeKey();
    showSetup();
  } catch (e) {
    $("key-err").hidden = false;
    $("key-err").textContent = `This browser cannot make an Ed25519 key (${e.message || e}). Use a current browser over https or on this machine.`;
  }
});
// From Status to the config itself, not the top of its tab; after the address has changed the view
document.addEventListener("click", (e) => {
  if (!e.target.closest("#cfg-link")) return;
  setTimeout(() => {
    const heading = $($("cv").hidden ? "cfg-h" : "cv-h");
    heading.scrollIntoView();
    heading.focus({ preventScroll: true });
  }, 0);
});
$("copy-pem").addEventListener("click", () => copyText(owner.pem, $("copy-pem")));
const refreshFailed = (e) => {
  if (!$("tabs").hidden) return showStale();
  $("sentence").textContent = String(e.message || e);
  $("sentence").className = "strip bad";
};
$("refresh").addEventListener("click", () => {
  refresh().catch(refreshFailed);
  // The page of rows open now; without one yet, the refresh opens the Explorer
  if (view === "explorer" && !$("tabs").hidden && ex.dbs) exLoad();
});

// After every page script has run (login.js and views.js follow this one)
document.addEventListener("DOMContentLoaded", () => refresh().catch(refreshFailed));

/** Every 30 s while the page is visible, and when it is shown again: everything on Status and Owners, and only the header's status, chain check and count of approvals on the others, with the config on Network and the readings on Graphs */
const POLL_MS = 30000;
/** By the times the agent last gave, and the owner's use since, the passkey session has ended */
const sessionOver = () => {
  const s = sessionMode ? authInfo?.session : null;
  return !!s && Date.now() > Math.min(Date.parse(s.expiresAt), Math.max(Date.parse(s.idleEndsAt), activitySent + s.idleMinutes * 60000));
};
const poll = async () => {
  if ($("tabs").hidden) return;
  // Also while the page is not in view, and when the agent does not answer
  if (sessionOver()) {
    const session = pageSession;
    const state = await authState().catch(() => null);
    if (session !== pageSession) return;
    if (!state) return signedOut();
    if (!state.signedIn) return refresh();
  }
  if (document.visibilityState !== "visible") return;
  // A read that never answers leaves the old status: say how old it is
  if (Date.now() - statusAt > POLL_MS * 2) showStale();
  if (view === "status" || view === "owners" || (!sessionMode && !owner)) return refresh();
  const session = pageSession;
  const r = await signedGet("/o/status");
  if (session !== pageSession) return;
  if (r.status === 401) return refresh();
  renderHeader(r.status === 200 ? r.body : null);
  if (r.status === 200) $("chain-warn").hidden = !r.body.chainBroken;
  if (view === "network") await cvRefresh().catch(() => {});
  if (view === "graphs") await graphsRefresh();
  await refreshApprovals().catch(() => {});
};
setInterval(() => poll().catch(showStale), POLL_MS);
document.addEventListener("visibilitychange", () => poll().catch(showStale));
