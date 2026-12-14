// READ-ONLY pre-upgrade snapshot and post-upgrade verification of a registry proxy on a real chain
// (docs/UPGRADE-v2.md §3 steps 1 and 6, and §4). No signer, no private key: it only reads through RPC_URL.
//
//   MODE=snapshot RPC_URL=<rpc> [REGISTRY_ADDRESS=0x...] [RESOLVER_ADDRESS=0x...] [SNAPSHOT_FILE=path] \
//     [PROBE_ADDRESSES=0xA,0xB] \
//     npx hardhat run scripts/registry-v2-snapshot.ts
//   MODE=verify   RPC_URL=<rpc> SNAPSHOT_FILE=path [NEW_IMPLEMENTATION=0x...] [KNOWN_ATTESTATION=p,from,to,uid] \
//     npx hardhat run scripts/registry-v2-snapshot.ts
//
// - Do not pass --network: the in-process Hardhat network is only used to run the script; every chain read
//   goes to RPC_URL. No PRIVATE_KEY_* configuration variable is read.
// - REGISTRY_ADDRESS and RESOLVER_ADDRESS default to deployment-addresses.json for the RPC's chain id
//   (Polygon 137, Celo 42220, Amoy 80002); empty values count as unset.
// - PROBE_ADDRESSES (snapshot only, optional): addresses whose isWatcherAttester / isProjectAttester rights
//   are recorded for every watcher and project (attester sets have no enumeration view); verify reuses them.
// - LOG_CHUNK (verify only, default 2000): block range of each eth_getLogs call.
// - snapshot: reads every value the §4 checklist compares (owner, pending owner, energy type admin, next ids,
//   isAuthorizedResolver, every watcher, every project, energy types 0-255) at the latest block, plus the
//   EIP-1967 implementation slot (the v1 implementation: the ROLLBACK TARGET) and whether its code is the v1
//   baseline of this repository, and writes it to SNAPSHOT_FILE (default
//   registry-snapshot-<chainId>-<block>.json). Keep that file with the upgrade record.
// - verify: re-reads the same values at the latest block and compares them. Keys changed by registry events
//   between the two blocks (normal activity) are listed as skipped, not compared; any other difference fails.
//   It also runs the v2-only checks (implementation changed and announced by Upgraded, new views answer,
//   getProjectContext matches getProject, new implementation code = contracts/EnergyRegistry.sol of the checked-out
//   commit, optional NEW_IMPLEMENTATION and KNOWN_ATTESTATION).
// Exit codes: 0 = pass (snapshot written / all checks passed); 1 = a check failed; 2 = usage, configuration
// or RPC error (nothing was verified).
import hre from "hardhat";
import { readFileSync, writeFileSync } from "node:fs";
import { Interface, JsonRpcProvider, type InterfaceAbi } from "ethers";
import { NETWORK_BY_CHAIN_ID, parseKnownAttestation, remoteChainId } from "./dry-run-lib.js";
import {
  EXIT,
  classifyImplementation,
  compareSnapshots,
  dirtyKeys,
  readRegistryState,
  registryLogs,
  v2Checks,
  type CodeCandidate,
  type Snapshot,
} from "./registry-snapshot-lib.js";

class UsageError extends Error {}

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const V1_LABEL = "v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)";
const V2_LABEL = "v2 (contracts/EnergyRegistry.sol of this commit)";

async function implementationKind(provider: JsonRpcProvider, implementation: string): Promise<string> {
  const [v1, v2] = await Promise.all([hre.artifacts.readArtifact("EnergyRegistryV1"), hre.artifacts.readArtifact("EnergyRegistry")]);
  return classifyImplementation(await provider.getCode(implementation), [
    { label: V1_LABEL, deployedBytecode: v1.deployedBytecode, immutableReferences: v1.immutableReferences as CodeCandidate["immutableReferences"] },
    { label: V2_LABEL, deployedBytecode: v2.deployedBytecode, immutableReferences: v2.immutableReferences as CodeCandidate["immutableReferences"] },
  ]);
}

