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
import * as net from "net";
import * as path from "path";

/**
 * The agent's own settings, from `agent/config.json` next to the node. The
 * agent never reads the node's config.json: what it needs from there comes
 * through the public config file the node writes (see publicconfig.ts).
 */
export interface AgentConfig {
  /** Off unless set: the agent refuses to start without it */
  enabled: boolean;
  /** Address to listen on. Loopback unless allowPrivateBind is set */
  host: string;
  port: number;
  /** Allow `host` to be a private (RFC 1918, CGNAT or ULA) address */
  allowPrivateBind: boolean;
  /** Extra Host header values to answer, such as a tunnel's name */
  allowHosts: string[];
  /** The node's working folder: .PID, .STATS and the public config are read from here */
  nodeDir: string;
  /** The node API, on loopback */
  node: string;
  /** Written by the node when `dashboard.enabled` is set */
  publicConfig: string;
  /** Pinned owner keys */
  owners: string;
  /** Append-only, hash-chained */
  audit: string;
  /** A log file the supervisor writes the node's output to (optional) */
  log?: string;
  /** How much of the end of the log file a summary reads */
  logTailBytes: number;
  /** How long a signed request stays valid, seconds */
  windowSeconds: number;
}

export const AGENT_DEFAULTS: AgentConfig = {
  enabled: false,
  host: "127.0.0.1",
  port: 5265,
  allowPrivateBind: false,
  allowHosts: [],
  nodeDir: ".",
  node: "http://127.0.0.1:5260",
  publicConfig: "owner/config.public.json",
  owners: "agent/owners.json",
  audit: "agent/audit.jsonl",
  logTailBytes: 256 * 1024,
  windowSeconds: 60,
};

/** Reads the agent config. A missing file gives the defaults, which are off */
export const loadAgentConfig = (file: string): AgentConfig => {
  let raw: any = {};
  if (fs.existsSync(file)) {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  const config: AgentConfig = { ...AGENT_DEFAULTS, ...raw };
  config.enabled = raw.enabled === true;
  config.allowPrivateBind = raw.allowPrivateBind === true;
  return config;
};

/** A path in the config, relative to the node folder */
export const nodePath = (config: AgentConfig, file: string): string =>
  path.resolve(config.nodeDir, file);

export const isLoopbackAddress = (host: string): boolean => {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1" || (net.isIPv4(h) && h.startsWith("127."));
};

/** RFC 1918, CGNAT (100.64/10, used by VPNs) and IPv6 unique local addresses */
export const isPrivateAddress = (host: string): boolean => {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return net.isIPv6(h) && /^f[cd][0-9a-f]{2}:/.test(h);
};

/**
 * Where the agent may listen: loopback, or a private address when the
 * config says so. Never every interface. Returns the reason it may not.
 */
export const bindRefusal = (config: Pick<AgentConfig, "host" | "allowPrivateBind">): string | undefined => {
  const host = String(config.host ?? "");
  if (isLoopbackAddress(host)) return undefined;
  if (!config.allowPrivateBind) {
    return `host ${host} is not loopback; set allowPrivateBind to listen on a private address`;
  }
  if (!isPrivateAddress(host)) {
    return `host ${host} is not a private address`;
  }
  return undefined;
};

/** The node API must be on this machine */
export const nodeRefusal = (config: Pick<AgentConfig, "node">): string | undefined => {
  try {
    const url = new URL(config.node);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "node must be http or https";
    if (!isLoopbackAddress(url.hostname)) return "node must be a loopback address";
    if (url.username || url.password) return "node must not carry credentials";
    return undefined;
  } catch {
    return "node is not a URL";
  }
};
