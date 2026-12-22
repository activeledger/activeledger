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


import { createHash, createHmac, timingSafeEqual } from "crypto";

/**
 * The agent's read-only view of the node's store (docs/design/2026-12-22-node-store-view.md):
 * how a request to `/a/storeview/...` and the node's answer are signed. The
 * secret is the hex in the node's `owner/storeview.key`; both sides hold it.
 */
export class StoreViewAuth {
  /** How far a request's time may be from the node's clock */
  public static readonly WINDOW_MS = 30000;

  /** The audience a node on API port `port` accepts */
  public static audience(port: number | string): string {
    return `activeledger-node:${port}`;
  }

  /** Hex HMAC-SHA256 of a request: method, path with query, audience, time and nonce */
  public static signRequest(secret: string, audience: string, time: number | string, nonce: string, method: string, pathWithQuery: string): string {
    return createHmac("sha256", Buffer.from(secret, "hex"))
      .update(["storeview-v1", audience, String(time), nonce, method.toUpperCase(), pathWithQuery].join("\n"))
      .digest("hex");
  }

  /** Hex HMAC-SHA256 of an answer: the request's nonce, the status and the body's sha256 */
  public static signReply(secret: string, nonce: string, status: number, body: string | Buffer): string {
    const digest = createHash("sha256").update(body).digest("hex");
    return createHmac("sha256", Buffer.from(secret, "hex"))
      .update(["storeview-reply-v1", nonce, String(status), digest].join("\n"))
      .digest("hex");
  }

  /** Constant-time comparison of two hex signatures */
  public static same(a: unknown, b: string): boolean {
    if (typeof a !== "string" || !/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  }

  /** A secret as the node writes it: 64 hex characters */
  public static validSecret(secret: unknown): secret is string {
    return typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret);
  }
}
