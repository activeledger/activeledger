import { Standard, Activity } from "@activeledger/activecontracts";
import { HTTP } from "@activeledger/activetoolkits";

/**
 * One operation per transaction, named in the output: write a value, get an
 * address with the HTTP toolkit, or count in the contract's own data.
 */
export default class ContractAccess extends Standard {
  private output: Activity;
  private order: any;
  private answer: any;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public async vote(): Promise<boolean> {
    const id = Object.keys(this.transactions.$o)[0];
    this.order = this.transactions.$o[id];
    this.output = this.getActivityStreams(id);
    if (this.order.op === "get") {
      const reply: any = await HTTP.send(this.order.url, "GET");
      this.answer = reply.data;
      if (!this.answer) throw new Error("No answer");
    }
    return true;
  }

  public async commit(): Promise<any> {
    const state: any = this.output.getState();
    if (this.order.op === "count") {
      const data: any = this.getContractData<any>();
      state.count = ((data && data.data && data.data.count) || 0) + 1;
      this.setContractData({ count: state.count });
    }
    state.last = this.order.op;
    if (this.answer) state.answer = this.answer.rate;
    this.output.setState(state);
  }
}
