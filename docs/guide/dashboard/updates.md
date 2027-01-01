# Updates

How a release gets from the release holder to a node: a signed catalog, an approval by the node's owners, and an updater that checks everything itself and switches back if the new release does not come up.

!!! note "5.15.0"
    Nothing on this page is in 5.14.0: `activeupdate` and the Updates tab came in 5.15.0. Without them, update the node as described in [Nodes, consensus and upgrades](../operate/nodes.md).

## The pieces

| Piece | What it does | Who runs it |
|---|---|---|
| **Catalog** | A list of the releases that may be installed: version, platform, integrity. Signed. | The release holder publishes it |
| **Updater** (`activeupdate`) | Verifies the catalog and each approval, installs, checks health, rolls back. | The node's user, on the node's host |
| **Agent** | Shows the Updates tab and passes an owner's approval to the updater. It cannot install anything. | `al-agent` |
| **Owners** | Approve one exact update with a passkey. | People |

The updater never trusts the page, or the agent. It checks each owner's passkey assertion itself, against credentials pinned in **its own** config, which is owned by root.

## The signed catalog

The catalog is one JSON file with the releases on offer, and one Ed25519 signature for each signer. The updater's config pins the signers' public keys and a threshold: how many of them must have signed. A checksum on a download link proves only that the file is intact, never that it is trusted. Only the signers make a release trusted.

```json
{
  "schemaVersion": 0,
  "sequence": 2,
  "issuedAt": "2026-12-21T09:00:00Z",
  "expiresAt": "2026-12-28T09:00:00Z",
  "revoked": [{ "component": "engine", "version": "5.14.0" }],
  "entries": [
    {
      "component": "engine",
      "kind": "npm-package",
      "version": "5.14.1",
      "target": "linux-x64-node24",
      "integrity": "sha512-<base64 of the tarball's sha512, from npm>",
      "shrinkwrap": "<sha256 hex of the npm-shrinkwrap.json inside the tarball>",
      "validFrom": "2026-12-21T09:00:00Z",
      "validUntil": "2027-03-21T09:00:00Z",
      "minBuild": 51300,
      "notes": "What changed, in a line"
    }
  ],
  "signatures": []
}
```

The updater accepts a release only when all of these hold:

- the catalog has at least `threshold` valid signatures from pinned signers, and is not issued in the future or expired;
- its `sequence` is not lower than the highest the updater has seen. The same sequence is accepted only with the same content. A bad catalog is replaced with a higher sequence, never rolled back;
- the entry is for this node's `target`, is inside its `validFrom` and `validUntil`, is not in `revoked`, and is higher than the installed version and not below `catalog.minVersions`;
- the downloaded bytes match the signed integrity, before anything else is done with them.

An entry's `minBuild` and `maxBuild` keep out a release that cannot run at the node's current `build`. The updater never changes `build`: raising it is its own approved action.

### Signing and checking a catalog

The release holder has an Ed25519 key for each signer. To make one:

```bash
openssl genpkey -algorithm ed25519 -out signer.pem
openssl pkey -in signer.pem -pubout -out signer.pub
```

Then sign the catalog, as many times as there are signers, each with their own key:

```bash
activeupdate catalog-sign --catalog catalog.json --key signer.pem --signer r1
```

```text
signed by r1: 1 signature(s) in catalog.json
```

The private key is read from the file you name and is never stored or printed. The command writes the signature into the catalog file, or to `--out`.

Anyone can check a catalog before it is published. Without `--config` pass the signers yourself:

```bash
activeupdate catalog-verify --catalog catalog.json --signers signers.json --threshold 1
```

```json
{"ok":true,"sequence":1,"hash":"ed5fc107...","signers":["r1"],"expiresAt":"2027-12-28T09:00:00Z","entries":1}
```

`signers.json` is a list of `{"id": "r1", "publicPem": "<PEM text>"}`. On a node, `--config /etc/activeledger/update.json` reads the signers and threshold from the updater's config, and also lists what the catalog offers for this node's target. A failure prints `{"ok":false,"code":"THRESHOLD",...}` and exits 1.

