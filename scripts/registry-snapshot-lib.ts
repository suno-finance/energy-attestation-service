// Read-only snapshot and verification of a registry proxy around the v2 upgrade (docs/UPGRADE-v2.md §3-§4).
// Used by scripts/registry-v2-snapshot.ts and tested in test/RegistrySnapshot.test.ts. Every function here only
// performs eth_call, eth_getStorageAt, eth_getCode, eth_getLogs and eth_blockNumber; nothing is signed or sent.
import { Contract, Interface, ZeroAddress, ZeroHash, getAddress, type ContractRunner, type InterfaceAbi, type Log, type Provider } from "ethers";
import { normalizeRuntime, sameBytes32 } from "./dry-run-lib.js";

export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** Process exit codes of scripts/registry-v2-snapshot.ts. */
export const EXIT = { PASS: 0, CHECK_FAILED: 1, USAGE_OR_RPC_ERROR: 2 } as const;

export interface Snapshot {
  meta: {
    chainId: string;
    blockNumber: number;
    proxy: string;
    /** EIP-1967 implementation slot at blockNumber: before the upgrade this is the ROLLBACK TARGET. */
    implementation: string;
    resolvers: string[];
    /** Addresses whose attester rights were recorded (attester sets cannot be enumerated from views). */
    probes: string[];
    takenAt: string;
  };
  /** Flat map key -> JSON-safe value; keys: owner, pendingOwner, energyTypeAdmin, nextWatcherId,
   *  nextProjectId, resolver:<address>, watcher:<id>, project:<id>, energyType:<id>. The attesters arrays of
   *  watcher/project entries follow meta.probes. */
  values: Record<string, unknown>;
}

const jsonSafe = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Reads every value of the v1-compatible view surface at one block (the same calls work before and after v2). */
export async function readRegistryState(
  provider: Provider,
  abi: InterfaceAbi,
  proxy: string,
  resolvers: string[],
  blockNumber: number,
  probes: string[] = []
): Promise<Snapshot> {
  const registry = new Contract(proxy, abi, provider as ContractRunner);
  const at = { blockTag: blockNumber };
  const call = (fn: string, ...args: unknown[]) => registry.getFunction(fn).staticCall(...args, at);
  const values: Record<string, unknown> = {};
  values.owner = await call("owner");
  values.pendingOwner = await call("pendingOwner");
  values.energyTypeAdmin = await call("getEnergyTypeAdmin");
  const nextWatcherId: bigint = await call("getNextWatcherId");
  const nextProjectId: bigint = await call("getNextProjectId");
  values.nextWatcherId = nextWatcherId;
  values.nextProjectId = nextProjectId;
  for (const resolver of resolvers) values[`resolver:${getAddress(resolver)}`] = await call("isAuthorizedResolver", resolver);
  for (let w = 1n; w < nextWatcherId; w++) {
    const [watcher, projects, generated, consumed] = await Promise.all([
      call("getWatcher", w),
      call("getWatcherProjects", w),
      call("getTotalGeneratedEnergyByWatcher", w),
      call("getTotalConsumedEnergyByWatcher", w),
    ]);
    const attesters = await Promise.all(probes.map((a) => call("isWatcherAttester", w, a)));
    values[`watcher:${w}`] = { owner: watcher.owner, registered: watcher.registered, name: watcher.name, projects: [...projects], generated, consumed, attesters };
  }
  for (let p = 1n; p < nextProjectId; p++) {
    const [project, generated, consumed, lastTimestamp, metadataURI] = await Promise.all([
      call("getProject", p),
      call("getTotalGeneratedEnergy", p),
      call("getTotalConsumedEnergy", p),
      call("getProjectLastTimestamp", p),
      call("getProjectMetadataURI", p),
    ]);
    values[`project:${p}`] = {
      watcherId: project.watcherId,
      registered: project.registered,
      energyType: project.energyType,
      name: project.name,
      generated,
      consumed,
      lastTimestamp,
      metadataURI,
      attesters: await Promise.all(probes.map((a) => call("isProjectAttester", p, a))),
    };
  }
  for (let t = 0; t <= 255; t++) {
    const registered: boolean = await call("isEnergyTypeRegistered", t);
    values[`energyType:${t}`] = { registered, name: registered ? await call("getEnergyTypeName", t) : "" };
  }
  const slot = await provider.getStorage(proxy, IMPLEMENTATION_SLOT, blockNumber);
  const network = await provider.getNetwork();
  return {
    meta: {
      chainId: network.chainId.toString(),
      blockNumber,
      proxy: getAddress(proxy),
      implementation: getAddress("0x" + slot.slice(-40)),
      resolvers: resolvers.map((r) => getAddress(r)),
      probes: probes.map((a) => getAddress(a)),
      takenAt: new Date().toISOString(),
    },
    values: jsonSafe(values) as Record<string, unknown>,
  };
}

