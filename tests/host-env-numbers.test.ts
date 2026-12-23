import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { envNumber } from "../packages/network/src/network/host";

/**
 * Numeric environment settings read by the host (AL_QUEUE_MAX_WAIT_MS,
 * AL_STORED_MAX and the rest): a value that is not usable gives the default,
 * with a warning naming the setting.
 */
describe("Host numeric environment settings", () => {
  const name = "AL_TEST_ENV_NUMBER";
  let warnings: string[];
  let realWarn: any;
  beforeEach(() => {
    warnings = [];
    realWarn = (ActiveLogger as any).warn;
    (ActiveLogger as any).warn = (m: string) => warnings.push(String(m));
  });
  afterEach(() => {
    (ActiveLogger as any).warn = realWarn;
    delete process.env[name];
  });

  it("uses the default, without a warning, when unset or empty", () => {
    expect(envNumber(name, 7000)).to.equal(7000);
    process.env[name] = "";
    expect(envNumber(name, 7000)).to.equal(7000);
    process.env[name] = "  ";
    expect(envNumber(name, 7000)).to.equal(7000);
    expect(warnings).to.deep.equal([]);
  });

  it("takes a positive number", () => {
    process.env[name] = "2500";
    expect(envNumber(name, 7000)).to.equal(2500);
    process.env[name] = "0.5";
    expect(envNumber(name, 7000)).to.equal(0.5);
    expect(warnings).to.deep.equal([]);
  });

  it("falls back to the default with a warning for NaN, Infinity, negative and (unless allowed) 0", () => {
    for (const raw of ["abc", "NaN", "Infinity", "-1", "0", "7s"]) {
      process.env[name] = raw;
      expect(envNumber(name, 7000), raw).to.equal(7000);
    }
    expect(warnings).to.have.length(6);
    expect(warnings[0]).to.include(name).and.include('"abc"').and.include("using 7000");
  });

  it("takes 0 where 0 means off, and still refuses a negative", () => {
    process.env[name] = "0";
    expect(envNumber(name, 50, true)).to.equal(0);
    process.env[name] = "-5";
    expect(envNumber(name, 50, true)).to.equal(50);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.include("0 or a positive number");
  });
});
