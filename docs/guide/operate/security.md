# Keeping it safe

What a node keeps secret, who it talks to, and what to put in front of it.

## Keys

Each node has one key pair, in the file `.identity` in the folder it runs from (or the file given with `--identity`). It is made on the first start if it is missing, as an RSA pair, and written readable by the owner only. It holds both halves: `pub.pkcs8pem`, the public key you put in every node's `neighbourhood`, and `prv.pkcs8pem`, the private key.

The private key is what makes the node a member of the network. It signs the node's votes and commits (from build 40300), the messages it sends other nodes when `security.signedConsensus` is on, and the transactions that change the network itself (assert, adding and removing nodes, hybrid rule changes). A hybrid node has an `.identity` of the same shape, and its key is what the network admits.

An `.identity` made before 5.1.0 keeps whatever permissions it had. Check it:

```
chmod 600 .identity
```

If a node's private key is lost or exposed, make a new identity and change the node's entry in the network (remove the node, then add it with the new public key: see [Nodes](nodes.md)). Other nodes only trust the public key in their neighbourhood list.

## What to protect

| What | Where | Why |
|---|---|---|
| `.identity` | node folder | the private key |
| `config.json` | node folder | the CouchDB address and password in `db.url`, when CouchDB is used |
| the data folder | `db.selfhost.dir`, `./.ds` by default | the whole ledger, including this node's volatile data |
| `contracts/` | node folder | compiled contracts and the `_LOCK.` files that stop a version running |

The node makes a new data folder, its database folders and the `_backups` folder readable by its own user only (`700`). It does not change a folder that already exists, which may be mounted from the host and owned by another user; if any user can write to the data folder, it logs a warning at start-up (if only its group can, a debug line), for information only. Fix that with `chmod 700` on the folder as its owner.

The embedded store has no login of its own. It binds to `127.0.0.1` (`db.selfhost.host`); leave it there. Anything that can reach it can read or rewrite the ledger.

## Which addresses may talk to a node

Nodes identify each other by address. Each entry in `neighbourhood` has a `host`, and a request to a node-only endpoint is accepted only when it comes from that address and names that node. The node does not read `X-Forwarded-For`, so nodes must reach each other directly, not through a proxy that changes the source address. A PROXY protocol header is ignored too: the node uses the address of the connection itself, unless that address is listed in `security.trustedProxies`, and only then takes the client address from the header. List only proxies you run, because whatever such a proxy names passes the neighbour and loopback checks. A node behind a load balancer that sends the PROXY protocol must list the balancer's address in `security.trustedProxies`; entries are exact IP addresses (no ranges or host names), and the node warns at start about any entry it cannot use and, once per address, about a PROXY header it ignored. An IPv4 client reached over IPv6 (`::ffff:10.0.0.5`) counts as its IPv4 address; any other IPv6 address is compared as IPv6, so a neighbour that connects over IPv6 must be listed by that address.

| Who may call | Endpoints |
|---|---|
| Anyone | `POST /` (send a transaction), `POST /a/encrypt` (deprecated: encrypt client side instead; the body must be an `$ADAC` packet, answered 400 otherwise, with at most `security.encryptMaxAdac` `$ADAC` entries and roles, `security.encryptMaxNodes` `$ADAR` objects nested at most `security.encryptMaxAdarDepth` deep, and `security.encryptMaxOutputBytes` of output a request), `GET /a/status`, `GET /a/hello` (a signed answer saying who the node is; only a known neighbour is told its version and build), `GET /a/locks` (a view of the locks held: stream id, holding umid and time; and the queue by umid only), `GET /a/locks/check` (releases locks held too long), `POST /a/stream` (read streams by id; volatile and ids that are not stream ids are refused with 403) |
| A neighbour, from its listed address | `POST /a/init`, `GET /a/all`, `GET /a/umid/...`, and the TCP stream on `port + 1` |
| This machine only (loopback) | `GET /a/hybrid/status`, `GET /a/hybrid/list`, `GET /a/hybrid/feeds`, `POST /a/hybrid/ban`, `POST /a/hybrid/unban` |
| This machine or a neighbour, with `remote` on | `GET /a/admin-reload` |
| This machine only, with the dashboard agent's signature | `GET /a/storeview/*` (only with `dashboard.storeView` on) |
| Registered hybrids, by signed request | `/h/*` |

Anything else is answered 403 or 404. Set your firewall to match: the node port open to neighbours, clients and hybrids; `port + 1` open to neighbours only; the store port closed.

