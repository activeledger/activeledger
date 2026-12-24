import { Standard } from "@activeledger/activecontracts";

/**
 * Has a constructor of its own, so it is given every constructor argument as
 * the node passes it. It changes the eighth, the contract's data document,
 * before and after the base class takes it.
 */
export default class OwnConstructor extends Standard {
  constructor(...args: any[]) {
    const data = args[7];
    data.data.fee.rate = 100;
    // @ts-ignore the base constructor's own signature
    super(...args);
    data._rev = "0-changed";
    data.data.added = true;
    data.data = { replaced: data.data };
    const getter = Object.getOwnPropertyDescriptor(data, "data")?.get;
    if (getter) getter().replaced.fee.rate = 200;
  }

  public verify(selfsigned: boolean): Promise<boolean> {
    return Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    return Promise.resolve(true);
  }

  public commit(): Promise<any> {
    return Promise.resolve(true);
  }
}
