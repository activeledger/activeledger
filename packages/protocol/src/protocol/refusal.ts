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

/**
 * Why this node did not commit a transaction it processed:
 *
 * - `contract`: the contract refused it, or asked for what a contract may not do
 * - `signature`: a signature is missing or does not verify
 * - `timeout`: the contract did not finish a phase in time
 * - `state`: a stream is not on this node, or is at another position here
 * - `network`: this node's own checks passed and the vote was not carried
 * - `other`: anything else
 */
export const REFUSAL_REASONS = ["contract", "signature", "timeout", "state", "network", "other"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** What the VM rejects with when a phase runs out of time, also inside the text it is reported with */
const PHASE_TIMEOUT = /VM Error : \w+ phase timeout/;

/**
 * The reason for a failure, from the engine's error code. The text is read only
 * where one code stands for more than one.
 */
export function refusalReason(code: number | undefined, error: unknown): RefusalReason {
  const text = String((error as any)?.message ?? error);
  switch (code) {
    case 950:
    case 1200:
      return "state";
    case 1220:
    case 1225:
    case 1230:
    case 1235:
    case 1250:
    case 1255:
    case 1260:
      return "signature";
    case 1000: // a vote
    case 1301: // a commit
    case 1302:
    case 1310: // a verify
      return PHASE_TIMEOUT.test(text) ? "timeout" : "contract";
    case 1210: // a read only stream it may not read
    case 1401: // not found, or it did not start
    case 1530: // it makes a stream that exists
    case 1700: // the stream is for another contract, or namespace
    case 1710:
      return "contract";
    case 1501:
    case 1502:
      return "network";
    case 1510: // Also given when the store does not take the write
      return text.startsWith("Failed Network Voting") ? "network" : "other";
  }
  // What a contract may not write or ask for
  return code !== undefined && code >= 1236 && code <= 1243 ? "contract" : "other";
}
