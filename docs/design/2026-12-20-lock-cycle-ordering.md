# Lock cycles between transactions entered at different nodes

Status: known limit in 5.13.1, fix planned for the next minor release (needs a build gate) · 2026-12-20 · measured by `tests/network/divergence.ts` (the `KNOWN LIMIT` section)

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
