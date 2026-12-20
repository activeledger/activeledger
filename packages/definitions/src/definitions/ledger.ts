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
   * Naming `<contract id>:data` in $o declares it too.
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
