// The config view of the Network tab: what must be the same on every node,
// with a code to read to another administrator, and a comparison with another
// node's report. The report is pasted or opened here and read in this page
// only; everything in it is treated as text.
"use strict";

const CV_GROUPS = { network: "Network", security: "Security", nodes: "Nodes", packages: "Contract packages" };
const CV_LABEL = {
  "chain.id": "Chain id",
  build: "Build level",
  "consensus.reached": "Votes needed",
  hybrid: "Hybrid rules",
  "security.signedConsensus": "Sign messages between nodes",
  "security.encryptedConsensus": "Encrypt messages between nodes",
  "security.hardenedKeys": "New key for every transaction",
  "security.signedOutputs": "Signatures for output streams",
  "security.territorial": "Territorial mode",
  "security.contractIsolation": "How contracts are run",
  "security.contractEgress.storage": "Contracts and the store's port",
  "security.contractEgress.verifyTls": "Verify TLS for contract requests",
  "security.contractEgress.timeoutSeconds": "Contract request time limit",
  "security.contractEgress.maxResponseBytes": "Contract response limit",
  "security.deploy.enforceContractOwnership": "Only a contract's deployer may update it",
  "security.deploy.allowlist": "Identities that may deploy",
  contractCheckTimeout: "How often a contract's time is checked",
  contractMaxTimeout: "Longest a contract may run",
  neighbourhood: "A node's key that cannot be read",
  debug: "Debug logging",
  "autostart.restore": "Start the restore process with the node",
  remote: "Allow activeledger reload",
  p2pStream: "Connect to other nodes over TCP",
  p2pStreamServer: "Accept other nodes over TCP",
  tooFewNodesSeconds: "Wait when too few nodes are up",
  "log.format": "Log format",
  "dashboard.exposeVolatile": "Volatile data on the dashboard",
  "dashboard.storeView": "Dashboard reads the store through the node",
};
/** How the number of a setting is written. Nothing is rounded away: two nodes' values are compared by eye */
const CV_UNIT = [
  [/axResponseBytes$/, (n) => `${bytes(n)} (${n} bytes)`],
  [/^tooFewNodesSeconds$/, (n) => (n ? `${n} s` : "Off")],
  [/imeoutSeconds$/, (n) => `${n} s`],
  [/^contractCheckTimeout$/, (n) => `${n / 1000} s`],
  [/^contractMaxTimeout$/, (n) => `${n} min`],
];
const CV_FOUND = { contracts: "Contracts folder", node: "Node folder", engine: "With the engine", nodejs: "Built in to Node.js", other: "Another folder" };
/** Larger than any report, and small enough to read at once */
const CV_MAX = 1024 * 1024;

const cv = { cfg: null, other: null, all: false };

/** The short form of a code: 7F3A-91C2 */
const cvCode = (hash) => `${hash.slice(0, 4)}-${hash.slice(4, 8)}`.toUpperCase();

const cvLabel = (row) => {
  if (row.group === "nodes") return `Node ${short(row.id)}`;
  if (row.group === "packages") {
    const [namespace, ...name] = row.id.split(" ");
    return `${name.join(" ")}, for namespace ${namespace}`;
  }
  const http = /^security\.namespace\.(.+)\.allowHttp$/.exec(row.id);
  if (http) return `Hosts without TLS, for namespace ${http[1]}`;
  const allowed = /^security\.contractEgress\.allow\.(.+)$/.exec(row.id);
  if (allowed) return `Store paths open to ${allowed[1]}`;
  return Object.prototype.hasOwnProperty.call(CV_LABEL, row.id) ? CV_LABEL[row.id] : row.id;
};

/** The least yes votes that reach the percentage, counted as the node counts them */
const cvVotes = (nodes, percent) => {
  for (let votes = 1; votes < nodes; votes++) if ((votes / nodes) * 100 >= percent) return votes;
  return nodes;
};

const cvValue = (row, rows) => {
  const v = row.value;
  if (row.group === "nodes") return v ? `Listed, signing key ${short(v)}` : "Listed";
  if (row.group === "note") return v === null ? "Set: compare it by hand" : `${v} ${v === 1 ? "entry" : "entries"}`;
  if (row.id === "consensus.reached" && typeof v === "number") {
    const nodes = rows.filter((r) => r.group === "nodes").length;
    return nodes ? `${v}%, ${cvVotes(nodes, v)} of ${nodes} nodes` : `${v}%`;
  }
  if (v === null || v === undefined) return "Not set";
  if (typeof v === "boolean") return v ? "On" : "Off";
  const unit = typeof v === "number" && CV_UNIT.find(([id]) => id.test(row.id));
  if (unit) return unit[1](v);
  return Array.isArray(v) ? v.join(", ") : String(v);
};

