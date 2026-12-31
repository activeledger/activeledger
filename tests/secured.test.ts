import { expect } from "chai";
import "mocha";
import { AsyncLocalStorage } from "async_hooks";
import { ActiveCrypto } from "../packages/crypto/src";

/**
 * Secured is the $ADAC (Activeledger Data Access Controller) envelope: data
 * marked with $ADAR roles is AES-256-GCM encrypted under per-role passwords,
 * and those passwords are RSA-encrypted to each recipient (a node, a stream
 * or a raw public key). Nothing exercised it before, so these use real RSA
 * keys and real round trips.
 */

const { Secured, ADACType, KeyPair } = ActiveCrypto;

function rsa() {
  const g = new KeyPair("rsa").generate();
  return { pub: g.pub.pkcs8pem, prv: g.prv.pkcs8pem };
}

const own = rsa();
const self = { reference: "node0", public: own.pub, private: own.prv };
const peer = rsa();

/**
 * What a recipient can recover: their role passwords, via their private key.
 */
function recoverPasswords(entry: any, prv: string): any {
  return JSON.parse(new KeyPair("rsa", prv).decrypt(entry.roles));
}

function openData(secured: any, enc: any, passwords: any): Promise<any> {
  return secured.deepMapDecrypt(enc.data, passwords);
}

function packetFor(recipients: any[], data: any): any {
  return { $ADAC: recipients, data };
}

