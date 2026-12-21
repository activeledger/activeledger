<img src="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23.png" alt="Activeledger" width="300"/>

# Activeagent

A read-only status service for the owner of an Activeledger node, and a small status page it serves. It is the first slice of the node-owner dashboard (design: `docs/design/node-owner-dashboard.md` in the Activeledger repository). Activeledger documentation: https://activeledger.github.io/activeledger/

The agent is **off** unless its own config says `"enabled": true`. It changes nothing on the node: every route is a signed `GET`.

## Requirements

- Node.js 24 or later. The agent uses Node's built-in HTTP server and no native module.

## Running it

At the node, in the node's folder:

```
activeagent [start] [--config agent.json] [--skip-identity-check] [--skip-config-check] [--skip-group-check]
activeagent owner-add --label <name> --pem <public key PEM file> [--type ed25519] [--node-dir <dir> | --owners <path>/owners.json]
activeagent key-hash <public key PEM file>
activeagent audit-verify
```

`agent.json` in the node folder, owned by root with group `al-agent`, mode 0640 (the agent refuses to start if its user can write it; every field optional; these are the defaults):

```json
{
  "enabled": false,
  "host": "127.0.0.1",
  "port": 5265,
  "allowPrivateBind": false,
  "allowHosts": [],
  "nodeDir": ".",
  "node": "http://127.0.0.1:5260",
  "publicConfig": "owner/config.public.json",
  "owners": "owner/owners.json",
  "identity": ".identity",
  "nodeConfig": "config.json",
  "audit": "agent/audit.jsonl",
  "log": null,
  "logTailBytes": 262144,
  "windowSeconds": 60
}
```

- The agent listens on loopback. A private address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) needs `allowPrivateBind: true`. It never listens on every interface.
- `port` must be a number from 1 to 65535.
- `allowHosts` must be an array of strings (a single string is refused).
- `node` must be a loopback URL.
- It answers only requests whose `Host` is its own address, `localhost`, `127.0.0.1` or `[::1]` on its port, or one listed in `allowHosts`.
- `listen()` refuses to start unless `enabled` is true, whoever calls it.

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
| `owner/owners.json` | node user | `al-agent` | 0640 | reads |
| `agent/` | `al-agent` | `al-agent` | 0700 | writes the audit log |
| `.identity`, `config.json` | node user | node group | 0600 / 0640 | cannot read |

`owner/` is setgid (2750) so the files the node writes into it, by a temporary file and a rename, keep the group `al-agent`.

Run `sudo -u <node user> activeagent owner-add --node-dir <node folder> ...`. It refuses to run as root, does not read the agent config, and uses `<node folder>/owner/owners.json` (or the file named by `--owners`, which must be called `owners.json`). It reads and writes the owners file only through plain files (no links, no FIFO, 1 MiB at most; at most 64 owners, labels cut to 64 characters). It writes the owners file only (a temporary file with a random name, created new and never through a link) and does not touch `agent/`. The agent reads the owners file every 2 s (on a timer, and at a request if the last read is older) and enters each key added or removed in its audit log, with the key in the entry's `subject` (`{label, keyHash}`) and at most 128 changes per read.

In the node's `config.json`, the node writes the public config the agent reads only with:

```json
"dashboard": { "enabled": true, "exposeVolatile": false }
```

## Owner keys

Every `/o/*` request is signed by an owner key pinned in `owner/owners.json` (`{label, keyHash, type, publicPem, roles}`), with a bound request signature (`ActiveCrypto.signBoundRequest`): key hash, timestamp, method, Host, path with query, the body's sha256, and the agent id. Headers: `x-owner-key`, `x-owner-timestamp`, `x-owner-request-signature`, and `x-owner-signature-version: 2`.

- The agent id is 16 random bytes in hex, made at the first start and kept in `agent/agent-id` (next to the audit log). It is not secret. `GET /o/hello` answers it unsigned, `{agentId, time}`, and is not written to the audit log; every `/o/*` answer carries it in `x-agent-id`. A request signed for another agent id is refused with 401. Delete `agent/agent-id` after cloning or restoring a node folder, so the copy makes an id of its own and two nodes do not share one.
- Version 2 (what the page sends) signs `bound-request-v2` and then each field as its UTF-8 byte length, `:` and the field, one per line; the agent id is the last field (`audience` in `RequestBinding`). Version 1 (the fields joined with `:`, as hybrids sign) does not carry the agent id and is accepted only when `"acceptSignatureV1": true` is set in the agent config (default false; a version 1 signature is not bound to one agent, so a signature made for one agent is valid at another that pins the same key, and the agent logs a warning at start when the option is on); any other version is refused. Each audit entry made for an owner records its `sigVersion`.
- `/o/*` requests carry no body: one with a body gets 413. `OPTIONS` gets 204 with no CORS headers. A request with an `Origin` other than the agent's own gets 403 and is not written to the audit log.
- Headers must arrive within 5 s and the whole request within 10 s.

