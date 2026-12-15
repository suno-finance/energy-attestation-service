// Read-only snapshot and verification of a registry proxy around the v2 upgrade (docs/UPGRADE-v2.md §3-§4).
// Used by scripts/registry-v2-snapshot.ts and tested in test/RegistrySnapshot.test.ts. Every function here only
// performs eth_call, eth_getStorageAt, eth_getCode, eth_getLogs and eth_blockNumber; nothing is signed or sent.
//
// Verification model: the registry events logged after the snapshot block are replayed onto the snapshot values
// into the EXPECTED state (replayEvents), and each event is checked against the state it applies to; every value
// read at the verification block must equal the expected one, field by field. Coverage is limited to what the
// snapshot records: attester rights only for the probe addresses (none by default), isAuthorizedResolver only for
// the snapshot's resolvers, and no v2-only storage (per-UID records, period starts, replacement links) apart from
// the optional KNOWN_ATTESTATION checks.
import { Contract, Interface, ZeroAddress, ZeroHash, getAddress, type ContractRunner, type InterfaceAbi, type Log, type Provider } from "ethers";
import { normalizeRuntime, sameBytes32 } from "./dry-run-lib.js";

export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** Process exit codes of scripts/registry-v2-snapshot.ts. */
export const EXIT = { PASS: 0, CHECK_FAILED: 1, USAGE_OR_RPC_ERROR: 2 } as const;

export const DEFAULTS = { LOG_CHUNK: 2000, CONFIRMATIONS: 32, CONCURRENCY: 8 } as const;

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
   *  watcher/project entries follow meta.probes. Numbers are decimal strings. */
  values: Record<string, unknown>;
}

interface WatcherValue {
  owner: string;
  registered: boolean;
  name: string;
  projects: string[];
  generated: string;
  consumed: string;
  attesters: boolean[];
}

interface ProjectValue {
  watcherId: string;
  registered: boolean;
  energyType: string;
  name: string;
  generated: string;
  consumed: string;
  lastTimestamp: string;
  metadataURI: string;
  attesters: boolean[];
}

const jsonSafe = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

/** Parses a non-negative (min 0) or positive (min 1) integer environment value; undefined/empty gives the default. */
export function intFromEnv(name: string, value: string | undefined, fallback: number, min: 0 | 1): number {
  if (value === undefined || value.trim() === "") return fallback;
  const v = value.trim();
  if (!/^[0-9]+$/.test(v) || Number(v) < min || !Number.isSafeInteger(Number(v))) {
    throw new Error(`${name} must be an integer >= ${min}, got "${value}"`);
  }
  return Number(v);
}

/** Runs the tasks with at most `limit` in flight; results keep the task order. */
export async function mapLimit<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker));
  return results;
}

