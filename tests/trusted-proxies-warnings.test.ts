import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { Host } from "../packages/network/src/network/host";

/**
 * security.trustedProxies takes exact IP addresses. The node says at start
 * which entries it cannot use, and says once per peer when it does not use
 * the address in a PROXY protocol header.
 */
describe("Host security.trustedProxies warnings", () => {
  const H: any = Host;
  const held: any = ActiveOptions.fetch(false);
  const realWarn = ActiveLogger.warn;
  let warns: string[];
  let saved: any;

  beforeEach(() => {
    warns = [];
    saved = held.security;
    H.proxyWarned.clear();
    (ActiveLogger as any).warn = (...a: any[]) => warns.push(String(a[a.length - 1]));
  });
  afterEach(() => {
    held.security = saved;
    (ActiveLogger as any).warn = realWarn;
  });

  it("uses exact IPv4 and IPv6 addresses without a warning", () => {
    held.security = { trustedProxies: ["10.0.0.2", "::ffff:10.0.0.3", "2001:db8::1"] };
    expect(H.checkTrustedProxies()).to.deep.equal([]);
    expect(warns).to.deep.equal([]);
  });

  it("warns about each entry that is not an IP address", () => {
    held.security = { trustedProxies: ["10.0.0.2", "10.0.0.0/24", "lb.example.com", 5] };
    expect(H.checkTrustedProxies()).to.deep.equal(["10.0.0.0/24", "lb.example.com", 5]);
    expect(warns).to.have.length(3);
    expect(warns[0]).to.contain("10.0.0.0/24");
    expect(warns[1]).to.contain("lb.example.com");
  });

  it("warns when the setting is not a list", () => {
    held.security = { trustedProxies: "10.0.0.2" };
    H.checkTrustedProxies();
    expect(warns.some((w) => w.includes("must be a list"))).to.equal(true);
  });

  it("says nothing when the setting is absent", () => {
    held.security = {};
    expect(H.checkTrustedProxies()).to.deep.equal([]);
    expect(warns).to.deep.equal([]);
  });

  it("warns once per peer about a PROXY header it did not use", () => {
    H.proxyHeaderSeen("10.0.0.9", "192.168.1.1", "10.0.0.9");
    H.proxyHeaderSeen("::ffff:10.0.0.9", "192.168.1.2", "10.0.0.9");
    H.proxyHeaderSeen("10.0.0.8", "192.168.1.1", "10.0.0.8");
    expect(warns).to.have.length(2);
    expect(warns[0]).to.contain("10.0.0.9").and.contain("security.trustedProxies");
    expect(warns[1]).to.contain("10.0.0.8");
  });

  it("does not warn when the header was used, or names the peer itself", () => {
    H.proxyHeaderSeen("10.0.0.2", "192.168.1.1", "192.168.1.1");
    H.proxyHeaderSeen("10.0.0.7", "10.0.0.7", "10.0.0.7");
    expect(warns).to.deep.equal([]);
  });
});
