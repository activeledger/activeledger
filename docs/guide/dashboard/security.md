# What it can and cannot do

A plain-language account of what the dashboard protects, what each program is able to do, and what it does not cover. Read it before you give anyone an owner key.

!!! note "5.14.0 and 5.15.0"
    In 5.14.0 the agent can only read, and is reached through an SSH tunnel. The updater, passkeys, approvals and HTTPS came in 5.15.0; the parts about them below describe that release.

## What each program can do

| | The agent (`activeagent`) | The updater (`activeupdate`) |
|---|---|---|
| Runs as | `al-agent`, never root, no capabilities | The node's user, never root |
| Reads | The reduced public config, the owners file, the node's status and its stores on loopback (directly, or through the node's signed read-only store view), `/proc` for the node's processes, the end of the log | Its own config and state, the agent's passkey copy, the catalog |
| Writes | Its own folder (`agent/`): the audit log, from 5.15.0 the passkeys, and from the release after 5.25.0 the readings for the graphs | Its own state folder and the install folder |
| Can read the node's `.identity` or `config.json` | No. It refuses to start if it can | It runs as the node's user, so file permissions do not separate it from them |
| Can change the node | **No.** There is no route that writes to the node or the store | Only by installing a release an approval named, then starting the node |
| Can run what it is sent | No | Only a release listed in the signed catalog, checked by hash |

### What the agent will not do

- It has no write, delete or bulk route to the node or its stores. The Explorer is read only by construction, not just hidden buttons.
- It cannot open a shell or run bytes: it has no such feature.
- It never reads the secrets: the node's key, `security.adminToken`, the credentials in `db.url`, or volatile documents (unless you set `exposeVolatile`).
- It only listens on loopback, or a private address when you allow it.
- It does not answer a request from a browser page on any other origin, or with a `Host` it does not know.
- It refuses to start if it could write its own config, the owners file or any folder above it, so it cannot add an owner key to `owners.json`. (From 5.15.0 it does write its own `passkeys.json`, for passkey owners it enrolls through a claim or an approved invite.)

### What the updater checks itself

The updater does not take the agent's word for anything. For each update it checks, on its own:

- the catalog's signatures against its own pinned signers, its freshness, and that its sequence never goes down;
- the release's hash and integrity before it opens the file, and the list of files inside it;
- every owner's passkey assertion again, against the credentials pinned in its own root-owned config, with the node, action, component, version, target and hash all bound into what each owner signed;
- the expiry, the cancel window, single use, the action window and the owner threshold;
- the node's health afterwards, from the node's own process.

So whatever the agent or a page says, the updater will install only a release the catalog signers signed, and only on an approval from credentials pinned in its own config.

One limit: the passkey prompt on a phone or tablet does not show what is being approved. The page shows the component, version, target and hash before you approve, so **check them there**. A browser or phone that an owner has lost control of could show one thing and ask for approval of another within the approval's five minutes. The signers' guarantee holds in every case: nothing that is not in the signed catalog is ever installed. Which of the signed releases is installed, and when, is what the owners' attention and a two-owner threshold protect.

## The audit log

`agent/audit.jsonl` is an append-only file written by the agent alone. Each line carries a sequence number, the time, the owner's label and key hash, the action, the path, the result, the hash of the line before it (`prev`) and its own hash. Change or remove a line in the middle and every hash after it stops matching.

What is written:

- each owner's first read of each route in an hour (with its result); every unknown path counts as one route, `(unknown)`;
- every `volatile.read`, every `entry.copy`, and one `live.watch` for each viewing session;
- every refusal, limited so a flood cannot fill the disk, but never so that a flood hides what matters. A failed sign-in or request that names one of your owners or pinned keys has an allowance of its own that nothing else can use: the first of each kind in an hour, and the first few from each address, are written in full. Anything else from someone not signed in is written in full the first time each kind is seen in an hour, and the first time from each address, up to a limit for each kind on its own. Everything else is counted: for each minute in which something was not written in full, one `refused.summary` entry gives the exact number for each kind, the largest sources, and the most recent addresses and keys seen. So you still see that a flood happened, how big it was and where from, and a real owner's failure is never lost in it;
- owner changes (`owner.add`, `owner.remove`, and `owner.confirm` when the host confirms an invited owner), written by the agent when it sees the file change;
- at each start, a `start` entry with the result of a full check;
- from 5.15.0: sign-ins and failures, session ends, each approval grant with the passkey assertion that made it, cancels, window refusals, break-glass use, and each step the updater reports (`update.step`).

