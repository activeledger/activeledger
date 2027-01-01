<img src="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23.png" alt="Activeledger" width="300"/>

# Activeagent

The node dashboard for [Activeledger](https://activeledger.github.io/activeledger/): a small program that runs next to
a node and serves a web page for the node's owners. Open it on a desktop, a tablet or a phone to see whether the node
is healthy, what it is doing and what it holds, without a shell on the host.

![The Status page, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/status-desktop-dark.png)

## What it shows

- **Status**: changes waiting for approval, up or down, version and build, role, the other nodes, store sizes, memory,
  disk, restarts and a log summary.
- **Graphs**: the last hour or 24 hours of transactions, transactions in flight, nodes home, database size, CPU load,
  memory and free disk. Status has the key ones.
- **Live**: what the node writes as it happens, grouped by transaction.
- **Explorer**: a read-only view of the node's own databases.
- **Network**: the node's config, its neighbourhood entry to add it to another node, the other nodes and a few settings,
  and the changes owners propose and approve. A person on the host applies them with `activeledger config apply`; see
  "Config changes" below.
- **Updates**: the running and offered releases and the steps of an update, when the updater
  ([`@activeledger/activeupdate`](https://www.npmjs.com/package/@activeledger/activeupdate)) is installed.
- **Owners**: the owners with their roles, passkeys and invites, and the audit log.

![The Graphs page over 24 hours, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/graphs-desktop-dark.png)

## Why it is a separate program

The node holds the key that makes it a member of its network. A page anyone can open in a browser should not sit in
the same process as that key. So the agent runs as its own user (`al-agent`), never as root and with no capabilities,
and it refuses to start if it can read the node's `.identity` or `config.json`. The node writes the few fields it needs
into a reduced file, `owner/config.public.json`. The agent has no route that writes to the node or its databases. If
the agent is off, stopped or broken, the node carries on.

## Quick start

The easiest way is the [install wizard](https://activeledger.github.io/activeledger/dashboard/install/): a page that
runs only in your browser, asks about your node and gives you one command for a Linux host with systemd. By hand:

1. In the node's `config.json`: `"dashboard": { "enabled": true }`, then restart the node.
2. Install the agent: `npm install -g @activeledger/activeagent` (Node.js 24 or later).
3. Make the `al-agent` user and folders and write `agent.json` with `"enabled": true`, as
   [Turn it on](https://activeledger.github.io/activeledger/dashboard/enable/) shows.
4. Start it: `sudo -u al-agent activeagent --config <node folder>/agent.json`.
5. Reach it with `ssh -L 5265:127.0.0.1:5265 <host>` and open `http://localhost:5265/`, or turn on HTTPS with a local
   CA ([Reaching it from another device](https://activeledger.github.io/activeledger/dashboard/remote/)).

## Signing in

- **Passkeys.** The first owner claims the node with a one-time claim code (only its hash is stored) and creates a
  passkey. More owners join by an invite link another owner approves, each with roles: view, entry, update, config,
  approve, owners (see "Roles" below). Sessions end after 15 minutes idle or 8 hours.
- **Browser key.** Or the page makes a key in the browser and you pin it on the host with `activeagent owner-add`.
- **Approvals.** Every action that changes something (an invite, a config change, an update, a rollback) needs
  a fresh passkey assertion made for that action alone. You can require two owners, and limit actions to set hours.

![Approving an update on an iPad, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/approve-update-ipad-dark.png)

## HTTPS with a local CA

With `"tls": { "mode": "local-ca", "hostnames": ["node.lan"] }` the agent makes its own certificate authority, limited
by name constraints to the node's names and addresses, and signs its certificate with it. You trust the CA once on each
device (`activeagent tls-ca-export`, and check its fingerprint with `activeagent tls-info`), and the page opens with no
warning. No domain, proxy or other program is needed. A certificate you already have (`"files"`) or a TLS reverse proxy
also work.

## Security notes

- Off unless `enabled` is `true`, and it listens on loopback unless you allow a private address with TLS on. It never
  listens on every interface.
- Every request is signed by a pinned owner key or sent in a passkey session, and written to a hash-chained,
  append-only audit log (`activeagent audit-verify` checks it).
- Secrets are never read or shown: the node's key, the admin token, store credentials, client addresses, and volatile
  data unless the node sets `dashboard.exposeVolatile`.
- The passkey sign-in code has had one independent review, but no outside security review yet. Until it has had one, keep the page on a private
  network or behind an SSH tunnel, set `allowFrom`, and do not put it on a public address.
- A phone's passkey prompt does not show what is being approved; check the component, version and hash in the page.
- The iPad, iPhone, Android, macOS and Windows CA install steps are written but untested.

Read [What it can and cannot do](https://activeledger.github.io/activeledger/dashboard/security/) before you give
anyone an owner key.

# Reference

The rest of this page is the full reference: every setting, route, limit and audit entry. The
[dashboard guide](https://activeledger.github.io/activeledger/dashboard/) covers the same ground step by step. The design
is `docs/design/node-owner-dashboard.md` in the Activeledger repository.

## Requirements

- Node.js 24 or later. The agent uses Node's built-in HTTP server and no native module.

## Running it

At the node, in the node's folder:

```
activeagent [start] [--config agent.json] [--skip-identity-check] [--skip-config-check] [--skip-group-check]
activeagent owner-add --label <name> --pem <public key PEM file> [--type ed25519] [--node-dir <dir> | --owners <path>/owners.json]
activeagent key-hash <public key PEM file>
activeagent owner-confirm <label> [--key-hash <hash>] [--config agent.json]
activeagent approver-pin --passkeys <the agent's passkey copy> --credential <credential id> [--label <name>]
activeagent claim-reset [--config agent.json]
activeagent audit-verify
activeagent tls-info
activeagent tls-ca-export [--format pem|der|mobileconfig] [--out file]
activeagent tls-rotate-ca
```

`agent.json` in the node folder, owned by root with group `al-agent`, mode 0640 (the agent refuses to start if its user can write it; every field optional; these are the defaults):

```json
{
  "enabled": false,
  "name": "",
  "host": "127.0.0.1",
  "port": 5265,
  "allowPrivateBind": false,
  "allowHosts": [],
  "nodeDir": ".",
  "node": "http://127.0.0.1:5260",
  "storage": { "mode": "direct", "host": "", "port": 0 },
  "publicConfig": "owner/config.public.json",
  "owners": "owner/owners.json",
  "identity": ".identity",
  "nodeConfig": "config.json",
  "audit": "agent/audit.jsonl",
  "log": null,
  "logTailBytes": 262144,
  "windowSeconds": 60,
  "acceptSignatureV1": false,
  "group": "al-agent",
  "rpId": "",
  "origins": [],
  "trustedProxies": [],
  "allowFrom": [],
  "actionWindows": null,
  "actionWindowsBreakGlass": "break-glass.json",
  "approvalThresholds": {},
  "approvalCancelSeconds": 60,
  "enableTestNoop": false,
  "claimHash": "",
  "passkeys": "agent/passkeys.json",
  "updater": "",
  "updaterPasskeys": "agent-share/passkeys.json",
  "configChanges": "",
  "updaterTimeoutMs": 10000,
  "updaterSecretFile": "",
  "tls": { "mode": "off", "hostnames": [], "addresses": [], "certFile": "", "keyFile": "", "dir": "agent/tls", "caKey": "keep" },
  "maxConnections": 1024,
  "maxConnectionsPerAddress": 32,
  "localConnections": 32,
  "ipv6PrefixBits": 64,
  "ipv6AggregateBits": 48,
  "maxConnectionsPerAggregate": 128,
  "maxRequestsPerSocket": 100,
  "connectionLifetimeSeconds": 60,
  "sessionConnectionLifetimeSeconds": 900,
  "requestsPerSecond": 20,
  "requestBurst": 40,
  "signatureChecksPerSecond": 500,
  "signatureChecksPerKeyPerSecond": 50,
  "auditWarnBytes": 268435456
}
```

The passkey, proxy and window keys are described under "Passkeys, sessions and approvals". The agent refuses to start when any of them cannot be read.

- The agent listens on loopback. A private address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) needs `allowPrivateBind: true` and `tls` on. It never listens on every interface.
- `name` is what the page calls this node: at most 64 letters, digits, spaces, dots, dashes or underscores; "" for the host's name. `GET /o/auth/state` and the sign-in page give a `name` set here to anyone who can connect; the host's name only to a signed-in owner.
- `port` must be a number from 1 to 65535.
- `allowHosts` must be an array of strings (a single string is refused).
- `node` must be a loopback URL.
- It answers only requests whose `Host` is its own address, `localhost`, `127.0.0.1` or `[::1]` on its port, or one listed in `allowHosts`.
- `listen()` refuses to start unless `enabled` is true, whoever calls it.
- `maxConnections` (1 to 10000) caps the connections held at once; `maxConnectionsPerAddress` (1 to `maxConnections`) caps them, TLS handshakes included, for one socket address, and a new one past either cap is closed at once. Once the general places (`maxConnections` - `localConnections`) are full, `localConnections` (default 32, below `maxConnections`) are used only by loopback and trusted proxies. An address with a live session may hold four times `maxConnectionsPerAddress` of its prefix's count; it stops counting when the session ends. Loopback and trusted proxies are bounded by the general and local places, not per address. `ipv6PrefixBits` (32 to 128, default 64): an IPv6 client is counted by that prefix, here and in the sign-in limits; IPv4 (and IPv4-mapped IPv6) by the whole address. Headers must arrive in 5 s, the request in 10 s, a TLS handshake in 10 s.
- IPv6 clients are also counted by their `ipv6AggregateBits` prefix (48, from 16 to `ipv6PrefixBits`), at most `maxConnectionsPerAggregate` (128) connections each, except exact addresses with a live passkey session, loopback and trusted proxies. A connection answers at most `maxRequestsPerSocket` (100) requests, and is closed after `connectionLifetimeSeconds` (60, from 5 to 3600) once its request in hand is answered, or `sessionConnectionLifetimeSeconds` (900) for an exact address with a live passkey session; a Live stream is exempt and ends by its own limits.
- Before a signature or session is checked, each client address (an IPv6 client by its prefix) takes a token from a bucket of `requestBurst` (40) refilled at `requestsPerSecond` (20); an empty bucket is answered 429 and counted as a `request rate` refusal. An IPv6 client also takes from its `ipv6AggregateBits` prefix's bucket (four times as large). Loopback, trusted proxies and exact addresses with a live passkey session have their own table. A refused request creates no bucket; only refilled buckets are dropped (counted as `bucketsEvicted` in `refused.summary`), and while 4096 are in use a new source shares one of 64 buckets chosen by its /48. Only requests that pass the cheap checks reach a signature check: one caller prefix has 5 failed checks a key a second, a pinned key has `signatureChecksPerKeyPerSecond` (50) of which 10 are kept for known callers and addresses that signed for it in the last hour, and all keys `signatureChecksPerSecond` (500) (503 past these). Against a flood, including one from many addresses, the agent keeps owners already signed in, known addresses and loopback working, keeps its memory, disk and CPU bounded, and records what it can (in full up to its budgets, then in summaries). It cannot promise that a brand-new address can sign in during a large distributed attack: new addresses share budgets with the attackers. For a node reachable from the internet, `allowFrom`, or a front proxy or firewall that limits who can connect, is the real control; these limits are a backstop behind it. A timestamp outside the window, or a key and time already used, is refused before the signature is checked.

### Reaching it over SSH

```
ssh -L 5265:127.0.0.1:5265 <host>
```

then open `http://localhost:5265/`. Forwarding to another local port (`-L 9443:127.0.0.1:5265`) needs `"allowHosts": ["localhost:9443"]`, as the page signs the Host it was opened on.

The signing key and the audit head the page keeps belong to the page's origin (scheme, host and port) in that browser, stored under the agent's id. Give each node its own hostname, such as `nodea.localhost:9443` and `nodeb.localhost:9444` (browsers resolve `*.localhost` to loopback), and list it in that node's `allowHosts`, so each node's page has its own origin. A different hostname or port is a different key to pin.

### Users and files

The agent runs as its own user, `al-agent`, and checks this at start. It refuses to start when:

- it runs as root;
- it can read the node's identity file (`identity`) or `config.json` (`nodeConfig`);
- it is not in the `group` named in its config (default `al-agent`; `""` skips this);
- it holds any capability (`CapPrm`, `CapEff` or `CapAmb` in `/proc/self/status`; the bounding set is not read). On Linux a status that cannot be read is a refusal; on other platforms this check is skipped;
- it can write its own config file or the folder holding it (wherever `--config` points);
- it can write the owners file, any folder from its own up to `/` (a sticky folder owned by another user does not count as writable);
- the owner folder is not found;
- the node's identity file or `config.json` is not found at `identity` or `nodeConfig` (relative to `nodeDir`), so a wrong `nodeDir` does not pass; the `--skip-identity-check` and `--skip-config-check` flags skip those checks for a node that has no such file, and `--skip-group-check` the group check (an empty `identity`, `nodeConfig` or `group` in the config file is ignored); `identity` and `nodeConfig` must name files inside the node folder;
- the public config exists and it cannot read it.

Set the files up as:

| Path | Owner | Group | Mode | The agent |
|---|---|---|---|---|
| `owner/` | node user | `al-agent` | 2750 (setgid) | reads |
| `owner/config.public.json` | node user | `al-agent` | 0640 | reads |
| `owner/config.addresses.json` | node user | `al-agent` | 0640 | reads |
| `owner/owners.json` | node user | `al-agent` | 0640 | reads |
| `agent/` | `al-agent` | `al-agent` | 0700 | writes the audit log, `passkeys.json` and `history.json`, the readings for the graphs (0600) |
| `.identity`, `config.json` | node user | node group | 0600 / 0640 | cannot read |

`owner/` is setgid (2750) so the files the node writes into it, by a temporary file and a rename, keep the group `al-agent`.

Run `sudo -u <node user> activeagent owner-add --node-dir <node folder> ...`. It refuses to run as root, does not read the agent config, and uses `<node folder>/owner/owners.json` (or the file named by `--owners`, which must be called `owners.json`). It reads and writes the owners file only through plain files (no links, no FIFO, 1 MiB at most; at most 64 owners, labels cut to 64 characters). It writes the owners file only (a temporary file with a random name, created new and never through a link) and does not touch `agent/`. The agent reads the owners file every 2 s (on a timer, and at a request if the last read is older) and enters each key added or removed in its audit log, with the key in the entry's `subject` (`{label, keyHash}`) and at most 128 changes per read.

In the node's `config.json`, the node writes the public config the agent reads only with:

```json
"dashboard": { "enabled": true, "exposeVolatile": false }
```

### Store access

`storage.mode` `"direct"` (the default) reads the store on its own port: `storage.host`/`storage.port` when set, otherwise `db.selfhost.port` from the public config on 127.0.0.1, or on `db.selfhost.host` when the store listens on one other address. A failed read is reported once for all databases, naming the address tried and what to set, and written to stderr at most every 5 minutes.

`storage.mode` `"node"` reads through the node's read-only store view (`GET /a/storeview/...` on the node API, loopback only, off unless the node config sets `dashboard.storeView: true`), for a store fenced to the node's user. Requests are HMAC-signed with `owner/storeview.key`, which the node writes (0640), bound to a time, a one-time nonce and the node's API port; the node signs each answer back and the agent refuses an answer it did not sign. The node refuses requests with proxy headers or the PROXY protocol, so `node` must be the node's own loopback address. The view returns documents unredacted (the agent redacts), so the key file is an owner credential: the node keeps it 0640, does not use a link or another user's file, and gives it `dashboard.storeViewGroup` when set; delete it and reload the node to change it. Live polls in this mode: the agent asks for `GET /a/storeview/<events db>/_live?since=<cursor>` every 2 s (at once again while the node says it holds more), and the node answers from the last 1,000 rows of its own store's event stream, which it reads while asked and closes 30 s after the last ask, reduced to the labels, stream names and votes Live shows. Design: `docs/design/2026-12-22-node-store-view.md`.

## Owner keys

Every `/o/*` request is signed by an owner key pinned in `owner/owners.json` (`{label, keyHash, type, publicPem, roles}`), with a bound request signature (`ActiveCrypto.signBoundRequest`): key hash, timestamp, method, Host, path with query, the body's sha256, and the agent id. Headers: `x-owner-key`, `x-owner-timestamp`, `x-owner-request-signature`, and `x-owner-signature-version: 2`.

- The agent id is 16 random bytes in hex, made at the first start and kept in `agent/agent-id` (next to the audit log). It is not secret. `GET /o/hello` answers it unsigned, `{agentId, time, version}` (the agent package version, which the updater checks after an agent update), and is not written to the audit log; every `/o/*` answer carries it in `x-agent-id`. A request signed for another agent id is refused with 401. Delete `agent/agent-id` after cloning or restoring a node folder, so the copy makes an id of its own and two nodes do not share one.
- Version 2 (what the page sends) signs `bound-request-v2` and then each field as its UTF-8 byte length, `:` and the field, one per line; the agent id is the last field (`audience` in `RequestBinding`). Version 1 (the fields joined with `:`, as hybrids sign) does not carry the agent id and is accepted only when `"acceptSignatureV1": true` is set in the agent config (default false; a version 1 signature is not bound to one agent, so a signature made for one agent is valid at another that pins the same key, and the agent logs a warning at start when the option is on); any other version is refused. Each audit entry made for an owner records its `sigVersion`.
- `/o/*` requests carry no body (one with a body gets 413), apart from the passkey and approval `POST` routes. `OPTIONS` gets 204 with no CORS headers. A request with an `Origin` other than the agent's own gets 403 and is not written to the audit log.
- Headers must arrive within 5 s and the whole request within 10 s.

- A signature is valid for 60 seconds and accepted once (`key:timestamp`).
- A timestamp from before the agent started is refused.
- A request that is not signed by a pinned key gets `401 {"error":"unauthorised"}`.

The page makes an Ed25519 key in the browser (WebCrypto, not extractable) and shows its public key and hash. Pin it at the node with `activeagent owner-add`.

## Passkeys, sessions and approvals

Passkey sign-in is on when the agent config sets `rpId` (the public host name the page is reached on) and `origins` (the page's origins, such as `"https://node.example"`). Each origin must be `https` (`http` only on `localhost`), on the `rpId` or a name under it, and its host is answered as a `Host` value. Over an SSH tunnel, `"rpId": "localhost"` with `"origins": ["http://localhost:5265"]` works without a certificate, as browsers treat `localhost` as secure. Without them the `/o/auth/*` routes answer 404 and the page offers the browser key only.

> **Not for a public address until the login code has had its own security review.** Until then keep the proxy on a private network, or reach the agent through an SSH tunnel. The proxy setup below is what that review covers.

### Passkeys

- Verified with node's own `crypto` (no other library): a CBOR decoder for what WebAuthn uses, authenticator data (rp id hash, flags, signature counter, attested credential data), and COSE keys ES256 (P-256), EdDSA (Ed25519) and RS256 (a 2048 to 4096-bit modulus and an odd exponent of at least 3).
- Synced passkeys are accepted: the backup-eligible and backed-up flags are recorded (`backupEligible`, `backedUp`) but not required either way. A synced passkey can be used from every device signed in to the same platform account (an Apple, Google or password-manager account), so that account's security is part of the owner's.
- Attestation `none` only; any other format is refused (the page asks for `none`).
- Client data must have the right `type`, the challenge issued, an origin in `origins`, and no cross-origin flag.
- User presence and user verification are required on every registration and assertion.
- The signature counter must rise unless the stored and new counters are both 0.
- Challenges are random, held by the agent, used once, and expire in 60 s.
- Passkey owners are kept in `agent/passkeys.json`, written by the agent (0600, a new file renamed over the old; `owner-confirm` on the host also writes it, the same way; both take `agent/passkeys.json.lock` (created exclusively, with the writer's pid and time; a lock whose pid is gone or older than 30 s is taken over) and read the file again under it, so neither overwrites the other's change): label, key hash, user handle, roles, `invitedBy` (the key hash of the owner who began the invite; null for the claim), `confirmedAt` (see "Adding owners"), and per passkey its credential id, public key (SPKI), algorithm, counter, backup flags, created and last used. The agent reads it again whenever it changes, enters each owner added or removed as `owner.add` / `owner.remove`, and ends the sessions of an owner removed from it. To remove a passkey owner, stop the agent, take the owner out of the file, and start it again.

### Sessions

- A sign-in sets one cookie, `__Host-al-session`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`. Its value is 32 random bytes; the agent keeps only its sha256, bound to the passkey that signed in. Sessions are held in memory, so a restart signs everyone out.
- A session ends after 15 minutes without the owner's own use and 8 hours after sign-in, and at once when its owner or passkey is removed. Each end is written as `session.end` with the reason.
- Own use is a `POST`, or a `GET` (including `/o/auth/state`) with `x-owner-activity: 1`, which the page sends on the next request after a click, key or touch, at most every 30 s. The page's 30 s refreshes and a Live stream renew what it shows but do not move the idle end; `/o/auth/state` reports it as `session.idleEndsAt`.
- Read routes accept a session or an owner-signed request. Passkey owners get every role at the claim; invited owners get `read` and the roles the invite names (see "Roles").
- Sign-in routes, all `POST`: `/o/auth/login/begin` and `/finish`, `/o/auth/claim/begin` and `/finish`, `/o/auth/invite/begin` and `/finish` (no session needed), and `/o/auth/logout`.
- `POST` routes need a JSON body of at most 64 KiB with a `Content-Length`, `Content-Type: application/json`, and an `Origin` header naming this agent.
- Sign-in, claim and invite requests are limited per client address: 10 begins and 10 finishes a minute each; finishes only also count towards 120 a minute from all addresses (counting only those within each address's own 10), and loopback, trusted proxies and exact addresses with a live passkey session have a separate 120, so begins and other addresses cannot lock a known owner out. Begins from all other addresses together are capped at 240 a minute and may hold at most 512 of the 1024 challenges in progress, so known sources always have the rest. Failures are tracked for at most 4096 addresses (when full, the entry with the fewest failures, oldest first, makes room, counted as `failuresEvicted` in `refused.summary`; an address at its limit is never dropped) (how fast new ones arrive is bounded by the shared budgets above). A full table never refuses an address, and an address with 20 failures in an hour is refused for the rest of the hour. Failures are written as `login.failed`, `claim.failed` or `invite.failed` (within the audit budget below: one naming a real owner within that owner's own allowance; what is not written in full is in the minute's `refused.summary`) with `client: {address, newAddress}`; `newAddress` is true when no owner has signed in from that address in the last 90 days (for reading only: it gives no extra allowance). `login.ok`, `logout` and `session.end` are written too.
- The client address is the socket's, or, when the socket is one of `trustedProxies` (loopback addresses only), the right-most `X-Forwarded-For` entry that is not a trusted proxy.
- `allowFrom` (host config only), when set, lists the client addresses and ranges (`203.0.113.0/24`, `2001:db8::/32`) the agent answers; any other connection is closed before anything is read. It is the main control on any address others can reach: the per-address sign-in limits also lock out an owner who shares an address (carrier NAT, a VPN exit) with someone who fails 20 times.

### Claiming the node

The install step makes a one-time claim code, gives it to the owner, and writes only its sha256 into the agent config as `claimHash`. The page then shows "Claim this node": the owner enters the code and a device name and creates a passkey, which becomes the first owner (every role). The claim is open only while `claimHash` is set, no passkey owner exists, and that hash has not been used; once used it is recorded in `agent/claim.used` (the agent cannot write its own config), so the secret never works again. Remove `claimHash` from the config at the next edit.

### Adding owners

An owner with the `owners` role begins `owner.invite` with the new owner's label as the target, `params.roles` (any of the roles below; `read` is always added; `["read"]` by default) and `params.hours` (1 to 24, default 8). Running the approved invite returns a one-time code, valid that long and shown once; only its sha256 is kept, in memory, and compared in constant time. The page shows it as a link, `https://<origin>/#invite=<code>` (the fragment is not sent to the agent, and the page takes it out of the address bar), and as text. The new owner opens the link, or chooses "I have an invite code", and creates a passkey. `GET /o/owners` lists open invites without their codes; `POST /o/owners/invite/revoke {id}` ends one (`invite.revoke`).

One owner must not be able to make a second approver and then act as two people:

- An invite that gives `approve` needs as many owners as the highest threshold in `approvalThresholds` (2 when `actionWindows` is set, for break-glass), but never more than the number of different people with `approve` the node has. A node with one owner can therefore still add a second approver.
- An invited owner counts as the owner who began its invite (followed back to the claimed owner) until the host confirms it as another person. Until then it can sign in, read and sign approvals, but its grant does not add a person towards a threshold or break-glass, and it does not count when the agent checks whether the node has enough approvers.
- The host confirms with `sudo -u al-agent activeagent owner-confirm <label> --config <agent config>` (as the agent's user, never as root; `--key-hash` when two owners share a label). It sets `confirmedAt` in `agent/passkeys.json`; the running agent reads it within 2 s and writes `owner.confirm` to its audit log. Confirm only after checking, outside the dashboard, that the new owner is the person you meant.
- The claim leaves `agent/claim.used` (the claim hash and time), written before the first owner is stored. While it is there the claim stays closed, even if `passkeys.json` is deleted: a node with the marker and no passkey owner shows `ownersLost` and cannot be claimed with the old secret. To recover, put the sha256 of a NEW claim code in `claimHash` and run `sudo -u al-agent activeagent claim-reset --config <agent config>` as the agent's user (never as root). It refuses while any owner is stored and refuses the old hash; it removes the marker and leaves `agent/claim.reset`, which the agent enters in its audit log as `claim.reset` at its next start.
- The updater's own count is separate: it counts only credentials pinned in its root-owned config (`approvals.approvers`), which is already a host step.

### Roles

Each owner has roles; the agent checks them on every route, for a session and a signed request alike. A route the owner's roles do not allow answers `403 {"error": "this owner does not have the <role> role", "permission": [...]}` and writes `permission.denied` to the audit log (the first of an owner, route and reason in a minute, then the count of repeats, as volatile refusals are).

| Role | Allows |
|---|---|
| `read` | every `GET /o/*` read except the three below; every owner has it |
| `entry` | `GET /o/entry` |
| `update` | `/o/updates/*`; beginning, running and cancelling `update` and `rollback` approvals |
| `config` | `GET /o/neighbours`, `POST /o/config/propose` and `/o/config/cancel`; beginning and cancelling `config.change`. Given by the claim and by `owner.roles` |
| `approve` | granting approvals (joining with `{id}`), `test-noop`; the only role counted towards a threshold, together with `config` for `config.change` |
| `owners` | `GET /o/owners`, `POST /o/owners/invite/revoke`; beginning, running and cancelling `owner.invite`, `owner.remove` and `owner.roles` |

An owner without `approve` who begins an action signs it; the grant is kept but counts for no one. `agent/passkeys.json` and `owner/owners.json` carry `"rolesVersion": 2`; a file without it is read with the rights its roles had before (`read` gives `read` and `entry`; `approve` also gives `update` and `owners`), and the agent writes the full roles back at its next write. See `docs/guide/dashboard/owners.md`.

### Step-up approvals

Every state-changing action needs a fresh passkey assertion with user verification, made for that action alone.

| Route | Body | Does |
|---|---|---|
| `POST /o/approve/begin` | `{action, target, params, breakGlass}` or `{id}` | returns the approval as it will be bound and the WebAuthn request; the challenge is the sha256 of the canonical JSON of `{id, action, node, target, version, sha256, params, nonce}` with a random salt, used once, within 60 s, in this session only |
| `POST /o/approve/finish` | `{credential}` | verifies the assertion by one of this owner's passkeys and records the owner's approval |
| `POST /o/approve/cancel` | `{id}` | an owner with the approve role or the action's role, while the approval waits for owners or is in its cancel window |
| `POST /o/approve/apply` | `{id}` | runs an approved action once |
| `GET /o/approve/pending` | | open approvals and those ended in the last 10 minutes, for every owner |

- An approval is `{id, action, target, version, sha256, params, node, nonce, issuedAt, expiresAt, needed, breakGlass, owners, state, applyAfter, usedAt}`. It must be applied within 5 minutes of its first grant and works once. Each grant is written to the audit log as `approval.grant`, with the approval and the assertion that granted it (credential id, authenticator data, client data and signature), so it can be checked again later; `approval.use`, `approval.cancel`, `approval.expire` and refusals are written too.
- `approvalThresholds` sets how many different people an action needs (1 when not listed); an unconfirmed invited owner counts as its inviter (see "Adding owners"). An action that needs more people with the `approve` role than the node has is refused at begin. The `/o/approve/finish` answer carries `people`, the people counted so far. Once the last owner approves, `approvalCancelSeconds` (default 60) must pass before apply, and an owner with the approve role, or the action's role, can cancel during it. Only owners with `approve` count towards a threshold.
- Nothing is approved or applied while the audit log's chain is broken (423).
- The actions the agent applies itself are `owner.invite`, `owner.remove` (`params.keyHash`), `owner.roles` (`params.keyHash`, `params.roles`) and `test-noop`. `owner.remove` and `owner.roles` are refused when they would leave no owner with `approve` or none with `owners`, or fewer people with `approve` than the highest threshold set for an owner action. They always have a cancel window of at least 10 seconds, for the other owners: cancelling takes `approve` or `owners`, and the owner a change is about has no extra right to cancel it. An invite records the person its beginner counts as; removing an owner points its unconfirmed invitees and open invites at the person it counted as. The updater is passed only the grants of owners who hold `approve`. `test-noop` changes nothing; it exists so the step-up can be tried and tested, and is accepted only when `"enableTestNoop": true`. `update` and `rollback` approvals are passed to the updater (see Updates).

### Action windows

`actionWindows` in the agent config limits when actions may be approved or applied; reads are never limited. It is set only on the host: no route or profile changes it.

```json
"actionWindows": {
  "timezone": "Europe/London",
  "windows": [{ "days": ["Tue", "Wed", "Thu"], "hours": "09:00-16:00" }],
  "actions": ["update", "rollback", "pause", "restart", "config.change", "build.raise", "owner.invite", "owner.remove", "owner.roles", "test-noop"]
}
```

- `hours` is `HH:MM-HH:MM` in `timezone`, the end not included; an end before the start runs past midnight. `actions` defaults to the list shown.
- Outside every window, begin and apply are refused with `409` and `next`, the time the next window opens; the refusal is written as `approval.refused`.
- Break-glass: a file next to the agent config (`actionWindowsBreakGlass`, default `break-glass.json`) holding `{"until": "<ISO time>", "reason": "..."}` opens the windows until `until`, when that is at most 24 hours ahead and the agent's user cannot write the file. Or an approval begun with `breakGlass: true` outside a window needs two different owners, whatever its threshold. Each use is written as `window.break-glass`.
- `GET /o/windows` shows the windows, whether one is open now, and the next opening.

### HTTPS from the agent

The agent can serve HTTPS itself (`tls`), so a tablet reaches it with no proxy, no domain and no other program. Off by default; a config without `tls` is unchanged.

- `tls.mode`: `"off"`, `"local-ca"` (the documented way to turn it on, below), `"self-signed"` (the agent makes an ECDSA P-256 key and a certificate with node's crypto, valid 365 days, in `tls.dir`, default `agent/tls`, folder 0700 and files 0600) or `"files"` (`certFile` and `keyFile`, absolute paths, from certbot, Caddy or a private CA). The agent has no ACME client.
- `tls.hostnames` (at least one when on; lower-case DNS names) and `tls.addresses` (IPs) go in the certificate and are answered as `Host` values. With `rpId` empty, the first hostname is the passkey rp id and the origins are `https://<name>:<port>` on the port listened on.
- Self-signed: kept across restarts; made again (and written to the audit log as `tls.certificate` with its SHA-256 fingerprint) within 30 days of expiry, when the names change, or when the stored pair cannot be used; checked at start and hourly. No HSTS.
- Files: read through the safe reader; the key 0600 or 0400; each file and every folder above it owned by root or the agent's user and not writable by group or others; the key must match and the certificate must be valid and cover every name. Read again on `SIGHUP` and within an hour of a change; a pair that fails is refused and audited and the one in use stays. HSTS `max-age=31536000`.
- Origin checks accept only `https` on a configured name and port. The session cookie stays `Secure`; `trustedProxies` is unchanged.
- Port 443 without root: systemd socket activation (`LISTEN_PID`, `LISTEN_FDS=1`, fd 3); the socket's address is judged as `host` would be.
- `activeagent tls-info` prints the names, validity, fingerprint and URL; the fingerprint is printed at start, and `/o/auth/state` and `/o/status` carry `certificateFingerprint`, shown at the foot of the sign-in and Status pages. `/o/hello` is unchanged.
- Local CA: the agent makes a CA (ECDSA P-256, valid 3 years, CA:TRUE pathLen 0, keyCertSign and cRLSign, extKeyUsage serverAuth, critical name constraints permitting only `tls.hostnames` and the names under them and the exact `tls.addresses`; no address configured excludes every address) and signs the server certificate with it (365 days, never past the CA). The owner trusts the CA once on each device; the page then opens with no warning. `ca.pem` is public (0644); `ca.key` (0600) is kept with `tls.caKey: "keep"` (default), so renewals come from the same CA, or never written with `"discard"`, so every renewal makes a new CA. A new CA (none yet, under 60 days left, names outside its constraints, an unusable key, `discard`, or `activeagent tls-rotate-ca`) is audited as `tls.ca` with its fingerprint and said on the agent's error output: every device must trust it again. `tls-info` prints the CA's fingerprint, file and install steps; `tls-ca-export` writes it as PEM, DER or an unsigned Apple `.mobileconfig`; the agent serves it unauthenticated at `/ca.crt` and `/ca.mobileconfig` in this mode and over HTTPS only. That download is over a connection the device does not trust yet: the owner checks the CA fingerprint against `tls-info` on the host before trusting it, and prefers moving the file by a channel they control. A client that ignores name constraints would trust the CA for any name, so `ca.key` must stay secret. Tested with OpenSSL, Node and Chromium on Linux (CA in an NSS database); the iPad, iPhone, Android, macOS and Windows install steps in the guide are untested.
- Self-signed is for a network the owner controls (LAN, own VPN) only. Browsers warn, and anyone on the network path can present their own certificate behind the same warning; the fingerprint the page shows comes from whoever answered and is a convenience, not proof. Check the certificate in the browser's own details against `tls-info` on the host. For any address others can reach, use `"local-ca"` with the CA installed on the device, or `"files"` with a public certificate. Chromium created and used a passkey after a click-through in a headless test; iPad and iPhone Safari are not tested.

### Behind a TLS proxy

TLS ends at a reverse proxy on the same host; the agent stays on `127.0.0.1`. The proxy passes the `Host` header unchanged and sets `X-Forwarded-For` and `X-Forwarded-Proto`. In the agent config:

```json
"rpId": "node.example",
"origins": ["https://node.example"],
"trustedProxies": ["127.0.0.1"],
"allowFrom": ["203.0.113.0/24"]
```

Caddy (certificate from ACME):

```
node.example {
  reverse_proxy 127.0.0.1:5265
}
```

Caddy passes `Host` unchanged and sets `X-Forwarded-For` and `X-Forwarded-Proto` itself.

nginx:

```
server {
  listen 443 ssl;
  server_name node.example;
  ssl_certificate     /etc/ssl/node.example/fullchain.pem;
  ssl_certificate_key /etc/ssl/node.example/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:5265;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
  }
}
```

`proxy_set_header X-Forwarded-For $remote_addr` replaces any value the client sent, so the agent reads the address nginx saw. `proxy_buffering off` keeps the Live tab's stream flowing.

## Updates

With `"updater"` set in the agent config, the Updates tab shows the running and offered releases, the catalog's verification, the run's steps and the updater's log. The agent talks to the updater only over its socket and holds no right to write the node; see `packages/updater/README.md`.

- Config: `updater` (the updater's socket path, or `http://127.0.0.1:<port>`; "" turns updates off), `updaterPasskeys` (default `agent-share/passkeys.json`: the passkey owners' public keys, written by the agent for the updater, without counters), `updaterTimeoutMs` (10000), `updaterSecretFile` (for an updater on a loopback port: a file holding its `tcpSecret`, sent as a bearer token).
- `GET /o/updates`: the updater's status and its log; each new log entry is checked against the chain and written to this audit log as `update.step`.
- `POST /o/updates/link {url}`: a release link `?component=<id>#sha256=<hex>`; refused `URL_CHECKSUM` unless the hash is the one of the release the signed catalog offers. The answer is the proposal with `linkSha256`, which the approval then binds.
- `POST /o/updates/propose {component, action}`, `/o/updates/start {id}`, `/o/updates/cancel {runId}`: for a passkey session of an owner with the `update` role. The approval itself still needs owners with `approve`.
- `update` and `rollback` approvals keep each owner's grant (salt, grant time and assertion); the updater verifies them again and counts only credentials pinned in its own config. `/o/approve/apply` does not run them; the Updates tab passes them to the updater. Cancelling one tells the updater, which refuses it from then on.
- Login and approval challenges carry their own prefix (`al-login-v1`, `al-approve-v1`), so an assertion made for one is not accepted as the other.

## Config changes

With `"configChanges": "<the folder of updaterPasskeys>/changes"` owners with the `config` role propose changes to the node's list of nodes and to `debug`, `autostart.restore` and `catchUp`. Empty (the default) turns it off.

- `POST /o/config/propose {base, ops}` answers `{id, sha256}`; `POST /o/config/cancel {id}` ends it. At most 8 changes are open at once.
- The page proposes with `draft: true`. A draft is seen and approved by its proposer only. Their approval opens it to every owner, as does `POST /o/config/propose {id}`; a cancel, their next draft, ten minutes or a restart of the agent drops it.
- The approval is `config.change` with the change id as its target. It counts only from owners with both `approve` and `config`, lives 24 hours, and for the nodes needs the highest threshold configured and can be cancelled for at least 60 seconds.
- An approved change is written to the `configChanges` folder with its approval. The agent never reads or writes `config.json`. `activeledger config apply <id>`, run as the node's user, checks the approvals against `/etc/activeledger/config-policy.json` and writes the config.
- A change ends when it is cancelled, when an owner it needs is removed or loses a role, and when the audit log's chain is broken.
- `activeagent approver-pin --passkeys <copy> --credential <id>` prints the line that pins a passkey in the policy file.

See `docs/guide/dashboard/neighbours.md`.

## Audit log

`agent/audit.jsonl` is appended to only. Each line carries `seq`, `time`, the owner's label and key hash, the action, the request path, the result, the hash of the line before (`prev`) and its own hash.

- What is written: each owner's first read of a route (with its result) in each hour, every unknown path counting as one route, `(unknown)`; every `volatile.read`; refusals (authenticated owners up to 120 a minute; anything anyone can cause without signing in, refusals and failed sign-ins, by the audit budget: each is tallied per reason, owner or key, and client address (an IPv6 client by its prefix). One naming a pinned key or real owner is written in full when it is the first of its reason for that key in the hour, the key's first in the minute, or among the first 3 from its address for that key in the hour (60 for the key in the hour); traffic naming no key or another key never uses this. Any other is written in full when it is the first of its reason in the hour or the first from its address for that reason, up to 60 an hour for that reason alone and 30 a minute and 250 an hour for all together. Both are then held to one cap a UTC day for their pool: 8 MiB for entries naming a key and 8 MiB for the rest, each entry counted as 1 KiB, of which a quarter is kept for first entries (the firsts above); what a cap stops is counted as `overCeiling`, and the first time in an hour an `audit.ceiling` entry names the largest sources. The limit counters are kept by reason and key only, so a flood of addresses cannot reset them; per-address counts (16384) are never evicted, and once full an address is treated as past its limit, never as new; entries naming a key count their addresses in a map of their own (256 addresses a key an hour), so anonymous traffic filling the shared map does not silence a key. For each minute in which anything was not written in full, one `refused.summary` entry carries the exact count not written for each reason, the 20 largest tallies (reason, key, address, count, first and last time), the 20 most recent addresses and keys, how many tallies were evicted, and `overCeiling`; tallies (2048, least recent evicted) are bounded; the first volatile refusal of an owner and route in a minute is written, and the repeats are counted in one later entry; a minute that dropped any gets one `N refusals not logged` entry); `owner.add` (with how the key came: `enrolled (claim)`, `enrolled (invite <id>)`, `found in file, no enrolment`, `owners file`) and `owner.remove`, written by the agent; at each start a `start` entry with the result of a full chain check; and `listen.exposed` when the agent listens off loopback with `allowFrom` unset (also `exposedWithoutAllowFrom` in `/o/status`), which it also prints as a warning.
- A refusal records the key hash only when the key is pinned on this node; a request naming any other key is recorded as `claimed: "unpinned"`.
- Only the agent writes the log. Every append takes `agent/audit.jsonl.lock` (mode 0644) and reads the last entry from the file. A stale lock (the rules are below) is removed, only the one judged stale; a lock held by a live process makes the request fail at once with 503. Files are opened without following links and must be plain files with one link.
- An incomplete last line (a write cut short) is removed at the next start or append, and a `recovered` entry records how many bytes.
- At 4 MiB the file is renamed to `audit.jsonl.<last seq, 12 digits>` and a new one started; its first entry's `prev` is the last hash of the segment before. Keep old segments: a missing one shows as a break.
- `activeagent audit-verify` checks every segment. `GET /o/audit` checks only what was added since its last call (the agent's own rotations included) and returns `chain: {ok, count, head: {seq, hash}, first, breaks: [...]}` with the entries, broken or not, and `fullVerify: {time, chain}`, the whole-chain check run at start and each hour: the current file and any segment whose size, times or inode changed since `agent/audit.jsonl.verified` recorded it clean (every segment is read again a day after it was checked). A segment that cannot be read as a plain file with one link makes that check a broken chain; the agent keeps running.
- Retention: segments are kept until removed by hand; nothing prunes them. To keep the folder small, move sealed segments that `audit-verify` checks clean and that are older than your retention period to an archive outside `agent/`, and record the hash of the last entry moved (the `prev` of the first entry kept) with the archive: the start check then reports a break at the first segment kept, which that recorded hash explains. No `activeagent audit-prune` command is being built: archive with the host's tools after `audit-verify`. The entries anyone can cause without signing in, and those naming one key, are bounded by day too. Detailed entries are counted at 1 KiB each against two pools of 8 MiB a UTC day, one for entries naming an owner or key and one for the rest, so neither uses up the other; one reason may use at most an eighth of its pool, and one key and address pair at most 1000 a day, so traffic that only names a key cannot use up that key's allowance from other addresses. The first entry of a reason in the hour, and a key's first from an address in the hour, are written past those ceilings within a budget of their own, a quarter of the pool (2 MiB). Nothing passes an absolute ceiling of 16 MiB a day (twice the pool) for both pools together; what it refuses is counted as `overAbsolute` in the `audit.ceiling` entry and `overAbsoluteToday` in the summary. When a ceiling is first reached in an hour, an `audit.ceiling` entry is written at once with the largest sources; after that only the minute's `refused.summary` is written, which names at most the 20 largest reasons (the rest together). Worst case from such traffic: 16 MiB of detailed entries (the absolute ceiling), 1440 minute summaries of at most about 16 KiB (about 23 MiB) and 24 `audit.ceiling` entries of a few KiB: about 39 MiB a day. When the segments and current file together pass `auditWarnBytes` (256 MiB), an `audit.size` warning entry is written once a day and `/o/status` and `/o/audit` carry `auditSize` with `over: true`. At the first owners read after a start, and once a UTC day, the agent writes an `owners.snapshot` entry restating the owners the log records; the start rebuilds them from the most recent snapshot forward, reading back only to it. The `.verified` checkpoint is never a source of owner state.
- The chain cannot show lines removed from its end. The page keeps the last `{first, seq, hash}` it saw in the browser (`first` is the hash of entry 1) and warns when the head goes backwards or changes, or the log starts from another first entry; the warning stays until the Acknowledge button is used.

- While the chain is broken (by the check at start, the hourly check, or the last `/o/audit` check) the page shows a warning at the top, `/o/whoami` and `/o/audit` return `chainBroken: true`, and volatile reads are refused. Step-up approvals are refused the same way (423).
- An owners file that is missing or cannot be used (a link, not a plain file, too large, not JSON) pins no one and is written as `owners.unreadable`, once for each reason and again at most every 10 minutes.
- The audit lock is stale when it is older than 30 s by its modified time, when its process has gone or is this process, when it is empty or unreadable and older than 2 s, or when it is held by another user's process (the pid answers EPERM) and older than 5 s.

## Routes and where each reads from

All routes return `asOf`, the time of the answer. Routes that read through a cache also return `readAt` and `ageSeconds`, when the data itself was read: `/o/status`, `/o/connections` and `/o/transactions` (the node status) and `/o/store`. `/o/status` says `up: false` when the read fails or the last good read is over 15 s old. Nothing is read more often than shown, whatever the number of callers.

| Route | Reads | How often |
|---|---|---|
| `/o/hello` | nothing: the agent id, time and version, unsigned | per request; not in the audit log |
| `/o/whoami` | the owners file, or the passkey store for a session | every 2 s at most |
| `/o/auth/state` (no session needed) | whether passkeys are on, the claim is open, and this request's session | per request |
| `/o/approve/pending` | the agent's open approvals | per request |
| `/o/windows` | the action windows in the agent config, and the break-glass file | per request |
| `/o/status`, `/o/version` | node `GET /a/status` on loopback (the node's key is dropped) | 5 s cache |
| `/o/role` | the public config | per request (small file) |
| `/o/connections` | node `GET /a/status`: neighbour reference, home, state, reason, P2P (and whether it has been down for 10 s or more), version and build from their hello; whether it is this node, its name, and its address for owners with `config` | 5 s cache |
| `/o/transactions` | node `GET /a/status`: pending, and committed and failed per minute over the last hour, as seen by this node (transactions with a pending entry on this node) | 5 s cache |
| `/o/sync` | node `GET /a/locks` (counts and oldest queue age only) and SPI and catch-up mentions in the log | 5 s and 10 s caches |
| `/o/store` | store `GET /<db>` on its loopback port for the node's three databases: size (and a document count when the store reports one, which the self-hosted store does not and the page does not show) | 5 min cache (size walks the folder) |
| `/o/resources` | `os`, `/proc/meminfo`, `/proc/<pid>/stat` and `status` of the processes in `.PID` and those under them, `statfs` of the node folder, restarts from `.STATS` | per request; never touches the node |
| `/o/history?hours=1` or `24` | the readings the agent takes each minute (below), from memory: 60 points of a minute, or 96 of 15 minutes. Numbers only, for every owner; the store as one total | one reading a minute, whoever asks |
| `/o/config` | the public config: the config view (`view`: codes, rows, and addresses for owners with `config`), the fingerprint and the reduced fields | per request |
| `/o/logs/summary` | the last `logTailBytes` of the log file: counts by level, error code and known message; never line text. `lastErrorAt` and `lastFatalAt` are null while the last fatal error has a time that cannot be read and no line with one follows it; then they are that line's time | 10 s cache |
| `/o/audit?after=&before=&events=1&limit=` | the audit log (`before`: the entries older than that sequence number, with `next` to go on from; `events=1`: without reads), with the chain check from the last checkpoint; client addresses in full only for owners with `owners`, otherwise with their end hidden (`addressesRedacted: true`, `verifiedBy: "agent"`) and without `hash`, `prev`, `chain.head` or `chain.first`, which would let the hidden part be recovered by trying each value: the agent's chain check only. An entry with a part that may be hidden then has `repeat`: whether it is the same in all but its time and place, hidden parts included, as the entry before it that is not a read (false when there is none to compare with) | per request (new lines only) |
| `/o/live` | store `GET /<events db>/events?also=umid,fail,resent` on its loopback port (node mode: the node's `_live` view, polled every 2 s), live only, reduced to summaries (below) | one upstream while at least one viewer watches; streamed |
| `/o/db/...` | store reads on its loopback port, allow-listed (below); the explorer view | per request, capped |
| `/o/entry` | the public config: this node's own neighbourhood entry (`entry` role) | on a tap; every copy is written to the audit log |
| `/o/neighbours` | `owner/config.state.json`, the node's status and the changes held (`config` role): addresses, key hashes, settings | per request; each session's first look is in the audit log |
| `/o/owners` | the passkey store, the owners file and open invites (`owners` role): labels, key hashes, roles, confirmation, last sign-in since the agent started with the address redacted, and each passkey's id, key hash and times; never a code, hash of a code, public key or full address | per request |

The node's local status details (version, quorum, pending, transaction counts) are given only to a caller on the node's machine, and only with the admin token when `security.adminToken` is set. The agent does not hold that token, so on such a node it shows the reduced status.

## Page views

The page has seven tabs: Status, Graphs, Live, Explorer, Network, Updates and Owners. Below 900 px the tab bar sits along the bottom of the screen. On a phone (up to 700 px wide, or up to 900 px wide and 500 px high) it has Status, Graphs, Live and Menu; Menu opens a drawer with the other tabs, the theme and Sign out.

### Graphs

- The agent takes a reading 6 s after every minute, whether or not anyone is signed in: the node's status, the store's sizes (cached for 5 min, so the folder is not walked more often) and `/o/resources`. The first graphs appear a minute or two after it starts. Nothing in the node changes for this.
- Readings are kept for 24 hours in memory and in `history.json` beside the audit log (0600, about 200 KB when full), written as a new file renamed over the old, every 5 minutes and when the agent stops. An agent that is killed loses up to 5 minutes of them. A missing file is a new start; one that is damaged, too large or a link is not used, the agent says so on its output, and the next write replaces it. What a write that was cut off left is removed at the next start. Nothing is dropped for its time in the first 60 readings after a start, as the clock of a small board may be wrong until the network sets it; the file then has up to 1,502 rows.
- A value that was not read is a gap (`null`), never 0: while the agent or the node was down, and for what an older node, a node with `security.adminToken` or this platform does not give. A total of the databases is taken only when every one was read and the node answers.
- Memory is of the processes named in the node folder's `.PID` and everything started under them. The node starts the store and the restore process, so while one of them is missing from `.PID` (as it is being replaced) its memory is counted in the node's. A process the agent's user may not look at is another service's and is left out.
- Transactions are the node's own counts for each whole minute. The node lists only minutes with activity, so a minute it leaves out is 0 when the node was up for all of it and the agent took a reading after it, and a gap otherwise. When one status read fails, the next fills in the counts of the minutes missed while this agent was running. *Missed* and *refused* need a node that counts them.
- In 24 hours each point is 15 minutes, from each quarter of an hour; the last holds what was read so far: the total for transactions, the highest for in flight, load and memory, the lowest for nodes home and free disk, and the last for the rest. `partial` lists the points some of whose minutes were not read; the page marks them.
- CPU is the 1 minute load average (not available on Windows). Memory is the resident memory of the node, the store and restore, each with the processes it started (the node's with its workers). Memory that processes share is counted in each of them, so the figure is above what the machine gives up; their own share (`Pss`) can be read only by their own user. When one of the processes cannot be read, that figure is unknown. Linux only.
- The charts are SVG drawn by the page's own script, with no library. Each has a description for screen readers, and the table under them holds every reading.

### Live

- `GET /o/live` answers a stream of JSON lines (`application/x-ndjson`): `state` (live, reconnecting), `tree`, `node` and `dropped` messages, and a blank line every 15 s. The page reads it with a signed `fetch` (an `EventSource` cannot send the signed headers).
- The store has 10 s to connect and answer the stream's head; past that the request is closed and the feed shows reconnecting, and the agent asks again while viewers are connected.
- The agent opens one upstream connection to the store when the first viewer joins, shares it, and closes it 20 s after the last viewer leaves, dropping everything it held. At most 8 viewers (a ninth gets 429) and 200 rows a second; rows past the rate are counted and reported as `dropped` (a row blocked as volatile is set aside before the rate is counted, so it is never part of `dropped`).
- Live viewer places are node-wide: 8 in all, 2 for one owner key. They are taken only by signed-in owners, so a stranger cannot fill them, but owners behind one NAT or carrier-grade NAT share the per-address limits (connections, request rate, sign-in attempts) with everyone else behind that address, and a busy shared address can slow them. For a node reachable from the internet, use `allowFrom` or a front proxy or firewall to limit who can connect.
- Live only: nothing is replayed, and a viewer gets only rows that arrived after it joined.
- Unless the node shows volatile data, a row that names it anywhere (its id, an event's name, contract or phase, a resend target, a stream a commit wrote, or a stream name or resend target over 512 characters) is blocked whole, in both modes: not shown, nothing in its place, not counted. Node mode decides it on the node, which does not keep such a row at all while the option is off; direct mode decides it in the agent, with the same check, before the rate.
- Each viewer session writes one `live.watch` audit entry, not one per row.
- A viewer ends after an hour (the page connects again), when its key is no longer pinned, and, when it was opened in a passkey session, as soon as that session ends: sign out, idle, 8 hours, or its owner removed. The stream itself does not keep a session alive.
- What links a row to its transaction: `umid:<ms>,<umid>` (committed here, or adopted later by SPI or restore; a second row for one umid is shown as "indexed again"), `fail:<ms>,<umid>` (a transaction this node refused; node mode only, added by the node from memory while the agent asks, since the events database holds none at present), `event:<ms>-<seq>,<umid>` (an event a contract emitted) and `resent:<umid>` with `to` (a transaction sent again under a new umid). Anything else is a node event.
- Each row is reduced to its kind, time, umid, row id, contract, event name and phase, the streams a commit wrote and the node vote counts from its attestation facts (kept only on a network with hybrids turned on). Event data, transaction bodies and signatures are never sent. A failed transaction has its id, the time and the engine's error code (a number, when there is one), never the error's text.
- Rows are grouped into a tree per transaction: the last 100 transactions, 50 rows each, and 50 node events.

### Explorer

`/o/db/...` mounts only these reads, each a GET (HEAD answers the same with no body):

| Route | Store read |
|---|---|
| `/o/db/_all_dbs` | `GET /_all_dbs` |
| `/o/db/<db>` | `GET /<db>` |
| `/o/db/<db>/_all_docs?…` | `GET /<db>/_all_docs`, with `startkey`, `endkey`, `limit`, `include_docs` and `descending` only (the keys the store acts on; the two flags are passed on only as `true`); `limit` defaults to 51 and is capped at 201 |
| `/o/db/<db>/<id>` | `GET /<db>/<id>` |

- No write, delete, `_bulk_docs`, `_find`, `_raw`, `_changes`, maintenance or event-stream route exists. An id starting `_`, `events`, `umids` and `transactions` (store routes) are refused, as are `.`, `..`, an encoded `/` or `\`, and anything decoded more than once.
- A database name is lower-case letters, digits, `_` and `-`, and must be one of the node's own databases as the public config lists them (ledger, events, errors): another name gets 404 and is not read. `_all_dbs` is filtered to those.
- An answer over 2 MiB, or a store error (5xx), is answered with 502.
- Client addresses (`$remoteAddr`, `remoteAddr`, `remoteAddress`, `ip`, `clientIp`, `xForwardedFor`, `x-forwarded-for`, any case, at any depth) are always left out of documents, whether or not the node shows volatile data.
- Volatile rows and database names are taken out of an answer unless the node shows volatile data; a path naming volatile data is refused as for every route.
- The owner's first read of each kind in the hour is written to the audit log.
- The page shows databases, streams and documents of the ledger, transactions and failures in the events database with the time and transaction id their keys hold, a search by the start of an id (by a date for those two lists), paging, and each document as JSON in a drawer. The full explorer page in read-only mode is not built yet (see the design).

### Entry

`GET /o/entry` returns this node's own `neighbourhood` entry (`identity`, `attest` when listed, `host`, `port`; a key must be labelled `rsa` or `ed25519` and parse as that type), which another node needs to add this one. The node writes it into the public config as `self`: the entry whose `host:port` is the node's `host` setting, public keys only. It is fetched only when the owner taps "Copy our entry", written to the audit log as `entry.copy` each time, at most 10 a minute an owner.

## Config view and fingerprint

The node writes `owner/config.public.json` (mode 0640) at start, after each `admin-reload` and when settings kept on the ledger were read again, so the neighbourhood count and `self` may be stale after other config changes until the next of those. The node loads this package only when it writes the file, so a node with the dashboard off starts without it. It holds role flags, the node and store ports, the database names (and which one holds events), the reduced fields, and this node's own neighbourhood entry (`self`). A field is shown as a value (numbers, booleans and short names only), present or not, boolean children, key names, a length or count, or a length or count with the first 8 hex characters of its sha256.

`view` is what the page's Config card shows (`src/configview.ts`): rows in the groups `network`, `security`, `nodes` and `packages`, a sha256 of each group's rows, and one of the four hashes. `format` is raised whenever what a code covers, or how, changes; codes of two formats are not compared. Rows of the group `note` are compared but in no code. The `allowHttp` and `contractEgress.allow` lists and each node's address are not in this file but in `owner/config.addresses.json` beside it (mode 0640), which the agent reads only for owners with the `config` role. An older node does not remove or update it, so delete it after a downgrade. The agent uses it only while its code is the one of the view. `view` is null while a network that keeps its settings on the ledger has not given them to the node, and absent from an older node's file; the page then shows the fields and the fingerprint. An older agent ignores it.

The rules for the reduced fields:

- Paths named like a secret (token, key, password, seed, secret, cert, auth and similar) are shown as present or not only.
- Paths named like an address (host, URL, address, neighbourhood, peers) are never a value and never hashed: a length or count only.

The fingerprint is the first 8 hex characters of the sha256 of the reduced fields, shown to the node's owners with the time the file was written. If fingerprints are ever sent off the node, they must be an HMAC keyed by the network profile.

## Volatile data

Any request whose path or query names volatile data, in any case or encoding, is refused with 403 unless the node config sets `dashboard.exposeVolatile: true`, the public config was written since the node last started, the node pid in `.PID` is a running process that started before `.PID` was written (on Linux from `/proc/<pid>/stat`; a pid that is gone or cannot be checked counts as not running), and the audit log's chain is intact. When it is set, each such request is written to the audit log as `volatile.read`. The explorer view's reads and the live feed take volatile rows, names and streams out unless all of these hold.

## Profile fields not read yet

The design's profile v0 fields `volatile.forbid`, `explorer.allowedDatabases`, `explorer.redactFields` and `live.maxViewersPerOwner` are design only: nothing parses or enforces them. The explorer's databases and the fields it leaves out are fixed, as described above.
