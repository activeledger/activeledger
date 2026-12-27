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

import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import {
  ContractFiles,
  ContractSource,
} from "@activeledger/activecontracts/lib/source";
import type { HybridStore, Sources, StreamLookup } from "./types";
import { heldNewer, readDoc, splitRev, writeAtRev } from "./lookup";
import { revPosition } from "@activeledger/activesync";
import { docHash } from "./verify";

/**
 * Keeps the compiled contract files Process runs (`contracts/<ns>/<id>.js`
 * and `<id>@<version>.js`, see Process.start setupLocation) in step with
 * the contract streams this hybrid holds.
 */

/** True when a document is a contract stream's state */
export function isContractStream(doc: any): boolean {
  return (
    !!doc &&
    typeof doc._id === "string" &&
    !doc._id.includes(":") &&
    typeof doc.namespace === "string" &&
    !!doc.namespace &&
    !!doc.compiled &&
    typeof doc.contract === "object" &&
    doc.contract !== null
  );
}

/** Semver-ish order, as Process sorts contract files for "latest" */
const byVersion = (a: string, b: string) => {
  const pad = (v: string) =>
    v
      .split(".")
      .map((p) => "00000000".substring(0, 8 - p.length) + p)
      .join(".");
  return pad(a).localeCompare(pad(b));
};

export interface ContractBuilderOptions {
  store: Pick<HybridStore, "data">;
  sources: Sources | (() => Sources);
  /** Kept for callers; a stream this hybrid does not hold is fetched through `verify` instead */
  lookup?: StreamLookup;
  /**
   * Proves a fetched contract stream is what the network agreed (its state
   * hash is in a quorum-signed commit attestation). Without it a contract
   * this hybrid does not hold is not fetched at all: compiling code that
   * nothing signed would let an upstream run its own code here. Undefined
   * when it cannot tell yet: a node did not answer, or the transaction is too
   * recent for every node to have attested it.
   */
  verify?: (state: any, meta: any) => Promise<boolean | undefined>;
  /** Default `<cwd>/contracts/`, where Process looks */
  rootDir?: string;
}

/** Set when `verify` could not tell yet or a node did not answer: a "no" then settles nothing */
interface Asked {
  silent: boolean;
}

export class ContractBuilder {
  private readonly files: ContractFiles;
  /** Contract stream id -> `<rev>:<content hash>` last built */
  private readonly built = new Map<string, string>();
  /**
   * Contract stream id -> `<rev>:<content hash>` known to be what the network
   * agreed. The content is part of the key: a revision string alone could be
   * kept while the document under it is swapped.
   */
  private readonly trustedRev = new Map<string, string>();

  /** How long a contract that could not be built for a submit is not tried again */
  public static readonly RETRY_MS = 30_000;
  /** The same when it could not be told yet (see Asked) */
  public static readonly NO_ANSWER_RETRY_MS = 3_000;
  /** Longest contract id, as a supernode serves (HybridApi.isStreamId), and namespace, a directory name */
  private static readonly ID_MAX = 128;
  private static readonly NAMESPACE_MAX = 255;
  private static readonly REFUSED_MAX = 1000;
  /** `<namespace>/<id>@<held revision>` -> when it may be tried again */
  private readonly refused = new Map<string, number>();
  private readonly preparing = new Map<string, Promise<void>>();

  constructor(private readonly options: ContractBuilderOptions) {
    this.files = new ContractFiles(
      options.rootDir ?? path.join(process.cwd(), "contracts") + "/"
    );
  }

  private sources(): Sources {
    const s = this.options.sources;
    return typeof s === "function" ? s() : s;
  }

  /** A `<umid>:umid` doc: the local data db first, then the upstreams */
  private fetchUmid = async (umid: string): Promise<any | undefined> => {
    const local = await readDoc(this.options.store.data, `${umid}:umid`);
    if (local) return local;
    const { supernodes, peers } = this.sources();
    for (const source of [...supernodes, ...peers]) {
      try {
        const doc = await source.umid(umid);
        if (doc?.umid?.$umid === umid) return doc;
      } catch {
        // Try the next
      }
    }
    return undefined;
  };