async function main(): Promise<number> {
  const mode = env("MODE");
  const rpcUrl = env("RPC_URL");
  if (mode !== "snapshot" && mode !== "verify") throw new UsageError("Set MODE=snapshot or MODE=verify.");
  if (!rpcUrl) throw new UsageError("Set RPC_URL (read-only RPC endpoint of the target chain).");
  const chainId = await remoteChainId(rpcUrl);
  const provider = new JsonRpcProvider(rpcUrl, Number(chainId), { staticNetwork: true });
  const abi = JSON.parse(readFileSync("abi/EnergyRegistry.json", "utf8")) as InterfaceAbi;
  const deployments = JSON.parse(readFileSync("deployment-addresses.json", "utf8")) as Record<string, Record<string, string>>;

  if (mode === "snapshot") {
    const known = deployments[NETWORK_BY_CHAIN_ID[chainId.toString()] ?? ""] ?? {};
    const proxy = env("REGISTRY_ADDRESS") ?? known.registry;
    const resolver = env("RESOLVER_ADDRESS") ?? known.resolver;
    if (!proxy || !resolver) {
      throw new UsageError(`Chain ${chainId} is not in deployment-addresses.json: set REGISTRY_ADDRESS and RESOLVER_ADDRESS.`);
    }
    const probes = (env("PROBE_ADDRESSES") ?? "").split(",").map((a) => a.trim()).filter((a) => a !== "");
    const block = await provider.getBlockNumber();
    const snapshot = await readRegistryState(provider, abi, proxy, [resolver], block, probes);
    const kind = await implementationKind(provider, snapshot.meta.implementation);
    const file = env("SNAPSHOT_FILE") ?? `registry-snapshot-${chainId}-${block}.json`;
    writeFileSync(file, JSON.stringify({ ...snapshot, meta: { ...snapshot.meta, implementationCode: kind } }, null, 2) + "\n");
    console.log(`Chain ${chainId}, block ${block}, proxy ${snapshot.meta.proxy}`);
    console.log(`Implementation (EIP-1967 slot) = ROLLBACK TARGET: ${snapshot.meta.implementation} — code: ${kind}`);
    console.log(`Watchers ${BigInt(snapshot.values.nextWatcherId as string) - 1n}, projects ${BigInt(snapshot.values.nextProjectId as string) - 1n}`);
    console.log(`Pending registry owner: ${snapshot.values.pendingOwner} (0x0 = none; a pending proposal survives the upgrade)`);
    console.log(`Snapshot written to ${file}`);
    return EXIT.PASS;
  }

  const file = env("SNAPSHOT_FILE");
  if (!file) throw new UsageError("Set SNAPSHOT_FILE to the file written by MODE=snapshot.");
  const before = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  if (before.meta.chainId !== chainId.toString()) {
    throw new UsageError(`Snapshot is from chain ${before.meta.chainId}, RPC_URL is chain ${chainId}.`);
  }
  const known = env("KNOWN_ATTESTATION");
  const block = await provider.getBlockNumber();
  const after = await readRegistryState(provider, abi, before.meta.proxy, before.meta.resolvers, block, before.meta.probes ?? []);
  const iface = new Interface(abi);
  const logs = await registryLogs(provider, before.meta.proxy, before.meta.blockNumber + 1, block, Number(env("LOG_CHUNK") ?? 2000));
  const projectWatcher = (p: string) => (before.values[`project:${p}`] as { watcherId?: string } | undefined)?.watcherId;
  const dirty = dirtyKeys(iface, logs, projectWatcher);
  const comparison = compareSnapshots(before, after, dirty.keys);
  const upgradedTo = logs
    .map((log) => iface.parseLog(log))
    .filter((parsed) => parsed?.name === "Upgraded")
    .map((parsed) => parsed!.args.implementation as string);
  const checks = await v2Checks(provider, abi, before, after, upgradedTo, {
    newImplementation: env("NEW_IMPLEMENTATION"),
    knownAttestation: known ? parseKnownAttestation(known) : undefined,
  });
  const kind = await implementationKind(provider, after.meta.implementation);
  checks.push([`implementation code is ${V2_LABEL} (found: ${kind})`, kind === V2_LABEL]);
  checks.unshift(
    [`no unrecognised registry events in blocks ${before.meta.blockNumber + 1}-${block}${dirty.unknown.length ? ": " + dirty.unknown.join(", ") : ""}`, dirty.unknown.length === 0],
    [`every snapshot value not touched by a registry event is unchanged (${comparison.mismatches.length} mismatches)`, comparison.mismatches.length === 0]
  );
  console.log(`Chain ${chainId}: snapshot block ${before.meta.blockNumber} -> verify block ${block}, ${logs.length} registry logs in between`);
  if (comparison.skipped.length > 0) {
    console.log(`Skipped (changed by registry events in between, expected activity): ${comparison.skipped.join(", ")}`);
  }
  for (const mismatch of comparison.mismatches) console.log(`  MISMATCH ${mismatch}`);
  let failed = false;
  for (const [label, ok] of checks) {
    console.log(`  [${ok ? "ok" : "FAIL"}] ${label}`);
    failed ||= !ok;
  }
  return failed ? EXIT.CHECK_FAILED : EXIT.PASS;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof UsageError ? `Usage error: ${error.message}` : error);
    process.exitCode = EXIT.USAGE_OR_RPC_ERROR;
  });