/**
 * Keys whose values registry events in the scanned range may legitimately have changed (normal activity
 * between the snapshot and the verification). Returns unknown event names separately: those make the
 * verification fail, because their effect cannot be attributed.
 */
export function dirtyKeys(iface: Interface, logs: Log[], projectWatcher: (projectId: string) => string | undefined) {
  const keys = new Set<string>();
  const unknown: string[] = [];
  const projectAndWatcher = (projectId: bigint) => {
    keys.add(`project:${projectId}`);
    const w = projectWatcher(projectId.toString());
    if (w !== undefined) keys.add(`watcher:${w}`);
  };
  for (const log of logs) {
    const parsed = iface.parseLog(log);
    const name = parsed?.name ?? `unparsed(${log.topics[0]})`;
    const a = parsed?.args;
    switch (name) {
      case "Upgraded":
      case "Initialized":
        break;
      case "OwnershipTransferred":
      case "OwnershipTransferStarted":
        keys.add("owner").add("pendingOwner");
        break;
      case "ResolverAuthorized":
      case "ResolverDeauthorized":
        keys.add(`resolver:${getAddress(a!.resolver)}`);
        break;
      case "EnergyTypeRegistered":
      case "EnergyTypeRemoved":
        keys.add(`energyType:${a!.id}`);
        break;
      case "EnergyTypeAdminTransferred":
      case "EnergyTypeAdminTransferStarted":
        keys.add("energyTypeAdmin");
        break;
      case "WatcherRegistered":
        keys.add("nextWatcherId").add(`watcher:${a!.watcherId}`);
        break;
      case "WatcherOwnershipTransferred":
      case "WatcherOwnershipTransferStarted":
      case "WatcherAttesterAdded":
      case "WatcherAttesterRemoved":
      case "WatcherSuspended":
      case "WatcherUnsuspended":
        keys.add(`watcher:${a!.watcherId}`);
        break;
      case "ProjectRegistered":
        keys.add("nextProjectId").add(`project:${a!.projectId}`).add(`watcher:${a!.watcherId}`);
        break;
      case "ProjectTransferred":
        keys.add(`project:${a!.projectId}`).add(`watcher:${a!.fromWatcherId}`).add(`watcher:${a!.toWatcherId}`);
        break;
      case "ProjectDeregistered":
      case "ProjectMetadataURISet":
      case "AttesterAdded":
      case "AttesterRemoved":
      case "EnergyAttested":
      case "EnergyReplaced":
        projectAndWatcher(a!.projectId as bigint);
        break;
      default:
        unknown.push(name);
    }
  }
  return { keys, unknown };
}

export interface Comparison {
  mismatches: string[];
  skipped: string[];
}

/** Compares two snapshots key by key, skipping keys that registry events explain. */
export function compareSnapshots(before: Snapshot, after: Snapshot, dirty: Set<string>): Comparison {
  const mismatches: string[] = [];
  const skipped: string[] = [];
  const keys = [...new Set([...Object.keys(before.values), ...Object.keys(after.values)])].sort();
  for (const key of keys) {
    if (dirty.has(key)) {
      skipped.push(key);
      continue;
    }
    const a = JSON.stringify(before.values[key]);
    const b = JSON.stringify(after.values[key]);
    if (a !== b) mismatches.push(`${key}: before ${a ?? "(absent)"}, after ${b ?? "(absent)"}`);
  }
  return { mismatches, skipped };
}

/** Reads every registry log in [fromBlock, toBlock] in chunks (public RPCs cap the eth_getLogs range). */
export async function registryLogs(provider: Provider, proxy: string, fromBlock: number, toBlock: number, chunk: number): Promise<Log[]> {
  const logs: Log[] = [];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    const end = Math.min(toBlock, start + chunk - 1);
    logs.push(...(await provider.getLogs({ address: proxy, fromBlock: start, toBlock: end })));
  }
  return logs;
}

