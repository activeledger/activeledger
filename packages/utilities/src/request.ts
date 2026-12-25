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
import { ActiveGZip } from "./gzip";
import { StorageSocket } from "./storagesocket";
import { ContractScope, StorageAccessError } from "./contractscope";
import { Dispatcher, setGlobalDispatcher, getGlobalDispatcher, Agent } from "undici";

/**
 * Returned HTTP Resonse data
 *
 * @interface IHTTPResponse
 */
interface IHTTPResponse {
  //raw: string;
  data: unknown;
  /** The HTTP status, when a response arrived at all (absent for a connection that failed) */
  status?: number;
}

// Below this many bytes, gzip's cost outweighs the bandwidth it saves.
//
// The cost is not the CPU so much as where it runs: zlib's async API runs on
// libuv's thread pool, which LevelDB also uses, so every compressed request
// queues twice (compress here, decompress there) behind whatever storage is
// doing. Node-to-node consensus messages are 1-2KB. At the previous 1KB
// threshold nearly all of them were compressed, and on a 4-node network the
// average bundled send took 11.4ms; skipping compression for them took it to
// 5.1ms and cut a 4-node transaction's median latency by roughly a quarter.
// Contract deploys and bulk restore payloads are still compressed.
const GZIP_MIN_BYTES = 16384;

/**
 * How long the SERVER we talk to keeps an idle connection.
 *
 * The self hosted store is @activeledger/httpd, which calls uWebSockets'
 * App() with no options - and uWS's AppOptions has no timeout field at
 * all, only TLS settings. Its HTTP idle timeout is compiled in: 10s
 * upstream, swept by a ~4s timer, so an idle socket is closed somewhere in
 * the 10-14s band. Measured at 11.8s against a live node.
 *
 * Not configurable, so it is a ceiling to design under rather than a
 * number to change.
 */
export const SERVER_IDLE_TIMEOUT_MS = 10_000;

/**
 * How long WE keep an idle connection. Must be comfortably below
 * SERVER_IDLE_TIMEOUT_MS - see the invariant asserted in the tests.
 *
 * This is undici's own default. It was raised to 30s in 16d3a9f to avoid
 * a fresh handshake between consensus rounds, without the server's idle
 * timeout in view, and that opened a ~20 second window in which this
 * client would hand a request to a socket the server had already closed.
 *
 * undici does not retry non-idempotent requests, and a stream write is a
 * POST to _bulk_docs. So the failure landed exactly there:
 *
 *   idle connection -> server closes at ~10s -> we reuse it inside our 30s
 *   window -> POST dies on a dead socket -> ActiveRequest.send() returns
 *   { data: null } -> bulkDocs resolves null -> streamUpdater raises 1510
 *   "Failed to save streams" -> that node drops out of the round.
 *
 * Which is intermittent, hits writes but not reads (GETs are idempotent
 * and undici retries them silently), leaves nothing in the server's log
 * because the close was deliberate, and gets WORSE on quiet nodes, whose
 * connections sit idle long enough to cross the server's timeout more
 * often. On a four node network, losing two nodes to this is enough to
 * put a round below consensus and commit nothing anywhere.
 *
 * The handshake this was avoiding costs a millisecond or two on a LAN. A
 * lost commit costs a transaction.
 */
const CLIENT_IDLE_TIMEOUT_MS = 4_000;

// Routes that hold the response open and stream it
const STREAMING_PATH = /\/events(\?|$)/;

export const DISPATCHER_OPTIONS = {
  connect: {
    rejectUnauthorized: false,
  },
  keepAliveTimeout: CLIENT_IDLE_TIMEOUT_MS,
  // Pinned as well as the default above. Left at undici's 600s default, a
  // server advertising a long "Keep-Alive: timeout=N" would be honoured
  // for up to ten minutes, which is the same bug against a different peer.
  keepAliveMaxTimeout: CLIENT_IDLE_TIMEOUT_MS,
};

// One dispatcher governs every undici copy in the process: it is stored on
// globalThis under Symbol.for("undici.globalDispatcher.1"), a registered
// symbol, so the three copies in this workspace (utilities, options,
// nano-gateway - all 6.18.2, all the same symbol version) share it. This
// is the only setGlobalDispatcher call in the codebase. Anything that
// somehow bypasses it falls back to undici's own 4s default, which is
// safe by the same margin.
//
// Every fetch, each redirect it follows, and WebSocket come through it one
// request at a time, also when a connection is already open, so a contract's
// requests are held to TLS here (nothing is looked at outside a contract).
class ContractAwareAgent extends Agent {
  public dispatch(options: Agent.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    ContractScope.requireTlsUrl(options.origin);
    return super.dispatch(options, handler);
  }
}
setGlobalDispatcher(new ContractAwareAgent(DISPATCHER_OPTIONS));

/**
 * For a contract whose node sets security.contractEgress.verifyTls: the same
 * settings, but an https certificate must verify. Made when first needed.
 */
