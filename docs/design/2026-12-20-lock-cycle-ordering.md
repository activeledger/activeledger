# Lock cycles between transactions entered at different nodes

Status: built, opt-in (`build` 51400; a new node still starts at 51300). Not yet recommended for networks with delay between nodes: with 80 to 150 ms between nodes some rounds leave nodes on different copies of a stream (measured below). Known limit, being worked on: a transaction that lost its place in the lock queue on one node can be written there on a different revision than the one it was voted on · 2026-12-20, updated 2026-12-22 · measured by `tests/network/divergence.ts` (step 3)

## What happens

Each node locks a transaction's streams (`$i`, `$o` and, for a declared
writer, `<contract>:data`) in the order the transactions arrive there. A
transaction that finds a stream locked waits in the busy queue, and after
`QUEUE_MAX_WAIT_MS` (7 s) the node gives up on it and answers `IBL01`
without running it.

Two transactions on one stream, entered at two nodes at the same moment,
each take the lock first on part of the network. Both wait out the queue;
on some nodes one of them is given up while the others commit it. Since
5.13.1 a node that gave up a transaction the others committed adopts it
within a few seconds (`repairGivenUp` in `packages/network/src/network/catchup.ts`).
Before that it stayed behind until a later transaction touched the stream.

With three or more transactions on overlapping streams (for example
w0→w1, w1→w2, w2→w0, w3→w1, one entered at each node) the locks can form a
cycle that no node resolves: every node gives up some of them, too few
nodes vote yes on any of them, and SPI resends them under new umids into the
same cycle. Seen live: clients answered after up to ~100 s, and one node
behind on a stream for several rounds. 5.12.2 shows the same divergence
(2 of 6 rounds in the same check), so it is not new in 5.13.

## Fix options

1. **One order everywhere.** Every node orders contended transactions the
   same way, for example by umid, rather than by arrival: a queued
   transaction with a lower umid than the holder of a lock it waits for is
   granted the lock next on every node, so all nodes run the contenders in
   the same order and no cycle forms. Votes then agree; the cost is that a
   late, lower umid can overtake one already queued.
2. **One node decides the order for a contended stream.** Route a
   transaction whose streams are contended to a node chosen from the stream
   id (as leader mode picks the owner), which locks them first and forwards
   in that order. For declared `$data` writers the contract data document
   is the natural key, so all writers of one contract are ordered by one node.

Either changes how nodes treat each other's transactions, so a mixed
network would disagree on the order: it has to switch on with a raised
`build`, like other ordering changes.

## What was built (option 1, build `51400`)

Gated by `Host.LOCK_ORDER_BUILD` (`packages/network/src/network/host.ts`).
Below it every line of the queue path runs as before; the gate is read only
when a transaction has to wait, never on the uncontended path.

