# Owners and permissions

Who can open a node's dashboard, what each owner may do, and how owners are invited, changed and removed. This page is for the node's owners and its host operator.

!!! note "From 5.16.0"
    Roles beyond `read` and `approve`, the Owners card, invite links, revoking invites, and `owner.remove` and `owner.roles` from the dashboard came in 5.16.0. In 5.15.0 an owner has `read`, or `read` and `approve`.

The owners are on the **Owners** tab from the release after 5.20.2, and in a card on **Status** before.

## Roles

Each owner has one or more roles. The agent checks them on every request, whatever the page shows: a request the owner's roles do not allow is answered `403` with the reason, such as `{"error": "this owner does not have the entry role", "permission": ["entry"]}`, and written to the audit log as `permission.denied`.

| Role | Shown as | What it allows |
|---|---|---|
| `read` | View | Every read: Status, Graphs, Live, Explorer, the logs summary, the audit log, the approvals list, the Updates tab's state and log, the action windows. Every owner has it |
| `entry` | Entry | **Copy our entry**: this node's neighbourhood entry (`GET /o/entry`). A convenience, not a secret: see below |
| `update` | Update | Propose, start and cancel updates and rollbacks (`/o/updates/*`), begin and run `update` and `rollback` approvals, and cancel them |
| `config` | Config | See the other nodes' addresses (`GET /o/neighbours`, and in `GET /o/connections` and `GET /o/config`), propose and cancel config changes, and begin their approval. From 5.19.0 |
| `approve` | Approve | Grant approvals. **Only owners with `approve` count towards a threshold**, and for a config change only those who have `config` as well. Also begins and runs the test approval |
| `owners` | Owners | See the owners and invites on the **Owners** tab (`GET /o/owners`), revoke invites, and begin and run `owner.invite`, `owner.remove` and `owner.roles` approvals |

Roles are separate: an owner may have `update` without `approve`, for example. Beginning an action is not approving it. When an owner without `approve` begins an action (an invite, an update), their passkey still signs it and the grant is kept in the record and the audit log, but it counts for no one: an owner with `approve` must grant it before it can run. So `update` and `owners` let someone start changes, and `approve` is what lets them happen.

| Route | Needs |
|---|---|
| every `GET /o/*` read | `read` |
| `GET /o/entry` | `entry` |
| `GET /o/neighbours`, `POST /o/config/propose`, `cancel` | `config` |
| `GET /o/owners` | `owners` |
| `POST /o/approve/begin` with a new action | the action's role: `owners` for `owner.*`, `update` for `update` and `rollback`, `config` for `config.change`, `approve` for `test-noop` |
| `POST /o/approve/begin` with `{id}` (joining) | `approve`; for `config.change`, `approve` and `config` |
| `POST /o/approve/finish` | as its begin |
| `POST /o/approve/cancel` | `approve`, or the action's role |
| `POST /o/approve/apply` | the action's role |
| `POST /o/updates/propose`, `link`, `start`, `cancel` | `update` |
| `POST /o/owners/invite/revoke` | `owners` |
| `POST /o/auth/logout` | none |

The page hides what an owner cannot use: **Copy our entry** without `entry`, the nodes, changes and settings without `config`, the owners and invites without `owners`, the Updates buttons without `update`, and in Approvals the buttons the owner's roles do not allow. Hiding is for clarity only; the agent's check is what counts.

