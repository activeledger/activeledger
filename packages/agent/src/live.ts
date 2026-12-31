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

import * as http from "http";
import { liveRowVolatile } from "@activeledger/activeutilities";
import { hostPort, storeErrorText } from "./storage";

/**
 * The live view. Rows the node writes to its events database, as the storage
 * service streams them (`GET /<events db>/events?also=umid,fail,resent`, live
 * only), reduced to summaries and grouped by transaction:
 *
 * - `umid:<ms>,<umid>`: a transaction this node committed (written after the
 *   commit, with the attestation facts when the node keeps them), or one it
 *   adopted later by SPI or restore (written with no facts). A second row for
 *   one umid is shown as "indexed again".
 * - `fail:<ms>,<umid>`: a transaction this node refused. Node mode only: the
 *   node adds it from memory while Live is watched, with the error code when
 *   there is one. The events database holds none at present, so direct mode
 *   shows none.
 * - `<ms>-<seq>,<umid>` (an `event:` row, sent without its prefix): an event a
 *   contract emitted; name, phase and contract are kept, its data never.
 * - `resent:<umid>`: a transaction given up and sent again as `to`.
 *
 * Every row above names its umid. Anything else goes in the node events group.
 */

export type LiveKind = "committed" | "failed" | "event" | "resent" | "node";

/** One row, reduced. Never a body: no event data, no transaction, no state */
export interface LiveItem {
  kind: LiveKind;
  /** ms, from the row id when it carries one, else when the agent saw it */
  time: number;
  /** The transaction the row belongs to, or null for a node event */
  umid: string | null;
  /** Short id of the row (not secret: shown so two rows can be told apart) */
  id: string;
  name?: string;
  contract?: string;
  phase?: string;
  /** Streams the commit wrote, from the attestation facts */
  streams?: string[];
  /** Node votes in the attestation facts */
  votes?: { yes: number; no: number };
  /** For `failed`: the engine's error code, a number and never its text */
  code?: number;
  /** For `resent`: the umid it was sent again as */
  to?: string;
}

const MAX_TEXT = 64;
const MAX_STREAMS = 16;

/** Longest id kept whole (row ids, umids): the page shortens them and shows them whole in its drawer */
const MAX_ID = 512;

/** A single-line label: control, zero-width and direction characters out, cut at `max` */
const text = (v: unknown, max = MAX_TEXT): string | undefined => {
  if (typeof v !== "string" || !v) return undefined;
  const clean = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "");
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const msFrom = (s: string): number | null => {
  const m = /^(\d{10,})/.exec(s);
  return m ? Number(m[1]) : null;
};

/**
 * One events-database row reduced to a summary. With `volatile` false, a row
 * that names volatile data anywhere is blocked (null): not shown, not
 * counted, decided on the whole row before anything is cut, the same check
 * the node makes in node mode (liveRowVolatile).
 */
