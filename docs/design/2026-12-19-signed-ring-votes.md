# Signed ring votes (territorial mode)

Status: not built. Left out of 5.13.0 (build 51300) on purpose; this note records why and what a safe version needs.

## Today

In territorial mode a transaction travels the ring. Each node adds its own `$nodes[reference]` entry and forwards the entry to its right neighbour; the reply carries the entries of the nodes further along. `Process.ringNodes` keeps the entries this node already holds and takes the rest as the neighbour reports them. Territorial mode trusts every node on the ring (see `docs/guide/operate/security.md`); `security.territorial: false` turns it off.

A vote is signed (`Attestation.signVote`, `node.sig` over `voteDigest(umid, vote, $revs)`) only while hybrids are enabled, for hybrids to count.

## Why the existing vote signature cannot be required on the ring

1. **It binds `$revs`, and nodes may hold different `$revs` for an honest vote.** A node with a contract's data document in its cache adds `$revs.$o["<contract>:data"]` itself (`Process.getContractDate`); a node without it in cache does not. A receiver checking a neighbour's signature against its own `entry.$revs` would refuse that neighbour's honest vote. Hybrids tolerate this (a vote that does not verify only does not count towards their own threshold); consensus cannot.
2. **Entries arrive two ways.** Votes come back in the right neighbour's reply and forward inside the entry from the left. Both paths would need the same check, plus a rule for a reference whose key is not in the neighbourhood list (refuse, and the ring stalls; accept, and nothing is gained).
3. **Cost on every transaction.** Signing every vote on every node with the identity key (RSA by default) puts a private-key operation on the hot path of every territorial transaction, and N-1 verifications per node. That is a performance change and needs its own measurements and sign-off.

## What a safe version needs

- A new field, for example `$nodes[ref].ringSig`, over `H(umid | reference | vote)`: no `$revs`, so the signer and receiver always agree on what was signed. The existing `sig` stays as it is for hybrids.
- Signed with `Attestation.signer()` (the Ed25519 attest key when the neighbourhood lists it, else the identity key); verified against the keys in the setup stream's neighbourhood (`nodeKeys` in the hybrid package already reads them).
- Checked in `ringNodes` and where an incoming entry's `$nodes` are taken, from a new build level: an entry from another node with no `ringSig`, or one that does not verify, is dropped (counts as no answer), never turned into a no vote.
- Live: territorial-order and faults suites at the new build, plus a measured cost per transaction with RSA and with Ed25519 attest keys.