  /**
   * Write every version of a contract stream that can be recovered, latest
   * last so `<id>.js` is the highest version. Skipped when this revision was
   * already built.
   */
  public async rebuild(state: any, asked: Asked = { silent: false }): Promise<{ built: string[]; failed: { version: string; reason: string }[] }> {
    const out = { built: [] as string[], failed: [] as { version: string; reason: string }[] };
    if (!isContractStream(state)) return out;
    if (state._rev && this.built.get(state._id) === `${state._rev}:${docHash(state)}`) return out;
    // Whatever path put this state in the store, code is compiled only from
    // a revision the network is known to have agreed
    if (!(await this.trusted(state, asked))) {
      out.failed.push({ version: "*", reason: "contract stream is not verified" });
      ActiveLogger.warn(`Not building contract ${state._id}@${state._rev}: not verified`);
      return out;
    }
    for (const version of Object.keys(state.contract).sort(byVersion)) {
      try {
        const source = await ContractSource.resolve(state, version, this.fetchUmid);
        this.files.write(
          state.namespace,
          state._id,
          version,
          ContractSource.transpile(source.base64, source.target)
        );
        out.built.push(version);
      } catch (e) {
        const reason = (e as Error)?.message || String(e);
        out.failed.push({ version, reason });
        ActiveLogger.warn(`Cannot build contract ${state._id}@${version}: ${reason}`);
      }
    }
    if (!out.failed.length && state._rev) this.built.set(state._id, `${state._rev}:${docHash(state)}`);
    return out;
  }

  /**
   * Is this exact revision what the network agreed, with a quorum of
   * attestations for it? Known when a quorum was already shown (`onWritten`,
   * or fetched through `verify`); otherwise it is checked now.
   */
  private async trusted(state: any, asked: Asked): Promise<boolean> {
    const mark = `${state._rev}:${docHash(state)}`;
    if (this.trustedRev.get(state._id) === mark) return true;
    const verify = this.options.verify;
    if (!verify) return false;
    const meta = await readDoc(this.options.store.data, `${state._id}:stream`);
    const proven = meta ? await verify(state, meta) : false;
    if (proven === undefined) asked.silent = true;
    if (!proven) return false;
    this.trustedRev.set(state._id, mark);
    return true;
  }

  /**
   * Rebuild any contract streams among documents just written. The caller
   * passes only documents that a quorum of attestations backs, so they are
   * trusted. A verified feed item is not enough: it carries one node's
   * attestation. Any other copy goes to `rebuild`, which checks it.
   */
  public async onWritten(docs: any[]): Promise<void> {
    for (const doc of docs) {
      if (!isContractStream(doc)) continue;
      // Build from what was stored, which carries the final revision
      const stored = (await readDoc(this.options.store.data, doc._id)) ?? doc;
      // It can have been replaced since the caller checked it: then it is not
      // what was verified, and rebuild checks it
      if (doc._rev && docHash(stored) === docHash(doc)) this.trustedRev.set(stored._id, `${stored._rev}:${docHash(stored)}`);
      await this.rebuild(stored);
    }
  }

  /**
   * Make sure the contract an entry runs is on disk: a first-seen contract
   * is fetched (when a lookup is given) and built. Default contracts ship
   * with the node and need nothing.
   */
  /** Fetch a contract stream from the supernodes and keep it only if it verifies */
  private async fetchVerified(id: string, asked: Asked): Promise<any | undefined> {
    const verify = this.options.verify;
    if (!verify) {
      ActiveLogger.warn(`Contract ${id} is not held and no verifier is set; not fetched`);
      return undefined;
    }
    const sources = this.options.sources;
    const { supernodes } = typeof sources === "function" ? sources() : sources;
    // Ask every supernode and keep the highest revision that verifies, so one
    // that serves an older (still attested) state cannot roll the contract back
    let best: { state: any; meta: any } | undefined;
    for (const up of supernodes) {
      try {
        const r = await up.streams([{ id }]);
        const state = r.docs.find((d: any) => d?._id === id);
        const meta = r.docs.find((d: any) => d?._id === `${id}:stream`);
        const proven = state && meta ? await verify(state, meta) : false;
        if (proven === undefined) asked.silent = true;
        if (!proven) continue;
        if (!best || revPosition(state._rev) > revPosition(best.state._rev)) best = { state, meta };
      } catch (e) {
        asked.silent = true;
        ActiveLogger.warn(`Contract ${id}: ${up.id}: ${(e as Error)?.message || e}`);
      }
    }
    if (!best) return undefined;
    const db = this.options.store.data;
    if (await heldNewer(db, best.state)) {
      ActiveLogger.warn(`Contract ${id} is held at a later revision than ${best.state._rev}, which was not kept`);
      return undefined;
    }
    if (!((await writeAtRev(db, best.meta)) && (await writeAtRev(db, best.state)))) return undefined;
    this.trustedRev.set(id, `${best.state._rev}:${docHash(best.state)}`);
    return best.state;
  }

