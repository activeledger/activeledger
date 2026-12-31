# The activeledger command

`activeledger` runs a node and manages it: start, stop, check its state, build a local test network, and manage the hybrids that follow it. This page lists what it accepts and the things you will do with it most.

Run it from the directory that holds the node's `config.json` and `.identity`. Every path it reads or writes is relative to where you run it.

## Commands

| Command | What it does |
|---|---|
| `start` | Run the node. This is the default when you give no command. |
| `stop` | Stop the node and wait for it to exit. `--timeout <s>` sets how long to wait (default 30). |
| `restart` | Stop the node, wait for it to exit (`--timeout <s>`, default 30), then run it attached to this terminal, as `start` does. If it did not exit, it says so, exits 1 and starts nothing. |
| `status` | Print the node's state. Exit 0 when running, 2 when not. |
| `check-config` | Validate the config file. Exit 2 with the reason if it is wrong. On a running node below build `51360` it also lists contract data kept under a label. |
| `config <subcommand>` | Change `config.json` from a file, check it, or go back: `apply`, `show-diff`, `validate`, `rollback`. Run by the node's own user, never root. See [below](#change-the-config-from-a-file). |
| `version` | Print the version. |
| `help [command]` | Show usage for the program or one command. |
| `project <command>` | Set up and deploy from a project file: identities, namespaces, contracts and example transactions. Run it on its own for the list. See [Project commands](project.md). |
| `audit <file\|folder>` | Check contract source for security problems, bad practice, duplicate code and risky dependencies, and print a risk score. See [Auditing a contract](../contracts/audit.md). |
| `prune [days]` | Remove old errors, and with flags old events and umids, from this node's stores, keeping the last `days` days (default 30). See below. |
| `hybrid <subcommand>` | Manage the hybrids that follow this node. See below. |

## Flags

Common flags work with any command.

| Flag | What it does | Default |
|---|---|---|
| `--config <file>` | Config file | `./config.json` |
| `--identity <file>` | Identity file (the node's key pair) | `./.identity` |
| `--data-dir <dir>` | Data directory, written into a new config | `./.ds` |
| `--host <addr>` | Bind address, written into a new config | `127.0.0.1` |
| `--port <n>` | Bind port, written into a new config | `5260` |
| `--debug` | Debug logging | |
| `--json` | Machine-readable output | |
| `--quiet` | No banner, tagline or progress display | |
| `--yes` | Skip the confirmation on a destructive command, or before `config` writes | |
| `--help` | Show usage | |
| `--version`, `-v` | Print the version | |

Setup flags run a one-off job instead of starting the node. `--assert`, `--assert-network`, `--sign`, `--public` and `--setup-only` run once and exit (0 when done, 1 when they fail) and do not touch a running node's `.PID`, so they are safe to run beside a running node.

| Flag | What it does |
|---|---|
| `--testnet [n]` | Build a local test network of `n` nodes (default 3) |
| `--merge <file>` | Merge the config files given (repeat the flag) into one neighbourhood |
| `--assert` | Write the config's network to the ledger, so the nodes stop trusting the file |
| `--assert-network` | The same as `--assert` |
| `--sign <file>` | Sign a transaction file with this node's identity and print the signature |
| `--public` | Print the node's public key |
| `--setup-only` | Create `.identity`, `config.json`, `.PID`, `contracts/` and `default_contracts/`, then exit. `.STATS` is written at the first real start |
| `--db-only` | Start only the embedded database and keep it running, for example for a restore. Ctrl+C stops it |
| `--disable-autostart` | When writing a new config, do not start the restore engine with the node |

Other flags.

| Flag | What it does | Default |
|---|---|---|
| `--backup [file]` | Back up the ledger to `_backups/<file>` (embedded database only) | |
| `--restore <file>` | Restore the ledger from `_backups/<file>` (embedded database only) | |
| `--setup <file>` | `config apply` and `config show-diff`: the change file for a node's first setup | |
| `--local <file>` | `config apply` and `config show-diff`: a change file made on this host | |
| `--hybrid-listen <port>` | Port for the hybrid P2P listener | |
| `--hybrid-max-feeds <n>` | Most hybrid feeds served at once | 32 |
| `--out <file>` | `hybrid allow`, `deny`, `admission`, `min-version`: write the signed change to a file instead of sending it | |
| `--stop`, `--restart`, `--auto`, `--stats` | Older spellings. `--stop` and `--restart` are the commands above; `--auto` marks a restart as automatic; `--stats` prints restart and uptime figures | |

## Exit codes

Every Activeledger program uses the same three.

| Code | Meaning |
|---|---|
| 0 | Done, or the state check passed |
| 1 | Failed |
| 2 | A state check failed: not running, not ready, or an invalid config |

A mistyped command or flag exits 1 and suggests the nearest name, for example `Unknown command "stauts". Did you mean "status"?`.

Every command except `version` opens with the banner when you run it at a terminal: the name over two lines that come down from the top left, then `activeledger` and its version, then a line of text. It is left out with `--json`, `--quiet` and `NO_COLOR`, and whenever the output is not a terminal, so a script never sees it.

## Start a node

```
activeledger
```

The first run in an empty directory creates `.identity` (the node's key pair) and `config.json`, then starts. On a terminal you see the banner, then one live line that is redrawn in place as the node starts:

```
\ \                _   _         _        _
 \ \       __ _ __| |_(_)_ _____| |___ __| |__ _ ___ _ _
  \ \     / _` / _|  _| \ V / -_) / -_) _` / _` / -_) '_|
   \ \    \__,_\__|\__|_|\_/\___|_\___\__,_\__, \___|_|
    \ \                                    |___/
     \ '====================================  ====  ==  o
      '----------------------------------  --  ----  -  .

  activeledger 5.23.0
  Every link holds.

