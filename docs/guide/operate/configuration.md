# Configuration

`config.json` is the file a node reads when it starts. This page lists the keys you need to set, what each does, and what it defaults to.

The node reads `./config.json` from the folder it is started in (or the file given with `--config <file>`). If there is no file, the first start writes one from the defaults below and adds the node's own identity to `neighbourhood`. Any key can also be passed as a flag (`--debug`, `--port 5270`); a value in the file wins over a flag.

## The keys you set

| Key | What it does | Default |
|---|---|---|
| `chain.id` | **Required.** The chain this node belongs to: a whole number from 1, the same on every node of a network and fixed when the network is created. `1` means a test or local network that is not for production; use another number for a production chain. A node without it will not start. The first start records the id in `.chain` beside `.identity`, and a node whose configured id later differs from that file will not start. Nodes on different chains are not paired. See [Chain id](#chain-id). | `1` for a new node |
| `host` | The address and port the node listens on, as one string `ip:port`. | `"127.0.0.1:5260"` |
| `db` | Where the node keeps its data. See [Storage](#storage). | embedded store on port 5259 |
| `neighbourhood` | The list of every node in the network, including this one. See [Neighbourhood](#neighbourhood). | this node only |
| `consensus.reached` | The percentage of nodes that must vote yes before a transaction is committed. See [Nodes](nodes.md). | `60` |
| `tooFewNodesSeconds` | How long, in seconds, there have to have been fewer nodes available than consensus needs before this node refuses transactions at once, all but one in each such period, and the longest a transaction under way then waits for votes. `0` turns it off. With a value under about 5, a single request between nodes that goes unanswered can be enough to refuse transactions, as a node marked unavailable is asked again only after a few seconds. Each node uses its own value. A value that is not a number of `0` or more is not used: the default is, with a warning at start and from `check-config`. See [When too few nodes are available](nodes.md#when-too-few-nodes-are-available). | `15` |
| `security` | Switches that change how transactions are checked. See [Security](#security). | all off |
| `build` | The protocol level the node runs at. Raise it only after every node is upgraded. See [Nodes](nodes.md). | `51370` for a new node, or the network's level when joining one |
| `hybrid` | Rules for hybrid nodes that follow this network. Its presence on the ledger is what turns hybrids on: `activeledger hybrid enable`. See [Hybrid](#hybrid). | absent: hybrids off |
| `restore` | How gently a full restore treats the network. See [Restore](#restore). | not written; throttled, with history |
| `autostart.restore` | Start the restore engine (`activerestore`) beside the node. It repairs streams the node missed. Leave it `true`. | `true` |
| `debug` | Debug logging, and full contract errors returned to the client. | `false` |
| `remote` | Allow `GET /a/admin-reload` to reload this file without a restart. Only this host or a neighbour may call it. | `false` |
| `p2pStream` | Send consensus traffic to neighbours over a TCP connection instead of HTTP. | `true` |
| `p2pStreamServer` | Accept that TCP traffic. It listens on `port + 1` (5261 by default). | `true` |
| `p2pIdleTimeoutSeconds` | Close a TCP stream connection that has sent nothing for this long; the neighbour reconnects a few seconds later. `0` never closes one. | `300` |
| `p2pMaxConnections` | Most TCP stream connections held at once. | `1024` |
| `p2pQuietReplies` | Do not answer a neighbour's message with this node's vote when that vote was already handed to it, which removes about a third of the messages between nodes on a busy network. A neighbour that never gets the vote is sent it again after `p2pResendMs`, doubling the wait each try, so a dropped message costs a delay and not a vote. Inter-node comms (INC) keep answering as before. Safe in a mixed network. On by default; set `false` to turn it off. | `true` |
| `p2pResendMs` | First wait, in milliseconds, before this node sends its vote again to a neighbour that has not sent anything back (`p2pQuietReplies`). Doubles each try, up to 5 tries. Minimum 10. | `250` |
| `p2pSlimReplies` | Answer a neighbour's message over `p2pStream` with just the vote, not the whole transaction again. About half the bytes between nodes, and a higher sustained rate on a busy network. Safe in a mixed network: a node that is not on this release already reads such a message correctly. Has no effect on the signed or encrypted HTTP path. On by default; set `false` to turn it off. | `true` |
| `catchUp` | After a start, or when this node regains the quorum, ask a neighbour which transactions it committed that this node did not, and bring each affected stream up to the network's revision (the same repair as a failed vote, but without waiting for a transaction to touch the stream). It looks again every 10 minutes while in sync, from where the last look ended, and asks two neighbours each time. That point, and the transactions still to be settled, are kept in the events database (`catchup:since`). A gap larger than 5,000 transactions is left to a full restore. The same repair also runs a few seconds after this node gives up waiting for the locks of a transaction another node sent it (`IBL01`), so it takes that transaction if the other nodes commit it. On by default; set `false` to turn both off. | `true` |
| `configVersion` | Marks a file written by a current release. Set to `1` on a file you have checked. | `1` |

A node with a `hybrid` section needs `"build": 40300` for it to take effect.

## Chain id

Every node states which chain it belongs to:

```json
"chain": { "id": 1 }
```

- The id is a whole number from 1 to 2147483647. Every node in a network has the same one, chosen when the network is created.
- `1` is for testing and local networks. Use any other number for a production chain. Nothing enforces this, but a node on `1` that has neighbours outside its own machine logs a warning at start.
- A node refuses to start without the key, with a message that says what to add. A new install gets `"chain": { "id": 1 }` from the default file.
- The first start writes the id to `.chain` next to `.identity`. If the id in `config.json` is later changed, the node refuses to start, so a chain cannot be changed by editing a file. Remove `.chain` only after the node's data has been reset.
- A node that is on a different chain from a neighbour does not pair with it, and both log which ids differ. A neighbour from a release before this key sends no id and is still paired, so a network can be upgraded one node at a time.

**Upgrading an existing network:** add `"chain": { "id": 1 }` (or the id you choose for a production chain) to every node's `config.json` before starting the new release, and use the same value on every node. Do not mix ids in one network.

## Storage

`db` holds the store the node writes to. Every node in a network must use the same kind of store: the embedded one, or CouchDB.

| Key | What it does | Default |
|---|---|---|
| `db.selfhost` | Present: run the embedded store. Absent: use the CouchDB at `db.url`. | present |
| `db.selfhost.host` | Address the store binds to. Keep it on loopback; the store has no login. | `"127.0.0.1"` |
| `db.selfhost.allowHosts` | Extra host names (no port) the store answers to. It answers only requests whose `Host` is `127.0.0.1`, `localhost`, `[::1]` `db.selfhost.host` (bound to `0.0.0.0` or `::`, also this machine's own addresses), this machine's host name, or the host name in `db.url` (such as a container or service name), and refuses browser requests from pages it did not serve itself. POST and PUT bodies are taken as `application/json`; a caller that sends no `Origin` (a contract, a script) may also send them as `text/plain` or with no `Content-Type`. List a name here when you reach the store by another name on purpose: a reverse proxy, or the explorer opened by another host name or a LAN address, must be listed. One name may be given as a string; a port on an entry (`name:5259`) is ignored, as only the name is compared. | not set |
| `db.selfhost.port` | Port of the embedded store. A node made with `--port` uses `port - 1`. | `"5259"` |
| `db.selfhost.engine` | Storage driver. | `"level"` |
| `db.selfhost.dir` | Folder the data lives in. Written only when the node was set up with `--data-dir`. | not written; `./.ds` |
| `db.selfhost.cache` | `true` keeps a 30 second in-memory read cache of the ledger database. Off by default: on a busy node under 1% of reads hit it and it held hundreds of MB. Turn it on only for a read-heavy workload that re-reads the same streams. The events and error databases are never cached. See [Memory use](memory.md). | `false` |
| `db.selfhost.writeBufferMb` | Megabytes of LevelDB write buffer, per database. A bigger buffer flushes and compacts less often under sustained writes. Takes effect when the storage process starts. | `64` (`8` for the events and errors databases unless set) |
| `db.selfhost.cacheMb` | Megabytes of LevelDB block cache, per database, so the hot working set stays in memory. Takes effect when the storage process starts. | `256` |
| `db.selfhost.maxBodyBytes` | The largest request body the storage process reads, over HTTP or its local socket, before gzip is undone. A larger request is answered 413: over HTTP the connection is then closed; on the socket only that request is refused and its bytes dropped. Takes effect when the storage process starts. | `268435456` (256 MiB) |
| `db.selfhost.socket` | On by default: the node's own processes talk to the storage process over a local unix socket (a file in the system temp folder named for the storage port, readable only by the node's user) instead of HTTP. The same routes answer, only without the HTTP overhead. If the socket is not there a request goes over HTTP instead, so it cannot stop a node working. Set `false` to use HTTP only. The event feeds and requests with custom headers always use HTTP. A request that was sent and then lost with the connection fails and is not repeated, as with a dropped HTTP connection. Takes effect when the storage process starts. | `true` |
| `releaseHoldSeconds` | How long the host keeps the whole entry of a finished transaction, so a peer's late vote still finds it. Peers can vote up to 60 seconds late, so a value under 60 risks a late vote being treated as a new transaction. | `60` |
| `releaseStubSeconds` | How long after a transaction finishes the host drops everything about it except this node's own answer (vote, commit, error), for the rest of the hold. A late peer only needs that answer, so this frees most of the memory a finished transaction uses. Not used when it is not shorter than `releaseHoldSeconds`. | `5` |
| `releaseTailSeconds` | After that, how long the host keeps the record of the destroyed transaction to answer a late peer. Anything that could still use it has timed out by then, so a long tail only costs memory and host CPU (garbage collection): in a four minute test at 600 to 700 transactions a second, 10 seconds against the old 120 gave about 21% more throughput and a third less host memory. | `10` |
| `db.autostart` | `false` means you run the store as a separate process; the node checks it is up and refuses to start if not. | started by the node |
| `db.url` | CouchDB address with credentials, used when there is no `selfhost`. With `selfhost` the node fills it in itself. | placeholder |
| `db.database` | Name of the ledger database. | `"activeledger"` |
| `db.event` | Name of the events database. | `"activeledgerevents"` |
| `db.error` | Name of the error database the restore engine reads. | `"activeledgererrors"` |

## Neighbourhood

One entry per node. Every node's file must list the same nodes, with the same keys, or the nodes will not recognise each other.

```json
{
  "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----" },
  "host": "10.0.0.11",
  "port": 5260
}
```

`port` is a number when the node was set up with `--port`; a node set up without it writes `"5260"`. `identity.public` is the node's public key. Print it on that node with `activeledger --public`. The entry's `host` is also the only address that node is allowed to connect from: see [Security](security.md).

## Security

All of these are off unless you turn them on.

| Key | What it does | Default |
|---|---|---|
| `security.signedConsensus` | Nodes sign every message they send each other. | `false` |
| `security.maxEncryptedBodyBytes` | The largest plaintext of a request sent with `X-Activeledger-Encrypt`, and of an encrypted consensus packet that is not from a checked neighbour. The plaintext is the base64 text of the body, so the default allows a body of about 96 KiB. At most 4 MiB. | `131072` |
| `security.encryptedBlockRate` | RSA blocks (100 characters of plaintext each) that one address that is not a neighbour may have decrypted per second, after the burst. IPv6 addresses are counted by /64. | `500` |
| `security.encryptedBlockBurst` | How many such blocks one address may have decrypted at once. Never less than one request of `security.maxEncryptedBodyBytes` needs with the node's key, so a large `maxEncryptedBodyBytes` raises it (4 MiB: about 42,000 blocks). Addresses of configured neighbours are not limited. | `1400` |
| `security.maxBatchTransactions` | The most transactions one batch request (`$multi`) may hold. A larger batch is answered 400. | `100` |
| `security.helloBurst` | `GET /a/hello` answers a caller that is not a neighbour may have at once. IPv6 addresses are counted by /64. Neighbours are not limited. | `60` |
| `security.helloRate` | `GET /a/hello` answers such a caller may have per second after the burst; above it the answer is 429. | `10` |
| `security.helloGlobalRate` | `GET /a/hello` answers all callers that are not neighbours may have together, per second (and at once). Used only by requests their own address's allowance admits, so one address cannot use it up. | `200` |
| `security.encryptMaxAdac` | `POST /a/encrypt` (deprecated): the most `$ADAC` entries a request may list, and the most role names across them. A request above it is answered 413. | `100` |
| `security.encryptMaxNodes` | `POST /a/encrypt` (deprecated): the most objects with `$ADAR` one request may have encrypted. A request above it is answered 413. | `1000` |
| `security.encryptMaxAdarDepth` | `POST /a/encrypt` (deprecated): how many objects with `$ADAR` may sit inside one another. A request above it is answered 413. | `8` |
| `security.encryptMaxOutputBytes` | `POST /a/encrypt` (deprecated): the most characters of ciphertext one request may produce, the wrapped role keys and every nested level counted. A request that would pass it is answered 500 with the reason. | `33554432` |
| `security.encryptMaxRoleLength` | `POST /a/encrypt` (deprecated): the longest role name in `$ADAC`, in UTF-8 bytes as JSON writes it. Recipient keys must also be RSA keys of 1024 to 8192 bits with a public exponent of at most 65537. | `256` |
| `security.encryptMaxRsaBlocks` | `POST /a/encrypt` (deprecated): the most RSA blocks one request may have its role keys wrapped in, a block with a key of n bits counting as (n / 2048)² blocks. | `10000` |
| `security.encryptMaxKeyBytes` | `POST /a/encrypt` (deprecated): the longest recipient key text read, in characters; a 2048-bit public key PEM is about 450. | `16384` |
| `security.encryptMaxConcurrent` | `POST /a/encrypt` (deprecated): how many requests the node encrypts at once; more are answered 503 and may be sent again. | `4` |
| `security.maxDecryptBytes` | The largest plaintext of an encrypted consensus packet or reply from a neighbour. At most 4 MiB. | `2097152` |
| `security.encryptedConsensus` | Nodes encrypt those messages. With either of these on, consensus goes over HTTP, not the TCP stream. | `false` |
| `security.hardenedKeys` | Every transaction must give a new public key (`$nhpk`) for the identities it uses, so a key is used once. | `false` |
| `security.signedOutputs` | Output streams must be signed too, not only inputs. | `false` |
| `security.territorial` | Set `false` to turn off [territorial mode](nodes.md#territorial-mode): a `$territoriality` a client sends is taken off and the transaction is broadcast. | `true` |
| `security.contractIsolation` | `"inprocess"` runs contracts in the node's own process (for a network where only trusted people deploy). `"isolate"` refuses to run a contract unless an isolation backend is registered. | `"inprocess"` |
| `security.contractEgress.storage` | What contracts may do with the node's own storage port, which has no login of its own. Unset (the default) or `"deny"`: the port is closed to contracts except for what `allow` lists for their namespace (a database name starts `activeledger` with more after it, such as `activeledger_wallets`). `"open"`: a contract can also use any custom database with no list (these are shared: any namespace's contract can reach any of them, so keep secrets out of them). Whatever the mode, these stay refused: the node's own databases (ledger, events, errors, error archive, from `db.database`, `db.event`, `db.error` plus the defaults), any request that mentions `volatile` (in any case, however escaped, in its path, query or body), the storage's own routes (`_backup`, `_restore`, `_prune`, `_compact`, `_raw`) and creating or dropping a database are all refused, and so is a bare socket. `"allow"` switches the guard off. A contract may only GET (read) and POST (write), and only on the document routes (`GET /<db>/<id>`, `GET` or `POST /<db>/_all_docs`, `POST /<db>/_bulk_docs`, `POST /<db>`); every other verb and every other route is refused. A request that carries a body is allowed only where the body can be read: the `HTTP` toolkit and a `fetch` with a string body. Applies from `build` 50600. | not set |
| `security.contractEgress.protect` | More ports to keep contracts off, besides the node's own storage (`db.selfhost.port`, and the port of `db.url`): a list of port numbers. For a storage reached on another port, or a second store. | not set |
| `security.contractEgress.timeoutSeconds` / `.maxResponseBytes` | What one contract call may use for its network requests: how long a request may take (default `5`) and how much response it may read in total (default `2097152`, 2 MB); a request past either is dropped. A request a contract starts is also cancelled when its call ends, so nothing lands after its transaction has moved on. Applies from `build` 50600. | `5`, `2097152` |
| `security.contractEgress.allow` | Only needed with `storage: "deny"`: an object keyed by namespace (or `namespace/contract`) whose values list the `host:port/database` entries that namespace may reach, for example `{ "varnir": ["127.0.0.1:5259/activeledger_wallets"] }`. A path matches whole segments, resolved and decoded first. The always-refused list above is not overridden by anything listed. Contracts in the `default` namespace are never restricted. | not set |
| `security.contractEgress.verifyTls` | `true`: a contract's requests through the `HTTP` toolkit to an `https` address must present a certificate that verifies (trusted issuer, matching name), or they fail. Off by default, as before, so self-signed services keep working. Only the toolkit is affected: a namespace allowed raw network modules makes its own TLS choices, and the node's own requests are unchanged. | `false` |
| `security.namespace.<namespace>.policy.requestTimeoutSeconds` / `.maxResponseBytes` | This namespace's own limits on a contract call's network requests, in place of `security.contractEgress.timeoutSeconds` / `.maxResponseBytes`. The limits apply to every request a contract makes (public hosts and local ports too), whatever timeout the contract passes; a request past either returns no data (`data: null`) to the contract, it does not throw. Raise them for a namespace that calls slow or large services. | not set |
| `security.namespace.<namespace>.policy.allowDatabases` | `true` lets contracts of that namespace use every custom database on the node's storage; a list of database names (`["activeledger_wallets"]`) lets them use exactly those and no others (`["*"]` is the same as `true`). Custom databases are those (a name that starts `activeledger` with more after it, such as `activeledger_wallets`), GET and POST on the document routes only. Prefer the list. Like the other namespace policy flags it is also what the deploy scan checks: a contract whose source names a custom database path is refused at deploy unless the flag is set, and the node's own databases are refused whatever the flag. It never opens the node's own databases or anything that mentions `volatile`. Only `true` or a list counts. Custom databases are shared by every namespace that is allowed them. | not set |
| `security.namespace.<namespace>.policy.allowLocalhost` | `true` lets contracts of that namespace connect to this machine (localhost, `127.x`, `::1`) on ports other than the storage's, and write such a URL in their source. From build 50600 a contract is otherwise refused those connections and the deploy scan refuses the URL. It never opens the storage port: the always-refused list under `security.contractEgress.storage` still applies. Only the value `true` counts. | not set |
| `security.namespace.<namespace>.std` / `.external` | Modules that contracts of that namespace may import besides the Activeledger ones, by the exact name the contract writes: Node's own in `std` (`["node:crypto"]`), npm packages in `external`. Write the namespace in lower case. Keep the lists equal on every node. `node:ffi` (native libraries, Node 26) is also checked while a contract runs, for the contract and for every package it uses: it works for a namespace that lists `"node:ffi"`, for example `"std": ["node:ffi"]`, and not for others. Adding or removing `"node:ffi"` applies when the node is restarted, not on a reload: deploy contracts that import it after the restart. This is not a separation between packages: contracts and the packages they use share the node's worker process, so list only packages you trust. A library that such a contract opens can be used by any code the contract hands it to, in another namespace too. What a native library does is not checked by the node, so list it only for contracts whose use of it you know. On a hybrid it is not available. |
| `security.namespace.<namespace>.allowHttp` | Hosts that contracts of that namespace may connect to without TLS from build `51360`, for example `["rates.internal:8080"]`. Each entry is the exact host as the contract writes it, with its port when that is not 80: no scheme, path or wildcard. Write the namespace in lower case. It covers every connection without TLS to that host and port, not only `http`. **It must be the same on every node**: it decides what a contract may do, so nodes with different lists vote differently. `check-config` warns of an entry that allows nothing. | not set |
| `security.maxRequestBytes` | The largest request body the node accepts. | `16777216` (16 MB) |
| `security.transactionIdCheck` | What a node does from build `51370` with a transaction from another node whose `$umid` is not the one its content gives, or whose time of submission does not fit (see `security.clockDriftMs`). `"log"` writes a warning, at most one line every ten seconds for each reason, and carries on; `"enforce"` votes no. Set `"enforce"` only when every node is at `51370` or later and none logs these lines: see [Moving to build 51370](upgrading.md#moving-to-build-51370). Any other value is read as `"log"`. | `"log"` |
| `security.clockDriftMs` | How far, in milliseconds, the time another node stamped on a transaction with an `$expire` may be from this node's clock, from build `51370`. A transaction can wait more than a minute on its entry node, so keep it at `120000` or more, and higher when `queue_retry` or `AL_QUEUE_MAX_WAIT_MS` is raised, since both let one wait longer. `check-config` warns below `120000` and above `900000`. Keep the nodes' clocks synchronised. | `300000` |
| `security.trustedProxies` | Addresses of proxies allowed to name the client address with a PROXY protocol header, for example `["10.0.0.2"]`. From any other address the header is ignored and the connection's own address is used for the neighbour and loopback checks. See [Security](security.md). | `[]` |
| `security.adminToken` | When set, the routes this node answers for its own machine (`/a/hybrid/*`, `GET /a/admin-reload` from loopback, the loopback detail of `/a/status` and `/a/locks`) also need header `X-Activeledger-Admin` with this value, so a reverse proxy on the same machine does not open them. Use letters and digits only. The `activeledger hybrid` and `reload` commands send it from `config.json`. Required for `/a/hybrid/*` and `/a/admin-reload` when `security.trustedProxies` is not empty, and for every route listed when the request carries a proxy header (PROXY protocol, `Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP`, `Via`): unset, those routes then answer 403, with a message naming this setting to a caller on this machine. Set it whenever any proxy or tunnel fronts the node. See [Security](security.md#which-addresses-may-talk-to-a-node). | not set |
| `security.deploy.allowlist` | List of identity stream ids. When set, only those identities may claim a namespace or deploy a contract. | not set |
| `security.deploy.enforceContractOwnership` | Only the identity that deployed a contract may update it. | `false` |

## Hybrid

The rules every supernode applies to hybrid nodes. All four keys are required: a section missing one is invalid. Unknown keys are refused, so a typo cannot become a rule. `activeledger hybrid enable` writes `admission` as `{ "allowlist": [] }` (nobody may register until a key is allowed), `required` as `[]`, `window` as `{ "days": 30 }` and `minVersion` as `"5.1.0"`; `activeledger hybrid enable open` sets `admission` to `"open"`.

| Key | What it does | Default |
|---|---|---|
| `hybrid.admission` | `"open"`, or `{ "allowlist": [...] }` holding public keys or key hashes that may register. | required |
| `hybrid.required` | Stream ids every hybrid must hold. | required |
| `hybrid.window.days` | How many days of history a hybrid keeps. A whole number, 1 or more. | required |
| `hybrid.minVersion` | The oldest hybrid release allowed to follow the network. | required |

Once the network is asserted the rules live on the ledger and are changed with `activeledger hybrid ...`: see [Operating hybrids](../hybrid/operate.md).

`hybridMaxFeeds` (default `32`) is separate and local: the most hybrid feeds this one supernode serves at once.

`hybridSendRejected` (default `true`) is local too: whether this supernode tells connected hybrids which transactions it refused. See [What its supernode refused](../hybrid/operate.md#what-its-supernode-refused). *From the release after 5.28.0.*

## Restore

Read by `activerestore --full`. A generated file has no `restore` section, and each value is optional: whatever is left out keeps its default.

| Key | What it does | Default |
|---|---|---|
| `restore.throttle` | `false` turns the throttle off. Or an object with the values below. | on |
| `restore.throttle.pauseMs` | Pause before each stream is fetched. | `5` |
| `restore.throttle.batch` | Streams per batch. | `100` |
| `restore.throttle.batchPauseMs` | Extra pause after each batch. | `200` |
| `restore.throttle.slowMs` | A fetch slower than this doubles the back-off. | `400` |
| `restore.throttle.maxBackoffMs` | The most back-off added to each pause. | `5000` |
| `restore.maxStreams` | The most stream ids read from one node's stream list. A longer list is cut there, logged, and the restore exits 1 after restoring what it read. | `10000000` |
| `restore.history` | `false` skips the history pass. Or an object with `minAgree`, `walkLimit` (default `1000000`), `hopDelayMs` (default `50`). | on |

See [Restoring a node](restore.md) for what these mean in practice.

## Less common keys

| Key | What it does | Default |
|---|---|---|
| `cpus` | How many worker processes run contracts: a number (`6`) or a percentage of the physical cores (`"50%"`, rounded to the nearest whole worker, never fewer than one). Fewer workers use less memory; see [Memory use](memory.md). | half the machine's physical cores, at least one |
| `max_memory` | Memory limit of each worker, in MB. | `1500` |
| `worker_semi_space` | Caps the young-generation size of each worker process, in MB (V8 `--max-semi-space-size`), 1 to 64. Smaller means less memory per worker (about 800 MB less per node with 12 workers, at 4 MB, light contracts) but more frequent garbage collection, which cost 23 to 29% of throughput on a contract doing real work per transaction. See [Memory use](memory.md). Off by default; try it only if your contracts are light, and measure. `0` leaves V8's own sizing. A value that is not a whole number in range is ignored with a warning in the log. The limit set by `max_memory` is unaffected. | `0` |
| `contractMaxTimeout` | The longest a contract may run, in minutes. | `20` |
| `contractCheckTimeout` | How often a running contract is checked against its timeout, in ms. | `10000` |
| `ipcBatching` | Experimental. Send runs of peer broadcasts to a worker as one message. Measured no gain on one machine; it may help where nodes are on separate machines. | `false` |
| `ipcSerialization` | Experimental. `"advanced"` sends messages between a node and its workers as V8 structured clones instead of JSON. It keeps `undefined` keys and dates that JSON drops, so it is not a drop-in change. Measured no gain. Anything else means JSON. | `"json"` |
| `log.format` | `"json"` writes the node's log as one JSON object per line instead of coloured text. See [JSON log lines](#json-log-lines). | `"text"` |
| `log.file` | With `log.format` `"json"`: the file the lines are appended to, instead of standard output. | none |
| `dashboard.enabled` | Writes the reduced `owner/config.public.json` that the node dashboard's agent reads. See [Turn it on](../dashboard/enable.md). | `false` |
| `dashboard.exposeVolatile` | Lets the dashboard show volatile data, only while the node is running and its audit chain is intact. See [what is hidden](../dashboard/using.md#what-is-hidden-by-default). | `false` |
| `dashboard.publicConfig` | Where the reduced config is written. | `owner/config.public.json` |
| `dashboard.storeView` | Serves the dashboard agent a read-only, signed view of the node's databases on the node's API, from loopback only. See [Reading the store through the node](../dashboard/enable.md#reading-the-store-through-the-node). | `false` |
| `dashboard.storeViewKey` | Where the node writes the key the agent signs with, relative to the node's folder. | `owner/storeview.key` |
| `dashboard.storeViewGroup` | A group (name or number) the node gives the key file. Unset, the file keeps the group of its folder. | none |
| `debugToClient` | For development only, never for production. Puts the node's whole internal transaction, with every node's vote, into the client's reply as `$debug`. | `false` |
| `proxy` | A string used in place of the port when the node works out its own reference (sha1 of host + proxy + network). Set it to the port the other nodes list for this node when that differs from this node's own port (a node behind a proxy). Use `neighbourhoodRemap` instead to map the hash. | none |
| `neighbourhoodRemap` | An object mapping a node's reference hash to another reference hash, for a node whose reference differs from the one the network computes for it (a node reached through a proxy, say). It applies to this node's own reference and to each neighbour's. | `{}` |
| `gzip` | Compress the requests of 16 KB or more that this node sends to neighbours over HTTP. | `true` |
| `queue_retry` | When above `0`, the most times a queued transaction is retried before the node gives up on it. At `0` the node gives up on how long the transaction has waited (7 seconds). In [territorial mode](nodes.md#territorial-mode) each node in the ring can wait this long in turn, so allow for it in client timeouts. | `0` |
| `rebaseThrottle` | How many calls from a known neighbour (a status knock or a hello) the node answers before it rebuilds its view of the neighbourhood. | `8` |

The generated file also carries `CORS` and `experimental`. Nothing reads `experimental`.

`CORS` lists the browser origins the node's API answers cross-origin. While it holds `"*"` (the generated default, and a config without the key), every response carries `Access-Control-Allow-Origin: *`, as before. Set it to exact origins, for example `["https://app.example"]`, and the node echoes a request's `Origin` back only when it is listed (scheme, host and port; case and a trailing `/` do not matter), with `Vary: Origin`; any other origin gets no `Access-Control-Allow-*` headers, and preflight `OPTIONS` requests are answered the same way. Entries that are not text are not used. An empty list, or one with no usable entry, allows no origin: no `Access-Control-Allow-*` headers are sent. The node warns at start about either. Only a missing or `null` `CORS` counts as `["*"]`. This only affects browsers: SDKs, the CLI and other nodes do not send or need these headers.

## JSON log lines

Off by default. With no `log` section, or `"format": "text"`, the node logs exactly as before: the same text, the same bytes, and no extra work per line. Contracts see no difference in either format: they get the same `ActiveLogger` as before, with the same methods, the same `fatal()` errors and the same exceptions. To turn it on:

```json
"log": { "format": "json", "file": "log/activeledger.jsonl" }
```

Each line is one JSON object:

```json
{"ts":"2026-12-21T10:15:02.114Z","level":"ERROR","pid":48211,"msg":"Failed to rebroadcast","code":"1610","data":{"code":1610,"umid":"..."}}
```

| Field | What it holds |
|---|---|
| `ts` | When, as an ISO 8601 time in UTC |
| `level` | `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR` or `FATAL` |
| `pid` | The process that wrote it: the node's main process or one of its workers, as the text line's `(Activeledger/<pid>)` |
| `msg` | The message, as the text line has it (line breaks and quotes escaped by JSON, so a message cannot start a line of its own) |
| `code` | Only when the logged object has a `code` (or `error.code`) that is one of the engine's own error codes (`950`, `1000`, `1100`, `1200`, `1220`, `1225`, `1230`, `1242`, `1300`, `1400`, `1401`, `1500`, `1510`, `1600`, `1610`, `1700`, `1710` and `1800`, such as `"1610"`) or a system error name (such as `"EADDRINUSE"`), as a string. Never on a contract's line, and never from anything a contract threw or rejected with, even when engine code logs it. Many errors are logged without one, so a missing `code` does not mean a line is harmless |
| `data` | The logged object, when a message is logged with it, as the text line prints it (an error shows only its own fields, such as `code`) |
| `vm` | `true` when the line was written while contract code ran (or from a timer, promise or listener it started), with code from a contract's folder on the stack (a getter or `toJSON` of something a contract returned, run later by the node), or is about an error or rejection that came out of contract code. Such a line has no `code`, and neither has a line whose origin cannot be worked out; its object stays under `data`, so a contract cannot raise a code the updater's health gate or the dashboard counts |
| `stack` | Trace lines only (`debug` on) |
| `truncated` | When `msg` or `data` was longer than 65,536 characters and was cut there: `["msg"]`, `["data"]` or both. A cut `data` is kept as text |

- The format is decided once, when each process starts, from the `log` section of the config file (never from a command line flag). A change needs a restart; `activeledger reload` does not change it.
- A `log` value the node does not use (not an object, a `format` other than `"text"` or `"json"`, or `file` without `"format": "json"`) is ignored with one warning, and the node logs text. Only `"format": "json"` with a `file` that cannot be used stops the node from starting.
- It covers the node's main process and its workers. The self-hosted database and the restore engine are separate programs and keep writing text to standard output.
- Without `file`, the lines go to standard output. They never go through the start-up progress display, so during start-up they may be printed between its lines.
- What the JSON lines need (where they are written, how a contract's line is told apart, the built-in functions they use) is fixed when the process starts and kept out of contract code's reach. Contract code that assigns `ActiveLogger.log`, `sink`, `isVMRuntime` or `enableDebug` changes what its own calls do, as it does with text lines, but not how the node's own lines are written. Replacing built-in methods (`Array.prototype`, `String.prototype`, `JSON`, `Error.captureStackTrace` and the like) does not change them either; while something is added to `Object.prototype` or `Array.prototype` that JSON could pick up (`toJSON`, `vm`, `code`, `error`), lines get no `code`.
- One difference between the formats concerns hostile contracts only: with text lines, contract code that sets `ActiveLogger.log` to something that is not a function (`undefined`) breaks every later log call in that worker process, the node's own included, and one that redefines it with `Object.defineProperty` takes over every later call. With JSON lines, the first only breaks the contract's own calls, and the second throws in the contract. On a network where some nodes log JSON and others text, such a contract can therefore make the nodes behave differently. Honest contracts are not affected.
- The node's own default namespace contracts (`default_contracts/`) are trusted: what they log keeps its `code`. Work the node does for a contract (reading a volatile or a stream it asked for, handling an unhandled rejection) also logs as the node. Contracts run in the node's process, so one that writes to the log file itself is not stopped by this; the updater reads codes only from lines in the engine's shape, and a node that runs contracts it does not trust should not rely on its log for the health gate.
- With `file` (a path relative to the node's folder, or absolute), the node opens it for appending when it starts. A new file is created mode 0640, owned by the node's user; an existing file keeps its mode. It is never opened through a symbolic link, and anything other than a regular file (a folder, a FIFO, a device) is refused without waiting on it: the node does not start, and says why.
- Each line is written whole, however many writes that takes. If a write fails part way (a full disk), the next line starts on a line of its own, so the cut line does not run into it; readers skip a line that is not JSON.
- The node does not rotate the file, and any rotation works. With `logrotate`, both the default (the file renamed, with or without `create`) and `copytruncate` work: the node checks the path at most every 5 seconds, and after a failed write, and opens it again when another file (or none) is there, with the same checks. So within 5 seconds of a rotation the lines go to the new file, where the agent and the updater read them. A symbolic link put at the path is not followed; the node keeps writing to the file it has open.
- The agent reads the lines as JSON only when the node's public config (written with `dashboard.enabled`) says `log.format` is `"json"`; the updater only when its config has `node.logFormat: "json"`. For the dashboard's agent to read it (`log` in `agent.json`), put the file in a folder the node's user owns with group `al-agent` and mode 2750 (setgid), as the `owner/` folder is in [Turn it on](../dashboard/enable.md). New files then take the group `al-agent`, and 0640 lets the agent read them. The updater's [health gate](../dashboard/updates.md#the-health-gate) reads the same file as `node.log`.

## After the network is asserted

`activeledger --assert` moves `neighbourhood`, `consensus`, `security` and (at build 40300 or later) `hybrid` on to the ledger. Every node rewrites its `config.json` without them, saves the old file as `config.json.bak`, and adds two keys:

| Key | What it does |
|---|---|
| `network` | The id of the ledger stream that now holds the network's settings, as `"<id>@assertion"`. Written by the node; do not edit it. |
| `__base` | The folder the `activeledger` package runs from. Written by the node; do not edit it. |

From then on the node reads those four sections from the ledger at start-up. A change to them is a transaction, not an edit to the file: see [Nodes](nodes.md).

## An annotated example

Three nodes, embedded storage. This is what each node's file looks like before assert; only `host` and the file's own path differ between nodes.

```json
{
  "configVersion": 1,
  "host": "10.0.0.11:5260",
  "chain": { "id": 1 },
  "build": 51370,
  "debug": false,
  "remote": false,
  "p2pStream": true,
  "p2pStreamServer": true,
  "db": {
    "selfhost": { "host": "127.0.0.1", "port": "5259", "engine": "level" },
    "database": "activeledger",
    "event": "activeledgerevents",
    "error": "activeledgererrors"
  },
  "consensus": { "reached": 60 },
  "tooFewNodesSeconds": 15,
  "security": {
    "signedConsensus": false,
    "encryptedConsensus": false,
    "hardenedKeys": false,
    "contractIsolation": "inprocess"
  },
  "hybrid": { "admission": { "allowlist": [] }, "required": [], "window": { "days": 30 }, "minVersion": "5.1.0" },
  "autostart": { "restore": true },
  "neighbourhood": [
    { "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...node 1...\n-----END PUBLIC KEY-----" }, "host": "10.0.0.11", "port": 5260 },
    { "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...node 2...\n-----END PUBLIC KEY-----" }, "host": "10.0.0.12", "port": 5260 },
    { "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...node 3...\n-----END PUBLIC KEY-----" }, "host": "10.0.0.13", "port": 5260 }
  ]
}
```

Check a file before starting the node:

```
activeledger check-config
```

You should see `./config.json is valid`. It exits 2 with the reason when the file is missing, is not JSON, or has no `host` or `db`. From 5.19.0 it also checks the chain id, the `hybrid` section, `consensus.reached`, and each `neighbourhood` entry: address, port, a public key that can be read, nothing listed twice, and an entry for this node. It prints a `warning:` line for what the node accepts but you may not want, such as a node that lists only itself.

## Change the config from a file

*From 5.19.0.* `activeledger config` changes `config.json` for you, from a file of operations. Run it in the node's folder as the node's own user, on Linux. It refuses to run as root, so a container that runs the node as root cannot use it. Every option, field and refusal is in [The activeledger command](../cli/activeledger.md#change-the-config-from-a-file).

| Command | What it does |
|---|---|
| `activeledger config apply --local <file>` | Check the file and the config it would make, show what differs, ask for `yes`, back up, write |
| `activeledger config pending` | List the changes owners approved in the dashboard, and whether each can be applied now |
| `activeledger config apply [<id>]` | Apply [a change from the dashboard](../dashboard/neighbours.md) |
| `activeledger config apply --setup <file>` | The same, for the first setup of a node that has never run. The [install wizard](../dashboard/install.md) makes this file |
| `activeledger config show-diff --local <file>` | Show what differs and change nothing (`--setup` as well) |
| `activeledger config validate` | Check `config.json` with this node's key, recorded chain and waiting nodes. Exit 2 when it is not valid |
| `activeledger config rollback [<backup id>]` | Go back to the config from before the last change, or to one backup |

`--yes` skips the question, never a check. `--json` prints the result for a program. The commands exit 0 when done and 1 when refused; `validate` exits 2 when the config is not valid.

```json
{
  "v": 1,
  "kind": "activeledger.config-change",
  "ops": [
    { "op": "neighbour.add", "host": "10.0.0.14", "port": 5260, "name": "hull" },
    { "op": "set", "key": "debug", "value": false }
  ]
}
```

| Operation | Fields |
|---|---|
| `neighbour.add` | `host`, `port`; optional `name`, `identity`, `attest`. Without `identity` the node is kept as waiting |
| `neighbour.key` | `host`, `port`, `identity`; optional `attest`. Gives a waiting node its key, or replaces a listed node's |
| `neighbour.address` | `host`, `port`, `to` (`host`, `port`). The node moved |
| `neighbour.name` | `host`, `port`, `name` |
| `neighbour.remove` | `host`, `port` |
| `set` | `key`, `value`. Only `debug`, `autostart.restore` and `catchUp` |
| `self`, and `set` for `chain.id`, `consensus.reached`, `build`, `dashboard.enabled`, `dashboard.agentShare` | Only in a `--setup` file |

Anything else is refused: change it by hand. This node's own entry is refused too, and so is any change to the nodes once the network is [asserted](#after-the-network-is-asserted).

- **Restart the node** after a change. A reload does not take up a changed neighbourhood.
- **Make the same change on every node**, one node added or removed at a time, and finish it everywhere before the next. Each node counts votes over its own list.
- **Names and waiting nodes** are in `owner/neighbours.json`, not in `config.json`: every node's `neighbourhood` must read the same to be asserted, and a node cannot start with an entry that has no key.
- **Backups** are in `config-backups/`, the last ten, readable by the node's user only. Each holds `config.json` and `owner/neighbours.json` from before one change. A rollback is backed up as well, so you can go back to where you were by its id. A rollback puts back the whole `config.json`, also what you changed by hand since, and refuses to leave a node that would start as a network of its own.
