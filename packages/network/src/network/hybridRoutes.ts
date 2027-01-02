/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { HttpRequest, HttpResponse, TemplatedApp } from "uWebSockets.js";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { HybridApi } from "./hybridApi";
import { AdoptedRows } from "./adoptedRows";
import { RejectedReader } from "./rejectedNotices";

/**
 * How often a feed polls for new items, and how often it sends a heartbeat. The
 * heartbeat is no longer than ADOPTED_SETTLE_MS: the head a hybrid knows when an
 * adopted transaction is named is then from after the node took it
 */
export const FEED_POLL_MS = 500;
export const FEED_HEARTBEAT_MS = 10_000;
/**
 * The most a feed may have waiting in the socket for a client that is not
 * reading. While anything waits, a feed sends no more items; past this it
 * is closed and the client resumes from its last event when it reconnects.
 */
export const FEED_MAX_PENDING_BYTES = 16 * 1024 * 1024;

/** What a feed sends, before a transport formats it */
export type FeedEvent =
  | { type: "item"; cursor: string; item: any }
  | { type: "heartbeat"; head: string; time: number; minVersion?: string; build?: ActiveDefinitions.IBuildStatement }
  | { type: "rejected"; cursor: string; rejected: ActiveDefinitions.IRejectedNotice[] }
  | { type: "adopted"; cursor: string; adopted: string[]; more?: true }
  | { type: "error"; error: string };

/** Server-Sent Events text for one feed event */
export const toSse = (e: FeedEvent): string =>
  e.type === "item"
    ? `id: ${e.cursor}\ndata: ${JSON.stringify(e.item)}\n\n`
    : e.type === "heartbeat"
    ? `event: heartbeat\ndata: ${JSON.stringify({ head: e.head, time: e.time, minVersion: e.minVersion, build: e.build })}\n\n`
    : e.type === "rejected"
    ? `event: rejected\ndata: ${JSON.stringify({ cursor: e.cursor, rejected: e.rejected })}\n\n`
    : e.type === "adopted"
    ? `event: adopted\ndata: ${JSON.stringify({ cursor: e.cursor, adopted: e.adopted, more: e.more })}\n\n`
    : `event: error\ndata: ${JSON.stringify({ error: e.error })}\n\n`;

export interface FeedClient {
  keyHash: string;
  since: string;
  /** The last cursor sent, kept current by the session */
  cursor?: string;
  connectedAt: number;
  /** Ends this feed at once (set by the feed route), as for a ban */
  close?: () => void;
}

/**
 * One connected hybrid's feed. Transport free: `write` sends one event and
 * returns false once the client has gone.
 */
export class FeedSession {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private lastBeat = 0;
  private stopped = false;
  public cursor: string;

  constructor(
    private api: HybridApi,
    private write: (event: FeedEvent) => boolean,
    from: string,
    private pollMs = FEED_POLL_MS,
    private heartbeatMs = FEED_HEARTBEAT_MS,
    private now: () => number = Date.now,
    /** Asked on every heartbeat: a banned or retired key loses its feed */
    private allowed: () => Promise<boolean> = async () => true,
    /** Called once when the session ends, whatever the reason */
    private onStop: () => void = () => {},
    /** Called with each cursor sent, for `hybrid feeds` */
    private onCursor: (cursor: string) => void = () => {},
    /** Whether the client has taken what was sent; items wait until it has */
    private ready: () => boolean = () => true,
    /**
     * Where the client got to in what this node refused ("" from the start).
     * Undefined: it did not ask, and is not sent any.
     */
    private rejectedFrom?: string,
    /** The same for what this node took from other nodes */
    private adoptedFrom?: string
  ) {
    this.cursor = from;
  }

  private rejected?: RejectedReader;
  private adopted?: AdoptedRows;
  /** What the last read of `adopted` found, still to be sent */
  private named?: { cursor: string; adopted: string[]; more?: true };
  private naming = false;
  private namedAt = -Infinity;

  /** Send the first heartbeat and begin polling */
  public async start(): Promise<void> {
    if (this.rejectedFrom !== undefined && !this.stopped) {
      this.rejected = this.api.rejected?.open(this.rejectedFrom);
    }
    if (this.adoptedFrom !== undefined) this.adopted = this.api.adopted(this.adoptedFrom);
    await this.beat();
    // beat() stops the session (unauthorised key, failed write); a stopped
    // session must not schedule a poll timer nothing would ever clear
    if (this.stopped) return;
    this.timer = setInterval(() => void this.tick(), this.pollMs);
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.rejected?.close();
    this.rejected = undefined;
    if (!this.stopped) {
      this.stopped = true;
      this.onStop();
    }
  }

