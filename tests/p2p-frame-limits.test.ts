import { expect } from "chai";
import "mocha";
import * as http from "http";
import { EventEmitter } from "events";
import { serialize } from "v8";
import { gzipSync } from "zlib";
import { us_socket_local_port } from "uWebSockets.js";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveClone, ActiveGZip, ActiveRequest } from "../packages/utilities/src";
import { ActiveHttpd } from "../packages/httpd/src/httpd";
import { Host } from "../packages/network/src/network/host";

/**
 * What the P2P TCP socket accepts before a frame reaches the endpoints:
 * only connections from a neighbour's address, frames no longer than the
 * request limit, msgpack only (never V8 serialised data) and gzip that
 * inflates no further than the request limit. Also the inflate limit at the
 * other places that read gzip from outside the node.
 */

const LIMIT = 4096;

function header(sender: string, length: number): Buffer {
  const h = Buffer.alloc(44);
  h.write(sender.padEnd(40), 0);
  h.writeUInt32BE(length, 40);
  return h;
}

const frameOf = (sender: string, body: Buffer) => Buffer.concat([header(sender, body.length), body]);

/** Flag byte 0x01 (gzip) and a body that inflates to `size` bytes */
const compressedZeros = (size: number) => Buffer.concat([Buffer.from([0x01]), gzipSync(Buffer.alloc(size))]);

describe("ActiveClone.deserialize from an untrusted source", () => {
  it("refuses V8 serialised data when not trusted, and still reads it when trusted", async () => {
    const v8 = serialize({ a: 1 });
    expect(v8[0]).to.equal(0xff);
    expect(await ActiveClone.deserialize<any>(v8)).to.deep.equal({ a: 1 });
    let err: any;
    try {
      await ActiveClone.deserialize(v8, { trusted: false });
    } catch (e) {
      err = e;
    }
    expect(err).to.be.an("error");
  });

  it("refuses gzip that inflates past maxOutputLength", async () => {
    const small = compressedZeros(LIMIT * 10);
    expect(small.length).to.be.lessThan(LIMIT);
    let err: any;
    try {
      await ActiveClone.deserialize(small, { trusted: false, maxOutputLength: LIMIT });
    } catch (e) {
      err = e;
    }
    expect(err?.code).to.equal("ERR_BUFFER_TOO_LARGE");
  });

  it("reads compressed msgpack inside the limit", async () => {
    const big = { pad: "x".repeat(3000) };
    const packed = await ActiveClone.serialize(big, { enableCompression: true, compressionThreshold: 10 });
    expect(packed[0]).to.equal(0x01);
    expect(await ActiveClone.deserialize(packed, { trusted: false, maxOutputLength: LIMIT })).to.deep.equal(big);
  });
});

describe("ActiveGZip.ungzip maxOutputLength", () => {
  it("rejects output past the limit and reads output inside it", async () => {
    const zipped = gzipSync(Buffer.alloc(LIMIT * 4));
    let err: any;
    try {
      await ActiveGZip.ungzip(zipped, { maxOutputLength: LIMIT });
    } catch (e) {
      err = e;
    }
    expect(err?.code).to.equal("ERR_BUFFER_TOO_LARGE");
    expect((await ActiveGZip.ungzip(zipped, { maxOutputLength: LIMIT * 4 })).length).to.equal(LIMIT * 4);
  });
});

