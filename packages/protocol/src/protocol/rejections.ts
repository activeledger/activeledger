/*
 * MIT License (MIT)
 * Copyright (c) 2026 Activeledger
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

import { AsyncLocalStorage } from "async_hooks";

/**
 * Which transaction's contract code is running, so an unhandled rejection can
 * be put down to the one transaction whose contract caused it.
 *
 * The VM runs every call into a contract (constructor, verify, vote, commit,
 * reconcile, post process, read, and every property the host reads from it)
 * inside runAsTransaction. The umid then follows the contract's own promises,
 * awaits and timers. Node runs an unhandledRejection listener in the async
 * context the promise was rejected in (created in, with
 * --no-async-context-frame), so the listener reads the umid with
 * transactionOfRejection(). A promise from a contract in another realm is the
 * same: the context is Node's, not the realm's.
 *
 * The store is this module's own and is not on globalThis: contract code runs
 * in this process and must not be able to name another transaction.
 */
const owner = new AsyncLocalStorage<string>();

/** Run fn (a call into the contract of transaction umid) as that transaction's */
export const runAsTransaction = <T>(umid: string, fn: () => T): T =>
  owner.getStore() === umid ? fn() : owner.run(umid, fn);

/** The transaction whose contract code is running, if any. In an unhandledRejection listener: the rejection's */
export const transactionOfRejection = (): string | undefined => owner.getStore();
