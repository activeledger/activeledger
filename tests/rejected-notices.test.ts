import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { App, us_listen_socket, us_listen_socket_close, us_socket_local_port } from "uWebSockets.js";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "../packages/crypto/src";
import { Host } from "../packages/network/src/network/host";
import { HybridApi } from "../packages/network/src/network/hybridApi";
import { startHybridP2P } from "../packages/network/src/network/hybridP2P";
import { FeedSession, registerHybridRoutes, toSse } from "../packages/network/src/network/hybridRoutes";
import { REJECTED_BATCH, REJECTED_MAX, RejectedNotices } from "../packages/network/src/network/rejectedNotices";
import { P2PServer } from "../packages/activep2p/src";
import { HttpUpstream, identityFrom } from "../packages/hybrid/src/http-upstream";
import { P2PUpstream } from "../packages/hybrid/src/p2p-upstream";

// What a supernode tells the hybrids that follow it about the transactions it
// refused: kept in memory, sent on the feed, resumed by place.

const until = async (cond: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).to.equal(true);
};
const umids = (batch: any) => (batch?.rejected ?? []).map((n: any) => n.umid);

describe("RejectedNotices", () => {
  it("keeps nothing until a feed asks, and nothing once the last one has gone", () => {
    const r = new RejectedNotices();
    r.note("early", "contract");
    const a = r.open("")!;
    const b = r.open("")!;
    expect(a.next()).to.equal(undefined);
    r.note("u1", "contract");
    a.close();
    a.close(); // once only
    r.note("u2", "contract");
    b.close();
    r.note("late", "contract");
    expect(umids(r.open("")!.next())).to.deep.equal(["u1", "u2"]);
  });

  it("gives the id, the time and the reason, and `other` for one it does not know", () => {
    const r = new RejectedNotices(() => true, () => 42);
    const feed = r.open("")!;
    for (const c of ["contract", "signature", "timeout", "state", "network", "other", undefined, "x"]) r.note("u", c);
    const { rejected } = feed.next()!;
    expect(rejected[0]).to.deep.equal({ umid: "u", time: 42, class: "contract" });
    expect(rejected.map((n) => n.class)).to.deep.equal(["contract", "signature", "timeout", "state", "network", "other", "other", "other"]);
  });

  it("holds the newest ones only, and sends them in batches", () => {
    const r = new RejectedNotices();
    const feed = r.open("")!;
    for (let i = 0; i < REJECTED_MAX + 7; i++) r.note(`u${i}`, "state");
    const all: string[] = [];
    for (let batch = feed.next(); batch; batch = feed.next()) {
      expect(batch.rejected.length).to.be.at.most(REJECTED_BATCH);
      all.push(...umids(batch));
    }
    expect(all).to.have.length(REJECTED_MAX);
    expect([all[0], all[all.length - 1]]).to.deep.equal(["u7", `u${REJECTED_MAX + 6}`]);
  });

  it("resumes where a feed got to, and from the oldest held for a place it does not know", () => {
    const r = new RejectedNotices();
    const first = r.open("")!;
    r.note("u1", "state");
    const { cursor } = first.next()!;
    r.note("u2", "state");
    first.close();
    expect(umids(r.open(cursor)!.next())).to.deep.equal(["u2"]);
    const [epoch] = cursor.split("-");
    for (const from of ["", "other-1", `${epoch}-99`, `${epoch}--1`, `${epoch}-x`, epoch]) {
      expect(umids(r.open(from)!.next()), from).to.deep.equal(["u1", "u2"]);
    }
  });

  it("is off when the node says so", () => {
    const before = ActiveOptions.get<any>("hybridSendRejected", undefined);
    try {
      for (const [value, on] of [[undefined, true], [true, true], [false, false], ["false", false]] as const) {
        ActiveOptions.set("hybridSendRejected", value as any);
        expect(Host.hybridSendRejected(), String(value)).to.equal(on);
      }
    } finally {
      ActiveOptions.set("hybridSendRejected", before);
    }
    const r = new RejectedNotices(() => false);
    expect(r.open("")).to.equal(undefined);
    r.note("u1", "contract");
    expect((r as any).ring).to.have.length(0);
  });
});