/** The rows of both sides, each once; `same` is false when a side has no such row or another value */
const cvPairs = (mine, theirs) => {
  const pairs = new Map();
  const put = (rows, side) => {
    const seen = new Map();
    for (const row of rows) {
      const id = JSON.stringify([row.group, row.id]);
      const n = (seen.get(id) || 0) + 1;
      seen.set(id, n);
      const at = `${n} ${id}`;
      pairs.set(at, { ...pairs.get(at), [side]: row });
    }
  };
  put(mine, "mine");
  put(theirs, "theirs");
  return [...pairs.values()].map((p) => ({ ...p, row: p.mine || p.theirs, same: !!p.mine && !!p.theirs && JSON.stringify(p.mine.value) === JSON.stringify(p.theirs.value) }));
};

const cvReport = (cfg) => ({
  report: "activeledger config",
  v: 1,
  node: cfg.reportName || "",
  time: cfg.writtenAt,
  engine: cfg.view.engine,
  format: cfg.view.format,
  code: cfg.view.code,
  groups: cfg.view.groups,
  rows: cfg.view.rows.map(({ group, id, value }) => ({ group, id, value })),
});

/** Another node's report as text; throws with what to say when it is not one */
const cvRead = (text) => {
  if (text.length > CV_MAX) throw new Error("That is too large to be a report.");
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    throw new Error("That is not a report. Paste all of it, from the first { to the last }.");
  }
  const hash = (h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
  const plain = (v) => v === null || typeof v === "boolean" || Number.isFinite(v) || (typeof v === "string" && v.length <= 200);
  const row = (x) =>
    x && typeof x === "object" && (x.group === "note" || Object.keys(CV_GROUPS).includes(x.group)) && typeof x.id === "string" && x.id.length <= 400 &&
    (plain(x.value) || (Array.isArray(x.value) && x.value.length <= 200 && x.value.every((i) => typeof i === "string" && i.length <= 200)));
  if (!r || typeof r !== "object" || r.report !== "activeledger config" || r.v !== 1 || !Number.isInteger(r.format)) throw new Error("That is not a config report from a dashboard.");
  if (!hash(r.code) || !r.groups || !Object.keys(CV_GROUPS).every((g) => hash(r.groups[g])) || !Array.isArray(r.rows) || r.rows.length > 5000 || !r.rows.every(row)) throw new Error("The report is not complete. Save or copy it again on that node.");
  return {
    node: typeof r.node === "string" && r.node.trim() ? r.node.trim().slice(0, 64) : "the other node",
    time: Number.isFinite(Date.parse(r.time)) ? r.time : null,
    engine: typeof r.engine === "string" ? r.engine.slice(0, 64) : null,
    format: r.format,
    code: r.code,
    groups: r.groups,
    rows: r.rows.map(({ group, id, value }) => ({ group, id, value })),
  };
};

