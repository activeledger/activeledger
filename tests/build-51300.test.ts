import { expect } from "chai";
import "mocha";
import * as fs from "fs";
import * as path from "path";
import { Shared } from "../packages/protocol/src/protocol/shared";
import { StreamUpdater } from "../packages/protocol/src/protocol/streamUpdater";
import { HybridApi } from "../packages/network/src/network/hybridApi";

// Build 51300 (5.13.0): one signature text form, a contract writes only its
// own data document, and /h requests are signed for the request.
describe("Build 51300", () => {
  it("is the level of each of its checks, as the docs name it", () => {
    expect(Shared.CANONICAL_SIGNATURES_BUILD).to.equal(51300);
    expect(StreamUpdater.CONTRACT_DATA_BUILD).to.equal(51300);
    expect(HybridApi.BOUND_REQUEST_BUILD).to.equal(51300);
  });

  it("is on for a new node", () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../packages/activeledger/src/default.config.json"), "utf8")
    );
    expect(config.build).to.be.at.least(51300);
  });
});
