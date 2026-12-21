// Activeledger node agent page. No framework and no requests to anywhere
// but this agent. Every /o/ request is signed with a key held in this
// browser (WebCrypto Ed25519, not extractable), as ActiveCrypto.signBoundRequest
// signs: key hash, timestamp, method, Host, path with query, body sha256.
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
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const duration = (s) => (s === null || s === undefined ? "–" : s < 3600 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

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
const loadKey = async () => {
  owner = (await idb("readonly", (s) => s.get("owner"))) || null;
  return owner;
};
const makeKey = async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const pem = toPem(await crypto.subtle.exportKey("spki", pair.publicKey));
  const record = { privateKey: pair.privateKey, pem, hash: await sha256hex(pem) };
  await idb("readwrite", (s) => s.put(record, "owner"));
  owner = record;
  return record;
};

// ---- signed GET
let lastTs = 0;
let skew = 0;
const signedGet = async (path, retry = true) => {
  // One timestamp per request: the agent accepts each key:timestamp once
  const ts = Math.max(Date.now() + skew, lastTs + 1);
  lastTs = ts;
  const text = [owner.hash, ts, "GET", location.host.toLowerCase(), path, await sha256hex("")].join(":");
  const sig = b64(await crypto.subtle.sign({ name: "Ed25519" }, owner.privateKey, enc.encode(text)));
  const res = await fetch(path, {
    headers: { "x-owner-key": owner.hash, "x-owner-timestamp": String(ts), "x-owner-request-signature": sig },
    cache: "no-store",
  });
  if (res.status === 401 && retry && res.headers.get("x-agent-time")) {
    // Clock skew, or the agent restarted after the timestamp: try once on its clock
    skew = Number(res.headers.get("x-agent-time")) - Date.now();
    return signedGet(path, false);
  }
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

// ---- rendering
const tile = (label, value, note, tone) =>
  `<li class="tile ${tone || ""}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="note">${esc(note || "")}</div></li>`;
const kv = (rows) => rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
const fieldText = (v) => {
  if (v === null || v === undefined) return "–";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "object") return Object.entries(v).map(([k, x]) => `${k}: ${x}`).join(", ");
  return String(v);
};