A reverse proxy on the same machine connects to the node from loopback, so whoever can reach the proxy also passes the loopback check, unless the proxy sends the PROXY protocol and is listed in `security.trustedProxies`. To close the loopback routes to everyone but you, set `security.adminToken` in `config.json` to a long random string of letters and digits (`openssl rand -hex 32`). The node then answers the loopback routes (`/a/hybrid/*`, and `GET /a/admin-reload` from loopback) only when the request carries header `X-Activeledger-Admin` with that value, and gives the loopback-only detail of `GET /a/status` and `GET /a/locks` only with it; without it they answer as for any other caller. The `activeledger hybrid` and `activeledger reload` commands send it from the same `config.json`. Unset (the default) keeps the loopback check alone for a direct call from the machine itself. A request that may have come through a proxy needs the token, and with no token set the node refuses it. When the request carries a PROXY protocol header or a `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` or `Via` header, the loopback routes answer 403 (to a caller on this machine, with a message naming `security.adminToken`), and the loopback detail of `/a/status` and `/a/locks` is left out. When `security.trustedProxies` is not empty, `/a/hybrid/*` and `/a/admin-reload` need the token for every caller; the detail of `/a/status` and `/a/locks` stays available to a direct local reader such as the dashboard agent. The node logs a warning at start when `security.trustedProxies` is set and `security.adminToken` is not. A proxy or tunnel that adds none of these headers and does not send the PROXY protocol cannot be told apart from a caller on this machine, so set `security.adminToken` whenever any proxy or tunnel fronts the node. A neighbour's access does not change. `POST /a/stream` needs the token only for such a proxied request: a direct call from loopback still reads any document by id, as Activerestore needs.

Traffic between nodes is plain HTTP (and a plain TCP stream) unless you turn on `security.signedConsensus` and `security.encryptedConsensus` in `config.json`. Run the nodes on a private network or VPN, or turn those on. With either on, node traffic goes over HTTP only. A request sent with the `X-Activeledger-Encrypt` header may carry at most `security.maxEncryptedBodyBytes` of plaintext (default 128 KiB). The plaintext is the base64 text of the body, so the largest body before encoding is about 96 KiB; an encrypted consensus packet or reply from a neighbour at most `security.maxDecryptBytes` (default 2 MiB). A consensus packet gets the neighbour limit only when it comes from the configured address of a current neighbour under that neighbour's reference; any other packet gets the `security.maxEncryptedBodyBytes` limit. Neither can be set above 4 MiB, and a longer message is answered with `Decryption Error`. A client that sends a larger transaction has to send a smaller one, or send it unencrypted over TLS.

