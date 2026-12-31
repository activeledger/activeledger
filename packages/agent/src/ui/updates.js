// The Updates tab: what runs and what the signed catalog offers, the
// verification the updater reports, the Approve dialog for one exact
// release (version, integrity, target), the run's steps as they happen,
// and the result. Uses $, esc, short, signedGet (app.js) and postJson,
// approveDialog, sessionMode (login.js). The agent passes everything to
// the updater over its socket; nothing is sent anywhere else.
"use strict";

const up = { timer: null, data: null };
const UPDATES_GUIDE = "https://activeledger.github.io/activeledger/dashboard/updates/";
const STEPS = ["approved", "window-check", "preflight", "stage", "apply", "health", "done"];
const STEP_TEXT = {
  approved: "Approved",
  "window-check": "Action window and roll slot",
  preflight: "Preflight: disk, node health, store agreement",
  stage: "Fetch, check the hash, install side by side",
  apply: "Stop, switch to the new release, start",
  health: "Health gate",
  done: "Done",
  "rolling-back": "Rolling back",
  "rolled-back": "Previous release runs again",
  halted: "Halted",
};
const OUTCOME = {
  running: ["", "Running"],
  done: ["ok", "Updated"],
  "rolled-back": ["warn", "Rolled back: the previous release runs"],
  halted: ["bad", "Halted: the operator must check the node"],
  refused: ["warn", "Not started: nothing was changed"],
  cancelled: ["", "Cancelled before any change"],
  interrupted: ["warn", "Interrupted before any change"],
};

const inTime = (iso) => {
  const ms = Date.parse(iso) - Date.now();
  const days = Math.round(Math.abs(ms) / 86400000);
  const hours = Math.round(Math.abs(ms) / 3600000);
  const span = days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${hours} hour${hours === 1 ? "" : "s"}`;
  return ms >= 0 ? `in ${span}` : `${span} ago`;
};

const check = (ok, label, detail) => `<li class="${ok ? "ok" : "bad"}"><span aria-hidden="true">${ok ? "✓" : "✕"}</span> <strong>${esc(label)}</strong> <span class="muted">${esc(detail)}</span></li>`;

const renderCatalog = (d) => {
  const c = d.catalog || {};
  $("up-catalog").innerHTML = c.ok
    ? [
        check(true, "Signature", `${(c.signers || []).length} of ${c.threshold} required signers (${(c.signers || []).join(", ")})`),
        check(true, "Fresh", `issued ${inTime(c.issuedAt)}, expires ${inTime(c.expiresAt)}`),
        check(true, "Sequence", `${c.sequence}, never lower than the last one accepted`),
        check(true, "Hash", "each release's sha512 is in the signed entry and checked before install"),
      ].join("")
    : check(false, "Catalog not usable", `${c.error?.code || ""} ${c.error?.message || "no catalog"}`);
};

const componentCard = (c) => {
  const a = c.available;
  const inst = c.installed ? c.installed.version : "not installed";
  const prev = c.previous;
  const busy = up.data?.run?.outcome === "running";
  const can = sessionMode && hasRole("update") && !busy;
  return `<article class="release" aria-label="${esc(c.id)}">
    <div class="bar"><h3>${esc(c.id)}</h3><span class="tag">${esc(c.kind)}</span><div class="grow"></div><span class="tag ${a ? "warn" : "ok"}">${a ? "Update available" : "Up to date"}</span></div>
    <dl class="kv">
      <dt>Running</dt><dd class="mono">${esc(inst)}</dd>
      ${a ? `<dt>Available</dt><dd class="mono">${esc(a.version)} <span class="muted">for ${esc(a.target)}</span></dd><dt>Integrity</dt><dd class="mono hash" title="${esc(a.integrity || a.sha256 || "")}">${esc(short(a.integrity || a.sha256 || ""))}</dd>` : ""}
      ${prev ? `<dt>Previous</dt><dd class="mono">${esc(prev.version)}${prev.rollback === "available" ? "" : ` <span class="muted">· ${esc(prev.rollback)}</span>`}</dd>` : ""}
    </dl>
    ${a?.notes ? `<p class="notes">${esc(a.notes)}</p>` : ""}
    ${(c.refused || []).length ? `<p class="small muted">Not offered: ${c.refused.map((r) => `${esc(r.version)} (${esc(r.reason)})`).join("; ")}</p>` : ""}
    <div class="row">
      ${a ? `<button type="button" class="btn" data-up-propose="${esc(c.id)}" ${can ? "" : "disabled"}>Review and approve ${esc(a.version)}</button>` : ""}
      ${prev ? `<button type="button" class="btn ghost" data-up-rollback="${esc(c.id)}" ${can && prev.rollback === "available" ? "" : "disabled"}>Return to ${esc(prev.version)}</button>` : ""}
    </div>
  </article>`;
};

const renderRun = (run) => {
  $("up-run-card").hidden = !run;
  if (!run) return;
  const back = run.steps.some((s) => s.phase === "rolling-back");
  const order = back ? [...STEPS.slice(0, STEPS.indexOf("health") + 1), "rolling-back", "rolled-back"] : STEPS;
  const seen = new Map(run.steps.map((s) => [s.phase, s]));
  $("up-run-what").textContent = `${run.action === "rollback" ? "Return to previous" : "Update"} ${run.component}: ${run.from?.version ?? "none"} → ${run.to.version} · approved by ${run.owners.map((o) => o.label).join(", ")} · started ${new Date(run.startedAt).toLocaleTimeString()}`;
  $("up-steps").innerHTML = order
    .map((p) => {
      const s = seen.get(p);
      const current = run.outcome === "running" && run.phase === p && !s;
      const cls = s ? (s.ok ? "ok" : "bad") : current ? "now" : "todo";
      const mark = s ? (s.ok ? "✓" : "✕") : current ? "…" : "";
      return `<li class="${cls}"${current ? ' aria-current="step"' : ""}><span class="dot" aria-hidden="true">${mark}</span><div><strong>${esc(STEP_TEXT[p] || p)}</strong>${s ? `<div class="small muted">${esc(new Date(s.at).toLocaleTimeString())} · ${esc(s.detail)}</div>` : ""}</div></li>`;
    })
    .join("");
  const [cls, text] = OUTCOME[run.outcome] || ["", run.outcome];
  $("up-run-result").className = cls;
  $("up-run-result").textContent = run.outcome === "running" ? `In progress: ${STEP_TEXT[run.phase] || run.phase}` : `${text}${run.error ? ` (${run.error.code}: ${run.error.message})` : ""}`;
  $("up-cancel").hidden = !(sessionMode && hasRole("update") && run.outcome === "running" && ["approved", "window-check", "preflight", "stage"].includes(run.phase));
};

const renderLog = (d) => {
  const rows = (d.log || []).slice().reverse();
  $("up-log-chain").hidden = !d.logChain;
  $("up-log-chain").className = `tag ${d.logChain?.ok && !d.logChain?.mirrorBroken ? "ok" : "bad"}`;
  $("up-log-chain").textContent = !d.logChain ? "" : d.logChain.ok && !d.logChain.mirrorBroken ? `chain intact · ${d.logChain.count} entries` : "chain broken";
  $("up-log").innerHTML = rows.length
    ? rows.map((e) => `<tr><td data-label="Time">${esc(new Date(e.time).toLocaleString())}</td><td data-label="Step" class="mono">${esc(e.action)}</td><td data-label="Result">${esc(e.result)}</td><td data-label="Detail">${esc(e.detail || "")}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">Nothing yet.</td></tr>`;
};

