# Activeledger Changelog

## [Unreleased]

### Changed
- **The "looks behind" message says how long it can stay**: up to about 15 minutes after such refusals stop.

## [5.29.0] - 2027-01-02

### Added
- **The dashboard shows why the node refused transactions**: **Refused by reason** on Graphs has contract, signature,
  timeout, state, network and other over the last hour or 24 hours. The node's local status has the counts in
  `transactions.reasons`. The counts there were stay as they are.
- **Status and Graphs say when the node looks behind**: when it goes on refusing transactions because streams
  are missing here, or at another position than on the other nodes.
- **A hybrid keeps the transactions its supernode refused and the rest of the network committed.** The supernode sends the
  id, time and reason of each one it refused; the hybrid asks the other supernodes for their signed attestations.
  `activehybrid status` and `divergences` show the counts by supernode and reason, and each one kept raises `tx.rejected`.
  Both need this release. `"hybridSendRejected": false` in a supernode's config turns it off there.
- **A hybrid applies the transactions its supernode took from other nodes**, with a repair, a catch-up or a restore. The
  supernode sends their ids; the hybrid applies each one once a quorum of the other supernodes attests it, and keeps its
  place over restarts. `adopted` in `/health` and a line in `activehybrid status` show how many wait, and
  `activehybrid divergences` lists those nobody confirmed. Both need this release.

### Removed
- **The hybrid feed no longer looks for failed transactions in the events database.** No release wrote any there.
  `prune --include-umids` still removes old `fail:` rows.

### Changed
- **On Node 26, contracts use `node:ffi` (native libraries) when their namespace lists it**: add `"node:ffi"` to
  `security.namespace.<namespace>.std`, as for any other module. It is checked when the contract is deployed and while it
  runs, in the packages it uses too. Restart the node after changing it.

### Fixed
- **Contracts can make requests on Node 26.** Its `http` and `https` code makes connection options on an empty object of
  its own, where Node 24 uses `null`, and the node takes both. What a contract may pass is as before.
- **A contract's `fetch` of a `Request` with a signal ends when the signal aborts**, also when the `Request` is not used
  elsewhere. On Node 24 this does not cover a copy of a `Request` (`new Request(request)` or `request.clone()`), which
  there can go on; give `fetch` the signal itself: `fetch(request, { signal })`.
- **A supernode's hybrid feed no longer stops for two minutes at each transaction the supernode took from other nodes**,
  and the head it names is one the hybrid can reach. Hybrids at 5.28.0 get this from the supernode.
- **A failed transaction never changes the streams a hybrid holds at the same or a later revision number.**
- **A hybrid judges a transaction on the votes whose signature verifies.** Consensus and a valid attestation are required
  as before.

## [5.28.0] - 2027-01-01

### Changed
- **On a phone, the dashboard's bar has four buttons: Status, Graphs, Live and Menu.** **Menu** opens from the right with
  Explorer, Network, Updates and Owners, the theme and **Sign out**, in place of the ⋮ menu. It shows how many
  config changes wait on Network, to owners with the Config role; **Status** shows all that wait for approval. A tablet
  and a desktop are as before.

### Fixed
- **The test suite leaves no folders in the temp folder**, also when one test file is run alone. What a killed run leaves
  is removed by a run some hours later. The live network checks keep their nodes' folders only when they fail.

## [5.27.0] - 2027-01-01

### Changed
- **The guide page "Neighbours and settings" is now "Nodes and settings"**, as the dashboard has it. The guide, the
  installer, the setup wizard and the messages of `activeledger config` say *node* there too. The page's address is the same.
- **The dashboard and the setup wizard take their colours and common controls from one place** in the source. They look
  as before, and the wizard is still one page that works offline.

### Fixed
- **The dashboard's Explorer shows the answer to the last search**, also when the answer to an earlier one comes after it.
  The next page is asked for once the page before it is read, **Previous** stays when a page cannot be read, and a row opens with the name of the database it came from.
- **The dashboard's Log errors tile is red for a fatal error whose time cannot be read**, until the log goes on: it then
  counts as no later than the next line with a time, so an old one does not colour the tile.
- **The dashboard's audit log keeps keyboard focus on the button that had it** when the list is drawn again, and returns
  to it when the entry it opened is closed.
- **The dashboard's audit log counts entries as one row only when they are the same in full**, also for owners who see
  client addresses with their end hidden.
- **The dashboard's audit log lines up on a phone and a tablet**: each entry has its action and result on the first line,
  then the detail, then the owner and the time. A long owner name does not make it scroll sideways.
- **A setting chosen on the dashboard's Network tab stays chosen until it is proposed.** It went back to the node's value
  when the page read the node again. The page says beside it that it is not proposed yet, and what the node has now.
  A change under Changes that already holds the choice is said there, and is not proposed twice. An approval that was given
  is no longer shown as failed when the page cannot read the node after it.
- **The dashboard shows the whole message about a broken audit log chain on a phone**, and long addresses in release notes.
- **Cancelling the approval of a role change or a removal leaves the owner's editor open** with the roles that were ticked.
  The editor says when that owner's roles changed since it was opened, or when the owner is gone.
- **Keyboard focus stays on the same button when the dashboard reads the node again**, on every tab, and lists that did
  not change are not drawn again. In Live it stays on the same node event when older ones are dropped.
- **The Network tab shows no Changes card when the node's changes cannot be read.** It said that none were proposed.
- **On a phone, Live shows each transaction's id, contract, time and count in full**, **Close** stays in view while an entry's
  details scroll, the seven tabs are at least 44 pixels wide, and the count of approvals stays on its own tab.
- **The header menu of the dashboard and the setup wizard closes when Tab leaves it or the page is scrolled by touch.** The
  header fits a screen 320 pixels wide; when the status cannot be read, it says how old the last one is, such as *12 min old*.
- **The setup wizard shows the whole claim code card when the command is made**, no focused field is under its header,
  and focus goes on to **Copy** once the code is written down.
- **Small buttons and links are 44 pixels high on every touch screen**, tablets too. An empty claim or invite code is said
  at its field, changing an owner opens at its heading, and long node names and reasons wrap in Connections.

## [5.26.0] - 2027-01-01

### Added
- **The dashboard has graphs.** A new **Graphs** tab shows the last hour or 24 hours of transactions committed, refused
  and missed, transactions in flight, nodes home against the number consensus needs, database size, CPU load, memory and
  free disk. **Status** shows transactions, CPU load and memory for the last hour. The agent takes a reading every minute,
  whether or not anyone is signed in, and keeps 24 hours in `agent/history.json`. Time without a reading is shown as a
  gap, not as 0. Every owner can see the graphs; nothing in the node changes.

### Changed
- **The memory the dashboard says the node uses includes its worker processes.** It was the main process alone. Memory
  that the processes share is counted in each of them.
- **The owner who claims a node from the dashboard also gets the Config role**, so the Network tab shows Nodes, Changes
  and Settings from the start. The roles of owners there already do not change. A config change still needs the owner's
  passkey pinned in `config-policy.json` on the host, and a person there to apply it.
- **The dashboard's claim code is shown as it is typed, and can be entered in lower case and without its dashes.**
- **The dashboard's Status says when a node is home but this node has no P2P connection to it.** The state in the header
  and the **Nodes home** tile are then amber: that node is sent transactions over HTTP, and may not accept P2P
  connections. It is shown once the connection has been down for 10 seconds, as one closed for being idle comes back in
  a few.
- **The dashboard says what a waiting config change does**, on Status and in the audit log, instead of its id: in full for
  owners with the Config role, and by kind, without addresses, for the others.
- **The Explorer shows the time and id of each transaction in the events database**, and searches those lists by a date.
- **The dashboard uses one wording throughout.** Every button that opens an approval is **Review and approve**, buttons
  that remove or revoke are red, and cancelling a change that is already approved asks first. The Network tab says *node*
  where it said *neighbour*. Times are written in one way, with the date when it is not today, and sizes and time limits
  in the config have units.
- **The dashboard's audit log is easier to read**: requests and results are in words, and the same entry several times in
  a row is one row with a count. The detail says which address a request came from, and pressing an action opens the
  whole entry. The log itself, its entries and its chain are as before.
- **The dashboard's Log errors tile gives the time its count covers**, and is coloured only when the last error was within
  the hour: red for a fatal error, amber for any other. The Store card no longer has a column for document counts, which the store does not give.
- **On a phone the lists of the config start closed**, so the Network tab is about half as long. The setup wizard and the
  dashboard have the same sizes and spacing.

### Fixed
- **A node replaces a worker process, and reloads its workers' configuration, while other nodes are down.** Its workers
  are sent plain values about its neighbours, with either value of `ipcSerialization`.
- **A node that stops is noticed on a quiet network.** The others showed it as home, and counted it for consensus, until
  the next transaction was sent to it. When the P2P connection to a node closes, and after each reconnect that fails, it
  is now asked for its status over HTTP, and marked unavailable if it does not answer. A node that lost only its P2P
  connection stays home. With `p2pStream` off it is as before.
- **The dashboard and the log no longer say that transactions wait when too few nodes are home.** Those that need
  consensus fail or are refused.
- **The dashboard's approval dialog keeps its title, status, errors and buttons in view on a phone.** Only its details
  scroll.
- **The dashboard's messages appear where they are seen**: a new invite code, the results of changes to owners, nodes and
  settings, and field errors are brought into view, clear of the header. A tab opens at its top.
- **The dashboard's header fits windows from 901 to 1300 pixels wide**, with the node's name and state readable.
- **The dashboard says when its agent cannot be reached, and what to check**, in the Explorer, on Updates and when the
  page is first opened. **Refresh** also reloads the Explorer.
- **The dashboard's page keeps nothing it read from the node after a session ends**: the Explorer's rows and open
  document, Live, Updates, the audit log, owners, nodes, config, approvals and status are cleared at sign-out and when the
  session's time is over, also in a background tab or when the agent does not answer. **Sign out** clears the page first,
  and says so when the agent does not confirm that the session is ended; **Refresh** then asks again.
- **The dashboard's graphs keep more of what was read**: a clock far ahead when the agent starts no longer drops the last
  24 hours, a process the agent may not look at no longer makes every memory figure unknown, and the charts of 1 hour do
  not stay on the page when 24 hours are chosen and cannot be read.
- **Smaller fixes to the dashboard**: checkboxes and the file field follow the theme (in the setup wizard too), buttons
  are at least 44 pixels high on a phone, labels in lists line up there, and several messages say more.

## [5.25.0] - 2026-12-31

### Added
- **`activerestore --umid-list` adds to the node's transaction list (`umids` and `transactions`) every transaction the
  node holds and does not list.** It reads the node's own databases, asks no other node and changes nothing else, and it
  can run beside the node. `--dry-run` counts them and writes nothing. Entries are dated when they are added.
  Transactions dated before the oldest entry are left out unless `--include-older` is given, as
  `activeledger prune --include-umids` may have removed theirs; a node rebuilt with `--full` needs it. It exits with 1 when an entry
  could not be written or read, or a database is missing or could not be read, and adds nothing on a node that has no
  recent record of its catch-up: let the node catch up first.
- **`activerestore` shows the Activeledger banner** when it is started at a terminal.
- **The node records a transaction it did not save while other nodes committed it.** It logs one warning with the
  transaction id, the reason on this node, how many other nodes had been heard to vote yes and to save it, and how many
  votes consensus needs. `/a/status` counts these as `missed` in `transactions`. A transaction that no other node had been
  heard to commit, or whose contract wrote no stream, is not logged. Nothing is sent or stored for this, and votes,
  answers and commits are as before.

### Changed
- **The setup wizard's theme choice is in a ⋮ menu in its header**, as on the node dashboard.

## [5.24.0] - 2026-12-31

### Added
- **The node's status counts the transactions it refused**, as `refused` beside `committed` and `failed` in `transactions`
  of `/a/status`. The dashboard's **Last hour** shows it. The updater's `health.maxFailed` reads `failed`: the
  node reports 0 there, and refused transactions are counted separately in `refused`, which the updater does not read.
- **The dashboard's Live tab shows failed transactions in node mode**: the id, the time and the error code. The node keeps
  them in memory while Live is watched, and writes nothing to the store. Direct mode does not show them.

### Fixed
- **`committed` in the node's status counts only transactions this node committed.** Refused ones were counted in it too.
  The updater's `health.requireCommitted` reads it, so a refused transaction no longer meets that check.
- **The check for missed transactions also finds one missed while the node was in sync.** The check every 10 minutes, and
  the one at a start, began at the node's newest transaction, so one missed before that was not looked at again. Each now
  begins where the last one ended, which the node keeps in its events database, and asks two neighbours, a different pair
  each time. The first start after the upgrade looks back one hour from the node's newest transaction. Older ones need a
  restore.
- **A transaction this check finds missing is tried again when it could not be fetched, or when one of its streams was
  busy**, also after a restart. After 10 tries in which no node had the transaction, or the stream, the node logs a line
  and stops. It also logs a line when a gap is too large and needs a full restore.
- **A check that could not read the whole of a neighbour's list is done again**, not counted as complete.
- **A stream's earlier missed transactions are fetched when its newest one was stored by the same repair.** The search
  stopped at that one.
- **The events copied with a missed or restored transaction are only those with an event id of that transaction.**
- **A committed transaction could be missing from the node's transaction list** (`umids` and `transactions`) when the
  write of its list entry failed. The transaction itself was stored. The node now checks that the entry was written and
  tries up to three more times, over about a second and a half when the store answers with an error. A try that gets no
  answer ends after 30 seconds. If it still fails the node logs an error. The client's answer does not wait for this.
  The same applies to transactions a node fetches from the others to catch up, and to `activerestore`.
- **`activerestore --full` adds the transactions it restores to the node's transaction list.** It stored them without
  listing them. Entries it could not write are counted at the end, and it then exits with 1. After three failures in a
  row it stops trying to write them, and the contract events, and restores the rest of the ledger. Transactions restored
  by an earlier version are not added to the list.
- **Contract events of a restored transaction that the events database did not take are now logged as errors**, by the
  node and by `activerestore`. They were passed over, and the node logged them as replayed. `activerestore --full` counts
  them at the end and exits with 1.
- **A store that does not answer is no longer taken for one that does not have the document**, when a node or
  `activerestore` fetches a missing transaction. A write whose answer was lost is checked and tried again, and the
  restore agent keeps a transaction the store did not take and tries it again later, where it used to count it as done.
- **A transaction sent with `$instant` is committed as any other transaction once it is answered.** The node that runs it
  still answers as soon as it has voted yes. It then goes on counting the votes that come in, and holds the streams until
  the transaction has ended. The other nodes are sent it as a transaction without `$instant`, so nodes on an earlier
  release vote on it and commit it too. The node that answers has to be on this release: the one it was sent to, or the
  one a territorial or `$leader` transaction is passed to. With every node upgraded that is always so. Transactions
  without `$instant` are handled as before.
- **Writes to the node's own databases are checked.** Contract event rows, error documents, records of failed
  transactions kept for hybrids and other node records are now written again when the store does not confirm them, up to
  three more times over about a second and a half, and logged as errors if they still fail. The error document of a failed
  transaction is tried once more only, as the client's answer follows it.
- **The client is given the reason a transaction failed** also when its error document could not be saved. The answer
  then has no error document id.
- **A document a node was missing is saved with the network's revision** when the node repairs a stream or catches up.
- **`activerestore` removes an error document only once its archived copy is confirmed.** If one cannot be archived it is
  logged and taken again later, and the others go on. An error document whose transaction the node already holds is
  archived too, where it was only removed.
- **A row saved again with the same content is not sent to event subscribers again.**
- **`activehybrid` logs local writes and removals its store did not confirm.**
- **`activeledger --backup` and `--restore` report failures.** They exit with 1 and show the reason unless the database
  confirms the job, and wait up to 24 hours for it instead of 5 minutes. A restore logs the id and the reason of each document
  it could not write, restores the rest, and then reports how many there were. Its `.status` file is kept in that case.
  The storage answers a file name it does not accept with 400 and the reason, where it answered 500.
- **`activeledger --restore` keeps the revision of every document in the backup.** A document restored into an empty
  database started again at revision 1, and one restored over an existing copy got a new revision, so the node did not
  agree with the others. Backup files made by earlier versions hold the revisions and can be restored again, except
  those made by 4.1.0 to 5.1.5, which cannot be read. A document that is already as in the backup is not written.
- **A backup of a database that still holds documents from before 2.10** lists each document once, at its current
  revision. Restoring such a backup left those documents without their data. Older files of this kind can be restored
  too. If the data of such a document cannot be found, the backup names it, saves the others and then fails.
- **A document from before 2.10 can be updated**, and is returned with its data when several documents are read together
  or listed. The list a node gives to one that runs `activerestore --full` left out its revision, or failed.
- **Requests that reach a database while it is opening wait for it.** The storage process opens a database on first use,
  and writes sent together to one not opened yet could be refused with `LEVEL_DATABASE_NOT_OPEN`, all but the first.
  The node's own three databases are opened before it starts, so this concerned other databases on the same storage.
  A backup or a compaction of a database not opened yet now opens it, and deleting one that is still opening waits for
  the open to end.
- **`POST /<db>/_compact` answers `{ "ok": true }` when it is done**, where it answered 404. It and `_backup` answer 404
  for a database that does not exist, and create nothing.
- **Ctrl+C (SIGINT) or SIGQUIT at one moment of a node's start was ignored**, and the node carried on starting. The moment
  is a few hundredths of a second, just after its database has opened. The node now stops.

### Changed
- **Dependencies:** `undici`, the HTTP client between nodes, is 7.30.5. The development tools were updated too.

## [5.23.1] - 2026-12-31

### Changed
- **A new logo**, on the READMEs, the documentation site, the node dashboard, the install wizard and the database
  explorer. The files are in `assets/brand`.
- **The command line banner follows it:** the program's name in lower case, with two lines coming down to run under it.
  It is two rows taller. `--quiet`, `--json` and `NO_COLOR` (`NO_BANNER` for the
  `project` commands) leave it out as before.
- **A transaction still waiting for a busy stream at its `$tx.$expire` is not started.** The node it was sent to answers
  `Transaction Expired` and does not run it or send it to the other nodes. In territorial and leader mode that is the
  node the transaction is passed to, when it is passed on. One that a node is already running at the date can still
  commit, as before. Transactions without `$expire` are handled as before.

### Fixed
- **`SIGTERM` shuts a running node down as Ctrl+C does.** `docker stop`, systemd and `activeledger stop` send it, and the
  node exited at once. It now closes its port, gives requests in hand about a second, and ends its storage and restore
  processes. `activeledger restart` waits for the old process to end before it starts the new one.
  `stop` and `restart` end the node first and its storage after it, and a process that has ended but was not collected by
  its parent counts as gone.

## [5.23.0] - 2026-12-30

### Added
- **A transaction is usually answered within about 19 seconds when too few nodes are up for consensus**, not 73. Once a
  node has reached fewer nodes than consensus needs for `tooFewNodesSeconds` (15 by default), it refuses transactions
  before it sends them to the others, with `Not enough nodes are available, the transaction was not sent`. One that was
  already sent is ended when it has waited that long, with `Failed Network Voting Timeout - Too Few Nodes Available` and
  `Result not confirmed`. One transaction is still let through in every `tooFewNodesSeconds`, and none is refused once
  votes arrive from enough nodes, also from ones this node cannot reach itself. Transactions are taken again as soon as
  enough nodes are back. A node that starts, or gets a new list of nodes, first has 60 seconds to find the others; until
  then transactions wait as before. A node that hangs with its connections open still counts as available. Each node
  goes by its own setting; `0` turns this off. See
  [When too few nodes are available](docs/guide/operate/nodes.md#when-too-few-nodes-are-available).

### Fixed
- **A territorial transaction that is passed to another node has 150 seconds to be answered**, not 60. A leader-mode
  transaction that is passed on, and other requests between nodes, keep the 60 second limit, as does a node that is not
  available to begin with.
- **When a transaction passed to another node, in territorial or leader mode, is not answered in time**, the node the
  client called asks the other node for its status and marks it unavailable only if it does not answer that. The client
  is answered with `Result not confirmed, check the streams before sending this transaction again`. A node that cannot
  be reached is still marked unavailable at once, and the client gets `Request Failed`.
- **A transaction that is sent again starts without the votes of the attempt before it.** A vote that arrives late for
  the earlier id stays with that id. It could end up on the new attempt, which the entry node then answered with
  `Bad Neighbour Payload`. A failure is now also given once for each attempt.
- **Votes of no that rule out consensus end the wait for the other nodes at once**, on every node. With a node down, a
  transaction that enough of the others vote against was answered, and its streams let go, only after 10 seconds. A node
  that did not answer still counts as a possible yes, and so does one whose commit failed. A `$unanimous` transaction is
  measured against every node, so one vote of no is enough.
- **The processes a node starts end with it, however it ends.** When only the node's main process was killed (`kill -9`,
  the out-of-memory killer), its storage process and `activerestore` stayed. The next start then ran a second storage
  process on the same port that could not open the database, and the node still reported ready. The storage process now
  closes its databases and ends within about five seconds of the main process.
