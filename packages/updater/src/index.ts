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
import { Catalog, signCatalog, verifyCatalog, availableUpdate } from "./catalog";
import { loadUpdaterConfig, updaterStartRefusal } from "./config";
import { Updater } from "./machine";
import { PasskeyStore } from "@activeledger/activeagent";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { UpdaterServer } from "./server";

const USAGE = `activeupdate: installs signed releases the node's owners approved

  activeupdate [start] [--config /etc/activeledger/update.json]
  activeupdate approver-add --passkeys <the agent's passkey copy> --credential <credential id> [--label <name>]
  activeupdate clear-halt [--config ...]   (on the host, after checking the node: lets a halted updater take runs again)
  activeupdate clear-clock [--config ...]  (on the host, after the clock was set right from a time ahead: lowers the stored clock marks to now)
  activeupdate catalog-sign --catalog <catalog.json> --key <ed25519 private key PEM file> --signer <id> [--out <file>]
  activeupdate catalog-verify --catalog <catalog.json> [--config ...] [--signers <signers.json>] [--threshold n]

The updater runs as the node user (never root), from a config owned by root.
catalog-sign reads the private key from the file named and neither stores nor prints it.`;

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const main = async (args: string[]): Promise<number> => {
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  switch (command) {
    case "help":
      console.log(USAGE);
      return 0;
    case "approver-add": {
      // Prints the pin for one credential; the host operator adds it to approvals.approvers in the root-owned config
      if (process.geteuid?.() === 0) {
        console.error("approver-add must not run as root; run it as the node user");
        return 2;
      }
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
      console.error(`Check the public key hash ${pin.publicKeyHash} against the owner's device, then add this line to approvals.approvers in the updater config.`);
      return 0;
    }
    case "catalog-sign": {
      const file = flag(args, "catalog");
      const key = flag(args, "key");
      const signer = flag(args, "signer");
      if (!file || !key || !signer) {
        console.error(USAGE);
        return 2;
      }
      const catalog: Catalog = JSON.parse(fs.readFileSync(file, "utf8"));
      const signed = signCatalog({ ...catalog, signatures: catalog.signatures ?? [] }, signer, fs.readFileSync(key, "utf8"));
      const out = flag(args, "out") ?? file;
      fs.writeFileSync(out, JSON.stringify(signed, null, 2) + "\n");
      console.log(`signed by ${signer}: ${signed.signatures.length} signature(s) in ${out}`);
      return 0;
    }
    case "clear-halt": {
      const config = loadUpdaterConfig(flag(args, "config") ?? "/etc/activeledger/update.json");
      const file = path.join(config.stateDir, "halted.json");
      if (!fs.existsSync(file)) {
        console.log("the updater is not halted");
        return 0;
      }
      const halted = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.rmSync(file);
      console.log(`cleared: run ${halted.runId} halted at ${halted.at} (${halted.code})`);
      return 0;
    }
    case "clear-clock": {
      const config = loadUpdaterConfig(flag(args, "config") ?? "/etc/activeledger/update.json");
      for (const name of ["nonces.json", "revoked.json", "first-seen.json"]) {
        const file = path.join(config.stateDir, name);
        if (!fs.existsSync(file)) continue;
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        raw.wallHwm = Date.now();
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(raw), { mode: 0o600 });
        fs.renameSync(tmp, file);
      }
      console.log("the stored clock marks are now the current time; nonces are kept as before");
      return 0;
    }
    case "catalog-verify": {
      const file = flag(args, "catalog");
      if (!file) {
        console.error(USAGE);
        return 2;
      }
      let signers;
      let threshold: number;
      let target: string | undefined;
      if (flag(args, "signers")) {
        signers = JSON.parse(fs.readFileSync(flag(args, "signers")!, "utf8"));
        threshold = Number(flag(args, "threshold") ?? 1);
      } else {
        const config = loadUpdaterConfig(flag(args, "config") ?? "/etc/activeledger/update.json");
        signers = config.catalog.signers;
        threshold = Number(flag(args, "threshold") ?? config.catalog.threshold);
        target = config.target;
      }
      try {
        const v = verifyCatalog(JSON.parse(fs.readFileSync(file, "utf8")), { signers, threshold, now: Date.now() });
        console.log(JSON.stringify({ ok: true, sequence: v.catalog.sequence, hash: v.hash, signers: v.signers, expiresAt: v.catalog.expiresAt, entries: v.catalog.entries.length }));
        if (target) {
          for (const component of new Set(v.catalog.entries.map((e) => e.component))) {
            const a = availableUpdate(v.catalog, { component, target });
            console.log(`${component}: ${a.entry ? `${a.entry.version} for ${target}` : "none for this target"}`);
          }
        }
        return 0;
      } catch (e: any) {
        console.log(JSON.stringify({ ok: false, code: e?.code ?? "INTERNAL", error: String(e?.message ?? e) }));
        return 1;
      }
    }
    case "start": {
      const config = loadUpdaterConfig(flag(args, "config") ?? "/etc/activeledger/update.json");
      if (!config.enabled) {
        console.error('activeupdate is off. Set "enabled": true in its config file to start it.');
        return 2;
      }
      const refusal = updaterStartRefusal(config);
      if (refusal) {
        console.error(refusal);
        return 2;
      }
      const updater = new Updater(config);
      updater.resume();
      const server = new UpdaterServer(config, updater);
      const where = await server.listen();
      console.log(`activeupdate listening on ${where}`);
      process.on("unhandledRejection", (e: any) => console.error(`unhandled rejection: ${String(e?.stack ?? e?.message ?? e).slice(0, 2000)}`));
      const stop = () => server.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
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