let verifyingDispatcher: Agent | undefined;
const verifying = (): Agent =>
  (verifyingDispatcher ||= new Agent({
    ...DISPATCHER_OPTIONS,
    connect: { rejectUnauthorized: true },
  }));

/**
 * Simple HTTP Request Object
 *
 * @export
 * @class ActiveRequest
 */
/**
 * Reads one header value out of undici's raw header list, which arrives as a
 * flat array of Buffers alternating name, value. Only used for
 * content-encoding, so a linear scan over a handful of entries is cheaper
 * than building an object for every response.
 */
function rawHeader(headers: Buffer[] | string[] | null, name: string): string | undefined {
  if (!headers) return undefined;
  for (let i = 0; i < headers.length - 1; i += 2) {
    if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
  }
  return undefined;
}

/**
 * Simple HTTP Request Object
 *
 * @export
 * @class ActiveRequest
 */
export class ActiveRequest {
  public static async send(
    reqUrl: string,
    type: string,
    header?: string[],
    data?: any,
    enableGZip: boolean = false,
    timeout: number = 300 // undici default
  ): Promise<IHTTPResponse> {
    // A contract's HTTP is this class. It may call out, but not to the storage
    // (unless its namespace has been allowed that database).
    if (ContractScope.current()) {
      // Everything is turned into plain values once, here, and the check and the
      // request both get these: whatever a toString, toJSON or getter would answer
      // the second time it was asked cannot change what was approved.
      reqUrl = String(reqUrl);
      type = String(type ?? "GET").toUpperCase();
      // No compression from a contract: nothing to decompress and nothing to scan
      enableGZip = false;
      // No request outlives what a contract call is allowed
      const cap = ContractScope.current()?.limits?.timeoutSeconds;
      if (cap) timeout = Math.min(Number(timeout) || cap, cap);
      // null has always meant no headers (and still does outside a contract)
      if (header === null) header = undefined;
      // Each refusal is reported to the scope so the node logs it, not only the contract's own catch
      const refuse = (what: string, reason: string): never => {
        ContractScope.current()?.onBlocked?.(what);
        throw new StorageAccessError(reason);
      };
      if (header !== undefined) {
        if (!Array.isArray(header)) refuse("headers", "Headers that are not a list");
        header = header.map((h) => String(h));
        // The storage decompresses what is declared encoded, so an encoded body
        // is one the check cannot read
        if (header.some((h) => /^\s*(content|transfer)-encoding\s*:/i.test(h))) {
          refuse("encoded-request", "An encoded request");
        }
      }
      if (data && typeof data === "object") {
        if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
          const bytes = Buffer.from(data as any);
          // The storage also decompresses a gzip body without being told
          if (bytes[0] === 0x1f && bytes[1] === 0x8b) refuse("compressed-request", "A compressed request");
          data = bytes;
        } else {
          data = JSON.stringify(data);
        }
      }
      const approve = ContractScope.check(reqUrl, data, type);
      ContractScope.requireTlsUrl(reqUrl);
      if (approve) {
        return approve(() => perform(reqUrl, type, header, data, enableGZip, timeout));
      }
    } else {
      ContractScope.requireTlsUrl(reqUrl);
    }
    return perform(reqUrl, type, header, data, enableGZip, timeout);
  }
}

/**
 * The request itself. Module private, so nothing outside this file (a contract
 * holding ActiveRequest, say) can call it without going through send()'s check.
 */
