# Reaching it from another device

How to open the dashboard from a tablet or phone without an SSH tunnel: put a reverse proxy with TLS in front of the agent.

!!! warning "Next release, and not yet for the open internet"
    The proxy settings (`trustedProxies`, `allowFrom`) and passkeys arrive with the next release. 5.14.0 is reached through an SSH tunnel only: see [Turn it on](enable.md#5-reach-the-page-with-an-ssh-tunnel).

    The sign-in code has not had its own independent security review yet. Until it has, keep the proxy on a private network (a VPN or a company network), restrict it with `allowFrom`, or keep using the tunnel. The setup below is the one that review will cover.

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
| `allowFrom` | `[]` | Optional. When set, only these client addresses and ranges (`203.0.113.0/24`, `2001:db8::/32`) are answered. Any other connection is closed before anything is read |

### Trusted proxies

Sign-in limits, the audit log and the "new address" mark all use the client's address. When the connection comes from one of `trustedProxies`, the agent takes the right-most `X-Forwarded-For` entry that is not itself a trusted proxy. From anywhere else, the header is ignored.

So your proxy must **replace** a client-sent `X-Forwarded-For`, not append to it blindly. In nginx that is `proxy_set_header X-Forwarded-For $remote_addr`. Caddy does it by default.

### An allow list

`allowFrom` is the cheapest second lock: a tablet that is not on your office's range, or your VPN's, never reaches the sign-in page. It is not a replacement for passkeys. Leave it empty if people sign in from changing addresses.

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

- The only outside party left is the one that issues your TLS certificate. With an ACME service such as Let's Encrypt, the authority sees your host name. A certificate you supply, or a private authority installed on each owner's device, avoids that.
- A relay run by the network's own operators remains a possible later option. It is not part of this version.
- If you need to be reachable from outside a company network, a VPN you run yourself is a good place to start, with `allowFrom` set to its range.

## What to expose, and what never to

| Expose | Never expose |
|---|---|
| The reverse proxy on 443, in front of the agent | The agent's own port 5265, directly |
| | The node's API port, 5260 (apart from the way you already expose the network's own endpoints) |
| | The store's port, 5259, and its explorer. It has no login |
| | The updater's socket or port 5266 |
| | `owner/`, `agent/`, `.identity`, `config.json` |

Only the agent's page and its `/o/*` routes go through the proxy. Do not add a path to the node or the store on the same proxy.