1. **The queue is in umid order.** A transaction that cannot take its locks
   joins one queue (the entry node's own transactions no longer wait in a
   separate queue served after its peers') at the place `lockOrderPosition`
   gives: ahead of each queued transaction that shares a stream with it and
   has a higher umid. Every node then hands a released stream to the same
   transaction next, whatever order they arrived in. Transactions on other
   streams are not passed.
2. **Overtaking is age-bounded.** Nothing joins ahead of a transaction that
   has waited `lockOrder.overtakeMs` (half of `QUEUE_MAX_WAIT_MS`,
   3.5 s). Without that a steady run of lower umids could keep one at the
   back until it gave up. With it, a transaction is overtaken only during its
   first 3.5 s, and is then served or given up at `QUEUE_MAX_WAIT_MS` as before.
3. **A wait for a higher umid from another entry node is short.** The
   queue order alone measured no better than arrival order (table below), and
   for a plain reason: the cycle is not between queued transactions but
   between holders. Each node runs the transaction that reached it first and
   keeps its streams until the network decides it, which needs votes from
   nodes where it waits behind their own first one. No queue order changes
   who holds first. So from `51400` a transaction waiting for a stream held
   by one with a **higher** umid that entered at **another** node gives up
   after `lockOrder.yieldMs` (3 s since the review; 1 s in the first measurements below) instead of 7 s (`IBL01`, as before,
   with the same repair). Every longer wait, behind a holder or behind a
   queued transaction, is then for a lower umid, so waits cannot go round a
   cycle (the umids along it would have to come back down). Transactions from
   one entry node reach every node in the same order, cannot form a cycle
   between themselves and keep the full wait, so a burst of writes to one
   stream through one node is not affected. The exception is a transaction
   past the overtake bound, which a lower umid queues behind: a cycle through
   it is left to the 7 s give-up, as today.

Other points checked:

- **All or none.** `Locker.hold` takes every stream of a transaction in one
  synchronous call or none of them, so one transaction never holds part of
  its streams while waiting for the rest, and the order it names them in
  does not matter.
- **Wake-ups.** Unchanged: a commit, a failure, a give-up and an error all
  go through `release()`, which hands streams to the first queued
  transaction (`handOff`) and schedules a scan; the 2 s timer scan is the
  backstop. The queue is held in memory only: a restarted node starts with
  none and SPI/catch-up bring it level, as before.
- **SPI resends** go out under a new umid, so a resend takes a new place in
  the order. That is what every node sees too, so the order stays the same
  everywhere.
- **Mixed networks.** A node below `51400` queues by arrival and waits the
  full 7 s; a node at `51400` queues by umid and gives up sooner. With both
  in one network the orders differ again, so the cycle comes back, and
  refusals can be somewhat worse than with every node below `51400` (the
  nodes at `51400` give up some transactions after `yieldMs` that the others
  hold). Safety does not change: a given-up transaction is answered
  `IBL01` and repaired as below `51400`. Each node warns once per neighbour
  whose hello reports a build on the other side of `51400`. Raise `build`
  on every node together.

## Measured (2026-12-22, 4 nodes on one machine, step 3 of `tests/network/divergence.ts`)

Six rounds per run of the four overlapping transfers (w0→w1, w1→w2, w2→w0,
w3→w1), one through each node at once:
`DIVERGENCE_ONLY=3 CYCLE_ROUNDS=6 AL_TEST_BUILD=<build> npm run test:network:divergence`.
The machine was shared with other work; runs were interleaved.

"Answered" is the time until all four clients had an answer; the harness
gives up on a request after 20 s, so 20 s means at least one client got no
answer. "Refused" counts transfers not committed when answered. "Given up"
counts `IBL01` give-ups summed over the four nodes; "SPI lines" counts log
lines starting `SPI ` (resends and checks). "Diverged" counts rounds where
the nodes still held different documents 12 s after the answers.

| Build / code | Run | Answered median | Answered max | Refused | Given up | SPI lines | Diverged |
|---|---|---|---|---|---|---|---|
| `51300` (as before) | 1 | 16.6 s | 20.0 s | 10 of 24 | 86 | 757 | 0 of 6 |
| `51300` | 2 | 10.0 s | 20.0 s | 4 of 24 | 56 | 545 | 0 of 6 |
| `51300` | 3 | 20.0 s | 20.0 s | 12 of 24 | 162 | 1211 | 1 of 6 |
| `51300` | full suite, 3 rounds | 20.0 s | 20.0 s | 8 of 12 | 57 | 365 | 0 of 3 |
| `51400`, queue order only (point 1 and 2, not built) | 1 | 20.0 s | 20.0 s | 19 of 24 | 135 | 970 | 1 of 6 |
| `51400`, queue order only | 2 | 17.8 s | 19.4 s | 1 of 24 | 93 | 837 | 0 of 6 |
| `51400` (as built) | 1 | 6.1 s | 7.8 s | 2 of 24 | 60 | 858 | 0 of 6 |
| `51400` (as built) | 2 | 5.7 s | 11.7 s | 0 of 24 | 59 | 889 | 0 of 6 |
| `51400` (as built) | full suite, 3 rounds | 3.7 s | 7.6 s | 2 of 12 | 17 | 356 | 0 of 3 |

At `51400` clients are answered in about a third of the time and far fewer
transfers are refused; no round diverged in 15. It does not take the time
to zero: some rounds still wait out a give-up (1 s, or 7 s for a
transaction past the overtake bound) and SPI is about as busy. Divergence
below `51400` was rare in these runs (1 of 21 rounds), so 0 of 15 at
`51400` is consistent with the fix but not proof of it on its own; the
argument above is.

Uncontended traffic does not reach the changed code (the gate is read only
once a transaction has to wait). `npm run stress:throughput -- --nodes 1
--clients 8 --duration 20 --warmup 5 --reps 3`, runs interleaved, tx/s per
rep:

| Order | master (before) | this branch, `51300` | this branch, `51400` |
|---|---|---|---|
| 1 | 1605, 1584, 1583 | 1627, 1643, 850 * | 1573, 1585, 1578 |
| 2 | 1652, 1659, 1660 | 1563, 779 *, 1503 * | 1583, 1602, 1582 |
| 3 | 1643, 1663, 1653 | 1622, 1662, 1643 and 1602, 1590, 1585 | |
| Median | 1652 | 1612 (without *) | 1583 |

\* the machine's load jumped to 7 and 15 during these reps (other work on
it); left out of the median. Medians sit 2 to 4% under master, but the
spread between runs of one build is as large (this branch at `51300` ran
from 1585 to 1662 in reps the load did not disturb), and the code an
uncontended transaction runs is unchanged. A quieter machine is needed to
say more than "within the noise".

