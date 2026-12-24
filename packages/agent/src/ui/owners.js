// The Owners card: who can open this node's page and what each may do,
// invites (made, shown once, revoked), and role changes and removals. Every
// change goes through the Approve dialog (login.js); the agent checks each
// role again on every request, so hiding a button here is for clarity only.
// Uses $, esc, short, signedGet (app.js), postJson, approveDialog, hasRole
// and authInfo (login.js).
"use strict";

const ROLE_TEXT = {
  read: ["View", "Status, Live, Explorer, logs summary, audit log and the approvals list"],
  entry: ["Entry", "Copy this node's neighbourhood entry"],
  update: ["Update", "Propose, start and cancel updates and rollbacks"],
  config: ["Config", "Propose changes to the node's neighbours and settings, and see the other nodes' addresses"],
  approve: ["Approve", "Approve changes; counted towards every threshold"],
  owners: ["Owners", "Invite, remove and change owners, and see this list"],
};
const roleNames = (roles) => (roles || []).map((r) => (ROLE_TEXT[r] || [r])[0]).join(", ") || "none";
const owners = { data: null, editing: null };

/** Shows or hides what the signed-in owner's roles allow: the Entry and Nodes tabs and this card */
const applyRoles = () => {
  // The Nodes tab is for a passkey session: a change is approved with a passkey
  for (const [name, off] of [["entry", sessionMode && !hasRole("entry")], ["neighbours", !(sessionMode && hasRole("config"))]]) {
    const tab = document.querySelector(`#tabs [data-view="${name}"]`);
    if (tab) tab.hidden = off;
    if (off && view === name) showView("status", false);
  }
  $("owners-card").hidden = !(sessionMode && hasRole("owners"));
};

const roleBoxes = (box, checked) => {
  $(box).innerHTML = Object.entries(ROLE_TEXT)
    .map(([r, [name, text]]) => `<label class="check"><input type="checkbox" value="${esc(r)}" ${r === "read" ? "checked disabled" : checked.includes(r) ? "checked" : ""}><span><strong>${esc(name)}</strong> <span class="muted small">${esc(text)}</span></span></label>`)
    .join("");
};
const boxRoles = (box) => [...document.querySelectorAll(`#${box} input:checked`)].map((i) => i.value);

const ownersMsg = (text, tone) => {
  $("owners-msg").textContent = text || "";
  $("owners-msg").className = `small ${tone || "muted"}`;
};

const refreshOwners = async () => {
  applyRoles();
  if ($("owners-card").hidden) return;
  const r = await signedGet("/o/owners");
  if (r.status !== 200) return ownersMsg(r.body.error || `Not readable (${r.status})`, "err");
  owners.data = r.body;
  const me = authInfo?.session?.keyHash;
  $("owners-list").innerHTML = r.body.owners
    .map((o) => {
      const seen = o.lastSeen ? `${new Date(o.lastSeen.at).toLocaleString()} · ${o.lastSeen.address}` : o.lastUsed ? `${new Date(o.lastUsed).toLocaleString()} (before the agent's last start)` : "never";
      const confirmed = o.confirmed ? "Yes" : `Not yet: counts as ${o.invitedByLabel || "its inviter"}`;
      return `<tr>${td("Owner", `<strong>${esc(o.label)}</strong>${o.keyHash === me ? ` <span class="tag">you</span>` : ""}<div class="muted small mono" title="${esc(o.keyHash)}">${esc(short(o.keyHash))}</div>`)}${td("Roles", esc(roleNames(o.roles)))}${td("Last sign-in", esc(seen))}${td("Confirmed", esc(confirmed))}${td("", `<button type="button" class="btn ghost small" data-owner-edit="${esc(o.keyHash)}">Change</button>`)}</tr>`;
    })
    .join("");
  $("owners-keys").hidden = !r.body.keys.length;
  $("owners-keys").textContent = r.body.keys.length ? `Browser keys pinned on the host (changed there only): ${r.body.keys.map((k) => `${k.label} (${roleNames(k.roles)})`).join("; ")}` : "";
  $("invites").innerHTML = r.body.invites.length
    ? r.body.invites
        .map((i) => `<li class="appr"><div><strong>${esc(i.label)}</strong> <span class="muted">${esc(roleNames(i.roles))}</span><div class="small muted">by ${esc(i.invitedByLabel || short(i.invitedBy))} · expires ${esc(new Date(i.expiresAt).toLocaleString())}</div></div><div class="row"><button type="button" class="btn ghost small" data-invite-revoke="${esc(i.id)}">Revoke</button></div></li>`)
        .join("")
    : `<li class="muted appr">No invites waiting.</li>`;
};