export const reduceRow = (rawId: string, doc: any, volatile: boolean, now = Date.now()): LiveItem | null => {
  const id = String(rawId ?? "");
  if (!volatile && liveRowVolatile(id, doc)) return null;
  const colon = id.indexOf(":");
  const prefix = colon > 0 ? id.slice(0, colon) : "";
  const rest = colon > 0 ? id.slice(colon + 1) : id;
  if (prefix === "umid" || prefix === "fail") {
    const [ms, umid] = rest.split(",");
    const item: LiveItem = {
      kind: prefix === "umid" ? "committed" : "failed",
      time: msFrom(ms ?? "") ?? now,
      umid: text(umid, MAX_ID) ?? null,
      id: text(id, MAX_ID) ?? "",
    };
    if (prefix === "fail" && Number.isInteger(doc?.code) && doc.code > 0 && doc.code < 100000) item.code = doc.code;
    if (prefix === "umid" && doc && typeof doc === "object") {
      const revs = doc.revsOut && typeof doc.revsOut === "object" ? Object.keys(doc.revsOut) : [];
      if (revs.length) item.streams = revs.slice(0, MAX_STREAMS).map((s) => text(s)!).filter(Boolean);
      const nodes = doc.nodes && typeof doc.nodes === "object" ? Object.values(doc.nodes) : [];
      if (nodes.length) {
        item.votes = {
          yes: nodes.filter((n: any) => n && n.vote === true).length,
          no: nodes.filter((n: any) => n && n.vote === false).length,
        };
      }
    }
    return item;
  }
  if (prefix === "resent") {
    return { kind: "resent", time: now, umid: text(rest, MAX_ID) ?? null, id: text(id, MAX_ID) ?? "", to: text(doc?.to, MAX_ID) };
  }
  // An event row: "<ms>-<seq>,<umid>" (the stream drops its "event:" prefix)
  const ev = /^(\d{10,})-\d+,(.+)$/.exec(prefix === "event" ? rest : id);
  if (ev) {
    return {
      kind: "event",
      time: Number(ev[1]),
      umid: text(ev[2], MAX_ID) ?? null,
      id: text(id, MAX_ID) ?? "",
      name: text(doc?.name),
      contract: text(doc?.contract),
      phase: text(doc?.phase),
    };
  }
  return { kind: "node", time: msFrom(rest) ?? now, umid: null, id: text(id, MAX_ID) ?? "", name: text(doc?.name ?? doc?.event) };
};

/** A transaction and what was seen about it */
export interface LiveTree {
  umid: string;
  outcome: "committed" | "failed" | "seen";
  contract?: string;
  streams: string[];
  first: number;
  last: number;
  /** The rows, oldest first, each with when the agent saw it */
  children: Array<LiveItem & { seen: number; note?: string }>;
}

export interface TreeLimits {
  /** Transactions kept */
  trees: number;
  /** Rows kept under one transaction */
  children: number;
  /** Rows kept in the node events group */
  nodeEvents: number;
}

export const TREE_LIMITS: TreeLimits = { trees: 100, children: 50, nodeEvents: 50 };

/**
 * A small rolling window of transactions, by umid. The least recently
 * touched tree is dropped first; rows past the cap drop the oldest.
 */
export class LiveTrees {
  private trees = new Map<string, LiveTree>();
  public readonly nodeEvents: Array<LiveItem & { seen: number }> = [];

  constructor(private limits: TreeLimits = TREE_LIMITS) {}

  public get size(): number {
    return this.trees.size;
  }

  public get(umid: string): LiveTree | undefined {
    return this.trees.get(umid);
  }

  /** Newest first */
  public list(): LiveTree[] {
    return [...this.trees.values()].reverse();
  }

  public clear(): void {
    this.trees.clear();
    this.nodeEvents.length = 0;
  }

  private tree(umid: string, seen: number): LiveTree {
    let t = this.trees.get(umid);
    if (t) {
      // Most recently touched last, so the first in the map is the one to drop
      this.trees.delete(umid);
    } else {
      t = { umid, outcome: "seen", streams: [], first: seen, last: seen, children: [] };
    }
    this.trees.set(umid, t);
    while (this.trees.size > this.limits.trees) this.trees.delete(this.trees.keys().next().value as string);
    return t;
  }

  private push(t: LiveTree, child: LiveItem & { seen: number; note?: string }): void {
    t.children.push(child);
    t.last = child.seen;
    if (t.children.length > this.limits.children) t.children.splice(0, t.children.length - this.limits.children);
  }

  /** Adds one reduced row; returns the trees it changed (none for a node event) */
  public add(item: LiveItem, seen = Date.now()): LiveTree[] {
    if (!item.umid) {
      this.nodeEvents.push({ ...item, seen });
      if (this.nodeEvents.length > this.limits.nodeEvents) this.nodeEvents.splice(0, this.nodeEvents.length - this.limits.nodeEvents);
      return [];
    }
    const t = this.tree(item.umid, seen);
    const child: LiveItem & { seen: number; note?: string } = { ...item, seen };
    if (item.kind === "committed") {
      if (t.outcome === "committed") child.note = "indexed again (repair or adoption)";
      t.outcome = "committed";
      for (const s of item.streams ?? []) if (!t.streams.includes(s) && t.streams.length < MAX_STREAMS) t.streams.push(s);
    } else if (item.kind === "failed" && t.outcome !== "committed") {
      t.outcome = "failed";
    }
    if (item.contract && !t.contract) t.contract = item.contract;
    this.push(t, child);
    const changed = [t];
    if (item.kind === "resent" && item.to && item.to !== item.umid) {
      const next = this.tree(item.to, seen);
      this.push(next, { ...item, umid: item.to, seen, note: `replaces ${item.umid}` });
      changed.push(next);
    }
    return changed;
  }
}