describe("FeedSession and refused transactions", () => {
  const api = (rejected: RejectedNotices, items: any[] = []) =>
    ({ rejected, feedSince: async () => items.splice(0), head: async () => "", minVersion: () => undefined, build: () => undefined }) as any;
  const session = (a: any, out: any[], from?: string, ready = () => true, write = (_e: any) => true) =>
    new FeedSession(a, (e) => (out.push(e), write(e)), "", 60_000, 60_000, Date.now, async () => true, () => {}, () => {}, ready, from);

  it("sends them before the items, each once, and only while nothing waits", async () => {
    const notices = new RejectedNotices();
    const out: any[] = [];
    let ready = true;
    const s = session(api(notices, [{ cursor: "umid:1,a", item: {} }]), out, "", () => ready);
    await s.start();
    notices.note("u1", "contract");
    ready = false;
    await s.tick();
    expect(out.map((e) => e.type)).to.deep.equal(["heartbeat"]);
    ready = true;
    await s.tick();
    await s.tick();
    expect(out.map((e) => e.type)).to.deep.equal(["heartbeat", "rejected", "item"]);
    s.stop();
    notices.note("u2", "contract");
    expect((notices as any).seq).to.equal(1);
  });

  it("sends them between pages of items, to a hybrid that is still catching up", async () => {
    const notices = new RejectedNotices();
    const out: any[] = [];
    const page = Array.from({ length: 50 }, (_, i) => ({ cursor: `umid:1,${i}`, item: {} }));
    // The client takes two pages, and the socket is full until the next time
    let pages = 0;
    const s = session({ ...api(notices), feedSince: async () => (pages++, page) }, out, "", () => pages < 2);
    await s.start();
    notices.note("u1", "contract");
    await s.tick();
    expect(out.filter((e) => e.type === "item")).to.have.length(100);
    expect(out.filter((e) => e.type === "rejected").map((e) => e.rejected[0].umid)).to.deep.equal(["u1"]);
    s.stop();
  });

  it("sends none to a hybrid that did not ask, and keeps none for it", async () => {
    const notices = new RejectedNotices();
    const out: any[] = [];
    const s = session(api(notices), out);
    await s.start();
    notices.note("u1", "contract");
    await s.tick();
    s.stop();
    expect(out.map((e) => e.type)).to.deep.equal(["heartbeat"]);
    expect((notices as any).seq).to.equal(0);
  });

  it("stops when the client has gone, and a session stopped before its start holds nothing open", async () => {
    const notices = new RejectedNotices();
    const s = session(api(notices), [], "", () => true, (e) => e.type !== "rejected");
    await s.start();
    notices.note("u1", "contract");
    await s.tick();
    expect((notices as any).readers).to.equal(0);
    const t = session(api(notices), [], "");
    t.stop();
    await t.start();
    expect((notices as any).readers).to.equal(0);
  });

  it("is an event of its own, without an id that would move the cursor", () => {
    const rejected = [{ umid: "u1", time: 1, class: "state" }];
    expect(toSse({ type: "rejected", cursor: "ab-1", rejected })).to.equal(
      `event: rejected\ndata: ${JSON.stringify({ cursor: "ab-1", rejected })}\n\n`
    );
  });
});

