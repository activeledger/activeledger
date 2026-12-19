import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Endpoints } from "../packages/network/src/network/endpoints";

// A request that needs an RSA decrypt from an address that is not a
// neighbour takes a token: security.encryptedRequestBurst (default 4), then
// security.encryptedRequestRate (default 2) more each second. Without a
// token it is answered 429 before any decrypt.
describe("postConvertor encrypted request limit", () => {
  const realNow = Date.now;
  let now = 1_000_000;
  let decrypts = 0;

  beforeEach(() => {
    Endpoints.resetDecryptLimit();
    decrypts = 0;
    now = 1_000_000;
    Date.now = () => now;
  });
  afterEach(() => {
    Date.now = realNow;
    ActiveOptions.set("security", undefined);
    Endpoints.resetDecryptLimit();
  });

  const plain = Buffer.from('{"a":1}').toString("base64");
  const host = (): any => ({
    reference: "me",
    decrypt: () => (decrypts++, plain),
    neighbourhood: {
      checkFirewall: (remote: string, ref?: string) =>
        remote === "10.0.0.2" && (ref === undefined || ref === "peer"),
      isMember: (ref: string) => ref === "peer",
      get: () => ({ verifySignature: () => true }),
    },
  });

  const send = (remote: string) =>
    Endpoints.postConvertor(host(), "cipher", true, remote).then(
      () => "ok",
      (e: any) => e
    );

  const packet = (remote: string) =>
    Endpoints.postConvertor(
      host(),
      JSON.stringify({ $neighbour: { reference: "peer" }, $enc: true, $packet: "cipher" }),
      false,
      remote
    ).then(
      () => "ok",
      (e: any) => e
    );

  const limited = { statusCode: 429, content: "Too Many Encrypted Requests" };

  it("allows a burst of 4 then answers 429 without decrypting", async () => {
    for (let i = 0; i < 4; i++) expect(await send("10.1.1.1")).to.equal("ok");
    expect(decrypts).to.equal(4);
    expect(await send("10.1.1.1")).to.deep.equal(limited);
    expect(decrypts).to.equal(4);
  });

  it("keeps a bucket for each address", async () => {
    for (let i = 0; i < 4; i++) await send("10.1.1.1");
    expect(await send("10.1.1.1")).to.deep.equal(limited);
    expect(await send("10.1.1.2")).to.equal("ok");
  });

  it("refills 2 a second", async () => {
    for (let i = 0; i < 4; i++) await send("10.1.1.1");
    now += 500;
    expect(await send("10.1.1.1")).to.equal("ok");
    expect(await send("10.1.1.1")).to.deep.equal(limited);
    now += 1000;
    expect(await send("10.1.1.1")).to.equal("ok");
    expect(await send("10.1.1.1")).to.equal("ok");
    expect(await send("10.1.1.1")).to.deep.equal(limited);
  });

  it("follows security.encryptedRequestRate and encryptedRequestBurst", async () => {
    ActiveOptions.set("security", { encryptedRequestRate: 10, encryptedRequestBurst: 1 });
    expect(await send("10.1.1.1")).to.equal("ok");
    expect(await send("10.1.1.1")).to.deep.equal(limited);
    now += 100;
    expect(await send("10.1.1.1")).to.equal("ok");
  });

  it("does not limit a neighbour's address", async () => {
    for (let i = 0; i < 10; i++) expect(await send("10.0.0.2")).to.equal("ok");
  });

  it("limits a neighbour packet that is not from a member at its own address", async () => {
    for (let i = 0; i < 4; i++) expect(await packet("10.1.1.1")).to.equal("ok");
    expect(await packet("10.1.1.1")).to.deep.equal(limited);
    expect(decrypts).to.equal(4);
    for (let i = 0; i < 10; i++) expect(await packet("10.0.0.2")).to.equal("ok");
  });

  it("charges IPv6 addresses by /64", async () => {
    for (let i = 0; i < 4; i++) await send(`2001:db8:1:2::${i + 1}`);
    expect(await send("2001:db8:1:2::99")).to.deep.equal(limited);
    expect(await send("2001:db8:1:3::1")).to.equal("ok");
  });

  it("drops only refilled buckets when the table is full, then shares one bucket", () => {
    // Fill the table with buckets that each owe a token
    for (let i = 0; i < 4096; i++) {
      expect(Endpoints.takeDecryptToken(`10.2.${i >> 8}.${i & 255}`)).to.equal(true);
    }
    // No bucket can be dropped: new addresses share 4 x 4 tokens
    for (let i = 0; i < 16; i++) {
      expect(Endpoints.takeDecryptToken(`10.3.0.${i}`), String(i)).to.equal(true);
    }
    expect(Endpoints.takeDecryptToken("10.3.1.1")).to.equal(false);
    // An address already in the table still has its own bucket
    expect(Endpoints.takeDecryptToken("10.2.0.0")).to.equal(true);
    // Once the oldest buckets have refilled they are dropped for new ones
    now += 1000;
    for (let i = 0; i < 4; i++) {
      expect(Endpoints.takeDecryptToken("10.4.0.1"), String(i)).to.equal(true);
    }
    expect(Endpoints.takeDecryptToken("10.4.0.1")).to.equal(false);
  });
});
