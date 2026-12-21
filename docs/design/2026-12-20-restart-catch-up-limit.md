# A node restarted mid-burst can stay behind until the next transaction

Status: known limit in 5.13.1, measured by `npm run test:network:divergence` (steps 5 and 6).

## What happens

Step 6 of the divergence suite kills node 1 while three transfers are in
flight, starts it again, and compares every node's documents. In some runs one
node is still one revision behind on a wallet, or on the contract data
document, 42 s later. The node that lags is sometimes not the restarted one.
Nothing repairs it until the next transaction touches that stream. That
transaction finds the position wrong, and SPI brings the node level. The suite
checks this as a hard check.

## Also after a freeze (step 5)

Step 5 freezes node 2 during two waves of transfers, then thaws it. On 5.13.1
a node that was never stopped stayed one revision behind on a wallet past
27 s in 1 of 10 full runs; v5.13.0 did so in 0 of 10 (5 full suite, 5 steps 5
and 6 only). This is the same pattern, a node behind until the next
transaction on the stream, so it is measured the same way: one KNOWN LIMIT
line, then a hard check that one more transfer on each wallet brings every
node level. Before the SPI fix in 5.13.1, step 5 also failed in 2 of 8 runs
with nodes moved back by SPI; that cause is fixed and has not been seen since.

## Measured

| Version | Runs | Step 6 diverged past 42 s |
|---|---|---|
| v5.13.0 | 10 (5 full suite, 5 steps 5 and 6 only) | 10 |
| fix, before the `:data` catch-up commit | 3 | 3 |
| fix, with the `:data` catch-up | 15 (5 alone, 10 full) | 4 |

On v5.13.0 the restarted node never caught up its contract data document,
because the catch-up adopts the streams a missed umid lists and a declared
writer's `:data` is never listed. 5.13.1 adds it, which fixes that case. The
cause of the remaining cases is not proven. In the one traced
(`1a46be2c…`, node 3), the only transaction node 3 gave up in that window had
failed on every node, so the repair rightly did nothing. No log line shows
how node 3 missed the revision the others hold. Next step: keep the logs of a
failing step 6 and walk the wallet's revisions on each node.

## Why not fixed now

The cause is not known yet, and the state heals on the next transaction.
v5.13.0 failed this check in every run.

## Related

- 2026-12-20-lock-cycle-ordering.md: the 4-way lock cycle, the other known limit.
- SPI used to move a stream back to a revision from answers gathered before
  a transaction committed it. That could leave half of a transfer applied, on
  every node. 5.13.1 fixes it: SPI moves a stream (with its `:stream` meta) back
  only under the stream's lock, only if its own copy has not changed, and only
  if the network still names the older revision. Wallet totals
  were 6000 in 5 of 5 runs after the fix, and wrong in 2 of 5 on v5.13.0.