describe("refused transactions from a supernode to a hybrid", () => {
  const identity = identityFrom(new ActiveCrypto.KeyPair("rsa").generate() as any);
  const supernode = new ActiveCrypto.KeyPair("rsa").generate();
  let notices: RejectedNotices;
  let api: HybridApi;
  let stops: (() => unknown)[];

  beforeEach(() => {
    notices = new RejectedNotices();
    stops = [];
    const db: any = { get: async () => ({ notFound: true }), allDocs: async () => ({ rows: [] }) };
    api = new HybridApi({
      db,
      events: db,
      registry: { lookup: async () => ({ key: identity.publicPem, type: "rsa", endpoints: [] }), list: async () => [] },
      ledgerConfig: () => ({}),
      setupStreamId: () => "setup",
      banned: () => new Set(),
      rejected: notices,
    });
  });
  afterEach(async () => {
    for (const stop of stops.reverse()) await stop();
  });

  const overHttp = async () => {
    const app = App();
    registerHybridRoutes(app, api, { maxFeeds: () => 4 });
    const socket = await new Promise<us_listen_socket>((r) => app.listen("127.0.0.1", 0, (s) => r(s as us_listen_socket)));
    stops.push(() => us_listen_socket_close(socket));
    return new HttpUpstream({ host: "127.0.0.1", port: us_socket_local_port(socket), identity });
  };
  const overP2P = async () => {
    const server = await startHybridP2P(api, new Set(), {
      port: 0,
      host: "127.0.0.1",
      identity: { type: "rsa", publicKey: supernode.pub.pkcs8pem, privateKey: supernode.prv.pkcs8pem },
      maxFeeds: () => 4,
    });
    stops.push(() => server.close());
    const up = new P2PUpstream({ host: "127.0.0.1", port: server.port, identity, expectedPeerKey: supernode.pub.pkcs8pem });
    stops.push(() => up.close());
    return up;
  };
  const follow = (up: HttpUpstream | P2PUpstream, rejected?: any) => {
    const abort = new AbortController();
    let beats = 0;
    const done = up.feed("", async () => undefined, abort.signal, () => beats++, rejected);
    return { beats: () => beats, end: async () => (abort.abort(), done) };
  };

  for (const [name, connect] of [["HTTP", overHttp], ["P2P", overP2P]] as const) {
    it(`arrive over ${name}, and not again after a reconnect`, async function () {
      this.timeout(10_000);
      const up = await connect();
      const got: any[] = [];
      const heard = (e: any) => got.push(e);
      const first = follow(up, { from: "", heard });
      await until(() => first.beats() > 0);
      // Which node sends them is known from the handshake
      expect((up as any).peerKey).to.equal(name === "P2P" ? supernode.pub.pkcs8pem : undefined);
      notices.note("u1", "contract");
      await until(() => got.length === 1);
      expect(got[0].rejected[0]).to.include({ umid: "u1", class: "contract" });
      const second = follow(up, { from: got[0].cursor, heard });
      await until(() => second.beats() > 0);
      notices.note("u2", "state");
      await until(() => got.length === 2);
      expect(umids(got[1])).to.deep.equal(["u2"]);
      await first.end().catch(() => undefined);
      await second.end();
    });

    it(`are not sent over ${name} to a hybrid that does not ask for them`, async function () {
      this.timeout(10_000);
      const feed = follow(await connect());
      await until(() => feed.beats() > 0);
      expect((notices as any).readers).to.equal(0);
      await feed.end();
    });
  }
  it("a supernode that does not know of them: the feed is as before, over HTTP and P2P", async function () {
    this.timeout(10_000);
    const beat = { head: "umid:1,a", time: 1 };
    const asked: string[] = [];
    const server = http.createServer((req, res) => {
      // An earlier release reads `from` alone
      asked.push(new URL(req.url as string, "http://x").searchParams.get("from") as string);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: heartbeat\ndata: ${JSON.stringify(beat)}\n\nid: umid:1,a\ndata: {"umid":"a"}\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stops.push(() => (server.closeAllConnections(), server.close()));
    const p2p = await P2PServer.listen({
      port: 0,
      host: "127.0.0.1",
      identity: { type: "rsa", publicKey: supernode.pub.pkcs8pem, privateKey: supernode.prv.pkcs8pem },
      isKnownPeer: async () => true,
    });
    stops.push(() => p2p.close());
    p2p.on("connection", (conn: any) =>
      conn.handle("feed", async (p: any) => {
        asked.push(p.from);
        conn.push("feed", { type: "heartbeat", ...beat });
        conn.push("feed", { type: "item", cursor: "umid:1,a", item: { umid: "a" } });
        return { ok: true };
      })
    );
    const overP2P = new P2PUpstream({ host: "127.0.0.1", port: p2p.port, identity, expectedPeerKey: supernode.pub.pkcs8pem });
    stops.push(() => overP2P.close());
    for (const up of [new HttpUpstream({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, identity }), overP2P]) {
      const abort = new AbortController();
      const got: string[] = [];
      const heard: any[] = [];
      const done = up.feed("umid:0,z", async (_c, item) => void got.push(item.umid), abort.signal, (head) => got.push(head), {
        from: "",
        heard: (e) => heard.push(e),
      });
      await until(() => got.length === 2);
      abort.abort();
      await done;
      expect(got).to.deep.equal(["umid:1,a", "a"]);
      expect(heard).to.deep.equal([]);
    }
    expect(asked).to.deep.equal(["umid:0,z", "umid:0,z"]);
  });
});