A refusal records a key hash only when that key is pinned on this node. A request naming any other key is recorded as `claimed: "unpinned"`.

### Verify it

On the host:

```bash
sudo -u al-agent activeagent audit-verify --config /etc/activeledger/agent.json
```

```json
{"ok":true,"count":2,"head":{"seq":2,"hash":"aa654966..."},"first":"5a3c0432...","breaks":[]}
```

A changed line shows where it breaks, and the command exits 1:

```json
{"ok":false,"count":2,"head":{...},"first":"5a3c0432...","breaks":[{"file":"audit.jsonl","line":2,"seq":2,"reason":"hash does not match the entry"}]}
```

It checks every segment and exits 0 when the chain is intact, 1 when it is not. The agent also checks at each start and every hour, and the page checks what was added since it last looked.

When the chain is broken:

- the page shows a warning at the top;
- volatile reads are refused;
- (5.15.0) no approval can be made or applied (HTTP 423).

Check the node, find where the chain breaks in the audit table, and decide what happened. Only the host operator can put it right.

### What the chain cannot show

A hash chain proves lines were not changed in the middle. It cannot show that lines were **cut off the end**. So the page keeps the last head it saw (`{first, seq, hash}`) in the browser. If the head goes backwards or changes, or the log starts from a different first entry, the page warns and stays warned until you press **Acknowledge**. A browser that has never seen the log has nothing to compare it with.

### Size and keeping it

At 4 MiB the file is renamed to `audit.jsonl.<last sequence, 12 digits>` and a new one starts, carrying on the chain. Keep old segments: a missing one shows as a break. Nothing deletes them for you. You can move sealed segments that `audit-verify` checks clean and that are older than your retention period to an archive outside `agent/`. Record the hash of the last entry you moved, which is the `prev` of the first entry you kept, with the archive. The next start check will report a break at the first kept segment, and that recorded hash explains it. No command does this for you, and none is being built (`activeagent audit-prune` is not planned): archive with the host's own tools after `audit-verify`.

The entries anyone can cause without signing in, and those naming one key, are bounded by day too. What is written in full: first entries (the first of each reason in the hour, for a key or naming none, and a key's first in each minute); and, for an entry naming an owner or key, up to 3 from one address for that key in the hour and 60 for the key in the hour; for any other, the first from each address for a reason, up to 60 an hour for one reason, 30 a minute and 250 an hour for all reasons together. Detailed entries are then counted at 1 KiB each against one cap of 8 MiB a UTC day for each of two pools, one for entries naming an owner or key and one for the rest, so neither uses up the other. A quarter of each pool (2 MiB) is kept for first entries: other entries stop at three quarters, so a flood that fills its pool early in the day still leaves a real owner's first failure in each minute, and the first of each new reason, written for the rest of the day. Past a cap an entry is only counted (`overCeiling`); when a cap first stops an entry in an hour, an `audit.ceiling` entry is written at once with the largest sources, and the minute's `refused.summary` (the counts, the 20 largest sources, the 20 most recent addresses and keys) is still written. Known limits: one reason flooded from many addresses can use up the 30 a minute and 250 an hour shared by entries naming no key, so other reasons' extra per-address entries are not written in that time; their first entry in the hour, a key's first failure in each minute, and the minute summary (exact counts, recent addresses and keys) are still written. An attacker naming several pinned keys every minute can use up the reserve too (each key's firsts are at most 1440 a day), after which only the summaries are written that day. Worst case from such traffic: 16 MiB of detailed entries (two pools), 1440 minute summaries of at most about 13 KB (about 18 MB) and 24 `audit.ceiling` entries of about 2 KB: about 35 MB a day. When the segments and current file together pass `auditWarnBytes` (256 MiB), an `audit.size` warning entry is written once a day and `/o/status` and `/o/audit` carry `auditSize` with `over: true`.

