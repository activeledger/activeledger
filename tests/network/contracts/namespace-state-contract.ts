import { Standard, Activity } from "@activeledger/activecontracts";

/**
 * Fixture for tests/network/run.ts's namespace ownership test. It sets
 * `namespace` on the state object its Activity holds, then calls setState
 * with another field so the stream is written. A transaction outside the
 * default namespace may not change an identity's namespace, so the engine
 * refuses the commit (1239). With `create: true` it sets `namespace` on a
 * stream it creates instead, which is refused the same way.
 */
export default class NamespaceState extends Standard {
  private activity: Activity;
  private namespace: string;
  private create = false;

  public verify(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    const label = Object.keys(this.transactions.$o || {})[0];
    if (!label) return Promise.reject("Need an output stream");
    this.activity = this.getActivityStreams(label);
    const out = this.transactions.$o[label] as { namespace?: string; create?: boolean };
    this.namespace = out.namespace as string;
    this.create = out.create === true;
    return this.namespace ? Promise.resolve(true) : Promise.reject("Need a namespace");
  }

  public commit(): Promise<any> {
    const target = this.create ? this.newActivityStream("created-with-namespace") : this.activity;
    (target as any).state.namespace = this.namespace;
    target.setState({ touched: true } as any);
    return Promise.resolve(true);
  }
}
