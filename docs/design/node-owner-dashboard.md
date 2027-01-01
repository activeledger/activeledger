# Node-owner dashboard: design

Status: draft for review. Nothing is built yet. Based on master at 5.13.1.

## Why

An operator may want independent parties to own and run nodes, including people who never use a shell. Those owners need to watch, browse and update their node from a browser, often on a tablet. This design adds four parts to Activeledger, all generic:

- a local agent;
- a read-only view of the explorer;
- a separate signed updater;
- a dashboard.

Activeledger builds the platform (agent, updater, explorer view, UI) for any operator (R13). Anything specific to one operator comes only as data in a small signed `profile.json`, pinned by the owner at install, and as optional components declared there. There are no operator forks of the platform.

## Goals and non-goals

Goals:

- **Install, watch and update without Linux knowledge (R1).** An owner manages the node entirely from the dashboard, and the dashboard is designed for tablets and touch first (R11).
- **One key per person (R2).** No credential is shared. Every action records who took it.
- **Releases are trusted only through pinned signers (R3).** A checksum proves integrity only; it does not make a release trusted (R12).
- **Nothing in the dashboard can read secrets (R4).** It cannot read key material, open a shell or run bytes that have not been checked.
- **Updates follow a gate (R5).** Each update runs preflight, apply, a committed test transaction, a check that stores agree, and a check for a clean log, and rolls back on failure. This covers every component: the engine, the restore service, and any extra the operator declares (a gateway image next to the node, say). Raising `build` is a separate approval (R6).
- **Config drift is shown read-only (R7).** Linux and Docker are supported first (R8).
- **Plain language and accessibility (R9).** The dashboard meets WCAG 2.2 AA.
- **Local access by default; direct remote access over HTTPS only when the owner turns it on, with no third party in between (R10).**
- **Volatile data stays hidden.** It is shown only if a flag in the agent's own config turns it on.

Non-goals:

- managing a fleet;
- editing ledger data, contracts or config (the CLI stays for that);
- a shell or a file browser;
- hosting catalogs;
- Windows or macOS hosts outside Docker.

## Threat model

Each item is something the design must guarantee.

- **Network callers.** The agent and updater listen on loopback. Remote callers reach the agent only through the TLS-terminating reverse proxy, when the owner has turned it on (see "Auth for phone and tablet use"). A request not signed by an owner key pinned on this node gets a 401 and nothing more.
- **Captured requests.** A signature covers method, Host, path, query, body hash, key and timestamp. It is valid for 60 seconds and accepted once.
- **Other local users.** Secrets are protected by file permissions and separate system users, not by the agent's own code.
  - The secrets are `.identity`, the attest keys, `security.adminToken`, the credentials in `db.url`, `:volatile` documents and anything in the profile's `extraSecrets`.
  - The agent reads none of them.
- **A hijacked session.** Read routes change nothing. A change needs its own signed approval, bound to component, version and hash. It expires in minutes, works once and is rate-limited.
- **Hostile mirrors and stale catalogs.**
  - A release is trusted only through pinned signers, a hash match, and a catalog that is fresh and has a monotonic sequence.
  - Only HTTPS, with a size limit.
  - No version below the pinned minimum.
  - Bytes that have not been verified are never run.
- **A bad release.** Rollback is automatic. Data changes that cannot be undone are declared in advance, and automatic rollback is refused for them.
- **A disputed action.** A hash-chained, append-only audit log keeps the signed approval itself.

## Architecture

```
tablet or browser: dashboard, owner key (WebCrypto or passkey)
  | HTTPS on a private interface (or loopback); every request signed
activeagent   own user, read-only
  |- node: /a/status, /a/locks, /a/hybrid/status|list|feeds (read token)
  |- store: allow-listed read proxy (explorer view)
  |- host: /proc, statfs, log source, node's public config
  '- audit log
activeupdate  own user or host unit
  '- verify catalog and artifact; handlers: node (built in), other components (from the profile)
```

### Packages

- **`packages/agent`** (`@activeledger/activeagent`, bin `activeagent`): the server, auth, collectors, reports, proxy and audit log. The UI sits in `src/ui/` as static files with no framework, as the explorer has.
- **`packages/updater`** (`@activeledger/activeupdate`, bin `activeupdate`): depends only on crypto, options and logger, so an artifact it installs cannot replace the code that verifies it.
- **Shared code:** canonical JSON and the profile and catalog checks go in `packages/crypto`; the approval and catalog types go in `packages/definitions`.
- **Small node changes,** in `packages/network` and `packages/activeledger`:
  - a read token;
  - a redacted public config file;
  - transaction counters;
  - optionally, a log file sink.
- **Install:** `activeledger owner install`, plus a Compose file.

### What is reused

- Signing and verifying with `ActiveCrypto.signBoundRequest` / `verifyBoundRequest` (`packages/crypto/src/crypto/attest.ts:141`, `:152`). The replay check copies `HybridApi.authenticate`: a once-only map keyed `key:timestamp`, with a 60-second window (`packages/network/src/network/hybridApi.ts`).
- `GET /a/status` with the admin token: neighbours with their version and build, quorum, pending, uptime. Hybrid admin routes are at `packages/network/src/network/host.ts:3327`.
- The explorer, `packages/storage/src/explorer/index.html`:
  - one static page with no dependencies;
  - all requests go through one fetch wrapper (line 176);
  - consensus data is already identified (`tier()`, lines 477 and 537).
- The `activeledger stats` process figures, and `tests/network/rolling-upgrade.ts` as the update procedure.

## Auth, keys and tablets

- **Pinned owners.** Owners are listed in `owner/owners.json` (read only to the agent) as `{label, keyHash, type, publicPem, roles: read|approve}`.
  - Only the updater writes it, and only through a signed `owner.add` / `owner.remove` approval from an existing `approve` key.
  - The first key is enrolled at install. A tablet-only owner can add a new device or replace one from the dashboard while at least one `approve` key remains.
  - Re-enrolment when no owner remains needs a one-time install code read at the node itself (printed by `activeledger owner install` or a new `activeagent enrol-code` run at the node). Without that code no key can be enrolled.
- **Owner key.** The dashboard creates a non-extractable Ed25519 key in WebCrypto (P-256 as fallback), stored in IndexedDB.
  - Enrolment shows a short code to compare with the code the install step prints.
  - WebCrypto needs a secure context, so any address other than loopback is HTTPS.
- **Mobile Safari** can clear storage for sites not used recently; a Home Screen web app keeps it. Enrolment can be repeated, and an old key is removed at the node.
- **Request headers:** `x-owner-key`, `x-owner-timestamp`, `x-owner-request-signature`, signing the same text as the hybrid request signature. Timestamps from before the agent started are refused, and clock skew is shown.
- **Approval:** a separate signed object.
  ```json
  {"action":"update","node":"<identity hash>","component":"node","version":"5.14.0",
   "target":"linux-x64-node22","sha256":"…","catalogSeq":42,
   "notBefore":1766300000,"expires":1766300300,"nonce":"…"}
  ```
  - `target` is the platform and architecture, or the image name, exactly as in the signed catalog entry. An approval whose target differs from the staged entry is refused.
  - The updater checks it itself against `owners.json`.
  - It is valid for 5 minutes at most.
  - The nonce is stored and works only once.
  - A `catalogSeq` below the stored sequence is refused.
  - The rate is limited by the profile.
  - It is signed only after a confirmation screen showing what changes, the risk, how to undo it, and the hash.
  - **One approval runs the whole roll gate with no further taps.** Rollback needs no approval either.
- **Read token.** Decision: add `security.readToken`. It covers the detailed `/a/status` and `/a/locks` and the read-only hybrid routes, but never ban, tier or reload, so the agent never holds `adminToken`. Recommended.
- **Reaching the dashboard (R10, R11).** The agent binds to `127.0.0.1`. Remote use is direct HTTPS to the node's host through a standard TLS-terminating reverse proxy, opt-in and off by default, with passkey login (see "Auth for phone and tablet use"). No third party (VPN provider, tunnel service or relay) sits between the owner and the node.
- **Decision: tablet authentication.**
  - Option 1, passkeys (WebAuthn): they survive storage clearing and use the device's secure hardware, but the signature format differs from the hybrid one.
  - Option 2, a pinned WebCrypto key: the same scheme as everything else, but lost if Safari clears storage.
  - Recommended: the pinned key in slice 4, with passkeys as an added key type later.
- **Decision: PWA or not.** A Home Screen web app (manifest, no offline data) keeps the key's storage and feels like an app. A service worker adds caching that has to be invalidated on every agent upgrade. Recommended: a manifest without a caching service worker.

## Volatile data

- **Hidden by default.** The proxy refuses any path, id, `_find` selector or field list that contains `volatile` in any case or encoding, using the rule the contract storage guard uses. Reports show `:volatile` only as counts.
- **Opt-in flag.** `"dashboard": {"exposeVolatile": false}` lives in the node's own `config.json` and reaches the agent through the public config file the node writes. It is documented in the operate guide.
  - It can be set only at the node, never through the API or the profile.
  - When it is on, each read is audited and every screen shows a banner.
- **Profile `volatile.forbid`.** The profile may set `volatile.forbid: true` for a whole network. The agent then refuses volatile reads even when the local flag is on. The profile can forbid volatile reads but can never turn them on.

## Stats and reports

Reports are summaries. Raw ledger data appears only in the explorer view.

| View | Content | Source |
|---|---|---|
| Overview | Up or down, version, build, chain id, role, home, quorum, skew, one status sentence | `/a/status`, public config |
| Role | Supernode or plain node; hybrids on; leader or territorial setting; hybrid tier counts | config, `/a/hybrid/status` |
| Connections | Neighbours (home, reason, version, build, last seen); hybrids registered; open, paused and closed feeds | `/a/status`, `/a/hybrid/*` |
| Transactions | Committed and failed per minute (sparkline over 1 hour and 24 hours); outcomes by code; top failure reasons; pending | new counters in the detailed `/a/status` |
| Sync | Catch-up and SPI activity, locks, waiting streams | `/a/locks`, log summary |
| Store | Reachable, size and document count per database, last compact or backup | store info, cached |
| Resources | CPU, RSS, free memory and disk, load | `/proc`, `statfs` |
| Config | Redacted config, fingerprint, drift per profile field | public config file |
| Logs | Counts by level, top repeated messages, last WARN or worse | log source |
| Reports | Daily and weekly summaries, CSV or JSON export | agent `reports/` |

- **Transaction counters.** Decision: add a 60-slot per-minute ring of committed and failed transactions, with counts by code, to the detailed `/a/status`. This costs a few integer increments per transaction. Counting log lines instead is fragile.
- **Load on the node.**
  - Node routes are polled at most every 5 seconds, with one shared cache.
  - Store info is cached for 5 minutes, because `data_size` walks folders.
  - Explorer pages are capped at 200 documents, and no whole-database scans are made.
  - Host figures never touch the node.
- **Config.**
  - The node writes `owner/config.public.json` (mode 0640, group `al-agent`) at start and on reload.
  - It contains only allow-listed fields, plus a fingerprint: the sha256 of the canonical JSON of the profile's `driftFields`, each already reduced as below.
  - The agent never opens `config.json`.
- **Drift fields are reduced, never raw.** Each entry in `driftFields` is `{path, as}`. `as` is one of:
  - `value`: a scalar (number, boolean, short enum string) as is;
  - `present`: `true` or `false`;
  - `booleans`: the boolean children of an object, by name;
  - `keys`: the sorted key names of an object; Not used on an address-named path (shown as `[not shown]`).
  - `sorted-names`: a sorted list of short names (never hosts or keys);
  - `length`, `count`: a number;
  - `length+hash8`, `count+hash8`: the number plus the first 8 hex characters of the sha256 of the canonical JSON.

  Raw lists (neighbour hosts, allow lists, keys) are never shown or sent; only their length, count or 8-hex hash.
- **`driftCompare`.** `"all-nodes-identical"` compares the reduced fields across every node in the profile's `nodes` list, not only against `driftExpect`. A field that differs on any node is shown as drift on every node.
- **Logs.** The agent reads journald, Docker logs or a file, keeps a ring of 2,000 lines, and redacts anything that looks like a key or token. Decision: add a rotating file sink to the node, or rely on the supervisor's logs.

## Read-only explorer view

- **Build mode.** The explorer page is built a second time in a read-only mode with these removed:
  - Danger mode;
  - edit, delete and multi-select;
  - restore, compact, backup and prune.
- **Kept:** browsing, Ctrl+K go-to (plus a visible search box), history, the readable transaction, authorities, contracts, and page export.
- **Proxy.** The page is served under `/o/explorer`, and its fetch wrapper calls `/o/db/...`. That proxy mounts only:
  - `GET /_all_dbs`, `/<db>`, `/<db>/_all_docs` and `/<db>/<id>`;
  - `POST /<db>/_find`, with its `limit` capped.

  No write route or maintenance route exists in the proxy. The store port stays on loopback.

## Updates: node and other components

### Signed catalog

```json
{"catalog":"example-network/stable","seq":42,"issued_at":"2026-12-21T09:00:00Z",
 "expires_at":"2026-12-28T09:00:00Z","revokes":[{"component":"node","version":"5.13.9"}],
 "entries":[{"component":"node","version":"5.14.0","kind":"tarball","target":"linux-x64-node22",
   "valid_from":"2026-12-21T09:00:00Z","valid_until":"2027-03-21T09:00:00Z",
   "url":"https://…/activeledger-5.14.0-linux-x64-node22.tgz","sha256":"…","size":48211234,
   "minBuild":51300,"introducesBuild":51400,"minFrom":"5.13.1","dataChange":"none",
   "notes":"…","risk":"…","undo":"…","signatures":[{"signer":"r1","sig":"…"},{"signer":"r2","sig":"…"}]}],
 "signatures":[{"signer":"r1","sig":"…"},{"signer":"r2","sig":"…"}]}
```

Each entry is signed as rule 1 describes. The catalog is signed over its canonical JSON with every `signatures` field left out.

### Rules for accepting a release (R12)

All checks run in the updater, and the agent repeats them for display. The browser only shows the results and is never trusted to verify.


1. **Signatures.** Each entry carries its own signatures over `{component, version, target, sha256, valid_from, valid_until}`. The target is the platform and architecture, or the image name. One signature therefore binds version, target and hash together, and a link to a single entry can be checked on its own. The catalog's own signature, over `seq`, the dates and `revokes`, also verifies against release signers pinned in the profile, at its threshold or per role. A checksum alone never makes a release trusted.
2. **Hash.** The downloaded bytes' sha256 equals the `sha256` in the signed entry.
3. **URL checksum.** When a link carries a checksum (`…#sha256=<hex>`, or a query parameter), it must equal the signed entry's hash. A link whose checksum is not in a signed catalog is refused.
4. **Fresh catalog.** `issued_at` is not in the future (allowing for skew), and `expires_at` has not passed. A stale catalog is refused, and the dashboard says that the operator must publish a new one.
5. **Sequence only goes up.** `seq` must be at least the sequence stored locally, and the stored value is raised on acceptance. A catalog or approval with a lower sequence is refused (replay).
6. **No downgrade.** The release must be newer than the installed version and not below the pinned `minVersion` or `minBuild`. The single exception is "return to previous", which is a separate approval and only reaches the version recorded as previously installed.
7. **Valid and not revoked.** The current time is inside the entry's `valid_from`..`valid_until`, and the entry is not in the catalog's `revokes`.
8. **Transport and size.** HTTPS only. Redirects stay on HTTPS, on the catalog host or the profile's `allowHosts`. Downloads stream to staging, stop at `size`, and are capped by the profile.
9. **Nothing unverified runs.** Unpacking happens in-process after verification, with checks on paths and links. Handler commands come only from the signed profile, run as fixed arguments with no shell, with a timeout, as the component's user.

