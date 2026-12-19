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

import { serialize, deserialize } from "v8";
import { Packr } from "msgpackr";
import { ActiveGZip } from "./gzip";

// Records on the way out, as every build so far. On the way in a plain msgpack map
// is read as an object, as a record is, so a build that writes maps (cheaper to
// write and read, see docs/design backlog) can later be read by this one.
const packr = new Packr({
  useRecords: true,
  mapsAsObjects: true,
  structuredClone: true,
});

// The same data as plain maps: cheaper to write and to read, and bigger. Only for
// bodies whose readers all read maps as objects (see PLAIN_MAPS_BUILD in the network).
const mapsPackr = new Packr({
  useRecords: false,
  mapsAsObjects: true,
  structuredClone: true,
});

export const COMPRESSION_THRESHOLD = 2048; // 2KB

export interface SerializationOptions {
  enableCompression?: boolean;
  /** Gzip only bodies larger than this many bytes (default COMPRESSION_THRESHOLD). The receiver reads the flag byte, so any value is wire compatible. */
  compressionThreshold?: number;
  /** Write plain msgpack maps, not records. Every reader must read maps as objects (builds before 5.12 read them as a Map), so only when the whole network is past that build. */
  plainMaps?: boolean;
}

export const DEFAULT_SERIALIZATION_OPTIONS: SerializationOptions = {
  enableCompression: true,
};

export interface DeserializeOptions {
  /**
   * false for data from outside the node: V8 serialised input is refused
   * (it can build any object V8 can), and gzip is inflated no further than
   * maxOutputLength. Default true.
   */
  trusted?: boolean;
  /** The most bytes gzip may inflate to. */
  maxOutputLength?: number;
}

export enum SerializationType {
  Uncompressed = 0x00,
  Gzip = 0x01
}

/**
 * High performance deep cloning using native V8 and serialization using MessagePack + optional Gzip
 *
 * @export
 * @class ActiveClone
 */
export class ActiveClone {
  /**
   * Deep clone an object using native V8 serialization (optimized for in-memory)
   *
   * @static
   * @template T
   * @param {T} obj
   * @returns {T}
   */
  public static clone<T>(obj: T): T {
    return deserialize(serialize(obj));
  }

  /**
   * Serialize an object to a buffer using MessagePack + optional Gzip
   *
   * @static
   * @template T
   * @param {T} obj
   * @param {SerializationOptions} [options=DEFAULT_SERIALIZATION_OPTIONS]
   * @returns {Promise<Buffer>}
   */
  public static async serialize<T>(
    obj: T,
    options: SerializationOptions = DEFAULT_SERIALIZATION_OPTIONS
  ): Promise<Buffer> {
    const binary = (options.plainMaps ? mapsPackr : packr).pack(obj);

    if (options.enableCompression && binary.length > (options.compressionThreshold ?? COMPRESSION_THRESHOLD)) {
      const compressed = await ActiveGZip.gzip(binary);
      return this.prefixFlag(SerializationType.Gzip, compressed);
    }

    return this.prefixFlag(SerializationType.Uncompressed, binary);
  }

  /**
   * Prepend a one-byte flag to a buffer without the extra throwaway
   * allocation Buffer.from([flag]) + Buffer.concat costs on every write.
   *
   * @private
   * @static
   * @param {SerializationType} flag
   * @param {Buffer} data
   * @returns {Buffer}
   */
  private static prefixFlag(flag: SerializationType, data: Buffer): Buffer {
    const result = Buffer.allocUnsafe(data.length + 1);
    result[0] = flag;
    data.copy(result, 1);
    return result;
  }

  /**
   * Deserialize a buffer back to an object (V8 -> Gzip -> MessagePack -> JSON fallback)
   *
   * @static
   * @template T
   * @param {Buffer} buffer
   * @param {DeserializeOptions} [options]
   * @returns {Promise<T>}
   */
  public static async deserialize<T>(buffer: Buffer, options: DeserializeOptions = {}): Promise<T> {
    // 1. Try V8 (Signature 0xff)
    if (buffer.length > 0 && buffer[0] === 255) {
      if (options.trusted === false) {
        throw new Error("V8 serialised data is not accepted here");
      }
      try {
        return deserialize(buffer);
      } catch (err) {
        throw err;
      }
    }

    // 2. Handle Binary Data (Flagged)
    if (buffer.length > 0 && (buffer[0] === SerializationType.Uncompressed || buffer[0] === SerializationType.Gzip)) {
        let data: Buffer = buffer.slice(1);
        
        // Decompress if flag SerializationType.Gzip
        if (buffer[0] === SerializationType.Gzip) {
            data = await ActiveGZip.ungzip(data, { maxOutputLength: options.maxOutputLength });
        }

        try {
            return packr.unpack(data);
        } catch {
            // If binary parsing fails, it is not binary data
        }
    }

    // 3. Fallback to JSON (for raw legacy buffers or binary-failed)
    return JSON.parse(buffer.toString());
  }
}
