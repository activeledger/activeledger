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
 * The 8 groups of an IPv6 address, or null when it is not one.
 * A dotted IPv4 tail (::ffff:1.2.3.4) becomes the last two groups.
 */
function ip6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  if (text.indexOf(".", lastColon) !== -1) {
    const v4 = text.slice(lastColon + 1).split(".");
    if (v4.length !== 4 || !v4.every((p) => /^\d{1,3}$/.test(p) && +p <= 255)) return null;
    tail.push((+v4[0] << 8) | +v4[1], (+v4[2] << 8) | +v4[3]);
    // Keep "::" before the tail, drop a single ":"
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith("::")) text = text.slice(0, -1);
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !rest) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  return [...head, ...new Array(8 - known).fill(0), ...rest, ...tail];
}

/**
 * A remote address in the form the firewall and loopback checks compare.
 *
 * An IPv4 address stays as it is. An IPv4-mapped IPv6 address
 * (::ffff:a.b.c.d, or the full hex form uWebSockets gives for an IPv4
 * client on a dual stack socket) becomes the dotted IPv4 address. Any other
 * IPv6 address becomes its short lowercase form (RFC 5952), so "::1" stays
 * "::1" and no IPv6 address can look like an IPv4 one.
 */
export function normaliseAddress(address: string): string {
  const text = (address || "").trim();
  if (text.indexOf(":") === -1) return text;
  const groups = ip6Groups(text);
  if (!groups) return text.toLowerCase();

  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }

  // Longest run of two or more zero groups is written as "::"
  let bestStart = -1;
  let bestLength = 1;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    if (j > i) i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  return `${hex.slice(0, bestStart).join(":")}::${hex.slice(bestStart + bestLength).join(":")}`;
}

/**
 * The address a request is treated as coming from.
 *
 * This is the socket's own peer address. A PROXY protocol header can name
 * another address, and anyone who can connect can send one, so the named
 * address is used only when the peer is listed in trustedProxies.
 *
 * @param remote the socket peer address
 * @param proxied the address from a PROXY protocol header, or ""
 * @param trustedProxies peer addresses allowed to name the client address
 */
export function clientAddress(
  remote: string,
  proxied: string = "",
  trustedProxies: unknown = []
): string {
  const peer = normaliseAddress(remote);
  if (proxied && Array.isArray(trustedProxies) && trustedProxies.length) {
    const trusted = trustedProxies.some(
      (p) => typeof p === "string" && normaliseAddress(p) === peer
    );
    if (trusted) return normaliseAddress(proxied);
  }
  return peer;
}
