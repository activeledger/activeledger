<img src="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23.png" alt="Activeledger" width="300"/>

# Activeupdate

The node updater for [Activeledger](https://activeledger.github.io/activeledger/). It installs new releases of the
engine and of the dashboard agent on one node, after the node's owners approve each release with a passkey in the node
dashboard ([`@activeledger/activeagent`](https://www.npmjs.com/package/@activeledger/activeagent)), and switches back on
its own if the node does not come up. It requires Node.js 24 or later.

![Approving an engine update in the dashboard, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/approve-update-ipad-dark.png)

## Why

Updating a node by hand means a shell on the host, the right version, and a way back when it goes wrong. The updater
does those steps the same way every time, and only for a release that two separate parties agreed to: the **release
signers**, who sign a catalog of releases, and the node's **owners**, who approve one release from it for their node.
Neither the dashboard page nor the agent can install anything on its own.

## How an update goes

1. The release signers publish a signed catalog listing each release by exact version and npm integrity.
2. The dashboard's Updates tab shows what the catalog offers. An owner reviews the component, version, target and hash
   and approves it with a passkey (two owners, and set hours, if you configure them).
3. The updater checks the approval itself, then the catalog's signatures, the release's hash and the host's free space.
4. It installs the release into a new folder next to the running one, stops the node, switches a symbolic link and
   starts the node.
5. A health gate checks the node reports the new version from its own process and logs none of the error codes you
   list. If not, it switches the link back and starts the previous release.

Going back later is its own approved action, "return to previous".

## Quick start

The [install wizard](https://activeledger.github.io/activeledger/dashboard/install/) installs the updater with the agent
on a Linux host with systemd (installed, not started, until you pin approvers). By hand, the steps are in
[Updates](https://activeledger.github.io/activeledger/dashboard/updates/). In short:

1. Install it: `sudo npm install -g @activeledger/activeupdate`.
2. Turn on the engine's JSON log lines in the node's config: `"log": { "format": "json", "file": "log/activeledger.jsonl" }`.
3. Write `/etc/activeledger/update.json` (owned by root, readable by the node user): the catalog URL and signer keys,
   the node's stop and start commands, its log, and the approval thresholds.
4. After each owner registers a passkey, pin it: `activeupdate approver-add --passkeys <agent-share/passkeys.json> --credential <id>`.
5. Run it as the node user: `activeupdate start --config /etc/activeledger/update.json`, and set `"updater"` in the
   agent's config to the updater's socket.

## Security notes

- It runs as the **node user**, the owner of the install folder, never as root. It refuses to start as root, with a
  config file (or its folder) it can write, or with a passkey copy it can write.
- It verifies every approval **itself**: each owner's WebAuthn assertion is checked again against credentials pinned
  in its own root-owned config, with the node, action, component, version, target and hash bound into what was signed,
  plus the expiry, the cancel window, single use, the action window and the owner threshold. Nothing the agent writes
  adds an approver.
- It installs only what a **signed catalog** lists, by exact version and integrity, with `npm ci --ignore-scripts`
  from a pinned shrinkwrap, into a new folder next to the running one.
- It never changes the node's `build`. A build raise is its own approved action, done by the node's own mechanism.
- A phone's passkey prompt does not show what is being approved: owners check the component, version and hash in the
  page before approving. Whatever a page shows, only releases the catalog signers signed can be installed.
- The health gate reads only the engine's JSON log lines and the codes you list; many errors carry no code. Test your
  `health` settings on a node you can afford to roll back.

# Reference

The rest of this page is the full reference. The design is `docs/design/node-owner-dashboard.md` in the Activeledger
repository.

## Install

```
sudo npm install -g @activeledger/activeupdate
```

Or install it into the node's release folder with the engine. The config is owned by root and readable by the node user:

```
sudo install -d -o root -g <node user> -m 0750 /etc/activeledger
sudo install -o root -g <node user> -m 0640 update.json /etc/activeledger/update.json
```

The agent writes a copy of the passkey owners' public keys (no counters, no sessions) to its `updaterPasskeys` path (default `agent-share/passkeys.json` in the node folder, mode 0644 in a 0755 folder owned by the agent's user). The updater reads that file and cannot write it.

## Config (`/etc/activeledger/update.json`)

| Key | Meaning |
|---|---|
| `enabled` | Off unless `true` |
| `socket` | Unix socket path (default `/run/activeledger/update.sock`), mode 0660; `""` listens on `host`:`port` (loopback only) and then requires `tcpSecret` (32 characters or more) as `authorization: Bearer` on every request; the agent reads it from its `updaterSecretFile`. The agent does not authenticate the updater on a port, so the Unix socket is recommended |
| `agent` | `restart`, or `stop` and `start` (argument arrays, absolute path first): the updater restarts the agent with them after an agent update and after its rollback. Required when `components.agent` is listed |
| `agentHello` | The agent's `/o/hello` on loopback (default `http://127.0.0.1:5265/o/hello`); an agent update passes health when it answers with the new version |
| `socketGroup` | The socket's group: a group both the node user and the agent's user are in (default `al-agent`) |
| `stateDir` | The updater's own folder, mode 0700: run state, used and revoked nonces, the catalog sequence, backups, staging and its log `update-log.jsonl` |
| `installRoot` | Releases go to `<installRoot>/releases/<component>/<version>-<hash>`; `<installRoot>/current/<component>` links to the running one |
| `dataDirs` | Data folders; refused when they overlap `installRoot` or `stateDir`, and never written |
| `nodeId` | The node's identity hash, as the agent binds approvals to it |
| `target` | The platform as the catalog names it, such as `linux-x64-node24` |
| `registry`, `registryCa`, `allowHosts` | The npm registry (https only), a CA file for a private mirror, and hosts a redirect may reach |
| `registryExtraHosts` | Hosts, besides the registry, that a shrinkwrap entry may resolve to, still with a sha512 integrity (default `[]`). Engine updates need `["codeload.github.com"]`: the engine's uWebSockets.js is pinned to GitHub's archive of one commit. On that host only `https://codeload.github.com/<owner>/<repo>/tar.gz/<40-hex commit>` is accepted. List nothing else |
| `firstInstall` | Component ids that may be installed with no installed version recorded (a fresh host); remove them after the first install |
| `npmrc` | A root-owned npmrc the updater cannot write, with `registry=` equal to `registry` (default `/etc/activeledger/updater.npmrc`); `npm ci` reads only this file |
| `maxDownloadBytes`, `downloadTimeoutMs` | Download cap (64 MiB) and timeout (120 s) |
| `npm` | The npm command as an argument array (default `["npm"]`) |
| `components` | npm components: `{"engine": {"package": "@activeledger/activeledger"}, "agent": {"package": "@activeledger/activeagent"}}` |
| `catalog` | `file` or `url` (https), `signers` (`[{id, publicPem}]` or `pemFile` next to the config), `threshold`, `minVersions` (required, x.y.z, for every npm component) |
| `profile` | The signed operator profile with external components: `file`, `signers`, `threshold` |
| `approvals` | `passkeys` (the agent's copy; it and its folder must be owned by root or `agentUser`, not writable by the updater, group or others, with every folder above root-owned), `agentUser` (default `al-agent`), `rpId`, `origins`, `approvers` (required: the credentials whose approvals count, `[{label, keyHash, credentialId, publicKeyHash}]`; roles in the agent's copy are not read), `thresholds` (required: `update` and `rollback`), `cancelSeconds` (60, at most 240; the window also runs from when the updater first saw the approval), no repeated credential ids or public key hashes, `actionWindows`, `breakGlass` (a file next to this config) |
| `node` | `stop` and `start` argument arrays, `status` (the node's `/a/status` on loopback), `commandTimeoutMs`, `log` (the node's log file, required: the engine's JSON log, `log.format` `"json"` and `log.file` in the node's config), `logFormat` (required, `"json"`), `pidFile` (the node's `.PID`, required unless `health.ownerCheck` is `false`) |
| `health` | `timeoutSeconds` (120), `cleanLogSeconds` (60), `logFailCodes` (at least one), `maxFailed` (0), `pollMs`, `ownerCheck` (true; `false` drops the check that the node's own process serves the status), `requireCommitted` (false; true needs a transaction committed since the start), `storeAgreement` (`urls` with `{stream}`, `streams`, `reads`, `intervalSeconds`), `attestation` (`signers`, `timeoutSeconds`) |
| `preflight.minFreeBytes`, `preflight.minFreeMemBytes` | Free space the install folder needs (512 MiB), and free memory on the host (0) |
| `roll` | `start` (`HH:MM`), `timezone`, `order` (node ids), `slotMinutes`: this node runs only in its slot |
| `pauseComponents` | `[{id, stop, start}]` stopped before apply and started after |
| `backupsKeep` | Backup records and release folders kept (10) |
| `refuseIfBuildIncompatible` | Refuse "return to previous" when the previous release cannot run at the node's build (default on) |

Commands are argument arrays and run with no shell. On the agent side set `"updater": "/run/activeledger/update.sock"` in the agent config.

## The socket

The agent is the only client. Reads answer the state; every change carries an approval the updater verifies, so the socket holds no secret.

| Route | |
|---|---|
| `GET /status` | installed and previous releases, what the catalog offers and why other entries are not offered, the catalog's verification, the run, the last backups |
| `GET /log?after=<seq>` | the updater's own hash-chained log; the agent checks its chain and mirrors each entry into its audit log as `update.step` |
| `POST /propose {component, action}` | the exact component, version, target and hash an owner approves (`update`: the newest allowed entry; `rollback`: the previous release) |
| `POST /start {approval}` | verifies the approval and starts the run (202) |
| `POST /seen {nonce}` | the agent shows a completed update or rollback approval; the updater's cancel window also runs from its first sight |
| `POST /revoke {approvalId, nonce}` | an owner cancelled the approval; it is refused from then on. The answer says whether the nonce was already used (`used`, `runId`) and whether that run was stopped before apply (`runCancelled`) |
| `POST /cancel {runId}` | stops a run before apply |
| `POST /attest {runId, signer, sig}` | an operator attestation for the health gate |
| `POST /build-raise` | always refused |

## A run

`approved -> window-check -> preflight -> stage -> apply -> health -> done`. A failure in apply or health rolls back: the link is switched back, the node restarted and checked on the previous release (`rolled-back`), or the run stops at `halted` when that check fails. The state is written before each step; after a restart a run before apply ends as `interrupted` with nothing changed, a run in apply or health is checked again from the health gate, and one rolling back rolls back again.

- **Preflight:** free space, the node reports the installed version, one store agreement read, and the run lock (one run at a time).
- **Stage:** the tarball is fetched from the registry by exact version, its sha512 compared with the signed integrity before anything else, its members listed (only `package/`, no links, absolute paths, `..` or duplicates), then its `npm-shrinkwrap.json` (sha256 equal to the catalog entry's signed `shrinkwrap`; every dependency from `registry`, or an allowed archive on a `registryExtraHosts` host, over https with a sha512 integrity) and `npm ci --ignore-scripts --omit=dev --replace-registry-host=never` in a new folder, reading only the root-owned `npmrc` (as user and global config, `npm_*` environment removed) with a fresh cache per run. npm fetches each URL as the checked shrinkwrap names it; with `always` it would move a codeload.github.com URL onto the registry host. If GitHub's archive bytes ever change, npm ci fails on the sha512 and nothing changes; that release needs a new shrinkwrap. Engine and agent releases must ship an `npm-shrinkwrap.json`.
- **Apply:** a backup record of what runs, the paused components stopped, the node stopped, the link switched, the node started.
- **Health gate:** the node reports the new version from its own process (before and after each status read, /proc must show exactly one socket listening on the status address or a wildcard covering it, held by the pid in `node.pidFile` or its children, the same socket both times; when /proc cannot be read the gate refuses unless `health.ownerCheck` is `false`), its `transactions.sinceStart` counters are present and whole numbers and `failed` stays at most `maxFailed` (the node reports 0 here; refused transactions are counted separately in `refused`, which the updater does not read), its log has none of `logFailCodes` for `cleanLogSeconds` (the top-level `code` of the engine's JSON lines: `ts`, `level`, `pid`, `msg`, not marked `vm: true` as a contract's line is; other lines are not read; the engine sets `code` only from its own codes or a system error name, never from what a contract threw), store agreement `reads` times, and an operator attestation when configured.

External components run the handler of their signed profile entry through the handler interface v0 (`preflight`, `apply`, `health`, `rollback`, one JSON request on stdin and one response on stdout, per-phase timeouts and an output cap). A release of an external component needs the catalog signed by the threshold of the signers its profile entry pins. The profile's `sequence` never goes down. Return to previous runs the handler's `apply` with `approval.action: "rollback"` and the `backup` the handler answered when it applied the release being replaced. The handler executable, and every folder above it, must not be writable by the updater's user.

## Pinning approvers

A passkey counts for approvals only once it is pinned in the updater's config. After an owner registers a passkey in the dashboard (the claim, an invite, or a second passkey), the host operator runs, as the node user:

```
activeupdate approver-add --passkeys /var/lib/activeledger/node/agent-share/passkeys.json --credential <credential id>
```

It prints `{label, keyHash, credentialId, publicKeyHash}`. Compare the public key hash with the one the owner's dashboard shows, then add the line to `approvals.approvers` in the root-owned config and restart the updater. Nothing the agent writes adds an approver. Approvers of config changes are pinned separately, in `/etc/activeledger/config-policy.json`.

## After a halted run

A run that cannot finish or roll back ends `halted` and the updater takes no new run. Check the node, then on the host:

```
sudo -u <node user> activeupdate clear-halt --config /etc/activeledger/update.json
```

If the host clock ran ahead and was set right, approvals are refused (`CLOCK`) until real time passes the highest time the updater saw, or until `activeupdate clear-clock` is run on the host.

Trusted files (config, npmrc, profile, catalog file, registry CA and every absolute handler argument) and every folder above them must be owned by root and not writable by group or others (sticky folders allowed); a symbolic link on the way must be root-owned, and the folders above its target are checked too.

## Catalog commands (for the release holder)

```
activeupdate catalog-sign --catalog catalog.json --key signer.pem --signer r1
activeupdate catalog-verify --catalog catalog.json --config /etc/activeledger/update.json
```

The private key is read from the file named; it is neither stored nor printed. One Ed25519 signature covers the whole catalog without its `signatures` field. An entry may carry `validFrom` and `validUntil` (ISO times). Each `npm-package` entry carries `shrinkwrap`, the sha256 (hex) of the `npm-shrinkwrap.json` inside its tarball (`sha256sum npm-shrinkwrap.json` in the packed package).

### A catalog entry, end to end

The release run makes the `npm-shrinkwrap.json` of the engine and the agent with `scripts/make-shrinkwrap.mjs` and prints its sha256 (see `docs/design/2026-12-21-release-shrinkwrap.md` in the Activeledger repository). The release holder then, on a machine that holds a signing key:

1. Once, make a signing key and give its public half to the node operators, who pin it in `catalog.signers`:

   ```
   openssl genpkey -algorithm ed25519 -out signer.pem
   openssl pkey -in signer.pem -pubout -out signer.pub.pem
   ```

2. Fetch the published tarball and read the two hashes from it, not from the build:

   ```
   npm pack @activeledger/activeledger@5.15.0
   # integrity: must equal what the registry says
   echo "sha512-$(openssl dgst -sha512 -binary activeledger-activeledger-5.15.0.tgz | base64 -w0)"
   npm view @activeledger/activeledger@5.15.0 dist.integrity
   # shrinkwrap: the sha256 of the file inside, as the release run printed it
   tar -xzOf activeledger-activeledger-5.15.0.tgz package/npm-shrinkwrap.json | sha256sum
   ```

   A tarball with no `package/npm-shrinkwrap.json` cannot be installed by the updater; do not list it.

3. Write the catalog with a `sequence` above the last one published (the updater refuses a lower one, and a different catalog with the same one):

   ```json
   {
     "schemaVersion": 0,
     "sequence": 7,
     "issuedAt": "2026-12-21T09:00:00Z",
     "expiresAt": "2027-01-21T09:00:00Z",
     "revoked": [],
     "entries": [
       { "component": "engine", "kind": "npm-package", "version": "5.15.0", "target": "linux-x64-node24",
         "integrity": "sha512-...", "shrinkwrap": "<sha256 hex>", "notes": "What changed, for the owners" }
     ],
     "signatures": []
   }
   ```

   Keep earlier entries a node may still need, and list a withdrawn release in `revoked` (`{component, version}`) rather than only removing it: a node that installed it then refuses "return to previous" to it.

4. Each signer signs, in turn, then check it as a node would:

   ```
   activeupdate catalog-sign --catalog catalog.json --key signer.pem --signer r1
   activeupdate catalog-verify --catalog catalog.json --signers signers.json --threshold 2
   ```

   `signers.json` is the `[{id, publicPem}]` list the nodes pin. Any change to the catalog after signing invalidates every signature.

5. Publish it where the nodes read it: the `catalog.url` they fetch (https), or copy it to each host's root-owned `catalog.file`. The owners then see the release in the dashboard's Updates page.

The shrinkwrap pins every dependency to `https://registry.npmjs.org/`. An updater whose `registry` is another host (a private mirror) refuses it, since every dependency must resolve to its own `registry`; such a host needs releases whose shrinkwrap was made with `--registry <its mirror>`.

## systemd units

The updater runs as the node user; it restarts the node through commands the node user may run on its own user unit, so no sudoers entry is needed.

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
RuntimeDirectoryMode=0750
ExecStart=/usr/bin/activeupdate start --config /etc/activeledger/update.json
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/opt/activeledger /var/lib/activeledger/update /run/activeledger
PrivateTmp=yes
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

The node runs as a user unit of the same user (`loginctl enable-linger activeledger`), from the release link:

```ini
# ~activeledger/.config/systemd/user/activeledger.service
[Service]
WorkingDirectory=/var/lib/activeledger/node
ExecStart=/usr/bin/node /opt/activeledger/current/engine/node_modules/@activeledger/activeledger/lib/index.js
Restart=on-failure
```

with, in `update.json`:

```json
"node": {
  "stop": ["/usr/bin/systemctl", "--user", "stop", "activeledger"],
  "start": ["/usr/bin/systemctl", "--user", "start", "activeledger"],
  "status": "http://127.0.0.1:5260/a/status",
  "log": "/var/lib/activeledger/node/log/activeledger.jsonl",
  "logFormat": "json",
  "pidFile": "/var/lib/activeledger/node/.PID"
}
```

(`XDG_RUNTIME_DIR=/run/user/<uid>` in the updater's `Environment=` lets `systemctl --user` reach the user manager.)