  /** Send everything ready after the cursor, then a heartbeat if one is due */
  public async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.ready()) {
        // Here too: a long catch-up is one tick, and an adopted transaction is
        // applied only by a hybrid at the head it was told last
        if (this.now() - this.lastBeat >= this.heartbeatMs) await this.beat();
        if (this.stopped) return;
        // With every page: a client that is catching up has always more items
        // to come, and only so many of these are held
        const refused = this.rejected?.next();
        if (refused && !this.write({ type: "rejected", ...refused })) return this.stop();
        if (!this.nameAdopted()) return this.stop();
        const items = await this.api.feedSince(this.cursor, 50);
        for (const { cursor, item } of items) {
          // stop() may have come while this page was being read
          if (this.stopped) return;
          if (!this.write({ type: "item", cursor, item })) {
            return this.stop();
          }
          this.cursor = cursor;
          this.onCursor(cursor);
        }
        if (items.length < 50) break;
      }
      if (this.now() - this.lastBeat >= this.heartbeatMs) await this.beat();
    } catch (e) {
      ActiveLogger.error(e, "Hybrid feed failed");
      this.write({ type: "error", error: "feed failed" });
      this.stop();
    } finally {
      this.busy = false;
    }
  }

  /**
   * Send what was read of `adopted`, and read on, once a poll interval at most.
   * The items do not wait for that read: it is sent with a later page or poll.
   * False when the client is gone.
   */
  private nameAdopted(): boolean {
    const named = this.named;
    this.named = undefined;
    if (named && !this.write({ type: "adopted", ...named })) return false;
    if (this.adopted && !this.naming && this.now() - this.namedAt >= this.pollMs) {
      this.namedAt = this.now();
      this.naming = true;
      this.adopted
        .next()
        .then((next) => (this.named = next))
        .catch((e) => ActiveLogger.error(e, "Reading adopted transactions failed"))
        .finally(() => (this.naming = false));
    }
    return true;
  }

  private async beat(): Promise<void> {
    this.lastBeat = this.now();
    if (!(await this.allowed())) {
      this.write({ type: "error", error: "not authorised" });
      return this.stop();
    }
    const head = await this.api.head(this.now(), this.cursor);
    if (!this.write({ type: "heartbeat", head, time: this.now(), minVersion: this.api.minVersion(), build: this.api.build() })) {
      this.stop();
    }
  }
}

export interface HybridRouteOptions {
  /** Feeds allowed at once (`hybrid.maxFeeds` in the supernode's own config) */
  maxFeeds: () => number;
  /** Largest `POST /h/streams` body */
  maxBodyBytes?: number;
  /** Called as feeds open and close, for `hybrid feeds` */
  onFeeds?: (feeds: Set<FeedClient>) => void;
}

/** The signature headers of a `/h/*` request (read while `req` is valid) */
const signedHeaders = (req: HttpRequest) => ({
  key: req.getHeader("x-hybrid-key"),
  timestamp: req.getHeader("x-hybrid-timestamp"),
  signature: req.getHeader("x-hybrid-signature"),
  requestSignature: req.getHeader("x-hybrid-request-signature"),
});

/**
 * The request as it arrived, for a signature over it: its method, the Host
 * header, and its path with the query (read while `req` is valid)
 */
const boundRequest = (req: HttpRequest): ActiveCrypto.RequestBinding => {
  const query = req.getQuery();
  return {
    method: req.getMethod(),
    host: req.getHeader("host"),
    path: req.getUrl() + (query ? `?${query}` : ""),
  };
};

/**
 * Register `/h/*` on the supernode's uWebSockets app. Every route
 * authenticates first. These are more specific than the catch-all, so
 * uWebSockets matches them before it.
 */
