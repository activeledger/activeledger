<img src="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23.png" alt="Activeledger" width="300"/>

# Activeagent

A read-only status service for the owner of an Activeledger node, and a small status page it serves. It is the first slice of the node-owner dashboard (design: `docs/design/node-owner-dashboard.md` in the Activeledger repository). Activeledger documentation: https://activeledger.github.io/activeledger/

The agent is **off** unless its own config says `"enabled": true`. It changes nothing on the node: every route is a signed `GET`.

## Running it

At the node, in the node's folder:

```
activeagent [start] [--config agent/config.json]
activeagent owner-add --label <name> --pem <public key PEM file> [--type ed25519]
activeagent key-hash <public key PEM file>
activeagent audit-verify
```

`agent/config.json` (every field optional; these are the defaults):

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
  "owners": "agent/owners.json",
  "audit": "agent/audit.jsonl",
  "log": null,
  "logTailBytes": 262144,
  "windowSeconds": 60
}
```

- The agent listens on loopback. A private address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) needs `allowPrivateBind: true`. It never listens on every interface.
- `node` must be a loopback URL.
- It answers only requests whose `Host` is its own address, `localhost`, or one listed in `allowHosts` (for an SSH tunnel's name, say).

In the node's `config.json`, the node writes the public config the agent reads only with:

```json
"dashboard": { "enabled": true, "exposeVolatile": false }
```

## Owner keys

Every `/o/*` request is signed by an owner key pinned in `agent/owners.json` (`{label, keyHash, type, publicPem, roles}`), with the same signature as a hybrid's bound request (`ActiveCrypto.signBoundRequest`): key hash, timestamp, method, Host, path with query, and the body's sha256. Headers: `x-owner-key`, `x-owner-timestamp`, `x-owner-request-signature`.

- A signature is valid for 60 seconds and accepted once (`key:timestamp`).
- A timestamp from before the agent started is refused.
- A request that is not signed by a pinned key gets `401 {"error":"unauthorised"}`.

The page makes an Ed25519 key in the browser (WebCrypto, not extractable) and shows its public key and hash. Pin it at the node with `activeagent owner-add`.

## Audit log

`agent/audit.jsonl` is opened for append only. Each line carries `seq`, `time`, the owner's label and key hash, the action, the request path, the result, the hash of the line before (`prev`) and its own hash. `activeagent audit-verify` and `GET /o/audit` check the chain. Every signed request is written; refused requests are written up to 30 a minute.

## Routes and where each reads from

All routes return `asOf`. Nothing is read more often than shown, whatever the number of callers.

| Route | Reads | How often |
|---|---|---|
| `/o/whoami` | the owners file | every 2 s at most |
| `/o/status`, `/o/version` | node `GET /a/status` on loopback (the node's key is dropped) | 5 s cache |
| `/o/role` | the public config | per request (small file) |
| `/o/connections` | node `GET /a/status`: neighbour reference, home, state, reason, P2P, version and build from their hello | 5 s cache |
| `/o/transactions` | node `GET /a/status`: pending, and committed and failed per minute over the last hour | 5 s cache |
| `/o/sync` | node `GET /a/locks` (counts and oldest queue age only) and SPI and catch-up mentions in the log | 5 s and 10 s caches |
| `/o/store` | store `GET /<db>` on its loopback port for the node's three databases: document count and size | 5 min cache (size walks the folder) |
| `/o/resources` | `os`, `/proc/meminfo`, `/proc/<pid>/status` for the pids in `.PID`, `statfs` of the node folder, restarts from `.STATS` | per request; never touches the node |
| `/o/config` | the public config: fingerprint and reduced fields | per request |
| `/o/logs/summary` | the last `logTailBytes` of the log file: counts by level, error code and known message; never line text | 10 s cache |
| `/o/audit?after=&limit=` | the audit log, with the chain check | per request |

The node's local status details (version, quorum, pending, transaction counts) are given only to a caller on the node's machine, and only with the admin token when `security.adminToken` is set. The agent does not hold that token, so on such a node it shows the reduced status.

## Config fingerprint

The node writes `owner/config.public.json` (mode 0640) at start. It holds role flags, the node and store ports, the database names and the reduced fields. A field is shown as a value (numbers, booleans and short names only), present or not, boolean children, key names, a length or count, or a length or count with the first 8 hex characters of its sha256. Paths named like a token, key, password, URL, host or certificate are never shown as a value. The fingerprint is the first 8 hex characters of the sha256 of the reduced fields.

## Volatile data

Any request whose path or query names volatile data, in any case or encoding, is refused with 403 unless the node config sets `dashboard.exposeVolatile: true`. When it is set, each such request is written to the audit log as `volatile.read`. In this slice no route returns ledger documents.