describe("Host P2P socket limits", () => {
  const realWarn = ActiveLogger.warn;
  const realInfo = ActiveLogger.info;
  const held: any = ActiveOptions.fetch(false);
  let savedSecurity: any;
  let handled: any[];
  let warns: string[];
  let destroyed: number;

  beforeEach(() => {
    savedSecurity = held.security;
    held.security = { ...(savedSecurity || {}), maxRequestBytes: LIMIT };
    handled = [];
    warns = [];
    destroyed = 0;
    (ActiveLogger as any).warn = (...a: any[]) => warns.push(String(a[a.length - 1]));
    (ActiveLogger as any).info = () => undefined;
  });
  afterEach(() => {
    held.security = savedSecurity;
    (ActiveLogger as any).warn = realWarn;
    (ActiveLogger as any).info = realInfo;
  });

  const connect = (remoteAddress = "10.0.0.5") => {
    const host: any = Object.assign(Object.create(Host.prototype), {
      neighbourhood: { checkFirewall: (remote: string) => remote === "10.0.0.5" },
      processEndpoints: (_req: any, _res: any, tx: any) => handled.push(tx),
    });
    const socket: any = new EventEmitter();
    socket.remoteAddress = remoteAddress;
    socket.setNoDelay = () => undefined;
    socket.destroy = () => destroyed++;
    socket.setTimeout = (ms: number) => (socket.idleMs = ms);
    host.p2pConnection(socket);
    return socket;
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("closes a connection that sends nothing for p2pIdleTimeoutSeconds (300 by default)", () => {
    const had = "p2pIdleTimeoutSeconds" in held;
    const old = held.p2pIdleTimeoutSeconds;
    try {
      delete held.p2pIdleTimeoutSeconds;
      expect(connect().idleMs).to.equal(300000);
      held.p2pIdleTimeoutSeconds = 45;
      const socket = connect();
      expect(socket.idleMs).to.equal(45000);
      expect(destroyed).to.equal(0);
      socket.emit("timeout");
      expect(destroyed).to.equal(1);
      held.p2pIdleTimeoutSeconds = 0;
      expect(connect().idleMs).to.equal(undefined);
    } finally {
      if (had) held.p2pIdleTimeoutSeconds = old;
      else delete held.p2pIdleTimeoutSeconds;
    }
  });

  it("holds at most p2pMaxConnections connections (1024 by default)", () => {
    const H: any = Host;
    const had = "p2pMaxConnections" in held;
    const old = held.p2pMaxConnections;
    try {
      delete held.p2pMaxConnections;
      expect(H.p2pMaxConnections()).to.equal(1024);
      held.p2pMaxConnections = 64;
      expect(H.p2pMaxConnections()).to.equal(64);
      held.p2pMaxConnections = -1;
      expect(H.p2pMaxConnections()).to.equal(1024);
    } finally {
      if (had) held.p2pMaxConnections = old;
      else delete held.p2pMaxConnections;
    }
  });

  it("refuses a connection from an address that is not a neighbour", async () => {
    const socket = connect("10.0.0.99");
    expect(destroyed).to.equal(1);
    expect(socket.listenerCount("data")).to.equal(0);
    expect(warns.some((w) => w.includes("P2P TCP connection refused"))).to.equal(true);
  });

  it("accepts a neighbour connecting over IPv4-mapped IPv6", async () => {
    const socket = connect("::ffff:10.0.0.5");
    expect(destroyed).to.equal(0);
    socket.emit("data", frameOf("s", await ActiveClone.serialize({ $umid: "ok" })));
    await settle();
    expect(handled).to.deep.equal([{ $umid: "ok" }]);
  });

  it("closes the connection on a declared length past the request limit, before reading the body", async () => {
    const socket = connect();
    socket.emit("data", header("big", LIMIT + 1));
    await settle();
    expect(destroyed).to.equal(1);
    expect(handled).to.have.length(0);
    expect(warns.some((w) => w.includes(`P2P frame length ${LIMIT + 1} refused`))).to.equal(true);
  });

  it("drops a V8 serialised body", async () => {
    const socket = connect();
    socket.emit("data", frameOf("v8", serialize({ $umid: "v8" })));
    await settle();
    expect(handled).to.have.length(0);
    expect(warns.some((w) => w.includes("P2P dropped malformed frame"))).to.equal(true);
  });

  it("drops a small gzip body that inflates past the request limit", async () => {
    const socket = connect();
    // Valid compressed msgpack, so only the inflate limit can refuse it
    const large = await ActiveClone.serialize(
      { $umid: "large", pad: "z".repeat(LIMIT * 10) },
      { enableCompression: true }
    );
    expect(large[0]).to.equal(0x01);
    expect(large.length).to.be.lessThan(LIMIT);
    socket.emit("data", frameOf("large", large));
    await settle();
    expect(handled).to.have.length(0);
    expect(warns.some((w) => w.includes("P2P dropped malformed frame"))).to.equal(true);
  });

  it("still hands on a compressed msgpack frame inside the limit", async () => {
    const socket = connect();
    const tx = { $umid: "zip", pad: "y".repeat(3000) };
    socket.emit("data", frameOf("s", await ActiveClone.serialize(tx, { enableCompression: true, compressionThreshold: 10 })));
    await settle();
    expect(handled).to.deep.equal([tx]);
  });
});

describe("ActiveHttpd gzip body limit", () => {
  let httpd: ActiveHttpd;
  let port: number;

  before(async () => {
    httpd = new ActiveHttpd();
    httpd.use("/echo", "POST", async (incoming: any) => ({ size: JSON.stringify(incoming.body).length }));
    httpd.listen(0);
    // Listening once the listen socket is set
    while (!(httpd as any).listenSocket) await new Promise((r) => setImmediate(r));
    port = us_socket_local_port((httpd as any).listenSocket);
  });
  after(() => httpd.shutdown(false));

  const post = (body: Buffer): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/echo", method: "POST", headers: { "content-encoding": "gzip" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode || 0));
        }
      );
      req.on("error", reject);
      req.end(body);
    });

  it("answers 413 to a gzip body that inflates past the limit", async () => {
    const large = gzipSync(Buffer.alloc(ActiveGZip.MAX_INFLATED_BYTES + 1, 0x20));
    expect(large.length).to.be.lessThan(1024 * 1024);
    expect(await post(large)).to.equal(413);
  });

  it("reads a gzip body inside the limit", async () => {
    expect(await post(gzipSync(Buffer.from(JSON.stringify({ a: 1 }))))).to.equal(200);
  });
});

describe("ActiveRequest gzip response limit", () => {
  let server: http.Server;
  let port: number;
  let body: Buffer;

  before(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as any).port;
  });
  after(() => new Promise((r) => server.close(r)));

  it("reads nothing from a gzip response that inflates past the limit", async () => {
    // A JSON string just past the limit, compressed to a fraction of a MB
    body = gzipSync(Buffer.from(`"${"x".repeat(ActiveGZip.MAX_INFLATED_BYTES)}"`));
    expect(body.length).to.be.lessThan(1024 * 1024);
    const reply = await ActiveRequest.send(`http://127.0.0.1:${port}/`, "GET", undefined, undefined, true);
    expect(reply.data).to.equal(null);
  });

  it("reads a gzip response inside the limit", async () => {
    body = gzipSync(Buffer.from(JSON.stringify({ ok: true })));
    const reply = await ActiveRequest.send(`http://127.0.0.1:${port}/`, "GET", undefined, undefined, true);
    expect(reply.data).to.deep.equal({ ok: true });
  });
});