const render = (d) => {
  const s = d.status || {};
  const q = s.quorum || {};
  const r = d.resources || {};
  const t = d.transactions || {};
  const c = t.counters || null;
  const logs = d.logs || {};
  const err = (logs.byLevel?.ERROR || 0) + (logs.byLevel?.FATAL || 0);
  const diskFree = r.disk ? r.disk.freeBytes / r.disk.totalBytes : null;
  const memAvail = r.memory ? (r.memory.availableBytes ?? r.memory.freeBytes) : null;

  $("sentence").textContent = s.sentence || "No status.";
  $("sentence").className = `strip ${!s.up ? "bad" : q.reached === false ? "warn" : ""}`;
  $("pill").textContent = s.up ? `Up · ${s.statusName}` : "Down";
  $("pill").className = `tag ${s.up ? (s.status === 4 ? "ok" : "warn") : "bad"}`;

  $("tiles").innerHTML = [
    tile("Node", s.up ? "Up" : "Down", s.up ? `Status: ${s.statusName}` : "Not answering", s.up ? "ok" : "bad"),
    tile("Version", s.version || "–", `Build ${s.build ?? "–"}`),
    tile("Role", d.role?.known ? (d.role.supernode ? "Supernode" : "Node") : "–", d.role?.known ? (d.role.hybrid ? "Hybrids on" : "Hybrids off") : "No public config"),
    tile("Nodes home", q.configured ? `${q.home} of ${q.configured}` : "–", q.needed ? `${q.needed} needed for consensus` : "", q.reached === false ? "bad" : q.reached ? "ok" : ""),
    tile("Pending", t.pending ?? "–", "Transactions in flight"),
    tile("Last hour", c ? `${c.lastHour.committed} ok` : "–", c ? `${c.lastHour.failed} failed` : "No counters from the node", c && c.lastHour.failed ? "warn" : ""),
    tile("Disk free", r.disk ? bytes(r.disk.freeBytes) : "–", r.disk ? `of ${bytes(r.disk.totalBytes)}` : "", diskFree !== null && diskFree < 0.1 ? "bad" : ""),
    tile("Memory available", bytes(memAvail), `Node uses ${bytes(r.rss?.node)}`),
    tile("Load", r.load ? r.load[0] : "–", r.cpus ? `${r.cpus} CPUs` : ""),
    tile("Restarts", r.restarts ? r.restarts.all : "–", r.restarts ? `${r.restarts.auto} automatic` : "No stats file", r.restarts && r.restarts.auto ? "warn" : ""),
    tile("Log errors", logs.source === "file" ? err : "–", logs.source === "file" ? `${logs.byLevel?.WARN || 0} warnings` : "No log file set", err ? "bad" : ""),
    tile("Uptime", duration(s.uptimeSeconds), "Node process"),
  ].join("");

  const conn = d.connections?.neighbours || [];
  $("conn").innerHTML = conn.length
    ? conn.map((n) => `<tr><td class="mono" title="${esc(n.reference)}">${esc(short(n.reference))}</td><td class="${n.isHome ? "ok" : "bad"}">${n.isHome ? "Home" : esc(n.state || "Away")}${n.reason ? ` <span class="muted">(${esc(n.reason)})</span>` : ""}</td><td>${esc(n.version || "–")}${n.build ? ` <span class="muted">${esc(n.build)}</span>` : ""}</td><td>${esc(n.p2p || "–")}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No neighbours reported.</td></tr>`;

  const st = d.store || {};
  $("store").innerHTML = (st.databases || []).length
    ? st.databases.map((x) => `<tr><td class="mono">${esc(x.name)}</td><td>${x.error ? `<span class="bad">${esc(x.error)}</span>` : esc(x.docCount)}</td><td>${x.error ? "" : bytes(x.dataSize)}</td></tr>`).join("")
    : `<tr><td colspan="3" class="muted">${esc(st.reason || "No store information.")}</td></tr>`;

  const cfg = d.config || {};
  $("fp").textContent = cfg.fingerprint ? `fingerprint ${cfg.fingerprint}` : "";
  $("cfg").innerHTML = cfg.known
    ? kv([["Written", new Date(cfg.writtenAt).toLocaleString()], ["Volatile data", cfg.volatileExposed ? "Shown (node setting)" : "Hidden"], ...Object.entries(cfg.fields || {}).map(([k, v]) => [k, fieldText(v)])])
    : kv([["Config", cfg.reason || "Not available"]]);

  $("logs").innerHTML = logs.source === "file"
    ? kv([
        ["Lines read", logs.lines],
        ...Object.entries(logs.byLevel || {}).map(([k, v]) => [k, v]),
        ["Error codes", fieldText(logs.byCode)],
        ["Watched messages", fieldText(Object.fromEntries(Object.entries(logs.patterns || {}).filter(([, v]) => v)))],
        ["SPI / catch-up", `${logs.sync?.spi ?? 0} / ${logs.sync?.catchUp ?? 0}`],
        ["Last warning", ago(logs.lastWarnAt)],
        ["Last error", ago(logs.lastErrorAt)],
      ])
    : kv([["Logs", "No log file is set in the agent config."]]);

  const a = d.audit || {};
  $("chain").textContent = a.chain ? (a.chain.ok ? `chain intact · ${a.chain.count}` : `chain broken at line ${a.chain.brokenAtLine}`) : "";
  $("chain").className = `tag ${a.chain?.ok ? "ok" : "bad"}`;
  $("audit").innerHTML = (a.entries || []).slice().reverse()
    .map((e) => `<tr><td>${esc(new Date(e.time).toLocaleTimeString())}</td><td class="mono" title="${esc(e.owner?.keyHash || "")}">${esc(e.owner?.label || "")} ${esc(short(e.owner?.keyHash || ""))}</td><td>${esc(e.action)}</td><td class="mono">${esc(e.request?.path || e.detail || "")}</td><td>${esc(e.result)}</td></tr>`).join("");
};

const ROUTES = ["status", "role", "connections", "transactions", "store", "resources", "config", "logs/summary"];

const refresh = async () => {
  if (!owner && !(await loadKey())) return showSetup();
  const who = await signedGet("/o/whoami");
  if (who.status !== 200) return showSetup();
  $("setup").hidden = true;
  $("dash").hidden = false;
  const d = {};
  await Promise.all(ROUTES.map(async (r) => {
    const res = await signedGet(`/o/${r}`);
    d[r === "logs/summary" ? "logs" : r] = res.status === 200 ? res.body : { error: res.body?.error };
  }));
  const audit = await signedGet("/o/audit?limit=20");
  d.audit = audit.body;
  render(d);
};

const showSetup = () => {
  $("dash").hidden = true;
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
    showKey();
  } catch (e) {
    $("key-err").hidden = false;
    $("key-err").textContent = `This browser cannot make an Ed25519 key (${e.message || e}). Use a current browser over https or on this machine.`;
  }
});
$("copy-pem").addEventListener("click", () => navigator.clipboard?.writeText(owner.pem));
$("refresh").addEventListener("click", () => refresh().catch((e) => ($("sentence").textContent = String(e.message || e))));

refresh().catch((e) => ($("sentence").textContent = String(e.message || e)));
// Refresh every 30 s while the page is visible
setInterval(() => { if (document.visibilityState === "visible" && !$("dash").hidden) refresh().catch(() => {}); }, 30000);
