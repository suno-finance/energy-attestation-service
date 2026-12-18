// READ-ONLY pre-upgrade snapshot and post-upgrade verification of a registry proxy on a real chain
// (docs/UPGRADE-v2.md §3 steps 1 and 6, and §4). No signer, no private key: it only reads through RPC_URL.
//
//   MODE=snapshot RPC_URL=<rpc> [REGISTRY_ADDRESS=0x...] [RESOLVER_ADDRESS=0x...] [SNAPSHOT_FILE=path] \
//     [PROBE_ADDRESSES=0xA,0xB] [PROBE_FROM_BLOCK=<proxy deployment block>] [RECORDS_FROM_BLOCK=<same>] [BLOCK=<n>] \
//     npx hardhat run scripts/registry-v2-snapshot.ts
//   MODE=verify   RPC_URL=<rpc> SNAPSHOT_FILE=path [NEW_IMPLEMENTATION=0x...] [KNOWN_ATTESTATION=p,from,to,uid] [BLOCK=<n>] \
//     npx hardhat run scripts/registry-v2-snapshot.ts
//
// - Do not pass --network: the in-process Hardhat network is only used to run the script; every chain read
//   goes to RPC_URL. No PRIVATE_KEY_* configuration variable is read.
// - REGISTRY_ADDRESS and RESOLVER_ADDRESS default to deployment-addresses.json for the RPC's chain id
//   (Polygon 137, Celo 42220, Amoy 80002); empty values count as unset.
// - PROBE_ADDRESSES (snapshot only, optional): addresses whose isWatcherAttester / isProjectAttester rights
//   are recorded for every watcher and project (attester sets have no enumeration view); verify reuses them.
//   PROBE_FROM_BLOCK adds every address ever named by AttesterAdded / WatcherAttesterAdded since that block.
//   With no probes, attester rights are NOT recorded or compared (a warning is printed).
// - RECORDS_FROM_BLOCK (snapshot only; defaults to PROBE_FROM_BLOCK): scans EnergyAttested / EnergyReplaced from
//   that block to the snapshot block and records slot 22 (the per-UID v2 record, read raw: v1 proxies have no
//   view) for every UID they name, so verify knows the record of every older UID the window replaces and checks
//   that no scanned record changed. Needed for a re-upgrade after a rollback and for v2 -> v2.x; use the proxy's
//   deployment block. Without it a warning is printed.
// - LOG_CHUNK (default 2000, integer >= 1): block range of each eth_getLogs call.
// - CONFIRMATIONS (default 32, integer >= 0): both modes read at latest block - CONFIRMATIONS, so a reorg of
//   the newest blocks cannot change the pinned block. BLOCK (integer >= 0, <= latest) replaces that rule and
//   pins the read block exactly (e.g. a second-RPC snapshot of the first one's block, then compare the two
//   files' values). CONCURRENCY (default 8, integer >= 1): parallel eth_calls.
//   Reads are pinned to that block: if the RPC prunes state older than ~128 blocks (about 4 min on Polygon,
//   about 2 min on Celo), a large registry may need an archive RPC.
// - snapshot: reads every value the §4 checklist compares (owner, pending owner, energy type admin, next ids,
//   isAuthorizedResolver, every watcher, every project, energy types 0-255) at the pinned block, plus the
//   EIP-1967 implementation slot (the running implementation: the ROLLBACK TARGET) and whether its code is the
//   v1 baseline, this tree's EnergyRegistry or the v2 release fixture (contracts/test/EnergyRegistryV2Release.sol),
//   the raw v2 slots 22-26 (eth_getStorageAt: the words themselves, and the slot-23/24 entries of every
//   watcher and slot-26 entries of every project, and with RECORDS_FROM_BLOCK slot 22 of every scanned UID; v1
//   has no views for them) and whether the proxy answers the v2 views (meta.registryVersion), and writes it to SNAPSHOT_FILE (default
//   registry-snapshot-<chainId>-<block>.json, git-ignored). Keep that file with the upgrade record.
// - verify: re-reads the same values at the pinned block, replays the registry events logged since the
//   snapshot block onto the snapshot (the expected state; the v2-only state starts from the raw slots, and
//   events before the Upgraded follow v1 or v2 rules per meta.registryVersion, so a v2 -> v2.x upgrade and a
//   re-upgrade after a rollback verify too), checking each event against the state it applies to,
//   and compares every recorded field. An event that does not fit the expected state fails the run. With the
//   snapshot's slot-22 scan it also checks every scanned UID's record unchanged and each older UID the window
//   replaces against its record. Not compared: attester rights of non-probe addresses, resolvers other than the
//   snapshot's, attestation storage that no event of the window wrote and the scan did not cover (apart from
//   KNOWN_ATTESTATION), and who sent each transaction (see replayEvents in
//   registry-snapshot-lib.ts). Then the v2 checks: implementation changed, exactly one
//   Upgraded (to it) and no Initialized since the snapshot, the resolver authorized at the upgrade block,
//   pending admin / pending watcher owners / suspensions / pending project transfers as the snapshot's raw slots
//   plus the v2 events say, new
//   views answer, getProjectContext matches getProject, replacement links / period starts / periods / v2 records
//   (and their absence) match the window's EnergyAttested and EnergyReplaced events, new implementation code = contracts/EnergyRegistry.sol
//   of the checked-out commit, optional NEW_IMPLEMENTATION and KNOWN_ATTESTATION.
// Exit codes: 0 = pass (snapshot written / all checks passed); 1 = a check failed; 2 = usage, configuration
// or RPC error (nothing was verified).
import hre from "hardhat";
import { readFileSync, writeFileSync } from "node:fs";
import { Interface, JsonRpcProvider, type InterfaceAbi } from "ethers";
import { NETWORK_BY_CHAIN_ID, parseKnownAttestation, remoteChainId } from "./dry-run-lib.js";
import {
  EXIT,
  classifyImplementation,
  readBlock,
  DEFAULTS,
  attesterAddedTopics,
  attesterAddresses,
  intFromEnv,
  readRegistryState,
  registryLogs,
  uniqueAddresses,
  verifyAgainstSnapshot,
  type CodeCandidate,
  type Snapshot,
} from "./registry-snapshot-lib.js";

