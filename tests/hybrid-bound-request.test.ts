import { expect } from "chai";
import "mocha";
import * as http from "http";
import { App, TemplatedApp, us_listen_socket, us_listen_socket_close, us_socket_local_port } from "uWebSockets.js";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveCrypto } from "../packages/crypto/src";
import { HybridApi, HybridDb } from "../packages/network/src/network/hybridApi";
import { registerHybridRoutes } from "../packages/network/src/network/hybridRoutes";
import { HttpUpstream, identityFrom } from "../packages/hybrid/src/http-upstream";

// From BOUND_REQUEST_BUILD a supernode only takes a `/h/*` request whose
// signature covers the request itself: method, host, path and body.

class MemDb implements HybridDb {
  docs = new Map<string, any>();
  put(doc: any) {
    this.docs.set(doc._id, doc);
    return this;
  }
  async get(id: string) {
    const d = this.docs.get(id);
    return d ? { ...d } : { notFound: true };
  }
  async allDocs(o: any) {
    const end = o.endkey ? o.endkey.slice(0, -1) + "香" : undefined;
    const keys = [...this.docs.keys()]
      .sort()
      .filter((k) => (o.startkey === undefined || k >= o.startkey) && (end === undefined || k < end));
    return { rows: keys.slice(0, o.limit ?? keys.length).map((k) => ({ _id: k, id: k, ...(o.include_docs ? { doc: this.docs.get(k) } : {}) })) };
  }
}

const generated = new ActiveCrypto.KeyPair("rsa").generate();
const pair = new ActiveCrypto.KeyPair("rsa", generated.prv.pkcs8pem);
const pem = generated.pub.pkcs8pem;
const keyHash = ActiveCrypto.keyHash(pem);
const identity = identityFrom({ prv: { pkcs8pem: generated.prv.pkcs8pem }, pub: { pkcs8pem: pem } });

let clock = 0;
const stamp = () => (clock = Math.max(clock + 1, Date.now()));

/** Headers as a 5.12 hybrid sends them: the key and timestamp signature only */
const oldHeaders = () => {
  const r = ActiveCrypto.signRequest(pair, keyHash, stamp());
  return { "x-hybrid-key": r.key, "x-hybrid-timestamp": String(r.timestamp), "x-hybrid-signature": r.signature };
};

/** Headers with a request signature made for the request described */
const boundHeaders = (binding: ActiveCrypto.RequestBinding) => {
  const headers: Record<string, string> = oldHeaders();
  headers["x-hybrid-request-signature"] = ActiveCrypto.signBoundRequest(
    pair,
    keyHash,
    Number(headers["x-hybrid-timestamp"]),
    binding
  );
  return headers;
};