Each RSA block of 100 characters takes the node about a millisecond to decrypt, on the event loop, so a node limits how many blocks an address that is not a neighbour may have decrypted: `security.encryptedBlockBurst` at once (default 1400, and never fewer than one request of `security.maxEncryptedBodyBytes` needs with the node's key; a large `maxEncryptedBodyBytes` raises that floor, so 4 MiB allows about 42,000 blocks, around 40 seconds of decrypting, per address at once), then `security.encryptedBlockRate` more a second (default 500). IPv6 addresses are counted by /64. An address that belongs to a configured neighbour is not limited at all, and every client behind one address shares one budget: clients behind NAT, or behind a reverse proxy on the same machine that does not send the PROXY protocol (see `security.trustedProxies`), share the budget of the proxy, and a proxy running on a neighbour's address is not limited. The blocks of a request are counted from its ciphertext before anything is decrypted; a request that asks for more than the address has left is answered `429 Too Many Encrypted Requests` and takes nothing. The node keeps a budget for up to 4096 addresses; when all are in use and none has refilled, new addresses share one budget with four times the rate. Clients that send many transactions should send them unencrypted over TLS.

A request body over `security.maxRequestBytes` (16 MB by default), or a gzip body that inflates past it, is refused with 413. The TCP stream on `port + 1` closes a connection that does not come from a neighbour's listed address, and one that announces a frame longer than that limit; it reads only the message format nodes send each other, and drops a frame whose gzip inflates past the limit.

If only your own web pages call the node from a browser, set `CORS` to their origins (see [Configuration](configuration.md)) so other sites' pages are not given cross-origin access to the API. The default `["*"]` allows every origin.

## TLS

The node serves HTTP, not HTTPS. Put a reverse proxy with TLS in front of it for clients and for hybrids, and point them at the proxy. Keep node-to-node traffic on the node port directly, because the proxy would change the source address the neighbour check relies on.

The `/h/*` API, which hybrids use to follow the ledger, authenticates every request with a signature (`x-hybrid-signature`, over the hybrid's key hash and a timestamp within 60 seconds) but does not encrypt it. From build `51300` a supernode takes only `x-hybrid-request-signature`, which also covers the request's method, its `Host` header, its path and query, and a hash of its body, so the signature holds for that one request to that one supernode. Hybrids from 5.13.0 send both signatures; upgrade them before raising `build`. A proxy in front of the supernode must pass the `Host` header through unchanged (for nginx, `proxy_set_header Host $http_host;`), and the path and query as they were sent, not decoded or re-encoded (for nginx, a `proxy_pass` with no URI part, such as `proxy_pass http://supernode:5260;`). Otherwise the supernode answers 401. When hybrids connect over a network you do not control, give them the TLS endpoint as their upstream.

## Who may run a hybrid

`hybrid.admission` in the network's settings decides which keys may register as hybrids: `"open"`, or an allowlist of public keys or key hashes. A section with neither admits nobody. Change it on a running network from any node:

```
activeledger hybrid admission allowlist
activeledger hybrid allow <key>
activeledger hybrid deny <key>
```

`<key>` is a key hash, a PEM public key, or the path of a file holding one. Each is a change to the network's settings, so more than half of the nodes must sign it; see [Operating hybrids](../hybrid/operate.md). `deny` stops new registrations only. To keep one hybrid off a supernode without changing the network's rules, on that supernode:

```
activeledger hybrid ban <keyhash>
```

That is local to the node and is written to `hybrid-bans.json`. The key is refused on new requests at once: every `/h/*` request it makes is answered 403, so it cannot reconnect. A feed it already has open is not cut off instantly; the supernode closes it at its next heartbeat, about 10 seconds later. `unban` undoes it. A retired key is answered 403 in the same way.

`hybrid.minVersion` keeps old hybrid releases off the network: a hybrid below it stops applying items and reports itself outdated.

## The node dashboard

The node dashboard is off by default. When you turn it on it runs as a separate agent, under its own user, that cannot read `.identity` or `config.json`. What it can and cannot do, and how to reach it safely, are in [The node dashboard](../dashboard/security.md).

## Volatile data is private

A contract can keep data on a stream that is never shared: the volatile part. It stays on the node that wrote it. No node sends volatile data to another node, a hybrid or a client through its API, a restore never copies it, and a hybrid never downloads it. It can be read on the node's own host through the store port and Explorer; the dashboard shows it only when `dashboard.exposeVolatile` is on, see [the dashboard security page](../dashboard/security.md). Do not expect it to match between nodes, and do not treat it as a backup.

By default another namespace's contract can still read a stream's volatile data through the engine. A contract that creates a stream can restrict that with a read lock (`setReadLock`, build `50600`; see [the contract reference](../contracts/reference.md#who-may-read-a-stream)), so that only its own namespace reads the volatile part. This is an engine check, not isolation: contract code runs in the node's worker process as the node's user, and can reach the storage port or the data folder directly. Do not keep key shares or other secrets on a node that runs contracts from people you do not trust.

The one direct route is closed by default: a contract's network calls to the node's own storage port are refused (`security.contractEgress`, see [Configuration](configuration.md)). The storage has no login, so without that a contract could read or write any document, including another namespace's volatile data, with `HTTP.send("http://127.0.0.1:5259/...")`. By default a contract can reach nothing on that port: list the databases a namespace may use in `security.contractEgress.allow`, give the namespace `allowDatabases: true` in its `security.namespace.<namespace>.policy` (the deploy scan then accepts source that names those databases), or set `security.contractEgress.storage` to `"open"` to let every contract use custom databases (`activeledger_wallets` and the like; they are shared by all namespaces). No list can open the node's own databases (ledger, events, errors, error archive), or any request that mentions `volatile`, in any case and however it is escaped: those are refused to contracts outright, so key shares in volatile data cannot be read or written over HTTP. The guard applies from build `50600`. Keep the key shares in a stream created with a namespace lock and a read lock, and list only that namespace's databases. From the same build a contract is also refused connections to this machine's other ports (a signer, a wallet service, an admin page); a namespace that needs one sets `allowLocalhost` in its `security.namespace.<namespace>.policy`. From build `51300` this machine is also recognised by address: a contract's connection to a name (a hosts file alias, say) is refused when any address the name resolves to is a loopback address, unless the namespace has `allowLocalhost` or its `allow` list names that host or address without a path. Addresses on private networks are not refused, so contracts can still call services on the node's own network (a Docker network, say). From build `51360` a connection to any other machine uses TLS, unless the namespace lists the host in `allowHttp`; see [Configuration](configuration.md#security). The guard is a defence in depth inside the node's process, not isolation. A namespace that is allowed raw network modules (`http`, `net`, `tls`, `fetch`, `undici`) or `worker_threads`, `child_process` can hold on to live connections (a pooled keep-alive socket, `res.socket`, a pipelined request) or open a new isolate, none of which the guard sees; give a namespace those only if it is trusted, and keep contracts on the `HTTP` toolkit. The deploy scan refuses source that names a volatile path or a local URL, or that passes connection options (`agent`, `createConnection`, `lookup`, `dispatcher`, `socketPath`) to a request, but only a run-time guard can see a destination built while the contract runs.

## What is logged

The node logs to standard output (or to a file, with `log.format` `"json"` and `log.file`: see [Configuration](configuration.md#json-log-lines)), one line per event, with a level (`INFO`, `WARN`, `ERROR`, `FATAL`). Under systemd or pm2 the start-up progress is printed as plain lines instead of the chain display. Logs carry transaction ids, repair activity (`SPI ...`), neighbour changes and start-up steps. They do not carry transaction bodies. A failed commit is logged with its reason, because the client only gets a short message.

`"debug": true` adds `DEBUG` and `TRACE` lines, which include transaction ids as they arrive, and also returns full contract error text to the client. Keep it off in production.

The ledger itself records the sender's address with each transaction it commits. That is part of the data, not the log.
