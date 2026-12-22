import { Standard, Activity } from "@activeledger/activecontracts";

/**
 * Counts runs on its input stream, like the counter contract, except that the
 * message "boom" makes vote throw inside an async Promise executor: the throw
 * becomes an unhandled rejection and vote never settles. The throw comes after
 * an await, as it would after a read.
 */
export default class AsyncThrow extends Standard {
  private oActivity: Activity;
  private message: string;

  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public vote(): Promise<boolean> {
    return new Promise<boolean>(async (resolve, reject) => {
      const streams = Object.keys(this.transactions.$i);
      this.oActivity = this.getActivityStreams(streams[0]);
      this.message = this.transactions.$i[streams[0]].message as string;
      await Promise.resolve();
      if (this.message === "boom") {
        throw new Error("boom inside an async executor");
      }
      resolve(true);
    });
  }

  public commit(): Promise<any> {
    return new Promise<any>((resolve) => {
      const state = this.oActivity.getState();
      state.message = this.message;
      state.count = ((state.count as number) || 0) + 1;
      this.oActivity.setState(state);
      resolve(true);
    });
  }
}
