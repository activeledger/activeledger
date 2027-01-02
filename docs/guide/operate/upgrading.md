# Upgrading

What changes for a running network when its nodes move to a newer release: 5.12.x and 5.13.x, then 5.14 to 5.16, then 5.17.0, then 5.18.0 (build `51350`), then 5.20.0 (build `51360`), then build `51370`. Builds and the order to upgrade nodes in are in [How many nodes, consensus, builds and upgrades](nodes.md).

## After 5.22.0: check the storage port

No change to `build`. From the release after 5.22.0 a node does not start while another process has its database open or listens on its storage port (`db.selfhost.port`, 5259 unless you changed it). It waits 15 seconds, then exits 1 with `Database Not Started` and the reason. Up to 5.22.0 such a node could start and seem to work, because its own processes also reach the storage over a local socket.

Two things can hold the port: another program, or a storage process that an earlier run of the node left behind when its main process alone was killed (`kill -9`, the out-of-memory killer). Check each node before the new release starts:

1. Stop the node as you normally do (`activeledger stop`, or its service).
2. See whether anything still listens on the port, and whether a storage process is left (on macOS use `lsof -nP -iTCP:5259 -sTCP:LISTEN` for the first):

    ```
    ss -ltnp | grep ':5259 '
    ps -eo pid,lstart,args | grep '[s]elfhost.js' | grep ' 5259 '
    ```

3. No line from either: go on to step 4. Otherwise:
    - **`selfhost.js`** is a storage process that outlived its node. `activeledger stop` does not find it when `.PID` names a newer one. If other nodes run on this machine, check that the port is this node's own, then end it with `kill <pid>`, without `-9`, so it closes its databases.
    - **Another program:** set `db.selfhost.port` in the node's `config.json` to a free port, or move the program. Change the port too in anything that reads the storage directly.
4. Start the new release.

