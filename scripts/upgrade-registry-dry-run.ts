// DRY RUN of the EnergyRegistry upgrade (v1 -> v2, a re-upgrade after a rollback, or v2 -> v2.x). Prints
// the upgradeToAndCall calldata for the proxy owner (EOA or Safe) and simulates the upgrade on an in-process
// Hardhat network. It never uses a private key and never sends anything to a real network.
//
// Modes:
//   1. Fork (recommended before the real upgrade): FORK_URL is an RPC URL of the target chain. The
//      live chain is forked in memory (read-only RPC access), the owner and a throwaway test account
//      are impersonated locally, and everything below runs on the fork only.
//        FORK_URL=https://polygon-bor-rpc.publicnode.com \
//        REGISTRY_ADDRESS=0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1 \
//        NEW_IMPLEMENTATION=0x...   # optional: the deployed v2 implementation to check and use
//        npx hardhat run scripts/upgrade-registry-dry-run.ts
//      Without NEW_IMPLEMENTATION, a v2 implementation is deployed on the fork only and the calldata
//      printed for it is illustrative (its address will differ from the real deployment).
//      The chain id is read from FORK_URL (eth_chainId; the in-process fork itself reports 31337) and
//      is used for the address lookup and the printed transaction. The resolver, EAS and schema UID
//      come from deployment-addresses.json for that chain (Polygon 137, Celo 42220, Amoy 80002);
//      override with RESOLVER_ADDRESS, EAS_ADDRESS, SCHEMA_UID (empty values count as unset).
//      Optional KNOWN_ATTESTATION=projectId,fromTimestamp,toTimestamp,uid adds the lookup checks for a
//      real attestation recorded on the live chain (its period UID, and its slot-22 record unchanged by
//      the upgrade: none for a v1 unit; uid compared case-insensitively); it is refused without FORK_URL.
//      Optional MAX_IDS (default 200): how many watcher and project IDs the before/after comparison
//      covers; a warning is printed when IDs beyond the cap are skipped.
//   2. Local demo (no FORK_URL): deploys EAS, the v1 baseline (test fixture) behind a proxy and the
//      resolver on the in-process network, then runs the same flow. DEMO_BASE=v2 deploys the v2 release
//      fixture (contracts/test/EnergyRegistryV2Release.sol) instead, to rehearse a v2 -> v2.x upgrade.
//
// Flow (scripts/dry-run-sim.ts): before the upgrade, a throwaway watcher/project is created and one attestation is
// submitted through EAS under the running implementation (the "pre-upgrade attestation"); the v2 slots 22-26 are
// read raw; then the upgrade runs, the read-only checks run, and finally an end-to-end new attestation and a
// replacement of the pre-upgrade attestation go through EAS under the new implementation.
// The proxy may run v1 (first upgrade, or a re-upgrade after a rollback: the v2 slots left by the earlier v2
// period are expected back) or v2 (v2 -> v2.x: its live v2 state is expected unchanged).
//
// Do not pass --network: the script always runs on the in-process "default" network.
import hre from "hardhat";
import { getAddress } from "ethers";
import { readFileSync } from "node:fs";
import { maxIdsFromEnv, normalizeRuntime, parseKnownAttestation, remoteChainId, resolveForkStack, type DryRunStack } from "./dry-run-lib.js";
import { IMPLEMENTATION_SLOT, simulateUpgrade } from "./dry-run-sim.js";
import type { NetworkConnection } from "hardhat/types/network";

const MAX_IDS_TO_COMPARE = maxIdsFromEnv(process.env.MAX_IDS);
const SCHEMA =
  "uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI";

async function setUpLocalDemo(connection: NetworkConnection, base: "v1" | "v2"): Promise<DryRunStack> {
  // Local test accounts of the in-process network only (public Hardhat test keys, never real funds).
  const { ethers } = connection;
  const [deployer] = await ethers.getSigners();
  const schemaRegistry = await (await ethers.getContractFactory("SchemaRegistry")).deploy();
  const eas = await (await ethers.getContractFactory("EAS")).deploy(await schemaRegistry.getAddress());
  const Base = await ethers.getContractFactory(base === "v1" ? "EnergyRegistryV1" : "EnergyRegistryV2Release");
  const impl = await Base.deploy();
  const proxy = await (await ethers.getContractFactory("ERC1967Proxy")).deploy(
    await impl.getAddress(),
    Base.interface.encodeFunctionData("initialize", [deployer.address])
  );
  const proxyAddress = await proxy.getAddress();
  const resolver = await (await ethers.getContractFactory("EnergyAttestationResolver")).deploy(await eas.getAddress(), proxyAddress);
  const registry = await ethers.getContractAt("EnergyRegistry", proxyAddress);
  await registry.authorizeResolver(await resolver.getAddress());
  const schemaUID = await schemaRegistry.register.staticCall(SCHEMA, await resolver.getAddress(), true);
  await schemaRegistry.register(SCHEMA, await resolver.getAddress(), true);
  return { proxy: proxyAddress, resolver: await resolver.getAddress(), eas: await eas.getAddress(), schemaUID };
}

