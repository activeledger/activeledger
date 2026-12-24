// Passkey sign-in, the first-owner claim, invites, the session chip, the
// pending approvals list and the Approve dialog. Loaded before app.js; its
// functions use $, esc and short from app.js only when they run. Requests go
// to this agent only; the session is an HttpOnly cookie the page never reads.
"use strict";

const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let authInfo = null;
/** The signed-in owner holds `role`; the agent checks it again on every request */
const hasRole = (role) => !!authInfo?.session?.roles?.includes(role);
/** The role that may begin, run and cancel each action (the agent's ACTION_PERMISSION) */
const ACTION_ROLE = { "owner.invite": "owners", "owner.remove": "owners", "owner.roles": "owners", update: "update", rollback: "update", "config.change": "config", "test-noop": "approve" };
const actionRole = (action) => ACTION_ROLE[action] || "approve";

const postJson = async (path, body) => {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), credentials: "same-origin", cache: "no-store" });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** The agent's sign-in state: passkeys on, claim open, signed in (and as whom) */
const authState = async () => {
  const res = await fetch("/o/auth/state", { cache: "no-store", credentials: "same-origin", headers: activityHeaders() });
  authInfo = res.ok ? await res.json() : null;
  return authInfo;
};

const creationOptions = (pk) => ({
  ...pk,
  challenge: b64uToBuf(pk.challenge),
  user: { ...pk.user, id: b64uToBuf(pk.user.id) },
  excludeCredentials: (pk.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
});
const requestOptions = (pk) => ({ ...pk, challenge: b64uToBuf(pk.challenge), allowCredentials: (pk.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) });
const credentialJson = (c) => {
  const r = c.response;
  return {
    id: c.id,
    rawId: bufToB64u(c.rawId),
    type: c.type,
    response: r.attestationObject
      ? { clientDataJSON: bufToB64u(r.clientDataJSON), attestationObject: bufToB64u(r.attestationObject) }
      : { clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData), signature: bufToB64u(r.signature), userHandle: r.userHandle ? bufToB64u(r.userHandle) : null },
  };
};
const passkeyText = (e) =>
  e && e.name === "NotAllowedError" ? "The passkey request was cancelled or timed out. Try again." : e && e.name === "InvalidStateError" ? "This passkey is already registered on this node." : String((e && e.message) || e);

/** Shows the waiting strip while the device's own passkey prompt is open */
const waiting = (on, text) => {
  $("pk-wait").hidden = !on;
  if (text) $("pk-wait-text").textContent = text;
};

const loginMsg = (text, bad) => {
  $("pk-msg").textContent = text || "";
  $("pk-msg").className = bad ? "err" : "muted";
};

/** Registers a passkey for a claim or an invite: begin, the device prompt, finish */
const register = async (begin, finish, extra) => {
  const b = await postJson(begin, extra);
  if (b.status !== 200) throw new Error(b.body.error || `refused (${b.status})`);
  waiting(true, "Your device is asking to create a passkey for this node. Follow its prompt.");
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: creationOptions(b.body.publicKey) });
  } finally {
    waiting(false);
  }
  const f = await postJson(finish, { ...extra, credential: credentialJson(cred) });
  if (f.status !== 200) throw new Error(f.body.error || `refused (${f.status})`);
  return f.body;
};

const run = (fn) => async () => {
  loginMsg("");
  try {
    await fn();
    await refresh();
  } catch (e) {
    loginMsg(passkeyText(e), true);
  }
};