### Recovering from a bad catalog

- **Revoking a release.** A new catalog with a higher `seq` can list `revokes`. A revoked version is no longer offered. If it is installed, the dashboard offers "return to previous", which needs an approval.
- **"Return to previous" checks the build.** With `rollback.refuseIfBuildIncompatible` (default on), the updater refuses a previous release that cannot run at the node's current `build` (its catalog entry or recorded install has a highest supported build below it).
- **A bad catalog is replaced, never rolled back.** The operator publishes a corrected catalog with a higher `seq`. An older catalog is never re-accepted.
- **A wrong sequence.** If a catalog's sequence was set too high by mistake, only a new profile (signed by the profile signers' threshold and approved by an owner) can reset the stored sequence.
- Decision: is that reset allowed at all, or is the sequence permanent?
- Decision: freshness and revocation policy. Choose the default `expires_at` length (recommended 14 days) and per-entry validity (recommended 90 days). Choose whether an installed release that is later revoked only raises a warning or also blocks new approvals until it is replaced. Recommended: warn, and block only upgrades that go through it.

### How the link reaches the owner

The operator can send a link to a single entry. The owner opens it in the dashboard, which fetches the signed catalog and applies the rules above.

- Decision: delivery by message, QR code, or a deep link (`https://<dashboard>/#/release?url=…&sha256=…`). Recommended: a deep link, shown as a QR code for tablets. The link only selects a release; it is never trusted.

### Component handlers

The updater treats every component the same way. The engine (`node`) and the `restore` service have built-in handlers. Operator extras are declared in the signed profile. Each component has:

- its own signers;
- its own preflight and post-checks;
- a `rollbackTag`: the previous image tag or release folder kept for rollback;
- an `order` position.

An approval names one component. When several components are approved together, they run in the profile's `order`, each through the full gate, and the run stops at the first failure. Example:

```json
"components": {"gateway": {"order":2,"signers":"release","minVersion":"2.3.0","user":"al-gateway",
  "rollbackTag":"previous","post":["{dir}/bin/check","--post"],
  "install":"/opt/al-components/gateway",
  "preflight":["{dir}/bin/check","--preflight"],"apply":["{dir}/bin/apply"],
  "health":["{dir}/bin/check","--health"],"rollback":["{prev}/bin/apply"],
  "timeouts":{"apply":300,"health":120}}}
```

- Exit code 0 means success.
- The audit log keeps a digest of the output and its last 50 lines, after redaction.
- **Handlers never run as root.** Handlers switch a symlink, and the updater restarts the units listed in the profile.

#### Built-in `compose-image` handler

Most operator extras are a container image next to the node. For these the profile names `kind: "compose-image"` and the updater runs a built-in handler, so operators never ship scripts:

```json
"components": {"gateway": {"kind":"compose-image","order":2,"signers":"release:gateway",
  "image":"example/gateway","runTag":"local","rollbackTag":"pre-{entry.tagId}",
  "compose":{"projectDir":"<dir>","upArgs":["up","-d","--no-deps","--no-build"],
             "services":["gateway{node.index}"],
             "neverServices":["node{node.index}","restore{node.index}"]},
  "preStart":[{"service":"fence{node.index}","args":["up","-d","--no-deps","--no-build","--force-recreate"],
               "expectExit":0,"onFail":"leave-component-down"}],
  "health":{"inContainer":"gateway{node.index}","http":"http://localhost:8080/","expectStatus":200,
            "tries":30,"intervalSeconds":2,"requestTimeoutSeconds":5},
  "rollback":{"retag":"pre-{entry.tagId}","to":"local","then":"preStart+up+health"},
  "timeouts":{"preStart":60,"apply":300,"health":120}}}
```

- **Apply:** tag the running image as `pre-<n>` (the rollback tag), load and verify the new image, tag it as `runTag`, then run `up -d --no-deps --no-build` for the listed services only. These arguments are fixed by the handler; the profile cannot add others.
- **`preStart`** steps run first and must exit 0. If one fails, the component stays down and the run rolls back.
- **`neverServices`** can never be named by `services` or `preStart`, so the handler cannot restart the node or restore service.
- **Health** is an HTTP request made inside the container, with a fixed number of tries.
- **Rollback** retags `pre-<n>` as `runTag` and runs `preStart`, `up` and `health` again.
- Substitutions are limited to `{entry.*}`, `{node.index}`, `{fromVersionDigits}`, `{testTransaction.stream}`, `{dir}` and `{prev}`.

### Handler interface v0 (slice 3)

The updater drives every component through one helper protocol. The engine, the restore service, operator extras and `compose-image` components all use it; only the helper's built-in handlers differ.

- **Transport.** The updater writes one JSON request per line to the host-side helper's Unix socket (mode 0660, group `al-update`) and reads one JSON response per line. Requests are data: there are no shell strings and no free-form arguments. The helper maps `kind` and `phase` to argument arrays it holds itself, or to the commands the signed profile declares for that component, and runs them with no shell.
- **No root.** The helper and every handler it runs act as the component's own user. The updater and the agent are never given the container runtime socket; for `compose-image` the helper alone reaches the runtime (rootless where the host has it), through the fixed actions of the built-in handler. No request field names a socket, a path to run, or a user.
- **One phase per request.** The phases are `preflight`, `apply`, `health` and `rollback`, in that order; `rollback` follows a failed `apply` or `health`, and the updater sends it without a new approval.

Request:

```json
{"schemaVersion":0,"requestId":"5f0c…","phase":"apply",
 "component":{"id":"gateway","kind":"compose-image"},
 "currentVersion":"2.3.0","targetVersion":"2.4.0","target":"example/gateway",
 "sha256":"…","integrity":null,
 "entry":{"…":"the signed catalog entry or profile entry, exactly as verified, signatures included"},
 "approval":{"id":"ap_…","action":"update","component":"gateway","version":"2.4.0","target":"example/gateway","sha256":"…"},
 "nonce":"…","slot":{"start":"2026-12-22T09:20:00Z","end":"2026-12-22T09:40:00Z"},
 "deadline":"2026-12-22T09:25:00Z","artifact":{"path":"/var/lib/al-update/staged/…","size":48211234}}
```

- `kind` is `npm-package`, `external` or `compose-image`.
- `sha256` is the hash the owner approved; `integrity` is the npm `sha512-…` value for `npm-package` and `null` otherwise.
- `entry` is the signed catalog entry (engine, agent, restore) or the profile entry (`external`), so the helper repeats the signature and hash checks itself rather than trusting the updater.
- `approval` is bound to component, version, hash and target. The helper refuses a request whose `targetVersion`, `target` or `sha256` differ from the approval's, or whose `nonce` it has already used for another approval.
- `slot` is this node's roll slot; the helper refuses `preflight` and `apply` outside it (`OUTSIDE_SLOT`).
- `artifact.path` names the staged, verified file. The helper opens it read-only and checks its sha256 again before use.

Response:

```json
{"schemaVersion":0,"requestId":"5f0c…","phase":"apply","ok":true,"code":"OK",
 "result":{"from":"2.3.0","to":"2.4.0","already":false},
 "backup":{"sha256":"…","id":"bk_…"},
 "timings":{"startedAt":"2026-12-22T09:21:03.120Z","endedAt":"2026-12-22T09:21:41.402Z","ms":38282},
 "output":{"sha256":"…","tail":["last 50 lines, redacted"]}}
```

- `backup` is set by `apply` (the backup the change rules ask for, written before anything is touched) and by `rollback` (the backup it restored).
- `preflight` returns `result.checks`, a list of `{name, ok, detail}`; `health` returns `result.tries` and the last status seen; `rollback` returns `result.restored` (the version now running).

Error codes (`ok: false`):

| Code | Meaning | What the updater does |
|---|---|---|
| `SCHEMA_UNSUPPORTED` | `schemaVersion` not known to the helper | stops, nothing changed |
| `BAD_REQUEST` | a field missing or of the wrong type | stops, nothing changed |
| `NOT_APPROVED` | the approval does not match the request, or the nonce was used | stops, nothing changed |
| `SIGNATURE` | the entry's signatures do not verify against the pinned signers | stops, nothing changed |
| `HASH_MISMATCH` | the staged file's hash is not the approved hash | stops, nothing changed |
| `OUTSIDE_SLOT` | the request is outside this node's slot or action window | stops, nothing changed |
| `BUSY` | another request holds the helper's lock | retries after the slot check |
| `PRECONDITION` | a preflight check failed | stops, nothing changed |
| `APPLY_FAILED` | apply did not complete | `rollback` |
| `HEALTH_FAILED` | health did not pass within its tries | `rollback` |
| `TIMEOUT` | the phase ran past its timeout | `rollback` after `apply` or `health`; `HALTED` after `rollback` |
| `ROLLBACK_FAILED` | rollback did not restore the previous version | `HALTED` |
| `INTERNAL` | anything else | as `APPLY_FAILED` after `apply`, otherwise stops |

- **Idempotency.** The helper records the response for each `(approval.id, phase)` before it answers. A repeated request returns the recorded response and acts again only for `health`. An `apply` whose target is already running answers `OK` with `result.already: true`; a `rollback` with nothing to roll back answers `OK` with `result.restored` set to the running version. After a crash the updater resends the phase it last recorded; the helper's record decides whether it runs.
- **Timeouts.** Each phase has a timeout from the profile's `timeouts`, capped by the helper (preflight 120 s, apply 600 s, health 300 s, rollback 600 s). At the timeout the helper ends the handler's whole process group and answers `TIMEOUT`.
- **`schemaVersion`.** Requests and responses carry `schemaVersion`. The helper answers only the versions it knows; a new field in a later version is ignored by an older reader only when that version's notes say it may be.

### External components

An external component is software the operator adds next to the node that Activeledger does not build or sign. The platform trusts nothing about it beyond two things: the operator's pinned profile and the owner's approval of an exact hash.

- **Pinned per component.** The profile names the signer key or keys for each external component (`components.<id>.signers`), apart from the engine's release signers. A key pinned for one component signs nothing for another.
- **A profile change is itself signed and approved.** A new profile (new component, new signer, new link rule) must be signed by the threshold of the profile signers already pinned, and the owner approves it with a step-up approval; when the node's config asks for two owners for `profile.change`, two owners approve it.
- **Links.** The operator sends a link to a release of an external component. The platform fetches only a link the owner has approved, and only for the hash approved with it.
  - A link is a private, opaque value. It is never written to a log or audit entry in full; the audit entry records its host and the sha256 of the whole link.
  - HTTPS only; redirects stay on HTTPS and on the hosts the profile lists for that component.
  - The download stops at the profile's size cap for the component.
  - The sha256 of the bytes must equal the approved hash, or nothing is unpacked or run.
- **Signatures.** When the profile pins signers for the component, the release must carry a signature from them over `{component, version, target, sha256}`; when it pins none, the owner's approval of the exact hash is the only trust, and the confirmation screen says so in plain words.

### Engine and agent updates from npm

The engine and the agent are published to npm. The updater installs them by exact version and integrity from an Activeledger-signed catalog entry, never by a range or a tag.

- **Signed entry.** Each entry carries `version`, `target` (Node major and platform) and the npm `integrity` (`sha512-…`) of every package of the release, together with the sha256 of an `npm-shrinkwrap.json` that pins the whole dependency tree. Activeledger's release signers sign the entry; the operator's role signs as well when the profile's `componentRoles` ask for it.
- **Fetched by that hash.** The updater fetches each tarball, checks its `sha512` against the signed `integrity` before anything is unpacked, and installs from the verified tarballs and the signed shrinkwrap only, with install scripts off (`--ignore-scripts`) and no network fetch beyond the files already verified.
- **Published only when complete.** The catalog entry for a release is signed and published only after `npm view` shows every package of the release at that version with the integrity the release build recorded. A release that npm does not yet show in full is never offered.
- **Into a new folder.** The install goes into a new release folder; the switch is the atomic rename of the change rules, and the previous folder is kept for rollback.

### State machine

The state is fsynced before every step, and the updater resumes after a crash.

```
IDLE -> STAGED -> APPROVED -> PREFLIGHT -> STOPPING -> SWITCHED -> STARTING
     -> HEALTH -> TESTING -> AGREEING -> WATCHING -> DONE
failure from STOPPING to WATCHING -> ROLLING_BACK -> ROLLED_BACK
rollback fails -> HALTED (plain-language message, no further automatic step)
```

- **PREFLIGHT** (node):
  - this node is home and quorum is reached;
  - every neighbour is home, so no peer is out for its own update and losing this node keeps quorum;
  - **one at a time:** the profile's `roll.order` lists the nodes and `roll.slotMinutes` gives each a slot inside the window. The updater refuses to start outside this node's slot, so two owners cannot start in the same minute even when every neighbour is home;
  - **store agreement:** each stream in `preflight.storeAgreement.streams` has the same `_rev` and state on every node, read `reads` times (default 3), `intervalSeconds` apart (default 5);
  - disk, memory and the roll window meet the profile;
  - nothing has been pending for long.

  Then the components in `preflight.pauseComponents` are stopped (to free memory) and started again after WATCHING or after rollback. Other components run their own `preflight`.
- **SWITCHED.** The symlink is replaced atomically with a rename. On Docker, the Compose file gets the new image digest.
- **HEALTH.** The node is home again within `rejoinSeconds`, or the component's `health` passes.
- **TESTING** (node only). A test transaction commits.
  - Decision: onboard a fresh identity through the default `onboard` contract (no setup; leaves one stream per update), or use a canary contract named in the profile.
- **AGREEING.** The test stream, and every stream in `post.storeAgreement.streams`, has the same `_rev` and state through public `POST /a/stream` on every neighbour, read 3 times, 5 seconds apart.
- **WATCHING.** For `cleanLogMinutes`:
  - no `logFailPatterns` and no `logFailCodes` (matched as an error code field, not a substring), apart from `logIgnorePatterns`, and no rise in ERROR lines;
  - with `noRestartsOrOomKill`: the restart count of the node and of each paused component is unchanged, no process exited by crash, and no OOM kill was recorded.
- **Operator attestation** (`post.operatorAttestation`). Some post-checks need keys or access the node must not have (a funded transfer, an operator-side scanner). After the node-side checks pass, the updater waits for a short message signed by a key in `signers.attestation`, bound to the node identity hash, component, version, sha256 and the run's nonce. If none arrives before `timeoutMinutes`, the update rolls back. Owners never hold funded keys; the operator's tooling sends the message after its own checks pass.

### Build raise

Raising `build` is its own approval, never part of an update. It is allowed only when:

- every neighbour reports a version at or above the release that introduced the level;
- every component in `buildRaise.requires.components` is at or above the version named there (an extra that writes data may need a release that understands the new level first);
- this node is home, and it is this node's slot in `buildRaise.order`;
- the target is no higher than `introducesBuild`.

