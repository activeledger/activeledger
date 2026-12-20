/**
 * Domain-level actions built on top of http.ts's plain submit() - onboarding,
 * namespace registration, and contract deploy/run. Shapes verified live,
 * real transactions, repeatedly throughout the hpe-13/hpe-14 sessions (see
 * docs-v4/transactions.md and docs-v4/contracts.md on the hpe-13 branch).
 */

import * as fs from "fs";
import { ActiveCrypto } from "../../packages/crypto/src";
import { submit } from "./http";

export interface Identity {
  streamId: string;
  keyPair: ActiveCrypto.KeyPair;
  /**
   * The onboarded public key. KeyPair does not retain what generate()
   * produced, and calling generate() again makes a different key - so
   * anything that needs to name this identity's own key in a payload
   * (authority management, for one) has no other way to get it.
   */
  publicKey?: string;
}

/**
 * Onboards a new identity.
 *
 * `type` defaults to "rsa" so every existing caller is unaffected, but the
 * post-quantum types work here unchanged - KeyPair.generate() ignores its
 * arguments on the PQ branch and returns base64 raw key bytes. Until this
 * parameter existed, nothing in the repo exercised a PQ identity end to end
 * on a real network, despite the feature having shipped.
 */
export async function onboard(
  baseUrl: string,
  type: string = "rsa"
): Promise<Identity> {
  const keyPair = new ActiveCrypto.KeyPair(type);
  const keys = keyPair.generate();
  const txBody = {
    $namespace: "default",
    $contract: "onboard",
    // The type is always sent explicitly. Omitting it makes the engine
    // default to "rsa" and attempt RSA verification against a base64 PQ
    // blob, which comes back as 1220 "Signature Incorrect" rather than
    // anything mentioning the key type.
    $i: { identity: { type, publicKey: keys.pub.pkcs8pem } },
    $o: {},
  };
  const tx = {
    $tx: txBody,
    $selfsign: true,
    $sigs: { identity: keyPair.sign(txBody) },
  };
  const result = await submit(baseUrl, tx);
  if (!result.$streams?.new?.[0]?.id) {
    throw new Error(`Onboard failed: ${JSON.stringify(result)}`);
  }
  return { streamId: result.$streams.new[0].id, keyPair, publicKey: keys.pub.pkcs8pem };
}

export async function registerNamespace(
  baseUrl: string,
  identity: Identity,
  namespace: string
): Promise<any> {
  const txBody = {
    $namespace: "default",
    $contract: "namespace",
    $i: { [identity.streamId]: { namespace } },
  };
  const tx = {
    $tx: txBody,
    $sigs: { [identity.streamId]: identity.keyPair.sign(txBody) },
  };
  return submit(baseUrl, tx);
}

export async function deployContract(
  baseUrl: string,
  identity: Identity,
  namespace: string,
  contractName: string,
  sourcePath: string
): Promise<string> {
  const contractSrc = fs.readFileSync(sourcePath, "utf8");
  const txBody = {
    $namespace: "default",
    $contract: "contract",
    $i: {
      [identity.streamId]: {
        version: "0.0.1",
        namespace,
        name: contractName,
        contract: Buffer.from(contractSrc).toString("base64"),
      },
    },
  };
  const tx = {
    $tx: txBody,
    $sigs: { [identity.streamId]: identity.keyPair.sign(txBody) },
  };
  const result = await submit(baseUrl, tx);
  const contractStreamId = result.$streams?.new?.[0]?.id;
  if (!contractStreamId) {
    throw new Error(`Contract deploy failed: ${JSON.stringify(result)}`);
  }
  return contractStreamId;
}

/**
 * Updates an already-deployed contract in place, the way a real redeploy
 * does: $entry "update" against the default contract system contract, with
 * the contract's own stream id as the OUTPUT.
 *
 * That output is what makes this different from every other transaction
 * this suite runs. The contract stream is revision-checked and locked like
 * any other output, so a node holding it at the wrong revision vetoes the
 * update - which is the only situation in which that stream is ever
 * arbitrated.
 */
export async function updateContract(
  baseUrl: string,
  identity: Identity,
  namespace: string,
  contractStreamId: string,
  contractName: string,
  sourcePath: string,
  version: string,
  lock?: "all" | string[]
): Promise<any> {
  const contractSrc = fs.readFileSync(sourcePath, "utf8");
  const txBody = {
    $entry: "update",
    $namespace: "default",
    $contract: "contract",
    $i: {
      [identity.streamId]: {
        version,
        namespace,
        name: contractName,
        contract: Buffer.from(contractSrc).toString("base64"),
        ...(lock === undefined ? {} : { lock }),
      },
    },
    $o: { [contractStreamId]: {} },
  };
  const tx = {
    $tx: txBody,
    $sigs: { [identity.streamId]: identity.keyPair.sign(txBody) },
  };
  return submit(baseUrl, tx);
}

/**
 * The `lock` and `unlock` entries of the default contract. A version of ""
 * is the whole contract. `withOutput` names the contract stream as the output,
 * which is what records the lock on the stream (build 40300).
 */
export async function lockContract(
  baseUrl: string,
  identity: Identity,
  namespace: string,
  contractStreamId: string,
  version: string,
  entry: "lock" | "unlock" = "lock",
  withOutput = true
): Promise<any> {
  const txBody = {
    $entry: entry,
    $namespace: "default",
    $contract: "contract",
    $i: { [identity.streamId]: { namespace, contract: contractStreamId, version } },
    ...(withOutput ? { $o: { [contractStreamId]: {} } } : {}),
  };
  const tx = {
    $tx: txBody,
    $sigs: { [identity.streamId]: identity.keyPair.sign(txBody) },
  };
  return submit(baseUrl, tx);
}

/** Runs a deployed contract, writing to (and reading permission from) the caller's own identity stream. */
export async function runContract(
  baseUrl: string,
  identity: Identity,
  namespace: string,
  contractStreamId: string,
  outputPayload: Record<string, unknown>,
  version?: string,
  /** An $expire for the transaction (ISO 8601). Most real transactions have one; it also makes the node check for a repeat. */
  expire?: string,
  /** Other $tx fields, such as `$data: true` for a contract that writes its data document */
  extra?: Record<string, unknown>
): Promise<any> {
  const txBody = {
    $namespace: namespace,
    // "<id>@=<version>" must be that version; the bare id is the latest
    $contract: version ? `${contractStreamId}@=${version}` : contractStreamId,
    $i: { [identity.streamId]: {} },
    $o: { [identity.streamId]: outputPayload },
    ...(expire ? { $expire: expire } : {}),
    ...(extra ?? {}),
  };
  const tx = {
    $tx: txBody,
    $sigs: { [identity.streamId]: identity.keyPair.sign(txBody) },
  };
  return submit(baseUrl, tx);
}
