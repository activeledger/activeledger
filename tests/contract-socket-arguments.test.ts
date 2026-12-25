import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { runSandboxed } from "../packages/protocol/src/protocol/sandbox";

const net = require("net");

// A contract's socket arguments are read once, as Node reads them
describe("A contract's socket arguments (Activeprotocol)", () => {
  let server: any, port = 0, build: any;
  before(async () => {
    build = ActiveOptions.get<any>("build", undefined);
    ActiveOptions.set("build", 51350);
    server = net.createServer((s: any) => (s.on("error", () => undefined), s.end()));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = server.address().port;
  });
  after(() => {
    ActiveOptions.set("build", build);
    server.close();
  });
  const attempt = (denyLocalhost: boolean, connect: (connected: () => void) => any): Promise<string> =>
    new Promise((done) => {
      try {
        runSandboxed({ mode: "storage", denyLocalhost, onBlocked: () => undefined }, () => {
          const s = connect(() => (s.destroy(), done("connected")));
          s.on("error", (e: any) => done(String(e.message)));
        });
      } catch (e: any) {
        done(String(e.message));
      }
    });

  it("each way to name a destination connects, or is refused, alike", async () => {
    const ways: { [name: string]: (cb: () => void) => any } = {
      options: (cb) => net.connect({ host: "127.0.0.1", port }, cb),
      "port and host": (cb) => net.connect(port, "127.0.0.1", cb),
      "a port as text": (cb) => net.connect(String(port), "127.0.0.1", cb),
      "a port as hex text": (cb) => net.connect(`0x${port.toString(16)}`, "127.0.0.1", cb),
      "a socket made first": (cb) => new net.Socket().connect(port, "127.0.0.1", cb),
      "a socket made first, with options": (cb) => new net.Socket().connect({ host: "127.0.0.1", port }, cb),
      "a name": (cb) => net.connect({ host: "localhost", port }, cb),
    };
    for (const name of Object.keys(ways)) {
      expect(await attempt(false, ways[name]), name).to.equal("connected");
      expect(await attempt(true, ways[name]), name).to.contain("not available to contracts");
    }
  });
});
