# Node store view for the dashboard agent

Status: built on `fix/dashboard-mobile-store`. One independent review found it safe to ship off by default and asked for the changes listed under [Review](#review) before it is turned on for a node reachable from the internet; they are made.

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
| `/a/storeview/<db>/_all_docs?startkey=&endkey=&limit=&include_docs=&descending=` | a page of rows, `limit` at most 201 (the explorer asks one more than it shows); with documents in descending order at most 50 |
| `/a/storeview/<db>/<id>` | one document |
| `/a/storeview/<events db>/_live?since=<cursor>` | the Live rows after the cursor (below); only on the events database |

Read-only by construction: the handler calls only the store client's `info`, `allDocs` and `get`, and reads the Live rows it holds. There is no put, delete, bulk write or passthrough of a path, query or body to the store. Each query value is parsed and rebuilt: `startkey` and `endkey` are JSON strings of at most 512 characters, `limit` is a whole number from 1 to 201, the two flags are `true` or absent. Any other query name is refused. An answer over 2 MiB, the same cap the agent puts on a direct read, is refused (502).

**Ids.** The store answers some paths under a database with something other than a document: `GET /<db>/events` is its change stream, which never ends, and `umids` and `transactions` are indexes. The view refuses those ids, any id starting with `_`, `.` and `..`, and any id that, once decoded, holds `/`, `\`, `#`, `?`, a control character or a percent escape, or is over 512 characters (400, before the store is asked). This is the same set the agent's own explorer refuses.

**Pages with documents.** A page with `include_docs` is read from the store 50 rows at a time, each chunk going on from the last row taken, and its size is counted as it grows: past 2 MiB the view stops reading and answers 502. Going down, a chunk ends at the last row plus one character (the store keeps all but the last character of `endkey` as a prefix), so the ids from that row up come back first and are passed over. When a whole read is passed over, the next asks for twice as many, but no read is more than a chunk and one row: going down, a page ends short where more ids than that start with the last row taken. A page with documents in descending order stays at most 50 rows.

**Time and load.** A read that takes more than 5 s is answered 504. At most 8 reads run at once; more are answered 503. A read that timed out keeps its place until the store answers, so a slow store cannot be made to run more than 8.

Volatile data: with `dashboard.exposeVolatile` off (the default) the view refuses an id or a range bound that names `:volatile` (403), and drops volatile rows from a page without counting them: a count for a narrow range would say whether a volatile document exists. The page is then filled from the rows after the dropped ones, going up or down, until it has `limit` rows or the range ends, so its length does not say so either: the answer is the same whether or not a volatile document is in the range. The filling reads at most 1000 rows from the store for one page; a range with a longer run of volatile rows than that gets a short page. A known gap, on the backlog: each read goes on from the last id taken as the store compares it, so an id with a `"` (the store takes quotes out of a bound) or with characters that sort above the store's `endkey` marker (U+9999, such as characters outside the Basic Multilingual Plane) can make a read start or end in the wrong place. Stream ids are hex and event-database ids are built by the node, so this concerns only ids a contract chose. The agent filters again in the same way. In direct mode it fills the page itself in the same way (the shared `fillPage` in `@activeledger/activeutilities`) and also drops the store's `total_rows` and `offset` for the range.

## Live rows

**Decision:** in node mode, Live polls. The node reads its own store's event stream (`GET /<events db>/events?also=umid,fail,resent` at `db.url`, the stream the agent reads in direct mode) and the agent asks the node for the rows after a cursor through the view, every 2 s.

Why this and not the alternatives:

- **Polling the events database by key range with `_all_docs`** needs no node change, but is not exact: `event:` and `fail:` ids carry the transaction's time, not the time the row was written, so a row can be written seconds after later ids were read and would be missed, and catching it means reading an overlap window again on every poll, which grows with load and shares the view's 20 requests a second with the Explorer. `resent:` ids carry no time at all.
- **The node pushing rows to the agent** needs a connection from the node to the agent, which the agent does not listen for, or a long-held answer through the view, against its 5 s read limit.
- **Rows by cursor** take one request per poll whatever the load (one more at once while the node holds more), see every row in the order the store wrote it, and keep event data on the node.

How it works:

- The node opens its store's stream when the agent first asks, and closes it 30 s after the agent last asked, dropping what it held. While the stream fails and the agent keeps asking, the node opens it again after 3 s, doubling to 30 s; the answer carries `open: false` and the reason.
- Each row is reduced on the node before it is kept: the `name`, `event`, `contract`, `phase` and `to` labels (a label over 512 characters is left out, never cut), the names of the streams a commit wrote (64 at most) and each vote as yes, no or neither (256 at most). Event data, transactions, hashes and signatures are not kept. The last 1,000 rows are held; a row of more than 64 KiB on the stream (an event with large data) is kept by its id alone, without labels, so the node does not parse large event data, and it cannot be checked for volatile data, so it is sent only while `dashboard.exposeVolatile` is on; a row with an id over 512 characters is skipped. After a line too long to keep, the node discards the rest of that line before it reads the next, so data cannot be read as a field.
- A cursor is `<epoch>-<seq>`: a random id for the node process and the number of the last row given. An answer holds at most 200 rows and about 1 MiB, with `more: true` when there are more (the agent asks again at once), and `missed` when rows were dropped from the ring before they were asked for. With no cursor, or one from another node process, the answer holds no rows and a cursor from now on: Live shows only what arrives after it starts, as in direct mode.
- Volatile data is blocked, not masked: with `dashboard.exposeVolatile` off in the node's config, a row that names volatile data anywhere (its id, a label, the resend target or a stream a commit wrote) does not leave the node. This is decided on the row as the store sent it, before anything is cut or left out; a commit with a stream name, or a resend with a target, too long to keep whole is treated as volatile. Blocked rows are not counted: while the option is off, the node does not keep them at all, so they take no place in its 1000 rows, no number in the cursor and no part in `missed` (a row kept while the option was on is still held back when read with it off). In direct mode the agent decides it before its rate of 200 rows a second, so a blocked row is never part of `dropped` either. The agent filters again as a second line, with the same check (`liveRowVolatile` in `@activeledger/activeutilities`), which is also how it blocks rows in direct mode: there too a blocked row is dropped whole, with no placeholder and no count. Event data is never sent, with the option on or off.
- The request is a view request like any other: signed, loopback only, counted against the 20 a second and the 8 at once, answered within 5 s and at most 2 MiB, and signed back. The query is `since=<16 hex>-<number>` or nothing; anything else is refused (400). On another database, or on a node from before this change, `_live` is refused as an id (400), and the agent tells the owner to update the node.
- The agent feeds the rows to the same Live hub as in direct mode (8 viewers, 2 a key, 200 rows a second, one upstream while someone watches, closed 20 s after the last viewer leaves, one `live.watch` audit entry a viewer). While asks fail, each new attempt waits longer (3 s, then 2 s doubling up to 30 s on top). The Live tab says `Live updates use polling in node mode`.

## Authentication

- **Secret.** With `dashboard.enabled` and `dashboard.storeView` both `true`, the node writes 32 random bytes as hex to `owner/storeview.key` at start and on reload (kept if present, mode 0640 like the public config, so the agent reads it through its group). Its mode is set to 0640 again at every start and reload; `dashboard.storeViewGroup` (a group name or number), when set, is given the file. The node does not use a key file that is a link, is not owned by the node's user, or can be read or written by others (the view answers 503 and says why), and does not replace one that is a link or someone else's. When the view is off the node removes the file. A process that cannot read the file cannot use the view.
- **What the key is worth.** The view returns documents as they are stored: the agent, not the node, takes out client addresses and the like before a browser sees them. Anyone who can read the key can read the node's three databases through the view, so the key is treated like an owner credential. Whoever shares the file's group shares it: on a host or container setup where that group id is used by other users or other containers (a shared volume, a common default group), set `storeViewGroup` to a group only the agent's user is in.
- **Changing the key.** Delete `owner/storeview.key` and restart or reload the node; the agent reads the new file on its next request.
- **Request.** Headers `x-storeview-time` (ms), `x-storeview-nonce` (16 to 64 hex) and `x-storeview-signature`: hex HMAC-SHA256 over `storeview-v1`, the audience, the time, the nonce, the method and the path with query, one per line. The audience is `activeledger-node:<API port>`, so a request made for one node on this machine does not work on another.
- **Replay.** The time must be within 30 s of the node's clock and not before the node started (the nonces seen before a restart are not kept), and a nonce is accepted once (kept for 125 s, over twice the window, at most 10 000 kept; past that the view refuses until some expire).
- **Answer.** Header `x-storeview-reply`: HMAC-SHA256 over `storeview-reply-v1`, the nonce, the status and the sha256 of the body. The agent checks it before using the body; a missing or wrong one is an error ("the node's answer is not signed with this agent's key"). The agent uses HTTPS when its `node` setting is `https`.
- **Where from.** Loopback only (the node's own `isLoopback`, on the connection's address). Anything else, and every request while the view is off, gets 404 like any unknown route, before the signature is checked. It is not a neighbour route: the firewall check does not open it.
- **Not through a proxy.** A reverse proxy on the same machine would make every caller look local. A request that carries `Forwarded`, `X-Forwarded-For`, `X-Real-IP` or `Via`, or arrived with a PROXY protocol header, is refused with 403 and the reason. A same-host proxy in front of the node API must not forward `/a/storeview/`, and the agent's `node` setting must be the node's own loopback address, not a proxy. A unix socket or a separate loopback listener for the view would remove the dependence on the address; it is a possible later change, not built.
- **Rate.** 20 signed requests a second, bursts of 40, for the whole view, counted after the signature check so an unsigned flood cannot use them up (the agent has its own per-owner limits in front of it).

## What it does not do

- Live is not streamed to the agent: it polls (see [Live rows](#live-rows)), so rows arrive every 2 s in node mode rather than as they are written.
- No new port and no unix socket: the node API already listens on loopback and the agent already reads `/a/status` there.

## Operator decision

Turning the view on lets the dashboard's owners read ledger documents through the agent, as direct mode already does. Showing ledger data on a dashboard reached from the internet is the operator's decision (see the guide's security page).

## Review

One independent review of this view asked for these before it is turned on for a node reachable from the internet, all made in the same pull request:

- the store's reserved ids and separator, mark, control and escape characters refused on the node (tested against the real storage process, whose events stream must never be reached), a 5 s limit on each read and at most 8 at once;
- requests carrying proxy headers, or the PROXY protocol, refused, and the proxy rule documented;
- the key file's mode set at every sync, a link or another user's file not used, an optional group, and how to change the key;
- pages with documents read and measured in chunks;
- nonces kept for over twice the window, and requests from before the node started refused;
- 404, not 403, to callers off the machine; the answer cap the same as direct mode (2 MiB); HTTPS to the node when configured.
