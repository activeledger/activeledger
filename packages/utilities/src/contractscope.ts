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

/**
 * Keeps contract code away from the node's own storage.
 *
 * A contract's HTTP toolkit is ActiveRequest, the same client the engine uses
 * to talk to storage, so without this a contract can read or write any
 * document (another namespace's volatile data, say) by naming the storage
 * port. The storage has no login of its own.
 *
 * Two pieces of shared state, both on globalThis under registered symbols so
 * the protocol package (which knows when a contract is running) and this one
 * (which sends the request) agree without importing each other:
 *   - the AsyncLocalStorage that holds the running contract's context, set by
 *     the protocol package for the length of a contract call. It follows the
 *     contract's own promises and timers; host work a contract triggers
 *     (a database read for getVolatile) runs outside it.
 *   - the ports that belong to the storage.
 *
 * The check is by port, whatever the host is called: a name that resolves to
 * this machine is still that port.
 */
const SCOPE = Symbol.for("activeledger.contractScope");
const PORTS = Symbol.for("activeledger.protectedPorts");
const NEVER = Symbol.for("activeledger.neverDatabases");
const TLS_RULE = Symbol.for("activeledger.contractTlsRule");

/** Where a contract's request is going */
export interface IContractDestination {
  host?: string;
  port: number;
  /** The request path and query, for an HTTP request. Absent for a bare socket */
  path?: string;
  /** The request body, when the sender has it (ActiveRequest, a fetch with a string body) */
  body?: unknown;
  /** The HTTP method, when the sender has it */
  method?: string;
  /** A method that can carry a body whose content the sender cannot show (a raw http request): never approved */
  unseenBody?: boolean;
}

/** How a contract's connections to other machines are held to TLS (see ContractScope.requireTls) */
export interface IContractTlsRule {
  /** A connection without TLS is refused. Otherwise it is only reported */
  refuse: boolean;
  /** `host[:port]` entries that may be connected to without TLS (security.namespace.<namespace>.allowHttp) */
  allow: string[];
  /** Told of each connection without TLS that is not on the list, as `host:port` */
  onPlain?(destination: string): void;
}

export interface IContractScope {
  /** Called with what was blocked, before the request is refused */
  onBlocked?(what: string): void;
  /** Whether this contract's namespace has been allowed to reach the destination */
  allow?(destination: IContractDestination): boolean;
  /**
   * This machine (localhost, 127.x, ::1) is closed to the contract except for what `allow` lists.
   * Set unless the contract's namespace has `allowLocalhost` in its security policy.
   */
  denyLocalhost?: boolean;
  /** Custom databases this contract's namespace may use, by exact name (allowDatabases as a list) */
  databases?: string[];
  /** Custom databases (a name starting activeledger with more after it) are open to contracts without a list */
  customDatabases?: boolean;
  /** What one contract call may use: the longest a request may take, and the most response it may read */
  limits?: { timeoutSeconds: number; maxResponseBytes: number };
  /** Response bytes read so far by this call's requests */
  spent?: { bytes: number };
  /** Aborts of this call's requests still in flight; all are called when the call ends */
  inflight?: Set<() => void>;
  /** Set when the call has ended: a request that had not connected yet is dropped as it does */
  ended?: { value: boolean };
  /** The HTTP toolkit verifies the certificates of https destinations (security.contractEgress.verifyTls) */
  verifyTls?: boolean;
  /**
   * A request already approved at a higher level (it was checked with its path):
   * the connection that carries it is not a bare socket to be judged again.
   */
  approved?: { host?: string; port: number; expires: number; used: boolean };
}

export class StorageAccessError extends Error {
  constructor(what: string) {
    super(`${what} is not available to contracts`);
    this.name = "StorageAccessError";
  }
}

/** A contract's connection to another machine that does not use TLS */
export class TlsRequiredError extends Error {
  constructor(destination: string) {
    super(`A connection to ${destination} without TLS is not available to contracts (use https or wss)`);
    this.name = "TlsRequiredError";
  }
}

export class ContractScope {
  /** Ports that contract code must not connect to */
  public static protectPorts(ports: Array<number | string | undefined>): void {
    const g: any = globalThis;
    const set: Set<number> = (g[PORTS] ||= new Set<number>());
    for (const port of ports) {
      const n = Number(port);
      if (Number.isInteger(n) && n > 0) set.add(n);
    }
  }

