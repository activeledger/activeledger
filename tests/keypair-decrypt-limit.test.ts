import { expect } from "chai";
import "mocha";
import * as nodeCrypto from "crypto";
import { KeyPair } from "../packages/crypto/src/crypto/keypair";

// decrypt() takes at most as many RSA blocks as a plaintext of the limit
// needs (256 KiB unless the caller gives one; KeyPair.maxDecryptBytes, 2 MiB
// unless set, for a known neighbour), and parses the private key once.
describe("KeyPair.decrypt block limit", function () {
  this.timeout(20000);
  const pair = new KeyPair("rsa");
  const keys = pair.generate();
  const pub = new KeyPair("rsa", keys.pub.pkcs8pem);
  const prv = new KeyPair("rsa", keys.prv.pkcs8pem);
  const crypto = require("crypto");
  const realDecrypt = crypto.privateDecrypt;
  const realCreate = crypto.createPrivateKey;
  let decryptCalls = 0;
  let createCalls = 0;

  beforeEach(() => {
    decryptCalls = 0;
    createCalls = 0;
    crypto.privateDecrypt = (...args: any[]) => {
      decryptCalls++;
      return realDecrypt(...args);
    };
    crypto.createPrivateKey = (...args: any[]) => {
      createCalls++;
      return realCreate(...args);
    };
  });
  afterEach(() => {
    crypto.privateDecrypt = realDecrypt;
    crypto.createPrivateKey = realCreate;
  });

  const maxChunks = () => Math.ceil(KeyPair.maxDecryptBytes / 100);
  const savedMax = KeyPair.maxDecryptBytes;
  afterEach(() => {
    KeyPair.maxDecryptBytes = savedMax;
  });

  it("refuses more blocks than the limit before decrypting any", () => {
    const block = nodeCrypto
      .publicEncrypt(keys.pub.pkcs8pem, Buffer.from("x"))
      .toString("base64");
    const body = new Array(maxChunks() + 1).fill(block).join("|");
    const start = Date.now();
    expect(() => prv.decrypt(body, "base64", KeyPair.maxDecryptBytes)).to.throw(
      "Decryption Error"
    );
    expect(decryptCalls).to.equal(0);
    expect(Date.now() - start).to.be.below(1000);
  });

  it("still decrypts a message of many blocks, parsing the key once", () => {
    const text = "abcdefghij".repeat(1000);
    const cipher = pub.encrypt(text);
    expect(cipher.split("|").length).to.be.greaterThan(50);
    const fresh = new KeyPair("rsa", keys.prv.pkcs8pem);
    expect(fresh.decrypt(cipher)).to.equal(text);
    expect(createCalls).to.equal(1);
    expect(fresh.decrypt(cipher)).to.equal(text);
    expect(createCalls).to.equal(1);
  });

  it("decrypts a 100 KB message by default", () => {
    expect(KeyPair.maxDecryptBytes).to.equal(2 * 1024 * 1024);
    const text = "z".repeat(100 * 1024);
    expect(prv.decrypt(pub.encrypt(text))).to.equal(text);
  });

  it("refuses a message over a lower limit before decrypting any block", () => {
    KeyPair.maxDecryptBytes = 1000;
    const cipher = pub.encrypt("w".repeat(5000));
    decryptCalls = 0;
    expect(() => prv.decrypt(cipher, "base64", KeyPair.maxDecryptBytes)).to.throw(
      "Decryption Error"
    );
    expect(decryptCalls).to.equal(0);
  });
  it("refuses a message over the limit the caller gives, before decrypting any block", () => {
    const cipher = pub.encrypt("q".repeat(300 * 1024));
    decryptCalls = 0;
    expect(() => prv.decrypt(cipher, "base64", 256 * 1024)).to.throw("Decryption Error");
    expect(decryptCalls).to.equal(0);
    // The same message within the neighbour limit
    expect(prv.decrypt(cipher, "base64", KeyPair.maxDecryptBytes)).to.have.length(300 * 1024);
  });

  it("uses 256 KiB when the caller gives no limit, whatever maxDecryptBytes is", () => {
    expect(KeyPair.DEFAULT_DECRYPT_BYTES).to.equal(256 * 1024);
    const cipher = pub.encrypt("d".repeat(256 * 1024 + 200));
    decryptCalls = 0;
    expect(() => prv.decrypt(cipher)).to.throw("Decryption Error");
    expect(decryptCalls).to.equal(0);
    const within = "e".repeat(256 * 1024 - 200);
    expect(prv.decrypt(pub.encrypt(within))).to.equal(within);
  });

  it("clamps a configured limit to DECRYPT_HARD_MAX and falls back for an unusable value", () => {
    expect(KeyPair.decryptLimit(64 * 1024 * 1024, 1)).to.equal(KeyPair.DECRYPT_HARD_MAX);
    expect(KeyPair.decryptLimit(1000, 5)).to.equal(1000);
    for (const bad of [0, -1, NaN, "1000", undefined, null]) {
      expect(KeyPair.decryptLimit(bad, 256 * 1024), String(bad)).to.equal(256 * 1024);
    }
  });
});
