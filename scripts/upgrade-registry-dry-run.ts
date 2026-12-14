// DRY RUN of the EnergyRegistry v2 upgrade. Prints the upgradeToAndCall calldata for the proxy owner
// (EOA or Safe) and simulates the upgrade on an in-process Hardhat network. It never uses a private
// key and never sends anything to a real network.
//
// Modes:
//   1. Fork (recommended before the real upgrade): FORK_URL is an RPC URL of the target chain. The
//      live chain is forked in memory (read-only RPC access), the owner is impersonated locally and
//      the upgrade + post-upgrade checks run on the fork only.
//        FORK_URL=https://polygon-bor-rpc.publicnode.com \
//        REGISTRY_ADDRESS=0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1 \
//        NEW_IMPLEMENTATION=0x...   # optional: the deployed v2 implementation to check and use
//        npx hardhat run scripts/upgrade-registry-dry-run.ts
//      Without NEW_IMPLEMENTATION, a v2 implementation is deployed on the fork only and the calldata
//      printed for it is illustrative (its address will differ from the real deployment).
//   2. Local demo (no FORK_URL): deploys the v1 baseline (test fixture) behind a proxy on the
//      in-process network, adds some state, then runs the same flow.
//
// Do not pass --network: the script always runs on the in-process "default" network.
import hre from "hardhat";
import { getAddress, keccak256, toBeHex, type Contract } from "ethers";
import type { NetworkConnection } from "hardhat/types/network";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const MAX_IDS_TO_COMPARE = 200n;

function slotToAddress(word: string): string {
  return getAddress("0x" + word.slice(-40));
}

/** Runtime bytecode with immutable values (UUPS __self) and the CBOR metadata hash zeroed. */
function normalizeRuntime(code: string, immutableReferences: Record<string, Array<{ start: number; length: number }>>): string {
  const bytes = Buffer.from(code.slice(2), "hex");
  for (const refs of Object.values(immutableReferences)) {
    for (const { start, length } of refs) bytes.fill(0, start, start + length);
  }
  const metadataLength = bytes.readUInt16BE(bytes.length - 2);
  bytes.fill(0, bytes.length - 2 - metadataLength, bytes.length - 2);
  return "0x" + bytes.toString("hex");
}

