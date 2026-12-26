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
import { ActiveOptions } from "@activeledger/activeoptions";

/**
 * Read locks on activity streams: which namespaces may read a part of a
 * stream from contract code (`$r`, getAnyStreamReadOnly, getVolatile).
 *
 * The caller's namespace is the transaction's, which the engine ties to the
 * contract that runs (Process.NAMESPACE_BINDING_BUILD), so this needs that
 * build level too.
 */
export class ReadLock {
  /** Build level from which read locks are enforced */
  public static readonly BUILD = 50600;

  /** The meta fields that lock a stream. Fixed when the stream is created */
  public static readonly FIELDS = [
    "ns",
    "readLock",
    "contractlock",
    "namespaceLock",
  ] as const;

  /**
   * Which lock fields differ between the meta a stream was loaded with and
   * the meta about to be written. Only fields the stream had or has.
   *
   * @param {ActiveDefinitions.IMeta | undefined} loaded
   * @param {ActiveDefinitions.IMeta | undefined} written
   * @returns {string[]}
   */
  public static changed(
    loaded: ActiveDefinitions.IMeta | undefined,
    written: ActiveDefinitions.IMeta | undefined
  ): string[] {
    return ReadLock.FIELDS.filter(
      (field) =>
        JSON.stringify((loaded as any)?.[field]) !==
        JSON.stringify((written as any)?.[field])
    );
  }

  public static enabled(): boolean {
    return ActiveOptions.get<number>("build", 0) >= ReadLock.BUILD;
  }

  /**
   * Split a document id into its stream and the part of it being read
   *
   * @param {string} id
   */
  public static split(id: string): {
    stream: string;
    part: "state" | "stream" | "volatile";
  } {
    const at = id.indexOf(":");
    if (at === -1) return { stream: id, part: "state" };
    const suffix = id.substring(at + 1);
    return {
      stream: id.substring(0, at),
      part:
        suffix === "volatile" ? "volatile" : suffix === "stream" ? "stream" : "state",
    };
  }

  /**
   * May this namespace read this part of the stream?
   *
   * @param {ActiveDefinitions.IMeta | undefined} meta The stream's `:stream` document
   * @param {"state" | "stream" | "volatile"} part
   * @param {string} namespace The namespace of the contract that reads
   */
  public static allowed(
    meta: ActiveDefinitions.IMeta | undefined,
    part: "state" | "stream" | "volatile",
    namespace: string | undefined
  ): boolean {
    const lock = meta?.readLock;
    // No lock: as it always was
    if (!lock) return true;
    // The node's own contracts, and the namespace that made the stream
    if (namespace === "default" || (namespace && namespace === meta?.ns)) {
      return true;
    }
    const who = lock[part];
    if (who === undefined) return part !== "volatile";
    if (who === "*") return true;
    return !!namespace && Array.isArray(who) && who.indexOf(namespace) !== -1;
  }

  /**
   * A private copy of the lock fields (ReadLock.FIELDS) of the streams a transaction
   * has loaded (`$i` / `$o`), taken before the contract runs. The contract is
   * handed the very meta objects it was loaded from, so a lookup over those
   * would trust whatever the contract has since written into them. A read of
   * one of these streams costs no extra read of its meta.
   *
   * @param {ActiveDefinitions.LedgerStream[][]} loaded
   */
  public static snapshot(
    ...loaded: Array<ActiveDefinitions.LedgerStream[] | undefined>
  ): (stream: string) => ActiveDefinitions.IMeta | undefined {
    const locks = new Map<string, ActiveDefinitions.IMeta>();
    for (const list of loaded) {
      for (const item of list || []) {
        const id = item?.state?._id;
        if (typeof id !== "string" || !item.meta) continue;
        const meta: any = item.meta;
        const copy: any = {};
        for (const field of ReadLock.FIELDS) {
          if (meta[field] !== undefined) copy[field] = structuredClone(meta[field]);
        }
        locks.set(id, copy as ActiveDefinitions.IMeta);
      }
    }
    return (stream: string) => locks.get(stream);
  }

  /**
   * State fields that say who owns a stream that is not a contract stream:
   * the namespace an identity owns, and the code hash only a contract stream
   * carries (restore and hybrids treat a stream with namespace, contract and
   * compiled as a contract). A plain `contract` data field is not one.
   */
  public static readonly OWNER_FIELDS = ["namespace", "compiled"] as const;

  /**
   * Owner fields a stream created outside the default namespace may not
   * have: the namespace an identity owns, and a contract stream's code hash.
   */
  public static readonly NEW_OWNER_FIELDS = ["namespace", "compiled"] as const;

  /** The same for a contract stream: its namespace, owner, code and locks */
  public static readonly CONTRACT_OWNER_FIELDS = [
    "namespace",
    "identity",
    "contract",
    "compiled",
    "locks",
  ] as const;

