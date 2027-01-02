/*
 * MIT License (MIT)
 * Copyright (c) 2026 Activeledger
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

import { AsyncLocalStorage } from "async_hooks";
import { ContractScope, StorageAccessError, IContractDestination, IContractTlsRule } from "@activeledger/activeutilities";
import { ActiveOptions } from "@activeledger/activeoptions";

/**
 * Egress block for contracts running on a hybrid.
 *
 * Contracts load modules with plain require() and run in this process, so
 * the block cannot rely on the contract: the network entry points of http,
 * https, net, tls, dgram and fetch are wrapped once, process wide, and throw
 * SupernodeOnly whenever they are called from inside a hybrid contract
 * execution. Everything else in the process (the hybrid's own API, feed and
 * mesh) is outside such an execution and is not affected.
 *
 * "Inside" is tracked with AsyncLocalStorage, so it follows the contract's
 * own promises and timers, and a library the contract calls that opens a
 * socket later is still caught at net.Socket.prototype.connect.
 *
 * A supernode's contracts run in a narrower mode (`storage`): everything stays
 * open except the node's own storage, which a contract must not reach. The
 * storage has no login, so a contract that connected to its port could read or
 * write any document, including another namespace's volatile data. That mode
 * blocks a connection to a port registered with ContractScope.protectPorts()
 * (whatever host name is used) and any unix socket, and leaves other network
 * use alone. ActiveRequest, which is the contract's HTTP toolkit and the
 * engine's own storage client, makes the same check itself.
 *
 * Nothing is wrapped until the first contract execution.
 */

export interface ISandboxContext {
  /** Called with what was blocked, before it is refused */
  onBlocked(what: string): void;
  /** "all" (default): block every network entry point. "storage": block only the node's storage */
  mode?: "all" | "storage";
  /** In "storage" mode: whether this contract's namespace may reach a destination the storage guard would refuse */
  allow?(destination: IContractDestination): boolean;
  /** In "storage" mode: custom databases are open without a list */
  customDatabases?: boolean;
  /** In "storage" mode: custom databases this namespace may use by name */
  databases?: string[];
  /** In "storage" mode: this machine's other ports are closed unless `allow` lists them */
  denyLocalhost?: boolean;
  limits?: { timeoutSeconds: number; maxResponseBytes: number };
  spent?: { bytes: number };
  inflight?: Set<() => void>;
  ended?: { value: boolean };
  /** In "storage" mode: the HTTP toolkit verifies the certificates of https destinations */
  verifyTls?: boolean;
}

/** Where an outgoing connection is headed: a host and port (and the path of an HTTP request), or a unix socket */
interface IDestination {
  host?: string;
  port?: number | string;
  path?: string;
  socket?: string;
  method?: string;
  body?: unknown;
}

export class SupernodeOnlyError extends Error {
  constructor(what: string) {
    super(`${what} is only available on a supernode`);
    this.name = "SupernodeOnly";
  }
}

// One store for the process, shared (by symbol) with ActiveRequest
const SCOPE = Symbol.for("activeledger.contractScope");
/**
 * Runs `run` as the node, not as the contract that is on the stack. For the
 * node's own work that a contract triggers (writing the event rows it raised):
 * the contract chooses the event's name and data, never where or how it is
 * stored. It lives here, with the scope's owner, and not on ContractScope,
 * which is in a package contract code can be handed.
 */
export function runAsNode<T>(run: () => T): T {
  return context.getStore() || tlsRule.getStore() ? runUnsandboxed(run) : run();
}

const context: AsyncLocalStorage<ISandboxContext> = ((globalThis as any)[SCOPE] ||=
  new AsyncLocalStorage<ISandboxContext>());
// The rule that holds a running contract's connections to TLS (ContractScope.requireTls).
// Apart from the scope above, as it applies whether or not the storage guard is on
const tlsRule: AsyncLocalStorage<IContractTlsRule> = ((globalThis as any)[Symbol.for("activeledger.contractTlsRule")] ||=
  new AsyncLocalStorage<IContractTlsRule>());
let installed = false;

/** What a call says of its destination: what was put in it and nothing else */
const destinationOf = (known: IDestination): IDestination => ({ __proto__: null, ...known }) as IDestination;

/** Host, port and path of a URL-like thing, with the scheme's default port */
const urlDestination = (value: unknown, fallback: number): IDestination => {
  try {
    const url = value instanceof URL ? value : new URL(String((value as any)?.url ?? value));
    return destinationOf({ host: url.hostname, port: url.port || (url.protocol === "https:" ? 443 : fallback), path: url.pathname + url.search });
  } catch {
    return destinationOf({});
  }
};

/** http.request(url | options, options?, cb?) and http.get */
const requestDestination = (defaultPort: number) => (args: unknown[]): IDestination => {
  const dest = destinationOf({});
  for (const arg of args) {
    if (typeof arg === "string" || arg instanceof URL) Object.assign(dest, urlDestination(arg, defaultPort));
    else if (arg && typeof arg === "object") {
      const options: any = arg;
      if (options.socketPath) dest.socket = String(options.socketPath);
      if (options.hostname || options.host) dest.host = String(options.hostname || options.host);
      if (options.port !== undefined) dest.port = options.port;
      else if (options.defaultPort !== undefined && dest.port === undefined) dest.port = options.defaultPort;
      if (typeof options.path === "string") dest.path = options.path;
      if (typeof options.method === "string") dest.method = options.method;
    }
  }
  if (dest.port === undefined && !dest.socket) dest.port = defaultPort;
  return dest;
};

/** net.connect / tls.connect / Socket.prototype.connect: (options) | (port, host) | (path) */
const connectDestination = (args: unknown[]): IDestination => {
  // net.connect hands Socket.prototype.connect its normalised [options, callback] as one array
  if (Array.isArray(args[0])) return connectDestination(args[0] as unknown[]);
  const first = args[0];
  if (first && typeof first === "object") {
    const options: any = first;
    return destinationOf({ host: options.host, port: options.port, socket: options.path });
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first)))
    return destinationOf({ port: first as any, host: typeof args[1] === "string" ? (args[1] as string) : undefined });
  if (typeof first === "string") return destinationOf({ socket: first });
  return destinationOf({});
};