const updatesRefresh = async () => {
  const session = pageSession;
  const r = await signedGet("/o/updates");
  if (session !== pageSession) return;
  const d = r.status === 200 ? r.body : null;
  up.data = d;
  // No updater (or none answering): one short line and the guide, and no empty log
  $("up-log-card").hidden = $("up-intro").hidden = !d || d.enabled === false;
  if (!d || d.enabled === false || d.reachable === false) {
    $("up-catalog").innerHTML = "";
    $("up-list").innerHTML = d?.enabled === false
      ? `<p class="muted">No updater is set up for this node, so releases are installed at the machine. <a href="${UPDATES_GUIDE}" target="_blank" rel="noopener noreferrer">Set one up</a>.</p>`
      : `<p class="muted">${esc(d?.reason || "The updater cannot be read.")}</p>`;
    $("up-run-card").hidden = true;
    return;
  }
  renderCatalog(d);
  $("up-list").innerHTML = (d.components || []).map(componentCard).join("");
  renderRun(d.run);
  renderLog(d);
  // Faster while a run is going
  updatesSchedule(d.run?.outcome === "running" ? 1500 : 10000);
};

function updatesSchedule(ms) {
  clearTimeout(up.timer);
  if (view !== "updates" || $("tabs").hidden) return;
  up.timer = setTimeout(() => updatesRefresh().catch(() => updatesSchedule(10000)), ms);
}
function updatesOpen() {
  const session = pageSession;
  updatesRefresh().catch((e) => {
    if (session !== pageSession) return;
    $("up-log-card").hidden = $("up-intro").hidden = true;
    $("up-list").innerHTML = `<p class="err">${esc(e.message || e)}</p>`;
    updatesSchedule(10000);
  });
  // Opened from a release link: check its checksum before anything is approved, once
  if (!up.linkTried && linkHash(location.href)) {
    up.linkTried = true;
    const component = new URL(location.href).searchParams.get("component") || "engine";
    updateFlow(component, "update", location.href).catch((x) => ($("up-msg").textContent = String(x.message || x)));
  }
}
function updatesClose() {
  clearTimeout(up.timer);
  up.timer = null;
}

