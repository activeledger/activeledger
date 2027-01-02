# Operating hybrids

What a running hybrid tells you, what it serves, and what to do when it falls
behind or disagrees with the network. For setting one up see
[Set up and run a hybrid](run.md).

## States

A hybrid is in one of these states. `activehybrid status` and `GET /health`
both report it.

| State | `/health` | `status` prints | Meaning |
|---|---|---|---|
| starting | 503, `"reason": "starting"` | `not ready: starting` | Bootstrapping or catching up. Reads work from what it holds; `POST /` answers `unavailable`. |
| ready | 200 | `ready  lag <n>s  cursor <c>` | Following the supernodes. |
| lagging | 200, or 503 when `maxLagSeconds` is set and passed | `ready ... (lagging)` with `--max-lag` | Ready, but behind the supernodes by more than you allow. |
| outdated | 503, `"reason": "outdated"` | `not ready: outdated` | The hybrid's release is below the network's `hybrid.minVersion`. It stops applying transactions until upgraded. |
| not running | no answer | `not ready: not running` | No node on the configured `bind:port`. |

`status` exits 0 only when ready and within `--max-lag`; otherwise 2. That
makes it usable from a health check script.

`lagSeconds` in `/health` is the time since the hybrid last confirmed it was
at the supernodes' head. A quiet ledger does not read as lagging; a hybrid
that cannot reach its supernodes does. It is about the feed only: transactions
the supernode took from other nodes can still wait while it is low, and are
under `adopted`.

