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

import * as crypto from "crypto";
import { ActiveDefinitions } from "@activeledger/activedefinitions";
import { KeyPair } from "./keypair";

/**
 * Manages secured data with role permissions
 *
 * @deprecated Only used by the public POST /a/encrypt endpoint, which is
 * itself deprecated. Encrypt client side instead.
 *
 * @export
 * @class SecuredData
 */
export class Secured {
  /**
   * Create a secured password
   *
   * @private
   * @static
   * @param {string} seed
   * @param {number} [length=32]
   * @returns {Promise<string>}
   */
  private static createPassword(seed: string, length = 32): Promise<string> {
    const salt = crypto.randomBytes(32);
    return Secured.pbkdf2(seed, salt, 1000, length, "sha256").then((key) =>
      key.toString("hex")
    );
  }

  /**
   * crypto.pbkdf2 as a promise: the derivation runs off the event loop
   *
   * @private
   * @static
   */
  private static pbkdf2(
    password: string,
    salt: Buffer,
    iterations: number,
    length: number,
    digest: string
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      crypto.pbkdf2(password, salt, iterations, length, digest, (error, key) =>
        error ? reject(error) : resolve(key)
      );
    });
  }

  /**
   * The most $ADAC entries a packet may list, and the most role names across
   * them, unless the caller sets its own (see ISecuredLimits)
   *
   * @static
   */
  public static readonly MAX_ADAC = 100;

  /**
   * The most $ADAR objects a packet may ask to have encrypted, unless the
   * caller sets its own
   *
   * @static
   */
  public static readonly MAX_NODES = 1000;

  /**
   * The most $ADAR objects on one path from data down, unless the caller
   * sets its own: every level encrypts the levels below it again
   *
   * @static
   */
  public static readonly MAX_ADAR_DEPTH = 8;

  /**
   * The most characters of ciphertext one encrypt() writes, counting every
   * level, unless the caller sets its own
   *
   * @static
   */
  public static readonly MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

  /**
   * The longest role name, unless the caller sets its own. With MAX_ADAC
   * role names this also bounds the characters of role names in a packet.
   *
   * @static
   */
  public static readonly MAX_ROLE_LENGTH = 256;

  /**
   * The RSA key sizes accepted for a recipient, in bits: the SDKs and the
   * CLI make 2048-bit keys, and 1024 to 4096 are in use; 8192 leaves room
   *
   * @static
   */
  public static readonly MIN_RSA_BITS = 1024;
  public static readonly MAX_RSA_BITS = 8192;

  /**
   * The longest recipient key text read (a PEM), unless the caller sets its
   * own: an 8192-bit public key is about 1.5 KB
   *
   * @static
   */
  public static readonly MAX_KEY_BYTES = 16 * 1024;

  /** The largest public exponent accepted for a recipient key (F4) */
  public static readonly MAX_RSA_EXPONENT = 65537n;

  /**
   * The most RSA blocks one encrypt() wraps role keys in, each counted as
   * (key bits / 2048)^2 blocks, unless the caller sets its own
   *
   * @static
   */
  public static readonly MAX_RSA_BLOCKS = 10000;

  /** The most objects and arrays in data, whatever carries $ADAR */
  public static readonly MAX_OBJECTS = 100000;

  /** The deepest data may be nested */
  public static readonly MAX_DEPTH = 1024;

  /**
   * Why a packet is not one encrypt() takes, else undefined: $ADAC must be
   * an array of objects, each with roles as an array of strings, and data an
   * object or array.
   *
   * @static
   * @param {*} packet
   * @returns {(string | undefined)}
   */
  public static shapeProblem(packet: any): string | undefined {
    const isObject = (value: unknown) =>
      !!value && typeof value === "object" && !Array.isArray(value);
    if (!isObject(packet)) return "Secured: the packet must be an object";
    if (!Array.isArray(packet.$ADAC)) return "Secured: $ADAC must be an array";
    for (const entry of packet.$ADAC) {
      if (!isObject(entry)) return "Secured: every $ADAC entry must be an object";
      if (
        !Array.isArray(entry.roles) ||
        !entry.roles.every((role: unknown) => typeof role === "string")
      ) {
        return "Secured: the roles of every $ADAC entry must be an array of strings";
      }
    }
    if (!packet.data || typeof packet.data !== "object") {
      return "Secured: data must be an object";
    }
    return undefined;
  }

  /**
   * Why a packet is not one encrypt() takes (see shapeProblem) or asks for
   * more work than the limits allow, else undefined. Counts $ADAC entries,
   * the role names listed across them, the objects in data that carry $ADAR
   * and how deep they nest, and all objects in data and their depth, without
   * encrypting anything. An object that appears twice in data (or inside
   * itself) is refused.
   *
   * @static
   * @param {ISecured} packet
   * @param {ISecuredLimits} [limits={}]
   * @returns {(string | undefined)}
   */
  public static overLimit(packet: ISecured, limits: ISecuredLimits = {}): string | undefined {
    const shape = Secured.shapeProblem(packet);
    if (shape) return shape;
    const maxAdac = limits.maxAdac ?? Secured.MAX_ADAC;
    const maxNodes = limits.maxNodes ?? Secured.MAX_NODES;
    const maxAdarDepth = limits.maxAdarDepth ?? Secured.MAX_ADAR_DEPTH;
    const adac = packet.$ADAC;
    if (adac.length > maxAdac) {
      return `Secured: $ADAC may list at most ${maxAdac} entries`;
    }
    let roles = 0;
    const maxRoleLength = limits.maxRoleLength ?? Secured.MAX_ROLE_LENGTH;
    const maxKeyBytes = limits.maxKeyBytes ?? Secured.MAX_KEY_BYTES;
    for (const entry of adac) {
      if (entry.type === ADACType.PubKey && typeof entry.ref === "string" && entry.ref.length > maxKeyBytes) {
        return `Secured: recipient keys may be at most ${maxKeyBytes} characters`;
      }
      for (const role of entry.roles as string[]) {
        // Measured as it is written into the wrapped role keys
        if (Buffer.byteLength(JSON.stringify(role), "utf8") - 2 > maxRoleLength) {
          return `Secured: a role name may be at most ${maxRoleLength} bytes`;
        }
      }
      roles += (entry.roles as string[]).length;
    }
    if (roles > maxAdac) {
      return `Secured: $ADAC may list at most ${maxAdac} roles`;
    }
    // Walked with a stack: [value, depth, $ADAR objects on the path to it]
    let nodes = 0;
    let objects = 0;
    const seen = new WeakSet<object>();
    const stack: [unknown, number, number][] = [[packet.data, 1, 0]];
    while (stack.length) {
      const [next, depth, adarDepth] = stack.pop()!;
      if (!next || typeof next !== "object") continue;
      if (seen.has(next)) return "Secured: data contains the same object more than once";
      seen.add(next);
      if (++objects > Secured.MAX_OBJECTS) {
        return `Secured: data may hold at most ${Secured.MAX_OBJECTS} objects`;
      }
      if (depth > Secured.MAX_DEPTH) {
        return `Secured: data may be nested at most ${Secured.MAX_DEPTH} deep`;
      }
      let below = adarDepth;
      if ((next as ISecuredData).$ADAR !== undefined) {
        if (++nodes > maxNodes) {
          return `Secured: at most ${maxNodes} objects with $ADAR may be encrypted at once`;
        }
        if (++below > maxAdarDepth) {
          return `Secured: objects with $ADAR may be nested at most ${maxAdarDepth} deep`;
        }
      }
      for (const value of Object.values(next)) {
        if (value && typeof value === "object") stack.push([value, depth + 1, below]);
      }
    }
    return undefined;
  }

  /**
   * An RSA public key as parsed, with its modulus size in bits and public
   * exponent, else undefined. A private key is not taken as a recipient.
   *
   * @private
   * @static
   */
  private static rsaKey(
    pem: string
  ): { key: crypto.KeyObject; bits: number; exponent: bigint } | undefined {
    if (typeof pem !== "string" || pem.indexOf("PRIVATE") !== -1) return undefined;
    try {
      const key = crypto.createPublicKey(pem);
      const details = key.asymmetricKeyDetails;
      if (key.asymmetricKeyType !== "rsa" || !details?.modulusLength) return undefined;
      return { key, bits: details.modulusLength, exponent: details.publicExponent ?? 0n };
    } catch {
      return undefined;
    }
  }

  /**
   * At most how many blocks KeyPair.encrypt() makes for this plaintext with
   * a key of this size: every block but the last carries at least
   * min(99, modulus bytes - 45) bytes
   *
   * @private
   * @static
   */
  private static wrappedBlocks(plaintext: string, bits: number): number {
    const perBlock = Math.max(1, Math.min(99, Math.ceil(bits / 8) - 45));
    return Math.ceil(Buffer.byteLength(plaintext, "utf8") / perBlock) + 1;
  }

  /**
   * At most how many characters KeyPair.encrypt() writes for this plaintext
   * with a key of this size: each block is the base64 of one modulus plus a
   * separator.
   *
   * @private
   * @static
   */
  private static wrappedSize(plaintext: string, bits: number): number {
    const modulusBytes = Math.ceil(bits / 8);
    return Secured.wrappedBlocks(plaintext, bits) * (Math.ceil(modulusBytes / 3) * 4 + 1);
  }

  /**
   * Basic untyped constructor for public privateresolution
   *
   * @param {ActiveDSConnect} db
   * @param {*} neighbour
   * @param {*} self
   */
  public constructor(
    private db: ActiveDefinitions.IActiveDSConnect,
    private neighbour: any,
    private self: any
  ) {}

  /**
   * Encryption Routine. The key for a password is derived once per encrypt()
   * call (keys holds it with its salt); every object gets its own IV.
   *
   * @private
   * @param {string} password
   * @param {string} data
   * @param {Map<string, Promise<{ salt: Buffer; key: Buffer }>>} [keys]
   * @param {{ left: number }} [budget] characters of output still allowed
   * @returns {Promise<string>}
   */
  private async cipherEncrypt(
    password: string,
    data: string,
    keys: Map<string, Promise<{ salt: Buffer; key: Buffer }>> = new Map(),
    budget: { left: number } = { left: Infinity }
  ): Promise<string> {
    // The base64 of salt, IV, tag and the data, counted before any work
    const size = Math.ceil((96 + Buffer.byteLength(data, "utf8")) / 3) * 4;
    if (size > budget.left) {
      throw new Error("Secured: the encrypted output would be too large");
    }
    budget.left -= size;

    // Get IV
    const iv = crypto.randomBytes(16);

    // Get Salt and Key with high itterations, once per password
    let derived = keys.get(password);
    if (!derived) {
      const salt = crypto.randomBytes(64);
      derived = Secured.pbkdf2(password, salt, 10000, 32, "sha512").then((key) => ({
        salt,
        key,
      }));
      keys.set(password, derived);
    }
    const { salt, key } = await derived;

    // Get Cipher Object
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

    // Hold Encrypted Chunks
    const encrypted = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);

    // extract the auth tag
    const tag = cipher.getAuthTag();

    // generate output
    return Buffer.concat([salt, iv, tag, encrypted]).toString("base64");
  }

  private async cipherDecrypt(password: string, data: string): Promise<string> {
    // base64 decoding
    const bData = Buffer.from(data, "base64");

    // convert data to buffers
    const salt = bData.subarray(0, 64);
    const iv = bData.subarray(64, 80);
    const tag = bData.subarray(80, 96);
    const text = bData.subarray(96);

    // Get Key
    const key = await Secured.pbkdf2(password, salt, 10000, 32, "sha512");

    // Get Cipher Object
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);

    // Get Decryption
    return decipher.update(text, undefined, "utf8") + decipher.final("utf8");
  }

  /**
   * Loop over nested objects to see nested encryption rules
   *
   * @private
   * @param {*} data
   * @param {*} passwords
   * @returns {Promise<ISecuredData>}
   */
  private async deepMapEncrypt(
    data: any,
    passwords: any,
    derived: Map<string, Promise<{ salt: Buffer; key: Buffer }>> = new Map(),
    budget: { left: number } = { left: Infinity }
  ): Promise<ISecuredData> {
    // Out Object
    let out: any = {};

    // Loop all props
    let keys = Object.keys(data);
    let i = keys.length;

    while (i--) {
      let property = keys[i];
      let value = data[property];

      // Is the value, not empty and an object
      if (value !== null && typeof value === "object") {
        // Process Nested Encryptions first
        let nested = await this.deepMapEncrypt(
          value as ISecuredData,
          passwords,
          derived,
          budget
        );

        // Do we need to encrypt the result (Make sure it hasn't been encrypted)
        if (nested.$ADAR && passwords[nested.$ADAR] && !nested.$ADENC) {
          let eData = await this.cipherEncrypt(
            passwords[nested.$ADAR],
            JSON.stringify(nested),
            derived,
            budget
          );

          // Update Object
          out[property] = {
            $ADENC: eData,
            $ADAR: nested.$ADAR
          };
        } else {
          out[property] = nested;
        }
      } else {
        // Assign to output
        out[property] = value;
      }
    }

    // Do we need to encrypt the root?
    if (out.$ADAR && passwords[out.$ADAR]) {
      let oData = await this.cipherEncrypt(
        passwords[out.$ADAR],
        JSON.stringify(out),
        derived,
        budget
      );
      return {
        $ADENC: oData,
        $ADAR: out.$ADAR
      };
    }

    // Finished encryption loop
    return out;
  }

  /**
   * Loop over nested objects to see nested decryption
   *
   * @private
   * @param {ISecuredData} data
   * @param {*} passwords
   * @returns {Promise<ISecuredData>}
   */
  private deepMapDecrypt(
    data: ISecuredData,
    passwords: any
  ): Promise<ISecuredData> {
    return new Promise(async (resolve, reject) => {
      // A throw inside an async executor would leave this promise pending forever
      try {
        // Out Object
        let out: ISecuredData = data;

        // Do we need to decrypt the root?
        if (data.$ADENC && data.$ADAR && passwords[data.$ADAR]) {
          // Open "decrypted" data
          out = JSON.parse(
            await this.cipherDecrypt(passwords[data.$ADAR], data.$ADENC)
          );
        }

        // Loop all other props
        let keys = Object.keys(out);
        let i = keys.length;

        while (i--) {
          let property = keys[i];
          let value = out[property];

          // Is the value, not empty and an object
          if (value !== null && typeof value === "object") {
            // Update Object (Why is twice needed?)
            out[property] = await this.deepMapDecrypt(
              value as ISecuredData,
              passwords
            );
          }
        }

        resolve(out);
      } catch (e) {
        reject(
          new Error("Secured: unable to decrypt data (" + (e as Error).message + ")")
        );
      }
    });
  }

  /**
   * Encrypt data object with permissioned roles
   *
   * @param {ISecured} packet
   * @param {ISecuredLimits} [limits={}] the work allowed (see overLimit)
   * @returns {Promise<{}>}
   */
  public encrypt(packet: ISecured, limits: ISecuredLimits = {}): Promise<{}> {
    return new Promise(async (resolve, reject) => {
      // Hold Password data for targetted encryption to node (no prototype,
      // so any role name is only a name)
      let passwords: any = Object.create(null);

      // Return object if no root ADAC (Activeledger Data Access Controller)
      if (!packet?.$ADAC) {
        return reject(new Error("Secured: no $ADAC to encrypt with"));
      }

      // The same checks a caller can make first with overLimit()
      const problem = Secured.overLimit(packet, limits);
      if (problem) return reject(new Error(problem));

      // Characters of output still allowed: the wrapped role keys, then the data
      const budget = {
        left: limits.maxOutputBytes ?? Secured.MAX_OUTPUT_BYTES,
        rsaLeft: limits.maxRsaBlocks ?? Secured.MAX_RSA_BLOCKS,
      };

      // A throw inside an async executor would leave this promise pending
      try {
        // Loop ADAC to create role passwords
        let i = packet.$ADAC.length;
        while (i--) {
          // Temp roles rewrite
          let tmpRoles: any = Object.create(null);

          // Loop Roles
          let roles = packet.$ADAC[i].roles as string[];
          let ii = roles.length;
          while (ii--) {
            // Get Role
            let role = roles[ii];
            // Create the password the first time this role is seen
            if (!passwords[role]) {
              passwords[role] = await Secured.createPassword(Date.now().toString());
            }

            // Every recipient gets its own wrapped copy of the role password
            tmpRoles[role] = passwords[role];
          }

          // Temporary storage of public rsa key
          let pubRSA = "";

          // Now to secure these role passwords
          switch (packet.$ADAC[i].type) {
            case ADACType.Node:
              // Check self first (As Pem will be private)
              if (packet.$ADAC[i].ref === this.self.reference) {
                pubRSA = this.self.public;
              } else {
                // Look up other nodes
                if (this.neighbour[packet.$ADAC[i].ref]) {
                  pubRSA = this.neighbour[packet.$ADAC[i].ref].identity.pem;
                } else {
                  return reject("Unknown Neighbour : " + packet.$ADAC[i].ref);
                }
              }
              break;
            case ADACType.Stream:
              try {
                pubRSA = (await this.db.get(packet.$ADAC[i].ref + ":stream"))
                  .public;
              } catch (e) {
                return reject("Unknown Stream : " + packet.$ADAC[i].ref);
              }
              break;
            case ADACType.PubKey:
              pubRSA = packet.$ADAC[i].ref;
              break;
            default:
              return reject("Unknown $ADAC type");
          }

          // Only RSA keys of a size and exponent in use, and the wrapped
          // keys counted against the output and the RSA work before any
          // RSA work
          const maxKeyBytes = limits.maxKeyBytes ?? Secured.MAX_KEY_BYTES;
          if (typeof pubRSA === "string" && pubRSA.length > maxKeyBytes) {
            return reject(new Error(`Secured: recipient keys may be at most ${maxKeyBytes} characters`));
          }
          const rsa = Secured.rsaKey(pubRSA);
          if (!rsa) {
            return reject(new Error("Secured: the key of " + packet.$ADAC[i].ref + " is not an RSA public key"));
          }
          const bits = rsa.bits;
          if (bits < Secured.MIN_RSA_BITS || bits > Secured.MAX_RSA_BITS) {
            return reject(
              new Error(`Secured: recipient keys must be ${Secured.MIN_RSA_BITS} to ${Secured.MAX_RSA_BITS} bits`)
            );
          }
          if (rsa.exponent < 3n || rsa.exponent > Secured.MAX_RSA_EXPONENT || rsa.exponent % 2n === 0n) {
            return reject(new Error("Secured: recipient keys must have a public exponent of at most 65537"));
          }
          const plain = JSON.stringify(tmpRoles);
          const wrapped = Secured.wrappedSize(plain, bits);
          if (wrapped > budget.left) {
            return reject(new Error("Secured: the encrypted output would be too large"));
          }
          budget.left -= wrapped;
          const work = Secured.wrappedBlocks(plain, bits) * (bits / 2048) ** 2;
          if (work > budget.rsaLeft) {
            return reject(new Error("Secured: the role keys would take too many RSA blocks to wrap"));
          }
          budget.rsaLeft -= work;

          // Ovewrite Roles with encrypted
          // with the key as it was parsed and measured above
          packet.$ADAC[i].roles = new KeyPair(
            "rsa",
            rsa.key.export({ type: "spki", format: "pem" }) as string
          ).encrypt(tmpRoles);

          // RSA has no async API: let other work run between recipients
          await new Promise((next) => setImmediate(next));
        }

        // Encrypt the Data
        packet.data = await this.deepMapEncrypt(packet.data, passwords, new Map(), budget);
        resolve(packet);
      } catch (e) {
        reject(e);
      }
    });
  }

  /**
   * Decrypt data object with permissioned roles
   *
   * @param {ISecuredData} packet
   * @returns {Promise<{}>}
   */
  public decrypt(packet: ISecuredData): Promise<{}> {
    return new Promise((resolve, reject) => {
      // Hold Password data for targetted encryption to node
      let passwords: any = {};

      // Return object if no root ADAC (Activeledger Data Access Controller)
      if (packet.$ADAC) {
        // Loop ADAC to create role passwords
        let i = packet.$ADAC.length;
        while (i--) {
          let tmpP = "";

          // Fetch Passwords from roles
          switch (packet.$ADAC[i].type) {
            case ADACType.Node:
              // Can only decrypt self
              if (packet.$ADAC[i].ref === this.self.reference) {
                tmpP = new KeyPair("rsa", this.self.private).decrypt(
                  packet.$ADAC[i].roles
                );
              }
              break;
            case ADACType.Stream:
            case ADACType.PubKey:
              // Cannot Decrypt streams
              // Cannot Decrypt passed public
              break;
            default:
              return reject("Unknown $ADAC type");
          }

          if (tmpP) {
            // KeyPair.decrypt() returns the plain JSON that encrypt() put in
            // (there is no base64 layer left to remove)
            let tmpRoles: any;
            try {
              tmpRoles = JSON.parse(tmpP);
            } catch (e) {
              return reject(
                new Error("Secured: cannot read role keys for " + packet.$ADAC[i].ref)
              );
            }

            // Loop Object with roles
            let roleKeys = Object.keys(tmpRoles);
            let ii = roleKeys.length;
            while (ii--) {
              if (!passwords[roleKeys[ii]]) {
                passwords[roleKeys[ii]] = tmpRoles[roleKeys[ii]];
              }
            }
          }
        }
      } else {
        return resolve(packet);
      }

      // Decrypt the Data
      this.deepMapDecrypt(packet.data as ISecuredData, passwords)
        .then(result => {
          packet.data = result;
          resolve(packet);
        })
        .catch(reject);
    });
  }
}

