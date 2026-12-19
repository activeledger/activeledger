import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { ActiveCrypto } from "../packages/crypto/src";
import { HttpUpstream, identityFrom } from "../packages/hybrid/src/http-upstream";

// The hybrid's signed headers go only to the upstream it was given: a
// redirect is not followed.
describe("HttpUpstream - redirects (Activehybrid)", function () {
  this.timeout(10000);
  const generated = new ActiveCrypto.KeyPair("rsa").generate();
  const identity = identityFrom({ prv: { pkcs8pem: generated.prv.pkcs8pem }, pub: { pkcs8pem: generated.pub.pkcs8pem } });
  const servers: http.Server[] = [];
  const listen = (handler: http.RequestListener) =>
    new Promise<number>((resolve) => {
      const s = http.createServer(handler);
      servers.push(s);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
    });
  after(() => servers.forEach((s) => s.close()));

  it("does not follow a redirect from the upstream", async () => {
    const reached: http.IncomingHttpHeaders[] = [];
    const elsewhere = await listen((req, res) => {
      reached.push(req.headers);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ cursor: "c", time: 1 }));
    });
    const port = await listen((req, res) => {
      res.statusCode = 302;
      res.setHeader("location", `http://127.0.0.1:${elsewhere}${req.url}`);
      res.end();
    });
    const up = new HttpUpstream({ host: "127.0.0.1", port, identity } as any);
    let caught: any;
    await up.head().catch((e: any) => (caught = e));
    expect(caught).to.be.an("error");
    expect(reached).to.have.length(0);
  });
});