If the node logs `Database Not Started`, see [Troubleshooting](troubleshooting.md#starting-and-stopping).

## Moving from 5.13 to 5.16

5.14.0, 5.15.0 and 5.16.0 add the node dashboard, its agent and updater, and JSON log lines. They have no wire change and no new build level, so upgrade the nodes in any order and leave `build` alone. Everything new is off unless you turn it on (`dashboard.*`, `log.*`); see [Configuration](configuration.md) and [The node dashboard](../dashboard/index.md).

## Changes after 5.17.0

No change to `build`, and nothing to do before upgrading.

- **`check-config` checks more.** It now also reads the chain id, `hybrid`, `consensus.reached` and each `neighbourhood` entry, so a file it accepted before can be reported as not valid, with exit code 2. New reasons are the same key on more than one entry, no entry for this node (without `neighbourhoodRemap`), and no `consensus.reached`. A script or CI job that stops on that code may need the config corrected first. The node itself does not refuse to start for these new checks.
- **Start-up warning.** A node that lists only itself, and has not been asserted, logs that it is a complete network of one.

## Changes in 5.17.0

These apply to a node that runs 5.17.0. None of them changes `build`.

- **Admin routes and a reverse proxy.** `/a/hybrid/*` and `GET /a/admin-reload` from loopback need `security.adminToken` when the request carries a proxy header (PROXY protocol, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` or `Via`) or when `security.trustedProxies` is set; a listed neighbour's access to `/a/admin-reload` is unchanged. The loopback detail of `/a/status` and `/a/locks`, and loopback reads of `POST /a/stream`, need it only when the request carries a proxy header. Without a token those routes answer 403 (or leave the detail out). If a reverse proxy or tunnel fronts a node, set `security.adminToken` (letters and digits, for example `openssl rand -hex 32`) in its `config.json` and restart it. The `activeledger hybrid` and `activeledger reload` commands send the token from the same file. See [Security](security.md#which-addresses-may-talk-to-a-node).
- **`CORS` is read.** From this release the `CORS` list is applied: `["*"]` (the generated default, and a missing or `null` key) allows every origin as before; a list of origins allows exactly those; an empty list, or one with no usable entry, allows no origin. A browser app that calls a node whose `CORS` is not `["*"]` must have its origin in the list. SDKs, the CLI and other nodes are not affected. See [Configuration](configuration.md#less-common-keys).
- **Start-up warnings.** A node logs a warning at start when `build` is below `51103`, when `security.trustedProxies` is set and `security.adminToken` is not, and when `CORS` has an entry it cannot use or lists no origin.
- **Live in node mode.** The dashboard's Live tab works with `storage.mode: "node"`, by polling the node every 2 s. Both the node and the agent need 5.17.0; an agent on an older node says to update the node. Update the node too, because an older node's Explorer pages are not filled past volatile rows.
- **Volatile data is blocked, not masked.** With `dashboard.exposeVolatile` off (the default), Live drops rows that name volatile data and leaves nothing in their place; the `[volatile hidden]` placeholder and the "Volatile streams hidden" count are gone. Explorer pages carry no volatile count (and in direct mode no `total_rows` or `offset`), and a page is filled past volatile rows, so it has `limit` rows whenever the range holds that many others. Refused paths in the audit log show `[blocked]` for each part that names volatile data. The node and the agent log at start whether volatile data is blocked or exposed; the node logs it again on reload.
- **`POST /a/encrypt` (deprecated).** The body must be a well-formed `$ADAC` packet (400 otherwise). Requests above `security.encryptMaxAdac` (100 entries and role names), `security.encryptMaxNodes` (1000 `$ADAR` objects) or `security.encryptMaxAdarDepth` (8) are answered 413; role names are at most `security.encryptMaxRoleLength` (256) UTF-8 bytes; recipient keys must be RSA public keys of 1024 to 8192 bits, with a public exponent of at most 65537 and at most `security.encryptMaxKeyBytes` (16384) characters. Output is bounded by `security.encryptMaxOutputBytes` (33554432) and RSA blocks by `security.encryptMaxRsaBlocks` (10000). At most `security.encryptMaxConcurrent` (4) requests are encrypted at once; more get 503.
- **`ActiveCrypto.Secured.encrypt()`.** Library callers get the same limits as the endpoint, and `data` must be an object. Pass a second `limits` argument to change them.
- **`GET /a/hello`.** A caller that is not a known neighbour gets `security.helloBurst` (60) answers, then `security.helloRate` (10) a second, per address and IPv6 /64, and 429 above that. All such callers together share `security.helloGlobalRate` (200) a second. Known neighbours are not limited.
- **Neighbour pairing.** Once a neighbour has answered a signed hello, or reported build 50900 or above, a non-hello answer puts it in `mismatch`. A neighbour downgraded below 5.9.0 shows `mismatch` until the nodes pairing with it restart.
- **Storage body limit.** `db.selfhost.maxBodyBytes` (default 268435456, 256 MiB, before gzip) caps a request body. Over HTTP a larger body gets 413 and the connection is closed; on the local socket only that frame is refused. Takes effect when the storage process starts.
- **Environment settings.** `AL_QUEUE_MAX_WAIT_MS`, `AL_QUEUE_RECHECK_MS`, `AL_QUEUE_SCAN_MIN_MS`, `AL_STORED_WINDOW_MS`, `AL_STORED_MAX` and `AL_STORED_UNKNOWN_MAX` fall back to their defaults, with a warning, when set to a value that is not a number or is negative. `AL_NO_HELLO` is read only with `NODE_ENV=test`; a test that sets it needs `NODE_ENV=test`.
- **Proxy on loopback.** When forwarded headers arrive from loopback and `security.trustedProxies` is empty, the agent warns once, writes a `proxy.undeclared` audit entry and shows a **Proxy** tile in the dashboard.
- **Identity file.** `.identity` is rewritten with mode 0600 when the Ed25519 key is added.
- **Installer.** `install.sh` checks the pinned packages (sha512) on every run and ignores npmrc settings; packages go under npm's own global folder, not a prefix set in `/etc/npmrc`. `--uninstall` also removes packages from that prefix folder.

## Moving to build 51350

5.18.0 adds build `51350`. A 5.18.0 node left at an earlier build behaves as 5.17.1 at that build, so nodes on 5.17.1 and 5.18.0 work together while every `build` stays below `51350`. New installs start at `51350`; an upgrade never changes the `build` in an existing `config.json`, so a network that is already running moves by hand.

1. Upgrade every node to 5.18.0, one at a time, keeping `build` as it is. After each node, send a transfer and see it committed before moving to the next.
2. When every node runs 5.18.0, raise `build` to `51350` on every node, close together, by a restart or [a reload](nodes.md#upgrading-the-network). A network below `51300` does what [Moving to build 51300](#moving-to-build-51300) asks first: `51350` includes everything below it.
3. Check every node, from its own machine: `curl -s http://127.0.0.1:5260/a/status`. `node` must show `build` `51350` and `version` `5.18.0` or later, and so must the `peer` of every neighbour under `neighbourhood.neighbours`. From 5.20.2, reading the status asks each neighbour that is `home` again when its `peer` is more than 10 seconds old. If a `peer` is not what you expect, read the status again after 10 seconds; if it stays that way, check that node's own status, as a neighbour that does not answer keeps the `peer` it last reported. Up to 5.20.1, `peer` is what the neighbour said when the two nodes last paired, and can still show the old build or version after a change: read `node` in each node's own status instead.

The build number alone is not proof. A 5.17.1 node with `51350` in its `config.json` reports `51350` as well, but it does not have this level and behaves as at `51300`. Check the version too.

Before step 2, check the contracts and the clients that call them:

- **Declare contract data writes.** Every transaction whose contract calls `setContractData` needs `$data: true` in its `$tx`. From `51300` such a write is already refused at commit; `51350` also covers calls that were let through because nothing was stored, in a `read` method and in `postProcess`.
- **Do not edit `$tx` in a contract.** A contract that changes `this.transactions` changes only its own copy from `51350`. A contract that sets `$data` there no longer declares the write: the client has to.
- **Own methods named `setHostMode`, `setReservedStreams`, `setEvent` or `refuseContractData`.** The node calls these while it sets a contract up. From `51350` they run under the same access rules as the rest of the contract, so one that opens a connection the contract is not allowed is refused it.
- **Fields a contract blanks in `$tx` are stored in full.** A contract that removes or blanks a value in `this.transactions` so that it is not stored (a card number, a name) no longer has that effect: from `51350` the `:umid` document on every node holds the `$tx` that was sent. Have the client leave such values out, or send them encrypted, before you raise the level.

**Hybrids.** If any contract edits its `$tx`, move every hybrid to 5.18.0 before step 2. An older hybrid gives the contract the received document itself, so after such a contract it saves the outputs but can fail to store the `:umid` document and to emit the transaction's events. Setting the network's minimum version to 5.18.0 (`activeledger hybrid min-version 5.18.0`, see [Operating hybrids](../hybrid/operate.md)) keeps older hybrids from applying items. Without such a contract hybrids need no change for `51350`.

From `51350`:

- `setContractData` throws when the transaction does not declare the write, with a message that says to set `$data: true`. In `commit` the transaction is refused with `1241`, as below the level. In `vote` the node votes no, and in `verify` the transaction fails with `1310`; below the level both ended in `1241` at commit. In a `read` transaction the answer is `Read Error`; below the level the read answered. In `postProcess` the rest of the method does not run and the transaction stays committed. See [Contracts](../contracts/reference.md).
- A contract gets its own copy of `$tx` (of `$tx` only: not of the signatures it is given). The node checks, stores in the `:umid` document and passes on the submitted one. Below the level, a change a contract made to `$tx` was stored and could be passed on.
- Whether `$tx` declares a contract data write is read from the submitted transaction, before the contract runs. Below the level it is read at commit, from the object the contract holds.
- Nodes record the revision of the contract's data document (`<contract id>:data`) in a transaction's `$revs` by one rule, whether they had the document cached or read it from the database. A document that exists is recorded at its revision; one that does not exist yet adds no revision.
- A node whose cached copy is not the revision recorded reads the database. If the document there is another revision, is missing, is one the entry node did not have, or cannot be read, the node votes no with `Output Stream Position Incorrect` (`1200`) and keeps no cached copy. A client sends such a transaction again, as for any other stream.
- One case is not settled by this level: when the entry node names no data document and reports an error, because it failed before it got that far or because its contract voted no, the other nodes do not compare. Each records the revision it holds, and if those differ at that moment, so do their `$revs`.

Send transactions that rely on a contract's first data write after that write has been answered. One sent while the write is still in flight can be refused with `Output Stream Position Incorrect`, at `51350` as at `51300`.

While some nodes are at `51350` and others are still at `51300`, the two treat a contract that edits its `$tx` differently (see above), so change such a contract before raising the level. Other transactions commit as before: a node at `51350` accepts the entry a node below it writes for a document that does not exist (`0-context:undefined`). The `:umid` documents of transactions whose contract has no data document yet can then name different `$revs` on different nodes, and more often than when every node is at `51300`. Raise all of them, and keep the time between the first and the last short.

**With hybrids on.** A node signs its vote over its own `$revs`, and a hybrid drops a whole transaction from its feed when one of the votes recorded with it does not match the `$revs` it was sent. It does not ask for it again. A hybrid can therefore miss transactions of contracts with no data document until every node is at one level; at `51300` this can already happen to a few of them. Raising the level does not repair records already made. Raise a network with hybrids in a quiet period, or pause traffic to those contracts while the nodes are raised.

**Going back.** Set the previous `build` on every node, close together, by a restart or a reload, and only then install an older release. With hybrids on, use a quiet period again. Stored data needs no change. Do not leave `51350` in the `config.json` of a node on an older release: it does nothing there, and switches the level on without notice at that node's next upgrade.

A new node that joins an existing network must have its `build` set to that network's level before it starts. Nodes with different builds still pair; each logs a warning naming both builds, once until one of them changes. The warning is expected while a network is being raised. See [Builds](nodes.md#builds).

## Moving to build 51360

5.20.0 adds build `51360`. A 5.20.0 node left at an earlier build behaves as 5.19.1 at that build, apart from one new log line, so nodes on both releases work together while every `build` stays below `51360`. New installs start at `51360`; an upgrade never changes the `build` in an existing `config.json`.

From `51360`:

- **A contract's connections to other machines use TLS.** While contract code runs, a connection without it (`http://`, `ws://`, a plain socket) is refused with `A connection to <host>:<port> without TLS is not available to contracts`. Any certificate is accepted, as before (`security.contractEgress.verifyTls` still makes the toolkit verify). This covers the `HTTP` toolkit, `fetch`, and the packages a contract imports, and each connection is checked, so a redirect to `http` is refused too. A namespace can list hosts that are allowed without TLS.
- **Contract data needs the contract's id.** When `$contract` is a label, outside the `default` namespace, the contract cannot read or write contract data: `getContractData` and `setContractData` throw `Contract data needs the contract's id, not its label`, and a transaction with `$data: true` is refused with that text (`1242`) before the contract runs. A contract that uses no contract data is called by label as before ([labels are deprecated](../contracts/deploy.md#labels-deprecated) since), and a call by id is not changed.
- **More packages work with the storage guard on.** A request option Node does not know is left out instead of refusing the call. A package that gives its own `createConnection`, for a proxy for example, then connects directly: see the [contract reference](../contracts/reference.md).

Clients, nodes, hybrids, the CLI and the node's own storage are not affected. Connections to this machine stay as [`allowLocalhost`](configuration.md#security) says.

1. Upgrade every node to 5.20.1 or later, one at a time, keeping `build` as it is.
2. **Read the warnings.** A 5.20.0 node below `51360` logs `Contract <namespace>/<contract> connects to <host>:<port> without TLS` once for each host and namespace (each worker process logs its own, and again after a restart). Run the network long enough for its contracts to make their usual calls, and read the log of every node.
3. **Check the contracts.** Search their source, and the packages they import, for `http://` and `ws://`. An address built while the contract runs is only found in the warnings.
4. Move those services to `https`, or list them in [`security.namespace.<namespace>.allowHttp`](configuration.md#security): `"security": { "namespace": { "myorg": { "allowHttp": ["rates.internal:8080"] } } }`. **The list must be equal on every node**, or their votes differ. A listed host is no longer logged.
5. **Find contract data kept under a label.** With the node running, `activeledger check-config` in its folder notes each label that has contract data (5.20.1 or later: 5.20.0 noted none). That data stays in the database, and is not read from `51360`. For one that matters, have clients call the contract by its id, and have the contract's owner send a transaction that writes what is needed to the id's data (`setContractData`, called by id, with `$data: true`) before the level is raised.
6. Change clients that call by label a contract that uses contract data: send the contract's id.
7. Raise `build` to `51360` on every node, close together, by a restart or [a reload](nodes.md#upgrading-the-network). [Hybrids](#hybrids) take it from the nodes, or from `build` in `hybrid.json`. A network below `51350` does what [Moving to build 51350](#moving-to-build-51350) asks first. Then check `/a/status` on every node as described there.

Some cases to know before raising the level:

- A contract that reaches a service through another name or address for this machine (its network address, a container or service name, a hosts file entry, the machine's own host name) connects to another machine as far as this rule goes, its own storage included. Use `localhost`, or list the host and port.
- A contract that uses a custom database on a storage that is on another host connects to it without TLS. List that host and port.
- A protocol that starts without TLS and switches to it later (STARTTLS), and a connection through a plain `http` proxy, start with a connection that is refused. List the host or the proxy.
- Datagrams (UDP) to another machine have no TLS, so they are refused as well. List the host and port.
- A package that keeps its own `undici` agent keeps its connections open for every contract that uses it. List a host for every namespace that uses such a package, or for none.
- Anything a contract starts outside the node's process or worker (`child_process`, `worker_threads`, a native module, a library opened with `node:ffi` by a namespace that [lists it](configuration.md#security)) is not checked.

While some nodes are at `51360` and others are not, they answer such a call differently, so make these changes before raising the level and keep the time between the first node and the last short.

**Going back.** Set the previous `build` on every node, close together. Stored data needs no change: documents kept under a label are used again.

## Moving to build 51370

This level comes with the release after 5.20.2. A node on that release left at an earlier build behaves as 5.20.2 at that build, so nodes on both work together while every `build` stays below `51370`. New installs start at `51370`, with the check at `"log"`. A new node for a network that is still lower must be given the network's `build` before it starts.

From `51370`:

- **Nodes check the id of a transaction.** `$umid` is worked out from the transaction in a way every node can repeat. A node that gets a transaction from another node works the id out again and compares. For a transaction with an `$expire` it also checks that it was submitted before its `$expire`, and at a time near its own clock (`security.clockDriftMs`, five minutes unless set). A transaction that takes a while to reach a node is not refused for an `$expire` that passed on the way.
- **An `$expire` has to be a date**: an ISO 8601 string or a number of milliseconds, as before. Anything else is answered `Invalid $expire : <value> is not a date`.
- **`security.transactionIdCheck` says what happens to one that does not match.** `"log"`, the default, writes a line that starts with `Transaction id check:`, at most one every ten seconds for each reason, and the transaction goes on as before. With `"enforce"` the node votes no and keeps no record of it; in territorial mode it still passes it on to the next node. It also votes no, with `Transaction Exists`, to one it knows as committed under another of its ids. Give a transaction an `$expire` to have it recognised until then.
- **The `$umid` of some transactions is made another way.** With an `$expire` it is the hash of `$tx`, as from `51103`. Without one it is made from `$tx`, `$sigs` and the time the entry node stamped. A transaction its entry node resends, or one sent again with other signatures while the first copy is being answered, gets an id made from its first one, and its `:umid` document holds `$replaces` (the first id) and `$attempt`.
- **Transaction documents a node fetches** in the catch-up or a restore are compared too. With `"enforce"`, a document whose id matches its content is preferred. One from before the level was raised cannot be compared, and is still taken; when two or more nodes answer with such a document, two must give the same transaction.
- **Contract data is read by the contract's id.** A contract that reads a data document directly (`getAnyStreamReadOnly`, `$r`, or a stream named in `$i` or `$o`) names it `<contract id>:data`. Any other name before `:data` is refused with `Contract data is read by the contract's id: use <contract id>:data`.

Clients and SDKs need no change, nor do contracts, unless one reads contract data by a name that is not an id: change that name to the contract's id before you raise the level. [Hybrids](#hybrids) run at the build of the nodes they follow, so there is nothing to raise on them. An id is still 64 hexadecimal characters, and the ids already on the ledger stay as they are.

1. Upgrade every node, and every hybrid, to a release with this level, one at a time, keeping `build` as it is.
2. Check that the clocks of all nodes are synchronised (NTP).
3. Leave `security.transactionIdCheck` out, or at `"log"`. In a quiet period, raise `build` to `51370` on every node, close together, by a restart or [a reload](nodes.md#upgrading-the-network). A network below `51360` does what [Moving to build 51360](#moving-to-build-51360) asks first. Then check `/a/status` on every node: `build` is `51370`, and so is that of every neighbour.
4. While some nodes are still below `51370`, the raised ones log transactions that enter at the others. That is expected, and ends once all are raised. A transaction its entry node resends in that time is stored with `$replaces` and `$attempt` on the raised nodes only, so its document differs between nodes: the streams do not, and that is why to raise in a quiet period.
5. **Read the logs.** Run the network as usual for some days, including any restart, restore and busy period, and search the log of every node for `Transaction id check:`. Apart from the one kind named below, there should be no such line after the last node was raised. A line that names the time (`its $datetime is more than ...`) means that a clock is off. A line that ends `it was committed as <umid>` means that an entry node sent a transaction again after it had been committed, which can happen when many clients write one stream at once: the transaction is on the ledger under that id, and with `"enforce"` this node answers `Transaction Exists`. For any other line, find out what the node it names runs before you go on.
6. Set `"transactionIdCheck": "enforce"` in the `security` section on every node, close together, by a restart or a reload. In a network that is asserted the `security` section is read from the ledger, so set it there: change it in the config file and [assert the network](../first-network.md) again. `activeledger check-config` warns of a value that does nothing.

**Do not set `"enforce"` while a node is below `51370`.** The others would not take the transactions without an `$expire` that enter there. For the same reason a node that joins later must have the network's `build` before it starts.

**Going back.** Set `transactionIdCheck` back to `"log"` on every node first, then the previous `build`, close together. Stored data needs no change.

## Networks below build 51103

A node whose `build` is below `51103` logs a warning at start naming its build. Raise `build` to `51103` or later on every node: first upgrade every node to 5.11.3 or later, one at a time, keeping `build` as it is, then raise `build` on every node as described in [Builds](nodes.md#builds). A network that also moves to 5.13 can go straight to `51300` by following [Moving to build 51300](#moving-to-build-51300), and one that moves to 5.18.0 straight to `51350` by following that section and [Moving to build 51350](#moving-to-build-51350). For `51360`, follow [Moving to build 51360](#moving-to-build-51360) as well.

## Storage

- The store answers only requests whose `Host` is loopback, its bind address (with `0.0.0.0` or `::`, each of this machine's addresses), this machine's host name, or the host name in `db.url`, such as a container or service name. From 5.12.1 the last two are added for you. Any other name a node or tool uses to reach the store, such as a reverse proxy, goes in `db.selfhost.allowHosts`. See [configuration](configuration.md).
- Reading a database's info (`GET /<name>`) no longer creates a database that does not exist; it answers 404, as CouchDB does. Create one with `PUT` or by writing a document to it. The node's own databases are still created when the node reads their info at start-up: the default names (`activeledger`, `activeledgererrors`, `activeledgerevents`) always, and other names from `db.database`, `db.error` and `db.event` because the node passes them to the store it starts. A store started on its own (`db.autostart` false) with other names should be started with `ACTIVE_STORAGE_DATABASES` set to those names, comma separated, or have them created with `PUT` first.
- POST and PUT bodies are taken as `application/json`. From 5.12.1 a caller that sends no `Origin`, such as a contract writing a database it is allowed through `security.namespace.<name>.policy.allowDatabases`, may also send `text/plain` or no `Content-Type`. A browser page other than the explorer the store serves is refused.

## Hybrids

- **After 5.20.2: a hybrid runs at the network's `build`.** Up to 5.20.2 it always ran at `40300`. On a network above that, it recorded a divergence for each new stream (from `51000`), and from `51103` gave clients an `$umid` that was not the transaction's when no answer came, and the network did not record it as the relayer. Now the supernodes name their `build` and the hybrid follows it; see [The network's build](../hybrid/operate.md#the-networks-build). Older and newer releases work together in any order:
    1. Upgrade the supernodes, one at a time, keeping `build` as it is. Hybrids on 5.20.2 or earlier carry on as before.
    2. Upgrade each hybrid and restart it. If you upgrade a hybrid before the supernodes, set `"build"` in its `hybrid.json` to the network's level first, and remove it when they are upgraded.
    3. Check that `build` in the hybrid's `/health` is the network's, and that `activehybrid divergences` stops growing. Records from before stay; the hybrid's copies were repaired from the network at the time.
    4. Records of transactions relayed before the upgrade do not name the hybrid, so it keeps them only inside `window.days`.
    5. Before you go back to 5.20.2 or earlier, remove `build` from `hybrid.json`: an older hybrid does not start with a key it does not know.
- A supernode logs `Dropped the $relay of ...`, at most once in ten minutes for each hybrid, when a registered hybrid signed another id than the transaction's. That hybrid may run at another build (upgrade it, or set its `build`), or the claim was not made by it.
- A hybrid no longer follows redirects from its upstream. An `http://` upstream behind a proxy that redirects to `https://` now fails: set the `https://` URL in the hybrid's configuration.

## Contracts

- The signatures map a contract is given (`this.sigs`) has no prototype. Code that calls `this.sigs.hasOwnProperty(key)` fails; use `Object.prototype.hasOwnProperty.call(this.sigs, key)` or `key in this.sigs`.
- `setState()` stores the JSON form of the state, and `getState()` after it returns that form: values with a `toJSON` (such as a class wrapping a bigint) come back as what their `toJSON` answers, dates as strings, and `undefined` fields are gone. A state object whose class has its own `toJSON` is taken by its own fields, as in 5.11.
- From build `51201` a transaction that names one stream twice in `$sigs`, or has a `__proto__`, `constructor` or `prototype` key there, is refused. Below that build the signatures map is built as in earlier releases.

## Moving to build 51300

5.13.0 adds build `51300`. A 5.13.0 node left at an earlier build behaves as 5.12.2 at that build, so nodes on 5.12.2 and 5.13.0 work together while every `build` stays below `51300`.

1. Upgrade every node to 5.13.0, one at a time, keeping `build` as it is. After each node, send a transfer and see it committed before moving to the next.
2. Upgrade every hybrid to 5.13.0 (they send the request signature a supernode at `51300` requires). A 5.12.x hybrid cannot reach a supernode at `51300`.
3. Add `$data: true` to the `$tx` of every transaction that writes a contract's data document, such as an admin transaction that changes a fee structure. Transactions that only read it need nothing.
4. When every node and every hybrid runs 5.13.0, raise `build` to `51300` on every node.

Raising `build` on some nodes before every node runs 5.13.0 splits the network: a node at `51300` refuses transactions and commits a node below it accepts. From `51300`:

- A signature in `$sigs` is accepted only as standard base64 with its padding (what a key's `sign()` and every Activeledger SDK produce). The same bytes written another way (no padding, line breaks, spaces, the URL-safe alphabet) fail the signature check (`1220`). A client that builds its own signature text must use standard padded base64.
- A contract's data document (`setContractData`) is written only under its own contract id (`<contract id>:data`), and is stored in its JSON form, as stream state is. A commit that would write a data document under any other id, or under an id that is not a string, is refused with `1240`.
- A transaction that writes its contract's data document must declare it, with `$tx.$data: true`. A commit that writes it without the declaration is refused with `1241` and nothing of it is written. Every node locks the data document for a declared transaction, so two writers through one contract run in turn and the second is answered `Output Stream Position Incorrect` where it came second; it can be sent again. A transaction that only reads the data document needs nothing. The lock is taken under `$contract` as the transaction spells it, and a contract's label and its id take different locks: every transaction that writes one contract's data must name it the same way (always the id, or always the label), or two of them can run side by side. Declared writers of one contract run one at a time on each node (readers take no lock), which suits occasional writes such as a fee change, not a counter every transfer updates. Below `51300` a declared transaction is locked the same way and an undeclared write is accepted as before.
- A supernode serves `/h/*` only to requests that carry `x-hybrid-request-signature`, a signature over the key, timestamp, method, `Host` header, path with query, and a hash of the body. A proxy in front of a supernode must pass the `Host` header, the path and the query through unchanged (not decoded or re-encoded), or the supernode answers 401.
- A contract's connection to a host name is checked by every address the name resolves to. A loopback address is treated as a connection to this machine: refused unless the namespace has `allowLocalhost`, or its `security.contractEgress.allow` list names that host or address without a path. A contract that calls a local service through such a name (a hosts file entry, a Docker `extra_hosts` alias) needs one of those. Private network addresses are not affected.

One new option applies at any build, and changes nothing until it is set:

- `security.contractEgress.verifyTls` (off by default) makes the `HTTP` toolkit verify certificates for a contract's `https` requests.

One storage change applies at any build:

- An absolute `db.selfhost.dir` is used as given. Up to 5.12 it was taken as relative to the node's working folder, so `/var/lib/al` opened `<working folder>/var/lib/al`. When 5.13.0 finds no databases in the absolute folder but finds them in that earlier place, it keeps using the earlier place and logs a warning naming both folders; nothing is moved or copied. To use the absolute folder, stop the node and move the database folders there (or set `db.selfhost.dir` to the folder in use). A relative `db.selfhost.dir` is unchanged.

The one id for a signed transaction (the same `$tx` gets one `$umid` however it is sent, and is answered `Transaction Exists` inside its `$expire`) is build `51103` and is unchanged.
