# Upgrading to 5.12

What changes for a running network when its nodes move to 5.12.x. Builds and the order to upgrade nodes in are in [How many nodes, consensus, builds and upgrades](nodes.md).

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
