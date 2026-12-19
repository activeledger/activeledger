import { expect } from "chai";
import "mocha";
import * as nodeCrypto from "crypto";
import { KeyPair } from "../packages/crypto/src/crypto/keypair";

// decrypt() takes at most as many RSA blocks as a plaintext of
// KeyPair.MAX_DECRYPT_BYTES needs, and parses the private key once.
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

  const maxChunks = Math.ceil(KeyPair.MAX_DECRYPT_BYTES / 100);

  it("refuses more blocks than the limit before decrypting any", () => {
    const block = nodeCrypto
      .publicEncrypt(keys.pub.pkcs8pem, Buffer.from("x"))
      .toString("base64");
    const body = new Array(maxChunks + 1).fill(block).join("|");
    const start = Date.now();
    expect(() => prv.decrypt(body)).to.throw("Decryption Error");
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

  it("decrypts a plaintext of the full limit", () => {
    const text = "y".repeat(KeyPair.MAX_DECRYPT_BYTES);
    expect(prv.decrypt(pub.encrypt(text))).to.equal(text);
  });
});
