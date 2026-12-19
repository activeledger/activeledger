import { expect } from "chai";
import "mocha";
import * as net from "net";
import { clientAddress, normaliseAddress } from "../packages/utilities/src/address";
import { us_socket_local_port } from "uWebSockets.js";
import { ActiveHttpd } from "../packages/httpd/src/httpd";

/**
 * The address a request counts as coming from: the socket peer, never a
 * PROXY protocol address unless the peer is a trusted proxy, and an IPv6
 * address is only folded to IPv4 when it is an IPv4-mapped address.
 */

describe("normaliseAddress", () => {
  it("keeps an IPv4 address", () => {
    expect(normaliseAddress("10.1.2.3")).to.equal("10.1.2.3");
  });

  it("folds an IPv4-mapped address to IPv4", () => {
    expect(normaliseAddress("::ffff:127.0.0.1")).to.equal("127.0.0.1");
    expect(normaliseAddress("::ffff:7f00:1")).to.equal("127.0.0.1");
    // The full form uWebSockets gives for an IPv4 client on a dual stack socket
    expect(normaliseAddress("0000:0000:0000:0000:0000:ffff:0a01:0203")).to.equal("10.1.2.3");
  });

  it("does not fold other IPv6 addresses to IPv4", () => {
    expect(normaliseAddress("::7f00:1")).to.equal("::7f00:1");
    expect(normaliseAddress("2001:db8::7f00:1")).to.equal("2001:db8::7f00:1");
    expect(normaliseAddress("0000:0000:0000:0000:0000:0000:7f00:0001")).to.equal("::7f00:1");
    expect(normaliseAddress("::127.0.0.1")).to.equal("::7f00:1");
    expect(normaliseAddress("64:ff9b::a01:203")).to.equal("64:ff9b::a01:203");
  });

  it("keeps IPv6 loopback as ::1", () => {
    expect(normaliseAddress("::1")).to.equal("::1");
    expect(normaliseAddress("0000:0000:0000:0000:0000:0000:0000:0001")).to.equal("::1");
  });

  it("writes IPv6 in its short lowercase form", () => {
    expect(normaliseAddress("2001:0DB8:0000:0000:0001:0000:0000:0001")).to.equal("2001:db8::1:0:0:1");
    expect(normaliseAddress("2001:db8:0:1:1:1:1:1")).to.equal("2001:db8:0:1:1:1:1:1");
  });
});

describe("clientAddress", () => {
  it("uses the socket address and ignores a PROXY address by default", () => {
    expect(clientAddress("10.0.0.5", "127.0.0.1")).to.equal("10.0.0.5");
    expect(clientAddress("10.0.0.5", "127.0.0.1", [])).to.equal("10.0.0.5");
  });

  it("ignores a PROXY address from a peer that is not a trusted proxy", () => {
    expect(clientAddress("10.0.0.5", "192.168.1.9", ["10.0.0.6"])).to.equal("10.0.0.5");
  });

  it("uses the PROXY address from a trusted proxy", () => {
    expect(clientAddress("10.0.0.6", "192.168.1.9", ["10.0.0.6"])).to.equal("192.168.1.9");
    expect(clientAddress("::ffff:10.0.0.6", "::ffff:192.168.1.9", ["10.0.0.6"])).to.equal("192.168.1.9");
  });

  it("uses the socket address from a trusted proxy that sent no PROXY header", () => {
    expect(clientAddress("10.0.0.6", "", ["10.0.0.6"])).to.equal("10.0.0.6");
  });

  it("ignores a trustedProxies value that is not a list", () => {
    expect(clientAddress("10.0.0.6", "192.168.1.9", "10.0.0.6" as any)).to.equal("10.0.0.6");
  });
});

/** A PROXY protocol v2 header naming an IPv4 source */
function proxyV2(source: string): Buffer {
  const header = Buffer.alloc(28);
  Buffer.from("0d0a0d0a000d0a515549540a", "hex").copy(header, 0);
  header[12] = 0x21; // version 2, PROXY
  header[13] = 0x11; // TCP over IPv4
  header.writeUInt16BE(12, 14);
  source.split(".").forEach((p, i) => (header[16 + i] = +p));
  [127, 0, 0, 1].forEach((p, i) => (header[20 + i] = p));
  header.writeUInt16BE(40000, 24);
  header.writeUInt16BE(80, 26);
  return header;
}

function proxiedGet(port: number, source: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(Buffer.concat([proxyV2(source), Buffer.from("GET /ip HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")]));
    });
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", reject);
  });
}

describe("ActiveHttpd remote address", () => {
  let httpd: ActiveHttpd;
  let port: number;
  let seen = "";

  before(async () => {
    httpd = new ActiveHttpd();
    httpd.use("/ip", "GET", async (incoming: any) => {
      seen = incoming.ip.remote;
      return { ip: seen };
    });
    httpd.listen(0);
    // Listening once the listen socket is set
    while (!(httpd as any).listenSocket) await new Promise((r) => setImmediate(r));
    port = us_socket_local_port((httpd as any).listenSocket);
  });

  after(() => httpd.shutdown(false));

  it("does not take the client address from a PROXY header", async () => {
    httpd.trustedProxies = [];
    await proxiedGet(port, "10.9.8.7");
    expect(seen).to.equal("127.0.0.1");
  });

  it("takes the client address from a PROXY header sent by a trusted proxy", async () => {
    httpd.trustedProxies = ["127.0.0.1"];
    await proxiedGet(port, "10.9.8.7");
    expect(seen).to.equal("10.9.8.7");
  });
});
