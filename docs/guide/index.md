# Activeledger guide

This guide is the least you need to know to run, operate and use Activeledger.
It is for the person who has to stand up a network, keep it running, and send it work.
For what Activeledger is and who makes it, see the [Activeledger website](https://agilitysciences.com/activeledger).

Activeledger is a distributed ledger: a shared record kept by several computers,
where a change is accepted only when enough of them agree. Application logic lives
in contracts you write in TypeScript. If you have never seen it before, read
[Concepts](concepts.md) first. It takes a few minutes and makes every other page shorter.

## Where to start

Pick the task you have. Each list is in the order to do it.

**In a hurry?** The [Quickstart](quickstart.md) takes you from nothing to a contract running on a local network in five minutes.

**Run a node**

1. [Install and build](install.md)
2. [Run a first node, then a small network](first-network.md)
3. [config.json: what you need to set](operate/configuration.md)
4. [How many nodes, consensus, builds and upgrades](operate/nodes.md)

**Send a transaction**

1. [Keys, identities and namespaces](identities.md)
2. [Sending a transaction and reading the result](transactions.md)
3. [The HTTP endpoints you need](api.md)

**Write a contract**

1. [What a contract is](contracts/index.md)
2. [Writing a contract](contracts/write.md)
3. [The contract API you will use](contracts/reference.md)
4. [Deploy, update, lock and unlock](contracts/deploy.md)
5. [Audit a contract before deploying](contracts/audit.md)
6. [Running a contract](contracts/run.md)

**Run a hybrid**

1. [What a hybrid node is and when to use one](hybrid/index.md)
2. [Set up and run a hybrid](hybrid/run.md)
3. [Operating hybrids](hybrid/operate.md)
4. [Writing contracts that also run on hybrids](contracts/hybrid.md)

**Watch and update a node from a browser**

1. [What the node dashboard is](dashboard/index.md)
2. [Turn it on](dashboard/enable.md)
3. [Using it](dashboard/using.md)
4. [Sign-in, approvals and updates](dashboard/signin.md)

**Restore a node**

1. [Restoring a node](operate/restore.md)
2. [The activerestore command](cli/activerestore.md)

## Reference

- [The activeledger command](cli/activeledger.md)
- [Project commands: set up and deploy from the terminal](cli/project.md)
- [The activehybrid command](cli/activehybrid.md)
- [The activerestore command](cli/activerestore.md)
- [The activeagent command](cli/activeagent.md)
- [The activeupdate command](cli/activeupdate.md)
- [The node dashboard](dashboard/index.md)
- [Pruning old data](operate/prune.md)
- [The database explorer](operate/explorer.md)
- [Keeping it safe](operate/security.md)
- [When something is wrong](operate/troubleshooting.md)
- [Upgrading](operate/upgrading.md)

## Programs

| Program | What it does |
| --- | --- |
| `activeledger` | Runs a node. This is the only one you must run. |
| `activerestore` | Heals a node that has fallen behind or started empty. A node starts it for you by default. |
| `activehybrid` | Runs a hybrid: a lighter node that follows the network but does not vote. Optional. |
| `activeagent` | The node dashboard's read-only agent. Optional, off by default. Runs as its own user. |
| `activeupdate` | The node dashboard's updater. Optional, and in the release after 5.14.0. Runs as the node's user. |
