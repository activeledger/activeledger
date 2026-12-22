# Certificate verification for node, hybrid and CLI https requests

Status: design only. Nothing here is in the tree yet.

## Where things are now

`packages/utilities/src/request.ts` sets one undici `Agent` as the process-wide dispatcher (`setGlobalDispatcher(new Agent(DISPATCHER_OPTIONS))`). Its `connect` options do not verify certificates (`rejectUnauthorized: false`). Every https request that goes through undici in a node, a hybrid or the CLI uses it:

- node to node: `ActiveRequest` to neighbours (status, hello, votes, commits, catch-up, restore);
- hybrid to supernode: `packages/hybrid/src/http-upstream.ts` (`fetch`, which reads the same registered global-dispatcher symbol; to be confirmed per Node release before relying on it);
- the CLI talking to a node (`activeledger hybrid ...`, `reload`, `audit`, project commands);
- contracts: the `HTTP` toolkit uses the global dispatcher unless the node sets `security.contractEgress.verifyTls`, in which case it uses a second, verifying `Agent` (`verifying()` in `request.ts`).

## Goal

Verify certificates on the global dispatcher for every https target that is not a contract's: neighbours, hybrid upstreams and the CLI. Contract HTTP keeps its own explicit switch, `security.contractEgress.verifyTls`, so a change to the global default never changes what a contract sees.

## Why contracts stay separate

A contract's result must be the same on every node. If contract requests followed the global default, a node that verifies and a node that does not could get different answers from the same `https` call (one fails the handshake, one reads a body), and vote differently on the same transaction. So:

- the contract path gets its own non-verifying `Agent`, made explicitly, and stops using `getGlobalDispatcher()`;
- `verifyTls` keeps choosing between the two contract agents, exactly as today;
- only after that split does the global default change.

The split is the first change and is a no-op on its own: same options, a different object.

## What could break for honest users

- Neighbours on `https` with self-signed certificates, or certificates from a private CA the host does not trust. Common on test networks and private deployments.
- Neighbours reached by IP address, or by a name the certificate does not carry (a load balancer name, a Docker service name).
- Hybrids whose `upstream` is a supernode with a self-signed or private-CA certificate.
- The CLI run against `https://localhost:<port>` or an internal name.
- Expired certificates that nothing complained about until now.
- `fetch` in a Node release that does not share the registered dispatcher symbol would keep today's behaviour silently; the rollout must check which dispatcher each call actually used.

Plain `http` neighbours are not affected.

## Configuration needed first

Before anything verifies by default, an operator needs a way to keep each of the cases above working:

- `security.tls.ca`: extra CA certificates (PEM file paths) trusted for outgoing requests, added to Node's defaults.
- Per-peer settings on a `neighbourhood` entry and on the hybrid's `upstream`: `ca` (a CA for that peer only), `pin` (sha256 of the peer's public key, SPKI; accepted when it matches, whatever signed it), and `servername` (the name to check when the peer is reached by address).
- `security.tls.allowSelfSigned`: a list of hosts (`host:port`) still contacted without verification, each logged once at start as such. An empty list is the eventual default; there is no global "off".
- The CLI: `--ca <file>` and `--insecure` (per run, printed on stderr), and the same `security.tls` keys read from the node's `config.json` when the CLI uses it.

The dispatcher becomes a small router: undici's `Agent` takes `connect` options per origin through a custom `connect` function, so per-peer `ca`/`pin`/`servername` can be applied without one `Agent` per peer.

## Staged rollout

1. Release N: the contract agent split (no behaviour change), the new settings, and a check on every outgoing https connection that records whether it would verify. Nothing is refused. Each peer that would fail is logged once at start and once a day, naming the setting that would fix it (`ca`, `pin`, `servername` or `allowSelfSigned`), and shown in `/a/status` detail for loopback callers and on the dashboard.
2. Release N+1 (at least one release later): verify by default for neighbours, hybrid upstreams and the CLI. Peers in `allowSelfSigned` keep working, with the start-up notice. The upgrade guide lists the settings, and `activeledger` gives a command that prints, for each configured peer, whether it verifies and which setting it needs.
3. No build gate is needed for steps 1 and 2: whether a node verifies its connections changes which peers it can reach, not what any transaction commits to. A node that cannot reach a peer treats it as it treats one that is down today.

## Contract verification by default, later

Making `verifyTls` the default for contracts changes contract results, so it needs every node to switch at once:

- add a build level `B`; at `build >= B` the contract `HTTP` toolkit verifies unless the namespace's policy says `verifyTls: false` explicitly, and below `B` it behaves as today;
- `security.contractEgress.verifyTls` keeps working as an override in both directions, so an operator who already set it sees no change;
- `security.tls.ca` applies to contract requests too only from `B`, so trust is the same on every node that has the same configuration; nodes with different CA files can still disagree, which the upgrade notes must say, and the per-namespace policy is the place to pin a contract's own CA if that matters;
- the usual order applies: every node on the release first, then raise `build` on every node.

## Tests to write with each step

- the contract path uses its own agent and gives the same results with the global default changed;
- per-peer `ca`, `pin`, `servername` and `allowSelfSigned`, against a local https server with a self-signed certificate;
- step 1 logs the would-fail peers and refuses nothing;
- step 2 refuses an unverified neighbour and still reaches one in `allowSelfSigned`;
- the CLI `--ca` and `--insecure` flags.
