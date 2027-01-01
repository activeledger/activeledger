# Turn it on

How to enable the dashboard on a node, start the agent, and sign in for the first time. You need shell access to the node's host, and `sudo`.

*5.15.0.* The [install wizard](install.md) makes one command that does steps 1, 3 and 4 for you. For a new node (from 5.19.0) it does step 2 as well, by running the node's own `config apply` command as the node's user; for a node that is already set up it prints step 2 for you to do.

!!! note "5.14.0 and 5.15.0"
    This page covers the agent, owner keys and the SSH tunnel, which 5.14.0 has. Passkeys, HTTPS, the reverse proxy, action windows and the updater came in 5.15.0 and have their own pages, linked below. A 5.14.0 agent ignores the `agent.json` keys for them.

The agent needs Node.js 24 or later. Folder names below assume a node in `/var/lib/activeledger/node`, run by a user called `activeledger`. Change them to yours.

## 1. Give the agent its own user and folders

Do this first, before you turn the dashboard on in the node. The agent runs as `al-agent`, not as the node's user and not as root. It must be able to read the owner folder and write only its own.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin al-agent
cd /var/lib/activeledger/node

# The owner folder: written by the node, read by the agent (setgid keeps the group)
sudo install -d -o activeledger -g al-agent -m 2750 owner

# The agent's own folder: audit log (and, from 5.15.0, passkeys)
sudo install -d -o al-agent -g al-agent -m 0700 agent

# With the updater: the folder the agent writes the passkey copy in. Made as root and
# owned by the agent, outside the node's folder (which the node's user owns), so the
# node's user (and the updater) can read it but cannot write or replace it.
# /var/lib/activeledger must be owned by root and not writable by group or others.
sudo install -d -o al-agent -g al-agent -m 0755 /var/lib/activeledger/agent-share


