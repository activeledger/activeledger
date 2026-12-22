# Reaching it from another device

How to open the dashboard from a tablet or phone without an SSH tunnel. There are two ways:

- **The agent serves HTTPS itself** (next release). On a network you control (your LAN or your own VPN), the quick start has the agent make its own self-signed certificate, so you need no domain and no other program; browsers warn, and you check the certificate yourself. On any address others can reach, use a certificate your devices already trust instead. See [HTTPS from the agent](#https-from-the-agent).
- **A reverse proxy with TLS** in front of the agent, which stays on loopback. See [The shape](#the-shape) below.

!!! warning "Next release, and not yet for the open internet"
    The proxy settings (`trustedProxies`, `allowFrom`) and passkeys arrive with the next release. 5.14.0 is reached through an SSH tunnel only: see [Turn it on](enable.md#5-reach-the-page-with-an-ssh-tunnel).

    The sign-in code has not had its own independent security review yet. Until it has, keep the proxy on a private network (a VPN or a company network), restrict it with `allowFrom`, or keep using the tunnel. The setup below is the one that review will cover.

## HTTPS from the agent

*Next release.* Passkeys and the page's own key need a secure page: HTTPS, or `localhost`. The agent can serve HTTPS itself, with a certificate from one of these sources (`tls.mode`):

| `tls.mode` | Certificate | For |
|---|---|---|
| `"off"` (default) | none: plain HTTP, loopback only | the SSH tunnel |
| `"self-signed"` | made by the agent, kept in `agent/tls/` | the quick start on a network you control (LAN, your own VPN) only: no domain, no other tool |
| `"files"` | a certificate and key you supply | any address others can reach: certbot, Caddy, or your own private CA installed on each device |

An existing config with no `tls` section is `"off"`: nothing changes until you add one. The agent has no ACME client: to get a public certificate, run certbot (or another tool) yourself and use `"files"`.

### Turn it on (self-signed)

!!! warning "A network you control only"
    Self-signed is for a LAN or a VPN you run, where nobody else is on the path between your device and the node. For an address others can reach, use [your own certificate](#your-own-certificate-files). See [What "self-signed" means here](#what-self-signed-means-here).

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

The agent then listens on `192.168.1.10:5265` only. With `rpId` empty, the passkey settings follow `tls`: the first hostname is the rp id, and the origins are `https://<name>:<port>` for it and the names under it. Set `rpId` and `origins` yourself only when the page is reached on another port, for example through a port forward.

| Key in `tls` | Default | What it does |
|---|---|---|
| `mode` | `"off"` | `"off"`, `"self-signed"` or `"files"` |
| `hostnames` | `[]` | The DNS names the page is reached on, lower case. At least one when `mode` is not `"off"`. They go in the certificate, are answered as `Host` values, and the first is the passkey rp id |
| `addresses` | `[]` | IP addresses the page is reached on; they go in the self-signed certificate and are answered as `Host` values |
| `dir` | `agent/tls` | Where the self-signed certificate and key are kept, relative to the node folder |
| `certFile`, `keyFile` | `""` | `"files"` mode only: absolute paths of the certificate (a full chain is fine) and its key, PEM |

Any other key in `tls`, a wrong type, or a name that is not a lower-case DNS name stops the agent with the reason.

### What "self-signed" means here

**Use `"self-signed"` only on a network you control: your own LAN, or a VPN you run.** For any address that can be reached from other networks (the internet, a shared office or hotel network, a mobile network), use a certificate the device already trusts: `"files"` with a public certificate, or with one from your own private CA installed on the device.

Why:

- **Nothing checks the certificate for you.** No browser trusts a self-signed certificate, so it warns, and you decide to go on. Anyone on the network path between your device and the node (a shared Wi-Fi, a compromised router, someone who can change DNS answers) can present a certificate of their own at that moment. The browser shows the same kind of warning either way.
- **The fingerprint on the page proves nothing.** The sign-in and Status pages show a fingerprint at their foot. That page comes from whoever answered, so someone in the middle shows their own fingerprint there, or yours. It is a convenience for comparing, not proof. The only check that counts is the browser's own certificate details (from the warning or the address bar), compared with what `activeagent tls-info` prints on the host, over a channel you trust (an SSH session, the host's console).
- **What a successful interception can do.** Whoever sits in the middle sees the session and can show you any page. If you then approve something, your passkey tap can be used for an action you did not intend, for example an `owner.invite` that enrols the attacker as an owner. A passkey cannot be copied this way, and the [`owner-confirm`](signin.md#invites-more-owners) step on the host stops an enrolled owner from counting as a second person, but the attacker can still read what you read and act within what your approval allows.
- **What we tested.** In headless Chromium, after clicking through the warning, the page counted as secure and a passkey was created and used against the real claim flow; the same held when the certificate was trusted on the command line. Passkeys after a click-through are a browser's choice, not a standard.
- **iPad and iPhone Safari have not been tested.** Safari may refuse passkeys on a page whose certificate it does not trust, even after you go on past the warning. If it does, use `"files"` with a certificate the iPad trusts: a public one (certbot), or one from your own private CA installed on the iPad as a profile and trusted in **Settings > General > About > Certificate Trust Settings**. That is also the right setup for any address others can reach.
- **No HSTS.** The agent does not send `Strict-Transport-Security` with a self-signed certificate, so a browser is never locked out when the certificate changes.
- **The certificate's key** is in `agent/tls/key.pem` (mode 0600, in a 0700 folder owned by `al-agent`). Anyone who can read it can pretend to be this page.

### Renewal and a new fingerprint

The agent makes the certificate at its first start with `tls` on (valid 365 days: Safari refuses longer), keeps it across restarts, and makes a new one, with a new key, when:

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

The agent reads both as plain files (never through a link), and refuses to start when the key is readable by group or others (it must be 0600 or 0400, owned by `al-agent` so it can read it), when a file or any folder above it up to `/` is owned by another user than root or `al-agent` or is writable by group or others, when the key does not match the certificate, when the certificate has expired or is not valid yet, or when it does not cover every name in `hostnames` and `addresses`. It reads them again on `SIGHUP` (`systemctl kill -s HUP activeagent`) and on its own within an hour of a change. New files that fail a check are refused and written to the audit log; the certificate in use is kept. In this mode the agent sends `Strict-Transport-Security: max-age=31536000`: before you go back to `"self-signed"` on the same name, browsers that visited will refuse the warning page for a year.

With **certbot**, copy the files in a deploy hook, because certbot's `live/` files are links and its key is root's:

```bash
sudo install -d -o root -g root -m 0755 /etc/activeledger/tls
sudo certbot certonly --standalone -d node.example \
  --deploy-hook 'install -o al-agent -g al-agent -m 0600 "$RENEWED_LINEAGE/fullchain.pem" "$RENEWED_LINEAGE/privkey.pem" /etc/activeledger/tls/ && systemctl kill -s HUP activeagent'
```

`--standalone` needs port 80 free for a moment; use the method your host allows. With **Caddy** managing the certificate, copy its files from Caddy's data folder the same way. With **your own private CA**, issue a server certificate for the hostnames (and addresses), install it as above, and install the CA certificate on each owner device. None of these was run for this guide.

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
After=network-online.target activeagent.socket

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
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now activeagent.socket
sudo systemctl restart activeagent.service
```

The page is then `https://node.lan/`, and the passkey origin follows the socket's port (`https://node.lan`). These units are an example to adapt: the socket handover is tested with a socket passed as fd 3, not under systemd itself.

## The shape

```text
tablet  --- https --->  reverse proxy (TLS)  --- http, same host --->  agent on 127.0.0.1:5265
```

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
| `trustedProxies` | `[]` | Loopback addresses of your proxy. Only from these is `X-Forwarded-For` read. Any other address in the list stops the agent starting |
| `allowFrom` | `[]` | Optional, and the main control you have. When set, only these client addresses and ranges (`203.0.113.0/24`, `2001:db8::/32`) are answered. Any other connection is closed before anything is read |
| `maxConnections` | `1024` | Connections the agent holds at once, from all addresses together. More are closed at once |
| `maxConnectionsPerAddress` | `32` | Connections, and TLS handshakes in progress, held at once from one client address (an IPv6 client by its prefix, below). An address with a live passkey session may hold four times this. Loopback and a trusted proxy (it limits its own clients) are bounded by their pools instead |
| `reservedConnections` | `64` | Of `maxConnections`, places used only once the rest are full, and only by the exact address of a live passkey session (at most `maxConnectionsPerAddress` each), so a flood from elsewhere cannot keep a signed-in owner out. An address stops counting as signed in when its session ends: sign out, idle, 8 hours, or the owner removed |
| `localConnections` | `32` | Of `maxConnections`, places used only once the rest are full, and only by loopback (an SSH tunnel) and trusted proxies; nothing else can take them |
| `ipv6PrefixBits` | `64` | An IPv6 client is counted by this prefix for the connection and sign-in limits, because one site usually holds a whole /64 and can use any address in it. IPv4 is counted by the whole address, and an IPv4-mapped IPv6 address as IPv4 |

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

## Why there is no third-party relay

The dashboard reaches a node directly: your device, then your own proxy, then the agent. No VPN provider, tunnel service or relay sits between the owner and the node, and the dashboard has no setting for one. This is a deliberate choice.

- The only outside party left is the one that issues your TLS certificate, if any: with the agent's self-signed certificate there is none. With an ACME service such as Let's Encrypt, the authority sees your host name. A certificate you supply, or a private authority installed on each owner's device, avoids that.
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
