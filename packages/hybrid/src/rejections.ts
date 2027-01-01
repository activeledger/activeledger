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
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveProtocol } from "@activeledger/activeprotocol";
import { confirmWrite } from "@activeledger/activeutilities";
import { STATEMENT_WINDOW_MS, statementSigner } from "./build";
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
 * In the events database, written together for each one kept:
 *  - `rejected:<ms>,<umid>,<supernode>`: the record, never removed for its age
 *  - `rejections-seen:<supernode>,<umid>`: says it was counted, so there is one
 *    record and one count for the two whatever time a notice gives. Removed
 *    after SEEN_MS for the reasons that are not kept in full
 *  - `rejections-expire:<ms>,<supernode>,<umid>`: when to remove that one
 *  - `rejections-stream:<supernode>,<stream>`: which records are kept for a stream
 *  - `rejections-state`: the counts, the place in the feed and what is still to check
 */
const PREFIX = "rejected:";
const STREAM_PREFIX = "rejections-stream:";
const SEEN_PREFIX = "rejections-seen:";
const EXPIRE_PREFIX = "rejections-expire:";
const STATE_DOC = "rejections-state";

/** Reasons kept in full; the others keep the first and last KEPT_ENDS per supernode and stream */
const KEPT_IN_FULL: readonly string[] = ["contract", "signature"];
const KEPT_ENDS = 10;
/** The most waiting to be checked; the oldest are given up past it */
export const WAITING_MAX = 2000;
/** One checked this recently is not taken again, for the last WAITING_MAX checked */
const SETTLED_MS = 3_600_000;
/**
 * How long one whose record may be dropped is known as counted. A supernode
 * sends again only what came after the place last saved here, seconds before.
 */
export const SEEN_MS = 7 * 86_400_000;
/** Between two looks for those past it, and the most removed in one */
const EXPIRE_EVERY_MS = 3_600_000;
const EXPIRE_PAGE = 100;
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
  /** Hashes of the setup stream's keys that supernode is known by; none until it is known */
  keys: string[];
  /** When to ask next, epoch ms */
  due: number;
  attempts: number;
}

/** A check's result: a quorum's attestations, or that there is none, or to ask again */
type Checked = { agreed: ActiveDefinitions.ICommitAttestation[]; umidDoc: any } | "none" | "undecided" | "later";

interface NodeCounts {
  /** Where to resume its notices from */
  cursor: string;
  /** When the first notice came, epoch ms */
  since: number;
  notices: number;
  checked: number;
  /** Given up unchecked, because too many were waiting */
  unchecked: number;
  /** Given up when some others committed it and no quorum agreed */
  undecided: number;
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
  undecided: number;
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
  /** The setup stream's document, to know the sender by its key */
  setup: () => { _id: string; neighbourhood?: NodeEntry[] } | undefined;
  events: EventSink;
  /** Wait before the first ask, so the rest of the network has finished. Default 30 s */
  delayMs?: number;
  /** Between two checks. Default 500 ms */
  everyMs?: number;
  /** Between two writes of the counts. Default 10 s */
  saveMs?: number;
  now?: () => number;
}

/** The id of the HTTP upstream at the address of a setup stream's entry */
const entryId = (n: NodeEntry) => `${n?.host}:${n?.port}:http`;
/** The hash of the key an entry's node signs votes and commits with */
const entryKey = (n: NodeEntry) => ActiveCrypto.keyHash(n?.attest?.public ?? n?.identity?.public ?? "");

const pad = (ms: number) => String(Math.max(0, Math.floor(ms))).padStart(13, "0");

export class Rejections {
  private nodes: { [supernode: string]: NodeCounts } = {};
  private readonly waiting = new Map<string, Waiting>();
  /** When the last ones were checked, by supernode and umid */
  private readonly settled = new Map<string, number>();
  /** The key that signed the build each open feed's supernode named, by upstream id */
  private readonly signers = new Map<string, string>();
  /** The one being checked */
  private checking?: string;
  /** Records that made room, still to be removed */
  private gone: string[] = [];
  private expiredAt = 0;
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
    this.gone = doc.gone ?? [];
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

