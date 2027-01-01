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
import type { Sources } from "./types";
import type { Upstream } from "./upstream";
import { docHash, quorum, reaches, VerifyContext } from "./verify";

/** A source that did not answer is not asked again for this long */
const SILENT_MS = 60_000;

export type NodeEntry = { host: string; port: number | string; identity?: { public?: string }; attest?: { public?: string } };

/** The id of the HTTP upstream at the address of a setup stream's entry */
const entryId = (n: NodeEntry) => `${n?.host}:${n?.port}:http`;
/** The hash of the key an entry's node signs votes and commits with */
const entryKey = (n: NodeEntry) => ActiveCrypto.keyHash(n?.attest?.public ?? n?.identity?.public ?? "");

export interface AgreementOptions {
  sources: () => Sources;
  context: () => VerifyContext | undefined;
  /** The setup stream's document, to know which node the sender is */
  setup: () => { neighbourhood?: NodeEntry[] } | undefined;
  now: () => number;
  /** True once the node is stopping: nobody more is asked */
  stopped: () => boolean;
}

/** What the others said of one transaction */
export type Agreement =
  | { agreed: ActiveDefinitions.ICommitAttestation[]; umidDoc: any }
  | {
      agreed?: undefined;
      /** Some of them committed it */
      some: boolean;
      /** Some did not answer, and with them it could be a quorum */
      silent: boolean;
      /** So many did not answer that they could make a quorum */
      open: boolean;
    };

/**
 * Asks the supernodes other than the one that told of a transaction whether
 * they committed it. Used for what the followed supernode says but signs
 * nothing for.
 */
export class Agreements {
  private readonly silent = new Map<string, number>();

  constructor(private readonly opts: AgreementOptions) {}

  /**
   * The key of the node that sent this, from its entry in the setup stream:
   * found by its key over P2P, by its address over HTTP. Nothing it sends says
   * which node it is.
   */
  public senderOf(from: Pick<Upstream, "id" | "peerKey">): string | undefined {
    const entry = (this.opts.setup()?.neighbourhood ?? []).find((n) =>
      from.peerKey ? n?.identity?.public === from.peerKey : entryId(n) === from.id
    );
    return entry && entryKey(entry);
  }

  /**
   * Did the rest of the network commit it? The sender's own attestation never
   * counts, whatever address it was asked at. While the sender is not known,
   * the quorum has to hold without any one of its nodes. Undefined: not asked.
   */
  public async ask(umid: string, from: string, sender?: string): Promise<Agreement | undefined> {
    const ctx = this.opts.context();
    if (!ctx) return undefined;
    const { supernodes, attesters = [] } = this.opts.sources();
    const keyOf = (ref: string) => ActiveCrypto.keyHash(ctx.keys.get(ref)?.public ?? "");
    const own = (this.opts.setup()?.neighbourhood ?? []).filter((n) => entryKey(n) === sender).map(entryId);
    const others = [...supernodes, ...attesters].filter((u) => u.id !== from && !own.includes(u.id));
    const spare = sender ? 0 : 1;
    const enough = (count: number) => reaches(count, ctx.reachedPercent, ctx.networkSize);

    const attestations: ActiveDefinitions.ICommitAttestation[] = [];
    /** `:umid` documents by their hash */
    const docs = new Map<string, any>();
    let unheard = others.length;
    let silent = 0;
    for (const up of others) {
      unheard--;
      if ((this.silent.get(up.id) ?? 0) > this.opts.now()) {
        silent++;
        continue;
      }
      try {
        const a = await up.attest(umid);
        if (a && a.umid === umid && a.outcome === "committed" && (!sender || keyOf(a.node) !== sender)) {
          if (!docs.has(a.umidDocHash)) {
            const doc = await up.umid(umid);
            if (doc) docs.set(docHash(doc), doc);
          }
          attestations.push(a);
        }
      } catch {
        silent++;
        this.silent.set(up.id, this.opts.now() + SILENT_MS);
      }
      if (this.opts.stopped()) return undefined;
      for (const [hash, umidDoc] of docs) {
        const q = quorum(
          attestations.filter((a) => a.umidDocHash === hash),
          umidDoc.umid?.$revs,
          ctx.keys,
          ctx.reachedPercent,
          ctx.networkSize
        );
        if (q.reached && enough(q.count - spare)) return { agreed: q.agreed, umidDoc };
      }
      // Not even with all the rest: no need to ask them
      if (!enough(attestations.length + silent + unheard)) break;
    }
    const same = Math.max(0, ...attestations.map((a) => attestations.filter((b) => b.umidDocHash === a.umidDocHash).length));
    return { some: attestations.length > 0, silent: silent > 0 && enough(same + silent - spare), open: enough(silent) };
  }
}
