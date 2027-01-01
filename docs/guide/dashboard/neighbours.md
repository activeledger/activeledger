# Nodes and settings

How owners change a node's list of nodes and a few of its settings from the dashboard, and how a person on the host then applies the change. This page is for the node's owners and its host operator.

*From 5.19.0.*

The dashboard never writes the node's config. A change goes through four steps:

1. **Propose.** An owner with the `config` role makes the change on the **Network** tab (**Nodes** up to 5.20.2).
2. **Approve.** Owners with both the `approve` and `config` roles approve that exact change with their passkeys.
3. **Apply.** Someone on the host runs one command as the node's own user. The command checks the approvals itself, shows what differs, asks for `yes`, and keeps a backup.
4. **Restart** the node.

## Set it up

You need the agent and the node on this release, `dashboard.enabled` in the node's `config.json`, and one start of the node since.

The [installer](install.md) makes the shared folder and the policy file. Three things are left to you.

### 1. Give owners the config role

*From the release after 5.25.0* the owner who claims the node has the `config` role. Up to 5.25.0 no owner has it to begin with, and an owner who claimed a node then does not get it by updating. An owner with the `owners` role adds it on the **Owners** tab, as any [role change](owners.md). An owner needs `config` **and** `approve` for their approval of a config change to count, because only `config` shows what the change holds.

An owner who joined by an invite counts as the owner who invited them until the host confirms them. Where a change needs two owners, check outside the dashboard that the second one is who you meant, then run on the host, as the agent's user:

```bash
sudo -u al-agent activeagent owner-confirm <label> --config /etc/activeledger/agent.json
```