/** At sign-out: nothing the updater reported stays in the page */
const updatesClear = () => {
  updatesClose();
  up.data = null;
  for (const id of ["up-catalog", "up-list", "up-msg", "up-run-what", "up-steps", "up-run-result", "up-log", "up-log-chain"]) $(id).innerHTML = "";
  $("up-run-card").hidden = $("up-log-chain").hidden = true;
};

/** The sha256 a release link carries (#sha256= or ?sha256=), lower-cased; null when none */
const linkHash = (href) => {
  const u = new URL(href);
  const h = new URLSearchParams(u.hash.replace(/^#/, "")).get("sha256") || u.searchParams.get("sha256");
  return h ? h.toLowerCase() : null;
};

/** Proposes (or checks a release link), approves with a passkey, then passes the approval to the updater */
const updateFlow = async (component, action, link) => {
  const session = pageSession;
  $("up-msg").className = "muted";
  $("up-msg").textContent = link ? "Checking the release link against the signed catalog…" : "Asking the updater what to approve…";
  const p = link ? await postJson("/o/updates/link", { url: link }) : await postJson("/o/updates/propose", { component, action });
  if (session !== pageSession) return;
  if (p.status === 409 && p.body.code === "URL_CHECKSUM") {
    $("up-msg").className = "err";
    $("up-msg").textContent = "Refused: the link's checksum is not the release the signed catalog offers. Nothing was approved.";
    return;
  }
  if (p.status !== 200) {
    $("up-msg").className = "err";
    $("up-msg").textContent = p.body.error || `refused (${p.status})`;
    return;
  }
  const b = p.body;
  $("up-msg").textContent = "";
  const approval = await approveDialog({
    action,
    target: b.target,
    params: { component, version: b.version, integrity: b.integrity || undefined, sha256: b.sha256 || undefined, linkSha256: b.linkSha256 || undefined },
    title: action === "rollback" ? `Return ${component} to ${b.version}` : `Update ${component} to ${b.version}`,
    notes: b.notes,
    verified: b.verification ? `${b.verification.signature}; catalog ${b.verification.sequence}, expires ${new Date(b.verification.expiresAt).toLocaleString()}` : "Recorded at the last install",
    risk: action === "rollback" ? `The node stops and starts on ${b.version}.` : `The node stops, switches to ${b.version} and starts. If the health gate fails, it switches back to ${b.from} on its own.`,
    undo: action === "rollback" ? "Approve the newer release again." : `Return to ${b.from} from this tab, with its own approval.`,
  });
  if (!approval) return;
  if (approval.state !== "approved") {
    $("up-msg").textContent = "Waiting for another owner's approval (see Approvals on the Status tab).";
    return;
  }
  const wait = Date.parse(approval.applyAfter) - Date.now();
  if (wait > 0) {
    $("up-msg").textContent = `Owners with the approve role can cancel until ${new Date(approval.applyAfter).toLocaleTimeString()} (the updater may hold its own cancel window longer). Then use Run now under Approvals on the Status tab.`;
    return;
  }
  const s = await postJson("/o/updates/start", { id: approval.id });
  if (session !== pageSession) return;
  $("up-msg").className = s.status === 202 ? "ok" : "err";
  $("up-msg").textContent = s.status === 202 ? "The updater checked the approval and started." : `The updater refused: ${s.body.error || s.status}`;
  updatesRefresh().catch(() => {});
};

document.addEventListener("click", (e) => {
  const prop = e.target.closest("[data-up-propose]");
  const back = e.target.closest("[data-up-rollback]");
  if (prop) updateFlow(prop.dataset.upPropose, "update").catch((x) => ($("up-msg").textContent = String(x.message || x)));
  if (back) updateFlow(back.dataset.upRollback, "rollback").catch((x) => ($("up-msg").textContent = String(x.message || x)));
});
$("up-cancel").addEventListener("click", async () => {
  const run = up.data?.run;
  if (!run) return;
  const r = await postJson("/o/updates/cancel", { runId: run.id });
  if (!up.data) return;
  $("up-msg").textContent = r.status === 200 ? "Cancel asked; the run stops before its next step." : r.body.error;
  updatesRefresh().catch(() => {});
});