The `config` role is for [changing nodes and settings](neighbours.md). *From the release after 5.25.0* the owner who claims the node has it. Up to 5.25.0 no owner has it until an approved `owner.roles` gives it to them, and updating does not change the roles of owners there already. It is the only role that shows the other nodes' addresses. It does not by itself let a change be applied: that needs the owner's passkey [pinned on the host](neighbours.md#2-pin-who-may-approve-on-the-host).

### What a view-only owner sees

An owner with `read` only cannot change anything, but sees a lot. Give `read` to people you would show the node's state to:

- the node's status: up or down, version, build, chain id, role, quorum, the other nodes (their references, state, versions, and names when they have one, but not a name that holds an address), lock and queue counts, transaction counters, disk, memory, load, restarts, and the graphs of them;
- the public config fields the node writes for the dashboard, and its databases' names, document counts and sizes;
- the logs **summary**: counts by level and by error code, counts of watched messages, and the times of the last warning and error. No log line is shown;
- the Explorer's documents in the node's own databases (ledger, events, errors), with the fields the agent always redacts taken out; volatile data only when the node shows it to every owner;
- the Live tab's transactions as they happen, with the same volatile rule;
- the whole audit log: every owner's label and key hash, each action and its result, and the client addresses of sign-ins and failed sign-ins with their end hidden (`203.0.x.x`, as on the Owners tab; only owners with `owners` see them in full). Their page gets no entry hashes, no `prev` and no chain head, since each hash covers the full address and would let the hidden part be found by trying each value. It shows the agent's own chain check instead ("verified by the agent"), so an owner without `owners` cannot check the chain themselves, and their browser keeps no audit head. *From the release after 5.26.0* each such entry says whether it is the same in full, the hidden end included, as the one before it that is not a read (`repeat`), so the page counts those as one row and keeps the others apart. It says nothing about entries further apart;
- the approvals list: every open approval's action, target, version, hash and the labels of the owners who granted it;
- the Updates tab: installed and offered releases and the updater's log.

They do not see the list of owners, invite codes, or the entry; they cannot begin, grant, cancel or run anything.

`entry` is a convenience role, not a confidentiality boundary. What `GET /o/entry` adds to what a view-only owner sees is the node's host address as the other nodes know it and the full public keys (identity and attest). The node's port, build and role are in `GET /o/config`, and the hash of its identity key is in every approval record. Public keys are public by design, and the address is the one the other nodes already use; `entry` keeps the **Copy our entry** button for those who hand the entry on.

### Existing owners keep what they had

The roles were `read` and `approve` before. `agent/passkeys.json` and `owner/owners.json` now carry `"rolesVersion": 2`. A file without it is read as it was meant:

| Before | Read as |
|---|---|
| `read` | `read`, `entry` |
| `read`, `approve` | `read`, `entry`, `update`, `approve`, `owners` |

Nothing changes for an owner until someone changes their roles. The agent writes `rolesVersion` and the full roles the next time it writes `passkeys.json` (at the next sign-in, say); `activeagent owner-add` does the same for `owners.json`. An older agent reading the new file keeps only `read` and `approve` and ignores the rest.

**Going back to an older agent and forward again does not keep the roles.** An older agent rewrites `passkeys.json` without `rolesVersion` and without the new roles; when this agent reads it again it maps the roles as it does for any older file (the table above). An owner with `read` and `update` comes back with `read` and `entry`, one with `read` and `owners` with `read` and `entry`, and one with `approve` but not `owners` comes back with every role. Before going back, copy `agent/passkeys.json`; after coming forward again, if no owner was added, removed or changed in between, stop the agent, put the copy back and start it. Otherwise check every owner's roles on the Owners tab and change them by approval.

A browser key pinned with `owner-add` gets `read` and `entry`, as before. It can only read: approvals need a passkey.

## Inviting an owner

1. On the **Owners** tab, choose **Invite an owner**. It is there for owners with the `owners` role.
2. Give the new owner's device a name, tick the roles (View is always given; nothing else is ticked to start with), and choose how long the invite is valid: 1, 4, 8 or 24 hours (8 unless another is chosen).
3. Press **Review and approve** and approve with your passkey. If the invite needs more owners (see [Thresholds](#thresholds)), it waits in **Approvals** on the **Status** tab; whoever presses **Run now** there gets the code.
4. The code is shown **once**, as a link and as text, with **Copy link** and **Copy code**. Send it by a channel you trust. **Done** clears it from the page; the agent keeps only its sha256, in memory, and no audit entry holds it.
5. The new owner opens the link (or types the code under **I have an invite code**) and creates a passkey. The code is in the link's fragment (`#invite=...`), which the browser does not send to the agent; the page takes it out of the address bar at once.

An invite works once, until it expires. Invites not yet used are listed on the tab with their roles, who made them and when they expire; **Revoke** ends one at once (`invite.revoke` in the audit log). Restarting the agent ends every open invite.

*From 5.19.0:* an open invite works only while the owner who began its approval and the owner who ran it (and was shown the code) are both owners with the `owners` role. When either is removed or loses that role, in the dashboard or on the host, the invite is revoked, and the audit log has an `invite.revoke` entry from the agent. An approved invite that has not run yet is refused (409) when the owner who began it no longer has the role. Invites made by other owners stay open.

An invited owner counts as the owner who began the invite until the host runs `activeagent owner-confirm` (see [Sign-in and approvals](signin.md#invites-more-owners)). The tab shows this as "Not yet: counts as ...".

Over the API, `owner.invite` takes `params.roles` (any of the roles above; `read` is always added; `["read"]` when not given) and `params.hours` (1 to 24, 8 when not given).

## Changing roles and removing an owner

On the **Owners** tab, **Change** on an owner opens its roles and its passkeys. **Review and approve** begins an `owner.roles` approval; **Remove owner** an `owner.remove`. Both name the owner by key hash, and both need the `owners` role to begin and run, and the threshold of owners with `approve`.

- *From the release after 5.26.0:* **Cancel** in the approval goes back to the owner with the roles you ticked. When that owner's roles changed since you opened it, or the owner is gone, a line there says so: close it and choose **Change** again.
- New roles apply from the owner's next request; their sessions stay open. Taking `owners` away also revokes the open invites they began or ran.
- A removed owner's passkey stops working, their sessions and Live views end at once, and the open invites they began or ran are revoked. If the updater pins that passkey (`approvals.approvers`), remove it there on the host as well.
- A change that would leave no owner with `approve`, or none with `owners`, is refused (409), at begin and again when it runs. So is one that would leave fewer different people with `approve` than the highest threshold set for `owner.invite`, `owner.remove` or `owner.roles` (unless there were fewer already), so the dashboard can still invite and change owners afterwards. To take out an approver in that case, add another first, or remove them on the host. Recover from the host if every such owner is lost: see [Lost owners](signin.md#lost-owners-and-claim-reset).
- The owner a removal or role change is about cannot cancel it with that standing alone: the cancel window is for the other owners (those with `approve` or `owners`). Otherwise an owner could veto their own removal.
- Browser keys in `owner/owners.json` are listed but changed on the host only.

## Thresholds

The rules for how many owners an action needs are those of [Two owners](signin.md#two-owners), counted over owners with `approve` only:

- An `owner.invite` or `owner.roles` that **gives** `approve` needs the highest threshold configured for any action (2 when `actionWindows` is set), but never more than the number of different people with `approve`.
- An `owner.remove`, or an `owner.roles` that **takes** `approve` away, needs the same. The owner it is about counts among the people, and their own grant counts too, so they can consent to it. No fewer approvals than configured can take an approver out. If that number cannot be reached because an approver's device is lost, remove them on the host (see [Removing a passkey owner](signin.md#removing-a-passkey-owner)).
- `owner.remove` and `owner.roles` always have the cancel window (`approvalCancelSeconds`), even when one approval is enough, and never less than 10 seconds even when `approvalCancelSeconds` is lower, so the other owners who may cancel (with `approve` or `owners`) can see the change and cancel it.
- An approved owner change is checked again when it runs. If the owner's roles are no longer those the approval showed, the owner is gone, or the change would now need more approvals (an approver was added, say), it is refused (409) and needs a new approval.
- Other changes to roles, and invites without `approve`, need their own threshold (`approvalThresholds["owner.roles"]`, `["owner.invite"]`, 1 when not set).
- If an approver loses `approve` (or is removed) after granting, while an approval waits in its cancel window, their grant no longer counts and the approval waits for another.
- An invited owner the host has not confirmed counts as the person who invited them. An invite records that person (not an unconfirmed owner who began it), and removing an owner points the unconfirmed owners and open invites they made at the person they counted as, so removing someone in the middle never turns one approver into two.
- An update or rollback is passed to the updater with only the grants of owners who hold `approve` when it starts. A grant by an owner who began it with `update` alone stays in the agent's record but is not passed on.

`owner.invite`, `owner.remove` and `owner.roles` keep to the [action windows](signin.md#action-windows) by default.

## The list of owners

For owners with `owners`: each passkey owner's label, key hash (shortened), roles, last sign-in, and whether the host has confirmed them. The last sign-in shows the time and the client address with its end hidden (`203.0.113.9` is shown as `203.0.x.x`; an IPv6 address by its first 32 bits). The address is held in memory only, since the agent's last start; before that only the passkey's last use is known, and no address is kept on disk.

*From the release after 5.20.2:* **Change** also shows each of the owner's passkeys: its credential id, its `publicKeyHash`, when it was added and last used, and the command that prints its line for [the policy file](neighbours.md#2-pin-who-may-approve-on-the-host).
