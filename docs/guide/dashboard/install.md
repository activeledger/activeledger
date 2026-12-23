# Install with one command

*5.15.0.* A page that asks a few questions about your node and gives you one command. Run the command on the node's host and it sets up the agent, and the updater if you want it, as [Turn it on](enable.md) and [Updates](updates.md) describe by hand.

**[Open the install wizard](https://activeledger.github.io/activeledger/dashboard/wizard/index.html)**

!!! warning "Linux with systemd only"
    The command sets up services on Linux with systemd. On Windows it writes the configuration only (see [Windows](#windows)). There is nothing for macOS yet: follow [Turn it on](enable.md).

## The page runs only in your browser

The wizard is a static page: HTML, one script with the logic (`wizard.js`) and one for the page (`ui.js`). It sends nothing anywhere. Its content security policy allows no network requests (`connect-src 'none'`), and it loads no fonts, images or scripts from elsewhere. It keeps only your light or dark choice, in the browser's local storage.

The node must be installed and run once before you use the command: the installer refuses a node folder without `config.json` and `.identity`.

## The questions

| Question | What it means |
|---|---|
| The host | Linux with systemd, Windows (configuration only) or macOS (not yet) |
| Node folder | The folder holding the node's `config.json` and `.identity`. Default `/var/lib/activeledger/node` |
| Node user | The user the node runs as. Not `root` and not `al-agent`. Default `activeledger` |
| Node name | Shown in the dashboard. Letters, digits, spaces, `.`, `_` and `-`, up to 64 characters |
| Agent, Updater or Both | What to install. The agent serves the dashboard; the updater installs approved releases |
| How the page is reached | **Local CA** (the agent's own CA, trusted once on each device), **Certificate files** (your own certificate and key) or **Off** (plain HTTP on loopback, reached over an SSH tunnel). See [HTTPS from the agent](remote.md#https-from-the-agent) |
| Host names, IP addresses | The names and addresses the certificate is for. At least one host name with HTTPS on; up to 20 of each |
| Listen address, Port | `127.0.0.1` or `::1`, or a private address of this host (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7). With HTTPS off it must be loopback. Ports below 1024 use a systemd socket |
| Approvals | **One owner** or **Two owners** for updates, rollbacks, build raises and config changes; and when changes may be approved: any time, Mon-Fri 09-17 or Tue-Thu 09-16 in a time zone. See [Approvals](signin.md#approvals) |
| Your label as the first owner | The name the first owner signs in as |
| Updates | With the updater only: the release catalog URL, the release signers' public keys (PEM) and how many signatures are needed; whether the engine's first install may come through the updater |
| Operator profile | Optional, with the updater: a profile URL, its sha256 and its signers |
| Run only on the host called | Optional. The installer refuses to run on a host with another name (the full name or its first label, any case) |
| Expires | 1 hour, 24 hours (default) or 7 days. The installer refuses the command after that. It never accepts more than 30 days |
| Dry run | The command shows every step and changes nothing |

Every value is checked by the page and again by the installer. A value that is wrong is refused, never changed to fit.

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
3. Checks Node.js 24 or later, every field, the release version, the expiry, the host name, the node folder and the node user.
4. Prints each action as `+ <time> <action>`, and appends it to `/var/log/activeledger-dashboard-install.log` (root, 0600).
5. Ends with the next steps (below).

Until a release stamps them, the page shows "No installer release yet" and the command is a preview: its expected sha256 is all zeros and never matches, and an unstamped installer refuses a real run.

## Installer release 5.16.0

The wizard in these docs is stamped for 5.16.0. That release is **not signed**: there are no `.sig` files, and the commands check the installer's sha256 only, not a signature. The sha256 written in the command is the only check on the downloaded file, so compare it with the table below.

| File | sha256 |
|---|---|
| `activeledger-dashboard-install.sh` | `e0afdbd7737aa2a98fd109f40f5c27c3a08e3c107b86690498377bb57e7b2922` |
| `activeledger-dashboard-install.ps1` | `c3b3fe485041e9d5974bdef9d722d190298f109114219e169da63d876265aeb2` |
| `activeledger-dashboard-wizard.js` | `b1d12b4d12e6fe17e52e3398e37b2cfa6f114ed2df1563bc7870dbf137ac8542` |
| `activeledger-dashboard-wizard.html` | `ee9ca54d045afac957b9b3f0bdeca6e783f9ac9460390059d29d2dfad5a03b7a` |

The Linux installer pins these packages, and refuses a tarball whose sha512 differs:

| Package | Integrity |
|---|---|
| `@activeledger/activeagent@5.16.0` | `sha512-EtxRol98qeqQ0SAXij8oRn5YQ5hwsNV+ERIwl4mFCI74iYO4ftSPZcTh6h3dGVEc3uR1rPmuUS/UPoiWrEvung==` |
| `@activeledger/activeupdate@5.16.0` | `sha512-PlKeKAZ1Be/hBw71GmKk35DDEvtY/etEarygrKVnUoijkUVARmikUckcsgUNUMWTwmP6knUOLYG3WsH0CYsG+A==` |

The 5.16.0 agent tarball carries an `npm-shrinkwrap.json`, which pins the versions and integrity of the third-party packages below it. The updater tarball has none, by design: its `@activeledger/*` dependencies are exact versions, but the third-party ones below it (for example `undici` and `msgpackr`) are version ranges that npm resolves from the registry at install time, with no pinned integrity.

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
| `<node folder>/agent` | al-agent:al-agent | 0700 | agent |
| `<node folder>` | | `o+x` added | agent |
| `/etc/activeledger/agent.json` | root:al-agent | 0640 | agent |
| `/etc/systemd/system/activeagent.service` | root:root | 0644 | agent |
| `/etc/systemd/system/activeagent.socket` | root:root | 0644 | agent, port below 1024 |
| `/var/lib/activeledger/agent-share` | al-agent:al-agent | 0755 | updater |
| `/opt/activeledger` | activeledger:its group | 0755 | updater |
| `/var/lib/activeledger/update` | activeledger:its group | 0700 | updater |
| `/etc/activeledger/update.json` | root:node group | 0640 | updater |
| `/etc/activeledger/updater.npmrc` | root:root | 0644 | updater |
| `/etc/activeledger/profile.json` | root:root | 0644 | updater with a profile, only when its sha256 matches |
| `/etc/systemd/system/activeupdate.service` | root:root | 0644 | updater |
| `/var/lib/activeledger/.dashboard-install/manifest` | root | 0700 folder, 0600 file | what it made |

Packages: `@activeledger/activeagent` and `@activeledger/activeupdate` at the versions the release pins. Each is fetched with `npm pack`, its sha512 checked against the pinned integrity, and installed with `npm install -g --ignore-scripts` from that tarball. The release tarball's `npm-shrinkwrap.json` pins the dependency tree. npm runs with `--userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/`, so no `.npmrc` setting (another registry, a proxy, scripts) applies and packages go under npm's own global folder. On a host where a global npmrc (`/etc/npmrc`, or `npm config get globalconfig`) sets `prefix`, that is a different folder from the one `npm root -g` shows: an install from an earlier installer stays where it was, the new one goes under npm's own folder, and the units point at the new one. `--uninstall` removes the packages from both folders. A package already at that version is fetched and checked as well; it is left alone when its files match the checked tarball and installed again when they do not.

The agent's unit runs as `al-agent` with `NoNewPrivileges`, no capabilities, `ProtectSystem=strict` and write access only to its own folders. The installer reloads systemd and enables and starts the agent (the socket too, below port 1024). With HTTPS on it then runs `tls-info`, so you see the certificate.

It never touches the node's `config.json`, its data, or the node's own service. It refuses to go on when `al-agent` is in the node user's group, when the node's group is `root` or `al-agent`, or when `/var/lib/activeledger` is not owned by root or is writable by its group or others.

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

1. In the node's `config.json`, as the node user, set `"dashboard": {"enabled": true}` (with the updater: `{"enabled": true, "agentShare": "/var/lib/activeledger/agent-share"}`) and restart the node.
2. With a local CA: export the CA and install it on each device you sign in from, and compare its fingerprint with the one `tls-info` printed. See [Install the CA on a device](remote.md#install-the-ca-on-a-device).
3. Open `https://<first host name>:<port>/` (with HTTPS off: an SSH tunnel to `http://localhost:<port>/`) and claim the node with the claim code you wrote down, as your label. See [Claim the node](signin.md#claim-the-node-the-first-owner).

## Running it again, and removing it

Run a new command from the wizard to change the setup. What is already right is reported `unchanged`. A file is replaced only when its bytes differ, and the old one is kept as `<file>.bak-<time>`. A changed config or unit restarts a running agent.

To remove what it made, download the same release's installer, check its sha256, and run:

```bash
sudo sh install.sh --uninstall --dry-run   # see what it would remove
sudo sh install.sh --uninstall
```

It stops and removes the units, removes the files and packages it recorded as made by it, removes the folders it made only when they are empty, and removes `al-agent` if it made that user. It keeps the node's folder and everything in it (`owner/`, and `agent/` with the audit log and passkeys), the updater's state, the `.bak-` copies, the install log, and anything it did not make.

## Windows

The Windows command downloads `activeledger-dashboard-install.ps1`, checks its sha256, and runs it with `-Config` and `-ConfigSha256`. It makes the same checks as the Linux installer, then writes `agent.json` (and `update.json` with the updater) under `%ProgramData%\Activeledger`, readable by Administrators and SYSTEM only, with a manifest. `-Uninstall` removes what that manifest lists.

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
- `activeledger-dashboard-wizard.js`, with the release's hashes stamped in;
- `activeledger-dashboard-wizard.html`, the single-file page, its CSP pinned to the hashes of its inline scripts;
- `RELEASE-HASHES.md`, a table of each file's sha256 for the release notes.

`--stamp-docs` also writes the stamped release block into the wizard in these docs. It uploads nothing and never prints key material. The release process fills in the package versions and integrities and attaches the files to the GitHub release.