## Changes after review (2026-12-22)

- **This node's own transaction keeps the full wait.** On its entry node a
  transaction that no other node has answered yet has not been sent
  anywhere (broadcast and territorial both send it on only once the entry
  node runs it), holds nothing elsewhere and cannot be on a cycle. Giving
  it up after `yieldMs` would only refuse its client sooner (`Busy Locks`),
  so it waits the full 7 s. Once another node has answered it, it is
  treated like any other. A transaction the entry node forwards to a leader
  is not run there; on the leader it is another node's transaction.
- **Timings are config, not environment.** `lockOrder.yieldMs` and
  `lockOrder.overtakeMs` in `config.json`, the same on every node. A node at
  `51400` does not start unless 0 < `yieldMs` < `overtakeMs` < 7000.
  `AL_LOCK_ORDER_YIELD_MS` and `AL_LOCK_ORDER_OVERTAKE_MS` override them,
  for tests only.
- **Skipped entries are given up on time.** A scan tries only the first
  queued transaction on each stream. Below `51400` a transaction further back
  was only checked for its give-up once it reached the front, so with
  several waiting on one stream the last could wait well past 7 s. At
  `51400` the entry node's own transactions are in that queue too, so a
  skipped one is now checked for its give-up (without trying its locks) on
  every scan. Below `51400` this is unchanged.
- **Early give-ups are logged** (`Yielding <umid> after <ms> ms`) and counted
  by divergence step 3.

## Known limits

- **Umids can be ground.** A umid is the hash of `$tx` (from build
  `51103`), so a client can vary a field it controls until its transaction
  has a low umid and goes ahead of others in the queue. This affects
  fairness, not safety: it is bounded by the overtake limit (nothing passes
  a transaction that has waited `overtakeMs`) and by the 7 s give-up, and a
  ground umid gains nothing a transaction sent a little earlier would not.
- **Equal umids.** The same `$tx` sent in two envelopes has one umid, and
  the second is answered `Transaction Exists` or joins the first; two
  queue entries never share a umid, so their order is never a tie.
- **Past the overtake limit** a transaction can sit behind a higher umid;
  a cycle through it is resolved by the 7 s give-up, as below `51400`.

## The yield time with latency (2026-12-22)

`AL_SIMULATED_RTT_MS` (test only, `Neighbour.knock`) delays every send
between nodes by half its value; the one-way delays below are 0, 80 and
150 ms. Step 3 with four rounds per cell, one run each, on one machine:
`AL_SIMULATED_RTT_MS=<2 x delay> AL_LOCK_ORDER_YIELD_MS=<yield> DIVERGENCE_ONLY=3 CYCLE_ROUNDS=4 AL_TEST_BUILD=<build>`.
"Early" counts the give-ups that came from the yield.

| One-way delay | Build / yield | Answered median / max | Refused | Given up | Early | SPI lines | Diverged |
|---|---|---|---|---|---|---|---|
| 0 ms | `51300` | 20.0 / 20.0 s | 12 of 16 | 134 | 0 | 835 | 1 of 4 |
| 0 ms | `51400`, 1 s | 4.5 / 5.4 s | 2 of 16 | 27 | 27 | 477 | 0 of 4 |
| 0 ms | `51400`, 2 s | 5.4 / 8.3 s | 2 of 16 | 27 | 23 | 304 | 0 of 4 |
| 0 ms | `51400`, 3 s | 13.8 / 13.8 s | 0 of 16 | 40 | 38 | 646 | 0 of 4 |
| 80 ms | `51300` | 20.0 / 20.0 s | 16 of 16 | 100 | 0 | 546 | 0 of 4 |
| 80 ms | `51400`, 1 s | 20.0 / 20.0 s | 9 of 16 | 14 | 10 | 204 | 1 of 4 |
| 80 ms | `51400`, 2 s | 6.1 / 8.9 s | 7 of 16 | 26 | 25 | 426 | 0 of 4 |
| 80 ms | `51400`, 3 s | 6.2 / 7.0 s | 3 of 16 | 21 | 21 | 475 | 0 of 4 |
| 150 ms | `51300` | 20.0 / 20.0 s | 16 of 16 | 84 | 0 | 478 | 0 of 4 |
| 150 ms | `51400`, 1 s | 7.3 / 11.0 s | 8 of 16 | 28 | 29 | 454 | 2 of 4 |
| 150 ms | `51400`, 2 s | 5.9 / 6.6 s | 8 of 16 | 21 | 21 | 432 | 2 of 4 |
| 150 ms | `51400`, 3 s | 7.5 / 11.2 s | 6 of 16 | 28 | 28 | 469 | 1 of 4 |

