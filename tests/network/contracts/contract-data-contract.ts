import { Standard, Activity } from "@activeledger/activecontracts";

/** An amount held as a bigint that writes itself to JSON as a string */
class Amount {
  private readonly value: bigint;
  constructor(value: number | string) {
    this.value = BigInt(value);
  }
  toJSON(): string {
    return this.value.toString();
  }
}

/**
 * Writes to the caller's stream and counts its runs in the contract's own
 * data stream (`<contract id>:data`), as a contract that keeps totals does.
 * The total is written to state as an Amount, which is stored as its JSON.
 */
export default class ContractData extends Standard {
  private oActivity: Activity;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const oStreams = Object.keys(this.transactions.$o);
    if (!oStreams.length) return Promise.reject("Need an output stream");
    this.oActivity = this.getActivityStreams(oStreams[0]);
    return Promise.resolve(true);
  }

  public commit(): Promise<any> {
    const data: any = this.getContractData<any>() || {};
    const runs = ((data.data && data.data.runs) || 0) + 1;
    this.setContractData({ runs });
    const state = this.oActivity.getState();
    state.runs = runs;
    state.total = new Amount(runs * 100) as any;
    this.oActivity.setState(state);
    this.returnToRemote({ runs });
    return Promise.resolve(true);
  }
}
