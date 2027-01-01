// The Owners tab's card: who can open this node's page and what each may do,
// invites (made, shown once, revoked), and role changes and removals. Every
// change goes through the Approve dialog (login.js); the agent checks each
// role again on every request, so hiding a button here is for clarity only.
// Uses $, esc, short, signedGet (app.js), postJson, approveDialog, hasRole,
// roleNames and authInfo (login.js).
"use strict";

const owners = { data: null, editing: null, waiting: null, hours: 8 };

/** Shows or hides what the signed-in owner's roles allow: the Network tab's entry, nodes and changes, and this card */
const applyRoles = () => {
  $("entry-card").hidden = sessionMode && !hasRole("entry");
  // The nodes and changes are for a passkey session: a change is approved with a passkey
  $("nb").hidden = !(sessionMode && hasRole("config"));
  if ($("nb").hidden && (nb.data || nb.shown)) neighboursClear();
  $("owners-card").hidden = !(sessionMode && hasRole("owners"));
  $("owners-none").hidden = !$("owners-card").hidden;
};

const roleBoxes = (box, checked) => {
  $(box).innerHTML = Object.entries(ROLE_TEXT)
    .map(([r, [name, text]]) => `<label class="check"><input type="checkbox" value="${esc(r)}" ${r === "read" ? "checked disabled" : checked.includes(r) ? "checked" : ""}><span><strong>${esc(name)}</strong> <span class="muted small">${esc(text)}</span></span></label>`)
    .join("");
};
/** How long a new invite is valid */
const setHours = (hours) => {
  owners.hours = hours;
  for (const b of document.querySelectorAll("#inv-hours button")) b.setAttribute("aria-pressed", String(Number(b.dataset.h) === hours));
};
const boxRoles = (box) => [...document.querySelectorAll(`#${box} input:checked`)].map((i) => i.value);

const ownersMsg = (text, tone) => {
  $("owners-msg").textContent = text || "";
  $("owners-msg").className = `small ${tone || "muted"}`;
  owners.waiting = null;
};
/** Said after an owner's own action, whose button may be far from the message */
const ownersSay = (text, tone) => {
  ownersMsg(text, tone);
  $("owners-msg").scrollIntoView?.({ block: "nearest" });
};
/** An error at the invite's name, or none */
const inviteNameError = (text) => {
  $("inv-label-err").hidden = !text;
  $("inv-label-err").textContent = text;
  if (!text) return $("inv-label").removeAttribute("aria-invalid");
  $("inv-label").setAttribute("aria-invalid", "true");
  $("inv-label").focus();
};
/** Clears what was said about an approval once it can be run, or is no longer as it was then */
const ownersApprovals = (approvals) => {
  const w = owners.waiting;
  if (!w) return;
  const a = approvals.find((x) => x.id === w.id);
  if (!a || a.state !== w.state || canRun(a)) ownersMsg("");
};

const refreshOwners = async () => {
  applyRoles();
  if ($("owners-card").hidden) return;
  const session = pageSession;
  const r = await signedGet("/o/owners");
  if (session !== pageSession) return;
  if (r.status !== 200) return ownersMsg(r.body.error || `Not readable (${r.status})`, "err");
  if (!owners.data && r.body.inviteHours) setHours(r.body.inviteHours.default);
  owners.data = r.body;
  editorNote();
  const me = authInfo?.session?.keyHash;
  redraw("owners-list", r.body.owners
    .map((o) => {
      const seen = o.lastSeen ? `${stamp(o.lastSeen.at)} · ${o.lastSeen.address}` : o.lastUsed ? `${stamp(o.lastUsed)} (before the agent's last start)` : "never";
      const confirmed = o.confirmed ? "Yes" : `Not yet: counts as ${o.invitedByLabel || "its inviter"}`;
      return `<tr>${td("Owner", `<strong>${esc(o.label)}</strong>${o.keyHash === me ? ` <span class="tag">you</span>` : ""}<div class="muted small mono" title="${esc(o.keyHash)}">${esc(short(o.keyHash))}</div>`)}${td("Roles", esc(roleNames(o.roles)))}${td("Last sign-in", esc(seen))}${td("Confirmed", esc(confirmed))}${td("", `<button type="button" class="btn ghost small" data-owner-edit="${esc(o.keyHash)}">Change</button>`)}</tr>`;
    })
    .join(""));
  $("owners-keys").hidden = !r.body.keys.length;
  $("owners-keys").textContent = r.body.keys.length ? `Browser keys pinned on the host (changed there only): ${r.body.keys.map((k) => `${k.label} (${roleNames(k.roles)})`).join("; ")}` : "";
  redraw("invites", r.body.invites.length
    ? r.body.invites
        .map((i) => `<li class="appr"><div><strong>${esc(i.label)}</strong> <span class="muted">${esc(roleNames(i.roles))}</span><div class="small muted">by ${esc(i.invitedByLabel || short(i.invitedBy))} · expires ${esc(stamp(i.expiresAt))}</div></div><div class="row"><button type="button" class="btn danger small" data-invite-revoke="${esc(i.id)}">Revoke</button></div></li>`)
        .join("")
    : `<li class="muted appr">No invites waiting.</li>`);
};