export const registerHybridRoutes = (
  app: TemplatedApp,
  api: HybridApi,
  options: HybridRouteOptions
): Set<FeedClient> => {
  const feeds = new Set<FeedClient>();
  const closers = new Map<FeedClient, () => void>();

  const send = (res: HttpResponse, status: number, body: unknown) => {
    if (!(res as any).writable) return;
    (res as any).writable = false;
    res.cork(() => {
      res.writeStatus(String(status));
      res.writeHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    });
  };

  /** Read what must be read synchronously, then authenticate */
  const guard = (
    handler: (res: HttpResponse, ctx: { keyHash: string; params: string[]; query: string; lastEventId: string; req: HttpRequest }) => Promise<void> | void,
    paramCount = 0
  ) =>
    (res: HttpResponse, req: HttpRequest) => {
      (res as any).writable = true;
      res.onAborted(() => {
        (res as any).writable = false;
      });
      const headers = signedHeaders(req);
      const params = Array.from({ length: paramCount }, (_, i) => req.getParameter(i) ?? "");
      const query = req.getQuery() ?? "";
      const lastEventId = req.getHeader("last-event-id");
      const request = boundRequest(req);
      api
        .authenticate(headers, request)
        .then(async (auth) => {
          if (!auth.ok) return send(res, auth.status, { error: auth.reason });
          // The client went while we authenticated: nothing to answer, and a
          // feed must not be registered against a response that is gone
          if (!(res as any).writable) return;
          await handler(res, { keyHash: auth.keyHash, params, query, lastEventId, req });
        })
        .catch((e) => {
          ActiveLogger.error(e, "Hybrid route failed");
          send(res, 500, { error: "internal error" });
        });
    };

  app.get("/h/bootstrap", guard(async (res) => send(res, 200, await api.bootstrap())));
  app.get("/h/head", guard(async (res) => {
    const now = Date.now();
    send(res, 200, { cursor: await api.head(now), time: now, minVersion: api.minVersion(), build: api.build() });
  }));
  app.get("/h/peers", guard(async (res) => send(res, 200, await api.peers())));
  app.get("/h/umid/:umid", guard(async (res, c) => {
    const doc = await api.umid(c.params[0]);
    doc ? send(res, 200, doc) : send(res, 404, { error: "not found" });
  }, 1));
  app.get("/h/attest/:umid", guard(async (res, c) => {
    const doc = await api.attest(c.params[0]);
    doc ? send(res, 200, doc) : send(res, 404, { error: "not found" });
  }, 1));

  app.post("/h/streams", (res, req) => {
    (res as any).writable = true;
    const headers = signedHeaders(req);
    const request = boundRequest(req);
    const chunks: Buffer[] = [];
    let size = 0;
    const max = options.maxBodyBytes ?? 1024 * 1024;
    let refused = false;
    res.onAborted(() => {
      (res as any).writable = false;
    });
    res.onData((ab, last) => {
      if (refused) return;
      size += ab.byteLength;
      if (size > max) {
        refused = true;
        return send(res, 413, { error: "request too large" });
      }
      chunks.push(Buffer.from(new Uint8Array(ab)));
      if (!last) return;
      const body = Buffer.concat(chunks);
      api
        .authenticate(headers, { ...request, body })
        .then(async (auth) => {
          if (!auth.ok) return send(res, auth.status, { error: auth.reason });
          let requests: any;
          try {
            requests = JSON.parse(body.toString());
          } catch {
            return send(res, 400, { error: "invalid JSON" });
          }
          if (
            !Array.isArray(requests) ||
            requests.some((r) => typeof r?.id !== "string" || (r.rev !== undefined && typeof r.rev !== "string"))
          ) {
            return send(res, 400, { error: "expected [{id, rev?}]" });
          }
          send(res, 200, await api.streams(requests));
        })
        .catch((e) => {
          ActiveLogger.error(e, "Hybrid streams failed");
          send(res, 500, { error: "internal error" });
        });
    });
  });

  app.get("/h/feed", guard(async (res, c) => {
    const query = new URLSearchParams(c.query);
    const fromParam = query.get("from") ?? "";
    // A reconnecting client's Last-Event-ID wins over its original ?from
    const from = c.lastEventId || fromParam;
    const client: FeedClient = { keyHash: c.keyHash, since: from, connectedAt: Date.now() };

    // One feed per key: a reconnect replaces the old one, so a half-dead
    // connection cannot hold the slot against its own owner
    for (const [old, end] of closers) {
      if (old.keyHash === c.keyHash) end();
    }
    // Checked after the replacement, which may have freed the slot
    if (feeds.size >= options.maxFeeds()) {
      return send(res, 503, { error: "feed limit reached" });
    }

    feeds.add(client);
    options.onFeeds?.(feeds);

    res.cork(() => {
      res.writeStatus("200");
      res.writeHeader("Content-Type", "text/event-stream");
      res.writeHeader("Cache-Control", "no-cache");
      res.write(": connected\n\n");
    });

    const finish = () => {
      closers.delete(client);
      feeds.delete(client);
      options.onFeeds?.(feeds);
      if ((res as any).writable) {
        (res as any).writable = false;
        res.cork(() => res.end());
      }
    };
    // Bytes the socket holds for a client that has not read them yet
    let pending = 0;
    res.onWritable(() => {
      pending = 0;
      return true;
    });
    const write = (event: FeedEvent): boolean => {
      if (!(res as any).writable) return false;
      const text = toSse(event);
      let sent = true;
      res.cork(() => {
        sent = res.write(text);
      });
      if (!sent) {
        pending += Buffer.byteLength(text);
        if (pending > FEED_MAX_PENDING_BYTES) {
          ActiveLogger.warn(`Hybrid feed ${c.keyHash} closed: the client is not reading it`);
          return false;
        }
      }
      return true;
    };
    const session: FeedSession = new FeedSession(
      api,
      write,
      from,
      FEED_POLL_MS,
      FEED_HEARTBEAT_MS,
      Date.now,
      () => api.stillAllowed(c.keyHash),
      finish,
      (cursor) => {
        client.cursor = cursor;
      },
      () => pending === 0,
      query.get("rejected") ?? undefined,
      query.get("adopted") ?? undefined
    );
    closers.set(client, () => session.stop());
    client.close = () => {
      write({ type: "error", error: "not authorised" });
      session.stop();
    };
    res.onAborted(() => {
      (res as any).writable = false;
      session.stop();
    });
    try {
      await session.start();
    } catch (e) {
      ActiveLogger.error(e, "Hybrid feed failed to start");
      session.stop();
    }
  }));

  return feeds;
};