/** fetch(url | Request) */
const fetchDestination = (args: unknown[]): IDestination => {
  const dest = urlDestination(args[0], 80);
  const init: any = args[1] && typeof args[1] === "object" ? args[1] : (args[0] as any);
  if (init && typeof init.method === "string") dest.method = init.method;
  if (init && typeof init.body === "string") dest.body = init.body;
  else if (init && init.body !== undefined && init.body !== null) dest.body = undefined, (dest as any).opaqueBody = true;
  return dest;
};

/**
 * Replace target[method] with a version that throws inside a contract
 * execution: always in "all" mode, and in "storage" mode only for a
 * destination that is the node's storage.
 */
/**
 * What a contract may pass to http, net, tls or fetch for them to be looked at:
 * strings, URLs, callbacks, and plain objects holding only the keys below with
 * plain values. The guard copies the arguments into fresh objects ONCE and both
 * checks and uses the copy, so nothing the contract controls (a getter, a Proxy, a
 * class, an agent, a custom connection, a dispatcher, a lookup) is read twice or
 * reaches the real call. Anything else is refused.
 */
const PLAIN_KEYS = new Set([
  "host", "hostname", "port", "path", "method", "headers", "protocol", "family", "timeout", "servername",
  "body", "redirect", "cache", "credentials", "mode", "referrer", "referrerPolicy", "integrity", "keepalive", "auth", "setHost",
]);
// The prototype of options that Node's own http and https code hands to net and tls. Up to Node 24 it
// is null; Node 26 gives them one object of its own, which is empty, frozen and inherits nothing, so
// options made on it read as options made on null do. Taken now, and only an object that is all of that
const NODE_OPTIONS_PROTO: object | null = (() => {
  const proto = Object.getPrototypeOf(new (require("http").Agent)().options);
  return proto && Object.isFrozen(proto) && Reflect.ownKeys(proto).length === 0 && Object.getPrototypeOf(proto) === null ? proto : null;
})();
const isPlain = (v: unknown) => v === null || ["string", "number", "boolean", "undefined"].includes(typeof v);
// Options of a request that Node reads and a contract does not set. In a copy each is its own, set or not
const UNSET_OPTIONS = [
  "agent", "_defaultAgent", "createConnection", "lookup", "hints", "socketPath", "socket", "fd", "handle", "localAddress", "localPort",
  "autoSelectFamily", "autoSelectFamilyAttemptTimeout", "secureContext", "secureProtocol", "secureOptions", "minVersion", "maxVersion", "ca",
  "cert", "key", "pfx", "passphrase", "crl", "sigalgs", "ecdhCurve", "dhparam", "honorCipherOrder", "session", "sessionIdContext",
  "sessionTimeout", "ticketKeys", "requestCert", "requestOCSP", "enableTrace", "ALPNProtocols", "ALPNCallback", "SNICallback", "pskCallback",
  "clientCertEngine", "privateKeyEngine", "privateKeyIdentifier", "allowPartialTrustChain", "insecureHTTPParser", "maxHeaderSize",
  "highWaterMark", "joinDuplicateHeaders", "uniqueHeaders", "setDefaultHeaders", "onread", "signal", "defaultPort",
];
const REQUEST_OPTIONS = [...PLAIN_KEYS, ...UNSET_OPTIONS];

/** The copied arguments with every option of the request its own, so that Node reads the copy and nothing inherited */
const ownOptions = (args: unknown[], what: string): unknown[] => {
  if (what === "fetch") {
    // fetch makes its own object of these, so each has a value: what fetch takes where there is none
    const init: any = args[1] === undefined || args[1] === null ? Object.create(null) : args[1];
    if (typeof init !== "object") return args;
    init.method ??= "GET";
    init.body ??= null;
    init.headers ??= Object.create(null);
    init.redirect ??= "follow";
    init.signal ??= null;
    init.dispatcher = (globalThis as any)[Symbol.for("undici.globalDispatcher.1")];
    return [args[0], init];
  }
  const [first] = args;
  let options: any = first;
  let result = args;
  // What the URL sets is left to it
  const byUrl = new Set<string>();
  if (typeof first === "string" || first instanceof URL) {
    const given = !!args[1] && typeof args[1] === "object";
    options = given ? args[1] : Object.create(null);
    result = [first, options, ...args.slice(given || args[1] === undefined || args[1] === null ? 2 : 1)];
    let url: URL;
    try {
      url = new URL(String(first));
    } catch {
      return args; // refused by the call itself
    }
    for (const key of ["protocol", "hostname", "path"]) byUrl.add(key);
    if (url.port) byUrl.add("port");
    if (url.username || url.password) byUrl.add("auth");
  }
  if (!options || typeof options !== "object") return result;
  for (const key of REQUEST_OPTIONS)
    if (!byUrl.has(key) && !Object.prototype.hasOwnProperty.call(options, key)) options[key] = undefined;
  return result;
};

const snapshotArgs = (args: unknown[], what: string): unknown[] =>
  ownOptions(args.map((arg, position) => {
    // fetch takes anything as text: read once
    if (typeof arg === "function" && what === "fetch" && position === 0) return String(arg);
    if (arg === null || arg === undefined || typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean" || typeof arg === "function") return arg;
    if (arg instanceof URL) return new URL(arg.href);
    if (!arg || typeof arg !== "object" || require("util").types.isProxy(arg)) throw new StorageAccessError("An argument that is not plain data");
    if (Array.isArray(arg) || ArrayBuffer.isView(arg)) throw new StorageAccessError("An argument that is not plain data");
    const proto = Object.getPrototypeOf(arg);
    if (proto !== Object.prototype && proto !== null) throw new StorageAccessError("An argument that is not plain data");
    const copy: any = Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(arg)) as Array<[string, any]>) {
      if (descriptor.get || descriptor.set || !PLAIN_KEYS.has(key)) throw new StorageAccessError(`The option ${key}`);
      const value = descriptor.value;
      if (key === "headers" && value && typeof value === "object" && !Array.isArray(value) && !require("util").types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype) {
        const headers: any = Object.create(null);
        for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(value)) as Array<[string, any]>) {
          if (d.get || d.set) throw new StorageAccessError("A header that is not plain data");
          headers[name] = Array.isArray(d.value) ? d.value.map(String) : String(d.value);
        }
        copy.headers = headers;
      } else if (isPlain(value)) {
        copy[key] = value;
      } else {
        throw new StorageAccessError(`The option ${key}`);
      }
    }
    return copy;
  }), what);