  public static isProtected(port: number | string | undefined): boolean {
    const set: Set<number> | undefined = (globalThis as any)[PORTS];
    return !!set && set.size > 0 && set.has(Number(port));
  }

  /** The running contract's context, or undefined outside a contract */
  public static current(): IContractScope | undefined {
    return (globalThis as any)[SCOPE]?.getStore();
  }

  /**
   * Refuses a request to a protected port made from inside a contract, unless
   * the contract's namespace has been allowed that destination. When it is
   * allowed, returns a function that runs the request so the connection it
   * opens is known to be approved; otherwise there is nothing to wrap
   * (outside a contract, or not the storage's port) and it returns undefined.
   *
   * @param {string | URL} target A URL, or a port number
   */
  public static check(
    target: string | URL | number | undefined,
    body?: unknown,
    method?: string
  ): (<T>(run: () => T) => T) | undefined {
    const scope = ContractScope.current();
    if (!scope) return undefined;
    let destination: IContractDestination;
    if (typeof target === "number") destination = { __proto__: null, port: target } as IContractDestination;
    else {
      try {
        const url = target instanceof URL ? target : new URL(String(target));
        destination = {
          __proto__: null,
          host: url.hostname,
          port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
          path: url.pathname + url.search,
          body,
          method,
        } as IContractDestination;
      } catch {
        return undefined;
      }
    }
    return ContractScope.enforce(scope, destination);
  }

  /**
   * While contract code runs, a connection to another machine uses TLS. The
   * certificate is not judged here. The rule is on globalThis like the scope,
   * set by the protocol package for the length of a contract call, and is
   * there when the storage guard is off as well.
   *
   * This machine is not covered: see denyLocalhost. A name counts as this
   * machine by its text only, and the machine's own host name does not, so
   * that every node gives the same answer.
   *
   * @param {string} [host] As the contract names it. None is this machine
   * @param {(number | string)} [port]
   * @param {boolean} [ownLookup] The caller looks the name up itself, so a
   *  name of this machine is not taken as this machine
   */
  public static requireTls(host: string | undefined, port: number | string | undefined, ownLookup: boolean = false): void {
    const rule: IContractTlsRule | undefined = (globalThis as any)[TLS_RULE]?.getStore();
    if (!rule || (!ownLookup && ContractScope.readLoopback(host, false) === true)) return;
    const destination = ContractScope.plainDestination(String(host ?? "localhost"), port);
    if (rule.allow.some((entry) => ContractScope.plainEntry(entry) === destination)) return;
    rule.onPlain?.(destination);
    if (rule.refuse) throw new TlsRequiredError(destination);
  }

  /** Is the running contract refused connections without TLS? */
  public static tlsRequired(): boolean {
    return !!(globalThis as any)[TLS_RULE]?.getStore()?.refuse;
  }

  /** requireTls for the target of a request. One that is not a URL connects to nothing */
  public static requireTlsUrl(target: unknown): void {
    if (!(globalThis as any)[TLS_RULE]?.getStore()) return;
    let url: URL;
    try {
      url = new URL(String(target));
    } catch {
      return;
    }
    if (url.protocol === "https:" || url.protocol === "wss:") return;
    ContractScope.requireTls(url.hostname, url.port || 80);
  }

  /**
   * A host in its one spelling, or undefined when it is not a host name or an
   * IP address as written: other characters, or a form a URL reads as another host.
   */
  private static plainHost(host: string): string | undefined {
    const bare = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    const address = require("net").isIP(bare);
    if (!address && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/.test(bare)) return undefined;
    try {
      const name = new URL(`http://${address === 6 ? `[${bare}]` : bare}`).hostname;
      return address === 6 || name === bare ? name : undefined;
    } catch {
      return undefined;
    }
  }

  /** `host:port`. A host that is not one is quoted, which no allowHttp entry equals */
  private static plainDestination(host: string, port: number | string | undefined): string {
    return `${ContractScope.plainHost(host) ?? JSON.stringify(host.slice(0, 255))}:${Number(port) || 80}`;
  }

  /**
   * An allowHttp entry as `host:port` (port 80 when it names none), or
   * undefined when it is not one: a host and an optional port only, with no
   * scheme, path or wildcard.
   */
  public static plainEntry(entry: unknown): string | undefined {
    const parts = typeof entry === "string" ? /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(entry) : null;
    const host = parts && ContractScope.plainHost(parts[1]);
    const port = Number(parts?.[2] ?? 80);
    return host && port > 0 && port < 65536 ? `${host}:${port}` : undefined;
  }