[###]==[###]==[...]   consensus  (4s)
```

The chain gains a `[###]` block for each start-up step that finishes (`config`, `identity`, `database`, `network`, `consensus`, `ready`). The step that is running is drawn `[   ]`, `[.  ]`, `[.. ]`, `[...]` in turn, and shows how many seconds it has taken once it is slow (a node waiting for its neighbours, say). Log lines that appear while it starts print above the line, which is then drawn again beneath them. When the node is ready the line stays filled in with how long the start took:

```
[###]==[###]==[###]==[###]==[###]==[###]   ready  (3.4s)
```

A step that stops the node is drawn as `[ X ]` with the reason under it. Under systemd or pm2, with `--quiet`, `--json`, `NO_COLOR` or when the output is not a terminal, there is no banner and no live line: each step is one plain line such as `ok  config`. Log lines carry on after the line.

To put the node on another port, give it on the first run and the new config is written with it:

```
activeledger --port 5280
```

The node stays attached to your terminal. Press Ctrl+C once and it stops taking new transactions and shuts down cleanly (`Shut Down Initiated`); its database and restore engine stop with it, also if you press it while the node is still starting. Press Ctrl+C again and it exits at once (`Shut down forced`, exit code 1). A stop signal from a service manager does the same.

To run it as a service, see [How many nodes, consensus, builds and upgrades](../operate/nodes.md).

## Stop, restart and check a node

Run these from the node's directory. They read the `.PID` file the node wrote there.

```
activeledger status
```

Prints `ready (pid 12345)` and exits 0, or `not running` and exits 2. With `--json`: `{"ready":true,"pid":12345}`.

```
activeledger stop
```

Stops the node, its database and its restore engine, then waits up to 30 seconds for the node to go. If the process did not exit in time, it says so and exits 1. A process that has already gone is not an error. This is the way to stop a node that runs in the background.

```
activeledger restart
```

Stops the node as `stop` does, then runs it attached to this terminal, as `start` does: you see the start-up chain, and closing the terminal stops the node. To restart a node that runs in the background, use `stop` and then start it the way you did before.

Before a restart, check the config file still parses and has what a node needs:

```
activeledger check-config
```

Prints `./config.json is valid`, or `./config.json is not valid: missing host, db` with exit code 2.

## Change the config from a file

*From 5.19.0.* `activeledger config` changes the node's `config.json` from a file of named operations, checks it, and goes back.

```
activeledger config pending  [--json]
activeledger config apply [<id>] | --local <file> | --setup <file>  [--dry-run] [--yes] [--json]
activeledger config show-diff [<id>] | --local <file> | --setup <file>  [--json]
activeledger config validate  [--json]
activeledger config rollback [<backup id>]  [--yes] [--json]
```

| Subcommand | What it does | Exit codes |
|---|---|---|
| `pending` | Lists the changes owners approved in the dashboard, and for each whether it can be applied now or why not. See [below](#apply-a-change-from-the-dashboard) | 0. 1 refused |
| `apply` | Checks the file and the config it would make, shows what differs, asks for `yes`, backs up, writes | 0 written, or nothing to change. 1 refused, or not answered `yes` |
| `show-diff` | The same checks and the same output. Does not change the config. For a change from the dashboard it records when the approval was first seen | 0 the change would be accepted. 1 refused |
| `validate` | Checks `config.json` against this node's key, its recorded chain and the nodes still waiting for a key | 0 valid. 2 not valid. 1 the check could not run (no `config.json` or `.identity`, not JSON, wrong user) |
| `rollback` | Goes back to the config from before the last change, or to the backup you name | 0 written. 1 refused, or not answered `yes` |

| Option | What it does |
|---|---|
| `--local <file>` | A change to a node that is set up |
| `--setup <file>` | The first setup of a node, right after `activeledger --setup-only`, which makes `.identity` and `config.json` and exits. The [install wizard](../dashboard/install.md) makes this file, and its installer runs both commands |
| `--dry-run` | With `apply`: the same as `show-diff` |
| `--yes` | Does not ask. It skips no check. Needed when the command does not run at a terminal, and with `--json` |
| `--json` | One JSON object: `applied`, `backup`, `needs` (`restart` or `none`), `diff`, `warnings`; for `validate`: `valid`, `errors`, `warnings`, `base`; when refused: `error` |
| `--config <file>`, `--identity <file>` | Other files than `./config.json` and `./.identity` |

### Who runs it

Run it in the node's folder as the node's own user: the user that owns `config.json`. It never runs as root, and no option changes that. A file written by root could be one the node can no longer read or replace.

```bash
sudo -u activeledger -H sh -c 'cd /path/to/node && activeledger config validate'
```

- It is supported on Linux only. On Windows there is no such user check, and it is not tested.
- A container that runs the node as root (user id 0) cannot use it. Run the container as another user, or edit `config.json` by hand and check it with `activeledger check-config`.

### The change file

```json
{
  "v": 1,
  "kind": "activeledger.config-change",
  "ops": [
    { "op": "neighbour.add", "host": "10.0.0.14", "port": 5260, "name": "hull" },
    {
      "op": "neighbour.key",
      "host": "10.0.0.12",
      "port": 5260,
      "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----" }
    },
    { "op": "set", "key": "debug", "value": false }
  ]
}
```

`ops` holds 1 to 64 operations, done in order, all or none.

| Operation | Fields | What it does |
|---|---|---|
| `neighbour.add` | `host`, `port`; optional `name`, `identity`, `attest` | Adds a node. Without `identity` it is kept as waiting for its key |
| `neighbour.key` | `host`, `port`, `identity`; optional `attest` | Gives a waiting node its key, or replaces a listed node's |
| `neighbour.address` | `host`, `port`, `to` with `host` and `port` | Changes a node's address |
| `neighbour.name` | `host`, `port`, `name` | Names a node |
| `neighbour.remove` | `host`, `port` | Removes a node. Refused when only this node would be left |
| `set` | `key`, `value` | Changes one setting from the list below |
| `self` | `host`, `port` | This node's own address. Only in a `--setup` file, which needs exactly one |

- `host` is an IPv4 address. Names and IPv6 are not accepted. `port` is 2 to 65534, because the node also uses the ports next to it.
- `identity` is an RSA public key and `attest` an Ed25519 public key, each `{"type", "public"}` in PEM. A private key is refused.
- `name` is for people only: up to 64 letters, digits, spaces, `.`, `_` and `-`.
- Optional at the top: `id` (`cc_...`, a label), `node` (this node's key hash, so the file is refused on any other node) and `base` (the value `config validate --json` prints, so the file is refused if the config has changed since).
- The file must be a plain file of at most 64 KiB, not a link, owned by you or by root, and not writable by its group or by everyone. If it is refused for that, run `chmod go-w <file>`.

An unknown field, operation or setting is refused, never ignored.

### What it can change

| Setting | Value | When |
|---|---|---|
| `debug` | `true` or `false` | Any time |
| `autostart.restore` | `true` or `false` | Any time |
| `catchUp` | `true` or `false` | Any time |
| `chain.id` | A whole number from 1 | `--setup` only |
| `consensus.reached` | 51 to 100 | `--setup` only |
| `build` | A whole number from 40000 to the default of the installed release. Without it `build` stays as it is. On a running network raise it by hand on every node: see [Builds](../operate/nodes.md#builds) | `--setup` only |
| `dashboard.enabled` | `true` or `false` | `--setup` only |
| `dashboard.agentShare` | An absolute folder | `--setup` only |

Outside those, a change file never sets `identity`, `chain`, `network`, `host`, `db`, `security`, `remote`, `dashboard`, `hybrid`, `CORS`, `log`, `consensus`, `neighbourhood` (use the `neighbour` operations) or `neighbourhoodRemap`, nor anything else that is not in the table. Edit `config.json` by hand for those. A setup also moves `db.selfhost.port` to one below the node's port.

It also refuses:

- a change to this node's own entry;
- any change to the nodes once the network is [asserted](#assert-the-network-to-the-ledger), because they are then on the ledger;
- a `--setup` on a node that has ledger data, lists other nodes, or is asserted. The same setup file again changes nothing and exits 0.

### After a change

- **Restart the node** when it says so. `activeledger reload` does not take up a changed neighbourhood.
- **Make the same change on every node.** Add or remove one node at a time, and finish on every node before the next. Each node counts votes over its own list, and the command prints how many must agree before and after.

### Apply a change from the dashboard

*From 5.19.0.* Owners can [propose and approve a change in the dashboard](../dashboard/neighbours.md). It waits until you apply it here, by its id, or without one when only one is waiting:

```
activeledger config pending
activeledger config show-diff cc_...
activeledger config apply cc_...
```

The command takes nothing on the agent's word. It reads `/etc/activeledger/config-policy.json`, which must belong to root and be writable by root only, and refuses the change unless:

- enough of the approvers pinned in that file signed this exact change with their passkeys. A change to the nodes needs as many as the strictest action in `thresholds`, up to the number of owners pinned;
- it is for this node, and for the config as it is now;
- it is less than 24 hours old, not used and not cancelled;
- for a change to the nodes, 60 seconds or `cancelSeconds`, whichever is longer, have passed since the last approval and since this command first saw it. So the first run says when to run it again. `pending`, `show-diff` and `--dry-run` count as a first look;
- it is inside the `actionWindows` of the file, if it has any.

`config-backups/used-approvals.json` records which approvals were seen, used and withdrawn. Remove it only when no change was approved in the last 24 hours, for example when it holds a wrong time from a clock that was ahead: it is what stops an approval from being used twice, or after it was cancelled. The result is written to `owner/changes/<id>.json` for the dashboard to read, without addresses of other nodes. A run that was cut off is finished by running it again.

### Names and nodes waiting for a key

`owner/neighbours.json`, in the node's folder, holds the names and the nodes whose public key is not known yet. Only the node's user can read it (0600). They are not in `config.json` because a node does not start with an entry that has no key, and because every node's `neighbourhood` must read the same when the network is asserted. Do not edit it by hand.

### The start check

The node reads that file when it starts, and exits with code 1 and the reason when:

- it was set up with `--setup` and another node's public key is still missing. Alone it would be a complete network of one and commit transactions the others never see;
- a change to the nodes was cut off before it finished. Apply the same file again, or roll back;
- `owner/neighbours.json` cannot be read.

A node added later without its key does not stop the node: it is named in a warning at each start and is not used until its key is in. A node that lists only itself is warned about as well. An asserted node is not checked.

### Backups and going back

Each `apply` and `rollback` first saves `config.json` and `owner/neighbours.json` together as `config-backups/<backup id>.json`. The last ten are kept, and only the node's user can read them. The command prints the id. An id is a time in UTC, such as `20261223T130943123Z`; list them with `ls config-backups`.

```
activeledger config rollback
activeledger config rollback 20261223T130943123Z
```

- Without an id it goes one change further back each time. A damaged backup is skipped, and named.
- A backup holds the whole `config.json`, so going back also undoes what you changed by hand since. The output names the settings that differ. `chain`, `consensus`, `build` and `security` must be the same on every node, so make the same change on the others.
- It refuses a backup that lists only this node when the node now has others or waits for their keys, because the node would then start as a network of its own. To correct a first setup, apply a corrected `--setup` file before the first start.
- It refuses a backup from the other side of an [assert](#assert-the-network-to-the-ledger).

## Build a local test network

```
activeledger --testnet
```

Creates `instance-0`, `instance-1` and `instance-2`, each with its own config on ports 5260, 5270 and 5280, merges them into one neighbourhood, and writes a `testnet` script. Then start them all:

```
node testnet
```

`--testnet 5` builds five. It runs `activeledger` from your PATH, so it needs the `npm link` step in [Install](../install.md). [Run a first node, then a small network](../first-network.md) walks through this.

!!! note
    The instances share one `.identity`, copied from, or created in, the directory you ran `--testnet` in. Their ports are fixed at 5260, 5270 and 5280 (`--port` has no effect on a testnet); `activehybrid` also listens on 5270 by default, so a hybrid next to a testnet needs `--port`.

## Merge configs by hand

To join nodes you set up yourself, run `--setup-only` in each node's directory, then merge their config files. Each file must list only its own node in `neighbourhood`:

```
activeledger --merge ./node-a/config.json --merge ./node-b/config.json --merge ./node-c/config.json
```

Every file is rewritten with the full neighbourhood and you see `Local neighbourhood configuration has been merged`. Given one file it prints `--merge needs two or more configuration files, one per node, e.g. --merge a/config.json --merge b/config.json` and exits 1.

## Assert the network to the ledger

While `config.json` lists the neighbourhood, each node trusts the file. Asserting writes the network to the ledger, so changes after that need the nodes to agree. Start every node, then on one of them run:

```
activeledger --assert
```

All known nodes must be online, or it stops with `All known nodes must been online for assertion`. On success it prints `Network Asserted to the ledger` with the new stream and exits 0; on failure it prints `Networking Assertion Failed` and exits 1. The nodes keep running and need nothing from you. Restart every node afterwards if hybrids will follow the network (see [Run a hybrid](../hybrid/run.md)). Running it again prints `Network has already been asserted` and exits 0.

## Print the public key or sign a file

```
activeledger --public
```

Prints the node's public key in PEM, to give to another node or a hybrid operator.

```
activeledger --sign tx.json
```

Signs the `$tx` part of the file (or the whole file if it has none) with the node's private key and prints the signature between `-----BEGIN SIGNATURE-----` and `-----END SIGNATURE-----`.

## Manage hybrids

A hybrid is a read-only follower that is fed by this node. These subcommands ask the running node, so it must be up.

```
activeledger hybrid list
activeledger hybrid feeds
activeledger hybrid ban <keyhash>
activeledger hybrid unban <keyhash>
```

`list` prints one line per registered hybrid: key hash, label, endpoints, and `retired`, `banned` or `feed` when they apply. `feeds` prints `3 of 32 feeds` and one line per connected hybrid. `ban` and `unban` take the key hash from `list`.

These change the hybrid rules held on the ledger, so more than half the nodes must sign them.

```
activeledger hybrid allow <key>
activeledger hybrid deny <key>
activeledger hybrid admission open|allowlist
activeledger hybrid min-version <semver>
```

`<key>` is a key hash, a PEM public key, or a file holding one. On a one-node network the command signs and sends the change itself and prints `applied to the ledger`. On a larger network write it to a file, have each other node sign it, then send it:

```
activeledger hybrid allow hybrid.pem --out change.json
# on each other node, in its directory, with the file copied there
activeledger hybrid sign change.json
# then, from any node
activeledger hybrid submit change.json
```

`sign` prints `signed by host:port, host:port` so you can see how many have signed. The rules need the network to have been asserted first.

[Operating hybrids](../hybrid/operate.md) explains when to use each of these.

## Prune old data

```
activeledger prune [days] [--include-umids] [--include-events] [--dry-run] [--yes]
                          [--delete-db <name>]... [--no-compact] [--json]
```

Removes what is older than `days` (the days to **keep**, default 30) from the node's own working stores: handled errors and the error archive always, the umid index with `--include-umids`, contract events with `--include-events`. It never touches the ledger. `--dry-run` says what would go and removes nothing. Databases it does not recognise are listed and, one at a time and only if you say yes (or name them with `--delete-db`), deleted whole.

[Pruning old data](../operate/prune.md) has what each choice costs and how to run it on a schedule.

## Back up and restore the embedded database

```
activeledger --backup
activeledger --restore backup-file
```

Both need the embedded (self-hosted) database and refuse otherwise. A backup is written to the `_backups` folder in the folder the node runs from (created with access for the owner only), named by the time it was taken unless you give a name, and never over an existing file. A restore reads only from `_backups`, so give the file name, not a path: copy a backup from elsewhere into `_backups` first. A name is letters, digits, `.`, `_` and `-`, does not start with `.`, does not end in `.`, `-` or `.status`, and is not `config.json` or a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without an extension). While a backup or restore runs, a `<file>.status` file sits next to the file; one left by a job that stopped part way must be removed before that file can be backed up or restored again. A restore writes each document at the revision it has in the backup, over whatever copy the database holds, also a later one; documents that are not in the backup stay. Restore into an empty database, with only the database running (`activeledger --db-only` in one shell, the restore in another). Restoring over a database that has moved on takes the documents in the backup back to their earlier revisions; run `activerestore --full` afterwards to bring them up to the network's. A backup holds the ledger database only, not the events and errors databases or the contract files on disk. A document a restore cannot write is logged by the storage process and the rest are restored; the command then says how many there were. Both commands wait until the work is done and exit with 1 if it failed or the database gave no answer. To rebuild a node from the other nodes rather than from a file, use [activerestore](activerestore.md).