The updater, the only process that writes `build`, keeps a copy of the old config, restarts the node, and runs TESTING and AGREEING. It never lowers `build`, and the dashboard offers no way for an owner to lower it.

### Process

- On Linux, the updater runs under systemd as `al-update`. It cannot read `.identity`, which is mode 0600 and owned by the node user.
- **No container runtime socket.** Neither the agent nor the updater is ever given the container runtime socket. On container hosts the updater talks to a host unit that performs a fixed allow-list of actions (pull or load an image, tag, `up -d --no-deps --no-build` for named services, restart count and OOM state); it takes no free-form commands.
- **Unmanaged hosts.** The profile's `unmanaged` list names services the updater never updates, enters or writes to (confidential VMs, for example). The dashboard shows only their version.

### Never automatable by owners

The dashboard and updater never offer:

- contract deploys or contract changes;
- a build raise inside an update (it is always its own approval), or lowering `build`;
- operator database migrations;
- environment or secret changes of extras.

These stay with the operator's own procedure.

### Signer and owner key rotation

- **Rotating signers.** A new profile adds the new signer keys and keeps the old ones for an overlap window (`rotation.overlapDays`). It is signed by the threshold of the *old* profile signers, and the owner approves it on the tablet. After the window, the old keys are dropped.
- Decision: rotation and recovery for a tablet-only owner.
  - Signer rotation: overlap window length, and whether a rotation needs a higher threshold than a normal profile change.
  - Emergency path when the profile signer keys are lost: a recovery key held offline and pinned at install, a reinstall at the node, or both.
  - Owner recovery when every owner device is lost: a one-time recovery code printed at install, or a reinstall at the node. Recommended: a recovery code that can enrol exactly one key, is used once, and is audited.

## Audit log

The log is `agent/audit.jsonl`, opened with `O_APPEND`. Rotated files are chained by hash.

```json
{"seq":1042,"time":"2026-12-21T10:00:00.000Z","owner":{"label":"ops-a","keyHash":"…"},
 "action":"update.apply","target":{"component":"node","version":"5.14.0","sha256":"…"},
 "request":{"method":"POST","path":"/u/apply","bodySha256":"…"},
 "approval":{"…":"signed object","signature":"…"},"result":"rolled-back",
 "detail":"test transaction not committed in 60s","prev":"<sha256>","hash":"<sha256>"}
```

- **Logged:**
  - changes;
  - refused signed requests (rate-limited);
  - catalog acceptance and refusals, with the reason;
  - volatile reads;
  - each owner's first read in every hour.
- **The updater** appends its steps through a local socket, or to its own file in the same format if the agent is down.
- **`GET /o/audit`** returns the entries and the result of checking the chain.
- Decision: log every read? And may the profile require the latest hash to be sent outside on a schedule? A local chain shows tampering but cannot prevent it.

## API sketch

All routes are signed and return `asOf`.

- **Slice 1:**
  - `GET /o/status|role|connections|transactions|sync|store|resources|config|profile`;
  - `/o/logs/summary`;
  - `/o/logs/tail?after=` (at most 500 lines);
  - `/o/reports?period=`;
  - `/o/audit?after=`.
- **Slice 2:** `GET /o/explorer` and `/o/db/...`, the allow-listed proxy.
- **Slice 3,** served by the updater; the agent passes signed bodies through unchanged:
  - `GET /u/catalog`;
  - `POST /u/stage {component, version | link}`;
  - `POST /u/apply|raise-build|return {approval}`;
  - `GET /u/state`.

## `profile.json`

A replacement profile must be signed by the threshold of the profile signers already pinned, and approved by an owner. It may never lower a minimum or the stored catalog sequence, apart from the reset in the bad-catalog Decision.

```json
{"schema":1,"name":"example-network","seq":3,
 "issued_at":"2026-12-21T09:00:00Z","expires_at":"2027-12-21T09:00:00Z",
 "signers":{"profile":{"threshold":1,"keys":[{"id":"p1","type":"ed25519","pem":"…"}]},
            "release":{"rule":"per-role",
                       "roles":{"engine":{"threshold":1,"keys":[{"id":"r1","pem":"…"}]},
                                "operator":{"threshold":1,"keys":[{"id":"r2","pem":"…"}]}},
                       "componentRoles":{"node":["engine","operator"],"gateway":["operator"]}},
            "attestation":{"threshold":1,"keys":[{"id":"a1","type":"ed25519","pem":"…"}]}},
 "catalog":{"url":"https://releases.example/catalog.json","allowHosts":[],"pollMinutes":360,
            "maxAgeDays":14,"maxArtifactMiB":512},
 "minVersion":"5.13.1","minBuild":51300,
 "nodes":[{"label":"node1","identityHash":"…","index":1},{"label":"node2","identityHash":"…","index":2}],
 "components":{},
 "roll":{"oneAtATime":true,"order":["node2","node1"],"slotMinutes":20,
         "window":{"days":["Tue","Wed"],"start":"09:00","end":"16:00","tz":"UTC"},
         "preflight":{"minDiskFreeMiB":2500,"minMemAvailableMiB":800,"requireAllNeighboursHome":true,
                      "storeAgreement":{"streams":["<canary stream>"],"reads":3,"intervalSeconds":5},
                      "maxPendingSeconds":60,"pauseComponents":["gateway"]},
         "post":{"rejoinSeconds":300,"testTransaction":{"mode":"onboard-ephemeral","timeoutSeconds":60},
                 "storeAgreement":{"streams":["{testTransaction.stream}"],"reads":3,"intervalSeconds":5},
                 "cleanLogMinutes":10,"logFailPatterns":["FATAL","Failed to save streams"],
                 "logFailCodes":[],"logIgnorePatterns":[],"noRestartsOrOomKill":true,
                 "operatorAttestation":{"required":true,"timeoutMinutes":15,"onTimeout":"rollback"}},
         "rollback":{"automatic":true,"refuseIfBuildIncompatible":true},
         "approvalTtlSeconds":300,"approvalsPerHour":6},
 "buildRaise":{"order":["node2","node1"],"requires":{"components":{"gateway":{"minVersion":"…"}}},
               "neverLower":true},
 "driftCompare":"all-nodes-identical",
 "driftFields":[{"path":"build","as":"value"},{"path":"chain.id","as":"value"},
                {"path":"security","as":"keys"},{"path":"security.*","as":"booleans"},
                {"path":"security.contractEgress.storage","as":"value"},
                {"path":"consensus.reached","as":"value"},{"path":"neighbourhood","as":"length"},
                {"path":"security.deploy.allowlist","as":"length+hash8"},{"path":"hybrid","as":"present"}],
 "driftExpect":{"chain.id":7,"neighbourhood.length":4},
 "volatile":{"forbid":false},
 "explorer":{"allowedDatabases":["activeledger","activeledgerevents"],"redactFields":["$remoteAddr"]},
 "live":{"maxViewersPerOwner":2},
 "unmanaged":[{"name":"confidential-vm","display":"version-only"}],
 "rotation":{"overlapDays":30},
 "texts":{"en":{"update.title":"…","update.risk":"…","update.undo":"…","build.raise":"…"}},
 "extraSecrets":[]}
```

`catalog.maxAgeDays` limits a catalog's lifetime even if its own `expires_at` is later.

Profile fields for the slice 2 views (schema v0, not built yet):

- `volatile.forbid: true` overrides the node's `dashboard.exposeVolatile` for Live and Explorer too: volatile names, streams, rows and documents stay hidden whatever the node sets.
- `explorer.allowedDatabases`: the only databases the explorer proxy reads (the database list is filtered to them); absent means every database name the proxy accepts.
- `explorer.redactFields`: field names added to the agent's own list (`$remoteAddr`, `remoteAddr`, `ip`) whose values are left out of documents, at any depth.
- `live.maxViewersPerOwner`: live viewers one owner key may hold at once (the agent's default is 2), never above the agent's own cap of 8.

Decision: the release signer rule. Choose a flat n-of-m threshold or one signature per role. Recommended: per role, so that, for example, an engine signer and the operator must both sign.

## Design language

- **Follow the explorer**, which is the current standard.
  - Use its CSS variables: `--bg`, `--panel`, `--ink`, `--muted`, `--line`, `--accent`, `--ok`, `--warn`, `--bad`, `--mono`.
  - Use its system UI font and its monospace font for ids and hashes.
  - Use its light and dark themes (`prefers-color-scheme`, overridden by `data-theme`), its segmented controls, its drawer with a Back stack, and its `ask()` dialogs.
  - Decision: share these as one `ui-kit` file used by both pages, or copy them. Recommended: share, so the two pages cannot drift apart.
- **High-tech but simple.**
  - Dark theme on first visit.
  - Status tiles each show one large value, with a text label as well as a colour.
  - Inline SVG sparklines; no chart library.
  - Hashes shortened in the middle, with copy buttons.
  - One primary action per screen: "Update to 5.14.0" is the only filled button there.
- **Plain language.** Every status says what it means and what to do. Every confirmation states what changes, the risk and the undo, using texts from the profile.
- **Tablet first (R11).**
  - Works from 320 px wide, with a bottom tab bar below 900 px; on a phone it has four buttons, and the last opens a menu with the rest.
  - Touch targets at least 44×44 px.
  - Nothing that only works on hover, no right-click and no drag. The explorer's kebab menus become visible buttons.
  - `inputmode` on id fields, safe-area insets, and tested in mobile Safari.
- **WCAG 2.2 AA.**
  - Contrast checked in both themes.
  - Focus never hidden by the sticky header.
  - `aria-live` for status changes, and labels on every control.
  - Reduced motion respected.
  - The explorer's "type part of the id" step gets a button alternative.

## Failure modes

| Failure | Behaviour |
|---|---|
| Catalog stale, expired, lower sequence, bad signature or hash, URL checksum mismatch, oversize, not HTTPS | Nothing changes; the reason is shown and audited |
| Disk full while staging | Staging fails; partial files are removed |
| Node does not rejoin; a component's health check fails | Rollback |
| Test transaction fails because the network has no quorum | Rollback, reported as "network not ready", not "release failed" |
| Updater killed mid-step | Resumes; the switch is a rename |
| Clock skew over 30 s | Warning; refusals name the skew, and freshness checks allow for it |
| Agent down | Node unaffected; the updater still accepts signed approvals |
| Two approvals at once | A lock file; the second gets 409 |
| Tablet storage cleared | Enrol again at the node; the old key is removed |
| Rollback fails | HALTED: plain text, audit entry |

## Test plan

**Unit tests** (`tests/*.test.ts`):

- canonical JSON;
- the R12 rules one by one: missing signature, wrong hash, URL checksum not in the catalog, stale or expired catalog, lower sequence, replayed nonce, revoked version, below the minimum;
- HTTPS and redirect rules, and the size cap;
- approval expiry;
- replay after an agent restart;
- the redaction allow-list;
- the volatile refusal in every encoding, with the flag off and on;
- unpack path checks;
- the audit chain;
- every transition and resume point of the state machine.

**Live suites** in `tests/network` on `NetworkHarness`, added to `test:network:release`:

- **`owner-agent.ts`** (four nodes, each with an agent):
  - loopback bind only;
  - each kind of bad request is refused;
  - `/o/status` matches `/a/status`;
  - counters match the transfers sent;
  - no secrets appear in the config view;
  - editing an audit line breaks the chain check.
- **`owner-explorer.ts`:**
  - browse and export through the proxy;
  - writes and maintenance routes are refused;
  - volatile is refused with the flag off, and readable and audited with it on.
- **`owner-updater.ts`**, based on `rolling-upgrade.ts`: the previous release is signed per role with test keys and applied one node at a time. Every fault case below must end with all nodes in agreement:
  - a stale catalog;
  - an older-sequence replay;
  - a release that will not start (rollback);
  - a failing test transaction (rollback);
  - the updater killed in SWITCHED (resume);
  - a build raise while a neighbour runs an older release (refused);
  - a revoked version.

  A dummy component with scripted handlers covers success, a health failure and a timeout.
- **`owner-install.ts`** (slice 4): install into Docker, enrol, see the status.

**UI:**

- axe or Lighthouse in CI, in both themes, at 390 px and 1280 px;
- a manual pass with keyboard, screen reader and mobile Safari over a private network, recorded in the PR.

## Slices

| Slice | Content | Size | Risk |
|---|---|---|---|
| 1 | Agent, auth, stats and reports, audit, read token, public config, counters | 2-3 weeks | Medium: log sources; small node changes |
| 2 | Read-only explorer mode, proxy, shared UI kit, volatile flag | 1 week | Low: proxy gaps, covered by the encoding tests |
| 3 | Updater, catalog rules, node and component handlers, build raise | 3-5 weeks | High: process control on systemd and Docker; rollback after data changes; profile-declared handlers |
| 4 | Install, tablet-first dashboard, enrolment, WCAG | 2-3 weeks | Medium: installing across distributions; certificates and keys on tablets |

Slice 3 needs the operator's profile inputs: signers, catalog host, components, window and texts.

## Slice 1 as built

`packages/agent` (`@activeledger/activeagent`) holds the agent, its auth, audit log, collectors and page. The node writes `owner/config.public.json` when `dashboard.enabled` is set, and reports committed and failed transactions per minute in the detailed `/a/status`. Each route and its source is listed in `packages/agent/README.md`.

- Decision: the agent's default port is 5265 (the node's port plus 5; the P2P port is the node's plus 1).
- Decision: `security.readToken` is not in slice 1. On a node that sets `security.adminToken` the agent gets the reduced `/a/status`, so version, quorum, pending and transaction counts are not shown. Adding the read token is the next node change.
- Decision: the audit log gets each owner's first read of a route (and result) in each hour, not every request. Volatile reads, starts, recoveries and `owner.add` / `owner.remove` are always written; refusals are written as in the refusal decision below. The page groups repeated reads with a count.
- Decision: the agent is the only writer of the audit log. `activeagent owner-add` writes the owners file only; the agent reads it every 2 s and appends `owner.add` / `owner.remove` for the difference between the pinned keys and those its log last records (read from the log at start, so keys changed while it was off are entered). Every append takes a lock file (0644) and reads the last entry from the file; a stale lock is judged on its modified time first, and removed only if its inode is the one judged. The agent does not wait for a live lock: the request gets 503. Audit files are opened with `O_NOFOLLOW`, must be plain files with one link, and are never chowned.
- Decision: `owner-add` refuses euid 0 (run it as the node user), ignores the agent config and takes the node folder or an `owners.json` path from its command line. The agent config moves to `agent.json` in the node folder (root, group `al-agent`, 0640) and the agent refuses to start if it can write it. Owners, the public config and the agent config are read with lstat, `O_NOFOLLOW|O_NONBLOCK`, a regular file with one link, at most 1 MiB; owners are capped at 64 and labels at 64 characters without control or bidirectional characters. The identity, config and group check skips (`--skip-identity-check`, `--skip-config-check`, `--skip-group-check`) come from command-line flags only, and `identity` and `nodeConfig` must resolve inside the node folder. The start check also refuses any non-zero `CapPrm`, `CapEff` or `CapAmb` (on Linux an unreadable status is a refusal, elsewhere the check is skipped), a writable folder holding the agent config, a missing owner folder, and a writable folder anywhere from the owners file up to `/` (a sticky folder owned by another user is not counted).
- Decision: an `owner.add` / `owner.remove` entry names its key in `subject {label, keyHash}`; what the agent has logged is rebuilt from `subject` alone, by a scan that keeps no entries, and at most 128 changes are written per read of the owners file. The agent reads the owners file on its own 2 s timer.
- Decision: failed requests that name a pinned key have their own budget (120 a minute, 30 for any one key). A lock holding this process's pid is taken as left over. The hourly check reads the current file and any segment whose size, change time, modified time or inode differs from the record, and every segment a day after it was checked; `agent/audit.jsonl.verified` records each segment that checked clean. A failed public-config write at reload removes the file.
- Decision: `addOwner` writes a temporary file with a random name (`O_EXCL|O_NOFOLLOW`, mode 0640), then renames it; the file takes the group of `owner/` (setgid), as `owner-add` does not run as root.
- Decision: refusals of authenticated owners have a budget of 120 a minute apart from the 30 for unauthenticated ones. Volatile refusals are collapsed: the first of each owner, route and reason in a minute is written, repeats are counted and written as one entry at the next minute, with at most 120 such combinations a minute; whatever a limit drops appears in one `N refusals not logged` entry.
- Decision: `/o/audit` returns `fullVerify`, a whole-chain check run at start and each hour; the chain check carries `first`, the hash of entry 1, and the page keys the head it keeps on it and holds a warning until it is acknowledged.
- Decision: the log rotates at 4 MiB to numbered segments; the chain runs across them. `/o/audit` checks only what was added since its last call (a checkpoint in memory); the full check runs at each start, written as a `start` entry, and in `activeagent audit-verify`. Verification returns every break and still returns the entries.
- Decision: an incomplete last line is cut back to the last whole line at start or at the next append, and a `recovered` entry is written.
- Decision: a refusal records the key hash only for a pinned key (`claimed: "unpinned"` otherwise). `OPTIONS` gets 204 with no CORS headers; a request with another `Origin` gets 403; neither is written.
- Decision: lines removed from the end of the log still verify. The page keeps the last `{seq, hash}` it saw in IndexedDB and warns when it goes backwards or changes. An anchor kept off the host is slice 3.
- Decision: the public config is written at boot and again after `admin-reload` (`Host.onConfigReload`). The page shows the fingerprint "as of" the time it was written. Profile-defined drift fields and `driftCompare` are slice 3.
- Decision: refusals of unauthenticated requests are written up to 30 a minute; refusals of authenticated owners (non-GET, volatile) have their own budget of 120 a minute, and volatile refusals are never limited. A minute that dropped refusals gets one `N refusals not logged` entry at the next request.
- Decision: the node removes `owner/config.public.json` at an `admin-reload` that finds `dashboard.enabled` off, and rewrites it (with the new `exposeVolatile`) when it is on. The agent shows volatile data only when the file says `exposeVolatile: true` and its `writtenAt` is not more than 60 s before the modified time of the node's `.PID` file (the node's last start). There is no reload marker, so a file from before a reload is detected by the reload rewriting or removing it. `publicConfigStale()` returns true (volatile data not shown) when the `.PID` file or the written time is missing or unreadable.
- Decision: secret-named config paths are shown as present only (no length or hash); address-named paths (hosts, URLs, the neighbourhood) as a length or count, never an 8-hex hash. If fingerprints ever leave the owners, they become an HMAC keyed by the network profile.
- Decision: owner requests are signed with a version 2 text (`bound-request-v2`, each field length-prefixed), sent with `x-owner-signature-version: 2`. Version 1 (no header) is accepted only when `acceptSignatureV1` is set, default off; a version other than 1 or 2 is refused; each owner audit entry records `sigVersion`. The version 2 text ends with the agent's id (random, made at first start, answered unsigned by `/o/hello`), so a signature made for one node's agent is refused by another.
- Decision: the agent runs as `al-agent`. A start check refuses uid 0, a readable node identity file or `config.json`, a writable owners file, folder or node folder (or its parent), a missing group `al-agent` (config `group`), an identity or config file that is not found (set the path to `""` for a node with none), and a public config the agent cannot read. `owner/` is setgid 2750 so the node's temporary file and rename keep the group. `config.public.json` and `owners.json` sit in `owner/` (node user, group `al-agent`, 0750/0640); `agent/` belongs to `al-agent` and holds the audit log. The check takes injectable uid and access functions for tests.
- Decision: `listen()` checks `enabled` itself. Headers must arrive in 5 s, a request in 10 s; `/o/*` refuses request bodies.
- Decision: the documented way in is `ssh -L 5265:127.0.0.1:5265 <host>`. Another local port needs `allowHosts`, and is a separate key in the browser (IndexedDB is per `localhost:port`).
- Decision: `dashboard` is not added to `default.config.json`; absent means off.
- Decision: the log summary returns counts only (by level, error code and known message, and SPI and catch-up mentions). No message text, so `/o/logs/tail`, `/o/reports` and `/o/profile` are deferred.
- Decision: transaction counters count committed and failed only, not failures by code.
- Decision: SPI and catch-up activity comes from log mentions until the node reports counters (open question 6).
- Decision: owners are pinned at the node with `activeagent owner-add` in slice 1 (the audit entry comes from the agent). Enrolment from the page, with the install-time code, is slice 4.
- Decision: slice 1 has no TLS. WebCrypto needs a secure context, which loopback (and an SSH-forwarded port on loopback) gives. An iPad reaching the agent over plain http on a private address has no `crypto.subtle` and cannot sign; TLS comes before any private bind or iPad use.
- Live suite: `tests/network/dashboard-agent.ts` runs the agent in its own process as the same user (the start check is given a separate-user host), and asserts the node config has a `db.url` before checking it is not shown. It does not yet start the `activeagent` binary or run it as a separate OS user.