  /**
   * Databases no contract may touch whatever it has been allowed: the node's
   * own (ledger, events, errors and the error archive). Compared without regard
   * to case.
   */
  public static neverDatabases(names: Array<string | undefined>): void {
    (globalThis as any)[NEVER] = new Set(
      names.filter((n): n is string => typeof n === "string" && !!n).map((n) => n.toLowerCase())
    );
  }

  /**
   * Whether some text says "volatile", however it is written: any case, and
   * percent-escaped or \u-escaped (once, twice, or more). A request that
   * mentions it is aimed at the node's private data and is never allowed.
   */
  public static mentionsVolatile(text: string): boolean {
    let current = String(text);
    for (let round = 0; round < 8; round++) {
      if (/volatile/i.test(current)) return true;
      let next: string;
      try {
        next = decodeURIComponent(current);
      } catch {
        next = current.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
      next = next.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
      if (next === current) break;
      current = next;
    }
    return /volatile/i.test(current);
  }

  /**
   * mentionsVolatile, also against the text with the characters the storage
   * drops or ignores taken out (it deletes quotes from startkey and endkey, so
   * vo"latile reaches it as volatile), and spaces, separators and zero-width marks.
   */
  public static mentionsVolatileSquashed(text: string): boolean {
    if (ContractScope.mentionsVolatile(text)) return true;
    let decoded = String(text);
    for (let round = 0; round < 8; round++) {
      let next: string;
      try { next = decodeURIComponent(decoded); } catch { next = decoded.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16))); }
      next = next.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
      if (next === decoded) break;
      decoded = next;
    }
    return /volatile/i.test(decoded.replace(/[\s"'`\\+._\-\u200b-\u200f\u2060\ufeff]/g, ""));
  }

  /**
   * Whether a request is out of bounds for any contract: it mentions volatile
   * anywhere in its path, query or body (the node's private data, in any
   * database), or it is in one of the node's own databases (ledger, events,
   * errors and the error archive).
   */
  public static forbidden(path: string, body?: unknown, method?: string): boolean {
    // A fragment or backslash is not part of what the storage routes on, but it is of what it receives
    if (/[#\\]/.test(path)) return true;
    if (ContractScope.mentionsVolatileSquashed(path)) return true;
    if (body !== undefined && body !== null) {
      let text: string;
      try {
        text = typeof body === "string" ? body : Buffer.isBuffer(body) ? body.toString("utf8") : JSON.stringify(body);
      } catch {
        return true;
      }
      if (ContractScope.mentionsVolatileSquashed(text ?? "")) return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(ContractScope.normalPath(path));
    } catch {
      return true;
    }
    const parts = decoded.split("/").filter(Boolean);
    const first = parts[0]?.toLowerCase();
    const never: Set<string> | undefined = (globalThis as any)[NEVER];
    if (first && never && never.has(first)) return true;
    // _all_dbs, _explorer, _utils: the storage's own pages and listings
    if (first && first.startsWith("_")) return true;
    // A contract reads (GET) and writes (POST), and only on the document routes:
    //   GET  /<db>/<id>        read a document
    //   GET  /<db>/_all_docs   list or look up documents
    //   POST /<db>/_all_docs   look up documents by key
    //   POST /<db>/_bulk_docs  write documents
    //   POST /<db>             write one document
    // Everything else is a strange endpoint and is refused: other verbs (PUT, DELETE,
    // PATCH, HEAD, OPTIONS and any unknown one), the storage's own routes (_backup,
    // _restore, _prune, _compact, _raw, _changes, _find, ...), a database's own page,
    // creating or dropping a database, and anything deeper than <db>/<id>.
    const verb = (method ?? "GET").toUpperCase();
    if (verb !== "GET" && verb !== "POST") return true;
    if (parts.length === 0 || parts.length > 2) return true;
    if (parts.length === 1) return verb !== "POST";
    const second = parts[1];
    if (second.startsWith("_")) {
      if (second === "_all_docs") return false;
      if (second === "_bulk_docs") return verb !== "POST";
      return true;
    }
    return verb !== "GET";
  }

  /** The decision, shared by every route a contract has to the network */
  public static enforce(
    scope: IContractScope,
    destination: IContractDestination,
    // Looking only: a net.connect that ends in Socket.prototype.connect is one connection
    // and is spent there, not twice
    peek = false
  ): (<T>(run: () => T) => T) | undefined {
    if (!ContractScope.isProtected(destination.port)) {
      // Not the storage. This machine's other ports (a wallet service, a signer, an admin
      // page) are closed to a contract unless its namespace was given allowLocalhost
      if (!scope.denyLocalhost || !ContractScope.isLoopbackHost(destination.host)) return undefined;
      if (destination.path === undefined) {
        const approved = scope.approved;
        if (
          approved && !approved.used && Date.now() < approved.expires &&
          approved.port === destination.port &&
          ContractScope.hostKey(approved.host) === ContractScope.hostKey(destination.host)
        ) {
          if (!peek) approved.used = true;
          return undefined;
        }
        if (scope.allow?.(destination)) return undefined;
      } else if (scope.allow?.(destination)) {
        return ContractScope.approval(scope, destination);
      }
      scope.onBlocked?.("localhost");
      throw new StorageAccessError("A connection to this machine");
    }
    // A bare socket to the storage could say anything, so only the connection of
    // an HTTP request that was just approved (with its path) gets through, once,
    // and only for a moment. Everything with a path is checked in full every
    // time: an approval is never a pass for what the contract does next.
    if (destination.path === undefined) {
      const approved = scope.approved;
      if (
        approved && !approved.used && Date.now() < approved.expires &&
        approved.port === destination.port &&
        ContractScope.hostKey(approved.host) === ContractScope.hostKey(destination.host)
      ) {
        if (!peek) approved.used = true;
        return undefined;
      }
    } else if (!destination.unseenBody && !ContractScope.forbidden(destination.path, destination.body, destination.method)) {
      if (scope.allow?.(destination) || (scope.customDatabases && ContractScope.isCustomDatabase(destination.path)) || ContractScope.isNamedDatabase(destination.path, scope.databases)) {
        return ContractScope.approval(scope, destination);
      }
    }
    scope.onBlocked?.("storage");
    throw new StorageAccessError("The node's storage");
  }


  /** Runs one request with a short, single-use approval for the connection it opens */
  private static approval(
    scope: IContractScope,
    destination: IContractDestination
  ): <T>(run: () => T) => T {
    const als = (globalThis as any)[SCOPE];
    const approval = { __proto__: null, host: destination.host, port: destination.port, expires: Date.now() + 5000, used: false };
    return <T>(run: () => T): T => {
      // The approval lasts while the request is being made (the call, or the
      // promise it returns) and is spent the moment that ends, so a callback or
      // a later step of the contract cannot use what is left of it
      let result: any;
      try {
        result = als.run(Object.freeze({ __proto__: null, ...scope, approved: approval }), run);
      } catch (error) {
        approval.used = true;
        throw error;
      }
      if (require("util").types.isPromise(result)) {
        return Promise.prototype.then.call(
          result,
          (value: unknown) => { approval.used = true; return value; },
          (error: unknown) => { approval.used = true; throw error; }
        ) as T;
      }
      approval.used = true;
      return result;
    };
  }

  /**
   * A request path as the storage will read it: dot segments resolved (`..`,
   * `%2e%2e`), repeated slashes collapsed (the storage skips empty segments),
   * and escapes of ordinary characters decoded (`%5F` is `_`). An escaped
   * slash stays escaped, so it cannot be used to make one segment two.
   */
  public static normalPath(raw: string): string {
    // A leading "//" would be read as a host, not as empty segments
    const resolved = new URL("/" + raw.replace(/^[\\/]+/, ""), "http://x").pathname;
    const decoded = resolved.replace(/%([0-9a-fA-F]{2})/g, (match, hex) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9\-._~]/.test(c) ? c : match;
    });
    return decoded.replace(/\/{2,}/g, "/");
  }

  /**
   * A database of a user's own: every database name starts with `activeledger`,
   * and the node's own (which are refused before this is asked) are those names
   * exactly. So a name with more after it is a custom one.
   */
  public static isCustomDatabase(path: string): boolean {
    let decoded: string;
    try {
      decoded = decodeURIComponent(ContractScope.normalPath(path));
    } catch {
      return false;
    }
    const first = decoded.split("/").filter(Boolean)[0] ?? "";
    return /^activeledger[A-Za-z0-9_-]{1,64}$/.test(first);
  }

  /** Whether the path's database is one of these names (compared exactly, and still a custom database name) */
  public static isNamedDatabase(path: string, names: string[] | undefined): boolean {
    if (!Array.isArray(names) || names.length === 0 || !ContractScope.isCustomDatabase(path)) return false;
    let first = "";
    try {
      first = decodeURIComponent(ContractScope.normalPath(path)).split("/").filter(Boolean)[0] ?? "";
    } catch {
      return false;
    }
    return names.indexOf(first) !== -1;
  }

  /** localhost, 127.0.0.1 and ::1 are one host */
  private static readonly LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

  /**
   * Whether a host is this machine: localhost (and any name under it), 127.0.0.0/8
   * (including the short and numeric spellings a resolver accepts), ::1, ::,
   * 0.0.0.0 and the IPv4-mapped forms. No host means localhost. A name that only
   * resolves to this machine is not seen here.
   *
   * @param {boolean} [ownName] The machine's own host name counts too
   */
  public static isLoopbackHost(host: string | undefined, ownName: boolean = true): boolean {
    return ContractScope.readLoopback(host, ownName) !== false;
  }

  /** isLoopbackHost, or undefined for an address that cannot be read */
  private static readLoopback(host: string | undefined, ownName: boolean): boolean | undefined {
    if (!host) return true;
    // The resolver reads fullwidth and ideographic forms (127。0。0。1) as the plain ones
    let h = String(host).normalize("NFKC").replace(/[\u3002\uff0e\uff61]/g, ".").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (/^[0-9a-fx.]+$/.test(h)) {
      // 127.1, 0x7f.1, 2130706433: the resolver reads these as IPv4
      try {
        h = new URL("http://" + h).hostname;
      } catch {
        return false;
      }
    }
    if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain" || h === "ip6-localhost" || h === "ip6-loopback") return true;
    // This machine's own name usually resolves to a loopback address (127.0.1.1)
    if (ownName) {
      const own = String(require("os").hostname()).toLowerCase();
      if (h === own || h.startsWith(own + ".")) return true;
    }
    if (h.includes(":")) {
      // An IPv6 address: drop a zone id, let the URL parser put it in one canonical form
      // (::ffff:127.0.0.1 and 0:0:0:0:0:ffff:7f00:1 both become ::ffff:7f00:1), then compare
      try {
        h = new URL("http://[" + h.replace(/%.*$/, "") + "]").hostname.replace(/^\[|\]$/g, "");
      } catch {
        return undefined; // not an address we can read: not one to let through
      }
      if (h === "::1" || h === "::") return true;
      const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
      if (mapped) {
        const hi = parseInt(mapped[1], 16);
        return hi >> 8 === 127 || (hi === 0 && parseInt(mapped[2], 16) === 0);
      }
      return false;
    }
    return /^127\.\d+\.\d+\.\d+$/.test(h) || h === "0.0.0.0";
  }

  /** A host name as approvals compare it: every loopback name is one */
  public static hostKey(host: string | undefined): string {
    const h = (host || "localhost").toLowerCase();
    return ContractScope.LOOPBACK.has(h) ? "loopback" : h;
  }

  /**
   * Whether a destination is on a list of `host:port` or `host:port/path`
   * entries. No path means any path on that port. A path matches whole
   * segments (`/wallets` allows `/wallets` and `/wallets/x`, not
   * `/wallets_old`), and the request path is resolved first, so `..` and
   * `%2e%2e` segments cannot climb out of it.
   *
   * @param {string[]} entries
   * @param {IContractDestination} destination
   */
  public static listed(entries: string[], destination: IContractDestination): boolean {
    let path: string | undefined;
    // An escaped slash or backslash, an escaped percent, a path parameter or a fragment can
    // mean a different path to the service than to this match, so such a path is never
    // matched against an entry that limits the path
    if (destination.path !== undefined && !/%2f|%5c|%25|;|\\|#/i.test(destination.path)) {
      try {
        path = ContractScope.normalPath(destination.path);
      } catch {
        return false;
      }
    }
    for (const entry of entries) {
      let url: URL;
      try {
        url = new URL("http://" + entry);
      } catch {
        continue;
      }
      if (Number(url.port || 80) !== destination.port) continue;
      if (ContractScope.hostKey(url.hostname) !== ContractScope.hostKey(destination.host)) continue;
      const prefix = url.pathname.replace(/\/+$/, "");
      if (!prefix) return true;
      // A bare socket has no path to compare, so a path-limited entry does not cover it
      if (path === undefined) continue;
      if (path === prefix || path.startsWith(prefix + "/")) return true;
    }
    return false;
  }
}