/** What the hub sends a viewer, one JSON object a line */
export type LiveMessage =
  | { type: "state"; state: "live" | "reconnecting" | "closed"; viewers: number; reason?: string; note?: string }
  | { type: "tree"; tree: LiveTree }
  | { type: "node"; item: LiveItem & { seen: number } }
  | { type: "dropped"; count: number };

/** An open upstream; `close` ends it and is safe to call twice */
export interface Upstream {
  close(): void;
}

/**
 * Opens the upstream feed, calling `row` for each row (its data as the JSON
 * text, parsed only once the row is within the rate) and `state` when it
 * opens or fails (with the reason, when it fails)
 */
export type UpstreamOpener = (
  row: (id: string, data: string | object) => void,
  state: (s: "open" | "error", reason?: string) => void,
  /** Rows the upstream knows it lost (node mode: dropped from the node's ring before they were asked for) */
  lost?: (count: number) => void
) => Upstream;

export interface Viewer {
  /** Sends one message; false when the viewer cannot take more now */
  send(message: LiveMessage): boolean;
  /** Ends the viewer's response */
  end(): void;
}

export interface HubLimits {
  viewers: number;
  /** Viewers one owner key may hold at once */
  perKey: number;
  /** A viewer is ended this long after it joined; the page connects again with a newly signed request */
  sessionMs: number;
  /** Rows handled per second; the rest are counted as dropped */
  rowsPerSecond: number;
  /** After the last viewer leaves, the upstream stays open this long */
  idleCloseMs: number;
  /** Wait before opening the upstream again after it failed */
  retryMs: number;
}

export const HUB_LIMITS: HubLimits = { viewers: 8, perKey: 2, sessionMs: 60 * 60 * 1000, rowsPerSecond: 200, idleCloseMs: 20000, retryMs: 3000 };

/**
 * One upstream for every viewer. It is opened when the first viewer joins
 * and closed `idleCloseMs` after the last one leaves, when the trees are
 * dropped too. A viewer gets only what arrived after it joined.
 */
export class LiveHub {
  private viewers = new Map<Viewer, { joined: number; key: string; until: number; session?: string }>();
  private upstream?: Upstream;
  private idleTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private state: "live" | "reconnecting" | "closed" = "closed";
  /** Why the upstream last failed, sent with the reconnecting state */
  private reason?: string;
  private second = 0;
  private inSecond = 0;
  private dropped = 0;
  /** The volatile setting the trees were gathered under */
  private gatheredVolatile = false;
  public readonly trees: LiveTrees;
  /** Sent with every state message (in node mode, that Live polls) */
  public note?: string;

  constructor(
    private open: UpstreamOpener,
    private volatile: () => boolean,
    private limits: HubLimits = HUB_LIMITS,
    treeLimits: TreeLimits = TREE_LIMITS,
    private now: () => number = Date.now
  ) {
    this.trees = new LiveTrees(treeLimits);
  }

  public get viewerCount(): number {
    return this.viewers.size;
  }

  public get full(): boolean {
    return this.viewers.size >= this.limits.viewers;
  }

  /** Why a viewer with this key cannot join now, or undefined */
  public refusal(key: string): string | undefined {
    if (this.full) return "live viewers at the limit";
    let held = 0;
    for (const v of this.viewers.values()) if (v.key === key) held++;
    return held >= this.limits.perKey ? "live viewers for this key at the limit" : undefined;
  }