class UsageError extends Error {}

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const V1_LABEL = "v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)";
const V2_LABEL = "v2 (contracts/EnergyRegistry.sol of this commit)";
const RELEASE_LABEL = "v2 release (contracts/test/EnergyRegistryV2Release.sol)";

/** Label of the implementation's code; the current tree is tried before the v2 release fixture (they match while the tree is the release). */
async function implementationKind(provider: JsonRpcProvider, implementation: string): Promise<string> {
  const names = ["EnergyRegistryV1", "EnergyRegistry", "EnergyRegistryV2Release"];
  const labels = [V1_LABEL, V2_LABEL, RELEASE_LABEL];
  const artifacts = await Promise.all(names.map((name) => hre.artifacts.readArtifact(name)));
  return classifyImplementation(
    await provider.getCode(implementation),
    artifacts.map((a, i) => ({ label: labels[i], deployedBytecode: a.deployedBytecode, immutableReferences: a.immutableReferences as CodeCandidate["immutableReferences"] }))
  );
}

async function main(): Promise<number> {
  const mode = env("MODE");
  const rpcUrl = env("RPC_URL");
  if (mode !== "snapshot" && mode !== "verify") throw new UsageError("Set MODE=snapshot or MODE=verify.");
  if (!rpcUrl) throw new UsageError("Set RPC_URL (read-only RPC endpoint of the target chain).");
  let confirmations: number, concurrency: number, logChunk: number;
  try {
    confirmations = intFromEnv("CONFIRMATIONS", env("CONFIRMATIONS"), DEFAULTS.CONFIRMATIONS, 0);
    concurrency = intFromEnv("CONCURRENCY", env("CONCURRENCY"), DEFAULTS.CONCURRENCY, 1);
    logChunk = intFromEnv("LOG_CHUNK", env("LOG_CHUNK"), DEFAULTS.LOG_CHUNK, 1);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const chainId = await remoteChainId(rpcUrl, undefined, "RPC_URL");
  let blockRule = "";
  const pinnedBlock = async () => {
    const latest = await provider.getBlockNumber();
    try {
      const { block, pinned } = readBlock(latest, confirmations, env("BLOCK"));
      blockRule = pinned ? `BLOCK pinned; latest ${latest}` : `latest - ${confirmations} confirmations`;
      return block;
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
  };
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
    const block = await pinnedBlock();
    let probes = uniqueAddresses((env("PROBE_ADDRESSES") ?? "").split(",").map((a) => a.trim()).filter((a) => a !== ""));
    const probeFrom = env("PROBE_FROM_BLOCK");
    if (probeFrom !== undefined) {
      let from: number;
      try {
        from = intFromEnv("PROBE_FROM_BLOCK", probeFrom, 0, 0);
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
      const logs = await registryLogs(provider, proxy, from, block, logChunk, attesterAddedTopics(new Interface(abi)));
      const derived = attesterAddresses(new Interface(abi), logs);
      console.log(`PROBE_FROM_BLOCK=${from}: ${derived.length} address(es) ever added as attesters`);
      probes = uniqueAddresses([...probes, ...derived]);
    }
    if (probes.length === 0) {
      console.log("WARNING: no probe addresses: attester rights will NOT be recorded or compared (set PROBE_ADDRESSES or PROBE_FROM_BLOCK).");
    }
    const recordsFromRaw = env("RECORDS_FROM_BLOCK") ?? probeFrom;
    let recordsFromBlock: number | undefined;
    if (recordsFromRaw !== undefined) {
      try {
        recordsFromBlock = intFromEnv("RECORDS_FROM_BLOCK", recordsFromRaw, 0, 0);
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
      if (recordsFromBlock > block) throw new UsageError(`RECORDS_FROM_BLOCK=${recordsFromBlock} is after the snapshot block ${block}.`);
    }
    const snapshot = await readRegistryState(provider, abi, proxy, [resolver], block, probes, concurrency, { recordsFromBlock, logChunk });
    const kind = await implementationKind(provider, snapshot.meta.implementation);
    const file = env("SNAPSHOT_FILE") ?? `registry-snapshot-${chainId}-${block}.json`;
    writeFileSync(file, JSON.stringify({ ...snapshot, meta: { ...snapshot.meta, implementationCode: kind } }, null, 2) + "\n");
    console.log(`Chain ${chainId}, block ${block} (${blockRule}), proxy ${snapshot.meta.proxy}`);
    console.log(`Implementation (EIP-1967 slot) = ROLLBACK TARGET: ${snapshot.meta.implementation} — code: ${kind}`);
    console.log(`Registry version (answers the v2 views): ${snapshot.meta.registryVersion}`);
    const raw = snapshot.storage!;
    const rawSet = [
      ...Object.keys(raw.suspended).map((w) => `watcher ${w} suspended (slot 23)`),
      ...Object.entries(raw.pendingWatcherOwner).map(([w, a]) => `watcher ${w} pending owner ${a} (slot 24)`),
      ...(raw.pendingEnergyTypeAdmin !== "0x0000000000000000000000000000000000000000" ? [`pending energy type admin ${raw.pendingEnergyTypeAdmin} (slot 25)`] : []),
      ...Object.entries(raw.pendingProjectTransfer).map(([p, t]) => `project ${p} pending transfer ${t.fromWatcherId} -> ${t.toWatcherId} by ${t.proposer} (slot 26)`),
    ];
    console.log(`Raw v2 slots 23-26 set: ${rawSet.length ? rawSet.join("; ") : "none"}`);
    if (raw.records) {
      const withRecord = Object.values(raw.records).filter((r) => r.toTimestamp !== "0").length;
      console.log(`Slot 22 (RECORDS_FROM_BLOCK=${raw.recordsFromBlock}): ${Object.keys(raw.records).length} UID(s) named by EnergyAttested / EnergyReplaced, ${withRecord} with a v2 record`);
    } else {
      console.log("WARNING: no slot-22 scan (set RECORDS_FROM_BLOCK or PROBE_FROM_BLOCK to the proxy deployment block): verify cannot tell the record of an older UID the window replaces; required on a v2 proxy and before a re-upgrade.");
    }
    if (rawSet.length && snapshot.meta.registryVersion === "v1") {
      console.log("WARNING: v1 proxy with v2 slots set (left by an earlier v2 period): they apply again after a re-upgrade; see docs/UPGRADE-v2.md section 5.");
    }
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
  const block = await pinnedBlock();
  const { logs, replay, mismatches, checks, after } = await verifyAgainstSnapshot(provider, abi, before, block, {
    logChunk,
    concurrency,
    newImplementation: env("NEW_IMPLEMENTATION"),
    knownAttestation: known ? parseKnownAttestation(known) : undefined,
  });
  if (after.meta.implementation !== before.meta.implementation) {
    const kind = await implementationKind(provider, after.meta.implementation);
    checks.push([`implementation code is ${V2_LABEL} (found: ${kind})`, kind === V2_LABEL]);
  }
  console.log(
    `Chain ${chainId}: snapshot block ${before.meta.blockNumber} (${before.meta.registryVersion ?? "v1"}) -> verify block ${block} (${blockRule}), ` +
      `${logs.length} registry logs replayed (${replay.applied} applied)`
  );
  for (const mismatch of mismatches) console.log(`  MISMATCH ${mismatch}`);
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
