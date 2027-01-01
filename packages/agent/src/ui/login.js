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
const ROLE_TEXT = {
  read: ["View", "Status, Live, Explorer, logs summary, audit log and the approvals list"],
  entry: ["Entry", "Copy this node's entry, for other nodes to add it with"],
  update: ["Update", "Propose, start and cancel updates and rollbacks"],
  config: ["Config", "Propose changes to this node's list of nodes and its settings, and see the other nodes' addresses"],
  approve: ["Approve", "Approve changes; counted towards every threshold"],
  owners: ["Owners", "Invite, remove and change owners, and see this list"],
};
const roleNames = (roles) => (roles || []).map((r) => (ROLE_TEXT[r] || [r])[0]).join(", ") || "none";
/** The actions in words */
const ACTION_TEXT = { "owner.invite": "Invite owner", "owner.remove": "Remove owner", "owner.roles": "Change roles", update: "Update", rollback: "Return to the previous release", "config.change": "Change nodes or settings", "test-noop": "Test approval" };
const actionText = (action) => ACTION_TEXT[action] || action;
/** The operations of a config change, for owners who may not see the addresses in them: one of a kind, and several */
const OP_TEXT = { "neighbour.add": ["add a node", "nodes to add"], "neighbour.remove": ["remove a node", "nodes to remove"], "neighbour.key": ["change a node's key", "node keys to change"], "neighbour.address": ["move a node", "nodes to move"], "neighbour.name": ["name a node", "nodes to name"], set: ["change a setting", "settings to change"] };
/** What an approval's action is done to. A config change's own id says nothing to an owner, so its operations are given: in full to those who may see them */
const approvalTarget = (a) => {
  if (a.action !== "config.change") return a.version ? `${a.params?.component ? `${a.params.component} ` : ""}${a.version} for ${a.target}` : a.target;
  const change = nb.data?.changes?.find((c) => c.id === a.target);
  const counts = Object.entries(a.params?.counts || {}).map(([op, n]) => (n === 1 ? OP_TEXT[op]?.[0] : `${n} ${OP_TEXT[op]?.[1]}`) || op).join(", ");
  return change ? change.ops.map(opText).join("; ") : counts ? `${counts[0].toUpperCase()}${counts.slice(1)}` : "";
};
const approvalText = (a) => [actionText(a.action), approvalTarget(a)].filter(Boolean).join(": ");
/** What running an approved action did */
const doneText = (action, target) => ({ "owner.roles": `${target}: roles changed.`, "owner.remove": `${target}: removed as an owner.`, "test-noop": "Test approval run: nothing was changed." })[action] || `${actionText(action)}: done.`;
const actionRole = (action) => ACTION_ROLE[action] || "approve";

const postJson = async (path, body, signal) => {
  const res = await agentFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), credentials: "same-origin", cache: "no-store", signal });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