  /** Ends every viewer `pred` picks (by its key, when it ends, and the passkey session it was opened in, if any) */
  public endWhere(pred: (key: string, until: number, session?: string) => boolean): number {
    let ended = 0;
    for (const [v, info] of [...this.viewers]) {
      if (!pred(info.key, info.until, info.session)) continue;
      this.leave(v);
      v.end();
      ended++;
    }
    return ended;
  }

  public get upstreamOpen(): boolean {
    return this.upstream !== undefined;
  }

  /**
   * The volatile setting now. When it has turned off (or the audit chain
   * broke), what was gathered while it was on is dropped, so no viewer is
   * sent volatile names or streams from before.
   */
  private volatileNow(): boolean {
    const volatile = this.volatile();
    if (this.gatheredVolatile && !volatile) this.trees.clear();
    this.gatheredVolatile = volatile;
    return volatile;
  }

  /**
   * Adds a viewer for an owner key; false when a cap is reached. `session`
   * names the passkey session it was opened in, and `until` an earlier end
   * than sessionMs (the session's own).
   */
  public join(viewer: Viewer, key = "", session?: { id: string; until: number }): boolean {
    if (this.refusal(key)) return false;
    this.volatileNow();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const now = this.now();
    this.viewers.set(viewer, { joined: now, key, until: Math.min(now + this.limits.sessionMs, session?.until ?? Infinity), session: session?.id });
    if (!this.upstream && !this.retryTimer) this.connect();
    const state = this.state === "closed" ? "reconnecting" : this.state;
    viewer.send({ type: "state", state, viewers: this.viewers.size, ...(state === "reconnecting" && this.reason ? { reason: this.reason } : {}), ...(this.note ? { note: this.note } : {}) });
    return true;
  }

  public leave(viewer: Viewer): void {
    if (!this.viewers.delete(viewer)) return;
    if (this.viewers.size === 0 && !this.idleTimer) {
      this.idleTimer = setTimeout(() => this.shutdown(), this.limits.idleCloseMs);
      this.idleTimer.unref?.();
    }
  }

  /** Closes the upstream, ends every viewer and drops what is held */
  public shutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.idleTimer = this.retryTimer = undefined;
    this.upstream?.close();
    this.upstream = undefined;
    this.state = "closed";
    for (const v of this.viewers.keys()) v.end();
    this.viewers.clear();
    this.trees.clear();
    this.dropped = 0;
  }

  private connect(): void {
    this.retryTimer = undefined;
    this.state = "reconnecting";
    this.upstream = this.open(
      (id, doc) => this.row(id, doc),
      (s, reason) => {
        if (s === "open") {
          this.reason = undefined;
          return this.setState("live");
        }
        this.upstream?.close();
        this.upstream = undefined;
        this.reason = reason;
        this.setState("reconnecting");
        if (this.viewers.size && !this.retryTimer) {
          this.retryTimer = setTimeout(() => this.connect(), this.limits.retryMs);
          this.retryTimer.unref?.();
        }
      },
      (count) => {
        // Told to viewers like rows over the rate, so the owner sees the loss
        if (count > 0 && this.viewers.size) this.broadcast(() => ({ type: "dropped", count }));
      }
    );
  }

  private setState(state: "live" | "reconnecting"): void {
    this.state = state;
    const reason = state === "reconnecting" ? this.reason : undefined;
    const note = this.note;
    this.broadcast(() => ({ type: "state", state, viewers: this.viewers.size, ...(reason ? { reason } : {}), ...(note ? { note } : {}) }));
  }

  private broadcast(make: (joined: number) => LiveMessage | undefined): void {
    for (const [v, { joined }] of this.viewers) {
      const m = make(joined);
      if (m && !v.send(m)) this.dropped++;
    }
  }

  /** One upstream row: parsed, blocked if it names volatile data, counted against the rate, then reduced, grouped and sent */
  public row(id: string, data: string | object): void {
    if (!this.viewers.size) return;
    const now = this.now();
    const second = Math.floor(now / 1000);
    if (second !== this.second) {
      if (this.dropped) {
        const count = this.dropped;
        this.broadcast(() => ({ type: "dropped", count }));
      }
      this.second = second;
      this.inSecond = 0;
      this.dropped = 0;
    }
    let doc: any = data;
    if (typeof data === "string") {
      try {
        doc = JSON.parse(data);
      } catch {
        // Not JSON: skipped
        return;
      }
    }
    const volatile = this.volatileNow();
    // Blocked before the rate is counted: a blocked row takes no place in the second and is never part of `dropped`
    if (!volatile && liveRowVolatile(String(id ?? ""), doc)) return;
    if (++this.inSecond > this.limits.rowsPerSecond) {
      this.dropped++;
      return;
    }
    const item = reduceRow(id, doc, volatile, now);
    if (!item) return;
    const changed = this.trees.add(item, now);
    if (!changed.length) {
      const node = this.trees.nodeEvents[this.trees.nodeEvents.length - 1];
      return this.broadcast(() => ({ type: "node", item: node }));
    }
    for (const tree of changed) {
      // A viewer sees only rows that arrived after it joined
      this.broadcast((joined) => {
        const children = tree.children.filter((c) => c.seen >= joined);
        return children.length ? { type: "tree", tree: { ...tree, children } } : undefined;
      });
    }
  }
}

