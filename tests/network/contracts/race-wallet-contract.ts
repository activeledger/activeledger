import { Standard, Activity } from "@activeledger/activecontracts";

/**
 * Wallet for the race scenario. open: $i/$o the caller, balance 1000.
 * transfer: $i sender, $o receiver, moves `amount`. Every transfer READS the
 * contract data document; only one with `writeData` writes it.
 */
export default class RaceWallet extends Standard {
  private op: string;
  private from: Activity;
  private to: Activity;
  private amount: number;
  private payload: any;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const inputs = Object.keys(this.transactions.$i || {});
    const outputs = Object.keys(this.transactions.$o || {});
    this.payload = this.transactions.$o[outputs[0]] as any;
    this.op = String(this.payload.op || "");
    this.from = this.getActivityStreams(inputs[0]);
    this.to = this.getActivityStreams(outputs[0]);
    if (this.op === "open") return Promise.resolve(true);
    this.amount = Number(this.payload.amount);
    if (Number((this.from.getState() as any).balance || 0) < this.amount) return Promise.reject("Insufficient balance");
    return Promise.resolve(true);
  }

  public commit(): Promise<any> {
    const data: any = this.getContractData<any>() || {};
    const totals = data.data || {};
    if (this.op === "open") {
      const state: any = this.to.getState();
      state.balance = 1000;
      this.to.setState(state);
      if (this.payload.writeData) this.setContractData({ transfers: totals.transfers || 0 });
      return Promise.resolve(true);
    }
    const fromState: any = this.from.getState();
    const toState: any = this.to.getState();
    fromState.balance = Number(fromState.balance) - this.amount;
    toState.balance = Number(toState.balance || 0) + this.amount;
    fromState.seenTransfers = totals.transfers || 0;
    this.from.setState(fromState);
    this.to.setState(toState);
    if (this.payload.writeData) this.setContractData({ transfers: (totals.transfers || 0) + 1 });
    return Promise.resolve(true);
  }
}