/** The agent's sign-in state: passkeys on, claim open, signed in (and as whom) */
const authState = async () => {
  const res = await agentFetch("/o/auth/state", { cache: "no-store", credentials: "same-origin", headers: activityHeaders(), signal: AbortSignal.timeout(AUTH_MS) });
  if (!res.ok) return null;
  authInfo = await res.json();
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
  e && e.name === "NotAllowedError" ? "The passkey request was cancelled or timed out. Try again." : e && e.name === "InvalidStateError" ? "This passkey is already registered on this node." : e && e.name === "TimeoutError" ? "The node did not answer in time. Try again, or cancel." : String((e && e.message) || e);

/** Shows the waiting strip while the device's own passkey prompt is open */
const waiting = (on, text) => {
  $("pk-wait").hidden = !on;
  if (text) $("pk-wait-text").textContent = text;
};

const loginMsg = (text, bad) => {
  // The agent's errors are phrases: shown as a sentence
  $("pk-msg").textContent = text ? `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}` : "";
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

const CODES = ["claim-secret", "invite-code"];
/** What is wrong with a code, at its field, or nothing */
const codeError = (id, text) => {
  $(`${id}-err`).hidden = !text;
  $(`${id}-err`).textContent = text;
  if (!text) return $(id).removeAttribute("aria-invalid");
  $(id).setAttribute("aria-invalid", "true");
  $(id).focus();
};
for (const id of CODES) $(id).addEventListener("input", () => codeError(id, ""));

const run = (fn) => async () => {
  loginMsg("");
  for (const id of CODES) codeError(id, "");
  try {
    await fn();
    await refresh();
  } catch (e) {
    if (e.codeField) return codeError(e.codeField, e.message);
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
  if (!secret) throw Object.assign(new Error("Enter the claim code from the install step."), { codeField: "claim-secret" });
  await register("/o/auth/claim/begin", "/o/auth/claim/finish", { secret, label: $("claim-label").value.trim() || "owner" });
  $("claim-secret").value = $("claim-label").value = "";
}));
$("invite-go").addEventListener("click", run(async () => {
  const code = $("invite-code").value.trim();
  if (!code) throw Object.assign(new Error("Enter the invite code an owner gave you."), { codeField: "invite-code" });
  await register("/o/auth/invite/begin", "/o/auth/invite/finish", { code });
  $("invite-code").value = "";
  inviteLink = false;
}));
// An invite link: the code is in the fragment, which is never sent to the agent; taken out of the address at once
let inviteLink = false;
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
  inviteLink = true;
  history.replaceState(null, "", location.pathname + location.search);
  // Pasted while the sign-in page is open
  if (authInfo && !$("login").hidden) showLogin(authInfo);
};
takeInviteLink();
addEventListener("hashchange", takeInviteLink);
$("signin-instead-go").addEventListener("click", () => {
  inviteLink = false;
  showLogin(authInfo);
});
$("use-key").addEventListener("click", () => {
  useKey = true;
  $("login").hidden = true;
  showSetup();
});
/** Signed out here, and the agent has not yet said that the session is ended */
let logoutOwed = false;
const logout = async () => {
  const r = await postJson("/o/auth/logout", {}, AbortSignal.timeout(AUTH_MS)).catch(() => null);
  // 401: there is no session any more
  if (r?.status !== 200 && r?.status !== 401) throw new Error("Signed out on this page, but the agent did not confirm it: the session on the node may stay open until it expires. Press Refresh to try again.");
  logoutOwed = false;
};
$("signout").addEventListener("click", () => {
  // The page first: the agent may not answer
  logoutOwed = true;
  sessionMode = false;
  signedOut();
  return refresh().catch(refreshFailed);
});