// What Node reads of a request's options that a contract may set, for http and https and for fetch
const HTTP_KEYS = ["host", "hostname", "port", "defaultPort", "path", "method", "headers", "protocol", "family", "timeout", "servername", "auth", "setHost", "signal"];
const FETCH_KEYS = ["method", "headers", "body", "redirect", "cache", "credentials", "mode", "referrer", "referrerPolicy", "integrity", "keepalive", "signal"];
// What it may not: how the connection is made, how the other side is verified, and how the answer is read
const REQUEST_REFUSED = new Set([
  ...UNSET_OPTIONS.filter((key) => !["createConnection", "signal", "defaultPort"].includes(key)),
  "dispatcher", "rejectUnauthorized", "ciphers", "checkServerIdentity", "minDHSize",
]);

// Taken now, before a contract could replace them
const { urlToHttpOptions } = require("url");
const signalOf: (signal: unknown) => AbortSignal = (() => {
  const any = AbortSignal.any.bind(AbortSignal), proto = AbortSignal.prototype;
  return (signal: any) => {
    // One of Node's own, with nothing of its own that is code: Node follows it without calling it
    const own: any = signal && typeof signal === "object" && !require("util").types.isProxy(signal) && Object.getPrototypeOf(signal) === proto
      ? Object.getOwnPropertyDescriptors(signal) : undefined;
    if (!own || Reflect.ownKeys(own).some((key) => own[key].get || own[key].set)) throw new StorageAccessError("A signal that is not an AbortSignal");
    try {
      return any([signal]);
    } catch {
      throw new StorageAccessError("A signal that is not an AbortSignal");
    }
  };
})();
// A Request passes an abort on to its signal only while the Request itself is held: held for as long as the copied signal is
const holdRequest: (signal: AbortSignal, request: object) => unknown = WeakMap.prototype.set.bind(new WeakMap());
const HEADERS_EACH = Headers.prototype.forEach;
const REQUEST_GETTERS: Array<[string, () => unknown]> = ["url", "body", ...FETCH_KEYS.filter((key) => key !== "body")].map((key) => [
  key,
  Object.getOwnPropertyDescriptor(Request.prototype, key)!.get!,
]);

/** Headers as an object of strings: from a plain object, or for fetch a Headers of Node's */
const plainHeaders = (value: any, what: string): any => {
  const refused = () => new StorageAccessError("A header that is not plain data");
  if (!value || typeof value !== "object" || Array.isArray(value) || require("util").types.isProxy(value)) throw new StorageAccessError("The option headers");
  const headers: any = Object.create(null);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (what !== "fetch") throw new StorageAccessError("The option headers");
    try {
      HEADERS_EACH.call(value, (text: string, name: string) => { headers[name] = text; });
    } catch {
      throw new StorageAccessError("The option headers");
    }
    return headers;
  }
  const own: any = Object.getOwnPropertyDescriptors(value);
  for (const name of Object.keys(own)) {
    if (own[name].get || own[name].set) throw refused();
    const given = own[name].value;
    if (!Array.isArray(given)) {
      headers[name] = String(given);
      continue;
    }
    if (require("util").types.isProxy(given)) throw refused();
    const list: string[] = [];
    for (let i = 0; i < given.length; i++) {
      const d = Object.getOwnPropertyDescriptor(given, i);
      if (d?.get || d?.set) throw refused();
      list.push(String(d?.value));
    }
    headers[name] = list;
  }
  return headers;
};

/** The options of a request put into copy: known ones as plain data. Any other is left out, or refused if it is one of REQUEST_REFUSED */
const copyOptions = (copy: any, options: unknown, keys: string[], what: string): void => {
  if (options === null || options === undefined) return;
  if (typeof options !== "object" || require("util").types.isProxy(options)) throw new StorageAccessError("An argument that is not plain data");
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) throw new StorageAccessError("An argument that is not plain data");
  const own: any = Object.getOwnPropertyDescriptors(options);
  for (const key of Object.keys(own)) {
    if (own[key].get || own[key].set) throw new StorageAccessError(`The option ${key}`);
    const value = own[key].value;
    // Set to nothing it still goes over the same option of the URL, as Node does it
    if (keys.includes(key)) {
      if (value !== undefined && value !== null && key === "headers") copy.headers = plainHeaders(value, what);
      else if (value !== undefined && value !== null && key === "signal") copy.signal = signalOf(value);
      else if (isPlain(value)) copy[key] = value;
      else throw new StorageAccessError(`The option ${key}`);
    } else if (REQUEST_REFUSED.has(key) && value !== undefined && value !== null && !(what === "fetch" && key === "agent")) {
      // fetch has no agent: Node does not read one there
      throw new StorageAccessError(`The option ${key}`);
    }
  }
};

/**
 * snapshotArgs from the build of the TLS rule. One copy of a request's options
 * is checked and used, and holds only what Node reads and a contract may set.
 * An option Node does not know (a package's own) is left out, and so is
 * createConnection: the node makes the connection.
 */
