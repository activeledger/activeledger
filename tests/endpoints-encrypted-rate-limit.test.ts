import { expect } from "chai";
import "mocha";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { Endpoints } from "../packages/network/src/network/endpoints";
import { Home } from "../packages/network/src/network/home";

// A request that needs an RSA decrypt from an address that is not a
// neighbour takes one token for each "|" separated block of its ciphertext:
// security.encryptedBlockBurst blocks at once (default 1400), then
// security.encryptedBlockRate more each second (default 500). A request
// asking for more blocks than the address has left is answered 429 before
// any decrypt.
describe("postConvertor encrypted block limit", () => {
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
    // Stands in for the RSA work: counted, never reached when refused
    decrypt: () => (decrypts++, plain),
    neighbourhood: {
      checkFirewall: (remote: string, ref?: string) =>
        remote === "10.0.0.2" && (ref === undefined || ref === "peer"),
      isMember: (ref: string) => ref === "peer",
      get: () => ({ verifySignature: () => true }),
    },
  });

  const cipher = (blocks: number) => new Array(blocks).fill("QUJD").join("|");

  const send = (remote: string, blocks = 1) =>
    Endpoints.postConvertor(host(), cipher(blocks), true, remote).then(
      () => "ok",
      (e: any) => e
    );

  const packet = (remote: string, blocks: number) =>
    Endpoints.postConvertor(
      host(),
      JSON.stringify({ $neighbour: { reference: "peer" }, $enc: true, $packet: cipher(blocks) }),
      false,
      remote
    ).then(
      () => "ok",
      (e: any) => e
    );

  const limited = { statusCode: 429, content: "Too Many Encrypted Requests" };

  it("counts the blocks of a ciphertext", () => {
    expect(Endpoints.decryptBlocks("abc")).to.equal(1);
    expect(Endpoints.decryptBlocks(cipher(1400))).to.equal(1400);
  });

  it("lets one large request use the whole budget, then refuses before decrypting", async () => {
    expect(await send("10.1.1.1", 1400)).to.equal("ok");
    expect(decrypts).to.equal(1);
    expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
    expect(decrypts).to.equal(1);
  });

  it("lets many small requests through within the budget", async () => {
    for (let i = 0; i < 1000; i++) expect(await send("10.1.1.1", 1)).to.equal("ok");
    expect(await send("10.1.1.1", 401)).to.deep.equal(limited);
    expect(await send("10.1.1.1", 400)).to.equal("ok");
    expect(decrypts).to.equal(1001);
  });

  it("refuses a request larger than the budget without taking anything", async () => {
    expect(await send("10.1.1.1", 1401)).to.deep.equal(limited);
    expect(decrypts).to.equal(0);
    expect(await send("10.1.1.1", 1400)).to.equal("ok");
  });

  it("keeps a budget for each address", async () => {
    await send("10.1.1.1", 1400);
    expect(await send("10.1.1.1")).to.deep.equal(limited);
    expect(await send("10.1.1.2", 1400)).to.equal("ok");
  });

  it("refills 500 blocks a second", async () => {
    await send("10.1.1.1", 1400);
    now += 1000;
    expect(await send("10.1.1.1", 500)).to.equal("ok");
    expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
  });

  it("follows security.encryptedBlockRate and encryptedBlockBurst", async () => {
    ActiveOptions.set("security", { encryptedBlockRate: 1000, encryptedBlockBurst: 2000 });
    expect(await send("10.1.1.1", 2000)).to.equal("ok");
    expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
    now += 100;
    expect(await send("10.1.1.1", 100)).to.equal("ok");
  });

  it("never allows fewer blocks than a request of the client limit needs", async () => {
    ActiveOptions.set("security", { encryptedBlockBurst: 10 });
    // 128 KiB of plaintext at 100 characters a block
    expect(await send("10.1.1.1", 1311)).to.equal("ok");
  });

  it("sizes the budget for a full request with this node's key", async () => {
    const saved = Home.identity;
    const keys = new ActiveCrypto.KeyPair("rsa").generate(1024);
    Home.identity = new ActiveCrypto.KeyPair("rsa", keys.prv.pkcs8pem);
    try {
      // 128 KiB at 1024 / 8 - 42 = 86 characters a block
      const full = Math.ceil((128 * 1024) / 86);
      expect(Home.identity.decryptBlocksFor(128 * 1024)).to.equal(full);
      expect(await send("10.1.1.1", full)).to.equal("ok");
      expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
    } finally {
      Home.identity = saved;
    }
  });

  it("does not limit a neighbour's address", async () => {
    for (let i = 0; i < 5; i++) expect(await send("10.0.0.2", 1400)).to.equal("ok");
  });

  it("charges a neighbour packet that is not from a member at its own address", async () => {
    expect(await packet("10.1.1.1", 1400)).to.equal("ok");
    expect(await packet("10.1.1.1", 1)).to.deep.equal(limited);
    expect(decrypts).to.equal(1);
    for (let i = 0; i < 5; i++) expect(await packet("10.0.0.2", 1400)).to.equal("ok");
  });

  it("refuses a $packet that is not a string before charging or decrypting", async () => {
    for (const odd of [{ a: "x|y" }, ["x", "y"], 5, { type: "Buffer", data: [1, 2] }]) {
      let caught: any;
      await Endpoints.postConvertor(
        host(),
        JSON.stringify({ $neighbour: { reference: "peer" }, $enc: true, $packet: odd }),
        false,
        "10.1.1.1"
      ).catch((e: any) => (caught = e));
      expect(caught, JSON.stringify(odd)).to.deep.equal({ statusCode: 500, content: "Decryption Error" });
    }
    expect(decrypts).to.equal(0);
    // Nothing was taken
    expect(await send("10.1.1.1", 1400)).to.equal("ok");
  });

  it("charges a Buffer body by the same string it decrypts", async () => {
    const seen: string[] = [];
    const h = host();
    h.decrypt = (text: string) => (seen.push(text), plain);
    const body = Buffer.from(cipher(1400));
    expect(await Endpoints.postConvertor(h, body, true, "10.1.1.1").then(() => "ok")).to.equal("ok");
    expect(seen).to.deep.equal([body.toString()]);
    expect(seen[0].split("|")).to.have.length(Endpoints.decryptBlocks(seen[0]));
    expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
  });

  it("charges a $packet by the same string it decrypts", async () => {
    const seen: string[] = [];
    const h = host();
    h.decrypt = (text: string) => (seen.push(text), plain);
    const $packet = cipher(700);
    await Endpoints.postConvertor(
      h,
      JSON.stringify({ $neighbour: { reference: "peer" }, $enc: true, $packet }),
      false,
      "10.1.1.1"
    );
    expect(seen).to.deep.equal([$packet]);
    expect(await send("10.1.1.1", 700)).to.equal("ok");
    expect(await send("10.1.1.1", 1)).to.deep.equal(limited);
  });

  it("charges IPv6 addresses by /64", async () => {
    await send("2001:db8:1:2::1", 1400);
    expect(await send("2001:db8:1:2::99")).to.deep.equal(limited);
    expect(await send("2001:db8:1:3::1")).to.equal("ok");
  });

  it("drops only refilled buckets when the table is full, then shares one bucket", () => {
    // Fill the table with buckets that each owe blocks
    for (let i = 0; i < 4096; i++) {
      expect(Endpoints.takeDecryptToken(`10.2.${i >> 8}.${i & 255}`, 1400)).to.equal(true);
    }
    // No bucket can be dropped: new addresses share 4 x 1400 blocks
    for (let i = 0; i < 4; i++) {
      expect(Endpoints.takeDecryptToken(`10.3.0.${i}`, 1400), String(i)).to.equal(true);
    }
    expect(Endpoints.takeDecryptToken("10.3.1.1", 1)).to.equal(false);
    // Once the oldest buckets have refilled they are dropped for new ones
    now += 3000;
    expect(Endpoints.takeDecryptToken("10.4.0.1", 1400)).to.equal(true);
    expect(Endpoints.takeDecryptToken("10.4.0.1", 1)).to.equal(false);
  });
});