/** The sign-in screen: passkey sign-in, and the claim while the node has no owner */
const showLogin = (state) => {
  $("dash").hidden = true;
  $("setup").hidden = true;
  signedOut();
  showSession(null);
  $("login").hidden = false;
  const joining = inviteLink && !state?.claimOpen;
  $("login-h").textContent = state?.claimOpen ? "Claim this node" : joining ? "Join this node" : "Sign in";
  $("login").classList.toggle("join", joining);
  $("claim-box").hidden = !state?.claimOpen;
  $("pk-signin-row").hidden = !!state?.claimOpen || joining;
  $("invite-go").className = joining ? "btn wide" : "btn ghost";
  $("signin-instead").hidden = !joining;
  $("pill").textContent = "Not signed in";
  $("pill").className = "tag";
  $("sentence").textContent = state?.claimOpen ? "This node has no owner yet. Claim it with the code from the install step." : joining ? "You are invited to this node. Create a passkey on this device to join it." : "Sign in with your passkey to see this node.";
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
let approveSpec = null;
/** Ends the device's passkey prompt when the dialog is closed */
let approveAsk = null;
/** The passkey was given and the node is recording it: too late to cancel here */
let approveSending = false;
/** Cancel is off while the approval is recorded, so that wait has an end */
const FINISH_MS = 20000;
const diffCell = (label, v) => `<div class="side"><div class="label">${esc(label)}</div><div class="mono">${esc(v ?? "–")}</div></div>`;
const rolesNotIn = (a, b) => (Array.isArray(a) && Array.isArray(b) ? roleNames(a.filter((r) => !b.includes(r))) : null);
// An owner change shows what the node holds for it (the record's params once
// begun, or the pending list's), not words the page that began it chose
const renderApprove = (spec, bound) => {
  const p = { ...(spec.params || {}), ...(bound?.params || {}) };
  const owner = /^owner\./.test(spec.action);
  const config = spec.action === "config.change";
  $("approve-life").textContent = config ? "24 hours" : "5 minutes";
  $("approve-h").textContent = spec.title || `Approve: ${actionText(spec.action)}`;
  const name = authInfo?.nodeName ? `<strong>${esc([...String(authInfo.nodeName)].slice(0, 64).join(""))}</strong>` : "";
  const rows = [
    // First, so an approval meant for another node's tab is noticed
    ["Node", `${name}${name && bound?.node ? " " : ""}${bound?.node ? `<span class="mono muted" title="${esc(bound.node)}">${esc(short(bound.node))}</span>` : ""}`],
    ["Action", actionText(spec.action)],
    [config ? "Change id" : "Target", bound?.target ?? spec.target],
    ["Owner key", owner && p.keyHash ? `<span class="mono hash" title="${esc(p.keyHash)}">${esc(short(p.keyHash))}</span>` : null],
    ["Adds", spec.action === "owner.roles" ? rolesNotIn(p.roles, p.from) : null],
    ["Takes away", spec.action === "owner.roles" ? rolesNotIn(p.from, p.roles) : null],
    ["Roles after", spec.action === "owner.roles" && Array.isArray(p.roles) ? roleNames(p.roles) : null],
    ["Roles", spec.action === "owner.invite" && Array.isArray(p.roles) ? roleNames(p.roles) : null],
    ["Valid for", owner && p.hours ? `${Number(p.hours)} hours` : null],
    ["Change", spec.change],
    ["Component", p.component],
    ["Version", p.version],
    ["Integrity (sha512)", p.integrity ? `<span class="mono hash" title="${esc(p.integrity)}">${esc(short(p.integrity, 24))}</span> <button type="button" class="btn ghost small" data-copy="${esc(p.integrity)}">Copy</button>` : null],
    ["Hash (sha256)", p.sha256 ? `<span class="mono hash" title="${esc(p.sha256)}">${esc(short(p.sha256))}</span> <button type="button" class="btn ghost small" data-copy="${esc(p.sha256)}">Copy</button>` : null],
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
 * approval), breakGlass, leave (offer to leave it to another owner)}.
 * Resolves with the approval, "left", or null when cancelled.
 */
const approveDialog = (spec) =>
  new Promise((resolve) => {
    closeApprove(null);
    approveSpec = { ...spec, resolve };
    renderApprove(spec);
    $("approve-msg").textContent = "";
    $("approve-msg").className = "muted";
    $("approve-go").disabled = $("approve-cancel").disabled = $("approve-leave").disabled = false;
    $("approve-leave").hidden = !spec.leave;
    $("approve").showModal();
    $("approve-go").focus();
  });
const closeApprove = (result) => {
  const spec = approveSpec;
  if (!spec) return;
  approveSpec = null;
  approveSending = false;
  approveAsk?.abort();
  $("approve").close();
  // Sent, and no answer came back: the node may have recorded it
  if (spec.unanswered) postJson("/o/approve/cancel", { id: spec.unanswered }).then(refreshApprovals).catch(() => {});
  spec.resolve(spec.granted ?? result ?? null);
};
$("approve-cancel").addEventListener("click", () => closeApprove(null));
$("approve-leave").addEventListener("click", () => closeApprove("left"));
// Escape, and whatever else makes the browser close the dialog
$("approve").addEventListener("cancel", (e) => { if (approveSending) e.preventDefault(); });
$("approve").addEventListener("close", () => { if (!$("approve").open) closeApprove(null); });
$("approve-go").addEventListener("click", async () => {
  const spec = approveSpec;
  if (!spec) return;
  $("approve-go").disabled = true;
  $("approve-msg").className = "muted";
  $("approve-msg").textContent = "Asking the node for a challenge for this action…";
  try {
    // An earlier try that got no answer is taken back first
    if (spec.unanswered) await postJson("/o/approve/cancel", { id: spec.unanswered }, AbortSignal.timeout(FINISH_MS));
    spec.unanswered = null;
    const b = await postJson("/o/approve/begin", spec.id ? { id: spec.id } : { action: spec.action, target: spec.target, params: spec.params, breakGlass: spec.breakGlass });
    // Cancelled meanwhile: nothing was recorded
    if (approveSpec !== spec) return;
    if (b.status !== 200) throw new Error(b.body.error + (b.body.next ? ` (${stamp(b.body.next)})` : ""));
    renderApprove(spec, b.body.approval);
    $("approve-msg").textContent = "Your device is asking for your passkey. It confirms this action only.";
    approveAsk = new AbortController();
    const cred = await navigator.credentials.get({ publicKey: requestOptions(b.body.publicKey), signal: approveAsk.signal });
    if (approveSpec !== spec) return;
    approveSending = $("approve-cancel").disabled = $("approve-leave").disabled = true;
    spec.unanswered = spec.id ? null : b.body.approval.id;
    const f = await postJson("/o/approve/finish", { credential: credentialJson(cred) }, AbortSignal.timeout(FINISH_MS));
    spec.unanswered = null;
    if (f.status === 200 && approveSpec !== spec) {
      // The browser closed the dialog all the same: an approval begun here is taken back
      if (!spec.id) await postJson("/o/approve/cancel", { id: f.body.approval.id });
      return void refreshApprovals().catch(() => {});
    }
    if (f.status !== 200) throw new Error(f.body.error || `refused (${f.status})`);
    const a = (spec.granted = f.body.approval);
    $("approve-msg").className = "ok";
    $("approve-msg").textContent = a.state === "approved" ? "Approved." : `Approved by you; ${a.needed - (f.body.people ?? a.owners.length)} more owner with the approve role must approve before it can run.`;
    setTimeout(() => { if (approveSpec === spec) closeApprove(a); }, 900);
    refreshApprovals().catch(() => {});
  } catch (e) {
    if (approveSpec !== spec) return;
    approveSending = false;
    $("approve-msg").className = "err";
    $("approve-msg").textContent = passkeyText(e);
    $("approve-go").disabled = $("approve-cancel").disabled = $("approve-leave").disabled = false;
  }
});

/** An approved change that is cancelled has to be proposed and approved again, by every owner it needs */
const cancelSure = (approved) => !approved || confirm("Cancel this approved change? It has to be proposed and approved again.");

// ---- pending approvals: every owner sees them; any owner can cancel
/** Approved and past its cancel window */
const canRun = (a) => a.state === "approved" && Date.parse(a.applyAfter) <= Date.now();
let approvalsTimer = null;
/** What the list showed last; `approvalsSaid` is set by a message about the change that comes next */
let approvalsShown = "";
let approvalsSaid = false;
/** Counts the cancel windows down, and reads the list again when one ends */
const countDown = () => {
  clearTimeout(approvalsTimer);
  const waits = [...document.querySelectorAll("#approvals [data-ready-at]")].map((el) => {
    const left = Math.ceil((Number(el.dataset.readyAt) - Date.now()) / 1000);
    el.textContent = left > 0 ? ` (in ${left} s)` : "";
    return left;
  });
  if (!waits.length || $("tabs").hidden) return;
  approvalsTimer = setTimeout(() => (Math.min(...waits) <= 1 ? refreshApprovals().catch(() => {}) : countDown()), 1000);
};
/** A count on a button; the label says what it counts */
const showCount = (id, n, what) => {
  $(id).hidden = !n;
  $(id).textContent = n || "";
  $(id).title = n ? `${n} ${what}` : "";
  $(id).setAttribute("aria-label", $(id).title);
};
const refreshApprovals = async () => {
  const session = pageSession;
  const r = await signedGet("/o/approve/pending");
  if (session !== pageSession) return;
  const list = r.status === 200 ? r.body : null;
  const open = (list?.approvals || []).filter((a) => a.state === "pending" || a.state === "approved");
  // The operations of a config change, for an owner who may read them
  if (sessionMode && hasRole("config") && open.some((a) => a.action === "config.change" && !nb.data?.changes?.some((c) => c.id === a.target))) {
    await nbRefresh().catch(() => {});
    if (session !== pageSession) return;
  }
  const testable = sessionMode && hasRole("approve") && (list?.actions || []).some((a) => a.action === "test-noop");
  // Said about a change that has since left the list: kept until the next read
  if (!approvalsSaid && !open.length) $("approvals-msg").textContent = "";
  $("approvals-card").hidden = !open.length && !testable && !$("approvals-msg").textContent;
  showCount("approvals-count", open.length, "waiting under Approvals");
  // Those Network shows too, and so Menu, which holds it; the others are only under Approvals on Status
  const changes = hasRole("config") ? open.filter((a) => a.action === "config.change").length : 0;
  const waiting = `config ${changes === 1 ? "change" : "changes"} waiting`;
  showCount("network-count", changes, waiting);
  showCount("menu-count", changes, `${waiting} on Network`);
  $("approvals-test").hidden = !testable;
  redraw("approvals", open.length
    ? open.map((a) => {
        const mine = authInfo?.session && a.owners.some((o) => o.keyHash === authInfo.session.keyHash);
        const ready = canRun(a);
        const buttons = !sessionMode ? "" : [
          a.state === "pending" && !mine && hasRole("approve") && (a.action !== "config.change" || hasRole("config")) ? `<button type="button" class="btn small" data-approve-id="${esc(a.id)}">Review and approve</button>` : "",
          ready && a.action !== "config.change" && hasRole(actionRole(a.action)) ? `<button type="button" class="btn small" data-apply-id="${esc(a.id)}" data-apply-action="${esc(a.action)}" data-apply-target="${esc(a.target)}">Run now</button>` : "",
          hasRole("approve") || hasRole(actionRole(a.action)) ? `<button type="button" class="btn ghost small" data-cancel-id="${esc(a.id)}"${a.state === "approved" ? " data-cancel-approved" : ""}>Cancel change</button>` : "",
        ].join("");
        const state = a.state === "pending" ? `${a.people} of ${a.needed} owners` : ready ? (a.action === "config.change" ? "Approved: waiting to be applied on the host" : "Approved") : `Approved. ${a.action === "config.change" ? "It can be applied on the host" : "It can be run"} from ${stamp(a.applyAfter)}`;
        const count = a.state === "approved" && !ready ? `<span aria-hidden="true" data-ready-at="${Date.parse(a.applyAfter)}"></span>` : "";
        return `<li class="appr"><div><strong>${esc(actionText(a.action))}</strong> <span class="muted hash">${esc(approvalTarget(a))}</span><div class="small muted">${esc(state)}${count} · expires ${esc(stamp(a.expiresAt))}</div></div><div class="row">${buttons}</div></li>`;
      }).join("")
    : `<li class="muted appr">No approvals waiting.</li>`);
  const shown = open.map((a) => `${a.id} ${a.state} ${canRun(a)}`).join();
  if (shown !== approvalsShown && !approvalsSaid) $("approvals-msg").textContent = "";
  approvalsShown = shown;
  approvalsSaid = false;
  if (list) ownersApprovals(list.approvals || []);
  countDown();
};
/** At sign-out: nothing of the approvals, or of the Approve dialog, stays in the page */
const approvalsClear = () => {
  clearTimeout(approvalsTimer);
  // An approval just given is not run after it
  if (approveSpec) approveSpec.granted = null;
  closeApprove(null);
  for (const id of ["approvals", "approvals-msg", "approve-h", "approve-what", "approve-diff", "approve-notes", "approve-msg"]) $(id).innerHTML = "";
  for (const id of ["approvals-count", "menu-count", "network-count"]) showCount(id, 0);
  $("approvals-card").hidden = true;
  approvalsShown = "";
  approvalsSaid = false;
};
document.addEventListener("click", async (e) => {
  const approve = e.target.closest("[data-approve-id]");
  const apply = e.target.closest("[data-apply-id]");
  const cancel = e.target.closest("[data-cancel-id]");
  if (!approve && !apply && !cancel) return;
  const session = pageSession;
  if (approve) {
    const list = (await signedGet("/o/approve/pending")).body?.approvals || [];
    if (session !== pageSession) return;
    const a = list.find((x) => x.id === approve.dataset.approveId);
    // A config change is approved only with its operations in view
    if (a?.action === "config.change") await approveChange(a.target, a.id);
    else if (a) await approveDialog({ id: a.id, action: a.action, target: a.target, params: { ...a.params, version: a.version || undefined, sha256: a.sha256 || undefined }, title: `Second approval: ${actionText(a.action)}` });
  } else {
    if (cancel && !cancelSure("cancelApproved" in cancel.dataset)) return;
    // An update or rollback is passed to the updater, which runs it
    const viaUpdater = apply && (apply.dataset.applyAction === "update" || apply.dataset.applyAction === "rollback");
    const r = await postJson(viaUpdater ? "/o/updates/start" : apply ? "/o/approve/apply" : "/o/approve/cancel", { id: (apply || cancel).dataset[apply ? "applyId" : "cancelId"] });
    if (session !== pageSession) return;
    const ok = r.status === 200 || (viaUpdater && r.status === 202);
    const u = r.body && r.body.updater;
    const cancelled = !u || !u.used ? "Cancelled." : u.runCancelled ? `Cancelled. The updater had started run ${u.runId}; it stops before apply.` : u.runId ? `Cancelled, but the updater's run ${u.runId} has reached apply: it finishes or rolls back on its own.` : "Cancelled, but the updater had already used this approval: see the Updates tab.";
    // An invite's code is shown once, on the Owners tab
    if (ok && r.body.inviteCode) {
      showView("owners");
      showInvite(r.body.inviteCode, r.body.inviteExpiresAt);
    }
    $("approvals-msg").textContent = ok ? (r.body.inviteCode ? "Invite made: its code is on the Owners tab, shown once." : viaUpdater ? "Started: see the Updates tab." : apply ? doneText(apply.dataset.applyAction, apply.dataset.applyTarget) : cancelled) : r.body.error;
    approvalsSaid = true;
    if (ok && apply) refreshOwners().then(() => r.body.inviteCode && inviteInView()).catch(() => {});
  }
  refreshApprovals().catch(() => {});
});
$("approvals-test").addEventListener("click", () =>
  approveDialog({ action: "test-noop", target: "this node", params: { before: "nothing", after: "nothing" }, title: "Test approval", risk: "None: the test action changes nothing.", undo: "Nothing to undo." })
);
