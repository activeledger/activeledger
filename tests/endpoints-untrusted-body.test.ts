import { expect } from "chai";
import "mocha";
import { serialize } from "v8";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveClone } from "@activeledger/activeutilities";
import { ActiveCrypto } from "../packages/crypto/src";
import { Endpoints } from "../packages/network/src/network/endpoints";

/**
 * A body sent to the node, encrypted to the node's key as a client does, is
 * decoded as msgpack or JSON only, with gzip no larger than the request
 * limit. The same applies to a neighbour message's encrypted $packet.
 */

const LIMIT = 4096;

describe("Endpoints.postConvertor decoding of encrypted bodies", () => {
  const nodeKey = new ActiveCrypto.KeyPair("rsa");
  const generated = nodeKey.generate();
  const node = new ActiveCrypto.KeyPair("rsa", generated.prv.pkcs8pem);
  const client = new ActiveCrypto.KeyPair("rsa", generated.pub.pkcs8pem);

  // What a client sends: the serialised body, base64, encrypted to the node
  const encrypt = (bytes: Buffer) => client.encrypt(bytes.toString("base64"));

  const host: any = {
    reference: "me",
    decrypt: (data: string) => node.decrypt(data),
    neighbourhood: { get: () => ({ verifySignature: () => true }) },
  };

  const held: any = ActiveOptions.fetch(false);
  let saved: any;
  const realError = ActiveLogger.error;
  beforeEach(() => {
    Endpoints.resetDecryptLimit();
    saved = held.security;
    held.security = { ...(saved || {}), maxRequestBytes: LIMIT };
    (ActiveLogger as any).error = () => undefined;
  });
  afterEach(() => {
    held.security = saved;
    (ActiveLogger as any).error = realError;
  });

  const outcome = (body: string, encrypted: boolean) =>
    Endpoints.postConvertor(host, body, encrypted).then(
      (ok) => ({ ok }),
      (err) => ({ err })
    );

  it("reads an encrypted msgpack body", async () => {
    const tx = { $tx: { $namespace: "default" }, n: 1 };
    const out: any = await outcome(encrypt(await ActiveClone.serialize(tx)), true);
    expect(out.ok.body).to.deep.equal(tx);
  });

  it("reads an encrypted compressed msgpack body inside the limit", async () => {
    const tx = { pad: "a".repeat(3000) };
    const bytes = await ActiveClone.serialize(tx, { enableCompression: true, compressionThreshold: 10 });
    const out: any = await outcome(encrypt(bytes), true);
    expect(out.ok.body).to.deep.equal(tx);
  });

  it("does not decode an encrypted V8 serialised body", async () => {
    const out: any = await outcome(encrypt(serialize({ a: 1 })), true);
    expect(out.err).to.deep.equal({ statusCode: 500, content: "Deserialization Error" });
  });

  it("does not inflate an encrypted gzip body past the request limit", async () => {
    const bytes = await ActiveClone.serialize({ pad: "z".repeat(LIMIT * 10) }, { enableCompression: true });
    expect(bytes.length).to.be.lessThan(LIMIT);
    const out: any = await outcome(encrypt(bytes), true);
    expect(out.err).to.deep.equal({ statusCode: 500, content: "Deserialization Error" });
  });

  describe("a neighbour message with an encrypted $packet", () => {
    const message = (packet: Buffer) =>
      JSON.stringify({ $neighbour: { reference: "other" }, $packet: encrypt(packet), $enc: true });

    it("reads a msgpack $packet", async () => {
      const out: any = await outcome(message(await ActiveClone.serialize({ $umid: "u" })), false);
      expect(out.ok.body).to.deep.equal({ $umid: "u" });
    });

    it("does not decode a V8 serialised $packet", async () => {
      const out: any = await outcome(message(serialize({ $umid: "u" })), false);
      expect(out.err).to.deep.equal({ statusCode: 500, content: "Deserialization Error" });
    });

    it("does not inflate a gzip $packet past the request limit", async () => {
      const bytes = await ActiveClone.serialize({ pad: "z".repeat(LIMIT * 10) }, { enableCompression: true });
      const out: any = await outcome(message(bytes), false);
      expect(out.err).to.deep.equal({ statusCode: 500, content: "Deserialization Error" });
    });
  });
});