async function perform(
  reqUrl: string,
  type: string,
  header?: string[],
  data?: any,
  enableGZip: boolean = false,
  timeout: number = 300
): Promise<IHTTPResponse> {
    //enableGZip = false
    timeout = timeout * 1000;
    // Inside a contract call: its limits, and the way to cancel this request when the call ends
    const scope = ContractScope.current();
    let abortRequest: (() => void) | undefined;
    const headers: Record<string, string> = scope ? Object.create(null) : {};

    // Compressable?
    if (enableGZip) {
      headers["Accept-Encoding"] = "gzip";
    }

    let bundled = false;

    // Add Headers
    if (header) {
      for (let i = header.length; i--; ) {
        // Split Headers
        const [name, value] = header[i].split(":");
        // Asign to Header
        headers[name] = value;
        if (!bundled && name == "X-Bundle") {
          bundled = true;
        }
      }
    }

    const method = type.toUpperCase();
    let body: any;

    // Manage Data
    if (data && (method == "POST" || method == "PUT")) {
      // convert data to string if object
      if (typeof data === "object") {
        data = Buffer.from(JSON.stringify(data), "utf8");
        headers["content-type"] = "application/json";
      } else if (
        typeof data === "string" &&
        !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")
      ) {
        // A string that is JSON is sent as JSON; anything else as before
        try {
          JSON.parse(data);
          headers["content-type"] = "application/json";
        } catch {
          // Not JSON: no content-type, as before
        }
      }

      // Compressable? Below GZIP_MIN_BYTES the compression CPU cost outweighs
      // the bandwidth saved, so skip it - the receiver already falls back to
      // treating the body as plain JSON whenever content-encoding isn't "gzip".
      if (enableGZip && data.length >= GZIP_MIN_BYTES) {
        // Compress
        data = await ActiveGZip.gzip(data);
        headers["content-encoding"] = "gzip";
      }

      body = data;
    }

    // undici's request() is a wrapper over dispatch() that builds a
    // Readable per response. dispatch() skips that: measured against a bare
    // node server it carries ~35% more throughput (16704 vs 12401 req/s at
    // 64 in flight) and a far tighter tail (p99 8ms vs 51ms), because the
    // tail is dominated by the stream machinery rather than the socket.
    //
    // Retry-on-connection-error is unaffected: it lives in the Client, below
    // both, so idempotent requests are still retried silently and a POST to
    // _bulk_docs still is not - see CLIENT_IDLE_TIMEOUT_MS above for why that
    // distinction matters here.
    //
    // The handler shape below is undici 6/7's. undici 8 renames these
    // (onConnect/onHeaders/onData/onComplete -> onRequestStart/
    // onResponseStart/onResponseData/onResponseEnd) and validates the shape
    // up front, so a major bump needs this updated - it will throw
    // "invalid onRequestStart method" immediately rather than fail quietly.
    let origin: string;
    let path: string;
    try {
      const parsed = new URL(reqUrl);
      origin = parsed.origin;
      path = parsed.pathname + parsed.search;
    } catch {
      // Same contract as every other failure here: never throw at the caller.
      return { data: null };
    }

    // Storage socket: the node's own storage process answers the same
    // routes over a persistent framed connection. Only plain requests use it;
    // anything with custom headers or compression, and the long-lived feeds,
    // stay on HTTP. If nothing was written (not connected) HTTP carries on.
    if (!header && !enableGZip && !STREAMING_PATH.test(path)) {
      const socket = StorageSocket.for(origin);
      if (socket) {
        const reply = await socket.request(
          method,
          path,
          body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body),
          timeout
        );
        if (reply !== undefined) {
          if (!reply) return { data: null };
          try {
            return { data: JSON.parse(reply.body.toString()) };
          } catch {
            return { data: null };
          }
        }
      }
    }

    return new Promise<IHTTPResponse>((resolve) => {
      const chunks: Buffer[] = [];
      let encoding: string | undefined;
      let settled = false;
      let httpStatus: number | undefined;

      // Every exit resolves - callers rely on this never rejecting, even on
      // a genuine connection failure (neighbour.knock() and
      // checkNeighbourhood() read { data: null } to decide a node is down).
      const done = (value: IHTTPResponse) => {
        if (settled) return;
        settled = true;
        if (abortRequest) scope?.inflight?.delete(abortRequest);
        if (httpStatus !== undefined) value.status = httpStatus;
        resolve(value);
      };

      (scope?.verifyTls ? verifying() : getGlobalDispatcher()).dispatch(
        {
          origin,
          path,
          method: method as Dispatcher.HttpMethod,
          headers,
          body,
          headersTimeout: timeout,
          bodyTimeout: timeout,
        },
        {
          onConnect: (abort: () => void) => {
            abortRequest = abort;
            scope?.inflight?.add(abort);
            // The call ended before this request got going: it does not go
            if (scope?.ended?.value) abort();
          },
          onHeaders: (statusCode: number, rawHeaders: Buffer[] | null) => {
            httpStatus = statusCode;
            encoding = rawHeader(rawHeaders, "content-encoding");
            // A contract never asks for compression, so an encoded answer is not read: it
            // could expand far past the byte budget the contract was given
            if (scope && encoding) {
              abortRequest?.();
              done({ data: null });
              return false;
            }
            return true;
          },
          onData: (chunk: Buffer) => {
            // A contract call may only read so much; past that the request is dropped
            if (scope?.spent && scope.limits) {
              scope.spent.bytes += chunk.length;
              if (scope.spent.bytes > scope.limits.maxResponseBytes) {
                abortRequest?.();
                done({ data: null });
                return false;
              }
            }
            chunks.push(chunk);
            return true;
          },
          onComplete: () => {
            const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            // Back Compat gzip support
            if (encoding?.includes("gzip")) {
              ActiveGZip.ungzip(raw, { maxOutputLength: ActiveGZip.MAX_INFLATED_BYTES })
                .then((plain: Buffer) => {
                  try {
                    done({ data: JSON.parse(plain.toString()) });
                  } catch {
                    done({ data: null });
                  }
                })
                .catch(() => done({ data: null }));
              return;
            }
            try {
              done({ data: JSON.parse(raw.toString()) });
            } catch {
              done({ data: null });
            }
          },
          onError: () => {
            if (!bundled) {
              done({ data: null });
            } else {
              // Circular Dependency issue
              done({ data: null });
            }
          },
        }
      );
    });
  }
