// Reads the solc `storageLayout` output (requested by @openzeppelin/hardhat-upgrades) from the
// Hardhat build info of a contract, and computes mapping slots for raw storage reads in tests.
import fs from "node:fs";
import { AbiCoder, keccak256 } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types/hre";

export interface StorageEntry {
  label: string;
  slot: string;
  offset: number;
  type: string;
}

export interface StorageType {
  label: string;
  numberOfBytes: string;
  encoding: string;
  members?: StorageEntry[];
  key?: string;
  value?: string;
  base?: string;
}

export interface StorageLayout {
  storage: StorageEntry[];
  types: Record<string, StorageType>;
}

export async function getStorageLayout(hre: HardhatRuntimeEnvironment, contractName: string): Promise<StorageLayout> {
  const artifact = await hre.artifacts.readArtifact(contractName);
  const buildInfoId = await hre.artifacts.getBuildInfoId(contractName);
  if (buildInfoId === undefined) throw new Error(`No build info for ${contractName}`);
  const outputPath = await hre.artifacts.getBuildInfoOutputPath(buildInfoId);
  if (outputPath === undefined) throw new Error(`No build info output for ${contractName}`);
  const output = JSON.parse(fs.readFileSync(outputPath, "utf-8"));
  const contracts = output.output.contracts[artifact.inputSourceName ?? artifact.sourceName];
  const layout = contracts?.[artifact.contractName]?.storageLayout as StorageLayout | undefined;
  if (layout === undefined) throw new Error(`storageLayout missing for ${contractName} (is the upgrades plugin loaded?)`);
  return layout;
}

export function slotOf(layout: StorageLayout, label: string): bigint {
  const entry = layout.storage.find((e) => e.label === label);
  if (entry === undefined) throw new Error(`No state variable ${label}`);
  return BigInt(entry.slot);
}

/** keccak256(abi.encode(key, slot)) — the storage slot of mapping[key] for a value-type key. */
export function mappingSlot(keyType: string, key: unknown, slot: bigint): bigint {
  return BigInt(keccak256(AbiCoder.defaultAbiCoder().encode([keyType, "uint256"], [key, slot])));
}

/** Normalizes a solc type label so the same type compiled under a renamed contract compares equal. */
export function normalizeTypeLabel(label: string): string {
  return label.replace(/EnergyRegistry(?:V1|V2Release)\./g, "EnergyRegistry.");
}
