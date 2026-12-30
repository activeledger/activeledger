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
//import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveGZip, clientAddress } from "@activeledger/activeutilities";
import { App, HttpResponse, TemplatedApp, us_listen_socket, us_listen_socket_close, type ListenOptions } from "uWebSockets.js";

export interface IActiveHttpResponse extends HttpResponse { }

/**
 * Interface for exposing processed request data to the endpoints
 *
 * @export
 * @interface IActiveHttpIncoming
 */
export interface IActiveHttpIncoming {
  url: string[];
  ip: IActiveHttpIp;
  query?: any;
  body?: any;
}

/**
 * Remote IP Details (Including Proxy)
 *
 * @export
 * @interface IActiveHttpIp
 */
export interface IActiveHttpIp {
  remote: string;
  proxy?: string;
}

/**
 * Why a request is refused under ActiveHttpd.allowedHosts, or "" to serve it.
 *
 * @param allowed host names, lower case, IPv6 in brackets
 */
export function refuseRequest(
  allowed: string[],
  method: string,
  host: string,
  origin: string,
  contentType: string,
  contentLength: string,
  transferEncoding: string
): string {
  host = (host || "").toLowerCase();
  // Name without the port: "[::1]:5259" -> "[::1]", "localhost:5259" -> "localhost"
  const name = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : host.split(":")[0];
  if (!name || allowed.indexOf(name) === -1) {
    return "Host not allowed";
  }
  if (origin) {
    let same = false;
    try {
      const o = new URL(origin);
      same = (o.protocol === "http:" || o.protocol === "https:") && o.host === host;
    } catch {
      same = false;
    }
    if (!same) {
      return "Origin not allowed";
    }
  }
  const hasBody = (parseInt(contentLength, 10) || 0) > 0 || !!transferEncoding;
  const type = (contentType || "").split(";")[0].trim().toLowerCase();
  // A body is taken as application/json. A caller that sends no Origin (not
  // a browser page) may also send it with no Content-Type or as text/plain,
  // as fetch and ActiveRequest do for a string body; a page must send
  // application/json.
  if (
    (method === "POST" || method === "PUT") &&
    hasBody &&
    type !== "application/json" &&
    (origin || (type !== "" && type !== "text/plain"))
  ) {
    return "Content-Type must be application/json";
  }
  return "";
}

/**
 * Lighter Dynamic Routing HTTP Server
 *
 * @export
 * @class ActiveHttpd
 */
export class ActiveHttpd {
  /**
   * Holds underlying socket
   *
   * @private
   * @type {us_listen_socket}
   */
  private listenSocket: us_listen_socket | null;

