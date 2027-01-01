[![npm version](https://badge.fury.io/js/%40activeledger%2Factiveledger.svg)](https://badge.fury.io/js/%40activeledger%2Factiveledger) 
[![npm](https://img.shields.io/npm/dt/@activeledger/activeledger.svg)](https://www.npmjs.com/package/@activeledger/activeledger) 
[![MIT license](https://img.shields.io/badge/License-MIT-blue.svg)](https://lbesson.mit-license.org/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23-dark.png">
  <img src="https://raw.githubusercontent.com/activeledger/activeledger/master/docs/assets/Asset-23.png" alt="Activeledger" width="380"/>
</picture>

**[Website](https://agilitysciences.com/activeledger)** | **[Guide](https://activeledger.github.io/activeledger/)**

Activeledger is a distributed ledger technology. A network of permissioned nodes gossips transactions to each other, votes on them, and commits the ones that reach consensus, each node reaching its own conclusion by watching the same traffic rather than waiting on a single leader. Application logic lives in smart contracts written in TypeScript, executed in a per-transaction worker process and checked by a security scan at deploy time. Consensus is tracked per stream rather than globally, so unrelated transactions are voted on and committed at the same time.

![A stream in the Activeledger database explorer](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/explorer-stream.png)

*A contract's output, read back from a node's own database in the built-in explorer. It is the "hello" contract below, run on a local three-node network.*

## Try it in five minutes

You need **Node.js 24**, the version Activeledger is built and tested on. Everything below was run exactly as written on a clean local network.

### 1. Install

```bash
npm i -g --allow-scripts=classic-level,msgpackr-extract @activeledger/activeledger @activeledger/activerestore
```

> **The `--allow-scripts` flag matters on npm 11.19 and later**, which no longer runs install scripts by default. Activeledger's datastore builds a native LevelDB binding during install; without the flag the install succeeds and the failure only shows later, at runtime. On an older npm the flag is harmless.

### 2. Start a three-node network on your machine

```bash
mkdir testnet && cd testnet
activeledger --testnet      # creates instance-0, instance-1 and instance-2
node testnet                # starts all three; leave this running
```

![Creating and checking a local testnet](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/terminal-testnet.png)

The nodes answer on ports 5260, 5270 and 5280. Open a second terminal for the rest.

### 3. Write a contract

A contract is one TypeScript file: a class that extends `Standard`. Save this as `src/hello.ts` in a new folder:

```ts
import { Standard, Activity } from "@activeledger/activecontracts";

export default class Hello extends Standard {
  private message: string;
  private greeting: Activity;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    // "sender" is the label the transaction gives the signing stream
    this.message = this.transactions.$i.sender.message as string;
    return this.message ? Promise.resolve(true) : Promise.reject("A message is needed");
  }

  public commit(): Promise<any> {
    this.greeting = this.newActivityStream("greeting");
    this.greeting.setState({ message: this.message });
    this.returnToRemote({ greeting: this.greeting.getId() });
    return Promise.resolve(true);
  }
}
```

The transaction gives the signing stream the label `sender`, and the contract reads it by that label (`this.transactions.$i.sender`) rather than by its position in the list of inputs. It checks that a message was sent, then writes it to a new stream and hands the stream's id back. [Writing a contract](https://activeledger.github.io/activeledger/contracts/write/) explains each part, and builds a bigger one.

### 4. Deploy it and run it

`activeledger project` does the setup for you. Run it on its own to see every command:

![The activeledger project command](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/terminal-project.png)

In your folder (a git repository is best, so the key file can be kept out of it):

```bash
git init
activeledger project init --name helloorg --net testnet=http://127.0.0.1:5260,http://127.0.0.1:5270,http://127.0.0.1:5280
activeledger project identity new alice
```

Pick a namespace of your own in place of `helloorg`: names are unique on a network. This made `.activeledger` (the project, which you commit) and `.activeledger-key` (your keys, which the command makes sure git ignores). Now tell the project about the contract and an example transaction, by adding these to `.activeledger`:

```json
"contracts": {
  "hello": { "source": "src/hello.ts", "version": "0.0.1" }
},
"transactions": {
  "say-hello": {
    "contract": "hello",
    "entry": "create",
    "input": { "sender": { "$stream": "@alice", "message": "Hello, Activeledger" } }
  }
}
```

```bash
activeledger project deploy            # registers the namespace, audits and uploads the contract
activeledger project tx run say-hello  # signs and sends the example, and checks the reply
```

![Deploying a contract and running a transaction](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/terminal-deploy.png)

Change a value for one run with `--set`, ask the network what it holds, or deploy again (it sees nothing changed and sends nothing):

```bash
activeledger project tx run say-hello --set "input.sender.message=Hello again"
activeledger project status
activeledger project deploy
```

![Running it again, status, and a second deploy that does nothing](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/terminal-run.png)

Everything `project` sends is an ordinary signed transaction. [Project commands](https://activeledger.github.io/activeledger/cli/project/) has the file formats, how keys are kept safe, protected networks, CI use and a troubleshooting table.

### 5. Look at what you made

Every node serves a browser view of its own database, the explorer. Open the first node's:

```
http://127.0.0.1:5259/_explorer
```

![The streams on a node](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/explorer-streams.png)

Each stream is shown with its state, meta, volatile data and history. Click the `greeting` stream your transaction made to see the message (the picture at the top). Every transaction the node has committed is listed too, and the page can export, compact and back up the database:

![The transactions a node has committed](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/explorer-transactions.png)

The explorer has no login, so keep the store on loopback. Ledger data is read only unless you turn on Danger mode. How it works, and everything it can do: [The database explorer](https://activeledger.github.io/activeledger/operate/explorer/).

### 6. Check a contract before you deploy it

```bash
activeledger audit src/                      # a table per file, then a 0-100 risk score
activeledger audit src/ --fail-on high       # exit 1 on a high or critical finding, for CI
```

![Auditing a deliberately bad contract](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/screens/terminal-audit.png)

*A contract written to be wrong: it runs `eval`, holds a key, reads the clock in `vote`, reaches for the storage port and hides an error.*

The audit finds `eval`, hard-coded secrets, time and randomness inside a vote (where each node would disagree), reaches for the storage port and local services, empty `catch` blocks, duplicate code and known advisories in the packages a contract imports. `deploy` runs it for you. See [Auditing a contract](https://activeledger.github.io/activeledger/contracts/audit/).

## What is in the box

| | |
|---|---|
| `activeledger` | The node. Consensus per stream, TypeScript contracts with a deploy-time security scan, and contract events. |
| `activeledger project` | Namespaces, contracts and example transactions from a committed `.activeledger` file, with keys kept out of git. [Guide](https://activeledger.github.io/activeledger/cli/project/) |
| `activeledger audit` | Contract security, best practice, duplicate code and dependency advisories, with a risk score. [Guide](https://activeledger.github.io/activeledger/contracts/audit/) |
| The explorer | A browser view of a node's own database (ledger data read only by default), at `/_explorer` on its storage port. [Guide](https://activeledger.github.io/activeledger/operate/explorer/) |
| Leader mode | A stream written by one client at a time can commit as soon as the node that owns it votes yes. [Guide](https://activeledger.github.io/activeledger/operate/nodes/#leader-mode) |
| `activehybrid` | Light followers of the ledger that do not vote. [Guide](https://activeledger.github.io/activeledger/hybrid/) |
| Node dashboard | `activeagent` serves a page for the owner of a node: status, peers, a live feed and a read-only database browser, with passkey sign-in and HTTPS from a local CA. `activeupdate` installs updates the owners approve. Off unless enabled. [Below](#node-dashboard) |
| `activerestore` | Heals a node that fell behind or came up empty. `--full` restores from the network, and `--umid-list` adds the transactions a node holds to its transaction list where they are missing (`--dry-run` only counts them, `--include-older` includes those older than the list). [Guide](https://activeledger.github.io/activeledger/operate/restore/) |
| SDKs | [JavaScript](https://activeledger.github.io/activeledger/sdks/js/), [Python](https://activeledger.github.io/activeledger/sdks/python/), [Go](https://activeledger.github.io/activeledger/sdks/go/), [JVM](https://activeledger.github.io/activeledger/sdks/jvm/), [C#](https://activeledger.github.io/activeledger/sdks/csharp/), [Rust](https://activeledger.github.io/activeledger/sdks/rust/), [PHP](https://activeledger.github.io/activeledger/sdks/php/), [Dart](https://activeledger.github.io/activeledger/sdks/dart/), [Swift](https://activeledger.github.io/activeledger/sdks/swift/) |

## Node dashboard

![The node dashboard's Status page, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/status-desktop-dark.png)

A web page for the owner of a node, served by a small program next to it, `activeagent` (`@activeledger/activeagent`).
It shows whether the node is up, its version and build, role, the other nodes, store sizes, memory and disk, graphs of the
last 24 hours, a log summary, a live feed of transactions and a read-only browser of the node's own databases. It works
on a desktop, a tablet or a phone. A second program, `activeupdate` (`@activeledger/activeupdate`), installs engine and
agent updates that the owners approve in the page.

![The node dashboard's Graphs page over 24 hours, with test data](https://raw.githubusercontent.com/activeledger/activeledger/master/docs/guide/assets/dashboard/graphs-desktop-dark.png)

- **Off by default.** Nothing runs until you set `dashboard.enabled` in the node's config and start the agent.
- **Owner-signed.** Owners sign in with a passkey (face, fingerprint or device code), or a key kept in the browser.
  The first owner claims the node with a one-time code; more owners join by an invite link, with roles such as view
  only, or view and updates ([Owners and permissions](https://activeledger.github.io/activeledger/dashboard/owners/)). Every request is checked
  against the owner's roles and written to a hash-chained audit log.
- **HTTPS with a local CA.** The agent can make its own small certificate authority, limited to the node's own names
  and addresses. You trust it once on each device and the page opens with no warning, with no domain or proxy needed.
  Or keep it on loopback and use an SSH tunnel.
- **Updates with signed approvals.** The updater installs only releases from a catalog signed by keys you pin, and
  only after the owners approve that exact release with a passkey (two owners if you set it). It checks each approval
  itself and switches back on its own if the node does not come up.
- **Config changes with signed approvals.** Owners propose a change to the node's list of nodes or a few settings and
  approve it with their passkeys. A person on the host then applies it with `activeledger config apply`, which checks the
  approvals itself ([Nodes and settings](https://activeledger.github.io/activeledger/dashboard/neighbours/)). After 5.18.0.
- **Install wizard.** A page that runs only in your browser asks about your node and gives you one command that sets
  up the agent and the updater on a Linux host with systemd. From the release after 5.18.0 it also sets up a new node
  from its own address and the addresses of the other nodes; their public keys are added afterwards with
  [`activeledger config apply`](https://activeledger.github.io/activeledger/cli/activeledger/#change-the-config-from-a-file).

Neither program is part of the node or runs as root. The agent cannot read the node's key or `config.json`, and
nothing in the page writes to the node or its databases.

Quick start:

1. Install and start a node as usual (or, from the release after 5.18.0, let the wizard set up a new one), then read [What the dashboard is](https://activeledger.github.io/activeledger/dashboard/).
2. Open the [install wizard](https://activeledger.github.io/activeledger/dashboard/wizard/index.html), answer its questions and write down the claim code.
3. Run the command it gives you on the node's host (try `--dry-run` first), or follow [Turn it on](https://activeledger.github.io/activeledger/dashboard/enable/) by hand.
4. Trust the agent's CA on your device: [Reaching it from another device](https://activeledger.github.io/activeledger/dashboard/remote/).
5. Open the page, enter the claim code and create your passkey: [Sign-in and approvals](https://activeledger.github.io/activeledger/dashboard/signin/).

Limits, plainly:

- The installer has been tested with stand-in commands and the wizard in headless Chromium only, not yet on a real
  systemd host. It sets up services on Linux with systemd only; on Windows it writes the configuration only, and
  there is nothing for macOS yet.
- The local-CA install steps for iPad, iPhone, Android, macOS and Windows are written but untested; HTTPS was tested
  with OpenSSL, Node and Chromium on Linux.
- The passkey sign-in code has had one independent review, but no outside security review. Until it has had one, keep the page on a private
  network or behind an SSH tunnel, with `allowFrom` set, and not on a public address.
- A phone's passkey prompt does not show what is being approved: check the component, version and hash in the page.
- Health checks after an update read the engine's JSON log lines, which are opt-in (`log.format` `"json"`).

More: [What it can and cannot do](https://activeledger.github.io/activeledger/dashboard/security/), [Updates](https://activeledger.github.io/activeledger/dashboard/updates/),
[`packages/agent`](https://github.com/activeledger/activeledger/blob/master/packages/agent/README.md) and [`packages/updater`](https://github.com/activeledger/activeledger/blob/master/packages/updater/README.md).

## Documentation

- [The Activeledger guide](https://activeledger.github.io/activeledger/) for running, operating and using Activeledger. The same pages are in [`docs/guide`](https://activeledger.github.io/activeledger/).
- [Your first network](https://activeledger.github.io/activeledger/first-network/), [Keys, identities and namespaces](https://activeledger.github.io/activeledger/identities/), [Writing a contract](https://activeledger.github.io/activeledger/contracts/write/), [Deploy, update, lock and unlock](https://activeledger.github.io/activeledger/contracts/deploy/), [Sending a transaction](https://activeledger.github.io/activeledger/transactions/).

<details>
<summary>Node.js versions</summary>

**Node.js 24.x** (the current LTS line) is the version Activeledger is built and tested on: every workflow in `.github/workflows/` builds, tests and publishes on 24, and the packages declare `"node": ">=24.0.0"`. Other versions are not tested. You can try one, but the native HTTP and consensus transport ([uWebSockets.js](https://github.com/uNetworking/uWebSockets.js)) ships prebuilt bindings for a specific set of Node majors, and an unsupported version fails with an error like `This version of uWS.js (...) supports only Node.js versions ...`. Check that `node_modules/uWebSockets.js` itself is up to date (`npm i` again) before assuming a version genuinely is not supported.

</details>

## Operating a network

### Protocol level (`build`)

`build` in a node's `config.json` switches on protocol features that change
what nodes write to the ledger. Every node on a network must run at the same
level: a node above its peers writes state they do not, and the streams it
touches diverge.

| `build` | Enables | Since |
|---|---|---|
| 40100 | Contract streams store a `{umid, hash}` reference instead of the source; authority keys can carry an `expire` date | 4.8.0 |
| 40200 | New contract versions compile to ES2025 (see the 4.10.0 changelog for the one breaking case) | 4.10.0 |
| 40250 | Two fixes to the stream permission check (a contract `:data` stream with an ordinary stream, and `$sigOnly` inputs) | 5.2.0 |
| 40300 | Hybrid nodes: signed votes and commit attestations, the `hybrid` section on the ledger, the `/h/*` API, contract update locks. Votes and attestations are only signed once the network turns hybrids on (below) | 5.3.0 |
| 50300 | Nothing new: new installs started here from 5.3.0 to 5.5.0 so the number matched the release. Everything up to 40300 is on | 5.3.0 |
| 50600 | A contract runs only for the namespace it lives in: the loaded-contract cache is keyed by namespace and contract | 5.6.0 |
| 51000 | The entry node stamps the chain id into each stream's meta | 5.10.0 |
| 51103 | A transaction with an `$expire` gets the same `$umid` however it is wrapped: the id is the hash of `$tx` | 5.11.3 |
| 51200 | Frames between supernodes are written as plain msgpack maps | 5.12.0 |
| 51201 | A stream may be named only once in `$sigs`; a contract is given only signatures the node verified | 5.12.1 |
| 51300 | Signatures only as padded standard base64; a contract's data document is written only under its own id and declared with `$tx.$data`; hybrids sign each request; stricter checks on a contract's connection to a host name | 5.13.0 |
| 51350 | Nodes record a contract's data revision by one rule, whether they had the document cached or read it; `setContractData` throws without `$tx.$data`; a contract gets its own copy of `$tx` | 5.18.0 |
| 51360 | A contract's connections to other machines use TLS, except to hosts in `allowHttp`; contract data needs the contract's id, not its label | 5.20.0 |
| 51370 | Nodes work out a transaction's `$umid` from its content and compare it with the one another node sent (`security.transactionIdCheck`: log, or enforce); contracts read contract data by the contract's id | next |

Every level and what it changes is in [Builds](https://activeledger.github.io/activeledger/operate/nodes/#builds).

A new node gets **51370**: its `config.json` is generated from the default the
first time it starts. An existing `config.json` is never changed by an upgrade.

**Upgrading an existing network.** Upgrade every node first, leaving `build`
alone. Once all of them run the new release, set `"build": 51370` in each
node's `config.json` and restart it, or call `/a/admin-reload` on nodes with
`remote` enabled. Raising it before every node is upgraded splits the network.

**Adding a node to an existing network.** Its generated config says 51370. Set
`build` to whatever the rest of the network runs before it joins.

#### Hybrid nodes

Build 40300 adds [hybrid nodes](https://activeledger.github.io/activeledger/hybrid/), light followers of the ledger. It costs a
network nothing until hybrids are turned on: until then the supernodes sign no votes and keep no
attestations. Turning them on is one command, run on a node of a network that is already on 40300:

```bash
activeledger hybrid status          # is it on, what admission, how many registered, what this node signs with
activeledger hybrid enable          # turn it on; no hybrid can register until you allow its key
activeledger hybrid allow <key>     # let a hybrid register (or: hybrid enable open)
```

On a network of more than one node the change needs more than half of the nodes to sign it
(`--out <file>`, then `hybrid sign <file>` on the others and `hybrid submit <file>`). See
[Set up and run a hybrid](https://activeledger.github.io/activeledger/hybrid/run/).

### Pruning old data

A node's error records and events only grow. `activeledger prune` removes what is older than a number of
days (it keeps the last 30 unless you say), from the node's own working stores and never from the ledger:

```bash
activeledger prune --dry-run         # say what would be removed, remove nothing
activeledger prune 30                # keep 30 days of errors, remove the rest (handled errors and the archive)
activeledger prune 30 --include-umids --include-events   # also the umid index and contract events
```

Each choice has a cost, written up in [Pruning old data](https://activeledger.github.io/activeledger/operate/prune/).

### Installing from GitHub Packages

Releases go to npmjs.com and are mirrored to the [GitHub Packages npm registry](https://github.com/orgs/activeledger/packages), so the quickstart above installs without any authentication. The one gap is the start of the 4.x line: v4.0.0 through v4.3.2 were published to GitHub Packages only, and every release from v4.3.3 onward is on both.

To install from GitHub Packages instead, note that it requires authentication even on public repositories, so add an `.npmrc` alongside your `package.json` (do not commit a real token):

```
@activeledger:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}
```

Then set `NODE_AUTH_TOKEN` to a GitHub personal access token with `read:packages` scope (a fine-grained token scoped to this org is fine) and install as normal:

```bash
export NODE_AUTH_TOKEN=<your github token>
npm i -g --allow-scripts=classic-level,msgpackr-extract @activeledger/activeledger @activeledger/activerestore
```

For a Docker build, pass the token in as a build secret (e.g. `--secret id=npmrc,src=.npmrc` with a `RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm i -g ...` step) rather than baking it into an image layer.

## License

[MIT](https://github.com/activeledger/activeledger/blob/master/LICENSE)