/** The code of an applied invite, shown this once as a link and as text; nothing keeps it after Done */
const showInvite = (code, expiresAt) => {
  const link = `${location.origin}/#invite=${encodeURIComponent(code)}`;
  $("inv-code").textContent = code;
  $("inv-link").textContent = link;
  $("inv-copy-link").dataset.copy = link;
  $("inv-copy-code").dataset.copy = code;
  $("inv-when").textContent = expiresAt ? `It works once, until ${new Date(expiresAt).toLocaleString()}.` : "It works once.";
  $("inv-out").hidden = false;
  $("owners-card").hidden = false;
  $("inv-out").scrollIntoView?.({ block: "nearest" });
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
    ownersMsg(`Approved by you. It waits in Approvals for ${a.needed} owner${a.needed === 1 ? "" : "s"} with the approve role${a.state === "approved" ? " and its cancel window" : ""}; run it from there.`);
    return null;
  }
  const r = await postJson("/o/approve/apply", { id: a.id });
  refreshApprovals().catch(() => {});
  if (r.status !== 200) {
    ownersMsg(r.body.error || `Refused (${r.status})`, "err");
    return null;
  }
  return r.body;
};

roleBoxes("inv-roles", []);
$("inv-go").addEventListener("click", async () => {
  const label = $("inv-label").value.trim();
  if (!label) return ownersMsg("Give the new owner's device a name.", "err");
  const roles = boxRoles("inv-roles");
  const hours = Number($("inv-hours").value);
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
  refreshOwners().catch(() => {});
});

// ---- one owner's roles, or its removal
const openEditor = (keyHash) => {
  const o = owners.data?.owners.find((x) => x.keyHash === keyHash);
  if (!o) return;
  owners.editing = o;
  $("owner-edit-h").textContent = `Change ${o.label}`;
  roleBoxes("owner-edit-roles", o.roles);
  $("owner-edit").hidden = false;
  $("owner-edit-save").focus();
};
$("owner-edit-close").addEventListener("click", () => {
  $("owner-edit").hidden = true;
  owners.editing = null;
});
$("owner-edit-save").addEventListener("click", async () => {
  const o = owners.editing;
  if (!o) return;
  const roles = boxRoles("owner-edit-roles");
  const a = await approveDialog({
    action: "owner.roles",
    target: o.label,
    params: { keyHash: o.keyHash, roles, before: roleNames(o.roles), after: roleNames(["read", ...roles]) },
    title: `Approve: change ${o.label}'s roles`,
    risk: "Takes effect on the owner's next request. Without the Owners role, open invites they began or ran are revoked. Taking a role away here does not unpin a passkey on the host: also remove it from update.json or config-policy.json there if it should no longer approve.",
    undo: "Change the roles again.",
  });
  if (await applyIfReady(a)) ownersMsg("Roles changed.", "ok");
  $("owner-edit").hidden = true;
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
  if (await applyIfReady(a)) ownersMsg(`${o.label} removed.`, "ok");
  $("owner-edit").hidden = true;
  refreshOwners().catch(() => {});
});

document.addEventListener("click", async (e) => {
  const edit = e.target.closest("[data-owner-edit]");
  if (edit) return openEditor(edit.dataset.ownerEdit);
  const revoke = e.target.closest("[data-invite-revoke]");
  if (!revoke) return;
  const r = await postJson("/o/owners/invite/revoke", { id: revoke.dataset.inviteRevoke });
  ownersMsg(r.status === 200 ? "Invite revoked: its code no longer works." : r.body.error || `Refused (${r.status})`, r.status === 200 ? "ok" : "err");
  refreshOwners().catch(() => {});
});