  /**
   * Mime Map
   *
   * @static
   * @type {*}
   */
  public static mimeType: any = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
    ".css": "text/css",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ttf": "aplication/font-sfnt",
    ".woff": "font/woff",
  };

  /**
   * HTTP Server
   *
   * @private
   * @type {http.Server}
   */
  private server: TemplatedApp;

  /**
   * Route Handler
   *
   * @private
   * @type {*}
   */
  private routes: any = [];

  /**
   * Compiled route Handler
   */
  private compiled: any = {};

  /**
   * Peer addresses allowed to name the client address with a PROXY
   * protocol header. Empty: the socket's own address is always used.
   * The only user of this class is the storage process, which leaves it
   * empty and does not read the client address.
   */
  public trustedProxies: string[] = [];

  /**
   * Host names (no port, lower case, IPv6 in brackets) this server answers.
   * Empty: any Host and any Origin, and every response allows cross-origin
   * reads. Set, as the storage process does:
   * - the Host header must name one of these (any port),
   * - a request with an Origin header must come from that same host and port,
   * - a POST or PUT body must be sent as application/json,
   * - no cross-origin headers are written.
   */
  public allowedHosts: string[] = [];

  /**
   * The largest request body read, before any gzip is undone: 256 MiB
   * unless set. A larger body is answered 413 and the connection closed.
   */
  public maxBodyBytes: number = 256 * 1024 * 1024;

  /**
   * Creates an instance of ActiveHttpd. CORS is always allowed - see
   * writeResponse() - there is no per-instance opt-out.
   */
  constructor() { }

  /**
   * Define Route
   *
   * @param {string} url
   * @param {Function} handler
   */
  public use(url: string, method: string, handler: Function) {
    // Add to routes
    let path = url == "/" ? [url] : url.split("/").filter((url) => url);
    this.routes.push({
      path,
      pac: this.pathAstriskCount(path),
      method,
      handler,
    });
  }

  /**
   * Compile routes for faster processing
   *
   */
  private compile() {
    // Reset
    this.compiled = {};

    // Group by method
    this.routes.forEach((route: any) => {
      (this.compiled[route.method] = this.compiled[route.method] || []).push(route);
    });

    // ALL routes answer every method: add them to each method's list (before
    // its own routes, so a method specific route wins a tie). Methods with no
    // routes of their own fall back to the ALL list in processListen.
    const all = this.compiled["ALL"];
    if (all) {
      for (const method of Object.keys(this.compiled)) {
        if (method !== "ALL") {
          this.compiled[method] = all.concat(this.compiled[method]);
        }
      }
    }
  }

  /**
   * Start Server
   *
   * @param {number} port
   * @param {boolean} [log=false]
   */
  /**
   * @param host optional interface to bind to. Omitted, uWebSockets binds
   *             every interface, which is the right default for a node's
   *             public transaction port and the wrong one for anything
   *             that expects to be local.
   * @param exclusive refuse a port another process listens on, rather than
   *             share it with that process
   * @returns whether the server is listening. When it is not, listen() can be
   *             called again.
   */
  public listen(port: number, log: boolean = false, host?: string, exclusive: boolean = false): boolean {
    this.compile();
    // Get Local Reference
    let httpd: ActiveHttpd = this;

    this.server = App();

    this.server.any("/*", async (res, req) => {
      /* Can't return or yield from here without responding or attaching an abort handler */
      res.onAborted(() => {
        res.writable = false;
      });
      res.writable = true;

      const headers = {
        "Accept-Encoding": req.getHeader("accept-encoding"),
        "X-Activeledger": req.getHeader("x-activeledger"),
        "x-activeledger-chain": req.getHeader("x-activeledger-chain"),
        "x-activeledger-encrypt": req.getHeader("x-activeledger-encrypt"),
        "content-encoding": req.getHeader("content-encoding"),
        "X-Bundle": req.getHeader("x-bundle"),
        "Content-Length": req.getHeader("content-length"),
        "Last-Event-ID": req.getHeader("last-event-id"),
      };

      // Read now: req is not usable once this handler has awaited
      const refusal = this.allowedHosts.length
        ? refuseRequest(
            this.allowedHosts,
            req.getMethod().toUpperCase(),
            req.getHeader("host"),
            req.getHeader("origin"),
            req.getHeader("content-type"),
            req.getHeader("content-length"),
            req.getHeader("transfer-encoding")
          )
        : "";
      if (refusal) {
        httpd.writeResponse(res, 403, {}, { error: refusal } as any);
        return;
      }

      const method = req.getMethod().toUpperCase();
      const rawQuery = req.getQuery();
      const query = rawQuery
        ? Object.fromEntries(new URLSearchParams(rawQuery).entries())
        : {};
      const url2 = req.getUrl();
      const path = url2.split("?")[0];

      // The socket's own address; a PROXY protocol address only from a trusted proxy
      const ipFrom = clientAddress(
        Buffer.from(res.getRemoteAddressAsText()).toString(),
        Buffer.from(res.getProxiedRemoteAddressAsText()).toString(),
        this.trustedProxies
      );

      const pathSegments = (path as string)
        .split("/")
        .filter((url) => url);

      // Setup Default
      if (!pathSegments.length) {
        pathSegments.push("/");
      }

      if (method === "POST" || method === "PUT") {
        // Read from Buffer (null: too large, already answered)
        const raw = await this.readBuffer(res);
        if (!raw) return;
        let body: any = raw;

        // gzipped?
        // Sometimes internal transactions fail to be decompressed
        // the header shouldn't be missing but added magic number check as a back
        // all internal transactions are supposed to be compressed failsafe check for when header isn't available?
        if (
          headers["content-encoding"] == "gzip" ||
          (body[0] == 0x1f && body[1] == 0x8b)
        ) {
          try {
            body = await ActiveGZip.ungzip(body, { maxOutputLength: ActiveGZip.MAX_INFLATED_BYTES });
          } catch (e: any) {
            // A small body can inflate to gigabytes: refuse it past the limit
            if (e?.code === "ERR_BUFFER_TOO_LARGE") {
              httpd.writeResponse(res, 413, {}, { error: "Request body too large" } as any);
              return;
            }
            // Just incase the magic number still invalid gzip
            // capture the "incorrect header check" -3 Z_DATA_ERROR and continue
            // with the original non-gzip compliant data
          }
        }
        // An empty body is an empty object, anything else must be valid JSON
        const text = body.toString();
        try {
          body = text.length ? JSON.parse(text) : {};
        } catch (e) {
          httpd.writeResponse(res, 400, {}, { error: "Invalid JSON body" } as any);
          return;
        }
        httpd.processListen(
          {
            url: pathSegments,
            query,
            body,
            ip: { remote: ipFrom },
          },
          {
            headers,
            method,
            url: url2,
            connection: {
              remoteAddress: ipFrom,
            },
          },
          res
        );
      } else {
        httpd.processListen(
          {
            url: pathSegments,
            query,
            body: "",
            ip: { remote: ipFrom },
          },
          {
            headers,
            method,
            url: url2,
            connection: {
              remoteAddress: ipFrom,
            },
          },
          res
        );
      }
    });

    // Note: uWebSockets.js uses SO_REUSEPORT by default, which allows multiple instances
    // to bind to the same port, unless exclusive is set.
    const bound = (token: us_listen_socket | false) => {
      this.listenSocket = token || null;
    };
    // LIBUS_LISTEN_EXCLUSIVE_PORT or LIBUS_LISTEN_DEFAULT: the typings give
    // these an enum name the module does not export
    const options: ListenOptions = exclusive ? 1 : 0;

    host
      ? this.server.listen(host, port, options, bound)
      : this.server.listen(port, options, bound);

    if (!this.listenSocket) {
      this.server.close();
      return false;
    }
    return true;
  }


  /**
   * Stops listening, then closes the app once in-flight requests have had a
   * moment to finish.
   *
   * exitProcess ends the process afterwards, which is what a node being shut
   * down wants - there is a SIGKILL coming and anything still open dies with
   * it either way. It is a parameter because that behaviour is actively
   * harmful anywhere the server is not the whole process: the timer below
   * outlives shutdown() by 1.3 seconds and then takes the host process with
   * it, whatever else that process was doing.
   *
   * Which is not hypothetical. tests/httpd.test.ts shut a server down in an
   * after() hook, and 1.3s later this killed the entire mocha run with
   * status 0 - mid-suite, so the remaining tests never ran, the reporter's
   * output was cut off wherever it had got to, and the failure count was
   * discarded. `npm test` reported success no matter what failed. A test
   * asserting 1 === 2 was reported as a pass by CI.
   */
  public shutdown(exitProcess: boolean = true): void {
    if (this.listenSocket) {
      // Close the listen socket
      us_listen_socket_close(this.listenSocket);
      this.listenSocket = null;

      // Only have a a short while before sigkill
      // Lets try let them finish up then close the app before sigkill can happen
      const timer = setTimeout(() => {
        this.server.close();
        if (exitProcess) {
          process.exit(0);
        }
      }, 1300);

      // Don't hold the event loop open for the wait when we aren't going to
      // end the process anyway - a caller that only wanted the port back
      // should not be kept alive for another 1.3 seconds by this.
      if (!exitProcess) {
        timer.unref?.();
      }
    }
  }

  /**
   * Reads the request body. Past maxBodyBytes the request is answered 413,
   * the connection is closed and this resolves null.
   */
  private readBuffer(res: HttpResponse): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let over = false;

      /* Register data cb */
      res.onData((ab, isLast) => {
        if (over) return;
        if (res.aborted) {
          reject(new Error("Request aborted"));
          return;
        }

        total += ab.byteLength;
        if (total > this.maxBodyBytes) {
          over = true;
          chunks.length = 0;
          if (res.writable) {
            res.writable = false;
            res.cork(() => {
              res.writeStatus("413");
              res.writeHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ error: "Request body too large" }), true);
            });
          }
          resolve(null);
          return;
        }

        // CRITICAL: Copy the data synchronously now, every return of onData neuters the ArrayBuffer
        if (ab.byteLength > 0) {
          const buffer = Buffer.allocUnsafe(ab.byteLength);
          buffer.set(new Uint8Array(ab));
          chunks.push(buffer);
        }

        if (isLast) {
          resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
        }
      });
    });
  }

  /**
   * Process Request now we have header and maybe the body
   *
   * @private
   * @param {IActiveHttpIncoming} incoming
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  private async processListen(
    incoming: IActiveHttpIncoming,
    req: {
      headers: {
        [index: string]: string;
      };
      method: string;
      url: string;
      connection: {
        remoteAddress: string;
      };
    },
    res: HttpResponse
  ) {
    // Get Path Handler
    let handler = this.findHandler(
      incoming.url.slice(0),
      req.method,
      this.compiled[req.method] || this.compiled["ALL"] || []
    );
    if (handler) {
      try {
        // Run the call handler
        const data = await handler(incoming, req, res);
        // If the headers have been sent handler took control
        if (data) {
          // Handler returns handled means its writing directly
          if (data == "handled") {
            return;
          }
          // if (!res.statusCode) {
          //   res.statusCode = 200;
          // }
          // if (Buffer.isBuffer(data)) {
          //   res.write(data);
          // } else {
          //   this.writeAsHttpData(data, res);
          // }
          // res.end();
          //this.writeResponse(res, 200, { "Access-Control-Allow-Origin": req.headers["origin"] }, data);

          if (data.mime) {
            this.writeResponse(res, 200, { "Content-Type": data.mime }, data.data);
          } else {
            this.writeResponse(res, 200, {}, data);
          }
        } else {
          this.writeResponse(res, 404, {}, "");
        }
      } catch (error) {
        // Defined error or default to internal server error
        //ActiveLogger.error(error);
        // res.statusCode = error.status || error.statusCode || 500;
        // this.writeAsHttpData(error, res);
        this.writeResponse(
          res,
          error?.status || error?.statusCode || 500,
          {},
          error
        );

        //res.end();
      }
    } else {
      // 404
      this.writeResponse(res, 404, {}, "");
    }
  }

  /**
   * Runs a request through the registered routes without an HTTP connection,
   * for transports that carry the same method, path and JSON body some other
   * way (the storage process's local socket). Answers like the HTTP server
   * would: the status and the body text. Routes that write to the connection
   * themselves (long-lived feeds) cannot be served this way and answer 501.
   *
   * @param {string} method
   * @param {string} url path and query, as in a request line
   * @param {Buffer} [body]
   */
  public async invoke(
    method: string,
    url: string,
    body?: Buffer
  ): Promise<{ status: number; body: string }> {
    if (!this.compiled || !Object.keys(this.compiled).length) {
      this.compile();
    }
    method = method.toUpperCase();
    const cut = url.indexOf("?");
    const pathPart = cut < 0 ? url : url.slice(0, cut);
    const rawQuery = cut < 0 ? "" : url.slice(cut + 1);
    const query = rawQuery
      ? Object.fromEntries(new URLSearchParams(rawQuery).entries())
      : {};
    const segments = pathPart.split("/").filter((part) => part);
    if (!segments.length) {
      segments.push("/");
    }

    let parsed: any = "";
    if (method === "POST" || method === "PUT") {
      const text = body ? body.toString() : "";
      try {
        parsed = text.length ? JSON.parse(text) : {};
      } catch (e) {
        return { status: 400, body: JSON.stringify({ error: "Invalid JSON body" }) };
      }
    }

    const handler = this.findHandler(
      segments.slice(0),
      method,
      this.compiled[method] || this.compiled["ALL"] || []
    );
    if (!handler) {
      return { status: 404, body: "" };
    }

    // Handlers that use the connection directly get one that refuses
    let touched = false;
    const refuse = () => {
      touched = true;
    };
    const res: any = {
      writable: true,
      onAborted: refuse,
      onData: refuse,
      cork: refuse,
      writeStatus: refuse,
      writeHeader: refuse,
      write: refuse,
      end: refuse,
    };
    const local = "127.0.0.1";
    try {
      const data = await handler(
        { url: segments, query, body: parsed, ip: { remote: local } },
        {
          headers: {},
          method,
          url,
          connection: { remoteAddress: local },
        },
        res
      );
      if (touched || data == "handled") {
        return { status: 501, body: "" };
      }
      if (!data) {
        return { status: 404, body: "" };
      }
      if (data.mime) {
        return {
          status: 200,
          body: Buffer.isBuffer(data.data) ? data.data.toString() : String(data.data),
        };
      }
      return {
        status: 200,
        body: Buffer.isBuffer(data) || typeof data !== "object" ? String(data) : JSON.stringify(data),
      };
    } catch (error: any) {
      return {
        status: error?.status || error?.statusCode || 500,
        body: JSON.stringify(error),
      };
    }
  }

  /**
   * Write the data correctly for the response
   *
   * @private
   * @param {*} data
   * @param {http.ServerResponse} res
   */
  // private writeAsHttpData(data: any, res: Socket) {
  //   if (typeof data == "object") {
  //     res.setHeader("Content-type", ActiveHttpd.mimeType[".json"]);
  //     res.write(JSON.stringify(data));
  //   } else {
  //     res.write(data);
  //   }
  // }

  /**
   * Find the right handler for the path
   *
   * @private
   * @param {string[]} path
   * @param {string} method
   * @param {any[]} routes
   * @param {number} [position=0]
   * @returns {(Function | null)}
   */
  private findHandler(
    path: string[],
    method: string,
    routes: any[],
    position: number = 0
  ): Function | null {
    // Current Path Position
    let search = path.shift();

    // Possible Handlers
    let handlers = [];

    // Loop all routes
    let i = routes.length;
    while (i--) {
      // Get Route
      let route = routes[i];

      // Method Test
      if (route.method == method || route.method == "ALL") {
        if (position >= route.path.length) {
          // Forever Nested route
          if (route.path[route.path.length - 1] == "**") {
            handlers.push(route);
          }
        } else {
          // Check to see if route is allowable
          if (
            route.path[position] == "*" ||
            route.path[position] == "**" ||
            route.path[position] == search
          ) {
            handlers.push(route);
          }
        }
      }
    }

    // Any matching handlers?
    if (handlers.length) {
      // If there is more paths we need the check them
      if (path.length) {
        return this.findHandler(path, method, handlers, ++position);
      } else {
        // Select the most relevant handler if multiple matches
        return this.selectSingleHandler(handlers, position);
      }
    } else {
      // 404
      return null;
    }
  }

  /**
   * Selects the most likely matched path
   *
   * @private
   * @param {any[]} handlers
   * @param {number} position
   * @returns {Function}
   */
  private selectSingleHandler(
    handlers: any[],
    position: number
  ): Function | null {
    // Multiple Matches

    if (handlers.length) {
      // If more than 1 element order * to the end
      if (handlers.length > 1) {
        handlers = handlers.sort((a, b) => {
          if (a.pac > b.pac) {
            return -1;
          }
          // Same weight: ALL ranks below a method specific route
          if (a.pac == b.pac && a.method != b.method) {
            return a.method == "ALL" ? -1 : 1;
          }
          return 1;
        });
      }

      // Loop to find out which is exact match or further nested
      let i = handlers.length;
      while (i--) {
        if (handlers[i].path.length - 1 == position) {
          return handlers[i].handler as Function;
        }

        // Forever Nested?
        if (handlers[i].path[handlers[i].path.length - 1] == "**") {
          return handlers[i].handler as Function;
        }
      }
    }

    // 404
    return null;
  }

  /**
   * Find how meaning leading * in the path
   *
   * @private
   * @param {string[]} path
   * @returns {number}
   */
  private pathAstriskCount(path: string[]): number {
    let c = 0;
    for (let i = 0; i < path.length; i++) {
      const element = path[i];
      if (element == "*") {
        c++;
      } else if (element == "**") {
        c += 2; // Or just ++ will we ever have a ** clash to resolve?
      }
    }
    return c;
  }

  /**
   * IPv4 & IPv6 notation support
   *
   * @private
   * @param {string} ip
   * @returns {string}
   */
  private ipv46(ip: string): string {
    return ip.substr(0, 7) == "::ffff:" ? ip.substr(7) : ip;
  }

  /**
   * Write the response to the brwoser
   *
   * @private
   * @param {ServerResponse} res
   * @param {number} statusCode
   * @param {(string | Buffer)} content
   * @param {string} encoding
   */
  private async writeResponse(
    res: HttpResponse,
    statusCode: number,
    headers: { [key: string]: string },
    content: string | Buffer,
    encoding: string = ""
  ) {
    if (!res.writable) {
      return;
    }

    if (content) {
      if (encoding == "gzip") {
        content = await ActiveGZip.gzip(content);
      }
    }

    res.cork(() => {
      res.writeStatus(`${statusCode}`);
      if (!this.allowedHosts.length) {
        res.writeHeader("Access-Control-Allow-Origin", "*");
        res.writeHeader("Access-Control-Allow-Methods", "GET, POST");
        res.writeHeader("Access-Control-Allow-Headers", "*");
      }
      //res.writeHeader("X-Content-Type-Options", "nosniff");
      //res.writeHeader("X-Frame-Options", "DENY");
      //res.writeHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
      //res.writeHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none';");

      for (const header in headers) {
        res.writeHeader(header, headers[header]);
      }

      if (content) {
        if (!Buffer.isBuffer(content) && typeof content == "object") {
          content = JSON.stringify(content);
        }

        if (!headers["Content-Type"]) {
          //res.write(`Content-Type: application/json\r\n`);
          res.writeHeader("Content-Type", "application/json");
        }

        if (encoding == "gzip") {
          res.writeHeader("Content-Encoding", "gzip");
        }
        res.end(content);
      } else {
        // No body (404s, handlers returning nothing) must still finish
        res.end();
      }
      res.writable = false;
    });
  }
}
