// Pure parts of scripts/deploy-registry-v2-impl.ts. The script itself is never run by the test suite.
import { describe, it } from "mocha";
import { expect } from "chai";
import { EXPECTED_CHAIN_IDS, checkNetwork, checkSource, verifyCommand } from "../scripts/deploy-impl-lib.js";

describe("Deploy-implementation helpers", function () {
  it("accepts only amoy / celo / polygon with their own chain id", function () {
    expect(EXPECTED_CHAIN_IDS).to.deep.equal({ amoy: 80002n, celo: 42220n, polygon: 137n });
    expect(() => checkNetwork("amoy", 80002n)).to.not.throw();
    expect(() => checkNetwork("celo", 42220n)).to.not.throw();
    expect(() => checkNetwork("polygon", 137n)).to.not.throw();
    expect(() => checkNetwork("polygon", 80002n)).to.throw(/must have chain id 137, the RPC reports 80002/);
    expect(() => checkNetwork("default", 31337n)).to.throw(/Refusing to deploy on network "default"/);
    expect(() => checkNetwork("sepolia", 11155111n)).to.throw(/Refusing/);
  });

  it("refuses a dirty working tree unless explicitly allowed, and a non-hash commit", function () {
    const commit = "a".repeat(40);
    expect(() => checkSource(commit, [], false)).to.not.throw();
    expect(() => checkSource(commit, [" M contracts/EnergyRegistry.sol"], false)).to.throw(/uncommitted changes \(1 files/);
    expect(() => checkSource(commit, [" M README.md"], true)).to.not.throw();
    expect(() => checkSource("main", [], false)).to.throw(/Not a git commit/);
  });

  it("prints a verify command without constructor arguments", function () {
    expect(verifyCommand("celo", "0x0000000000000000000000000000000000000001")).to.equal(
      "npx hardhat verify --network celo 0x0000000000000000000000000000000000000001"
    );
  });
});
