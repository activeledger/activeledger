import { Standard, Activity } from "@activeledger/activecontracts";

/** A whole-number amount kept as a bigint, written to JSON as a string (as a BN library does) */
class BN {
  private value: bigint;
  constructor(value: string | number | bigint) {
    this.value = BigInt(value);
  }
  add(other: BN): BN {
    return new BN(this.value + other.value);
  }
  sub(other: BN): BN {
    return new BN(this.value - other.value);
  }
  lt(other: BN): boolean {
    return this.value < other.value;
  }
  toJSON(): string {
    return this.value.toString();
  }
}

/** A plain class instance kept in state: stored by its own fields */
class Holder {
  constructor(public name: string, public since: Date, public limits: BN[]) {}
}

/**
 * A wallet contract shaped like a token transfer contract in production use.
 * Every operation is named by `op` in the output payload:
 *
 *  - open:     $i and $o are the caller. Sets a balance (BN) and a state holding a
 *              Date, a Buffer, a Map, a nested class instance, arrays and null.
 *  - transfer: $i is the sender, $o the receiver. Moves `amount` and counts the
 *              transfer in the contract's own data stream (`<contract id>:data`),
 *              which every transfer through this contract writes.
 *  - shape:    $i and $o are the caller. Writes a list of mixed values and clears
 *              `memo` by setting it to undefined, then returns what getState() reads back.
 *
 * Times come from the transaction (`at`), never the clock, so every node
 * computes the same state.
 */
export default class Wallet extends Standard {
  private op: string;
  private from: Activity;
  private to: Activity;
  private amount: BN;
  private at: string;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const inputs = Object.keys(this.transactions.$i || {});
    const outputs = Object.keys(this.transactions.$o || {});
    if (inputs.length !== 1 || outputs.length !== 1) return Promise.reject("One input and one output");
    const payload = this.transactions.$o[outputs[0]] as any;
    this.op = String(payload.op || "");
    this.at = String(payload.at || "2026-01-01T00:00:00.000Z");
    this.from = this.getActivityStreams(inputs[0]);
    this.to = this.getActivityStreams(outputs[0]);
    if (this.op === "open" || this.op === "shape") return Promise.resolve(true);
    if (this.op !== "transfer") return Promise.reject("Unknown op");
    if (!/^[0-9]+$/.test(String(payload.amount))) return Promise.reject("Amount must be a whole number");
    this.amount = new BN(payload.amount);
    const balance = new BN((this.from.getState() as any).balance || 0);
    if (balance.lt(this.amount)) return Promise.reject("Insufficient balance");
    return Promise.resolve(true);
  }

  public commit(): Promise<any> {
    if (this.op === "open") {
      const state: any = this.to.getState();
      state.balance = new BN(1000);
      state.opened = new Date(this.at);
      state.tag = Buffer.from("wallet");
      state.seen = new Map([["a", 1]]);
      state.holder = new Holder("primary", new Date(this.at), [new BN(1), new BN(2)]);
      state.history = [{ kind: "open", amount: new BN(1000) }];
      state.memo = null;
      this.to.setState(state);
      const data: any = this.getContractData<any>() || {};
      const totals = data.data || {};
      this.setContractData({
        transfers: totals.transfers || 0,
        volume: new BN(totals.volume || 0),
        supply: new BN(totals.supply || 0).add(new BN(1000)),
      });
      return Promise.resolve(true);
    }

    if (this.op === "shape") {
      const state: any = this.to.getState();
      state.list = [1, "two", { three: new BN(3) }, [4, null], new Date(this.at)];
      state.memo = undefined;
      this.to.setState(state);
      const back: any = this.to.getState();
      this.returnToRemote({ three: back.list[2].three, memo: back.memo === undefined ? "absent" : back.memo });
      return Promise.resolve(true);
    }

    // transfer
    const fromState: any = this.from.getState();
    const toState: any = this.to.getState();
    fromState.balance = new BN(fromState.balance).sub(this.amount);
    toState.balance = new BN(toState.balance || 0).add(this.amount);
    const entry = { kind: "transfer", amount: this.amount, at: new Date(this.at) };
    fromState.history = [...(fromState.history || []), entry].slice(-5);
    toState.history = [...(toState.history || []), entry].slice(-5);
    this.from.setState(fromState);
    this.to.setState(toState);

    const data: any = this.getContractData<any>() || {};
    const totals = data.data || {};
    this.setContractData({
      transfers: (totals.transfers || 0) + 1,
      volume: new BN(totals.volume || 0).add(this.amount),
      supply: new BN(totals.supply || 0),
    });
    this.returnToRemote({ balance: fromState.balance });
    return Promise.resolve(true);
  }
}