"Diverged" is not a state. A divergence is a record of one transaction where
the hybrid's result differed from the network's. The hybrid repairs itself
and carries on; see [When it diverges](#when-it-diverges).

## The API it serves

On `bind:port` (`127.0.0.1:5270` by default). When `token` is set in
`hybrid.json`, every request needs `Authorization: Bearer <token>` or gets
401.

| Endpoint | What it does |
|---|---|
| `GET /health` | State, version, `minVersion`, `build` (the level the hybrid runs at), `lagSeconds`, `cursor`, and each upstream with `ok`: true for the upstream the feed is on, false for the others until the hybrid switches to them. `adopted` counts [what its supernode took from other nodes](#what-its-supernode-took-from-other-nodes). |
| `GET /stream/:id` | A stream's state and its `:stream` meta, from the local copy. A stream the hybrid does not hold yet is fetched from a supernode first. 404 if nobody has it. Volatile is never served. |
| `GET /umid/:umid` | A transaction record. One the hybrid has pruned is fetched from a supernode and checked against the supernodes' signed attestation before it is served. |
| `GET /events` | A live event stream (server-sent events). Send `Last-Event-ID` to get everything you missed first. Filter with `?contract=<id>` (repeatable) and `?where=<field>:<value>`. |
| `POST /` | Submit a transaction. The hybrid votes locally, then forwards it to a supernode and returns the supernode's answer unchanged. |

An answer the hybrid made itself, rather than passed through from a
supernode, carries a `$hybrid` field so your code can tell:

| `$hybrid` | Status | Meaning |
|---|---|---|
| `denied` | 403 | Refused before anything ran: a deploy, namespace, setup or fund transaction, an onboard while `refuseOnboard` is true, no `$tx.$expire`, or a contract not in `submit.contracts`. |
| `refused` | 422 | The hybrid's own vote was no. The body has the contract's error. Nothing was forwarded. |
| `unavailable` | 503 | The hybrid is not ready or outdated, or no supernode could be reached. Nothing was forwarded. Send it to a supernode instead. |
| `unanswered` | 504 | Forwarded, but no answer in time. The body carries `$umid`. Look it up with `GET /umid/:umid` before sending again. Sending the same signed transaction again is safe: before `$expire` it is detected as a duplicate, after it the ledger rejects it. An attempt the supernode had under way at `$expire` can still commit, normally within about 7 seconds for each supernode, so wait that long and look it up before you sign a new one. |

A transaction sent through a hybrid must set `$tx.$expire`. See
[Sending a transaction](../transactions.md) for the transaction format.

A hybrid that already holds newer state than a transaction made settles it
without running it, for example just after it joins, or when a transaction sent
to it refreshed those streams first. It raises no contract events and no
`tx.committed` for that transaction, and does not keep its `:umid` record:
`GET /umid/:umid` then asks a supernode for it. The same can happen when two
transactions change one stream and the first is applied late: applying it can
bring the stream to its present state, and the second is then settled this way.

A hybrid builds a newly deployed or updated contract once enough supernodes
attest it: as many as the network's `consensus.reached` needs. The hybrid asks
them itself, so it must be able to reach that many of the supernodes in the
network's setup, not only its `upstreams`; otherwise new and updated contracts
are not built. Until a contract is built the log says `Not building contract <id>@<revision>: not verified`, and a
transaction for it can be `refused`. It is checked again when the contract is
next used. For transactions sent to the hybrid that is at most every 3 seconds
in the first two minutes after the deploy or update, then every 30 seconds.

The events the hybrid raises itself are `tx.committed`, `tx.failed`,
`tx.rejected`, `divergence` and `adopt.undeclared`. Contract events appear under the
contract's name. A `where` pinned in the config hides the hybrid's own
events, because they carry no payload field to match.

`GET /divergences` and `POST /prune` also exist, for the `activehybrid`
command. They answer only from the machine the node runs on.

## Admission and keys

Each hybrid has one key, in `.identity`, and its key hash is how the network
knows it. On the supernodes:

```bash
activeledger hybrid list
```

```
386aaf8b...  reporting node  http://hybrid.example.com:5270  feed
```

The line ends with `retired`, `banned` or `feed` (a feed is connected to this
supernode) as applies. `activeledger hybrid list` and `feeds` ask the running
supernode and work only on its own machine.

- Admission is on the ledger: `open`, or an allowlist changed with
  `activeledger hybrid allow` and `deny` (see
  [Set up and run a hybrid](run.md)). A key that
  is not admitted cannot register, and only registered keys are served.
- A ban is local to one supernode and is not consensus. Use it for abuse under
  open admission: `activeledger hybrid ban <keyhash>` writes the key to
  `hybrid-bans.json` next to the supernode's config, and `hybrid list` shows
  the key as `banned`. The key is refused on new requests at once: every
  `/h/*` request it makes is answered 403, so it cannot reconnect. A feed it
  already has open on the supernode that banned it is closed at once (before
  this release, at its next heartbeat). `unban` lifts it.
- A feed whose client does not read what it is sent waits: the supernode
  sends no more items until the socket has room. If 16 MiB stays unread, the
  feed is closed, and the hybrid resumes from its last event when it
  reconnects.
- Retiring is permanent for a key. `activehybrid retire --yes` removes the
  registration; that key can never register again, and the hybrid needs a new
  identity (`activehybrid init --force`) to come back.
- `activehybrid update --endpoint http://new.example.com:5270` changes the
  advertised address.

When a change to the network's hybrid rules is applied (`allow`, `deny`,
`admission`, `min-version`), every hybrid logs
`Dropped feed item <umid> from <upstream>: tally 0/3 below consensus 60%; invalid attestation signature from <node>`.
That is expected for a setup transaction, and the hybrid stays `ready`.

## Feed limits

Each hybrid holds one long-lived feed open to a supernode. A supernode serves
at most `hybridMaxFeeds` of them at once (`--hybrid-max-feeds <n>`, default
32), set in its own `config.json`, not on the ledger. Beyond that it answers
`503 feed limit reached`, and the hybrid tries its next upstream, then waits
and retries, doubling from 1 second up to 30.

One feed per key per supernode: a reconnect replaces the old one, so a
half-dead connection cannot hold a slot against its owner.

```bash
activeledger hybrid feeds
```

```
3 of 32 feeds
386aaf8b...  at umid:1761650000000,ab12...  3600s
```

If several hybrids follow one supernode, give them more than one upstream so
they spread out, and raise the limit on supernodes that can afford it.

## The window and pruning

`window.days` in `hybrid.json` (30 by default) is how long a hybrid keeps
transaction records and events. Every hour the pruner deletes those older
than the window, except:

- the record each stream currently points at;
- records of transactions this hybrid relayed itself;
- a record whose date it cannot read.

Current state, stream meta, contracts and divergence records are never
pruned. A pruned record is fetched from a supernode again when something asks
for it. To see what a run would do, or to run one now:

```bash
activehybrid prune --dry-run
activehybrid prune
```

```
would prune 1200 umid docs and 3400 events
```

The network's `hybrid.window` on the ledger is the window the network
suggests; the hybrid's own `window.days` is what it uses.

## Put TLS in front

The `/h/*` endpoints a hybrid uses on a supernode are signed, not encrypted.
Each request carries the hybrid's key hash, a timestamp and a signature over
them (from build `51300`, over the request itself as well), and a supernode accepts a signature for 60 seconds and only once. That
proves who sent a request; it does not hide what was sent. Over any network
you do not own, put TLS in front:

1. Run a reverse proxy with a certificate in front of the supernode's port.
   The proxy must pass `GET /h/feed` through as a stream without buffering
   it. From build `51300` the signature also covers the request's method,
   `Host` header, path, query and body, so the proxy must pass the `Host`
   header the hybrid sent, and the path and query as they were sent (not
   decoded or re-encoded); otherwise the supernode answers 401.
2. Point the hybrid at the proxy with `"tls": true` on that upstream in
   `hybrid.json`:

```json
"upstreams": [
  { "host": "supernode.example.com", "port": 443, "transport": "http", "tls": true }
]
```

The hybrid's own API is plain HTTP too, and `token` only proves the caller
knows the token. If you move `bind` off `127.0.0.1`, set a token and put TLS
in front of the hybrid in the same way. See
[Keeping it safe](../operate/security.md).

## The network's build

A hybrid runs contracts and works out transaction ids by the rules of the
network's `build` level. `build` in `/health` shows the one it uses, and the
log has a line each time it changes.

- Supernodes on a release after 5.20.2 name their `build` when the hybrid
  starts and with every heartbeat, signed with the node's key. The hybrid asks
  every node in the network's setup, and counts each node of the setup once,
  by its signature. A statement signed more than five minutes from the
  hybrid's clock does not count, and the log says so. A node that names none
  for an hour (down, or back on an older release) stops counting.
- When more than half of all the nodes in the setup name a level, the hybrid
  takes it, up or down.
- After that, or when `build` is set in `hybrid.json`, it leaves the level only
  for another that more than half of all the nodes name. Until then it stays
  and logs what was named.
- Before that, and without `build` in `hybrid.json`, the level is provisional:
  the hybrid follows what most of the nodes it has heard name, up or down, so
  one that reaches a single supernode follows that one. The log says how many
  named the level (`named by 1 of 5 nodes`). Without a majority it stays, or at
  a start takes the level of the supernode it follows.

This has two costs:

- A hybrid that agreed on a level and has since lost sight of most of the nodes
  does not follow a raise. Restart it, and it takes what the nodes it reaches
  name.
- `build` in `hybrid.json` holds until more than half of all the nodes have
  named another level, also when the hybrid can only ever reach fewer. Such a
  hybrid follows a raise only when you change or remove the key and restart it.

Also:

- When the network's `build` is raised, a running hybrid follows without a
  restart: within about 10 seconds of the last supernode it needs, or about a
  minute when they are raised some time apart. Transactions it is running
  finish at the old level first.
- `build` in `hybrid.json` is for supernodes that do not name theirs. When
  more than half of all the nodes name another, theirs is used, and the log
  says so. Remove it once every supernode is upgraded.

A transaction that was committed at the old level and reaches the hybrid after
the change, or the other way round, can leave a divergence record. The hybrid's
copy is repaired from the network, as for any other. A hybrid that was stopped
while the network was raised runs everything it missed at the new level, so
after a long stop there can be more of them.

## When it falls behind

Signs: `activehybrid status` shows a growing lag, or `activehybrid.log` says
a feed ended or was refused. An upstream with `"ok": false` in `/health` is
not a sign on its own: only the upstream the feed is on shows true.

1. Check the supernode is up and reachable from the hybrid's machine on the
   port in `upstreams`.
2. Look for `refused the feed (not registered, retired or banned)` in the
   log. Run `activehybrid register`; if it says the key is retired, you need
   a new identity. If the supernode operator banned you, ask them.
3. Look for `feed limit reached`. Add another upstream, or ask the operator
   to raise `hybridMaxFeeds`.
4. Look for `below the network minimum`. The hybrid is outdated: upgrade
   `@activeledger/activehybrid`, then `activehybrid restart`. It resumes from
   where it stopped; nothing is re-synced.
5. If the network's `minVersion` was lowered while the hybrid was up, it
   resumes on its own, unless it started outdated, in which case the log says
   `restart to resume`.

A hybrid keeps answering reads from its local copy while behind, and keeps
reporting the lag. If your application must not act on stale data, have it
gate on `/health`, or set `maxLagSeconds` so `/health` goes to 503 and a load
balancer takes the hybrid out.

The log line `streams not available at $revs: <contract id>:data`, repeated for
every transaction of a contract that keeps contract data, means the hybrid's
release does not follow changes to that data. Its copy stays old, and a
transaction sent to the hybrid can be answered `refused` when the network would
accept it. Upgrade the hybrid; the data is corrected the next time the contract
is used while a supernode can be reached.

## When it diverges

A divergence is written when the hybrid ran a contract and got a different
result from what the supernodes committed, or when a transaction the network
failed would have passed here. The hybrid repairs its copy from the network
and writes the record; it does not stop.

```bash
activehybrid divergences --since 2026-10-01
```

```
2026-10-27T09:12:44.101Z  output-mismatch  ab12cd34...
```

| Kind | Meaning |
|---|---|
| `output-mismatch` | The hybrid's outputs differed from the signed outputs. |
| `umid-doc-mismatch` | The transaction record differed from the signed one. |
| `output-hash-mismatch` | An output was at the signed revision but its content was not the signed content. |
| `failed-but-passed` | The network failed the transaction; it passed here. |
| `execution-error` | The contract could not be run here, twice. |
| `adopt-rejected` | A supernode-only result did not fit what the contract declared it would write. |

Each record also holds the supernode tally, the local result and the
revisions involved. What to do:

- One or two, on a contract that calls out to other systems or uses
  supernode-only data: expected until the contract wraps that work in
  `isSupernode()` and declares what it writes. Point its author at
  [Writing contracts that also run on hybrids](../contracts/hybrid.md).
  `adopt.undeclared` warnings in the log name the contracts that need it.
- Many, across contracts, starting at once: the hybrid is probably on a
  different release or build level from the supernodes. Compare `version`,
  `minVersion` and `build` in `/health` with theirs, then upgrade, or see
  [The network's build](#the-networks-build).
- Repeated on one stream after repair: report it to the network's operators
  with the record. The hybrid's copy has been repaired from the network each
  time, so reads from it are correct; the record is the evidence that
  something disagreed.

Divergence records stay local to the hybrid and are never pruned.

## What its supernode refused

*From the release after 5.28.0, on the hybrid and on the supernode it follows.*
A supernode tells a connected hybrid which transactions it refused: the id, the
time and the reason (`contract`, `signature`, `timeout`, `state`, `network` or
`other`). 30 seconds later the hybrid asks the other supernodes whether they
committed the transaction. When enough of them to reach `consensus.reached`
sign that they did, it is kept as `rejected-but-committed`; otherwise only the
count stays. `activehybrid status` shows the counts for each supernode, and
`activehybrid divergences` shows them below the records:

```
2027-01-04T09:12:44.101Z  rejected-but-committed  ab12cd34...  contract  supernode.example.com:5260:http
supernode.example.com:5260:http: refused 12 (0.4 an hour), checked 12; rejected but committed: contract 1 (look at these); state 2
```

- `contract` and `signature` are the ones to look at: the same contract or
  signature check gave another result on that supernode than on the others.
  Compare its release, `build` and contract files with theirs. Every one of
  these is kept.
- `state` and `timeout` also happen on a supernode that is busy or catching up.
  Of these, and of `network` and `other`, the first and last 10 for each
  supernode and stream are kept, and all are counted. The stream is the
  transaction's first input.
- `(behind)` follows the supernode's name while the network goes on committing
  transactions it refuses for `state`: three within 10 minutes. The hybrid
  keeps following it.

`activehybrid divergences --umid <umid> --json` prints a record in full, with
the signed attestations and the transaction. The records are never pruned for
their age. Each new one raises a `tx.rejected` event.

A transaction nobody committed is counted and not judged. At most 2 are checked
each second and 2,000 wait to be; past that the oldest are not checked, and
counted as such. One that cannot be checked because supernodes do not answer
is asked about again later, as long as their answers could complete a quorum.
One that some nodes committed, without enough of them agreeing after five
tries, is counted under `no agreement`. A transaction
is kept and counted once for each supernode, however often the supernode names
it. For reasons other than `contract` and `signature` the hybrid remembers that
for 7 days; a supernode resends only what came in the seconds before a break.

The supernode's own attestation does not count. The hybrid knows which node it
follows by its address in the network's setup, or by its key over P2P. With any
other address in `upstreams`, a transaction is kept only when enough nodes agree
without any one of them, and otherwise counted under `no agreement`. On a
small network that can take every node. The log says so once and `status` shows
it: use the address in the network's setup, or P2P.

Notices are held in the supernode's memory while a hybrid is connected, 2,000
at most, so those from before it restarted or while no hybrid was connected are
not sent. To turn them off, set
`"hybridSendRejected": false` in the supernode's `config.json` and restart it.

## What its supernode took from other nodes

*From the release after 5.28.0, on the hybrid and on the supernode it follows.*
A supernode that was away, or missed a transaction, takes it from the other
nodes later: with a repair, a catch-up or a restore. It has no signed
attestation of its own for such a transaction, so the feed has no item for it.
It tells the hybrid the id instead, about 10 seconds after it took the
transaction. The hybrid asks the other supernodes, and applies the transaction
once enough of them to reach `consensus.reached` attest the same outputs. It
does not run the contract. It keeps the record and raises the contract's events
and `tx.committed`, unless the transaction is older than `window.days`.

- A stream the hybrid holds at a later revision stays as it is.
- When the network has moved a stream on since, the hybrid takes the present
  state, once enough supernodes attest the transaction that made it.
- A stream the hybrid does not hold and cannot fetch at that revision is
  fetched when something asks for it.
- A contract's data document that the supernodes no longer serve at that
  revision stays as it is, until the next transaction that uses it. The log
  says `<contract id>:data stays at <revision>`, and the transaction counts as
  applied.

They are applied only while the hybrid is at the head of the feed, so that they
do not go before items still to come. While it is behind they are named, and
wait.

`adopted` in `/health` has the counts, and `activehybrid status` prints a line
while some wait or were given up:

```
ready  lag 2s  cursor umid:...
adopted by the supernode: 14 waiting (the oldest 32s); 1 not confirmed (see divergences)
```

| `adopted` | Meaning |
|---|---|
| `waiting`, `oldestSeconds` | Not applied yet, and how long the oldest has waited. What they changed can be behind here. |
| `more` | The supernode has more to name than can wait here. It names them as there is room. |
| `applied`, `held` | Applied this way, and already held when they were named. |
| `unresolved` | Given up: not enough other supernodes attest them, or their documents could not be fetched. The latest 500 are kept and counted. |

Waiting transactions do not change the status code of `/health`. Check
`adopted.waiting` and `adopted.more` too where that matters.

The hybrid asks about one transaction at a time, at most 5 each second, and
2,000 wait to be. One that is not confirmed is asked about again after 10
seconds, then less and less often up to every 10 minutes: 5 times when no other
supernode has it, 12 when some have, and for about a day while supernodes whose
answers could complete a quorum do not answer. Each of the three is counted
apart. Then `activehybrid divergences` lists it as `adopted-unresolved` with the
reason. The attestation of the supernode itself does not count, as for
[what it refused](#what-its-supernode-refused), so on a network where
`consensus.reached` needs every node none can be confirmed.

The hybrid resumes where it was after a restart. The first time it follows a
supernode it starts 10 minutes before its place in the feed.

A supernode names a transaction by the row it writes in its index, once that row
is 10 seconds old. A row its store took longer than that to write can come after
later ones were read, and is then not named. While its own attestations are off
(`activeledger hybrid status` says so) it names none, as the rows of its own
commits look the same then; it carries on from there once they are on. The
commits made in between are then named too, and can end as
`adopted-unresolved`, as no node attests them. On a new network that is the
transaction that set it up, for a hybrid that joins within 10 minutes of it.

A hybrid that comes back to a supernode after a long time has it read its index
from where that hybrid was: up to 1,000 rows every half second, so about 8
minutes for a million transactions, for each such hybrid.

A supernode at 5.28.0 or earlier names none, and its feed waits about two
minutes at each such transaction. When such a transaction is its newest, the
hybrid does not reach the head it gives, and those still waiting from another
supernode stay so until the next commit.

## SPI between hybrids

SPI is the repair a node runs when its copy of a stream is wrong: it asks
others for the stream and takes what they agree on. A hybrid's repair goes to
its supernodes, and every document it takes is checked against the signed
outputs before it is saved, so one honest source is enough.

`hybrid.json` has a `peers` list for other hybrids, meant to be asked first
and to answer the same questions a supernode does. In this release a hybrid
does not serve those questions, so a peer entry cannot answer and only slows
a repair down. Leave `peers` empty.
