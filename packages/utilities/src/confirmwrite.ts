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

/** Pause before each retry of a write, the last one repeating */
const RETRY_DELAYS_MS = [100, 400, 1000];

/** Seconds one try may take when its caller sets a limit, as StreamUpdater.SAVE_TIMEOUT_S */
export const WRITE_TIMEOUT_S = 30;

export interface ConfirmWriteOptions<T> {
  /** What is written, for the error */
  what: string;
  /** Tries after the first. Default 3 */
  retries?: number;
  /** Is this answer a write? Default: only { ok: true } */
  ok?: (answer: T) => boolean;
}

/** Why an answer is not a write, as far as it says */
const reasonOf = (answer: any): string => {
  if (answer === null || answer === undefined) return "no answer";
  const said = answer.message || answer.error || answer.reason;
  if (said) return typeof said === "string" ? said : JSON.stringify(said);
  return answer.status ? `status ${answer.status}` : `answered ${JSON.stringify(answer)}`;
};

/**
 * Makes a write and resolves with the store's answer once that confirms it.
 *
 * ActiveRequest.send() never rejects: a dropped connection arrives as null and
 * a store error as its body, so a write that was only awaited looks the same
 * whether it landed or not. Anything but a confirmation is tried again, after
 * 100, 400 and 1000 ms, and then rejects with the reason.
 *
 * A write that landed but whose answer was lost is sent again, so `write` has
 * to send the same id and content each time it is called.
 */
export async function confirmWrite<T = any>(
  write: () => Promise<T>,
  { what, retries = RETRY_DELAYS_MS.length, ok = (answer: any) => answer?.ok === true }: ConfirmWriteOptions<T>
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    try {
      const answer = await write();
      if (ok(answer)) return answer;
      failure = answer;
    } catch (error) {
      failure = error ?? "rejected";
    }
    if (attempt >= retries) {
      throw new Error(`${what} not confirmed by the store: ${typeof failure === "string" ? failure : reasonOf(failure)}`);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)])
    );
  }
}