  /** A feed to this supernode opens: where to resume its notices from */
  public open(from: Pick<Upstream, "id">): string {
    // Another node can answer at the same address
    this.signers.delete(from.id);
    return this.nodes[from.id]?.cursor ?? "";
  }

  /** The signed build this supernode named on its open feed, which says whose key it holds */
  public identified(from: Pick<Upstream, "id" | "peerKey">, statement: any): void {
    if (this.signers.has(from.id)) return;
    const ctx = this.opts.context();
    const setup = this.opts.setup();
    if (!ctx || !setup || !(Math.abs(this.now() - statement?.time) <= STATEMENT_WINDOW_MS)) return;
    const signer = statementSigner(statement, setup._id, ctx.keys);
    if (!signer) return;
    this.signers.set(from.id, ActiveCrypto.keyHash(signer.public));
    const keys = this.keysOf(from);
    for (const w of this.waiting.values()) if (w.from === from.id && !w.keys.length) w.keys = keys;
    this.changed = true;
  }

  /** One `rejected` event of the feed. Takes anything; never throws and never waits */
  public heard(from: Pick<Upstream, "id" | "peerKey">, event: any): void {
    if (!event || !Array.isArray(event.rejected)) return;
    const now = this.now();
    let counts: NodeCounts | undefined = this.nodes[from.id];
    const keys = this.keysOf(from);
    for (const n of event.rejected.slice(0, EVENT_MAX)) {
      if (typeof n?.umid !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(n.umid)) continue;
      counts ??= this.nodes[from.id] = { cursor: "", since: now, notices: 0, checked: 0, unchecked: 0, undecided: 0, committed: {}, stateAt: [] };
      const entry: Waiting = {
        umid: n.umid,
        time: typeof n.time === "number" && n.time >= now - TIME_PAST_MS && n.time <= now + TIME_AHEAD_MS ? n.time : now,
        class: ActiveProtocol.REFUSAL_REASONS.find((r) => r === n.class) ?? "other",
        from: from.id,
        keys,
        due: now + (this.opts.delayMs ?? 30_000),
        attempts: 0,
      };
      const key = this.key(entry);
      if (this.waiting.has(key) || now - (this.settled.get(key) ?? -Infinity) < SETTLED_MS) continue;
      counts.notices++;
      this.waiting.set(key, entry);
      if (this.waiting.size > WAITING_MAX) {
        for (const [first, oldest] of this.waiting) {
          // That one is settled by its check
          if (first === this.checking) continue;
          this.waiting.delete(first);
          this.nodes[oldest.from].unchecked++;
          break;
        }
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
      this.checking = key;
      let settled = false;
      try {
        settled = await this.settle(w);
      } finally {
        this.checking = undefined;
        if (!settled) {
          this.waiting.delete(key);
          w.attempts++;
          w.due = this.now() + Math.min((this.opts.delayMs ?? 30_000) * 2 ** w.attempts, RETRY_MAX_MS);
          this.waiting.set(key, w);
        }
        this.changed = true;
      }
      break;
    }
    if (this.stopped) return;
    await this.clean();
    this.sayBehind();
    if (this.changed && now - this.savedAt >= (this.opts.saveMs ?? 10_000)) await this.save();
  }

  /** Check one and count it. False: ask again later */
  private async settle(w: Waiting): Promise<boolean> {
    const seenId = `${SEEN_PREFIX}${this.key(w)}`;
    // Kept before: not another one, and nobody is asked
    if (await this.read(seenId)) return this.count(w, (c) => c.notices--);
    const result = await this.check(w);
    if (result === "later") return false;
    if (result === "none") return this.count(w, (c) => c.checked++);
    if (result === "undecided") return this.count(w, (c) => c.undecided++);

    const now = this.now();
    const { agreed, umidDoc } = result;
    const end = `,${w.umid},${w.from}`;
    const _id = `${PREFIX}${pad(w.time)}${end}`;
    const docs: any[] = [{ _id: seenId, at: now }];
    const gone: string[] = [];
    let known = !!(await this.read(_id));
    let stream: string | undefined;
    if (!KEPT_IN_FULL.includes(w.class)) {
      const $revs = umidDoc.umid?.$revs;
      stream = Object.keys($revs?.$i ?? {})[0] ?? Object.keys($revs?.$o ?? {})[0] ?? "none";
      const streamId = `${STREAM_PREFIX}${w.from},${stream}`;
      const held = (await this.read(streamId)) ?? { _id: streamId, count: 0, first: [], last: [] };
      known ||= [...held.first, ...held.last].some((id: string) => id.endsWith(end));
      // The first and last KEPT_ENDS stay, and the count of all
      held.count++;
      if (held.first.length < KEPT_ENDS) held.first.push(_id);
      else if (held.last.push(_id) > KEPT_ENDS) gone.push(held.last.shift());
      docs.push(held, { _id: `${EXPIRE_PREFIX}${pad(now + SEEN_MS)},${this.key(w)}`, seen: seenId });
    }
    if (known) return this.count(w, (c) => c.notices--);

    const record: RejectedRecord = {
      umid: w.umid,
      kind: "rejected-but-committed",
      supernode: w.from,
      class: w.class,
      at: new Date(w.time).toISOString(),
      checkedAt: new Date(now).toISOString(),
      ...(stream === undefined ? {} : { stream }),
      attestations: agreed,
      umidDoc,
    };
    const add = (c: NodeCounts) => {
      c.checked++;
      c.committed[w.class] = (c.committed[w.class] ?? 0) + 1;
      if (w.class === "state") c.stateAt = [...c.stateAt, now].slice(-BEHIND_COUNT);
    };
    // The record and its count in one write: after a stop there are both or neither
    const key = this.key(w);
    const counts = structuredClone(this.nodes[w.from]);
    add(counts);
    const state = await this.stateDoc();
    state.nodes = { ...state.nodes, [w.from]: counts };
    state.waiting = state.waiting.filter((other: Waiting) => this.key(other) !== key);
    state.settled.push([key, now]);
    state.gone.push(...gone);
    const all = [...docs, { _id, ...record }, state];
    await confirmWrite(() => this.opts.store.events.bulkDocs(all), { what: `Record ${_id}` });
    this.savedAt = now;
    this.gone.push(...gone);
    this.count(w, add);
    await this.opts.events
      .emit({ type: "tx.rejected", umid: w.umid, payload: { supernode: w.from, class: w.class, time: w.time } })
      .catch((e) => ActiveLogger.warn(`tx.rejected event not written: ${(e as Error)?.message ?? e}`));
    return true;
  }

  /** This one is settled: no longer waiting, and not taken again for a while */
  private count(w: Waiting, add: (counts: NodeCounts) => void): true {
    const key = this.key(w);
    add(this.nodes[w.from]);
    this.waiting.delete(key);
    this.settled.delete(key);
    this.settled.set(key, this.now());
    if (this.settled.size > WAITING_MAX) this.settled.delete(this.settled.keys().next().value as string);
    return true;
  }

  /** Remove the records that made room, and now and then what is past SEEN_MS */
  private async clean(): Promise<void> {
    const { level } = this.opts.store.events;
    while (this.gone.length) {
      await level.del(this.gone[0]);
      this.gone.shift();
      this.changed = true;
    }
    const now = this.now();
    if (now - this.expiredAt < EXPIRE_EVERY_MS) return;
    const r = await this.opts.store.events.allDocs({
      startkey: EXPIRE_PREFIX,
      // allDocs swaps the last character for a high one, so this spans the prefix
      endkey: `${EXPIRE_PREFIX}x`,
      limit: EXPIRE_PAGE,
      include_docs: true,
    });
    const rows: any[] = (r?.rows ?? []).map((row: any) => (row?.doc?._id ? row.doc : row));
    const past = rows.filter((d) => Number(d._id.slice(EXPIRE_PREFIX.length).split(",")[0]) <= now);
    for (const d of past) {
      await level.del(d.seen);
      await level.del(d._id);
    }
    // A full page: more with the next step
    if (past.length < EXPIRE_PAGE) this.expiredAt = now;
  }

  /**
   * Did the rest of the network commit it? The sender's own attestation never
   * counts, whatever address it was asked at. While the sender is not known,
   * the quorum has to hold without any one of its nodes.
   */
  private async check(w: Waiting): Promise<Checked> {
    const ctx = this.opts.context();
    if (!ctx) return "later";
    const { supernodes, attesters = [] } = this.opts.sources();
    const keyOf = (ref: string) => ActiveCrypto.keyHash(ctx.keys.get(ref)?.public ?? "");
    const own = (this.opts.setup()?.neighbourhood ?? []).filter((n) => w.keys.includes(entryKey(n))).map(entryId);
    const others = [...supernodes, ...attesters].filter((u) => u.id !== w.from && !own.includes(u.id));
    const spare = w.keys.length ? 0 : 1;
    const enough = (count: number) => reaches(count, ctx.reachedPercent, ctx.networkSize);

    const attestations: ActiveDefinitions.ICommitAttestation[] = [];
    /** `:umid` documents by their hash */
    const docs = new Map<string, any>();
    let unheard = others.length;
    let silent = 0;
    let agreedWithSender = false;
    for (const up of others) {
      unheard--;
      if ((this.silent.get(up.id) ?? 0) > this.now()) {
        silent++;
        continue;
      }
      try {
        const a = await up.attest(w.umid);
        if (a && a.umid === w.umid && a.outcome === "committed" && !w.keys.includes(keyOf(a.node))) {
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
      if (this.stopped) return "later";
      for (const [hash, umidDoc] of docs) {
        const q = quorum(
          attestations.filter((a) => a.umidDocHash === hash),
          umidDoc.umid?.$revs,
          ctx.keys,
          ctx.reachedPercent,
          ctx.networkSize
        );
        if (!q.reached) continue;
        if (enough(q.count - spare)) return { agreed: q.agreed, umidDoc };
        agreedWithSender = true;
      }
      // Not even with all the rest: no need to ask them
      if (!enough(attestations.length + silent + unheard)) break;
    }
    // It can be settled once the sender is known
    if (agreedWithSender) return "later";
    if (attestations.length) return w.attempts + 1 >= PARTLY_ATTEMPTS && !silent ? "undecided" : "later";
    return enough(silent) ? "later" : "none";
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
        undecided: c.undecided,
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

  /**
   * The keys a supernode is known by: of its entry in the setup stream, by its
   * key over P2P or its address over HTTP, and the one its build is signed with
   */
  private keysOf(from: Pick<Upstream, "id" | "peerKey">): string[] {
    const entry = (this.opts.setup()?.neighbourhood ?? []).find((n) =>
      from.peerKey ? n?.identity?.public === from.peerKey : entryId(n) === from.id
    );
    const signer = this.signers.get(from.id);
    return [...new Set([...(entry ? [entryKey(entry)] : []), ...(signer ? [signer] : [])])];
  }

  private key(w: Pick<Waiting, "from" | "umid">): string {
    return `${w.from},${w.umid}`;
  }

  private async read(id: string): Promise<any | undefined> {
    const doc = await this.opts.store.events.get(id);
    return doc?._id === id ? doc : undefined;
  }

  private async stateDoc(): Promise<any> {
    const _rev = (await this.read(STATE_DOC))?._rev;
    return {
      _id: STATE_DOC,
      ...(_rev ? { _rev } : {}),
      nodes: this.nodes,
      waiting: [...this.waiting.values()],
      settled: [...this.settled],
      gone: [...this.gone],
    };
  }

  private async save(): Promise<void> {
    if (!this.changed) return;
    this.changed = false;
    this.savedAt = this.now();
    try {
      const doc = await this.stateDoc();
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
      (s.undecided ? `, no agreement ${s.undecided}` : "") +
      (s.unchecked ? `, not checked ${s.unchecked}` : "") +
      `; rejected but committed: ${look || rest ? "" : "none"}` +
      [look && `${look} (look at these)`, rest].filter(Boolean).join("; ")
    );
  });
}
