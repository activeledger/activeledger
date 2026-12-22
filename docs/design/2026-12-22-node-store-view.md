# Node store view for the dashboard agent

Status: built on `fix/dashboard-mobile-store`; needs an independent security review before release (it adds a route to the node API).

**Decision:** the node can serve a read-only view of its own three databases on its API port, from loopback only, to the agent only. The agent proves each request with an HMAC over a secret the node writes to `owner/` (0640, the agent's group), bound to a timestamp, a one-time nonce and the node's API port. The node signs each answer with the same secret over the nonce, status and body hash, so the agent knows it is talking to its own node and fails closed otherwise. The view is off unless `dashboard.storeView` is `true` in the node config. Volatile documents stay hidden unless `dashboard.exposeVolatile` is `true`, the setting the dashboard already shows. The browser never reaches the node or the store. Agent config `"storage": { "mode": "node" }` uses the view; the default, `"direct"`, reads the store port as before.

## Why

The agent reads the store on its own HTTP port (127.0.0.1:5259 by default). A hardened node can fence that port so that only the node's own user may connect: a firewall rule by uid, or the agent in a container of its own that shares the node's network namespace. The store has no authentication of its own, so fencing it is right. The agent then sees `ECONNREFUSED` in the Store panel, Explorer and Live. The node process can still reach its store, so it reads for the agent.

## The path a read takes

```
Browser --HTTPS, owner session or signed request--> Agent
  (roles, rate limits, redaction of volatile data and client addresses, audit log)
Agent --loopback HTTP, HMAC request, nonce, audience--> Node API /a/storeview/...
  (off by default, loopback only, rate limited, read-only, sizes capped, volatile gate)
Node --its own store connection (unix socket or loopback)--> Store
```

The browser only ever talks to the agent. Every answer passes through the agent's existing checks (owner, rate limit, the explorer's allow-list `proxyTarget`, `filterProxied`, the audit log) whatever the mode.

## What the view exposes

Only `GET`, only these paths, only the node's own databases (`db.database`, `db.event`, `db.error` from its config):

| Path | Answer |
| --- | --- |
| `/a/storeview/_all_dbs` | the three database names |
| `/a/storeview/<db>` | the database's info (`doc_count`, `data_size`) |
| `/a/storeview/<db>/_all_docs?startkey=&endkey=&limit=&include_docs=&descending=` | a page of rows, `limit` at most 201 (the explorer asks one more than it shows) |
| `/a/storeview/<db>/<id>` | one document |

Read-only by construction: the handler calls only the store client's `info`, `allDocs` and `get`. There is no put, delete, bulk write or passthrough of a path, query or body to the store. Each query value is parsed and rebuilt: `startkey` and `endkey` are JSON strings of at most 512 characters, `limit` is a whole number from 1 to 201, the two flags are `true` or absent. Any other query name is refused. An id is at most 512 characters. An answer over 4 MiB is refused (502).

Volatile data: with `dashboard.exposeVolatile` off (the default) the view refuses an id or a range bound that names `:volatile` (403), and drops volatile rows from a page, counting them in `hiddenVolatile`. The agent filters again in the same way.

## Authentication

- **Secret.** With `dashboard.enabled` and `dashboard.storeView` both `true`, the node writes 32 random bytes as hex to `owner/storeview.key` at start and on reload (kept if present, mode 0640 like the public config, so the agent reads it through its group). When the view is off the node removes the file. A process that cannot read `owner/` cannot use the view.
- **Request.** Headers `x-storeview-time` (ms), `x-storeview-nonce` (16 to 64 hex) and `x-storeview-signature`: hex HMAC-SHA256 over `storeview-v1`, the audience, the time, the nonce, the method and the path with query, one per line. The audience is `activeledger-node:<API port>`, so a request made for one node on this machine does not work on another.
- **Replay.** The time must be within 30 s of the node's clock, and a nonce is accepted once (kept for 60 s, at most 10 000 kept; past that the view refuses until some expire).
- **Answer.** Header `x-storeview-reply`: HMAC-SHA256 over `storeview-reply-v1`, the nonce, the status and the sha256 of the body. The agent checks it before using the body; a missing or wrong one is an error ("the node's answer is not signed with this agent's key").
- **Where from.** Loopback only (the node's own `isLoopback`); anything else gets 403 before the signature is checked. It is not a neighbour route: the firewall check does not open it.
- **Rate.** 20 signed requests a second, bursts of 40, for the whole view, counted after the signature check so an unsigned flood cannot use them up (the agent has its own per-owner limits in front of it).

## What it does not do

- Live does not use the view. Live reads the store's event stream (`GET /<events db>/events`, server-sent events) directly, so in node mode the Live tab says it is not available. A later version could poll the events database through the view by key range (`umid:`, `fail:`, `<ms>-` prefixes) or have the node push reduced rows to the agent; neither is built.
- No new port and no unix socket: the node API already listens on loopback and the agent already reads `/a/status` there.

## Operator decision

Turning the view on lets the dashboard's owners read ledger documents through the agent, as direct mode already does. Showing ledger data on a dashboard reached from the internet is the operator's decision (see the guide's security page).