async function viewSnapshot(registry: Contract): Promise<string> {
  const nextWatcher: bigint = await registry.getNextWatcherId();
  const nextProject: bigint = await registry.getNextProjectId();
  const out: unknown[] = [await registry.owner(), await registry.pendingOwner(), await registry.getEnergyTypeAdmin(), nextWatcher, nextProject];
  for (let w = 1n; w < nextWatcher && w <= MAX_IDS_TO_COMPARE; w++) {
    out.push(
      (await registry.getWatcher(w)).toArray(),
      await registry.getWatcherProjects(w),
      await registry.getTotalGeneratedEnergyByWatcher(w),
      await registry.getTotalConsumedEnergyByWatcher(w)
    );
  }
  for (let p = 1n; p < nextProject && p <= MAX_IDS_TO_COMPARE; p++) {
    out.push(
      (await registry.getProject(p)).toArray(),
      await registry.getTotalGeneratedEnergy(p),
      await registry.getTotalConsumedEnergy(p),
      await registry.getProjectLastTimestamp(p),
      await registry.getProjectMetadataURI(p)
    );
  }
  for (let t = 0; t <= 255; t++) {
    const registered: boolean = await registry.isEnergyTypeRegistered(t);
    out.push(registered, registered ? await registry.getEnergyTypeName(t) : "");
  }
  return JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

async function setUpLocalDemo(connection: NetworkConnection): Promise<string> {
  // Local test accounts of the in-process network only (public Hardhat test keys, never real funds).
  const { ethers } = connection;
  const [deployer, watcher] = await ethers.getSigners();
  const V1 = await ethers.getContractFactory("EnergyRegistryV1");
  const v1 = await V1.deploy();
  const proxy = await (await ethers.getContractFactory("ERC1967Proxy")).deploy(
    await v1.getAddress(),
    V1.interface.encodeFunctionData("initialize", [deployer.address])
  );
  const registry = await ethers.getContractAt("EnergyRegistryV1", await proxy.getAddress());
  await registry.connect(watcher).registerWatcher("Demo watcher");
  await registry.connect(watcher).registerProject(1, "Demo project", 1);
  await registry.authorizeResolver(deployer.address);
  await registry.recordAttestation(keccak256("0x01"), 1, 1_704_067_200, 1_704_153_600, 12_345n, watcher.address, "", [12_345n]);
  return proxy.getAddress();
}

async function main() {
  const forkUrl = process.env.FORK_URL;
  const connection = forkUrl
    ? await hre.network.create({ network: "default", override: { forking: { url: forkUrl } } })
    : await hre.network.create("default");
  const { ethers, networkHelpers } = connection;
  const provider = ethers.provider;
  // Calls at the fork block itself count as "historical" and need a hardfork history Hardhat does not
  // ship for Polygon/Celo; mining one local block makes every later call run on local blocks.
  if (forkUrl) await networkHelpers.mine();

  const proxyAddress = forkUrl ? process.env.REGISTRY_ADDRESS : await setUpLocalDemo(connection);
  if (!proxyAddress) throw new Error("Set REGISTRY_ADDRESS (the registry proxy) when FORK_URL is set.");
  const chainId = (await provider.getNetwork()).chainId;
  console.log(`Mode            : ${forkUrl ? "fork of chain " + chainId + " (in memory)" : "local demo (in-process network)"}`);
  console.log(`Registry proxy  : ${getAddress(proxyAddress)}`);

  const registry = await ethers.getContractAt("EnergyRegistry", proxyAddress);
  const owner: string = await registry.owner();
  const currentImpl = slotToAddress(await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT));
  console.log(`Owner           : ${owner}`);
  console.log(`Implementation  : ${currentImpl} (current)`);

  // The v2 implementation: given (already deployed) or deployed on the in-memory network only.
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
  if (!sameCode) throw new Error(`${newImpl} is not the EnergyRegistry v2 implementation of this source tree.`);

  // The transaction the owner must send. Nothing is signed or broadcast by this script.
  const data = registry.interface.encodeFunctionData("upgradeToAndCall", [newImpl, "0x"]);
  console.log("\n=== Transaction for the proxy owner (EOA or Safe) ===");
  console.log(JSON.stringify({ chainId: chainId.toString(), to: getAddress(proxyAddress), value: "0", data, operation: 0 }, null, 2));
  console.log(`Function        : upgradeToAndCall(address newImplementation, bytes data) with data = 0x`);
  console.log(`Selector        : ${data.slice(0, 10)}`);

  // Simulate on the in-memory network: impersonate the owner (no key involved) and execute.
  const before = await viewSnapshot(registry as unknown as Contract);
  await networkHelpers.impersonateAccount(owner);
  await networkHelpers.setBalance(owner, 10n ** 20n);
  const ownerSigner = await ethers.getSigner(owner);
  const receipt = await (await ownerSigner.sendTransaction({ to: proxyAddress, data })).wait();
  console.log(`\nSimulated upgrade: status ${receipt!.status}, gas ${receipt!.gasUsed}`);

  // Post-upgrade checklist (all read-only calls; the same calls apply on the real chain).
  const after = await viewSnapshot(registry as unknown as Contract);
  const implAfter = slotToAddress(await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT));
  const checks: Array<[string, boolean]> = [
    ["implementation slot = new implementation", implAfter === newImpl],
    ["owner unchanged", (await registry.owner()) === owner],
    ["all watcher/project/energy-type views unchanged", before === after],
    ["isWatcherSuspended(1) = false", (await registry.isWatcherSuspended(1)) === false],
    ["getPendingEnergyTypeAdmin() = 0x0", (await registry.getPendingEnergyTypeAdmin()) === ethers.ZeroAddress],
    ["getPendingWatcherOwner(1) = 0x0", (await registry.getPendingWatcherOwner(1)) === ethers.ZeroAddress],
    ["hasAttestationRecord(0x0) = false (new v2 view reachable)", (await registry.hasAttestationRecord(toBeHex(0, 32))) === false],
    ["UPGRADE_INTERFACE_VERSION() = 5.0.0", (await registry.UPGRADE_INTERFACE_VERSION()) === "5.0.0"],
  ];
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
