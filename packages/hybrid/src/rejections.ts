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
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { confirmWrite } from "@activeledger/activeutilities";
import { EventSink, HybridStore, Sources } from "./types";
import { Upstream } from "./upstream";
import { docHash, quorum, reaches, VerifyContext } from "./verify";

/**
 * What the supernode this hybrid follows refused, and which of it the rest of
 * the network committed.
 *
 * Each notice is checked some time after it came: the other supernodes are
 * asked for their commit attestation. When a quorum of them agrees, the
 * transaction is kept here as `rejected-but-committed`, with those
 * attestations and the transaction. Otherwise only the count of notices stays.
 *
 * In the events database, none of it ever removed for its age:
 *  - `rejected:<ms>,<umid>,<supernode>`: one record
 *  - `rejections-seen:<supernode>,<umid>`: names that record, so there is one
 *    record and one count for the two whatever time a notice gives
 *  - `rejections-stream:<supernode>,<stream>`: which records are kept for a stream
 *  - `rejections-state`: the counts, the place in the feed and what is still to check
 */
const PREFIX = "rejected:";
const STREAM_PREFIX = "rejections-stream:";
const SEEN_PREFIX = "rejections-seen:";
const STATE_DOC = "rejections-state";

/** Reasons kept in full; the others keep the first and last KEPT_ENDS per supernode and stream */
const KEPT_IN_FULL: readonly string[] = ["contract", "signature"];
const KEPT_ENDS = 10;
/** The most waiting to be checked; the oldest are given up past it */
export const WAITING_MAX = 2000;
/** One checked this recently is not taken again, for the last WAITING_MAX checked */
const SETTLED_MS = 3_600_000;
/** A notice's own time is used when it is this near to the clock here */
const TIME_PAST_MS = 86_400_000;
const TIME_AHEAD_MS = 300_000;
/** The most read from one event; a supernode sends up to 500 */
const EVENT_MAX = 1000;
/** A source that did not answer is not asked again for this long */
const SILENT_MS = 60_000;
/** The longest between two asks for one notice */
const RETRY_MAX_MS = 600_000;
/** Asks in all when some others committed it but not yet a quorum */
const PARTLY_ATTEMPTS = 5;
/** The longest `stop` waits for the check in progress */
const STOP_MS = 2000;
/** So many committed `state` ones in this time: the supernode is behind */
const BEHIND_COUNT = 3;
const BEHIND_MS = 600_000;

type NodeEntry = { host: string; port: number | string; identity?: { public?: string }; attest?: { public?: string } };

interface Waiting {
  umid: string;
  time: number;
  class: string;
  /** The upstream that sent it */
  from: string;
  /** That supernode's entry in the setup stream, `host:port`, once known */
  node?: string;
  /** When to ask next, epoch ms */
  due: number;
  attempts: number;
}

interface NodeCounts {
  /** Where to resume its notices from */
  cursor: string;
  /** When the first notice came, epoch ms */
  since: number;
  notices: number;
  checked: number;
  /** Given up unchecked, because too many were waiting */
  unchecked: number;
  /** Rejected but committed, per reason */
  committed: Record<string, number>;
  /** When the last `state` ones the network committed were checked */
  stateAt: number[];
}

/** One supernode's counts, as `/health` and `activehybrid divergences` show them */
export interface RejectionSummary {
  supernode: string;
  since: string;
  notices: number;
  perHour: number;
  checked: number;
  unchecked: number;
  waiting: number;
  committed: Record<string, number>;
  behind: boolean;
}

/** A transaction a supernode refused and the network committed */
export interface RejectedRecord {
  umid: string;
  kind: "rejected-but-committed";
  supernode: string;
  class: string;
  /** When the supernode refused it */
  at: string;
  checkedAt: string;
  /** The stream it is kept under, for the reasons that are not kept in full */
  stream?: string;
  /** The quorum's commit attestations */
  attestations: ActiveDefinitions.ICommitAttestation[];
  /** The transaction's `:umid` document, which the attestations name by its hash */
  umidDoc: any;
}