  /**
   * A private copy of the owner fields of the state of each stream a
   * transaction has loaded (`$i` / `$o`), taken before the contract runs.
   * A stream with a namespace or compiled is copied with
   * CONTRACT_OWNER_FIELDS, any other with OWNER_FIELDS.
   *
   * @param {ActiveDefinitions.LedgerStream[][]} loaded
   */
  public static owners(
    ...loaded: Array<ActiveDefinitions.LedgerStream[] | undefined>
  ): (stream: string) => { [field: string]: string | undefined } | undefined {
    const owners = new Map<string, { [field: string]: string | undefined }>();
    for (const list of loaded) {
      for (const item of list || []) {
        const state: any = item?.state;
        const id = state?._id;
        if (typeof id !== "string") continue;
        // Once a stream has a namespace or a code hash, none of the contract
        // stream's owner fields may be added, changed or removed
        const fields =
          state.namespace || state.compiled
            ? ReadLock.CONTRACT_OWNER_FIELDS
            : ReadLock.OWNER_FIELDS;
        const copy: { [field: string]: string | undefined } = {};
        for (const field of fields) copy[field] = JSON.stringify(state[field]);
        owners.set(id, copy);
      }
    }
    return (stream: string) => owners.get(stream);
  }

  /**
   * Which owner fields differ between a stream's copy from owners() and the
   * state about to be written.
   */
  public static ownerChanged(
    loaded: { [field: string]: string | undefined },
    written: any
  ): string[] {
    return Object.keys(loaded).filter(
      (field) => loaded[field] !== JSON.stringify(written?.[field])
    );
  }

  /**
   * Build level from which contract data is read only by its contract's id.
   * With the levels kept for later, 51400 and 51500, above it.
   */
  public static readonly DATA_ID_BUILD = 51370;

  /**
   * Is this the name of a contract's data document without the contract's id
   * before `:data`? A version (`<id>@1.0.0`) or a virtual prefix on the id is
   * fine. Always false below DATA_ID_BUILD.
   *
   * @param {unknown} id The document's name
   */
  public static dataWithoutId(id: unknown): boolean {
    if (typeof id !== "string" || ActiveOptions.get<number>("build", 0) < ReadLock.DATA_ID_BUILD) return false;
    const [name, ...parts] = id.split(":");
    return parts.includes("data") && !/[0-9a-f]{64}(@[\w.-]{1,40})?$/.test(name);
  }

  public static readonly DATA_NEEDS_ID = "Contract data is read by the contract's id: use <contract id>:data";

  /**
   * A read made by contract code (see fetch). From DATA_ID_BUILD contract data
   * is read by the contract's id, in every namespace.
   */
  public static async read(
    db: Parameters<typeof ReadLock.fetch>[0],
    id: string,
    namespace: string | undefined,
    known?: (stream: string) => ActiveDefinitions.IMeta | undefined
  ): Promise<any> {
    if (ReadLock.dataWithoutId(id)) throw new Error(ReadLock.DATA_NEEDS_ID);
    const doc = await ReadLock.fetch(db, id, namespace, known);
    // The storage can know a document by more than one spelling
    if (ReadLock.dataWithoutId(doc?._id)) throw new Error(ReadLock.DATA_NEEDS_ID);
    return doc;
  }

  /**
   * Refuses a read when the stream's read lock does
   * not allow the namespace, and otherwise returns the document, as db.get
   * would. The lock lives in the stream's `:stream` document, so the meta is
   * fetched with the document in one call, taken from the transaction's own
   * `$i` / `$o` when it is already there, or is the document itself. Nothing
   * is checked below the build level or for the default namespace.
   *
   * @param {{ get(id: string): Promise<any>; allDocs?(options: any): Promise<any> }} db
   * @param {string} id The document the contract asked for
   * @param {string | undefined} namespace The transaction's namespace
   * @param {(stream: string) => ActiveDefinitions.IMeta | undefined} [known]
   */
  private static async fetch(
    db: {
      get(id: string): Promise<any>;
      allDocs?(options: any): Promise<any>;
    },
    id: string,
    namespace: string | undefined,
    known?: (stream: string) => ActiveDefinitions.IMeta | undefined
  ): Promise<any> {
    if (!ReadLock.enabled() || namespace === "default") return db.get(id);

    const { stream, part } = ReadLock.split(id);
    const metaId = `${stream}:stream`;
    const refuse = () => {
      throw new Error("Stream read locked");
    };

    // Already loaded for this transaction
    const loaded = known?.(stream);
    if (loaded) {
      if (!ReadLock.allowed(loaded, part, namespace)) refuse();
      return db.get(id);
    }

    // The meta is what was asked for
    if (id === metaId) {
      const doc = await db.get(id);
      if (!ReadLock.allowed(doc, "stream", namespace)) refuse();
      return doc;
    }

    // Both in one call (one round trip to storage)
    let doc: any;
    let meta: ActiveDefinitions.IMeta | undefined;
    let paired = false;
    if (db.allDocs) {
      try {
        const rows = (await db.allDocs({ keys: [id, metaId], include_docs: true }))
          ?.rows;
        if (Array.isArray(rows)) {
          paired = true;
          for (const row of rows) {
            if (row?.doc?._id === id) doc = row.doc;
            else if (row?.doc?._id === metaId) meta = row.doc;
          }
        }
      } catch {
        // Fall back to separate reads
      }
    }
    if (!paired) {
      meta = await db.get(metaId).catch(() => undefined);
    }
    // No stream document, nothing to lock (a miss is reported by the read)
    if (meta && !ReadLock.allowed(meta, part, namespace)) refuse();
    return doc || db.get(id);
  }
}