For an npm component, get the two values for each entry from the packed release:

```bash
npm view @activeledger/activeledger@5.14.1 dist.integrity
tar -xzOf activeledger-5.14.1.tgz package/npm-shrinkwrap.json | sha256sum
```

## Install the updater

As root, so the program is owned by root and the updater cannot change its own code:

```bash
sudo npm install -g @activeledger/activeupdate
```

The updater runs as the node's user and only needs to read it. Its config is owned by root and readable by the node user. The updater refuses to start if it can write its config or the folder holding it. Keep `/etc/activeledger` itself `root:root` `0755`, as made for the agent in [Turn it on](enable.md#3-write-the-agents-config): the agent's `agent.json` is in it too, and `al-agent` must be able to read that. Only `update.json` is limited to the node user's group:

```bash
sudo install -d -o root -g root -m 0755 /etc/activeledger
sudo install -o root -g activeledger -m 0640 update.json /etc/activeledger/update.json
```

The agent writes a copy of the passkey owners' public keys for the updater at its `updaterPasskeys` path. In the agent's config set the socket the updater listens on:

```json
"updater": "/run/activeledger/update.sock"
```

| Agent key | Default | What it does |
|---|---|---|
| `updater` | `""` | The updater's Unix socket path, or `http://127.0.0.1:<port>`. Empty turns updates off |
| `updaterPasskeys` | `agent-share/passkeys.json` | The copy of the owners' public keys, with no counters. The updater reads it and cannot write it. Set it to `/var/lib/activeledger/agent-share/passkeys.json`: the updater refuses a copy in a folder its own user could replace, and the node's folder is owned by the node's user |
| `updaterTimeoutMs` | `10000` | How long a request to the updater may take |
| `updaterSecretFile` | `""` | For an updater on a port: a file holding its `tcpSecret`, sent as a bearer token |

### Example config

