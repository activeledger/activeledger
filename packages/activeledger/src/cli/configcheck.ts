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

import * as crypto from "crypto";
import * as net from "net";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveChain, ContractScope, HybridConfig } from "@activeledger/activeoptions";

export interface PublicKeyEntry {
  type: string;
  public: string;
}

export interface NeighbourEntry {
  identity: PublicKeyEntry;
  attest?: PublicKeyEntry;
  host: string;
  port: string | number;
}

export interface ConfigCheck {
  /** The node would not start, or not work, with these */
  errors: string[];
  warnings: string[];
}

export const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

/** An entry node can hold a transaction for over a minute (waiting for a lock, resending it), so less than this is too little */
const LOW_CLOCK_DRIFT_MS = 120_000;
/** Clocks kept by NTP are never this far apart */
const HIGH_CLOCK_DRIFT_MS = 900_000;

/** A dotted IPv4 address. The node cannot use a name or IPv6 for a neighbour yet */
export const isIPv4 = (host: unknown): host is string => typeof host === "string" && net.isIPv4(host);

/** The node also uses port-1 (its store) and port+1 (the stream between nodes) */
export const nodePort = (port: unknown): number | undefined => {
  if (typeof port !== "number" && !(typeof port === "string" && /^[1-9]\d{0,4}$/.test(port))) return undefined;
  const n = Number(port);
  return Number.isInteger(n) && n >= 2 && n <= 65534 ? n : undefined;
};

/**
 * Reads a public key as the node will, in one spelling: RSA and Ed25519 as
 * trimmed SPKI PEM, so every node writes the same text for the same key.
 *
 * @throws Error saying what is wrong with the key (never the key itself)
 */
export const readPublicKey = (key: unknown): PublicKeyEntry => {
  if (!isObject(key) || typeof key.type !== "string" || typeof key.public !== "string" || !key.public.trim()) {
    throw new Error("a key needs a type and a public key");
  }
  const text = key.public.trim();
  if (/PRIVATE/.test(text)) throw new Error("this is a private key: use the public one, and keep that key to its node");
  if ((key.type === "rsa" || key.type === "ed25519") && !text.startsWith("0x")) {
    let parsed: crypto.KeyObject;
    try {
      parsed = crypto.createPublicKey({ key: text, format: "pem" });
    } catch {
      throw new Error("the public key cannot be read (PEM is expected)");
    }
    if (parsed.asymmetricKeyType !== key.type) throw new Error(`the key is ${parsed.asymmetricKeyType}, not ${key.type}`);
    return { type: key.type, public: String(parsed.export({ type: "spki", format: "pem" })).trim() };
  }
  let handler: ActiveCrypto.KeyHandler | undefined;
  try {
    handler = (new ActiveCrypto.KeyPair(key.type, text) as any).handler;
  } catch {
    throw new Error(`the ${key.type.slice(0, 32)} public key cannot be read`);
  }
  if (handler?.prv.pkcs8pem) throw new Error("this is a private key: use the public one, and keep that key to its node");
  return { type: key.type, public: text };
};

/** The key hash the dashboard shows and other owners compare */
export const fingerprint = (key: PublicKeyEntry): string => ActiveCrypto.keyHash(key.public);

/** The least number of yes votes that reaches the percentage, counted as the vote check counts it */
export const votesNeeded = (nodes: number, percent: number): number => {
  for (let votes = 1; votes < nodes; votes++) if ((votes / nodes) * 100 >= percent) return votes;
  return nodes;
};

/**
 * Everything that can be said about a node's config without starting it.
 * Used by `check-config` and by the `config` commands, before anything is
 * written. `own` is this node's public key, when the identity is at hand.
 */
