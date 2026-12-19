import { Standard, Activity } from "@activeledger/activecontracts";

/**
 * Fixture for tests/network/run.ts's namespace ownership test. It sets
 * `namespace` on the state object its Activity holds, then calls setState
 * with another field so the stream is written. A transaction outside the
 * default namespace may not change an identity's namespace, so the engine
 * refuses the commit (1239).
 */
export default class NamespaceState extends Standard {
  private activity: Activity;
  private namespace: string;

  public verify(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const label = Object.keys(this.transactions.$o || {})[0];
    if (!label) return Promise.reject("Need an output stream");
    this.activity = this.getActivityStreams(label);
    this.namespace = (this.transactions.$o[label] as { namespace?: string }).namespace as string;
    return this.namespace ? Promise.resolve(true) : Promise.reject("Need a namespace");
  }

  public commit(): Promise<any> {
    (this.activity as any).state.namespace = this.namespace;
    this.activity.setState({ touched: true } as any);
    return Promise.resolve(true);
  }
}
