# The node dashboard

A small web page for the person who owns a node. It shows whether the node is healthy, what it is doing, and what it holds, from a browser or a tablet, without a shell on the node. In the next release it also lets the owners approve an update to the node, and it is the same page.

It is for **node owners**: the people or organisations that run one node of a network, which may not be the people who run the network or write its contracts. Everything on it is read only. It changes nothing on the node.

!!! note "What is in the 5.14.0 preview, and what is not"
    The dashboard is released in two steps. This section documents both, and marks each page or part that is not in 5.14.0.

    | | In 5.14.0 (preview) | In the next release |
    |---|---|---|
    | Status, Live feed, read-only Explorer, Copy our entry | yes | yes |
    | Reached through an SSH tunnel on `localhost` | yes | yes |
    | Sign in with an owner key kept in the browser | yes | yes |
    | Audit log and its chain check | yes | yes |
    | Passkeys, sessions, invites | no | yes |
    | Approvals, two-owner thresholds, action windows, break-glass | no | yes |
    | Reverse proxy with TLS, `trustedProxies`, `allowFrom` | no | yes |
    | Updates tab and the `activeupdate` program | no | yes |

    The next release is not out yet. Do not follow the pages marked "next release" on a 5.14.0 node: the settings they describe are not read by 5.14.0.

## What it shows

| Tab | What it is for |
|---|---|
| **Status** | Up or down, version and build, role, neighbours, sync, store sizes, memory and disk, a fingerprint of the config, a summary of the log, and the audit log |
| **Live** | A feed of what the node writes as it happens, grouped by transaction |
| **Explorer** | A read-only view of the node's own databases |
| **Entry** | A copy of this node's own neighbourhood entry, for adding it to another node |
| **Updates** | The running and offered releases, and the steps of an update. Next release |

See [Using the dashboard](using.md).

## Two small programs

The dashboard is two programs. Neither is part of the node, and neither runs as root.

| Program | What it does | Runs as | Package |
|---|---|---|---|
| `activeagent` | Serves the page and reads from the node. Read only. | its own user, `al-agent` | `@activeledger/activeagent` |
| `activeupdate` | Installs a release the owners approved, and switches back if it does not come up. Next release. | the node's user | `@activeledger/activeupdate` |

Commands: [activeagent](../cli/activeagent.md) and [activeupdate](../cli/activeupdate.md).

### Why they are separate from the node

The node holds the key that makes it a member of the network. A page that anyone can open in a browser should not sit in the same process as that key. So:

- the agent is a separate program with its own user, and it cannot read the node's `.identity` or `config.json`. The node writes the few fields it needs into a reduced public file, `owner/config.public.json`;
- the updater is a separate program too, so the page never holds the right to change the node. The agent passes an approval to the updater, and the updater checks it again itself;
- if either is off, stopped or broken, the node carries on.

### Why they never run as root

Both refuse to start as root. The agent also refuses to start with any capability, or if it can write its own config, the owners file or the node's key. The updater runs as the node's own user, the owner of the install folder, so it needs no sudo and cannot reach anything the node user cannot. The reasons and the full list of start checks are in [Turn it on](enable.md#what-the-agent-checks-at-start).

## Where to go next

1. [Turn it on](enable.md): one setting on the node, the agent's user and folders, your first key.
   Next release: [Install with one command](install.md) sets up the agent and the updater from a wizard page.
2. [Using the dashboard](using.md): what each tab shows and what it leaves out.
3. [Sign-in and approvals](signin.md): owner keys, passkeys, sessions and approvals.
4. [Updates](updates.md): the signed catalog, the update steps, rollback.
5. [Reaching it from another device](remote.md): TLS reverse proxy.
6. [What it can and cannot do](security.md) and [Troubleshooting](troubleshooting.md).