const requestArgs = (args: unknown[], what: string): unknown[] => {
  if (what === "fetch") {
    const copy: any = Object.create(null);
    let target: any = args[0];
    if (typeof target === "function") throw new StorageAccessError("An argument that is not plain data");
    if (target instanceof URL) target = new URL(target.href).href;
    else if (target && typeof target === "object") {
      // A Request: read with Node's own getters. A body in it is a stream, which cannot be looked at
      const request: any = Object.create(null);
      try {
        if (require("util").types.isProxy(target)) throw target;
        for (const [key, get] of REQUEST_GETTERS) request[key] = get.call(target);
      } catch {
        throw new StorageAccessError("An argument that is not plain data");
      }
      if (request.body !== null || typeof request.url !== "string") throw new StorageAccessError("A Request with a body");
      target = request.url;
      delete request.url;
      copyOptions(copy, request, FETCH_KEYS, what);
      if (copy.signal) holdRequest(copy.signal, args[0] as object);
    }
    copyOptions(copy, args[1], FETCH_KEYS, what);
    return ownOptions([target, copy], what);
  }
  const copy: any = Object.create(null);
  for (const key of REQUEST_OPTIONS) copy[key] = undefined;
  let [first, options, callback] = args as any[];
  if (typeof first === "string" || first instanceof URL) {
    const url = urlToHttpOptions(new URL(typeof first === "string" ? first : first.href));
    for (const key of ["protocol", "hostname", "port", "path", "auth"]) copy[key] = url[key];
    if (typeof options === "function") (callback = options), (options = undefined);
  } else {
    callback = options;
    options = first;
  }
  copyOptions(copy, options, HTTP_KEYS, what);
  // As Node reads it: a port that is not set is the default one
  copy.port = copy.port || copy.defaultPort || undefined;
  return typeof callback === "function" ? [copy, callback] : [copy];
};

/**
 * For net and tls, whose own code passes normalised argument arrays between its
 * methods: no copying, but nothing a contract could change between reads (a
 * Proxy, a getter, a class instance) is accepted.
 */
// Options that change how a connection is made (resolver, socket, agent): never a contract's to set
const REFUSED_OPTIONS = new Set(["lookup", "createConnection", "agent", "socket", "socketPath", "fd", "handle", "dispatcher", "setHost", "secureContext", "checkServerIdentity"]);

// Node's own https agent passes tls.checkServerIdentity to every TLS connection, so only that
// function is let through (taken now, before a contract could replace it); a custom one is refused
const BUILTIN_CHECK_SERVER_IDENTITY = require("tls").checkServerIdentity;

const lightCheck = (args: unknown[]): void => {
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== "object" || value instanceof URL) return;
    if (require("util").types.isProxy(value) || depth > 2) throw new StorageAccessError("An argument that is not plain data");
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const d = Object.getOwnPropertyDescriptor(value, i);
        if (d?.get || d?.set) throw new StorageAccessError("An argument that is not plain data");
        visit(d?.value, depth + 1);
      }
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null && proto !== NODE_OPTIONS_PROTO) throw new StorageAccessError("An argument that is not plain data");
    // Every own property, hidden ones and symbols too: net and tls read options by name
    for (const key of Reflect.ownKeys(value)) {
      const d: any = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key === "symbol" || !d.enumerable || d.get || d.set) throw new StorageAccessError("An option that is not plain data");
      if (key === "checkServerIdentity" && d.value === BUILTIN_CHECK_SERVER_IDENTITY) continue;
      // A refused key holding undefined does nothing (undici passes socket: undefined to tls.connect)
      if (REFUSED_OPTIONS.has(key) && d.value !== undefined) throw new StorageAccessError(`The option '${key}'`);
    }
  };
  args.forEach((a) => visit(a, 0));
};

/**
 * A host given by name is checked by its text first. A name that resolves to
 * this machine (an alias, a hosts file entry) is this machine as well. The
 * node resolves it itself, with the lookup it puts in the connection options
 * (a contract may not set one): every address the name resolves to is
 * checked, and a loopback address is refused as a loopback host would be
 * (unless the namespace has allowLocalhost, or its allow list names the host
 * or the address with no path) before any connection is made. The socket
 * connects to the addresses that were checked. The node's storage port is
 * decided by port whatever the host, so it is not looked at again here.
 */
/**
 * Build level from which a contract's connection to a host name is checked by
 * the addresses the name resolves to (see checkedLookup). Below it a name is
 * judged by its text alone, as 5.12 nodes judge it, so nodes on either release
 * give a contract the same answer. Named after the release that introduced it
 * (5.13.0).
 */
export const RESOLVED_HOSTS_BUILD = 51300;

// The resolver as it is when the node loads, before any contract runs
const REAL_LOOKUP = require("dns").lookup;

/**
 * The resolver's answer copied to fresh plain data, read once, or undefined
 * when it is not plain data (an accessor, a Proxy, an object of another kind)
 */
const plainAddresses = (value: unknown): Array<{ address: string; family: number }> | undefined => {
  const types = require("util").types;
  if (!Array.isArray(value) || types.isProxy(value)) return undefined;
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number") return undefined;
  const out: Array<{ address: string; family: number }> = [];
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry || entry.get || entry.set) return undefined;
    const item = entry.value;
    if (!item || typeof item !== "object" || types.isProxy(item) || Object.getPrototypeOf(item) !== Object.prototype) return undefined;
    const address = Object.getOwnPropertyDescriptor(item, "address");
    const family = Object.getOwnPropertyDescriptor(item, "family");
    if (!address || !family || address.get || address.set || family.get || family.set) return undefined;
    if (typeof address.value !== "string" || typeof family.value !== "number") return undefined;
    out.push({ address: address.value, family: family.value });
  }
  return out;
};

