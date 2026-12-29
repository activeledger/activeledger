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

import { IFullState, IMeta, IVolatile } from "./document";
import { IRelay } from "./hybrid";

/**
 * The main transaction entry interface. All V2 transactions
 * should look like this. Prefixed with $ to avoid collisions
 *
 * @export
 * @interface LedgerEntry
 */
export interface LedgerEntry {  
  $origin: string;
  $datetime: Date;
  $umid: string;
  $tx: LedgerTransaction; // | LedgerTransaction[];
  $sigs: LedgerSignatures; // | LedgerSignatures[];
  $selfsign: boolean;
  $revs: LedgerRevs;
  $multi: boolean;
  $instant: boolean;
  $nodes: INodes;
  $streams: IStreams;
  $remoteAddr: string;
  /** The chain this transaction belongs to. Set only by the entry node (from its own configuration, never from the client), from build 51000 */
  $chain?: number;
  /** Set only by the entry node, after verifying it (build 40300) */
  $relay?: IRelay;
  $broadcast?: boolean;
  $territoriality?: string;
  /** Set only by the entry node: this node owns every stream the transaction writes, so leader mode ($tx.$leader) is allowed. Never taken from the client */
  $leaderOk?: boolean;
  /** Set on a transaction forwarded to the node that owns its stream, so that node does not forward it again. Never kept */
  $leaderFwd?: boolean;
  $unanimous?: boolean;
  $encrypt?: boolean;
  $nolock?:boolean;
  $spiRetry?:boolean
  /** The first id this transaction had, when its node gave it a new one while repairing its own streams. Set only by the entry node */
  $replaces?: string;
  /** Which id after the first this is, with $replaces: 0 for one sent again with other signatures, 1 and up for a resend. Set only by the entry node, from build 51370 */
  $attempt?: number;
  $$noreply?: boolean;
  $$labelOrKey?: string[]; // Need to move elsewhere as this will be sent with rightKnocks (or reduce right)
}

export interface LedgerResponse {
  $umid: string;
  $summary: ISummary;
  $streams: IStreams;
  $responses?: unknown[];
  $territoriality?: string;
  /** The entry node committed this as a leader transaction on its own vote; the other nodes follow, it is not network confirmation */
  $leader?: boolean;
  $debug?: LedgerEntry;
}

export interface ISummary {
  total: number;
  vote: number;
  commit: number;
  errors?: string[];
}

export interface IStreams {
  new: IStream[];
  updated: IStream[];
}

export interface IStream {
  id: string;
  name: string;
}

export interface INodes {
  [reference: string]: INodeResponse;
}

export interface INodeResponse {
  vote: boolean;
  commit: boolean;
  leader?: boolean;
  streams?:IStreams
  post?: any;
  incomms?: any;
  datetime?: Date;
  error?: string;
  return?: unknown;
  early?: boolean;
  /**
   * Why this node ended the transaction without writing anything. It will not
   * write it. The vote stays what it was: a node can vote yes and refuse in
   * its commit step
   */
  refused?: string;
  /** Signature over H(umid | vote | $revs) with the node key, from build 40300 */
  sig?: string;
}

export interface ICommunications {
  [reference: string]: Object;
}

export interface IContractData {
  _id: string;
  _rev?: string;
  data: any;
}

/**
 * Granual detail of the transaction object
 *
 * @export
 * @interface LedgerTransaction
 */
export interface LedgerTransaction {
  $namespace: string;
  $contract: string;
  $entry?: string;
  $expire?:Date;
  $i: LedgerInputs;
  $o: LedgerIORputs;
  $r?: LedgerIORputs;
  /** Ask for leader mode: the entry node decides, the others are told once it has voted yes. The contract must also accept it (vote() returns { leader: true }), otherwise it is a normal transaction */
  $leader?: boolean;
  /**
   * This transaction writes its contract's data document (`setContractData`).
   * The node then locks `<contract id>:data` while it runs, as for an output
   * stream, so two writers through one contract run in turn. From build 51300
   * a write by a transaction that did not declare it is refused (1241).
   */
  $data?: boolean;
}

/**
 * Input & Output value of the transaction
 *
 * @export
 * @interface LedgerIOputs
 */
export interface LedgerIORputs {
  [reference: string]: any;
}

