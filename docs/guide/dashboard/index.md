# The node dashboard

A small web page for the person who owns a node. It shows whether the node is healthy, what it is doing, and what it holds, from a browser or a tablet, without a shell on the node. From 5.15.0 it also lets the owners approve an update to the node, from the same page.

It is for **node owners**: the people or organisations that run one node of a network, which may not be the people who run the network or write its contracts. The agent that serves it is read only: it changes nothing on the node. Updates the owners approve there are carried out by a separate program, the updater, which checks each approval itself.

![The Status page on a desktop, dark theme, with test data](../assets/dashboard/status-desktop-dark.png)

*The Status page, signed in with a passkey: the Activeledger mark, the node's state and the views share one header row. The node, neighbours and numbers are test data.*

!!! note "5.14.0 and 5.15.0"
    The dashboard came in two steps. 5.14.0 was a read-only preview reached through an SSH tunnel. 5.15.0 adds the rest:

    | | 5.14.0 (preview) | 5.15.0 |
    |---|---|---|
    | Status, Live feed, read-only Explorer, Copy our entry | yes | yes |
    | Reached through an SSH tunnel on `localhost` | yes | yes |
    | Sign in with an owner key kept in the browser | yes | yes |
    | Audit log and its chain check | yes | yes |
    | Passkeys, sessions, invites | no | yes |
    | Approvals, two-owner thresholds, action windows, break-glass | no | yes |
    | HTTPS from the agent (local CA), reverse proxy, `trustedProxies`, `allowFrom` | no | yes |
    | Updates tab and the `activeupdate` program | no | yes |
    | Install wizard and one-command installer | no | yes |

    Pages or parts marked *5.15.0* need that release: a 5.14.0 agent does not read the settings they describe.

## What it shows

| Tab | What it is for |
|---|---|
| **Status** | Up or down, version and build, role, neighbours, sync, store sizes, memory and disk, a fingerprint of the config, a summary of the log, and the audit log |
| **Live** | A feed of what the node writes as it happens, grouped by transaction |
| **Explorer** | A read-only view of the node's own databases |
| **Entry** | A copy of this node's own neighbourhood entry, for adding it to another node |
| **Updates** | The running and offered releases, and the steps of an update. 5.15.0 |
| **Nodes** | The neighbours with their addresses, a few settings, and the changes proposed to them. For owners with the `config` role. After 5.18.0 |

See [Using the dashboard](using.md).

## Changing the node's config

Owners can propose a change to the node's neighbours and a few settings on the **Nodes** tab, and approve it with their passkeys (from the release after 5.18.0). Approving writes nothing: someone on the host then applies the change with `activeledger config apply`, which checks the approvals itself. See [Neighbours and settings](neighbours.md).

Everything else in the config is changed on the host, by hand or with [`activeledger config apply`](../cli/activeledger.md#change-the-config-from-a-file) and a file.

## Two small programs

The dashboard is two programs. Neither is part of the node, and neither runs as root.

| Program | What it does | Runs as | Package |
|---|---|---|---|
| `activeagent` | Serves the page and reads from the node. Read only. | its own user, `al-agent` | `@activeledger/activeagent` |
| `activeupdate` | Installs a release the owners approved, and switches back if it does not come up. 5.15.0. | the node's user | `@activeledger/activeupdate` |

Commands: [activeagent](../cli/activeagent.md) and [activeupdate](../cli/activeupdate.md).

### Why they are separate from the node

The node holds the key that makes it a member of the network. A page that anyone can open in a browser should not sit in the same process as that key. So:

- the agent is a separate program with its own user, and it cannot read the node's `.identity` or `config.json`. The node writes the few fields it needs into a reduced public file, `owner/config.public.json`;
- the updater is a separate program too, so the page never holds the right to change the node. The agent passes an approval to the updater, and the updater checks it again itself;
- if either is off, stopped or broken, the node carries on.

### Why they never run as root

Both refuse to start as root. The agent also refuses to start with any capability, or if it can write its own config, the owners file or the node's key. The updater runs as the node's own user, the owner of the install folder, so it needs no sudo and cannot reach anything the node user cannot. The reasons and the full list of start checks are in [Turn it on](enable.md#what-the-agent-checks-at-start).

## On a tablet, and approving an update

![Approving an engine update on an iPad, dark theme, with test data](../assets/dashboard/approve-update-ipad-dark.png)

*Approving an update on an iPad. The dialog names the component, version, target and hash; the passkey confirms that one action. Test data.*

## The install wizard

![The install wizard, dark theme](../assets/dashboard/install-wizard-dark.png)

*The [install wizard](install.md) runs only in the browser. This copy is stamped for installer release 5.17.0. The claim code shown is a throwaway example.*

## Where to go next

1. [Turn it on](enable.md): one setting on the node, the agent's user and folders, your first key.
   Or [Install with one command](install.md) (5.15.0): a wizard page makes one command that sets up the agent and the updater.
2. [Using the dashboard](using.md): what each tab shows and what it leaves out.
3. [Sign-in and approvals](signin.md): owner keys, passkeys, sessions and approvals.
4. [Updates](updates.md): the signed catalog, the update steps, rollback.
5. [Reaching it from another device](remote.md): HTTPS from the agent with a local CA, or a TLS reverse proxy.
6. [What it can and cannot do](security.md) and [Troubleshooting](troubleshooting.md).