With latency, `51300` refused every transfer of this workload (so nothing
diverged: nothing committed). At `51400` the longer yield refused fewer, and
3 s did best at 80 and 150 ms, so it is the default. A yield shorter than a
holder's time to commit gives up transactions that were not on a cycle,
which is what 1 s does at 80 ms. Three runs of step 3 at `51400` with 3 s
and no delay: answered median 4.9, 12.4 and 8.3 s, 1 of 36 refused, none
diverged.

**Not settled:** at 150 ms some rounds still diverged past the 12 s heal
check at every yield tried (1 or 2 of 4). On a wide-area network `51400`
answers far more of this workload than `51300` but does not yet keep every
node level within 12 s; whether the nodes level later (the give-up repair
looks again at 15 and 30 s) was not measured. Four rounds a cell is a small
sample. `51400` should not be recommended for a wide-area network on these
numbers.

## Wide-area measurement with a 60 s heal window (2026-12-22)

Step 3, 12 rounds per run, `HEAL_MS=60000`, yield 3 s (the default).
`SUBMIT_TIMEOUT_MS=120000` for `51300` so that its slow answers count as answers.
Per round: client answer time, then when every node held the same documents
("level"), or "not level" if they still differed after 60 s.

| One-way delay | Build | Answered median / max | Refused | Rounds not level within 60 s |
|---|---|---|---|---|
| 150 ms | `51300` | 65.7 / 97.2 s | 26 of 48 | 0 of 12 (all level within 0.3 s) |
| 150 ms | `51400` | 7.8 / 10.0 s | 13 of 48 | 8 of 12 (rounds 5-12; round 3 levelled after 10.6 s) |
| 80 ms | `51300` | 96.0 / 96.0 s | 48 of 48 | 0 of 12 (nothing committed) |
| 80 ms | `51400` | 7.3 / 20.0 s | 17 of 48 | 4 of 12 (rounds 1, 7, 10, 11) |

`51400` answers in seconds where `51300` takes a minute or more and refuses
half, but with delay between nodes it leaves nodes apart in a third to two
thirds of the rounds, which `51300` did not in these runs. A node left
behind on a stream was brought level only by the next transaction on that
stream (about 100 s later in round 5 at 150 ms).

What the logs show (`node.log` of the 150 ms run; no data folders were kept):

- **A node behind on a stream it did not give up.** Round 5: one node stayed
  at revision 11 of a wallet while three held 12. It logged nothing for that
  stream until the next round's transaction made SPI rewrite it (`SPI
  REWRITING #2 ... @ 13 NOT 11`). The umids it had given up in that round
  were looked for at 1, 2, 4, 8 and 15 s (`no node could supply it`) because
  the network never committed them, so `repairGivenUp` had nothing to adopt.
  Nothing else re-checks a stream on a node that missed a commit without
  having given it up. Which transaction made revision 12 was not found in
  the logs.
- **Two against two.** Round 6: `SPI NOWINNER ... inconclusive - 2 agreed on
  14 ... but 2 node(s) could not report`. SPI on purpose does not pick a
  revision that only as many nodes hold as could not answer.