/**
 * If hardenedKeys security enabled inputs will need a new key
 * nhpk = New Hardened Public Key
 *
 * @export
 * @interface LedgerInputs
 * @extends {LedgerIOputs}
 */
export interface LedgerInputs extends LedgerIORputs {
  $nhpk?: string;
}

/**
 * Revision value of the transaction
 *
 * @export
 * @interface LedgerRevs
 */
export interface LedgerRevs {
  $i: LedgerRevIO;
  $o: LedgerRevIO;
}

/**
 * Revision Input / Output value of the transaction
 *
 * @export
 * @interface LedgerRevs
 */
export interface LedgerRevIO {
  [reference: string]: string;
}

/**
 * Input Signature Object
 *
 * @export
 * @interface LedgerSignatures
 */
export interface LedgerSignatures {
  [reference: string]: string | LedgerAuthSignatures;
  $sig: string;
}

/**
 * Nested Signatures for multi signature consensus on a single stream
 *
 * @export
 * @interface LedgerAuthSignatures
 */
export interface LedgerAuthSignatures {
  [reference: string]: string;
}

/**
 * The data structure of an activity stream within the ledger
 *
 * @export
 * @interface LedgerStream
 */
export interface LedgerStream {
  state: IFullState;
  meta: IMeta;
  volatile?: IVolatile;
}

/**
 * Authority Structure over an Activity Stream
 *
 * @export
 * @interface ILedgerAuthority
 */
export interface ILedgerAuthority {
  public: string;
  type: string;
  stake: number;
  hash?: string;
  label?: string;
  metadata?: any;
  umid?: string;
  /**
   * ISO date string after which this key can no longer authorise
   * anything. Absent means it never expires - which is why every stream
   * that predates this field is already full of permanent keys and
   * nothing needs migrating.
   */
  expire?: string;
}

/**
 * Historical record of a removed authority key for non-repudiation auditing
 * 
 * @export
 * @interface ILedgerRemovedAuthority
 */
export interface ILedgerRemovedAuthority {
  hash?: string;
  label?: string;
  umid?: string;
  revoked: string;
}


/**
 * Type Checking Methods for validation
 * TODO : Cascade down the object
 *
 * @export
 * @class LedgerTypeChecks
 */
export class LedgerTypeChecks {
  /**
   * Is object of type LedgerEntry
   *
   * @static
   * @param {*} tx
   * @returns {object is LedgerEntry}
   */
  public static isEntry(tx: LedgerEntry): tx is LedgerEntry {
    if (
      tx.$tx &&
      ((tx.$tx.$i && tx.$sigs) ||
        (tx.$tx.$namespace && tx.$tx.$contract))
    ) {
      return true;
    }
    return false;
  }

  /**
   * Is this a usable `$namespace` or `$contract`: a string, not "", not
   * starting with ".", with no "..", path separator or NUL. Both become part
   * of a contract's file path.
   *
   * @static
   * @param {unknown} value
   * @returns {value is string}
   */
  public static isContractSegment(value: unknown): value is string {
    return (
      typeof value === "string" &&
      value !== "" &&
      !value.startsWith(".") &&
      !value.includes("/") &&
      !value.includes("\\") &&
      !value.includes("..") &&
      !value.includes("\0")
    );
  }

  /**
   * Is object of type LedgerAuthSignatures
   *
   * @static
   * @param {*} object
   * @returns {object is LedgerAuthSignatures}
   */
  public static isLedgerAuthSignatures(
    object: any
  ): object is LedgerAuthSignatures {
    // null and arrays are typeof "object" but are not a signature list
    return typeof object === "object" && object !== null && !Array.isArray(object);
  }
}

/**
 * Has this authority passed its expiry, as of the given time?
 *
 * Takes the comparison time as an argument and never reads a clock. The
 * only safe value to pass is the transaction's own $datetime: it is set
 * once at ingress (endpoints.ts sets it and rejects a preset one) and
 * travels with the transaction, so every node evaluating this reaches
 * the same verdict. Passing a node's own Date.now() would let two nodes
 * whose clocks straddle the boundary vote differently on one signature.
 *
 * The boundary is inclusive - expire equal to the compare time is
 * expired.
 *
 * `at` is deliberately `string | Date`. $datetime is declared Date and is
 * a Date on the node that set it, but every other node receives the
 * transaction as JSON, where it has become a string - so both are real at
 * runtime and typing it as only one of them is a lie that happens to
 * compile on the origin node.
 */