Replace every value in angle brackets. Every key not listed has the default shown in the [tables below](#config-keys).

```json
{
  "enabled": true,
  "target": "linux-x64-node24",
  "nodeId": "<the node's identity hash>",
  "installRoot": "/opt/activeledger",
  "stateDir": "/var/lib/activeledger/update",
  "firstInstall": [],
  "catalog": {
    "url": "https://releases.example/catalog.json",
    "signers": [{ "id": "r1", "pemFile": "signer-r1.pub" }],
    "threshold": 1,
    "minVersions": { "engine": "5.14.0", "agent": "5.14.0" }
  },
  "approvals": {
    "passkeys": "/var/lib/activeledger/agent-share/passkeys.json",
    "rpId": "node.example",
    "origins": ["https://node.example"],
    "approvers": [],
    "thresholds": { "update": 1, "rollback": 1 }
  },
  "node": {
    "stop": ["/usr/bin/systemctl", "--user", "stop", "activeledger"],
    "start": ["/usr/bin/systemctl", "--user", "start", "activeledger"],
    "log": "/var/lib/activeledger/node/log/activeledger.jsonl",
    "logFormat": "json",
    "pidFile": "/var/lib/activeledger/node/.PID"
  },
  "health": { "logFailCodes": ["<an error code that means the start failed>"] },
  "registryExtraHosts": ["codeload.github.com"]
}
```

- A signer may name `pemFile`, a file next to the config, instead of holding `publicPem` in line.
- Commands are argument arrays and run with no shell.
- `approvers` is empty here, and the updater will not start with it empty. Fill it in with [the next step](#pin-who-may-approve).
- `node.log` is the engine's JSON log file and `node.logFormat` must be `"json"`: the node's config needs `"log": { "format": "json", "file": "log/activeledger.jsonl" }` (see [JSON log lines](../operate/configuration.md#json-log-lines)).
- `registryExtraHosts` lets the engine's shrinkwrap fetch uWebSockets.js from GitHub's archive of its pinned commit (see [below](#what-the-updater-needs-from-the-engines-package)). Leave it out if you update only the agent.

The updater and the node's `systemd` units, as one working set:

```ini
# /etc/systemd/system/activeupdate.service
[Unit]
Description=Activeledger updater
After=network-online.target

[Service]
User=activeledger
Group=activeledger
SupplementaryGroups=al-agent
RuntimeDirectory=activeledger
RuntimeDirectoryMode=0755
ExecStart=<path to activeupdate> start --config /etc/activeledger/update.json
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/opt/activeledger /var/lib/activeledger/update /run/activeledger
PrivateTmp=yes
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

The node runs as a user unit of the same user, so the updater can stop and start it without `sudo`. Enable it with `loginctl enable-linger activeledger`, and start the node from the release link:

```ini
# ~activeledger/.config/systemd/user/activeledger.service
[Service]
WorkingDirectory=/var/lib/activeledger/node
ExecStart=/usr/bin/node /opt/activeledger/current/engine/node_modules/@activeledger/activeledger/lib/index.js
Restart=on-failure
```

The updater installs each release into its own folder with the package under `node_modules/@activeledger/<name>`, and the node's start file is the package's `lib/index.js`. Use the full path to `node` from `command -v node`.

`systemctl --user` needs to find the user manager, so add this line to the `[Service]` section of the updater's unit:

```ini
Environment=XDG_RUNTIME_DIR=/run/user/<uid of the node user>
```

`<path to activeupdate>` is the result of `command -v activeupdate`. These units are examples from the design and have not been run for this guide.

## Pin who may approve

A passkey counts for approvals only once it is **pinned in the updater's own config**. Nothing the agent writes adds an approver. After an owner has registered a passkey (the claim, an invite or a second passkey), run on the host as the node's user:

```bash
sudo -u activeledger activeupdate approver-add \
  --passkeys /var/lib/activeledger/agent-share/passkeys.json \
  --credential <credential id>
```

It prints one line:

```json
{"label":"alice","keyHash":"<64 hex>","credentialId":"<id>","publicKeyHash":"<64 hex>"}
```

The agent writes the new credential into that copy when the passkey is registered.

1. Compare `publicKeyHash` with the one the owner's dashboard shows for that passkey.
2. Check the agent's audit log for that owner (by `keyHash`): its `owner.add` entry should say `enrolled (claim)` or `enrolled (invite <id>)`, with a `claim.used` or an `approval.use` of that `owner.invite` before it. An `owner.add` that says `found in file, no enrolment` was written into `passkeys.json` by something other than a sign-up through the agent: do not pin it until you know who added it. The copy in `agent-share/` is written by the agent's user, so this check is what ties it to an enrolment.
3. Add the line to `approvals.approvers` in `/etc/activeledger/update.json`, as root.
4. Restart the updater.

This list is for updates and rollbacks. Who may approve a change to the nodes or settings is pinned separately: see [Nodes and settings](neighbours.md#2-pin-who-may-approve-on-the-host).

An enabled config with no approvers is refused. Each credential id and public key hash may appear once.

The updater counts **distinct pinned approvers**, not people: it does not know that an invited owner the host has not confirmed (`activeagent owner-confirm`) counts as its inviter in the agent. Pin such an owner only after the host has confirmed it is another person; otherwise one person with two pinned passkeys meets a two-approver update alone.

## The steps of an update

An owner opens **Updates**, sees the running version and what the signed catalog offers (and why other entries are not offered), and presses **Review and approve** with the version. That needs the `update` role. The dialog shows the exact component, version, target and hash. The owners approve that one action, with a passkey each, up to `approvals.thresholds.update`. When another owner or the cancel window has to be waited for, the update waits in **Approvals** on the **Status** tab, and an owner with the `update` role starts it there with **Run now**.

Then the updater runs:

| Step | What happens |
|---|---|
| **approved** | The updater verifies every owner's assertion again, against its own pinned credentials, and the node, action, component, version, target, hash, expiry, cancel window, single use, owner threshold and action window |
| **window-check** | Checks the action window and, if set, this node's slot in the roll |
| **preflight** | Free disk space, the node reports its installed version, one agreement read between stores, and the run lock (only one run at a time) |
| **stage** | Downloads the tarball by exact version. Its sha512 is compared with the signed integrity first, its members are listed (only `package/`, no links, no absolute paths, no `..`), and dependencies install from the signed `npm-shrinkwrap.json` with `npm ci --ignore-scripts --omit=dev` into a new folder next to the running one |
| **apply** | Records a backup of what runs, stops any paused components, stops the node, switches the `current` link, starts the node |
| **health** | The health gate, below |
| **done** | Or, if apply or health fails: **rolling-back**, then **rolled-back**, or **halted** |

The steps are written before each is taken. If the updater is restarted, a run that had not reached apply ends `interrupted` with nothing changed, and a run in apply or health is checked again from the health gate.

Every step is in the updater's own hash-chained log, and the agent copies each entry into its audit log as `update.step`.

### The health gate

The update passes only if, within `health.timeoutSeconds`:

- the node reports the new version, **from its own process**. Before and after each status read, `/proc` must show that one socket on the status address is held by the process in `node.pidFile`, so another process cannot answer for it;
- the status has its `transactions.sinceStart` counters, and `failed` stays at or below `health.maxFailed` (0 by default). The node reports 0 here; refused transactions are counted separately in `refused`, which the updater does not read;
- the node's log has none of the codes in `health.logFailCodes` (read as a `code` field of JSON log lines) for `health.cleanLogSeconds`. Turn on the engine's [JSON log lines](../operate/configuration.md#json-log-lines) (`"log": { "format": "json", "file": "log/activeledger.jsonl" }` in the node's config) and set `node.log` to that file and `node.logFormat` to `"json"` (required; the updater never reads a text log). The engine puts a `code` on a line when the object it logs carries one: its numeric error codes as strings (`"1610"`) and system errors (`"EADDRINUSE"`). Only lines in the engine's shape (`ts`, `level`, `pid`, `msg`) count, and never a contract's line (`vm: true`). A code is only ever one of the engine's own codes or a system error name, and never one a contract threw, so list codes of those kinds. Engine code also logs some answers from other nodes with their objects, so a code another node sent back (a peer's `1610`, say) is counted on this node too: a fault on a neighbour during the window can roll back this node's update. Many errors are logged without a code, so this check catches only the codes you list, and only on lines that have them. With the node's default text log, the check sees only JSON lines something else writes into `node.log`;
- if configured, the stores agree on `health.storeAgreement.reads` reads, and an operator attestation arrives.

An agent update passes when the agent's `/o/hello` answers with the new version.

### Updating the agent

An agent update switches the link `/opt/activeledger/current/agent` to the new release, then waits for the agent's `/o/hello` to answer with the new version, for up to `health.timeoutSeconds`. For that:

- the agent's unit must start the agent from that link (see [Turn it on](enable.md#4-start-the-agent));
- the updater restarts the agent itself after the switch, and again after a rollback switches the link back, with `agent.restart` (or `agent.stop` then `agent.start`) from its root-owned config: argument arrays starting with an absolute path, run without a shell and with the node commands' timeout, for example `["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "restart", "activeagent"]` with a sudoers rule that allows only that. A config that lists `components.agent` without them is refused.

If the agent does not answer with the new version in time, the update fails the health gate and rolls back.

### Rolling back

- **Automatic.** A failure in apply or health switches the link back, restarts the node on the previous release and checks it. The run ends `rolled-back`.
- **Return to previous.** The Updates tab offers it, as **Return to** and the version, as its own approved action, `rollback`, to the release installed before. It is refused when the previous release is below `catalog.minVersions`, is revoked, or cannot run at the node's build (`refuseIfBuildIncompatible`, on by default).
- **Cancelling.** An owner with the `approve` or `update` role can cancel an update that is waiting or in its cancel window, with **Cancel change** in **Approvals** on the **Status** tab. **Cancel update** on the Updates tab, for owners with `update`, stops one that is running and has not reached apply. The updater refuses a cancelled approval from then on, and stops a run that has not yet reached apply.

Going back is switching the `current/<component>` link back to the folder kept next to it, so it is quick and needs no download. `backupsKeep` (default 10) backup records and release folders are kept.

### A halted updater

A run that cannot finish **or** roll back ends `halted`, and the updater takes no new run. This needs a person. Check the node, then on the host as the node's user:

```bash
sudo -u activeledger activeupdate clear-halt --config /etc/activeledger/update.json
```

```text
cleared: run <id> halted at <time> (<code>)
```

It prints `the updater is not halted` if nothing was halted.

If the host's clock ran ahead and was then set right, approvals are refused with `CLOCK` until real time passes the highest time the updater saw. To lower that mark at once:

```bash
sudo -u activeledger activeupdate clear-clock --config /etc/activeledger/update.json
```

Both commands refuse root, and need the updater's state folder to be a real folder owned by the user running them.

## A fresh install and minimum versions

- `catalog.minVersions` is required for every npm component, as `x.y.z`. No release below it is ever installed or returned to.
- An installed version the updater cannot read, or one that is not `x.y.z`, is refused as `DOWNGRADE`, unless the root-owned config lists the component in `firstInstall`. That is for a fresh host with nothing recorded. **Remove the component from `firstInstall` after the first install.**

## Components other than the engine and agent

An operator can add components to run next to the node, such as a gateway. They are declared in a signed operator profile (`profile` in the config: `file`, `signers`, `threshold`), and each release needs the catalog signed by the threshold of signers its profile entry pins.

The updater drives each one through the **handler interface v0**. A handler is a program the profile names. For each phase the updater runs it once, sends one JSON request on its standard input, and reads one JSON answer from its standard output:

| Phase | What the handler does |
|---|---|
| `preflight` | Checks the component can be updated |
| `apply` | Installs the release, and answers with a `backup` it can restore from |
| `health` | Says whether the component is working |
| `rollback` | Restores the backup |

What an operator needs to know:

- A phase has a time limit and an output limit (`handler.maxOutputBytes`, default 262144). At either, the handler's whole process group is ended.
- The answer has a `code`: `OK`, or a failure such as `APPLY_FAILED`, `HEALTH_FAILED`, `TIMEOUT`, `ROLLBACK_FAILED`. A failure in apply or health starts a rollback.
- Return to previous runs the handler's `apply` with `approval.action: "rollback"` and the `backup` it gave when it applied the release being replaced.
- The handler, and every folder above it, must not be writable by the updater's user. Handlers run with no shell and never as root.
- The profile's `sequence` never goes down.

The request and answer format is in the updater's README in the repository (`packages/updater/README.md`) and the design (`docs/design/node-owner-dashboard.md`). A built-in handler for container images is not built yet: an operator writes one against the interface.

## What the updater needs from the engine's package

An **npm-shrinkwrap requirement**: every engine and agent release must ship an `npm-shrinkwrap.json` inside its tarball. Its sha256 is in the signed catalog entry (`shrinkwrap`). Every dependency in it must come from the configured `registry` over HTTPS with a sha512 integrity, or from a host in `registryExtraHosts` with a sha512 integrity. A tarball without one, with an `.npmrc` or `.yarnrc` anywhere, or with a link or path outside `package/`, is refused. `npm ci` reads only a root-owned `npmrc` the updater cannot write, whose `registry=` equals the config's `registry`, and fetches each URL exactly as the checked shrinkwrap names it (`--replace-registry-host=never`).

**The engine's one dependency from outside the registry.** `uWebSockets.js` is not on the npm registry; the engine depends on one commit of it on GitHub. The engine's shrinkwrap names GitHub's archive of that commit, `https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/<commit>`, with the sha512 of the archive, taken when the release is made. Nothing is published to the registry for it. The updater fetches it only when `registryExtraHosts` lists `codeload.github.com`, and on that host it accepts only the archive of a full 40-character commit. List nothing else there. npm checks the archive against the sha512 as it does any package. GitHub does not promise that an archive's bytes never change; if they do, the install fails on the sha512 and changes nothing, and that release needs a new shrinkwrap.

What that means in practice, found by running the updater end to end on a scratch node (`npm run test:network:updater` in the repository):

- **5.15.0 and earlier cannot be installed by the updater.** They ship no `npm-shrinkwrap.json`. The engine and agent have one from 5.16.0: the publish workflow makes it with `scripts/make-shrinkwrap.mjs` (see `docs/design/2026-12-21-release-shrinkwrap.md` in the repository).
- **The engine needs `codeload.github.com`.** Without it in `registryExtraHosts`, an engine release is refused at **stage** (`INSTALL`, `does not resolve to`). The node's host must be able to reach `codeload.github.com` over HTTPS. The agent is not affected.
- **The node reports the version of its network package**, not of `@activeledger/activeledger`. The health gate compares that with the release's version, so every package of a release must carry the same version, as the release workflow sets them.
- **A private registry with its own CA needs it twice.** `registryCa` is for the updater's own downloads (the catalog and the release tarball). `npm ci` reads only the `npmrc`, so that file needs `cafile=<the same CA file>` as well as `registry=`.
- **The shrinkwrap names one registry.** Every `resolved` URL must start with the config's `registry`, so a release whose shrinkwrap names `https://registry.npmjs.org/` is refused by an updater pointed at a mirror.

## Trusted files

The updater's config, the `npmrc`, the profile, the catalog file, the registry CA file and every absolute handler path, and every folder above each, must be owned by root and not writable by group or others. A sticky folder may be. A symbolic link on the way must be root-owned, and the folders above its target are checked too. Anything the updater cannot examine counts as unsafe, and it will not start.

## Config keys

The keys of `/etc/activeledger/update.json`. **Required** means the updater will not start without it.

### Process and files

| Key | Default | What it does |
|---|---|---|
| `enabled` | `false` | Off unless `true` |
| `socket` | `/run/activeledger/update.sock` | Unix socket, mode 0660. `""` listens on `host`:`port` and then needs `tcpSecret` |
| `socketGroup` | `al-agent` | The socket's group; the node user and the agent's user must both be in it |
| `host`, `port` | `127.0.0.1`, `5266` | Used only when `socket` is `""`. Loopback only |
| `tcpSecret` | none | 32 characters or more. Required when `socket` is `""`. Sent as `authorization: Bearer` on every request |
| `agentHello` | `http://127.0.0.1:5265/o/hello` | The agent's hello, on loopback |
| `agent` | none | `restart`, or `stop` and `start`: argument arrays that restart the agent's unit. Required when `components.agent` is listed |
| `stateDir` | `/var/lib/activeledger/update` | The updater's folder, mode 0700: run state, nonces, the catalog sequence, backups, staging and its log |
| `installRoot` | `/opt/activeledger` | Releases go to `<installRoot>/releases/<component>/<version>-<hash>`; `<installRoot>/current/<component>` links to the running one |
| `dataDirs` | `[]` | Data folders. Never written, and refused if they overlap `installRoot` or `stateDir` |
| `nodeId` | none, **required** | The node's identity hash; approvals are bound to it |
| `target` | none, **required** | The platform as the catalog names it, such as `linux-x64-node24` |
| `firstInstall` | `[]` | Component ids that may be installed with nothing recorded |
| `backupsKeep` | `10` | Backup records and release folders kept. 2 or more |
| `refuseIfBuildIncompatible` | `true` | Refuse return to previous when the earlier release cannot run at the node's build |

### Where releases come from

| Key | Default | What it does |
|---|---|---|
| `registry` | `https://registry.npmjs.org` | The npm registry. HTTPS only |
| `registryCa` | `""` | A CA file for a private mirror |
| `allowHosts` | `[]` | Hosts a redirect may reach, besides the registry's own |
| `registryExtraHosts` | `[]` | Hosts, besides the registry, a shrinkwrap entry may resolve to, each with a sha512 integrity. Engine updates need `["codeload.github.com"]` and nothing more. Host names only, no scheme, port or wildcard |
| `npmrc` | `/etc/activeledger/updater.npmrc` | Root-owned, `registry=` equal to `registry` |
| `npm` | `["npm"]` | The npm command, as an argument array |
| `maxDownloadBytes` | `67108864` (64 MiB) | Download size cap |
| `downloadTimeoutMs` | `120000` | Download timeout |
| `components` | `engine` and `agent` | npm components: `{"engine": {"package": "@activeledger/activeledger"}, "agent": {"package": "@activeledger/activeagent"}}` |
| `catalog.file`, `catalog.url` | none | One is **required**. A URL must be HTTPS |
| `catalog.signers` | `[]` | **Required**: `[{id, publicPem}]` or `{id, pemFile}`. No repeated id or key |
| `catalog.threshold` | `1` | From 1 to the number of signers |
| `catalog.minVersions` | `{}` | **Required**, `x.y.z`, for every npm component |
| `profile.file`, `profile.signers`, `profile.threshold` | none, `[]`, `1` | The signed operator profile for external components. Signers and threshold are required with a file |

### Approvals

| Key | Default | What it does |
|---|---|---|
| `approvals.passkeys` | none, **required** | The agent's copy of the owners' public keys |
| `approvals.rpId`, `approvals.origins` | none, **required** | The same as in the agent's config |
| `approvals.approvers` | `[]`, **required** | The credentials whose approvals count. See [Pin who may approve](#pin-who-may-approve) |
| `approvals.thresholds` | `{}` | **Required**: `update` and `rollback`, each a whole number from 1 to 5 |
| `approvals.cancelSeconds` | `60` | The least cancel window after the last owner's grant when more than one owner is needed. 0 to 240. The window also runs from when the updater first saw the approval |
| `approvals.actionWindows` | none | As in [Action windows](signin.md#action-windows). Break-glass is not windowed |
| `approvals.breakGlass` | `break-glass.json` | A file next to this config |

### The node and the health gate

| Key | Default | What it does |
|---|---|---|
| `node.stop`, `node.start` | none, **required** | Argument arrays that stop and start the node |
| `node.status` | `http://127.0.0.1:5260/a/status` | The node's status, on loopback |
| `node.commandTimeoutMs` | `60000` | How long a stop or start may take |
| `node.log` | none, **required** | The node's log file, read for error codes after a start: the engine's JSON log (`log.format` `"json"`, `log.file`) |
| `node.logFormat` | `"text"` | **Required** `"json"`: the node logs JSON lines. The updater refuses any other value |
| `node.pidFile` | none | The node's `.PID`. Required unless `health.ownerCheck` is `false` |
| `health.timeoutSeconds` | `120` | How long the node has to pass |
| `health.cleanLogSeconds` | `60` | How long the log must stay free of the fail codes |
| `health.logFailCodes` | `[]` | **Required**, at least one |
| `health.maxFailed` | `0` | The most failed transactions the node may report since its start. The node reports 0 here; refused transactions are counted separately in `refused`, which the updater does not read |
| `health.pollMs` | `1000` | How often it checks |
| `health.ownerCheck` | `true` | `false` drops the check that the node's own process serves the status |
| `health.requireCommitted` | `false` | `true` needs a transaction committed since the start |
| `health.storeAgreement` | none | `urls` (with `{stream}`), `streams`, `reads`, `intervalSeconds` |
| `health.attestation` | none | `signers` and `timeoutSeconds`: an operator signs a message bound to the run |
| `preflight.minFreeBytes` | `536870912` (512 MiB) | Free space the install folder needs |
| `preflight.minFreeMemBytes` | `0` | Free memory the host needs |
| `roll` | none | `start` (`HH:MM`), `timezone`, `order` (node ids), `slotMinutes`: this node runs only in its slot |
| `pauseComponents` | `[]` | `[{id, stop, start}]` stopped before apply and started after |
| `handler.maxOutputBytes` | `262144` | Output cap for external handlers |

## Not built yet

- A built-in handler for container images, a check of the other nodes and quorum in preflight, and the delivery of a release link by QR code.
- An owner's cancel is passed on as a plain refusal, not a signed one.
- After a rollback only the version and the node's own process are checked, not the counters, log or store agreement.
- On a port (not the socket) the updater authenticates the agent, but the agent does not authenticate the updater. Use the Unix socket.