describe("postConvertor binary bodies", () => {
  it("gives $tx from a binary body as JSON would", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const body = await ActiveClone.serialize({
      $tx: {
        $i: { a: { n: NaN, inf: Infinity, when: new Date(0), set: new Set([1]), bytes: new Uint8Array([7]) } },
      },
      $sigs: { a: "s" },
    });
    const out: any = await Endpoints.postConvertor({} as any, body, false, "10.1.1.1");
    expect(out.body.$tx).to.deep.equal({
      $i: { a: { n: null, inf: null, when: "1970-01-01T00:00:00.000Z", set: {}, bytes: { "0": 7 } } },
    });
  });

  it("refuses binary bodies with shared or cyclic objects, quickly", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const cyclic: any = { a: 1 };
    cyclic.self = cyclic;
    // Each level repeats the one below 64 times: written out it would be huge
    let wide: any = { leaf: "x".repeat(100) };
    for (let i = 0; i < 6; i++) wide = Array(64).fill(wide);
    for (const $tx of [{ $i: cyclic }, { $i: wide }]) {
      const body = await ActiveClone.serialize({ $tx, $sigs: { a: "s" } });
      const started = Date.now();
      let caught: any;
      await Endpoints.postConvertor({} as any, body, false, "10.1.1.1").catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({ statusCode: 400, content: "Invalid Transaction" });
      expect(Date.now() - started).to.be.below(1000);
    }
  });

  it("refuses a large array or typed array without listing its entries", async () => {
    const big = new Array(Endpoints.TREE_MAX_NODES + 10).fill(0);
    const started = Date.now();
    expect(Endpoints.reservedKey({ $tx: { $i: { big } } })).to.equal(Endpoints.TREE_TOO_LARGE);
    expect(Endpoints.treeProblem({ $tx: { $i: { big } } })).to.equal(Endpoints.TREE_TOO_LARGE);
    expect(Date.now() - started).to.be.below(100);

    const { ActiveClone } = await import("@activeledger/activeutilities");
    const typed = new Uint8Array(Endpoints.TREE_MAX_NODES + 10);
    const body = await ActiveClone.serialize({ $tx: { $i: { typed } }, $sigs: { a: "s" } });
    let caught: any;
    await Endpoints.postConvertor({} as any, body, false, "10.1.1.1").catch((e: any) => (caught = e));
    expect(caught).to.deep.equal({ statusCode: 400, content: "Invalid Transaction" });
  });

  it("counts a typed array by its elements, so a 1 MB buffer is taken", () => {
    expect(Endpoints.treeProblem({ $tx: { $i: { raw: Buffer.alloc(1024 * 1024) } } })).to.equal(undefined);
  });

  it("allows one value for every two bytes of security.maxRequestBytes", function () {
    // Builds and walks an array of about eight million values: slow on a busy runner
    this.timeout(60000);
    const original = ActiveOptions.get<any>("security", {});
    try {
      ActiveOptions.set("security", { ...original, maxRequestBytes: undefined });
      expect(Endpoints.TREE_MAX_NODES).to.equal(8 * 1024 * 1024);
      // A 16 MB JSON array of single digits
      const values = new Array(8 * 1024 * 1024 - 100).fill(1);
      expect(Endpoints.treeProblem({ $tx: { $i: { values } } })).to.equal(undefined);
      ActiveOptions.set("security", { ...original, maxRequestBytes: 64 * 1024 * 1024 });
      expect(Endpoints.TREE_MAX_NODES).to.equal(32 * 1024 * 1024);
      ActiveOptions.set("security", { ...original, maxRequestBytes: 1024 });
      expect(Endpoints.TREE_MAX_NODES).to.equal(1_000_000);
    } finally {
      ActiveOptions.set("security", original);
    }
  });

  it("takes a binary body that uses one object in several places, as JSON would give it", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const k = { publicKey: "k", type: "secp256k1" };
    const body = await ActiveClone.serialize({ $tx: { $i: { a: k }, $o: { b: k } }, $sigs: { a: "s" } });
    const out: any = await Endpoints.postConvertor({} as any, body, false, "10.1.1.1");
    expect(out.body.$tx).to.deep.equal({ $i: { a: k }, $o: { b: k } });
    expect(out.body.$tx.$i.a).to.not.equal(out.body.$tx.$o.b);
  });

  it("counts a string found in several places each time, so a small body cannot expand past maxRequestBytes", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const long = { text: "x".repeat(64 * 1024) };
    const body = await ActiveClone.serialize({ $tx: { $i: { list: new Array(10_000).fill(long) } }, $sigs: { a: "s" } });
    expect(body.length).to.be.below(256 * 1024);
    const started = Date.now();
    let caught: any;
    await Endpoints.postConvertor({} as any, body, false, "10.1.1.1").catch((e: any) => (caught = e));
    expect(caught).to.deep.equal({ statusCode: 400, content: "Invalid Transaction" });
    expect(Endpoints.treeProblem({ $tx: { $i: { list: new Array(10_000).fill(long) } } })).to.equal(Endpoints.TREE_TOO_LARGE);
    expect(Date.now() - started).to.be.below(1000);
  });

  it("charges a typed array at about its JSON size, so a small body cannot expand past maxRequestBytes", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const original = ActiveOptions.get<any>("security", {});
    try {
      ActiveOptions.set("security", { ...original, maxRequestBytes: 4 * 1024 * 1024 });
      const body = await ActiveClone.serialize({ $tx: { $i: { a: { raw: new Uint8Array(1024 * 1024) } } }, $sigs: { a: "s" } });
      const started = Date.now();
      let caught: any;
      await Endpoints.postConvertor({} as any, body, false, "10.1.1.1").catch((e: any) => (caught = e));
      expect(caught).to.deep.equal({ statusCode: 400, content: "Invalid Transaction" });
      expect(Endpoints.treeProblem({ $tx: { raw: new Uint8Array(2 * 1024 * 1024) } })).to.equal(Endpoints.TREE_TOO_LARGE);
      expect(Date.now() - started).to.be.below(1000);
    } finally {
      ActiveOptions.set("security", original);
    }
  });

  it("charges a Buffer and other typed arrays at about their JSON size, at the default maxRequestBytes", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const M = 1024 * 1024;
    // Buffer: about 4 bytes for each byte
    expect(Endpoints.treeProblem({ $tx: { raw: Buffer.alloc(M) } })).to.equal(undefined);
    expect(Endpoints.treeProblem({ $tx: { raw: Buffer.alloc(3 * M) } })).to.equal(undefined);
    // Other views: an object keyed by index, about 13 MB for a million elements
    expect(Endpoints.treeProblem({ $tx: { raw: new Uint8Array(M) } })).to.equal(undefined);
    expect(Endpoints.treeProblem({ $tx: { raw: new Uint8Array(3 * M) } })).to.equal(Endpoints.TREE_TOO_LARGE);
    expect(Endpoints.treeProblem({ $tx: { raw: new Float64Array(M) } })).to.equal(Endpoints.TREE_TOO_LARGE);
    expect(Endpoints.treeProblem({ $tx: { raw: new Uint8Array(20 * M) } })).to.equal(Endpoints.TREE_TOO_LARGE);
    const body = await ActiveClone.serialize({ $tx: { $i: { a: { raw: new Uint8Array(1024 * 1024) } } }, $sigs: { a: "s" } });
    const out: any = await Endpoints.postConvertor({} as any, body, false, "10.1.1.1");
    expect(Object.keys(out.body.$tx.$i.a.raw).length).to.equal(1024 * 1024);
  });

  it("still takes a normal binary body", async () => {
    const { ActiveClone } = await import("@activeledger/activeutilities");
    const body = await ActiveClone.serialize({ $tx: { $i: { a: { n: 1 }, b: { n: 1 } } }, $sigs: { a: "s" } });
    const out: any = await Endpoints.postConvertor({} as any, body, false, "10.1.1.1");
    expect(out.body.$tx).to.deep.equal({ $i: { a: { n: 1 }, b: { n: 1 } } });
  });
});