/** Reads every value of the v1-compatible view surface at one block (the same calls work before and after v2). */
export async function readRegistryState(
  provider: Provider,
  abi: InterfaceAbi,
  proxy: string,
  resolvers: string[],
  blockNumber: number,
  probes: string[] = [],
  concurrency: number = DEFAULTS.CONCURRENCY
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

  const tasks: Array<() => Promise<[string, unknown]>> = [];
  for (const resolver of resolvers) {
    tasks.push(async () => [`resolver:${getAddress(resolver)}`, await call("isAuthorizedResolver", resolver)]);
  }
  for (let w = 1n; w < nextWatcherId; w++) {
    tasks.push(async () => {
      const watcher = await call("getWatcher", w);
      const value = {
        owner: watcher.owner,
        registered: watcher.registered,
        name: watcher.name,
        projects: [...(await call("getWatcherProjects", w))],
        generated: await call("getTotalGeneratedEnergyByWatcher", w),
        consumed: await call("getTotalConsumedEnergyByWatcher", w),
        attesters: [] as boolean[],
      };
      for (const a of probes) value.attesters.push(await call("isWatcherAttester", w, a));
      return [`watcher:${w}`, value];
    });
  }
  for (let p = 1n; p < nextProjectId; p++) {
    tasks.push(async () => {
      const project = await call("getProject", p);
      const value = {
        watcherId: project.watcherId,
        registered: project.registered,
        energyType: project.energyType,
        name: project.name,
        generated: await call("getTotalGeneratedEnergy", p),
        consumed: await call("getTotalConsumedEnergy", p),
        lastTimestamp: await call("getProjectLastTimestamp", p),
        metadataURI: await call("getProjectMetadataURI", p),
        attesters: [] as boolean[],
      };
      for (const a of probes) value.attesters.push(await call("isProjectAttester", p, a));
      return [`project:${p}`, value];
    });
  }
  for (let t = 0; t <= 255; t++) {
    tasks.push(async () => {
      const registered: boolean = await call("isEnergyTypeRegistered", t);
      return [`energyType:${t}`, { registered, name: await call("getEnergyTypeName", t) }];
    });
  }
  for (const [key, value] of await mapLimit(tasks, concurrency)) values[key] = value;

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

/** v2 state that v1 views cannot read; replayEvents derives its expected value from v2 events. */
export interface V2Expectations {
  pendingEnergyTypeAdmin: string;
  pendingWatcherOwner: Record<string, string>;
  suspended: Record<string, boolean>;
}

export interface Replay {
  /** Snapshot values with every event applied: what the verification block must show. */
  expected: Record<string, unknown>;
  v2: V2Expectations;
  /** Implementations announced by Upgraded, in log order, with their block numbers. */
  upgrades: Array<{ implementation: string; blockNumber: number }>;
  initialized: number;
  /** Events the replay cannot apply (unknown event, or one that refers to an id the expected state lacks). */
  problems: string[];
  applied: number;
}

const add = (a: string, b: bigint) => (BigInt(a) + b).toString();

/** Canonical chain order of logs. */
const byLogPosition = (x: Log, y: Log) => x.blockNumber - y.blockNumber || x.index - y.index;

/**
 * Replays the registry events logged after the snapshot (in log order) onto the snapshot values, so the result can
 * be compared field by field with the state read afterwards. Each event is also checked against the expected state
 * it applies to: its "previous" fields (previous owner, source watcher, current admin, old energy, …) and the
 * contract's preconditions (not already suspended, attester not already added, next id, chain tip, …) must hold,
 * otherwise a problem is recorded. That catches a slot forged without an event and later overwritten by a legitimate
 * event. Events before the proxy's Upgraded to a new implementation follow v1 semantics (one-step watcher and admin
 * transfers); the registry owner is Ownable2Step in both versions.
 *
 * Limits: only the snapshot's resolvers and probe addresses are tracked; the old energy of a replaced attestation is
 * checked only when that attestation was introduced inside the window (older UIDs have no value in the snapshot).
 */
export function replayEvents(iface: Interface, before: Snapshot, logs: Log[]): Replay {
  const expected = JSON.parse(JSON.stringify(before.values)) as Record<string, unknown>;
  const probes = before.meta.probes ?? [];
  const v2: V2Expectations = { pendingEnergyTypeAdmin: ZeroAddress, pendingWatcherOwner: {}, suspended: {} };
  const upgrades: Replay["upgrades"] = [];
  const problems: string[] = [];
  const energyOf = new Map<string, bigint>(); // UIDs introduced in the window -> their recorded energyWh
  let upgraded = false;
  let initialized = 0;
  let applied = 0;

  const watcher = (id: unknown, at: string) => {
    const w = expected[`watcher:${id}`] as WatcherValue | undefined;
    if (!w) problems.push(`${at}: watcher ${id} is not in the expected state`);
    return w;
  };
  const project = (id: unknown, at: string) => {
    const p = expected[`project:${id}`] as ProjectValue | undefined;
    if (!p) problems.push(`${at}: project ${id} is not in the expected state`);
    return p;
  };
  const registeredProject = (id: unknown, at: string, what: string) => {
    const p = project(id, at);
    if (p && !p.registered) problems.push(`${at}: ${what} on project ${id}, which is deregistered in the expected state`);
    return p;
  };
  const expect = (ok: boolean, message: string) => {
    if (!ok) problems.push(message);
  };
  const probeIndex = (address: string) => probes.indexOf(getAddress(address));
  const moveTotal = (p: ProjectValue, energyType: bigint, delta: bigint, at: string) => {
    const field = energyType === 0n ? "consumed" : "generated";
    p[field] = add(p[field], delta);
    const w = watcher(p.watcherId, at);
    if (w) w[field] = add(w[field], delta);
  };
  const setAttester = (rights: boolean[], address: string, added: boolean, at: string, what: string) => {
    const i = probeIndex(address);
    if (i < 0) return;
    expect(rights[i] !== added, `${at}: ${what} ${getAddress(address)} but it is already ${added ? "authorized" : "unauthorized"} in the expected state`);
    rights[i] = added;
  };

  for (const log of [...logs].sort(byLogPosition)) {
    const parsed = iface.parseLog(log);
    const at = `block ${log.blockNumber} log ${log.index}`;
    if (!parsed) {
      problems.push(`${at}: unrecognised event topic ${log.topics[0]}`);
      continue;
    }
    const a = parsed.args;
    applied++;
    switch (parsed.name) {
      case "Upgraded": {
        const implementation = getAddress(a.implementation);
        upgrades.push({ implementation, blockNumber: log.blockNumber });
        if (implementation !== before.meta.implementation) upgraded = true;
        break;
      }
      case "Initialized":
        initialized++;
        break;
      case "OwnershipTransferStarted":
        expect(getAddress(a.previousOwner) === expected.owner, `${at}: OwnershipTransferStarted by ${a.previousOwner} but the expected owner is ${expected.owner}`);
        expected.pendingOwner = getAddress(a.newOwner);
        break;
      case "OwnershipTransferred":
        // Ownable2Step (v1 and v2): only the pending owner can accept.
        expect(getAddress(a.previousOwner) === expected.owner, `${at}: OwnershipTransferred from ${a.previousOwner} but the expected owner is ${expected.owner}`);
        expect(getAddress(a.newOwner) === expected.pendingOwner, `${at}: OwnershipTransferred to ${a.newOwner} but the expected pending owner is ${expected.pendingOwner}`);
        expected.owner = getAddress(a.newOwner);
        expected.pendingOwner = ZeroAddress;
        break;
      case "ResolverAuthorized":
      case "ResolverDeauthorized": {
        const key = `resolver:${getAddress(a.resolver)}`;
        if (key in expected) expected[key] = parsed.name === "ResolverAuthorized";
        break;
      }
      case "EnergyTypeRegistered": {
        const key = `energyType:${a.id}`;
        if (upgraded) expect((expected[key] as { registered: boolean }).registered === false, `${at}: EnergyTypeRegistered ${a.id} but it is already registered in the expected state`);
        expected[key] = { registered: true, name: a.name };
        break;
      }
      case "EnergyTypeRemoved": {
        const key = `energyType:${a.id}`;
        const current = expected[key] as { registered: boolean; name: string };
        expect(current.registered && current.name === a.name, `${at}: EnergyTypeRemoved ${a.id} "${a.name}" but the expected type is ${JSON.stringify(current)}`);
        expected[key] = { registered: false, name: "" };
        break;
      }
      case "EnergyTypeAdminTransferStarted":
        expect(getAddress(a.currentAdmin) === expected.energyTypeAdmin, `${at}: EnergyTypeAdminTransferStarted by ${a.currentAdmin} but the expected admin is ${expected.energyTypeAdmin}`);
        v2.pendingEnergyTypeAdmin = getAddress(a.pendingAdmin);
        break;
      case "EnergyTypeAdminTransferred":
        expect(getAddress(a.previousAdmin) === expected.energyTypeAdmin, `${at}: EnergyTypeAdminTransferred from ${a.previousAdmin} but the expected admin is ${expected.energyTypeAdmin}`);
        // v1 transfers in one step; since v2 only the pending admin can accept.
        if (upgraded) expect(getAddress(a.newAdmin) === v2.pendingEnergyTypeAdmin, `${at}: EnergyTypeAdminTransferred to ${a.newAdmin} but the expected pending admin is ${v2.pendingEnergyTypeAdmin}`);
        expected.energyTypeAdmin = getAddress(a.newAdmin);
        v2.pendingEnergyTypeAdmin = ZeroAddress;
        break;
      case "WatcherRegistered": {
        const id = BigInt(a.watcherId);
        expect(id.toString() === expected.nextWatcherId, `${at}: WatcherRegistered ${id} but the expected next watcher id is ${expected.nextWatcherId}`);
        if (`watcher:${id}` in expected) {
          problems.push(`${at}: WatcherRegistered ${id} overwrites an existing watcher of the expected state`);
          break;
        }
        expected[`watcher:${id}`] = {
          owner: getAddress(a.owner), registered: true, name: a.name, projects: [],
          generated: "0", consumed: "0", attesters: probes.map(() => false),
        } satisfies WatcherValue;
        expected.nextWatcherId = (id + 1n).toString();
        break;
      }
      case "WatcherOwnershipTransferStarted": {
        const w = watcher(a.watcherId, at);
        if (!w) break;
        expect(getAddress(a.currentOwner) === w.owner, `${at}: WatcherOwnershipTransferStarted watcher ${a.watcherId} by ${a.currentOwner} but the expected owner is ${w.owner}`);
        v2.pendingWatcherOwner[a.watcherId.toString()] = getAddress(a.pendingOwner);
        break;
      }
      case "WatcherOwnershipTransferred": {
        const w = watcher(a.watcherId, at);
        if (!w) break;
        const id = a.watcherId.toString();
        expect(getAddress(a.previousOwner) === w.owner, `${at}: WatcherOwnershipTransferred watcher ${id} from ${a.previousOwner} but the expected owner is ${w.owner}`);
        if (upgraded) {
          const pending = v2.pendingWatcherOwner[id] ?? ZeroAddress;
          expect(getAddress(a.newOwner) === pending, `${at}: WatcherOwnershipTransferred watcher ${id} to ${a.newOwner} but the expected pending owner is ${pending}`);
        }
        w.owner = getAddress(a.newOwner);
        v2.pendingWatcherOwner[id] = ZeroAddress;
        break;
      }
      case "WatcherSuspended":
      case "WatcherUnsuspended": {
        if (!watcher(a.watcherId, at)) break;
        const id = a.watcherId.toString();
        const suspend = parsed.name === "WatcherSuspended";
        expect((v2.suspended[id] ?? false) !== suspend, `${at}: ${parsed.name} watcher ${id} but it is ${suspend ? "already suspended" : "not suspended"} in the expected state`);
        v2.suspended[id] = suspend;
        break;
      }
      case "WatcherAttesterAdded":
      case "WatcherAttesterRemoved": {
        const w = watcher(a.watcherId, at);
        if (w) setAttester(w.attesters, a.attester, parsed.name === "WatcherAttesterAdded", at, `${parsed.name} watcher ${a.watcherId}`);
        break;
      }
      case "ProjectRegistered": {
        const id = BigInt(a.projectId);
        const w = watcher(a.watcherId, at);
        expect(id.toString() === expected.nextProjectId, `${at}: ProjectRegistered ${id} but the expected next project id is ${expected.nextProjectId}`);
        if (`project:${id}` in expected) {
          problems.push(`${at}: ProjectRegistered ${id} overwrites an existing project of the expected state`);
          break;
        }
        expected[`project:${id}`] = {
          watcherId: a.watcherId.toString(), registered: true, energyType: a.energyType.toString(), name: a.name,
          generated: "0", consumed: "0", lastTimestamp: "0", metadataURI: "", attesters: probes.map(() => false),
        } satisfies ProjectValue;
        if (w) w.projects.push(id.toString());
        expected.nextProjectId = (id + 1n).toString();
        break;
      }
      case "ProjectDeregistered": {
        const p = registeredProject(a.projectId, at, "ProjectDeregistered");
        if (p) p.registered = false;
        break;
      }
      case "ProjectMetadataURISet": {
        const p = registeredProject(a.projectId, at, "ProjectMetadataURISet");
        if (p) p.metadataURI = a.uri;
        break;
      }
      case "AttesterAdded":
      case "AttesterRemoved": {
        const p = registeredProject(a.projectId, at, parsed.name);
        if (p) setAttester(p.attesters, a.attester, parsed.name === "AttesterAdded", at, `${parsed.name} project ${a.projectId}`);
        break;
      }
      case "ProjectTransferred": {
        const p = registeredProject(a.projectId, at, "ProjectTransferred");
        const from = watcher(a.fromWatcherId, at);
        const to = watcher(a.toWatcherId, at);
        if (!p || !from || !to) break;
        const id = a.projectId.toString();
        expect(p.watcherId === a.fromWatcherId.toString(), `${at}: ProjectTransferred project ${id} from watcher ${a.fromWatcherId} but the expected watcher is ${p.watcherId}`);
        // Totals move from one watcher to the other (equal ids: net zero).
        from.generated = add(from.generated, -BigInt(p.generated));
        from.consumed = add(from.consumed, -BigInt(p.consumed));
        to.generated = add(to.generated, BigInt(p.generated));
        to.consumed = add(to.consumed, BigInt(p.consumed));
        // Swap-and-pop from the source list, then push to the target list (as the contract does).
        const i = from.projects.indexOf(id);
        if (i < 0) {
          problems.push(`${at}: ProjectTransferred project ${id} is not in the expected project list of watcher ${a.fromWatcherId}`);
        } else {
          from.projects[i] = from.projects[from.projects.length - 1];
          from.projects.pop();
        }
        to.projects.push(id);
        p.watcherId = a.toWatcherId.toString();
        break;
      }
      case "EnergyAttested": {
        const p = upgraded ? registeredProject(a.projectId, at, "EnergyAttested") : project(a.projectId, at);
        if (!p) break;
        expect(p.lastTimestamp === "0" || p.lastTimestamp === a.fromTimestamp.toString(), `${at}: EnergyAttested project ${a.projectId} from ${a.fromTimestamp} but the expected chain tip is ${p.lastTimestamp}`);
        expect(a.energyType.toString() === p.energyType, `${at}: EnergyAttested project ${a.projectId} with energy type ${a.energyType} but the expected type is ${p.energyType}`);
        moveTotal(p, BigInt(a.energyType), BigInt(a.energyWh), at);
        p.lastTimestamp = a.toTimestamp.toString();
        energyOf.set(a.uid.toLowerCase(), BigInt(a.energyWh));
        break;
      }
      case "EnergyReplaced": {
        const p = upgraded ? registeredProject(a.projectId, at, "EnergyReplaced") : project(a.projectId, at);
        if (!p) break;
        const recorded = energyOf.get(a.oldUid.toLowerCase());
        if (recorded !== undefined) {
          expect(recorded === BigInt(a.oldEnergyWh), `${at}: EnergyReplaced of ${a.oldUid} subtracts ${a.oldEnergyWh} Wh but that attestation recorded ${recorded} Wh`);
        }
        moveTotal(p, BigInt(p.energyType), BigInt(a.newEnergyWh) - BigInt(a.oldEnergyWh), at);
        energyOf.set(a.newUid.toLowerCase(), BigInt(a.newEnergyWh));
        break;
      }
      default:
        applied--;
        problems.push(`${at}: event ${parsed.name} is not handled by the replay`);
    }
  }
  return { expected, v2, upgrades, initialized, problems, applied };
}

/** Compares expected and actual values; objects are compared field by field ("watcher:1.owner"). */
export function compareValues(expected: Record<string, unknown>, actual: Record<string, unknown>): string[] {
  const mismatches: string[] = [];
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  for (const key of keys) {
    const e = expected[key];
    const v = actual[key];
    const isObject = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);
    if (isObject(e) && isObject(v)) {
      const eo = e as Record<string, unknown>;
      const vo = v as Record<string, unknown>;
      for (const field of [...new Set([...Object.keys(eo), ...Object.keys(vo)])].sort()) {
        const a = JSON.stringify(eo[field]);
        const b = JSON.stringify(vo[field]);
        if (a !== b) mismatches.push(`${key}.${field}: expected ${a ?? "(absent)"}, found ${b ?? "(absent)"}`);
      }
      continue;
    }
    const a = JSON.stringify(e);
    const b = JSON.stringify(v);
    if (a !== b) mismatches.push(`${key}: expected ${a ?? "(absent)"}, found ${b ?? "(absent)"}`);
  }
  return mismatches;
}