### Differences from the design above

- The `al-agent` group is enforced by the start check, not only documented.
- The audit log writes the first read per owner, route and hour, and rotates; the design wrote every request to one file.
- HTTPS and TLS were missing in slice 1; the agent serves HTTPS itself from the next release (see "HTTPS served by the agent").
- The off-host anchor for the audit head is slice 3; slice 1 has the browser's own record of the head.
- Decision: the page uses the explorer's colours, with `--muted` in the light theme darkened to `#5d6679` so muted text keeps 4.5:1 on the page background. The shared `ui-kit` file is still open (Design language).

## Open questions

1. Node artifact: a tarball for each Node major and platform, an image digest, or both. This affects who builds and signs.
2. Whether Activeledger signs engine releases as one of the roles.
3. Whether to back up the ledger before updates, given its size and that `_backup` exists.
4. Whether owner enrolment needs a countersignature from the operator.
5. Where the agent and updater keep state on hardened hosts with no writable secret storage.
6. Whether SPI and catch-up counters belong in `/a/status`.

## First version: SSH as transport (2026-12-21)

- **SSH is transport only.** In the first version the agent listens on loopback and the owner reaches it through an SSH tunnel or forwarded port. SSH login decides who can reach the port; it is not the owner identity.
- **Owner keys still sign.** Every request is signed by an owner key pinned in the agent's owners file, and every change needs a signed approval, exactly as above. The audit log records the owner key hash of each request, not an SSH identity.
- **Re-enrolment** with no owners left needs the install-time code read at the node (see "Auth, keys and tablets").
- **Status.** The first version over SSH is a prototype for reviewers, built by Activeledger and the operator side together. It is not the owner release: that is the tablet-first dashboard of slice 4, with passkeys and the signed remote channel added onto the same agent. Slice 1 (read-only agent and a minimal explorer-styled page) comes first.

## Install wizard (static page) and the one command (slice 4)

A static page, published with the release and served from a static host, runs entirely in the browser. The owner enters the node's role, network and neighbourhood; the page produces (a) one install command, (b) the matching config and (c) an optional first-boot startup script for hosts that accept one, each with a copy button and a QR code. The page never sends anything anywhere and never holds keys or passwords. A browser cannot open an SSH connection, and a relay carrying credentials is out of scope: the page generates, the owner (or a person they trust) runs.

The command is safe to hand to a trusted helper:
- It installs only: it downloads a signed release, checks checksum and signature against the pinned signers and refuses otherwise, then installs the node and the agent. The expected hash is shown beside the command and published with the release.
- It carries no secret. Ownership is claimed separately: the wizard creates a one-time claim secret in the browser and puts only its hash in the command. The first dashboard visit that presents the secret enrols the owner's passkey; a helper who ran the command cannot become an owner.
- After the claim the hash is deleted and the install code path closes.

Page integrity: static files only, no third-party scripts, the page hash published with each release, and the installer's own verification is the control that matters.

Decision: which static host and domain publish the page and the release hashes. Answered in slice 4: GitHub Pages with the docs, the installers as GitHub release assets (see "Slice 4 as built").

## Change rules (every state-changing action)

These rules apply to every action that changes the node or its host: a config edit (the neighbourhood included), an update, pause, restart and a build raise. Slices 1 and 2 change nothing; slice 3 and later build on these rules and on nothing weaker.

- **Backup first.** Before anything is touched, the host-side helper writes a backup of what the action changes (the config file, the release folder link or the image tag) to a folder the agent cannot write. Each backup records the time, the node version, its sha256, and the action that made it. The last N are kept (profile `backups.keep`, default 10). The dashboard offers each one as a one-tap restore, which is itself a change under these rules.
- **Audit entry.** Each action writes one entry with: the owner key hash, a before/after diff with secrets redacted (the rules of the public config: secret-named paths shown as present only, address-named lists as a count), the backup hash, the approval id, and the outcome. Failures, refusals and rollbacks are entries too, never only a log line.
- **Preview.** The owner sees the before/after diff, the risk and the undo before approving. The approval covers that preview: a different diff at apply time is refused.
- **Validate before touching anything.** The new config is parsed and checked (the same checks the node runs at start, the neighbourhood entry shape, the build rules) before the backup is written and before any file changes. A failed check changes nothing and is audited.
- **Health check after apply, with automatic rollback.** After apply the node must be home again with quorum within the profile's `rejoinSeconds`. If not, the backup is put back, the node is restarted on it, and the rollback is audited with its own outcome.
- **One node at a time.** A change that restarts or reloads the node runs only in this node's slot (`roll.order`, `roll.slotMinutes`), only when every neighbour is home, and takes the updater's lock file; a second action gets 409.
- **Nothing runs as root.** State changes go through a host-side helper with a fixed allow-list of actions (write config from a validated document, switch the release link, restart the named unit, retag and `up -d --no-deps --no-build` the named services). It takes no free-form commands or arguments. Neither the agent nor the helper is given the container runtime socket. The agent stays read-only: it passes signed approvals to the helper and appends the audit entries it reports.

## Action windows (time locks)

The host can restrict when changes may be approved or applied. Reads are always allowed.

