import { expect } from "chai";
import "mocha";
import * as http from "http";
import { AddressInfo } from "net";
import { ActiveDSConnect } from "../packages/options/src/dsconnect";

describe("ActiveDSConnect - timeout (Activeoptions)", () => {
  it("gives up on a store that never answers after the seconds given, resolving null", async function () {
    this.timeout(10000);
    const silent = http.createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    try {
      const db = new ActiveDSConnect(`http://127.0.0.1:${(silent.address() as AddressInfo).port}/events`);
      const started = Date.now();
      expect(await Promise.all([db.post({ _id: "x" }, 1), db.get("x", undefined, 1)])).to.deep.equal([null, null]);
      expect(Date.now() - started).to.be.lessThan(6000);
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });
});