See [Invites](signin.md#invites-more-owners).

### 2. Pin who may approve, on the host

The command counts only passkeys pinned in `/etc/activeledger/config-policy.json`. That file belongs to root, and nothing the agent writes adds to it. Until a passkey is pinned there, every change from the dashboard is refused.

*From the release after 5.20.2:* an owner with the `owners` role finds the command for each passkey on the **Owners** tab, under **Change** and then **Passkeys**, with the credential id, its `publicKeyHash`, and when it was added and last used.

Without that, the credential ids are in the copy of the passkeys the agent writes, `/var/lib/activeledger/agent-share/passkeys.json` (`updaterPasskeys` in `agent.json`). List each owner's label, key hash and credential ids:

```bash
node -e 'for (const o of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).owners) console.log(o.label, o.keyHash, ...o.credentials.map((c) => c.id))' \
  /var/lib/activeledger/agent-share/passkeys.json
```

For each owner with both roles, run the command on the host. It prints the line for their passkey:

```bash
activeagent approver-pin \
  --passkeys /var/lib/activeledger/agent-share/passkeys.json \
  --credential <credential id>
```

```json
{"label":"alice","keyHash":"<64 hex>","credentialId":"<id>","publicKeyHash":"<64 hex>"}
```

The line comes from a file the agent writes, so check it before you use it: compare `publicKeyHash` with that owner in person or by phone. For the passkey they signed up with it is the same as their key hash, which they can read in full by pointing at the short one on the **Owners** tab (with the `owners` role) or beside their own entries in the audit log. The command warns when the owner has more than one passkey, when the passkey is not the one they signed up with, and when they do not have both roles.

Then add the line to `approvals.approvers`, as root. Every approver in this file counts for a config change, whatever roles the dashboard shows, so remove an owner's line when they should no longer approve. This list is separate from the updater's in `update.json`.

### 3. Without the installer

Make the folder and the file yourself:

```bash
sudo install -d -o al-agent -g al-agent -m 0755 /var/lib/activeledger/agent-share
```

In `/etc/activeledger/agent.json`:

```json
"updaterPasskeys": "/var/lib/activeledger/agent-share/passkeys.json",
"configChanges": "/var/lib/activeledger/agent-share/changes"
```

`configChanges` must be a folder called `changes` next to `updaterPasskeys`. Leave it out to keep this feature off. The agent's unit needs the folder in `ReadWritePaths`.

`/etc/activeledger/config-policy.json`, owned by root and mode 0644:

```json
{
  "v": 1,
  "approvals": {
    "passkeys": "/var/lib/activeledger/agent-share/passkeys.json",
    "rpId": "node1.example",
    "origins": ["https://node1.example:5265"],
    "approvers": [],
    "thresholds": { "config.change": 1 },
    "cancelSeconds": 60
  }
}
```

`rpId`, `origins`, the thresholds and any `actionWindows` must say the same as in `agent.json`.

## Propose a change

The nodes, changes and settings are on the **Network** tab for owners with the `config` role who signed in with a passkey. **Nodes** lists each node with its address, the hash of its key and whether it is home, and says how many votes a transaction needs. The first look at the addresses in each session, here or in Connections on Status, is written to the audit log as `config.view`.

| Button | What it proposes |
|---|---|
| **Add a node** | A node, by IPv4 address and port, with a name if you like. Paste the entry its owner copied with **Copy our entry** to give its key as well. Without a key the node is listed but not used |
| **Add key**, **Change key** | The node's key, from its entry |
| **Edit** | Another address or name |
| **Remove** | Takes the node off this node's list |
| **Review and approve**, under **Settings** | Debug logging, starting the restore process with the node, and fetching missed transactions at the start |

The forms for a node have **Review and approve** too; **Remove** opens the approval at once.

*From the release after 5.26.0:* a setting you choose stays chosen until you propose it, also when the page reads the node again. Beside it the page says **Not proposed yet** and what the node has now. When a change under **Changes** already sets it to that value it says **Already waiting under Changes**, and it is not proposed twice: approve or cancel that change there. Leaving the dashboard or signing out drops a choice you have not proposed.

This node's own entry cannot be changed. On a network whose list is [on the ledger](../operate/nodes.md) the buttons for nodes are not there; a node is added or removed with a transaction instead.

An RSA or Ed25519 key can be given here. Another key type needs `activeledger config apply --local` on the host.

## Approve it

The dialog shows each operation with the full hash of every key. Compare the hash with that node's owner by another channel before you approve.

- **A change to the nodes** needs as many owners as your strictest action does, because the nodes decide who votes. It can be cancelled for at least 60 seconds after the last approval, even with one owner.
- **A setting** needs the number set for `config.change`.
- *From 5.20.2:* **Cancel** in the dialog takes the change back: nothing is proposed, and no other owner sees it. Until you approve it, only you can see it. A change whose page was closed instead is dropped after 10 minutes.
- *From 5.20.2:* **Leave for another owner** proposes the change without your approval. It then waits under **Changes** for 24 hours.
- An approval lives 24 hours and works once. Any owner with `config` or `approve` can cancel it until it is applied, with **Cancel change**; the page asks first when it is already approved.
- *From the release after 5.25.0* **Approvals** on the **Status** tab says what a waiting change does instead of its id.
- An owner with `approve` but not `config` sees that a change is waiting, how many operations of each kind it holds and its hash, but no address, and cannot approve it.

A change ends, and has to be proposed again, when an owner who approved it is removed or loses either role, and when the audit log's chain is found broken.

## Apply it on the host

When the change is ready the tab shows the command to copy. Run it as the node's own user:

```bash
cd /var/lib/activeledger/node && activeledger config apply cc_...
```

- The first time the command sees a change to the nodes it starts its own 60 seconds, by the host's clock, in which an owner can still cancel. Run it again after the time it names. `activeledger config pending` counts as a look.
- It refuses a change when the config is not the one the change was made for. Propose it again.
- `activeledger config show-diff cc_...` shows what differs and does not change the config. It counts as a look too.
- Read what the command shows before you type `yes`. It comes from the signed change itself, not from the page.

Then restart the node, and make the same change on **every other node** before the next change. The tab says **restart needed** until the node reports a start with the new config, then **in use**.

When the change adds a new node:

1. Apply it on every node already in the network, restarting each one.
2. Then start the new node. Its own config must list the others with their keys: see [Adding the other nodes' keys](install.md#adding-the-other-nodes-keys).

The change only makes the nodes know each other. It does not copy what the network committed before the new node joined. For that data see [Restoring a node](../operate/restore.md).

To go back, propose the reverse change or run `activeledger config rollback` on the host. All the options are in [The activeledger command](../cli/activeledger.md#apply-a-change-from-the-dashboard).

## What the change says

| Stage | Meaning |
|---|---|
| proposed | Left for another owner: nobody approved it yet. It expires after 24 hours |
| waiting for owners | It needs another owner |
| cancel window | Approved. Owners can still cancel, and the host refuses it until the time shown |
| ready to apply | Run the command on the host |
| restart needed | Applied. Restart the node |
| applied, in use | Done. After several changes, one restart takes them all into use |
| superseded | Applied, but the config was changed again on the host (or rolled back) before the node started |
| refused | The host refused it for good. The reason is shown |
| cancelled, expired | Ended. Propose it again if you still want it |

## When it does not work

| What you see | Cause and fix |
|---|---|
| No **Nodes** or **Changes** on the Network tab | You do not have the `config` role, or you signed in with a browser key instead of a passkey |
| A message in place of **Nodes**, **Changes** and **Settings** | The node's list cannot be read now, and the message says why. *From the release after 5.26.0* **Changes** is left out then; before, it said that no changes were proposed. The page tries again every 10 seconds |
| "Already waiting under Changes" | A change that is not in use yet holds the same setting. Approve, apply or cancel that one |
| "config changes are not set up on this node" | `configChanges` is not set in `agent.json` |
| "the node has not written what may be changed" | The node is on an older release, `dashboard.enabled` is off, or it has not started since |
| "needs 2 owners with the approve and config roles" | Give another owner both roles. If they were invited and already have both, confirm them on the host with [`activeagent owner-confirm`](#1-give-owners-the-config-role) |
| `no approver is pinned` on the host | [Pin who may approve](#2-pin-who-may-approve-on-the-host) |
| `... owner approvals verify here; ... are required` | An owner who approved is not pinned in the policy file |
| "Approved changes cannot be handed to the host" | The shared folder is not the agent's alone to write. The text says what is wrong |
| `an owner cancelled this approval`, or `there is no approved change ...` | The change was cancelled, or ended for one of the reasons above. Propose it again |