- **Host config only.** `actionWindows` is set in the agent config on the host (`agent.json`, which the agent cannot write) and nowhere else. The dashboard shows the windows and the next opening; it has no route that changes them, and neither does the profile.

  ```json
  "actionWindows": {
    "timezone": "Europe/London",
    "windows": [{"days": ["Tue", "Wed", "Thu"], "hours": "09:00-16:00"}],
    "actions": ["update", "pause", "restart", "config.change", "build.raise"]
  }
  ```

  - `days` are three-letter English day names; `hours` is `HH:MM-HH:MM` in `timezone` (an IANA name), end exclusive. An end before the start runs past midnight into the next day.
  - `actions` lists the actions the windows apply to; absent means every state-changing action (`update`, `pause`, `restart`, `config.change`, `build.raise`, and the agent's own approval actions). No `actionWindows` at all means no time restriction.
- **Checked twice.** An action is checked against the windows when its approval begins and again when it is applied. Outside a window it is refused with the time the next window opens, as an ISO time and in the window's timezone, and the refusal is written to the audit log.
- **Break-glass.** An action outside its window is allowed only:
  - from the host: a file next to the agent config (`actionWindowsBreakGlass`, default `break-glass.json`), which the agent's user cannot write, holding `{"until": "<ISO time>", "reason": "…"}`, at most 24 hours ahead; or
  - with the two-owner threshold: the approval asks for break-glass, and two different owners approve it, whatever the action's own threshold.

  Every break-glass use is written to the audit log with its reason and the owners who approved it.
- **Never from the dashboard.** The windows, the break-glass file and the list of actions are edited only on the host.
- **With roll slots.** The profile's `roll.window` and `roll.slotMinutes` decide which node may change in which minutes of the network's roll; the host's `actionWindows` decide when this node's owners accept a change at all. An update runs only when both allow it: inside this node's slot and inside a window. A slot that falls outside every window is refused at approval with the next time both hold; break-glass opens the window, never the slot.

## Auth for phone and tablet use

- **Passkeys (WebAuthn) for login.** A passkey survives storage clearing and keeps the key in the device's secure hardware. It is added as an owner key type next to the slice 1 WebCrypto key; `owners.json` stores the credential id, the public key (COSE, converted to SPKI), and the sign count.
- **Step-up approval for state changes.** Upgrade, pause, restart and any config change need a fresh WebAuthn assertion with user verification, made for that action alone:
  - the challenge is issued by the helper and bound to the action, the node identity hash and the target (and, for an upgrade, the version and the artifact sha256);
  - it is single-use and expires in under 60 s;
  - the assertion must carry the user-verified flag and a sign count above the stored one (or zero on both, for authenticators that do not count).
- **Two-owner approval (optional).** The profile may require a second owner's step-up approval for an upgrade or a build raise. The first approval waits for the second up to its own expiry; the dashboard shows a visible cancel window before apply starts, and either owner can cancel inside it.
- **Direct HTTPS, no third parties.** Owner decision: remote reach uses no third-party service. The design is direct HTTPS to the node's host:
  - a standard TLS-terminating reverse proxy in front of the agent, which stays on loopback;
  - opt-in and off by default: a public port is opened only behind that proxy, with passkey login, and only when the owner turns it on;
  - passkey login, then step-up approvals for every action (below);
  - login attempts rate-limited per client address;
  - a failed login from an address not seen before writes a prominent audit entry, shown on the page;
  - the login code gets its own security review before remote access is documented as safe on a public address.
- **TLS first.** WebAuthn and WebCrypto need a secure context, so passkeys are offered only over HTTPS (or on loopback).
- **External touchpoints that remain.** Each is a decision for the owner or the network:
  - Decision: the TLS certificate. A public CA through ACME (the CA sees the hostname; the proxy renews), a certificate the owner supplies, or a private CA installed on each owner device.
  - Decision: the DNS hostname. A name in a domain the owner or the network controls, pointing at the node's host; or none, with the certificate on the IP address (private CA only).
  - Decision: distribution. Releases come from npm and GitHub; the installer and updater check each artifact's hash and signature against the pinned keys, so the registry is trusted for availability only.
- **Verification with node crypto.** WebAuthn assertions (authenticator data, client data JSON, the signature over both, the RP id hash, origin and challenge checks) are verified with node's own `crypto` module, with no new runtime dependency. That code is reviewed separately before it is enabled.
- Decision (taken): remote reach is direct HTTPS with passkeys, with no third parties. A relay stays a possible later option, run only by the network's own operators; it is not part of the first version.
- Decision: two-owner thresholds. Which actions need two owners by default (recommended: build raise always; upgrade when the profile says so; pause and restart never), and whether a node with a single owner may then do them at all (recommended: no for a build raise).

### HTTPS served by the agent (as built)

- Decision (owner): the agent serves HTTPS itself, so a tablet on the owner's network needs no domain and no third-party tool. First built with `tls.mode: "self-signed"` as the way to turn it on (browsers warn and the owner checks the fingerprint); superseded by `local-ca` below. ACME in the agent is a later mode, not built; the certificate source is a mode (`off`, `local-ca`, `self-signed`, `files`) so it can be added.
- Decision: the certificate is made with node's crypto alone (a minimal DER writer in `x509.ts`): ECDSA P-256, v3, CN the first hostname, SANs for every hostname and address, CA:FALSE, keyUsage digitalSignature, extKeyUsage serverAuth, a random positive serial, ecdsa-with-SHA256, valid 365 days (Safari refuses longer). No new runtime dependency.
- Decision: the self-signed pair lives in `agent/tls` (0700, files 0600, written through the safe writer), is reused across restarts, and is made again within 30 days of expiry, when the configured names change, or when the stored pair cannot be used; checked at start and hourly. Every new one is an audit entry (`tls.certificate`) with its SHA-256 fingerprint.
- Decision: `files` mode reads through the safe reader, requires the key 0600/0400, each path and its folders up to `/` owned by root or the agent's user and not group/other writable, a matching key and a valid certificate covering every name; it is read again on SIGHUP or within an hour of a change, and a pair that fails is refused and audited while the one in use stays.
- Decision: off loopback the agent listens only with TLS on (and `allowPrivateBind` and a private address). Port 443 comes from systemd socket activation (one fd), judged by its address as `host` is; the agent still refuses root and capabilities.
- Decision: HSTS only in `files` mode: with a self-signed certificate that changes, HSTS would lock owners out.
- Decision: with TLS on, an Origin must be `https` on a configured name and port. With `rpId` empty, the rp id is the first hostname and the origins follow the port actually listened on; an explicit `rpId`/`origins` wins (a port forward).
- Decision: the fingerprint is shown by `activeagent tls-info`, logged at start, and carried in `/o/auth/state` and `/o/status` for the sign-in and Status pages; `/o/hello` is unchanged.
- Decision (security review, docs only; the TLS code is unchanged while another decision is pending): self-signed mode is documented for a network the owner controls (LAN, own VPN) only. On an address others can reach, a person on the path can present their own certificate behind the same browser warning; the page's fingerprint comes from the same server and proves nothing, so only the browser's own certificate details count; an intercepted session can turn an owner's approval tap, for example on `owner.invite`, to its own ends. Such addresses use `files` with a public certificate or a private CA installed on the device.
- Decision (security review; owner decision delegated): the default way to turn HTTPS on is `tls.mode: "local-ca"`. A plain self-signed certificate behind a click-through is unsafe beyond a network the owner controls, and nothing about it gets better with use. A local CA is trusted once per device, after a fingerprint check against `tls-info`, and from then on the browser checks every connection with no warning to click through. `self-signed` and `files` stay as explicit modes; `self-signed` keeps its warning text.
- Decision: the local CA is ECDSA P-256, CN `Activeledger node <first hostname> local CA <date>` (the date tells an owner which CA to remove after a new one), CA:TRUE pathLen 0 and keyUsage keyCertSign+cRLSign (both critical), extKeyUsage serverAuth (limits a CA on clients that read it), a key id, and critical name constraints: a permitted dNSName subtree per hostname (the name and the names under it) and a permitted iPAddress per address (full mask); with no address, 0.0.0.0/0 and ::/0 are excluded, because a constraint binds only the name forms it names. Valid 3 years. The server certificate it signs carries the CA's key id as authority key id, CA:FALSE, serverAuth and the SANs, valid 365 days and never past the CA's end.
- Decision: `tls.caKey` defaults to `"keep"`: the CA key in `agent/tls/ca.key` (0600, in the 0700 folder), so the server certificate is renewed from the same CA each year with nothing to do on devices. `"discard"` never writes it, at the cost of a new CA (and re-trust on every device) at every renewal or name change. Keep is the default because a CA that changes every year teaches owners to accept new CAs without thought, which is what an attacker needs, while the key on disk adds little to the server key next to it: the name constraints limit both to this node's names. The caveat, documented: a client that ignores name constraints would trust the CA for any name.
- Decision: a new CA is made when there is none, it has under 60 days left, the configured names leave its constraints, its key is missing, loose (not 0600) or does not match, with `discard` at every new certificate, and on `activeagent tls-rotate-ca` (after a suspected key leak). Each is a `tls.ca` audit entry with the CA's fingerprint (fingerprints first: the audit keeps 256 characters of a detail) and a loud line on the agent's error output; `tls-info` shows the CA's date and days left. A new server certificate is a `tls.certificate` entry with its fingerprint and the CA's. Keys are never logged.
- Decision: the CA certificate is public. `tls-ca-export` writes it as PEM, DER or an unsigned `.mobileconfig` (payload `com.apple.security.root` with the DER; UUIDs taken from the CA's hash, so one CA gives one profile), to a new file only. The agent also serves it unauthenticated at `/ca.crt` and `/ca.mobileconfig`, in `local-ca` mode and over its HTTPS listener only (after the Host and `allowFrom` checks). Downloading it there is the moment a person in the middle can swap it, so the documented trust anchor is the CA fingerprint printed by `tls-info` on the host, compared on the device before trusting; moving the file by a channel the owner controls is preferred. The sign-in page shows no CA link: a device that does not trust the CA cannot be told anything it can rely on by that page.
- Decision: no HSTS in `local-ca` mode, as in `self-signed`: an owner moving the name to `self-signed` would be locked out.
- Decision: `self-signed` now also replaces a stored certificate that is not self-signed (one left from `local-ca`), and `local-ca` one that its CA did not sign.
- Tested: OpenSSL reads the CA's constraints and refuses a server certificate for a name or address outside them (`permitted subtree violation`, and `excluded subtree violation` for an address under a CA with none); Node's `checkIssued`/`verify`; a TLS client trusting only the CA, with a passkey claim end to end; Chromium on Linux with the CA in a temporary NSS database (certutil): no warning, TLS 1.3, passkey claim, sign-out and sign-in again; without the CA, `ERR_CERT_AUTHORITY_INVALID`; a certificate for another name signed with the CA's own key, `ERR_CERT_INVALID`.
- Not verified: the install and trust steps on iPad, iPhone, Android, macOS and Windows (from documentation and knowledge, not tried on a device), and passkeys with a non-public name such as `node.lan` on those platforms; iPad and iPhone Safari with a self-signed certificate (passkeys after a click-through may be refused there); a real systemd socket unit (tested with a socket passed as fd 3). Chromium (headless) created and used a passkey after a click-through and with the certificate's SPKI trusted.

## Remote setup, neighbourhood edits and "copy our entry"

- **First install needs one shell.** The first install is run once from a shell: an SSH app on the phone or the provider's web console. The install wizard (above) produces that one command. After it, the owner enrols a key from the dashboard with the claim secret, and everything else is from the dashboard.
- **Copy our entry (read-only).** A button on the Entry tab produces the `neighbourhood` entry another node needs to add this one: `identity` (type and public key), `attest` when listed, `host` and `port`, exactly as this node's own entry in its neighbourhood. It is a deliberate tap, never loaded with the page, audited as `entry.copy`, and shows only this node's own details, never a neighbour's host. Built in slice 2.
- **Paste an entry to add a neighbour.** A config change under the change rules: the pasted entry is parsed and validated (shape, key type, a public key that parses, no duplicate `host:port`), shown as a before/after diff, approved with step-up, applied by the host-side helper, health-checked and rolled back on failure.
- **How the node picks up a neighbourhood change.** The node reads `neighbourhood` at start. `activeledger reload` (`GET /a/admin-reload`) re-reads `config.json` and resets the neighbourhood in the main process and its workers without a restart, but only when `"remote": true` is set; otherwise a restart is needed. After `activeledger --assert`, the neighbourhood lives on the ledger: at start and at every reload the node overwrites `neighbourhood` (with `security`, `consensus` and `hybrid`) from the network stream, and the key is gone from `config.json`. On an asserted network a config edit therefore does not change the neighbourhood; adding a node is a `default/setup` `add` transaction signed by more than half of the existing nodes' identity keys, after which every running node reloads its neighbourhood itself. The dashboard's paste flow applies to networks that are not asserted; on an asserted network it shows the entry to send to the operator for the `add` transaction instead.

## Slice 2 as built

The page has a tab bar (Status, Live, Explorer, Entry), along the bottom below 900 px. Routes, what each reads and the limits are listed in `packages/agent/README.md`.

- **Live.** `GET /o/live` streams JSON lines to a signed `fetch` (an `EventSource` cannot send the signed headers). The agent holds one upstream, the store's `GET /<events db>/events?also=umid,fail,resent` on loopback, only while a viewer watches, and closes it 20 s after the last one leaves, dropping what it held. At most 8 viewers and 200 rows a second; one `live.watch` audit entry per viewer session. In node mode the upstream polls the node's store view (`/<events db>/_live`, every 2 s) instead; the same hub, limits and audit apply (see `2026-12-22-node-store-view.md`).
- **How rows link to a transaction.** Every row the node writes to its events database names its umid except unknown ones: `event:<ms>-<seq>,<umid>` (contract events, written by the event engine in `packages/query`), `umid:<ms>,<umid>` (written after a commit by `streamUpdater`, and for an umid adopted later by SPI in `activesync` or by restore), `fail:<ms>,<umid>` (hybrid feed failures, build 40300 and up, only when some node voted yes) and `resent:<umid>` with `to`. A commit row and an adoption row have the same id shape; a second row for one umid is shown as "indexed again". No row carries an error code.
- **Explorer.** A proxy under `/o/db/` with four GET reads (database list, database info, a capped `_all_docs` page, one document), no `_find`, and a minimal read-only browser on the page: databases, streams and documents of the ledger, transactions and failures of the events database, a search by the start of an id, paging, and a document drawer.
- **Entry.** The node writes its own neighbourhood entry (public keys, its own host and port) into the public config as `self`; `GET /o/entry` returns it on a tap and writes `entry.copy` every time.
- Decision: the explorer view is a separate minimal page in the agent, not the storage explorer in a read-only mode. The storage explorer is one page with inline script (the agent's CSP allows none), unsigned requests and write paths throughout; a mode flag would touch most of it. Still to do for the full view: the explorer built a second time with its script in a file, its fetch wrapper signing requests, edit, delete, Danger mode and maintenance removed at build time; history, readable transactions, authorities, contracts, Ctrl+K and export.
- Decision: `POST /<db>/_find` is not mounted (every agent route stays a body-less GET); a search is by the start of an id.
- Decision: the live window is the last 100 transactions with 50 rows each and 50 node events, in the agent and in the page.

## Passkeys, sessions and approvals as built (slice 3, first part)

`packages/agent` now signs owners in with passkeys and grants step-up approvals; no approval acts on the node yet. Config keys, routes and limits are listed in `packages/agent/README.md`.

- **Passkeys.** Registration and assertion are verified with node's `crypto` only (`webauthn.ts`): a CBOR decoder limited to what WebAuthn uses, authenticator data, COSE keys ES256, EdDSA and RS256, client data checks, user verification required, and a counter that must rise unless it is 0 on both sides.
- **Sessions.** An HttpOnly, Secure, SameSite=Strict `__Host-` cookie holding 32 random bytes; the agent keeps its sha256, bound to the passkey. Idle 15 minutes, 8 hours at most, ended when the owner or passkey is removed. Read routes take a session or an owner-signed request.
- **Claim and invites.** The first passkey is registered with the install step's claim secret (`claimHash`); later owners by an approved `owner.invite` and a one-time code.
- **Step-up approvals.** Begin, finish, cancel, apply and a pending list; thresholds per action, a cancel window, the action windows at begin and apply, refusals while the chain is broken. `test-noop` is the only action besides `owner.invite`.
- **Page.** A sign-in screen (passkey, claim, invite, or the browser key), a waiting strip while the device prompt is open, the session in the header with Sign out, an Approvals card, and the Approve dialog (action, target, version, hash, before and after, risk and undo), a centred dialog on wide screens and a bottom sheet on phones.
- Decision: passkey owners live in `agent/passkeys.json`, written by the agent, not in `owner/owners.json`. The agent cannot write the owners file (the start check refuses if it can), and a passkey's counter and last use change at every sign-in.
- Decision: the used claim is recorded in `agent/passkeys.json` rather than by deleting `claimHash` from the agent config, which the agent cannot write. The claim is closed while that record exists or any passkey owner does.
- Decision: attestation formats other than `none` are refused. The page asks for `none`, browsers then send `none`, and no attestation is used for trust.
- Decision: an approval's challenge is the sha256 of the canonical JSON of its binding (`id, action, node, target, version, sha256, params, nonce`) with a random salt, and the audit entry keeps the assertion, so a grant can be checked again from the log alone.
- Decision: sessions, challenges, open approvals and invite codes are held in memory; a restart signs everyone out and ends open approvals and invites.
- Decision: a passkey owner is removed by editing `agent/passkeys.json` with the agent stopped. A removal action from the dashboard (`owner.remove` under step-up) is the next step.
- Decision: the hosts of `origins` are answered as `Host` values, so the proxy's public name needs no separate `allowHosts` entry.
- Decision: `allowFrom` closes the connection without an answer, before the request is read.
- Decision: break-glass from the host is a file next to the agent config, honoured at most 24 hours ahead and only when the agent's user cannot write it; from the dashboard it is two owners on the approval.
- Decision: the windows apply by default to `update`, `pause`, `restart`, `config.change`, `build.raise`, `owner.invite` and `test-noop`.
- Decision: SSH-prototype owner keys can read but cannot approve; step-up needs a passkey.
- Decision (security review): the all-addresses sign-in budget (120 a minute) counts only attempts within an address's own limit (10 a minute), so one address flooding `login/begin` cannot lock every other address out; many addresses together are still capped.
- Decision (security review; superseded by the 2026-12-22 review below): a key's first failure in each minute is written ahead of the key's minute allowance, and so are failures from an address seen for that key only (it signed for that key in the last hour, or that owner signed in from it, 8 addresses a key in memory), within 10 a minute for the key and 3 from one address; all within the day's ceilings, and every keyed entry counts towards the per key and address day cap. A global "any owner signed in from here" test is not used, so a shared address (CGNAT, a cafe) gets no exemption for other keys.
- Decision (security review): an owner's reads of unknown paths (404) count as one route, `(unknown)`, for the first-read-in-the-hour log, so distinct paths cannot grow the set or the log.
- Decision (security review): the agent and `activeagent owner-confirm` write `passkeys.json` under one lock file (`passkeys.json.lock`, O_EXCL, pid and time; stale when the pid is gone or after 30 s), reading the file again under it, so neither overwrites the other's change.
- Decision (security review): the used claim is recorded in its own file, `agent/claim.used`, written before the first owner is stored, so deleting `passkeys.json` no longer opens the claim with the old secret; a node with the marker and no owner is "claim closed, owners lost" until the host sets a new `claimHash` and runs `activeagent claim-reset` (refuses root, refuses while owners are stored or with the old hash), which the agent enters as `claim.reset` at its next start.
- Decision (security review): the audit budget counts addresses for entries naming a key in a map of their own (pinned keys times 256 addresses an hour), apart from the anonymous map, so a full anonymous map does not stop a key's detailed entries within its allowance.
- Decision (security review): failure reasons go to the audit budget through a bounded set (the code's own texts; 128 distinct at most, anything else or not plain is "passkey not accepted"). Live viewer places are node-wide and taken only by signed-in owners; the docs say that owners behind one NAT share the per-address limits and recommend `allowFrom` or a front proxy for public nodes.
- Decision (security review; pools simplified by the 2026-12-22 review below): the audit log's disk use is bounded per day: budgeted entries count 1 KiB each against two 8 MiB pools a UTC day (keyed and not), each reason at most an eighth of its pool, each key and address pair 1000 a day; the first of a reason, and a key's first from an address, in the hour pass those within their own quarter of the pool; an absolute ceiling of twice the pool (16 MiB) applies to every entry; reaching a ceiling writes one `audit.ceiling` entry an hour with the largest sources and the count over the absolute ceiling; then only minute summaries (at most 20 reasons named): about 39 MiB a day at worst. Past `auditWarnBytes` (256 MiB) an `audit.size` entry is written once a day and status flags it. `activeagent audit-prune` is not being built: operators archive segments with the host's tools after `audit-verify`. The start rebuilds owners from the most recent chained `owners.snapshot` entry (written at start and once a day) forward, so it reads only back to it; owner state is never taken from the `.verified` checkpoint, which a writer outside the chain could edit.
- Decision (security review): the flood limits keep owners already signed in, known addresses and loopback working, bound memory, disk and CPU, and record what they can; they cannot guarantee sign-in for brand-new addresses during a large distributed attack. `allowFrom`, or a front proxy or firewall, is the real control for public nodes, and the docs say so.
- Decision (security review): authenticated requests pass a per-address token bucket (`requestsPerSecond` 20, `requestBurst` 40) before any session or signature check, with a second bucket per IPv6 /48 and its own table for known sources; refused requests create nothing, only refilled buckets are evicted, and while full a new source shares one of 64 buckets by its /48 (one shared bucket starved every new address, and evicting drained buckets reset them); signature checks are counted only once the cheap checks pass: failures per key and caller prefix (5 a second), per pinned key (`signatureChecksPerKeyPerSecond` 50, 10 of them reserved for known callers and addresses that signed for that key in the last hour) and node-wide (`signatureChecksPerSecond` 500), so strangers naming a key cannot stop its owner at a known address; stale timestamps and used key-and-time pairs are refused before the signature is checked. Signature checks are synchronous, so a cap on concurrent checks would always be one; the per-second cap bounds their cost instead.
- Decision (security review): a connection answers at most `maxRequestsPerSocket` (100) requests and lives `connectionLifetimeSeconds` (60; 900 for an exact address with a live session), closed once its request in hand is answered; Live streams are exempt, bounded by their own limits. IPv6 clients are also capped per /48 (`ipv6AggregateBits`, `maxConnectionsPerAggregate` 128), so 29 addresses or one /56 can no longer hold the general pool with slow keep-alive.
- Decision (security review; known addresses and the crowded mode superseded by the 2026-12-22 review below): begins have their own per-address limit and never count towards the all-addresses budget; only finishes do. Loopback and exact addresses an owner signed in from have a second all-addresses budget of the same size, so a crowd of addresses cannot stop a known owner signing in. Begins from other addresses share 240 a minute and at most 512 of the 1024 outstanding challenges, so known sources always have the other half. A full failure table never refuses an address (that let cheap failures lock every new address out for an hour): the oldest entry is evicted and counted (`failuresEvicted` in `refused.summary`), at most 60 new addresses enter it a minute, and past that untracked addresses share 30 attempts for the rest of the minute.
- Decision (security review): thresholds count different people, not passkey owners. An owner made by an invite records `invitedBy` (the owner who began the invite) and counts as that owner, followed back to a claimed or confirmed one, until the host runs `activeagent owner-confirm` (as the agent's user, never root), which sets `confirmedAt`; the agent enters `owner.confirm` in its audit log from the store, as it does `owner.add`. Unconfirmed owners can sign but add no person. An `owner.invite` that gives `approve` needs the highest configured threshold (2 with action windows, for break-glass), capped at the people with `approve`, so a single-owner node can still add a second approver, who then waits for the host. Owners invited before this change have no `invitedBy` and count on their own.
- Decision (security review): a Live viewer opened in a passkey session carries the session's id hash and ends when the session ends (logout, idle, 8 hours, owner removed; a hook from the login code, and the 2 s sweep as a backstop), and never outlives the session's 8 hours.
- Decision (security review): the 15-minute idle limit runs from the owner's own use, not from any request: a `POST`, or a `GET` the page marks with `x-owner-activity: 1` after a click, key or touch (throttled to one every 30 s). The page's polls renew what it shows but not the session, so an open tab no longer keeps a session alive for 8 hours. The header is a page convention, not a security boundary: code running in the page could set it.
- Decision (security review): `maxConnections` (default 1024) and `maxConnectionsPerAddress` (default 32, counted by socket address before the TLS handshake; an IPv6 client by its `ipv6PrefixBits` prefix, default /64, as for the sign-in limits; IPv4-mapped as IPv4) cap held connections; three pools: general, `reservedConnections` (default 64) used only once general is full and only by the exact address of a live passkey session (set at sign-in, cleared when the session ends, at most `maxConnectionsPerAddress` each), and `localConnections` (default 32) only for loopback and trusted proxies. Nobody is exempt from the per-address cap except loopback and proxies, which are bounded by their pools; a live-session address gets four times the cap; the 10 s handshake timeout stays. `allowFrom` is documented as the main control, with the carrier-NAT lockout the per-address failure limit can cause.
- Decision (security review): entries anyone can cause without signing in (unauthenticated refusals, refusals naming a pinned key, failed sign-ins) go through one budget. Each is tallied per (reason, owner or key, address key; IPv6 by prefix) in a bounded aggregate. A detailed entry is written for the first of each (reason, key) in an hour and the first few (3) from each address for a key in an hour, up to 30 a minute per key counting only what passed the per-address limit; with no key, for the first of each reason and the first from each address for that reason in an hour, up to 60 an hour per reason on its own. No allowance is shared across reasons or keys. Each minute with anything not written gets one `refused.summary` with exact totals per reason, the 20 largest tallies, the 20 most recent addresses and keys (recency, so a source cannot fill them first), the eviction count and `overCeiling`. Tallies (2048) are LRU-bounded. The limit counters are keyed by reason and owner or key only (bounded by construction, never evicted, so an address flood cannot reset them); per-address counts (16384) are never evicted and, once full, fail closed (no extra detail). A backstop ceiling of 200 a minute and 2000 an hour applies to detailed entries naming no key, of all reasons together. The earlier per-minute caps for unauthenticated refusals (30) and failed sign-ins (60) are removed. Written refusals carry `client {address, newAddress}`. Owner refusals and volatile collapsing are unchanged.
- Decision (security review): an RS256 key needs a 2048 to 4096-bit modulus (leading zero bytes not counted) and an odd exponent of at least 3. Synced (backup-eligible) passkeys stay accepted, with the flags recorded; the docs say that the platform account then protects the node too. Cancel needs the approve role, as the code always did; the comments said any owner.
- Not yet: the host-side helper for container runtimes (handler interface v0 above), `owner.remove` and adding a second passkey to an owner from the dashboard, an off-host anchor for the audit head, and the dedicated security review of the login code before any public address.

## Slice 3 as built (the updater)

`packages/updater` (`@activeledger/activeupdate`) installs engine and agent releases from npm and runs external components through the handler interface v0; `packages/agent` adds the Updates tab and the routes that pass approvals to it. Config keys, the socket's routes and example units are in `packages/updater/README.md`.

- **Process.** The updater runs as the node user (the owner of the install folder), never as root, from a config owned by root that it cannot write. It listens on a Unix socket (0660, group of the agent) or a loopback port. The agent is its only client and holds no node-write rights.
- **Approvals verified twice.** The agent passes the approval record with each owner's grant (salt, grant time, assertion). The updater recomputes every challenge from the binding, verifies each assertion with node `crypto`, and checks node, action, component, version, target, hash, expiry, the cancel window, single use (its own nonce store), revocation, the action window or break-glass, and the threshold.
- **Catalog.** `{schemaVersion, sequence, issuedAt, expiresAt, revoked, entries, signatures}`, one Ed25519 signature per signer over the canonical catalog, a threshold of signers pinned in the updater config. Entries carry `component, kind, version, target, integrity` (npm) or `sha256` and `url` (external), optional `minBuild`, `maxBuild` and `notes`.
- **Runs.** `approved -> window-check -> preflight -> stage -> apply -> health -> done`, or `rolling-back -> rolled-back` (or `halted`); every step in the updater's own hash-chained log, mirrored by the agent as `update.step`; state fsynced before each step.
- Decision: one catalog signature covers every entry, so version, target and integrity are signed together; per-entry signatures (a single-entry link checked on its own) are not built.
- Decision: the same catalog sequence is accepted again only with the same content hash; a lower sequence, or the same sequence with other content, is refused.
- Decision: owners sign every approval field the updater acts on: id, action, node, target, version, hash, params, nonce, issuedAt, expiresAt, owners needed, break-glass and the cancel window, plus the time of each grant. A grant outside the approval's signed life does not count, and the cancel window runs from the last signed grant time (the longer of the signed window and the updater's `approvals.cancelSeconds`).
- Decision: only credentials pinned in the updater's root-owned config count (`approvals.approvers`: owner key hash, credential id, public key hash). Roles, owners and credentials in the copy the agent writes are not trusted; a new passkey counts once the host operator pins it with `activeupdate approver-add`. An enabled config with no approvers is refused.
- Decision: login and approval challenges carry fixed prefixes (`al-login-v1`, `al-approve-v1`), so an assertion for one kind is not accepted as the other.
- Decision: an owner's cancel of an update or rollback approval is passed to the updater as a revocation of its nonce. A revocation only refuses, so it needs no signature; the agent's audit entry names the owner. The updater also refuses a record that is not in the approved state.
- Decision: every approval and update route goes through one approve-role gate in the agent; reads (`/o/approve/pending`, `/o/updates`) stay open to every owner.
- Decision: an external component's release needs the catalog signed by the threshold of the signers its profile entry pins (`components.<id>.signers`, `threshold`); a component that pins none is refused.
- Decision: npm releases are installed from the verified tarball into `releases/<component>/<version>-<hash>`; the switch is `current/<component>`, a symbolic link replaced by a rename, and going back is the same switch. The tarball's sha512 is compared with the signed integrity before its members are listed, and members outside `package/`, links, absolute paths, `..` and duplicates are refused. The tarball must contain an `npm-shrinkwrap.json` whose sha256 is the catalog entry's signed `shrinkwrap`; every dependency in it must resolve to the configured registry over https with a sha512 integrity. Dependencies are installed with `npm ci --ignore-scripts --omit=dev` from that lockfile, with a root-owned npmrc (registry pinned, passed as both user and global config, `npm_*` environment removed) and a fresh cache folder per run. The approval binds the tarball's integrity, which covers the lockfile inside it. Engine and agent releases must ship an `npm-shrinkwrap.json`; `scripts/check-package-contents.mjs` checks one that exists is in the tarball with https and sha512 entries, and lists the updater-managed packages that have none.
- Decision: a release that needs a higher build than the node runs (`minBuild`) is not offered; "return to previous" is refused when the previous release's `maxBuild` is below the node's build, or when the build cannot be read, when the previous release is below the pinned `catalog.minVersions`, or when it is revoked in the last verified catalog. An operator rollback is an approved action inside the action windows (`rollback` is in the default windowed actions); the automatic rollback after a failed health gate and break-glass are not windowed.
- Decision: after a restart, a run before apply ends as `interrupted` with nothing changed and paused components started again (a paused component is recorded before it is stopped); an npm run in apply or health starts the node and runs the health gate again; an external run in apply or health is sent `health` again and `rollback` when that fails; a run rolling back rolls back again. A first install (no previous release) that fails its health gate stops the node and ends `halted`; the failed release is never started.
- Decision: the health gate reads the node's `/a/status` (version, build, `transactions.sinceStart`, which is required), the node's log for `logFailCodes` (at least one, required) as a `code` field of JSON lines, store agreement at configured URLs, and an optional operator attestation. Before and after each status read, /proc must show exactly one socket listening on the status address or a wildcard covering it, held by the pid in `node.pidFile` (or its children), the same socket both times; when /proc cannot be read the gate refuses, unless `health.ownerCheck` is `false`, which drops the check. An agent update passes health when the agent's `/o/hello` answers with the new version.
- Decision: JSON log lines (`log.format` `"json"`) change only how the engine writes a line, never what contract code sees. Contracts get the same `ActiveLogger` object as before (same members, same text, same `fatal()` error, same throws); with JSON on, its line handler is swapped for one that does the same conversions of the logged values and writes them as one JSON object. A line is marked `vm: true` (and gets no top-level `code`) when it is written while contract code runs, tracked with an AsyncLocalStorage set only while JSON lines are on (it follows the contract's timers and promises, and listeners it adds are bound to it); when code from a contract's folder is on the stack (a getter or `toJSON` the host runs later), checked only for lines that are written; or when it is about a value the VM caught from contract code (a WeakSet, also filled only while JSON lines are on). When the origin cannot be worked out the line gets no code. The writer, file descriptor and attribution state are captured when JSON lines are turned on; no static of `ActiveLogger` is read per line, and a contract's assignment to `ActiveLogger.log` applies only while contract code runs (`log` becomes an accessor in JSON mode only). The attribution and the line writer use built-ins taken when the logger loads (no live prototype method, no spread or iteration, a null-prototype line serialised with the saved JSON.stringify), and a line written while Object.prototype or Array.prototype carries toJSON, vm, code or error gets no code. In JSON mode `ActiveLogger.log` is a non-configurable accessor (contract code gets a handler that always writes as the contract's); with JSON off it is untouched. Host work a contract sets off (volatile and stream reads, the unhandledRejection handler) runs outside the contract's context; the default namespace contracts are trusted. The file is opened O_NONBLOCK, reopened after a rotation (path checked every 5 s and after a failed write), written whole with a fresh line after a partial write, and msg and data are capped at 64 Ki characters. With JSON off, `sandboxed()` is the function it was before (no extra runContract frame on a contract's stack). Known differences, hostile contracts only: setting `ActiveLogger.log` to a non-function or redefining it breaks the whole worker's logging in text mode but only the contract's in JSON mode, so mixed text/JSON networks can diverge on such a contract. Limit: contracts run in the node's process and can write the log file themselves; this design only keeps the logger from being the way to do it. An earlier version gave contracts a separate `ContractLogger` that put their text on one line; it changed what contracts could call and what `fatal()` returned, and was removed.
- Decision: roll slots are a daily `roll.start` in `roll.timezone`, one `slotMinutes` slot per node in `roll.order`. The slot is checked at window-check and again right before apply, handlers get it as `{start, end}`, and a run is refused when it is asked for if no minute of the slot is inside the action windows.
- Decision: the cancel window runs from the last signed grant and also from when the updater first saw the approval (the agent shows each completed update or rollback approval to the updater; first sight is recorded per nonce). A cancel reports whether the updater had already used the approval and stops that run when it has not reached apply; the agent keeps a cancelled record cancelled.
- Decision: the config states `approvals.thresholds.update` and `.rollback`, bounds `approvals.cancelSeconds` to 0-240 inside the 300-second approval life, and refuses repeated signer ids or keys and repeated approver credential ids or public key hashes. On a loopback port (`socket: ""`) every request carries `tcpSecret` from the config as a bearer token; the agent reads it from `updaterSecretFile`.
- Decision: catalog entries may carry `validFrom` and `validUntil` (ISO); an entry outside them is not offered or installed (`NOT_YET`, `EXPIRED`), inside the catalog's own expiry.
- Decision: a release link (`?component=<id>#sha256=<hex>`, the entry's sha256 or the hex of its sha512 integrity) goes through `POST /o/updates/link`; the agent refuses `URL_CHECKSUM` unless it is the hash of the entry the signed catalog offers, the approval binds it as `params.linkSha256`, and the updater checks it again against the entry it installs.
- Decision: an installed version that is unknown or not x.y.z is refused as `DOWNGRADE`, unless the root-owned config lists the component in `firstInstall` (a fresh host; removed after the first install). Every npm component needs a pinned `catalog.minVersions` entry (x.y.z).
- Decision: return to previous for an external component has no release folder: the handler gets `apply` with `approval.action: "rollback"` and the `backup` it answered when it applied the release being replaced; that backup is recorded with the release.
- Decision: the profile threshold must be a whole number from 1; the profile's sequence is stored like the catalog's (lower refused, the same sequence only with the same content).
- Decision: revocations of the last verified catalog are kept in the state folder; return to previous uses them when the catalog cannot be read and is refused when no catalog was ever verified.
- Decision: used and revoked nonces are kept 30 minutes and pruned by age; a full store (10000) refuses new nonces and never evicts one. A nonce must be 8 to 64 characters of `A-Za-z0-9_-`. `/seen` and `/revoke` take no owner proof and are limited to 120 a minute; an unreadable first-seen file is started again.
- Decision: a halted run leaves `halted.json` in the state folder; no new run starts until `activeupdate clear-halt` is run on the host.
- Decision: a tarball with an `.npmrc` or `.yarnrc*` anywhere is refused, and npm ci runs with `--replace-registry-host=never` (was `always` until 2026-12-21: npm then moved every https URL in the shrinkwrap, a codeload.github.com archive too, onto the registry host). The shrinkwrap is checked first, so every URL npm fetches is the registry's or on `registryExtraHosts`.
- Decision: the config, npmrc, profile, catalog file, registry CA and every handler executable, and every folder above each up to `/`, must not be writable by the updater's user.
- Decision: a handler request's `deadline` is the timeout the runner enforces (the profile's seconds, capped per phase).
- Decision: preflight checks free disk, free memory (`preflight.minFreeMemBytes`), the node's health, store agreement and the run lock; `health.requireCommitted` requires a transaction committed since the start (an operator's test transaction on a quiet network); the health after a rollback checks the version and that the status comes from the node's own process.
- Decision: the Updates page, opened from a release link carrying `sha256` (fragment or query), checks it with `/o/updates/link` before any approval; a `URL_CHECKSUM` refusal opens no approval, and an accepted link's hash goes into the approval as `params.linkSha256`.
- Decision: trusted files (config, npmrc, profile, catalog file, registry CA, every absolute handler argument) are checked along the path as named, each symbolic link judged as itself and required to be root-owned, and along the folders above the resolved target. Every entry must be root-owned and not writable by the updater's user, its group or others; a sticky folder may be group or other writable.
- Decision: `/seen` and `/revoke` have separate rate buckets (120 a minute each); the agent tries a rate-limited revoke again.
- Decision: numeric config values must be numbers (whole numbers for bytes, counts and milliseconds); profile phase timeouts are whole seconds from 1 to the phase cap; free memory comes from `process.availableMemory()` where node has it.
- Decision: only a run that reached apply halts the host; an unexpected error before apply ends the run `refused`. `halted.json` is written before the state, so a crash between them still leaves the host halted.
- Decision: a handler's `backup` answer must be `{sha256: 64 hex, id: up to 256 characters}`; anything else is a protocol error.
- Decision: used, revoked and first-seen nonces are kept until past both 30 minutes of store time (a stored mark that moves with the monotonic clock) and the approval's wall-clock expiry plus 5 minutes of skew. Each store keeps the highest wall-clock time it has seen; while the clock reads more than a minute below it, approvals are refused (`CLOCK`, in the update log). After a clock that ran ahead is set right, `activeupdate clear-clock` on the host lowers the marks.
- Decision: the last verified catalog is kept signed and verified again (its expiry aside) before return to previous uses its revocations. Return to previous does not apply the previous entry's `validUntil`, and revocations published after the last successful fetch are not seen while the catalog cannot be read.
- Decision: the trust walk fails closed: a dangling link, a loop or a component it may not examine is refused; a file not there yet is judged by the deepest folder above it that exists. CLI commands that change state (`clear-halt`, `clear-clock`) refuse root, need a real state folder owned by the user running them, and read and write only through the helpers that refuse links and use random temporary names.
- Decision: the updater restarts the agent itself after an agent update and after its rollback, with `agent.restart` or `agent.stop`/`agent.start` from its root-owned config (argument arrays, no shell, the node commands' timeout and process-group kill); a config listing `components.agent` without them is refused. The agent's health stays its `/o/hello` version check.
- Decision: `agent-share/` is made at install time as root, outside the node's folder because the node's user owns that folder and could replace anything in it (`install -d -o al-agent -g al-agent -m 0755 /var/lib/activeledger/agent-share`, with `updaterPasskeys` and `approvals.passkeys` pointing there; the slice 4 installer scripts will do it, with `agent/` and `owner/`). The agent writes the passkey copy there only when it owns the folder and no group or other can write it; otherwise it audits a refusal (once per reason). The node only checks the folder after writing its public config and logs a warning, never changing it; the check is never fatal. The updater reads the copy with its safe reader and refuses to start unless the copy and its folder are owned by root or `approvals.agentUser`, not by its own user, not writable by it, group or others (a link on the way must be root-owned), with every folder above root-owned and closed. The node-folder search permission stays as it is.
- Not yet: an "ever installed" marker per component that warns in `/status` when a component listed in `firstInstall` already has an install on record.
- Not yet (health): the counters, log and store-agreement checks after a rollback; a test transaction the updater sends itself; memory or ring checks in the node beyond free memory on the host.
- Decision: on a loopback port the updater authenticates the agent with the shared secret, but the agent does not authenticate the updater: a process that takes the port while the updater is down receives the secret and the grants it is sent (grants are single-use and node-bound). The Unix socket (0660, the agent's group) is the recommended transport; peer credentials (SO_PEERCRED) are not read.
- Not yet: the `compose-image` handler (built by the operator against the interface), neighbour-home and quorum checks in preflight, the catalog link and QR delivery, signed revocations (the owner's own assertion on cancel), and the live suites for the updater.

## Slice 4 as built (install wizard and installers)

`docs/guide/dashboard/wizard/` (the page), `scripts/dashboard-install/install.sh` and `install.ps1`, `scripts/make-installer-release.mjs`. Guide: `docs/guide/dashboard/install.md`.

- Decision: the page is published on GitHub Pages with the docs; the installers, their signatures, the single-file page and `RELEASE-HASHES.md` are GitHub release assets. No other host or domain.
- Decision: the page is static and runs only in the browser: `wizard.js` (pure logic, own sha256 and base64, randomness passed in) and `ui.js` (DOM only); the CSP allows no connections and nothing from elsewhere. Only the theme is stored (`wizard-theme`).
- Decision: the release's installer sha256 (and, when signed, its Ed25519 public key) is stamped into `wizard.js`; unstamped, the page shows a preview strip and the all-zero hash never matches, so it fails closed.
- Decision: the command downloads the installer from the GitHub release of that version over https only, checks its sha256 (and the `.sig` with `openssl pkeyutl -rawin` when signed), then runs it with the config by value: canonical JSON (keys sorted, no whitespace) in base64, with its sha256 beside it.
- Decision: the config sha256 catches a damaged or cut paste only (a plain `sh` cuts a pasted line at 4095 bytes); it does not stop an edit of the whole command. The page shows it and the installer prints it first, for the owner to compare.
- Decision: every embedded value goes through `shQuote` / `psQuote`, though user values are inside the base64; both are property-tested with hostile strings (shQuote through a real `sh`).
- Decision: the claim secret is 120 bits as 24 Crockford base32 characters in six groups; only its sha256 is in the config. It is shown once; making a new one needs a new command; a new command keeps the current secret.
- Decision: the config expires (1 hour, 24 hours by default, 7 days; never more than 30 days) and may pin the host name (full name or first label, any case).
- Decision: the wizard and the installer's embedded node helper validate every field the same way and refuse, never fix up; a config JSON that is not canonical is refused.
- Decision: `tls.mode` `self-signed` is accepted by the installer besides `off`, `local-ca` and `files`; the wizard offers local CA, files and off.
- Decision: the installer may run a command that writes the node's `config.json` as the node's own user (it replaces "the installer needs the node installed and run once and never edits the node's config"). For a new node it runs `activeledger --setup-only`, then `activeledger config apply --setup <file>`, both through `runuser` as the node user and never as root; it never writes that file itself, never touches the node's data, and does not start the node. For a node that is already set up it needs `config.json` and `.identity` in the node folder, leaves the config alone, and prints turning the dashboard on as a next step.
- Decision: it refuses when `al-agent` is in the node user's group, when the node's group is `root` or `al-agent`, or when `/var/lib/activeledger` is not root-owned or is writable by group or others.
- Decision: packages are fetched with `npm pack`, checked against the pinned sha512 integrity, and installed with `npm install -g --ignore-scripts <tarball>`; the release shrinkwrap pins the dependency tree.
- Decision: `agent-share` is made, and put in the agent unit's `ReadWritePaths`, with the agent (first only with the updater; config changes need it too).
- Decision: the updater unit is installed but not enabled; `update.json` has `enabled: false`, `approvers: []`, `nodeId: ""` and covers the engine only, with target `linux-<arch>-node<major>`.
- Decision: a re-run reports what is right as `unchanged`, replaces a file only when its bytes differ (keeping `.bak-<stamp>`), and restarts a running agent when its config or unit changed; a port moving to 1024 or above removes the socket unit it made.
- Decision: the manifest records only what the installer made; it never records `owner/`, an existing `/var/lib/activeledger`, or a package that was there before at another version. `--uninstall` acts only on manifest paths from a fixed list, uses `rmdir` on empty folders only, and says what it kept. The agent's folder has a line of its own (`agent-dir`), which is never removed, only given to root.
- Decision: a re-run keeps `allowFrom`, `trustedProxies` and each stricter threshold of an existing `agent.json`, and warns with the names of its other settings that the new file does not carry (top level, and under `tls`). An existing file that cannot be read stops the run before anything is changed.
- Decision: before `--uninstall` removes `al-agent`, the kept `agent/` goes to root, top down through open folder handles, without following links, and refusing hard-linked files and entries that do not belong to `al-agent` (all checked before the first change; root's are accepted only when a stopped run is taken up again); a marker in it (`.kept-by-uninstall`) lets a later install give it back, bottom up. If it cannot be given to root the user is kept, with a manifest that lets `--uninstall` be run again.
- Decision: a dry run prints `agent.json` and `update.json` in full and does not fetch the profile; `tls-info` is tried 5 times after a real run.
- Decision: Windows gets configuration only (`%ProgramData%\Activeledger`, Administrators and SYSTEM only), no services: the agent's start checks are written for Unix. The Windows command checks the sha256 but no signature (PowerShell has no built-in Ed25519).
- Decision: `make-installer-release.mjs` stamps the installers, `wizard.js` and the single-file page, signs when given a key, writes `RELEASE-HASHES.md`, and uploads nothing.
- Decision: `install.sh` refuses when any folder on the way to `/etc/activeledger`, `/etc/systemd/system`, `/var/lib/activeledger` or `/opt/activeledger` (links resolved first) is not root-owned or is group- or other-writable; stricter than the agent, a group-writable folder is refused even when the group is root's.
- Decision: it refuses a node folder that is a link, is not owned by the node user, or is group- or other-writable; and refuses links and hard-linked files at its targets.
- Decision: every owner or mode change is made on an `O_NOFOLLOW` handle, checked by device and inode before and after.
- Decision: an existing `owner/` or `agent/` with the wrong owner or mode is only reported (the run still succeeds); `--fix-modes` corrects them; `--uninstall --fix-modes` is refused.
- Decision: the install log's folder (`/var/log`, group-writable on Ubuntu) is not checked; the log is guarded by `noclobber` and the link and hard-link checks.
- Decision: `install.ps1` creates its folder and files with a protected Administrators+SYSTEM-only ACL at creation (a temporary file, then a move), and refuses an existing folder or file that is a link or junction, has another owner, inherits, or grants access to anyone else.
- Decision: `install.ps1` needs Windows PowerShell 5.1 (it uses .NET Framework overloads), not pwsh 7.
- Decision: installer release 5.16.0 is unsigned (no signing key was used): the commands check sha256 only. The docs wizard is stamped for it; the hashes are in the install guide.
- Not yet: macOS (the wizard says so and gives no command); the first-boot startup script and QR codes; role, network and neighbourhood questions.
- Not verified: a real systemd host, root, `useradd`, npm against the registry, `runuser ... tls-info` and the profile download (tested only with stand-in commands in a temporary root); Windows (`install.ps1` untested on any real Windows host, checked statically only, no PowerShell here); a real iPad or Safari (headless Chromium at iPad size only); `shellcheck` was not run.

## Whole-design review: fixes and simplification (2026-12-22)

A last independent review of the whole agent found no way past authentication or the approval thresholds from the
network. What it asked for, as built:

- Decision: at apply (and the updater routes' same check), a grant from an owner no longer listed is dropped; if the
  people left are fewer than the approval needs, it goes back to `pending` and the refusal is written as `approval.refused`.
- Decision: `owner.add` carries how the key came: `enrolled (claim)` or `enrolled (invite <id>)` for a passkey this
  agent enrolled, `found in file, no enrolment` for one that appeared in `passkeys.json` any other way, `owners file`
  for a signed key, `label changed` for a new label. The enrolment is passed through `ownersChanged`.
- Decision: the docs state the limit plainly: whoever can write as the agent's user (or code inside the agent) can
  add an `approve` owner, set `confirmedAt` and rewrite the unkeyed chain and its checkpoint consistently; only the
  browser-held head is off the host. Operators compare the passkey copy with `owner.add` and `approval.use` before
  `activeupdate approver-add`, and pin no unconfirmed invited owner, since the updater counts pinned approvers.
- Decision: the one-hour sign-in failure lockout of a shared address is documented with restart as the way to clear
  it; no `clear-limits` command.
- Decision: a known address has one meaning: loopback, a trusted proxy, or an exact client address with a live
  passkey session (`AgentServer.knownSource`, passed to the sign-in code), plus, for a signed-key request's signature
  reserve only, `OwnerAuth.signedFrom(key, address)` within the last hour. The persisted `seenAddresses` (now with
  the time last seen, 90 days) only sets `newAddress` in the log; the per-owner `seenFor` list and the audit
  budget's seen allowances (`seenPerKeyPerMinute`, `seenPerAddressPerMinute`) are removed. Behind a trusted proxy the
  known address is the client's, not the proxy's. This supersedes the two earlier security-review decisions on seen
  addresses above.
- Decision: the claim marker is still written before the first owner, and removed again when that owner cannot be
  stored, so a failed write leaves the claim open; troubleshooting names `activeagent claim-reset` for a marker left
  by a stop in between.
- Decision: the `passkeys.json` lock removes a stale lock only if its inode is still the one judged, as the audit
  log's lock does. The agent's path does not wait at all (not even an async 1 s): the sign-in and approval code is
  synchronous, and the CLI holds the lock for milliseconds, so a held lock answers `503 busy, try again` with
  `Retry-After: 1` at once. The CLI still waits up to 5 s.
- Decision: `/ca.crt` and `/ca.mobileconfig` are built once when the certificate loads (and again when it changes),
  not at each request, and take a token from the per-address request bucket like every other request (429 past it).
- Decision: the audit budget keeps: the first of each reason per hour (per key, or naming none), a key's first per
  minute, up to 3 per key and address an hour (256 addresses a key), up to 60 per reason an hour for entries naming
  no key, the minute summary with counts and the most recent addresses and keys, and one byte cap a UTC day for each
  pool (8 MiB naming a key, 8 MiB not, 1 KiB an entry) with `audit.ceiling` once an hour. Removed: the firsts'
  quarter pool, the per-reason eighth, the per key and address day cap, the absolute ceiling (`overAbsolute`), the
  per-key minute allowance (30) and the 200 a minute and 2000 an hour ceiling for unkeyed entries. Firsts are not
  written past the cap: the reasons and keys are bounded, but their product a day is not small. Worst case a day:
  16 MiB detailed, 1440 summaries of at most about 13 KB (measured with 300 long reasons, 128 keys and 64 Ki IPv6
  prefixes), 24 ceiling entries of about 2 KB: about 35 MB. A flood naming one key can use up the keyed pool for the
  day; other keys' failures are then in the summaries only (accepted for one cap).
- Decision: the sign-in "crowded" mode (`AUTH_NEW_TRACKED_PER_MINUTE` 60, `AUTH_UNTRACKED_PER_MINUTE` 30) is folded
  into the shared budgets: every failure enters the table, and the shared finish (120) and begin (240) budgets bound
  how fast new addresses arrive. Kept: per-address begin, finish and failure limits, the challenge cap with half for
  known sources, and the failure table's oldest-first eviction, counted. The flood tests still hold: a million
  begins leave a known and (the next minute) a fresh owner able to sign in, and a full table locks out no new address.
- Decision: the reserved connection pool (`reservedConnections`, 64) is removed. Kept: the local pool for loopback
  and trusted proxies, `maxConnections`, the per-address cap (four times for an exact address with a live session),
  the per-/48 cap, connection lifetimes and `maxRequestsPerSocket`. With the general pool full, a signed-in owner's
  new connection waits like any other; `allowFrom` is the control for a reachable address.
- Decision (FINAL design of the sign-in limits; judge later findings against this line): per client address key
  (IPv6 by /64) 10 begins and 10 finishes a minute and 20 failures an hour (then refused to the end of the hour,
  cleared only by a restart); begins from addresses that are not known share 240 a minute and at most 512 of the
  1024 challenges; finishes share 120 a minute, with a second 120 for known sources (loopback, trusted proxies, exact
  addresses with a live session); the failure table holds 4096 addresses, a new one replaces the entry with the fewest
  failures (oldest first, counted as `failuresEvicted`), an entry at the failure limit is never evicted, and a table
  full of lockouts takes no new address (which still meets the shared budgets, never a refusal). Known limits: new
  addresses share budgets with an attacker during a large distributed flood, and a shared address is locked out with
  whoever fails behind it; `allowFrom` or a front proxy or firewall is the control for a reachable node.
- Decision (FINAL design of the audit budget; judge later findings against this line): unauthenticated refusals and
  failed sign-ins are tallied per (reason, key, address); first entries (a reason's first in the hour, per key or
  naming none, and a key's first in each minute) are written; others: per key, 3 per address an hour (256 addresses)
  and 60 per key an hour; naming no key, the first per address and reason, 60 per reason an hour, 30 a minute and
  250 an hour for all; then one cap a UTC day per pool (8 MiB keyed, 8 MiB not, 1 KiB an entry), of which 25% only
  first entries may use; `audit.ceiling` once an hour when a cap stops an entry; a `refused.summary` each minute that
  dropped anything. Worst case about 35 MB a day (16 MiB detailed, 1440 summaries of at most about 13 KB, 24 ceiling
  entries). Known limits: naming several pinned keys every minute can use up the keyed reserve (1440 firsts a key a
  day), then only summaries are written; a flood of one reason uses up its own hour; on the unkeyed pool one reason
  can use up the shared 30 a minute and 250 an hour, so other reasons' per-address detail beyond their first is lost
  in that time (accepted: firsts, a key's first per minute and the summaries still carry it). Supersedes the 2026-12-22 line
  above that removed the firsts' reserve.
- Decision (connection limits, as final): a distributed source can fill the general connection pool, and a signed-in
  owner's new connection then waits like any other; connections already open keep working (sessions on them too),
  and the local pool keeps loopback and trusted proxies reachable. `allowFrom`, or a front proxy or firewall, is the
  stated requirement for a node reachable from the internet (remote.md and security.md use the same words). An
  agent listening off loopback with `allowFrom` unset warns once at start on stderr, writes `listen.exposed` (address,
  tls mode, allowFrom unset), and shows `exposedWithoutAllowFrom` in `/o/status` and an Access tile on Status.
- Decision: the sign-in failure reasons the log names are a fixed list (`LOGGED_REASONS`: the sign-in code's own and
  the WebAuthn checks an owner may need to tell apart); any other is `passkey not accepted`. The learned set of up to
  128 reasons is removed.


## Owner roles, invites and owner changes from the dashboard (unreleased)

Owners asked for invite codes from the page and for basic permissions (read only, no updates). Built in
`packages/agent` with an Owners card on Status; the guide page is `docs/guide/dashboard/owners.md`.

- Decision: the roles extend the existing `roles` list rather than adding a second permission model: `read` (shown as
  view), `entry`, `update`, `approve`, `owners`. They are flags, not levels; `read` is every owner's floor. The pinned
  owner line above (`roles: read|approve`) now takes these five.
- Decision: every route is checked by the agent, sessions and signed requests alike; a refusal is `403` with the
  reason and the roles that would do, and `permission.denied` in the audit log through the existing collapsed class
  (first of an owner, route and reason in a minute, then the repeat count). No new limiter.
- Decision: only `approve` counts towards a threshold. `update` and `owners` let an owner begin (and run, and cancel)
  the actions of their kind; their own grant is signed and kept but adds no person. An approver who loses `approve`
  during the cancel window no longer counts at apply.
- Decision: `entry` gates `GET /o/entry` (copy our entry). No route writes an entry; one added later takes this role.
- Decision: backward compatibility by a file marker, `rolesVersion: 2`, in `passkeys.json` and `owners.json`. Without
  it, `read` reads as `read`+`entry`, and `approve` as `update`+`approve`+`owners`, which is what those roles allowed;
  the new names are not taken from such a file. An older agent drops the new names and the marker.
- Decision: the claim gives every role; a new invite gives `read` only unless it names more.
- Decision: invites take `params.hours` (1 to 24, 8 by default), carry the approval id as their id, are listed without code or hash,
  are revoked without an approval (it only takes access away; `invite.revoke` is logged), and the code is compared with
  each held hash in constant time. They stay in memory; a restart ends them.
- Decision: the invite code is shown once in the page as `/#invite=<code>`: the fragment is not sent to the agent, and
  the page takes it out of the address bar on load.
- Decision: `owner.remove` and `owner.roles` are approval actions with the `owners` role, refused when they would leave
  no owner with `approve` or none with `owners`, checked at begin and at apply. Giving `approve` follows the invite rule
  (highest threshold, capped at the approvers there are); taking it away, or removing an approver, needs the same,
  with the target counted (their own grant is their consent), so no fewer approvals than configured can take an
  approver out. A lost approver the rest cannot outvote is removed on the host. (A first version capped this at the
  approvers other than the target; review found that let fewer approvals than configured remove an approver who could
  still sign.)
- Decision: `owner.remove` and `owner.roles` always get the cancel window, even with one approval needed.
- Decision: at apply an owner change is checked against the owners as they are then: for `owner.roles` the target's
  roles must still be `params.from`, and for every owner action the threshold computed now must not exceed the one the
  approval was given; otherwise 409 and a new approval.
- Decision: `owner.remove` and `owner.roles` join `owner.invite` in the action windows' default list.
- Decision: the Owners card shows the last sign-in address redacted (IPv4 /16, IPv6 /32), from memory since the agent
  started; no address is written to disk for it.
- Decision: an invite's `invitedBy` is the person its beginner counts as (`personOf`), and `removeOwner` points the
  removed owner's unconfirmed invitees and open invites at the person it counted as, so removing an owner in the middle
  of a chain never splits one approver into two people.
- Decision: an invite keeps the key hashes of its makers: the owner who began the approval and the owner who ran it and
  was shown the code. It is accepted only while both are owners with `owners`, checked against the store at begin and
  finish. `removeOwner` and `setRoles` revoke the others at once, and the 2 s sweep does so after a change on the host
  (`invite.revoke`, by the agent). This is apart from `invitedBy`, which only counts people.
- Decision: the Approve dialog shows owner changes from the approval record's params (roles, from, hours, key hash),
  not the before and after text the page that began it sent.
- Decision: `ready()` gives the updater a copy holding only the grants of owners who hold `approve` now; the updater
  stays without roles.
- Decision: an owner change that would leave fewer approver people than the highest owner-action threshold is refused,
  unless there were fewer already.
- Decision: the cancel window of a removal or role change is for the other owners (`approve` or `owners`); the owner it
  is about cannot cancel it on that ground, so nobody can veto their own removal or reduction. Such a change has a
  cancel window of at least 10 seconds. The floor is applied at use, not in config validation, so an agent with
  `approvalCancelSeconds: 0` still starts.
- Decision: going back to an older agent and forward again maps roles as for an older file; this is documented, not
  avoided. Keeping the new roles under another key does not help, since an older agent rewrites each owner from the
  fields it knows.
- Decision: invites are valid 8 hours by default (1 to 24); revoking an invite stays direct, without an approval.
- Decision: `/o/audit` redacts client addresses (as on the Owners card) for owners without `owners`, and gives them no
  `hash`, `prev`, head or first hash (each covers the full address, so 16 hidden bits could be tried), only the agent's
  own chain check. They cannot verify the chain themselves, and their browser keeps no audit head.
- Decision: `entry` is a convenience role, not a confidentiality boundary: the entry adds only the host address and
  public keys to what `/o/config` and the approval records show.
- Not yet: adding a second passkey to an owner from the dashboard; `owners.json` keys are still changed on the host.

## Config and neighbourhood, slice 1 as built

- Decision: the dashboard will propose config changes, owners approve them, and a separate command on the host, run by the node's own user, applies them. In this slice the command (`activeledger config`) and the wizard exist; the agent is unchanged and neither reads nor writes `config.json`.
- Decision: owners with a `config` role may see neighbour addresses, with one audit entry for each viewing session. Built in slice 2, below.
- Decision: one change file for every source: `{v, kind, ops}` with optional `id`, `node` and `base`. Unknown fields, operations and settings are refused. `self`, `chain.id`, `consensus.reached`, `build` and `dashboard.*` are for a first setup only; after it only the nodes, `debug`, `autostart.restore` and `catchUp` can be changed.
- Decision: names, and nodes whose key is not known, are kept in `owner/neighbours.json` and never in `neighbourhood`: an entry without a key stops the node, and entries are compared as text when a network is asserted.
- Decision: the start check refuses only while a first setup still waits for keys, or while a change to the nodes was cut off halfway. A node added later without a key never stops a running network from restarting; it is named in a warning.
- Decision: `config-backups/<time>.json` holds `config.json` and `owner/neighbours.json` together, so a rollback restores a matching pair. The order of writes (mark, config, nodes) leaves a node that starts as before or says why not, wherever it is cut off.
- Decision: the validator is in the engine's CLI package, not `packages/options`, because reading a key needs `activecrypto`, which `packages/options` does not depend on.
- Decision: the wizard asks for the node's own setup only when its release block has `"setup": true`, which `make-installer-release.mjs` stamps, so the published page keeps working with the 5.17.0 installer.
- Not yet: fetching a key from an address, reload instead of restart. The rest is in slice 2, below.

## Config and neighbourhood, slice 2 as built

- Decision: the agent proposes and records, the command decides. The agent keeps proposals in `agent/config-changes.json` and, once approved, writes `{change, approval}` to `agent-share/changes/<id>.json`. `activeledger config` verifies each passkey assertion again against `/etc/activeledger/config-policy.json` (root-owned, its own list of approvers, apart from `update.json`), with the code the updater uses, moved to `packages/agent/src/verify.ts`.
- Decision: the node and the command write what the agent may know: `owner/config.state.json` (addresses, key hashes, the settings that may change, and `base`) and `owner/changes/<id>.json` (results, without addresses; the last 50). The agent mirrors each result once into its audit log, and those of changes made on the host at most 30 an hour.
- Decision: an approval of `config.change` lives 24 hours, is bound to the sha256 of the canonical change, and is kept over a restart of the agent. A change of the neighbours needs the highest configured threshold and has a cancel window of at least 60 seconds with one owner too.
- Decision: the command runs the cancel window from its own first look as well, by the host's clock, because the agent chooses the times in an approval. It records what it saw, used and found withdrawn in `config-backups/used-approvals.json`. A withdrawn approval is never taken again.
- Decision: a grant of `config.change` counts only from an owner with both `approve` and `config`. The first design let any approver grant it, and they would have seen only counts and a hash, since addresses are shown only with `config`. The number needed still follows all approvers, so taking `config` from someone does not lower it. The command does not read roles, which come from the agent: the administrator pins only owners with both, and `approver-pin` warns about others.
- Decision: when an approver is removed or loses a role, or the audit log's chain is broken, an approved change ends with the reason instead of waiting for another approval, because the host takes a file that was removed as withdrawn.
- Decision: the claim gives every role but `config`, and an existing owner does not get it. `owner.roles` grants it. Changed after 5.25.0: the claim gives `config` too, since without it the Network tab lacked Nodes, Changes and Settings and did not say why. An existing owner still does not get it, and the host still pins who may approve.
- Decision: the agent has its own copy of the operation checks, since the CLI depends on the agent and not the other way round. The tests run both over the same operations.
- Decision: text from the agent (labels, names, reasons) is printed with control and bidirectional characters removed and its length limited.
- Decision: a file that may no longer be applied is removed before anything is written, since a full disk must not keep a cancelled change available. A change that was published and whose file is gone when the agent starts is ended, not published again.
- Decision: a result of the host stands over what the agent decided meanwhile: a change that was cancelled or expired but had been applied is shown as applied.
- Decision: "in use" comes from `started` in `owner/config.state.json`, which only the node's own start writes, with the config it started with. A start with the config a later applied change left takes the earlier ones it was made on top of into use too; after a start with any other config they read "superseded".
- Not yet: fetching a key from an address, keys other than RSA and Ed25519 from the dashboard, reload instead of restart. The public config is not written again by `config apply` while the node is stopped.