/** Reads every registry log in [fromBlock, toBlock] in chunks (public RPCs cap the eth_getLogs range). */
export async function registryLogs(
  provider: Provider,
  proxy: string,
  fromBlock: number,
  toBlock: number,
  chunk: number,
  topics?: Array<string | string[] | null>
): Promise<Log[]> {
  if (!Number.isSafeInteger(chunk) || chunk < 1) throw new Error(`log chunk must be a positive integer, got ${chunk}`);
  const logs: Log[] = [];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    const end = Math.min(toBlock, start + chunk - 1);
    logs.push(...(await provider.getLogs({ address: proxy, fromBlock: start, toBlock: end, ...(topics ? { topics } : {}) })));
  }
  return logs.sort(byLogPosition);
}

/** topics[0] filter for the events that grant attester rights (per project and watcher-wide). */
export function attesterAddedTopics(iface: Interface): Array<string[]> {
  return [[iface.getEvent("AttesterAdded")!.topicHash, iface.getEvent("WatcherAttesterAdded")!.topicHash]];
}

/** Every address ever granted attester rights in these logs (checksummed, unique, sorted): candidate probes. */
export function attesterAddresses(iface: Interface, logs: Log[]): string[] {
  const found = new Set<string>();
  for (const log of logs) {
    const parsed = iface.parseLog(log);
    if (parsed?.name === "AttesterAdded" || parsed?.name === "WatcherAttesterAdded") found.add(getAddress(parsed.args.attester));
  }
  return [...found].sort();
}