$("pk-signin").addEventListener("click", run(async () => {
  const b = await postJson("/o/auth/login/begin", {});
  if (b.status !== 200) throw new Error(b.body.error || `refused (${b.status})`);
  waiting(true, "Your device is asking for your passkey. Follow its prompt.");
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: requestOptions(b.body.publicKey) });
  } finally {
    waiting(false);
  }
  const f = await postJson("/o/auth/login/finish", { credential: credentialJson(cred) });
  if (f.status !== 200) throw new Error(f.body.error || "the sign-in was not accepted");
}));
$("claim-go").addEventListener("click", run(async () => {
  const secret = $("claim-secret").value.trim();
  if (!secret) throw new Error("Enter the claim code from the install step.");
  await register("/o/auth/claim/begin", "/o/auth/claim/finish", { secret, label: $("claim-label").value.trim() || "owner" });
  $("claim-secret").value = "";
}));
$("invite-go").addEventListener("click", run(async () => {
  const code = $("invite-code").value.trim();
  if (!code) throw new Error("Enter the invite code an owner gave you.");
  await register("/o/auth/invite/begin", "/o/auth/invite/finish", { code });
  $("invite-code").value = "";
}));
// An invite link: the code is in the fragment, which is never sent to the agent; taken out of the address at once
const takeInviteLink = () => {
  if (!/^#invite=/.test(location.hash)) return;
  const raw = location.hash.slice("#invite=".length);
  let code = raw;
  try {
    code = decodeURIComponent(raw);
  } catch {
    // A link cut short or mistyped: the field takes it as it is, and the node says if it is wrong
  }
  $("invite-code").value = code;
  $("invite-code").closest("details").open = true;
  history.replaceState(null, "", location.pathname + location.search);
};
takeInviteLink();
addEventListener("hashchange", takeInviteLink);
$("use-key").addEventListener("click", () => {
  useKey = true;
  $("login").hidden = true;
  showSetup();
});
$("signout").addEventListener("click", async () => {
  await postJson("/o/auth/logout", {}).catch(() => {});
  sessionMode = false;
  refresh().catch(() => {});
});

/** The sign-in screen: passkey sign-in, and the claim while the node has no owner */
const showLogin = (state) => {
  $("dash").hidden = true;
  $("setup").hidden = true;
  signedOut();
  showSession(null);
  $("login").hidden = false;
  $("claim-box").hidden = !state?.claimOpen;
  $("pk-signin-row").hidden = !!state?.claimOpen;
  $("pill").textContent = "Not signed in";
  $("pill").className = "tag";
  $("sentence").textContent = state?.claimOpen ? "This node has no owner yet. Claim it with the code from the install step." : "Sign in with your passkey to see this node.";
  $("sentence").className = "strip";
  if (!window.PublicKeyCredential) loginMsg("This browser does not offer passkeys here. Passkeys need https (or this machine's own address).", true);
};

/** The signed-in owner in the header, with Sign out for a passkey session */
const showSession = (state) => {
  const s = state?.signedIn ? state.session : null;
  $("who").hidden = !s;
  $("signout").hidden = !s;
  if (s) $("who").textContent = `Signed in · ${s.label}`;
};

// ---- the Approve dialog: what changes, then a passkey for that action alone
let approveReturn = null;
let approveSpec = null;
const diffCell = (label, v) => `<div class="side"><div class="label">${esc(label)}</div><div class="mono">${esc(v ?? "–")}</div></div>`;
const roleList = (v) => (Array.isArray(v) ? v.join(", ") || "none" : null);
// An owner change shows what the node holds for it (the record's params once
// begun, or the pending list's), not words the page that began it chose
const renderApprove = (spec, bound) => {
  const p = { ...(spec.params || {}), ...(bound?.params || {}) };
  const owner = /^owner\./.test(spec.action);
  const config = spec.action === "config.change";
  $("approve-life").textContent = config ? "24 hours" : "5 minutes";
  $("approve-h").textContent = spec.title || `Approve: ${spec.action}`;
  const rows = [
    ["Action", spec.action],
    ["Target", bound?.target ?? spec.target],
    ["Owner key", owner && p.keyHash ? `<span class="mono hash" title="${esc(p.keyHash)}">${esc(short(p.keyHash))}</span>` : null],
    ["Roles now", owner ? roleList(p.from) : null],
    [spec.action === "owner.roles" ? "Roles after" : "Roles", owner ? roleList(p.roles) : null],
    ["Valid for", owner && p.hours ? `${Number(p.hours)} hours` : null],
    ["Change", spec.change],
    ["Component", p.component],
    ["Version", p.version],
    ["Integrity (sha512)", p.integrity ? `<span class="mono hash" title="${esc(p.integrity)}">${esc(short(p.integrity, 24))}</span> <button type="button" class="btn ghost small" data-copy="${esc(p.integrity)}">Copy</button>` : null],
    ["Hash (sha256)", p.sha256 ? `<span class="mono hash" title="${esc(p.sha256)}">${esc(short(p.sha256))}</span> <button type="button" class="btn ghost small" data-copy="${esc(p.sha256)}">Copy</button>` : null],
    ["Node", bound?.node ? `<span class="mono">${esc(short(bound.node))}</span>` : null],
    ["Owners needed", bound ? `${bound.owners.length} of ${bound.needed} approved` : null],
  ].filter(([, v]) => v !== undefined && v !== null && v !== "");
  const raw = new Set(["Hash (sha256)", "Integrity (sha512)", "Node", "Owner key"]);
  $("approve-what").innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${raw.has(k) ? v : esc(v)}</dd>`).join("");
  $("approve-diff").hidden = (owner && !!(bound || spec.id)) || (p.before === undefined && p.after === undefined);
  $("approve-diff").innerHTML = diffCell("Before", p.before) + `<div class="arrow" aria-hidden="true">→</div>` + diffCell("After", p.after);
  $("approve-notes").innerHTML = [["Release notes", spec.notes], ["Verified", spec.verified], ["Risk", spec.risk], ["Undo", spec.undo]].filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
};

/**
 * Opens the Approve dialog for an action: {action, target, params: {version,
 * sha256, before, after}, title, risk, undo, id (to add a second owner's
 * approval), breakGlass}. Resolves with the approval, or null when cancelled.
 */
const approveDialog = (spec) =>
  new Promise((resolve) => {
    approveSpec = { ...spec, resolve };
    approveReturn = document.activeElement;
    renderApprove(spec);
    $("approve-msg").textContent = "";
    $("approve-msg").className = "muted";
    $("approve-go").disabled = false;
    $("approve").hidden = $("scrim").hidden = false;
    $("approve-go").focus();
  });
const closeApprove = (result) => {
  if ($("approve").hidden) return;
  $("approve").hidden = $("scrim").hidden = true;
  approveSpec?.resolve(result ?? null);
  approveSpec = null;
  approveReturn?.focus?.();
};
$("approve-cancel").addEventListener("click", () => closeApprove(null));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeApprove(null); });
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) navigator.clipboard?.writeText(b.dataset.copy);
});
$("approve-go").addEventListener("click", async () => {
  const spec = approveSpec;
  if (!spec) return;
  $("approve-go").disabled = true;
  $("approve-msg").className = "muted";
  $("approve-msg").textContent = "Asking the node for a challenge for this action…";
  try {
    const b = await postJson("/o/approve/begin", spec.id ? { id: spec.id } : { action: spec.action, target: spec.target, params: spec.params, breakGlass: spec.breakGlass });
    if (b.status !== 200) throw new Error(b.body.error + (b.body.next ? ` (${new Date(b.body.next).toLocaleString()})` : ""));
    renderApprove(spec, b.body.approval);
    $("approve-msg").textContent = "Your device is asking for your passkey. It confirms this action only.";
    const cred = await navigator.credentials.get({ publicKey: requestOptions(b.body.publicKey) });
    const f = await postJson("/o/approve/finish", { credential: credentialJson(cred) });
    if (f.status !== 200) throw new Error(f.body.error || `refused (${f.status})`);
    const a = f.body.approval;
    $("approve-msg").className = "ok";
    $("approve-msg").textContent = a.state === "approved" ? "Approved." : `Approved by you; ${a.needed - (f.body.people ?? a.owners.length)} more owner with the approve role must approve before it can run.`;
    setTimeout(() => closeApprove(a), 900);
    refreshApprovals().catch(() => {});
  } catch (e) {
    $("approve-msg").className = "err";
    $("approve-msg").textContent = passkeyText(e);
    $("approve-go").disabled = false;
  }
});

// ---- pending approvals: every owner sees them; any owner can cancel
const refreshApprovals = async () => {
  const r = await signedGet("/o/approve/pending");
  const list = r.status === 200 ? r.body : null;
  const open = (list?.approvals || []).filter((a) => a.state === "pending" || a.state === "approved");
  const testable = sessionMode && hasRole("approve") && (list?.actions || []).some((a) => a.action === "test-noop");
  $("approvals-card").hidden = !open.length && !testable;
  $("approvals-test").hidden = !testable;
  $("approvals").innerHTML = open.length
    ? open.map((a) => {
        const mine = authInfo?.session && a.owners.some((o) => o.keyHash === authInfo.session.keyHash);
        const ready = a.state === "approved" && Date.parse(a.applyAfter) <= Date.now();
        const buttons = !sessionMode ? "" : [
          a.state === "pending" && !mine && hasRole("approve") && (a.action !== "config.change" || hasRole("config")) ? `<button type="button" class="btn small" data-approve-id="${esc(a.id)}">Approve</button>` : "",
          ready && a.action !== "config.change" && hasRole(actionRole(a.action)) ? `<button type="button" class="btn small" data-apply-id="${esc(a.id)}" data-apply-action="${esc(a.action)}">Run now</button>` : "",
          hasRole("approve") || hasRole(actionRole(a.action)) ? `<button type="button" class="btn ghost small" data-cancel-id="${esc(a.id)}">Cancel</button>` : "",
        ].join("");
        const state = a.state === "pending" ? `${a.owners.length} of ${a.needed} owners` : ready ? (a.action === "config.change" ? "Approved: waiting to be applied on the host" : "Approved") : `Cancel window until ${new Date(a.applyAfter).toLocaleTimeString()}`;
        return `<li class="appr"><div><strong>${esc(a.action)}</strong> <span class="muted">${esc(a.target)}${a.version ? ` · ${esc(a.version)}` : ""}</span><div class="small muted">${esc(state)} · expires ${esc(new Date(a.expiresAt)[a.action === "config.change" ? "toLocaleString" : "toLocaleTimeString"]())}</div></div><div class="row">${buttons}</div></li>`;
      }).join("")
    : `<li class="muted appr">No approvals waiting.</li>`;
};
document.addEventListener("click", async (e) => {
  const approve = e.target.closest("[data-approve-id]");
  const apply = e.target.closest("[data-apply-id]");
  const cancel = e.target.closest("[data-cancel-id]");
  if (!approve && !apply && !cancel) return;
  if (approve) {
    const list = (await signedGet("/o/approve/pending")).body?.approvals || [];
    const a = list.find((x) => x.id === approve.dataset.approveId);
    // A config change is approved only with its operations in view
    if (a?.action === "config.change") await approveChange(a.target, a.id);
    else if (a) await approveDialog({ id: a.id, action: a.action, target: a.target, params: { ...a.params, version: a.version || undefined, sha256: a.sha256 || undefined }, title: `Second approval: ${a.action}` });
  } else {
    // An update or rollback is passed to the updater, which runs it
    const viaUpdater = apply && (apply.dataset.applyAction === "update" || apply.dataset.applyAction === "rollback");
    const r = await postJson(viaUpdater ? "/o/updates/start" : apply ? "/o/approve/apply" : "/o/approve/cancel", { id: (apply || cancel).dataset[apply ? "applyId" : "cancelId"] });
    const ok = r.status === 200 || (viaUpdater && r.status === 202);
    const u = r.body && r.body.updater;
    const cancelled = !u || !u.used ? "Cancelled." : u.runCancelled ? `Cancelled. The updater had started run ${u.runId}; it stops before apply.` : u.runId ? `Cancelled, but the updater's run ${u.runId} has reached apply: it finishes or rolls back on its own.` : "Cancelled, but the updater had already used this approval: see the Updates tab.";
    // An invite's code is shown once, in the Owners card
    if (ok && r.body.inviteCode) showInvite(r.body.inviteCode, r.body.inviteExpiresAt);
    $("approvals-msg").textContent = ok ? (r.body.inviteCode ? "Invite made: its code is in the Owners card, shown once." : viaUpdater ? "Started: see the Updates tab." : apply ? "Done." : cancelled) : r.body.error;
    if (ok && apply) refreshOwners().catch(() => {});
  }
  refreshApprovals().catch(() => {});
});
$("approvals-test").addEventListener("click", () =>
  approveDialog({ action: "test-noop", target: "this node", params: { before: "nothing", after: "nothing" }, title: "Test approval", risk: "None: the test action changes nothing.", undo: "Nothing to undo." })
);
