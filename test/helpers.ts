// Shared fixtures for the registry v2 / upgrade / gas suites.
// Deploys the real EAS contracts (SchemaRegistry + EAS), an ERC1967 proxy with the chosen
// EnergyRegistry implementation and the current EnergyAttestationResolver (or its v2 release fixture).
import { AbiCoder, Contract, ZeroAddress, ZeroHash, type ContractTransactionReceipt } from "ethers";
import type { NetworkConnection } from "hardhat/types/network.js";
import type { EAS, EnergyAttestationResolver, EnergyRegistry, SchemaRegistry } from "../typechain-types/index.js";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/types.js";

export const SCHEMA =
  "uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI";

export type RegistryImpl = "EnergyRegistry" | "EnergyRegistryV1" | "EnergyRegistryV2Release";
export type ResolverImpl = "EnergyAttestationResolver" | "EnergyAttestationResolverV2Release";

export function encodeReport(
  projectId: bigint | number,
  fromTimestamp: bigint | number,
  readings: bigint[],
  readingIntervalMinutes: number = 1,
  method: string = "manual",
  metadataURI: string = ""
): string {
  return AbiCoder.defaultAbiCoder().encode(
    ["uint64", "uint32", "uint32", "uint256[]", "uint64", "string", "string"],
    [projectId, readings.length, readingIntervalMinutes, readings, fromTimestamp, method, metadataURI]
  );
}

export function toTimestampOf(fromTimestamp: number, readingCount: number, readingIntervalMinutes: number): number {
  return fromTimestamp + readingCount * readingIntervalMinutes * 60;
}

export interface Stack {
  owner: HardhatEthersSigner;
  attester: HardhatEthersSigner;
  other: HardhatEthersSigner;
  watcherOwner: HardhatEthersSigner;
  signers: HardhatEthersSigner[];
  schemaRegistry: SchemaRegistry;
  eas: EAS;
  resolver: EnergyAttestationResolver;
  // Typed as the v2 registry; when deployed with the V1 implementation only the v1 ABI subset is callable.
  registry: EnergyRegistry;
  proxyAddress: string;
  schemaUID: string;
}

/** Deploys EAS + registry proxy (given implementation) + resolver, and registers the schema. */
export async function deployStack(
  connection: NetworkConnection,
  impl: RegistryImpl,
  resolverImpl: ResolverImpl = "EnergyAttestationResolver"
): Promise<Stack> {
  const { ethers } = connection;
  const signers = await ethers.getSigners();
  const [owner, attester, other, watcherOwner] = signers;

  const schemaRegistry = (await (await ethers.getContractFactory("SchemaRegistry")).deploy()) as unknown as SchemaRegistry;
  const eas = (await (await ethers.getContractFactory("EAS")).deploy(await schemaRegistry.getAddress())) as unknown as EAS;

  const ImplFactory = await ethers.getContractFactory(impl);
  const implementation = await ImplFactory.deploy();
  const initData = ImplFactory.interface.encodeFunctionData("initialize", [owner.address]);
  const proxy = await (await ethers.getContractFactory("ERC1967Proxy")).deploy(await implementation.getAddress(), initData);
  const proxyAddress = await proxy.getAddress();
  const registry = (await ethers.getContractAt("EnergyRegistry", proxyAddress)) as unknown as EnergyRegistry;

  const resolver = (await (await ethers.getContractFactory(resolverImpl)).deploy(
    await eas.getAddress(),
    proxyAddress
  )) as unknown as EnergyAttestationResolver;
  await registry.authorizeResolver(await resolver.getAddress());

  const schemaUID = await schemaRegistry.register.staticCall(SCHEMA, await resolver.getAddress(), true);
  await schemaRegistry.register(SCHEMA, await resolver.getAddress(), true);

  return { owner, attester, other, watcherOwner, signers, schemaRegistry, eas, resolver, registry, proxyAddress, schemaUID };
}

/** Upgrades the proxy in place to a freshly deployed current EnergyRegistry implementation. */
export async function upgradeToV2(connection: NetworkConnection, stack: Stack): Promise<string> {
  const impl = await (await connection.ethers.getContractFactory("EnergyRegistry")).deploy();
  const implAddress = await impl.getAddress();
  await (await stack.registry.connect(stack.owner).upgradeToAndCall(implAddress, "0x")).wait();
  return implAddress;
}

/** v1 only: the one-step transferProject (removed in v2), called on a proxy that still runs v1. */
export async function v1TransferProject(stack: Stack, signer: HardhatEthersSigner, projectId: number, toWatcherId: number): Promise<void> {
  const v1 = new Contract(stack.proxyAddress, ["function transferProject(uint64 projectId, uint64 toWatcherId)"], signer);
  await (await v1.getFunction("transferProject")(projectId, toWatcherId)).wait();
}

/** v2: propose (source watcher owner) + accept (target watcher owner). */
export async function transferProjectV2(
  stack: Stack,
  sourceOwner: HardhatEthersSigner,
  targetOwner: HardhatEthersSigner,
  projectId: number,
  toWatcherId: number
): Promise<void> {
  await stack.registry.connect(sourceOwner).proposeProjectTransfer(projectId, toWatcherId);
  await stack.registry.connect(targetOwner).acceptProjectTransfer(projectId, toWatcherId);
}

export interface AttestResult {
  uid: string;
  receipt: ContractTransactionReceipt;
}

/** Submits an attestation through EAS (refUID != 0 makes it a replacement). */
export async function attest(
  stack: Stack,
  signer: HardhatEthersSigner,
  projectId: bigint | number,
  fromTimestamp: number,
  readings: bigint[],
  opts: { refUID?: string; intervalMinutes?: number; method?: string; metadataURI?: string } = {}
): Promise<AttestResult> {
  const data = encodeReport(projectId, fromTimestamp, readings, opts.intervalMinutes ?? 1, opts.method ?? "manual", opts.metadataURI ?? "");
  const tx = await stack.eas.connect(signer).attest({
    schema: stack.schemaUID,
    data: {
      recipient: ZeroAddress,
      expirationTime: 0n,
      revocable: true,
      refUID: opts.refUID ?? ZeroHash,
      data,
      value: 0n,
    },
  });
  const receipt = (await tx.wait())!;
  for (const log of receipt.logs) {
    try {
      const parsed = stack.eas.interface.parseLog({ topics: log.topics as string[], data: log.data });
      if (parsed?.name === "Attested") return { uid: parsed.args[2] as string, receipt };
    } catch {
      // not an EAS log
    }
  }
  throw new Error("Attested event not found");
}

/** Raw EAS attest request (for revert assertions). */
export function attestRequest(stack: Stack, projectId: bigint | number, fromTimestamp: number, readings: bigint[], refUID: string = ZeroHash, intervalMinutes = 1) {
  return {
    schema: stack.schemaUID,
    data: {
      recipient: ZeroAddress,
      expirationTime: 0n,
      revocable: true,
      refUID,
      data: encodeReport(projectId, fromTimestamp, readings, intervalMinutes),
      value: 0n,
    },
  };
}
