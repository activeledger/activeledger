// The Network tab's cards for owners with the config role: this node's list of
// nodes with their addresses, a few settings, and the changes proposed to
// them. A change is proposed and approved here with a passkey; a person at
// the host then applies it with the command shown, which checks the approval
// again. Uses $, esc, short, td, signedGet (app.js) and postJson,
// approveDialog, hasRole, sessionMode and authInfo (login.js).
"use strict";

// shown: the settings the selects were drawn with; a select that says another value holds the owner's own choice
const nb = { timer: null, data: null, form: null, session: 0, said: null, shown: null };
const SETTING_TEXT = {
  debug: "Debug logging",
  "autostart.restore": "Start the restore process with the node",
  catchUp: "Fetch missed transactions at the start",
};
const STAGE_TONE = { "ready to apply": "ok", "in use": "ok", applied: "ok", "restart needed": "warn", "waiting for owners": "warn", "cancel window": "warn", refused: "bad" };

const nbAt = (n) => `${n.host}:${n.port}`;
/** One operation in words, with every key hash in full: the owners compare it */
const opText = (o) => {
  const key = (k, name) => (k ? `, ${name} ${k.type} ${k.hash}` : "");
  const keys = key(o.identity, "key") + key(o.attest, "signing key");
  switch (o.op) {
    case "set":
      return `Set ${SETTING_TEXT[o.key] || o.key} to ${o.value ? "on" : "off"}`;
    case "neighbour.add":
      return `Add ${o.name ? `${o.name} (${nbAt(o)})` : nbAt(o)}${keys || ", key needed before it is used"}`;
    case "neighbour.key":
      return `Set the key of ${nbAt(o)}${keys}`;
    case "neighbour.address":
      return `Move ${nbAt(o)} to ${nbAt(o.to)}`;
    case "neighbour.name":
      return `Name ${nbAt(o)} ${o.name}`;
    default:
      return `Remove ${nbAt(o)}`;
  }
};
/** Text for a shell command, quoted when it needs it */
const shellText = (v) => {
  const text = String(v || "");
  return /^[\w./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
};
/** The command for the host */
const applyCommand = (id) => `cd ${shellText(nb.data?.nodeDir)} && activeledger config apply ${id}`;
const nbVotes = (q) => `${q.needed} of ${q.nodes}`;

const nbMsg = (text, tone) => {
  $("nb-msg").textContent = text || "";
  $("nb-msg").className = tone || "muted";
  nb.said = null;
};
/** Said after an owner's own action, whose button may be far from the message */
const nbSay = (text, tone) => {
  nbMsg(text, tone);
  if (text) $("nb-msg").scrollIntoView?.({ block: "nearest" });
};
/** Beside the button of Settings */
const settingsMsg = (text, tone) => {
  $("nb-settings-msg").textContent = text || "";
  $("nb-settings-msg").className = tone || "muted";
};
/** What is wrong with the form, beside its buttons, or under the field it is about */
const formMsg = (text, tone, field) => {
  for (const id of ["nb-host", "nb-port", "nb-entry"]) {
    $(`${id}-err`).hidden = field !== id;
    $(`${id}-err`).textContent = field === id ? text : "";
    if (field === id) $(id).setAttribute("aria-invalid", "true");
    else $(id).removeAttribute("aria-invalid");
  }
  $("nb-form-msg").textContent = field ? "" : text || "";
  $("nb-form-msg").className = tone || "muted";
  if (field) $(field).focus();
};

const nbRow = (n, asserted) => {
  const state = n.self ? "This node" : n.pending ? "Key needed: not in use yet" : n.home === null ? "Not known" : n.home ? (n.p2pDown ? "Home, no P2P connection" : "Home") : `Not home${n.connection ? ` (${n.connection})` : ""}`;
  const buttons = n.self || asserted ? "" : `<button type="button" class="btn ghost small" data-nb-key="${esc(nbAt(n))}">${n.pending ? "Add key" : "Change key"}</button><button type="button" class="btn ghost small" data-nb-edit="${esc(nbAt(n))}">Edit</button><button type="button" class="btn danger small" data-nb-remove="${esc(nbAt(n))}">Remove</button>`;
  const key = n.key ? `<span class="mono" title="${esc(n.key.hash)}">${esc(short(n.key.hash))}</span> <button type="button" class="btn ghost small" data-copy="${esc(n.key.hash)}" aria-label="Copy the key hash of ${esc(n.name || nbAt(n))}">Copy</button>` : "–";
  return `<tr>${td("Node", `<strong>${esc(n.name || nbAt(n))}</strong>${n.name ? `<div class="muted small mono">${esc(nbAt(n))}</div>` : ""}`)}${td("Key hash", key)}${td("State", esc(state))}${td("", `<span class="row">${buttons}</span>`)}</tr>`;
};

const nbChange = (c) => {
  const open = ["proposed", "waiting for owners", "cancel window", "ready to apply"].includes(c.stage);
  const mine = c.owners.some((o) => o.keyHash === authInfo?.session?.keyHash);
  const lines = [];
  if (c.after && c.neighbours) lines.push(`Votes needed: ${nbVotes(nb.data.quorum)} now, ${nbVotes(c.after)} after.`);
  if (c.stage === "waiting for owners") lines.push(`${c.approved} of ${c.needed} owners approved${c.owners.length ? ` (${c.owners.map((o) => o.label).join(", ")})` : ""}.`);
  else if (c.owners.length) lines.push(`Approved by ${c.owners.map((o) => o.label).join(", ")}.`);
  if (c.stage === "cancel window") lines.push(`An owner can cancel until ${stamp(c.applyAfter)}.`);
  if (open) lines.push(`Expires ${stamp(c.expiresAt)}.`);
  if (c.stage === "restart needed") lines.push("Applied. Restart the node to use it.");
  if (c.stage === "superseded") lines.push("Applied, but the config was changed again on the host before the node started.");
  if (c.outdated) lines.push("The node's config changed since this was proposed, so it cannot be applied: cancel it and propose it again.");
  if (c.refusal) lines.push(`${c.stage === "cancelled" ? "Ended" : "The host refused it"} at ${stamp(c.refusal.at)}: ${c.refusal.reason}`);
  const others = c.after ? c.after.all - 1 : 0;
  const host = c.stage === "ready to apply" && !c.outdated
    ? `<p class="small">On the host, as the node's own user:</p><pre class="mono box">${esc(applyCommand(c.id))}</pre><div class="row"><button type="button" class="btn ghost small" data-copy="${esc(applyCommand(c.id))}">Copy the command</button></div>
       <p class="small muted">It checks the approvals itself and asks before it writes. ${c.neighbours ? "The first time it sees this change it may ask you to wait a minute, in which an owner can still cancel; then run it again. " : ""}Then restart the node.${c.neighbours && others > 0 ? ` Make the same change on ${others === 1 ? "the other node" : `each of the ${others} other nodes`} before the next one.` : ""}</p>`
    : "";
  const buttons = [
    c.stage === "proposed" && !c.outdated ? `<button type="button" class="btn small" data-nb-approve="${esc(c.id)}">Review and approve</button>` : "",
    c.stage === "waiting for owners" && !mine && hasRole("approve") ? `<button type="button" class="btn small" data-approve-id="${esc(c.approvalId)}">Review and approve</button>` : "",
    open ? `<button type="button" class="btn ghost small" data-nb-cancel="${esc(c.id)}"${["cancel window", "ready to apply"].includes(c.stage) ? " data-cancel-approved" : ""}>Cancel change</button>` : "",
  ].join("");
  return `<li class="appr"><div class="grow"><ul class="plain">${c.ops.map((o) => `<li class="hash">${esc(opText(o))}</li>`).join("")}</ul>
    <div class="small muted"><span class="tag ${STAGE_TONE[c.stage] || ""}">${esc(c.stage)}</span> proposed by ${esc(c.by)}, ${esc(stamp(c.at))}</div>
    <p class="small hash">${esc(lines.join(" "))}</p>${host}</div><div class="row">${buttons}</div></li>`;
};

const SETTING_STAGE = { proposed: "waiting for approval", "waiting for owners": "waiting for approval", "cancel window": "approved", "ready to apply": "approved, not applied on the host yet", "restart needed": "applied, used after a restart" };
/** The changes under Changes: this owner's own draft is in its dialog only */
const nbChanges = () => (nb.data?.changes || []).filter((c) => !c.draft);
/** What the changes that are not in use yet set a setting to: [{ value, when }] */
const settingWaits = (key) =>
  nbChanges().flatMap((c) => (c.outdated || !SETTING_STAGE[c.stage] ? [] : c.ops.filter((o) => o.op === "set" && o.key === key).map((o) => ({ value: o.value, when: SETTING_STAGE[c.stage] }))));
/** What is said beside a setting while a change to it is not in use yet; "" when there is none */
const settingNote = (key) => {
  const [w] = settingWaits(key);
  return w ? `${w.value ? "On" : "Off"}, ${w.when}` : "";
};

const settingValue = (v) => (v === null || v === undefined ? "" : String(v));
/** What is said beside a setting whose choice here is not the node's value: that a change holds it already, or what the node has now */
const chosenNote = (key, chosen, v) => {
  if (chosen === undefined || chosen === settingValue(v)) return "";
  if (settingWaits(key).some((w) => String(w.value) === chosen)) return "Already waiting under Changes";
  return `Not proposed yet. The node has ${v === null ? "no value" : v ? "On" : "Off"}`;
};
/** Draws the settings as the node has them, with what the owner chose and has not proposed put back */
const drawSettings = (settings) => {
  const selects = () => [...document.querySelectorAll("[data-nb-setting]")];
  const chosen = {};
  if (nb.shown) for (const s of selects()) if (s.value !== settingValue(nb.shown[s.dataset.nbSetting])) chosen[s.dataset.nbSetting] = s.value;
  redraw("nb-settings", Object.entries(settings)
    .map(([k, v]) => `<label class="field" for="nb-set-${esc(k)}">${esc(SETTING_TEXT[k] || k)}${settingNote(k) ? ` <span class="tag warn">${esc(settingNote(k))}</span>` : ""} <span class="tag warn" id="nb-chosen-${esc(k)}">${esc(chosenNote(k, chosen[k], v))}</span></label><select id="nb-set-${esc(k)}" class="input" data-nb-setting="${esc(k)}">${v === null ? `<option value="" selected>Not set (the node's default)</option>` : ""}<option value="true"${v === true ? " selected" : ""}>On</option><option value="false"${v === false ? " selected" : ""}>Off</option></select>`)
    .join(""));
  nb.shown = settings;
  for (const s of selects()) if (s.dataset.nbSetting in chosen) s.value = chosen[s.dataset.nbSetting];
};

const nbRefresh = async () => {
  const session = nb.session;
  const r = await signedGet("/o/neighbours");
  // Signed out while it was on its way
  if (session !== nb.session) return;
  const d = r.status === 200 ? r.body : null;
  nb.data = d;
  // Said about a change that is no longer as it was then; a read that failed says nothing about it
  if (nb.said && d) {
    const stage = d.changes?.find((c) => c.id === nb.said.id)?.stage;
    // Not read since the approval: what was said holds while the change goes on from it
    if (nb.said.stage === null && ["waiting for owners", "cancel window", "ready to apply"].includes(stage)) nb.said.stage = stage;
    else if (stage !== nb.said.stage) nbMsg("");
  }
  const usable = !!d?.enabled && Array.isArray(d.neighbours);
  const changes = nbChanges();
  $("nb-why").hidden = usable && !d.problem;
  $("nb-why").textContent = usable ? `Approved changes cannot be handed to the host: ${d.problem}` : d?.reason || r.body?.error || "The node's list cannot be read.";
  // Not read is not the same as none: nothing is said about the changes either
  $("nb-list-card").hidden = $("nb-settings-card").hidden = $("nb-changes-card").hidden = !usable;
  redraw("nb-changes", !usable ? "" : changes.length ? changes.map(nbChange).join("") : `<li class="muted appr">No changes proposed.</li>`);
  if (usable) {
    $("nb-votes").hidden = !d.quorum;
    $("nb-votes").textContent = d.quorum ? `${nbVotes(d.quorum)} needed to agree` : "";
    $("nb-ledger").hidden = !d.asserted;
    $("nb-table").hidden = d.asserted;
    $("nb-add").hidden = d.asserted;
    $("nb-few").hidden = !d.quorum || d.quorum.all >= 4;
    redraw("nb-rows", d.neighbours.map((n) => nbRow(n, d.asserted)).join(""));
    drawSettings(d.settings);
  }
  nbSchedule();
};
function nbSchedule() {
  clearTimeout(nb.timer);
  if (view !== "network" || $("tabs").hidden || $("nb").hidden) return;
  nb.timer = setTimeout(() => nbRefresh().catch(() => nbSchedule()), 10000);
}
function neighboursOpen() {
  if ($("nb").hidden) return;
  nbRefresh().catch((e) => nbMsg(String(e.message || e), "err"));
}
function neighboursClose() {
  clearTimeout(nb.timer);
  nb.timer = null;
}
/** At sign-out, or without the config role: nothing of this node's neighbours, or of what was typed, is left in the page */
function neighboursClear() {
  neighboursClose();
  nb.session++;
  nb.data = nb.shown = null;
  closeForm();
  closeApprove(null);
  for (const id of ["nb-host", "nb-port", "nb-name", "nb-entry"]) $(id).value = "";
  for (const id of ["nb-rows", "nb-changes", "nb-settings", "approve-what", "approve-notes"]) $(id).innerHTML = "";
  for (const id of ["nb-form-h", "nb-votes", "nb-why"]) $(id).textContent = "";
  nbMsg("");
  settingsMsg("");
  formMsg("");
}

/** Reads again after an answer the agent gave: a failure here does not undo it, and is tried again. Resolves with whether it was read */
const nbReread = () => nbRefresh().then(() => !!nb.data, () => (nbSchedule(), false));
/**
 * Asks for the passkey approval of a change that is proposed, or another
 * owner's (`approvalId`), with its operations shown. A change this page just
 * drafted (`draft`) is taken back when the dialog is cancelled. Resolves
 * with whether the change stays. `say` shows that it did not, beside the control used.
 */
const approveChange = async (id, approvalId, draft, say = nbSay) => {
  if (!nb.data?.changes.some((x) => x.id === id)) await nbRefresh();
  const c = nb.data?.changes.find((x) => x.id === id);
  if (!c) return false;
  const session = nb.session;
  const a = await approveDialog({
    id: approvalId,
    leave: draft,
    action: "config.change",
    target: id,
    params: { sha256: c.sha256 },
    title: c.neighbours ? "Approve: change this node's list of nodes" : "Approve: change this node's settings",
    change: c.ops.map(opText).join("; "),
    risk: c.neighbours && c.after ? `Votes needed: ${nbVotes(nb.data.quorum)} now, ${nbVotes(c.after)} after.${c.ops.some((o) => o.identity || o.attest) ? " Compare each key hash with that node's owner by another channel." : ""}` : "Takes effect when the node restarts.",
    undo: "Propose the reverse change, or run activeledger config rollback on the host.",
  });
  if (session !== nb.session) return false;
  if (draft && (!a || a === "left")) {
    const r = await postJson(a ? "/o/config/propose" : "/o/config/cancel", { id });
    if (session !== nb.session) return false;
    // Not there any more (dropped after its time, or at a restart) is what Cancel asks for
    const done = r.status === 200 || (!a && r.status === 404);
    if (!done) say(r.body.error || `Refused (${r.status})`, "err");
    else if (a) nbSay("Left for another owner: it is under Changes for 24 hours.", "ok");
    else say("Cancelled: nothing was proposed.");
    await nbReread();
    return !!a && done;
  }
  if (a) {
    const wait = Date.parse(a.applyAfter) > Date.now();
    nbSay(a.state !== "approved" ? "Approved by you. Another owner with the approve role must approve it too." : wait ? `Approved. The command to run on the host is shown below after ${stamp(a.applyAfter)}, when the cancel window ends.` : "Approved. See the change below for the command to run on the host.", "ok");
  }
  const read = await nbReread();
  // Not read: its stage is taken from the next read
  if (a?.state) nb.said = { id, stage: read ? nb.data.changes?.find((x) => x.id === id)?.stage : null };
  return !!a;
};
/** Drafts a change and asks for its approval; `say` shows what is wrong with it. Resolves with whether it stays */
const proposeOps = async (ops, say = nbSay) => {
  say("Checking the change…");
  const session = nb.session;
  const r = await postJson("/o/config/propose", { base: nb.data?.base, ops, draft: true });
  if (session !== nb.session) return false;
  if (r.status !== 200) {
    const why = (r.body.error || `Refused (${r.status})`).replace(/^operation \d+: /, "");
    say(why[0].toUpperCase() + why.slice(1), "err");
    return false;
  }
  say("");
  await nbRefresh();
  return approveChange(r.body.id, undefined, true, say);
};

/**
 * Another node's entry as its owner copied it: from its dashboard, or the
 * neighbour.key line `activeledger config` prints. Throws with the reason.
 */
const readEntry = (text) => {
  let e;
  try {
    e = JSON.parse(text);
  } catch {
    throw new Error("The entry is not complete: paste all of it, from { to }.");
  }
  if (/PRIVATE KEY/.test(text)) throw new Error("This holds a private key. It must never leave its node: ask for the entry its dashboard copies.");
  if (!e || typeof e !== "object" || !e.identity?.type || !e.identity?.public || !e.host || !e.port) throw new Error("This is not a node's entry: it needs identity, host and port.");
  const key = (k) => ({ type: String(k.type), public: String(k.public) });
  return { host: String(e.host), port: String(e.port), identity: key(e.identity), ...(e.attest?.public ? { attest: key(e.attest) } : {}) };
};
/** An error about one field of the form */
const fieldError = (field, text) => Object.assign(new Error(text), { field });
/** What the agent takes as an address, checked here so the error is at its field */
const checkAddress = ({ host, port }, fromEntry) => {
  if (!/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host) || host === "0.0.0.0") throw fieldError(fromEntry ? "nb-entry" : "nb-host", `${fromEntry ? "The entry's address is not usable: it must be" : "Enter"} an IPv4 address, such as 10.0.0.12. Names and IPv6 cannot be used for a node yet.`);
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) < 2 || Number(port) > 65534) throw fieldError(fromEntry ? "nb-entry" : "nb-port", "The port must be a whole number from 2 to 65534.");
};
/** The operations the form asks for */
const formOps = (form, v) => {
  let entry = null;
  try {
    entry = v.entry ? readEntry(v.entry) : null;
  } catch (e) {
    throw fieldError("nb-entry", e.message);
  }
  const keys = entry ? { identity: entry.identity, ...(entry.attest ? { attest: entry.attest } : {}) } : {};
  if (form.kind === "add") {
    const at = { host: v.host || entry?.host, port: v.port || entry?.port || "5260" };
    if (!at.host) throw fieldError("nb-host", "Enter the node's address, or paste its entry.");
    checkAddress(at, !v.host);
    if (entry && nbAt(entry) !== nbAt(at)) throw fieldError("nb-entry", `The entry is for ${nbAt(entry)}, not ${nbAt(at)}.`);
    return [{ op: "neighbour.add", ...at, ...(v.name ? { name: v.name } : {}), ...keys }];
  }
  const at = { host: form.node.host, port: form.node.port };
  if (form.kind === "key") {
    if (!entry) throw fieldError("nb-entry", "Paste the node's entry.");
    if (nbAt(entry) !== nbAt(at)) throw fieldError("nb-entry", `The entry is for ${nbAt(entry)}, not ${nbAt(at)}. Change the address first if the node moved.`);
    return [{ op: "neighbour.key", ...at, ...keys }];
  }
  const ops = [];
  if (v.name && v.name !== (form.node.name || "")) ops.push({ op: "neighbour.name", ...at, name: v.name });
  const to = { host: v.host, port: v.port };
  checkAddress(to);
  if (nbAt(to) !== nbAt(at)) ops.push({ op: "neighbour.address", ...at, to });
  if (!ops.length) throw new Error("Nothing is different.");
  return ops;
};

