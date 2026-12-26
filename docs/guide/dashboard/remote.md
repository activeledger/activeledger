# Reaching it from another device

How to open the dashboard from a tablet or phone without an SSH tunnel. There are two ways:

- **The agent serves HTTPS itself** (5.15.0). The quick start has the agent make a small certificate authority of its own, a **local CA**, that can sign certificates for this node's names only. You trust it once on each device (iPad, phone, laptop); from then on the page opens with no warning, and passkeys work. You need no domain and no other program. See [HTTPS from the agent](#https-from-the-agent).
- **A reverse proxy with TLS** in front of the agent, which stays on loopback. See [The shape](#the-shape) below.

!!! warning "5.15.0, and not yet for the open internet"
    HTTPS, the proxy settings (`trustedProxies`, `allowFrom`) and passkeys came in 5.15.0. 5.14.0 is reached through an SSH tunnel only: see [Turn it on](enable.md#5-reach-the-page-with-an-ssh-tunnel).

    The agent has had one independent review of its whole design (see [Known limits](security.md#known-limits)). It judged it acceptable on an address others can reach only with `allowFrom`, or a firewall or front proxy, limiting who can connect. Otherwise keep the dashboard on a private network (a VPN or a company network), or keep using the tunnel.

## HTTPS from the agent

*5.15.0.* Passkeys and the page's own key need a secure page: HTTPS, or `localhost`. The agent can serve HTTPS itself, with a certificate from one of these sources (`tls.mode`):

| `tls.mode` | Certificate | For |
|---|---|---|
| `"off"` (default) | none: plain HTTP, loopback only | the SSH tunnel |
| `"local-ca"` | signed by a CA the agent makes, kept in `agent/tls/`; you trust the CA once on each device | **the quick start**: no domain, no other tool, no warning to click through |
| `"self-signed"` | made by the agent, kept in `agent/tls/`; browsers warn every time | a network you control (LAN, your own VPN) only, when you cannot install a CA on the device |
| `"files"` | a certificate and key you supply | a public certificate (certbot, Caddy), or one from a CA you already run |

An existing config with no `tls` section is `"off"`: nothing changes until you add one. The agent has no ACME client: to get a public certificate, run certbot (or another tool) yourself and use `"files"`.

### Turn it on (local CA)

1. Pick the name you will type on the tablet, such as `node.lan`, and make it resolve to the node's host on your network: an entry in your router's DNS, or in the device's hosts file where it has one. Passkeys need a name; an IP address alone gives HTTPS but no passkeys.
2. Add to `/etc/activeledger/agent.json`, with the node host's private address:

    ```json
    "host": "192.168.1.10",
    "allowPrivateBind": true,
    "tls": {
      "mode": "local-ca",
      "hostnames": ["node.lan"],
      "addresses": ["192.168.1.10"]
    }
    ```

3. Restart the agent, and print the CA's fingerprint and the install steps:

    ```bash
    sudo systemctl restart activeagent
    sudo -u al-agent activeagent tls-info --config /etc/activeledger/agent.json
    ```

    At its first start the agent makes the CA and the server certificate, and says so: `NEW LOCAL CA for HTTPS: CA sha256 <fingerprint> ...`.

4. Export the CA certificate on the host, in the format your device takes. It is public: it holds no key.

    ```bash
    cd /tmp
    sudo -u al-agent activeagent tls-ca-export --config /etc/activeledger/agent.json --format mobileconfig --out node-ca.mobileconfig  # iPad, iPhone, Mac
    sudo -u al-agent activeagent tls-ca-export --config /etc/activeledger/agent.json --format der --out node-ca.crt                   # Android, Windows
    sudo -u al-agent activeagent tls-ca-export --config /etc/activeledger/agent.json --format pem --out node-ca.pem                   # Linux, Firefox
    ```

5. Move the file to the device **by a channel you control**: AirDrop, a USB cable, your own file share, an email to yourself. See [Getting the CA onto the device](#getting-the-ca-onto-the-device) for why not to download it from the node.
6. Install it and trust it on the device: see [Install the CA on a device](#install-the-ca-on-a-device). **Before you trust it**, open its details on the device and compare its SHA-256 fingerprint with the `CA SHA-256 fingerprint` line `tls-info` printed, all of it.
7. Open `https://node.lan:5265/` on the device. There is no warning. Claim the node with your passkey, as in [Claim the node](signin.md#claim-the-node-the-first-owner).

The agent then listens on `192.168.1.10:5265` only. With `rpId` empty, the passkey settings follow `tls`: the first hostname is the rp id, and the origins are `https://<name>:<port>` for it and the names under it. Set `rpId` and `origins` yourself only when the page is reached on another port, for example through a port forward.

| Key in `tls` | Default | What it does |
|---|---|---|
| `mode` | `"off"` | `"off"`, `"local-ca"`, `"self-signed"` or `"files"` |
| `hostnames` | `[]` | The DNS names the page is reached on, lower case. At least one when `mode` is not `"off"`. They go in the certificate (and the local CA's name constraints), are answered as `Host` values, and the first is the passkey rp id |
| `addresses` | `[]` | IP addresses the page is reached on; they go in the certificate the agent makes (and the local CA's constraints) and are answered as `Host` values |
| `dir` | `agent/tls` | Where the agent keeps the CA, the certificate and their keys, relative to the node folder |
| `caKey` | `"keep"` | `"local-ca"` only. `"keep"` stores the CA's key in `dir/ca.key` (0600) so the certificate is renewed from the same CA; `"discard"` never writes it, so every renewal makes a new CA that each device must trust again. See [The CA's key](#the-cas-key-keep-or-discard) |
| `certFile`, `keyFile` | `""` | `"files"` mode only: absolute paths of the certificate (a full chain is fine) and its key, PEM |

Any other key in `tls`, a wrong type, or a name that is not a lower-case DNS name stops the agent with the reason.

### Install the CA on a device

!!! note "Phones and tablets are untested"
    The steps for iPad, iPhone and Android below are from platform documentation and our own knowledge. **They have not been tried on a real device for this guide.** Menu names move between versions. What was tested: Chromium on Linux with the CA in its certificate database (no warning, passkey claim, sign-out and sign-in again), and the checks in the unit tests (openssl and Node).

**iPad and iPhone.** Use the `.mobileconfig` file (an unsigned profile; iOS says "Not Signed", which is expected).

1. Open the file on the device (AirDrop it, or open it from Files). iOS says the profile was downloaded.
2. **Settings > General > VPN & Device Management** (on older versions **Profiles**), tap the profile, check its name (`Activeledger node node.lan local CA <date>`), then **Install**.
3. Before you trust it: in the profile, tap **More Details**, then the certificate, and compare its SHA-256 fingerprint with `tls-info`.
4. **Settings > General > About > Certificate Trust Settings**, and switch on full trust for that CA. Without this step, Safari still warns.

**Mac.** Double-click the `.mobileconfig` and install it in **System Settings > Privacy & Security > Profiles** (or open `node-ca.crt` in Keychain Access, then in the certificate's **Trust** section set **When using this certificate** to **Always Trust**). Safari and Chrome use the Mac's keychain. Untested.

**Android.** **Settings > Security > More security settings > Encryption & credentials > Install a certificate > CA certificate**, and pick `node-ca.crt` (the path differs by maker and version). Android warns that a network may be monitored; that is its standard text for any CA you install. Chrome on Android trusts CAs you install this way; many other apps do not, which does not matter here. Untested on a device.

**Windows.** Double-click `node-ca.crt`, **Install Certificate**, **Current User**, **Place all certificates in the following store**, **Trusted Root Certification Authorities**. Windows shows the thumbprint (SHA-1) in its warning; compare the SHA-256 one in the certificate's **Details** tab. Chrome and Edge use it. Untested.

**Linux.** Chromium and Chrome read the user's NSS database (`certutil` is in the `libnss3-tools` package):

```bash
certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "node.lan local CA" -i node-ca.pem
```

This is the setup we tested. **Firefox** (any system) keeps its own list: **Settings > Privacy & Security > Certificates > View Certificates > Authorities > Import**, and tick "Trust this CA to identify websites".

### Getting the CA onto the device

The agent also serves the CA certificate, with no sign-in, at `https://node.lan:5265/ca.crt` and `https://node.lan:5265/ca.mobileconfig` (in `"local-ca"` mode only, and only over HTTPS; within the same per-address request rate as any request). That is convenient, and it is exactly the moment someone in the middle could hand you their own CA instead: the device does not trust the connection yet, so it cannot tell. **The fingerprint check is what makes either path safe.** Whichever way the file arrives, compare its SHA-256 fingerprint on the device with the `CA SHA-256 fingerprint` that `tls-info` prints on the host, over a channel you trust (an SSH session, the host's console). Prefer moving the file yourself (AirDrop, USB, your own share) over downloading it from the node.

### What the local CA can and cannot sign

The CA's certificate carries critical **name constraints**: it may sign certificates only for the names in `hostnames` (and the names under them: `node.lan` permits `tab.node.lan`) and the exact addresses in `addresses`. With no address configured, every IPv4 and IPv6 address is excluded, so it can sign none. It may sign server certificates only (`extKeyUsage serverAuth` on the CA), and no further CA (`pathLen 0`). So the CA you install on a device cannot be used to impersonate your bank or any other site to that device, even if its key were stolen.

The caveat: **a client that ignores name constraints would trust a certificate for any name signed by this CA.** Current browsers and systems honour them, as far as we know; we checked OpenSSL (`openssl verify` refuses a name or address outside the constraints) and Chromium (with the CA trusted, a certificate for another name signed by the CA's own key was refused with `ERR_CERT_INVALID`). Older or unusual clients may not. That is one reason the CA's key must stay secret.

### The CA's key: keep or discard

- **`"keep"` (default).** `agent/tls/ca.key`, mode 0600, in a 0700 folder owned by `al-agent`. The server certificate (valid 365 days; Safari refuses longer) is renewed from the same CA 30 days before it ends, with nothing to do on any device. Anyone who can read `ca.key` can sign a certificate for this node's names, as anyone who can read the server certificate's own key (`key.pem`, next to it) can already pretend to be this page; on a client that ignores name constraints, for any name. Root and `al-agent` can read both.
- **`"discard"`.** The CA's key is used once, to sign the server certificate, and never written. A stolen disk or backup then holds no CA key. The cost: every renewal (each year) and every name change makes a **new CA**, and every device must trust it again.

We chose `"keep"` as the default: a CA that changes every year trains owners to accept new CAs without much thought, which is the habit an attacker needs; the key on disk adds little to what the server key already gives, thanks to the name constraints.

### Renewal, new CAs and a leaked key

- **The server certificate** is made again, from the same CA, when it has less than 30 days left, when `hostnames` or `addresses` change but stay within the CA's constraints (a name under a configured one), or when the stored pair cannot be used. Devices notice nothing. Each is written to the audit log as `tls.certificate` with its fingerprint and the CA's.
- **A new CA** is made when there is none, when the CA has less than 60 days left (it is valid 3 years), when a new name or address is not within its constraints, when `ca.key` is missing, unreadable, readable by others or does not match (a new CA, not a repaired one), and with `"discard"` at every new certificate. Each is written to the audit log as `tls.ca` with the new CA's fingerprint, and the agent says `NEW LOCAL CA for HTTPS ... Every device must trust this CA` on its output. `tls-info` shows the CA's date and days left. **Every device must then trust the new CA**, and should remove the old one (its name ends with the date it was made).
- **If `ca.key` may have leaked** (a lost backup, a compromised host): run `sudo -u al-agent activeagent tls-rotate-ca --config /etc/activeledger/agent.json`, then `sudo systemctl kill -s HUP activeagent` (the agent also takes it within the hour). Remove the old CA from every device, and install and trust the new one. Until you remove it, a device still trusts certificates the old key signs for this node's names.
- **When a browser warns** on a device that used to open the page with no warning, do not click through. Run `tls-info` on the host and look for a `tls.ca` entry in the audit log: a new CA means installing it again; no new CA means something between you and the node is answering in its place.

### Turn it on (self-signed)

!!! warning "A network you control only"
    Self-signed is for a LAN or a VPN you run, where nobody else is on the path between your device and the node, and only when you cannot install the [local CA](#turn-it-on-local-ca) on the device. For an address others can reach, use the local CA or [your own certificate](#your-own-certificate-files). See [What "self-signed" means here](#what-self-signed-means-here).

1. Pick the name you will type on the tablet, such as `node.lan`, and make it resolve to the node's host on your network: an entry in your router's DNS, or in the device's hosts file where it has one. Passkeys need a name; an IP address alone gives HTTPS but no passkeys.
2. Add to `/etc/activeledger/agent.json`, with the node host's private address:

    ```json
    "host": "192.168.1.10",
    "allowPrivateBind": true,
    "tls": {
      "mode": "self-signed",
      "hostnames": ["node.lan"],
      "addresses": ["192.168.1.10"]
    }
    ```

3. Restart the agent and print the certificate's fingerprint:

    ```bash
    sudo systemctl restart activeagent
    sudo -u al-agent activeagent tls-info --config /etc/activeledger/agent.json
    ```

4. Open `https://node.lan:5265/` on the tablet. The browser warns that the connection is not private. Before you go on, open the certificate's details **from the browser's own warning or address bar** and compare its SHA-256 fingerprint with the one `tls-info` printed, all of it. If they match, go on (in Chrome, **Advanced**, then **Proceed**). The sign-in page also shows a fingerprint at its foot, but that comes from whoever answered and is no proof: compare the browser's.
5. Claim the node with your passkey, as in [Claim the node](signin.md#claim-the-node-the-first-owner).

The listening address and passkey settings follow `tls` as in [the local CA setup](#turn-it-on-local-ca).

### What "self-signed" means here

**Use `"self-signed"` only on a network you control: your own LAN, or a VPN you run.** For any address that can be reached from other networks (the internet, a shared office or hotel network, a mobile network), use a certificate the device trusts: `"local-ca"` with the CA installed on the device, or `"files"` with a public certificate.

Why:

- **Nothing checks the certificate for you.** No browser trusts a self-signed certificate, so it warns, and you decide to go on. Anyone on the network path between your device and the node (a shared Wi-Fi, a compromised router, someone who can change DNS answers) can present a certificate of their own at that moment. The browser shows the same kind of warning either way.
- **The fingerprint on the page proves nothing.** The sign-in and Status pages show a fingerprint at their foot. That page comes from whoever answered, so someone in the middle shows their own fingerprint there, or yours. It is a convenience for comparing, not proof. The only check that counts is the browser's own certificate details (from the warning or the address bar), compared with what `activeagent tls-info` prints on the host, over a channel you trust (an SSH session, the host's console).
- **What a successful interception can do.** Whoever sits in the middle sees the session and can show you any page. If you then approve something, your passkey tap can be used for an action you did not intend, for example an `owner.invite` that enrols the attacker as an owner. A passkey cannot be copied this way, and the [`owner-confirm`](signin.md#invites-more-owners) step on the host stops an enrolled owner from counting as a second person, but the attacker can still read what you read and act within what your approval allows.
- **What we tested.** In headless Chromium, after clicking through the warning, the page counted as secure and a passkey was created and used against the real claim flow; the same held when the certificate was trusted on the command line. Passkeys after a click-through are a browser's choice, not a standard.
- **iPad and iPhone Safari have not been tested.** Safari may refuse passkeys on a page whose certificate it does not trust, even after you go on past the warning. If it does, use `"local-ca"` and install the CA on the iPad (see [Install the CA on a device](#install-the-ca-on-a-device)), or `"files"` with a public certificate. That is also the right setup for any address others can reach.
- **No HSTS.** The agent does not send `Strict-Transport-Security` with a self-signed certificate, so a browser is never locked out when the certificate changes.
- **The certificate's key** is in `agent/tls/key.pem` (mode 0600, in a 0700 folder owned by `al-agent`). Anyone who can read it can pretend to be this page.

### Renewal and a new fingerprint (self-signed)

The agent makes the self-signed certificate at its first start with `tls` on (valid 365 days: Safari refuses longer), keeps it across restarts, and makes a new one, with a new key, when:

- it has less than 30 days left (checked at start and every hour), or
- `hostnames` or `addresses` changed, or
- the stored key does not match, is readable by others, or the files cannot be read.

Each new certificate is written to the audit log as `tls.certificate` with its fingerprint, and to the agent's output. Browsers then warn again. **When a browser warns about a certificate it did not warn about before**, run `activeagent tls-info` on the host and compare the fingerprint. If it matches, the agent renewed it: check the audit log for the `tls.certificate` entry. If it does not match, do not sign in: something between you and the node is answering in its place.

### Your own certificate (files)

```json
"tls": {
  "mode": "files",
  "hostnames": ["node.example"],
  "certFile": "/etc/activeledger/tls/fullchain.pem",
  "keyFile": "/etc/activeledger/tls/privkey.pem"
}
```

The agent reads both as plain files (never through a link), and refuses to start when the key is readable by group or others (it must be 0600 or 0400, owned by `al-agent` so it can read it), when a file or any folder above it up to `/` is owned by another user than root or `al-agent` or is writable by group or others, when the key does not match the certificate, when the certificate has expired or is not valid yet, or when it does not cover every name in `hostnames` and `addresses`. It reads them again on `SIGHUP` (`systemctl kill -s HUP activeagent`) and on its own within an hour of a change. New files that fail a check are refused and written to the audit log; the certificate in use is kept. In this mode the agent sends `Strict-Transport-Security: max-age=31536000` (it does not in `"local-ca"` or `"self-signed"`): before you go back to `"self-signed"` on the same name, browsers that visited will refuse the warning page for a year.

With **certbot**, copy the files in a deploy hook, because certbot's `live/` files are links and its key is root's:

```bash
sudo install -d -o root -g root -m 0755 /etc/activeledger/tls
sudo certbot certonly --standalone -d node.example \
  --deploy-hook 'install -o al-agent -g al-agent -m 0600 "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem" /etc/activeledger/tls/ && systemctl kill -s HUP activeagent'
```

`--standalone` needs port 80 free for a moment; use the method your host allows. With **Caddy** managing the certificate, copy its files from Caddy's data folder the same way. With **a CA you already run**, issue a server certificate for the hostnames (and addresses), install it as above, and install the CA certificate on each owner device; `"local-ca"` does this for you with a CA limited to this node. None of these was run for this guide.

### Port 443 without root (systemd socket)

The agent refuses to run as root or with capabilities, so it cannot open a port below 1024 itself. Let systemd open 443 and hand the socket over (socket activation). The agent takes the socket systemd passes when `LISTEN_PID` is its own and `LISTEN_FDS` is 1; `host` and `port` are then not used. A socket that listens on every interface, or off loopback without `tls`, is refused just as `host` would be: name the address.

```ini
# /etc/systemd/system/activeagent.socket
[Unit]
Description=Activeledger node agent, HTTPS socket

[Socket]
ListenStream=192.168.1.10:443
FreeBind=yes

[Install]
WantedBy=sockets.target
```

```ini
# /etc/systemd/system/activeagent.service
[Unit]
Description=Activeledger node agent
Requires=activeagent.socket
Wants=network-online.target
After=network-online.target activeagent.socket
StartLimitIntervalSec=0

[Service]
User=al-agent
Group=al-agent
ExecStart=<path to activeagent> start --config /etc/activeledger/agent.json
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/activeledger/node/agent /var/lib/activeledger/agent-share
PrivateTmp=yes
Restart=on-failure
RestartSec=5
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now activeagent.socket
sudo systemctl restart activeagent.service
```

`FreeBind=yes` lets systemd open the port before the address is on the host, so the socket does not depend on the network at boot. `StartLimitIntervalSec=0` keeps an agent that stops several times from taking the socket down with it.

The page is then `https://node.lan/`, and the passkey origin follows the socket's port (`https://node.lan`). These units are an example to adapt: the socket handover is tested with a socket passed as fd 3, not under systemd itself.

## The shape

```text
tablet  --- https --->  reverse proxy (TLS)  --- http, same host --->  agent on 127.0.0.1:5265
                                                                        |  loopback only
                                                                        v
                                                    store port, or the node's signed store view
```

The browser never reaches the node or its store: the agent reads them for it, after its own sign-in, role and limit checks. The reverse proxy is for the agent only. If a proxy on the same machine also serves the node's API, it must not pass on `/a/storeview/` (the node's store view refuses proxied requests anyway), and the agent's `node` setting stays the node's own loopback address. Set `security.adminToken` in the node's `config.json` too: the node answers its own admin routes (`activeledger hybrid ...`, `activeledger reload`) to a request with proxy headers only when that token is set and sent. See [Security](../operate/security.md#which-addresses-may-talk-to-a-node).

- The agent keeps listening on `127.0.0.1`. It never listens on every interface.
- The proxy ends TLS, passes the `Host` header unchanged, and sets `X-Forwarded-For` and `X-Forwarded-Proto`.
- Passkeys need the browser to see HTTPS, and a real host name.

## Agent settings

```json
"rpId": "node.example",
"origins": ["https://node.example"],
"trustedProxies": ["127.0.0.1"],
"allowFrom": ["203.0.113.0/24"]
```

| Key | Default | What it does |
|---|---|---|
| `rpId` | `""` | The host name the page is reached on, lower case, with no scheme or port |
| `origins` | `[]` | Exactly the page's origins. Each is `https` (`http` only on `localhost`), on the `rpId` or under it. The agent answers each origin's host as a `Host` value |
| `trustedProxies` | `[]` | Loopback addresses of your proxy. Only from these is `X-Forwarded-For` read. Any other address in the list stops the agent starting. While it is empty, a request from loopback with a proxy header is noted once (stderr, `proxy.undeclared` in the audit log, a **Proxy** tile on Status) |
| `allowFrom` | `[]` | Optional, and the main control you have. When set, only these client addresses and ranges (`203.0.113.0/24`, `2001:db8::/32`) are answered. Any other connection is closed before anything is read |
| `maxConnections` | `1024` | Connections the agent holds at once, from all addresses together. More are closed at once |
| `maxConnectionsPerAddress` | `32` | Connections, and TLS handshakes in progress, held at once from one client address (an IPv6 client by its prefix, below). An address with a live passkey session may hold four times this. Loopback and a trusted proxy (it limits its own clients) are bounded by their pools instead |
| `localConnections` | `32` | Of `maxConnections`, places used only once the rest are full, and only by loopback (an SSH tunnel) and trusted proxies; nothing else can take them |
| `ipv6PrefixBits` | `64` | An IPv6 client is counted by this prefix for the connection and sign-in limits, because one site usually holds a whole /64 and can use any address in it. IPv4 is counted by the whole address, and an IPv4-mapped IPv6 address as IPv4 |
| `ipv6AggregateBits` | `48` | IPv6 clients are also counted together by this shorter prefix (one /48 is usually one customer). From 16 to `ipv6PrefixBits`. |
| `maxConnectionsPerAggregate` | `128` | Connections held at once from one `ipv6AggregateBits` prefix, so one customer cannot fill the pool from many /64s. Exact addresses with a live passkey session, loopback and trusted proxies are not counted. |
| `maxRequestsPerSocket` | `100` | Requests answered on one connection before it is closed; the browser opens another. |
| `connectionLifetimeSeconds` | `60` | A connection is closed after this long, once its request in hand is answered, so slow keep-alive clients cannot hold the pool forever. A Live stream is not closed by this; it ends by its own limits (one hour, or the session's end). From 5 to 3600. |
| `sessionConnectionLifetimeSeconds` | `900` | The same for an exact address with a live passkey session. From `connectionLifetimeSeconds` to 28800. |
| `requestsPerSecond` | `20` | Authenticated requests (signed, or with a passkey session) from one client address (an IPv6 client by its prefix) a second on average, counted before the signature or session is checked; past it the answer is 429. An IPv6 client also takes from its `ipv6AggregateBits` prefix's bucket, four times as large. Loopback, trusted proxies and exact addresses with a live passkey session have buckets of their own. A refused request creates nothing, and only buckets that have refilled are dropped (counted as `bucketsEvicted` in the minute's `refused.summary`); while 4096 are in use a new source shares one of 64 buckets chosen by its /48 (IPv4: its address). From 1 to 1000. |
| `requestBurst` | `40` | As many as this at once before `requestsPerSecond` applies. From `requestsPerSecond` to 10000. |
| `signatureChecksPerSecond` | `500` | Signature checks of all keys together a second; past it a signed request is answered 503 without being checked. Only requests that pass the cheap checks count: a key not pinned, a timestamp outside the window or a key and time already used are refused first and use no budget. From 1 to 100000. |
| `signatureChecksPerKeyPerSecond` | `50` | Signature checks for one pinned key a second, so traffic naming one key cannot use another's. 10 of them are kept for callers that are known (loopback, a trusted proxy, a live session) or whose exact address signed for that key in the last hour, so strangers naming the key cannot use them; and one caller prefix has at most 5 failed checks a key a second. From 1 to `signatureChecksPerSecond`. |
| `auditWarnBytes` | `268435456` | When the audit log's segments and current file together pass this many bytes (256 MiB), an `audit.size` warning entry is written once a day and status shows `auditSize.over`. Nothing is deleted; archive verified segments with the host's tools. At least 1048576. |

**What these limits can and cannot do.** Against a flood, including one from many addresses, the agent keeps owners already signed in, known addresses and loopback working, keeps its memory, disk and CPU bounded, and records what it can (in full up to its budgets, then in summaries). It cannot promise that a brand-new address can sign in during a large distributed attack: new addresses share budgets with the attackers. Nor can it keep a place for a signed-in owner's new connection once a distributed source fills the general connection pool: connections already open keep working, and loopback and trusted proxies have places of their own. **For a node reachable from the internet, `allowFrom`, or a front proxy or firewall that limits who can connect, is required; these limits are a backstop behind it.** An agent that listens off loopback with `allowFrom` unset says so at start (a `WARNING` on stderr and a `listen.exposed` entry in the audit log) and on the Status page (an **Access** tile, and `exposedWithoutAllowFrom` in `/o/status`).

Headers must arrive within 5 seconds, a whole request within 10, and a TLS handshake within 10.

### Trusted proxies

Sign-in limits, the audit log and the "new address" mark all use the client's address. When the connection comes from one of `trustedProxies`, the agent takes the right-most `X-Forwarded-For` entry that is not itself a trusted proxy. From anywhere else, the header is ignored.

So your proxy must **replace** a client-sent `X-Forwarded-For`, not append to it blindly. In nginx that is `proxy_set_header X-Forwarded-For $remote_addr`. Caddy does it by default.

### An allow list

**`allowFrom` is the main control you have over who reaches the sign-in page.** Set it whenever the agent or its proxy can be reached from beyond your own network: a tablet that is not on your office's range, or your VPN's, never reaches the sign-in page, never uses up a sign-in limit, and never writes to the audit log. It is not a replacement for passkeys. Leave it empty only if people sign in from addresses you cannot list, and then expect the limits below to apply to strangers and owners alike.

### Shared addresses and lockouts

Sign-in limits count by client address (an IPv6 client by its /64): 10 attempts a minute, and an address with 20 failed attempts in an hour is refused for the rest of that hour. Many people can share one address: a mobile network's carrier NAT, a hotel or office Wi-Fi, a VPN exit. Anyone else on that address who fails 20 times, by accident or on purpose, locks out an owner using the same address until the hour ends.

To avoid it:

- set `allowFrom` to the ranges your owners use (your VPN's, your office's), so nobody else's failures count;
- behind a proxy, set `trustedProxies`, so the agent counts each client's own address and not the proxy's (otherwise every owner shares the proxy's address and one bad client locks everyone out);
- if an owner is locked out, they can sign in from another network (Wi-Fi instead of mobile data), or wait for the next hour.

## Caddy

Caddy gets its certificate from an ACME service itself:

```text
node.example {
  reverse_proxy 127.0.0.1:5265
}
```

## nginx

```text
server {
  listen 443 ssl;
  server_name node.example;
  ssl_certificate     /etc/ssl/node.example/fullchain.pem;
  ssl_certificate_key /etc/ssl/node.example/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:5265;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
  }
}
```

`proxy_buffering off` keeps the Live tab's stream flowing. These two configs are from the agent's README and have not been run for this guide.

## Live behind a proxy or CDN

The Live tab is one long `GET /o/live` answer, a JSON message a line (not a WebSocket). The agent sends a blank line every 15 seconds while nothing else happens, and marks the answer `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`, so nginx does not buffer it even where `proxy_buffering` is on. Anything in front must:

- pass the answer through as it comes: no buffering (`proxy_buffering off` in nginx), no compression or other change of the body;
- keep an idle connection open for longer than 15 seconds: nginx's `proxy_read_timeout` (60 s by default) is enough; a CDN that cuts idle connections after 100 seconds is too;
- not cache it.

When the stream drops, the page says why under the Live heading and connects again, waiting longer each time up to two minutes. If the reason names the store (for example `the store at 127.0.0.1:5259 refused the agent's connection`), the proxy is fine and the agent cannot read the node's events: see [troubleshooting](troubleshooting.md#the-store-cannot-be-read).

## Why there is no third-party relay

The dashboard reaches a node directly: your device, then your own proxy, then the agent. No VPN provider, tunnel service or relay sits between the owner and the node, and the dashboard has no setting for one. This is a deliberate choice.

- The only outside party left is the one that issues your TLS certificate, if any: with the agent's local CA or self-signed certificate there is none. With an ACME service such as Let's Encrypt, the authority sees your host name. The agent's local CA, or a certificate you supply, avoids that.
- A relay run by the network's own operators remains a possible later option. It is not part of this version.
- If you need to be reachable from outside a company network, a VPN you run yourself is a good place to start, with `allowFrom` set to its range.

## What to expose, and what never to

| Expose | Never expose |
|---|---|
| The reverse proxy on 443, in front of the agent, or the agent's own HTTPS port on your private network | The agent's port without `tls`, directly |
| | The node's API port, 5260 (apart from the way you already expose the network's own endpoints) |
| | The store's port, 5259, and its explorer. It has no login |
| | The updater's socket or port 5266 |
| | `owner/`, `agent/`, `.identity`, `config.json` |

Only the agent's page and its `/o/*` routes go through the proxy. Do not add a path to the node or the store on the same proxy.