/** The code of an applied invite, shown this once as a link and as text; nothing keeps it after Done */
const showInvite = (code, expiresAt) => {
  const link = `${location.origin}/#invite=${encodeURIComponent(code)}`;
  $("inv-code").textContent = code;
  $("inv-link").textContent = link;
  $("inv-copy-link").dataset.copy = link;
  $("inv-copy-code").dataset.copy = code;
  $("inv-when").textContent = expiresAt ? `It works once, until ${stamp(expiresAt)}.` : "It works once.";
  $("inv-out").hidden = false;
  $("owners-card").hidden = false;
  inviteInView();
};
/** Again after the lists above it are drawn anew, which moves it */
const inviteInView = () => {
  if ($("inv-out").hidden) return;
  $("inv-out").focus({ preventScroll: true });
  $("inv-out").scrollIntoView?.({ block: "start" });
};
$("inv-done").addEventListener("click", () => {
  $("inv-out").hidden = true;
  $("inv-code").textContent = $("inv-link").textContent = "";
  delete $("inv-copy-link").dataset.copy;
  delete $("inv-copy-code").dataset.copy;
});

/** Runs the approval the owner just granted when nothing else is needed, or says who else must */
const applyIfReady = async (a) => {
  if (!a) return null;
  if (a.state !== "approved" || Date.parse(a.applyAfter) > Date.now()) {
    ownersSay(a.state === "approved" ? `Approved. You can run it under Approvals on the Status tab from ${stamp(a.applyAfter)}, when its cancel window ends.` : "Approved by you. Another owner with the approve role must approve it too, under Approvals on the Status tab.");
    owners.waiting = { id: a.id, state: a.state };
    return null;
  }
  const session = pageSession;
  const r = await postJson("/o/approve/apply", { id: a.id });
  if (session !== pageSession) return null;
  refreshApprovals().catch(() => {});
  if (r.status !== 200) {
    ownersSay(r.body.error || `Refused (${r.status})`, "err");
    return null;
  }
  return r.body;
};

roleBoxes("inv-roles", []);
$("inv-hours").addEventListener("click", (e) => {
  const b = e.target.closest("[data-h]");
  if (b) setHours(Number(b.dataset.h));
});
$("inv-label").addEventListener("input", () => inviteNameError(""));
$("inv-go").addEventListener("click", async () => {
  const label = $("inv-label").value.trim();
  inviteNameError(label ? "" : "Give the new owner's device a name.");
  if (!label) return;
  const roles = boxRoles("inv-roles");
  const { hours } = owners;
  ownersMsg("");
  const a = await approveDialog({
    action: "owner.invite",
    target: label,
    params: { roles, hours },
    title: "Approve: invite an owner",
    risk: `Whoever holds the code can join as "${label}" with: ${roleNames(roles)}.`,
    undo: "Revoke the invite before it is used, or remove the owner after.",
  });
  const done = await applyIfReady(a);
  if (done?.inviteCode) {
    $("inv-label").value = "";
    roleBoxes("inv-roles", []);
    $("invite-new").open = false;
    showInvite(done.inviteCode, done.inviteExpiresAt);
  }
  refreshOwners().then(() => done?.inviteCode && inviteInView()).catch(() => {});
});