export function isAuthorityExpired(
  authority: ILedgerAuthority,
  at: string | Date
): boolean {
  if (authority.expire === undefined) return false;
  return new Date(authority.expire) <= new Date(at);
}

/**
 * Does this stream keep at least one key that can never expire?
 *
 * Deliberately "has no expire field", not "is not currently expired" - a
 * distant expiry still becomes a dead stream on the day it passes, and
 * nothing would be able to sign the transaction needed to fix it.
 *
 * A stream with no authorities at all satisfies this vacuously. Many
 * streams have none (a contract's own data streams, anything created
 * without setAuthority), and demanding a permanent key on those would
 * reject ordinary transactions right across the ledger.
 */
export function hasNonExpiringAuthority(
  authorities: ILedgerAuthority[] | undefined
): boolean {
  if (!authorities || !authorities.length) return true;
  return authorities.some((a) => a.expire === undefined);
}

/**
 * The id of the data document a transaction's contract writes: the contract
 * as the transaction names it, without its version (`<contract>:data`). The
 * same normalisation the engine writes and reads it under (Process.contractId).
 */
export function contractDataId(contract: unknown): string | undefined {
  if (typeof contract !== "string" || !contract) return undefined;
  const id = contract.split("@")[0];
  return id ? `${id}:data` : undefined;
}

/**
 * What is wrong with the shape of a transaction's $tx, or undefined: $contract
 * is a string, $expire (when set) a date as a string or number, and $stream of
 * an entry in $i or $o (when set) a stream id as a string.
 */
export function transactionProblem(tx: any): string | undefined {
  if (!tx || typeof tx !== "object" || Array.isArray(tx)) return "Invalid $tx";
  if (typeof tx.$contract !== "string" || !tx.$contract) return "Invalid $contract";
  if (tx.$expire && typeof tx.$expire !== "string" && typeof tx.$expire !== "number") {
    return "Invalid $expire";
  }
  for (const side of ["$i", "$o"]) {
    const io = tx[side];
    if (!io || typeof io !== "object") continue;
    for (const key of Object.keys(io)) {
      if (io[key]?.$stream && typeof io[key].$stream !== "string") return `Invalid $stream in ${side}`;
    }
  }
  return undefined;
}

/**
 * Have so many nodes refused a transaction (INodeResponse.refused) that the
 * network does not hold it? A node that lacks a revision takes it once
 * `reached` percent of the nodes, itself counted as one, agree on it. So
 * those that have not refused must be fewer than that, not only fewer than
 * consensus.
 */
export function refusalsSettle(nodes: number, refused: number, reached: number): boolean {
  return nodes - refused < Math.max(1, Math.ceil((reached / 100) * nodes - 1));
}

/**
 * The errors a node gives with a vote of no, or before it votes. It does not
 * vote yes on that id afterwards, except as VOTES_AGAIN says. A node whose
 * commit fails after it voted yes, or whose voting round ends without enough
 * votes, also reports vote: false, with another error, and is not counted as
 * a no. The start of the string tells them apart. A refusal of the id is final
 * when it is about the content; one about the node's clock, or about what it
 * could read at the time, is not.
 */
export const VOTED_NO = new RegExp(
  `^(${[
    "(Input |Output )?Stream Position Incorrect",
    "Stream\\(s\\) not found",
    "Stream (contract|namespace) locked",
    "(Inputs?|Output) (Signature (Incorrect|Expired)|Incorrect Signature List Length|Security Hardened Key Transactions Only)",
    "Signatures (Name The Same Stream More Than Once|Use A Reserved Key)",
    "Contract Not Found",
    "(Init Contract Error|VM Init Failure|Verify Failure|Vote Failure) - ",
    "IBL01$",
    "Busy Locks$",
    "Transaction Exists : ",
    "Transaction id not accepted, (?!its \\$datetime |could not read )",
  ].join("|")})`
);

/** The errors under which a node of a $unanimous transaction repairs its copy and votes again ($spiRetry) */
const VOTES_AGAIN = /Position Incorrect|^Stream\(s\) not found/;

