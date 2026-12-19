import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { KeyPair } from "../packages/crypto/src/crypto/keypair";
import { Endpoints } from "../packages/network/src/network/endpoints";

// An encrypted neighbour packet ($neighbour + $enc) is decrypted with the
// neighbour limit (KeyPair.maxDecryptBytes) only when it comes from the
// address of a current member of the neighbourhood under that member's
// reference. Every other sender gets the client limit
// (security.maxEncryptedBodyBytes, 128 KiB unless set).
describe("postConvertor decrypt limit for neighbour packets", function () {
  this.timeout(60000);
  const keys = new KeyPair("rsa").generate();
  const pub = new KeyPair("rsa", keys.pub.pkcs8pem);
  const prv = new KeyPair("rsa", keys.prv.pkcs8pem);
  const crypto = require("crypto");
  const realDecrypt = crypto.privateDecrypt;
  let decryptCalls = 0;

  beforeEach(() => {
    Endpoints.resetDecryptLimit();
    decryptCalls = 0;
    crypto.privateDecrypt = (...args: any[]) => {
      decryptCalls++;
      return realDecrypt(...args);
    };
  });
  afterEach(() => {
    crypto.privateDecrypt = realDecrypt;
    ActiveOptions.set("security", undefined);
  });

  // A neighbourhood with one member "peer" at 10.0.0.2 and one node "gone"
  // removed by a reload
  const host = (limits: number[] = []): any => ({
    reference: "me",
    decrypt: (data: string, maxBytes?: number) => (
      limits.push(maxBytes as number), prv.decrypt(data, "base64", maxBytes)
    ),
    neighbourhood: {
      checkFirewall: (remote: string, ref: string) =>
        (remote === "10.0.0.2" && ref === "peer") ||
        (remote === "10.0.0.3" && ref === "gone"),
      isMember: (ref: string) => ref === "peer",
      get: () => ({ verifySignature: () => true }),
    },
  });

  const body = (reference: string, size: number) =>
    JSON.stringify({
      $neighbour: { reference },
      $enc: true,
      $packet: pub.encrypt(
        Buffer.from(JSON.stringify({ pad: "p".repeat(size) })).toString("base64")
      ),
    });

  // About 131 KiB of base64 plaintext: over the client limit, under the
  // neighbour one, and within one address's block budget
  const OVER = 98 * 1024;
  const over = body("peer", OVER);

  const refused = async (h: any, b: string, remote?: string) => {
    let caught: any;
    await Endpoints.postConvertor(h, b, false, remote).catch((e: any) => (caught = e));
    expect(caught).to.deep.equal({ statusCode: 500, content: "Deserialization Error" });
    expect(decryptCalls).to.equal(0);
  };

  it("uses the client limit when no sender address is given", async () => {
    await refused(host(), over);
  });

  it("uses the client limit for a member reference from another address", async () => {
    await refused(host(), over, "10.9.9.9");
  });

  it("uses the client limit for a reference that is no longer a member", async () => {
    await refused(host(), body("gone", OVER), "10.0.0.3");
  });

  it("uses the client limit for a reference that is not a string", async () => {
    const h = host();
    h.neighbourhood.checkFirewall = () => true;
    h.neighbourhood.isMember = () => true;
    await refused(
      h,
      JSON.stringify({ ...JSON.parse(over), $neighbour: { reference: ["peer"] } }),
      "10.0.0.2"
    );
  });

  it("follows security.maxEncryptedBodyBytes for the client limit", async () => {
    ActiveOptions.set("security", { maxEncryptedBodyBytes: 1024 });
    await refused(host(), body("peer", 2000), "10.9.9.9");
  });

  it("uses the neighbour limit for a member at its own address", async () => {
    const limits: number[] = [];
    const out = await Endpoints.postConvertor(host(limits), over, false, "10.0.0.2");
    expect(out.from).to.equal("peer");
    expect(out.body.pad).to.have.length(OVER);
    expect(limits).to.deep.equal([KeyPair.maxDecryptBytes]);
  });

  it("passes the neighbour limit for a 1 MiB packet from a member", async () => {
    // Recorded, not decrypted: a 1 MiB RSA decrypt takes too long for a unit test
    const limits: number[] = [];
    const inner = Buffer.from(JSON.stringify({ big: "b".repeat(1024 * 1024) })).toString("base64");
    const h = host();
    h.decrypt = (_: string, maxBytes: number) => (limits.push(maxBytes), inner);
    const out = await Endpoints.postConvertor(
      h,
      JSON.stringify({ $neighbour: { reference: "peer" }, $enc: true, $packet: "cipher" }),
      false,
      "10.0.0.2"
    );
    expect(out.body.big).to.have.length(1024 * 1024);
    expect(limits).to.deep.equal([KeyPair.maxDecryptBytes]);
  });
});