const cvRender = (cfg) => {
  cv.cfg = cfg;
  const view = cfg.known ? cfg.view : undefined;
  for (const id of ["cv", "cv-match", "cv-packages", "cv-local"]) $(id).hidden = !view;
  $("cfg-card").hidden = !!view;
  $("cfg-line").innerHTML = `${view ? `Config matching code <span class="mono">${esc(cvCode(view.code))}</span>. ` : cfg.known && cfg.view === undefined ? `Config fingerprint <span class="mono">${esc(cfg.fingerprint)}</span>, written ${esc(stamp(cfg.writtenAt))}. ` : ""}<a href="#network" id="cfg-link">See the config</a>`;
  if (!view) {
    // An older node: its fields and fingerprint, as before
    $("fp").textContent = cfg.fingerprint && cfg.view !== null ? `fingerprint ${cfg.fingerprint} as of ${stamp(cfg.writtenAt)}` : "";
    $("cfg").innerHTML = !cfg.known
      ? kv([["Config", cfg.reason || "Not available"]])
      : cfg.view === null
        ? kv([["Config", "The node has not read this network's settings from the ledger yet. It writes them here once it has"]])
        : kv([["Written", stamp(cfg.writtenAt)], ["Volatile data", cfg.volatileExposed ? "Shown (node setting)" : "Hidden"], ...Object.entries({ "security.namespace": "not reported", ...cfg.fields }).map(([k, v]) => [k, fieldText(v)])]);
    return;
  }
  const comparable = cv.other && cv.other.format === view.format;
  const other = comparable ? cv.other : null;
  const pairs = cvPairs(view.rows, other ? other.rows : []);
  const differ = other ? pairs.filter((p) => !p.same) : [];
  // In no code, so never said to match: shown with the differences, for a person to compare
  const byHand = other ? pairs.filter((p) => p.row.group === "note") : [];
  const count = (list) => (list.length ? `${list.length} ${list.length === 1 ? "differs" : "differ"} from ${other.node}` : `Differs from ${other.node}`);

  $("cv-code").textContent = cvCode(view.code);
  $("cv-unread").hidden = !cfg.addressesUnread;
  $("cv-when").textContent = `Read by the node ${stamp(cfg.writtenAt)}, when it started or its config was last reloaded. Engine ${view.engine || "–"}, Node.js ${view.nodejs || "–"}.`;
  $("cv-groups").innerHTML = Object.entries(CV_GROUPS)
    .map(([g, label]) => {
      const same = other && other.groups[g] === view.groups[g];
      return `<li${other && !same ? ` class="differs"` : ""}><div class="muted">${label}</div><div class="code">${esc(cvCode(view.groups[g]))}</div>${other ? `<span class="${same ? "ok" : "warn"}">${esc(same ? `Matches ${other.node}` : count(differ.filter((p) => p.row.group === g)))}</span>` : ""}</li>`;
    })
    .join("");
  $("cv-result").hidden = !cv.other;
  if (cv.other) {
    const engines = view.engine && cv.other.engine && view.engine !== cv.other.engine ? ` ${cv.other.node} runs engine ${cv.other.engine}, this node ${view.engine}.` : "";
    const settings = byHand.length === 1 ? "1 setting is" : `${byHand.length} settings are`;
    const hand = `${byHand.length ? ` ${settings} not covered by the code: compare ${byHand.length === 1 ? "it" : "them"} by hand, below.` : ""} The nodes' addresses are in no code: compare them too.`;
    $("cv-result").className = `strip ${!other || cv.other.code !== view.code || differ.length || byHand.length ? "warn" : ""}`;
    $("cv-result-text").textContent = !other
      ? `${cv.other.node} cannot be compared: the two nodes make their codes in different ways. Update both nodes to the same release.${engines}`
      : cv.other.code !== view.code
        ? `This node does not match ${other.node}: its code is ${cvCode(other.code)}.${hand}${engines}`
        : `${byHand.length || differ.length ? `The codes match ${other.node}.` : `This node matches ${other.node}.`}${hand}${engines}`;
  }

  // ---- the table of what must match
  const only = !!other && !cv.all;
  $("cv-seg").innerHTML = other ? `<button type="button" data-cv="diff" aria-pressed="${only}">Differences (${differ.length})${byHand.length ? `, by hand (${byHand.length})` : ""}</button><button type="button" data-cv="all" aria-pressed="${!only}">All (${pairs.length})</button>` : "";
  $("cv-head").innerHTML = `<tr><th scope="col">Setting</th><th scope="col">${other ? "This node" : "Value"}</th>${other ? `<th scope="col">${esc(other.node)}${other.time ? `, ${esc(stamp(other.time))}` : ""}</th>` : ""}</tr>`;
  const lists = view.addresses?.lists || {};
  const place = new Map((view.addresses?.nodes || []).map((n) => [n.key, n.address]));
  const order = [...Object.keys(CV_GROUPS), "note"];
  const cell = (row, rows, absent) => {
    if (!row) return `<span class="warn">${absent}</span>`;
    const changed = row.default !== undefined && JSON.stringify(row.default) !== JSON.stringify(row.value) ? ` <span class="tag">changed from default</span>` : "";
    return `${esc(cvValue(row, rows))}${changed}`;
  };
  const shown = (only ? pairs.filter((p) => !p.same || p.row.group === "note") : pairs).slice().sort((a, b) => order.indexOf(a.row.group) - order.indexOf(b.row.group));
  $("cv-rows").innerHTML = shown.length
    ? shown
        .map((p) => {
          const { group, id } = p.row;
          const absent = { nodes: "Not listed", packages: "Not approved" }[group] || "Not set";
          const under = group === "nodes" ? place.get(id) || "" : group === "packages" || cvLabel(p.row) === id ? "" : id;
          const own = p.mine && Object.prototype.hasOwnProperty.call(lists, id) ? `<div class="muted small mono">${lists[id].map(esc).join("<br>")}</div>` : "";
          const name = `<span class="set"><strong${group === "nodes" ? ` title="${esc(id)}"` : ""}>${esc(cvLabel(p.row))}</strong>${under ? `<span class="muted small mono">${esc(under)}</span>` : ""}${group === "note" ? `<span class="tag">not in the code</span>` : ""}</span>`;
          return `<tr${other && !p.same ? ` class="differs"` : ""}>${td("Setting", name)}${td("This node", `<span>${cell(p.mine, view.rows, absent)}${own}</span>`)}${other ? td("Other node", `<span>${cell(p.theirs, other.rows, absent)}</span>`) : ""}</tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="muted">Nothing shown here differs.</td></tr>`;

  // ---- packages and this machine
  const packages = view.rows.filter((r) => r.group === "packages");
  $("cv-engine").textContent = `Contracts of every namespace may also use @activeledger/activecontracts and @activeledger/activetoolkits, which come with the engine (${view.engine || "–"}). Packages are looked up when the node starts: restart it after you add, update or remove one.`;
  $("cv-package-rows").innerHTML = packages.length
    ? packages
        .map((r) => {
          const [namespace, ...name] = r.id.split(" ");
          return `<tr>${td("Namespace", esc(namespace))}${td("Package", esc(name.join(" ")), "mono")}${td("Version", r.found ? esc(r.value) : `<span class="bad">Approved, ${esc(r.value)}</span>`)}${td("Found in", esc(CV_FOUND[r.found] || "–"))}</tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="muted">No other packages are approved.</td></tr>`;
  $("cv-local-rows").innerHTML = view.local
    .map((r) => `<tr>${td("Setting", `<span class="set"><strong>${esc(cvLabel(r))}</strong>${cvLabel(r) === r.id ? "" : `<span class="muted small mono">${esc(r.id)}</span>`}</span>`)}${td("Value", `<span>${cell(r, view.rows)}</span>`)}</tr>`)
    .join("");
};

/** Reads the config again while the tab is open, and draws it only when it changed, so what is typed or focused stays */
const cvRefresh = async () => {
  const session = pageSession;
  const r = await signedGet("/o/config");
  if (r.status !== 200 || session !== pageSession || JSON.stringify({ ...r.body, asOf: 0 }) === JSON.stringify({ ...cv.cfg, asOf: 0 })) return;
  cvRender(r.body);
};

/** At sign-out: nothing of this node's config, or of a report, stays in the page */
const cvClear = () => {
  cv.cfg = cv.other = null;
  cv.all = false;
  cvForm(false);
  for (const id of ["cv-code", "cv-when", "cv-groups", "cv-result-text", "cv-seg", "cv-engine", "cv-head", "cv-rows", "cv-package-rows", "cv-local-rows", "cfg", "cfg-line", "fp"]) $(id).textContent = "";
};

const cvForm = (open) => {
  $("cv-form").hidden = !open;
  $("cv-text").value = "";
  $("cv-file").value = "";
  $("cv-msg").textContent = "";
  if (open) $("cv-text").focus();
};
const cvCompare = (text) => {
  try {
    cv.other = cvRead(text);
  } catch (e) {
    $("cv-msg").textContent = e.message;
    return;
  }
  cv.all = false;
  cvForm(false);
  $("cv-match-more").open = true;
  cvRender(cv.cfg);
  $("cv-result").focus();
};

// Long lists: closed at first on a phone, where they would be most of the page
if (globalThis.matchMedia?.("(max-width: 700px)").matches) for (const more of document.querySelectorAll("details.fold")) more.open = false;

$("cv-compare").addEventListener("click", () => cvForm($("cv-form").hidden));
$("cv-close").addEventListener("click", () => {
  cvForm(false);
  $("cv-compare").focus();
});
$("cv-go").addEventListener("click", () => cvCompare($("cv-text").value));
$("cv-file").addEventListener("change", async () => {
  const file = $("cv-file").files[0];
  if (!file) return;
  if (file.size > CV_MAX) $("cv-msg").textContent = "That is too large to be a report.";
  else {
    const session = pageSession;
    const text = await file.text();
    if (session === pageSession) cvCompare(text);
  }
});
$("cv-stop").addEventListener("click", () => {
  cv.other = null;
  cvRender(cv.cfg);
  $("cv-compare").focus();
});
$("cv-seg").addEventListener("click", (e) => {
  const chosen = e.target.closest("[data-cv]")?.dataset.cv;
  if (!chosen) return;
  cv.all = chosen === "all";
  cvRender(cv.cfg);
  document.querySelector(`#cv-seg [data-cv="${chosen}"]`)?.focus();
});
$("cv-copy").addEventListener("click", () => copyText(JSON.stringify(cvReport(cv.cfg), null, 1), $("cv-copy")));
$("cv-save").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(cvReport(cv.cfg), null, 1)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `config-report-${(cv.cfg.reportName || "node").replace(/[^\w-]+/g, "-").slice(0, 64)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});
