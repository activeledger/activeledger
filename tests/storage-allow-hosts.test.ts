import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveDataStore } from "../packages/storage/src/datastore";

// db.selfhost.allowHosts as the store is given it
describe("ActiveDataStore.allowHosts (Activestorage)", () => {
  let warned: string[];
  let original: any;
  beforeEach(() => {
    warned = [];
    original = ActiveLogger.warn;
    (ActiveLogger as any).warn = (m: string) => warned.push(m);
  });
  afterEach(() => ((ActiveLogger as any).warn = original));

  it("takes one name given as a string", () => {
    expect(ActiveDataStore.allowHosts("db.internal")).to.deep.equal(["db.internal"]);
  });

  it("takes an entry with a port by its host name", () => {
    expect(ActiveDataStore.allowHosts(["proxy.lan:5259", "[fe80::1]:5259", "[::1]", "fe80::2", "10.0.0.5"])).to.deep.equal([
      "proxy.lan",
      "[fe80::1]",
      "[::1]",
      "fe80::2",
      "10.0.0.5",
    ]);
    expect(warned).to.deep.equal([]);
  });

  it("logs and leaves out an entry that cannot match", () => {
    expect(ActiveDataStore.allowHosts(["ok", "", "http://x/", 5, "a b"])).to.deep.equal(["ok"]);
    expect(warned).to.have.length(4);
  });

  it("adds the db.url host name, without credentials or port", () => {
    expect(
      ActiveDataStore.storageHosts({ url: "http://user:pass@storage-svc:5259", selfhost: {} })
    ).to.deep.equal(["storage-svc"]);
    expect(
      ActiveDataStore.storageHosts({ url: "http://10.0.0.7:5259", selfhost: { allowHosts: ["proxy.lan"] } })
    ).to.deep.equal(["10.0.0.7", "proxy.lan"]);
  });

  it("adds nothing for a missing or unreadable db.url", () => {
    expect(ActiveDataStore.storageHosts({ selfhost: {} })).to.deep.equal([]);
    expect(ActiveDataStore.storageHosts({ url: "not a url", selfhost: {} })).to.deep.equal([]);
  });
});
