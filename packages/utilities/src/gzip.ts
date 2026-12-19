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

import * as zlib from "zlib";
import { promisify } from "util";

const gunzipAsync = promisify(zlib.gunzip) as (data: Buffer, options: zlib.ZlibOptions) => Promise<Buffer>;

/**
 * Promis wrappers to native gzip
 *
 * @export
 * @class ActiveGZip
 */
export class ActiveGZip {
	/**
	 * Compress data
	 */
	public static gzip: (data: string | Buffer) => Promise<Buffer> = promisify(zlib.gzip);

	/**
	 * Inflate limit where no other limit applies to the data: a response to
	 * ActiveRequest and a request body to ActiveHttpd. Neither has a size
	 * limit of its own, so this is kept well above the node's 16 MB request
	 * limit (security.maxRequestBytes) to leave room for a reply that carries
	 * a large transaction back.
	 */
	public static readonly MAX_INFLATED_BYTES = 64 * 1024 * 1024;

	/**
	 * Uncompress data. Give maxOutputLength for data from outside the node:
	 * a few KB of gzip can inflate to gigabytes. Past the limit it rejects
	 * with code ERR_BUFFER_TOO_LARGE.
	 */
	public static ungzip: (data: Buffer, options?: { maxOutputLength?: number }) => Promise<Buffer> =
		(data, options) => gunzipAsync(data, options || {});
}
