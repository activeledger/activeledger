# Sign-in and approvals

Who can open the dashboard, how they prove it, and how a change is approved. Reading and changing are separate: anyone listed as an owner can read, and only an owner with the `approve` role can approve a change. What each role allows, and the **Owners** tab, are in [Owners and permissions](owners.md).

!!! note "Mostly 5.15.0"
    Only [owner keys](#owner-keys) are in 5.14.0. Passkeys, sessions, invites, approvals, thresholds and action windows came in 5.15.0. A 5.14.0 agent ignores the settings on this page.

## Owner keys

*Since 5.14.0.* An owner key is an Ed25519 key the page makes in the browser. It cannot be copied out of it. You pin its public half at the node with `activeagent owner-add` (see [Turn it on](enable.md#6-pin-your-first-owner-key)), and from then on the page signs each request with it.

What a signature covers: the key, the time, the method, the `Host`, the path and query, a hash of the body, and the agent's id. So:

- a request signed for one node is refused by another, because each agent has its own id;
- a signature is valid for 60 seconds (`windowSeconds`) and accepted once;
- a request not signed by a pinned key gets `401 {"error":"unauthorised"}`;
- a browser page from any other origin is refused (403).

A browser key is per browser and per origin. A phone and a laptop are two keys, pinned with two `owner-add` runs and two labels. There is no shared login.

Keys that are lost or exposed: remove the entry from `owner/owners.json`. The agent writes `owner.remove` in its audit log when it next reads the file.

## Passkeys

*5.15.0.* A passkey is the sign-in your phone, tablet or laptop already offers: a fingerprint, a face, a PIN, or a security key. It is the way to sign in from a device where you cannot run `ssh`. Passkeys need HTTPS, or `localhost`.

Turn them on in the agent's config:

| Key | Default | What it does |
|---|---|---|
| `rpId` | `""` | The host name the page is reached on, such as `node.example`. Empty turns passkey sign-in off |
| `origins` | `[]` | The page's origins, such as `["https://node.example"]`. Each is `https` (`http` only on `localhost`), on the `rpId` or under it |
| `passkeys` | `agent/passkeys.json` | Where the agent keeps passkey owners. Written by the agent alone |

Over an SSH tunnel you can use `"rpId": "localhost"` with `"origins": ["http://localhost:5265"]`, with no certificate, because browsers treat `localhost` as secure. For a real host name see [Reaching it from another device](remote.md).

When passkeys are off, the `/o/auth/*` routes answer 404 and the page offers the browser key only.

**Synced passkeys are accepted.** Most phones and laptops keep passkeys in a platform account (iCloud Keychain, Google Password Manager, a password manager) and copy them to every device signed in to it. The agent accepts these, and records whether a passkey is backed up, but does not refuse either kind. What it means for you: anyone who can sign in to that account on a new device gets the passkey too, so the account's own password, second factor and recovery settings protect your node as well. An owner who wants a passkey bound to one device can use a security key or a device-bound passkey instead.

### Claim the node: the first owner

The first passkey owner claims the node with a one-time secret that you, the host operator, make:

```bash
SECRET=$(openssl rand -hex 16)
echo "Give this to the owner: $SECRET"
printf %s "$SECRET" | sha256sum
```

Put the 64 hex characters (without the trailing ` -`) in the agent's config as `"claimHash"` and restart it. The page then offers to claim the node. The owner enters the secret in **Claim code** and a device name, and presses **Create passkey and claim this node**. That passkey is the first owner, with every role (`read`, `entry`, `update`, `config`, `approve` and `owners`; up to 5.25.0 without `config`; in 5.15.0, `read` and `approve`).

*From the release after 5.25.0* the claim code the [install wizard](install.md#the-claim-code) makes can be typed in lower case and without its dashes. A secret made as above is entered exactly as it is.

The claim is open only while `claimHash` is set, no passkey owner exists, and the secret has not been used. Once used, the agent records it in `agent/claim.used` (kept apart from `passkeys.json`, so losing that file does not open the claim again) and the secret never works again. Remove `claimHash` from the config at the next edit.

### Invites: more owners

An owner with the `owners` role makes an invite on the **Owners** tab: a name, the roles (view only unless more are ticked), and how long it is valid: 8 hours unless another time is chosen, up to 24. It needs an `owner.invite` approval by owners with `approve`. The code is shown once, as a link and as text; the agent keeps only its hash, in memory. The new owner opens the link, or chooses **I have an invite code** and enters it, and creates a passkey. Open invites are listed in the card and can be revoked; one is also revoked when an owner who made it is removed or loses the `owners` role. See [Owners and permissions](owners.md#inviting-an-owner).

An invite that gives `approve` needs more care, because one owner could otherwise invite a second passkey for themselves and then act as two people:

- **The invite needs as many owners as your strictest action.** It needs the highest threshold set in `approvalThresholds`, or 2 when `actionWindows` is set (break-glass needs two people), but never more than the number of different people with `approve` the node has. A node with one owner can still invite a second approver.
- **An invited owner counts as the owner who invited them until you confirm them on the host.** Until then they can sign in, read and sign approvals, but they do not count as a separate person for a threshold or for break-glass.
- **You confirm them on the host**, after checking outside the dashboard (in person, by phone) that the new owner is the person you meant:

    ```bash
    sudo -u al-agent activeagent owner-confirm phone --config /path/to/agent.json
    ```

    It runs as the agent's user, never as root. Add `--key-hash <hash>` when two owners share a label. The agent writes `owner.confirm` to its audit log within 2 seconds.

The updater makes its own count for `update` and `rollback`: only passkeys pinned in its root-owned config count, which is already a step on the host.

### Removing a passkey owner

From the dashboard: **Change** on the owner on the **Owners** tab, then **Remove owner**, approved like any change (see [Owners and permissions](owners.md#changing-roles-and-removing-an-owner)). From the host, when no owner can: stop the agent, take the owner out of `agent/passkeys.json`, and start the agent again. The `agent/` folder is `0700` and belongs to `al-agent`, so make the edit as that user (`sudo -u al-agent`). If the updater is in use, also remove the owner's line from `approvals.approvers` in the updater's config, and restart the updater: a passkey stays pinned there until you do. Sessions of an owner removed from the file end at once, and `owner.remove` is logged.

## Sessions

*5.15.0.* A passkey sign-in sets one cookie, `__Host-al-session`: `HttpOnly`, `Secure`, `SameSite=Strict`. Its value is random, and the agent keeps only a hash of it, in memory. So:

| | |
|---|---|
| Ends after idle | 15 minutes without your own use of the page: a click, key or touch, or an approval |
| Ends after sign-in | 8 hours, however active |
| Ends at once | when its owner or passkey is removed, or on **Sign out** |
| Agent restarts | everyone is signed out |

**Sign out** is in the **⋮** menu, and on a phone under **Menu** from the release after 5.27.0. *From the release after 5.25.0* it clears the page first. When the agent does not confirm that the session is ended, the page says so: press **Refresh** to ask again.

Each end is written to the audit log as `session.end` with the reason. These times are fixed in 5.x; they are not settings.

What counts as use: the page refreshes itself every 30 seconds while it is open, and those refreshes keep the numbers current but do **not** keep the session open. Only a request the page sends after a click, key press or touch (it marks one with the header `x-owner-activity: 1`, at most every 30 seconds), or any `POST` such as an approval, starts the 15 minutes again. A tablet left open on a stand is signed out 15 minutes after it was last touched, even though it kept refreshing. A Live feed does not count as use either.

Roles: a passkey owner made by the claim gets every role. An invited owner gets `read`, and the other roles the invite named. See [Owners and permissions](owners.md).

## Approvals

*5.15.0.* Every action that changes something needs an approval: a **fresh passkey check, with fingerprint, face or PIN, for that one action**. Being signed in is not enough, and an approval for one action cannot be used for another.

An approval:

- is made for one action on one node, with its exact target, version and hash. Different details, a different approval;
- must be applied within **5 minutes** of the first grant (24 hours for a [config change](neighbours.md), which is applied on the host), and works **once**;
- is written to the audit log with the passkey assertion that granted it, so it can be checked again later;
- is refused outright while the audit log's chain is broken (HTTP 423).

**Approvals** on the **Status** tab shows the open approvals to every owner. `GET /o/approve/pending` also gives those that ended in the last 10 minutes.

### Two owners

`approvalThresholds` in the agent's config sets how many different people an action needs; an invited owner not yet confirmed on the host counts as the owner who invited them (see [Invites](#invites-more-owners)). A name not listed needs 1. The updater has its own thresholds for `update` and `rollback`; see [Updates](updates.md).

```json
"approvalThresholds": { "owner.invite": 2 }
```

- A threshold is a whole number from 1 to 5. An action that needs more people with `approve` than the node has is refused at the start.
- Only owners with `approve` count. An owner whose role lets them begin an action but who lacks `approve` (an `update` or `owners` owner) signs it, but adds no one.
- After the last owner approves, `approvalCancelSeconds` (default 60, 0 to 3600) must pass before the action can run, and **any owner with `approve`, or with the role the action needs, can cancel** during it (a view-only owner cannot). A change from two people is therefore never instant.

### Action windows

*5.15.0.* The host can limit **when** changes may be approved or run. Reading is never limited. The windows are set only in the agent's config on the host, which the agent cannot write; no page or route changes them.

```json
"actionWindows": {
  "timezone": "Europe/London",
  "windows": [{ "days": ["Tue", "Wed", "Thu"], "hours": "09:00-16:00" }],
  "actions": ["update", "rollback", "pause", "restart", "config.change", "build.raise", "owner.invite", "owner.remove", "owner.roles", "test-noop"]
}
```

- `days` are three-letter English day names. `hours` is `HH:MM-HH:MM` in `timezone` (an IANA name), end not included. An end before the start runs past midnight.
- `actions` is the list the windows apply to. The default is the list shown. No `actionWindows` at all means no restriction.
- An action is checked when its approval begins and again when it is applied. Outside every window it is refused with HTTP 409 and the time the next window opens, and the refusal is logged as `approval.refused`.

The approval dialog gives the next opening when it is refused. `GET /o/windows` gives the windows too; the page does not list them.

### Break-glass

An action outside its window is allowed only in one of two ways:

- **From the host.** A file next to the agent's config, `break-glass.json` by default (`actionWindowsBreakGlass`), holding `{"until": "2026-12-22T18:00:00Z", "reason": "urgent fix"}`. It opens the windows until `until`, which can be at most 24 hours ahead. The agent's user must not be able to write the file.
- **With two owners.** An approval begun with break-glass outside a window needs two different people, whatever the action's own threshold.

Each use is written to the audit log as `window.break-glass`, with the reason.

## Rate limits

*5.15.0.* Sign-in, claim and invite requests are limited for each client address:

- 10 starts (begin) and 10 completions (finish) a minute for one address. Only completions count towards a budget of 120 a minute from all addresses together, and only those within each address's own 10, so starting sign-ins cannot use it up. Starts from all other addresses together are capped at 240 a minute, and they may hold at most half the 1024 sign-ins in progress, so a flood of starts cannot use up the rest. Loopback, trusted proxies and an exact address with a live passkey session have budgets of their own (120 completions a minute, and the other half of the sign-ins in progress), so other addresses cannot lock a known owner out. Under a flood, a new address may have to wait for the next minute;
- failures are tracked for up to 4096 addresses an hour (how fast new ones arrive is bounded by the shared budgets above), and when the table is full a new address takes the place of the entry with the fewest failures (the oldest of those). An address at its failure limit is never dropped, so a flood cannot lift a lockout; a table full of locked-out addresses takes no new one, and new addresses are still not refused for it; the count dropped is in the minute's `refused.summary` as `failuresEvicted`;
- an address with 20 failures in an hour is refused for the rest of that hour. On a shared address (a NAT, an office) that locks out everyone behind it; restarting the agent clears the counts, and there is no other command for it.

Failures are written as `login.failed`, `claim.failed` or `invite.failed`, with the address and whether any owner has signed in from it in the last 90 days (`newAddress`; for reading the log only, it gives the address no extra allowance). Behind a proxy, set `trustedProxies` so the agent sees the client's address and not the proxy's: see [Reaching it from another device](remote.md#trusted-proxies).

Other limits: a `POST` body is at most 64 KiB; headers must arrive within 5 seconds and the whole request within 10; a copy of the node's entry is limited to 10 a minute for each owner.

## Lost owners and claim-reset

The claim leaves `agent/claim.used` (the claim hash and time), written before the first owner is stored. While it is there the claim stays closed, even if `passkeys.json` is deleted: a node with the marker and no passkey owner shows `ownersLost` and cannot be claimed with the old secret. To recover, put the sha256 of a NEW claim code in `claimHash` and run `sudo -u al-agent activeagent claim-reset --config <agent config>` as the agent's user (never as root). It refuses while any owner is stored and refuses the old hash; it removes the marker and leaves `agent/claim.reset`, which the agent enters in its audit log as `claim.reset` at its next start.

## Known limits

- **Whoever can write as the agent's user can make an owner.** `agent/passkeys.json`, the audit log and its checkpoint are all writable by the agent's user. Someone with that access, or code running inside the agent, can add a passkey owner with `approve`, set its `confirmedAt`, and rewrite the whole audit log so its hash chain still checks (the chain has no key; the only copy off the host is the audit head a signed-in page keeps). An owner the agent enrolled has an `owner.add` entry that says `enrolled (claim)` or `enrolled (invite <id>)`; one put into the file any other way says `found in file, no enrolment`. Compare before you pin a passkey in the updater: see [Pin who may approve](updates.md#pin-who-may-approve).
- **The updater counts pinned approvers, not people.** Do not pin an invited owner the host has not confirmed with `activeagent owner-confirm`.
- See also [What it can and cannot do](security.md#known-limits).