const openForm = (kind, node) => {
  nb.form = { kind, node };
  $("nb-form-h").textContent = kind === "add" ? "Add a node" : kind === "key" ? `Key of ${node.name || nbAt(node)}` : `Edit ${node.name || nbAt(node)}`;
  $("nb-place").hidden = kind === "key";
  $("nb-entry-row").hidden = kind === "edit";
  $("nb-host").value = node?.host || "";
  $("nb-port").value = node?.port || "";
  $("nb-name").value = node?.name || "";
  $("nb-entry").value = "";
  $("nb-form").hidden = false;
  nbMsg("");
  formMsg("");
  $("nb-form").scrollIntoView?.({ block: "nearest" });
  $(kind === "key" ? "nb-entry" : "nb-host").focus();
};
const closeForm = () => {
  $("nb-form").hidden = true;
  nb.form = null;
};
$("nb-add").addEventListener("click", () => openForm("add"));
$("nb-form-close").addEventListener("click", closeForm);
$("nb-form-go").addEventListener("click", async () => {
  if (!nb.form) return;
  try {
    const value = (id) => $(id).value.trim();
    if (await proposeOps(formOps(nb.form, { host: value("nb-host"), port: value("nb-port"), name: value("nb-name"), entry: value("nb-entry") }), formMsg)) closeForm();
  } catch (e) {
    formMsg(String(e.message || e), "err", e.field);
  }
});
$("nb-settings-go").addEventListener("click", async () => {
  const different = [...document.querySelectorAll("[data-nb-setting]")]
    .filter((s) => s.value !== "" && (s.value === "true") !== nb.data?.settings[s.dataset.nbSetting])
    .map((s) => ({ op: "set", key: s.dataset.nbSetting, value: s.value === "true" }));
  const ops = different.filter((o) => !settingWaits(o.key).some((w) => w.value === o.value));
  if (!ops.length) return settingsMsg(different.length ? "Already waiting under Changes: see it there to approve or cancel it." : "No setting is different.", "err");
  const stays = await proposeOps(ops, settingsMsg).catch((e) => settingsMsg(String(e.message || e), "err"));
  // Proposed: the selects sent say what the node has again, and the note beside each what waits; one left out stays chosen
  if (!stays || !nb.shown) return;
  for (const s of document.querySelectorAll("[data-nb-setting]")) if (ops.some((o) => o.key === s.dataset.nbSetting)) s.value = settingValue(nb.shown[s.dataset.nbSetting]);
  drawSettings(nb.shown);
});
$("nb-settings").addEventListener("change", (e) => {
  const k = e.target.dataset.nbSetting;
  $(`nb-chosen-${k}`).textContent = chosenNote(k, e.target.value, nb.shown?.[k]);
});
document.addEventListener("click", async (e) => {
  const of = (name) => e.target.closest(`[data-nb-${name}]`)?.getAttribute(`data-nb-${name}`);
  const node = nb.data?.neighbours?.find((n) => nbAt(n) === (of("key") || of("edit") || of("remove")));
  try {
    if (node && of("key")) openForm("key", node);
    else if (node && of("edit")) openForm("edit", node);
    else if (node && of("remove")) await proposeOps([{ op: "neighbour.remove", host: node.host, port: node.port }]);
    else if (of("approve")) await approveChange(of("approve"));
    else if (of("cancel") && cancelSure("cancelApproved" in e.target.closest("[data-nb-cancel]").dataset)) {
      const session = pageSession;
      const r = await postJson("/o/config/cancel", { id: of("cancel") });
      if (session !== pageSession) return;
      refreshApprovals().catch(() => {});
      nbSay(r.status === 200 ? "Cancelled." : r.body.error || `Refused (${r.status})`, r.status === 200 ? "ok" : "err");
      await nbRefresh();
    }
  } catch (x) {
    nbSay(String(x.message || x), "err");
  }
});
