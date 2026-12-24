#!/usr/bin/env node

/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import * as fs from "fs";
import * as path from "path";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AgentConfig, loadAgentConfig, nodePath } from "./config";
import { addOwner, normalisePem } from "./auth";
import { AuditLog } from "./audit";
import { PasskeyStore, confirmOwner, resetClaim } from "./login";
import { AgentServer } from "./server";
import { X509Certificate } from "crypto";
import { localCaFiles, mobileconfig, rotateLocalCa, tlsInfo } from "./tls";
import { readPlainFile } from "./safefile";
import { agentVolatileLine } from "./storage";

const USAGE = `activeagent: read-only node agent for the node owner

  activeagent [start] [--config agent.json] [--skip-identity-check] [--skip-config-check] [--skip-group-check]
  activeagent key-hash <public key PEM file>
  activeagent owner-add --label <name> --pem <public key PEM file> [--type ed25519] [--node-dir <dir> | --owners <path>/owners.json]
  activeagent owner-confirm <label> [--key-hash <hash>] [--config ...]
  activeagent approver-pin --passkeys <the agent's passkey copy> --credential <credential id> [--label <name>]
  activeagent claim-reset [--config ...]
  activeagent audit-verify [--config ...]
  activeagent tls-info [--config ...]
  activeagent tls-ca-export [--format pem|der|mobileconfig] [--out <file>] [--config ...]
  activeagent tls-rotate-ca [--config ...]

The agent is off unless "enabled": true is set in its config file.
owner-add runs as the node user (sudo -u <node user>), never as root, and does not read the agent config.
owner-confirm runs as the agent's user (sudo -u al-agent), never as root: it marks an invited passkey owner as
another person, so its approvals count apart from the owner who invited it.`;

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const main = async (args: string[]): Promise<number> => {
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  const config = command === "owner-add" || command === "approver-pin" ? (undefined as unknown as AgentConfig) : loadAgentConfig(flag(args, "config") ?? "agent.json", {
    identity: args.includes("--skip-identity-check"),
    config: args.includes("--skip-config-check"),
    group: args.includes("--skip-group-check"),
  });

  switch (command) {
    case "help":
      console.log(USAGE);
      return 0;
    case "key-hash": {
      // A public key's hash, to compare with the one the page shows
      console.log(ActiveCrypto.keyHash(normalisePem(fs.readFileSync(args[1], "utf8"))));
      return 0;
    }
    case "owner-add": {
      const label = flag(args, "label");
      const pem = flag(args, "pem");
      if (!label || !pem) {
        console.error(USAGE);
        return 2;
      }
      if (process.geteuid?.() === 0) {
        console.error("owner-add must not run as root; run it as the node user: sudo -u <node user> activeagent owner-add ...");
        return 2;
      }
      // Never the agent config (the agent's user can be given it): the node folder is named here
      const owners = flag(args, "owners") ?? path.join(flag(args, "node-dir") ?? ".", "owner", "owners.json");
      if (path.basename(owners) !== "owners.json") {
        console.error("--owners must name a file called owners.json");
        return 2;
      }
      const owner = addOwner(owners, {
        label,
        type: flag(args, "type") ?? "ed25519",
        publicPem: fs.readFileSync(pem, "utf8"),
      });
      // The audit log is the agent's alone: it enters the new key at its next read of the owners file
      console.log(`pinned ${owner.label}: ${owner.keyHash}`);
      return 0;
    }
    case "owner-confirm": {
      const label = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
      if (!label) {
        console.error(USAGE);
        return 2;
      }
      if (process.geteuid?.() === 0) {
        console.error("owner-confirm must not run as root; run it as the agent's user: sudo -u al-agent activeagent owner-confirm ...");
        return 2;
      }
      const owner = confirmOwner(new PasskeyStore(nodePath(config, config.passkeys)), label, flag(args, "key-hash"), new Date());
      // The audit log is the agent's alone: it enters owner.confirm when it next reads the store
      console.log(`confirmed ${owner.label}: ${owner.keyHash} now counts as its own person for approvals`);
      return 0;
    }
    case "approver-pin": {
      // As the updater's approver-add: one credential at a time, and the host's administrator adds the line to the root-owned policy file
      const file = flag(args, "passkeys");
      const id = flag(args, "credential");
      if (!file || !id) {
        console.error(USAGE);
        return 2;
      }
      const store = new PasskeyStore(file);
      store.reload();
      const found = store.find(id);
      if (!found) {
        console.error(`no credential ${id} in ${file}`);
        return 1;
      }
      const pin = { label: flag(args, "label") ?? found.owner.label, keyHash: found.owner.keyHash, credentialId: found.credential.id, publicKeyHash: ActiveCrypto.keyHash(found.credential.publicPem) };
      console.log(JSON.stringify(pin));
      // Every approver in the policy file counts for a config change, so only owners who are shown the change belong there
      if (!["approve", "config"].every((r) => (found.owner.roles as string[]).includes(r))) console.error("Warning: this owner does not have both the approve and config roles, so the dashboard does not show them the changes. Pin only owners with both.");
      if (found.owner.credentials.length > 1) console.error(`Warning: this owner has ${found.owner.credentials.length} passkeys. Pin only those the owner says are theirs.`);
      if (pin.publicKeyHash !== pin.keyHash) console.error("Warning: this passkey is not the one the owner signed up with (publicKeyHash differs from keyHash). Ask the owner whether they added it.");
      console.error(
        `This was read from a file the agent writes. Before you pin it, confirm with the owner, not through this dashboard, the credential id ${pin.credentialId} and the public key hash ${pin.publicKeyHash}. ` +
          "Then add the line to approvals.approvers in /etc/activeledger/config-policy.json, as root."
      );
      return 0;
    }
    case "claim-reset": {
      if (process.geteuid?.() === 0) {
        console.error("claim-reset must not run as root; run it as the agent's user: sudo -u al-agent activeagent claim-reset ...");
        return 2;
      }
      const { oldHash } = resetClaim(nodePath(config, config.passkeys), config.claimHash, new Date());
      // The audit log is the agent's alone: it enters claim.reset at its next start
      console.log(`claim reset: the claim secret with hash ${oldHash} is closed for good; the new claimHash opens the claim`);
      return 0;
    }
    case "audit-verify": {
      const { chain } = AuditLog.verify(nodePath(config, config.audit));
      console.log(JSON.stringify(chain));
      return chain.ok ? 0 : 1;
    }
    case "tls-info": {
      // The certificate only, never the key; nothing is made or changed
      for (const line of tlsInfo(config.tls, nodePath(config, config.tls.dir), config.port)) console.log(line);
      return 0;
    }
    case "tls-ca-export": {
      // The local CA's certificate: public. Never its key
      if (config.tls.mode !== "local-ca") {
        console.error(`tls-ca-export needs tls.mode "local-ca" (it is "${config.tls.mode}")`);
        return 2;
      }
      const format = flag(args, "format") ?? "pem";
      if (!["pem", "der", "mobileconfig"].includes(format)) {
        console.error("--format must be pem, der or mobileconfig");
        return 2;
      }
      const { caCertFile } = localCaFiles(nodePath(config, config.tls.dir));
      if (!fs.existsSync(caCertFile)) {
        console.error("no local CA yet: the agent makes it at its first start with tls on");
        return 1;
      }
      const caPem = readPlainFile(caCertFile);
      const data = format === "pem" ? Buffer.from(caPem) : format === "der" ? new X509Certificate(caPem).raw : Buffer.from(mobileconfig(caPem, config.tls.hostnames[0]));
      const out = flag(args, "out");
      if (!out) {
        process.stdout.write(data);
        return 0;
      }
      // A new file only: never over an existing file or through a link
      fs.writeFileSync(out, data, { mode: 0o644, flag: "wx" });
      console.error(`wrote ${out} (${format}); CA SHA-256 fingerprint ${new X509Certificate(caPem).fingerprint256}`);
      return 0;
    }
    case "tls-rotate-ca": {
      if (config.tls.mode !== "local-ca") {
        console.error(`tls-rotate-ca needs tls.mode "local-ca" (it is "${config.tls.mode}")`);
        return 2;
      }
      if (process.geteuid?.() === 0) {
        console.error("tls-rotate-ca must not run as root; run it as the agent's user: sudo -u al-agent activeagent tls-rotate-ca ...");
        return 2;
      }
      const { material } = rotateLocalCa(config.tls, nodePath(config, config.tls.dir));
      // The running agent takes it at SIGHUP or within the hour, and writes tls.ca to its audit log
      console.log(`new local CA, SHA-256 fingerprint ${material.ca!.fingerprint}; new certificate ${material.fingerprint}`);
      console.log("Reload the agent (systemctl kill -s HUP activeagent), then on every device remove the old CA of this node and trust the new one.");
      return 0;
    }
    case "start": {
      if (!config.enabled) {
        console.error('activeagent is off. Set "enabled": true in its config file to start it.');
        return 2;
      }
      const agent = new AgentServer(config);
      // A rejection no handler took (inside a request) is reported; the agent keeps serving
      process.on("unhandledRejection", (e: any) => console.error(`unhandled rejection: ${String(e?.stack ?? e?.message ?? e).slice(0, 2000)}`));
      await agent.listen();
      const chain = agent.startChain!;
      console.log(`audit chain ${chain.ok ? "intact" : `broken (${chain.breaks.length} breaks)`}, ${chain.count} entries`);
      console.log(agentVolatileLine(agent.volatileExposed(), agent.collect.storeAddress().mode));
      if (config.acceptSignatureV1) console.error("warning: acceptSignatureV1 is on; version 1 signatures are not bound to this agent and could be replayed to another");
      const tls = agent.tlsMaterial;
      if (tls) console.log(`tls ${tls.mode} certificate sha256 ${tls.fingerprint}, valid until ${tls.notAfter}`);
      if (tls?.ca) console.log(`tls local CA sha256 ${tls.ca.fingerprint}, valid until ${tls.ca.notAfter}, certificate ${tls.ca.certFile}: activeagent tls-info shows how to trust it on a device`);
      console.log(`activeagent listening on ${tls ? `https://${agent.listenAddress()}, passkeys for ${config.origins.join(" ") || "none"}` : agent.listenAddress()}`);
      const stop = () => agent.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      // The owner's certificate files are read again (renewed by certbot or another tool), or a rotated local CA taken
      process.on("SIGHUP", () => agent.checkTls(true));
      return -1;
    }
    default:
      console.error(USAGE);
      return 2;
  }
};

main(process.argv.slice(2))
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
export * from "./webauthn";
export * from "./windows";
export * from "./login";
export * from "./approve";