/** v2-only checks of section 4 that do not compare against the snapshot. */
export async function v2Checks(
  provider: Provider,
  abi: InterfaceAbi,
  before: Snapshot,
  after: Snapshot,
  upgradedTo: string[],
  opts: { newImplementation?: string; knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string } }
): Promise<Array<[string, boolean]>> {
  const registry = new Contract(before.meta.proxy, abi, provider as ContractRunner);
  const at = { blockTag: after.meta.blockNumber };
  const call = (fn: string, ...args: unknown[]) => registry.getFunction(fn).staticCall(...args, at);
  const checks: Array<[string, boolean]> = [];
  const impl = after.meta.implementation;
  checks.push([`implementation changed (was ${before.meta.implementation}, now ${impl})`, impl !== before.meta.implementation]);
  if (opts.newImplementation) {
    checks.push([`implementation = NEW_IMPLEMENTATION ${getAddress(opts.newImplementation)}`, impl === getAddress(opts.newImplementation)]);
  }
  checks.push([
    `the proxy emitted Upgraded(${impl}) after the snapshot block (found ${upgradedTo.length} Upgraded event(s))`,
    upgradedTo.length >= 1 && upgradedTo[upgradedTo.length - 1] === impl,
  ]);
  // Not upgraded: the v2-only views below would revert on the v1 implementation; report the failure instead.
  if (impl === before.meta.implementation) return checks;
  checks.push(["UPGRADE_INTERFACE_VERSION() = 5.0.0", (await call("UPGRADE_INTERFACE_VERSION")) === "5.0.0"]);
  checks.push(["getPendingEnergyTypeAdmin() answers (v2 view reachable)", typeof (await call("getPendingEnergyTypeAdmin")) === "string"]);
  checks.push(["hasAttestationRecord(0x0) = false", (await call("hasAttestationRecord", ZeroHash)) === false]);
  const nextWatcherId = BigInt(after.values.nextWatcherId as string);
  let suspendedOk = true;
  let pendingOk = true;
  for (let w = 1n; w < nextWatcherId; w++) {
    suspendedOk &&= (await call("isWatcherSuspended", w)) === false;
    pendingOk &&= (await call("getPendingWatcherOwner", w)) === ZeroAddress;
  }
  checks.push(["isWatcherSuspended(w) = false and getPendingWatcherOwner(w) = 0x0 for every watcher (fresh v2 state)", suspendedOk && pendingOk]);
  const nextProjectId = BigInt(after.values.nextProjectId as string);
  let contextOk = true;
  for (let p = 1n; p < nextProjectId; p++) {
    const project = await call("getProject", p);
    const [registered, watcherId, energyType] = await call("getProjectContext", p);
    contextOk &&= registered === project.registered && watcherId === project.watcherId && energyType === project.energyType;
  }
  checks.push(["getProjectContext(p) matches getProject(p) for every project", contextOk]);
  if (opts.knownAttestation) {
    const k = opts.knownAttestation;
    checks.push([
      `KNOWN_ATTESTATION: getAttestedPeriodUID(${k.projectId}, ${k.fromTimestamp}, ${k.toTimestamp}) = ${k.uid}`,
      sameBytes32(await call("getAttestedPeriodUID", k.projectId, k.fromTimestamp, k.toTimestamp), k.uid),
    ]);
    checks.push(["KNOWN_ATTESTATION: hasAttestationRecord(uid) = false (v1 unit)", (await call("hasAttestationRecord", k.uid)) === false]);
  }
  return checks;
}

export interface CodeCandidate {
  label: string;
  deployedBytecode: string;
  immutableReferences?: Record<string, Array<{ start: number; length: number }>>;
}

/** Label of the first candidate whose runtime code equals `code` (immutables and metadata hash masked). */
export function classifyImplementation(code: string, candidates: CodeCandidate[]): string {
  if (code === "0x") return "no code";
  for (const c of candidates) {
    // Different lengths cannot be the same code (and normalizeRuntime needs the candidate's layout).
    if (code.length !== c.deployedBytecode.length) continue;
    const refs = c.immutableReferences ?? {};
    if (normalizeRuntime(code, refs) === normalizeRuntime(c.deployedBytecode, refs)) return c.label;
  }
  return `none of: ${candidates.map((c) => c.label).join("; ")}`;
}
