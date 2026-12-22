/**
 * TEST ONLY: makes https://codeload.github.com/... reachable on this machine without touching DNS or /etc/hosts.
 *
 * npm is given `https-proxy=<this proxy>` (and `noproxy` for the local registry). The proxy accepts only
 * `CONNECT codeload.github.com:443` and tunnels it to a local TLS server whose certificate names codeload.github.com
 * and is trusted only through the test's npm `cafile`. Everything else is refused, so nothing leaves the machine.
 * npm still sees and checks the real URL and host name; only the route is local.
 */
import * as http from "http";
import * as net from "net";

export const CODELOAD = "codeload.github.com";

export const startCodeloadProxy = async (tlsPort: number): Promise<{ server: http.Server; url: string; log: string[] }> => {
  const log: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  server.on("connect", (req, socket, head) => {
    log.push(`CONNECT ${req.url}`);
    if (req.url !== `${CODELOAD}:443`) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect(tlsPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, log };
};