  /**
   * ensureFor for a submitted transaction. Anyone can name any contract, so
   * calls for the same one share the work, and one that could not be built (a
   * label, or a contract that does not verify) is left alone for a while,
   * until its stored revision changes.
   */
  public async ensureForSubmit($tx: any): Promise<void> {
    const ns = $tx?.$namespace;
    const id = String($tx?.$contract).split("@")[0];
    // It is read from the store below, so it has to be a plain id
    if (ns === "default" || !id || id.includes("/") || id.includes("..")) return;
    if (id.length > ContractBuilder.ID_MAX || String(ns).length > ContractBuilder.NAMESPACE_MAX) return;
    const name = `${ns}/${id}`;
    const running = this.preparing.get(name);
    if (running) return running;
    const work = (async () => {
      const state = () => readDoc(this.options.store.data, id);
      const until = this.refused.get(`${name}@${(await state())?._rev}`);
      if (until !== undefined && Date.now() < until) return;
      const asked: Asked = { silent: false };
      try {
        await this.ensureFor({ $tx }, asked);
      } finally {
        const held = await state();
        if (!held || this.built.get(id) !== `${held._rev}:${docHash(held)}`) {
          const key = `${name}@${held?._rev}`;
          this.refused.delete(key);
          this.refused.set(key, Date.now() + (asked.silent ? ContractBuilder.NO_ANSWER_RETRY_MS : ContractBuilder.RETRY_MS));
          if (this.refused.size > ContractBuilder.REFUSED_MAX) this.refused.delete(this.refused.keys().next().value as string);
        }
      }
    })().finally(() => this.preparing.delete(name));
    this.preparing.set(name, work);
    return work;
  }

  public async ensureFor(entry: any, asked: Asked = { silent: false }): Promise<void> {
    const ns = entry?.$tx?.$namespace;
    const contract = entry?.$tx?.$contract;
    if (typeof ns !== "string" || typeof contract !== "string" || ns === "default") return;
    const id = contract.split("@")[0];
    if (!id || id.includes("/") || id.includes("..")) return;
    let state = await readDoc(this.options.store.data, id);
    // A transaction that names this contract stream in its signed $revs fixes
    // the revision it must run against; an older one is a rollback
    const named = entry?.$revs?.$i?.[id] ?? entry?.$revs?.$o?.[id];
    const expected = typeof named === "string" ? splitRev(named).state : undefined;
    const behind = (doc: any) => !!expected && revPosition(doc._rev) < revPosition(expected);
    // Already built at this revision, and not older than the transaction needs
    if (state && !behind(state) && this.files.exists(ns, id) && this.built.get(id) === `${state._rev}:${docHash(state)}`) return;
    if (state && behind(state)) state = undefined;
    if (!state) state = await this.fetchVerified(id, asked);
    if (state && behind(state)) {
      ActiveLogger.warn(`Contract ${id} is at ${state._rev}, the transaction needs ${expected}; not built`);
      return;
    }
    // A label (symlink) is not a stream; Process resolves it on disk
    if (state) await this.rebuild(state, asked);
  }
}

/**
 * Options Process reads from ActiveOptions. A hybrid takes them from the
 * on-ledger setup stream so it checks transactions as the supernodes do:
 * `security` (namespaces, signedOutputs, hardenedKeys, contractIsolation).
 * `build` is not on-ledger: NetworkBuild sets what the supernodes say. This
 * only makes sure of 40300, which a hybrid requires of its supernodes.
 */
export function applyExecutionOptions(setupDoc: any, build = 40300): void {
  if (setupDoc && typeof setupDoc.security === "object" && setupDoc.security) {
    ActiveOptions.set("security", setupDoc.security);
  } else if (!ActiveOptions.get<any>("security", null)) {
    ActiveOptions.set("security", { namespace: {}, signedOutputs: false, hardenedKeys: false });
  }
  if (ActiveOptions.get<number>("build", 0) < build) ActiveOptions.set("build", build);
}