/**
 * Has this node voted no on the transaction, or ended it before it voted, for
 * certain? The entry node does not vote again.
 */
export function votedNo(tx: LedgerEntry, ref: string, entryNode: string): boolean {
  const { vote, commit, error, refused } = tx.$nodes?.[ref] ?? ({} as Partial<INodeResponse>);
  // A node's own record has only `refused` until its answer is made
  const reason = error ?? refused;
  return (
    !vote &&
    !commit &&
    typeof reason === "string" &&
    VOTED_NO.test(reason) &&
    // It holds this very transaction
    reason !== `Transaction Exists : ${tx.$umid}` &&
    !(tx.$unanimous && ref !== entryNode && VOTES_AGAIN.test(reason))
  );
}

/**
 * Do the votes show that a transaction cannot reach consensus under its id?
 * Every node that is not known to have voted no counts as a yes, one that
 * did not answer included. A $unanimous transaction needs every vote, so
 * there one certain no is enough.
 */
export function cannotCommit(
  tx: LedgerEntry,
  nodes: number,
  reached: number,
  entryNode: string,
  isMember: (ref: string) => boolean
): boolean {
  // Each node may commit on its own leader vote
  if (tx.$leaderOk) return false;
  const no = Object.keys(tx.$nodes || {}).filter((ref) => isMember(ref) && votedNo(tx, ref, entryNode)).length;
  return !!no && !(((nodes - no) / nodes) * 100 >= (tx.$unanimous ? 100 : reached));
}

/**
 * The stream keys of one side of a transaction ($i or $o) that a node locks:
 * each entry's `$stream`, or its key, by its last 64 characters (a prefixed
 * id names the same stream). A `$sigOnly` entry is only signed for, so it is
 * not locked. Shared by the host's locks and the commit's checks, so both
 * see the same streams.
 */
export function ioLockKeys(txIO: any): string[] {
  const keys = Object.keys(txIO && typeof txIO === "object" ? txIO : {});
  const out: string[] = [];
  for (let i = keys.length; i--; ) {
    const entry = txIO[keys[i]];
    if (entry?.$sigOnly) continue;
    // Only a value names a stream, never an object
    const stream = typeof entry?.$stream === "object" ? undefined : entry?.$stream;
    const named = String(stream || keys[i]);
    out.push(named.length > 64 ? named.slice(-64) : named);
  }
  return out;
}

/**
 * A data document id in the form its lock is held under: as ioLockKeys gives
 * it, padded past the 60 characters under which a key is not locked.
 */
function lockForm(id: string): string {
  const trimmed = id.length > 64 ? id.slice(-64) : id;
  return trimmed.length > 60 ? trimmed : trimmed.padStart(61, "~");
}

/**
 * The key the lock on a contract data document (`<contract>:data`, as
 * contractDataId gives it) is held under, the one a declared writer takes.
 * For anything else that locks it (the catch-up) so both exclude each other.
 */
export function contractDataLockForm(id: string): string {
  return lockForm(id);
}

/**
 * Does this transaction declare it writes its contract's data document?
 * Only `$tx.$data: true` does. Never in the default namespace, whose
 * contracts have no data document.
 */
export function declaresContractData(tx: any): boolean {
  if (!contractDataId(tx?.$contract) || tx?.$namespace === "default") return false;
  return tx.$data === true;
}

/**
 * The lock a transaction that declares a contract data write takes, or
 * undefined for one that does not (a reader takes no lock). Built from
 * contractDataId, so every spelling of one contract (`<id>`, `<id>@1.0.0`,
 * `<id>@=1.0.0`) gives the key of the one document they write.
 */
export function contractDataLockKey(tx: any): string | undefined {
  return declaresContractData(tx) ? lockForm(contractDataId(tx.$contract)!) : undefined;
}

/**
 * Every key a node locks for a transaction: its $i streams (not for a
 * self-signed one) and $o streams, and its contract's data document when it
 * declares a write to it.
 */
export function transactionLockKeys(tx: any, selfsign?: boolean): string[] {
  const outputs = ioLockKeys(tx?.$o);
  const keys = selfsign ? outputs : [...new Set([...ioLockKeys(tx?.$i), ...outputs])];
  const data = contractDataLockKey(tx);
  return data && !keys.includes(data) ? [...keys, data] : keys;
}
