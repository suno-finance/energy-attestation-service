// Writes abi/EnergyRegistry.json, abi/EnergyAttestationResolver.json and docs/ABI.md from the compiled
// artifacts. Run with `npm run export-abi` after any contract change; test/AbiExport.test.ts fails on drift.
// Read-only with respect to any chain: it only reads local build artifacts and writes local files.
import hre from "hardhat";
import { mkdirSync, writeFileSync } from "node:fs";
import type { InterfaceAbi } from "ethers";
import { ABI_CONTRACTS, ABI_DOC_PATH, ABI_JSON_PATH, abiJson, abiMarkdown, type AbiContract } from "./abi-lib.js";

async function main() {
  const abis = {} as Record<AbiContract, InterfaceAbi>;
  mkdirSync("abi", { recursive: true });
  for (const name of ABI_CONTRACTS) {
    abis[name] = (await hre.artifacts.readArtifact(name)).abi as InterfaceAbi;
    writeFileSync(ABI_JSON_PATH(name), abiJson(abis[name]));
    console.log(`wrote ${ABI_JSON_PATH(name)}`);
  }
  writeFileSync(ABI_DOC_PATH, abiMarkdown(abis));
  console.log(`wrote ${ABI_DOC_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