export interface RejectionsOptions {
  store: Pick<HybridStore, "events">;
  sources: () => Sources;
  context: () => VerifyContext | undefined;
  /** The setup stream's neighbourhood, to know the sender under another address */
  neighbourhood: () => NodeEntry[] | undefined;
  events: EventSink;
  /** Wait before the first ask, so the rest of the network has finished. Default 30 s */
  delayMs?: number;
  /** Between two checks. Default 500 ms */
  everyMs?: number;
  /** Between two writes of the counts. Default 10 s */
  saveMs?: number;
  now?: () => number;
}

const pad = (ms: number) => String(Math.max(0, Math.floor(ms))).padStart(13, "0");

export class Rejections {
  private nodes: { [supernode: string]: NodeCounts } = {};
  private readonly waiting = new Map<string, Waiting>();
  /** When the last ones were checked, by supernode and umid */
  private readonly settled = new Map<string, number>();
  private readonly silent = new Map<string, number>();
  /** Supernodes last seen as behind, to say so once */
  private readonly behind = new Set<string>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private changed = false;
  private savedAt = 0;
  private readonly now: () => number;

  constructor(private readonly opts: RejectionsOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Read what an earlier run left */
  public async load(): Promise<void> {
    const doc = await this.read(STATE_DOC);
    if (!doc) return;
    this.nodes = doc.nodes ?? {};
    for (const w of doc.waiting ?? []) this.waiting.set(this.key(w), w);
    for (const [key, at] of doc.settled ?? []) this.settled.set(key, at);
    for (const id of Object.keys(this.nodes)) if (this.isBehind(id)) this.behind.add(id);
  }

  public start(): void {
    this.timer ??= setInterval(() => void this.tick(), this.opts.everyMs ?? 500);
    this.timer.unref();
  }

  /** Keeps what is still to check, the one in progress too when a node is slow to answer */
  public async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.stopped = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((r) => (timer = setTimeout(r, STOP_MS)))]);
    clearTimeout(timer);
    await this.save();
  }

  /** Where to resume this supernode's notices from */
  public cursor(supernode: string): string {
    return this.nodes[supernode]?.cursor ?? "";
  }

  /** One `rejected` event of the feed. Takes anything; never throws and never waits */
  public heard(from: Pick<Upstream, "id" | "peerKey">, event: any): void {
    if (!event || !Array.isArray(event.rejected)) return;
    const now = this.now();
    let counts: NodeCounts | undefined = this.nodes[from.id];
    const node = this.nodeOf(from);
    for (const n of event.rejected.slice(0, EVENT_MAX)) {
      if (typeof n?.umid !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(n.umid)) continue;
      counts ??= this.nodes[from.id] = { cursor: "", since: now, notices: 0, checked: 0, unchecked: 0, committed: {}, stateAt: [] };
      const entry: Waiting = {
        umid: n.umid,
        time: n.time >= now - TIME_PAST_MS && n.time <= now + TIME_AHEAD_MS ? n.time : now,
        class: ActiveProtocol.REFUSAL_REASONS.find((r) => r === n.class) ?? "other",
        from: from.id,
        ...(node ? { node } : {}),
        due: now + (this.opts.delayMs ?? 30_000),
        attempts: 0,
      };
      const key = this.key(entry);
      if (this.waiting.has(key) || now - (this.settled.get(key) ?? -Infinity) < SETTLED_MS) continue;
      counts.notices++;
      this.waiting.set(key, entry);
      if (this.waiting.size > WAITING_MAX) {
        const [first, oldest] = this.waiting.entries().next().value as [string, Waiting];
        this.waiting.delete(first);
        this.nodes[oldest.from].unchecked++;
      }
    }
    if (counts && typeof event.cursor === "string" && /^[0-9a-f]{1,32}-\d{1,16}$/.test(event.cursor)) {
      counts.cursor = event.cursor;
    }
    this.changed = true;
  }

  /** Check the next one that is due; one at a time */
  public tick(): Promise<void> {
    this.running ??= this.step()
      .catch((e) => ActiveLogger.warn(`Checking a refused transaction failed: ${(e as Error)?.message ?? e}`))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async step(): Promise<void> {
    const now = this.now();
    for (const [key, w] of this.waiting) {
      if (w.due > now) continue;
      let settled = false;
      try {
        // Kept before: not another one, and nobody is asked
        if ((await this.read(this.seenId(w)))?.done) {
          this.nodes[w.from].notices--;
          this.nodes[w.from].checked--;
          settled = true;
        } else settled = await this.check(w);
      } finally {
        // It can have been given up for a newer one while it was checked
        const held = this.waiting.delete(key);
        if (settled) {
          this.nodes[w.from].checked++;
          this.settled.delete(key);
          this.settled.set(key, this.now());
          if (this.settled.size > WAITING_MAX) this.settled.delete(this.settled.keys().next().value as string);
        } else if (held) {
          w.attempts++;
          w.due = this.now() + Math.min((this.opts.delayMs ?? 30_000) * 2 ** w.attempts, RETRY_MAX_MS);
          this.waiting.set(key, w);
        }
        this.changed = true;
      }
      break;
    }
    if (this.stopped) return;
    this.sayBehind();
    if (this.changed && now - this.savedAt >= (this.opts.saveMs ?? 10_000)) await this.save();
  }

  /**
   * Did the rest of the network commit it? True once that is known, either
   * way, and kept if it did; false to ask again later.
   */
  private async check(w: Waiting): Promise<boolean> {
    const ctx = this.opts.context();
    if (!ctx) return false;
    const { supernodes, attesters = [] } = this.opts.sources();
    const own = w.node ? this.opts.neighbourhood()?.find((n) => `${n.host}:${n.port}` === w.node) : undefined;
    const ownKey = own && (own.attest?.public ?? own.identity?.public);
    const others = [...supernodes, ...attesters].filter((u) => u.id !== w.from && u.id !== `${w.node}:http`);

    const attestations: ActiveDefinitions.ICommitAttestation[] = [];
    /** `:umid` documents by their hash */
    const docs = new Map<string, any>();
    let unheard = others.length;
    let silent = 0;
    for (const up of others) {
      unheard--;
      if ((this.silent.get(up.id) ?? 0) > this.now()) {
        silent++;
        continue;
      }
      try {
        const a = await up.attest(w.umid);
        // Never the sender's own, whatever address it was asked at
        if (a && a.umid === w.umid && a.outcome === "committed" && (!ownKey || ctx.keys.get(a.node)?.public !== ownKey)) {
          if (!docs.has(a.umidDocHash)) {
            const doc = await up.umid(w.umid);
            if (doc) docs.set(docHash(doc), doc);
          }
          attestations.push(a);
        }
      } catch {
        silent++;
        this.silent.set(up.id, this.now() + SILENT_MS);
      }
      if (this.stopped) return false;
      for (const [hash, umidDoc] of docs) {
        const q = quorum(
          attestations.filter((a) => a.umidDocHash === hash),
          umidDoc.umid?.$revs,
          ctx.keys,
          ctx.reachedPercent,
          ctx.networkSize
        );
        if (!q.reached) continue;
        await this.keep(w, q.agreed, umidDoc);
        return true;
      }
      // Not even with all the rest: no need to ask them
      if (!reaches(attestations.length + silent + unheard, ctx.reachedPercent, ctx.networkSize)) break;
    }
    if (attestations.length) return w.attempts + 1 >= PARTLY_ATTEMPTS && !silent;
    return !reaches(silent, ctx.reachedPercent, ctx.networkSize);
  }

  private async keep(w: Waiting, attestations: ActiveDefinitions.ICommitAttestation[], umidDoc: any): Promise<void> {
    // The first to get here names the record; one cut short goes on with that name
    const { events } = this.opts.store;
    const seenId = this.seenId(w);
    if (!(await this.read(seenId))) {
      const seen = { _id: seenId, record: `${PREFIX}${pad(w.time)},${w.umid},${w.from}`, done: false };
      await confirmWrite(() => events.put(seen), { what: `Record ${seenId}` });
    }
    const seen = await this.read(seenId);
    const _id: string = seen.record;
    const inFull = KEPT_IN_FULL.includes(w.class);
    const $revs = umidDoc.umid?.$revs;
    const stream = inFull ? undefined : Object.keys($revs?.$i ?? {})[0] ?? Object.keys($revs?.$o ?? {})[0] ?? "none";
    const record: RejectedRecord = {
      umid: w.umid,
      kind: "rejected-but-committed",
      supernode: w.from,
      class: w.class,
      at: new Date(w.time).toISOString(),
      checkedAt: new Date(this.now()).toISOString(),
      ...(stream === undefined ? {} : { stream }),
      attestations,
      umidDoc,
    };
    if (!(await this.read(_id))) {
      await confirmWrite(() => events.post({ _id, ...record }), { what: `Record ${_id}` });
    }
    if (stream !== undefined) await this.keepEnds(w.from, stream, _id);
    await confirmWrite(() => events.put({ ...seen, done: true }), { what: `Record ${seenId}` });

    const counts = this.nodes[w.from];
    counts.committed[w.class] = (counts.committed[w.class] ?? 0) + 1;
    if (w.class === "state") counts.stateAt = [...counts.stateAt, this.now()].slice(-BEHIND_COUNT);
    await this.opts.events
      .emit({ type: "tx.rejected", umid: w.umid, payload: { supernode: w.from, class: w.class, time: w.time } })
      .catch((e) => ActiveLogger.warn(`tx.rejected event not written: ${(e as Error)?.message ?? e}`));
  }

  /** The first and last KEPT_ENDS records of a stream stay, and the count of all */
  private async keepEnds(supernode: string, stream: string, id: string): Promise<void> {
    const _id = `${STREAM_PREFIX}${supernode},${stream}`;
    const held = (await this.read(_id)) ?? { _id, count: 0, first: [], last: [] };
    if (held.first.includes(id) || held.last.includes(id)) return;
    held.count++;
    let gone: string | undefined;
    if (held.first.length < KEPT_ENDS) held.first.push(id);
    else if (held.last.push(id) > KEPT_ENDS) gone = held.last.shift();
    await confirmWrite(() => this.opts.store.events.put(held), { what: `Record ${_id}` });
    if (gone) await this.opts.store.events.level.del(gone);
  }

  /** The counts per supernode; empty until one has sent a notice */
  public summary(): RejectionSummary[] {
    const waiting: { [supernode: string]: number } = {};
    for (const w of this.waiting.values()) waiting[w.from] = (waiting[w.from] ?? 0) + 1;
    return Object.keys(this.nodes).map((supernode) => {
      const c = this.nodes[supernode];
      const hours = Math.max(1, (this.now() - c.since) / 3_600_000);
      return {
        supernode,
        since: new Date(c.since).toISOString(),
        notices: c.notices,
        perHour: Math.round((c.notices / hours) * 10) / 10,
        checked: c.checked,
        unchecked: c.unchecked,
        waiting: waiting[supernode] ?? 0,
        committed: { ...c.committed },
        behind: this.isBehind(supernode),
      };
    });
  }

  private isBehind(supernode: string): boolean {
    const at = this.nodes[supernode].stateAt;
    return at.length >= BEHIND_COUNT && this.now() - at[0] < BEHIND_MS;
  }

  private sayBehind(): void {
    for (const id of Object.keys(this.nodes)) {
      const behind = this.isBehind(id);
      if (behind === this.behind.has(id)) continue;
      if (behind) {
        this.behind.add(id);
        ActiveLogger.warn(`${id} looks behind: it refuses transactions for their streams' positions that the network committed`);
      } else {
        this.behind.delete(id);
        ActiveLogger.info(`${id} no longer looks behind`);
      }
    }
  }

  /** The sender's `host:port` in the setup stream: by its address over HTTP, by its key over P2P */
  private nodeOf(from: Pick<Upstream, "id" | "peerKey">): string | undefined {
    const n = (this.opts.neighbourhood() ?? []).find((n) =>
      from.peerKey ? n?.identity?.public === from.peerKey : `${n?.host}:${n?.port}:http` === from.id
    );
    return n && `${n.host}:${n.port}`;
  }

  private key(w: Pick<Waiting, "from" | "umid">): string {
    return `${w.from},${w.umid}`;
  }

  private seenId(w: Waiting): string {
    return `${SEEN_PREFIX}${this.key(w)}`;
  }

  private async read(id: string): Promise<any | undefined> {
    const doc = await this.opts.store.events.get(id);
    return doc?._id === id ? doc : undefined;
  }

  private async save(): Promise<void> {
    if (!this.changed) return;
    this.changed = false;
    this.savedAt = this.now();
    try {
      const _rev = (await this.read(STATE_DOC))?._rev;
      const doc = {
        _id: STATE_DOC,
        ...(_rev ? { _rev } : {}),
        nodes: this.nodes,
        waiting: [...this.waiting.values()],
        settled: [...this.settled],
      };
      await confirmWrite(() => this.opts.store.events.put(doc), { what: "Counts of refused transactions" });
    } catch (e) {
      this.changed = true;
      ActiveLogger.warn((e as Error).message);
    }
  }
}

