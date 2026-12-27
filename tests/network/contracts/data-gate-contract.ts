import { Standard, Activity } from "@activeledger/activecontracts";
/**
 * Counts its runs in contract data. Votes no when $o names a number of runs
 * other than the one held, so a node with old data refuses the transaction.
 */
export default class Gate extends Standard {
  private a: Activity;
  private runs(): number { const d: any = this.getContractData<any>(); return (d && d.data && d.data.runs) || 0; }
  public verify(selfsigned: boolean): Promise<boolean> { return Promise.resolve(true); }
  public vote(): Promise<boolean> {
    const id = Object.keys(this.transactions.$o)[0];
    const want = (this.transactions.$o as any)[id].expect;
    this.a = this.getActivityStreams(id);
    if (want !== undefined && want !== this.runs()) return Promise.reject("expected " + want + " runs, data has " + this.runs());
    return Promise.resolve(true);
  }
  public commit(): Promise<any> {
    const runs = this.runs() + 1;
    this.setContractData({ runs });
    const s = this.a.getState(); s.runs = runs; this.a.setState(s);
    return Promise.resolve(true);
  }
}