/** v2 checks of section 4 that are not plain before/after comparisons. */
export async function v2Checks(
  provider: Provider,
  abi: InterfaceAbi,
  before: Snapshot,
  after: Snapshot,
  replay: Replay,
  opts: { newImplementation?: string; knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string } }
): Promise<Array<[string, boolean]>> {
  const registry = new Contract(before.meta.proxy, abi, provider as ContractRunner);
  const call = (fn: string, ...args: unknown[]) => registry.getFunction(fn).staticCall(...args, { blockTag: after.meta.blockNumber });
  const checks: Array<[string, boolean]> = [];
  const impl = after.meta.implementation;
  checks.push([`implementation changed (was ${before.meta.implementation}, now ${impl})`, impl !== before.meta.implementation]);
  if (opts.newImplementation) {
    checks.push([`implementation = NEW_IMPLEMENTATION ${getAddress(opts.newImplementation)}`, impl === getAddress(opts.newImplementation)]);
  }
  const ups = replay.upgrades;
  checks.push([
    `exactly one Upgraded event after the snapshot block, announcing ${impl} (found ${ups.length}: ${ups.map((u) => u.implementation).join(", ") || "none"})`,
    ups.length === 1 && ups[0].implementation === impl,
  ]);
  checks.push([`no Initialized event after the snapshot block (no initializer runs; found ${replay.initialized})`, replay.initialized === 0]);
  // Not upgraded (or upgraded more than once): the v2-only views below may revert or mislead; report the failure.
  if (impl === before.meta.implementation || ups.length !== 1) return checks;

  try {
    await postUpgradeChecks(registry, call, before, after, replay, opts, checks, ups[0].blockNumber);
  } catch (error) {
    // A wrong implementation (e.g. without the v2 views) makes these calls revert: that is a failed check, not an
    // RPC error. Anything else (transport, rate limit) still propagates and ends the run with exit code 2.
    // ethers reports a revert as CALL_EXCEPTION; Hardhat's in-process network as "Transaction reverted: …".
    const reverted = (error as { code?: string }).code === "CALL_EXCEPTION" || /revert/i.test((error as Error).message);
    if (!reverted) throw error;
    checks.push([`v2 views answer on the new implementation (a call failed: ${(error as Error).message.split("\n")[0]})`, false]);
  }
  return checks;
}

