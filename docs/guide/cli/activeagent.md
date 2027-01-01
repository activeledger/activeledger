# The activeagent command

`activeagent` is the node dashboard's local agent: a read-only service that serves the dashboard page and reads the node's status. It is off unless its config says `"enabled": true`, listens on loopback only, and refuses to run as root. See [The node dashboard](../dashboard/index.md) for what it is for, and [Turn it on](../dashboard/enable.md) to set it up.

It needs Node.js 24 or later. Install it with `npm install -g @activeledger/activeagent`.

!!! note "Added in 5.14.0"
    The agent came in 5.14.0. The commands marked *5.15.0*, and the agent keys for passkeys, approvals, windows, HTTPS, proxies and the updater, came in 5.15.0.

## Commands

```text
activeagent [start] [--config agent.json] [--skip-identity-check] [--skip-config-check] [--skip-group-check]
activeagent owner-add --label <name> --pem <public key PEM file> [--type ed25519] [--node-dir <dir> | --owners <path>/owners.json]
activeagent key-hash <public key PEM file>
activeagent owner-confirm <label> [--key-hash <hash>] [--config agent.json]
activeagent approver-pin --passkeys <the agent's passkey copy> --credential <credential id> [--label <name>]
activeagent claim-reset [--config agent.json]
activeagent audit-verify [--config agent.json]
activeagent tls-info [--config agent.json]
activeagent tls-ca-export [--format pem|der|mobileconfig] [--out <file>] [--config agent.json]
activeagent tls-rotate-ca [--config agent.json]
activeagent help
```

With no command, `start` runs. `--config` defaults to `agent.json` in the current folder; a missing file gives the defaults, which are off.

### start