describe("Secured ($ADAC envelopes)", () => {
  const db: any = { get: async () => { throw new Error("missing"); } };
  const neighbour = { node1: { identity: { pem: peer.pub } } };

  it("encrypts only the marked branch and round-trips with the recipient's role passwords", async () => {
    const secured = new Secured(db, neighbour, self);
    const enc: any = await secured.encrypt(
      packetFor([{ ref: "node0", type: ADACType.Node, roles: ["admin"] }], {
        open: "visible",
        vault: { $ADAR: "admin", secret: "s3cret", nested: { n: 1 } },
      })
    );

    expect(enc.data.open).to.equal("visible");
    expect(enc.data.vault.$ADAR).to.equal("admin");
    expect(enc.data.vault.$ADENC).to.be.a("string");
    expect(JSON.stringify(enc)).to.not.contain("s3cret");

    const dec = await openData(secured, enc, recoverPasswords(enc.$ADAC[0], self.private));
    expect(dec.open).to.equal("visible");
    expect(dec.vault.secret).to.equal("s3cret");
    expect(dec.vault.nested).to.deep.equal({ n: 1 });
  });

  it("encrypts a nested $ADAR block inside another and opens both layers", async () => {
    const secured = new Secured(db, neighbour, self);
    const enc: any = await secured.encrypt(
      packetFor([{ ref: "node0", type: ADACType.Node, roles: ["admin", "audit"] }], {
        outer: { $ADAR: "admin", a: 1, inner: { $ADAR: "audit", b: 2 } },
      })
    );
    expect(enc.data.outer.$ADENC).to.be.a("string");

    const dec = await openData(secured, enc, recoverPasswords(enc.$ADAC[0], self.private));
    expect(dec.outer.a).to.equal(1);
    expect(dec.outer.inner.b).to.equal(2);
  });

  it("only gives the recipient's own key access to the role passwords", async () => {
    const enc: any = await new Secured(db, neighbour, self).encrypt(
      packetFor([{ ref: "node1", type: ADACType.Node, roles: ["admin"] }], {
        vault: { $ADAR: "admin", secret: "s3cret" },
      })
    );

    // Encrypted to node1's key: node0's private key cannot open the roles
    expect(() => recoverPasswords(enc.$ADAC[0], self.private)).to.throw();
    expect(recoverPasswords(enc.$ADAC[0], peer.prv)).to.have.property("admin");

    // And without the password the data stays opaque to decrypt()
    const dec: any = await new Secured(db, neighbour, self).decrypt(enc);
    expect(dec.data.vault.$ADENC).to.be.a("string");
    expect(dec.data.vault.secret).to.equal(undefined);
  });

  it("resolves a stream recipient's public key from its :stream document", async () => {
    const lookups: string[] = [];
    const streamDb: any = {
      get: async (id: string) => {
        lookups.push(id);
        return { public: peer.pub };
      },
    };
    const enc: any = await new Secured(streamDb, neighbour, self).encrypt(
      packetFor([{ ref: "abc", type: ADACType.Stream, roles: ["admin"] }], {
        vault: { $ADAR: "admin", secret: "s3cret" },
      })
    );
    expect(lookups).to.deep.equal(["abc:stream"]);
    expect(recoverPasswords(enc.$ADAC[0], peer.prv)).to.have.property("admin");
  });

  it("accepts a raw public key recipient", async () => {
    const enc: any = await new Secured(db, neighbour, self).encrypt(
      packetFor([{ ref: peer.pub, type: ADACType.PubKey, roles: ["admin"] }], {
        vault: { $ADAR: "admin", secret: "s3cret" },
      })
    );
    expect(enc.data.vault.$ADENC).to.be.a("string");
    expect(recoverPasswords(enc.$ADAC[0], peer.prv)).to.have.property("admin");
  });

  it("rejects unknown neighbours, missing streams and unknown types", async () => {
    const secured = new Secured(db, neighbour, self);
    const data = () => ({ vault: { $ADAR: "admin", x: 1 } });
    const failure = async (recipient: any) => {
      try {
        await secured.encrypt(packetFor([recipient], data()));
      } catch (e) {
        return e;
      }
    };

    expect(await failure({ ref: "ghost", type: ADACType.Node, roles: ["admin"] })).to.equal("Unknown Neighbour : ghost");
    expect(await failure({ ref: "nostream", type: ADACType.Stream, roles: ["admin"] })).to.equal("Unknown Stream : nostream");
    expect(await failure({ ref: "x", type: "bogus", roles: ["admin"] })).to.equal("Unknown $ADAC type");
  });

  it("rejects an unknown $ADAC type on decrypt", async () => {
    let err: any;
    try {
      await new Secured(db, neighbour, self).decrypt({
        $ADAC: [{ ref: "x", type: "bogus" as any, roles: "" }],
        data: {},
      });
    } catch (e) {
      err = e;
    }
    expect(err).to.equal("Unknown $ADAC type");
  });

  it("returns a packet without $ADAC untouched on decrypt", async () => {
    const packet: any = { data: { a: 1 } };
    const dec: any = await new Secured(db, neighbour, self).decrypt(packet);
    expect(dec.data).to.deep.equal({ a: 1 });
  });

  it("hands every recipient of a role its own password", async () => {
    const enc: any = await new Secured(db, neighbour, self).encrypt(
      packetFor(
        [
          { ref: "node0", type: ADACType.Node, roles: ["admin"] },
          { ref: peer.pub, type: ADACType.PubKey, roles: ["admin"] },
        ],
        { vault: { $ADAR: "admin", secret: "s3cret" } }
      )
    );
    // $ADAC is processed last-to-first, so $ADAC[0] is the later recipient
    const forSelf = recoverPasswords(enc.$ADAC[0], self.private);
    const forPeer = recoverPasswords(enc.$ADAC[1], peer.prv);
    expect(forSelf).to.have.property("admin");
    expect(forPeer).to.have.property("admin");
    expect(forSelf.admin).to.equal(forPeer.admin);
  });

  it("lets a later recipient of an already-seen role open the data", async () => {
    const enc: any = await new Secured(db, neighbour, self).encrypt(
      packetFor(
        [
          // $ADAC is processed last-to-first, so node1 is the later recipient of "admin"
          { ref: "node1", type: ADACType.Node, roles: ["admin"] },
          { ref: "node0", type: ADACType.Node, roles: ["admin"] },
        ],
        { vault: { $ADAR: "admin", secret: "s3cret" } }
      )
    );
    const dec = await openData(new Secured(db, neighbour, self), enc, recoverPasswords(enc.$ADAC[0], peer.prv));
    expect(dec.vault.secret).to.equal("s3cret");
  });

  it("decrypt() opens the data for a node recipient", async () => {
    const secured = new Secured(db, neighbour, self);
    const enc: any = await secured.encrypt(
      packetFor([{ ref: "node0", type: ADACType.Node, roles: ["admin"] }], {
        open: "visible",
        vault: { $ADAR: "admin", secret: "s3cret", nested: { n: 1 } },
      })
    );
    const dec: any = await secured.decrypt(enc);
    expect(dec.data.open).to.equal("visible");
    expect(dec.data.vault.secret).to.equal("s3cret");
    expect(dec.data.vault.nested).to.deep.equal({ n: 1 });
  });

  it("rejects encrypt() with a clear error when there is no root $ADAC", async () => {
    let err: any;
    try {
      await new Secured(db, neighbour, self).encrypt({ data: { a: 1 } } as any);
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(Error);
    expect(err.message).to.contain("$ADAC");
  });

  it("rejects decrypt() promptly when the ciphertext has been tampered with", async function () {
    this.timeout(3000);
    const secured = new Secured(db, neighbour, self);
    const enc: any = await secured.encrypt(
      packetFor([{ ref: "node0", type: ADACType.Node, roles: ["admin"] }], {
        vault: { $ADAR: "admin", secret: "s3cret" },
      })
    );
    const raw = Buffer.from(enc.data.vault.$ADENC, "base64");
    raw[raw.length - 1] ^= 0xff;
    enc.data.vault.$ADENC = raw.toString("base64");

    let err: any;
    try {
      await secured.decrypt(enc);
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(Error);
    expect(err.message).to.contain("decrypt");
  });
});

describe("Secured: work per request", () => {
  const nodeCrypto = require("crypto");
  const db: any = { get: async () => { throw new Error("missing"); } };

  /**
   * The encrypt() of 5.17, kept here as the reference: synchronous pbkdf2,
   * a new salt and key for every object.
   */
  function referenceEncrypt(packet: any): any {
    const passwords: any = {};
    let i = packet.$ADAC.length;
    while (i--) {
      const roles = packet.$ADAC[i].roles as string[];
      let ii = roles.length;
      while (ii--) {
        const role = roles[ii];
        if (!passwords[role]) {
          const salt = nodeCrypto.randomBytes(32);
          passwords[role] = nodeCrypto
            .pbkdf2Sync(Date.now().toString(), salt, 1000, 32, "sha256")
            .toString("hex");
        }
      }
    }
    const cipher = (password: string, data: string) => {
      const iv = nodeCrypto.randomBytes(16);
      const salt = nodeCrypto.randomBytes(64);
      const key = nodeCrypto.pbkdf2Sync(password, salt, 10000, 32, "sha512");
      const c = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([c.update(data, "utf8"), c.final()]);
      return Buffer.concat([salt, iv, c.getAuthTag(), enc]).toString("base64");
    };
    const walk = (data: any): any => {
      const out: any = {};
      const keys = Object.keys(data);
      let k = keys.length;
      while (k--) {
        const value = data[keys[k]];
        if (value !== null && typeof value === "object") {
          const nested = walk(value);
          out[keys[k]] =
            nested.$ADAR && passwords[nested.$ADAR] && !nested.$ADENC
              ? { $ADENC: cipher(passwords[nested.$ADAR], JSON.stringify(nested)), $ADAR: nested.$ADAR }
              : nested;
        } else {
          out[keys[k]] = value;
        }
      }
      if (out.$ADAR && passwords[out.$ADAR]) {
        return { $ADENC: cipher(passwords[out.$ADAR], JSON.stringify(out)), $ADAR: out.$ADAR };
      }
      return out;
    };
    return { passwords, data: walk(packet.data) };
  }

  /**
   * Replaces crypto.randomBytes with a repeatable sequence while fn runs, for
   * the calls fn makes (including after its awaits). Anything else the process
   * does in the meantime gets real bytes and does not move the sequence on.
   */
  async function seeded<T>(fn: () => T | Promise<T>): Promise<T> {
    const real = nodeCrypto.randomBytes;
    const sequence = new AsyncLocalStorage<{ n: number }>();
    nodeCrypto.randomBytes = (size: number, ...rest: any[]) => {
      const own = sequence.getStore();
      if (!own) return real(size, ...rest);
      const out = Buffer.alloc(size);
      for (let b = 0; b < size; b++) out[b] = (own.n * 31 + b * 7) & 0xff;
      own.n++;
      return out;
    };
    const realNow = Date.now;
    Date.now = () => 1700000000000;
    try {
      return await sequence.run({ n: 0 }, fn);
    } finally {
      nodeCrypto.randomBytes = real;
      Date.now = realNow;
    }
  }

  it("produces the same bytes as the 5.17 encrypt() when each role encrypts one object", async () => {
    const packet = () => ({
      $ADAC: [
        { ref: "node0", type: ADACType.Node, roles: ["admin", "audit"] },
        { ref: own.pub, type: ADACType.PubKey, roles: ["ops"] },
      ],
      data: {
        open: "visible",
        vault: { $ADAR: "admin", secret: "s3cret", inner: { $ADAR: "audit", b: [1, 2, { c: "d" }] } },
        ops: { $ADAR: "ops", n: 7 },
        list: [{ x: null }, "y"],
      },
    });
    const expected = await seeded(() => referenceEncrypt(packet()));
    const enc: any = await seeded(() => new Secured(db, {}, self).encrypt(packet() as any));

    expect(JSON.stringify(enc.data)).to.equal(JSON.stringify(expected.data));
    // The role keys are RSA-wrapped with fresh padding, so compare them unwrapped
    const forNode = recoverPasswords(enc.$ADAC[0], self.private);
    expect(forNode).to.deep.equal({ admin: expected.passwords.admin, audit: expected.passwords.audit });
    expect(recoverPasswords(enc.$ADAC[1], own.prv)).to.deep.equal({ ops: expected.passwords.ops });
  });

  it("derives each role key once, off the event loop, and every object still opens", async () => {
    const sync = nodeCrypto.pbkdf2Sync;
    const async = nodeCrypto.pbkdf2;
    let syncCalls = 0;
    const derivations: number[] = [];
    nodeCrypto.pbkdf2Sync = (...a: any[]) => {
      syncCalls++;
      return sync(...a);
    };
    nodeCrypto.pbkdf2 = (...a: any[]) => {
      derivations.push(a[2]);
      return async(...a);
    };
    let enc: any;
    try {
      const data: any = {};
      for (let n = 0; n < 20; n++) data["v" + n] = { $ADAR: n % 2 ? "a" : "b", n };
      const secured = new Secured(db, {}, self);
      enc = await secured.encrypt(
        packetFor([{ ref: "node0", type: ADACType.Node, roles: ["a", "b"] }], data)
      );
      // Every object of a role carries that role's salt, with its own IV
      const salts = new Set<string>();
      const ivs = new Set<string>();
      for (let n = 0; n < 20; n++) {
        const raw = Buffer.from(enc.data["v" + n].$ADENC, "base64");
        salts.add(raw.subarray(0, 64).toString("hex"));
        ivs.add(raw.subarray(64, 80).toString("hex"));
      }
      expect(salts.size).to.equal(2);
      expect(ivs.size).to.equal(20);
      const dec = await openData(secured, enc, recoverPasswords(enc.$ADAC[0], self.private));
      for (let n = 0; n < 20; n++) expect(dec["v" + n].n).to.equal(n);
    } finally {
      nodeCrypto.pbkdf2Sync = sync;
      nodeCrypto.pbkdf2 = async;
    }
    expect(syncCalls).to.equal(0);
    // Two role passwords (1000 rounds), then one key per role (10000 rounds)
    // for the encrypting; the 20 opened above each derive their own
    expect(derivations.slice(0, 4)).to.deep.equal([1000, 1000, 10000, 10000]);
    expect(derivations.length).to.equal(4 + 20);
  });

  it("overLimit counts $ADAC entries, the roles across them and the $ADAR objects", () => {
    const adac = (n: number, roles = 1) =>
      Array.from({ length: n }, (_, i) => ({ ref: "r" + i, type: ADACType.PubKey, roles: Array.from({ length: roles }, (_, r) => "x" + r) }));
    expect(Secured.overLimit({ $ADAC: adac(100), data: {} } as any)).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: adac(101), data: {} } as any)).to.contain("at most 100 entries");
    expect(Secured.overLimit({ $ADAC: adac(2, 51), data: {} } as any)).to.contain("at most 100 roles");
    expect(Secured.overLimit({ $ADAC: adac(3), data: {} } as any, { maxAdac: 2 })).to.contain("at most 2 entries");

    const data: any = {};
    for (let n = 0; n < 1000; n++) data["k" + n] = { $ADAR: "a" };
    expect(Secured.overLimit({ $ADAC: adac(1), data } as any)).to.equal(undefined);
    data.extra = { $ADAR: "a" };
    expect(Secured.overLimit({ $ADAC: adac(1), data } as any)).to.contain("at most 1000 objects");
    expect(Secured.overLimit({ $ADAC: adac(1), data } as any, { maxNodes: 5000 })).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: adac(1), data: [{ $ADAR: "a" }, { $ADAR: "a" }] } as any, { maxNodes: 1 })).to.contain("at most 1");
  });

  it("refuses a packet whose $ADAC or roles are not the expected shape, in overLimit and in encrypt()", async () => {
    const bad: any[] = [
      null,
      [],
      { $ADAC: "x", data: {} },
      { $ADAC: { length: 1, 0: { ref: "node0", type: "node", roles: ["a"] } }, data: {} },
      { $ADAC: [null], data: {} },
      { $ADAC: [["node0"]], data: {} },
      { $ADAC: [{ ref: "node0", type: ADACType.Node, roles: "admin" }], data: {} },
      { $ADAC: [{ ref: "node0", type: ADACType.Node, roles: ["a", { b: 1 }] }], data: {} },
      { $ADAC: [{ ref: "node0", type: ADACType.Node, roles: ["a"] }], data: "text" },
      { $ADAC: [{ ref: "node0", type: ADACType.Node, roles: ["a"] }] },
    ];
    for (const packet of bad) {
      const label = JSON.stringify(packet);
      expect(Secured.overLimit(packet), label).to.be.a("string");
      let err: any;
      await new Secured(db, {}, self).encrypt(packet).catch((e) => (err = e));
      expect(err, label).to.be.instanceOf(Error);
    }
  });

  it("refuses data that holds one object twice or inside itself, or is nested too deep", () => {
    const adac = [{ ref: "node0", type: ADACType.Node, roles: ["a"] }];
    const shared = { $ADAR: "a", v: 1 };
    expect(Secured.overLimit({ $ADAC: adac, data: { x: shared, y: shared } } as any)).to.contain("same object");
    const loop: any = { $ADAR: "a" };
    loop.self = loop;
    expect(Secured.overLimit({ $ADAC: adac, data: loop } as any)).to.contain("same object");
    let deep: any = {};
    const root = deep;
    for (let n = 0; n < Secured.MAX_DEPTH; n++) deep = deep.next = {};
    expect(Secured.overLimit({ $ADAC: adac, data: root } as any)).to.contain("nested at most");
    const wide: any = {};
    for (let n = 0; n <= Secured.MAX_OBJECTS; n++) wide["k" + n] = {};
    expect(Secured.overLimit({ $ADAC: adac, data: wide } as any)).to.contain("at most 100000 objects");
  });

  it("limits how deep objects with $ADAR nest (8 unless set)", async () => {
    const adac = () => [{ ref: "node0", type: ADACType.Node, roles: ["a"] }];
    const nested = (levels: number) => {
      const root: any = {};
      let at = root;
      for (let n = 0; n < levels; n++) at = at.inner = { $ADAR: "a", plain: { v: n } };
      return root;
    };
    expect(Secured.overLimit({ $ADAC: adac(), data: nested(8) } as any)).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: adac(), data: nested(9) } as any)).to.contain("nested at most 8 deep");
    expect(Secured.overLimit({ $ADAC: adac(), data: nested(9) } as any, { maxAdarDepth: 9 })).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: adac(), data: nested(3) } as any, { maxAdarDepth: 2 })).to.contain("at most 2 deep");

    const secured = new Secured(db, {}, self);
    let err: any;
    await secured.encrypt({ $ADAC: adac(), data: nested(3) } as any, { maxAdarDepth: 2 }).catch((e) => (err = e));
    expect(err.message).to.contain("at most 2 deep");
    const enc: any = await secured.encrypt({ $ADAC: adac(), data: nested(8) } as any);
    const dec = await openData(secured, enc, recoverPasswords(enc.$ADAC[0], self.private));
    let at = dec;
    for (let n = 0; n < 8; n++) {
      at = at.inner;
      expect(at.plain.v).to.equal(n);
    }
  });

  it("stops when the ciphertext of every level together would pass maxOutputBytes", async () => {
    const adac = () => [{ ref: "node0", type: ADACType.Node, roles: ["a"] }];
    const data = () => ({ a: { $ADAR: "a", text: "x".repeat(3000) }, b: { $ADAR: "a", text: "y".repeat(3000) } });
    // Each object is about 4.1k characters of base64, the wrapped role key
    // under 1k: one object fits in 5000, two do not
    let err: any;
    await new Secured(db, {}, self).encrypt({ $ADAC: adac(), data: data() } as any, { maxOutputBytes: 5000 }).catch((e) => (err = e));
    expect(err.message).to.contain("too large");
    const enc: any = await new Secured(db, {}, self).encrypt({ $ADAC: adac(), data: data() } as any, { maxOutputBytes: 10000 });
    expect(enc.data.a.$ADENC).to.be.a("string");
    expect(enc.data.b.$ADENC).to.be.a("string");
  });

  it("limits the length of each role name (256 unless set)", async () => {
    const entry = (role: string) => [{ ref: "node0", type: ADACType.Node, roles: [role] }];
    expect(Secured.overLimit({ $ADAC: entry("r".repeat(256)), data: {} } as any)).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: entry("r".repeat(257)), data: {} } as any)).to.contain("at most 256 bytes");
    expect(Secured.overLimit({ $ADAC: entry("r".repeat(20)), data: {} } as any, { maxRoleLength: 10 })).to.contain("at most 10");
    // Counted as JSON writes it, in UTF-8 bytes
    expect(Secured.overLimit({ $ADAC: entry("é".repeat(128)), data: {} } as any)).to.equal(undefined);
    expect(Secured.overLimit({ $ADAC: entry("é".repeat(129)), data: {} } as any)).to.contain("at most 256 bytes");
    expect(Secured.overLimit({ $ADAC: entry('"'.repeat(129)), data: {} } as any)).to.contain("at most 256 bytes");
    let err: any;
    await new Secured(db, {}, self).encrypt({ $ADAC: entry("r".repeat(257)), data: {} } as any).catch((e) => (err = e));
    expect(err.message).to.contain("at most 256 bytes");
  });

  it("accepts recipient keys of 1024 to 8192 bits with a usual exponent and refuses other keys", async function () {
    // It generates RSA keys, which on a slow machine can take longer than mocha allows by default
    this.timeout(30000);
    const data = () => ({ v: { $ADAR: "a", n: 1 } });
    for (const bits of [1024, 3072, 4096]) {
      const g = new KeyPair("rsa").generate(bits);
      const enc: any = await new Secured(db, {}, self).encrypt(
        packetFor([{ ref: g.pub.pkcs8pem, type: ADACType.PubKey, roles: ["a"] }], data())
      );
      expect(recoverPasswords(enc.$ADAC[0], g.prv.pkcs8pem)).to.have.property("a");
    }
    const small = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 512 }).publicKey.export({ type: "spki", format: "pem" });
    const ec = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" });
    for (const [ref, message] of [
      [small, "1024 to 8192 bits"],
      [
        nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 1024, publicExponent: 65539 }).publicKey.export({ type: "spki", format: "pem" }),
        "public exponent of at most 65537",
      ],
      [ec, "not an RSA public key"],
      ["not a key", "not an RSA public key"],
    ]) {
      let err: any;
      await new Secured(db, {}, self)
        .encrypt(packetFor([{ ref, type: ADACType.PubKey, roles: ["a"] }], data()))
        .catch((e) => (err = e));
      expect(err?.message, message).to.contain(message);
    }
  });

  it("counts the wrapped role keys against maxOutputBytes before any RSA work, never below what is written", async () => {
    const roles = Array.from({ length: 100 }, (_, i) => "rôle-☃-𝄞-" + i);
    const packet = () => packetFor([{ ref: "node0", type: ADACType.Node, roles: roles.slice() }], {});
    const sizeOf = (S: any) => S.wrappedSize.bind(S);
    const enc: any = await new Secured(db, {}, self).encrypt(packet());
    const written = (enc.$ADAC[0].roles as string).length;
    const tmp: any = {};
    for (const r of roles) tmp[r] = "x".repeat(64);
    const estimate = sizeOf(Secured)(JSON.stringify(tmp), 2048);
    expect(estimate).to.be.at.least(written);
    let err: any;
    await new Secured(db, {}, self).encrypt(packet(), { maxOutputBytes: written - 1 }).catch((e) => (err = e));
    expect(err.message).to.contain("too large");
  });

  it("reads recipient keys only up to 16 KB (unless set), takes PKCS#1 and SPKI public keys, and no private key", async () => {
    const pair = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spki = pair.publicKey.export({ type: "spki", format: "pem" });
    const pkcs1 = pair.publicKey.export({ type: "pkcs1", format: "pem" });
    const prv = pair.privateKey.export({ type: "pkcs8", format: "pem" });
    const data = () => ({ v: { $ADAR: "a", n: 1 } });
    for (const ref of [spki, pkcs1]) {
      const enc: any = await new Secured(db, {}, self).encrypt(packetFor([{ ref, type: ADACType.PubKey, roles: ["a"] }], data()));
      expect(recoverPasswords(enc.$ADAC[0], prv)).to.have.property("a");
    }
    let err: any;
    await new Secured(db, {}, self).encrypt(packetFor([{ ref: prv, type: ADACType.PubKey, roles: ["a"] }], data())).catch((e) => (err = e));
    expect(err.message).to.contain("not an RSA public key");

    const long = spki + " ".repeat(16 * 1024);
    expect(Secured.overLimit(packetFor([{ ref: long, type: ADACType.PubKey, roles: ["a"] }], data()))).to.contain("at most 16384 characters");
    expect(Secured.overLimit(packetFor([{ ref: spki, type: ADACType.PubKey, roles: ["a"] }], data()), { maxKeyBytes: 100 })).to.contain("at most 100 characters");
    err = undefined;
    await new Secured(db, {}, self).encrypt(packetFor([{ ref: long, type: ADACType.PubKey, roles: ["a"] }], data())).catch((e) => (err = e));
    expect(err.message).to.contain("at most 16384 characters");
    // A stream's key from the store is held to the same length
    const streamDb: any = { get: async () => ({ public: long }) };
    err = undefined;
    await new Secured(streamDb, {}, self).encrypt(packetFor([{ ref: "s", type: ADACType.Stream, roles: ["a"] }], data())).catch((e) => (err = e));
    expect(err.message).to.contain("at most 16384 characters");
  });

  it("limits the RSA blocks role keys are wrapped in, larger keys counting for more", async () => {
    const roles = Array.from({ length: 20 }, (_, i) => "role-" + i);
    const big = new KeyPair("rsa").generate(4096);
    const packet = (ref: string, type: any) => packetFor([{ ref, type, roles: roles.slice() }], {});
    // About 2000 bytes of role keys: some 21 blocks with a 2048-bit key
    await new Secured(db, {}, self).encrypt(packet("node0", ADACType.Node), { maxRsaBlocks: 30 });
    let err: any;
    await new Secured(db, {}, self).encrypt(packet("node0", ADACType.Node), { maxRsaBlocks: 15 }).catch((e) => (err = e));
    expect(err.message).to.contain("too many RSA blocks");
    // The same with a 4096-bit key counts four times as much
    err = undefined;
    await new Secured(db, {}, self).encrypt(packet(big.pub.pkcs8pem, ADACType.PubKey), { maxRsaBlocks: 30 }).catch((e) => (err = e));
    expect(err.message).to.contain("too many RSA blocks");
    const enc: any = await new Secured(db, {}, self).encrypt(packet(big.pub.pkcs8pem, ADACType.PubKey));
    expect(Object.keys(recoverPasswords(enc.$ADAC[0], big.prv.pkcs8pem))).to.have.length(20);
  });

  it("treats role names such as constructor and __proto__ as plain names", async () => {
    const secured = new Secured(db, {}, self);
    const enc: any = await secured.encrypt(
      packetFor([{ ref: "node0", type: ADACType.Node, roles: ["constructor", "__proto__"] }], {
        c: { $ADAR: "constructor", v: 1 },
        p: { $ADAR: "__proto__", v: 2 },
      })
    );
    const passwords = recoverPasswords(enc.$ADAC[0], self.private);
    expect(Object.keys(passwords).sort()).to.deep.equal(["__proto__", "constructor"]);
    expect(enc.data.c.$ADENC).to.be.a("string");
    expect(enc.data.p.$ADENC).to.be.a("string");
  });

  it("rejects instead of hanging when a recipient key cannot be used", async () => {
    let err: any;
    await new Secured(db, {}, self)
      .encrypt(packetFor([{ ref: "not a key", type: ADACType.PubKey, roles: ["a"] }], { v: { $ADAR: "a" } }))
      .catch((e) => (err = e));
    expect(err).to.not.equal(undefined);
  });
});