describe("Hybrid requests signed for the request (Activenetwork)", () => {
  let app: TemplatedApp;
  let listen: us_listen_socket;
  let port: number;
  let db: MemDb;
  let events: MemDb;
  let original: number;

  const send = (method: string, path: string, headers: Record<string, string>, body?: string, host?: string) =>
    new Promise<{ status: number; json: () => any }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path, method, headers: { ...headers, ...(host ? { host } : {}) }, agent: false },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) }));
        }
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });

  const upstream = () => new HttpUpstream({ host: "127.0.0.1", port, identity, timeoutMs: 5000 } as any);

  beforeEach(async () => {
    original = ActiveOptions.get("build", 0);
    db = new MemDb();
    events = new MemDb();
    events.put({ _id: "umid:1000,u1" });
    events.put({ _id: "attest:u1", node: "n1", umid: "u1", outcome: "committed", revsOut: {}, umidDocHash: "h", sig: "s", nodes: { n1: { vote: true } } });
    db.put({ _id: "u1:umid", umid: { $revs: {} }, streams: {} });
    db.put({ _id: "s1", _rev: "1-a", v: 1 }).put({ _id: "s1:stream", _rev: "1-b" });
    const api = new HybridApi({
      db,
      events,
      registry: {
        lookup: async (h) => (h === keyHash ? { key: pem, type: "rsa", endpoints: [] } : undefined),
        list: async () => [{ key: pem, type: "rsa", endpoints: [], keyHash, label: "mine" }],
      },
      ledgerConfig: () => ({ required: [], window: { days: 30 }, minVersion: "5.1.0" }),
      setupStreamId: () => "setup",
      banned: () => new Set(),
    });
    app = App();
    registerHybridRoutes(app, api, { maxFeeds: () => 5 });
    await new Promise<void>((resolve, reject) =>
      app.listen("127.0.0.1", 0, (token) => {
        if (!token) return reject(new Error("could not listen"));
        listen = token;
        port = us_socket_local_port(token);
        resolve();
      })
    );
  });

  afterEach(() => {
    us_listen_socket_close(listen);
    ActiveOptions.set("build", original);
  });

  describe(`from build ${HybridApi.BOUND_REQUEST_BUILD}`, () => {
    beforeEach(() => ActiveOptions.set("build", HybridApi.BOUND_REQUEST_BUILD));

    it("serves a hybrid's GET, POST and feed requests", async () => {
      const up = upstream();
      expect((await up.bootstrap()).cursor).to.be.a("string");
      expect((await up.umid("u1"))._id).to.equal("u1:umid");
      expect((await up.streams([{ id: "s1" }])).docs.map((d: any) => d._id)).to.deep.equal(["s1", "s1:stream"]);
      const ctl = new AbortController();
      const items: string[] = [];
      await up.feed(
        "",
        async (cursor) => {
          items.push(cursor);
          ctl.abort();
        },
        ctl.signal
      );
      expect(items).to.have.length(1);
    });

    it("refuses a request with only the key and timestamp signature", async () => {
      const r = await send("GET", "/h/head", oldHeaders());
      expect(r.status).to.equal(401);
      expect(r.json().error).to.match(/missing auth headers/);
    });

    it("accepts a request signed for its method, host, path and body", async () => {
      const body = JSON.stringify([{ id: "s1" }]);
      const r = await send("POST", "/h/streams", boundHeaders({ method: "POST", host: `127.0.0.1:${port}`, path: "/h/streams", body }), body);
      expect(r.status).to.equal(200);
    });

    it("refuses a request signed for another path", async () => {
      const r = await send("GET", "/h/umid/u1", boundHeaders({ method: "GET", host: `127.0.0.1:${port}`, path: "/h/attest/u1" }));
      expect(r.status).to.equal(401);
      expect(r.json().error).to.match(/bad signature/);
    });

    it("refuses a request signed for another query", async () => {
      const r = await send("GET", "/h/head?x=2", boundHeaders({ method: "GET", host: `127.0.0.1:${port}`, path: "/h/head?x=1" }));
      expect(r.status).to.equal(401);
    });

    it("refuses a request signed for another host", async () => {
      const r = await send("GET", "/h/head", boundHeaders({ method: "GET", host: "other:5260", path: "/h/head" }));
      expect(r.status).to.equal(401);
    });

    it("refuses a request sent with another Host header than it was signed for", async () => {
      const headers = boundHeaders({ method: "GET", host: `127.0.0.1:${port}`, path: "/h/head" });
      const r = await send("GET", "/h/head", headers, undefined, "other:5260");
      expect(r.status).to.equal(401);
    });

    it("refuses a request signed for another method", async () => {
      const body = JSON.stringify([{ id: "s1" }]);
      const r = await send("POST", "/h/streams", boundHeaders({ method: "GET", host: `127.0.0.1:${port}`, path: "/h/streams", body }), body);
      expect(r.status).to.equal(401);
    });

    it("refuses a request whose body is not the one signed", async () => {
      const signedBody = JSON.stringify([{ id: "s1" }]);
      const r = await send(
        "POST",
        "/h/streams",
        boundHeaders({ method: "POST", host: `127.0.0.1:${port}`, path: "/h/streams", body: signedBody }),
        JSON.stringify([{ id: "s2" }])
      );
      expect(r.status).to.equal(401);
    });
  });

  describe("below the build level", () => {
    beforeEach(() => ActiveOptions.set("build", HybridApi.BOUND_REQUEST_BUILD - 99));

    it("serves a 5.12 hybrid's request signed over the key and timestamp only", async () => {
      expect((await send("GET", "/h/head", oldHeaders())).status).to.equal(200);
    });

    it("serves a 5.13 hybrid, which sends both signatures", async () => {
      expect((await upstream().bootstrap()).cursor).to.be.a("string");
    });
  });
});