async function main() {
  const forkUrl = process.env.FORK_URL?.trim() || undefined;
  // Parse KNOWN_ATTESTATION up front so a malformed value fails before any work; it describes a real
  // attestation on the live chain, so it is meaningless (and refused) in the local demo.
  const knownRaw = process.env.KNOWN_ATTESTATION?.trim() || undefined;
  if (knownRaw && !forkUrl) {
    throw new Error("KNOWN_ATTESTATION refers to a real attestation on the live chain and needs FORK_URL; unset it for the local demo.");
  }
  const known = knownRaw ? parseKnownAttestation(knownRaw) : undefined;
  const demoBase = process.env.DEMO_BASE?.trim() || "v1";
  if (demoBase !== "v1" && demoBase !== "v2") throw new Error(`DEMO_BASE must be v1 or v2, got "${demoBase}"`);
  if (forkUrl && process.env.DEMO_BASE?.trim()) throw new Error("DEMO_BASE applies to the local demo only; unset it with FORK_URL (the fork runs what the chain runs).");
  const connection = forkUrl
    ? await hre.network.create({ network: "default", override: { forking: { url: forkUrl } } })
    : await hre.network.create("default");
  const { ethers, networkHelpers } = connection;
  const provider = ethers.provider;
  // Calls at the fork block itself count as "historical" and need a hardfork history Hardhat does not
  // ship for Polygon/Celo; mining one local block makes every later call run on local blocks.
  if (forkUrl) await networkHelpers.mine();

  // The in-process fork reports Hardhat's chain id (31337); the real one comes from FORK_URL.
  const chainId = forkUrl ? await remoteChainId(forkUrl) : (await provider.getNetwork()).chainId;
  const stack = forkUrl
    ? resolveForkStack(chainId, process.env, JSON.parse(readFileSync("deployment-addresses.json", "utf8")) as Record<string, Record<string, string>>)
    : await setUpLocalDemo(connection, demoBase);
  const proxyAddress = stack.proxy;
  console.log(`Mode            : ${forkUrl ? "fork of chain " + chainId + " (in memory)" : `local demo (in-process network, ${demoBase === "v1" ? "v1 baseline" : "v2 release fixture"} behind the proxy)`}`);
  console.log(`Registry proxy  : ${getAddress(proxyAddress)}`);
  console.log(`Resolver / EAS  : ${getAddress(stack.resolver)} / ${getAddress(stack.eas)}`);
  console.log(`Schema UID      : ${stack.schemaUID}`);

  for (const [label, address] of [["registry proxy", stack.proxy], ["resolver", stack.resolver], ["EAS", stack.eas]]) {
    if ((await provider.getCode(address)) === "0x") throw new Error(`No code at the ${label} address ${address} on chain ${chainId}.`);
  }

  const registry = await ethers.getContractAt("EnergyRegistry", proxyAddress);
  const owner: string = await registry.owner();
  const currentImpl = getAddress("0x" + (await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT)).slice(-40));
  console.log(`Owner           : ${owner}`);
  console.log(`Implementation  : ${currentImpl} (current)`);

  // The new implementation (this tree's EnergyRegistry): given (already deployed) or deployed on the in-memory network only.
  const V2 = await ethers.getContractFactory("EnergyRegistry");
  let newImpl = process.env.NEW_IMPLEMENTATION;
  if (newImpl === undefined) {
    newImpl = await (await V2.deploy()).getAddress();
    console.log(`New impl        : ${newImpl} (deployed in memory for the simulation only)`);
  } else {
    newImpl = getAddress(newImpl);
    console.log(`New impl        : ${newImpl} (given)`);
  }

  // Check the implementation: code present, UUPS UUID, and same runtime code as this source tree.
  const artifact = await hre.artifacts.readArtifact("EnergyRegistry");
  const onchain = await provider.getCode(newImpl);
  if (onchain === "0x") throw new Error(`No code at ${newImpl}`);
  const uuid = await (await ethers.getContractAt("EnergyRegistry", newImpl)).proxiableUUID();
  if (uuid !== IMPLEMENTATION_SLOT) throw new Error(`proxiableUUID mismatch: ${uuid}`);
  const refs = (artifact.immutableReferences ?? {}) as Record<string, Array<{ start: number; length: number }>>;
  const sameCode = normalizeRuntime(onchain, refs) === normalizeRuntime(artifact.deployedBytecode, refs);
  console.log(`Code check      : ${sameCode ? "runtime code matches contracts/EnergyRegistry.sol (immutables and metadata hash masked)" : "MISMATCH — do not use this implementation"}`);
  if (!sameCode) throw new Error(`${newImpl} is not the EnergyRegistry implementation of this source tree.`);

  // The transaction the owner must send. Nothing is signed or broadcast by this script.
  const data = registry.interface.encodeFunctionData("upgradeToAndCall", [newImpl, "0x"]);
  console.log("\n=== Transaction for the proxy owner (EOA or Safe) ===");
  console.log(JSON.stringify({ chainId: chainId.toString(), to: getAddress(proxyAddress), value: "0", data, operation: 0 }, null, 2));
  console.log(`Function        : upgradeToAndCall(address newImplementation, bytes data) with data = 0x`);
  console.log(`Selector        : ${data.slice(0, 10)}`);
  console.log("");

  const { checks } = await simulateUpgrade(connection, stack, {
    newImplementation: newImpl,
    data,
    maxIds: MAX_IDS_TO_COMPARE,
    known,
    log: (line) => (line.startsWith("WARNING") ? console.warn(line) : console.log(line)),
  });

  console.log("\n=== Post-upgrade checks (simulation) ===");
  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "ok" : "FAIL"}] ${label}`);
    if (!ok) process.exitCode = 1;
  }
  console.log("\nNothing was signed or broadcast. Send the transaction above from the owner (e.g. Safe Transaction Builder).");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