async function postUpgradeChecks(
  registry: Contract,
  call: (fn: string, ...args: unknown[]) => Promise<any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  before: Snapshot,
  after: Snapshot,
  replay: Replay,
  opts: { knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string } },
  checks: Array<[string, boolean]>,
  upgradeBlock: number
): Promise<void> {
  for (const resolver of before.meta.resolvers) {
    const right = await registry.getFunction("isAuthorizedResolver").staticCall(resolver, { blockTag: upgradeBlock });
    checks.push([`isAuthorizedResolver(${resolver}) = true at the upgrade block ${upgradeBlock}`, right === true]);
  }
  checks.push(["UPGRADE_INTERFACE_VERSION() = 5.0.0", (await call("UPGRADE_INTERFACE_VERSION")) === "5.0.0"]);
  const pendingAdmin = await call("getPendingEnergyTypeAdmin");
  checks.push([
    `getPendingEnergyTypeAdmin() = ${replay.v2.pendingEnergyTypeAdmin} (0x0 unless proposed after the snapshot; found ${pendingAdmin})`,
    pendingAdmin === replay.v2.pendingEnergyTypeAdmin,
  ]);
  checks.push(["hasAttestationRecord(0x0) = false", (await call("hasAttestationRecord", ZeroHash)) === false]);
  const nextWatcherId = BigInt(after.values.nextWatcherId as string);
  const watcherIssues: string[] = [];
  for (let w = 1n; w < nextWatcherId; w++) {
    const id = w.toString();
    const suspended = await call("isWatcherSuspended", w);
    const pending = await call("getPendingWatcherOwner", w);
    if (suspended !== (replay.v2.suspended[id] ?? false)) watcherIssues.push(`watcher ${id} suspended=${suspended}`);
    if (pending !== (replay.v2.pendingWatcherOwner[id] ?? ZeroAddress)) watcherIssues.push(`watcher ${id} pending owner ${pending}`);
  }
  checks.push([
    `isWatcherSuspended / getPendingWatcherOwner match the v2 events since the snapshot for every watcher (false / 0x0 otherwise)${watcherIssues.length ? ": " + watcherIssues.join("; ") : ""}`,
    watcherIssues.length === 0,
  ]);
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

export interface Verification {
  after: Snapshot;
  logs: Log[];
  replay: Replay;
  mismatches: string[];
  checks: Array<[string, boolean]>;
}

/** MODE=verify: read at `block`, replay the logs since the snapshot, compare everything, run the v2 checks. */
export async function verifyAgainstSnapshot(
  provider: Provider,
  abi: InterfaceAbi,
  before: Snapshot,
  block: number,
  opts: {
    logChunk?: number;
    concurrency?: number;
    newImplementation?: string;
    knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string };
  } = {}
): Promise<Verification> {
  if (block < before.meta.blockNumber) {
    throw new Error(`verify block ${block} is before the snapshot block ${before.meta.blockNumber}`);
  }
  const after = await readRegistryState(provider, abi, before.meta.proxy, before.meta.resolvers, block, before.meta.probes ?? [], opts.concurrency);
  const logs = await registryLogs(provider, before.meta.proxy, before.meta.blockNumber + 1, block, opts.logChunk ?? DEFAULTS.LOG_CHUNK);
  const replay = replayEvents(new Interface(abi), before, logs);
  const mismatches = compareValues(replay.expected, after.values);
  const checks: Array<[string, boolean]> = [
    [`every registry event in blocks ${before.meta.blockNumber + 1}-${block} applied (${replay.applied} events${replay.problems.length ? "; " + replay.problems.join("; ") : ""})`, replay.problems.length === 0],
    [`every snapshot value equals the snapshot plus those events, field by field (${mismatches.length} mismatches)`, mismatches.length === 0],
    ...(await v2Checks(provider, abi, before, after, replay, opts)),
  ];
  return { after, logs, replay, mismatches, checks };
}