- **`:umid` documents differing in content** (rounds 7 and 12): same revision
  on every node, built by each node itself, never compared again (a node
  that holds a `:umid` document does not adopt another node's). Which
  fields differ was not determined; it may be cosmetic (order of keys or
  streams), which needs the four copies to settle.
- The delay did not hit a repair or SPI timeout (`SPI not moving`, `no
  answer in time`: none).

## Re-check after a transaction ends without its commit (built, 2026-12-22)

From `51400`, a transaction that ends on a node without its commit is
re-checked on that node, using `repairGivenUp`. This covers a failed or
timed-out round, a position error, and a transaction the node gave up with
IBL01. The re-check compares the transaction's streams with the network
whether or not the network committed the transaction. Those streams are the
ones in `$revs` that the node holds a revision of, plus the contract data
document.

- **When it runs.** Only when this node could be behind: it voted yes,
  another node voted or committed yes, or its own error is a position error
  or "Stream(s) not found". A transaction every node refused (a contract
  saying no) costs nothing. So does an `$instant` one, and one that
  committed.
- **Looks.** At 1, 2, 4, 8, 15, 30 and 60 s. Each look writes a stream only
  when a majority holds a later revision. It writes under the stream's lock
  and never moves a stream backwards. A stream at the same position with a
  different revision is a fork and is left alone, as in the catch-up.
- **Limit.** The re-checks share the given-up set and its limit
  (`GIVEN_UP_MAX`).
- **Inconclusive SPI.** An SPI result that is inconclusive (as many nodes
  agree as could not report) starts the same re-check for that stream.
- **Status.** Streams being re-checked, and those still undecided after the
  last look, are shown to a local admin in the node status as
  `streamRecheck: { checking, unsettled: [{ stream, umid, since }] }`. A
  later commit on a stream clears it. No revision is chosen for an
  undecided stream.
- **Below `51400`.** Nothing changes.

### What the copies showed

`DIVERGENCE_DUMP` keeps every node's copy of each document that differs.
They were compared field by field.

- **Not a lag: forks.** Every stream left apart was at the same revision
  number with different content on different nodes. Examples:
  - 150 ms, round 6: a wallet held balance 1001 at revision 19 on one node,
    1003 at revision 19 on two, and 1002 at revision 20 on the fourth.
  - Round 8: balances 1003, 1001 and 1002, at revision 15 on three nodes
    and 16 on one.

  The re-check, the catch-up and SPI all leave such a copy alone on
  purpose, so the re-check could not level these.
- **The `:umid` documents.** The differences are not cosmetic. The fields
  that differ are `umid.$revs` (the input and output revisions this node ran
  the transaction on) and `streams.updated[].prev`. Each node records the
  state it ran the transaction on. They differ because the nodes ran the
  same transaction on different revisions of its input streams.
- **80 ms: what was left.** Every difference left at 80 ms was in `:umid`
  documents of this kind; the streams themselves were level. At 150 ms, two
  rounds had stream forks. The later rounds differed only in one such
  `:umid` document, which is never compared again.
- **How a fork forms.** From the kept logs of the earlier dump run (round
  7, a wallet `:stream`):
  - One node yielded transaction A (IBL01) after 4.9 s.
  - The other three committed A at revision 20.
  - Transaction B, on the same stream, failed with "No Quorum" on two
    nodes.
  - The node that had yielded A committed B as its revision 20.
  - Another node committed B as revision 21 on top of A. SPI then moved
    that node back to A's revision 20 (`SPI REWRITING #2 ... @ 20-d4d757
    NOT 21-c477f9`).
  - The node that yielded A was left alone with B's content at revision
    20.

  Votes and commits are not logged, so how that node counted a quorum for B
  was not found. The revision position is checked once, before the vote
  (`permissionsChecker.ts`). The same path exists below `51400` with the 7 s
  give-up. The 3 s yield makes it happen sooner and more often.

| One-way delay | Build | Answered median / max | Refused | Rounds not level within 60 s |
|---|---|---|---|---|
| 150 ms | `51400` + re-check | 7.4 / 12.1 s | 22 of 48 | 7 of 12 (rounds 6-12). Rounds 1-5 levelled in 1.6, 0.3, 1.3, 0.0, 0.3 s. Forks in rounds 6 and 8; the rest is one `:umid` document |
| 80 ms | `51400` + re-check | 6.8 / 20.0 s | 14 of 48 | 6 of 12 (rounds 7-12). Rounds 1-6 levelled in 0.0, 56.5, 0.3, 0.0, 0.0, 0.0 s. Only `:umid` documents differ |
| 0 ms, 3 runs | `51400` + re-check | 6.0 / 6.2 / 5.7 s median | 0 of 36 | 0 of 9 (every round level within 23 ms) |

Uncontended (`stress:throughput`, 1 node, 8 clients, 3 runs, `51400`):
1678 tx/s with the re-check, 1687 tx/s without it (-0.6%; the run can
resolve changes of about 5%).

**Conclusion.** The re-check does not make wide-area levelling reliable,
because what stays apart is a fork, not a node that is behind. Two things
would have to be built first:

- a decision on how to settle a stream at the same position with different
  content, which today is left alone on purpose;
- a commit-time position check, so that a transaction is not written on a
  revision other than the one it was voted on.

Both change consensus-visible behaviour and need their own design. Until
then, `51400` is not recommended for networks with delay between nodes.
