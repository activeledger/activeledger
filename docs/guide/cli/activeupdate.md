# The activeupdate command

`activeupdate` installs the node releases that the node's owners approved, and switches back if a new release does not come up. It runs as the node's user, never as root, from a config owned by root. See [Updates](../dashboard/updates.md) for how it works and every config key.

It needs Node.js 24 or later. Install it as root, with `npm install -g @activeledger/activeupdate`, so the updater cannot change its own program; it then runs as the node's user.

!!! warning "Next release"
    `activeupdate` is not in 5.14.0.

## Commands

```text
activeupdate [start] [--config /etc/activeledger/update.json]
activeupdate approver-add --passkeys <the agent's passkey copy> --credential <credential id> [--label <name>]
activeupdate clear-halt [--config ...]
activeupdate clear-clock [--config ...]
activeupdate catalog-sign --catalog <catalog.json> --key <ed25519 private key PEM file> --signer <id> [--out <file>]
activeupdate catalog-verify --catalog <catalog.json> [--config ...] [--signers <signers.json>] [--threshold n]
activeupdate help
```

`--config` defaults to `/etc/activeledger/update.json`.

### start

Runs the updater and listens on its socket. It prints the reason and exits 2 if it is not enabled (`activeupdate is off. Set "enabled": true in its config file to start it.`), if it runs as root, or if its config or trusted files are unsafe. See [The updater will not start](../dashboard/troubleshooting.md#the-updater-will-not-start).

### approver-add

Prints the pin for one passkey, so the host operator can add it to `approvals.approvers` in the root-owned config. Run as the node's user. Not as root.

```bash
sudo -u activeledger activeupdate approver-add \
  --passkeys /var/lib/activeledger/node/agent-share/passkeys.json \
  --credential <credential id>
```

```json
{"label":"alice","keyHash":"<64 hex>","credentialId":"<id>","publicKeyHash":"<64 hex>"}
```

It prints a reminder to check the public key hash against the owner's device. `--label` overrides the owner's label. Exit 1 if the credential is not in the file. See [Pin who may approve](../dashboard/updates.md#pin-who-may-approve).

### clear-halt

Lets a halted updater take runs again. Run it on the host, after you have checked the node, as the node's user (not root) and the owner of the updater's state folder.

```text
cleared: run <id> halted at <time> (<code>)
```

It prints `the updater is not halted` when there is nothing to clear.

### clear-clock

Lowers the updater's stored clock marks to now, after the host's clock ran ahead and was set right. Until you run it, or real time passes the highest time the updater saw, approvals are refused with `CLOCK`. It does not forget used approvals.

```text
the stored clock marks are now the current time; nonces are kept as before
```

### catalog-sign

Adds one signature to a catalog, for the release holder. The private key is read from the file you name and is neither stored nor printed. One Ed25519 signature covers the whole catalog without its `signatures` field.

| Flag | What it does |
|---|---|
| `--catalog <file>` | The catalog JSON. Required |
| `--key <file>` | The signer's Ed25519 private key, as a PEM file. Required |
| `--signer <id>` | The signer's id, which the updater's config pins. Required |
| `--out <file>` | Write the signed catalog here instead of over `--catalog` |

```text
signed by r1: 1 signature(s) in catalog.json
```

### catalog-verify

Checks a catalog's signatures, expiry and shape, and prints the result as JSON. Exit 0 when it is valid, 1 when it is not.

| Flag | What it does |
|---|---|
| `--catalog <file>` | The catalog JSON. Required |
| `--config <file>` | Take the signers and threshold from the updater's config, and also list what the catalog offers for the config's `target` |
| `--signers <file>` | Use a list of `{id, publicPem}` instead of the config |
| `--threshold <n>` | How many signers must have signed. 1 with `--signers`, or the config's value |

```json
{"ok":true,"sequence":1,"hash":"ed5fc107...","signers":["r1"],"expiresAt":"2027-12-28T09:00:00Z","entries":1}
```

```json
{"ok":false,"code":"THRESHOLD","error":"the catalog has 1 valid signatures; 2 are required"}
```