export const validateConfig = (config: unknown, own?: string): ConfigCheck => {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObject(config)) return { errors: ["it is not a JSON object"], warnings };

  const missing = ["host", "db"].filter((k) => config[k] === undefined);
  if (missing.length) errors.push(`missing ${missing.join(", ")}`);

  const address = /^(.+):(\d+)$/.exec(String(config.host ?? ""));
  if (config.host !== undefined) {
    if (!address || nodePort(address[2]) === undefined) errors.push("host must be <address>:<port>, with a port from 2 to 65534");
    else if (!isIPv4(address[1])) warnings.push(`host ${address[1]} is not an IPv4 address, so other nodes may not recognise this one`);
  }
  if (config.db !== undefined && !isObject(config.db)) errors.push("db must be an object");

  try {
    ActiveChain.fromConfig(config);
  } catch (e: any) {
    errors.push(e.message);
  }
  if (HybridConfig.isSection(config.hybrid)) {
    const wrong = HybridConfig.validate(config.hybrid);
    if (wrong) errors.push(wrong);
  }

  const namespaces = isObject(config.security) && isObject(config.security.namespace) ? config.security.namespace : {};
  for (const name of Object.keys(namespaces)) {
    if (name !== name.toLowerCase()) {
      for (const setting of ["std", "external"])
        if (namespaces[name]?.[setting] !== undefined) warnings.push(`security.namespace.${name}.${setting} is not read: write the namespace in lower case`);
    }
    const list = namespaces[name]?.allowHttp;
    if (list === undefined) continue;
    const setting = `security.namespace.${name}.allowHttp`;
    if (!Array.isArray(list)) warnings.push(`${setting} is not a list, so it allows nothing`);
    else for (const entry of list) {
      if (!ContractScope.plainEntry(entry)) warnings.push(`${setting}: ${JSON.stringify(entry)} is not <host> or <host>:<port>, so it allows nothing`);
    }
    if (name !== name.toLowerCase()) warnings.push(`${setting} is not read: write the namespace in lower case`);
  }

  if (isObject(config.security)) {
    const { transactionIdCheck: check, clockDriftMs: drift } = config.security;
    const from = ActiveCrypto.TransactionId.DERIVED_BUILD;
    if (check !== undefined && check !== "log" && check !== "enforce") {
      warnings.push(`security.transactionIdCheck is ${JSON.stringify(check)}, not "log" or "enforce", so it is read as "log"`);
    } else if (check === "enforce" && !(Number(config.build ?? 0) >= from)) {
      warnings.push(`security.transactionIdCheck "enforce" does nothing below build ${from}`);
    }
    if (drift !== undefined && !(typeof drift === "number" && drift > 0)) {
      warnings.push("security.clockDriftMs is not a number of milliseconds above 0, so the default is used");
    } else if (drift < LOW_CLOCK_DRIFT_MS) {
      warnings.push(`security.clockDriftMs is ${drift}: a transaction can wait longer than that on its entry node; use ${LOW_CLOCK_DRIFT_MS} or more`);
    } else if (drift > HIGH_CLOCK_DRIFT_MS) {
      warnings.push(`security.clockDriftMs is ${drift}, so the time of a transaction is hardly checked; use ${HIGH_CLOCK_DRIFT_MS} or less`);
    }
  }

  const few = config.tooFewNodesSeconds;
  const fewIsNumber = typeof few === "number" || (typeof few === "string" && !!few.trim());
  if (few !== undefined && few !== null && !(fewIsNumber && Number.isFinite(Number(few)) && Number(few) >= 0)) {
    warnings.push("tooFewNodesSeconds is not a number of seconds of 0 or more, so the default is used");
  }

  // Once asserted, the nodes and the vote percentage are on the ledger
  if (config.network) return { errors, warnings };

  const reached = config.consensus?.reached;
  if (typeof reached !== "number" || !(reached > 0 && reached <= 100)) errors.push("consensus.reached must be a percentage from 1 to 100");
  else if (reached <= 50) warnings.push(`consensus.reached is ${reached}: two halves of the network could decide differently; use 51 or more`);

  const list = config.neighbourhood;
  if (!Array.isArray(list) || !list.length) {
    errors.push("neighbourhood must list the nodes, this one included");
    return { errors, warnings };
  }
  const addresses = new Set<string>();
  const keys = new Map<string, string>();
  let self = 0;
  list.forEach((entry, i) => {
    if (!isObject(entry) || typeof entry.host !== "string" || !entry.host || nodePort(entry.port) === undefined) {
      errors.push(`neighbourhood entry ${i + 1} needs a host and a port from 2 to 65534`);
      return;
    }
    const at = `${entry.host}:${entry.port}`;
    if (!isIPv4(entry.host)) warnings.push(`node ${at} is not an IPv4 address, so it may not be recognised`);
    if (addresses.has(at)) errors.push(`node ${at} is listed twice`);
    addresses.add(at);
    let identity: PublicKeyEntry | undefined;
    try {
      identity = readPublicKey(entry.identity);
    } catch (e: any) {
      errors.push(`node ${at}: ${e.message}`);
    }
    if (entry.attest !== undefined) {
      try {
        readPublicKey(entry.attest);
      } catch (e: any) {
        errors.push(`node ${at}: attest: ${e.message}`);
      }
    }
    if (!identity) return;
    const other = keys.get(identity.public);
    if (other) errors.push(`nodes ${other} and ${at} have the same key`);
    keys.set(identity.public, at);
    if (at !== config.host) return;
    self++;
    if (own && identity.public !== own) errors.push(`this node's own entry (${at}) does not have the key in its identity file`);
  });
  // A remapped address may stand for this node, so only a plain list is held to it
  if (!self && address) {
    const text = `the neighbourhood has no usable entry for this node (${config.host})`;
    if (isObject(config.neighbourhoodRemap) && Object.keys(config.neighbourhoodRemap).length) warnings.push(text);
    else errors.push(text);
  }
  if (list.length === 1 && self) {
    warnings.push("this node lists only itself: it is a complete network of one and commits transactions alone");
  }
  return { errors, warnings };
};
