import { expect } from "chai";
import "mocha";
import { ActiveDefinitions } from "@activeledger/activedefinitions";

// One function names the contract data document for the commit check, the
// written id and the host's lock, so every spelling of a contract that writes
// one document takes one lock.
describe("Contract data lock key (Activedefinitions)", () => {
  const id = "c".repeat(64);
  const { contractDataId, contractDataLockKey, declaresContractData } = ActiveDefinitions;
  const tx = (contract: unknown, over: any = {}) => ({ $namespace: "wallets", $contract: contract, $data: true, $i: {}, $o: {}, ...over });
  // As the host locks an $o key (its last 64 characters)
  const asOutput = (key: string) => (key.length > 64 ? key.slice(-64) : key);
  // The key a declared writer of this contract locks
  const lockKeyFor = (contract: string) => contractDataLockKey({ $namespace: "wallets", $contract: contract, $data: true })!;

  it("names the document the engine writes: the contract without its version", () => {
    expect(contractDataId(id)).to.equal(`${id}:data`);
    expect(contractDataId(`${id}@1.0.1`)).to.equal(`${id}:data`);
    expect(contractDataId(`${id}@=1.0.1`)).to.equal(`${id}:data`);
    expect(contractDataId("wallet@2.0.0")).to.equal("wallet:data");
    expect(contractDataId("")).to.equal(undefined);
    expect(contractDataId(42)).to.equal(undefined);
  });

  it("gives every spelling of one contract the key $o gives its data document", () => {
    const key = asOutput(`${id}:data`);
    for (const contract of [id, `${id}@1.0.1`, `${id}@=1.0.1`, `${id}@2`]) {
      expect(contractDataLockKey(tx(contract)), contract).to.equal(key);
    }
  });

  it("keys a short label past the length under which nothing is locked, versions alike", () => {
    const key = contractDataLockKey(tx("wallet"))!;
    expect(key.length).to.be.greaterThan(60);
    expect(key.endsWith("wallet:data")).to.equal(true);
    expect(contractDataLockKey(tx("wallet@1.0.0"))).to.equal(key);
  });

  it("keys a label over 64 characters by its last 64, as $o does", () => {
    const label = "L".repeat(70);
    expect(contractDataLockKey(tx(label))).to.equal(asOutput(`${label}:data`));
    expect(contractDataLockKey(tx(`${label}@1.0.0`))).to.equal(asOutput(`${label}:data`));
  });

  it("is declared by $data: true and nothing else, not by naming the document in $o", () => {
    expect(declaresContractData(tx(id))).to.equal(true);
    for (const $data of [undefined, false, "true", 1]) {
      expect(declaresContractData(tx(id, { $data })), String($data)).to.equal(false);
      expect(contractDataLockKey(tx(id, { $data })), String($data)).to.equal(undefined);
    }
    for (const $o of [{ [`${id}:data`]: {} }, { [`AL${id}:data`]: {} }, { out: { $stream: `${id}:data` } }, { "wallet:data": {} }]) {
      expect(declaresContractData(tx(id, { $data: undefined, $o })), JSON.stringify($o)).to.equal(false);
      expect(contractDataLockKey(tx(id, { $data: undefined, $o })), JSON.stringify($o)).to.equal(undefined);
    }
  });

  it("adds the data lock to the transaction's lock keys exactly when declared", () => {
    for (const t of [tx(id), tx(`${id}@1.0.0`), tx("wallet"), tx("L".repeat(70))]) {
      const key = lockKeyFor(t.$contract);
      expect(ActiveDefinitions.transactionLockKeys(t)).to.include(key);
      expect(ActiveDefinitions.transactionLockKeys({ ...t, $data: undefined })).to.not.include(key);
    }
  });

  it("is never declared in the default namespace or without a contract", () => {
    expect(contractDataLockKey(tx("onboard", { $namespace: "default" }))).to.equal(undefined);
    expect(contractDataLockKey(tx(undefined))).to.equal(undefined);
    expect(contractDataLockKey(undefined)).to.equal(undefined);
  });

  it("takes $stream as a stream name only when it is a value, else the entry's own key", () => {
    const io = { a: { $stream: { toString: 1, valueOf: 1 } }, b: { $stream: 5 }, c: { $stream: "d" }, e: {} };
    expect(ActiveDefinitions.ioLockKeys(io)).to.have.members(["a", "5", "d", "e"]);
  });
});
