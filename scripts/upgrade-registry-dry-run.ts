// DRY RUN of the EnergyRegistry v2 upgrade. Prints the upgradeToAndCall calldata for the proxy owner
// (EOA or Safe) and simulates the upgrade on an in-process Hardhat network. It never uses a private
// key and never sends anything to a real network.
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
//      Optional KNOWN_ATTESTATION=projectId,fromTimestamp,toTimestamp,uid adds the v1-lookup checks
//      for a real attestation recorded on the live chain (uid compared case-insensitively); it is
//      refused without FORK_URL.
//      Optional MAX_IDS (default 200): how many watcher and project IDs the before/after comparison
//      covers; a warning is printed when IDs beyond the cap are skipped.
//   2. Local demo (no FORK_URL): deploys EAS, the v1 baseline (test fixture) behind a proxy and the
//      resolver on the in-process network, then runs the same flow.
//
// Flow: before the upgrade, a throwaway watcher/project is created and one attestation is submitted
// through EAS under v1 (the "known v1 attestation"); then the upgrade runs, the read-only checks run,
// and finally an end-to-end new attestation and a replacement of the v1 attestation go through EAS
// under v2.
//
// Do not pass --network: the script always runs on the in-process "default" network.
import hre from "hardhat";
import { AbiCoder, Wallet, getAddress, id, toBeHex, zeroPadValue, type Contract } from "ethers";
import { readFileSync } from "node:fs";
import { maxIdsFromEnv, parseKnownAttestation, remoteChainId, resolveForkStack, sameBytes32, type DryRunStack } from "./dry-run-lib.js";
import type { NetworkConnection } from "hardhat/types/network";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const MAX_IDS_TO_COMPARE = maxIdsFromEnv(process.env.MAX_IDS);
const SCHEMA =
  "uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI";

type Stack = DryRunStack;

function encodeReport(projectId: bigint, fromTimestamp: bigint, readings: bigint[], intervalMinutes: number): string {
  return AbiCoder.defaultAbiCoder().encode(
    ["uint64", "uint32", "uint32", "uint256[]", "uint64", "string", "string"],
    [projectId, readings.length, intervalMinutes, readings, fromTimestamp, "dry-run", ""]
  );
}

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

async function setUpLocalDemo(connection: NetworkConnection): Promise<Stack> {
  // Local test accounts of the in-process network only (public Hardhat test keys, never real funds).
  const { ethers } = connection;
  const [deployer] = await ethers.getSigners();
  const schemaRegistry = await (await ethers.getContractFactory("SchemaRegistry")).deploy();
  const eas = await (await ethers.getContractFactory("EAS")).deploy(await schemaRegistry.getAddress());
  const V1 = await ethers.getContractFactory("EnergyRegistryV1");
  const v1 = await V1.deploy();
  const proxy = await (await ethers.getContractFactory("ERC1967Proxy")).deploy(
    await v1.getAddress(),
    V1.interface.encodeFunctionData("initialize", [deployer.address])
  );
  const proxyAddress = await proxy.getAddress();
  const resolver = await (await ethers.getContractFactory("EnergyAttestationResolver")).deploy(await eas.getAddress(), proxyAddress);
  const registry = await ethers.getContractAt("EnergyRegistryV1", proxyAddress);
  await registry.authorizeResolver(await resolver.getAddress());
  const schemaUID = await schemaRegistry.register.staticCall(SCHEMA, await resolver.getAddress(), true);
  await schemaRegistry.register(SCHEMA, await resolver.getAddress(), true);
  return { proxy: proxyAddress, resolver: await resolver.getAddress(), eas: await eas.getAddress(), schemaUID };
}

