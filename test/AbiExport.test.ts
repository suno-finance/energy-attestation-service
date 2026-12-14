// Fails when the committed abi/*.json or docs/ABI.md drift from the compiled contracts.
// Fix: run `npm run export-abi` and commit the result.
import { describe, it } from "mocha";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { id, type InterfaceAbi } from "ethers";
import { ABI_CONTRACTS, ABI_DOC_PATH, ABI_JSON_PATH, abiJson, abiMarkdown, type AbiContract } from "../scripts/abi-lib.js";

async function compiledAbis(): Promise<Record<AbiContract, InterfaceAbi>> {
  const abis = {} as Record<AbiContract, InterfaceAbi>;
  for (const name of ABI_CONTRACTS) abis[name] = (await hre.artifacts.readArtifact(name)).abi as InterfaceAbi;
  return abis;
}

describe("Committed ABI files (npm run export-abi)", function () {
  it("abi/*.json equal the compiled artifacts' ABI", async function () {
    const abis = await compiledAbis();
    for (const name of ABI_CONTRACTS) {
      expect(readFileSync(ABI_JSON_PATH(name), "utf8"), `${ABI_JSON_PATH(name)} is stale: run npm run export-abi`).to.equal(abiJson(abis[name]));
    }
  });

  it("docs/ABI.md equals the generated signature reference", async function () {
    expect(readFileSync(ABI_DOC_PATH, "utf8"), `${ABI_DOC_PATH} is stale: run npm run export-abi`).to.equal(abiMarkdown(await compiledAbis()));
  });

  it("lists the canonical signature and topic0 of the core events", async function () {
    const doc = readFileSync(ABI_DOC_PATH, "utf8");
    for (const sig of [
      "EnergyAttested(uint64,bytes32,uint64,uint64,uint256,address,uint8,string,uint256[])",
      "EnergyReplaced(uint64,bytes32,bytes32,uint64,uint64,uint256,uint256,address,string,uint256[])",
      "WatcherSuspended(uint64,string)",
      "Upgraded(address)",
    ]) {
      expect(doc).to.include(`\`${sig}\``);
      expect(doc).to.include(`\`${id(sig)}\``);
    }
  });
});