/**
 * Records at or after `since` (epoch ms), oldest first, without the
 * transaction and with the attesting nodes only by reference. `umid` gives
 * that transaction's records in full.
 */
export async function listRejected(
  store: Pick<HybridStore, "events">,
  { since = 0, umid }: { since?: number; umid?: string } = {}
): Promise<any[]> {
  const out: any[] = [];
  const PAGE = 100;
  let startkey = `${PREFIX}${pad(since)}`;
  for (;;) {
    const r = await store.events.allDocs({
      startkey,
      // allDocs swaps the last character for a high one, so this spans the prefix
      endkey: `${PREFIX}x`,
      limit: PAGE,
      include_docs: true,
    });
    const rows: any[] = r?.rows ?? [];
    for (const row of rows) {
      const { _id, _rev, ...record } = row?.doc?._id ? row.doc : row;
      if (umid === undefined) {
        const { umidDoc, attestations, ...rest } = record;
        out.push({ ...rest, attestedBy: (attestations ?? []).map((a: any) => a.node) });
      } else if (record.umid === umid) out.push(record);
    }
    if (rows.length < PAGE) return out;
    const last = rows[rows.length - 1];
    startkey = `${last._id ?? last.id}\u0000`;
  }
}

/** The counts as text, for `status` and `divergences` */
export function rejectionLines(summary: RejectionSummary[]): string[] {
  const counts = (s: RejectionSummary, full: boolean) =>
    Object.keys(s.committed)
      .filter((c) => KEPT_IN_FULL.includes(c) === full)
      .map((c) => `${c} ${s.committed[c]}`)
      .join(", ");
  return summary.map((s) => {
    const look = counts(s, true);
    const rest = counts(s, false);
    return (
      `${s.supernode}${s.behind ? " (behind)" : ""}: refused ${s.notices} (${s.perHour} an hour), checked ${s.checked}` +
      (s.unchecked ? `, not checked ${s.unchecked}` : "") +
      `; rejected but committed: ${look || rest ? "" : "none"}` +
      [look && `${look} (look at these)`, rest].filter(Boolean).join("; ")
    );
  });
}
