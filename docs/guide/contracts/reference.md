# The contract API

Every method a contract author can call, grouped by what it is for. Names and signatures are those of `@activeledger/activecontracts`.

## Base classes

Your contract is the `export default` class of its file and extends one of these.

| Class | Adds | Use it when |
| --- | --- | --- |
| `Standard` | The three steps and everything below | Most contracts |
| `Event` | `this.event` for raising events | You want to raise events on commit |
| `PostProcess` | An extra `postProcess` step after commit | You need work done once the data is saved |
| `PostProcessEvent` | Both of the above | You need both |

## The steps you write

All return a promise. Resolve to continue, reject to refuse. A rejected string, or a thrown `Error`, becomes the reason the caller sees in `$summary.errors` of the reply.

| Method | Required | Called when |
| --- | --- | --- |
| `verify(signatureless: boolean): Promise<boolean>` | No | First, on every node. `signatureless` is `true` for a self-signed transaction. Without a `verify`, the transaction passes this step. |
| `vote(): Promise<boolean \| { leader: true }>` | Yes | After verify, when the transaction has `$i` inputs. Rejecting makes this node vote no. Resolving `{ leader: true }` is a yes that also accepts leader mode, but only for a transaction that asked with `$tx.$leader` and that leader mode applies to (it writes one stream, or streams owned by one node); on any other transaction it is a plain yes. See [Leader mode](../operate/nodes.md#leader-mode). |
| `commit(possibleTerritoriality?: boolean): Promise<any>` | Yes | When enough nodes voted yes. `possibleTerritoriality` is `true` on the node named by the transaction's `$territoriality`, when it set one. |
| `reconcile(): Promise<any>` | No | When this node voted no but the network reached consensus without it. Resolve `true` once you have brought the streams into line. |
| `postProcess(territoriality: boolean, who: string): Promise<any>` | With `PostProcess` | After commit. `territoriality` is `true` on the node named by the transaction's `$territoriality`; `who` is that node's reference. |
| `shutdown(): Promise<any>` | No | When the engine discards the contract instance after the transaction. |

For a read-only transaction, the engine calls the method named by `$entry`, or `read`, instead of vote and commit, and returns its result to the caller in `$responses`. Read-only means `$i` is left out of `$tx` entirely (an empty `$i: {}` still runs vote), and the message carries `"$sigs": {}`. Streams the caller lists under `$r` are available through `getReadOnlyStream(name)`. If the contract has no method of that name, nothing comes back and the reply has no `$responses`. See [Entry points](index.md#entry-points) for the shape of the message.

## What the contract can see

| Member | Type | What it holds |
| --- | --- | --- |
| `this.transactions` | `LedgerTransaction` | The `$tx` of the transaction: `$namespace`, `$contract`, `$entry?`, `$expire?`, `$i`, `$o`, `$r?` |
| `this.umid` | `string` | The transaction's unique id |
| `this.ActiveLogger` | | Logging: `info`, `debug`, `warn`, `error`, `trace`, `fatal`, each taking a message or an object and a message. Also importable from the package. |
| `this.ActiveCrypto` | | Hashing and key tools, for example `ActiveCrypto.Hash.getHash(data, "sha256")` |

In `$i` and `$o`, each key is either a stream id or a label, in which case the value carries `$stream` with the id. `getActivityStreams` understands both.

## Streams in the transaction

Methods on the contract itself for finding and creating streams.

| Method | Returns | What it does |
| --- | --- | --- |
| `getActivityStreams()` | `{ [id]: Activity }` | Every input and output stream of the transaction |
| `getActivityStreams(stream)` | `Activity` | One stream by id. You may pass the `$i` or `$o` entry itself; if it has `$stream`, that id is used. An id that is not in the transaction creates a new stream of that name instead. |
| `newActivityStream(name, deterministic?)` | `Activity` | Creates a stream. Its id is the sha256 of the transaction id and `name`, so every node makes the same id. Pass `deterministic` to use that seed instead, which makes the id reproducible outside the ledger; a seed that was used before is refused at commit. |
| `getReadOnlyStream(name)` | `any` or `false` | The state of a stream listed in `$r` under `name`, without `_id` and `_rev`. Marked deprecated in favour of the next method, but it is synchronous, which is what a `read` method needs. |
| `getAnyStreamReadOnly(streamId)` | `Promise<IStream>` | Fetches any stream's state from the ledger, read-only |
| `getMofSignatures(m)` | `boolean` | True when the signatures given to the contract have at least `m` entries. The count includes an empty `$sig` entry the node always adds, so one signature counts as 2, and any other `$sigs` keys the transaction carries. |
| `hasAuthorityStake(minimum, activity)` | `boolean` | True when the signers of `activity` hold at least `minimum` stake between them. An input's signatures are always verified; from build `51201` an output's are only given to the contract when `security.signedOutputs` verified them. Below build `51201` the signature map is built as earlier releases build it, so nodes on different releases give a contract the same signatures; from build `51201` a stream's verified signature is the one given, and a transaction that names one stream twice in `$sigs` is refused. |
| `getContractData<T>()` | `T` | The document kept for the contract itself, across transactions: `_id`, `_rev` and, under `data`, what `setContractData` stored. A transaction that declares `$tx.$data: true` gets its own copy of the content and may edit it in place before it calls `setContractData`. All others share the content with other transactions of the contract in the same worker, so treat it as read-only. See [Editing contract data](#editing-contract-data) |
| `setContractData<T>(data)` | `void` | Replaces that data. A new object is seen by the transaction itself only, until it is committed. The transaction declares the write with `$tx.$data: true`: from build `51300` it is refused otherwise, and from `51350` the call throws (see below) |

Stream names beginning `activeledger.default.` are reserved; creating one outside the `default` namespace throws.

## Working with one stream

`Activity` is one stream. Everything here applies to the object returned by `getActivityStreams` or `newActivityStream`.

| Method | Returns | What it does |
| --- | --- | --- |
| `getId()` | `string` | The stream id (`getName()` is the same) |
| `getState()` | `IState` | A copy of the stream's data, without `_id` and `_rev` |
| `setState(state)` | `void` | Merges `state` into the stream's data. The write is saved at commit. A `namespace` field is dropped unless the contract is in the `default` namespace. `state` is kept in its JSON form (a value's `toJSON` is used), so state read back inside the same transaction has the form it is stored in. |
| `hasSignature()` | `boolean` | True when this transaction carries a signature for this stream |
| `getAuthorities()` | `ILedgerAuthority[]` | The keys allowed to sign for this stream |
| `getAuthority(type?)` | `string \| undefined` | The first authority's public key, or its key type when `type` is `true`. Deprecated. |
| `setAuthorities(authority \| authority[])` | `void` | Adds or renews authorities. Only on an input stream or a stream created in this transaction. Re-adding a public key replaces its entry. Refused if it would leave no authority without an `expire`. |
| `setAuthority(pubKey, type = "rsa")` | `void` | Replaces all authorities with one key at stake 100. Same limits. Deprecated. |
| `deleteAuthorities(pubKey \| pubKey[] \| filter)` | `void` | Removes authorities by public key, list of keys, or a function that returns `true` for each to remove. Refused if nothing would be left, or nothing permanent. |
| `setContractLock(script \| script[])` | `boolean` | Only the named contract(s) may write this stream. New streams only. |
| `setNamespaceLock(namespace \| namespace[])` | `boolean` | Only contracts in the named namespace(s) may write this stream. New streams only. |
| `setReadLock(policy)` | `boolean` | Which namespaces may read this stream from another contract (`$r`, `getAnyStreamReadOnly`, `getVolatile`). New streams only, and the node must be at build `50600`. See [Who may read a stream](#who-may-read-a-stream). |
| `getCng(buffer?)` | `number` | A number derived from the stream's revisions. Not random; the same on every node. |

An authority (`ILedgerAuthority`) has `public`, `type` and `stake`, and optionally `hash`, `label`, `metadata`, `umid` and `expire` (an ISO date after which the key may no longer sign).

## Volatile data

Each stream can hold a second document of data that is kept outside consensus.

| Method | Returns | What it does |
| --- | --- | --- |
| `getVolatile()` | `Promise<IVolatile>` | A copy of the stream's volatile data, fetched from this node |
| `setVolatile(volatile)` | `void` | Merges into the volatile data. Saved at commit on this node. |

### Who may read a stream

By default any contract can read any stream, in any namespace, through `$r`, `getAnyStreamReadOnly` and `getVolatile`. A contract that creates a stream can narrow that with `setReadLock`:

```ts
this.newActivityStream("shard-1").setReadLock({
  volatile: [],            // nobody but the creating namespace
  state: ["my-namespace", "partner"],
});
```

Each part (`state`, `stream`, `volatile`) takes `"*"` (any namespace) or a list of namespaces. The creating namespace, recorded as `meta.ns`, and the `default` namespace can always read. A part you leave out takes its default: `state` and `stream` stay open to every namespace, `volatile` is the creating namespace only. A stream with no read lock is unchanged: it is readable by everyone, as before.

The lock is set when the stream is created and cannot be changed later; a transaction that adds, removes or edits it is refused (code `1238`, with the same check on the contract and namespace locks). It applies from build `50600`, the same level that ties a transaction's namespace to the contract that runs. Below that build nothing is enforced.

A transaction outside the `default` namespace may not change who owns a stream it writes, compared with the state the stream was loaded with. On a stream that has a `namespace` or `compiled` field (an identity that owns a namespace, or a contract stream) that is `namespace`, `identity`, `contract`, `compiled` and `locks`: none can be added, changed or removed. On any other stream it is `namespace` and `compiled`, which cannot be added; a plain `contract` or `identity` data field there can be written. A stream it creates may not have a `namespace` or `compiled` field. A stream it writes must be one it loaded or one it creates, and its state and meta must name the same stream. Such a transaction is refused with code `1239`.

The data a contract keeps with `setContractData` is written under its own contract id (`<contract id>:data`). From build `51300` a commit that would write a data document under any other id is refused with code `1240` (a label longer than 64 characters, which `setContractData` names by its first 64, is still the contract's own and is written under the whole label). Below that build nothing is enforced.

A transaction whose contract calls `setContractData` declares it in the transaction, with `$tx.$data: true`. Each node then locks the data document while the transaction runs (under `$contract` as spelled: a label and an id take different locks, so name the contract the same way in every transaction that writes its data), so two writers through one contract run in turn and one of them is answered `Output Stream Position Incorrect` (it can be sent again) instead of one update being lost. Declared writers of one contract therefore run one at a time on each node, which suits occasional writes such as a fee change, not a counter every transfer updates. A transaction that only reads it (`getContractData`) declares nothing and takes no lock, but it is still refused with `Output Stream Position Incorrect` when a write lands while it runs.

A write by a transaction that did not declare it:

- Below build `51300` it is accepted.
- From build `51300` the commit is refused with code `1241`.
- From build `51350` the `setContractData` call itself throws: `setContractData: the transaction did not declare that it writes contract data, set $data: true in $tx`. Add `$data: true` to the transaction. The answer depends on where the call is:

| Called in | Outcome from build `51350` |
|---|---|
| `verify` | The transaction fails: `Verify Failure`, with that message (code `1310`) |
| `vote` | The node votes no: `Vote Failure`, with that message |
| `commit` | The transaction is refused with code `1241` and that message, or `1240` when the contract has also changed the name it writes under (a name of 64 or more characters, or one with `:`); nothing is written |
| `postProcess` | The transaction is already committed and stays so; the rest of `postProcess` does not run. Contract data set here is never stored, declared or not |
| `read` (a transaction without `$i`) | The answer is `Read Error`, with that message. Below the build the call returns and nothing is stored |

A contract that catches the error in `verify`, `vote` or `commit` does not change the outcome: the commit is refused with `1241`. So is a write in the constructor, where the call does not throw. `getContractData` never throws for this.

From build `51360` contract data belongs to calls by id. When the transaction names the contract by a label, outside the `default` namespace, `getContractData` and `setContractData` throw `Contract data needs the contract's id, not its label`, and the transaction is refused with `1242` when it sets `$data: true`, or when the contract writes, even if it catches the error. A contract that uses no contract data can still be called by label, but [labels are deprecated](deploy.md#labels-deprecated).

From build `51370` contract data is read by the contract's id in every namespace, `default` included: `getAnyStreamReadOnly("<contract id>:data")` or `"$r": { "d": "<contract id>:data" }`. With a name that is not an id before `:data`, the read fails with `Contract data is read by the contract's id: use <contract id>:data`. In `$i` or `$o` such a name refuses the transaction with code `1243`.

From build `51360` a contract's connections to other machines use TLS (`https`, `wss`). One without it throws or fails with `A connection to <host>:<port> without TLS is not available to contracts`, unless the node's config lists the host in `security.namespace.<namespace>.allowHttp`. See [Configuration](../operate/configuration.md#security).

From build `51360`, with the storage guard on (the default), a package's own options on an `http` or `https` request are left out when Node does not know them, so packages such as `ws` and `ethers` work. What to know:

- `signal` works for `http`, `https` and `fetch`. It must be one of Node's own `AbortSignal`s.
- `fetch` takes a `Headers`, and a `Request` that has no body. Pass a body as text in the second argument.
- Options that change how the connection is made (`agent`, `lookup`, `socketPath`, `localAddress`), how it is verified (`rejectUnauthorized`, `ca`, `cert`) or how the answer is read (`maxHeaderSize`, `insecureHTTPParser`) are refused with `The option <name> is not available to contracts`. `fetch` has no `agent`, so one given to it is left out.
- `createConnection` is left out, because the node makes the connection. **A package that uses it to go through a proxy connects directly to the service instead.**

From build `51350` `this.transactions` is the contract's own copy of the submitted `$tx`. Changing it (setting `$data`, for example) declares nothing, and is not stored or passed on. Below that build a change a contract makes to it is stored with the transaction. So a value a contract blanks there is stored in full from `51350`: leave it out of the transaction, or send it encrypted. Do not edit `this.transactions`: copy the values you need. Only `$tx` is copied, not the signatures the contract is given.

The check is on `setContractData`, not on the object `getContractData` returns. Editing that object in place is not stopped: see the next section.

Send transactions that rely on a contract's first data write after that write has been answered. One sent while the write is still in flight can be refused with `Output Stream Position Incorrect`; it can be sent again.

### Editing contract data

**Declare `$tx.$data: true`, or make a deep copy, before you edit what `getContractData` returns.** Without the declaration the content is shared, and an edit in place can be seen by later transactions of the contract in the same worker until it refreshes the document. These are all edits in place:

- `const d = getContractData().data; d.n++; setContractData(d)`: `d` is the shared content. From build `51300` the commit is also refused with code `1241`, and from `51350` the `setContractData` call throws, as the write was not declared, but the edit before it was made.
- `const d = { ...getContractData().data }; d.fee.rate = 2`: the copy is shallow, so `fee` is still shared.
- `state.fee = getContractData().data.fee`, and then changing `state.fee.rate`.

A deep copy, `structuredClone(getContractData().data)`, is safe to edit.

!!! warning
    A read lock stops contract code that reads through the engine. It is not a sandbox. Contracts run in the node's worker process, as the node's user, next to its storage client, so a contract that deliberately goes around the engine (straight to the storage port or its local socket, or to the data folder) is not stopped by it. Treat it as a guard against mistakes and against contracts that follow the rules, and do not keep secrets such as key shares on a node that executes contracts you do not trust.

!!! warning
    Volatile data belongs to one node only. It is never shared with other nodes and never synced. Use it for a cache or a local note, never for anything another node must also know.

## Replying to the caller

| Method | What it does |
| --- | --- |
| `returnToRemote(data)` | Sends `data` back in the reply's `$responses` list. One entry per node that ran the contract. |
| `getRemoteAddr()` | The address the transaction arrived from |
| `findRemoteAddr(address \| address[])` | True when the transaction arrived from one of the given addresses |

## Events

Available on `Event` and `PostProcessEvent` contracts through `this.event`.

| Method | What it does |
| --- | --- |
| `this.event.emit(name, data)` | Records an event with the contract, the current step and `data`. Events are stored on the node and can be followed as they happen; see [The HTTP endpoints](../api.md). |

## Time

| Method | What it does |
| --- | --- |
| `this.setTimeout(ms)` | Asks for `ms` more milliseconds before the current step is timed out. Capped by the node's `contractMaxTimeout`. |

## Hybrids

A contract can also run on a hybrid node, which follows the network rather than taking part in consensus. These methods exist for that; [Contracts on hybrids](hybrid.md) explains when and how to use them.

| Method | On | What it is for |
| --- | --- | --- |
| `isSupernode()` | contract | True on a network node, false on a hybrid |
| `adoptFromSupernode(shape, options?)` | `Activity` | Declares what the network nodes write to this stream, so a hybrid can accept it |
| `adoptStreamsFromSupernode(streams, shape, options?)` | contract | The same for a list of candidate streams |

## Less common

| Method | What it does |
| --- | --- |
| `getInterNodeComms()` | Messages the other nodes' contract instances sent during their vote |
| `setThisInterNodeComms(data)` | The message this node's instance sends to the others |
| `clearAllInterNodeComms()` | Asks every node to clear those messages |
| `isExecutingOn(host)` | True when this node is `host` (as `host:port`) |
| `throw(location)` | Passes the transaction on to another ledger at `location` |
| `attemptDecrypt(data, safeMode = true)` | Decrypts data secured for this node's keys. With `safeMode` on, which is the default, the contract may no longer change state, authorities or locks, or create streams, because each node would decrypt something different. |

Using inter-node communications or `isSupernode()` makes the contract depend on the network nodes when it runs on a hybrid; see [Contracts on hybrids](hybrid.md).