# The agent must be able to pass through the node's folder to its files (search only)
sudo chmod o+x /var/lib/activeledger/node
```

The folders above the node's folder must also allow search. `al-agent` reads `.PID` and `.STATS` in the node's folder (small files the node writes), so check that their mode lets it. If you set the `log` path, it must read the log file too.

Make the node's public config and owners file readable by the group, and keep the node's key and config out of the agent's reach:

| Path | Owner | Group | Mode | The agent |
|---|---|---|---|---|
| `owner/` | node user | `al-agent` | 2750 (setgid) | reads |
| `owner/config.public.json` | node user | `al-agent` | 0640 | reads |
| `owner/config.addresses.json` | node user | `al-agent` | 0640 | reads |
| `owner/owners.json` | node user | `al-agent` | 0640 | reads |
| `owner/neighbours.json` | node user | `al-agent` | 0600 | cannot read it, and does not use it |
| `agent/` | `al-agent` | `al-agent` | 0700 | writes the audit log, and the readings for the graphs |
| `.identity`, `config.json` | node user | node group | 0600 / 0640 | cannot read |

`al-agent` must not be in the node user's group. If the agent's log summary should work, the node's log file must be readable by `al-agent`, and `log` in `agent.json` must name it.

## 2. Switch it on in the node

In the node's `config.json`:

```json
"dashboard": { "enabled": true }
```

Do this after step 1, so the folder and its group are already in place. Then restart the node, or run `activeledger reload` if the node has `"remote": true`. The node checks the folder from step 1, named by `dashboard.agentShare` (set it to `/var/lib/activeledger/agent-share`), without changing it, and logs a warning when it is missing, owned by the node's user, or writable by group or others; the agent then writes no passkey copy and its audit log says why. The node writes `owner/config.public.json`: a reduced copy of its config that holds no private key, token, password or address list. From the release after 5.20.2 it also writes `owner/config.addresses.json`, with the nodes' addresses and the `allowHttp` lists, which the agent gives only to owners with the `config` role. A node of 5.20.2 or earlier does not know this second file: after going back to one, remove it by hand. The node writes it at start, after each reload, and when settings kept on the ledger change, so a change to the neighbourhood shows there after the next one of those.

| Key | Default | What it does |
|---|---|---|
| `dashboard.enabled` | `false` | Writes the public config. With it off the node removes the file and does not load the dashboard code at all. |
| `dashboard.exposeVolatile` | `false` | Lets the dashboard show volatile data. Off, volatile data is blocked from every dashboard path; in node mode the node itself keeps it back. Only the node's config counts: the agent has no setting for it. See [Keeping volatile data off the dashboard](security.md#keeping-volatile-data-off-the-dashboard). |
| `dashboard.publicConfig` | `owner/config.public.json` | Where the file is written, relative to the node's folder. |
| `dashboard.storeView` | `false` | Serves the agent a read-only, signed view of the node's three databases on the node's API, from loopback only, for an agent that cannot reach the store's port. The node then writes `owner/storeview.key` (mode 0640) for the agent to sign with, and removes it when this is off. See [Reading the store through the node](#reading-the-store-through-the-node). |
| `dashboard.storeViewKey` | `owner/storeview.key` | Where that key is written, relative to the node's folder. |
| `dashboard.storeViewGroup` | none | A group (name or number) the node gives the key file. Unset, the file keeps the group of its folder (`al-agent`, by the setgid folder from step 1). |

## 3. Write the agent's config

The agent's config is owned by root, with group `al-agent`, so the agent can read it and cannot change it:

```bash
sudo install -d -o root -g root -m 0755 /etc/activeledger
sudo tee /etc/activeledger/agent.json >/dev/null <<'EOF'
{
  "enabled": true,
  "nodeDir": "/var/lib/activeledger/node"
}
EOF
sudo chown root:al-agent /etc/activeledger/agent.json
sudo chmod 0640 /etc/activeledger/agent.json
```

Every other key has a default. The ones you might change:

| Key | Default | What it does |
|---|---|---|
| `enabled` | `false` | The agent does not start unless this is `true` |
| `name` | the host's name | From the release after 5.20.2: what the dashboard calls this node. See [The node's name](#the-nodes-name) |
| `host`, `port` | `127.0.0.1`, `5265` | Where it listens. Loopback only; a private address needs `allowPrivateBind: true` and `tls` on (5.15.0). It never listens on every interface |
| `tls` | off | 5.15.0: HTTPS served by the agent, with a certificate signed by a local CA it makes (trusted once on each device), a self-signed one, or one you supply. See [HTTPS from the agent](remote.md#https-from-the-agent) |
| `allowHosts` | `[]` | Extra `Host` names it answers, such as a tunnel's name (see [the tunnel](#5-reach-the-page-with-an-ssh-tunnel)) |
| `nodeDir` | `.` | The node's folder. Every other relative path is read from here |
| `node` | `http://127.0.0.1:5260` | The node's API. Must be on loopback |
| `storage` | `{ "mode": "direct" }` | How the Store panel, Explorer and Live read the node's data. `"direct"` reads the store's own port on this machine (`db.selfhost.port` from the public config, on 127.0.0.1, or on `db.selfhost.host` when the store listens on one other address); `storage.host` and `storage.port` override that address. `"node"` reads through the node's store view instead (below) |
| `owners` | `owner/owners.json` | The pinned owner keys |
| `audit` | `agent/audit.jsonl` | The audit log |
| `log` | none | The node's log file, for the log summary |
| `logTailBytes` | `262144` | How much of the end of the log is read |
| `windowSeconds` | `60` | How long a signed request stays valid |
| `identity`, `nodeConfig` | `.identity`, `config.json` | The node files the agent checks it cannot read |

`port` must be a number from 1 to 65535 and `allowHosts` a list of strings, or the agent will not start.

Settings for [passkeys](signin.md), the [reverse proxy](remote.md) and [updates](updates.md) are described on those pages.

### The node's name

*From the release after 5.20.2.* The page says which node it is in its header, in the title of the browser's tab, on the sign-in page and at the top of every approval, so an owner of several nodes does not approve a change on the wrong one. The name is `name` in `agent.json`: up to 64 letters, digits, spaces, `.`, `_` and `-`; the agent does not start with anything else. The [install wizard](install.md) sets it. Without one, as on an install from before, the page shows the host's name once you have signed in, and no name before. To set it:

```json
"name": "York"
```

Then restart the agent (`sudo systemctl restart activeagent`). It is for people only: it is not in the node's config and other nodes do not see it.

!!! note "Anyone who can open the page sees a name you set"
    The sign-in page and the browser's tab show `name` before anyone signs in, so choose one you do not mind showing. The host's name is never shown before signing in.

### Reading the store through the node

The agent reads the store on its own port by default. The store has no authentication, so a hardened node may let only its own user connect to that port: a firewall rule by user id, or the agent in a container of its own that shares the node's network. The agent then sees `ECONNREFUSED` (see [troubleshooting](troubleshooting.md#the-store-cannot-be-read)). The node itself can still reach its store, so it can read for the agent:

```text
Browser --HTTPS--> Agent --loopback, signed--> Node API /a/storeview/ --> Store
```

1. In the node's `config.json`: `"dashboard": { "enabled": true, "storeView": true }`, then restart or reload the node. It writes `owner/storeview.key`, readable by the agent through the `al-agent` group like the public config.
2. In the agent's config: `"storage": { "mode": "node" }`, then restart the agent.

The browser still talks only to the agent, and every answer still passes the agent's sign-in, roles, limits, volatile filter and audit log. The node's view answers only loopback requests signed with that key (with a time, a one-time nonce and the node's port), signs its own answers so the agent knows it reads its own node, has no write of any kind, rebuilds every query value, refuses ids that are not documents, caps a page at 201 rows and an answer at 2 MiB, gives each read 5 seconds and runs at most 8 at once, allows 20 requests a second, and keeps volatile documents out unless `dashboard.exposeVolatile` is on. The Store panel and Explorer work the same in both modes. **Live polls in node mode**: the node reads its own store's event stream while the agent asks for it (closing it 30 seconds after the agent stops), keeps the last 1,000 rows reduced to what Live shows (labels, stream names, vote counts; never event data, transactions or signatures), adds the transactions it refused meanwhile from memory (id, time and error code), and the agent asks for new rows every 2 seconds through the same signed view, with the same limits. The Live tab says `Live updates use polling in node mode`. The node and the agent must both be from this release or later for Live in node mode.

Things to get right:

- **The key is worth an owner key.** The view gives documents as they are stored; the agent takes out client addresses and the like before a browser sees them. Whoever can read `owner/storeview.key` can read the node's databases. The node sets it to mode 0640 at every start and reload, and does not use it if it is a link, belongs to another user, or others can read it. Its group is shared by everyone in that group: where a group id is shared with other users or containers (a common default group, a volume mounted into several containers), set `dashboard.storeViewGroup` to a group only the agent's user is in.
- **No proxy in between.** The agent's `node` setting must be the node's own loopback address (such as `http://127.0.0.1:5260`). The view refuses a request carrying `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` or `Via`, or a PROXY protocol header, and a reverse proxy on the same machine in front of the node API must not pass on `/a/storeview/`.
- **To change the key**, delete `owner/storeview.key` and restart or reload the node. The agent reads the new file on its next request.

### Keeping volatile data off the dashboard

Leave `dashboard.exposeVolatile` off (the default) on a node whose volatile data must not be seen remotely. Volatile documents, ids and names are then blocked from every dashboard path: Explorer, Live, the audit log and error messages. Only the node's `config.json` can turn it on; the agent's config has no such setting. In node mode the node enforces it, so not even the agent gets volatile data; in direct mode the agent enforces it, and the store's port has no authentication, so for such a node fence the store and use node mode. The node and the agent each say at start whether volatile data is blocked or exposed. The full list is in [Keeping volatile data off the dashboard](security.md#keeping-volatile-data-off-the-dashboard).

## 4. Start the agent

By hand, as a first try:

```bash
sudo -u al-agent activeagent start --config /etc/activeledger/agent.json
```

A good start prints:

```text
audit chain intact, 1 entries
activeagent listening on 127.0.0.1:5265
```

To keep it running, use a systemd unit. This is an example to adapt, not a tested package:

```ini
# /etc/systemd/system/activeagent.service
[Unit]
Description=Activeledger node agent
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
User=al-agent
Group=al-agent
ExecStart=<path to activeagent> start --config /etc/activeledger/agent.json
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/activeledger/node/agent /var/lib/activeledger/agent-share
PrivateTmp=yes
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

The agent exits when its listen address is not on the host yet, as can happen while the host starts. `Wants=` makes systemd wait for the network, and `RestartSec=5` with `StartLimitIntervalSec=0` makes it try again every 5 seconds without giving up.

`<path to activeagent>` is the result of `command -v activeagent`. A systemd unit needs the full path, and `/usr/bin/activeagent` may not be where npm put it.

**With the updater (5.15.0),** the updater switches a link, `/opt/activeledger/current/agent`, to the new release and waits for the agent's `/o/hello` to answer with the new version. So the agent's own unit must start the agent from that link. The updater then restarts the agent with the commands in its config: see [Updating the agent](updates.md#updating-the-agent). The updater's release folder holds the program at `node_modules/@activeledger/activeagent/lib/index.js`:

```ini
ExecStart=/usr/bin/node /opt/activeledger/current/agent/node_modules/@activeledger/activeagent/lib/index.js start --config /etc/activeledger/agent.json
```

If the agent exits at once, read its message and see [What the agent checks at start](#what-the-agent-checks-at-start).

## 5. Reach the page with an SSH tunnel

The simplest way, and the only one in 5.14.0, is an SSH tunnel from your own machine:

```bash
ssh -L 5265:127.0.0.1:5265 <node host>
```

Leave that open and browse to `http://localhost:5265/`.

To use another local port, such as 9443, forward to it and tell the agent that name, because the page signs the `Host` it was opened on:

```bash
ssh -L 9443:127.0.0.1:5265 <node host>
```

```json
"allowHosts": ["localhost:9443"]
```

The key the page makes and the audit head it remembers belong to the page's origin (scheme, host and port) in that browser. If you run more than one node, give each its own name, such as `nodea.localhost:9443` and `nodeb.localhost:9444` (browsers resolve `*.localhost` to your own machine), and list each in its own node's `allowHosts`. A different host name or port is a different origin, so a different key to pin.

For access from other devices, see [Reaching it from another device](remote.md) (5.15.0): the agent can serve HTTPS itself with a certificate signed by a small CA of its own, limited to the node's names. You trust that CA once on each device, and a tablet on your network then reaches the page with no warning, no domain and no other program.

## 6. Pin your first owner key

The page reads nothing until a key it holds is pinned at the node.

1. Open the page. It says "This browser has no key yet". Press **Create a key for this browser**. The key is made in the browser and cannot be copied out of it.
2. Press **Copy public key**, and save it on the node's host as `alice.pem`.
3. On the host, run as the node's user, never as root:

    ```bash
    sudo -u activeledger activeagent owner-add --label alice --pem alice.pem \
      --node-dir /var/lib/activeledger/node
    ```

    It prints `pinned alice: <key hash>`.
4. Check the hash against the one the page shows. `activeagent key-hash alice.pem` prints the same value.
5. Press **Refresh** on the page.

The first time a browser sees an agent it keeps that agent's id. If the id later changes, the page stops and shows a warning with a **Use this agent** button. Press it only when you know why: a node restored or copied to a new host. Delete `agent/agent-id` after copying a node folder, so the copy makes an id of its own.

`owner-add` writes only the owners file (at most 64 owners). The agent notices the change within a couple of seconds and writes an `owner.add` entry in its audit log. To remove a key, take its entry out of `owners.json`.

## What the agent checks at start

The agent checks the machine before it opens a port, and refuses to start if any of these is wrong. Fixing the cause is the only way past: the checks have no override except where noted.

| It refuses when | What it means and how to fix it |
|---|---|
| it runs as root | Start it as `al-agent`. |
| it holds any capability | Start it as a plain user, with `CapabilityBoundingSet=` empty in systemd. On Linux, a `/proc/self/status` it cannot read is also a refusal. |
| it can write its own config file or the folder holding it | Own the config as root, mode 0640, in a folder `al-agent` cannot write. |
| it is not in the `al-agent` group | Add the user to the group the `group` setting names. |
| it can read `.identity` or `config.json` | Fix the modes: `0600` and `0640` with the node's group. The agent must not be in it. |
| `.identity` or `config.json` is not found | Check `nodeDir`. Pass `--skip-identity-check` or `--skip-config-check` only for a node that has no such file. |
| it can write the owners file, or any folder from the owners file up to `/` | Remove its write access. A sticky folder owned by someone else does not count as writable. |
| the owner folder is missing | Create it, or fix `nodeDir`. |
| the public config exists and it cannot read it | Check the group and mode of `owner/`. |
| `host` is not loopback | Set `host` to `127.0.0.1`, or a private address with `allowPrivateBind: true` and (5.15.0) `tls` on. |
| 5.15.0: the `tls` section cannot be used, or its certificate is refused | See [HTTPS from the agent](remote.md#https-from-the-agent) and [Troubleshooting](troubleshooting.md#https). |
| `node` is not a loopback URL | The node's API must be on the same machine. |

`--skip-group-check` skips the group check. Use none of the skip flags unless you know why.

If the agent is not enabled it prints `activeagent is off. Set "enabled": true in its config file to start it.` and exits.

## Check the audit log

```bash
sudo -u al-agent activeagent audit-verify --config /etc/activeledger/agent.json
```

It prints the chain's result as JSON and exits 0 when it is intact. See [Audit log](security.md#the-audit-log).