/** Largest upstream line or event kept while parsing; a longer one is skipped */
const MAX_EVENT_BYTES = 256 * 1024;

/** How long the store has to connect and answer the stream's head */
export const UPSTREAM_CONNECT_MS = 10000;

/**
 * Reads server-sent events (`id:`, `data:`, blank line) chunk by chunk,
 * calling `row` with each event's id and data text. An event or line over
 * `max` is skipped; after a line too long to keep, the rest of that line is
 * discarded up to its end, so its data cannot be read as a field.
 */
export const sseEvents = (row: (id: string, data: string) => void, max = MAX_EVENT_BYTES): ((chunk: string) => void) => {
  let buffer = "";
  let id = "";
  let data = "";
  let skipping = false;
  let resync = false;
  return (chunk: string) => {
    buffer += chunk;
    if (resync) {
      const end = buffer.indexOf("\n");
      if (end < 0) return void (buffer = "");
      buffer = buffer.slice(end + 1);
      resync = false;
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        if (data && !skipping) row(id, data);
        id = data = "";
        skipping = false;
      } else if (line.startsWith("id:")) id = line.slice(3).trim().slice(0, 512);
      else if (line.startsWith("data:") && !skipping) {
        data += line.slice(5);
        if (data.length > max) {
          data = "";
          skipping = true;
        }
      }
    }
    // A line longer than the cap is dropped up to its end
    if (buffer.length > max) {
      buffer = data = "";
      skipping = true;
      resync = true;
    }
  };
};

/**
 * The storage service's event stream on loopback, parsed as server-sent
 * events (`id:`, `data:`, blank line). Only the id and the data text reach
 * `row`; the data is reduced there and never kept. A store that has not
 * answered within `connectMs` is given up on and reported as an error, so
 * the hub opens it again while viewers are connected. The reason a failure
 * is reported with names the address tried (see storeErrorText).
 */
export const storageUpstream = (port: number, database: string, connectMs = UPSTREAM_CONNECT_MS, host = "127.0.0.1"): UpstreamOpener => (row, state) => {
  let closed = false;
  let failed = false;
  const address = hostPort(host, port);
  // Reported once, however many of timeout, error and end follow
  const fail = (e?: unknown) => {
    if (closed || failed) return;
    failed = true;
    clearTimeout(timer);
    state("error", e === undefined ? `the store at ${address} ended the event stream` : storeErrorText(e, address).error);
  };
  const req = http.get(
    { host, port, path: `/${encodeURIComponent(database)}/events?also=umid,fail,resent`, headers: { accept: "text/event-stream" } },
    (res) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error(`status ${res.statusCode}`));
      }
      state("open");
      res.setEncoding("utf8");
      // Parsed by the hub, after its rate check
      res.on("data", sseEvents((id, data) => closed || row(id, data)));
      res.on("end", () => fail());
      res.on("error", fail);
    }
  );
  const timer = setTimeout(() => {
    fail(new Error("timeout"));
    req.destroy();
  }, connectMs);
  timer.unref();
  req.on("error", fail);
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      req.destroy();
    },
  };
};