/** Submits one attestation through EAS from the impersonated test account and returns its UID. */
async function attestThroughEas(
  connection: NetworkConnection,
  stack: Stack,
  from: string,
  projectId: bigint,
  fromTimestamp: bigint,
  readings: bigint[],
  refUID: string
): Promise<string> {
  const { ethers } = connection;
  const eas = await ethers.getContractAt("EAS", stack.eas);
  const signer = await ethers.getSigner(from);
  const request = {
    schema: stack.schemaUID,
    data: {
      recipient: ethers.ZeroAddress,
      expirationTime: 0n,
      revocable: true,
      refUID,
      data: encodeReport(projectId, fromTimestamp, readings, 60),
      value: 0n,
    },
  };
  const receipt = await (await eas.connect(signer).attest(request)).wait();
  for (const log of receipt!.logs) {
    if (log.address.toLowerCase() !== stack.eas.toLowerCase()) continue;
    const parsed = eas.interface.parseLog(log);
    if (parsed?.name === "Attested") return parsed.args.uid as string;
  }
  throw new Error("Attested event not found");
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
    : await setUpLocalDemo(connection);
  const proxyAddress = stack.proxy;
  console.log(`Mode            : ${forkUrl ? "fork of chain " + chainId + " (in memory)" : "local demo (in-process network)"}`);
  console.log(`Registry proxy  : ${getAddress(proxyAddress)}`);
  console.log(`Resolver / EAS  : ${getAddress(stack.resolver)} / ${getAddress(stack.eas)}`);
  console.log(`Schema UID      : ${stack.schemaUID}`);

  for (const [label, address] of [["registry proxy", stack.proxy], ["resolver", stack.resolver], ["EAS", stack.eas]]) {
    if ((await provider.getCode(address)) === "0x") throw new Error(`No code at the ${label} address ${address} on chain ${chainId}.`);
  }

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

  // Known v1 attestation, created on the in-memory network before the upgrade: a throwaway account
  // (impersonated, no key) registers a watcher and a project and attests once through EAS under v1.
  const tester = Wallet.createRandom().address;
  await networkHelpers.impersonateAccount(tester);
  await networkHelpers.setBalance(tester, 10n ** 20n);
  const testerSigner = await ethers.getSigner(tester);
  const testWatcher: bigint = await registry.getNextWatcherId();
  const testProject: bigint = await registry.getNextProjectId();
  await (await registry.connect(testerSigner).registerWatcher("Dry-run watcher")).wait();
  await (await registry.connect(testerSigner).registerProject(testWatcher, "Dry-run project", 1)).wait();
  await (await registry.connect(testerSigner).addAttester(testProject, tester)).wait();
  const latest = BigInt((await provider.getBlock("latest"))!.timestamp);
  const v1From = latest - (latest % 3600n) - 2n * 3600n;
  const v1To = v1From + 3600n;
  const v1Uid = await attestThroughEas(connection, stack, tester, testProject, v1From, [1_000n], ethers.ZeroHash);
  console.log(`\nKnown v1 attestation (simulation): project ${testProject} [${v1From}, ${v1To}) 1000 Wh, uid ${v1Uid}`);

  // Simulate the upgrade: impersonate the owner (no key involved) and execute.
  const watcherCount: bigint = (await registry.getNextWatcherId()) - 1n;
  const projectCount: bigint = (await registry.getNextProjectId()) - 1n;
  const capHit = watcherCount > MAX_IDS_TO_COMPARE || projectCount > MAX_IDS_TO_COMPARE;
  if (capHit) {
    console.warn(
      `\nWARNING: ${watcherCount} watchers / ${projectCount} projects exist but only IDs 1-${MAX_IDS_TO_COMPARE} are compared. ` +
        `IDs above ${MAX_IDS_TO_COMPARE} are SKIPPED; rerun with MAX_IDS=${watcherCount > projectCount ? watcherCount : projectCount} to cover all.`
    );
  }
  const before = await viewSnapshot(registry as unknown as Contract);
  await networkHelpers.impersonateAccount(owner);
  await networkHelpers.setBalance(owner, 10n ** 20n);
  const ownerSigner = await ethers.getSigner(owner);
  const receipt = await (await ownerSigner.sendTransaction({ to: proxyAddress, data })).wait();
  console.log(`\nSimulated upgrade: status ${receipt!.status}, gas ${receipt!.gasUsed}`);
  const upgradedTopic = id("Upgraded(address)");
  const upgradedEvents = receipt!.logs.filter((log) => sameBytes32(log.address, proxyAddress) && log.topics[0] === upgradedTopic);

  // Post-upgrade checklist: read-only calls (section 4 of docs/UPGRADE-v2.md); the same calls apply
  // on the real chain.
  const after = await viewSnapshot(registry as unknown as Contract);
  const implAfter = slotToAddress(await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT));
  const nextProject: bigint = await registry.getNextProjectId();
  let contextMatches = true;
  for (let p = 1n; p < nextProject && p <= MAX_IDS_TO_COMPARE; p++) {
    const project = await registry.getProject(p);
    const [registered, watcherId, energyType] = await registry.getProjectContext(p);
    contextMatches &&= registered === project.registered && watcherId === project.watcherId && energyType === project.energyType;
  }
  const checks: Array<[string, boolean]> = [
    ["implementation slot = new implementation", implAfter === newImpl],
    [
      "proxy emitted Upgraded(newImplementation) once",
      upgradedEvents.length === 1 && sameBytes32(upgradedEvents[0].topics[1], zeroPadValue(newImpl, 32)),
    ],
    ["owner unchanged", (await registry.owner()) === owner],
    [
      `all watcher/project/energy-type views unchanged (incl. pendingOwner, energy type admin; watcher/project IDs 1-${MAX_IDS_TO_COMPARE}${capHit ? ", SOME IDS SKIPPED" : ""})`,
      before === after,
    ],
    ["isAuthorizedResolver(resolver) = true", (await registry.isAuthorizedResolver(stack.resolver)) === true],
    ["known v1 attestation: getAttestedPeriodUID(project, from, to) = uid", sameBytes32(await registry.getAttestedPeriodUID(testProject, v1From, v1To), v1Uid)],
    ["known v1 attestation: hasAttestationRecord(uid) = false", (await registry.hasAttestationRecord(v1Uid)) === false],
    [`getProjectContext(p) matches getProject(p) for project IDs 1-${MAX_IDS_TO_COMPARE}${capHit ? " (SOME IDS SKIPPED)" : ""}`, contextMatches],
    ["isWatcherSuspended(1) = false", (await registry.isWatcherSuspended(1)) === false],
    ["getPendingEnergyTypeAdmin() = 0x0", (await registry.getPendingEnergyTypeAdmin()) === ethers.ZeroAddress],
    ["getPendingWatcherOwner(1) = 0x0", (await registry.getPendingWatcherOwner(1)) === ethers.ZeroAddress],
    ["hasAttestationRecord(0x0) = false", (await registry.hasAttestationRecord(toBeHex(0, 32))) === false],
    ["UPGRADE_INTERFACE_VERSION() = 5.0.0", (await registry.UPGRADE_INTERFACE_VERSION()) === "5.0.0"],
  ];
  if (known) {
    const k = known;
    checks.push(
      [
        `KNOWN_ATTESTATION: getAttestedPeriodUID(${k.projectId}, ${k.fromTimestamp}, ${k.toTimestamp}) = ${k.uid}`,
        sameBytes32(await registry.getAttestedPeriodUID(k.projectId, k.fromTimestamp, k.toTimestamp), k.uid),
      ],
      ["KNOWN_ATTESTATION: hasAttestationRecord(uid) = false", (await registry.hasAttestationRecord(k.uid)) === false]
    );
  }

  // End to end through EAS under v2 (simulation only): a new attestation, then a replacement of the
  // v1 attestation. Not part of the read-only checklist on the real chain.
  const v2Uid = await attestThroughEas(connection, stack, tester, testProject, v1To, [2_000n], ethers.ZeroHash);
  const [v2RecordTo, v2RecordWh] = await registry.getAttestationRecord(v2Uid);
  const replUid = await attestThroughEas(connection, stack, tester, testProject, v1From, [1_500n], v1Uid);
  const [replTo, replWh] = await registry.getAttestationRecord(replUid);
  checks.push(
    ["e2e: new attestation through EAS stores its record (to, 2000 Wh)", v2RecordTo === v1To + 3600n && v2RecordWh === 2_000n],
    ["e2e: replacing the v1 attestation through EAS re-points the period and stores (to, 1500 Wh)", (await registry.getAttestedPeriodUID(testProject, v1From, v1To)) === replUid && replTo === v1To && replWh === 1_500n],
    ["e2e: getReplacementUID(v1 uid) = replacement uid", (await registry.getReplacementUID(v1Uid)) === replUid],
    ["e2e: project total = 1500 + 2000 Wh", (await registry.getTotalGeneratedEnergy(testProject)) === 3_500n],
    ["e2e: project chain tip = end of the v2 attestation", (await registry.getProjectLastTimestamp(testProject)) === v1To + 3600n]
  );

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