// ---- one owner's roles, or its removal
/** Says in the open editor that its owner is not as it was when it was opened: the roles ticked are kept, and could be of the old ones */
const editorNote = () => {
  const was = owners.editing;
  const now = owners.data?.owners.find((o) => o.keyHash === was?.keyHash);
  const text = !was ? "" : !now ? `${was.label} is no longer an owner of this node. Close this: there is nothing to change.`
    : now.roles.join() !== was.roles.join() ? `The roles of ${was.label} changed since you opened this. They are now: ${roleNames(now.roles)}. To start from them, close this and choose Change again.` : "";
  // Written only when different, so it is read out once
  if ($("owner-edit-note").textContent !== text) $("owner-edit-note").textContent = text;
};
const openEditor = (keyHash) => {
  const o = owners.data?.owners.find((x) => x.keyHash === keyHash);
  if (!o) return;
  owners.editing = o;
  editorNote();
  $("owner-edit-h").textContent = `Change ${o.label}`;
  roleBoxes("owner-edit-roles", o.roles);
  $("owner-edit-keys").innerHTML = (o.credentials || []).map(passkeyHtml).join("");
  $("owner-edit").hidden = false;
  // From its heading: the roles are above the buttons
  $("owner-edit-h").scrollIntoView?.({ block: "start" });
  $("owner-edit-h").focus({ preventScroll: true });
};
/** Back to the owner's Change button */
const closeEditor = () => {
  const o = owners.editing;
  $("owner-edit").hidden = true;
  owners.editing = null;
  if (o) $("owners-list").querySelector(`[data-owner-edit="${o.keyHash}"]`)?.focus();
};
/** One passkey of the open owner, with what the host needs to pin it as an approver */
const passkeyHtml = (c) => {
  const day = (t) => (t ? stamp(t) : "never");
  const copy = (text, what) => `<button type="button" class="btn ghost small" data-copy="${esc(text)}" aria-label="Copy the ${what}">Copy</button>`;
  const file = owners.data?.passkeysCopy;
  const pin = file ? `activeagent approver-pin --passkeys ${shellText(file)} --credential ${shellText(c.id)}` : "";
  return `<dl class="kv">${[["Added", esc(day(c.created))], ["Last used", esc(day(c.lastUsed))], ["Credential id", `<span class="mono hash">${esc(c.id)}</span> ${copy(c.id, "credential id")}`], ["publicKeyHash", `<span class="mono hash">${esc(c.publicKeyHash)}</span> ${copy(c.publicKeyHash, "publicKeyHash")}`]].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>${pin ? `<p class="small">To count this owner's approvals of config changes, print the line for the policy file on the host:</p><pre class="mono box">${esc(pin)}</pre><div class="row">${copy(pin, "command")}</div><p class="small muted">Compare publicKeyHash with the owner by another channel, such as in person or by phone, before you add the line.</p>` : ""}`;
};
/** At sign-out: nothing of the owners, or of an invite code, stays in the page */
const ownersClear = () => {
  owners.data = owners.editing = null;
  $("owner-edit").hidden = true;
  for (const id of ["owners-list", "invites", "owner-edit-keys", "owner-edit-roles"]) $(id).innerHTML = "";
  $("owners-keys").textContent = $("owner-edit-h").textContent = $("owner-edit-note").textContent = "";
  $("inv-done").click();
  $("inv-when").textContent = $("inv-label").value = "";
  inviteNameError("");
  roleBoxes("inv-roles", []);
  $("invite-new").open = false;
  ownersMsg("");
};
$("owner-edit-close").addEventListener("click", closeEditor);
$("owner-edit-save").addEventListener("click", async () => {
  const o = owners.editing;
  if (!o) return;
  const roles = boxRoles("owner-edit-roles");
  const a = await approveDialog({
    action: "owner.roles",
    target: o.label,
    params: { keyHash: o.keyHash, roles: [...new Set(["read", ...roles])], from: o.roles },
    title: `Approve: change ${o.label}'s roles`,
    risk: "Takes effect on the owner's next request. Without the Owners role, open invites they began or ran are revoked. Taking a role away here does not unpin a passkey on the host: also remove it from update.json or config-policy.json there if it should no longer approve.",
    undo: "Change the roles again.",
  });
  // Cancelled: the roles ticked stay, to go on from
  if (!a) return;
  closeEditor();
  if (await applyIfReady(a)) ownersSay(`${o.label}: roles changed.`, "ok");
  refreshOwners().catch(() => {});
});
$("owner-edit-remove").addEventListener("click", async () => {
  const o = owners.editing;
  if (!o) return;
  const a = await approveDialog({
    action: "owner.remove",
    target: o.label,
    params: { keyHash: o.keyHash },
    title: `Approve: remove ${o.label}`,
    risk: "Their passkey stops working at once, their sessions end, and open invites they began or ran are revoked. If this passkey is pinned on the host (update.json or config-policy.json), also remove it there.",
    undo: "Invite them again; they make a new passkey.",
  });
  if (!a) return;
  closeEditor();
  if (await applyIfReady(a)) ownersSay(`${o.label}: removed as an owner.`, "ok");
  refreshOwners().catch(() => {});
});

document.addEventListener("click", async (e) => {
  const edit = e.target.closest("[data-owner-edit]");
  if (edit) return openEditor(edit.dataset.ownerEdit);
  const revoke = e.target.closest("[data-invite-revoke]");
  if (!revoke) return;
  const session = pageSession;
  const r = await postJson("/o/owners/invite/revoke", { id: revoke.dataset.inviteRevoke });
  if (session !== pageSession) return;
  ownersSay(r.status === 200 ? "Invite revoked: its code no longer works." : r.body.error || `Refused (${r.status})`, r.status === 200 ? "ok" : "err");
  refreshOwners().catch(() => {});
});
