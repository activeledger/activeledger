# Troubleshooting

The refusals you are most likely to meet, with the cause and what to do. Each message is what the software prints or sends, so search this page for it.

!!! note
    Entries marked "5.15.0" apply only from that release, which added passkeys, approvals, HTTPS and the updater. 5.14.0 has the agent, its start checks and owner keys.

On this page:

- [The agent will not start](#the-agent-will-not-start)
- [The page will not open or read](#the-page-will-not-open-or-read)
- [The store cannot be read](#the-store-cannot-be-read): `ECONNREFUSED 127.0.0.1:5259` in the Store panel or Explorer
- [Live stays on "Reconnecting…"](#live-stays-on-reconnecting)
- [The agent in a container of its own](#the-agent-in-a-container-of-its-own)
- [Where the agent writes its errors](#where-the-agent-writes-its-errors)
- [HTTPS](#https)
- [Sign-in and approvals](#sign-in-and-approvals)
- [The updater](#the-updater), and [Updates says no updater is set up](#updates-says-no-updater-is-set-up)
- [On a phone](#on-a-phone)

## The agent will not start

The agent checks the machine at start and refuses on any failure. The full list, with fixes, is in [What the agent checks at start](enable.md#what-the-agent-checks-at-start). The messages you will see most:

| Message | Cause and fix |
|---|---|
| `activeagent is off. Set "enabled": true in its config file to start it.` | The config does not say `"enabled": true`, or the file was not found at the `--config` path. A missing file means the defaults, which are off |
| `the agent must not run as root; run it as its own user (al-agent)` | Start it as `al-agent`: `sudo -u al-agent activeagent start ...` |
| `the agent holds capabilities (...); it must hold none` | The service was started with capabilities. In systemd, set `CapabilityBoundingSet=` empty and run as a plain user |
| `the agent's config file (...) or its folder is writable by the agent's user` | Own the config as root, mode 0640, in a folder `al-agent` cannot write |
| `the agent's user is not in the al-agent group` | Add `al-agent` to the group; the owner folder is read through it |
| `the node's identity file (.identity) is readable by the agent's user; it must not be` | `chmod 600 .identity` and keep `al-agent` out of the node's group. Same for `config.json` |
| `the node's identity file (.identity) was not found, so it cannot be checked; check nodeDir` | Check `nodeDir`, and that `al-agent` can pass through the node's folder (search permission on it and the folders above). Also check the file's own modes. Only for a node that really has no such file use `--skip-identity-check`. It is a weaker setup, because the agent can then no longer show you that it cannot read the key |
| `the owners file (...), or a folder above it (up to /) is writable by the agent's user` | Something above the owners file, as far up as `/`, is writable by `al-agent`. Fix its owner or mode |
| `the owner folder (owner) was not found; check nodeDir` | Create `owner/`, or fix `nodeDir`. It is made by you in [step 1](enable.md#1-give-the-agent-its-own-user-and-folders) |
| `host ... is not loopback; set allowPrivateBind to listen on a private address` | The agent listens on loopback only. A private address needs `allowPrivateBind: true`. A public address, or every interface, is never allowed |
| `host ... is not loopback and tls is off` (5.15.0) | Off loopback the agent listens only over HTTPS. Turn on `tls`: see [HTTPS from the agent](remote.md#https-from-the-agent) |
| `port in ... must be a number from 1 to 65535`, `allowHosts in ... must be an array of strings` | Fix the type in the config. A string for a list is refused |
| `rpId must be a lower-case host name...`, `origin must be https`, `rpId is set but origins is empty` (5.15.0) | The passkey settings do not agree. See [Passkeys](signin.md#passkeys) |

## The page will not open or read

For the nodes and changes on the Network tab, and `activeledger config apply <id>`, see [Nodes and settings](neighbours.md#when-it-does-not-work).

| What you see | Cause and fix |
|---|---|
| `The dashboard agent cannot be reached. ...` | Nothing answered. Check that this device is online, that `activeagent` is running on the node's machine, and that the SSH tunnel or VPN you use is open |
| The header says *12 min old* (*Last read 12 min ago* up to 5.26.0) or *Not read*, and the sentence `The status cannot be read now.` | The page is open but its last reads failed, so what it shows is from then. The causes are the same as above. It tries again every 30 seconds |
| `Signed out on this page, but the agent did not confirm it` | The page is cleared, but the session on the node may stay open until it expires. Press **Refresh** to try again |
| `421 unknown host` | The page was opened with a `Host` the agent does not know. Over a tunnel to a local port other than 5265, add it: `"allowHosts": ["localhost:9443"]` |
| The sentence says "This browser has no key yet", or "This browser's key is not pinned at the node yet" | Make a key and run `owner-add`, as in [Pin your first owner key](enable.md#6-pin-your-first-owner-key). A different host name or port is a different browser origin, so a different key |
| `401 {"error":"unauthorised"}` | The key is not pinned, or the request is stale. A signature is valid for 60 seconds. Check the clocks of the browser's device and the node, and that the key hash the page shows is in `owner/owners.json` |
| `401`, with a signature for another agent | The page signed for a different agent id. You restored or copied the node folder. Delete `agent/agent-id` on the copy and press **Use this agent** |
| A warning with **Use this agent** | The agent's id changed since this browser last saw it. Press it only if you know why |
| `403 forbidden` | The request had an `Origin` other than the agent's own, or a body where none is allowed. From 5.15.0, also a request for which the owner's role is missing: for example, an update or approval route used by an owner without the `approve` role |
| `403 volatile data is not exposed on this node` | The request names volatile data. See [what is hidden](using.md#what-is-hidden-by-default) |
| `403 volatile data is not shown while the audit log's chain is broken` | The audit log's chain is broken. See below |
| `404 not one of this node's databases` | The Explorer asked for a database that is not in the node's public config |
| `409 the public config is from before the node's last start...` | The node was restarted and has not written the public config again, or is not running. Start the node |
| `404 this node's own entry was not found in its neighbourhood` | Copy our entry found no neighbourhood entry whose `host:port` is the node's `host`. See [Copy our entry](using.md#copy-our-entry) |
| `404 no public config; set dashboard.enabled in the node config` | `dashboard.enabled` is not `true` in the node's `config.json`, or the node has not been restarted since |
| `429 too many copies in a minute` | At most 10 copies of the entry a minute for each owner |
| `429` on Live | At most 8 viewers in all, at most 2 for one owner key, and at most 10 Live sessions started a minute for one owner. Close another tab, or wait |
| `503 audit log is busy` | Another process holds the audit lock. Only the agent should write that file; check that two agents are not running on it |
| Status says the node is down | The node's status could not be read, or the last good read is over 15 seconds old. Check the node, and that `node` in the agent config points at its API on loopback |
| Live says "Reconnecting…" | The line under the Live heading says why. See [Live stays on "Reconnecting…"](#live-stays-on-reconnecting) |

### The audit log's chain is broken

A banner at the top says "The audit log's chain is broken". Volatile data is not shown and, from 5.15.0, no change can be approved (HTTP 423). A config change that was approved but not applied ends, and has to be proposed again. On the host, run:

```bash
sudo -u al-agent activeagent audit-verify --config /etc/activeledger/agent.json
```

It names the file, line and sequence of each break. A break can mean a line was edited, a file was removed, or a segment was moved to an archive: see [Keeping it](security.md#size-and-keeping-it). Find out which before you carry on. If it was an archive move you did on purpose, the break at the first kept segment is expected.

### The page warns about the head going backwards

The page remembers the last head of the log it saw. A warning means the head went backwards, or the log starts from a different first entry: lines were removed from the end, or the agent's folder was restored from an older copy. Find out why, then press **Acknowledge**.

## The store cannot be read

**What you see.** The Store panel says `The store at 127.0.0.1:5259 refused the agent's connection (ECONNREFUSED)` (before this release: `connect ECONNREFUSED 127.0.0.1:5259` on every database), the Explorer says `The store cannot be read`, and Live keeps reconnecting. The node itself is up and commits transactions.

**Cause.** The agent reads the store on its own port, but nothing there accepts the agent's connection. Either:

- the store accepts only the node's own user: a firewall rule by user id (other users' connections get a reset, even on loopback), or the agent runs as another user in a container of its own that shares the node's network; or
- the store listens on another address or port than the agent tries (`db.selfhost.host` set to one address that is not loopback, a different `db.selfhost.port`, or a store run on its own elsewhere).

**Check**, on the node's machine:

```bash
# What listens on the store's port, and on which address
ss -ltnp | grep 5259
# Can the agent's user connect? (bash's /dev/tcp; use the address and port the message names)
sudo -u al-agent bash -c 'exec 3<>/dev/tcp/127.0.0.1/5259 && echo connected'
# The same as the node's user, for comparison
sudo -u <node user> bash -c 'exec 3<>/dev/tcp/127.0.0.1/5259 && echo connected'
```

In a container, run the connect test inside the agent's container (`docker exec <agent container> ...`) with its own user.

**Fix**, one of:

- **Read through the node** (for a store fenced to the node's user): set `"dashboard": { "enabled": true, "storeView": true }` in the node's config and `"storage": { "mode": "node" }` in the agent's config, then reload the node and restart the agent. See [Reading the store through the node](enable.md#reading-the-store-through-the-node). Live works in this mode by polling the node every 2 seconds.
- **Let the agent's user connect**, if your security rules allow it: for example, a firewall rule like `-p tcp --dport 5259 -m owner --uid-owner <agent uid> -j ACCEPT` before the rule that rejects everyone else. The store has no authentication, so anything allowed to connect can also write.
- After switching to node mode, the Store panel can say why the node refused: `came through a proxy` means the agent's `node` setting goes through a proxy (use the node's own loopback address, such as `http://127.0.0.1:5260`); `can be read or written by others`, `is a link` or `is not owned by the node's user` mean `owner/storeview.key` needs fixing (mode 0640, a plain file owned by the node's user; or delete it and reload the node to make a new one).
- **Point the agent at the store's address**: `"storage": { "host": "10.0.0.5", "port": 5259 }` in the agent's config, when the store listens on one address that is not loopback.

## Live stays on "Reconnecting…"

The line under the Live heading says why. The usual reasons:

| What the line says | Cause and fix |
|---|---|
| `The node's events cannot be read: the store at ... refused the agent's connection` | The agent cannot read the store's event stream. See [The store cannot be read](#the-store-cannot-be-read) |
| `Live updates use polling in node mode` (not a fault) | In node mode the agent asks the node for new rows every 2 seconds, so rows arrive in small batches. Nothing to fix |
| `The node's events cannot be read: the node does not give Live rows through its store view` | Node mode with a node from before this release: the node's view has no Live rows. Update the node to the same release as the agent. The Store panel and Explorer work meanwhile |
| `The node's events cannot be read: the node cannot read its store's events: ...` | Node mode: the node could not open its own store's event stream (the rest of the line says why, such as `the store answered 404`). The node tries again, waiting up to 30 seconds, while the agent asks. Check that the store is up and that the node's `db.url` reaches it |
| `The node's events cannot be read: the node's store view is off ...` (or another store view message) | Node mode: the same reasons as for the Store panel in node mode, above |
| `The connection to the agent dropped`, or `The stream ended` | Something between the browser and the agent closed the stream. Behind a proxy or CDN: turn buffering off (`proxy_buffering off` in nginx; the agent also sends `X-Accel-Buffering: no`), keep the read timeout above 15 seconds (the agent sends a blank line every 15 seconds), and do not compress or cache `/o/live`. A CDN that cuts idle connections at 100 seconds is fine. The stream is a plain long HTTP answer, not a WebSocket, so no WebSocket setting is needed. See [Live behind a proxy or CDN](remote.md#live-behind-a-proxy-or-cdn) |
| `Waiting (429)` | Too many Live viewers: at most 8 in all and 2 for one owner. Close another tab |

## The agent in a container of its own

The agent can run in its own container, as its own user, sharing the node container's network (so `127.0.0.1` is the node's loopback) and with the node's folder mounted read-only. Things that differ from a host install:

- **The store.** If the node's store is fenced to the node's user, use node mode: `"storage": { "mode": "node" }` in the agent and `"dashboard": { "storeView": true }` in the node. Without a fence, direct mode works over the shared network.
- **The group check.** The agent checks that its user is in the `al-agent` group. In a container whose user has no such group by name, but which can read `owner/` through its group id, start it with `--skip-group-check`. Leave the other checks on.
- **The proxy.** A proxy in another container reaches the agent through a small relay on the shared loopback, or by the agent listening on a private address (`allowPrivateBind`, with `tls` on). Put the address the agent sees the proxy connect from in `trustedProxies` (loopback only), and set `rpId` and `origins` to the public name, as in [Agent settings](remote.md#agent-settings).

An example agent config for this shape:

```json
{
  "enabled": true,
  "nodeDir": "/node",
  "node": "http://127.0.0.1:5260",
  "storage": { "mode": "node" },
  "rpId": "node.example",
  "origins": ["https://node.example"],
  "trustedProxies": ["127.0.0.1"],
  "allowFrom": ["203.0.113.0/24"]
}
```

A loopback relay in the agent's network, for a proxy that can only reach a port the relay listens on (here with `socat`):

```bash
socat TCP-LISTEN:8443,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:5265
```

The agent then sees every client as `127.0.0.1`, so the proxy must send `X-Forwarded-For` and `127.0.0.1` must be in `trustedProxies`.

## Where the agent writes its errors

The agent writes to its standard error: start refusals, TLS changes, and from this release a line when the store cannot be read, which names the address and the setting to change. That line is written at start and then at most once every five minutes while the store stays unreadable, with how many failures were not written, and once when it can read the store again. Read it with `journalctl -u activeagent` under systemd, or `docker logs <agent container>` in a container.

## HTTPS

| What you see | Cause and fix |
|---|---|
| `tls.hostnames must name at least one host name when tls is on`, `tls has unknown keys (...)`, `tls.hostnames entries must be lower-case DNS names...` | Fix the `tls` section. Names have no scheme, port or wildcard; IP addresses go in `addresses` |
| `the tls folder (...) is open to group or others` or `does not belong to the agent's user` | `agent/tls` must be a folder of `al-agent`, mode 0700. Remove it to let the agent make it again |
| `the key file (...) is readable or writable by group or others` | `"files"` mode: `chmod 600` the key, owned by `al-agent` |
| `tls file refused: ... is writable by group or others` or `belongs to another user` | A certificate file, or a folder above it up to `/`, is not root's or `al-agent`'s, or others can write it. Fix its owner or mode |
| `the key (...) does not match the certificate (...)`, `does not cover node.example`, `expired on ...` | The files do not belong together, or the certificate lacks a name in `hostnames` or `addresses`, or has expired. Install the right pair |
| `tls certificate refused, the one in use is kept` | New files failed a check after `SIGHUP` or a change. The agent keeps serving the previous certificate; the audit log has a `tls.certificate` entry with the reason |
| `systemd passed 2 sockets; the agent takes exactly one` | Give the `.socket` unit one `ListenStream=` |
| `the socket systemd passed is not a TCP socket`, or the socket's address is refused | Use `ListenStream=<private address>:443`, not a bare port (that listens on every interface) |
| The browser warns that the connection is not private, in `"local-ca"` mode | The device does not trust the CA yet, or trusts an older one. Install the CA (on iOS, also switch on full trust in **Certificate Trust Settings**), checking its fingerprint against `tls-info`. If the device already trusted this node's CA, look for a `tls.ca` entry in the audit log: a new CA means installing it again; none means something else is answering, so do not sign in |
| `NEW LOCAL CA for HTTPS` at start, or a `tls.ca` entry in the audit log | The agent made a new CA: the first start, the CA near its end, a name outside its constraints, a `ca.key` it could not use, `caKey: "discard"`, or `tls-rotate-ca`. Install the new CA on every device and remove the old one |
| `tls.caKey must be "keep" or "discard"`, `tls.caKey is used in local-ca mode only` | Fix the `tls` section |
| `tls-ca-export needs tls.mode "local-ca"`, `no local CA yet` | Set `"mode": "local-ca"` and start the agent once, so it makes the CA |
| `tls-ca-export` fails with `EEXIST` | It never writes over a file: choose another `--out` name or remove the old file |
| The browser warns that the connection is not private, in `"self-signed"` mode | Expected with `"self-signed"` (use it on a network you control only). Compare the SHA-256 fingerprint in the browser's own certificate details (not the one on the page) with `activeagent tls-info` before you go on |
| The browser warns again on a device that used to open the page | The certificate changed: renewed (30 days before expiry), or `hostnames` or `addresses` changed. Compare with `tls-info` and look for a `tls.certificate` entry in the audit log. If the fingerprints differ, do not sign in |
| `421 unknown host` over HTTPS | The name or port in the address bar is not in `tls.hostnames` or `tls.addresses` on the port the agent listens on |
| `403 forbidden` on sign-in over HTTPS | The page's origin is not `https://` on a configured name and port. Open the page by a name in `tls.hostnames` |
| Passkeys are not offered on an IP address | Passkeys need a host name. Open the page by its name |
| A browser refuses `https://...` for a year after you left `"files"` | `"files"` mode sends HSTS. Keep a trusted certificate on that name, or use another name |

## Sign-in and approvals

| What you see | Cause and fix |
|---|---|
| The page offers a browser key only | `rpId` and `origins` are not set. Over a tunnel: `"rpId": "localhost"` and `"origins": ["http://localhost:5265"]` |
| Sign-in is refused after a few tries | The rate limit: 10 a minute for an address, and 20 failures in an hour refuses the address for that hour (for everyone behind a shared address). Wait, restart the agent to clear the counts, or fix the proxy so the agent sees the client's address (`trustedProxies`) |
| Status shows a **Proxy** tile, "Not in trustedProxies" | A proxy on the same machine forwards requests (`X-Forwarded-For`, `Forwarded` or `X-Real-IP` from loopback) but `trustedProxies` is empty, so every client behind it counts as the proxy's one address for sign-in and request limits, and one client's failed sign-ins can refuse the rest. Add the proxy's loopback address, for example `"trustedProxies": ["127.0.0.1"]`, and restart the agent. The agent also says so once on stderr and in the audit log (`proxy.undeclared`) |
| `Claim this node` is not offered | The claim is open only while `claimHash` is set, no passkey owner exists, the secret has not been used, and `agent/claim.used` is absent. If the owners were lost (`passkeys.json` deleted), set a new `claimHash` and run `activeagent claim-reset` as the agent's user; see [Signing in](signin.md) |
| The claim failed after the secret was accepted, and now the page says the owners were lost (`ownersLost`) | The first owner could not be written to `passkeys.json` (a full disk, a lock held too long). The agent removes `agent/claim.used` again when that write fails, so normally the claim stays open; if the marker is still there (the agent stopped in between), set a new `claimHash` and run `sudo -u al-agent activeagent claim-reset --config <agent config>`, then claim again with the new secret |
| `503` busy, try again | Another writer (`activeagent owner-confirm`, `claim-reset`) held `passkeys.json` at that moment. Try again |
| `401 sign in with a passkey first` | Approval and update routes need a passkey session, not an owner key |
| `403 this owner does not have the approve role` | The owner was invited with `read` only |
| Refused with `409` and a time | The action is outside every action window. The time is the next opening. Wait, or use [break-glass](signin.md#break-glass) |
| An approval says it is not accepted any more | Approvals are used once and expire five minutes after the first grant. Begin a new one |
| A second owner is needed | `approvalThresholds` (agent) or `approvals.thresholds` (updater) names more than one. Another owner with the `approve` role must approve. After the last grant, wait `approvalCancelSeconds` |
| An action needs more approvers than the node has | The threshold is higher than the number of owners with `approve`. Lower it, or invite another owner |

## The updater

The updater's refusals have a code. They show in the Updates tab, in the updater's log, and in the agent's audit log as `update.step`.

| Code | Cause and fix |
|---|---|
| `HALTED` | An earlier run could not finish or roll back. Check the node, then `activeupdate clear-halt` on the host: see [A halted updater](updates.md#a-halted-updater) |
| `CLOCK` | The host's clock ran ahead and was set right. Wait until real time passes the highest time the updater saw, or run `activeupdate clear-clock` |
| `BUSY` | Another update is running, or holds the run lock |
| `DOWNGRADE` | The release is not newer than what is installed, or the installed version is unknown or not `x.y.z`. On a fresh host list the component in `firstInstall`, then remove it after |
| `BELOW_MINIMUM` | The release is below `catalog.minVersions` |
| `BUILD` | The release needs a higher `build` than the node runs, or return to previous would go to a release that cannot run at this build. A build raise is its own action, and is never done by the updater |
| `NO_PREVIOUS` | There is no earlier release recorded for the component |
| `NOT_IN_CATALOG` | The approved component, version, target and hash are not in the signed catalog |
| `WRONG_TARGET` | The entry is for another platform than the config's `target` |
| `REVOKED` | The release is in the catalog's `revoked` list |
| `EXPIRED`, `NOT_YET` | The entry is outside its `validFrom` and `validUntil`, or the catalog has expired or is not yet valid |
| `SEQUENCE` | The catalog's sequence is lower than one already seen, or the same sequence with other content. Publish a catalog with a higher sequence |
| `SIGNATURE` | A catalog signature, or an operator attestation, does not verify. Check a catalog with `activeupdate catalog-verify` |
| `THRESHOLD` | A catalog has fewer valid signatures from pinned signers than `catalog.threshold`, or an approval has fewer verified owners than `approvals.thresholds` needs. Only credentials pinned in `approvals.approvers` count |
| `REPLAY`, `MISMATCH`, `CANCEL_WINDOW` | The approval was used already, differs from what the updater would run, or is still inside its cancel window. A used approval for a release that is now installed is refused as `DOWNGRADE` first: the catalog entry is checked before the approval |
| `URL_CHECKSUM` | A release link's `#sha256=` is not the hash of an entry in the signed catalog. A link that is not in the catalog is never accepted |
| `OUTSIDE_WINDOW`, `OUTSIDE_SLOT` | The action window, or this node's slot in the roll, is closed. Try in the window, or use break-glass (not for a slot) |
| `NOT_APPROVED` | The approval is not in the approved state |
| `TOO_LATE` | A cancel came after the update reached apply. It finishes, or rolls back, on its own |
| `HEALTH_FAILED`, `APPLY_FAILED` | The new release did not come up, and the node was switched back. See the updater's log for the step |
| `ROLLBACK_FAILED` | The node could not be switched back. The run is `halted` |
| `FULL` (503) | The updater's nonce store is full or the disk is. Free space, and check `stateDir` |
| `UNAUTHORISED` | An updater on a port needs the secret as a bearer token: check `updaterSecretFile` |
| `INTEGRITY` | The downloaded tarball's sha512 is not the catalog entry's `integrity`. The run ends `refused` at stage, with nothing changed. Check the entry against `npm view <package>@<version> dist.integrity`, and that `registry` is the registry the catalog was made for |
| `INSTALL` | `npm ci` failed in the new folder; the updater's log has the end of npm's output. `no npm-shrinkwrap.json`: the release does not ship one and cannot be installed by the updater. `does not resolve to`: a dependency in the shrinkwrap names another registry than `registry`; for an engine release naming `https://codeload.github.com/...`, add `"registryExtraHosts": ["codeload.github.com"]` to the config. `EINTEGRITY` on a codeload.github.com URL: GitHub's archive of that commit no longer has the bytes the shrinkwrap pinned; nothing changed on the node, and the release holder must make the shrinkwrap again. `self-signed certificate` or `unable to get local issuer`: the `npmrc` needs `cafile=` for a private registry's CA (`registryCa` is not read by npm). `double-loading config`: an older updater gave npm the `npmrc` as both user and global config, which npm 11 refuses; update the updater |

### Updates says no updater is set up

The Updates tab says `No updater is set up for this node` when the agent's config has no `updater`. That is the normal state without the updater: install releases on the machine as before. To approve updates from the dashboard, install and configure the updater: see [Updates](updates.md#install-the-updater).

### The updater will not start

It checks its config before it starts, and prints the reason:

| Message | Fix |
|---|---|
| `the updater must not run as root` | Run it as the node's user |
| `approvals.approvers must pin at least one credential ...` | Run `activeupdate approver-add` and add the line to the config. If it answers `no credential <id>`, the agent has not written the passkey copy since that passkey was registered: an older agent wrote it only when it started, so restart the agent once |
| `catalog.minVersions.engine must be x.y.z` | Every npm component needs a pinned minimum |
| `node.log and at least one health.logFailCodes entry are required` | The health gate reads the node's log |
| `node.logFormat must be "json" ...` | Set `log.format` `"json"` and `log.file` in the node's config, `node.log` to that file and `node.logFormat` to `"json"` |
| `node.pidFile is required` | Set `node.pidFile`, or set `health.ownerCheck` to `false` and accept the weaker check |
| `target is required`, `nodeId is required` | Both must be set |
| `tcpSecret (32 characters or more) is required when no socket is set` | An updater on a port needs a secret. The Unix socket is recommended instead |
| `registry must be https`, `catalog.url must be https` | Only HTTPS |
| `registryExtraHosts must be a list of host names ...` | Host names only: `["codeload.github.com"]`, no `https://`, port or `*` |
| Health gate never sees a code you listed | `node.log` must be the engine's JSON log file (`log.format` `"json"`, `log.file` in the node's config); text lines and lines a contract writes are not read |
| A file or folder reported as unsafe | The config, `npmrc`, profile, catalog file, CA file or a handler, or a folder above it, is writable by the updater's user, or is not owned by root. Fix the owner and mode, as root |

## On a phone

- The views are along the bottom of the screen; **Refresh** is the round arrow at the top right, and the **⋮** menu holds the theme and **Sign out**. *From the release after 5.27.0* the bar has Status, Graphs, Live and **Menu**, and **Menu** has the other views, the theme and **Sign out**; the **⋮** menu is there only before you sign in.
- A long table (connections, owners) shows each row as a block of labelled lines. *From the release after 5.26.0* an entry of the audit log has its action and result on the first line, then the detail, then the owner and the time.
- Passkeys need the page on `https` with a real host name (or this machine's own address). Add the page to the home screen to keep it one tap away.
