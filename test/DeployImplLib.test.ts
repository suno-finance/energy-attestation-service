// scripts/deploy-registry-v2-impl.ts: its helpers, and its deploy path (deployImplementation) against the in-process
// Hardhat network. The script itself adds only git and the real network connection.
import { describe, it } from "mocha";
import { expect } from "chai";
import hre from "hardhat";
import { EXPECTED_CHAIN_IDS, checkNetwork, checkSource, deployImplementation, verifyCommand } from "../scripts/deploy-impl-lib.js";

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

  it("refuses a dirty working tree unless explicitly allowed on amoy, and a non-hash commit", function () {
    const commit = "a".repeat(40);
    expect(checkSource(commit, [], false, "polygon")).to.deep.equal([]);
    expect(() => checkSource(commit, [" M contracts/EnergyRegistry.sol"], false, "amoy")).to.throw(/uncommitted changes \(1 files/);
    expect(checkSource(commit, [" M README.md"], true, "amoy")).to.deep.equal([" M README.md"]);
    expect(() => checkSource(commit, [" M README.md"], true, "polygon")).to.throw(/Refusing ALLOW_DIRTY=1 on network "polygon"/);
    expect(() => checkSource(commit, [" M README.md"], true, "celo")).to.throw(/Refusing ALLOW_DIRTY=1/);
    expect(() => checkSource("main", [], false, "amoy")).to.throw(/Not a git commit/);
    // MODE=snapshot output (docs/UPGRADE-v2.md §3 step 1) does not block step 2
    expect(() => checkSource(commit, ["?? registry-snapshot-137-84975722.json", "?? sub/registry-snapshot-1-2.json", ""], false, "polygon")).to.not.throw();
    expect(() => checkSource(commit, [" M registry-snapshot-137-1.json"], false, "polygon")).to.throw(/uncommitted changes/);
    expect(() => checkSource(commit, ["?? registry-snapshot-137-1.json.bak"], false, "polygon")).to.throw(/uncommitted changes/);
  });

  it("prints a verify command without constructor arguments", function () {
    expect(verifyCommand("celo", "0x0000000000000000000000000000000000000001")).to.equal(
      "npx hardhat verify --network celo --contract contracts/EnergyRegistry.sol:EnergyRegistry 0x0000000000000000000000000000000000000001"
    );
  });

  it("deploy path: deploys an inert EnergyRegistry implementation and prints commit, address and verify command", async function () {
    const connection = await hre.network.connect();
    const lines: string[] = [];
    const commit = "b".repeat(40);
    const local = { default: 31337n };
    const { address } = await deployImplementation(connection as never, { commit, porcelainLines: [""], allowDirty: false }, (l) => lines.push(l), local);
    const code = await connection.ethers.provider.getCode(address);
    const artifact = await hre.artifacts.readArtifact("EnergyRegistry");
    expect(code.length).to.equal(artifact.deployedBytecode.length);
    const impl = await connection.ethers.getContractAt("EnergyRegistry", address);
    expect(await impl.proxiableUUID()).to.equal("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
    await expect(impl.initialize((await connection.ethers.getSigners())[0].address)).to.be.revertedWithCustomError(impl, "InvalidInitialization");
    const out = lines.join("\n");
    expect(out).to.include(`Source commit   : ${commit}\n`);
    expect(out).to.include(`Implementation  : ${address}`);
    expect(out).to.include(`npx hardhat verify --network default --contract contracts/EnergyRegistry.sol:EnergyRegistry ${address}`);
    expect(out).to.not.include("WARNING");

    // Refusals happen before anything is deployed.
    const nonceBefore = await connection.ethers.provider.getTransactionCount((await connection.ethers.getSigners())[0].address);
    let error: unknown;
    try {
      await deployImplementation(connection as never, { commit, porcelainLines: [" M x.sol"], allowDirty: false }, () => {}, local);
    } catch (e) {
      error = e;
    }
    expect(String(error)).to.match(/uncommitted changes/);
    error = undefined;
    try {
      await deployImplementation(connection as never, { commit, porcelainLines: [], allowDirty: false }, () => {});
    } catch (e) {
      error = e;
    }
    expect(String(error)).to.match(/Refusing to deploy on network "default"/);
    expect(await connection.ethers.provider.getTransactionCount((await connection.ethers.getSigners())[0].address)).to.equal(nonceBefore);

    // ALLOW_DIRTY is accepted on the rehearsal network only, with a loud warning.
    lines.length = 0;
    const asAmoy = { networkName: "amoy", ethers: connection.ethers };
    await deployImplementation(asAmoy as never, { commit, porcelainLines: [" M x.sol"], allowDirty: true }, (l) => lines.push(l), { amoy: 31337n });
    expect(lines[0]).to.match(/^!{78}\nWARNING: ALLOW_DIRTY=1 - 1 uncommitted change\(s\), e\.g\. {2}M x\.sol\./);
    expect(lines.join("\n")).to.include(`Source commit   : ${commit} PLUS UNCOMMITTED CHANGES`);
  });
});
