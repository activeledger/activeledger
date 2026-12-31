# Sending a transaction

A transaction is a signed JSON message that asks a contract to change the ledger. This page shows what one looks like, how to sign it, and how to read the reply.

You need an identity first. See [Identities](identities.md).

## The shape

Every transaction is one JSON object posted to a node. The top level has three fields; the real content is inside `$tx`, which is the part you sign.

```json
{
  "$tx": {
    "$namespace": "myorg",
    "$contract": "…contract stream id…",
    "$entry": "transfer",
    "$i": { "…your stream id…": { "amount": 5 } },
    "$o": { "…another stream id…": {} },
    "$r": { "prices": "…a stream id…" }
  },
  "$selfsign": false,
  "$sigs": { "…your stream id…": "…base64 signature…" }
}
```

| Field | Required | What it is |
|---|---|---|
| `$tx.$namespace` | yes | The namespace the contract lives in. `default` for the contracts that ship with Activeledger. |
| `$tx.$contract` | yes | Which contract to run. In `default` this is a name (`onboard`, `namespace`, `contract`). In your own namespace it is the contract's stream id, optionally with a version: `<id>@=0.0.1`. |
| `$tx.$entry` | no | A word the contract can read to decide what to do. The built-in `contract` contract uses `update`, `lock` and `unlock`. Leave it out if the contract does not use it. |
| `$tx.$i` | yes | Inputs. The streams that are authorising this transaction. Each key is a stream id; each value is whatever data the contract expects. Every input must be signed. |
| `$tx.$o` | no | Outputs. Streams the contract may change but which do not have to sign. Keys are stream ids. |
| `$tx.$r` | no | Read-only streams. Key is a name of your choosing, value is a stream id. The contract can read them but not change them. A missing id does not fail the transaction: the contract reads `{ "notFound": true, "code": "LEVEL_NOT_FOUND" }` under that name instead. |
| `$tx.$expire` | no | A date and time (ISO 8601). The node you send it to refuses the transaction after this date, and starts no new attempt at one it already has, or one that is still waiting there for a busy stream. Setting it also stops the same transaction being accepted twice; see below. |
| `$tx.$leader` | no | `true` asks for leader mode: the node that owns the stream runs the transaction alone and commits as soon as its own vote is yes, without waiting for the other nodes' votes. It only applies when the transaction writes one stream (or streams owned by one node), and the contract has to accept it too; otherwise it is a normal transaction. It is part of what you sign. See [Leader mode](operate/nodes.md#leader-mode). |
| `$selfsign` | no | `true` only when onboarding, when the signer has no stream id yet. |
| `$territoriality` | no | A node reference. That node writes first: the transaction is sent to the node that has to be entered for it, and is not broadcast. Not signed, and not compatible with `$broadcast` or with `$tx.$leader` (a transaction with both is refused). See [Territorial mode](operate/nodes.md#territorial-mode). |
| `$sigs` | yes | One signature per key in `$i`, under the same key. |

In `$i` and `$o` you can use a label instead of a stream id as the key, as long as the value has a `$stream` field holding the real id, for example `"sender": { "$stream": "…id…", "amount": 5 }`. `$sigs` still uses the stream id. If you mix the two, put the labelled entries first.

A stream id can also carry a prefix of your own in front of the 64 character id, such as `AL<id>`. Only the last 64 characters count, so the node uses the real stream and stores it without the prefix. Sign under the same spelling you used in `$i`, as the prefix is part of the signed transaction. A signature sent under the bare id for a prefixed input is refused.

Only the streams in `$i` and `$o` are locked while the transaction runs. Two transactions touching the same stream are run one after the other.

!!! warning
    Sending the same signed transaction twice runs it twice. The node stamps each arrival with its own time and that time is part of `$umid`, so a repeat is a new transaction. If you set `$tx.$expire`, the time is left out of `$umid` and a repeat is refused with `Transaction Exists`. Set it on anything you might retry. From build `51103` the `$umid` of such a transaction is the hash of `$tx` alone, so it is the same however the request around it is written; before that level it is the hash of the whole request as received, less the fields only a node sets. A second copy of a transaction that is already being processed, with signatures that do not match its `$tx`, is refused with `Input Signature Incorrect`; it does not take the first copy's place.

    A node that has to repair its own streams while it processes a transaction can resend it under a new umid. That umid is not one you can work out from what you sent, but the node remembers the one you can, until `$expire`, and refuses a repost of the same bytes to that node with `Transaction Exists : <umid> (resent as <new umid>)`. Every node that commits the transaction notes the umid it was first given, so a repost sent to any node is recognised once it has committed. Until then only the node that resent it knows, so to retry safely, send it to the same node, or look up the umid (and the `resent as` umid) first.

!!! note
    When a stream is busy, the node you sent the transaction to tries it again, several times. Each attempt has to start before `$tx.$expire`; after that the answer is `Transaction Expired`. An attempt that is still waiting for the stream on that node at the date has not started: it is not run or sent to the other nodes, and gets the same answer. In territorial and leader mode the node you send to may pass the transaction to another node; it then waits, and the date is checked, on that node. If you sent the same transaction to more than one node, it is under way as soon as one of them runs it. Once the node has the stream and runs the transaction, the attempt is under way. It is not stopped at the date and can still commit. That normally takes no more than about 7 seconds for each node, and can take a minute or more if a node stops answering. A node that gave up waiting for the stream copies what the others committed, and can show the old revision for about 30 seconds more (longer if its `catchUp` setting is off). Before you sign a replacement, wait that long after `$expire` and read the stream, on more than one node if you can. Without `$expire` there is no date after which the node stops trying.

## Signing

The node checks the signature against the public key stored in each input's identity stream. You sign the `$tx` object, as a JSON string, with your private key.

```js
const { ActiveCrypto } = require("@activeledger/activecrypto");
const fs = require("fs");

const keyPair = new ActiveCrypto.KeyPair("rsa", fs.readFileSync("identity.key", "utf8"));

const txBody = { $namespace: "myorg", $contract: "…", $i: { [streamId]: { amount: 5 } }, $o: {} };

const tx = {
  $tx: txBody,
  $sigs: { [streamId]: keyPair.sign(txBody) },
};
```

What `sign` does, if you are writing your own client:

- The message is `JSON.stringify($tx)`: the object exactly as it will be sent, with keys in the same order. Any change after signing, even reordering keys, makes the signature invalid.
- `rsa` signs with RSA-SHA256. `secp256k1` signs with ECDSA over SHA-256. The post-quantum types sign the raw UTF-8 bytes with their own scheme.
- The signature is base64.

Sign with every key named in `$i`. A stream can have more than one authorised key; if it does, give an object of signatures instead of a string, keyed by each key's hash (the SHA-256 of the public key).

## Sending

POST the JSON to the root path of any node. The default port is 5260.

```
curl -s -X POST http://127.0.0.1:5260/ \
  -H "Content-Type: application/json" \
  --data @tx.json
```

The node passes the transaction to the contract, asks the other nodes to vote, and when enough agree (the `consensus.reached` percentage in `config.json`, 60 by default) writes the result. The reply comes back when that has happened, or when it has failed.

## Reading the reply

On a 3-node network a successful reply looks like this:

```json
{
  "$umid": "f3a1…",
  "$summary": { "total": 2, "vote": 2, "commit": 1 },
  "$streams": {
    "new": [ { "id": "…", "name": "…" } ],
    "updated": [ { "id": "…", "prev": "…" } ]
  },
  "$responses": [ { "balance": 12 } ]
}
```

The node you sent to replies as soon as consensus is reached, so the counts in `$summary` cover only the nodes whose answers it had by then, not the whole network.

| Field | Meaning |
|---|---|
| `$umid` | The transaction's id: a SHA-256 of the transaction (of `$tx` alone from build `51103`, when `$expire` is set). Use it to look the transaction up later. |
| `$summary.total` | How many nodes' answers the node you sent to had when it replied. On 3 nodes expect `2`; on a single node, `1`. |
| `$summary.vote` | How many of those voted yes. |
| `$summary.commit` | How many of those it knows have written the result. Normally `1` (itself). If this is `0`, no node is known to have written it. |
| `$summary.errors` | Present only when something went wrong. A list of messages, one per node that reported a problem. |
| `$streams.new` | Streams this transaction created: `id` and the `name` the contract gave each one. |
| `$streams.updated` | Streams it changed: `id` and `prev`, the `$umid` of the previous transaction that changed that stream. |
| `$responses` | Values the contract chose to return, one per node that returned something. Absent if none did. |
| `$leader` | `true` only when leader mode was asked for and used. The reply is that one node's answer, committed before the rest of the network has voted. It is a strong sign, not network confirmation. Absent otherwise. |

The HTTP status is 200 whether the transaction succeeded or failed; look at `$summary`. A status of 500 usually means the body was not a transaction at all (`Invalid Transaction`), and 413 means it was larger than the node allows (`security.maxRequestBytes`, 16 MB by default).

`commit` greater than zero means the transaction is on the ledger. `commit` of zero means it is not, and `errors` says why, unless one of them starts with `Result not confirmed`: then it may be, and you have to look. A transaction sent with `$instant` is answered before it commits, so there `0` says nothing either way.

`"$instant": true` goes beside `$tx`, not in it. The node that runs the transaction answers as soon as it has voted yes itself, and the network then votes on it and commits it as any other transaction. Before you use it:

- Look the `$umid` up to see whether it committed. If the votes do not agree, the node does not send it again, and you are not told.
- The node that answers is the one that runs it. A territorial or `$leader` transaction can be passed to another node, and that node gives the answer. A `$leader` transaction the contract accepts is answered after that node has committed it.
- Send transactions on one stream to the same node. A later one waits there until the one before it has ended.
- When votes are missing, the stream can stay held until the voting timeout (about 70 seconds). A later transaction on it then gets `Busy Locks`.

When the node you sent the transaction to did not commit it, and the votes do not show that it cannot commit, that node asks the others for up to 3 seconds before it replies. It reports the transaction as committed only when it finds the streams of enough nodes for consensus at the revision this transaction gave them. In that reply `commit` is the number of nodes whose streams were found there, whether they ran the transaction or copied its result, so it can be more than `vote`, and `$responses` can be missing values the contract returned while it committed. In every other case, such as a stream that a later transaction has already changed, the reply has `Result not confirmed`.

A node that refuses a transaction in `verify` or in its `commit` step, before it writes anything, says so to the others: the contract's own refusal, `VM Init Failure`, `Deterministic Stream Name Exists` or a contract-data refusal. When enough nodes have refused, the reply comes at once with their errors and without `Result not confirmed`. Enough is more than what rules out consensus, because nodes take a result they lack from the others: three of four nodes, or all of three, when consensus is 60%. The network then does not hold the transaction. One node that did not say it refused may still have written it on its own; the others do not take it from there.

Votes of no have the same effect as soon as they rule out consensus: two of four nodes, or two of three, when consensus is 60%, and one node for a `$unanimous` transaction. The reply then comes at once with the errors heard so far, whether or not the other nodes have answered. This is a vote of no by the contract (`Vote Failure`), a stream position, a signature or a lock. For a `$unanimous` transaction a stream position reported by another node does not count, as that node repairs its copy and votes again.

Otherwise the node waits up to 10 seconds for the others to vote or commit. If the votes then rule out consensus, the reply has the errors alone. If they do not, the node asks the others for up to 3 seconds more, and a result it cannot confirm carries `Result not confirmed`. Expect this, and up to about 13 seconds in all, when:

- a node refused in `commit` while another is down or slow, or runs 5.21.0 or older, which does not tell the others;
- the nodes did not all refuse in `commit`;
- the transaction was sent with `$territoriality` and the contract itself refused in `verify` on a later node, or in `commit`.

Read the other error first: it is the reason the node you sent to refused. Allow for that time in the client's timeout. Then look up the `<umid>` in the message a little later: if it is there the transaction was committed, and if it is not, correct what the error names and send a new transaction. Sending the same one unchanged gets the same refusal.

### A transaction passed to another node

In [territorial mode](operate/nodes.md#territorial-mode) and [leader mode](operate/nodes.md#leader-mode) the node you send to may pass the transaction to another node and give you that node's reply. When it has no reply to give, the body has an `error` instead of a `$summary`. Check for `error` whatever the HTTP status is.

| `error` | What it means |
|---|---|
| `Result not confirmed, check the streams before sending this transaction again` | The other node took the transaction and did not answer within 150 seconds in territorial mode or 60 in leader mode (60 in both when it was not available to begin with), or the connection to it closed after a long wait. The transaction may be committed, or may still commit. |
| `Request Failed` | The other node could not be reached, or the connection to it closed early. In the second case the transaction may be committed. |

After either, see [Before you send it again](#before-you-send-it-again). Set the client's own timeout above 150 seconds in territorial mode, or 60 in leader mode, to receive the first of these.

### Before you send it again

Read the streams the transaction writes first. If they show it, it is committed and there is nothing to send. If they do not, it may still be on its way:

- **With `$expire`:** wait until that time has passed, and then about 7 seconds more for each node, or a minute or more if a node has stopped answering. That is the time an attempt under way at the date can take: one the node had started, not one still waiting there for a busy stream. A node that is catching up with the others can show the old revision for about 30 seconds more, so allow for that too, or read from more than one node. Read the streams again, and sign a new transaction only if they still do not show it. Before that time you can send the same signed transaction to the same node: if it is already on the ledger, the answer is `Transaction Exists`.
- **Without `$expire`:** no time is set after which it can no longer commit. Read the streams again a few minutes later, and sign a new transaction, with `$expire`, only if they still do not show it. Set `$expire` on transactions you may need to send again.

## Common errors

Each message in `$summary.errors` is the reason. A contract's own refusal is wrapped as `Vote Failure - "<reason>"` (`Verify Failure - "<reason>"` from its `verify` step), for example `Vote Failure - "Namespace Reserved"`. One message per list, the one from the node you sent to, ends with ` - Error <umid>:<time>`: the id of that node's error-log entry. Some messages have no suffix: `$sigs not found`, `Transaction Expired : <time>` and `Transaction Exists : <umid>`. The reasons you are most likely to see:

| Reason | What it means | What to do |
|---|---|---|
| `$sigs not found` | The transaction had no `$sigs` field. | Add signatures for every input. |
| `Result not confirmed, check <umid> before sending this transaction again` | The node could not tell in time whether the network committed the transaction. The other messages are the errors it had. | Look up `<umid>` a little later. Send the transaction again only if it is not there. |
| `Transaction Exists : <umid>` | The same transaction (one with `$expire` set) has already been accepted. | Nothing; it is already on the ledger. |
| `Transaction Exists : <umid> (resent as <umid2>)` | The same transaction (one with `$expire` set) was resent by the node under a new umid while it repaired its own streams. | Nothing; look up `<umid2>`. It is the one on the ledger, or the one that failed. |
| `Invalid key <key>` | The transaction has a key named `__proto__` somewhere in it. | Rename the field. |
| `Transaction has too many values` | The transaction holds more values (keys, array entries, typed-array elements) than one for every two bytes of `security.maxRequestBytes`. | Send less in one transaction. |
| `Transaction is nested too deep` | Objects and arrays are nested more than 1024 deep. | Flatten the data. |
| `Transaction contains an object inside itself` | A binary body holds an object that contains itself. | Send a plain tree. |
| `Transaction Expired : <date>` | `$tx.$expire` was in the past when the transaction arrived, or passed while it waited there for a busy stream or before the node could try it again (an earlier attempt may have committed). | Read the stream, then build and sign a fresh transaction. |
| `Input Signature Incorrect` | A signature did not match the key on the input stream. | Check you signed `$tx` exactly as sent, with the right key, and that `type` matches the key. |
| `Input Signature Expired` | The key that signed has passed its expiry date. | Sign with a key that is still valid for that stream. |
| `Self signed signature not matching` / `Self signed publicKey property not found in $i <label>` | An onboarding transaction was wrongly formed: the signature does not match the `publicKey` in `$i`, or the `$i` entry (named by its label) has no `publicKey`. A bad self-signed signature can take about ten seconds to be refused, where other errors come back in milliseconds. | See [Identities](identities.md#onboard-the-identity). |
| `Stream(s) not found` (as `Stream(s) not found - Error Default Error Id`) | A stream id in `$i` or `$o`, or the contract id, does not exist on this node. A missing `$r` stream does not fail the transaction; see the `$r` row above. | Check the ids. If the node is new or behind, see [Restore](operate/restore.md). |
| `Input Stream Position Incorrect` / `Output Stream Position Incorrect` | This node's copy of a stream is at a different revision from the rest of the network. The node repairs itself. | Send the transaction again. |
| `Stream <id> lock cannot be changed (...)` / `Stream <id> owner fields can only be changed by the default namespace (...)` / `A stream can only be created for the namespace of its contract` / `A stream's state and meta must name the same stream` | The transaction tried to change a stream's lock or owner fields, or to create or write a stream in a way its contract may not. These are refused at commit. | Change locks only as the contract's own namespace rules allow. See [Contracts](contracts/reference.md). |
| `A contract can only write its own data document` | A contract wrote a `:data` document that is not its own (from build `51300`). | Write only the contract's own data document. |
| `Contract data needs the contract's id, not its label` | From build `51360` a contract called by its label has no contract data. Put the contract's id in `$contract`. |
| `setContractData: the transaction did not declare that it writes contract data, set $data: true in $tx` / `Contract data written by a transaction that did not declare it ($tx.$data)` | The transaction wrote the contract's data document without `$tx.$data: true` (from build `51300`; the first text from `51350`). | Set `$tx.$data` to `true` in the transaction that writes it. |
| `Self signed signature not found` / `Self signed - Must have inputs` | A self-signed onboarding transaction has no signature for its `$i` entry, or no inputs. | See [Identities](identities.md#onboard-the-identity). |
| `Stream contract locked` / `Stream namespace locked` | The stream only accepts transactions from a particular contract or namespace. | Use that contract. |
| `Read Only Stream Error` | The node could not fetch the `$r` streams from its own storage at all (the request to the storage service failed). It is not raised for an `$r` id that does not exist. | Check the node's storage service is running. See [Troubleshooting](operate/troubleshooting.md). |
| `Failed Network Voting Round - No Quorum` | Not enough nodes voted yes. | Read the other errors in the list; they usually say why the nodes refused. |
| `Not enough nodes are available, the transaction was not sent` | Fewer nodes than consensus needs have been available for a while (15 seconds unless set otherwise). No other node was sent the transaction. | Send it again once more nodes are up. See [When too few nodes are available](operate/nodes.md#when-too-few-nodes-are-available). |
| `Not enough nodes are available, the transaction was not sent again` | The transaction was tried, and could not be tried again for the same reason. The errors before it are those of that try. | If they include `Result not confirmed`, check that id first. Otherwise send it again once more nodes are up. |
| `Failed Network Voting Timeout - Too Few Nodes Available` | The transaction was sent, and then too few nodes were available for too long. | As for `Result not confirmed`. |
| `Failed Network Voting Timeout - Voters Timed Out` | Nodes did not answer in time. | Check the network is up. See [Troubleshooting](operate/troubleshooting.md). |
| `Verify Failure - "<reason>"` | The contract refused the transaction in its `verify` step. The quoted text is the reason it gave. | Read the contract. |
| `Vote Failure - "<reason>"` | The contract itself refused the transaction in its `vote` step. The quoted text is the reason it gave, for example `Vote Failure - "Namespace Reserved"`. | Read the contract. |

Every error is also stored on the node in its error database, with a numeric code (position errors 1200, read-only stream 1210, signature errors 1220 to 1235 and 1250 to 1260, lock and stream-change refusals 1238 and 1239, contract-data refusals 1240, 1241 and 1242, voting errors 1500 to 1510). You only need those if you are reading node logs; see [Troubleshooting](operate/troubleshooting.md).

## A worked example

Onboarding is the simplest complete transaction: it creates a stream and needs no existing identity.

The transaction, as sent (public key shortened):

```json
{
  "$tx": {
    "$namespace": "default",
    "$contract": "onboard",
    "$i": {
      "identity": {
        "type": "rsa",
        "publicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq…\n-----END PUBLIC KEY-----\n"
      }
    },
    "$o": {}
  },
  "$selfsign": true,
  "$sigs": {
    "identity": "NhXdc4fz9yX7BSo1R/PUSuI+HmcCAGrNz1yeYZ5AXNbk75rJnLcK7Dk4kocNSwrD6TCQ…"
  }
}
```

What happens on the node:

1. The node adds a timestamp and works out `$umid`. From build `51103`, for a transaction with `$expire`, it is the hash of `$tx` alone (the part the signatures cover), so the same signed transaction has the same id however it is wrapped; otherwise it comes from the whole message, or from build `51370` from `$tx`, `$sigs` and the timestamp.
2. `$selfsign` is set, so it checks the signature under `$sigs.identity` against `$i.identity.publicKey`.
3. It runs the `onboard` contract, which creates a new stream named `activeledger.default.identity.identity` and records the public key as the stream's authority.
4. The nodes vote, then write the stream.

The reply on a 3-node network, with the new stream id under `$streams.new`:

```json
{
  "$umid": "…",
  "$summary": { "total": 2, "vote": 2, "commit": 1 },
  "$streams": {
    "new": [ { "id": "…", "name": "activeledger.default.identity.identity" } ],
    "updated": []
  }
}
```

From now on that id goes in `$i` and `$sigs`, and `$selfsign` is left out. The next transaction to send is usually a namespace registration; see [Identities](identities.md#namespaces).
