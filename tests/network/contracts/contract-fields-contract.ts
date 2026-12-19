import { Standard, Activity } from "@activeledger/activecontracts";

// Writes contract (and, unless plain, compiled) onto the output stream it
// loaded. Used to check that only the default namespace can give a loaded
// stream the fields of a contract stream.
export default class ContractFields extends Standard {
  private activity: Activity;
  private plain = false;

  public verify(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const label = Object.keys(this.transactions.$o || {})[0];
    if (!label) return Promise.reject("Need an output stream");
    this.activity = this.getActivityStreams(label);
    this.plain = (this.transactions.$o[label] as { plain?: boolean }).plain === true;
    return Promise.resolve(true);
  }

  public commit(): Promise<any> {
    this.activity.setState(
      (this.plain
        ? { contract: "agreement-1" }
        : { contract: { "0.0.1": "abc" }, compiled: { "0.0.1": "abc" } }) as any
    );
    return Promise.resolve(true);
  }
}
