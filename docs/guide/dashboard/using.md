# Using the dashboard

What each tab shows, and what the dashboard leaves out on purpose. The agent behind it only reads from the node: a config change approved here is applied by a person on the host, and an approved update is installed by the updater.

!!! note "5.14.0 and 5.15.0"
    Status, Live and Explorer are in 5.14.0. The Updates tab, and the Approvals card on Status, came in 5.15.0. See [Updates](updates.md).

!!! note "From the release after 5.20.2"
    The tabs are Status, Live, Explorer, Network, Updates and Owners, and from the release after 5.25.0 Graphs, after Status. **Network** takes the place of **Entry** and **Nodes** and holds the config, and **Owners** holds the owners, invites and audit log that were on Status. An address kept from an earlier release (`#entry`, `#neighbours`) opens Network.

*From the release after 5.20.2:* the header, the browser's tab, the sign-in page and every approval show [the node's name](enable.md#the-nodes-name). When no name is set, the host's name is shown instead, only after signing in. A long name is cut short in the header.

## Status

The first tab. It refreshes itself every 30 seconds while the page is visible, and when you press **Refresh**. *From 5.20.2:* on the other tabs the state in the header, the sentence under it and the warning about a broken audit log are read again just as often. When the status cannot be read, the header says how old the last one is, such as *12 min old*. A sentence at the top says in words whether the node is up. *From the release after 5.25.0* it also says when a node is home but this node has no P2P connection to it, and the state in the header and the **Nodes home** tile are then amber: this node uses HTTP for it instead, and that node may not accept P2P connections (`p2pStreamServer` off, or its P2P port not open to this node). A connection that closes because it was idle comes back in a few seconds and is not reported: this is shown only once it has been down for 10 seconds or more. Under it:

| Part | What it shows |
|---|---|
| Approvals | The changes waiting for an approval or ready to run. The card is there only while there are any, and the **Status** tab shows how many on every tab |
| Tiles | How many nodes are home, transactions committed and refused in the last hour by this node ([what counts](#what-counts-as-refused)), free disk, and errors in the log. A tile is coloured only when it needs attention. *From the release after 5.25.0* **Log errors** says since when the log it read goes back and how long ago the last error was, and is coloured only when that was within the hour: red for a fatal error, amber for any other. *From the release after 5.26.0* a fatal error whose time cannot be read counts as no later than the next line with a time, and as recent when there is none. An **Access** or a **Proxy** tile is there only when `allowFrom` or `trustedProxies` needs setting: see [Agent settings](remote.md#agent-settings) |
| Last hour | *From the release after 5.25.0:* transactions committed and refused, CPU load and memory over the last hour. **All graphs** opens the [Graphs](#graphs) tab |
| Connections | Each node, this one marked: its state, version and whether peer-to-peer is on. A node is shown by its name when it has [one](neighbours.md#propose-a-change), and to owners with the `config` role by its address too. Otherwise it is a reference (`ref`): a hash of its address and port, not the key hash the Network tab shows |
| This node | State, version and build, role, uptime, pending transactions, memory, load and restarts, and the config's [matching code](#compare-the-config-with-another-node) with a link to the config |
| Store | For each of the node's databases, its size |
| Logs | Counts by level and error code, mentions of SPI and catch-up, never the text of a line |

Memory, disk and restarts are read from the machine, never from the node. *From the release after 5.25.0* the memory the node uses includes its worker processes.

How fresh a number is shows with it. Each answer carries the time it was made, and cached ones say when the data was read. The node's status is cached for 5 seconds, so many viewers do not load the node more. A node whose status cannot be read, or whose last good read is over 15 seconds old, shows as down.

!!! note
    The node gives its detailed local status (version, quorum, pending, transaction counts) only to a caller on its own machine, and only with the admin token when `security.adminToken` is set. The agent does not hold that token, so on such a node it shows the reduced status.

### What counts as refused

**Last hour** counts a transaction on each node that processed it, by that node's own result:

- **ok**: this node committed it. A [read-only transaction](../contracts/reference.md) (no `$i`) that was answered counts here too.
- **refused**: this node processed it and did not commit it: a contract that threw, a wrong signature, a stream not found or at another position, or a commit that failed. A node outvoted by the others counts it as refused too, also when it copies the result afterwards. A client's mistake is enough, so refused transactions do not colour the tile.
- **Not counted**: a transaction turned away before it is processed: malformed, past its `$expire` (also while waiting for a busy stream), or given up while waiting for one.

A transaction is counted once, when its result on this node is known. For an `$instant` transaction that is after the answer. For one whose contract left a promise rejection unhandled it is when the contract's time runs out, some seconds after the answer, and Live shows it then too. A transaction the node sends again under a new id is counted for each attempt. The counts start at zero when the node starts. *Up to 5.23.1* a node counted refused transactions as ok and said `0 failed`; for such a node the tile says that refused ones are not counted.

### Why a transaction was refused

*From the release after 5.28.0, on the node and on the dashboard.* The node counts each refused transaction under one reason, the first one on this node. **Refused by reason** on the [Graphs](#graphs) tab shows them over time.

| Reason | What it covers |
|---|---|
| Contract | The contract threw in `verify`, `vote` or `commit`, could not be found or started, or asked for something a contract may not do: writing a stream it did not load, creating one whose name exists, or using a stream locked to another contract or namespace |
| Signature | A signature is missing or does not verify, or its key has expired |
| Timeout | The contract did not finish a step in time |
| State | A stream is not on this node, or is at another position here than in the transaction |
| Network | This node's own checks passed, and the vote did not: too few nodes agreed, or they did not answer in time |
| Other | Anything else, such as a store that did not take the write |

A client can cause most of these: a wrong stream id counts as **State**, on every node. A node that is late to get a contract counts its transactions as **Contract**. Streams the node could not read from its own store count as **State** too.

### When the node looks behind

Status and Graphs say **This node looks behind** when it goes on refusing transactions because its streams are not where the other nodes have them: at least 10 in the last 15 minutes, in at least 3 of those minutes, and at least 1 in 20 of the transactions it processed in that time. Two kinds count:

- One sent on by another node, which this node refuses for **State** and another node commits.
- One a client sent to this node, which passes here while most of the other nodes refuse it, as their streams are at another position. It shows under **Network**, not State. It does not count while another transaction waits on this node for the same stream, as the others may only have run that one first.

A few of these are normal when many transactions use the same stream at once, and a stream id that no node has never counts.

The node copies what it lacks from the other nodes by itself, and the message goes away within about 15 minutes of such refusals stopping. If it stays, check that the other nodes are home and that the restore process runs, and see [activerestore](../cli/activerestore.md). A node that gets few transactions, or is behind only on streams that few use, does not show as behind. Nor may one in a network of two, where either node can be the one behind.

## Graphs

*From the release after 5.25.0.* How the node and its machine did over the last hour, or the last 24 hours.

![The Graphs tab over 24 hours, dark theme, with test data](../assets/dashboard/graphs-desktop-dark.png)

*The last 24 hours, 15 minutes to a point. The shaded part is a time with no reading. The numbers are test data.*

| Graph | What it shows |
|---|---|
| Transactions committed | What this node committed, by the minute |
| Refused and missed | Transactions this node [refused](#what-counts-as-refused), and those other nodes committed that this node did not save |
| Refused by reason | *From the release after 5.28.0:* the refused ones by [why](#why-a-transaction-was-refused), with the total of each. All six have one scale. It is not there for a node that does not give the reasons |
| Waiting in flight | Transactions this node was processing when the reading was taken |
| Nodes home | How many nodes were home, with a line at the number consensus needs |
| Database size | The node's databases together |
| CPU load | The machine's 1 minute load, with a line at its number of CPUs. Above the line, work waits for a CPU |
| Memory | The memory of the node with its worker processes, the store and restore. Memory the processes share is counted in each, so the figure is higher than what they take together. Linux only |
| Disk free | On the disk that holds the node's folder |

- **One reading a minute.** The agent takes it whether or not anyone is signed in, and keeps 24 hours, in `agent/history.json`. A new agent has nothing to show for the time before it started.
- **Gaps are gaps.** A shaded part marked **No reading** means that nothing was read: the agent or the node was down, or the node does not give that number. It is never shown as 0.
- **24 hours** joins 15 minutes to a point, and the last point is not over yet: the total for transactions, the highest for in flight, load and memory, and the lowest for nodes home and free disk. A mark at the foot of a graph means that part of those 15 minutes, or one of the lines, was not read.
- Move the pointer over a graph, or touch it, for the values at that time. **The readings as a table**, under the graphs, has all of them.

Every owner can see the graphs: they hold numbers only, the same ones Status shows.

## Live

A feed of what the node writes while the tab is open, grouped by transaction. Each transaction is a row you can open to see its parts: the commit, a failure, events a contract raised, or a resend under a new id. On a network with hybrids turned on, a commit also shows the streams it wrote and the votes this node had when it committed.

![The Live tab in node mode, dark theme, with test data](../assets/dashboard/live-node-desktop-dark.png)

*Live in node mode: the line under the heading says the agent polls the node every 2 seconds. Transaction ids, contracts and streams are test data.*

- **From now on only.** Nothing earlier is replayed. A viewer sees only rows that arrive after it joined.
- **Failed transactions, in node mode only.** A transaction this node refused ([what counts](#what-counts-as-refused)) shows as **Failed** with its id, the time and the node's error code when there is one, never the error's text. The node keeps these in memory, only while Live is watched, among the last 1,000 rows it holds; nothing is written to the store. In direct mode the agent reads the store, which has no row for them, so Live does not show them: use **Last hour** and the error codes on the **Logs** card. A node from 5.23.1 or before gives none in either mode.
- **Streams and votes need hybrids.** The node keeps the streams a commit wrote and the votes only on a network with [hybrids turned on](../hybrid/index.md). Elsewhere a commit shows its transaction id and time alone.
- **No bodies.** A row shows its kind, time, transaction id (umid), contract, event name, and the streams and vote counts when the node keeps them. Transaction bodies, event data and signatures are never sent.
- **Limits.** The page keeps the last 100 transactions, 50 rows each. At most 8 viewers at once per agent, and 200 rows a second; rows past the rate are counted and reported as dropped.
- **Shared places.** Live viewer places are node-wide: 8 in all, 2 for one owner key. They are taken only by signed-in owners, so a stranger cannot fill them, but owners behind one NAT or carrier-grade NAT share the per-address limits (connections, request rate, sign-in attempts) with everyone else behind that address, and a busy shared address can slow them. For a node reachable from the internet, use `allowFrom` or a front proxy or firewall to limit who can connect.
- **Ends with the session.** A feed opened after a passkey sign-in stops when that session ends (sign out, idle, 8 hours, or the owner removed); watching it does not keep the session alive. Any feed is ended after an hour and the page connects again.
- **Pause** (then **Resume**) and **Clear** are at the top. **Details** on a part of a transaction shows its ids in full. The feed only runs while the tab is open and visible.
- If the connection to the node's store drops, the chip says reconnecting and the agent asks again while someone is watching. A second row for one transaction can appear as "indexed again": the node adopted it later, by SPI or a restore.
- **In node mode** (`"storage": { "mode": "node" }`), the line under the Live heading says `Live updates use polling in node mode`. The node reads its own store's event stream while the agent asks for it and keeps the last 1,000 rows, already reduced to what Live shows; the agent asks for new rows every 2 seconds (at once again while the node holds more), so rows arrive in small batches rather than one by one. Rows the node no longer holds when the agent asks are not shown, and counted as not shown. An event whose row is over 64 KiB (large event data) cannot be checked for volatile data: it is shown, without its name and contract, only while `dashboard.exposeVolatile` is on. With `dashboard.exposeVolatile` off, the node does not send any row that names volatile data (a commit that wrote a volatile stream, an event or resend that names one): those rows are blocked on the node, not hidden by the agent. See [Reading the store through the node](enable.md#reading-the-store-through-the-node).

Each viewing session writes one `live.watch` line to the audit log, not one per row.

## Explorer

A read-only view of the node's own databases: the ledger (streams), the transactions in the events database, and the errors database. The node's restore process removes an error from the errors database once it has dealt with it, often within seconds, so most failed transactions are not there for long. Pick a database, search by the start of an id, page through, and open a document as JSON in a drawer. *From the release after 5.25.0* the events database shows each row's time and transaction id, and its lists of transactions are searched by a date, or a date and time, such as `2026-12-31 14:00`: the list begins there. A date that does not exist is not searched. An id starting `_` is refused, and so is any path that tries to climb out of the database.

It is not the [database explorer](../operate/explorer.md) that the store serves on the node's host. That one can edit and delete. This one cannot: no write, delete, bulk, find, raw, changes or maintenance route exists in the agent, so it cannot be made to write by a crafted request.

- A page of rows is 51 by default and at most 201.
- Only the node's own databases, as the public config lists them, are readable. Another name gets a not found.
- An answer over 2 MiB is not shown.
- Client addresses (`remoteAddr`, `ip`, `x-forwarded-for` and similar names, at any depth) are always removed from documents.
- The first time you read each kind of thing in an hour, the audit log notes it.

## Network

*From the release after 5.20.2.* Every owner sees [the config](#compare-the-config-with-another-node) here. The rest needs a role: `entry` for copying this node's entry, and `config`, with a passkey sign-in, for the nodes, changes and settings.

### Copy our entry

**Copy our entry** gives this node's own neighbourhood entry: its identity key, its signing key when it has one, and the host and port other nodes reach it on. It holds public keys only, and nothing about any other node.

Paste it into the other node's `neighbourhood` to add this one. See [Nodes, consensus and upgrades](../operate/nodes.md). Every copy is written to the audit log as `entry.copy`, at most 10 a minute for each owner.

!!! note
    The node finds its own entry as the one in its neighbourhood whose `host:port` is its own `host` setting. If the page says the entry is not available, the node has no such entry, or its key is not labelled `rsa` or `ed25519`. Check `config.json`, then restart or reload the node, so it writes the public config again.

### Changing the config or the nodes

Owners with the `config` role propose a change to the nodes or to a few settings, and owners approve it. A setting with a change that is not in use yet says so beside it, and so does [one you chose and have not proposed](neighbours.md#propose-a-change). The change is then applied on the host, by the command the tab shows. See [Nodes and settings](neighbours.md). *From 5.19.0.*

Without the dashboard, use [`activeledger config apply`](../cli/activeledger.md#change-the-config-from-a-file) with a file, on the host, as the node's user.

### Compare the config with another node

*From the release after 5.20.2, on the node and on the dashboard.* Settings that differ between nodes can make them disagree. **Config** shows a matching code, such as `7F3A-91C2`, that is the same on every node set up the same way. Every owner sees it.

1. Read the code to the administrator of the other node. If it is the same there, the nodes match.
2. If it is not, read the four smaller codes. The one that differs says where to look.

| Code | What it covers |
|---|---|
| Network | `chain.id`, `build` and `consensus.reached` |
| Security | The `security` settings that change how a node votes, with the default where one is not set, each namespace's `policy`, and the time limits of contracts (`contractCheckTimeout`, `contractMaxTimeout`) |
| Nodes | The identity key and signing key of every node in the list, this one included |
| Contract packages | For each namespace, every package in `std` and `external` with the version installed, or that it is not installed |

To see which setting it is:

1. On the other node, open **Network** and choose **Save report** or **Copy report**.
2. On this node, choose **Compare with another node**, paste or open the report, and choose **Compare**. The page reads it in the browser and sends it nowhere.
3. **Differences** lists the settings that are not the same, with both values, and every setting marked **not in the code**. **All** lists every setting.
4. Compare the settings marked **not in the code** by hand with the other administrator, even when the codes match.
5. Compare the nodes' addresses too. No code covers them, and a report does not have them. An owner with the `config` role sees each under its node.

A report has the node's name (when `agent.json` has one without a dot or a colon, so not one that could be an address), the time, the engine version, the codes and the settings. It has no address and no secret.

What to know about the code:

- The order of a list, spaces in a key, and a setting written out at its default do not change it. Neither do addresses, names, ports, logging, request limits and other settings of one machine. Those are under **This machine only**.
- A package's version is the one a contract would get: from the `contracts` folder, the node's folder, or the engine. The page says which. For packages of Node.js itself the version is not in the code. Packages are looked up when the node starts: restart the node after you add, update or remove one.
- Hosts a namespace may reach without TLS (`allowHttp`), and store paths opened with `contractEgress.allow`, are addresses, so they are not in the code. Every owner sees how many there are, and owners with the `config` role see the list. The number is compared too. Compare the entries yourself: they must be the same on every node.
- Hybrid rules, a `security` setting this release does not know, and a value it cannot use are marked **not in the code**. Such a value is not repeated: a name in `external` that is an address, or has dots and is not installed, shows as `?`.
- Two releases can make their codes in different ways. The page then says the nodes cannot be compared, not that they differ. Update both to the same release.
- It is there to find a mistake. It is not proof against someone who sends a false report.

The node works the codes out from the settings it is using, also on a network that keeps them on the ledger, when it starts and after `activeledger reload`. With a node of 5.20.2 or earlier the page shows the fingerprint and the fields that node gives.

The agent never reads `config.json`. It reads `owner/config.public.json`, which the node writes without any token, password or private key.

## Owners

*From the release after 5.20.2.* The owners, their roles and passkeys, and invites are here for owners with the `owners` role. See [Owners and permissions](owners.md). Under them, for every owner, is the audit log: the agent's own record of what owners did, with its chain check. See [the audit log](security.md#the-audit-log).

- Owners' reads are left out. **Show reads** adds them, and reads of one thing by one owner are shown as one row with a count.
- A row has the date when it is not from today. Press an action to read its entry, or every entry of a row with a count, as the agent gives it to you (before the release after 5.25.0, point at it).
- *From the release after 5.25.0* requests, approvals and results are given in words, and the same entry several times in a row is shown once, with a count and the time of the first. Only the page does this: the file holds every entry as it was written.
- An owner without the `owners` role sees the audit log here, and a line saying who can see the owners.
- **Older** goes back through the log, as far as the files on the host reach.

## What is hidden by default

Volatile data is what a stream keeps outside the ledger's consensus. It can be private to the node. By default the dashboard blocks it everywhere: in the Explorer, in the Live feed, in the audit log, and in any request whose path or query names it. The full list, and who enforces it in each mode, is in [Keeping volatile data off the dashboard](security.md#keeping-volatile-data-off-the-dashboard).

- Volatile rows and database names are taken out of Explorer answers. They are not counted: a count would say whether a volatile document exists.
- Live rows that name volatile data (a stream a commit wrote, an event's name, contract or phase, a resend target) are blocked, in both modes: the row is not shown, nothing stands in its place, and it is not counted.
- A request that names volatile data is refused with 403.

To show it, set `"dashboard": { "exposeVolatile": true }` in the node's `config.json` and restart or reload the node. It then works only while **all** of these hold:

- the public config was written since the node last started;
- the node's process in `.PID` is running, and started before `.PID` was written;
- the audit log's chain is intact.

Each volatile read is written to the audit log as `volatile.read`. A contract's volatile data is the developer's to close; see [Writing a contract](../contracts/write.md). Turn this on only for a node whose owners are allowed to see everything it holds.

## Moving around

*From 5.20.2.* The open tab is kept in the address (for example `#explorer`), so a reload and the browser's Back button return to it. **Copy** buttons answer "Copied"; when the browser does not allow copying, the text is selected instead, for you to copy.

## On a tablet or phone

The page is built for touch. Below 900 pixels wide the tab bar moves to the bottom of the screen. Tables stack their rows on a narrow screen instead of scrolling sideways. The **⋮** menu at the top right has the **Auto**, **Light** and **Dark** switch, who is signed in, and **Sign out**. *From the release after 5.25.0* the lists of the config on **Network** start closed on a phone: press a heading to open one.

*From the release after 5.27.0*, on a phone the bar has **Status**, **Graphs**, **Live** and **Menu**. **Menu** opens the other tabs, and what the **⋮** menu holds on a wider screen. It is marked as the open one while you are on a tab it holds, and shows how many config changes wait on **Network**, to owners with the `config` role. **Status** shows how many changes of every kind wait, as on a wider screen: they are listed there under **Approvals**. **Close**, a tap beside the menu or Escape closes it. A screen up to 700 pixels wide is a phone here, and so is one up to 960 wide and 500 high, a phone on its side.

![The menu on a phone, dark theme, with test data](../assets/dashboard/menu-phone-dark.png)

To use it from a tablet over an SSH tunnel (the only way in 5.14.0) you need an SSH client that can forward a port, or one of the tunnel apps for your device. The browser must be able to make an Ed25519 key, which every current browser can on `localhost` or over HTTPS. From 5.15.0 a tablet can sign in with a passkey over HTTPS instead: see [Sign-in and approvals](signin.md) and [Reaching it from another device](remote.md).
