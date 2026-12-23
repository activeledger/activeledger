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
   * them, unless the caller sets its own (see encrypt)
   *
   * @static
   */
  public static readonly MAX_ADAC = 100;

  /**
   * The most $ADAR objects a packet may ask to have encrypted, unless the
   * caller sets its own (see encrypt)
   *
   * @static
   */
  public static readonly MAX_NODES = 1000;

  /**
   * Why a packet asks for more work than the limits allow, else undefined.
   * Counts $ADAC entries, the role names listed across them, and the
   * objects in data that carry $ADAR, without encrypting anything.
   *
   * @static
   * @param {ISecured} packet
   * @param {{ maxAdac?: number; maxNodes?: number }} [limits={}]
   * @returns {(string | undefined)}
   */
  public static overLimit(
    packet: ISecured,
    limits: { maxAdac?: number; maxNodes?: number } = {}
  ): string | undefined {
    const maxAdac = limits.maxAdac ?? Secured.MAX_ADAC;
    const maxNodes = limits.maxNodes ?? Secured.MAX_NODES;
    const adac = Array.isArray(packet?.$ADAC) ? packet.$ADAC : [];
    if (adac.length > maxAdac) {
      return `Secured: $ADAC may list at most ${maxAdac} entries`;
    }
    let roles = 0;
    for (const entry of adac) {
      roles += Array.isArray(entry?.roles) ? entry.roles.length : 0;
    }
    if (roles > maxAdac) {
      return `Secured: $ADAC may list at most ${maxAdac} roles`;
    }
    // Walked with a stack, so the depth of data does not matter here
    let nodes = 0;
    const stack: unknown[] = [packet?.data];
    while (stack.length) {
      const next = stack.pop();
      if (!next || typeof next !== "object") continue;
      if ((next as ISecuredData).$ADAR !== undefined && ++nodes > maxNodes) {
        return `Secured: at most ${maxNodes} objects with $ADAR may be encrypted at once`;
      }
      for (const value of Object.values(next)) {
        if (value && typeof value === "object") stack.push(value);
      }
    }
    return undefined;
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
   * @returns {Promise<string>}
   */
  private async cipherEncrypt(
    password: string,
    data: string,
    keys: Map<string, Promise<{ salt: Buffer; key: Buffer }>> = new Map()
  ): Promise<string> {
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
    derived: Map<string, Promise<{ salt: Buffer; key: Buffer }>> = new Map()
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
          derived
        );

        // Do we need to encrypt the result (Make sure it hasn't been encrypted)
        if (nested.$ADAR && passwords[nested.$ADAR] && !nested.$ADENC) {
          let eData = await this.cipherEncrypt(
            passwords[nested.$ADAR],
            JSON.stringify(nested),
            derived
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
        derived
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
   * @returns {Promise<{}>}
   */
  public encrypt(packet: ISecured): Promise<{}> {
    return new Promise(async (resolve, reject) => {
      // Hold Password data for targetted encryption to node
      let passwords: any = {};

      // Return object if no root ADAC (Activeledger Data Access Controller)
      if (!packet.$ADAC) {
        return reject(new Error("Secured: no $ADAC to encrypt with"));
      }

      // A throw inside an async executor would leave this promise pending
      try {
        // Loop ADAC to create role passwords
        let i = packet.$ADAC.length;
        while (i--) {
          // Temp roles rewrite
          let tmpRoles: any = {};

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

          // Ovewrite Roles with encrypted
          packet.$ADAC[i].roles = new KeyPair("rsa", pubRSA).encrypt(tmpRoles);
        }

        // Encrypt the Data
        packet.data = await this.deepMapEncrypt(packet.data, passwords);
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
