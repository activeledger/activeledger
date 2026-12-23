# Upgrading

What changes for a running network when its nodes move to a newer release: 5.12.x and 5.13.x, then 5.14 to 5.16, then the changes after 5.16.0. Builds and the order to upgrade nodes in are in [How many nodes, consensus, builds and upgrades](nodes.md).

## Moving from 5.13 to 5.16

5.14.0, 5.15.0 and 5.16.0 add the node dashboard, its agent and updater, and JSON log lines. They have no wire change and no new build level, so upgrade the nodes in any order and leave `build` alone. Everything new is off unless you turn it on (`dashboard.*`, `log.*`); see [Configuration](configuration.md) and [The node dashboard](../dashboard/index.md).

## Changes after 5.16.0

These apply to a node that runs a release with the changes below. None of them changes `build`.

- **Admin routes and a reverse proxy.** `/a/hybrid/*` and `GET /a/admin-reload` from loopback need `security.adminToken` when the request carries a proxy header (PROXY protocol, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` or `Via`) or when `security.trustedProxies` is set; a listed neighbour's access to `/a/admin-reload` is unchanged. The loopback detail of `/a/status` and `/a/locks`, and loopback reads of `POST /a/stream`, need it only when the request carries a proxy header. Without a token those routes answer 403 (or leave the detail out). If a reverse proxy or tunnel fronts a node, set `security.adminToken` (letters and digits, for example `openssl rand -hex 32`) in its `config.json` and restart it. The `activeledger hybrid` and `activeledger reload` commands send the token from the same file. See [Security](security.md#which-addresses-may-talk-to-a-node).
- **`CORS` is read.** From this release the `CORS` list is applied: `["*"]` (the generated default, and a missing or `null` key) allows every origin as before; a list of origins allows exactly those; an empty list, or one with no usable entry, allows no origin. A browser app that calls a node whose `CORS` is not `["*"]` must have its origin in the list. SDKs, the CLI and other nodes are not affected. See [Configuration](configuration.md#less-common-keys).
- **Start-up warnings.** A node logs a warning at start when `build` is below `51103`, when `security.trustedProxies` is set and `security.adminToken` is not, and when `CORS` has an entry it cannot use or lists no origin.

## Networks below build 51103

A node whose `build` is below `51103` logs a warning at start naming its build. Raise `build` to `51103` or later on every node: first upgrade every node to 5.11.3 or later, one at a time, keeping `build` as it is, then raise `build` on every node as described in [Builds](nodes.md#builds). A network that also moves to 5.13 can go straight to `51300` by following [Moving to build 51300](#moving-to-build-51300).

## Storage

- The store answers only requests whose `Host` is loopback, its bind address (with `0.0.0.0` or `::`, each of this machine's addresses), this machine's host name, or the host name in `db.url`, such as a container or service name. From 5.12.1 the last two are added for you. Any other name a node or tool uses to reach the store, such as a reverse proxy, goes in `db.selfhost.allowHosts`. See [configuration](configuration.md).
- Reading a database's info (`GET /<name>`) no longer creates a database that does not exist; it answers 404, as CouchDB does. Create one with `PUT` or by writing a document to it. The node's own databases are still created when the node reads their info at start-up: the default names (`activeledger`, `activeledgererrors`, `activeledgerevents`) always, and other names from `db.database`, `db.error` and `db.event` because the node passes them to the store it starts. A store started on its own (`db.autostart` false) with other names should be started with `ACTIVE_STORAGE_DATABASES` set to those names, comma separated, or have them created with `PUT` first.
- POST and PUT bodies are taken as `application/json`. From 5.12.1 a caller that sends no `Origin`, such as a contract writing a database it is allowed through `security.namespace.<name>.policy.allowDatabases`, may also send `text/plain` or no `Content-Type`. A browser page other than the explorer the store serves is refused.

## Hybrids

- A hybrid no longer follows redirects from its upstream. An `http://` upstream behind a proxy that redirects to `https://` now fails: set the `https://` URL in the hybrid's configuration.

## Contracts

- The signatures map a contract is given (`this.sigs`) has no prototype. Code that calls `this.sigs.hasOwnProperty(key)` fails; use `Object.prototype.hasOwnProperty.call(this.sigs, key)` or `key in this.sigs`.
- `setState()` stores the JSON form of the state, and `getState()` after it returns that form: values with a `toJSON` (such as a class wrapping a bigint) come back as what their `toJSON` answers, dates as strings, and `undefined` fields are gone. A state object whose class has its own `toJSON` is taken by its own fields, as in 5.11.
- From build `51201` a transaction that names one stream twice in `$sigs`, or has a `__proto__`, `constructor` or `prototype` key there, is refused. Below that build the signatures map is built as in earlier releases.

## Moving to build 51300

5.13.0 adds build `51300`. A 5.13.0 node left at an earlier build behaves as 5.12.2 at that build, so nodes on 5.12.2 and 5.13.0 work together while every `build` stays below `51300`.

1. Upgrade every node to 5.13.0, one at a time, keeping `build` as it is. After each node, send a transfer and see it committed before moving to the next.
2. Upgrade every hybrid to 5.13.0 (they send the request signature a supernode at `51300` requires). A 5.12.x hybrid cannot reach a supernode at `51300`.
3. Add `$data: true` to the `$tx` of every transaction that writes a contract's data document, such as an admin transaction that changes a fee structure. Transactions that only read it need nothing.
4. When every node and every hybrid runs 5.13.0, raise `build` to `51300` on every node.

Raising `build` on some nodes before every node runs 5.13.0 splits the network: a node at `51300` refuses transactions and commits a node below it accepts. From `51300`:

- A signature in `$sigs` is accepted only as standard base64 with its padding (what a key's `sign()` and every Activeledger SDK produce). The same bytes written another way (no padding, line breaks, spaces, the URL-safe alphabet) fail the signature check (`1220`). A client that builds its own signature text must use standard padded base64.
- A contract's data document (`setContractData`) is written only under its own contract id (`<contract id>:data`), and is stored in its JSON form, as stream state is. A commit that would write a data document under any other id, or under an id that is not a string, is refused with `1240`.
- A transaction that writes its contract's data document must declare it, with `$tx.$data: true`. A commit that writes it without the declaration is refused with `1241` and nothing of it is written. Every node locks the data document for a declared transaction, so two writers through one contract run in turn and the second is answered `Output Stream Position Incorrect` where it came second; it can be sent again. A transaction that only reads the data document needs nothing. The lock is taken under `$contract` as the transaction spells it, and a contract's label and its id take different locks: every transaction that writes one contract's data must name it the same way (always the id, or always the label), or two of them can run side by side. Declared writers of one contract run one at a time on each node (readers take no lock), which suits occasional writes such as a fee change, not a counter every transfer updates. Below `51300` a declared transaction is locked the same way and an undeclared write is accepted as before.
- A supernode serves `/h/*` only to requests that carry `x-hybrid-request-signature`, a signature over the key, timestamp, method, `Host` header, path with query, and a hash of the body. A proxy in front of a supernode must pass the `Host` header, the path and the query through unchanged (not decoded or re-encoded), or the supernode answers 401.
- A contract's connection to a host name is checked by every address the name resolves to. A loopback address is treated as a connection to this machine: refused unless the namespace has `allowLocalhost`, or its `security.contractEgress.allow` list names that host or address without a path. A contract that calls a local service through such a name (a hosts file entry, a Docker `extra_hosts` alias) needs one of those. Private network addresses are not affected.

One new option applies at any build, and changes nothing until it is set:

- `security.contractEgress.verifyTls` (off by default) makes the `HTTP` toolkit verify certificates for a contract's `https` requests.

One storage change applies at any build:

- An absolute `db.selfhost.dir` is used as given. Up to 5.12 it was taken as relative to the node's working folder, so `/var/lib/al` opened `<working folder>/var/lib/al`. When 5.13.0 finds no databases in the absolute folder but finds them in that earlier place, it keeps using the earlier place and logs a warning naming both folders; nothing is moved or copied. To use the absolute folder, stop the node and move the database folders there (or set `db.selfhost.dir` to the folder in use). A relative `db.selfhost.dir` is unchanged.

The one id for a signed transaction (the same `$tx` gets one `$umid` however it is sent, and is answered `Transaction Exists` inside its `$expire`) is build `51103` and is unchanged.