/** How often the agent asks the node for new rows in node mode */
export const LIVE_POLL_MS = 2000;
/** Wait before asking again when the node said it holds more */
export const LIVE_MORE_MS = 250;
/** Wait before asking again while the node is still opening its store's stream */
export const LIVE_OPENING_MS = 500;
/** Longest wait between asks while they fail (with the hub's own retryMs on top) */
export const LIVE_POLL_MAX_MS = 30000;

/** What the Live tab says while it polls (node mode) */
export const LIVE_POLLING_NOTE = `Live updates use polling in node mode: the agent asks the node for new rows every ${LIVE_POLL_MS / 1000} s.`;

/**
 * Live in node mode: the rows the node holds from its store's event stream,
 * asked for through its read-only store view (`/<events db>/_live?since=`,
 * see packages/network/src/network/storeview.ts) every LIVE_POLL_MS, at
 * once again while the node says it holds more. A failed ask is reported as
 * an error, so the hub opens the feed again; while asks keep failing, each
 * new feed waits longer before its first ask (doubling up to
 * LIVE_POLL_MAX_MS). `get` is the agent's signed store view read.
 */
export const viewUpstream = (
  get: (path: string) => Promise<{ status: number; body: any }>,
  database: () => string | undefined,
  intervalMs = LIVE_POLL_MS
): UpstreamOpener => {
  let failures = 0;
  return (row, state, lost) => {
    let closed = false;
    let opened = false;
    let cursor = "";
    let timer: NodeJS.Timeout | undefined;
    const fail = (reason: string) => {
      if (closed) return;
      failures++;
      state("error", reason);
    };
    const ask = async (): Promise<void> => {
      const db = database();
      if (!db) return fail("no events database in the public config");
      let r: { status: number; body: any };
      try {
        r = await get(`/${encodeURIComponent(db)}/_live${cursor ? `?since=${cursor}` : ""}`);
      } catch (e: any) {
        return fail(`the node's store view could not be read: ${String(e?.message ?? e).slice(0, 160)}`);
      }
      if (closed) return;
      const body = r.body;
      if (r.status === 400 && body?.live === "not this database") return fail(`the node reads Live rows from another events database than ${db}, the one the public config names: ${String(body.error ?? "").slice(0, 200)}`);
      if (r.status === 400 && !cursor) return fail("the node does not give Live rows through its store view; update the node to the same release as the agent");
      if (r.status !== 200 || !body || typeof body.cursor !== "string" || !Array.isArray(body.rows)) return fail(typeof body?.error === "string" ? body.error : `the node's store view answered ${r.status}`);
      cursor = body.cursor;
      failures = 0;
      // Not open yet, with no reason, is the node still opening its store's stream: asked again as usual
      if (body.open !== true && typeof body.reason === "string") return fail(`the node cannot read its store's events: ${body.reason}`);
      if (body.open === true && !opened) {
        opened = true;
        state("open");
      }
      if (Number.isInteger(body.missed) && body.missed > 0) lost?.(body.missed);
      for (const x of body.rows) if (x && typeof x.id === "string") row(x.id, x.doc && typeof x.doc === "object" ? x.doc : {});
      if (!closed) {
        // Asked again soon while the node holds more, or is still opening its store's stream
        timer = setTimeout(() => void ask(), body.more ? LIVE_MORE_MS : body.open !== true ? Math.min(intervalMs, LIVE_OPENING_MS) : intervalMs);
        timer.unref?.();
      }
    };
    timer = setTimeout(() => void ask(), failures ? Math.min(LIVE_POLL_MAX_MS, intervalMs * 2 ** (failures - 1)) : 0);
    timer.unref?.();
    return {
      close: () => {
        closed = true;
        if (timer) clearTimeout(timer);
      },
    };
  };
};
