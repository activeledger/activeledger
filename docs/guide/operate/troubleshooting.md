# When something is wrong

What a message means and what to do about it. Find the line you see in the log, the command output or the transaction reply.

## Starting and stopping

| What you see | Why | What to do |
|---|---|---|
| `./config.json is not valid: missing host, db` from `check-config` | The file has no `host` or no `db`. | Add them: see [Configuration](configuration.md). |
| `Unknown command "stauts". Did you mean "status"?` | A typo in the command or flag. The program exits 1. | Run `activeledger help`. |
| `IP:Port Binding not found in configuration or arguments.` | No `host` in the file and no `--host`/`--port`. | Set `host` to `ip:port`. |
| `./.identity not found` on the `identity` step | The identity file is not where `--identity` points. | Fix the path, or start without `--identity` so the node makes one. |
| `Neighbourhood not found inside config` | The file has no `neighbourhood`, and the node has not been asserted (or its database does not hold the network stream). | Put the full `neighbourhood` in the file. On a node joining an asserted network, restore first: see [Nodes](nodes.md). |
| `This node is not set up yet: the public key is missing for ...` | The node was set up from addresses, and these nodes have no key yet. Alone it would be a network of its own, so it does not start. | Add each key: see [Adding the other nodes' keys](../dashboard/install.md#adding-the-other-nodes-keys). |
| `A change to this node's list of nodes did not finish` | `activeledger config` was stopped while it was writing. | Run the same command again, or `activeledger config rollback`. |
| `This node lists only itself` (a warning) | It is a complete network of one. | Nothing, if that is what you want. If it is meant to join others, add them before you send it transactions. |
| `Database Not Running - http://127.0.0.1:5259` | `db.autostart` is `false`, so the node expects the store to be running already. | Start the store, or remove `db.autostart`. |
| `Database Not Started - Database activeledger in ... is open in another process` | Another process has this node's data open: the node is already running, or an earlier release was killed with `kill -9` or by the out-of-memory killer and left its storage process behind. The node waits 15 seconds for it, then exits 1. It does not stop the other process. | `activeledger status` tells you whether the node is running. If it is not, run `activeledger stop` in the node's folder, which stops the processes named in `.PID`, and start again. If the error stays, find the process whose command line has `selfhost.js` and this node's storage port, and stop that. |
| `Database Not Started - Cannot listen on 127.0.0.1:5259, the port is in use by another process` | Another program, or another node's storage, has the storage port. The node waits 15 seconds for it, then exits 1. It does not run over the local socket alone, because requests that do not use the socket would go to that program. | Give the node a free `db.selfhost.port`, or stop the other process (`ss -ltnp` shows which it is). For a storage process left by an earlier run, see [Upgrading](upgrading.md#after-5220-check-the-storage-port). |
| `Database Not Started - Cannot listen on ... (db.selfhost.host and port): EADDRNOTAVAIL, and ...` | `db.selfhost.host` is not an address of this machine, and the node cannot use the local socket instead: there is none (`db.selfhost.socket` is `false`, or Windows), or the storage of another node answers on it. It exits 1. | Set `db.selfhost.host` to an address of this machine, such as `127.0.0.1`. |
| `Cannot listen on ...` as a warning, and the node starts | `db.selfhost.host` is not an address of this machine. The node reaches its storage over the local socket, but nothing else can (the explorer, the dashboard's direct mode, `curl`). | Set `db.selfhost.host` to an address of this machine, such as `127.0.0.1`, and restart. |
| `Database Not Started - Database activeledger in ... cannot be opened: ...` | The store could not open the ledger's files; the reason follows. | Check the data folder's owner, mode and free space. If the files are damaged, restore the node: see [activerestore](../cli/activerestore.md). |
| `Database activeledgerevents in ... cannot be opened: ... The node carries on without it` (or `activeledgererrors`) | The files of that database are damaged or cannot be read. The ledger is not affected, but events or error records are not stored. | Stop the node, move the folder the message names aside (do not delete it) and start: a new, empty one is made. |
| The display stops at `network` and `Activeledger listening on port` never appears | The node listens only when every worker process has reported ready (half the physical cores by default, or `cpus`). A worker that crashed or is still starting holds it. | Read the lines above for a worker error. On a small machine set `cpus` lower. |
| Two nodes on one machine both start on the same port, and requests reach either one | The server shares the node's own port (not the store's) rather than refusing it, so a second node whose store has another port does not fail to start. | Give each node its own `--port`. The store uses `port - 1` and the TCP stream `port + 1`, so leave gaps of at least three. |
| Ctrl+C logs `Shut Down Initiated` and the node is still there | It stops taking requests and exits about 1.3 seconds later; its database and restore engine go with it. | Wait. A second Ctrl+C logs `Shut down forced` and exits at once. |
| `--merge needs two or more configuration files, one per node, e.g. --merge a/config.json --merge b/config.json` | `--merge` was given one file. It exits 1 and changes nothing. | Repeat `--merge` once per node's `config.json`. |
| `The node did not exit in time, it was not started again` from `activeledger restart` | The old process was still there after the wait (30 seconds). It exits 1. | Check the process, then run `restart` again, with `--timeout 60` if it needs longer. |
| `Process 12345 did not exit in time` from `activeledger stop` | The node did not exit within the wait (30 seconds). The command exits 1. | Run it again with `--timeout 60`, or check the process. |
| `autostart.restore is false - this node will not run activerestore` | The file turns the repair engine off, usually left over from an old generator. | Set `"autostart": { "restore": true }` unless you run `activerestore` yourself. |
| `All known nodes must been online for assertion` from `--assert` | Every node in `neighbourhood` must be up and recognised before the settings move to the ledger. | Start the missing nodes, check `GET /a/status`, try again. |
| `Network has already been asserted` | The file already has a `network` key. | Nothing; change settings with transactions instead: see [Nodes](nodes.md). |

## Keep a node running

Run each node under something that starts it again when it ends, and at boot. A node that has an error it cannot carry on from logs it and exits with a code other than 0; one stopped with `activeledger --stop` or a stop signal exits with 0. With systemd:

```ini
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
User=activeledger
WorkingDirectory=/opt/activeledger/node
ExecStart=/usr/bin/activeledger
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`User`, `WorkingDirectory` (the folder with `config.json`) and the path in `ExecStart` are examples: use your own. systemd also ends the storage and restore processes the node started before it starts it again, so keep `KillMode` at its default. From the release after 5.22.0 those processes also end on their own within about five seconds of the node's main process, even when it was killed with SIGKILL, so another supervisor needs only to start the node again.

On the node's own machine `GET /a/status` shows `unhandledRejections`: errors the main process logged and carried on from since it started. It is normally 0; if it is not, look for `UnhandledRejection in the host` in the log.

## A node will not start: chain.id

- `chain.id is required`: the node has no chain id in `config.json`. Add `"chain": { "id": 1 }` (1 for a test or local network, another number for production), the same on every node. See [Chain id](configuration.md#chain-id).
- `this node was started as chain N`: the id in `config.json` no longer matches the one recorded in `.chain`. Put the old id back. Remove `.chain` only if the node's data has been reset.
- `Neighbour ... is on chain N, this node is on chain M. Not pairing.`: two nodes disagree about the chain. Fix the config of the node that is wrong; every node in a network has the same id.

## Transactions

The reply to a transaction carries `$summary` with `total`, `vote`, `commit` and, when something failed, `errors`.

| What you see | Why | What to do |
|---|---|---|
| `vote` below `total`, `errors` has `Stream Position Incorrect` | One node's copy of a stream is behind. SPI repairs it on this very transaction. | Send the transaction again. If it keeps happening on one node, restore it. |
| `A connection to <host>:<port> without TLS is not available to contracts` | From build `51360` a contract connects to other machines over TLS only. | Use `https` or `wss`, or list the host in `security.namespace.<namespace>.allowHttp` on every node: see [Moving to build 51360](upgrading.md#moving-to-build-51360). |
| `Transaction id check: <umid> from <node> would be refused, ...` (or `refused`) | From build `51370` a node compares a transaction's `$umid` with its content, and the time of submission of one with an `$expire` with its own clock. | See [Moving to build 51370](upgrading.md#moving-to-build-51370): check that every node is at `51370`, and that their clocks are synchronised. |
| `The option <name> is not available to contracts` | A contract, or a package it uses, gave a request an option the storage guard does not pass on. Below build `51360` this includes options only the package itself uses. | From `51360` only options that change the connection, how it is verified or how the answer is read are refused: leave the option out. |
| `Output Stream Position Incorrect`, and that node's log has `Contract data <id>:data could not be read for <umid>` | From build `51350` a node that cannot read a contract's data document votes no rather than run the contract without it. The stream is not behind: the read from the storage process failed. | Check the node's storage process and its disk, then send the transaction again. |
| `Neighbour <host>:<port> runs at build N, this node at M` in the log | The two nodes have different `build` values. Expected while a network is being raised; otherwise often a new node still at the default. | Set the network's level in `config.json` on the node that differs and restart it: see [Builds](nodes.md#builds). |
| `commit` is 0 and the same error from every node | The contract voted no; the text is the contract's own reason. | Fix the transaction. The node log has the full reason when the reply is short. |
| `Contract Version Lock 1.0.1` or `Contract Global Lock` | That version, or the whole contract, is locked and cannot run. | Call another version, or unlock it: see [Deploy, update, lock and unlock](../contracts/deploy.md). |
| `Locking versions on update needs build 40300`, `Hybrid changes need build 40300`, `Hybrid registry not enabled` | The node's `build` is below the level the feature needs. | Raise `build` on every node, after every node is upgraded: see [Nodes](nodes.md). |
| Transactions never commit, nodes are up, no errors | Not enough nodes are reachable to reach `consensus.reached`, or the nodes do not run the same `build`. | Compare `GET /a/status` on each node: every neighbour should be listed. Compare `build` in every `config.json`. |
| `Node already exists` on an `add` transaction | That `host:port` is already in the neighbourhood. | Nothing to do, or use a different port. |
| `Host node signature problem` on `add` or `remove` | Fewer than more than half of the nodes signed it with a valid node key. | Collect more signatures, each named `host:port` exactly as in the neighbourhood. |
| `Hybrid not admitted` on a hybrid's `register` | `hybrid.admission` does not allow that key. | `activeledger hybrid allow <key>`: see [Security](security.md). |

## Restore

| What you see | Why | What to do |
|---|---|---|
| `The node's database cannot be reached. Start the node (or its database with activeledger --db-only) and run the restore again` | A full restore writes to the node's database, and nothing is serving it. It exits 1 without doing anything. | Start the node, or only its database with `activeledger --db-only`, then run `activerestore --full` again. |
| `consensus.reached is not set in the config file, so no revision can be a majority and nothing will be restored` | Restore reads the percentage from `config.json`. On an asserted network it is on the ledger, which an empty node cannot read yet. The run exits 1. | Put `consensus`, the full `neighbourhood` and `network` as `<setup stream id>@<_rev>` into the file for the restore: see [Restoring a node](restore.md). |
| `[Not restored] <stream> at <rev>: no neighbour supplied it after 3 attempts` | The nodes were too busy to answer, or none holds that revision. | Run `activerestore --full` again; it fetches only what is still missing. |
| `Cannot rebuild <contract>@<version>, its file is missing` | The source for that version is not on this node. The rest of the restore carries on. | Let the history pass finish, then run the restore again. If the version is retired, ignore it. |
| `N stream(s) have a chain that could not be completed` after `History Complete` | Some transaction documents are held by too few nodes to adopt. | Harmless for running the node. Run `--history-only` again later. |
| `--skip-history and --history-only together leave nothing to do` | Both flags were given. It exits 1 straight away. | Use one. |

## After a crash

| What you see | Why | What to do |
|---|---|---|
| After the node was killed hard (SIGKILL, power loss), a client catching up from `/activeledgerevents/umids?from=` on that node is not told about the last few transactions it committed. Other nodes list them. | A committed transaction's index row is written just after its answer is sent. A node stopped cleanly finishes writing it first; one killed in that moment does not. The transaction itself, its streams and its umid document are intact, and the other nodes committed it and list it. The network normally repairs the rest: a node that missed or lost anything is brought back to the network's state by SPI as transactions arrive. The one thing it does not rebuild is this node's own index row. | Usually nothing. Catch up from another node, or ignore the gap: every node agrees on the ledger itself. A node that stops cleanly (`activeledger --stop`) does not have this. |

## The node dashboard

The dashboard has its own page of refusals and fixes: [Troubleshooting the dashboard](../dashboard/troubleshooting.md).

## Hybrids

| What you see | Why | What to do |
|---|---|---|
| `activehybrid status` exits 2, log says `This release (x.y.z) is below the network minimum (a.b.c); not applying items` | The network's `hybrid.minVersion` is above this hybrid's release. It stops applying items and submissions answer `This hybrid is outdated`. | Upgrade the hybrid, or lower the minimum with `activeledger hybrid min-version <semver>`. A hybrid that was outdated from its start needs a restart afterwards. |
| `activehybrid divergences` lists records | The hybrid ran a transaction itself and got a different result from what the supernodes committed, or could not run it. It adopts the network's copy and keeps the record. | Read the record. A contract that behaves differently on a hybrid should fork on `isSupernode()`: see [Writing contracts that also run on hybrids](../contracts/hybrid.md). |
| `401 bad signature or timestamp` from `/h/*` | The request's timestamp is more than 60 seconds from the supernode's clock, or the key is wrong. | Fix the hybrid machine's clock. |
| `403 key is not registered`, `key is retired`, `key is banned on this node` | The hybrid's key is not admitted on that supernode. | `activehybrid register`; or `activeledger hybrid unban <keyhash>` on that supernode. |
| `feed limit reached` | The supernode already serves `hybridMaxFeeds` feeds (32 by default). | Raise `hybridMaxFeeds` on that supernode, or point the hybrid at another. |
