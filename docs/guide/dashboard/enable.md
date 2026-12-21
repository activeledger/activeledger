# Turn it on

How to enable the dashboard on a node, start the agent, and sign in for the first time. You need shell access to the node's host, and `sudo`.

!!! note "5.14.0 preview"
    This page covers what 5.14.0 has: the agent, owner keys, and the SSH tunnel. Passkeys, the reverse proxy, action windows and the updater come with the next release and have their own pages, linked below. The `agent.json` keys for them are ignored by 5.14.0.

The agent needs Node.js 24 or later. Folder names below assume a node in `/var/lib/activeledger/node`, run by a user called `activeledger`. Change them to yours.

## 1. Switch it on in the node

In the node's `config.json`:

```json
"dashboard": { "enabled": true }
```

Then restart the node, or run `activeledger reload` if the node has `"remote": true`. The node writes `owner/config.public.json`: a reduced copy of its config that holds no key, token, password or address list. The node writes it at start and after each reload only, so a change to the neighbourhood shows there after the next one of those.

| Key | Default | What it does |
|---|---|---|
| `dashboard.enabled` | `false` | Writes the public config. With it off the node removes the file and does not load the dashboard code at all. |
| `dashboard.exposeVolatile` | `false` | Lets the dashboard show volatile data. Leave it off unless you have a reason. See [what is hidden](using.md#what-is-hidden-by-default). |
| `dashboard.publicConfig` | `owner/config.public.json` | Where the file is written, relative to the node's folder. |

## 2. Give the agent its own user and folders

The agent runs as `al-agent`, not as the node's user and not as root. It must be able to read the owner folder and write only its own.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin al-agent
cd /var/lib/activeledger/node

# The owner folder: written by the node, read by the agent (setgid keeps the group)
sudo install -d -o activeledger -g al-agent -m 2750 owner

# The agent's own folder: audit log (and, next release, passkeys)
sudo install -d -o al-agent -g al-agent -m 0700 agent
```

Make the node's public config and owners file readable by the group, and keep the node's key and config out of the agent's reach:

| Path | Owner | Group | Mode | The agent |
|---|---|---|---|---|
| `owner/` | node user | `al-agent` | 2750 (setgid) | reads |
| `owner/config.public.json` | node user | `al-agent` | 0640 | reads |
| `owner/owners.json` | node user | `al-agent` | 0640 | reads |
| `agent/` | `al-agent` | `al-agent` | 0700 | writes the audit log |
| `.identity`, `config.json` | node user | node group | 0600 / 0640 | cannot read |

`al-agent` must not be in the node user's group. If the agent's log summary should work, the node's log file must be readable by `al-agent`, and `log` in `agent.json` must name it.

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
| `host`, `port` | `127.0.0.1`, `5265` | Where it listens. Loopback only; a private address needs `allowPrivateBind: true`. It never listens on every interface |
| `allowHosts` | `[]` | Extra `Host` names it answers, such as a tunnel's name (see [the tunnel](#5-reach-the-page-with-an-ssh-tunnel)) |
| `nodeDir` | `.` | The node's folder. Every other relative path is read from here |
| `node` | `http://127.0.0.1:5260` | The node's API. Must be on loopback |
| `owners` | `owner/owners.json` | The pinned owner keys |
| `audit` | `agent/audit.jsonl` | The audit log |
| `log` | none | The node's log file, for the log summary |
| `logTailBytes` | `262144` | How much of the end of the log is read |
| `windowSeconds` | `60` | How long a signed request stays valid |
| `identity`, `nodeConfig` | `.identity`, `config.json` | The node files the agent checks it cannot read |

`port` must be a number from 1 to 65535 and `allowHosts` a list of strings, or the agent will not start.

Settings for [passkeys](signin.md), the [reverse proxy](remote.md) and [updates](updates.md) are described on those pages.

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
After=network-online.target

[Service]
User=al-agent
Group=al-agent
ExecStart=/usr/bin/activeagent start --config /etc/activeledger/agent.json
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/activeledger/node/agent
PrivateTmp=yes
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

If the agent exits at once, read its message and see [What the agent checks at start](#what-the-agent-checks-at-start).

## 5. Reach the page with an SSH tunnel

In 5.14.0 the agent has no TLS and is reached only through an SSH tunnel from your own machine:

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

For access from other devices, see [Reaching it from another device](remote.md) (next release).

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
| `host` is not loopback | Set `host` to `127.0.0.1`, or a private address with `allowPrivateBind: true`. |
| `node` is not a loopback URL | The node's API must be on the same machine. |

`--skip-group-check` skips the group check. Use none of the skip flags unless you know why.

If the agent is not enabled it prints `activeagent is off. Set "enabled": true in its config file to start it.` and exits.

## Check the audit log

```bash
sudo -u al-agent activeagent audit-verify --config /etc/activeledger/agent.json
```

It prints the chain's result as JSON and exits 0 when it is intact. See [Audit log](security.md#the-audit-log).
