# Install with one command

*5.15.0.* A page that asks a few questions about your node and gives you one command. Run the command on the node's host and it sets up the agent, and the updater if you want it, as [Turn it on](enable.md) and [Updates](updates.md) describe by hand.

**[Open the install wizard](https://activeledger.github.io/activeledger/dashboard/wizard/index.html)**

!!! warning "Linux with systemd only"
    The command sets up services on Linux with systemd. On Windows it writes the configuration only (see [Windows](#windows)). There is nothing for macOS yet: follow [Turn it on](enable.md).

## The page runs only in your browser

The wizard is a static page: HTML, one script with the logic (`wizard.js`) and one for the page (`ui.js`). It sends nothing anywhere. Its content security policy allows no network requests (`connect-src 'none'`), and it loads no fonts, images or scripts from elsewhere. It keeps only your light or dark choice, in the browser's local storage.

## A new node, or one that is already set up

*From 5.19.0.* The page can also set the node itself up. All it needs is this node's IPv4 address and the addresses of the other nodes. (The page for 5.18.0 and earlier does not ask, because those installers do not do it.)

- **Set this node up.** For a node that has never started. The engine must be installed (`npm install -g @activeledger/activeledger`), and the node's user and an empty folder owned by it must exist. The installer runs the node's own commands, as the node's user, to make its key and write its config. The nodes' public keys are added after that: see [Adding the other nodes' keys](#adding-the-other-nodes-keys). Unless you give a level in the wizard, a new node starts at its installed release's default `build`. To join a network that runs at another level, give that level.
- **Already set up.** For a node that has run. The installer refuses a folder without `config.json` and `.identity`, and leaves the config alone.

## The questions

The page checks each answer when you leave its field. Beside the form (below it on a small screen) it shows your answers so far and what is still to do. Fields that few people need are under **More options**. When you change an answer after making the command, the old command stays on the page, greyed and with **Copy** off, until you make it again.

| Question | What it means |
|---|---|
| The host | Linux with systemd, Windows (configuration only) or macOS (not yet) |
| Node folder | The folder holding the node's `config.json` and `.identity`. Default `/var/lib/activeledger/node` |
| Node user | The user the node runs as. Not `root` and not `al-agent`. Default `activeledger` |
| Node name | Letters, digits, spaces, `.`, `_` and `-`, up to 64 characters. *From the release after 5.20.2* the installer writes it to `agent.json` and the dashboard shows it: see [The node's name](enable.md#the-nodes-name). Up to 5.20.2 the installer only prints it |
| The node's network | **Set this node up** or **Already set up**. The next six rows are for a new node |
| This node's IPv4 address, Port | The address the other nodes reach this one on, and its port (default 5260). The nodes also use the port above (5261) between them, so open both. The port below (5259) is the node's store and stays on the host. Names and IPv6 cannot be used for a node yet |
| Other nodes | One on each line: the address, `:port` if it is not 5260, and a name if you like. For example `10.0.0.12 leeds`. Names are for people only and never reach the node's config |
| Production or Test, Chain id | A test network uses chain id 1. A production network uses any other number, the same on every node. It cannot be changed after the node's first start |
| Consensus | The percentage of nodes that must agree, 51 to 100 (default 60), the same on every node. The page shows what that means for your list, such as "3 of 4 nodes must agree" |
| Build level (More options) | Optional, for a node that joins a network that is already running: the `build` in that network's nodes' `config.json`, from 40000 to the default of the node's release. Blank leaves `build` as it is in the node's `config.json`, which for a new node is the default. See [Builds](../operate/nodes.md#builds) |
| Turn the dashboard on in the node | On by default. Sets `dashboard.enabled` (and `dashboard.agentShare` with the updater) |
| Agent, Updater or Both | What to install. The agent serves the dashboard; the updater installs approved releases |
| Where will you open the dashboard? | **Other devices on my network** (the default): HTTPS, on this host's private address. The page shows which, and it must be an address of this host. Open the dashboard's port (5265, or the one you chose) on the host, for your own devices only where the firewall can limit it. **This machine or an SSH tunnel**: plain HTTP on `127.0.0.1`, which only this host can reach and which needs no open port. Choose this when the host has only a public address |
| HTTPS certificate | For other devices: **Local CA** (the agent's own CA, trusted once on each device) or **Certificate files** (your own certificate and key). See [HTTPS from the agent](remote.md#https-from-the-agent) |
| Host names, IP addresses | For other devices: the names and addresses the certificate is for. At least one host name, up to 20 of each. An address is not taken as a host name, and IPv6 addresses are written in lower case. You sign in at the first name, so it must lead to this host on your network |
| Listen address, Port (More options) | Empty: the node's address given above, or `127.0.0.1` for this machine. The page asks for a private address of this host (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) when the node is already set up or its address is not a private one. `127.0.0.1` or `::1` with HTTPS is for a proxy on this host that passes the HTTPS connection on to the agent; the page warns that no other device can connect without one. Ports below 1024 use a systemd socket |
| Approvals | **One owner** or **Two owners** for updates, rollbacks, build raises and config changes; and when changes may be approved: any time, Mon-Fri 09-17 or Tue-Thu 09-16 in a time zone. See [Approvals](signin.md#approvals) |
| Updates | With the updater only: the release catalog URL, the release signers' public keys (PEM, at most 16) and how many signatures are needed; whether the engine's first install may come through the updater |
| Operator profile | Optional, with the updater: a profile URL, its sha256 and its signers |
| Run only on the host called (More options) | Optional. The installer refuses to run on a host with another name (the full name or its first label, any case) |
| Expires | 1 hour, 24 hours (default) or 7 days. The installer refuses the command after that. It never accepts more than 30 days |
| Dry run | The command shows every step and changes nothing |

Every value is checked by the page and again by the installer (the node's own answers by the node's `config apply` command). A value that is wrong is refused, never changed to fit.

Everything you type is inside the command, the nodes' addresses too. Share it only with people who may see them.

## The claim code

The page makes a claim code in your browser: 24 random characters (120 bits) in six groups of four. Only its sha256 goes into the command. The code itself is shown once; press **I have written it down** and it is gone from the page. **Make a new claim code** makes a new one, and you must make the command again.

So you can hand the command to a helper who has shell access: they can run it, but without the code they cannot claim the node and become its owner. Give the code only to the person who will sign in first. See [Claim the node](signin.md#claim-the-node-the-first-owner).

## What the command does

The Linux command is one line. In order, it:

1. Makes a temporary folder, removed when the command ends.
2. Downloads `activeledger-dashboard-install.sh` from the GitHub release of that version (`https://github.com/activeledger/activeledger/releases/download/v<version>/`), over HTTPS only, TLS 1.2 or later.
3. Checks its sha256 against the value written in the command. A different file is not run.
4. When the release is signed, also downloads `activeledger-dashboard-install.sh.sig` and checks the Ed25519 signature with `openssl` against the public key written in the command.
5. Runs it as root (with `sudo` if you are not root), passing the configuration by value: `--config <base64>` and `--config-sha256 <hex>`.

The installer then:

1. Decodes the configuration and compares its sha256 with `--config-sha256`; a mismatch is refused.
2. Prints `config sha256 <hex>` first.
3. Checks Node.js 24 or later, every field, the release version, the expiry, the host name, the node folder and the node user. *From the release after 5.20.2* also that the listen address is on this host, before it changes anything.
4. Prints each action as `+ <time> <action>`, and appends it to `/var/log/activeledger-dashboard-install.log` (root, 0600).
5. Ends with the next steps (below). *From the release after 5.20.2* it first checks for a few seconds that the agent keeps running. If it does not, the installer says so at the end, with the command that shows why, and exits with status 1.

Until a release stamps them, the page shows "No installer release yet" and the command is a preview: its expected sha256 is all zeros and never matches, and an unstamped installer refuses a real run.

## Installer release 5.17.0

The wizard in these docs is stamped for 5.17.0. That release is **not signed**: there are no `.sig` files, and the commands check the installer's sha256 only, not a signature. The sha256 written in the command is the only check on the downloaded file, so compare it with the table below.

| File | sha256 |
|---|---|
| `activeledger-dashboard-install.sh` | `12ba597df30f4cbc11fc5f81dcfdb1aaff885772eb1fb5951ef982f008d6c214` |
| `activeledger-dashboard-install.ps1` | `8e5a1da3248b7d6f24e4f185492f28353928397ad58aef347f1f029ad9b73ddb` |
| `activeledger-dashboard-wizard.js` | `d2f7267afe28624a5ac56e8d8f073c4a7e7d0579b278fbd5f45af92ed2c417ec` |
| `activeledger-dashboard-wizard.html` | `4b67e226ff43e640e2159bfb350c5a69d041c72e5e4dc1e38bf1a002fbc4b2c3` |

The Linux installer pins these packages, and refuses a tarball whose sha512 differs:

| Package | Integrity |
|---|---|
| `@activeledger/activeagent@5.17.0` | `sha512-BtQiPlcvMIPvG1/Xqm++WwbYmfPoWWErWJD7dtFkkVptiX8hpsYeIafVgcCROL2Qdd6Ur1D0Y1v6Dy5WAESOVQ==` |
| `@activeledger/activeupdate@5.17.0` | `sha512-Wlr88NeIzq4iuI0tNy98NcGjhYc46lM0MQgt2qvayLDkHDXj6PYrb65QsH0QBL9J8iA4LXULA5LO4w4kn9t/UA==` |

The 5.17.0 agent tarball carries an `npm-shrinkwrap.json`, which pins the versions and integrity of the third-party packages below it. The updater tarball has none, by design: its `@activeledger/*` dependencies are exact versions, but the third-party ones below it (for example `undici` and `msgpackr`) are version ranges that npm resolves from the registry at install time, with no pinned integrity.

## What the config hash does and does not protect

The config sha256 beside the base64 catches a damaged or cut paste. For example, a plain `sh` without line editing cuts a pasted line at 4095 bytes; the installer then refuses instead of running half a configuration.

It does not stop someone who edits the whole command, because they can change both the base64 and its hash. The page shows the config sha256 in its summary, and the installer prints it before anything else: compare the two.

## Check the page and the installer

- **The page.** Each release lists the sha256 of its files in the release notes. The release also carries `activeledger-dashboard-wizard.html`, a single file with the scripts inside it. It works offline: download it, check its sha256, and open it from your disk.
- **The installer.** Download the same release's `activeledger-dashboard-install.sh`, check it with `sha256sum` against the release notes and the command, and read it.
- **Dry run first.** Tick **Dry run**, run the command, and read what it would do. It writes nothing and prints `agent.json` and `update.json` in full. It does not fetch the profile.

## What it makes

Folders and files, with the node user `activeledger` and node folder `/var/lib/activeledger/node` as examples:

| Path | Owner | Mode | When |
|---|---|---|---|
| user and group `al-agent` | | system user, no home, `nologin` | if missing |
| `/etc/activeledger` | root:root | 0755 | always |
| `/var/lib/activeledger` | root:root | 0755 | if missing |
| `<node folder>/owner` | activeledger:al-agent | 2750 | agent |
| `<node folder>/config.json`, `.identity` and what `--setup-only` makes | activeledger | 0640, 0600 | a new node, by the node's own command |
| `<node folder>/owner/neighbours.json` | activeledger:al-agent | 0600 | a new node: names, and nodes waiting for a key |
| `<node folder>/config-backups` | activeledger | 0700 | a new node: the config from before each change |
| `<node folder>/agent` | al-agent:al-agent | 0700 | agent |
| `<node folder>` | | `o+x` added | agent |
| `/etc/activeledger/agent.json` | root:al-agent | 0640 | agent |
| `/etc/systemd/system/activeagent.service` | root:root | 0644 | agent |
| `/etc/systemd/system/activeagent.socket` | root:root | 0644 | agent, port below 1024 |
| `/var/lib/activeledger/agent-share` | al-agent:al-agent | 0755 | agent (up to 5.18.0, only with the updater) |
| `/etc/activeledger/config-policy.json` | root:root | 0644 | agent, from 5.19.0 |
| `/opt/activeledger` | activeledger:its group | 0755 | updater |
| `/var/lib/activeledger/update` | activeledger:its group | 0700 | updater |
| `/etc/activeledger/update.json` | root:node group | 0640 | updater |
| `/etc/activeledger/updater.npmrc` | root:root | 0644 | updater |
| `/etc/activeledger/profile.json` | root:root | 0644 | updater with a profile, only when its sha256 matches |
| `/etc/systemd/system/activeupdate.service` | root:root | 0644 | updater |
| `/var/lib/activeledger/.dashboard-install/manifest` | root | 0700 folder, 0600 file | what it made |

Packages: `@activeledger/activeagent` and `@activeledger/activeupdate` at the versions the release pins. Each is fetched with `npm pack`, its sha512 checked against the pinned integrity, and installed with `npm install -g --ignore-scripts` from that tarball. The release tarball's `npm-shrinkwrap.json` pins the dependency tree. npm runs with `--userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/`, so no `.npmrc` setting (another registry, a proxy, scripts) applies and packages go under npm's own global folder. On a host where a global npmrc (`/etc/npmrc`, or `npm config get globalconfig`) sets `prefix`, that is a different folder from the one `npm root -g` shows: an install from an earlier installer stays where it was, the new one goes under npm's own folder, and the units point at the new one. `--uninstall` removes the packages from both folders. A package already at that version is fetched and checked as well; it is left alone when its files match the checked tarball and installed again when they do not.

The agent's unit runs as `al-agent` with `NoNewPrivileges`, no capabilities, `ProtectSystem=strict` and write access only to its own folders. The installer reloads systemd and enables and starts the agent (the socket too, below port 1024). With HTTPS on it then runs `tls-info`, so you see the certificate.

The installer never writes the node's `config.json` itself, and never touches its data or its own service. For a node you asked it to set up, it runs these as the node's user, never as root:

1. `activeledger --setup-only`, when the folder has no `config.json` or `.identity`.
2. `activeledger config apply --setup <file>`, with the file from the wizard. The command checks everything again, refuses a node that already has ledger data, and keeps the old config in `config-backups/`.

Running the same command again changes nothing. When either fails, the installer stops there and says why. It does not start the node.

It refuses to go on when `al-agent` is in the node user's group, when the node's group is `root` or `al-agent`, or when `/var/lib/activeledger` is not owned by root or is writable by its group or others.

It also refuses, so that nobody else can swap a path under it:

- when any folder on the way to `/etc/activeledger`, `/etc/systemd/system`, `/var/lib/activeledger` or `/opt/activeledger` is not owned by root or is writable by its group or others. Links are resolved first. This is stricter than the agent: a group-writable folder is refused even when the group is root's;
- when the node folder is a link, is not owned by the node user, or is writable by its group or others;
- when a folder or file it would write is a link, or a file has other hard links.

Every owner or mode change is made on an open handle that does not follow links (`O_NOFOLLOW`), and the object must have the same device and inode before and after.

An existing `owner/` or `agent/` with the wrong owner or mode is only reported, and the run still succeeds. Check them, then run the command again with `--fix-modes` added after `--config-sha256 <hex>` to correct them. `--uninstall --fix-modes` is refused.

The folder holding the install log (`/var/log`, writable by its group on Ubuntu) is not checked. The log itself is created without overwriting (`noclobber`), and refused when it is a link or has other hard links.

## The updater is installed but not started

The updater needs the node's id and an approver pinned after the claim, so its unit is installed but not enabled, and `update.json` has `"enabled": false`, `"approvers": []` and `"nodeId": ""`. After you have claimed the node:

1. Set `nodeId` in `/etc/activeledger/update.json`.
2. Pin your passkey: [Pin who may approve](updates.md#pin-who-may-approve).
3. Set `"enabled": true`, then `sudo systemctl enable --now activeupdate`.

`update.json` covers the engine only. Updating the agent through the updater is a later step by hand: see [Updating the agent](updates.md#updating-the-agent).

## After the install

The installer prints these steps:

1. For a node that was already set up, or with **Turn the dashboard on** off: in the node's `config.json`, as the node user, set `"dashboard": {"enabled": true}` (with the updater, and from 5.19.0 always: `{"enabled": true, "agentShare": "/var/lib/activeledger/agent-share"}`) and restart the node.
2. With a local CA: export the CA and install it on each device you sign in from, and compare its fingerprint with the one `tls-info` printed. See [Install the CA on a device](remote.md#install-the-ca-on-a-device).
3. Open `https://<first host name>:<port>/` (with HTTPS off: an SSH tunnel to `http://localhost:<port>/`) and claim the node with the claim code you wrote down and a name for the device you use. See [Claim the node](signin.md#claim-the-node-the-first-owner).

For other devices to connect, open the dashboard's port (5265, or the one you chose) on the host, for your own devices only where the firewall can limit it. The installer does not change the firewall. The node's own ports are separate.

### The address is not there yet at boot

The agent exits when its listen address is not on the host yet. The unit that installer 5.20.2 and earlier write then stops trying after a few quick attempts, so the dashboard can stay down after the host restarts. *From the release after 5.20.2* the unit waits for the network and tries again every 5 seconds.

With 5.20.2 or earlier, when the dashboard listens on another address than `127.0.0.1` or `::1`, add this once:

```bash
sudo mkdir -p /etc/systemd/system/activeagent.service.d
sudo tee /etc/systemd/system/activeagent.service.d/network.conf >/dev/null <<'EOF'
[Unit]
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
RestartSec=5
EOF
sudo systemctl daemon-reload
```

It takes effect at the next start. A port below 1024 does not need it: systemd holds that port, and its socket unit opens it before the address is there. The installer did not make this file, so `--uninstall` leaves it: remove the folder `activeagent.service.d` yourself.

To change neighbours and settings from the dashboard, also pin who may approve and give owners the `config` role: see [Neighbours and settings](neighbours.md#set-it-up). A re-run of the installer keeps the `approvers` and `actionWindows` of `config-policy.json` (and `agentUser` and `breakGlass` if you set them). For each threshold, and for `cancelSeconds`, it keeps the stricter of what the file says and what you chose now, so a re-run can raise one but never lower it: to lower one, edit the file as root. When the thresholds, cancel time or action windows differ from what you chose, it warns and names them; make `agent.json` and `config-policy.json` say the same. When the file cannot be read it stops before it changes anything.

For a node it set up, two more: add the other nodes' keys, then start the node.

## Adding the other nodes' keys

A node only trusts another when it holds its public key, and an address does not say what the key is. So a new node keeps the other nodes in `owner/neighbours.json` as waiting, and **does not start** until each has a key:

```
This node is not set up yet: the public key is missing for leeds (10.0.0.12:5260), 10.0.0.13:5260. ...
```

A node that lists only itself is a complete network and commits transactions alone. Started too early, it would hold a different ledger from the others.

On each node:

1. Take the node's own entry from the end of the installer's output: the line that starts `{"op":"neighbour.key"`. Run the same command again to see it again. (**Copy our entry** in the dashboard gives the same keys and address, but only once the node is running.)
2. Give it to the owner of every other node. The entry holds public keys and an address, nothing secret, but it must arrive unchanged: use a channel you both trust, and compare the key hash by another one.
3. Make a file, `keys.json`, with each line you were given in `ops`. An entry from **Copy our entry** needs `"op": "neighbour.key"` added.

    ```json
    {
      "v": 1,
      "kind": "activeledger.config-change",
      "ops": [
        {
          "op": "neighbour.key",
          "identity": { "type": "rsa", "public": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----" },
          "attest": { "type": "ed25519", "public": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----" },
          "host": "10.0.0.12",
          "port": "5260"
        }
      ]
    }
    ```

4. As the node's user, in the node's folder (if the file is refused as writable by its group, run `chmod go-w keys.json`):

    ```bash
    activeledger config show-diff --local keys.json   # see it, change nothing
    activeledger config apply --local keys.json
    ```

    It shows each node with its full key hash, and how many nodes must agree. Type `yes` to write it.

When every node has every key, start them. A wrong address is corrected in the same way: `neighbour.add` the right one and `neighbour.remove` the wrong one, in one file. See [the command's reference](../cli/activeledger.md#change-the-config-from-a-file) and [Change the config from a file](../operate/configuration.md#change-the-config-from-a-file).

## Running it again, and removing it

Run a new command from the wizard to change the setup. What is already right is reported `unchanged`. A file is replaced only when its bytes differ, and the old one is kept as `<file>.bak-<time>`. A changed config or unit restarts a running agent.

*From 5.19.0:* `agent.json` is written from the wizard's answers, with these kept from the existing file:

- `allowFrom` and `trustedProxies`, as they are;
- each entry of `approvalThresholds` that is stricter than what you chose now. A re-run can raise a threshold but never lower it: to lower one, edit the file as root.

The installer prints what it kept. Any other setting you added by hand (`actionWindows` when the new command has none, `approvalCancelSeconds`, `tls.caKey`, connection limits and so on) is not in the new file. Before it replaces the file it warns and names each of them: a top-level setting by its name, one under `tls` as `tls.<name>`. Add back the ones you still need from the `.bak-<time>` copy and restart the agent (`sudo systemctl restart activeagent`). Run with `--dry-run` first, as root, to see the list and the new file.

`update.json` is replaced whole on a re-run, so what you set there (`nodeId`, `approvers`, `enabled` and the rest) has to be put back from its `.bak-<time>` copy.

When the existing `agent.json` cannot be read as JSON, or is a link, the installer stops before it changes anything.

To remove what it made, download the same release's installer, check its sha256, and run:

```bash
sudo sh install.sh --uninstall --dry-run   # see what it would remove
sudo sh install.sh --uninstall
```

It stops and removes the units, removes the files and packages it recorded as made by it, removes the folders it made only when they are empty, and removes `al-agent` if it made that user. It keeps the node's folder and everything in it (`owner/`, and `agent/` with the audit log and passkeys), the updater's state, the `.bak-` copies, the install log, and anything it did not make.

*From 5.19.0:* before it removes `al-agent` it gives the kept `agent/` folder and everything in it to root. Links in it are not followed. Everything in it must belong to `al-agent`: a file placed there by an administrator (root's or another user's), and a file with other hard links, is refused before anything in the folder is changed. Move such a file out, or give it to `al-agent` if it belongs there. Folders in it lose write access for group and others. If the folder cannot be given to root, or the user cannot be removed, `al-agent` is kept and the installer says why: correct that and run `--uninstall` again. Installing again gives the folder back to the new `al-agent`, so the passkeys, audit log and local CA go on being used. If you set the agent up again by hand instead, do it yourself: `sudo chown -R al-agent:al-agent <node folder>/agent`, then remove `agent/.kept-by-uninstall`.

With a local CA, its private key stays in `agent/tls/ca.key` in the node's folder. It can sign certificates for this node's names that your devices trust. If you will not install again, delete that file and remove the CA from each device; otherwise leave it.

## Windows

The Windows command downloads `activeledger-dashboard-install.ps1`, checks its sha256, and runs it with `-Config` and `-ConfigSha256`. It makes the same checks as the Linux installer, then writes `agent.json` (and `update.json` with the updater) under `%ProgramData%\Activeledger`, readable by Administrators and SYSTEM only, with a manifest. For a new node it also writes `setup.json` there and prints the two commands to run as the node's own user. `activeledger config` is supported on Linux only and is not tested on Windows. `-Uninstall` removes what that manifest lists.

The folder and each file are created with that access list already in place, protected from inheritance (a file is written to a temporary file with the access list, then moved). An existing folder or file that is a link, is owned by anyone but Administrators or SYSTEM, inherits access, or grants access to anyone else is refused.

It installs no services. The agent's start checks (users, groups, capabilities, file modes) are written for Unix, and running the agent or the updater as a Windows service is not supported or tested in this release. The Windows command does not check a signature: PowerShell has no built-in Ed25519.

## macOS

Not yet. The wizard says so and gives no command. Follow [Turn it on](enable.md).

## Limits

- The installers have been tested only with stand-in commands (for `id`, `useradd`, `systemctl`, `npm` and others) in a temporary folder, and the page only in headless Chromium. They have never run on a real systemd host, on Windows or on macOS. Use `--dry-run` first.
- `shellcheck` was not run on `install.sh`.
- `install.ps1` is untested on any real Windows host: it was checked by reading it and by static tests only, as PowerShell was not available. It uses .NET overloads of Windows PowerShell 5.1 (`powershell.exe`) and needs that, not PowerShell 7 (`pwsh`).

## For the release holder

```bash
node scripts/make-installer-release.mjs --version x.y.z --out <dir> \
  (--packed <folder of npm pack tarballs> | --lock <package-lock.json>) \
  [--sign-key <ed25519 private key PEM>] [--stamp-docs]
```

It reads the integrities of `@activeledger/activeagent` and `@activeledger/activeupdate` at that version (from the tarballs, or from the lock file), and writes into `<dir>`:

- `activeledger-dashboard-install.sh` and `.ps1`, with the version and package pins stamped in;
- their `.sig` files when `--sign-key` is given;
- `activeledger-dashboard-wizard.js`, with the release's hashes stamped in (and `"setup": true`, which makes the page ask for the node's address and the other nodes, and `"names": true`, from the release after 5.20.2, which makes it say that the dashboard shows the node's name);
- `activeledger-dashboard-wizard.html`, the single-file page, its CSP pinned to the hashes of its inline scripts;
- `RELEASE-HASHES.md`, a table of each file's sha256 for the release notes.

`--stamp-docs` also writes the stamped release block into the wizard in these docs. It uploads nothing and never prints key material. The release process fills in the package versions and integrities and attaches the files to the GitHub release.