## Backups and change rules

The agent makes no changes. Of the actions that do, the updater is the only one built. The rules it follows:

- **Backup first.** Before the node is touched, it records what runs. The last `backupsKeep` (10) are kept, in the updater's state folder, which the agent cannot write. Release folders are under `installRoot`.
- **Nothing changes unless it was approved.** Each approval is for one component, version and hash, works once, and lives five minutes.
- **A health gate decides.** A release that does not come up is switched back automatically, and the outcome is in the log either way.
- **Every step is recorded**, in the updater's own hash-chained log, and in the agent's audit log.
- **One run at a time**, and, if you set a roll, only in this node's time slot.

Other changes the design describes (pause, restart, a build raise from the dashboard) are not built: do those on the host.

The node's config is changed on the host by the node's own user, by hand or with [`activeledger config`](../operate/configuration.md#change-the-config-from-a-file) (from 5.19.0). That command:

- runs as the node's user and refuses to run as root;
- takes a file of named operations and refuses anything else: keys, `security`, `db`, `build`, `remote`, the dashboard's own settings and the rest are never changed by it on a running node;
- checks the whole config, shows what differs, asks for `yes`, and keeps the last ten configs to go back to.

The installer uses it once, to set up a new node. It never writes `config.json` itself. The agent still cannot read or write `config.json`, and nothing the agent writes is run.

### Changes proposed in the dashboard

*From 5.19.0.* Owners can [propose and approve](neighbours.md) a change to the nodes or to `debug`, `autostart.restore` and `catchUp`. The agent puts the change and its approvals in a shared folder, as data. When a person runs `activeledger config apply <id>`, that command:

- takes who may approve, how many are needed and when from `/etc/activeledger/config-policy.json`, which only root can write, and refuses to go on if anyone else can;
- checks each passkey signature again, over this change, this node and this config, and refuses an approval that is used, older than 24 hours, or for another config;
- keeps its own record of which approvals it saw, used and found withdrawn, so a change to the nodes can be cancelled for at least 60 seconds after the command first sees it, whatever times the agent gives;
- allows only the operations and settings named above.

What is left to people:

- **Read what the command shows before you type `yes`.** The dashboard's page comes from the agent. If someone else controls the agent, the page can describe a change wrongly while an owner signs it. The command prints what the signed change does to the config on this host, so compare that with what the owners meant to approve.
- **Do not rely on a cancellation in the dashboard alone.** A controlled agent can keep an owner's cancellation from the host for as long as the approval lives, up to 24 hours. To be sure that a change is not applied, tell the person who runs the command.
- Compare each new node's key hash with its owner by another channel, and confirm a passkey with its owner before you pin it. Removing an owner or a role in the dashboard does not unpin the passkey: remove its line from `config-policy.json` as well.

An owner with `config` sees the other nodes' addresses; each session's first look is in the audit log, and the audit log itself holds counts and hashes, never an address.

## Keeping volatile data off the dashboard

Volatile data is what a stream keeps outside the ledger's consensus, in `<stream>:volatile` documents. A node can hold data there that must never be seen from elsewhere. `dashboard.exposeVolatile` in the **node's** `config.json` is the one setting that decides whether the dashboard may show it. It is off by default, and the agent's own config has no setting that turns it on.

**With it off (the default), volatile data is blocked, not masked.** None of these return a volatile document, its values or its id:

| Dashboard path | With `exposeVolatile` off |
|---|---|
| Explorer: a page of a database (`_all_docs`, with or without documents, any range, either direction) | Volatile rows are left out and not counted (a count for a narrow range would say whether a volatile document exists), and the page is filled from the rows after them, so it is the same whether or not a volatile document is in the range. Filling reads at most 1000 rows for one page. In direct mode the store's own `total_rows` and `offset` for the range are dropped too |
| Explorer: one document | A volatile id, in any case or encoding, is refused with 403 before the store is asked |
| Explorer: search, by id or by range | As the two rows above: a range naming volatile data is refused, and a range that covers it comes back without it |
| Explorer: the list of databases, and each database's size | Only the node's three databases. Sizes are totals that include volatile documents, as bare numbers |
| Live | In node mode, a row that names volatile data anywhere (its id, an event's name, contract or phase, a resend target, a stream a commit wrote) is not sent by the node, and not counted. This is decided on the whole text before anything is cut; a commit with a stream name too long to keep, or a row too large to read (over 64 KiB), is kept back too. In direct mode the agent blocks the same rows by the same check: nothing is shown in their place and they are not counted. Event data is never sent in either mode |
| The audit log, and `/o/audit` | A refused request is logged with each part of its path that names volatile data replaced by `[blocked]`. No values are ever logged |
| Status, graphs, locks, sync, logs, config, connections, transactions, owners, updates, entry | Counts and settings only. None of them carries a document, an id from the store, or a log line |
| Error messages | They name the setting or the reason, never an id or a value from the store |

Nothing on the dashboard downloads or exports documents (a [config report](using.md#compare-the-config-with-another-node) has settings only), and there is no history or diff view, so there is nothing else to block.

**Who enforces it** depends on how the agent reads the store:

- **Node mode** (`"storage": { "mode": "node" }`): the node does. Its store view checks the node's own `dashboard.exposeVolatile` on every request and does not send volatile documents, rows or Live rows to the agent at all. An agent that is misconfigured, or not to be trusted, still cannot get them through the view, whatever its copy of the public config says. The agent filters again, as a second line.
- **Direct mode** (the default): the agent does. It reads the store's own port, which has no authentication, so anything that can run as the agent's user can read volatile documents from the store directly. For a node whose volatile data must never be seen remotely, fence the store to the node's user and use node mode (see [Reading the store through the node](enable.md#reading-the-store-through-the-node)).

**At start** the node logs `Dashboard: volatile data is blocked from the dashboard` (or `is exposed to the dashboard's owners`), and again on every reload. The agent logs `volatile data: blocked; the node keeps it back` (node mode), `volatile data: blocked by this agent` (direct mode) or `volatile data: exposed to owners`.

**Turning it on** (`"dashboard": { "exposeVolatile": true }` in the node's `config.json`, then restart or reload) lets every owner with the `read` role see every volatile document in the Explorer, and the volatile names in Live, from wherever they reach the dashboard. Each such read is written to the audit log as `volatile.read`. The agent still requires that the public config was written since the node started and that its audit chain is intact. Turn it on only for a node whose owners may see everything it holds.

**What it cannot see.** Volatile is a convention between a contract and the node. If a contract copies a volatile value into a stream's state, a transaction or an event's data, that copy is ledger data, not volatile, and the Explorer shows it like any other document. Keep sensitive values out of events and state in the contract itself; see [Writing a contract](../contracts/write.md).

## Known limits

These are things the dashboard does not do, or does only in part.

- **Roles limit what an owner can do, not what a view-only owner can see.** An owner with only `read` sees the node's status, the other nodes, counters, resources, public config, the logs summary (counts and times; no log line), the Explorer's documents with the redacted fields taken out, the Live feed, the approvals list and the whole audit log, which holds every owner's label and key hash and the client addresses of sign-ins and failed sign-ins (shown with their end hidden; in full only to owners with `owners`). Owners without `owners` get no entry hashes, so they rely on the agent's chain check and cannot verify the chain themselves. The entry and the hash of the node's identity key are not secrets either. Volatile data follows the node's own setting, the same for every owner. Give `read` only to people you would show all of that. See [Owners and permissions](owners.md#what-a-view-only-owner-sees).
- **Removing an approver needs the full threshold.** `owner.remove`, and taking `approve` away, need as many approvals as giving `approve` does, with the owner concerned counted, and always wait out the cancel window (at least 10 seconds), in which the other owners can cancel it; the owner concerned cannot cancel it on that ground. When an approver is lost and the rest cannot reach that number, the removal is made on the host. A change that would leave fewer approvers than an owner change needs is refused from the dashboard. See [Thresholds](owners.md#thresholds).
- **Going back to an older agent loses the new roles.** An older agent rewrites `passkeys.json` without them; coming forward again maps roles as for any older file, which can give an owner who had `approve` without `owners` every role. Keep a copy of `passkeys.json` from before going back. See [Existing owners keep what they had](owners.md#existing-owners-keep-what-they-had).
- **Invites live in memory.** An invite code works once and until its time (at most 24 hours); the agent keeps only its sha256. Restarting the agent ends every open invite, as it ends sessions and open approvals.

- **A key kept in a browser** is as safe as that browser's profile on that device. 5.14.0 has only these keys and the SSH tunnel; 5.15.0 adds passkeys and HTTPS.
- **The local CA** (5.15.0, the quick start for HTTPS) is trusted on each device you install it on, for this node's names only (name constraints). A client that ignores name constraints would trust it for any name, so keep `agent/tls/ca.key` secret; if it may have leaked, run `activeagent tls-rotate-ca` and replace the CA on every device. Verify the CA's fingerprint against `activeagent tls-info` before you trust it, however the file reached the device. The install steps for iPad, iPhone and Android have not been tried on a real device. See [What the local CA can and cannot sign](remote.md#what-the-local-ca-can-and-cannot-sign).
- **A self-signed certificate is for a network you control only** (5.15.0). On a LAN or your own VPN, compare the certificate in the browser's own details with `activeagent tls-info` on the host, on first visit and after each change. On any address others can reach, do not use it: someone on the network path can present their own certificate, the browser warns the same way, and the fingerprint shown on the page comes from whoever answered, so it proves nothing. An intercepted session could then turn your passkey tap on an approval, such as an `owner.invite`, to its own ends. Use `"local-ca"` with the CA installed on the device, or `"files"` with a public certificate. Passkeys on iPad and iPhone Safari with a self-signed certificate have not been tested. See [What "self-signed" means here](remote.md#what-self-signed-means-here).
- **The agent's TLS keys are on the host**, in `agent/tls/` (the server key, and the local CA's key with `caKey: "keep"`) or the key file you supply. Root, and the `al-agent` user, can read them.
- **The sign-in code has had one independent review**, of the whole agent: passkey sign-in, sessions, approvals and their thresholds, the updater's own checks, the limits and the audit log. It found no way from the network past sign-in or an approval threshold, and judged the agent acceptable on a reachable address only with `allowFrom` (or a firewall or front proxy) limiting who can connect. Its open points are the limits below: what someone with the agent user's access can do, and what the floods section cannot promise. One review is not a proof; keep `allowFrom` on any address others can reach. See [Reaching it from another device](remote.md).
- **Whoever can write as the agent's user can make an owner.** `agent/passkeys.json`, the audit log and the checkpoint beside it (`audit.jsonl.verified`) are all files the agent's user (`al-agent`) can write. Someone with that access, or code running inside the agent, can add a passkey owner with `approve`, set its `confirmedAt` so it counts as another person, and rewrite the whole audit log with a hash chain that checks: the chain has no key, and the checkpoint is on the same host. The only copy off the host is the audit head a signed-in page keeps, which notices a log that went backwards or started again, not one rewritten consistently from before that head. What makes an inserted owner stand out: its `owner.add` entry says `found in file, no enrolment` (an owner enrolled through a claim or an invite says `enrolled (claim)` or `enrolled (invite <id>)`), and it has no `claim.used` or approved `owner.invite` before it. Keep the agent's user to the agent alone, and before you pin a passkey in the updater compare it with the log (see [Pinning approvers](updates.md#pin-who-may-approve)).
- **Sign-in failures can lock out a shared address for an hour.** After 20 failed sign-ins, claims or invites from one address (an IPv6 client by its /64) in an hour, that address is refused until the hour ends. Behind a shared NAT one person's failures, or an attacker's, lock everyone behind it out. Restarting the agent clears the count; there is no command for it.
- **The host operator is trusted.** Anyone who is root on the host can read everything, change any file, and stop any of these programs. File permissions and separate users protect the node from the agent, not from root.
- **Volatile data.** `exposeVolatile` lets owners see it; off, it is blocked. In direct mode the agent enforces that, in node mode the node does. A contract's developer decides what is volatile. See [Keeping volatile data off the dashboard](#keeping-volatile-data-off-the-dashboard).
- **Ledger data on a dashboard is your decision.** The Explorer shows owners the ledger's documents, read directly or through the node's store view (`dashboard.storeView`). A dashboard reached from the internet puts them one sign-in away from anyone with an owner key. Decide that as the operator, limit who can connect (`allowFrom`), and give the `read` role only to people who may see the data.
- **The node's store view adds a route to the node's API.** It answers only loopback requests signed with `owner/storeview.key`, is off unless `dashboard.storeView` is `true`, only reads, and refuses requests that came through a proxy. It returns documents as stored; redaction is done by the agent. So the key file is an owner credential: anyone who can read it (the node's user, the file's group, root) can read the node's three databases through the view, as they could the store's port before. Keep its group to the agent's user alone (see `dashboard.storeViewGroup`), and delete it and reload the node to change it. One independent review found it safe to ship off by default; the changes it asked for before turning it on for a node reachable from the internet are made. The design is in the repository at `docs/design/2026-12-22-node-store-view.md`.
- **The updater on a port.** If you run the updater on a loopback port, not the Unix socket, it authenticates the agent with a shared secret, but the agent does not authenticate the updater. Use the Unix socket.
- **The audit log's tail.** See above.
- **Partly built.** The design describes a signed operator profile that can limit the explorer's databases and fields. No release reads it yet: the databases and the fields left out are fixed as described in [Using the dashboard](using.md#explorer). A check that warns when a component in `firstInstall` already has an install on record is not built, so remove the id yourself.
- **A node name you set is shown before signing in** (from the release after 5.20.2). The sign-in page and `GET /o/auth/state` give the `name` in `agent.json` to anyone who can connect, so choose one you do not mind showing. Without one they give no name: the host's name is only for signed-in owners.
- **The config's matching code and report are made to be shared** (from the release after 5.20.2). A code is made only of settings the page also shows. No secret, address or hash of an address is in either. A report does show how the node's security settings are set, so send it only to administrators of the same network. See [Compare the config with another node](using.md#compare-the-config-with-another-node).
- **Requests signed in the older style.** `acceptSignatureV1` (default `false`) accepts signatures that are not bound to one agent. Leave it off. The agent warns at start when it is on.

## Floods

**What these limits can and cannot do.** Against a flood, including one from many addresses, the agent keeps owners already signed in, known addresses and loopback working, keeps its memory, disk and CPU bounded, and records what it can (in full up to its budgets, then in summaries). It cannot promise that a brand-new address can sign in during a large distributed attack: new addresses share budgets with the attackers. Nor can it keep a place for a signed-in owner's new connection once a distributed source fills the general connection pool: connections already open keep working, and loopback and trusted proxies have places of their own. **For a node reachable from the internet, `allowFrom`, or a front proxy or firewall that limits who can connect, is required; these limits are a backstop behind it.** An agent that listens off loopback with `allowFrom` unset says so at start (a `WARNING` on stderr and a `listen.exposed` entry in the audit log) and on the Status page (an **Access** tile, and `exposedWithoutAllowFrom` in `/o/status`).

Live viewer places are node-wide: 8 in all, 2 for one owner key. They are taken only by signed-in owners, so a stranger cannot fill them, but owners behind one NAT or carrier-grade NAT share the per-address limits (connections, request rate, sign-in attempts) with everyone else behind that address, and a busy shared address can slow them. Twenty failed sign-ins from one address in an hour lock that address out until the hour ends, for everyone behind it; restarting the agent clears it. For a node reachable from the internet, use `allowFrom` or a front proxy or firewall to limit who can connect.