- **A node starts only once its storage has opened the databases and serves them.** Before, it carried on after two
  seconds whatever the storage was doing.
  - If another process has one of the databases open or listens on the storage port, the node waits up to 15 seconds for
    it, then exits 1 with `Database Not Started` and the reason. It does not stop the other process. This includes a
    second start in the folder of a running node. Before, a node whose storage port was held by another program could run
    over its local socket, and requests that do not use the socket went to that program. Give the node a free
    `db.selfhost.port`.
  - A ledger database that cannot be opened at all stops the start at once. An events or errors database that is damaged
    is logged, with its folder, and the node carries on without it as before.
  - If `db.selfhost.host` is not an address of the machine, the node starts as before and reaches its storage over the
    local socket, now with a warning. It exits 1 with the reason when there is no socket (`db.selfhost.socket: false`,
    Windows), or when the storage of another node answers on it.

  See [Troubleshooting](docs/guide/operate/troubleshooting.md#starting-and-stopping).

  **Before you upgrade**, check that nothing else uses the node's storage port (`db.selfhost.port`): stop the node, then
  see whether anything still listens on it. It can be another program, or a storage process of an earlier run: a node on
  an earlier release that was killed with `kill -9` or ran out of memory can have left one. The new release does not
  start beside either. `activeledger stop` may not end such a storage process, as `.PID` can name the newer one. See
  [Upgrading](docs/guide/operate/upgrading.md#after-5220-check-the-storage-port).

## [5.22.0] - 2026-12-29

### Changed
- **The wait before a transaction is sent again is now random and grows with each try**, from 50 ms (250 ms on some
  paths) up to at most 1 second. Transactions that collide on the same streams then tend to be tried at different
  times, so more of them commit and they finish sooner. The longest total wait is about 8.5 seconds, or 10.5 seconds
  on the 250 ms paths.
- **A transaction is sent again only when the votes show that it cannot commit under the id it has.** A node that did not
  answer, or that failed after its vote, counts as a possible yes.
- **When the node a transaction was sent to did not commit it and the votes do not settle it, that node asks the others
  for up to 3 seconds before it answers.** It answers as committed, with the `$umid` and `$streams`, when the streams of
  enough nodes for consensus are at the revision the transaction gave them; `$summary.commit` is then the number of those
  nodes. Otherwise the errors include `Result not confirmed, check <umid> before sending this transaction again`. See
  [Reading the reply](docs/guide/transactions.md#reading-the-reply).
- **A node that refuses a transaction before it writes anything tells the other nodes**, whether it refuses in `verify`,
  when the contract is started, or in the commit step (`Deterministic Stream Name Exists`, contract-data refusals, the
  contract's own). Its vote stays as it was. When enough nodes have refused, the client gets their errors at once. No
  build level is needed; nodes on 5.21.0 ignore the message and do not send it, so while they are among the nodes the
  answer can take about 13 seconds.
- **A refusal by a contract's `verify` is reported as `Verify Failure - "<reason>"`**, in the form `Vote Failure` has. A
  client that matches the exact text of a `verify` refusal must allow for the prefix and the quotes.

## [5.21.0] - 2026-12-28

Adds build level `51370`; new nodes start at it. What says "from build `51370`" does not apply below it. To move a running
network, see [Moving to build 51370](docs/guide/operate/upgrading.md#moving-to-build-51370).

### Fixed
- **Territorial mode with `p2pStream` on:** a node that gives up waiting for a stream's lock passes the transaction on to
  the next node and now waits for that node's answer, as it does without `p2pStream`. The entry node gets the votes of
  every node.
- **`$tx.$expire` applies to every attempt:** the node a transaction is sent to starts each attempt at it before its
  `$expire`, the first and any after a busy stream or a repair, and answers `Transaction Expired` once the date has
  passed. An attempt under way at the date can still commit. Transactions without `$expire` are handled as before.

### Added
- **From build `51370` a node works out the id of every transaction it receives from another node**, and compares it with
  the `$umid` it came with, in broadcast, territorial and leader mode. For a transaction with an `$expire` it also
  compares the time of submission with the `$expire` and with its own clock.
- From build `51370` an `$expire` has to be a date (an ISO 8601 string or milliseconds). Anything else is answered
  `Invalid $expire`.
- **`security.transactionIdCheck`**: `"log"` (the default) writes a line, at most one every ten seconds for each
  reason, for a transaction that does not match, and runs it as before; `"enforce"` votes no, so a node holds other
  nodes to the check only once it is set to `"enforce"`. `security.clockDriftMs` (default five minutes) is how
  far the time of submission may be from the node's clock. `check-config` warns of values that do nothing.
- With `"enforce"`, the catch-up and `activerestore` prefer a transaction document whose id matches its content.
- **The dashboard shows which node it is**: in the header, the browser's tab, the sign-in page and every approval. The
  installers write the wizard's node name to `agent.json` as `name`; anyone who can open the page sees it.
  Without one the page shows the host's name, to signed-in owners only.
- **Owners tab**: the owners, their roles and invites, and the audit log, which were on **Status**. Each passkey is shown
  with its id, its key hash, when it was added and last used, and the `activeagent approver-pin` command for the host.
- The audit log leaves out owners' reads until you ask for them, names actions in words, gives the date when it is not
  today, and goes back with **Older**. `GET /o/audit` takes `events=1` and `before`.

- **Dashboard: compare a node's config with another node's.** **Network** shows a matching code for the settings, nodes and
  contract packages that must be the same on every node, one for each of four groups, and each setting with what differs
  from its default. Save or copy a report on one node and open it on another to see which settings differ. The node writes
  this to `owner/config.public.json`, and the addresses to `owner/config.addresses.json`, which the dashboard shows only
  to owners with the `config` role. It takes the place of
  the config fingerprint when both the node and the dashboard are updated.

### Changed
- On a network that keeps its settings on the ledger, the node writes `owner/config.public.json` again once a reload has
  read them.
- **Status** starts with the changes waiting for approval, and the tab shows how many on every tab. It has four main
  tiles, coloured only when something needs attention, and one list for the rest.
- **Network** takes the place of **Entry** and **Nodes**, and holds the config. A kept address of either opens it. A
  setting says when a change to it is waiting.
- Connections marks this node with its version and shows the other nodes by name when they have one, and by address to
  owners with the `config` role.
- **The default `build` is now `51370`** (was `51360`) in the `config.json` generated for a new node. An existing
  `config.json` is not touched. `security.transactionIdCheck` stays at `"log"`.
- **From build `51370` a contract reads contract data by the contract's id.** `getAnyStreamReadOnly`, `$r` and a stream
  in `$i` or `$o` that end in `:data` need the contract's id before it; any other name is refused with an error that
  says so.
- **From build `51370` the `$umid` of a transaction without an `$expire`, of one its node resends, and of one sent again
  with other signatures is made another way**, from what the other nodes receive. With an `$expire` it is the hash of
  `$tx`, as before. The `:umid` document of the last two holds `$replaces` and `$attempt`. Clients and SDKs need no change.
- The install wizard asks where you will open the dashboard. For other devices it uses the node's private address with
  HTTPS, where the default was an address only the host could reach. `127.0.0.1` with HTTPS, for a proxy, gives a warning.
- The install wizard checks each field when you leave it, says what is wrong in a sentence, and shows your answers so
  far. After an edit the old command stays, greyed and with **Copy** off. Rare fields are under **More options**.
- The install wizard refuses what the installer refuses: an address as a host name, an IPv6 address in upper case and
  more than 16 signers. It shows the address the dashboard will listen on, says that its port must be open for your
  devices, and points a host with only a public address to the SSH tunnel.
- The dashboard installers check that the listen address is on the host before they change anything, and `install.sh`
  checks at the end that the agent keeps running. The agent's unit waits for the network and tries again until its
  address is there; the guide has the lines to add for 5.20.2 and earlier.
- The install wizard no longer asks for the first owner's label, which was not used: the claim page asks for the name.

### Deprecated
- **Contract labels**, the names made with the `contract` contract's `$entry: "link"`. Call a contract by its id
  (`$streams.new[0].id` in the deploy's reply) instead; below build `51360`, first copy any contract data kept under the
  label, which a call by id does not read. Labels work as before in this release and will be refused at a
  later build level. A node logs `Contract label <namespace>/<label>: labels are deprecated; call the contract by its id
  (<id>)` when one is linked or used, once for each label in each worker process, in the node's own log. The default
  contracts (`onboard`, `namespace`, `contract`) are still called by name, and `name` in a deploy is not a label. See
  [Labels](docs/guide/contracts/deploy.md#labels-deprecated).

### Fixed
- **Hybrids run at the network's `build` level.** A hybrid always ran at `40300`. On a network above it, the hybrid recorded
  a divergence for each new stream (from `51000`), and from `51103` worked out another `$umid` than the network's, so
  its `$relay` was not recorded and it did not keep the transactions it relayed past its window. Supernodes now send
  their signed `build` with `/h/bootstrap`, `/h/head` and the feed's heartbeat. The hybrid uses the level that more
  than half of all the network's nodes name, or most of those it hears until then, follows a change without a restart, and shows it as `build` in `/health`. For supernodes on an older release, set the new
  `build` in `hybrid.json`. See [Upgrading](docs/guide/operate/upgrading.md#hybrids).
- **Hybrids follow contract data.** A hybrid did not apply a transaction that changed an existing contract data document
  (`streams not available at $revs: <contract id>:data` in its log), kept the old data, and could answer `422` to a
  transaction the network would accept. It now applies them, also when it joins late, and refreshes the contract's data
  before it votes on a transaction sent to it. Data that is behind is corrected the next time the contract is used
  while a supernode can be reached.
- **Hybrids run contracts deployed before they first started.** A transaction sent to the hybrid for one was refused with
  `Namespace not found` or `Contract not found` until the hybrid had followed a transaction of that contract. The
  contracts are now verified and built at start, and when a transaction needs one. Upgrade the supernodes too: the list
  of contracts a hybrid builds at start comes from them. The hybrid must be able to reach as many supernodes as
  `consensus.reached` needs, as that many must attest a contract; otherwise new and updated contracts are not built.
  The limits for contracts from before hybrids were turned on, or before a change to the hybrid rules, stay as they are.
- A hybrid no longer records a divergence for a transaction whose streams a submitted transaction refreshed while it ran.
- A supernode logs a warning, at most once in ten minutes for each hybrid, when it drops a `$relay` whose signature is not
  over the transaction's id.

## [5.20.2] - 2026-12-25

### Changed
- **Dashboard: a config change is a draft until you act on it.** Only you see it until you approve it or leave it to the
  other owners, **Cancel** drops it, and a draft does not count toward the open changes.
- The dashboard reads the status in the header on every tab, and says how old it is when it cannot be read. The open tab
  is kept in the address, **Copy** buttons answer, dialogs are the browser's own, and narrow screens no longer scroll
  sideways. Role and action names are in words and errors show at their field.
- The guide gives the invite default as 8 hours and names the release each dashboard feature came in.

### Fixed
- The pending count in the status no longer includes finished transactions.
- Dashboard: a status read that fails no longer shows the owner as signed out, signing out clears the details drawer, the
  **Updates** link works, and recording an approval that gets no answer times out and can be tried again.
- The `peer` (version, build and features) of each neighbour in the local `GET /a/status` no longer stays as it was when
  the nodes paired. Reading the status asks the neighbours that are home again, each at most every 10 seconds, and waits
  up to a second for them. One that does not answer keeps its last `peer` and its state. The warning about a neighbour
  at another build follows the new answer, still once until either build changes.

## [5.20.1] - 2026-12-25

### Fixed
- `check-config` notes the labels that have contract data. In 5.20.0 it noted none.

## [5.20.0] - 2026-12-25

Adds build level `51360`; new nodes start at it. Below `51360` a node behaves as 5.19.1, apart from one new warning in
the log. To move a running network, upgrade every node, read the warnings, then raise `build` on all of them: see
[Moving to build 51360](docs/guide/operate/upgrading.md#moving-to-build-51360).

### Added
- **`security.namespace.<namespace>.allowHttp`**: the hosts (`host` or `host:port`) that contracts of a namespace may
  connect to without TLS from build `51360`. It must be the same on every node. `check-config` warns of an entry that
  allows nothing.
- Below build `51360` a node logs a warning, once for each host and namespace, when a contract connects to another
  machine without TLS.
- `check-config` notes each label that has contract data, when the node is below `51360` and running.

### Changed
- `check-config` no longer creates an identity in a folder that has none.
- **The default `build` is now `51360`** (was `51350`) in the `config.json` generated for a new node. An existing
  `config.json` is not changed.
- **From build `51360` a contract's connections to other machines use TLS.** One without it is refused with an error that
  names the host, unless the namespace lists the host in `allowHttp`. It covers the `HTTP` toolkit, `fetch`, redirects and
  the packages a contract imports. Any certificate is accepted, and this machine stays as `allowLocalhost` says.
- **From build `51360` contract data needs the contract's id.** A contract called by its label, outside the `default`
  namespace, cannot read or write contract data: the calls throw `Contract data needs the contract's id, not its label`,
  and a transaction that sets `$tx.$data` is refused with it (`1242`). Calls that use no contract data work as before.
- **From build `51360` more packages work with the storage guard on.** An option of an `http` or `https` request that Node
  does not know (`ws`, `ethers` and others add their own) is left out instead of refusing the call. `signal` works for
  `http`, `https` and `fetch`, and `fetch` takes a `Headers` and a `Request` without a body. Options that change how the
  connection is made or verified, or how the answer is read, are still refused, except `createConnection`, which is left
  out: the node makes the connection itself.

### Fixed
- Two starts at the same time no longer write through each other's module link for the default contracts.

## [5.19.1] - 2026-12-25

### Changed
- While a contract runs, socket arguments are read once, as Node reads them, and that copy is what connects. Connection
  options have to be plain data, and the contract guard reads only its own options and settings. Contracts connecting in
  the usual ways behave as before. No build level change: upgrade all nodes together.

## [5.19.0] - 2026-12-25

### Added
- **`activeledger config`**: `apply`, `show-diff`, `validate` and `rollback` change a node's `config.json` from a file of
  named operations (`neighbour.add`, `neighbour.key`, `neighbour.remove`, `set`). It runs as the node's own user and
  refuses root, checks the whole config, shows what differs, asks for `yes`, keeps the last ten configs in
  `config-backups/`, and writes each file whole. Only the nodes and a few settings can be changed this way after a first setup.
  See [Change the config from a file](docs/guide/operate/configuration.md#change-the-config-from-a-file).
- **A new node from addresses alone.** The install wizard asks for this node's IPv4 address and port, the other nodes, a
  test or production chain id and the consensus percentage, and the installer sets the node up by running
  `activeledger --setup-only` and `activeledger config apply --setup` as the node's user. The other nodes' public keys are
  added afterwards. The published wizard asks from the next installer release on.
- **Neighbours and settings from the dashboard.** Owners with the new `config` role propose changes to the node's
  neighbours and to `debug`, `autostart.restore` and `catchUp` on the **Nodes** tab. Owners with both `approve` and
  `config` approve them with a passkey, and a person on the host applies them with `activeledger config apply <id>`,
  which checks the approvals itself against `/etc/activeledger/config-policy.json`. No owner has the role until it is
  given to them, and no change is accepted until an approver is pinned on the host. See
  [Neighbours and settings](docs/guide/dashboard/neighbours.md).
- `activeledger config pending`, `apply <id>`, `show-diff <id>` and `apply --dry-run`; the operations `neighbour.address`
  and `neighbour.name`; the settings `autostart.restore` and `catchUp`.
- `activeagent approver-pin` prints the line that pins a passkey for config changes, and what to confirm first.
- **Build level in a first setup.** The wizard has an optional question for the `build` of the network a new node joins,
  and a `--setup` file can `set` it: a whole number from 40000 to the default of the installed release. Left blank,
  `build` stays as it is, which on a new node is the default. After the first setup `activeledger config apply` does not
  change `build`. `config rollback` restores the whole file, `build` included, and says so.
- **Start check.** A node set up that way does not start until every other node's public key is in, because alone it would
  be a network of its own. A node that lists only itself logs a warning at each start.

### Changed
- A batch request (`$multi`) is an array of at most `security.maxBatchTransactions` transactions (default 100), none of
  them a batch itself; anything else is answered 400. Each entry gets an answer: one that is refused has the reason in its
  `$summary.errors`, and the others are processed as usual.
- A transaction's `$contract` is a string, its `$expire` (when set) a string or number, and `$stream` in `$i` and `$o`
  (when set) a string. A client is told which one is not, and a message between nodes is answered 400.
- A worker process that ends is replaced, and the transactions it was given are answered.
- The main process logs an unhandled rejection and carries on; `GET /a/status` on the node's own machine counts them as
  `unhandledRejections`. The guide has a [restart policy](docs/guide/operate/troubleshooting.md#keep-a-node-running).
- The "is on chain" warning is logged for nodes in the neighbourhood only.
- The dashboard installer always makes `/var/lib/activeledger/agent-share`, not only with the updater, and writes
  `/etc/activeledger/config-policy.json`. Approvers you pinned there are kept when it runs again.
- With the dashboard on, the node writes `owner/config.state.json`: its neighbours' addresses and key hashes and the
  settings above, for the agent. It is removed when the dashboard is off.
- An open dashboard invite works only while the owner who began it and the owner who ran it both hold the `owners` role.
  It is revoked (`invite.revoke` in the audit log) when either is removed or loses the role.
- When the dashboard installer runs again it keeps `allowFrom`, `trustedProxies` and stricter approval thresholds from the
  existing `agent.json`, and names the other settings the new file does not carry. It stops before changing anything when
  that file cannot be read.
- The dashboard uninstall gives the kept `agent/` folder to root before it removes `al-agent`, and says what to do with the
  local CA's key. Installing again gives the folder back.
- `check-config` also checks the chain id, `hybrid`, `consensus.reached` and every `neighbourhood` entry, and prints
  warnings. A file it accepted before can now be reported as not valid, with exit code 2: the same key on more than one
  entry, no entry for this node, or no `consensus.reached`. CI scripts that run it may need the config corrected.

### Fixed
- **Contract deploys after an upgrade to 5.16.0 or later.** On a node first started with an older release and installed
  with a plain `npm install`, deploys failed with `Cannot find module 'typescript-api'` or
  `'@activeledger/activecontracts'`: 5.16.0 moved where npm puts the engine's dependencies, and the node kept a link to
  the old place. The node, and the hybrid, now check the link for the default contracts at each start and correct it. A
  link to an install that has been removed no longer stops the node with `EEXIST`. A changed link is logged, and one
  that may not be rewritten is a warning, not a failed start.
- **Packages your contracts import are found in the old place and the new one.** A package on a namespace's `external`
  list can be in the node folder or next to the engine, as before 5.16.0, and a contract's own `require` and `import` of
  them work as before. A package that loads `@activeledger/*` itself must list it as its own dependency. The node folder is now the documented place, because an engine upgrade does not touch it. Which
  packages a contract may import has not changed. See
  [Use an npm package in a contract](docs/guide/contracts/write.md#use-an-npm-package-in-a-contract).

## [5.18.0] - 2026-12-24

Adds build level `51350`; new nodes start at it. Below `51350` a node behaves as 5.17.1, so nodes on 5.17.1 and on this
release work together while every `build` stays below it. To move a running network, upgrade every node first, then
raise `build` on all of them: see [Moving to build 51350](docs/guide/operate/upgrading.md#moving-to-build-51350).

### Changed
- **The default `build` is now `51350`** (was `51300`) in the `config.json` generated for a new node. An existing
  `config.json` is not changed. A new node joining an existing network needs `build` set to that network's level.
- **From build `51350` `setContractData` throws when the transaction does not declare the write** with `$tx.$data: true`,
  and the message says to set it. From `51300` the commit already refuses such a transaction with `1241`. In `commit` the
  code is still `1241`; in `vote` the node votes no and in `verify` the transaction fails with `1310`. In a `read`
  transaction and in `postProcess`, where contract data is never stored, the call now throws too: the read answers with
  the error, and a committed transaction stays committed. See [Contracts](docs/guide/contracts/reference.md).
- **From build `51350` a contract gets its own copy of the transaction** (`this.transactions`). The `$tx` the node checks,
  stores in the `:umid` document and passes on is the one submitted, and whether it declares a contract data write is
  read from it before the contract runs. A contract that changed its `$tx` had the change stored before; a value it
  blanked there is now stored in full. `$tx` only: the signatures a contract is given are not copied.
- A hybrid runs a contract on its own copy of the received transaction, at every build, so a contract that edits its
  `$tx` no longer stops the hybrid storing the `:umid` document.
- From build `51350` the calls that set a contract up (`setHostMode`, `setReservedStreams`, `setEvent`) run in the
  contract's sandbox, as every later call does. This matters only to a contract with its own method of one of those names.
- A node logs a warning when a neighbour runs at another `build`, once until either changes. They still pair.
- Raise a network with hybrids in a quiet period: a hybrid can miss transactions while nodes are at different levels.

### Fixed
- **From build `51350` nodes record a contract's data revision by one rule**, whether they had the contract's data
  document cached or read it from the database. A document that does not exist yet adds no revision. A cached copy that
  is not the one the entry node recorded is read again; a node whose document is still not that one, or that cannot
  read it, votes no with `Output Stream Position Incorrect`. When the entry node named no document and
  reported an error (it failed first, or its contract voted no), each node records the revision it holds.

## [5.17.1] - 2026-12-24

No wire change and no new build level, no new `config.json` keys. A node whose config holds a neighbour port as text
(`"5260"`, as `activeledger --setup` without `--port` writes it) now sends consensus traffic to that neighbour over the
peer stream, as the default `p2pStream` setting intends, where before it used HTTP.

### Fixed
- The connection to a neighbour over `p2pStream` goes to the neighbour's port plus one when the config holds the
  port as text (`"5260"`): it was formed as the text `52601`, so the stream went to a port nothing listens on and
  consensus traffic used HTTP instead. The port is now read as a number.
- Each transaction gets its own contract data document. A new object given to `setContractData` is seen by that
  transaction only, until it is committed. Transactions of one contract that only read share a copy of the content in
  each worker; one that declares `$tx.$data: true` gets its own copy when it first uses it, and may edit it in place.
  Without that declaration an edit in place, also one then passed to `setContractData`, can still be seen by later
  transactions of the same contract in the same worker until it refreshes the document, as before: declare `$data`, or
  make a deep copy before editing. No new build level.
- Upgrade note: a declared writer no longer builds on an edit in place that an undeclared transaction left in the same
  worker (5.17.0 could store it). Which transactions saw such an edit already differed from node to node.

## [5.17.0] - 2026-12-23

No wire change and no new build level. New `config.json` keys, all optional: `security.helloBurst` (60),
`security.helloRate` (10), `security.helloGlobalRate` (200), `security.encryptMaxAdac` (100),
`security.encryptMaxNodes` (1000), `security.encryptMaxAdarDepth` (8), `security.encryptMaxOutputBytes` (33554432),
`security.encryptMaxRoleLength` (256), `security.encryptMaxRsaBlocks` (10000), `security.encryptMaxKeyBytes` (16384),
`security.encryptMaxConcurrent` (4) and `db.selfhost.maxBodyBytes` (268435456). `dashboard.exposeVolatile` keeps its
default (`false`) and now also governs Live in node mode. See
[Upgrading](docs/guide/operate/upgrading.md#changes-in-5170).

### Added
- A warning at start when `build` is below `51103`, when `security.trustedProxies` is set and `security.adminToken` is not,
  and when `CORS` has an entry that cannot be used or lists no origin.
- **Live in node mode.** With `storage.mode: "node"` the dashboard's Live tab polls the node every 2 s through a new
  read-only view operation, `GET /a/storeview/<events db>/_live?since=<cursor>`, served only on the events database,
  from loopback, signed, within the existing view limits. The node keeps the last 1,000 rows, reduced to labels, stream
  names (64 at most) and each vote as yes or no. The node and the agent both need this release; an agent on an older
  node says to update the node.
- **`dashboard.exposeVolatile`** in the node's own `config.json` also decides what the node's store view and Live rows
  carry. The node and the agent log at start whether volatile data is blocked or exposed, and the node logs it again on
  reload.
- **`security.helloBurst`, `security.helloRate`, `security.helloGlobalRate`**: `GET /a/hello` answers callers that are not
  known neighbours `helloBurst` times (60), then `helloRate` a second (10), per address and IPv6 /64, and 429 above
  that. All such callers together share `helloGlobalRate` answers a second (200), taken only after the caller's own
  allowance admits it. Known neighbours are not limited.
- **`security.encryptMaxAdac`, `encryptMaxNodes`, `encryptMaxAdarDepth`, `encryptMaxOutputBytes`,
  `encryptMaxRoleLength`, `encryptMaxRsaBlocks`, `encryptMaxKeyBytes`, `encryptMaxConcurrent`**: limits for
  `POST /a/encrypt` (deprecated); defaults 100, 1000, 8, 33554432, 256, 10000, 16384 and 4. See
  [Configuration](docs/guide/operate/configuration.md).
- **`db.selfhost.maxBodyBytes`** (default 256 MiB): the largest request body the storage process reads, before gzip.
- **Agent proxy note.** When forwarded headers arrive from loopback and `security.trustedProxies` is empty, the agent
  warns once on stderr, writes a `proxy.undeclared` audit entry and reports `undeclaredProxy` in `/o/status` (a **Proxy**
  tile).
- Dashboard screenshots for the one-row header, Live in node mode, Owners and blocked volatile data, and the install
  wizard linked on the published site.

### Changed
- The `CORS` list is read. `["*"]`, a missing key and `null` allow every origin as before; a list of origins allows
  exactly those, with `Vary: Origin`; an empty list, or one with no usable entry, allows no origin. From this release
  the `CORS` list is applied.
- Explorer pages with volatile data blocked are filled past the volatile rows (`fillPage` in
  `@activeledger/activeutilities`, at most 1,000 rows read from the store for one page), so a page has `limit` rows
  whenever the range holds that many others. They carry no volatile count, and in direct mode no `total_rows` or
  `offset`. A read going down is at most a chunk and one row. Direct mode answers 502 `answer too large` past 2 MiB.
- Live drops a row that names volatile data whole, in both modes: no placeholder, no count and no place in the node's
  ring, the cursor or the rate. The `[volatile hidden]` placeholder and the "Volatile streams hidden" count are gone.
- Refused paths in the audit log show `[blocked]` for each part that names volatile data.
- A neighbour that has answered a signed hello, or reported build 50900 or above, and then answers a non-hello reply is
  put in `mismatch` and is not asked by status knock; it is asked by hello again on every poll. A 429, 502, 503 or
  504, or an answer with no JSON other than a 200 or 404, counts as no answer and is asked again. Neighbours that
  never answered the hello still use the status knock.
- `ActiveCrypto.Secured.encrypt()` applies the `/a/encrypt` limits to every library caller: recipient keys must be RSA
  public keys of 1024 to 8192 bits, `data` must be an object, and a second `limits` argument changes them. For a role
  that encrypts several objects, they share that role's salt and key, each with its own IV, in the same format.
- `/a/status` with a claimed reference does the rebase count and the immediate neighbour check only when the request
  comes from that neighbour's configured address.
- `AL_QUEUE_MAX_WAIT_MS`, `AL_QUEUE_RECHECK_MS`, `AL_QUEUE_SCAN_MIN_MS`, `AL_STORED_WINDOW_MS`, `AL_STORED_MAX` and
  `AL_STORED_UNKNOWN_MAX` fall back to their defaults, with a warning, when set to a value that is not a number or is
  negative. `0` is kept where it means off or ask storage every time (`AL_STORED_*`, `AL_QUEUE_RECHECK_MS`,
  `AL_QUEUE_SCAN_MIN_MS`). `AL_NO_HELLO` is read only with `NODE_ENV=test`.
- One contract scan, with the feed cursor read just before it, answers hybrid bootstraps for 10 s; concurrent
  bootstraps share it and a failed scan is not kept.
- `activeledger audit` reads each folder once (by device and inode).
- Documentation corrections against the code (build table to 51300, configuration keys, route table, error codes, SDK
  versions).

### Fixed
- A frame on the storage socket above the body limit is answered 413 by its id and its bytes are dropped; the connection
  and other requests carry on. Over HTTP a larger body gets 413 and the connection is closed.
- `AL_STORED_MAX=0` and `AL_STORED_UNKNOWN_MAX=0` keep their meaning.
- `install.sh --uninstall` also removes the packages from a global-npmrc prefix folder.

### Security
- The admin routes (`/a/hybrid/*` and `GET /a/admin-reload` from loopback) need `security.adminToken` when a request
  carries a proxy header (PROXY protocol, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`,
  `CF-Connecting-IP` or `Via`), and for every caller on this machine when `security.trustedProxies` is set; a listed
  neighbour's access is unchanged. The loopback detail of `/a/status` and `/a/locks`, and loopback reads of
  `POST /a/stream`, need it only when a request carries a proxy header. Without a token those routes answer 403 (or
  leave the detail out), naming the setting to a caller on this machine.
- `POST /a/encrypt` (deprecated) needs an `$ADAC` packet within the request tree limits (400 otherwise). It answers 413
  above `security.encryptMaxAdac`, `encryptMaxNodes` or `encryptMaxAdarDepth`; role names are at most
  `encryptMaxRoleLength` UTF-8 bytes; recipient keys are RSA public keys of 1024 to 8192 bits with a public exponent of
  at most 65537 and at most `encryptMaxKeyBytes` characters, each parsed once and that parse used. Output is bounded by
  `encryptMaxOutputBytes` and RSA blocks by `encryptMaxRsaBlocks`. At most `encryptMaxConcurrent` requests are encrypted
  at once; more get 503.
- With `dashboard.exposeVolatile` off, volatile data is blocked on every dashboard path in both modes: Explorer pages,
  single documents, ranges, Live rows and the audit log. Only the node's own `config.json` turns it on.
- The storage socket client, inside a contract, needs a single-use approval for its own host and port, as the contract
  scope already requires for other hosts. The approval is spent only when the request goes on the socket.
- `activeledger` upgrading `.identity` with the Ed25519 key writes it atomically with mode 0600.
- `install.sh` fetches the pinned version and checks its sha512 on every run, compares the installed files with the
  checked tarball and installs again if they differ, and runs every npm call with `--userconfig /dev/null
  --globalconfig /dev/null --registry https://registry.npmjs.org/`. The stamped installer assets are rebuilt at release.

## [5.16.0] - 2026-12-22

A contract that throws inside an async executor now fails only its own transaction, not every transaction in flight on the worker.
The dashboard gains owner roles, invites, a compact header with the Activeledger mark, a read-only store view served by the node
(`storage.mode: "node"`, off by default) and troubleshooting pages for hardened and containerised setups.

### Added
- **Owner roles in the node dashboard.** Besides `read` (view) and `approve`, an owner can have `entry` (copy this
  node's entry), `update` (propose, start and cancel updates) and `owners` (invite, remove and change owners). The agent
  checks the roles on every route and answers `403` with the reason, written as `permission.denied`; the page hides what
  an owner cannot use. Only owners with `approve` count towards a threshold. See `docs/guide/dashboard/owners.md`.
- **Owners card.** Lists owners with their roles, whether the host confirmed them, and their last sign-in (address
  redacted); makes invites with chosen roles and a validity of 1 to 24 hours (8 by default), shows the code once as a
  link and as text, lists open invites and revokes them; changes an owner's roles and removes an owner (`owner.roles`,
  `owner.remove`), each through an approval.

### Changed
- The claim gives every role. A new invite gives `read` only unless it names more roles.
- `agent/passkeys.json` and `owner/owners.json` gain `"rolesVersion": 2`. A file without it keeps its owners' rights
  (`read` reads as `read` and `entry`; `approve` also as `update` and `owners`).
- `/o/updates/*` need the `update` role instead of `approve`; cancelling an approval takes `approve` or the action's
  role.
- `owner.remove` and `owner.roles` are in the action windows' default list, always have the cancel window (at least 10
  seconds, whatever `approvalCancelSeconds` says), and are checked again against the current owners when they run. A change that would leave fewer people with `approve` than an owner
  change needs is refused.
- An invite records the person its beginner counts as, and removing an owner points the unconfirmed owners and open
  invites it made at that person, so one approver never counts as two.
- The updater is passed only the grants of owners who hold `approve` when an update starts.
- The Approve dialog shows an owner change as the node holds it (roles before and after, hours, key hash).
- `/o/audit` shows client addresses in full only to owners with `owners`. Others see them with the end hidden and get
  no entry hashes, only the agent's chain check.

### Fixed
- **An unhandled rejection fails only the transaction it came from.** A contract phase written as
  `new Promise(async (resolve, reject) => { ... throw ... })` turns the throw into an unhandled rejection, and that phase
  never settles. The worker used to fail every transaction it had in flight when that happened. It now finds which
  transaction the rejection came from and fails only that one. Each transaction's work in the worker (its protocol
  steps and every call into its contract) runs with its umid in an `AsyncLocalStorage` store (`runAsTransaction`). A
  listener a contract adds to the shared event emitter runs under the umid of the transaction that added it, whichever
  transaction emits, and is removed when that transaction is destroyed (before, it stayed for the life of the worker).
  A rejection that came from no transaction's work, or from a transaction that has already finished, is logged and
  fails nothing. Such rejections are counted: `unattributedRejections` in the node's local status. Contracts that
  reject with `reject(e)` behave exactly as before. No wire change and no new build level. Live check:
  `npm run test:network:unhandled-rejection`.

## [5.15.0] - 2026-12-22

The node dashboard's second step. The agent gains passkey sign-in, approvals and HTTPS from a local certificate
authority; a new updater installs engine and agent releases the owners approve; an install wizard sets both up with one
command; and the engine can write its log as JSON lines. All of it is off by default. No wire change and no new build
level. See `docs/guide/dashboard/`.

- Node dashboard agent (`@activeledger/activeagent`): passkeys, invites, step-up approvals with thresholds and action
  windows, and hardened limits for an agent reachable from other devices.
- Updater (`@activeledger/activeupdate`, new): signed catalog, owner approvals checked again by the updater, health
  gate and rollback.
- Install wizard and one-command installer (Linux with systemd; configuration only on Windows).
- HTTPS from the agent with a local CA limited to the node's own names.
- Opt-in JSON log lines for the engine (`log.format` `"json"`).
- `reservedConnections`, listed below as removed, was never in a release: it existed only between 5.14.0 and this one.

### Added
- **JSON log lines (opt-in).** With `"log": { "format": "json", "file": "<path>" }` in the node's config the node writes
  one JSON object per line (`ts`, `level`, `pid`, `msg`, and `code`, `data`, `vm` when they apply) to that file instead
  of coloured text. A line is written whole, `msg` and `data` are capped, the file follows its path after a rotation,
  and a contract's line is marked `vm: true` and never carries a code. Off by default: with no `log` section the node
  logs exactly as before. The updater's health gate reads these lines. See `docs/guide/operate/configuration.md`.
- **Install wizard and one-command installer (preview).** A static page in the docs (`dashboard/wizard/`) asks about the
  node and makes one command; it runs only in the browser. The command downloads the installer from the GitHub release,
  checks its sha256 (and signature when signed), and passes the configuration by value with its hash. On Linux with
  systemd it sets up the agent and, if chosen, the updater (installed, not started); on Windows it writes the
  configuration only. A claim code is made in the browser and only its hash is in the command. `--uninstall` removes
  only what it made. `scripts/make-installer-release.mjs` stamps a release's installers and page. See
  `docs/guide/dashboard/install.md`.
- **Node updater (preview).** A new package, `@activeledger/activeupdate`, installs engine and agent releases that the
  node's owners approve with a passkey in the dashboard's new Updates tab. It runs as the node user and verifies each
  approval itself against the credentials pinned in its root-owned config. Releases come from a catalog signed by
  pinned release signers and are installed by exact version and npm integrity into a folder next to the running one;
  a health gate switches back on its own when the new release does not come up. External components run through the
  handler interface v0. It never changes `build`. See `packages/updater/README.md`.
- The agent's step-up approvals sign every field the updater acts on, and login and approval challenges carry their
  own prefix.
- The agent can serve HTTPS itself (`tls` in `agent.json`, off by default). The documented way to turn it on is
  `"local-ca"`: the agent makes a small certificate authority limited by X.509 name constraints to the node's own
  hostnames and addresses, and signs its server certificate with it; the owner trusts the CA once on each device and
  the page then opens with no warning, and no domain or other tool is needed. `tls.caKey` is `"keep"` (default, the
  CA key in `agent/tls/ca.key`, 0600, so yearly renewals need nothing on the devices) or `"discard"` (never written;
  every renewal makes a new CA). A new CA is audited as `tls.ca` with its fingerprint. Also `"self-signed"` (for a
  network the owner controls only: browsers warn and the owner checks the certificate in the browser against
  `tls-info`) and `"files"` (a certificate and key the owner supplies). New commands `activeagent tls-info`,
  `tls-ca-export` (PEM, DER or an Apple `.mobileconfig`) and `tls-rotate-ca`; in `"local-ca"` mode the CA certificate
  is served at `/ca.crt` and `/ca.mobileconfig`. The certificate's fingerprint is shown at the foot of the sign-in and
  Status pages. It can take port 443 from a systemd socket.

### Changed
- Agent: listening off loopback with `allowFrom` unset prints a warning at start, writes `listen.exposed` to the
  audit log, and shows `exposedWithoutAllowFrom` in `/o/status` and on the Status page.
- Agent audit log: `owner.add` says how the key came (`enrolled (claim)`, `enrolled (invite <id>)`,
  `found in file, no enrolment`, `owners file`), so a passkey written into `passkeys.json` directly stands out.
- Agent approvals: a grant from an owner removed before apply (in the cancel window) no longer counts; the
  approval goes back to pending when the people left are too few.
- Agent: the used claim is kept in `agent/claim.used`, so losing `passkeys.json` does not open the claim again;
  `activeagent claim-reset` (with a new `claimHash`, never as root) recovers, entered as `claim.reset` at next start.
- Agent connections: `reservedConnections` is removed (an agent config that still sets it is not refused; the key
  is ignored). An address with a live passkey session keeps four times the per-address cap.
- Agent sign-in: the "crowded" mode (60 new failure-table addresses a minute, then 30 attempts shared by the rest)
  is removed; the shared begin and finish budgets bound how fast new addresses arrive.
- Agent: the agent and `owner-confirm` write `passkeys.json` under a shared lock, reading it again under the lock.
  The agent never waits for it (a held lock answers `503 busy, try again`); the CLI waits up to 5 s. A stale lock
  is removed only if it is still the file that was judged (by inode).
- Agent audit log: an owner's 404s are logged under one route key, `(unknown)`, once an hour.
- Agent: sign-in failure reasons are logged from a fixed list (any other is `passkey not accepted`); docs on node-wide Live places and shared NAT addresses.
- Agent audit log: addresses for entries naming a key are counted apart from anonymous ones (256 a key an hour).
- Agent audit log: a key's first failure each minute is written ahead of its allowance.
- Agent audit log: one daily byte cap for each pool of budgeted entries (8 MiB naming a key, 8 MiB not), a quarter
  of each kept for first entries, an `audit.ceiling` entry when one is reached (once an hour), `auditWarnBytes` (256 MiB) with an `audit.size`
  entry and `auditSize` in status, and a chained `owners.snapshot` entry so the start reads back only to it.
  `activeagent audit-prune` is not planned.
- Agent authenticated requests: a per-address token bucket (`requestsPerSecond` 20, `requestBurst` 40) before the
  signature or session is checked (and per IPv6 /48), and signature checks capped per pinned key
  (`signatureChecksPerKeyPerSecond` 50, 10 reserved for known callers) and for all (`signatureChecksPerSecond` 500),
  counting only requests that reach the check, and failures per key and caller prefix.
- Agent connections: at most `maxRequestsPerSocket` (100) requests and `connectionLifetimeSeconds` (60; 900 with a
  passkey session) each, Live streams exempt; IPv6 clients capped per /48 too (`ipv6AggregateBits`,
  `maxConnectionsPerAggregate`).
- Agent sign-in: `begin` requests have their own per-address limit and no longer count towards the shared
  all-addresses budget; loopback, trusted proxies and exact addresses with a live passkey session have a separate shared budget. Begins
  from other addresses share 240 a minute and half the challenge store; a full failure table evicts its oldest
  entry (counted as `failuresEvicted`) instead of refusing new addresses.
- The agent listens off loopback only with `tls` on, as well as `allowPrivateBind` and a private address.
- Agent sign-in limits: one client address over its own limit (10 a minute) no longer uses up the 120 a minute shared
  by all addresses, so it cannot lock other owners out.
- Agent approvals count different people. An owner made by an invite counts as the owner who invited it until the
  host runs the new `activeagent owner-confirm <label>` (as the agent's user), so one owner cannot invite a second
  passkey and meet a two-owner threshold or break-glass alone. An invite that gives `approve` needs the highest
  configured threshold, up to the number of people with `approve`.
- A Live feed opened in a passkey session ends when that session ends (sign out, idle, 8 hours), not an hour later.
- A passkey session's 15-minute idle limit now runs from the owner's last click, key press, touch or approval. The
  page's own refreshes no longer keep it open, so an unattended tab is signed out.
- New agent settings `maxConnections` (default 1024) and `maxConnectionsPerAddress` (default 32) cap the connections
  and TLS handshakes the agent holds, in all and from one address; `localConnections` (32) keeps places for
  loopback and trusted proxies; an address with a live passkey session may hold four times the per-address cap. IPv6 clients are counted by prefix
  (`ipv6PrefixBits`, default 64) for these and the sign-in limits.
- The agent's audit log tallies unauthenticated refusals and failed sign-ins per reason, owner or key, and address,
  writes the first of each in full within allowances no other reason or key can use, and puts the rest in a
  `refused.summary` entry each minute with exact totals, the largest sources and the most recent addresses and keys.
  A flood cannot write an entry per request, nor hide a failure against an owner.
- The agent accepts an RS256 passkey only with an odd public exponent of at least 3, and counts the modulus size
  without leading zero bytes.

## [5.14.0] - 2026-12-21

### Added
- **Node dashboard (preview).** A new package, `@activeledger/activeagent`, is a read-only local agent for the owner of
  a node. It shows status, version and build, role, peers, sync, store, resources, a config fingerprint, the redacted
  config and a log summary, a live transaction feed grouped by transaction, a read-only browser of the node's own
  databases and a copy of the node's own neighbourhood entry. Requests are signed with the owner's key for one agent
  (each agent has its own id), and the agent keeps a hash-chained audit log. It is off unless `dashboard.enabled` is
  set, listens on loopback only and is reached through an SSH tunnel. It requires Node.js 24 or later. This preview has
  no TLS, passkeys or updates yet. See `packages/agent/README.md`.
- `ActiveCrypto.RequestBinding` takes an optional `audience`: with version 2 it is signed as a last field. Unset, the
  version 2 text is unchanged.
- When the dashboard is enabled the node writes `owner/config.public.json`, a reduced config the agent reads.
- The node's local `/a/status` reports transactions committed and failed per minute.
- No wire change and no new build level.

## [5.13.1] - 2026-12-20

### Fixed
- **A node that gave up a transaction now catches up with it.** A node that waited too long for a lock on a
  transaction another node sent it answers `IBL01` without running it. When the other nodes committed it anyway, that
  node stayed a revision behind on its streams (and on the contract data document of a `$data` writer) until a later
  transaction touched them. It now looks again at 1, 3, 7, 15 and 30 seconds and adopts the transaction once the
  network holds it, as the catch-up does. Most often seen with two `$data` writers of one contract sent to different
  nodes at the same moment. Local only: no build level. `catchUp: false` turns it off.
- A node asked for a contract data document reports it as locked while a `$data` writer holds it.
- **SPI no longer moves a stream back from answers that are out of date.** SPI acts on answers it gathered from the
  other nodes, sometimes seconds earlier. If a transaction committed the stream in between, every node could move it
  back to the older revision at once. The transaction then stayed applied to its other streams only: on every node,
  a transfer could end up applied to one wallet but not the other. SPI now moves a stream back only while it holds the
  stream's lock, and only if its own copy has not changed and the network still names the older revision. A node
  that is really ahead of the network is still moved back. A stream and its `:stream` meta are checked and moved
  together. The fault was present in earlier releases, 5.12 included, and is fixed here. Local only: no build level.
- A node that misses a `$data` writer's transaction (for example while it is down) now also catches up the contract
  data document, which the umid document does not list.

### Known limit
- Three or more transactions on overlapping streams sent to different nodes at once can lock each other on every
  node; they are resent and can take up to the transaction time limit, and a node can stay behind for a while. Present
  in earlier releases, 5.12 included; not fixed here. See [docs/design/2026-12-20-lock-cycle-ordering.md](docs/design/2026-12-20-lock-cycle-ordering.md).
- A node restarted while transactions are in flight can stay a revision behind on a stream until the next transaction
  on that stream. Present in 5.13.0, which failed this check every time; partly fixed here. See
  [docs/design/2026-12-20-restart-catch-up-limit.md](docs/design/2026-12-20-restart-catch-up-limit.md).

## [5.13.0] - 2026-12-20

Follows 5.12.2. Adds build level `51300`; new nodes start at it. Below `51300` a 5.13.0 node behaves as 5.12.2, so
nodes on 5.12.2 and 5.13.0 work together while every `build` stays below it.

### Upgrading
1. **Upgrade every node to 5.13.0, one at a time**, keeping `build` as it is. Send a transfer and see it committed
   after each node before moving to the next.
2. **Upgrade every hybrid to 5.13.0.** A 5.12.x hybrid cannot reach a supernode at `51300`.
3. **Add `$data: true` to the `$tx` of transactions that write a contract's data document**, such as an admin
   transaction that changes a fee structure. Transactions that only read it need nothing.
4. **Raise `build` to `51300` on every node only when every node runs 5.13.0.**

See [Moving to build 51300](docs/guide/operate/upgrading.md#moving-to-build-51300).

### Changed (from build 51300)
- **Signatures:** a `$sigs` signature is accepted only as standard base64 with its padding; other spellings of the
  same bytes fail the signature check (`1220`).
- **Contract data owner:** a contract's data document is written only under its own contract id, in its JSON form;
  any other id is refused with `1240`. A contract label longer than 64 characters writes it under the label's first
  64 characters, as `setContractData` names it.
- **Contract data declaration:** a transaction that writes its contract's data document must declare so
  with `$tx.$data: true`; an undeclared write is refused with `1241` and nothing of it
  is written. Below `51300` an undeclared write is accepted as before. The lock is taken under `$contract` as
  spelled, and a label and an id take different locks, so writers of one contract's data must all name it the same
  way (always the id, or always the label). Declared writers of one contract run one at a time on each node (readers
  take no lock): suited to occasional writes such as fee changes, not to a counter every transfer updates.
- **Hybrid request signature:** a supernode serves `/h/*` only to requests carrying `x-hybrid-request-signature`,
  which covers the method, `Host` header, path, query and body as well as the key and timestamp. Hybrids from 5.13.0
  send it with the older signature, so they work with supernodes on either side of the build. A proxy in front of a
  supernode must pass the `Host` header, path and query through unchanged.
- **Contract egress host names:** a connection to a host name is checked by every address the name resolves to; a
  loopback address follows the same rules as a connection to `localhost` (`allowLocalhost`, or an allow list entry
  for that host or address with no path).

### Fixed
- **Contract data under concurrent writers:** two transactions through one contract that both wrote its data document
  ran side by side and were decided by storage after consensus, so one update could be lost, or a transaction
  answered `Failed to save streams` was still committed on some nodes. A transaction that declares the write
  (`$tx.$data: true`) now locks the data document on every node, at any build; one that only reads it takes no lock.
- **Storage revision check:** two writes made from one revision of a document were both accepted. The check is now
  atomic: writes to one document id run one at a time, and the second is refused. Writes to other ids still run side
  by side.
- **Storage folder:** an absolute `db.selfhost.dir` is used as given (up to 5.12 it was opened under the working
  folder). A node whose absolute folder holds no databases while that earlier place does keeps using the earlier
  place and logs a warning naming both; nothing is moved or copied.
- **Storage reads:** reading from a database that does not exist no longer creates it. Listing it (`_all_docs`,
  `umids`, `transactions`) answers an empty list and reading a document answers not found, as in 5.12, so a contract
  reading a database nothing has written yet sees no change; its info (`GET /<name>`) is still a 404.

### Added
- **`security.contractEgress.verifyTls`** (default `false`, any build): the `HTTP` toolkit verifies certificates for a
  contract's `https` requests. Left unset, nothing changes.
- **Live test suites:** a wallet contract with `BN`, `Date`, `Buffer` and `Map` state and concurrent transfers
  (`realistic-contracts`), contract data writes below the build (`contract-data-below-gate`), a container-style node
  config writing custom databases through the egress guard (`docker-style`), the admin token, the encrypted request
  limit and storage reads of a missing database (`admin-and-limits`), and a rolling upgrade from the previous release
  (`rolling-upgrade`). `npm run test:network:release` runs every live suite in turn and stops at the first failure.

## [5.12.2] - 2026-12-19

Follows 5.12.1. No change to `build`; nodes on 5.12.1 and 5.12.2 work together.

### Added
- **`security.adminToken`** (unset by default). When set, the routes a node answers for its own machine (`/a/hybrid/*`,
  `/a/admin-reload` and the like) also need the header `X-Activeledger-Admin` carrying the token, which suits a node
  behind a reverse proxy on the same host. The `activeledger` commands send it from config. Use letters and digits.
  See [Security](docs/guide/operate/security.md).

### Changed
- **Storage:** `GET /<name>` on a database that does not exist answers 404 and does not create it (the node's own
  databases are still created at start-up); `PUT /<name>` with no body creates the database named in the path.
- **Data folders:** new data and database folders are created for the node's user only. Existing folders are not
  changed; the node warns once at start-up if any user can write to its data folder.
- **Logs:** lines that carried whole transactions now carry the umid, code and reason; the full object is logged at
  debug level. The error document written to the errors database is unchanged.
- **Hybrid:** a banned key's feeds end at once, and a feed whose reader falls behind is paused and, past 16 MiB unread,
  closed so the hybrid resumes from its last event.
- Compiled files that were tracked under `packages/storage/src` are removed.

See [Upgrading to 5.12](docs/guide/operate/upgrading.md).

## [5.12.1] - 2026-12-19

Follows 5.12.0. **A transaction whose contract keeps a value with a `toJSON` method (for example an amount class
wrapping a `bigint`) in its state failed to save in 5.12.0.** This release fixes that and carries further checks on what
a node is sent. Upgrade every node to 5.12.1 rather than 5.12.0.

### Upgrading
1. **Upgrade every node to 5.12.1, in one sitting, one node at a time.** Check that each node rejoins and commits a
   transaction before moving to the next. Some of the new checks apply from the first start and are not tied to `build`,
   so nodes on different releases may briefly disagree about a transaction the new checks refuse.
2. **Raise `build` to `51201` on every node once all are upgraded** (see [Nodes](docs/guide/operate/nodes.md)). From
   that level the signature checks below are applied in full, and a node writes plain msgpack maps to peers (from
   `51200`). A node still on an earlier release cannot read the new maps, so do not raise it before every node runs 5.12.1.
   New nodes start at `51201`; one joining a network on an earlier build must have `build` lowered to match.
3. **Read [Upgrading to 5.12](docs/guide/operate/upgrading.md)** for what else changes: the storage API answers only local
   host names (list any other name under `db.selfhost.allowHosts`), a hybrid API that listens beyond loopback needs a
   token, hybrid upstreams are not followed through redirects, and `getState()` after `setState()` returns the stored form.

### Fixed
- **`setState` keeps the JSON form of the state it is given**, so values with a `toJSON` method (and `bigint`s inside
  them) save as they did before 5.12.0. A state class with its own top-level `toJSON` is stored by its fields, as before.

### Changed
- **Contracts are given only the signatures the node checked.** A stream's signature entry is the one that was verified,
  and from build `51201` a transaction that names one stream by two spellings is refused. Output signatures count only
  with `security.signedOutputs`.
- **Territorial mode** can be turned off with `security.territorial: false` (default on); the ring trusts every node on it.
- **Leader mode:** an internal entry that names this node as its origin does not carry the leader mark.
- **Stored state is the copy that was checked:** the state and meta a contract run exports are a JSON copy taken at export.
- **Storage API:** answers local host names and same-origin pages only, takes bodies as `application/json` (or plain
  text from callers that send no `Origin`), and mutating actions such as `_compact` need `POST`.
- **`/a/stream`** serves stream ids to clients that are not neighbours; **`/a/locks`** shows whole queue entries only to
  this machine and neighbours.
- **Transaction bodies:** keys named `__proto__` are refused, binary bodies are read as JSON, and the size of a body is
  limited by `security.maxRequestBytes`, including once it is expanded.
- **Hybrid:** the API needs a token when it listens beyond loopback, `hybrid.json` and `init` files are written owner-only,
  upstream redirects are not followed, and a document with odd object types matches no attested hash.
- **uWebSockets.js** is pinned to a commit, and the workflows take inputs through the environment with minimal permissions.

## [5.12.0] - 2026-12-19

A performance and memory release, with hardening of the node's inputs. Nothing a node computes changes and no document on
disk changes. On a four node loopback network (300 users, open-loop test, same machine, master against this release) the
rate a node sustains rose:

| Load | 5.11.4 | 5.12.0 |
|---|---|---|
| Writes (sustained, p99 under 3 s) | 1400 a second | 1600 a second |
| Reads | 2200 a second | 2500 a second |
| Reads of a locked stream | 2000 a second | 2800 a second |
| Writes, p50 latency at the top rate | 115 ms | 58 ms |
| Storage process memory under load, per node | about 325 MB | about 297 MB |

One part of the speed-up needs a new build level, so a network gets it only when `build` is raised: see **Upgrading**.
The figures are from one machine and vary run to run by a step of the test's rate; treat them as the size of the effect.

### Upgrading
1. **Upgrade every node to 5.12.0.** Nothing changes on the wire yet: the new reader accepts both forms of a message
   from the first start, and the writer keeps the old form until `build` is raised.
2. **Raise `build` to `51200` on every node once all are upgraded** (see [Nodes](docs/guide/operate/nodes.md)). From that
   level a node writes the messages it sends other nodes as plain msgpack maps, which are faster to pack and unpack and
   25 to 50% larger. A node on an earlier release reads a plain map as a `Map` and fails, so the level must not be
   raised until every node runs 5.12.0 or later. Nodes read both forms, so raising it one node at a time is safe.
3. **A new node starts at build `51200`.** One that joins a network still on an earlier build must have `build` lowered in
   its `config.json` to the network's level before it starts, as for any build level. A node rolled back to an earlier
   release after the level was raised cannot read its peers.
4. **A new setting, `security.trustedProxies`** (a list of addresses, empty by default), is described under **Changed**.
   A node behind a proxy that speaks the PROXY protocol must list the proxy there.
5. **Upgrade every node promptly.** This release also tightens how a node checks what it is sent (see **Changed**). None
   of it needs `build` raised, so it takes effect on each node as soon as that node runs 5.12.0. Until every node of a
   network has upgraded, nodes on different releases may briefly disagree about a transaction that the new checks
   refuse.
6. **Encrypted client requests are limited to 128 KiB of base64 text** (about 96 KiB of body) by default.
   Set `security.maxEncryptedBodyBytes` to change it (see [Configuration](docs/guide/operate/configuration.md)).

### Changed
- **Faster messages between nodes.** The msgpack reader (`ActiveClone.deserialize`) now reads plain maps as objects, on
  every build. The writer uses plain maps for messages to other nodes at build `51200` and above. Documents on disk, the
  storage socket and hybrid frames keep their format.
- **Less work in the worker for each transaction** (about 14% less worker CPU for a transaction):
  - The memory check (`process.memoryUsage.rss()`, a system call) runs at most every 100 ms instead of on every message,
    and is timed with a monotonic clock so a wall clock that steps back cannot pause it. A worker over its limit is
    still reported once and swapped out, a moment later.
  - The contract egress policy is worked out once for a transaction, not once for each request the contract makes. The
    budget, in-flight count and end state are still kept per call.
  - The checks for a contract file and for a locked transaction use a synchronous `stat` and no longer queue on the
    thread pool. Any failure still counts as the file being absent.
- **A response that took a normal time is logged as debug, not info.** One slower than a second is still logged as info,
  so a log search for slow responses is unchanged; a search for every `[RR]` line needs debug logging on.
- **The events and errors databases use an 8 MB LevelDB write buffer instead of 64 MB.** Each takes about a kilobyte a
  transaction, so the larger buffer was only held resident. `db.selfhost.writeBufferMb` and
  `ACTIVE_LEVEL_WRITE_BUFFER_MB` still set it when given, and then apply to every database. Only how often LevelDB flushes
  changes. A custom database with `event` or `error` in its name gets the smaller buffer too.
- **A storage reply is written to the socket with one copy instead of two.** The bytes are the same.

- **Stricter checks on what a node is sent.** Each is documented in [Configuration](docs/guide/operate/configuration.md) and
  [Security](docs/guide/operate/security.md):
  - A transaction's signatures must be a list or an object of signature strings, with at least one entry, and
    each signature must be a string.
  - The client address comes from the connection. The PROXY protocol is honoured only from the addresses in
    `security.trustedProxies`. IPv6 addresses are kept whole, and an IPv4 address written as IPv6 is read as IPv4.
  - The TCP stream port checks the neighbour address when a connection is accepted, limits the size of a frame and of
    what a frame unpacks to, closes an idle connection (`p2pIdleTimeoutSeconds`, 300 s) and holds at most
    `p2pMaxConnections` (1024) connections.
  - Request bodies and neighbour packets are read as msgpack or JSON, and what a gzip body unpacks to is limited.
  - Fields a client sends that start with `$$` are dropped, and the lock list of a stream is always worked out by the
    node. `$namespace` and `$contract` must be text, and the contract file must lie inside `contracts/`.
  - A namespace owner's `namespace` and `compiled` fields can be changed only by the default namespace, and a stream
    that is not a contract cannot be made one by another namespace.
  - Decrypting is limited by size: 128 KiB for a client request (`security.maxEncryptedBodyBytes`), 2 MiB for a packet
    from a neighbour (`security.maxDecryptBytes`), with a per-address rate limit on requests from addresses that are not
    neighbours (`security.encryptedBlockRate`, `security.encryptedBlockBurst`; over the limit is answered `429`).
  - Only the votes of nodes in the neighbourhood are counted, and a node removed by a reload stops counting.
  - Between neighbours, a TCP stream handshake is limited per address.
  - A restore takes a document only when enough neighbours send the same one, and a restore that reaches
    `restore.maxStreams` stops and exits with 1. A rebuilt contract is checked against its hash.
  - A backup is written only to the `_backups` folder of the storage data folder and never over an existing file; a
    database name must be valid on every route.

### Fixed
- **A slow memory leak on a node that sees far-future `$expire` traffic.** The set of minutes a far-off marker was
  written for was never emptied (one number for each distinct minute for the life of the process); it is now pruned with
  the other two sets once a minute has passed. The same sweep now also runs when a node's commits are all far off, or its
  held count has reached its cap, where it was skipped before and the umids of passed minutes were never freed, so every
  later `$expire` transaction asked storage until a restart.
- **The history repair memory is swept at most once a second.** With more than 1000 streams tracked it was copied and
  walked on every commit.

## [5.11.4] - 2026-11-27

Follows 5.11.3. A new node now starts with the one id for a signed transaction on, and a copy of a transaction with the
wrong signatures no longer takes the place of the right one. Nothing needs changing on upgrade; see **Upgrading** for a
network that is already running.

### Upgrading
- **A network that is already running keeps its `build`.** Raise it to `51103` on every node once all are upgraded, if
  you have not already (see [Nodes](docs/guide/operate/nodes.md)). New nodes start at `51103`.

### Changed
- **New nodes start at build `51103`**, so a new network has the one id for a signed transaction on from the start.
- **A second copy of a transaction that is already being processed, with other signatures,** is checked when it
  arrives. If its signatures are certainly wrong it is refused with `Input Signature Incorrect` and does not take the
  first copy's place. If the copy already being processed has been refused for its signatures, the right one is given an id of its
  own, noting the first, as a resent transaction is, and carries on. Where both may be right, one is processed as
  before. Nothing is checked on the normal path.
- **The entry node also notes the first id of a resent transaction when it commits it,** written once.

## [5.11.3] - 2026-11-27

Duplicate detection for transactions with an `$expire` is tighter. Nothing needs changing on upgrade, but one new build
level makes the main change take effect: see **Upgrading**.

### Upgrading
- **Raise `build` to `51103` on every node once all are upgraded** (see [Nodes](docs/guide/operate/nodes.md)). From that
  level the id of a transaction with an `$expire` is the hash of `$tx` alone. Until then the id is made as before.

### Changed
- **One id for one signed transaction.** A transaction with an `$expire` is given its `$umid` by the entry node, and
  `Transaction Exists` looks that id up. The id covered the whole request, while the signatures cover only `$tx`, so the
  same signed transaction written another way got another id. At build `51103` the id is the hash of `$tx`, so it is
  the same however the request around it is written, through any node. The hybrid works the id out by the same rule.
- **Fields only a node sets** (`$umid`, `$origin`, `$remoteAddr`, `$nodes`, `$revs`, `$streams`, `$spiRetry`) are taken
  off a request a client sends, as `$relay` already was. This applies at every build level.
- **A transaction a node resent under a new id after repairing its own streams is now recognised on every node.** It
  carries the first id it had, and each node that commits it notes that id, so a repeat of the original bytes through any
  node is refused with `Transaction Exists : <id> (resent as <new id>)`. Before, only the node that resent it knew.

## [5.11.2] - 2026-11-24

A fix for a contract crash. Nothing is build-gated and nothing needs changing on upgrade.

### Fixed
- **A bad `$tx.$r` no longer crashes the contract run.** `$r` names the streams a contract reads, as
  `{ "name": "<stream id>" }`. A value that was not a stream id string (for example `{ "<stream id>": {} }`) failed deep
  inside the run as `(Unhandled Contract Error) {}`, with no reason, on every node. The entry node now refuses it at
  once with `$tx.$r must map a name to a stream id, like { "name": "<stream id>" }` and the name of the offending key,
  and nothing is run or forwarded. A correct `$r`, or none, behaves as before. The guide's "Running a contract" page
  says what `$r` takes.

## [5.11.1] - 2026-11-23

Fixes for a node that falls behind when many transactions write the same stream at once, a clearer message when the
database refuses a write, and README work. Nothing is build-gated and nothing needs changing on upgrade.

### Fixed
- **A transaction no longer jumps ahead of one already waiting for the same stream.** When a stream's lock was busy,
  later transactions for it queued. One that arrived just as the lock came free took it even though earlier ones were
  still waiting, so that node ran revisions of the stream out of order, voted "position incorrect", and fell a revision
  behind the other nodes; its repair could not catch up, and clients entering through it timed out after 20 s. A new
  arrival for a stream that anyone is queued for now joins the back of the queue.
- **A busy stream is served as fast as transactions commit, not one per scan.** The queue was scanned on a timer and
  each scan served one transaction per stream, about 50 a second, below what clients send to a hot stream. Once a node
  queued, the queue only grew until entries gave up after 7 s, and the node fell behind. When a transaction releases its
  streams, the first one queued for them now takes them at once, in order; the timed scan stays as the backstop.
  On four nodes with eight closed-loop clients on one stream, runs that lost 12 to 38 requests in 110 s now lose none.
  Peak throughput on the write stress test is unchanged (about 1,170 tx/s at 1,200 offered with 0% failures).
- **A refused database write says why.** A bulk write that threw (a revision mismatch, for example) was reported as a
  bare failure. The store now logs `Bulk write failed: <reason>` and returns the reason, in the self-hosted and the
  embedded store alike.

### Added
- **`tests/network/lost-tx-trace.ts`**, a tool that runs a multi-node load, finds the requests that were lost and, with
  `ACTIVELEDGER_PROFILE=1`, prints the stage marks of each so the stall can be seen.

### Docs
- A README in the `packages` folder maps every package. The storage README shows the database explorer and how it
  works, the other package READMEs are refreshed so npm shows current information, and the explorer is described as
  editable, not read-only.

## [5.11.0] - 2026-11-23

Leader mode is finished and safe for concurrent writers, there are two new commands (`activeledger audit` and
`activeledger project`), every command opens with a new banner and start-up is one live line, and the README and guide
have a quickstart with screenshots. Nothing is build-gated and nothing
needs changing on upgrade, with one thing to know for leader mode: see **Upgrading** below.

### Upgrading
- **Use `$tx.$leader` only once every node of the network runs 5.11.0.** The entry node now routes a leader transaction
  to the node that owns the stream (see below), and a node on an older release neither forwards nor leads one. A
  transaction that does not ask for leader mode is unaffected, so nothing else needs to move together.

### Added
- **Leader mode.** A transaction that sets `"$leader": true` inside `$tx` (so it is signed) and whose contract returns
  `{ leader: true }` from `vote()` is committed by one node as soon as its own vote is yes, without waiting for the
  other nodes' votes. That node holds its broadcast until its vote is yes, so a no is the answer and nothing is sent;
  on a yes it commits and answers the client, and the other nodes verify and vote for themselves and each commits on its
  own vote. The client's reply carries `"$leader": true`, which means one node's answer, not network confirmation.
  - **The owner leads.** Each stream has one owner node, `sha256(stream id)` modulo the number of active nodes in the
    sorted node list. The entry node works out the owner of everything the transaction writes. If it owns all of it, it
    leads; if one other node owns all of it, it forwards the transaction as the client sent it and passes that node's
    reply back untouched; if the owners differ, or anything is unusual, the transaction runs as a normal vote. A node
    never forwards twice, and a peer checks the owner against its own node list and drops the claim unless the entry
    node is the owner. This fixes #127, where concurrent writers to one stream through different entry nodes each
    committed at the same revision and forked it: 24 simultaneous writers through four entry nodes now commit 24 times
    on every node.
  - **It needs a broadcast transaction.** It is ignored with `$unanimous` and `$wait`, and a transaction with both
    `$leader` and `$territoriality` is refused with a reason, because they ask for different nodes to lead.
  - **The owner also sends the transaction to a neighbour it has marked unreachable**, once and without waiting. A link
    that stalled under load and recovered would otherwise skip a leader transaction for good, and nothing later asks
    whether a node received it.
  - **Where it fits.** A stream written by one client at a time through any node: a counter, a log, a client's own
    state. A transaction that moves value between two accounts writes streams that are usually on different nodes, so it
    runs as a normal vote and gets no speed up. Loopback benchmarks hide the cost of the extra hop on a real network.
  - **What it does not do.** It does not order a leader write against a normal write to the same stream (do not mix
    them on one stream), and if the owner is down a leader transaction for its streams fails rather than moving to
    another node. See [Nodes, consensus and upgrades](docs/guide/operate/nodes.md#leader-mode).
- **`activeledger audit <file|folder>`.** Reads contract source (TypeScript, which is what a node transpiles) and prints
  a table per file of security, contract, best practice, duplicate code and dependency findings, and a 0 to 100 risk
  score (the worst file blended with the average). It includes the patterns the storage guard red-team passes found,
  looks up the packages a contract imports in the npm advisory database (`--offline` skips it), and has `--json` and
  `--fail-on <severity>` for CI. It changes nothing and needs no running node.
- **`activeledger project`.** Sets up and deploys from a committed `.activeledger` project file, with identities kept in
  an `.activeledger-key` file the command checks is git-ignored, untracked, mode 600 and a real file before it reads it.
  `init`, `identity new|import|onboard|list`, `namespace register`, `contract upload|update|status`, `tx run|list`,
  `deploy` (safe to repeat, made for CI) and `status`; several project files per folder with `--project`; protected
  networks that need a typed confirmation; `--dry-run`; the audit runs before an upload; example transactions may use
  labelled inputs. Run `activeledger project` alone for the list, with the logo and the name in letters at a terminal.
  A contract source must be a TypeScript file inside the project's folder.
- **One banner on every command.** The logo's A joined to the rest of the name in letters, then the program and its
  version and a tagline, replaces the basic text banner on `--help`, on start-up and on every other command of
  `activeledger`, `activehybrid` and `activerestore` (`version` excepted). It is drawn only for a person at a terminal:
  never with `--json`, `--quiet` or `NO_COLOR`, and never when the output is piped, so scripts do not see it.
- **Documentation.** A Quickstart on the docs site and in the README (a three-node testnet, a contract, `project`
  deploy, the explorer, the audit) with real screenshots; guide pages for `project`, `audit` and the database explorer
  (`/_explorer` on a node's storage port); developer material moves from the README to `DEVELOPING.md`. Node.js 24 is
  stated as the version that is built and tested.

### Changed
- **The start-up display is one live line, not a growing list.** On a terminal the chain (`[###]==[###]==[...]   consensus`)
  is redrawn in place under the banner: one block fills per step, the running block cycles `[   ]` `[.  ]` `[.. ]`
  `[...]`, a slow step shows its seconds, and the finished line stays with how long the start took (`ready  (3.4s)`).
  Log lines raised while starting print above it and the line is drawn again beneath them. Not a terminal, `NO_COLOR`,
  `--json`, `--quiet` and process managers (systemd, pm2) still get one plain line per step. Something other than the
  node's own logger that writes to the terminal while it starts (a worker process) can leave one stale line above the
  next redraw; nothing is lost.
- **A transaction with both `$tx.$leader` and `$territoriality` is refused** with a reason, where before the leader flag
  was silently ignored.

### Fixed
- **A territorial transaction was dropped by the node it was forwarded to.** The forward carried the entry node's
  stamps, and the receiving node refused a transaction with `$datetime` already set (`$datetime cannot be preset`), so a
  territorial transaction entered at a node other than the one it names silently never ran. It is now forwarded as the
  client sent it.
- **A forwarded transaction's reply reached the client with a zero summary.** The entry node rebuilt it from `$nodes`,
  which the forwarded reply does not have, zeroing `$summary` and dropping `$responses` and `$leader`. The forwarding
  node now passes the other node's client reply through untouched.
- **A leader transaction on a node that was waiting for votes waited ten seconds before reporting its failure.** The
  failure path skips that wait while the broadcast is held.

### Tests
- Live checks on a real four-node network: leader and normal contention on one stream (24 writers through four entry
  nodes), owner routing from every entry node, a commit that fails on one node, a unanimous transaction that asks for
  leader, territorial mode from every entry and named node, the named node committing first, and `activeledger project`
  deploying and running a contract in a git repository. The unit suite is about 5,050 tests.
- The audit and project code are at 99.7% line coverage.

## [5.10.3] - 2026-11-22

A patch for a node restart race. Nothing needs changing on upgrade, and nothing is build-gated.

### Fixed
- **A transaction that reached a worker before its setup was done broke event writes for that worker's life.** The P2P
  server listens as the node starts and hands transactions to workers with no check that a worker is ready. A worker
  builds each transaction from its database connections, which only exist once its setup message has finished, so an
  early transaction got none, and the contract VM (built once per worker) kept those missing connections: every
  event-emitting contract in that worker then failed with `Cannot read properties of undefined (reading 'post')` before
  any stream was written, and the node lagged a revision per transaction until SPI repaired it or the worker was
  restarted. A worker now holds everything it is sent before its setup is done and runs it in order once it has said it
  is ready, the host hands work to a ready worker while one is available, and the contract VM is never built from a
  caller that has no database.

## [5.10.2] - 2026-11-22

A patch for contract HTTP calls. Nothing needs changing on upgrade, and nothing is build-gated.

### Fixed
- **A contract's `HTTP.send` / `ActiveRequest.send` with a `null` header threw `Headers that are not a list`.** `null` has
  always meant no headers (and still does outside a contract). Inside a contract it is now treated the same way.
- **Three refusals in a contract's `ActiveRequest.send` were silent.** A header that is not a list, an encoded request
  and a compressed request threw, but did not tell the node, so only the contract's own catch saw them and nothing was
  logged. They still throw, and now log `Contract refused access to ...` like the other guard refusals.

### Tests
- An ordinary-call matrix for contracts: every method, header form and body form through `ActiveRequest` over http,
  https not refused, `fetch` and `http.request` with headers. Known and intended: an https request that sets
  `rejectUnauthorized`, and a `fetch` that passes a `signal`, are still refused by the guard.

## [5.10.1] - 2026-11-22

A patch for contract https calls. Nothing needs changing on upgrade, and nothing is build-gated.

### Fixed
- **A contract's `ActiveRequest` (`HTTP.send`) to an https address was refused (`Contract refused access to storage:tls`).**
  The HTTP client (undici) passes `socket: undefined` to `tls.connect`, and the contract storage guard refused a listed
  option by name whatever its value. 5.10.0 had fixed the same family for Node's own `checkServerIdentity`. A listed
  option that holds `undefined` does nothing and is now ignored; any set value, a getter or a hidden property is still
  refused.

## [5.10.0] - 2026-11-21

Contracts can make https calls again, transactions carry their chain, and self repair asks again when too few
neighbours answer. Nothing needs changing on upgrade, except one thing for a network of several nodes: see
**Upgrading** below.

### Upgrading
- **Chain stamping starts at build 51000, and every node of a network must move to it together.** The commit
  attestation signs a hash of every output document including the stream's `:stream` meta, so a node that stamps and one
  that does not would disagree on that meta. Raise `build` to 51000 on all nodes (as for other gated changes) once all
  are running 5.10.0. Below that build nothing changes.

### Added
- **The chain is stamped into stream meta (build 51000).** The entry node sets `$chain` from its own `chain.id` (a
  `$chain` sent by a client is dropped) and every node copies it into the stream's meta beside the umid, on creation and
  update, never over a chain already there. It is kept in the `:umid` document, so a hybrid, restore or replay stamps the
  same value. Streams written earlier gain it when next written; absent still means the node's own chain.

### Fixed
- **Contracts could not make any https call.** Node's https agent passes its own `tls.checkServerIdentity` to every TLS
  connection, and the contract storage guard refused that option by name, so an outbound https request from a contract
  (an RPC call, for example) failed with `The option 'checkServerIdentity' is not available to contracts`. The guard now
  accepts the option only when it is Node's built-in function, taken when the module loads so a contract cannot replace
  it; a custom function is still refused, and the certificate's name is still checked.
- **SPI asks the neighbours again when too few can report a stream.** It used to give up at once when fewer than the
  consensus answered. Where nobody is waiting (a non-origin node repairing in the background) it now asks once more after
  300 ms. A neighbour that failed to answer, or that holds the stream under a transaction, is not counted as an answer,
  per stream. The entry node, which holds a client, and `$unanimous` still ask once.
- **`POST /a/stream` could be made to read a `:volatile` document with an array id.** `$stream`, `$rev` and every
  `$streams` item must now be strings, else 400 before the database is touched.
- **A failed-transaction record that could not be written is logged** (`Failed transaction record not written`) instead
  of vanishing silently.
- **`activeledger prune` says when a compact fails** instead of listing the database as compacted.
- **Two floating promises that could end a process** are handled: the start-up database check (now a warning if the
  database does not answer) and a bad frame on the storage socket (drops that client, not the process).

### Changed
- `mocha`'s `minimatch` is overridden to 11.0.9 (GHSA-g3hv-75wg-m249); development only.
- The live network suite (`npm run test:network`) now runs in CI. Tests and comments only: the SPI entry gate counts
  entries and the tally decides each stream (pinned by a test), and the reason for the `rewrote` cache window is noted.

## [5.9.2] - 2026-11-20

A patch for contract events. Nothing needs changing on upgrade.

### Fixed
- **Contract events were no longer written to the events database, so the event feed (SSE) went quiet.** The contract
  storage guard added in 5.7 refuses the node's storage to code running inside a contract, and a contract's `emit()`
  made its write to the events database on the contract's own stack, so every write was refused. The events were still
  in the transaction's umid document, but no `event:` row was written and nothing was logged. The node now writes the
  row as itself (the contract only chooses the event's name and data), and a row that cannot be written is logged as
  `Event row not written`. Events raised while the guard was refusing them are not rows; they can be rebuilt from the
  umid documents.

## [5.9.1] - 2026-11-20

A patch for self repair. Nothing needs changing on upgrade.

### Fixed
- **A stream document with its own `locked` field could never be repaired by SPI or catch-up.** Self repair read any
  neighbour's copy that had a truthy `locked` property as "this node could not report", so a contract whose state
  holds a `locked` value of its own (a collateral amount, for example) had every copy counted as silent and logged
  `SPI NOWINNER ... could not report`. Only the engine's own placeholder, which has no `_rev`, now means that.

## [5.9.0] - 2026-11-20

A node that missed commits now finds them itself, neighbours are checked with a signed hello, and a regression in
5.8.0 that could leave a node that started late without the first transaction is fixed. Nothing needs changing on
upgrade, and nodes can be upgraded one at a time: older neighbours answer the new requests with 404 and are asked the
old way.

### Added
- **Catch-up: a node finds the commits it missed itself (`catchUp`, on by default).** A node that was down, frozen or
  started late used to repair a stream only when a later transaction touched it, and a stream nothing touched again
  stayed behind for ever. After a start, or when it regains the quorum, a node now asks one neighbour which
  transactions it committed that this node does not hold (`GET /a/umids/<ms>?limit=<n>`, a read-only request to a
  configured neighbour's address, at most 500 a page). For each stream those transactions touched it adopts the
  majority revision once, under the stream lock, never moving a stream backwards and leaving a fork alone, and then
  fills in the transactions behind it. It writes nothing while in sync; a small `catchup:since` marker exists in the
  events database only while a catch-up is needed, so a crash during one resumes from the same point. A gap of more
  than 5,000 transactions is left to a full restore. Set `catchUp` to `false` to turn it off. With a node killed, 12
  streams moving on while it was away and no further transaction sent, all 12 converged on their own; with it off none
  did. Design: `docs/design/2026-11-20-catch-up.md`.
- **A signed hello between neighbours (`GET /a/hello`).** A neighbour answers who it is, the chain it is on, whether it
  knows the asker and whether it has loaded its neighbourhood, signed with its identity key and carrying the asker's
  nonce. The asker checks the signature against the public key in its own neighbourhood entry, so an answer from some
  other machine at that address is refused (the status answer was unsigned), and a recorded answer cannot be replayed.
  A neighbour is now `booting` (not ready yet), `refused` (does not know this node) or `mismatch` (another chain, or
  not signed by its key), each with its reason in the local `/a/status`, which also shows the `version` and `build` a
  neighbour reported as `peer`. A neighbour from before the hello is asked by status knock as before, and the hello is
  tried again every ten minutes. A claimed neighbour is only told its version and build when the request comes from the
  address configured for it.
- **Start-up reports ready when the quorum is reached.** It used to report ready as soon as one neighbour was found. It
  now waits until enough neighbours are home for consensus, or 30 seconds, and then reports ready with a warning that
  says how many are home against how many are needed.
- **`tests/network/soak-staggered.ts`**, a cold-start soak (four nodes started up to three seconds apart, the first
  transaction sent at once), and failure diagnostics in `tests/network/faults.ts`.

### Fixed
- **A node that voted no because it holds an older revision now starts its own repair.** The self repair (SPI) on a node
  that did not originate the transaction ran only if a later frame from another node for the same transaction arrived
  after the node had recorded its failure. The first frame is answered at once and the node's own result never reached
  the check, so when every peer's frame came first the stream stayed behind (after a crash and restart, 3 to 12 of 24
  streams in the fault suite). The host now starts the check once, from the node's own failure report. The fault suite
  failed in most runs before and passed 3 of 3 after.
- **A node that started late no longer misses the first transaction (a regression in 5.8.0).** A node reports itself
  stable a few milliseconds after it starts listening, but another node's first request to it, made when it knocks,
  fails while it is still loading, and the retry waited a flat 300 ms, during which the others did not count it home. A
  transaction in that gap skipped it. Retries now wait 25, 50, 100 and 200 ms, then 300 ms. In the staggered soak a node
  never got the stream in 8 of 60 runs on 5.8.0 and 0 of 100 on 5.7.2; with this fix 0 of 100.

### Changed
- **The pairing logic is its own class (`Pairing`)** with an injected clock, tested without a network; no change in
  behaviour.
- **`ActiveRequest.send` also returns the HTTP `status`** (absent when the connection failed), so a neighbour that
  answered 404 is told apart from one that did not answer.
- **Storage `allDocs` honours `descending`** (newest first), used to read the newest row of the umid index.

## [5.8.0] - 2026-11-20

Neighbour discovery, rewritten around less traffic and faster connection. A node that is not yet counted as home sees
far fewer requests while a neighbour is down, finds a neighbour that starts late almost at once, and now sends the
transactions it is holding to a neighbour that has only just been found. Nothing needs changing on upgrade, and nodes
can be upgraded one at a time: the protocol between nodes is unchanged. `GET /a/status` gains fields, shown in full
only to a caller on the node's own machine.


### Changed
- **Far fewer neighbour status requests while a node is missing, and a late neighbour is found at once.** While any
  neighbour had not been found yet, every node asked every neighbour for its status four times a second, including
  itself and neighbours already found, for as long as the node stayed down (about 2,400 requests a minute across a
  four-node network with one node never started). A node now asks only the neighbours it has not found yet and never
  itself; after the first ten seconds that poll backs off to one request every ten seconds; and a neighbour is looked
  at the moment there is a sign it is up: it knocks this node (which knocks back), or its P2P socket connects. A
  request that gets no answer because the neighbour is still starting is tried again every 300 ms, up to eight times.
  Measured on four nodes with one never started: about 40 requests a minute across the network, down from about 2,400,
  and a node that starts late is counted home by the others within about 30 ms of being ready, after the poll has
  backed off. A network with every node up was already silent and is unchanged. A neighbour that goes down after it
  was found is still noticed the way it was, by the failed send or request that finds it.

### Fixed
- **A transaction in flight is sent to a neighbour that becomes home while it is still running.** A broadcast only goes
  to neighbours the node already counts as home, so a transaction voted on while a neighbour was up but not yet
  noticed (the first moments after start-up, or just after the neighbour came back) never reached it, and nothing
  sent it later: the resend timer only chases neighbours that were home and went quiet. The neighbour then answered
  "Stream(s) not found" until SPI or restore repaired it. When a neighbour moves into home, the node now sends it every
  transaction it is still holding, once. Measured on four nodes with the first transaction sent as soon as the nodes
  were ready, without waiting for discovery: all four held the new stream within 137 ms in 12 of 12 runs, against 276
  to 540 ms in 6 of 12 runs without it. Transactions already finished are not sent (the neighbour catches up on those
  as a node that was down does).

### Added
- **A neighbour says why it is not home, and the node says more about itself.** `GET /a/status` lists each neighbour
  with its `state` (`home`, `unknown`, `unreachable` or `mismatch`) next to the existing `isHome`. A caller on this
  machine (loopback) also gets, per neighbour, the `reason` when there is one (for example `chain 2`), `since` (when
  the state last changed) and `p2p` (`connected`, `disconnected`, or `off` when `p2pStream` is off); `node` (`chain`,
  `build`, `version`, `uptimeSeconds`); `quorum` (`configured` nodes, how many are `home` counting this node, the
  votes `needed` for consensus, and whether it is `reached`; the percentage is taken over the configured
  neighbourhood, as the commit phase does); `pending` (transactions this node is holding in flight); and
  `neighbourhood.knocks`, how many status requests it has sent and received since it started. Anyone else gets only
  `isHome` and `state`.

## [5.7.2] - 2026-11-19

A fix to the deploy scan only. Nothing needs changing on upgrade from 5.7.1.

### Fixed
- **The deploy scan no longer refuses a stream id passed straight to `getAnyStreamReadOnly`.** From build `50600` the
  scan read `` this.getAnyStreamReadOnly(`${id}:volatile`) `` as a path to volatile data and refused the contract
  (`A path to volatile data is forbidden`), although it is the engine's own call and what it may read is decided by
  the stream's read lock. The text that is the argument of `this.getAnyStreamReadOnly(...)` (through a template, a `+`
  or brackets), with no slash in it, is now left alone. Only that exact call counts, and the name may appear in the
  source only as that call: declaring it, assigning to it (plain, compound or destructured), reading it off another
  object, binding or wrapping it, or spelling it as a string or a computed key is refused (`'getAnyStreamReadOnly'
  cannot be redefined`), so the name cannot point at the contract's own code. Anything else that names volatile data is refused as before: a path, a URL, text
  handed to a request, or the same text kept in a variable first (write the call with the id in it). Writing volatile
  data over HTTP stays refused, so use `setVolatile` (it creates a missing volatile document). The run-time guard is
  unchanged. A scan rule is part of the deploy vote, so upgrade every node before raising `build` to `50600`.

## [5.7.1] - 2026-11-19

### Fixed
- **A node on another chain is now refused at pairing.** 5.7.0 sent the chain id with the status knock, but the host's
  own HTTP server never read it, so nodes configured with different `chain.id` values still paired. The check now runs:
  a neighbour on another chain is not marked home, the receiving node logs `Neighbour ... is on chain N, this node is on
  chain M. Not pairing.`, and the refused node logs the same once per neighbour, so it is told why it never becomes
  ready. The startup requirement for `chain.id` and the `.chain` record were not affected. Nothing needs changing on
  upgrade from 5.7.0.

## [5.7.0] - 2026-11-19

Contracts can no longer reach the node's own storage or this machine, read locks arrive, and every node now says which
chain it belongs to. **Before starting this release, add `"chain": { "id": 1 }` to every node's `config.json`**, the
same value on every node of a network (see the first entry below); a node without it will not start. Nodes can still be
upgraded one at a time: a neighbour from before this release sends no chain id and is still paired. The contract
storage guard, the localhost block and the new deploy-scan rules apply from `build` `50600`, so a network below that
level is unchanged until its `build` is raised, after every node is on this release.

### Breaking: every node needs `chain.id` in `config.json`
A node now refuses to start without a chain id: add `"chain": { "id": 1 }` to `config.json`. The id is a whole
number from 1 up, fixed when the network is created. `1` means a test or local network that is not for
production; a production chain uses any other number (a convention, not enforced; a node on `1` with peers
outside its machine logs a warning). New installs get `1` from the default config. The first start records the
id in a `.chain` file beside `.identity`, and a node whose configured id later differs from that file refuses to
start, so a chain is never changed by editing the config. This is the first step towards one node taking part in
more than one network. A stream's meta may carry `chain`; a meta without it belongs to the node's own chain, so
existing data needs no change.

### Added
- **Read locks on streams** (build `50600`). A contract that creates a stream can call `setReadLock({ state, stream,
  volatile })` to say which namespaces may read each part of it from another contract (`$r`,
  `getAnyStreamReadOnly`, `getVolatile`): `"*"` or a list. The creating namespace and `default` can always read;
  `state` and `stream` default to open and `volatile` to the creating namespace only. A stream without a lock is
  readable as before. The lock is fixed at creation: a transaction that adds, removes or changes it (or the
  contract and namespace locks) is refused with 1238. It is an engine check and not isolation (see the security
  guide).
- **Contracts are refused the node's own storage port.** A contract's `HTTP` toolkit is the node's own storage client,
  and the storage has no login, so a contract could read or write any document (another namespace's volatile data
  included) with `HTTP.send("http://127.0.0.1:5259/...")`. While a contract runs, a call to the storage port, by any
  host name, is now refused; the `http`, `net` and `fetch` modules are held to the same rule for a namespace that is
  allowed them, and any unix socket is refused. The port is closed by default: a namespace
  reaches only what `security.contractEgress.allow` names (`"<namespace>": ["127.0.0.1:5259/<database>"]`).
  `security.contractEgress.storage: "open"` lets every contract use custom databases (a name starting `activeledger`
  with more after it) with no list, and they are then shared by all namespaces; `"allow"` turns the guard off. The `default` namespace is never restricted. Whatever a list
  says, any request that mentions `volatile` (path, query or body, any case, however escaped) and anything in the
  node's own databases (ledger, events, errors and the error archive; taken from `db.database`, `db.event` and
  `db.error`, with the defaults always included) is refused. A contract may only GET and POST, and only on the
  document routes (`<db>/<id>`, `<db>/_all_docs`, `<db>/_bulk_docs`, `<db>`); a request with a body is allowed only where the body can
  be read (`ActiveRequest`, a `fetch` with a string body), and so is a bare socket to the storage port. It is a local check on each node, applied
  from build `50600`; `security.contractEgress.protect` adds more ports to keep contracts off.
- **`setVolatile()` now writes a volatile document that is not there.** On a stream that already existed, with no
  `<id>:volatile` document on the node, it silently wrote nothing (the volatile had no id, and a volatile without one
  is never saved). It now creates the document, and a `setVolatile` without a `getVolatile` first is merged into the
  stored one instead of being refused as a revision conflict. `getVolatile()` on a missing document now rejects with
  "Volatile Data - Not Found" rather than handing the contract the store's `{ notFound: true }` body.
- **A contract call's network requests are limited**: 5 seconds each, 2 MB of response in total, and cancelled when the call
  ends (`security.contractEgress.timeoutSeconds`, `.maxResponseBytes`). Options passed to the `http` and `fetch` modules are
  copied into plain objects once and anything outside a short list of plain keys (an `agent`, `createConnection`, `lookup`, a
  `dispatcher`, a Proxy, a getter) is refused.
- **This machine is closed to contracts, and the deploy scan checks the source** (build `50600`). While a contract
  runs, a connection to localhost, `127.x.x.x`, `::1` or `0.0.0.0` on any port other than the storage's (a wallet
  service, a signer, an admin page) is refused, in every spelling of the address (`127.1`, `2130706433`, `[::1]`,
  `::ffff:127.0.0.1`, `foo.localhost`) and through `http`, `net`, `tls`, `fetch` and the `HTTP` toolkit. A namespace
  that needs a local service sets `allowLocalhost: true` in `security.namespace.<namespace>.policy`, or lists the
  destination in `security.contractEgress.allow`. It is opt-in and not needed for custom databases on the storage port,
  and it does not open the storage port itself: the always-refused list (volatile, the node's own databases, other
  verbs and routes) still applies. The check is on the address as written: a host name that resolves to this machine, or one of the machine's own non-loopback addresses, is not recognised (enforcing on the resolved address is a follow-up).
  `allowLocalhost` also allows a URL to this machine in the contract's source. The deploy scan (which is part of the
  deploy vote) now also refuses, for a non-default namespace: a string that is a path or URL naming volatile data
  (`.../abc:volatile`, any case, percent- or `\u`-escaped); a URL to this machine unless `allowLocalhost`; and the
  options `agent`, `createConnection`, `dispatcher`, `lookup`, `socketPath` and `setHost` in the object passed to
  `request`, `get`, `post`, `put`, `send`, `connect`, `createConnection` or `fetch`. These rules read only the source and
  the namespace's own policy, so every node with the same config gives the same vote; they do not run below build
  `50600`. A destination built at run time cannot be seen by the scan: the run-time guard is what stops that.
- **`allowDatabases`, a namespace flag for custom databases** (build `50600`). Rather than a list per database, a
  namespace whose policy (`security.namespace.<namespace>.policy`) has `allowDatabases: true` (every custom database) or
  `allowDatabases: ["activeledger_wallets", ...]` (exactly those; `["*"]` is every custom database, as `true`) may use custom databases on the storage (GET and POST on the document routes), like the flags that allow libraries. The deploy
  scan checks against it: source that names a custom database path (`.../activeledger_wallets/...`) is refused
  unless the flag is set, and a path in one of the node's own databases is refused whatever the flag. Volatile and the
  node's own databases stay refused at run time too. The node-wide `security.contractEgress.storage: "open"` still opens
  custom databases for every namespace, and `security.contractEgress.allow` still lists exact destinations.
- **Per-namespace request limits**: `requestTimeoutSeconds` and `maxResponseBytes` in `security.namespace.<namespace>.policy` replace the node-wide 5 s / 2 MB for that namespace. The limits apply to every request a contract makes, whatever timeout it passes; a request past a limit returns `data: null` to the contract.
- **Contract code can no longer run outside its sandbox through the VM.** The event emitter a contract is given is now a
  facade whose listeners stay in the contract's context (an answer to `getVolatile` / `getStreamData` was emitted from
  host work and ran the listener unsandboxed); the VM reaches the contract through a facade that runs every property read
  and method call (`shutdown`, `getTimeout`, the export methods and the rest, not only `vote` / `commit`) inside the
  sandbox; a thenable returned by a contract is resolved, and an object it returns or throws is copied to plain data,
  inside the sandbox. A contract that triggered the node's storage socket connection no longer leaves the node's own
  storage client failed. The unix-socket client refuses a request once its approval is spent. A path with a fragment, a
  backslash, or an escaped slash, backslash or percent is not matched against a path-limited allow entry and a raw request path
  with a fragment or backslash is refused. Loopback addresses are canonicalised (any IPv6 spelling, zone ids, fullwidth and
  ideographic dots, the machine's own name). The deploy scan folds `"a:" + "volatile"` and template literals, ignores quotes in
  a volatile path, reads URLs the way a URL parser does, and sees options passed to `new X(...)`, element-access calls and
  parenthesised or `as` objects.
- **Review pass 3 fixes.** A raw `net.connect` (which hands the socket its arguments as one array) is now checked, so a
  bare socket to the storage or to a closed local port no longer opens unchecked, and its approval is spent once. A
  rejected promise or thenable rejection from a contract is made plain inside the sandbox like a resolved value. The
  copy to plain data applies inside any contract sandbox (not the default namespace),
  falls back to the original value for data JSON cannot hold (cycles, BigInt), and a method that returns the contract
  returns the facade. The sandbox wraps the network modules once per process. The deploy scan no longer refuses prose
  (`"Error: volatile data missing"`), string types, or database-looking paths on public hosts (a repository or docs link).
- **Encoded responses are not read by contracts** and `net`/`tls` connections refuse the options `lookup`, `agent`,
  `createConnection`, `socket` (hidden or symbol-keyed too).
- **The stream lock check cannot be sidestepped by rewriting ids.** The commit guard now requires a stream's state and
  meta to name the same stream, and refuses an existing stream the transaction did not load.

### Fixed
- **The storage process removes its socket file when it exits.** It used to leave `ds-<port>.sock` behind in the
  node's socket folder. Harmless (a client falls back to HTTP and the next start replaces the file), but it is
  now tidied. Only the file that process made is removed, so a replacement that has already bound the same path
  keeps its own.

## [5.6.0] - 2026-11-19

Faster traffic between nodes and to the node's own storage, a database explorer, a fix for a contract running under
the wrong namespace, and a clean-up of the storage server's old CouchDB-era routes. Upgrade nodes one at a time. The
new network and storage options are on by default and each has a `false` switch (below); nothing needs to be set
on upgrade. A new install starts at `build` `50600`. An existing network leaves `build` as it is until every node
is on this release, then raises it to `50600` to switch on the namespace fix.

### Added
- **A database explorer at `/_explorer`** on the storage port (`http://localhost:<storage port>/_explorer`). One
  page, no install, reads the storage API only. A stream is shown as one object (state, meta and volatile
  together, with its locks, authorities and revisions). It has a *History* tab that follows a stream back through
  the transactions that changed it, a readable view of a transaction (contract, signers, inputs and outputs, the
  streams it touched) with its identities and streams as links, a *Contract* tab on a contract stream (versions,
  source hash, deploying transaction, source), a live feed of the events database, a go-to box (`Ctrl+K`) that
  takes any transaction, stream or document id, and a *Node status* page (sizes, compact, backup, restore, and
  prune with a count first). Export a page as JSON or CSV, or a whole database as a file; the volatile document
  of a stream is never exported. Custom databases and `:volatile` documents are editable freely. Everything else
  is read only until *Danger mode* is turned on, which asks you to type a word, and an edit to an existing document
  is shown as a side by side difference before it is saved. Multi-select delete follows the same rule. `/_utils`, and anything under
  it, now answers a redirect to `/_explorer`.
- **`db.selfhost.socket`** (on by default). A node's own processes talk to its storage process over a local unix
  socket instead of HTTP. The same routes answer, so nothing else changes: a request that cannot use it (custom
  headers, compression, the event feeds) or a socket that is not there falls back to HTTP, and a request lost with
  the connection fails and is not repeated, as with a dropped HTTP connection. The socket is in a folder only the
  node's user can write to (`$XDG_RUNTIME_DIR` or the temp folder, `activeledger-<uid>/`, mode 0700); the storage
  process will not bind if that folder is not the user's own, and a client will not connect to a socket or folder
  that is not. `db.selfhost.socket: false` uses HTTP only.
- **`p2pSlimReplies`** (on by default). A node answering a neighbour's message over `p2pStream` sends the vote
  alone, not the whole transaction again: about half the bytes between nodes. A node on the previous release
  already reads such a message correctly, so a mixed network is fine. `false` sends the whole entry as before.
- **`p2pQuietReplies`** and **`p2pResendMs`** (on by default, 250 ms). A node no longer answers a neighbour with
  its own vote when that vote was already handed to it, which removes about a third of the messages between nodes
  on a busy network. A neighbour that stays silent is sent the vote again after `p2pResendMs`, doubling the wait
  each try (up to 5), so a dropped message costs a delay and not a vote; under 5% simulated message loss a 4-node
  network kept its rate and failure rate. Transactions that use inter-node comms keep answering as before. A mixed
  network is fine. `p2pQuietReplies: false` brings the replies back.
- `ActiveHttpd.invoke()`, which runs a route without a connection (what the socket uses).

### Changed
- **A batch's stored documents are read in one call before the batch is written**, not one at a time: about 22%
  more creates and 16% more updates per second in the storage layer, 1 to 3% end to end.
- **`GET /<db>` reports `data_size` as the data on disk** (table files, write-ahead log and manifest) and no longer
  counts the text logs, which only grow. The placeholder `doc_count: "----"` and `update_seq: 0` are gone from
  that reply (they were there so the old admin page would not error).
- On one 24-thread PC running four nodes, with the options above on: writes (a transaction that updates a stream)
  held **1,300 tx/s** in the final run (1,100 in both runs; the 5.5.0 build held about 900 to 1,000 on the same
  machine), 99% confirmed within 244 ms; reads (a contract that only looks up ledger data) held **2,400 tx/s**
  offered, 2,344 confirmed, 99% within 180 ms. Short runs on a shared machine, so a guide and not a promise.

### Fixed
- **A contract could run under a namespace it does not live in.** The path cache for a loaded contract was keyed
  by contract name alone, so once a contract had run under its own namespace, the same name sent with another
  `$namespace` was served from the cache and passed anything that reads `$tx.$namespace` (such as a stream's
  `namespaceLock`). A cold worker refused the same transaction, so the result also depended on which worker
  got it. From build `50600` the cache is keyed by namespace and contract. Below that build nothing changes, so
  an existing network behaves as before until its `build` is raised.

### Security
- The storage socket above is in a private per-user folder and is checked before use; it is not a predictable
  path in the shared temp folder, where another local user could have created it first.

### Removed
- **Storage routes with no consumer:** `GET /_session`, `GET /_uuids`, `POST /<db>/_find`, `POST /<db>/_explain`,
  `GET` and `DELETE /<db>/_seq/<id>` and `GET /<db>/_changes`. `GET /<db>/umids` and its alias
  `/<db>/transactions`, `/<db>/events`, `_all_docs`, `_bulk_docs`, documents, `_raw`, `_compact`, `_prune`,
  `_backup` and `_restore` are unchanged.
- **From `@activeledger/activeoptions`:** `ActiveDSConnect.find()`, `.seqGet()`, `.seqDelete()` and `.changes()`
  (with the `ActiveDSChanges` feed) and the deprecated `ActiveChanges` class. `LevelMe.changesFromSeq()` and
  `delSeq()` went with them.
- **The experimental `@activeledger/nano-gateway` package** and its `nanoGateway` config key. It was not supported
  and was the only reader of `_changes`.
- The bundled CouchDB admin page (the old `/_utils` assets). It is replaced by the explorer.


## [5.5.0] - 2026-11-17

A cheaper `$expire` check on the entry node, and prune also clears the node's `resent:` records. Upgrade nodes one
at a time and leave `build` as it is: nothing here needs a protocol level to be raised. `restore` run against a
live node does not feed the new in-memory check (it normally runs with the node stopped).

### Changed
- **`activeledger prune` also removes the node's expired `resent:` records** (the record that it resent a
  transaction under a new umid, kept until that transaction's `$expire`). It goes by when the transaction
  expired, not by `days`, and only removes one that expired more than an hour ago; a record still doing its job
  is never taken.
- **A transaction with an `$expire` no longer costs a storage lookup on the entry node** in the usual case. The
  node holds the umids it committed (or adopted through SPI) until their own `$expire`, one set per minute, and
  answers "already committed?" from memory. It still asks the storage for the first 5 minutes after a start,
  for an `$expire` more than 5 minutes ahead (`AL_STORED_WINDOW_MS`), and for a transaction whose `$expire`
  falls in a minute where a commit was too far ahead to hold (or past 200,000 held, `AL_STORED_MAX`). Such a
  minute is a `storedfar:` row in the events database so a restart remembers it. Read throughput with
  `--expire` on one 4-node machine: 1,289 to 1,490 tx/s sustained.

## [5.4.0] - 2026-11-17

Pruning, a fix for a stall under load, a fix for a replay hole, and a cheaper commit path. Upgrade nodes one
at a time and leave `build` as it is: nothing here needs a protocol level to be raised.

### Added
- **`activeledger prune [days]`** removes what a node no longer needs from its own stores, keeping the last
  `days` days (default 30) and never touching the ledger. By default it removes handled errors and the error
  archive; `--include-umids` also removes the umid index (`umid:` and `fail:` rows in the events database) and
  `--include-events` the contract events. `--dry-run` says what would go. It lists any database it does not
  recognise and asks, one at a time, before deleting it whole (`--delete-db <name>` names one without asking;
  the node's own databases are refused). Errors not yet processed are never removed. It runs through the
  storage's new `POST /<db>/_prune`, one bounded page at a time, and compacts afterwards. See
  [Pruning old data](docs/guide/operate/prune.md).
- **`--contract read-only`** for the stress tool, and a peak test that reports reads, locked reads and writes
  on one page (`npm run stress:peak`). **`--expire`** gives every stress transaction an `$expire`, as most real
  ones have, and `npm run stress:peak:expire` runs the peak test with it. The live network suite sends half
  its load-phase transactions with an `$expire`, and waits for every node to find its neighbours before the
  first transaction (the start-up race that made it fail intermittently).

### Changed
- **A worker's own commit now travels to the host inside the commit message**, not as a message of its own:
  about 31% fewer worker to host messages and about 2% less CPU under load. The order of events is unchanged.
- Two further changes to the worker channel are available and **off by default** (they showed no gain):
  `ipcBatching: true` sends runs of peer broadcasts to a worker as one message, and
  `ipcSerialization: "advanced"` sends messages between a node and its workers as V8 structured clones instead
  of JSON. Both are experimental.

### Fixed
- **A transaction resent under a new umid could run a second time when its signed bytes were reposted.** When
  the entry node repairs its own streams (SPI) and resends a transaction, it gives it a new umid; the umid it
  gave up is never stored, so once the node had forgotten the first attempt (about a minute) a repost of the
  same bytes before their `$expire` ran again under the original umid (seen as a double gas move). The node now
  records the umid it gave up as a `resent:<umid>` row in its events database and refuses a repost with
  `Transaction Exists : <umid> (resent as <new umid>)` until the transaction's `$expire`. Nothing is held in
  memory per transaction: the guard is one timestamp, zero on a node that has never resent, and the rows are
  read at start. It fails closed: until the rows are read, or if a lookup gets no answer while a resend is live,
  a transaction with an `$expire` is told to try again shortly. The record is the node's own, so a repost sent
  to a different node is not recognised by it: to retry safely, send it to the same node, or look up the umid
  first.
- **A node could stop answering for about 20 seconds under heavy load.** Every new transaction and every release
  scanned the whole busy-lock queue, calling `hold()` on each entry and logging a line for each refusal; the
  queue grows with the load, so past a certain rate the work fed itself (one run logged 6.3 million lines).
  Scans of a non-empty queue are now at least 20 ms apart (`AL_QUEUE_SCAN_MIN_MS`), releases share one waiting
  re-check, the per-attempt lock lines are debug level, and a refused multi-stream lock attempt is about 75%
  cheaper. How long a transaction waits before "Busy Locks" is unchanged (7 s). If `queue_retry` is set it now
  counts scans, which are further apart, so the same count waits longer.
- **A node could crash during an SPI repair** when the data engine answered nothing for the read of a winning
  document (a failed call under memory pressure resolves as null): `Cannot read properties of null (reading
  '_rev')`. The repair of that document is now skipped with a warning and retried on the next pass.

### Notes
- **A transaction with an `$expire` costs the entry node one storage lookup** (to see whether it is a repeat).
  On one machine with four nodes, sending every transaction with an `$expire` instead of none lowered what the
  network held by about 22% for reads (1,661 to 1,289 tx/s), 23% for locked reads (1,676 to 1,291) and 9% for
  writes (874 to 799). The check this release adds for resent transactions costs nothing on top of that.

### Deprecated
- **The storage `_changes` route, `ActiveDSConnect.changes()`, `ActiveDSChanges`, `ActiveChanges` and
  `IActiveDSChanges`** are marked legacy. They date from the CouchDB days, are not a supported interface,
  and `feed=continuous` has never been implemented. Nothing in a running node uses them; the only caller is
  `@activeledger/nano-gateway`, which is now marked experimental and unsupported. To follow what a node
  has written, use the events database: `/activeledgerevents/events` (server-sent events, resumable with
  `Last-Event-ID`) and `/activeledgerevents/umids?from=`. Nothing is removed in this release.

## [5.3.0] - 2026-11-16

Hybrid support gets cheap enough to leave at the default, and easy to turn on. Upgrade nodes one at a
time and leave `build` as it is: nothing here needs a protocol level to be raised, and a network that
does not use hybrids sees no new signing cost. New nodes start at `build` 50300.

### Added
- **Hybrids are turned on per network, and cost nothing until then.** Build 40300 signed every vote and
  every commit on every network, whether or not a hybrid existed, which roughly doubled CPU. Supernodes
  now sign votes and keep commit attestations only once the network has a `hybrid` section on its ledger.
  `activeledger hybrid enable [open|allowlist]` creates it (a setup transaction signed by more than half
  of the nodes, like the other `hybrid` changes) and `activeledger hybrid status` shows whether it is on,
  the admission rule, registrations, feeds and what key this node signs with. The default `config.json`
  no longer carries a `hybrid` section. A network whose `config.json` already has one (asserted or not)
  is treated as enabled, as before. Only commits made after enabling can be followed by a hybrid.
- **`activeledger reload`** makes a running node re-read `config.json` without a restart, through the
  existing `/a/admin-reload` (which still needs `"remote": true`; the command says so when it is off).
- **New nodes default to `build` 50300** (was 40250), so the level matches the release (5.3.0); from now on a
  level is named after the release that adds it. Nothing new is gated at 50300: every gate in the code is
  `>=` 40300 or lower, so an existing network at 40300 and a new node at 50300 behave the same. With the
  above, a network that does not use hybrids pays no signing cost for it.
- **Optional Ed25519 attestation key.** Signing votes and commit attestations (build 40300) with the
  node's RSA identity key is about half of that build's extra CPU: two RSA signatures per transaction per
  node. A node can now attest with an Ed25519 key instead, which signs about 17 times faster and gives a
  signature a quarter of the size. The key lives in `.identity` beside the RSA key (new identities get one;
  an existing `.identity` gets one added at the next start and the log prints its public key). It is used
  only once the node's neighbourhood entry lists it:
  `"attest": { "type": "ed25519", "public": "<pem>" }`, in `config.json` and in the setup stream (assert
  the network again to publish it). Until then the node signs with its identity key exactly as before, so
  upgrading changes nothing by itself. Hybrids read the key to verify against from `attest` when it is
  listed, otherwise from `identity`. The `ed25519` key type is also available in `KeyPair` (signing only).

### Changed
- **The store answers a bulk write with the revisions it assigned.** `POST /<db>/_bulk_docs` now
  answers `{"ok": true, "revs": {"<id>": "<rev>"}}` (it was `{"ok": true}`), and `LevelMe` has
  `bulkDocsRevs()` (`bulkDocs()` still returns true or false). A commit uses them to build its
  attestation facts with no reads. Callers that only check `ok` are unaffected.
- **Restore keeps trying for a umid the neighbours do not have yet.** When `activerestore` found a
  `950 SPI#2 UMID not found` record and no neighbour could supply the umid (they can be too new to hold
  it, or still committing it), it removed the record after one try, so the umid and its index row were
  never fetched. It now keeps the record and tries again after 5 s, 15 s, 1 min, 5 min, then every 15 min,
  and after 10 tries archives it as failed so it stays visible. Nothing changes in the node, so there is
  no protocol change and no build gate. `activerestore --full` is still the manual catch-all.

## [5.2.2] - 2026-11-15

A fix for `activerestore`. No protocol change and no build gate: upgrade nodes one at a time (engine and
restore) and leave `build` as it is.

### Fixed
- **Restore wrote its umid index rows and replayed events into the wrong database.** `activerestore`
  opened its "events" connection on the error database. When it fetched a missing umid (the
  `950 SPI#2 UMID not found` records SPI leaves for it) it wrote the `umid:<ms>,<umid>` row there, and
  its own error poller then archived that row as a processed error document. So the umid document
  was restored and the umid was never listed by `umids` / `transactions`, which is what a client
  catching up reads. Found on a live 4-node testnet after 5.2.1. It has been this way since June 2024.
- **A full restore had no events database at all**, so its history pass silently dropped the index
  row and the events of every umid it recovered. It now opens the events database
  (`db.event`, default `activeledgerevents`) in both modes.
  The 5.2.1 note above, which says the restore history pass writes the row, was true of SPI only.

## [5.2.1] - 2026-11-15

A fix for nodes that repaired themselves with SPI, and a large set of new tests. No protocol change and no
build gate: upgrade nodes one at a time and leave `build` as it is.

### Fixed
- **A umid a node adopted from the network now has an index row.** When SPI (or
  the restore history pass) adopted a transaction's `<umid>:umid` document the
  node never wrote the matching `umid:<ms>,<umid>` row in its events database, so
  the umid was held but missing from the `umids` and `transactions` listings, and
  a later restore skipped it because it was already held. The row is now written
  when the document is adopted, keyed by write time as restore keys the row it
  writes. The events database is node-local and outside consensus, so this needs
  no build gate and changes nothing another node sees. A consumer that catches up
  from a cursor now finds the row after the cursor, where a `$datetime` key would
  have landed behind it.

### Tests
- 125 new tests found by mutation testing (breaking the code on purpose to see whether a test
  notices) in the SPI and umid code, the stream permission check, the vote threshold, and hybrid
  verification and processing. None found a bug in the code; each pins behaviour that nothing checked.
- A test no longer fails when another file's deferred SPI timer fires inside it.

## [5.2.0] - 2026-11-06

Memory, worker and cleanup changes, 20 bug fixes, and a new protocol level. Read
*Before you upgrade* first: two defaults change, and several things are removed.

### Before you upgrade
- **Build `40250` (new). Two protocol fixes are gated behind it.** A transaction
  that names a contract `:data` stream together with an ordinary stream used to be
  rejected with 950 in either order, and an input marked `$sigOnly` used to fail on
  every node because the check read a state document that `$sigOnly` deliberately
  skips. Both are fixed, and a stream that is not `$sigOnly` and has no state
  document is rejected with 950. These turn transactions that were rejected into
  accepted ones, so a node on the fix and a node without it would vote differently
  on the same transaction. They therefore only apply when `build` is `40250` or
  higher, the same way expiry (`40100`) and hybrids (`40300`) are gated. **A new
  node's generated `config.json` has `"build": 40250`, so a new network has the
  fixes on by default.** A network started earlier keeps its level, so nothing
  changes for it: upgrade every node, then raise `build` to `40250` on all of them.
  A node joining an existing network must be set to that network's level. See
  *Builds* in the nodes guide. `40250` sits below `40300`, so a network at `40300`
  already has it.
- **The default for `cpus` is half the physical cores, not all of them.** The
  host, storage and restore processes need cores too, and in four node tests on
  one machine a worker per core or more collapsed under load where fewer held
  steady. Set `"cpus": "100%"` for the old behaviour, which can suit contracts
  that use a lot of CPU. `cpus` also accepts a percentage now (`"50%"`, rounded,
  never fewer than one worker). A negative `cpus` used to start no workers and is
  now ignored.
- **A finished transaction is kept for much less time.** The record of one is held
  for 10 seconds after the hold, not 120 (`releaseTailSeconds`), and only this
  node's own answer is kept after 5 seconds (`releaseStubSeconds`). A client that
  resubmits identical bytes more than 5 seconds after a transaction finished gets
  that answer, not the full entry.
- **Removed:** the **PDF toolkit** (`toolkits` exports `HTTP` only; contracts that
  import the PDF toolkit must stop), the default **`fund`** contract, the
  **winston** file logging option, and the out-of-date `en-gb` and `zh-cn`
  documents (the READMEs point at the published guide). Unused dependencies are
  gone.

### Changed
- **Less memory.** In a four minute test at about 706 tx/s, host memory at the end
  was 658 MB with the stub, against 1,372 MB with the same 60 second hold and
  none. New settings: `releaseHoldSeconds` (60), `releaseTailSeconds` (10) and
  `releaseStubSeconds` (5).

### Fixed
- **Network:** a malformed P2P frame is dropped, not an unhandled rejection; a
  held-back unanimous transaction is answered when no repair is needed; the
  2 second rebase retry rebases on a Recognised node; a stopped hybrid feed
  session no longer schedules its poll timer; the release timers only act on the
  record they released.
- **Storage:** backup and restore requests no longer crash the storage process;
  `_changes` opens the database; a failed long-poll answers 500, not 200;
  `/umids` and `/transactions` stop at the end of the umid; `_raw/<id>@<rev>`
  pads the sequence number; one throwing change listener no longer stops the
  others.
- **HTTP:** routes registered as ALL are reached for every method, an invalid JSON
  body answers 400, and a response with no body is finished.
- **Protocol:** the verify and read phases honour the contract timeout.
  (The `:data` and `$sigOnly` fixes are behind build `40250`, see above.)
- **Restore:** a write the store did not confirm is a failure, and a missing
  config or identity file stops the restore with its fatal.
- **Contracts and CLI:** the default onboard commit waits for its volatile
  writes, and `stop()` waits for the pid file reset.

### Added
- `cpus` takes a percentage of the physical cores.
- Test coverage of the code is at 99.5% of statements.

## [5.1.8]

A throughput release. Nothing in the wire format or the stored document format
changes: peer frames and stored documents are read by their flag byte, so a
network can run 5.1.7 and 5.1.8 nodes together while it is upgraded, and a node
can be rolled back.

Measured on one shared 24-thread development PC with four nodes on it, 200 users
and a contract that writes state: 5.1.8 confirmed the full 700 tx/s offered with
a p99 of 82 ms where 5.1.7 confirmed 560 tx/s with a p99 of 577 ms. Reads (a
contract that writes no state) held 1,100 tx/s with a p99 of 32 ms, and writes
held 800 tx/s. The nodes used about 10% less CPU per transaction. Dedicated
hardware should do better. The numbers come from the new `npm run stress:peak`.

### Before you upgrade
- **LevelDB now uses more memory by default.** Each database gets up to **64 MB
  of write buffer and 256 MB of block cache** (5.1.7: 4 MB and 8 MB); the event
  and error databases get a 16 MB cache. A node opens at least three databases
  (ledger, events, errors), so allow about 450 MB more per node at the limit, and
  more than that if several nodes share a host. They are limits, not reservations: memory is used as the
  database fills. On a small VM, set `db.selfhost.writeBufferMb` and
  `db.selfhost.cacheMb` lower in the `db.selfhost` section of `config.json` before
  upgrading (values are capped at 4096). Write durability is unchanged.

### Changed
- **A client's answer no longer waits for work that does not need to be in it.**
  The event row is posted after the answer, not before it. A worker that is told
  to exit (a node being stopped) gives pending rows up to three seconds to reach
  storage first, so an answered transaction does not lose its row. When hybrid
  attestations are enabled (build 40300 and later) the old order is kept.
- **Less work per transaction on the node.** Only votes the worker has not seen
  are forwarded to it (about a quarter of the messages were repeats, each
  carrying every node's response). The post-commit history check uses the stream
  ids the worker reports instead of reading the umid document back, and no longer
  asks all the peers for a transaction that updated no stream. The contract lock
  files and the contract path are checked in one round. The transaction is
  stringified once for its signature checks, the private key is parsed once per
  key, the system configuration is copied from one snapshot (rebuilt whenever
  the configuration changes), and one process listener serves all in-flight
  transactions instead of one each.
- **Cheaper I/O.** Peer frames and stored documents are gzipped only above 16 KB
  (5.1.7: above 2 KB), which saved a gzip and a gunzip on the shared threadpool for
  the ordinary transaction. A write to a new key no longer builds and throws an
  Error, `bulkDocs` and `getMany` work on their documents together, a plain JSON
  request body is parsed once instead of through two UTF-8 conversions, and a
  frame that arrives whole is not copied.
- **LevelDB has room to work.** Larger write buffer and block cache by default
  (see *Before you upgrade* above for the sizes and how to set them). This lets it
  flush and compact less often under sustained writes and keep the hot working set
  in memory.
- **A failure that is waiting on late answers settles at once** when a peer's
  commit has already arrived, where it could wait the full ten seconds for a
  broadcast that is no longer re-sent. Under contention on one stream a refused
  transaction may now say "No Quorum" in place of "No More Voters": both are the
  same refusal, reached a little earlier.
- An unhandled rejection that arrives with nothing in flight is logged, and one
  failing handler no longer stops the others from hearing it.

### Added
- **`npm run stress:peak`** runs the peak load test (reads, then writes, then a
  one page PDF) and `stress:realistic` for choosing rates. They offer a fixed rate
  from many users, whether or not earlier transactions were answered, and report
  what the network confirmed and how long users waited. See the stress tests page.
- **`npm run test:behaviour`** runs one fixed scenario on a real network and
  records what a client saw and what every node stored; `test:behaviour:compare`
  diffs two builds. It is how this release was checked against 5.1.7.
- `db.selfhost.writeBufferMb` and `db.selfhost.cacheMb` (see above).

## [5.1.7]

### Changed
- **The storage read cache is now off by default.** On a busy node under 1% of
  reads found their answer in it, and it held hundreds of MB of documents and
  one timer per entry. Turning it off saved 280 to 430 MB per node, and
  throughput and latency were the same or better at one client, one node and
  four nodes. It can be switched back on with `db.selfhost.cache: true`. The
  events and error databases are never cached, whichever way it is set.
- **A node answers a consensus request only to the node that asked.** Before,
  every "please reply" frame made the receiver send its state to all peers,
  and only the asker could use it, so about 38% of received frames were exact
  duplicates. A node now receives about 11 frames per transaction instead of
  19, and at 4 nodes with 16 clients throughput rose about 15% (562 to 646
  tx/s); at 8 nodes it about doubled. If the asker cannot be identified, the
  reply still goes to everyone. The frame format is unchanged, only who receives the reply.
- **A cheaper P2P path.** A response that is never written (every P2P frame)
  is no longer turned into JSON, a broadcast is serialised once instead of once
  per peer, and a turn's socket writes are sent together. Measured on a quiet
  machine at 4 nodes and 16 clients, throughput went from 373 to 498 tx/s
  (+34%) and p50 from 41.5 to 29.7 ms; at 8 nodes it was +57%. One client, and
  one node, are unchanged.

### Added
- `worker_semi_space` sets the young-generation size of each contract worker,
  in MB (V8 `--max-semi-space-size`). It is off by default. On light contracts
  a value of 2 or 4 cut a node's memory by about 700 MB (21%) with no loss of
  speed; on a contract that does real work per transaction it cost 23 to 29%
  of throughput, which is why it is not on by default. A bad value is ignored
  with a warning.
- A **Memory use** page in the operating guide: where a node's memory goes and
  what `db.selfhost.cache`, `worker_semi_space`, `cpus` and `autostart.restore`
  change, with the cost of each.
- A hybrid divergence kind, `output-hash-mismatch`, recorded when an output
  holds the signed revision but not the signed content.

### Fixed
- A P2P frame sent to a socket that could not be written was lost without a
  trace, and the sender was told it had gone. The send now reports the failure,
  so the 250 ms rebroadcast runs, as it does for an HTTP failure. A frame lost
  after it was accepted, because the socket died before the flush, is logged
  and counted by a `dropped` event.
- A hybrid node settled an item as "superseded" when a local output had the
  signed revision, without comparing the signed content hash. It now records a
  divergence and settles it, so a document that matches only on its revision
  is never treated as already present.
- `LevelMe.post()` cleared its read cache on a failed write without checking
  that it had one.

### Tests
- The `selfsign` live scenario took its baseline before every node had applied
  the owner's write, so it could fail with nothing wrong in the ledger. It now
  waits for every node to hold the expected state.
- A keypair test that tampered with a randomised signature could pass the
  signature through unchanged one run in 256.

### Known issues
- On a network whose nodes start within a second or two of each other, about 5%
  of first transactions time out, and about 1 to 2% of starts leave one node
  behind. Both exist in 5.1.6 and earlier. They are rare in normal use, where
  nodes are started further apart.

## [5.1.6]

### Security
- **Contract names are checked before they become paths.** A namespace owner
  could name a link or unlink target `../other/victim`: the vote passed because
  the file existed, and the commit then deleted another namespace's contract
  file. Link could also plant a symlink outside the namespace directory. Link,
  unlink, lock, unlock, add and update now refuse a contract name, version,
  link name or namespace that is not a plain label, in the vote and before any
  directory is created. This includes a namespace recorded on an identity
  before namespaces were validated.
- **`KeyPair` no longer accepts keys it should refuse.**
  - A key of the wrong kind is refused: a `secp256k1`, `bitcoin` or `ethereum`
    pair verified signatures with RSA, P-256 and Ed25519 public keys, and an
    `rsa` pair did the same with EC keys. The key must be RSA, or EC on
    secp256k1, as declared.
  - A hex key (`0x...`) must be whole bytes of hex. Before, the first non-hex
    character ended the key silently, so `0xzzzz...` became an empty private
    key that the node signed with.
  - A secp256k1 private scalar of 0, or at or above the curve order, is
    refused. A 31-byte key with a stripped leading zero is still accepted.
  - On a network, a verify with a key of the wrong type now throws instead of
    returning a result. A key that was malformed or of the wrong type and was
    accepted before is now refused.

### Fixed
- Storage (`LevelMe`): `allDocs()` hung on a damaged value; `changesFromSeq()`
  dropped rows whose value deserialises asynchronously and could hang on a
  damaged one; `writeRaw()` left stale read-cache entries so `get()` returned
  the old document; `backup()` wrote unreadable files and `restore()` wrote
  nothing and resolved early. A restored document still gets a new revision.
- Transaction processing: a contract named `tok` could run `token@2.0.0.js`,
  because the latest-version lookup matched on a substring. A contract's
  `verify()` still ran after a failed init, and its `vote()` after a failed
  verify. When a lost vote and a failed reconcile should have stored the 1001
  error document for activerestore, it was never stored. It is now.
- SPI: `spiConsensus` gave different answers depending on the order nodes
  replied in. A strictly better supported revision now supersedes a fork
  between smaller groups. When revisions tie, a fork at any position in the
  tied set persists, so a stream is never rewritten over a fork that a human
  should settle. `previousUmidFor` matched an entry with no id against every
  stream.
- `KeyPair`: first-generation `-----BEGIN PRIVATE-----` and `PUBLIC` keys could
  never sign or verify. RSA `encrypt` cut text every 100 UTF-16 units, so an
  emoji at a boundary decrypted as U+FFFD, and long multi-byte text or a small
  key threw "data too large"; it now splits on whole characters within the
  key's block size, and ASCII text is chunked as before. `generate(bits,
  false)` left an instance that could not sign with the key pair it had just
  made.

### Added
- A genuine SPI fork is logged as one clear `error` entry: the stream and the
  transaction that exposed it, each competing revision with its position, votes
  and nodes, the silent nodes, a statement that the node took no action, and
  the next steps for an operator, plus a greppable `SPI_FORK {...}` JSON line.
  The same fork is logged in full once and then at most once a minute, with a
  count.

### Tests
- A coverage sweep of the transaction processor, the default contract, key
  pairs, the embedded store, SPI and activehybrid. Line coverage of those files
  rose from between 50% and 82% to between 93% and 100%.

## [5.1.5]

### Security
- Dependencies updated to clear the open security advisories: `undici`
  7.30.1 (eight advisories), `serialize-javascript` 7.1.4, `brace-expansion`,
  `minimist` and `moment`. The one advisory still open, in `minimatch`, is in a
  development tool and is not part of the published packages.

### Changed
- `uWebSockets.js` v20.71.0, `msgpackr` 2.1.3 and `minimist` 1.2.8.
- The workspace lockfile now matches the released package versions.

## [5.1.4]

### Fixed
- A POST body of `null` no longer crashes the node, and an empty body is
  answered straight away with an error instead of leaving the request open.
- `--port` is read as a number, and a port-only binding is remembered.
- `activeledger --stats` showed disk size, free and used as `NaN` when `df`
  padded its columns. The storage database's restart limit allowed six
  restarts instead of five, and its 24 hour counter never reset.
- A queued internal transaction that shared a stream with an earlier one was
  silently dropped. It now stays queued in order and is dispatched when the
  stream is free, or fails with `IBL01` once the wait limit passes.
- A POST body that starts like gzip but is not valid gzip left the request
  open and raised an unhandled rejection. It is now answered with `400`.
- `$multi` with `$seq` submitted the last transaction first. It now submits
  them in the order sent; the response order is unchanged.
- The default setup contract's vote on an assert hung until the contract
  timeout when none of the configured nodes had signed; it now rejects. Its
  comparison of neighbourhoods now counts duplicates, so a malformed
  neighbourhood such as `[A,A,B]` no longer matches `[A,B,C]`. During a
  rolling upgrade a node that has not been updated may vote differently on
  such a transaction.
- A POST to a dead neighbour, outside a bundle, now marks that neighbour
  unavailable and fails, as the bundled path always did.
- A transaction whose state document had no stream document raised an uncoded
  `TypeError`; it now fails with code 950.
- Encrypting for a node recipient could not be decrypted, a second recipient
  of the same role received no key, and a tampered ciphertext or a missing
  `$ADAC` left the call hanging or throwing late. These now work or reject
  at once. The format on the wire is unchanged.
- `VirtualMachine.postProcess` threw before any contract was loaded.

### Changed
- `POST /a/encrypt` and the `Secured` class are deprecated. Encrypt on the
  client instead. The endpoint still works. Workers and the virtual machine
  no longer build or carry a `Secured`, and a contract's `attemptDecrypt` now
  fails with a "deprecated" error; it could not work before.
- Reading frames from a peer no longer copies the buffer once per frame, which
  was quadratic when many frames arrived in one chunk (64 small frames: 270
  microseconds down to 13).

### Added
- `scripts/sdk-live-matrix.sh` runs every SDK's live tests against a real
  local test network.
- A guide section for the nine SDKs, and the hosted documentation is linked
  from the README.
- Tests for the storage drivers, the network host, endpoints, worker process,
  virtual machine, default setup contract, logger and command line tools.

## [5.1.3]

### Fixed
- `activerestore --full` now really stops with "The node's database cannot be
  reached" when the database is not running. The check added in 5.1.2 never
  fired, because a request to a database nobody serves comes back empty
  instead of failing, so the restore reported success having written nothing.
- `activeledger restart` printed its version as `undefined`.
- A node's worker processes ended with the node only if it was stopped
  cleanly; after a crash or a kill they were left running. They now end when
  their node goes.

## [5.1.2]

### Fixed
- `activeledger --assert` (and `--assert-network`, `--sign`, `--public`,
  `--setup-only`) no longer replaces the running node's pid in `.PID`. After an
  assert, `status` said "not running" and `stop` missed the node. `--assert`
  also ends when it is done instead of staying up.
- `activerestore --full` ends when it is done, with exit code 1 if it could not
  do its work, instead of staying up. It checks the node's database can be
  reached before it starts, and rejects `--skip-history` with `--history-only`
  straight away.
- Ctrl+C (or a stop signal) stops the node's database and restore engine with
  it, also when it arrives while the node is still starting. `stop` no longer
  gives up when the node has already gone.
- `activehybrid` `/health` listed each supernode twice.
- `activeledger --merge` with one file says it needs two or more instead of
  crashing.

## [5.1.1]

### Added
- `activerestore --full` is throttled so it does not compete with the
  network: it pauses between streams and between batches, and backs off while
  the neighbours are slow. `restore.throttle` in `config.json` tunes it;
  `"throttle": false` or `--fast` turns it off. A stream the node already
  holds at the network's revision is no longer fetched.
- A stopped `activerestore --full` carries on when run again: it skips what it
  already wrote and fetches the rest. It logs progress every 500 streams, and
  replays a transaction's events before writing its umid document so a stop in
  between loses nothing.
- `activerestore --full` finishes with a low priority history pass: it walks
  each stream's chain of umids and fetches any a majority no longer holds.
  `--skip-history` or `restore.history: false` leaves it out, and
  `--history-only` runs just that pass later. `activesync`'s
  `walkUmidHistory` takes `continuePastHeld` to walk through umids it holds.

### Changed
- Volatile data is never exposed. A hybrid no longer downloads it from a
  supernode, `POST /h/streams` never serves it, and `activerestore --full`
  never copies or creates it. `shareVolatile()` and the `volatile` flag on a
  `required` entry are removed (a `volatile` flag already in a config is
  ignored). A hybrid reads its own volatile, like every node, and
  reading it no longer marks the execution as depending on the supernodes. A
  contract that wants volatile only on a supernode can fork on `isSupernode()`.

### Fixed
- `activerestore --full` counted a majority one vote higher than SPI does. It
  now uses the same calculation: the `consensus.reached` percentage of all
  nodes, less one for this node, rounded up. The history pass holds documents
  to the same bar (`restore.history.minAgree` overrides it).
- `activerestore --full` into an empty database rebuilt contract files only
  when the deploy transaction happened to be restored before the contract
  stream. Contract files are now rebuilt after every document is written.
- `activerestore --full` silently left out a document at every 500-row page
  boundary: `/a/all` skipped two rows after the start key where it needed to
  skip one. A restore into an empty database came back a few documents short.
- `activerestore --full` asks a stream's neighbours again when none of them
  answered, and says which streams it could not restore.
- `activerestore --full` no longer creates `:volatile` documents. They are
  per node, and the contract makes one again when it sets volatile data.

## [5.1.0]

Adds the hybrid node: `activehybrid`, a light node that follows the ledger
from the supernodes, checks what they commit instead of trusting it, and
serves its own API. It needs **build 40300** on the supernodes, so a network
is upgraded in two steps: upgrade every supernode, then raise `build` to
40300 in each `config.json`. Until then nothing below changes how a supernode
votes or commits.

### Upgrading
Nothing to do for a network that does not run hybrids.

To run hybrids:

1. Upgrade every supernode, then set `"build": 40300` on all of them.
2. Optionally add a `hybrid` section to the config before `--assert`
   (`admission`, `required`, `window`, `minVersion`). It is asserted into the
   setup stream with `security` and `consensus`. A network that was asserted
   earlier changes it with `activeledger hybrid ...` (below).
3. On the hybrid's machine: `activehybrid init`, `register`, `start`.

The legacy `hybrid: []` URL list in `config.json` is no longer read.

The `/h/*` API authenticates with signed requests but does not encrypt them.
Put TLS in front of it (a reverse proxy) when hybrids connect over an
untrusted network, and point the hybrid's upstream at the TLS endpoint.

### Added
* **activehybrid** : `@activeledger/activehybrid` (`packages/hybrid`). Embedded
  store, no CouchDB. It verifies each feed item (signed votes, a quorum of
  commit attestations), re-runs the contract itself or adopts the attested
  outputs, and repairs a mismatch with SPI, writing a divergence record. It
  relays submitted transactions to a supernode with a `$relay` signature.
  Commands: `init`, `token`, `check-config`, `register`, `update`, `retire`,
  `peers`, `pin`, `start`, `stop`, `restart`, `status`, `divergences`, `prune`.
* **Supernode hybrid API** : `/h/*` (HTTP and server-sent events) and an
  optional P2P listener (`--hybrid-listen`), the registry contract
  `default/hybrid` (one stream per key), `--hybrid-max-feeds`.
* **Signed votes and commit attestations** : at build 40300 each node signs its
  vote and its commit outcome, stored beside the transaction. Failed
  transactions with at least one yes vote are kept for hybrids.
* **`activeledger hybrid`** : `list`, `feeds`, `ban`, `unban`, and the on-ledger
  changes `allow`, `deny`, `admission <open|allowlist>`, `min-version <semver>`
  with `sign` and `submit`. A change is a `default/setup` `hybrid` transaction
  that more than half of the nodes sign: `--out <file>` writes the signed
  request, each other node runs `hybrid sign <file>`, and any node runs
  `hybrid submit <file>`. On one node it signs and sends. `deny` stops new
  registrations only; use `ban` for a feed already open.
* **`hybrid.minVersion`** : travels on every feed heartbeat and `/h/head`. A
  running hybrid below it stops applying items and reports `outdated`; lowering
  it lets the hybrid resume.
* **Shared command line** : `activeledger` and `activehybrid` share one parser
  and start-up display. Unknown flags and commands now exit 1 with a
  suggestion, exit codes are 0/1/2, and non-interactive output is plain lines.
  `activeledger status` and `check-config` are new.
* **Retire old contract versions on update** : a contract `update` takes an
  optional `lock` property in its input, `"all"` (every other version the
  contract has) or an array of version names. Those versions are locked in the
  same commit as the new one, so they can no longer be called with
  `$contract: <id>@=<version>`. An unknown version, the version being deployed,
  or a malformed list is refused, as is `lock` below build 40300. Locks are
  files on each node, as with the `lock` entry; `unlock` removes one.
* **Contract locks survive a restore** : from build 40300 an update's `lock`,
  and a `lock` or `unlock` entry that names the contract stream as its only
  `$o`, record the locks on that stream (`locks: { all?, versions }`). A node
  that lost the lock files still treats them as held, and restore writes them
  back. A `lock` or `unlock` without that output stays files only, and locks
  made before 5.1.0 are not recorded anywhere, so a restore does not bring them
  back.

### Fixed
* **Contract locks are checked on every run** : a global or version lock
  (`_LOCK.<id>`, `_LOCK.<id>@<version>`) was only looked for when a processor
  had not cached the contract path, so a version it had already run stayed
  callable by `$contract: <id>@=<version>` until a restart. Both are now
  checked each time a contract is resolved, at the cost of a `stat` or two.
* **`--assert` on a self-signed network** : the assert transaction signed one
  input and not the `setup` input, so it was refused.
* **Configuration reload** : since the VM refactor in 5.0.0 the request to
  reload the configuration never reached the node's main process, so adding or
  removing a node and approving or revoking a namespace updated the ledger but
  not the running host until restart. It is passed on again.
* **Restore picks the majority revision the way SPI does** : `activerestore`
  counted votes per revision on its own and could count a node twice or carry a
  revision on fewer votes than a majority. It now uses the same tally as SPI
  (one vote per node per stream), and leaves a stream alone when no revision
  reaches the consensus threshold.

* **`activerestore --full` against the embedded store** : it could not restore
  anything. `/a/all` read each stream's revision from a CouchDB-shaped row the
  embedded store did not give, so every node answered with an error and restore
  tried to read the error text as streams; the embedded store's rows now carry
  `value.rev`. A node that did not hold a stream and answered with an empty
  array also stopped the restore, and is now skipped. Restore says so, in its
  log, when `consensus.reached` is not set in its `config.json` (it then has
  no majority to take and restores nothing), and includes the reason when it
  fails.

* **Start-up display** : it adds a line per finished step instead of redrawing
  one line, so log lines and the helper processes' output no longer end up on
  the chain's line. It opens with the banner.

* **Ctrl+C before the node is listening** : it logged "Shut Down Initiated" and
  carried on, because the exit was only scheduled when there was a listen
  socket to close. A node still starting its workers, or one that never got
  the port, could not be stopped from the keyboard. It now always exits after
  the grace period, and pressing Ctrl+C a second time exits at once.

### Known limits
* The hybrid keeps only the current revision of each stream, so an item whose
  streams have already moved on is marked superseded rather than re-run.
* The feed is ordered by the time a transaction entered the network. A hybrid
  that has already read past that time does not receive a transaction that
  commits later than one stamped after it, which can happen to a slow
  transaction. Its streams still arrive with the next change to them.
* A feed key with no attestation (for example one written by restore, or by a
  commit before build 40300) holds the feed for two minutes and is then skipped.
* A feed item the hybrid cannot verify, or whose divergence it has recorded, is
  logged and skipped. One dropped for want of something it may find later (a
  stream, a peer's attestation, a failed write) is tried again every 30 seconds,
  up to 5 attempts in all and 200 held at once.
* Hybrid P2P is available but not exercised on a live network yet, and the P2P
  feed has no flow control.

## [5.0.0]

ActiveCore is removed. It was off by default, and its event streams could not
work on the uWebSockets server the ledger has used since 4.x. Contract events
come from each node's own storage instead, reachable from the node's host only.

### Upgrading
Nothing to do unless a node still has `autostart.core` set. It now logs a
warning at startup and starts nothing; remove it from `config.json`. `rate` and
`api.port` configured ActiveCore only and are ignored. `activeledger --stop`
still stops an ActiveCore process left running from before the upgrade.

Applications that read events or activity from ActiveCore should run a
server-sent events listener on the node's host, at
`http://localhost:<storage port>/activeledgerevents/events`, and relay what
they need through their own backend. The storage port is one below the node's
by default.

Consensus now uses a persistent TCP transport between nodes by default (see
Performance). Each node opens a second listening port, **one above its main
port** (5261 for a 5260 node). Open that port between your nodes' hosts, the
same way the main port is opened. If it is blocked or a peer has not upgraded,
that peer's consensus simply falls back to HTTP on the main port - the network
keeps working, only without the speed-up for that link. To keep the previous
HTTP-only behaviour, set `"p2pStream": false` and `"p2pStreamServer": false`.

### Removed
* **ActiveCore** : `@activeledger/activecore` (`packages/core`) is no longer
  built or published, and the node no longer starts it. `autostart.core`,
  `rate` and `api` are gone from the default configuration, and
  `docs/*/core.md` from the documentation. Published versions remain
  installable from npm.

### Performance
* **Consensus transport** : nodes now broadcast consensus over a persistent
  TCP connection (`p2pStream` / `p2pStreamServer`, both **on by default**)
  instead of a fresh HTTP request per hop. In a 4-node benchmark (a contract
  write, 16 in flight) this took committed throughput from ~27 to ~52 tx/s -
  about **1.9x, ~94% higher** - and sequential latency from ~33ms to ~24ms
  p50. Real figures depend on workload, contract cost and network; the gain is
  in the node-to-node round trip, so larger networks benefit most.

  It is **gated by security posture**: when `signedConsensus` or
  `encryptedConsensus` is enabled (network-wide or per message), consensus
  uses the signed/encrypted HTTP path instead, because the TCP frame carries
  the raw entry rather than the signed `$neighbour`/`$packet` envelope. The
  speed-up therefore applies to the default, firewall-gated posture.

  One behavioural note: the TCP path is fire-and-forget, so a client's
  response can arrive slightly before every peer in the majority has durably
  written - the majority still commits (consensus and recovery are unchanged),
  just not always before the origin has replied. Applications that need "the
  network has durably stored this" should confirm via a read, not infer it
  from response timing.
* **Networking** : consensus and other node-to-node messages below 16KB are no
  longer gzipped. Async zlib shares libuv's thread pool with the storage
  engine, so compressing small messages queued behind storage on both ends;
  skipping it roughly halved the per-hop round trip. Contract deploys and bulk
  restore payloads are still compressed.
* **Logging** : `debug` now defaults to `false`. A new install was logging
  around 22 lines per transaction per node.

### Security
* **Request limits** : request bodies, and their gunzipped size, are bounded
  (`security.maxRequestBytes`, 16MB default) and refused with 413 as they
  stream in - a few KB of gzip can no longer inflate to gigabytes and exhaust
  memory.
* **Admin API** : `/a/admin-reload` is restricted to loopback or a known
  neighbour even when `remote` is enabled; turning `remote` on no longer makes
  it public.
* **Storage** : database names are validated (`activeledger` plus up to 64
  `[A-Za-z0-9_-]`); an unchecked suffix previously created arbitrary on-disk
  databases per request.

### Fix
* **Storage** : Resuming an event stream with `Last-Event-ID` skipped the
  first row of the replay unconditionally, assuming it was the event the
  client already had. Resuming from an id that was not itself a stored event
  lost the first event actually missed. Every event after the id is now sent.
* **Storage** : The live feed was attached only after a resume's replay had
  been read, so an event committed during the read was in neither and never
  reached the client. The feed is now attached first, and events arriving
  during the replay are sent after it, once each.

## [4.10.1]

### Fix
* **Commit** : A node that saw consensus and then failed to save its streams
  raised 1510 at once and fell behind the nodes that did save. With two of four
  failing together the network split 2-2, which SPI cannot resolve. The save is
  now tried 4 times (pauses of 100, 400 and 1000 ms), each attempt limited to
  30 seconds instead of 300, and every failed attempt is logged at error level
  with the store's answer rather than at debug.
* **Commit, SPI** : An exception inside the self hosted store reached the
  caller as `{}` (a 500 whose serialised Error is empty, with the status
  ignored) and counted as a successful write, recording a commit or an SPI
  repair with nothing on disk. Only `{ ok: true }` now counts as a write.
* **Storage** : A commit resent after its first attempt landed is accepted as
  already written when the stored document is one revision on from the one
  sent and holds the same content, instead of failing as a revision mismatch.
  It is not announced as a change twice. A stale write with different content,
  or from an older revision, is still refused. A failed batch write now logs
  its cause instead of returning `false` silently.

## [4.10.0]

Contracts compile to ES2025 once `build` is raised to **40200**. Below that a
node compiles exactly as 4.9.0 did, so a network upgrades a node at a time and
opts in once every node is on this release.

### Upgrading
**Existing networks must set `build` themselves.** An upgrade never edits a
node's `config.json`, so a node keeps the level it had.

1. Upgrade every node to this release, with `build` unchanged.
2. Then set `"build": 40200` in every node's `config.json` and restart it, or
   call `/a/admin-reload` where `remote` is enabled.

Raising it on some nodes before all of them are upgraded splits the network.
Networks still below 40100 get 4.8.0's contract references and authority
expiry in the same step.

**New nodes default to 40200.** `default.config.json` - copied only when a
node has no `config.json` - moves from 40000, so a new network has every
protocol feature from the start. A node added to an existing network must have
its `build` set to match that network before it joins.

### Breaking
* **Contracts** : From `build` 40200, newly deployed contracts and contract
  updates compile to **ES2025** instead of ES2017, and the edition is recorded
  on the version entry as `target: "es2025"`. Versions deployed before then
  keep running what they were compiled to; an entry without `target` is
  ES2017. Newer syntax - `?.`, `??`, `#private` fields - now runs natively
  rather than being rewritten.

  The break is class fields. ES2022 made a class field a real definition that
  runs after `super()` returns, so a contract that redeclares a field only to
  give it a type now resets it to `undefined`:

  ```ts
  export default class MyContract extends Standard {
    protected transactions: LedgerTransaction;          // reset after super()
    declare protected transactions: LedgerTransaction;  // type only, as before
  }
  ```

  Stream's constructor sets `transactions`, `umid`, `cDate`, `remoteAddr`,
  `inputs`, `outputs`, `reads`, `contractData`, `sigs`, `key`, `eventEmitter`
  and `selfHost`. A contract redeclaring any of them needs `declare` before it
  is redeployed at 40200. No contract in this repository does.

  The edition is fixed per version, not per node, because each node compiles
  a contract once at deploy and runs that file afterwards. Deciding it from a
  node's current `build` at rebuild time would have one node running ES2025
  output for a version every other node runs as ES2017.

### Changed
* **Contracts** : From `build` 40200, `compiled[version]` in a contract stream
  holds the sha256 of that version's source - the same value as the version
  entry's `hash` - instead of the stream name, which it held for every version
  alike. Entries written earlier keep the stream name. It is the source, not
  the compiled output, on purpose: compiled bytes depend on the compiler, so
  hashing them into ledger state would make the TypeScript version part of
  consensus. Restore and hybrid only test `compiled` for presence, which still
  holds.

### Known Limits
* **Contract rebuild must honour `target`.** `activerestore --full` and
  hybrid still read a version entry as base64 source, and cannot rebuild a
  reference entry at all - unchanged from 4.8.0. When rebuild learns to
  resolve references, it has to compile each version to its recorded
  `target`, defaulting to ES2017.

## [4.9.0]

### Build
* **Build** : TypeScript 5.6.3 -> 7.0.2, the native compiler. It builds every
  package; it does not make the ledger faster. The target was already
  `es2022`, so nothing was being downlevelled for Node 24, and the `es/`
  output is unchanged. The gain is a supported compiler - 5.6 is two majors
  behind - and far faster type checking in an editor.

  The shared tsconfig targets `es2025`, the newest finished edition, all of
  which Node 24 runs natively. `moduleResolution: "node"` is gone in 7 and is
  now `"bundler"`. TypeScript 6 changed two defaults, and both are pinned back
  to what the code was written against: `types: ["node"]`, since @types are no
  longer included automatically, and `strict: false` beside the strict flags
  this repo has always set individually. The `es/` build emits `es2022`
  modules rather than `es6`.

  `esModuleInterop` cannot be turned off any more, so `lib/` files with an
  `import * as` now carry `__importStar` helpers. Behaviour is unchanged - the
  suite passes as before - but the CommonJS output is a little larger, not
  neater. Named imports would drop the helpers; that is separate work.

* **Contracts** : The node compiles contracts at runtime with TypeScript's
  JavaScript API, and TypeScript 7 does not ship one. `activeledger`,
  `restore` and `hybrid` now depend on TypeScript 6.0.3, the last release that
  does, as `typescript-api` so it cannot collide with the build's `tsc`.
  `activeledger` had been importing `typescript` at runtime while declaring it
  only as a devDependency; it is now a real dependency.

  6.0 also defaults `esModuleInterop` on, which rewrites `import *` and default
  imports in contract code - enough to break a deployed contract that calls a
  namespace import. It is switched off for contract compilation, and with it
  off every `.ts` file in this repository transpiles byte-identically on 5.6.3
  and 6.0.3 with the contract compiler options. A contract must not behave
  differently because the node that compiled it was upgraded.

* **Tests** : `ts-node` needs the TypeScript API too, so the suite and the
  network scripts run under `tsx` instead, with the same results as under
  ts-node.

## [4.8.1]

### Security Fix
* **Network** : Resubmitting the byte-identical body of a rejected transaction
  crashed the node. The client entry path marks a transaction `$broadcast` but
  never gives it `$nodes`, and for about three minutes after a rejection the
  finished entry is still held in memory. A resubmission within that window
  took the path written for neighbour broadcasts, which always carry `$nodes`,
  and threw on `delete entry.$nodes[...]` inside an async Promise executor.
  That became an unhandled rejection and the host process exited. No
  authentication was needed, only the bytes of a rejected transaction that set
  `$tx.$expire` (without it the umid differs on each submission). It hit the
  entry node and any node that took part in the original broadcast.

  A client resubmission now gets the recorded outcome back. The whole of
  `Host.pending` is wrapped so that anything else it throws rejects the
  request rather than killing the host.

* **Network / Protocol** : Two further paths from the same replay, found while
  fixing it. If the original was still in flight, the replay reached the
  processor as a broadcast with no node data, and
  `Process.updatedFromBroadcast` threw in the processor child. And if the
  replay was rejected, the endpoint released the umid unconditionally, freeing
  the in-flight original's stream locks, possibly mid-commit. The same was
  reachable through a spoofed peer copy rejected as "Bad Neighbour Payload".
  `release()` now takes the entry being cleaned up and leaves the locks alone
  when the pending entry under that umid belongs to another submission.

## [4.8.0]

Two protocol features, both inert until `build` is raised to **40100**. A node
upgraded to 4.8.0 with the default configuration behaves exactly as 4.7.1 did,
so a network can be upgraded a node at a time and then opt in once every node
is on it.

### Added
* **Contracts / Protocol** : An authority on a stream can carry an optional
  `expire` (ISO date). Past it, that key can no longer authorise anything -
  it is excluded from both signature paths and the transaction is rejected
  with **1235 Signature Expired**, deliberately distinct from 1220 Signature
  Incorrect so that "right key, too late" does not read as "wrong key".

  Absent `expire` means the key never expires, so every existing stream is
  already full of permanent keys and nothing migrates.

  Expiry is evaluated against the transaction's own `$datetime`, never a
  node's clock. `$datetime` is set once at ingress and travels with the
  transaction, so every node reaches the same verdict; a local clock would
  let two nodes whose clocks straddle an expiry boundary vote differently on
  the same signature, splitting consensus on a timer.

  A stream must always keep at least one authority with **no** `expire` -
  meaning the field is absent, not merely distant, since a far-future expiry
  still kills the stream on the day it passes and nothing could then sign the
  fix. Enforced in `setAuthorities`/`deleteAuthorities` for a clear error at
  the call site, and again when the transaction's streams are collected,
  raising **1236**, because `getAuthorities()` returns the live array and a
  contract can mutate an authority in place without any setter running.

  Streams with no authorities at all are unaffected.

* **Default Contract** : A contract stream no longer carries a copy of its own
  base64 TypeScript source for every version it has ever had. It stores the
  umid of the transaction that carried the source, plus a sha256 of the
  decoded source bytes.

  The source was already in the ledger once - `compactTxEntry` writes `$tx`
  verbatim into the `:umid` document - so the per-version copy was duplication
  that grew without bound, in exactly the documents SPI arbitrates and restore
  copies whole. A 40KB contract was roughly 54KB of base64 per version.

  Updating a contract also converts any inline source already in the stream to
  a hash reference. Those older versions keep their identity and lose their
  recoverability from the ledger; only versions deployed before this change
  can be affected, and never the newest one.

  `state.identity` is new and records which transaction input carried the
  source, without which it cannot be read back.

### Fix
* **Contracts** : Re-adding a public key that is already an authority updates
  it, rather than being silently discarded. The uniqueness filter kept the
  *first* entry for a key while `setAuthorities` appends, so an update to an
  existing authority's `stake`, `label`, `metadata` - or now `expire` - was
  dropped while the transaction still committed and reported success. The
  comment above it claimed the newest won the whole time.

  This affects contracts calling `setAuthorities`; nothing in the default
  contracts did.

### Known Limits
* **Contract rebuild is unchanged and still only runs under
  `activerestore --full`.** Nothing automatic rebuilds a contract's `.js` from
  the ledger - the normal restore path backfills `:umid` documents only, and
  SPI never writes contract files. This is not a regression, but with contract
  source no longer duplicated in the stream there is one fewer place to
  recover it from once `build` is raised. A real rebuild path is outstanding
  work.

* **Consumers reading `state.contract[version]` as base64 will break once
  `build` reaches 40100**, since the entry becomes `{umid, hash}`. Anything
  fetching contract source from a stream needs updating to resolve the umid.

## [4.7.1]

### Fix
* **Contracts / Protocol** : A deterministic stream seed was being stored as
  the stream's umid. `newActivityStream(name, deterministic)` derives a stream
  id from an arbitrary seed rather than from the transaction - which is how an
  identity is reproduced from a recovery phrase off-chain - but one
  constructor argument was doing both jobs, so that seed was also written to
  `meta.umid`, `meta.origin` and `authorities[].umid`.

  Harmless while nothing read those fields. 4.5.16 then built the umid
  backward chain on `meta.umid`, so the next transaction against a seeded
  stream recorded a `prev` pointing at a umid that had never existed, and
  history repair could not walk past it. `umid` and `origin` are what SPI,
  events and identity recovery follow - deliberately, in place of the
  unbounded `meta.txs` array reverted for cost - so anything in them that is
  not a umid breaks all three.

  The stream id derivation is **unchanged**: it still comes from the seed, so
  a recovery phrase resolves to the same identity it always did. `umid` now
  tracks the latest transaction and `origin` the first, which is what they
  were always meant to mean.

  Found on a live Falcon-512 identity, where a 1196-character public key
  sitting in `umid` was impossible to miss. Not a post-quantum bug - an RSA
  PEM or a secp256k1 hex key would have done the same, just less visibly.

* **Protocol** : Deterministic collision detection no longer infers what it
  needs from a field that used to be wrong. `streamUpdater` decided whether a
  new stream could collide by asking whether `meta.umid` differed from the
  transaction's umid, which was only ever true because the seed was sitting
  in `umid`. Correcting `umid` made that condition permanently false and the
  check went silently dead - a second transaction with the same seed would
  have overwritten the first instead of raising 1530. `meta.deterministic`
  now records it outright. Caught by the `deterministic-real-collision` live
  test, which existed for a different bug.

### Known Limits
* Streams created before this release are not migrated. Their `umid` and
  `origin` keep whatever they were given; the first update after upgrading
  restores `umid` to a real transaction, so such a stream has one broken link
  in its history chain at that point and is correct from there on. `origin`
  stays wrong on those documents permanently.

## [4.7.0]

Post-quantum identities. An identity can be onboarded under ML-DSA-65 or
Falcon-512 and then transact like any other.

### Requires Node 24 or later
* **All packages** : `engines` moves from `>=20.18.1` to `>=24.0.0`. Stated
  plainly because it is the second engines change in a week and because it is
  a **policy decision rather than a technical requirement** - post-quantum
  support was tested on Node 20, 22 and 24 and works on all three, since
  `require(esm)` has been unflagged since 20.19. Activeledger targets Node LTS
  and every known deployment is on 24; this makes that explicit rather than
  implied. The JavaScript SDKs deliberately do NOT carry this floor, because
  forcing a Node version onto a client application is a different matter from
  requiring one of a node operator.

### New
* **Crypto** : ML-DSA-65 (FIPS 204) and Falcon-512 (FN-DSA) join rsa and
  secp256k1 as identity key types. Onboard with
  `$i: { identity: { type: "ml-dsa-65", publicKey } }` and everything
  afterwards behaves as it always did - `meta.authorities[].type` records the
  scheme and every later transaction is verified against it. Proven on a live
  four-node network: onboarded, namespace registered, contract deployed and a
  transaction committed, all signed post-quantum, with a tampered payload
  still rejected.

  ML-DSA-65 is the conservative choice - a finalised standard. Falcon-512 is
  still draft and earns its place on size, which matters because every
  signature is broadcast to every node and then stored for the life of the
  ledger:

  | | public key | signature | signature b64 | verify |
  |---|---|---|---|---|
  | ML-DSA-65 | 1952 B | 3309 B | 4412 B | 1.269ms |
  | Falcon-512 | 897 B | 649-662 B | ~872 B | 0.578ms |
  | secp256k1 | 88 B | 71 B | 96 B | 0.284ms |
  | RSA-2048 | 294 B | 256 B | 344 B | 0.019ms |

  Verification sits on the transaction critical path and adds about a
  millisecond at worst against a 22ms four-node transaction. Signing is the
  client's cost, not a node's.

  The change is almost entirely one class, because the type string was
  already opaque everywhere else: it travels from the client's transaction
  into `setAuthority()` - which validates nothing - is stored verbatim, and
  comes back out through `shared.signatureCheck()` into `ActiveCrypto.KeyPair`.
  `$selfsign` uses the same route. Nothing in the contracts, protocol,
  consensus or storage needed touching.

* **Crypto** : Both schemes come from `@noble/post-quantum` - pure JavaScript,
  no native binding - so the same code runs in a node, in the SDKs and in a
  React Native client.

### Fix
* **Network** : A partial history walk now leaves a durable record instead of
  a log line. `walkUmidHistory` can stop for six reasons; two mean it finished
  and four mean it stopped short, and both callers decided what to do next
  from how many umids were recovered - which says nothing about either. The
  SPI path returned early whenever anything was recovered, so a walk that
  recovered fifty and then hit a chain it could not follow logged that and
  moved on. The post-commit path - the primary one - wrote no record at all,
  ever. The walk now reports whether it ran out of history or out of road, and
  records the umid it could not get past rather than the one it started from,
  which is present by definition. The hop limit is deliberately excluded: that
  record would ask restore to fetch one umid when the hole is every hop beyond
  it.

### Known Limits
* The durable record above is a record, not a retry. ActiveRestore's interagent
  makes ONE attempt to fetch the umid from peers and purges the document either
  way - `setProcessed(doc, false)` archives nothing and still purges - so a
  umid no peer can serve at that moment leaves no trace. Making that survive a
  failed attempt is a change on the restore side and a prerequisite for any
  crash-resume work.
* History repair only covers transactions committed on 4.5.16 or later. The
  `prev` pointer it walks is written at commit time, so history from before
  that has no backward chain and cannot be given one retroactively. A node
  upgrading from below 4.5.16 will see repair stay silent for everything that
  happened before the upgrade - which looks identical to healthy. Those gaps
  still want `activerestore --full`.

### Worth knowing
* Two things here were caught by measuring rather than reading the standards.
  Falcon's signature length **varies** - 649 to 662 bytes, because its
  encoding compresses - and noble does not declare one for it; anything
  assuming a fixed width will hold for a long time and then quietly not. And
  post-quantum signing initially failed whenever another test suite ran first,
  because `@noble` reads `globalThis.crypto.getRandomValues` and the contract
  VM hands contracts an Activeledger `crypto` object under that same name.
  Entropy is now supplied explicitly, which keeps signing hedged as FIPS 204
  prefers and removes the dependency on a global that is not ours.

## [4.6.0]

Performance. A transaction was 32ms and is now 22ms on a four-node network,
and the largest single cause was a dependency pinned one patch release short
of its own fix.

A minor rather than a patch, deliberately. Nothing here changes an API, but a
minimum Node version is now declared and every outbound HTTP request - each
database read and write, each node-to-node knock - goes through a rewritten
transport. Neither belongs in a version number that says "nothing to see".

### Requires Node 20.18.1 or later
* **All packages** : `engines` is now declared, for the first time, at
  `>=20.18.1`. This is not a new requirement being imposed so much as one being
  admitted: undici 7 (below) needs it, and with nothing declared an install on
  Node 18 would have succeeded and then failed at runtime with nothing pointing
  at the cause. Activeledger targets Node LTS and is developed on 24.

### Changed
* **Utilities** : undici moved from 6.28.0 to 7. 6.28.0 added idle keep-alive
  socket validation for GHSA-35p6-xmwp-9g52 and scheduled it with
  `setTimeout(..., 0)`, which pays Node's ~1ms timer floor on every socket
  reuse - so on every request against a warm pool. 6.28.1 changed it to
  `setImmediate`; the lockfile was holding 6.28.0, and `^6.28.0` had always
  allowed the fix. Measured against a bare server, p50 per request went from
  1.235ms to 0.110ms. It matters here because every database operation and
  every node-to-node knock goes through `ActiveRequest.send`, so a node paid it
  four times over on its own storage before answering a client. End to end:
  1/2/4-node transactions went from 10/30/32ms to 5/20/22ms. 7 rather than 8
  because 8 benchmarks no faster (identical on `dispatch`, ~8% slower on
  `request`), needs its dispatch handler rewritten, and drops Node 20.
* **Utilities** : `ActiveRequest.send` uses undici's `dispatch()` rather than
  `request()`, which builds a `Readable` per response. Against live storage
  that is 31027 req/s against 14736 at 64 in flight, with p99 6.5ms against
  37.8ms. A node generates nowhere near that, so this is headroom and tail
  rather than speed - kept because a node's p99 is a consensus system's p50,
  since the slowest node sets the round.
* **Protocol** : Input and output streams are fetched in one query. The two
  `permissionChecker.process()` calls made an `allDocs` each - two sequential
  round trips for documents one query returns. Prefetching rather than running
  the two concurrently is deliberate: `process()` writes instance state that is
  read all the way through the signature checks, so overlapping calls would
  race and the second would decide the first's streams were outputs.
* **Network** : A transaction waits for a busy stream by time, not by how much
  unrelated traffic went past. The give-up test was a retry count of 35, but
  `processQueue()` runs on every `pending()` call, so any transaction arriving
  anywhere on the node burned one. A quiet node waited ~7s before reporting
  busy locks while a node at 200 tx/s gave up in a fraction of that - the
  opposite of useful, since a busy node is where a stream is worth waiting for.
  It is now a 7s deadline. `queue_retry`, if explicitly configured, is
  unchanged.
* **Network** : The lock queue is re-checked 50ms after a release rather than
  200ms. `Locker.release()` is synchronous, so the locks are already free when
  that timer is armed - a queued writer was waiting a fifth of a second for a
  lock nobody held. On a quiet node, two writers on one stream cost 26ms rather
  than 81ms. Deliberately not `setImmediate`, which is faster still (35ms
  against 108ms for eight writers) but gives unrelated transactions a
  threefold worse p90 during a burst, since `processQueue()` scans the whole
  queue and the delay is the only thing throttling those scans. Both values are
  overridable by environment (`AL_QUEUE_RECHECK_MS`, `AL_QUEUE_MAX_WAIT_MS`).

### Fix
* **Testing** : The unit suite could not fail. `ActiveHttpd.shutdown()` arms a
  1300ms timer that calls `process.exit(0)` - correct for a node being shut
  down, wrong anywhere the server is not the whole process. A test shutting a
  server down in an `after()` hook killed the mocha run mid-suite with status
  0: remaining tests never ran, the reporter's output stopped wherever it had
  got to, and the failure count went with it. A test asserting `1 === 2` was
  reported as passing, by CI as well. `shutdown()` now takes `exitProcess`,
  defaulting true, so production shutdown is unchanged. Verified in both
  directions afterwards.
* **Protocol** : A failed namespace lookup says why. `realpath` fails for
  reasons that are not "the namespace does not exist" - EIO and EMFILE among
  them - and a bare `catch` turned a storage or descriptor problem under load
  into a message pointing at the transaction's namespace, which was the one
  thing that was fine.
* **Activeledger CLI** : `autostart.restore` now does what it says. A node
  could have the flag set correctly, log "Auto starting - Restore Engine", and
  fail the next line, because the restore engine was spawned by bare command
  name and so only started where npm had put its shim on `PATH`. It is now
  resolved through Node. Nodes that still have `restore: false` from a
  pre-4.5.16 setup are warned at startup rather than silently corrected, and
  the shipped config carries a `configVersion` so the next default that turns
  out to be wrong can be corrected against a known set.

### New
* **Testing** : Two profilers, `npm run profile:tx` and
  `npm run profile:stages`, documented in the README. The first varies one
  thing at a time - network size, key type, concurrency, contract cost, stream
  contention - and the second stitches every process's timing marks into one
  timeline per umid. `ActiveTiming` is inert unless `ACTIVELEDGER_PROFILE` is
  set: 10/30/32ms compiled in and disabled, against 10/31/33ms before it
  existed. `AL_SIMULATED_RTT_MS` delays node-to-node knocks so a harness on one
  machine can be made to behave like nodes in different regions.
* **Testing** : `ActiveRequest.send` has behavioural coverage - JSON, gzip both
  ways, chunked responses, and the three ways it must resolve `{ data: null }`
  rather than reject, which is what `neighbour.knock()` and
  `checkNeighbourhood()` rely on to decide a node is down.

### Worth knowing
* Measured across simulated round trips of 0/20/60/150ms, a transaction costs a
  fixed ~21ms plus exactly one round trip, whatever the node count. Consensus
  is a single round trip rather than several and extra nodes are close to free,
  but it also means the ~10ms taken off here is absolute rather than
  proportional: ~31% of a same-datacentre transaction and ~6% of an antipodal
  one. Do not expect a third off a geographically spread network.
* Three hypotheses died to measurement and are recorded so they are not chased
  again: signature verification is not a lever (rsa and secp256k1 are within
  noise of each other), transport is not one (a bare HTTP round trip against a
  live node is 0.3ms), and consensus is not the other nodes repeating the
  origin's work (adding 648ms of contract burn left the four-node gap
  unmoved).

## [4.5.17]

### Fix
* **Network** : The history-repair cooldown was keyed by umid, and a umid is a hash of the whole transaction - unique every time. Every commit brought a key that had never been seen, the lookup always missed, and the rate limit never once applied, so every successful commit still broadcast to every peer on a path that was previously silent. It is now keyed per stream, with the stream ids read from the local umid document first, so a stream inside its window costs one local read and no network at all. The in-flight guard stays keyed by umid, which is the right identity for "this walk must not run twice".

### Correction to 4.5.16
* **Activeledger CLI** : 4.5.16 said a node set up on a non-default port had its restore engine disabled, and fixed it. That fix reaches NEW installs only. `checkConfig()` runs only when `config.json` does not already exist, so every node already deployed on a non-default port still has `autostart.restore: false` written into its config and keeps it on upgrade. If you run nodes on a non-default port - which is most deployments - check `autostart` in each node's `config.json` and set `restore` to true by hand. Nothing migrates it for you, deliberately: rewriting an operator's config on upgrade is not something a patch release should do silently.

## [4.5.16]

History repair. A node that adopts the network's state now recovers the
transactions behind it too, rather than holding correct data with no record of
how it got there.

### New
* **Network** : A node that missed transactions recovers their umids and replays their events. SPI fast-forwards a stream to the tip, which is the right priority - live transactions matter, old umids do not - but until now that left the node with correct state and a permanent hole in its history and its event feed, with nothing reporting a fault. Each transaction now records the umid it replaced, per stream, so the history is a backward chain a node can walk one hop at a time. This is deliberately NOT a list: `meta.txs` tried that and grew without limit on any busy stream, costing space, memory and speed at once. A pointer is one field on a document written once and never appended to, so a stream updated a million times produces a million documents each holding one pointer rather than one document holding a million entries. Measured on a live network: a node that missed fifty transactions recovers all fifty umids and all fifty of their events.
* **Network** : The repair is triggered by the commit, not by SPI. A returning node adopts the network's revision through an ordinary round without SPI firing at all, so wiring the walk only to SPI meant it never ran in the case it was built for. It now runs from `host.ts`'s commit handler, after the client's response has already been sent.

### Changed
* **Network** : History repair never competes with live traffic. It is started and never awaited, so the client's response is already sent; it pauses 50ms between hops, so a hundred-hop walk trickles over about five seconds rather than fetching as fast as the network answers; and a per-umid cooldown means a busy stream checks once per window rather than once per transaction. An in-flight guard stops the same walk running twice, released in a `finally` so a failure cannot disable repair for that umid for the life of the process. A separate process was considered and rejected - the walk is I/O bound and already yields constantly, so it would not reclaim CPU that is not being spent, would not avoid the shared store or sockets, and would put repair back behind "is that process alive".
* **Network** : Failure in history repair cannot harm the node. Every layer contains its own errors, verified by forcing a throw at each in turn and watching for the unhandled rejections Node treats as fatal. Proven live as well: given a chain it cannot walk - a mid-chain umid replaced with nonsense on every peer - the node stays up, keeps committing on other streams, and its own state still converges. A failed repair leaves the node exactly as it was.

### Known Limits
* A node more than 100 hops behind stops there and wants a full `activerestore`; nothing can enumerate umids skipped beyond a chain it cannot reach.
* A crash mid-walk keeps whatever was already recovered but loses the remainder, and will not resume on a later commit - the trigger only looks one hop back, and by then that hop is present. `activerestore --full` still recovers it.

## [4.5.15]

The SPI release. Three changes to when a node repairs itself, one to what it
recovers, and the coverage to keep them honest.

### Fix
* **Network** : SPI sampled a stream and its `:stream` meta as two independent HTTP reads. A commit writes both in one leveldb batch, so a batch completing between those two responses handed back `state@43` paired with `meta@21` - a mismatched `meta._rev:state._rev` that SPI cannot repair afterwards, and the torn read the whole lock check exists to avoid. It is now one `allDocs({keys})`: one request, and one `driver.getMany()` inside the store, which takes a LevelDB snapshot and cannot straddle a batch write. `LevelMe.getMany()` needed fixing to match - it served whichever keys were warm from cache and fetched the rest from disk, which reintroduced the same torn pair because the cache probe is synchronous while the driver read is awaited. It now answers entirely from cache when every key is warm, and otherwise re-reads the whole set together.
* **Network** : A locked stream was reportable only when the lock was held by the ASKER'S OWN transaction and this node had voted against it. Only half of that carried any safety: a node that voted no never reaches `commit()`, so its copy cannot move - whose round is asking says nothing about whether the copy is stable. Two nodes each sitting on a rejected transaction for the same stream both refused to answer, for no reason beyond not having been asked by the right umid. It now looks up whichever umid holds the lock and asks whether this node voted against THEM.
* **Network** : A node that could not report vetoed every node that could. `spiConsensus` abstained the moment ANY node answered with the locked marker, however many others agreed - and on a busy stream some node is nearly always mid-transaction. Streams every node held byte-identically still logged NOWINNER on every round (218 times in two hours on one production stream, about a copy nothing disagreed about), and the same veto is why a genuinely diverged busy stream never healed: the condition that has to clear for repair is the condition traffic guarantees will not. Silence now counts as absence rather than objection. A revision must clear the threshold AND be held by more nodes than could not report, so nothing unseen can overturn it - three agreeing with one silent is decided, two agreeing with two silent is not, because if both silent nodes disagreed the real picture is a 2-2 fork.

### New
* **Network** : SPI now backfills the umid and replays its events itself. It rewrites a node's STATE; the umid of the transaction that produced that state, and the events its contract raised, are separate documents the node never wrote because it never ran that commit. Until now only activerestore's interagent backfilled them, driven by the 950 SPI raises - so the repair depended on a second process being alive, which turns out to be disabled outright on many nodes and has been observed dead for days in production. Neither shows as a fault: state converges, the node looks healthy, and only the event feed quietly stops. SPI already had everything it needed, so it now fetches from peers, adopts the majority copy and replays the events directly. The 950 is still written as the durable retry, and restore skips work already done. The origin path raises one too - not for its own failed transaction, which no peer holds, but for the umid named in the adopted `:stream` meta, which is the transaction actually missed.

### Fix
* **Activeledger CLI** : A node set up on a non-default port had its restore engine disabled. Setup switched off both autostarts whenever a port other than 5260 was given, which is right for activecore (it has its own port and would collide) but not for activerestore, which binds no port and reads no port config. The intent was to stop `--testnet`'s generated instances each running a restore engine; the cost landed on every real deployment instead. Testnet now passes `--disable-autostart` explicitly, and a port number no longer decides it.
* **Documentation** : Every package README embedded the logo from `activeledger.io`, which no longer serves the project - it 301s through a chain of unrelated third-party sites. The logo was dead everywhere, not only on npm, and every visitor to one of the 17 package pages was being redirected. All images now resolve; the eight IDE screenshots that exist nowhere in the repository are removed rather than left pointing at that chain.

### Changed
* **Tests** : 201 -> 290 unit tests, plus six live network checks. The SPI decision matrix (majorities in both directions, the ahead-minority contract stream, 2-2 forks, position ties, every shape of silence, non-default thresholds), the sampling endpoint, the storage and cache layer under concurrent load, the authorisation model with real keys, and restore recovering a document it lost along with the umid and events behind it. Nine of the matrix tests fail against the previous rule, so they discriminate rather than decorate. Live: convergence is now read off the nodes rather than inferred from a clean client response, a genuine same-position fork is proven to be left alone rather than guessed at, and a node is deliberately made to lose a document outright.

## [4.5.14]

### Fix
* **Storage** : `@activeledger/activestorage` had been publishing without its compiled `lib/` and `es/` since 4.5.11 - 38 files, none of them built - while its manifest still declared `main` as `./lib/index.js`. It installed cleanly, resolved, reported the right version and threw `MODULE_NOT_FOUND` on require, which blocked a node deploy. `packages/.gitignore` ignores `lib` and `es`, and npm falls back to `.gitignore` when a package has no `files` field and no `.npmignore`. All sixteen other packages declare `files: ["es", "lib"]`, which overrides that ignore; activestorage was the only one that never had it. Under lerna this never showed, because lerna packed by its own rules - dropping lerna in 4.5.11 handed packing to npm and made a long-latent bug live. Nothing in the package itself had changed. The tarball goes from 38 files to 113.
* **CI** : Nothing caught the above for three releases. The release workflow verifies every package is *fetchable* from the registry, which they all were, and no test imports a published artefact - so being on npm was mistaken for being usable. `scripts/check-package-contents.mjs` now asserts that whatever `main`, `types` and `module` point at is actually inside the tarball. It runs on every push and again in publish before anything leaves the runner, because a broken tarball cannot be unpublished. It fails only when the file exists on disk and npm leaves it out, which is the real failure mode; `nano-gateway` builds itself from `prepublishOnly` and is legitimately unbuilt at check time, and failing on that would have made the check noise.

### Changed
* **Build** : `nyc` removed. It was a devDependency that no script, workflow or config referenced, and it had just been bumped three majors purely to clear advisories against a tool nothing invoked. Drops 1574 lines from `package-lock.json`. If coverage is wanted later it should return with a script attached.

## [4.5.13]

### Known Issue
* **Storage** : `@activeledger/activestorage` was published without its compiled `lib/` and `es/`, so `require("@activeledger/activestorage")` throws `MODULE_NOT_FOUND` on a clean install. The package installs, resolves and reports the right version - it is simply unusable. Affects 4.5.11, 4.5.12 and 4.5.13; a published tarball cannot be repaired in place, so **use 4.5.14 or later**.

### Security Fix
* **Protocol** : A contract could reach the `Function` constructor through `this`. `securityScan()` is the only barrier in front of contract code - there is no runtime sandbox behind it - and its dynamic-element-access rule exempted any chain that started at `this`. Once a hop lands on a banned name the object is no longer the contract, so `const k = "constructor"; (this.constructor)[k](...)` passed the scan and was a full escape. A chain is now tainted by a demonstrably banned hop; dynamic access directly on `this` and computed reads of transaction data still pass.
* **Storage** : The self-hosted data store listened on every interface and ignored its own `db.selfhost.host` setting - that value had only ever been used to build a client connection string. The store has no authentication of any kind: `_bulk_docs` sets any document to any revision (the repair primitive, which has to stay), `DELETE` removes a stream or the whole database, and `_utils` serves files. It now binds `127.0.0.1` by default and honours `db.selfhost.host` when set. Loopback, SSH tunnels and containers sharing the node's network namespace (how the gateways reach it) are unaffected; if you deliberately expose the store, set `db.selfhost.host` explicitly.
* **Options / Storage / Activeledger** : Three inputs that were trusted further than they are owned. Document ids are now encoded before becoming a URL path segment, so a relative segment in an id from a peer can no longer redirect a request to a different database. The Fauxton static handler resolves and contains its path rather than concatenating it - traversal reached far enough in to touch the working directory holding `config.json` and the `.identity` private key. A newly generated `.identity` is written `0600` instead of landing at `0644` under a default umask; tightening one already on disk is a separate, deliberate step.

### Fix
* **Network** : The SPI "skipped" branch - taken when fewer nodes answer than consensus needs - referred to a `const output` declared in the sibling block above it. The name resolved to a later declaration in an enclosing scope, so the compiler said nothing and the branch threw `ReferenceError: Cannot access 'output' before initialization` at runtime. The throw happened inside the SPI check's `setTimeout` callback, so it surfaced as an unhandled rejection: the submitting client's promise never settled and `host.release()` was never reached, leaving every stream the transaction named locked until the three minute sweep. This fired precisely when the network was already short of responding nodes.
* **Build** : TypeScript upgraded from 4.7.3 to 5.6.3. 4.7 cannot parse `const` type parameters, so any modern `@types/node` failed at parse time and blocked the types update. 5.6.3 rather than latest, because 5.7 makes the typed arrays generic and turns every `Buffer.concat` in crypto, utilities, httpd and network into a variance error. No source changes.
* **Build** : Dependency round - `@types/node` 18.0.0 -> 24.10.1 (matching the Node the workflows actually run, rather than a major ahead of it), `@types/levelup`, mocha 10.8.2, ts-node 10.9.2, browserslist and brace-expansion transitively. `npm audit --omit=dev` reports no vulnerabilities. An earlier build break from undici 6.28's types needing DOM globals is fixed in the same range.
* **CI** : Dependabot did not know the repository had become an npm workspace, so its updates targeted the wrong manifests. `actions/checkout` and `actions/setup-node` moved to v7.

## [4.5.12]

### Known Issue
* **Storage** : `@activeledger/activestorage` was published without its compiled `lib/` and `es/`, so `require("@activeledger/activestorage")` throws `MODULE_NOT_FOUND` on a clean install. The package installs, resolves and reports the right version - it is simply unusable. Affects 4.5.11, 4.5.12 and 4.5.13; a published tarball cannot be repaired in place, so **use 4.5.14 or later**.

### Fix
* **Activeledger CLI** : The CLI symlinks `node_modules` into `contracts/` and `default_contracts/` so contracts can require dependencies at runtime, and resolved it as the package's own folder. npm only creates that folder when a dependency cannot be hoisted, and converting the repository to workspaces hoists everything to the root - at which point the CLI died with `ENOENT ... packages/activeledger/node_modules` before doing anything at all. It now asks Node where the modules are (`require.resolve.paths()`), which is correct in a package folder, a workspace root and a global install alike.
* **CI** : The post-publish registry check asked npm too soon and failed a release that had published correctly.

## [4.5.11]

### Known Issue
* **Storage** : `@activeledger/activestorage` was published without its compiled `lib/` and `es/`, so `require("@activeledger/activestorage")` throws `MODULE_NOT_FOUND` on a clean install. The package installs, resolves and reports the right version - it is simply unusable. Affects 4.5.11, 4.5.12 and 4.5.13; a published tarball cannot be repaired in place, so **use 4.5.14 or later**.

### Fix
* **Network** : A node that originates a transaction on a stream it lags could never heal. SPI only runs on a failed vote, and a broadcast contract update holds a lock on its output stream on every node for the life of the round - so every peer answered "locked" to the origin's own SPI sample and it abstained on a sample its own transaction had spoiled. It is doubly stuck, because `$revs` is stamped by the first node to see the stream: a lagging origin stamps its stale position into the broadcast and the round dies with one yes vote. A peer now answers with its real revision instead of the locked marker, but only when the lock is held by the same transaction the asker is running SPI for (matched on umid) and that peer has already voted against it - a node that voted no cannot commit, so its copy is stable by construction. Everything else stays refused. In the failing case all three peers reject on the position gate, the origin gets a clean majority and corrects itself inside the same round. Re-submitting the transaction after an in-round heal is deliberately not included.

### Changed
* **Build** : lerna is gone, replaced by npm workspaces. `lerna bootstrap` -> `npm ci` / `npm install`, `lerna publish` -> `npm publish --workspaces`, `lerna version` -> `scripts/set-version.mjs`. lerna 6 had misreported three releases in a row and lerna 7 removes `bootstrap` entirely, handing workspace linking to the package manager - which is where this ends up anyway. The version script moves the three things that have to move together or a release is inconsistent: the root version, every package version, and every dependency range pointing at a sibling. Building from source is now `npm i` at the root; nothing needs installing globally.
* **CI** : A release is called done only after the registry confirms it, rather than on the publisher's own success line.

## [4.5.10]

### Fix
* **Restore** : Reverted the interagent stream reconciler added in 4.5.9. Restore talks to the store over HTTP and takes no part in the Locker protocol that serialises transactions against a stream, so a write from there could land on top of a transaction committing on this node - and because it wrote with `force_rev`, which checks nothing, it would have done so silently, destroying a commit. It also ignored the `{ _id, locked: true }` markers, so it could vote on a sample taken while a transaction held the stream. Restore's remit returns to adding documents this node is missing rather than overwriting ones it holds. The 1200 error document from 4.5.9 is kept - it writes to the error database, never to a stream, and is a durable record that this node disagreed about a stream. Reconciling the stream itself belongs to SPI, inside the transaction's own lifecycle, which reaches it 10-50x sooner in any case.
* **Tests** : An RSA key test asserted its own boundary and flaked.

## [4.5.9]

### Fix
* **Utilities** : The HTTP client outlived the server's connection and writes died on dead sockets. undici's `keepAliveTimeout` had been raised to 30s to avoid a handshake between consensus rounds, while the server closes idle connections at around 10s - leaving roughly twenty seconds in which a request is handed to a socket the server has already closed. undici does not retry non-idempotent requests, and a stream write is a `POST` to `_bulk_docs`, so the write died, `ActiveRequest.send()` returned `{ data: null }`, and the node raised 1510 "Failed to save streams" and dropped out of the round. It looked intermittent, affected writes but not reads (GETs are idempotent and are retried silently), left nothing in the server's log because the close was deliberate, and was worse on quiet nodes whose connections sit idle longer. On a four node network, losing two nodes this way puts a round below consensus and commits nothing anywhere. **If you have seen unexplained intermittent 1510s, this is the release to take.**
* **Network** : SPI took a write lock to do a read and starved the writer. `Endpoints.streams()` held `Locker.hold(stream, "SPI")` for a second on every request, and `hold()` refuses a transaction if any of its streams is held by anything - so a stream several peers were asking about had a read lock on it more or less continuously and the transaction trying to write it was pushed into the busy-locks queue again and again. Seen live as a contract update running 30 seconds to its TTL while every node logged "Lock busy for `<stream>` ... requested by SPI". The endpoint now reads without locking, and still answers `{ _id, locked: true }` when a real transaction holds the stream.
* **Network / Restore** : An even split was resolved by coin toss rather than by evidence. Two revisions with equal support can mean two different things: a lag has different positions (103 against 104), where one side simply missed a transaction and taking the later position loses nothing; a fork has the same position with different content (104-aaa against 104-bbb), where each side committed something the other did not and adopting either silently destroys a transaction. Revisions are content addressed, so there is nothing to choose between them on merit. Both reconcilers now refuse a fork and say so - endpoints abstains with "forked - two revisions at the same position, needs a human", restore logs it as an error. A forked stream now surfaces instead of being quietly resolved one way.
* **Protocol / Restore** : A node that dissents on a stream now leaves a durable record of it. A 1200 position error in broadcast mode writes an error document, which the interagent's five second poll picks up; previously only a 950 did, so a dissent left nothing behind and a lagging node had no route to reconcile a stream while idle. (The reconciler this originally fed was reverted in 4.5.10; the error document remains.)
* **Tests** : A commit is now judged by what the nodes wrote rather than by what the origin heard, and the network suite gained a live contract-divergence case with a real convergence assertion.

## [4.5.8]

A repair release. Every mechanism a node has for getting back onto the network's revision of a stream - SPI, restore, and the changes feed the gateways read - was broken in at least one way. Recommended for any network that has seen a node stuck voting "Stream Position Incorrect".

### Fix
* **Network** : A node could only self-heal a stale stream on broadcast transactions. A node that misses one committed update votes "Stream Position Incorrect" against that stream forever, and the recovery for it - the SPI lookup, where the node asks its peers for the stream, takes the revision they agree on and force-writes it locally - is gated entirely on the node's own record of why it voted no. `postVote()` only ever wrote that field inside the `$broadcast` branch, so a node that fell behind on a territorial or round-robin transaction never opened the gate and had no route back by any path.
* **Network** : The SPI self-repair decision ignored what the nodes actually reported. `error?.indexOf(...) !== -1` evaluates to `undefined !== -1`, which is true, so every node that reported no error at all was counted as disagreeing - the gate measured how many nodes were in the transaction rather than what any of them said.
* **Network** : SPI voted on whatever came back, so a busy stream elected its own stale revision. `Endpoints.streams()` silently omitted any stream it could not take an SPI lock on, at HTTP 200 with no marker, so the nodes holding the current revision of a busy contract stream routinely answered as though they had never heard of it - while an idle stream, like a deployer identity, always answered. Observed live: a node one revision behind on a contract stream elected its own copy against three peers.
* **Network** : One node answering twice counted as two votes. The tally now counts one vote per node per stream, which is what the threshold assumes it is counting.
* **Network** : SPI treated a repair that never landed as a completed one. Nothing under `bulkDocs()` reports failure by throwing - LevelMe returns `false`, the self-hosted HTTP layer turns that into `200 { ok: false }`, `ActiveRequest.send()` resolves `{ data: null }` for every transport fault, and CouchDB reports per-document errors - so a node whose disk was full, which is exactly the condition that puts a node behind in the first place, would run the repair, fail to write, mark itself caught up and say nothing. All three shapes are now read, the failure is logged loudly, and the next transaction retries rather than skipping the stream.
* **Restore** : A full restore (`activerestore --full`) could repair a missing document but not a divergent one. It wrote everything with a single `bulkDocs(docs, { new_edits: false })`, which is precisely the mode the store refuses for a document that already exists on a different revision - the throw aborted the whole batch and the run ended with "There was an error running quick full restore". Only the not-found branch ever wrote, so the one state a full restore is the obvious thing to reach for was the one it could not fix. Each document now picks its own mode.
* **Restore** : Restore discarded the one record that could recover a stale stream. On a failed vote the interagent raised an error document and tried to recover by fetching the missed transaction's umid from a peer and replaying its events - but the `:umid` record only exists on nodes that committed, and this node is asking precisely because it did not. The fetch failed, the document was marked processed and purged unarchived, and the stream was never looked at again.
* **Storage / Core** : A longpoll round delivered one document of a multi-document commit. `bulkDocs` emits one change per document in a synchronous loop, and the listener responded to the first by writing it, ending the response and detaching itself - synchronously - so every remaining document in the same commit found no listener, with no sequence backfill able to replay them. Every transaction is a multi-document commit (a stream's state document and its `:stream` meta document move together), so one of the two was dropped on every commit, and which one was arbitrary. Consumers that exclude `:` ids, such as nano-gateway's SSE handler, therefore received nothing at all for a transaction whenever the meta document won - which reads as an intermittent push bug.
* **Storage** : The changes feed could not report failure, and could spin or double-run. `ActiveRequest.send()` never rejects - it returns `{ data: null }` for connection refused, DNS failure, body timeout, socket reset, non-2xx and unparseable body alike - so no consumer could ever be told the datastore was unreachable, and the entire restart machinery driven by that error event was dead code. With the datastore completely down this polled in silence forever.

### Changed
* **Build** : Internal `@activeledger` dependencies are pinned exactly rather than by caret range, so what a build installs is decided by the repository rather than by whatever npm happens to hold at that moment. 69 ranges across 14 packages. In-repo versions are also put in lockstep with the release tag - they had drifted from every tag since v4.0.0, so a manifest inside a built image reported the wrong version and the only way to identify a build was to grep compiled output for a symbol.
* **CI** : The test suite now runs in CI. Nothing ran it before: publish was the only workflow, so `npm test` only ever ran when someone remembered to, on code that decides consensus and repairs divergent ledger state. Tests, build and publish all run on Node 24.

## [4.5.7]

### Fix
* **Storage** : One empty longpoll round permanently killed the changes feed.
* **Storage** : The longpoll heartbeat had been commented out, so a quiet feed timed out.
* **CI** : Publishing never created a GitHub Release, so the releases page went stale.

## [4.5.6]

### Fix
* **Protocol** : A `:stream` meta document's umid was permanently frozen at the transaction that created it. `buildReferenceStreams()` only set `meta.txs`/`meta.umid` in the branch handling a genuinely new stream, and for a plain `setState()` change the meta object was not passed to the stream updater at all. Anything resolving "which transaction last touched this stream" through `meta.umid` - which is what a client does after a live push, since a push event carries only the changed stream's own document - was silently resolving a stale transaction for any stream updated more than once.

## [4.5.5]

### Fix
* **Storage** : The `_changes` handler called Node `http.ServerResponse` methods that do not exist on the real uWebSockets response.

## [4.5.4]

### Fix
* **Storage** : A live `_changes` push carried no real sequence number, which broke the response JSON.

## [4.5.3]

### Fix
* **Storage** : `since="now"` crashed `_changes` with an opaque 500.

## [4.5.2]

### Fix
* **Storage** : The `_changes` longpoll response body was corrupted by garbage header bytes.

## [4.5.1]

### New
* **Nano Gateway** : SSE resume via `Last-Event-ID`, matching Activecore's convention.

### Fix
* **Storage** : The self-hosted `_changes` longpoll never finalised its response.
* **Storage** : Missing-key reads leaked LevelDB error objects to the caller.

## [4.5.0]

### New
* **Nano Gateway** : New package `@activeledger/nano-gateway` - a lightweight, permissioned SSE and read gateway for light-node clients. Modelled on activehybrid: direct datastore access alongside a real node, no consensus involvement, no Activecore dependency. Its SSE implementation is written against the uWebSockets response the httpd layer actually provides (cork-wrapped writes, a 5s heartbeat against uWS's ~10s idle timeout) rather than the Node `http.ServerResponse` API Activecore's controller assumes.

## [4.4.0]

### Features
* **Network** : Neighbourhood health is now tracked reactively instead of by routinely full-mesh polling every neighbour every 10-25s. A neighbour is assumed connected until a real broadcast to it fails, at which point it is marked down and individually re-polled every few seconds until it recovers - one fewer permanently running job per node. Two paths in `knock()` that assumed a failed request would reject (it never does) were fixed along the way.

## [4.3.4]

### Security Fix
* **Crypto** : secp256k1 private keys are padded to a fixed 32 bytes. `ECDH.getPrivateKey()` strips leading zero bytes rather than returning a fixed-width scalar, so roughly 1 in 400 generated keys came back short in both the raw hex and SEC1/PEM paths. OpenSSL's own sign and verify tolerate it, which is why it went unnoticed, but the key material is spec-noncompliant and stricter external parsers and other-language SDKs may reject it.

### Fix
* **Activeledger** : npm package homepage links point at GitHub rather than the dead activeledger.io.
* **CI** : `lerna publish` has no `--access` flag, which had been failing the publish step.

## [4.3.3]

### Security Fix
* **Storage** : Path traversal blocked in the self-hosted `/_backup` and `/_restore` routes.
* **Storage** : Unused `ethers` and `dd-trace` dependencies removed.

### Fix
* **CI** : `publish.yml` failed schema validation, which blocked every push including tags - no workflow ran at all, tag or not.
* **CI** : Packages publish to npmjs.org alongside GitHub Packages again. 4.3.3 is the first 4.x release available from npmjs.org; 4.0.0 through 4.3.2 are on GitHub Packages only.

### Performance
* **Network** : `Locker.cell` as a `Map` instead of a plain object.
* **Core** : Multi-stream SSE subscriptions use a `Set` instead of `Array.indexOf()`.
* **Storage** : Directory entries stat'd concurrently in the self-hosted admin endpoints; a plain string split in place of a single-character regex.
* **Restore** : A umid's events are replayed concurrently instead of one at a time, and quick-restore's pagination loop no longer copies the array on every page.
* **Protocol** : `filterPrefix(streamId)` computed once per stream instead of up to three times; `hasOutstandingVotes()` reuses the cached neighbourhood length.

## [4.3.2]

### Fix
* **Network** : The origin node ran the expensive SPI lookup for errors that had nothing to do with stream position.

## [4.3.1]

### Fix
* **Protocol** : Deterministic streams always false-positived as an existing collision, so a deterministic stream could never be created after the first.

## [4.3.0]

### Security Fix
* **Protocol** : `import x = require("y")` was a complete, silent bypass of the contract module allow-list. TypeScript's import-equals syntax is a distinct AST node, and `securityScan()`'s module-loading check only ever inspected call expressions and import declarations. Confirmed end to end on a real node before the fix: a contract using it read the host's `/etc/hostname` and returned the contents through ledger state.
* **Protocol** : Backtick module specifiers bypassed every module-loading check.
* **Protocol** : Bracket-access and computed-destructuring sandbox escapes closed.

### Features
* **Protocol** : `policy.allowLocalLibs` - a per-namespace flag allowing a contract to require sibling files in its own namespace directory. Previously every shared library file had to be named literally in each node's `config.namespace.<ns>` allow-list, and re-added on every version bump.

## [4.2.1]

### Fix
* **Storage** : The PID-file "already running" check was unreliable and has been removed.
* **CI** : The publish pipeline had been silently broken since v4.0.0. The published version is now derived from the git tag rather than from committed manifests, which had drifted from every tag.

## [4.2.0]

### Features
* **Protocol / Restore** : Raised events are stored in the umid document and replayed on restore, so a node that missed a transaction also recovers the events it should have emitted.
* **Tests** : A live 4-node network integration test (`npm run test:network`), plus negative-path coverage and unit coverage for the storage fixes in 4.1.x.

### Fix
* **Activeledger CLI** : `activeledger --stop` hung forever instead of exiting.
* **Protocol** : `buildPromises()` masked every specific error (1700 / 1710) into a generic 950.
* **Network** : `Error` content on a 500 response is normalised rather than serialising to `{}`.

## [4.1.2]

### Fix
* **Storage** : `LevelMe.post()` always reported success, even on a real write failure.
* **Storage** : `bulkDocs()` spuriously failed every transaction while an `/events` client was connected.
* **Httpd** : The dead `enableCORS` flag is gone; CORS is always on and is now documented as such.

### Performance
* SSE listeners are cleaned up immediately on disconnect rather than on the next write; the P2P receive buffer is no longer re-concatenated per TCP chunk; the verify-key cache is actually reachable; contract security denylists, `ActiveOptions.get("build")` and `URLSearchParams` parsing hoisted out of hot paths.

## [4.1.1]

### Changed
* **Core** : `autostart.core` defaults to `false` in the config template written for new installations. The self-hosted storage engine now exposes its own HTTP API - SSE events, changes feed, document reads and Mango queries - covering most of what Activecore provided. Restore still starts by default, and core remains fully installable and usable for anyone who wants it; it simply is not started unless asked for. Existing configuration files are not modified.

### Fix
* **Crypto** : Deprecated `new Buffer()` in `KeyPair.sign()` replaced (Node 24 compatibility).
* **Storage** : `getMany()` crashed the whole batch on a single missing key.
* **Activeledger** : The default config still named storage engine "rocks" after the LevelDB fallback in 4.1.0. Cosmetic - the value is ignored - but it misled every node's startup log.

## [4.1.0]

### Features
* **Storage** : New `LevelDBDriver` built on `classic-level`. `@nxtedition/rocksdb`, which the RocksDB driver needed, was removed from the npm registry entirely - not unpublished at one version, the whole package is gone - and its GitHub source does not match the pinned version, so there is no safe way to know what that code contained. `RocksDBDriver` is left in place, unused.
* **Storage** : Internal storage moved to V8 serialization with a JSON fallback, plus process-level instance locking.
* **Network** : Persistent P2P binary stream transport with an HTTP legacy fallback, a smarter reconnection policy, and transport identification in the logs.
* **Network** : Admin configuration hot-reload.
* **Contracts** : Predicate-based key deletions and audit-trail archiving; the transaction umid is recorded on authority additions and updates.

### Security Fix
* **Protocol** : Contract transpile security check added, contract lifecycle access hardened, and authenticated spoofing prevented.

### Fix
* **Core** : Cache pollution and stale contracts on upgrade; labels and symlinks pointing at a superseded contract id are cleared.
* **Protocol** : The static contract path cache is invalidated on a version mismatch.
* **Storage** : Deserialization data loss resolved; backup and restore I/O converted to `fs.promises`.

### Performance
* Hybrid async `ActiveClone` on msgpackr with gzip, contract path cache persisted across process instances, and the vmscript proxy replaced by direct contract execution in the VM.

## [4.0.1]

### Fix
* **Network** : Unresolved early-vote placeholders were broadcast as real votes, and a stale early flag was not cleared once a vote actually resolved.
* **Storage** : A stale resolved-document cache entry survived a write.

### Performance
* gzip skipped for small request bodies; undici keep-alive raised for inter-node requests (revisited in 4.5.9); `openapi.json` cached instead of read per request; consistent raw/parsed cache keys in LevelMe; cached public `KeyObject` in `KeyPair.verify()`; a `Set` for busy-lock queue dedupe; no full deep clone in `storeError()`; no O(n^2) buffer growth reading request bodies.

## [4.0.0]

The 4.0.0 line is two years of work between 2.15.7 and this tag, and the entries below group it by theme rather than listing every change.

### BREAKING CHANGES
* **Protocol** : vm2 has been removed. Contracts no longer execute inside a vm2 sandbox - vm2's breakout problem is not fixable - and the boundary is now the per-transaction worker process together with a static security scan of the contract source at deploy time. `export2ledger` is no longer needed.
* **Network / Httpd** : The HTTP layer is uWebSockets.js, with undici as the client. This is where the node's sensitivity to the Node major version comes from: uWebSockets.js ships prebuilt bindings for a specific set of Node majors, and a node will not start on one it does not cover.
* **Distribution** : Packages are published on version tags to GitHub Packages. npmjs.org publishing was restored in 4.3.3.

### Features
* **Network** : Stream Position Index (SPI). A node that votes "Stream Position Incorrect" asks its peers for the stream, takes the revision they agree on and force-writes it locally, rather than being stuck against that stream indefinitely. Includes inline correction, longest-chain-first matching on a race, exclusion of self-signed inputs from the count, and a requirement that a corrected document reach consensus.
* **Network** : A busy-lock queue that holds and replays contended transactions instead of rejecting them, locking keyed by umid, and faster lock release.
* **Network** : Batch processing and internal HTTP bundling for inter-node traffic; early and delayed broadcast modes; stable dual peering modes.
* **Protocol** : Contract data (`getContractData`) with a cache layer, and an L2 database cache.
* **Protocol** : Expiring and repeatable transactions; transactions that take no locks; inputs that sign only; self-signed contract data access.
* **Activeledger** : Backup and restore process; `--cpus` argument to set the processor count.
* **Logger** : Winston file logging with an optional Datadog integration, single-line response logging, and a graceful shutdown routine.

### Fix
* **Network** : SSE works again under uWebSockets, and the missing CORS allow-headers are sent.
* **Network** : Multiple crash points, memory growth and keep-alive/timeout handling; unhandled rejections surfaced rather than swallowed.
* **Protocol** : Error documents keyed by umid, consistent umid output, and error passthrough for non-broadcast transactions.
* **Restore** : On-demand consensus data restoring, and umid recovery that no longer archives false positives.

## [2.15.7]

### New
* **Network** : Experimental leadership mode.

### Fix
* **Network** : Default back to gzip networking.

## [2.15.6]

### Fix
* **Protocol** : Prevent overwritting of the GeneralContractVM instance. (No more dropped / lost transactions)

## [2.15.5]

### New
* **Network / Protocol** : Broadcast transaction right away no longer waits for vote response.

### Fix
* **Network** : Improve processor memory management.
* **Protocol** : Improves general error handling and messaging.
* **Utilities** : Allow all HTTPS certificates.

## [2.15.4]

### Fix
* **Network** : Make sure processor exists and running correctly before sending next update.
* **Protocol** : Fix event engine from interrupting valid transactions from completing.

## [2.15.3]

### Fix
* **Network** : Somehow an object is masquerading as a Buffer is sneaking through. This is acts as a backstop to prevent and recover the TX.

## [2.15.2]

### Fix
* **Network** : Standby Processors now receiving updates as if it was in the processor pool.
* **Network** : GZip compression now optional from the configuration file gzip:true.

## [2.15.1]

### New
* **Network** : Process Memory Manager. Process will not be used anymore if memory limits are exceeded.

### Fix
* **Network** : Better GZip detection. Headers & Magic number checks.
* **Protocol** : Improved Logging.


## [2.15.0]

### New
* **Network / Protocol** : "Trust The Network" the node will still not write data but it will return to the calling client the $summary information if the other nodes agreed and committed the transaction.
* **Network** : Transaction implied network signing with $signed.
* **Restore** : Checks occur more often and document date is a suffix as lookups have been a higher priority than order.

### Fix
* **Network** : $sigs must always be present in every transaction (including read).
* **Network** : Improved Logging.
* **Protocol** : Inverted $selfsign check resuling in every $i must needing a matching signature.

## [2.14.8]

### New
* **Network** : Internal busy locks now raise errors

## [2.14.7]

### Fix
* **Network** : Internal busy locks no longer prevents transaction propergation.

### Fix
* **Network** : Improved error responses. Now come back as 200 OK with $summary.errors.
* **Network** : Prevent multiple new processors launching.
* **Network / Protocol** : Improved Logging
* Lerna build working again

## [2.14.6]


### Fix
* **Protocol** : Improved Logging
* **Protocol** : Transaction time stored in UMID

## [2.14.5]

### New
* **Network** : Process Memory Manager. Process will not be used anymore if memory limits are exceeded.
* **Network** : Interface to view current locks and trigger to run checker.
* **Locker** : Failsafe Unlocker of Streams. If an unhandled event still occurs this will auto unlock based on expected timeouts.

### Fix
* **Network** : Busy Lock Queuer Improvements. (Internal have highest priority, Broadcast lowest)

## [2.14.0]

### New
* **Network** : Standby Process, Setup an additional transaction processor ready to be hot swapped right away.
* **Network** : Simple busy lock queue. Retries 3 times after small delay to see if the locks have been released.

### Fix
* **Network** : Increase first connection delay (+100ms)
* **Protocol** : When sending right only (not broadcast mode) retry 3 times instead of failing right away.

## [2.13.8]

### New
* **Protocol** : UMID Events - Events created for every UMID to better help walkthrough the transaction list.
* **Network** : Payload encryption between nodes with $encrypt.
* **Network** : Remap reference names from config file with neighbourhoodRemap (Useful to change IP without breaking generated reference)

### Fix
* **Network / Logger** : Optional chaining to prevent null errors from not being handled nicely.
* **Network** : Kill hanging processes that have had an unhandled event.
* **Network** : Improved handling of unhandled rejection events for a more graceful shutdown.

## [2.13.7]

### Fix
* **Storage** : Improved database management, Less code and reduced writes.
* **Protocol** : Virtual Prefixes can now be mixed without prefix for the same stream.

## [2.13.6]

### Fix
* **Network** : Prevent unhandled error in the unhandled error handler from occuring when processor reconnects.
* **Activeledger** : Testnet multi run file no longer runs out of buffer and crashes.

## [2.13.5]

### New
* **Network** : $expire transaction check. Transaction cannot enter the network if expired.

```json
{
    "$tx": {
        "$expire": "1970-01-01T00:00:00.000Z (isostring)",
    },
}
```

### Fix
* **Utilities** : Request resent if reused socket connection closed.
* **Network** : Returns early if pending expected but has already been resolved.

## [2.13.4]

Emergency Patch - Under specific circumstances return statement closed the server

## [2.13.3]

### New
* **Network** : Dynamic Network Intervals - Connection timing based on current network status.

### Fix
* **Utilities** : Non 2XX errors return the error url in the payload.
* **Protocol** : Single stored database error now always returned instead of null.
* **Network** : Improved Error Handling for when processes are refreshed.

## [2.13.2]

### New
* **Activeledger** : Ability to un/lock contracts from executing globally or specific versions.

```json
{
    "$tx": {
        "$namespace": "default",
        "$contract": "contract",
        "$entry": "lock or unlock",
        "$i": {
            "Contract Stream Identity": {
                "namespace": "Namespace",
                "contract": "Contract Id",
                "version": "Empty or version specific eg 1.1.9"
            }
        }
    }
}
```

### Fix
* **Activeledger CLI** : Another database auto start issue. Where a falsy value was triggering incorrectly.
* **Restore** : Not all transactions will have $rev this is now skipped instead of causing a crash.

## [2.13.1]

### Fix
* **Activeledger CLI** : --version doesn't generate .identity file anymore.
* **Activeledger CLI** : Database auto starting works as expected (no longer attempts to start when config is false)

## [2.13.0]

### New
* **Activeledger CLI** : --version or -v shows application version.

### Fix
* **Contracts** : When fetching volatile that is missing or invalid show a better error output.
* **Network** : Prevents and manages sub processes from crashing and restarts if needed.

## [2.12.5]

### New
* **Activeledger CLI** : Ability for a single host to run the database and ledger as seperate processes.

### Fix
* **Network / Protocol** : Further unhandledRejections handling improvements.


## [2.12.4]

### Fix
* **Network / Protocol** : Handles unhandledRejections better and returns the standard payload with contract errors if applicable. (No more 500 return payloads).

## [2.12.3]

### Fix
* **Crypto** : Import incorrectly assumed 02 03 04 would always be public. Switched to more relilable hex length+2 private keys are 64 vs public 66.

## [2.12.2]

### Feature
* **Protocol** : Database Error id appended to transaction error response
* **Protocol** : Contract execution error now return the code line that generated the error (Debug Only)

### Fix
* **Network** : Identities can appear in both $i/$o of a single transaction (Not Recommended, Specific use cases only).
* **Protocol** : Contract Id name no longer being incorrectly trimmed.

## [2.12.1]

### Fix
* **Protocol** : Prevents returning "Stream not found" for when a duplicate stream is found within the same i/o group.

## [2.12.0]

### Feature
* **Protocol** : Added functionality that allows a contract to store localised data linked to the stream ID of the contract so it has access to it for every transaction. 
* **Contract** : Added setContractData() and getContractData() to stream.ts to access the localised contract data.

## [2.11.8]

### Feature
* **Protocol** : Transaction level enforce 100% node coverage. Use $unanimous at the transaction root.

## [2.11.7]

### Feature
* **Core** : Allow Core to create Volatile Memory.

## [2.11.6]

### Fix
* **Crypto** : 0x prefix adding correctly to all public key instances.

## [2.11.5]

### Fix
* **Crypto** : Add compressed Public EC Support

## [2.11.3]

### Read Only Fix
* **Protocol** : Read Only doesn't require signatures and this resolves the issue of assumed signatures exist.

## [2.11.2]

### Prefix Fix
* **Protocol** : Converts any siganture references with prefixes to normal size so access to authorities is working again.

## [2.11.1]

### Storage Fix
* **Storage** : Self host database now has internal counters preventing runaway restarts for unexpected errors.

## [2.11.0]

### Security Fix
* **Protocol** : vm2 security dependency updated. Resolves published security issues that doesn't impact Activeledger contract runtime.

## [2.10.2]

### Bug Fix
* **Protocol / Network** : Upgrade contracts refreshes cache asap. (No longer waits for timeouts)

## [2.10.1]

### Bug Fix
* **Protocol** : Upgrade contracts now refresh all processor caches to always run the latest (If selected as default)
* **Restore** : Sometimes an error is raised incorrectly and the restore engine fails to handle it, Now has default values instead of crashes. 

## [2.10.0]

### Feature
* **Storage** : Removed the Btree revision history in the storage engine. This change is backwards compatible for the read and upgrades on write. This feature will increase overall system performance and also improve the reliability of the written data. History is still preserved due to the :umid records and the :stream transaction array list.

## [2.9.1]

### Bug Fix
* **Contract** : Volatile data only gets saved when a change is detected.

## [2.9.0]

### Features
* **Activeledger:** Virtual prefixes for Activity Streams (Identities). These are managed at the transaction level. If a new stream is created it will use the first found virtual prefix. It will keep the same prefixes upon updates.

## [2.8.1]

### Bug Fix
* **Protocol** : New method to select latest version by targeting and tracking semver. Can be overidden by transaction $contract targetting itself with contractid@version.

## [2.8.0]

### Features
* **Activeledger:** Flush old archives with --flush flag this will reduce space. Best to setup and run periodically.
* **Activeledger:** Read Only transaction support. These transactions do not require any signatures and are invoked by having no $i provided. By default it will call read() but this can be changed with the $entry of the transaction payload.
* **Protocol** : Upgraded contracts are removed from resolver cache.
* **Contract** : Verify phase is now optional.

#### Example Read-only transaction
```json
{
    "$tx": {
        "$namespace": "namespace",
        "$contract": "contract id",
        "$entry":"readMe" // Will call the method readMe() found in the contract
    }
}
```

### Bug Fix
* **Definitions** : Faster transaction schema validation.

## [2.7.10]

### Features
* **Protocol** : VM now supports "getAnyStreamReadOnly" from within the context of the smart contract, This function is awaitable.

## [2.7.9]

### Bug Fix
* **Contract** : Delete Authorities now only throws when empty.

## [2.7.8]

### Bug Fix
* **Restore** : Prevent an expected but unknown error from killing the entire process.
* **Protocol** : Remove INC from error logs to protect contract data privacy.


## [2.7.7]

### Features
* **Restore** : Archiving & Error backlog processing faster.

### Bug Fix
* **Crypto** : No longer causes webpack building error.
* **Protocol** : Default contracts are now installation location relative. (Improves Security).

## [2.7.3]

### Bug Fixes
* **Restore:** Engine now uses a schedule to check on errors, No longer holds connections open for real-time detection.

## [2.7.2]

### Bug Fixes
* **Network:** Bad error checking and casting caused exceptions from being handled correctly.
* **Protocol:** Bad error checking and casting caused exceptions from being handled correctly.

## [2.7.1]

### Features
* **Activeledger:** Manually Compact Database --compact flag will start the process. Make sure Activeledger is running and that you have more than 50% disk space. 

## [2.7.0]

### Features
* **Restore:** Archiving now deals with old sequence files. This will reduce the disk storage requirement by Activeledger. 

### Bug Fixes
* **Protocol:** When a contract tries to reconcile a stream which doesn't exists the error is now caught and handled.

## [2.6.6]

### Features
* **Contracts:** When clearing INC you can now preserve the next value set by that node.

## [2.6.5]

### Bug Fixes
* **Restore:** 950 error codes now processing correctly and creating streams when they do not exist.

## [2.6.4]

### Features
* **Protocol:** Third party packages can now be mocked by namespace if are a required but unused dependency.

### Bug Fixes
* **Storage:** Correctly returns error for a stream that cannot be found.
* **Restore:** Attempts to recover the not found stream from the network if is exists.

## [2.6.3]

### Bug Fixes
* **Restore:** Improved write performance and avoid local data corruption.

## [2.6.2]

### Bug Fixes
* **Storage:** In Memory stream count no longer goes negative.
* **Restore:** No longer loops on document being archieved.

## [2.6.1]

### Bug Fixes
* **Restore:** No longer attempts UMID processing when not formatted correctly.
* **Restore:** Network matching errors now get marked as processed.

## [2.6.0]

### Features
* **Restore:** Archives processed errors and continues to monitor for new & missed errors.

### Bug Fixes
* **Storage:** Search now handles autocomplete lookups.
* **Storage:** On first load now displays data instead of being blank rows.
* **Storage:** Improved accuracy on document / stream counts.

This release also has all dependencies upgraded. 

## [2.5.5]

### Bug Fixes
* **Utilities:** JSON detection improved.
* **Utilities:** Improved custom error handling while attempting to continue backwards compatible support.

## [2.5.4]

### Bug Fixes
* **Restore:** Await error document confirmation.
* **Storage:** Support new_edits.
* **Utilities:** Request now sends data as a buffer instead of string to improve UTF8 support.


## [2.5.3]

### Bug Fixes
* **Protocol:** INC (Internode Communication) now included in the voting round

## [2.5.2]

### Bug Fixes
* **Toolkits:** PDF Toolkit implementation fixed.
* **Protocol:** Enable external NPM libraries for specific contract namespaces using the configuration file.
* **Protocol:** IsExecutingOn contract code fixed.
* **Protocol:** Events no longer exposed to the VM.
* **Network:** Improves revision detection when P2P is in broadcast mode.

## [2.5.1]

### Bug Fixes
* **Contracts:** getActivityStreams now detects an object with a property called $stream and fetches.
* **Protocol:** Deterministic Activity Streams no longer crash on collision detection.

## [2.5.0]

### Features
* **Storage:** New data storage layer has been created. It is backwards comptible with data structure and endpoints. For new ledger installations it will use RocksDB and for existing ledgers it will use LevelDB.

### Deprecated
* **Query:** All query support (SQL, Indexes, Contracts, API) has been dropped. A new Query language is being designed and more control given to contract developers which wont impact transaction performance. This new query support is planned to support sub-queries after developer assigned streams have been indexed in real-time. 

## [2.4.0]

### Features
* **Activeledger:** CLI Controls Start / Stop / Restart.
* **Activeledger:** CLI Stats.

### Bug Fixes
* **Protocol:** Transaction I/O Streams are no longer multiple fetches instead a single fetch returns all streams (Read Performance Increase).

## [2.3.1]

### Bug Fixes
* **Network:** Locker correctly locks streams depending on transaction type. (Label or Key based).

## [2.3.0]

* **Storage:** Automatic Archiving - Metadata surrounding data files (Streams, Stream Metadata & Volatile Data) is archived. The underlying data is still available from the database ([stream]@[revision]) using these archive files to access the revision values. Archiving happens every 300 revisions. The **data is not** archived.

* **Storage:** New HTTP endpoint _raw to read the data files metadata.

## [2.2.0]

2 new features are published with this release of Activeleder

### Features
* **Toolkits:** Embdded Helper Libraries for Smart Contracts [Activetoolkits](https://github.com/activeledger/activeledger/tree/master/packages/toolkits)

* **Hybrid:** External smart contract transaction processing, Be part of a permissioned network without priviliges to assist in network wide consensus only local consensus. [Activehybrid](https://github.com/activeledger/activeledger/tree/master/packages/hybrid) 

## [2.1.12]
* **Protocol:** Default namespaces VM has correct permissions for all operations at boot. 

## [2.1.11]
* **Protocol:** No longer emits 1000 errors to be handled grouped with 1505.
* **Restore:** Filter vote failure errors to process the document if mismatched error messages are found
* **Restore:** Fixed stop/start listener from failing to emit the process event.

## [2.1.10]

### Bug Fixes
* **Core:** Subscriptions / Events close specific event listener instead of all.

## [2.1.9]

### Bug Fixes
* **Core:** SSE socket writes being flushed correctly.

## [2.1.8]

### Bug Fixes
* **Core:** SSE Proxy aware headers being set.
* **Core:** SSE Connections heartbeat timeout was 30 minutes not 10.
* **Core:** Event Notifications filtered correctly instead of all changes.

## [2.1.7]

### Features
* **Network:** Busy Locks & Network Stable errors are now returned with the status code 200.
* **Core:** SSE Connections now have native TCP Keepalive enabled.

### Bug Fixes
* **Core:** SSE Connections heartbeat uses SSE comments instead of 0 bytes.
* **Core:** SSE Connections heartbeat increased to 10 minutes.

### BREAKING CHANGES
* **Network:** Busy Locks & Network Stable errors no longer return as status code 500 instead it is now 200. This was done to bring them inline with other errors within Activeledger (Such as contract errors). If you're using one of the SDK's not many changes should be needed because the returned summary values will be blank apart from the error property. An example error response will look like :

```json
{
    "$umid": "",
    "$summary": {
        "total": 1,
        "vote": 0,
        "commit": 0,
        "errors": [
            "Busy Locks"
        ]
    },
    "$streams": {
        "new": [],
        "updated": []
    }
}
```

## [2.1.6]

### Bug Fixes
* **Protocol:** Read-only streams are correctly awaited before executing the contract.

## [2.1.5]

### Bug Fixes
* **Network:** Encrypted Consensus fixed, Issue with creating new node connections across processors excluded their key data.

## [2.1.4]

### Bug Fixes
* **Httpd:** Removed unnecessary break statement when route parsing. This fixes incorrect route handlers from being selected.
* **Tests:** Updated tests to reflect changes made in 2.1.X release.

## [2.1.3]

### Bug Fixes
* **Network:** Duplicate transaction input/output reference no longer run into a locking issue.
* **Network:** Busy locks now rejects error instead of resolving the error.
* **Restore:** Resolved implicit any build error for unknown stream data struts.

## [2.1.2]

### Bug Fixes
* **Contracts:** Setting Internode Communications no longer always throws an error.

## [2.1.1]

### Bug Fixes
* **Protocol:** No longer selects the incorrect VM container on initalisation of a broadcast transaction type.

## [2.1.0]

### Bug Fixes
* **Activeledger:** Improved build script (npm rum setup).
* **Contracts:** Unhandled rejections sent back to transaction client request.
* **Logger:** PID is now padded to align logs.
* **Logger:** Logs message improvements.

### Features
* **Activeledger:** Node 12 Support.
* **Activeledger:** ES2018 Builds.
* **Core:** Refactored to use Httpd package.
* **Httpd:** New HTTP server.
* **Protocol:** Refactored to improve maintainability.
* **Storage:** Custom PouchDB build for self hosted data storage.

### Performance Improvements
* **Logger:** Moved some INFO logs to DEBUG.
* **Network:** Improved processor handling for running transactions simultaneously.
* **Network:** Improved internal IPC calls / Emitted Events between processes.
* **Protocol:** New VM container which is reusable for multiple contract executions.
* **Protocol:** Fetches all related stream data per transaction as one batch.
* **Protocol:** Volatile stream data is now on demand.
* **Restore:** Converted promises to async / awaits.


### BREAKING CHANGES
* **Contracts:** [activity].getVolatile() now returns as a promise to return the data instead of returning the data synchronously.