const checkedLookup = (ctx: ISandboxContext, host: string, port: number) =>
  (name: string, options: any, callback: (...args: any[]) => void): void => {
    if (typeof options === "function") (callback = options), (options = {});
    const wantsAll = !!options?.all;
    const family = Number(options?.family) || 0;
    REAL_LOOKUP(String(name), { family, hints: Number(options?.hints) || 0, all: true }, (error: any, addresses: unknown) => {
      if (error) return callback(error);
      // Only this copy is checked, and only this copy is handed back to connect to
      const list = plainAddresses(addresses);
      if (!list) {
        ctx.onBlocked("localhost");
        return callback(new StorageAccessError("An address that is not plain data"));
      }
      const local = list.find((a) => ContractScope.isLoopbackHost(a.address));
      if (local && !(ctx.allow?.(destinationOf({ host, port }) as IContractDestination) || list.every((a) => !ContractScope.isLoopbackHost(a.address) || ctx.allow?.(destinationOf({ host: a.address, port }) as IContractDestination)))) {
        ctx.onBlocked("localhost");
        return callback(new StorageAccessError("A connection to this machine"));
      }
      if (!list.length) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" }));
      if (wantsAll) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  };

/** Socket.prototype.connect's arguments with the node's lookup in the options */
const withLookup = (args: unknown[], lookup: unknown): unknown[] => {
  const first = args[0];
  // net.connect's normalised [options, callback]: the same array (net marks it), a copy of the options
  if (Array.isArray(first)) {
    if (first[0] && typeof first[0] === "object") first[0] = { __proto__: null, ...(first[0] as object), lookup };
    return args;
  }
  if (first && typeof first === "object") return [{ __proto__: null, ...(first as object), lookup }, ...args.slice(1)];
  // (port, host, callback)
  const callback = args.find((a) => typeof a === "function");
  return [{ __proto__: null, port: first, host: args[1], lookup }, ...(callback ? [callback] : [])];
};

// Taken now, before any contract runs: the class of a TLS socket, and what its handle is
const TLS_SOCKET: Function = require("tls").TLSSocket;
const TLS_HANDLE: unknown = (() => {
  const socket = new (TLS_SOCKET as any)();
  const kind = Object.getPrototypeOf(socket._handle);
  socket.destroy();
  return kind;
})();

/**
 * Is what this socket is about to send TLS? The handle as well as the class: a
 * TLS socket that is connected a second time gets an ordinary handle.
 */
const isTlsSocket = (socket: any): boolean =>
  TLS_SOCKET.prototype.isPrototypeOf(socket) && !!socket._handle && Object.getPrototypeOf(socket._handle) === TLS_HANDLE;

// What decides where a connection goes
const DESTINATION_OPTIONS = ["host", "hostname", "port", "path", "socketPath", "lookup"];
const NET = require("net");
const normalizeArgs: (args: unknown[]) => any = NET._normalizeArgs;
const NORMALIZED: symbol = Object.getOwnPropertySymbols(normalizeArgs([]))[0];
if (!NORMALIZED) throw new Error("This version of Node reads socket arguments in a way the contract guard does not know");
const isProxy = (value: unknown): boolean => require("util").types.isProxy(value);

/**
 * A copy of connection options, which have to be plain data, made without
 * running any code of theirs. What decides the destination is the copy's own,
 * set or not, so the copy that is checked and used says one thing.
 */
const plainOptions = (options: any): any => {
  const proto = isProxy(options) ? undefined : Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null && proto !== NODE_OPTIONS_PROTO) throw new StorageAccessError("An argument that is not plain data");
  const own: any = Object.getOwnPropertyDescriptors(options);
  for (const key of Reflect.ownKeys(own)) if (own[key].get || own[key].set || !own[key].enumerable) throw new StorageAccessError(`An option '${String(key)}' that is not plain data`);
  // Writable, also when the options are frozen
  for (const key of DESTINATION_OPTIONS)
    own[key] = { value: Object.prototype.hasOwnProperty.call(own, key) ? own[key].value : undefined, enumerable: true, writable: true, configurable: true };
  return Object.create(null, own);
};

/** A call as the TLS rule sees it, and the arguments to make it with */
interface IPlainCall {
  args: unknown[];
  /** A unix socket, which is this machine */
  skip?: boolean;
  host?: string;
  port?: number | string;
  /** The name is looked up by the caller's own function, so what it is called says nothing */
  ownLookup?: boolean;
}
const looksUp = (host: string, lookup: unknown): boolean => typeof lookup === "function" && !NET.isIP(host);

/**
 * The arguments of net.connect or Socket.prototype.connect read once, as net
 * reads them (a port may be text, in any form a number is): the options, as a
 * copy, and the callback.
 */
const netArguments = (args: unknown[]): [any, unknown] => {
  let given: any = args[0];
  if (isProxy(given)) throw new StorageAccessError("An argument that is not plain data");
  if (!Array.isArray(given) || !(given as any)[NORMALIZED]) given = normalizeArgs(args);
  const first = Object.getOwnPropertyDescriptor(given, 0);
  const callback = Object.getOwnPropertyDescriptor(given, 1);
  if (!first || first.get || callback?.get) throw new StorageAccessError("An argument that is not plain data");
  // Options are an object
  if (Array.isArray(first.value)) throw new StorageAccessError("An argument that is not plain data");
  const options = plainOptions(first.value);
  // As net does it: no host is localhost
  if (!options.host) options.host = undefined;
  else if (typeof options.host !== "string") throw new StorageAccessError("A host that is not text");
  return [options, callback?.value];
};

/** Those arguments for the real call: a socket takes the list net makes of them, net.connect makes its own */
const plainNet = (self: unknown, args: unknown[]): unknown[] => {
  const [options, callback] = netArguments(args);
  const plain = callback ? [options, callback] : [options];
  return self instanceof NET.Socket ? [normalizeArgs(plain)] : plain;
};

/** Socket.prototype.connect, with the arguments plainNet gives */
const socketCall = (args: unknown[]): IPlainCall => {
  const options = (args[0] as any)[0];
  return {
    args,
    skip: !!options.path,
    host: options.host || undefined,
    port: options.port,
    ownLookup: looksUp(options.host || "localhost", options.lookup),
  };
};

// Datagram sockets known to look names up as the node does
const ORDINARY_DATAGRAM = new WeakSet<object>();
// Where a datagram socket's connect was allowed to go, as it was named, until it is
// disconnected, closed or connected again
const NAMED_DATAGRAM = new WeakMap<object, IPlainCall>();
const remoteAddress: Function = require("dgram").Socket.prototype.remoteAddress;
const connectedTo = (socket: unknown): { address: string; port: number } | undefined => {
  try {
    return remoteAddress.call(socket);
  } catch {
    return undefined;
  }
};

/** dgram send(msg, [offset, length,] port, address) and connect(port, address), read as dgram reads them */
const datagramCall = (self: any, method: string, args: unknown[]): IPlainCall => {
  let [port, address] = args as any[];
  if (method === "send") {
    // A connected socket sends to where it is connected: judged again for whoever sends, by
    // the name it was connected with under the rule, or else by its address
    const to = connectedTo(self);
    if (to) {
      const named = NAMED_DATAGRAM.get(self);
      return named && Number(named.port) === to.port ? { ...named, args } : { args, host: to.address, port: to.port };
    }
    const long = args[4] || (args[3] && typeof args[3] !== "function");
    [port, address] = long ? [args[3], args[4]] : [args[1], args[2]];
  }
  const named = typeof address === "string" && !!address;
  return {
    args,
    // No address is this machine. Every address, given or not, goes to the socket's lookup
    host: named ? address : undefined,
    port,
    ownLookup: !ORDINARY_DATAGRAM.has(self),
  };
};

/** dgram connect. One that throws (the socket is connected or connecting) changes nothing noted of the socket */
const connectDatagram = (connect: Function, self: any, args: unknown[]): unknown => {
  const to = tlsRule.getStore()?.refuse ? datagramCall(self, "connect", args) : undefined;
  const result = connect.apply(self, args);
  if (to) NAMED_DATAGRAM.set(self, to);
  else NAMED_DATAGRAM.delete(self);
  return result;
};

/**
 * dgram.createSocket, noting a socket that was given no lookup of its own, at
 * every build: the socket may still be in use when the level is raised. The
 * options are only copied where the rule refuses.
 */
const createDatagram = (create: Function, self: unknown, args: unknown[]): unknown => {
  const given = args[0];
  const refuse = !!tlsRule.getStore()?.refuse;
  let options: any;
  try {
    options = given && typeof given === "object" ? plainOptions(given) : given;
  } catch (error) {
    if (refuse) throw error;
    return create.apply(self, args);
  }
  const socket = create.apply(self, refuse ? [options, ...args.slice(1)] : args);
  if (!options?.lookup) ORDINARY_DATAGRAM.add(socket);
  return socket;
};

/**
 * Holds one call to the TLS rule and returns the arguments to make it with. A
 * socket is judged as it connects, whoever made it; a fetch when it is made
 * too. An http request is judged where its agent takes it (requestsRequireTls).
 * Where the rule only reports, the call is made as it was given.
 */
const requireTls = (self: unknown, what: string, method: string, args: unknown[]): unknown[] => {
  const rule = tlsRule.getStore();
  if (!rule) return args;
  if (what === "fetch") {
    ContractScope.requireTlsUrl((args[0] as any)?.url ?? args[0]);
    return args;
  }
  let call: IPlainCall;
  try {
    if (what === "net" && self instanceof NET.Socket && !isTlsSocket(self)) call = socketCall(rule.refuse ? args : plainNet(self, args));
    else if (what === "dgram" && (method === "send" || method === "connect")) call = datagramCall(self, method, args);
    else return args;
  } catch (error) {
    // Arguments the call itself refuses, or that are not plain data
    if (rule.refuse) throw error;
    return args;
  }
  if (!call.skip) ContractScope.requireTls(call.host, call.port, call.ownLookup);
  return rule.refuse ? call.args : args;
};

/**
 * Every http request that uses an agent, however it was made, goes through
 * addRequest with its destination worked out, before the agent picks a
 * connection that is already open or makes one. Only an agent for https is
 * left to its sockets.
 */
const requestsRequireTls = (agent: any): void => {
  const original = agent.addRequest;
  agent.addRequest = function (this: any, request: unknown, options: any, ...rest: unknown[]) {
    const rule = tlsRule.getStore();
    if (rule && this.protocol !== "https:" && options && typeof options === "object") {
      let to: any;
      try {
        // As the agent does it: its own options go over the request's
        const own = this.options ?? {}, plain = plainOptions(own);
        to = { __proto__: null, ...options };
        for (const key of Object.keys(own)) to[key] = plain[key];
      } catch (error) {
        if (rule.refuse) throw error;
      }
      if (to && !to.socketPath) ContractScope.requireTls(to.host, to.port, looksUp(to.host || "localhost", to.lookup));
    }
    return original.call(this, request, options, ...rest);
  };
};

const guard = (
  target: any,
  method: string,
  what: string,
  destination?: (args: unknown[]) => IDestination,
  // net.connect and the like end in Socket.prototype.connect: the approval is spent there
  peek = false
): void => {
  const original = target?.[method];
  if (typeof original !== "function") return;
  const guarded = function (this: unknown, ...args: unknown[]) {
    const ctx = context.getStore();
    let safe: unknown[] = args;
    // The storage guard and the TLS rule check the arguments the call is made with
    const readNet = what === "net" && (ctx?.mode === "storage" || !!tlsRule.getStore()?.refuse);
    if (ctx) {
      if (ctx.mode === "storage") {
        if (destination) {
          try {
            if (what === "http" || what === "https" || what === "fetch") safe = tlsRule.getStore()?.refuse ? requestArgs(args, what) : snapshotArgs(args, what);
            else {
              // Checked and connected with one copy of the arguments
              if (readNet) safe = plainNet(this, args);
              lightCheck(safe);
            }
          } catch (error) {
            ctx.onBlocked(`storage:${what}`);
            throw error;
          }
        }
        const dest = destination ? destination(safe) : undefined;
        if (dest) {
          // A unix socket is never a contract's business
          if (dest.socket) {
            ctx.onBlocked(`storage:${what}`);
            throw new StorageAccessError(`${what} to a unix socket`);
          }
          // A port is refused only if it is the storage's and this namespace is not allowed it
          if (dest.port !== undefined) {
            const resolves =
              !!ctx.denyLocalhost &&
              ActiveOptions.get<number>("build", 0) >= RESOLVED_HOSTS_BUILD &&
              typeof dest.host === "string" &&
              require("net").isIP(dest.host.replace(/^\[|\]$/g, "")) === 0 &&
              !ContractScope.isLoopbackHost(dest.host) &&
              !ContractScope.isProtected(dest.port);
            // A method that carries a body is only approved if the body can be read: a raw
            // request is written to afterwards, and a fetch body may be a stream
            const bodyless = !dest.method || /^(GET|HEAD|DELETE|OPTIONS)$/i.test(dest.method);
            const unseen = !bodyless && dest.body === undefined;
            const approve = ContractScope.enforce(ctx, { host: dest.host, port: Number(dest.port), path: dest.path, body: dest.body, method: dest.method, unseenBody: unseen }, peek);
            requireTls(this, what, method, safe);
            // An approved request carries that approval to the connection it opens
            if (approve) return approve(() => original.apply(this, safe));
            // A socket to a name: the addresses it resolves to are checked before it connects
            if (resolves && this instanceof require("net").Socket) {
              return original.apply(this, withLookup(safe, checkedLookup(ctx, dest.host as string, Number(dest.port))));
            }
          }
        }
        // No destination read, or no port in it: the TLS rule still applies
        if (dest?.port === undefined) requireTls(this, what, method, safe);
      } else {
        ctx.onBlocked(what);
        throw new SupernodeOnlyError(what);
      }
    } else {
      // The storage guard is off for this contract; the TLS rule is not
      safe = requireTls(this, what, method, readNet ? plainNet(this, args) : args);
    }
    if (what === "dgram" && method === "createSocket") return createDatagram(original, this, safe);
    if (what === "dgram" && method === "connect") return connectDatagram(original, this, safe);
    return original.apply(this, safe);
  };
  target[method] = guarded;
};

/** The module for native libraries (Node 26 has it), as a namespace lists it in `std` or `external` */
export const NATIVE_MODULE = "node:ffi";

// Taken now, before any contract runs. The store is this module's own and is used through its own
// copies of the methods, so that no call made with it goes through a method that was replaced since
const { apply, construct } = Reflect;
const { isArray } = Array;
const configOf = ActiveOptions.fetch;
const nativeAllowed = new AsyncLocalStorage<boolean>();
for (const [name, method] of Object.entries(Object.getOwnPropertyDescriptors(AsyncLocalStorage.prototype)))
  if (name !== "constructor" && typeof method.value === "function") Object.defineProperty(nativeAllowed, name, { value: method.value });

/** Run fn, contract code of a namespace that lists NATIVE_MODULE or does not */
export const runWithNative = <T>(allowed: boolean, fn: () => T): T =>
  nativeAllowed.getStore() === allowed ? fn() : nativeAllowed.run(allowed, fn);

// The namespaces that list NATIVE_MODULE. A copy, as the config itself is an object that code in this
// process can change: made before the first contract runs, and again when the node reloads its config
let nativeNamespaces: { [namespace: string]: boolean } | undefined;

/**
 * The node has loaded or reloaded its config: these are its `security` settings.
 * Contract code calling it changes nothing.
 */
export const securityLoaded = (security: unknown): void => {
  if (nativeAllowed.getStore() !== undefined) return;
  // What the settings have themselves, without a method or anything inherited
  const own = (value: any): any => ({ __proto__: null, ...value });
  const listed = (list: unknown): boolean => {
    if (isArray(list)) for (let i = 0; i < list.length; i++) if (list[i] === NATIVE_MODULE) return true;
    return false;
  };
  const found = own({}), namespaces = own(own(security).namespace);
  for (const name in namespaces) {
    const { std, external } = own(namespaces[name]);
    if (listed(std) || listed(external)) found[name] = true;
  }
  nativeNamespaces = found;
};

/** Whether a namespace, in lower case, lists NATIVE_MODULE */
export const listsNative = (namespace: string): boolean => {
  // As ActiveOptions.get reads it: the config file's, or else the command line's
  if (!nativeNamespaces) securityLoaded(configOf(false)?.security ?? configOf(true)?.security);
  return nativeNamespaces?.[namespace] === true;
};

/**
 * Every function of NATIVE_MODULE is for the contracts of a namespace that lists
 * it, and for nothing else in a process that runs contracts: the node has no use
 * of it. So a call made where it is not known whose it is, such as in a listener
 * of a process event, is refused too. Node has one object for the module, however
 * it is loaded, and it is changed here before the first contract is loaded.
 */
const guardNative = (): void => {
  const emitWarning = process.emitWarning;
  let native: any;
  try {
    // Node warns that the module is experimental as it is loaded, which here says nothing of a contract
    process.emitWarning = () => undefined;
    native = require(NATIVE_MODULE);
  } catch {
    return; // This Node does not have it, or was started without it
  } finally {
    process.emitWarning = emitWarning;
  }
  for (const name of Object.keys(native)) {
    const original = native[name];
    if (typeof original !== "function") continue;
    const guarded = function (this: unknown, ...args: unknown[]): unknown {
      const ctx = context.getStore();
      const hybrid = !!ctx && ctx.mode !== "storage";
      if (hybrid || nativeAllowed.getStore() !== true) {
        ctx?.onBlocked(NATIVE_MODULE);
        throw hybrid ? new SupernodeOnlyError(NATIVE_MODULE) : new StorageAccessError(NATIVE_MODULE);
      }
      return new.target ? construct(original, args, new.target === guarded ? original : new.target) : apply(original, this, args);
    };
    // A class: its instances lead to the guarded one
    if (original.prototype) {
      guarded.prototype = original.prototype;
      Object.defineProperty(original.prototype, "constructor", { value: guarded, configurable: true, writable: true });
    }
    Object.defineProperty(native, name, { value: guarded, enumerable: true, writable: false, configurable: false });
  }
  // What import gives has the same functions
  require("module").syncBuiltinESMExports();
};

/**
 * Wrap the egress entry points. Idempotent.
 */
export const installSandbox = (): void => {
  // Once for the process, not once per copy of this module: wrapped twice, one connection would
  // be checked (and its approval spent) twice
  const INSTALLED = Symbol.for("activeledger.sandboxInstalled");
  if (installed || (globalThis as any)[INSTALLED]) return;
  installed = true;
  (globalThis as any)[INSTALLED] = true;

  // Read before the first contract runs, whatever its namespace
  listsNative("");

  // First, as it has import take the functions of every built-in module as they are now
  guardNative();

  // require(), not import: the module objects themselves must be patched,
  // not an interop copy of them
  const http = require("http");
  const https = require("https");
  const net = require("net");
  const tls = require("tls");
  const dgram = require("dgram");

  guard(http, "request", "http", requestDestination(80));
  guard(http, "get", "http", requestDestination(80));
  requestsRequireTls(http.Agent.prototype);
  guard(https, "request", "https", requestDestination(443));
  guard(https, "get", "https", requestDestination(443));
  guard(net, "connect", "net", connectDestination, true);
  guard(net, "createConnection", "net", connectDestination, true);
  // Catch-all for any client socket, whoever created it
  guard(net.Socket.prototype, "connect", "net", connectDestination);
  guard(tls, "connect", "tls", connectDestination, true);
  guard(dgram, "createSocket", "dgram");
  guard(dgram.Socket.prototype, "bind", "dgram");
  guard(dgram.Socket.prototype, "send", "dgram");
  guard(dgram.Socket.prototype, "connect", "dgram");
  for (const method of ["disconnect", "close"]) {
    const original = dgram.Socket.prototype[method];
    dgram.Socket.prototype[method] = function (this: object, ...args: unknown[]) {
      const result = original.apply(this, args);
      NAMED_DATAGRAM.delete(this);
      return result;
    };
  }
  guard(globalThis, "fetch", "fetch", fetchDestination);
};

/** A value that is awaitable but not by this realm's own machinery: its then is the contract's code */
export const normalise = (value: any): any => {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return value;
  // then is read once; what is resolved is a native thenable around it
  const then = value.then;
  if (typeof then !== "function") return value;
  return new Promise((resolve) => resolve({ then: (onOk: any, onErr: any) => then.call(value, onOk, onErr) }));
};

/** A thrown object that is not an Error is copied to plain data (its toString and getters are not ours to run) */
const plainThrown = (error: unknown): unknown => {
  if (!error || typeof error !== "object" || error instanceof Error || require("util").types.isNativeError(error)) return error;
  try {
    return JSON.parse(JSON.stringify(error));
  } catch {
    return new Error("Contract threw a value that is not data");
  }
};

/**
 * Bind a callback to the contract context it was made in, so that when the host calls it
 * later (an event from host work done outside the sandbox) it still runs inside it.
 */
export const bindToContext = <F extends (...args: any[]) => any>(fn: F): F => {
  const ctx = context.getStore();
  const rule = tlsRule.getStore();
  const native = nativeAllowed.getStore() === true;
  if (!ctx && !rule) return fn;
  return ((...args: any[]) => {
    const run = () => runWithNative(native, () => (ctx ? context.run(ctx, () => fn(...args)) : fn(...args)));
    return rule ? tlsRule.run(rule, run) : run();
  }) as F;
};

/**
 * Run fn, contract code, and give what it returns or throws as runSandboxed
 * does, where no storage guard is on to do it. Called inside the context.
 */
export const plainOutcome = <T>(fn: () => T): T => {
  try {
    const raw = fn();
    const settled = normalise(raw);
    if (settled === raw) return raw;
    return Promise.prototype.then.call(settled, undefined, (error: unknown) => { throw plainThrown(error); }) as T;
  } catch (error) {
    throw plainThrown(error);
  }
};

/** Run fn, contract code, with its connections held to the TLS rule */
export const runWithTlsRule = <T>(rule: IContractTlsRule, fn: () => T): T => {
  installSandbox();
  return tlsRule.run(rule, fn);
};

/**
 * Run fn as part of a hybrid contract execution
 */
export const runSandboxed = <T>(ctx: ISandboxContext, fn: () => T): T => {
  installSandbox();
  // Frozen: the context is handed to code that must not be able to change it
  // When the call ends, whatever requests it started are cancelled: nothing a
  // contract began may land after its transaction has moved on
  const end = () => {
    if (ctx.ended) ctx.ended.value = true;
    ctx.inflight?.forEach((abort) => { try { abort(); } catch { /* already done */ } });
  };
  let result: any;
  let thenable = false;
  const frozen = Object.freeze({ __proto__: null, ...ctx } as ISandboxContext);
  try {
    result = context.run(frozen, () => {
      // Whatever the contract hands back is made plain here, inside its sandbox: a thenable's
      // then, a getter or a thrown object's toString would otherwise run when the host
      // later awaits, reads or logs it, outside the sandbox
      try {
        const raw = fn();
        const settled = normalise(raw);
        thenable = settled !== raw;
        return settled;
      } catch (error) {
        throw plainThrown(error);
      }
    });
  } catch (error) {
    end();
    throw error;
  }
  if (thenable) {
    return Promise.prototype.then.call(
      result,
      (value: unknown) => { end(); return value; },
      // A rejection is made plain inside the contract's context too
      (error: unknown) => { const plain = context.run(frozen, () => plainThrown(error)); end(); throw plain; }
    ) as T;
  }
  end();
  return result;
};

/**
 * Run fn outside any contract execution (host work a contract triggers,
 * such as a database read)
 */
export const runUnsandboxed = <T>(fn: () => T): T => tlsRule.exit(() => context.exit(fn));