Runs the agent. It checks the machine first and refuses to start if anything is wrong (see [What the agent checks at start](../dashboard/enable.md#what-the-agent-checks-at-start)). A good start prints:

```text
audit chain intact, 1 entries
activeagent listening on 127.0.0.1:5265
```

| Flag | What it does |
|---|---|
| `--config <file>` | The agent's config file. It must not be writable by the agent's user, and neither may its folder |
| `--skip-identity-check` | Skip the checks of the node's `.identity` file, for a node that has none |
| `--skip-config-check` | Skip the checks of the node's `config.json`, for a node that has none |
| `--skip-group-check` | Skip the check that the agent's user is in the `al-agent` group |

It exits 2 when it is not enabled. Any other failure, such as a start check or a config the agent refuses, prints the reason and exits 1. `SIGINT` and `SIGTERM` stop it cleanly.

### owner-add

Pins an owner key, by adding it to `owner/owners.json`. Run it as the **node's user**, never as root (`sudo -u <node user> activeagent owner-add ...`); it does not read the agent's config.

| Flag | What it does |
|---|---|
| `--label <name>` | A name for the owner, longer than 64 characters is cut to 64. Required |
| `--pem <file>` | The owner's public key as a PEM file. Required |
| `--type <type>` | The key type, `ed25519` by default |
| `--node-dir <dir>` | The node's folder. The file used is `<dir>/owner/owners.json`. Defaults to the current folder |
| `--owners <path>` | The owners file, instead of `--node-dir`. It must be called `owners.json` |

It prints `pinned <label>: <key hash>`. The agent reads the file every two seconds or so and writes an `owner.add` line in its audit log. The file is limited to 64 owners and 1 MiB, and is read and written only as a plain file, never through a link.

### key-hash

Prints the hash of a public key PEM file, to compare with the one the page shows.

### owner-confirm

*5.15.0.* Marks an invited passkey owner as another person, so their approvals count apart from those of the owner who invited them. Run it as `al-agent`, never as root. `--key-hash` is needed when two owners share a label. See [Invites](../dashboard/signin.md#invites-more-owners).

### approver-pin

*From 5.19.0.* Prints the line that pins a passkey in `/etc/activeledger/config-policy.json`, for approving config changes. It writes nothing. `--label` overrides the owner's label. Exit 1 if the credential is not in the file. See [Pin who may approve](../dashboard/neighbours.md#2-pin-who-may-approve-on-the-host).

### claim-reset

*5.15.0.* Opens the claim again when every passkey owner is lost, after you set a new `claimHash`. Run it as `al-agent`, never as root. See [Lost owners and claim-reset](../dashboard/signin.md#lost-owners-and-claim-reset).

### audit-verify

Checks every segment of the audit log and prints the result as JSON. Exit 0 when the chain is intact, 1 when it is not.

```json
{"ok":true,"count":2,"head":{"seq":2,"hash":"aa654966..."},"first":"5a3c0432...","breaks":[]}
```

See [The audit log](../dashboard/security.md#the-audit-log).

### tls-info

*5.15.0.* Prints what the agent serves over HTTPS: the mode, the configured names and addresses, the certificate's names, its validity and days left, its SHA-256 fingerprint, the page's URL (on the config's `port`; with a systemd socket, the socket's port instead), and how to compare the fingerprint in a browser. It reads the certificate only, never the key, and makes nothing: before the agent's first start with `tls` on there is no certificate yet. With `tls` off it says so. Run it as `al-agent`:

```text
mode: self-signed
hostnames: node.lan
addresses: 192.168.1.10
certificate: /var/lib/activeledger/node/agent/tls/cert.pem
names in it: DNS:node.lan, IP Address:192.168.1.10
valid from: 2026-12-21T21:40:14.000Z
valid until: 2027-12-21T21:40:14.000Z (364 days)
SHA-256 fingerprint: 8F:C2:15:EB:...:51:03
url: https://node.lan:5265/
```

In `"local-ca"` mode it also prints the CA: its name, where its certificate is (`agent/tls/ca.pem`, public), where its key is (or that it is not kept), when it was made, its days left, the names it may sign for, its SHA-256 fingerprint, and how to install it on a device:

```text
local CA: Activeledger node node.lan local CA 2026-12-22
CA certificate (public): /var/lib/activeledger/node/agent/tls/ca.pem
CA key: /var/lib/activeledger/node/agent/tls/ca.key (0600; keep it secret)
CA made: 2026-12-22T08:10:59.000Z
CA valid until: 2029-12-21T08:10:59.000Z (1094 days)
CA may sign for: node.lan, 192.168.1.10
CA SHA-256 fingerprint: 1B:D2:58:9F:...:89:FE

Trust this CA once on each device (iPad, phone, laptop); then the page opens with no warning.
...
```

At start, with `tls` on, the agent also prints `tls <mode> certificate sha256 <fingerprint>, valid until <time>`, in `"local-ca"` mode `tls local CA sha256 <fingerprint>, valid until <time>, certificate <file>`, and `activeagent listening on https://<address>:<port>, passkeys for <origins>`. When it makes a new CA it says `NEW LOCAL CA for HTTPS: ...` on its error output. `SIGHUP` reads the certificate files again (`"files"` mode) or takes a CA rotated with `tls-rotate-ca`.

### tls-ca-export

*5.15.0.* Writes the local CA's certificate, which is public, so you can install it on a device. `"local-ca"` mode only, after the agent's first start. Run it as `al-agent`.

| Flag | What it does |
|---|---|
| `--format pem` (default) | PEM, for Linux and Firefox |
| `--format der` | DER (`.crt`), for Android and Windows |
| `--format mobileconfig` | An unsigned Apple profile with the CA as a root certificate, for iPad, iPhone and Mac |
| `--out <file>` | Write to this file (mode 0644). It must not exist yet. Without it, the output goes to standard output |

It prints the CA's SHA-256 fingerprint on its error output. Compare it on the device before you trust the CA. See [Install the CA on a device](../dashboard/remote.md#install-the-ca-on-a-device).

### tls-rotate-ca

*5.15.0.* Replaces the local CA and the certificate it signed, for example after `ca.key` may have leaked. Run it as `al-agent`, never as root, then reload the agent (`systemctl kill -s HUP activeagent`; it also takes it within the hour). The agent writes a `tls.ca` entry in its audit log. Remove the old CA from every device and trust the new one.