- A signature is valid for 60 seconds and accepted once (`key:timestamp`).
- A timestamp from before the agent started is refused.
- A request that is not signed by a pinned key gets `401 {"error":"unauthorised"}`.

The page makes an Ed25519 key in the browser (WebCrypto, not extractable) and shows its public key and hash. Pin it at the node with `activeagent owner-add`.

## Audit log

`agent/audit.jsonl` is appended to only. Each line carries `seq`, `time`, the owner's label and key hash, the action, the request path, the result, the hash of the line before (`prev`) and its own hash.

- What is written: each owner's first read of a route (with its result) in each hour; every `volatile.read`; refusals (unauthenticated up to 30 a minute, a failed request naming a pinned key up to 120 a minute and 30 for any one key, authenticated owners up to 120 a minute; the first volatile refusal of an owner and route in a minute is written, and the repeats are counted in one later entry; a minute that dropped any gets one `N refusals not logged` entry); `owner.add` and `owner.remove`, written by the agent; and at each start a `start` entry with the result of a full chain check.
- A refusal records the key hash only when the key is pinned on this node; a request naming any other key is recorded as `claimed: "unpinned"`.
- Only the agent writes the log. Every append takes `agent/audit.jsonl.lock` (mode 0644) and reads the last entry from the file. A stale lock (the rules are below) is removed, only the one judged stale; a lock held by a live process makes the request fail at once with 503. Files are opened without following links and must be plain files with one link.
- An incomplete last line (a write cut short) is removed at the next start or append, and a `recovered` entry records how many bytes.
- At 4 MiB the file is renamed to `audit.jsonl.<last seq, 12 digits>` and a new one started; its first entry's `prev` is the last hash of the segment before. Keep old segments: a missing one shows as a break.
- `activeagent audit-verify` checks every segment. `GET /o/audit` checks only what was added since its last call (the agent's own rotations included) and returns `chain: {ok, count, head: {seq, hash}, first, breaks: [...]}` with the entries, broken or not, and `fullVerify: {time, chain}`, the whole-chain check run at start and each hour: the current file and any segment whose size, times or inode changed since `agent/audit.jsonl.verified` recorded it clean (every segment is read again a day after it was checked). A segment that cannot be read as a plain file with one link makes that check a broken chain; the agent keeps running.
- Retention: segments are kept until removed by hand; nothing prunes them in this preview. To keep the folder small, move sealed segments that `audit-verify` checks clean and that are older than your retention period to an archive outside `agent/`, and record the hash of the last entry moved (the `prev` of the first entry kept) with the archive: the start check then reports a break at the first segment kept, which that recorded hash explains. An `activeagent audit-prune` command that does this and writes the anchor into the log is planned.
- The chain cannot show lines removed from its end. The page keeps the last `{first, seq, hash}` it saw in the browser (`first` is the hash of entry 1) and warns when the head goes backwards or changes, or the log starts from another first entry; the warning stays until the Acknowledge button is used.

- While the chain is broken (by the check at start, the hourly check, or the last `/o/audit` check) the page shows a warning at the top, `/o/whoami` and `/o/audit` return `chainBroken: true`, and volatile reads are refused. Approval routes added later are refused the same way.
- An owners file that is missing or cannot be used (a link, not a plain file, too large, not JSON) pins no one and is written as `owners.unreadable`, once for each reason and again at most every 10 minutes.
- The audit lock is stale when it is older than 30 s by its modified time, when its process has gone or is this process, when it is empty or unreadable and older than 2 s, or when it is held by another user's process (the pid answers EPERM) and older than 5 s.

## Routes and where each reads from

All routes return `asOf`, the time of the answer. Routes that read through a cache also return `readAt` and `ageSeconds`, when the data itself was read: `/o/status`, `/o/connections` and `/o/transactions` (the node status) and `/o/store`. `/o/status` says `up: false` when the read fails or the last good read is over 15 s old. Nothing is read more often than shown, whatever the number of callers.

| Route | Reads | How often |
|---|---|---|
| `/o/hello` | nothing: the agent id and time, unsigned | per request; not in the audit log |
| `/o/whoami` | the owners file | every 2 s at most |
| `/o/status`, `/o/version` | node `GET /a/status` on loopback (the node's key is dropped) | 5 s cache |
| `/o/role` | the public config | per request (small file) |
| `/o/connections` | node `GET /a/status`: neighbour reference, home, state, reason, P2P, version and build from their hello | 5 s cache |
| `/o/transactions` | node `GET /a/status`: pending, and committed and failed per minute over the last hour, as seen by this node (transactions with a pending entry on this node) | 5 s cache |
| `/o/sync` | node `GET /a/locks` (counts and oldest queue age only) and SPI and catch-up mentions in the log | 5 s and 10 s caches |
| `/o/store` | store `GET /<db>` on its loopback port for the node's three databases: size, and the document count when the store reports one (the self-hosted store does not: shown as unknown) | 5 min cache (size walks the folder) |
| `/o/resources` | `os`, `/proc/meminfo`, `/proc/<pid>/status` for the pids in `.PID`, `statfs` of the node folder, restarts from `.STATS` | per request; never touches the node |
| `/o/config` | the public config: fingerprint and reduced fields | per request |
| `/o/logs/summary` | the last `logTailBytes` of the log file: counts by level, error code and known message; never line text | 10 s cache |
| `/o/audit?after=&limit=` | the audit log, with the chain check from the last checkpoint | per request (new lines only) |
| `/o/live` | store `GET /<events db>/events?also=umid,fail,resent` on its loopback port, live only, reduced to summaries (below) | one upstream while at least one viewer watches; streamed |
| `/o/db/...` | store reads on its loopback port, allow-listed (below); the explorer view | per request, capped |
| `/o/entry` | the public config: this node's own neighbourhood entry | on a tap; every copy is written to the audit log |

The node's local status details (version, quorum, pending, transaction counts) are given only to a caller on the node's machine, and only with the admin token when `security.adminToken` is set. The agent does not hold that token, so on such a node it shows the reduced status.

## Page views

The page has four tabs: Status (slice 1), Live, Explorer and Entry. Below 900 px the tab bar sits along the bottom of the screen.

### Live

- `GET /o/live` answers a stream of JSON lines (`application/x-ndjson`): `state` (live, reconnecting), `tree`, `node` and `dropped` messages, and a blank line every 15 s. The page reads it with a signed `fetch` (an `EventSource` cannot send the signed headers).
- The store has 10 s to connect and answer the stream's head; past that the request is closed and the feed shows reconnecting, and the agent asks again while viewers are connected.
- The agent opens one upstream connection to the store when the first viewer joins, shares it, and closes it 20 s after the last viewer leaves, dropping everything it held. At most 8 viewers (a ninth gets 429) and 200 rows a second; rows past the rate are counted and reported as `dropped`.
- Live only: nothing is replayed, and a viewer gets only rows that arrived after it joined.
- Each viewer session writes one `live.watch` audit entry, not one per row.
- What links a row to its transaction: `umid:<ms>,<umid>` (committed here, or adopted later by SPI or restore; a second row for one umid is shown as "indexed again"), `fail:<ms>,<umid>` (a failed transaction recorded for the hybrid feed: build 40300 and up, only when some node voted yes), `event:<ms>-<seq>,<umid>` (an event a contract emitted) and `resent:<umid>` with `to` (a transaction sent again under a new umid). Anything else is a node event.
- Each row is reduced to its kind, time, umid, row id, contract, event name and phase, the streams a commit wrote and the node vote counts from its attestation facts. Event data, transaction bodies and signatures are never sent. No events-database row carries an error code, so none is shown.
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
- The page shows databases, streams and documents of the ledger, transactions and failures in the events database, a search by the start of an id, paging, and each document as JSON in a drawer. The full explorer page in read-only mode is not built yet (see the design).

### Entry

`GET /o/entry` returns this node's own `neighbourhood` entry (`identity`, `attest` when listed, `host`, `port`; a key must be labelled `rsa` or `ed25519` and parse as that type), which another node needs to add this one. The node writes it into the public config as `self`: the entry whose `host:port` is the node's `host` setting, public keys only. It is fetched only when the owner taps "Copy our entry", written to the audit log as `entry.copy` each time, at most 10 a minute an owner.

## Config fingerprint

The node writes `owner/config.public.json` (mode 0640) at start and after each `admin-reload` only, so the neighbourhood count and `self` may be stale after other config changes until the next of those. The node loads this package only when it writes the file, so a node with the dashboard off starts without it. It holds role flags, the node and store ports, the database names (and which one holds events), the reduced fields, and this node's own neighbourhood entry (`self`). A field is shown as a value (numbers, booleans and short names only), present or not, boolean children, key names, a length or count, or a length or count with the first 8 hex characters of its sha256.

- Paths named like a secret (token, key, password, seed, secret, cert, auth and similar) are shown as present or not only.
- Paths named like an address (host, URL, address, neighbourhood, peers) are never a value and never hashed: a length or count only.

The fingerprint is the first 8 hex characters of the sha256 of the reduced fields, shown to the node's owners with the time the file was written. If fingerprints are ever sent off the node, they must be an HMAC keyed by the network profile.

## Volatile data

Any request whose path or query names volatile data, in any case or encoding, is refused with 403 unless the node config sets `dashboard.exposeVolatile: true`, the public config was written since the node last started, the node pid in `.PID` is a running process that started before `.PID` was written (on Linux from `/proc/<pid>/stat`; a pid that is gone or cannot be checked counts as not running), and the audit log's chain is intact. When it is set, each such request is written to the audit log as `volatile.read`. The explorer view's reads and the live feed take volatile rows, names and streams out unless all of these hold.

## Profile fields not read yet

The design's profile v0 fields `volatile.forbid`, `explorer.allowedDatabases`, `explorer.redactFields` and `live.maxViewersPerOwner` are design only in this preview: nothing parses or enforces them. The explorer's databases and the fields it leaves out are fixed, as described above.