/**
 * The work one encrypt() may do; each defaults to the Secured constant
 *
 * @export
 * @interface ISecuredLimits
 */
export interface ISecuredLimits {
  /** $ADAC entries, and role names across them (MAX_ADAC) */
  maxAdac?: number;
  /** Objects with $ADAR (MAX_NODES) */
  maxNodes?: number;
  /** Objects with $ADAR on one path (MAX_ADAR_DEPTH) */
  maxAdarDepth?: number;
  /** UTF-8 bytes of one role name as JSON writes it (MAX_ROLE_LENGTH) */
  maxRoleLength?: number;
  /** Characters of a recipient key (MAX_KEY_BYTES) */
  maxKeyBytes?: number;
  /** RSA blocks to wrap role keys in, as 2048-bit blocks (MAX_RSA_BLOCKS) */
  maxRsaBlocks?: number;
  /** Characters of ciphertext over every level (MAX_OUTPUT_BYTES) */
  maxOutputBytes?: number;
}

/**
 * Data interface to be encrypted
 *
 * @export
 * @interface ISecured
 */
export interface ISecured {
  $ADAC: I$ADAC[];
  data: ISecuredData;
}

/**
 * Activeledger Data Access Controller
 *
 * @export
 * @interface I$ADAC
 */
export interface I$ADAC {
  ref: string;
  type: ADACType;
  roles: string[] | string;
}

/**
 * Returned encrypted data object
 *
 * @export
 * @interface ISecuredData
 */
export interface ISecuredData {
  $ADAC?: I$ADAC[];
  $ADAR?: string;
  $ADENC?: string;
  [reference: string]: unknown | ISecuredData;
}

/**
 * Encryption Reference Types
 *
 * @export
 * @enum {number}
 */
export enum ADACType {
  Node = "node",
  Stream = "stream",
  PubKey = "pubkey"
}
