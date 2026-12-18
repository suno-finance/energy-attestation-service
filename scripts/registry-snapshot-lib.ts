// Read-only snapshot and verification of a registry proxy around the v2 upgrade (docs/UPGRADE-v2.md §3-§4).
// Used by scripts/registry-v2-snapshot.ts and tested in test/RegistrySnapshot.test.ts. Every function here only
// performs eth_call, eth_getStorageAt, eth_getCode, eth_getLogs and eth_blockNumber; nothing is signed or sent.
//
// Verification model: the registry events logged after the snapshot block are replayed onto the snapshot values
// into the EXPECTED state (replayEvents), and each event is checked against the state it applies to; every value
// read at the verification block must equal the expected one, field by field, and the v2 attestation storage the
// window's events wrote (replacement links, period starts and periods, records of v2 attestations, and the absence
// of records and links where the events put none) is read back. Coverage is
// limited to what the snapshot records: attester rights only for the probe addresses (none by default),
// isAuthorizedResolver only for the snapshot's resolvers, and attestation storage only where an event of the window
// wrote it, plus the slot-22 records of the UIDs the snapshot's event scan named (RECORDS_FROM_BLOCK) and the
// optional KNOWN_ATTESTATION checks; ids at or above the next watcher / project id are never
// read. replayEvents lists what an event check cannot see.
import { AbiCoder, Contract, Interface, ZeroAddress, ZeroHash, getAddress, keccak256, type ContractRunner, type InterfaceAbi, type Log, type Provider } from "ethers";
import { normalizeRuntime, sameBytes32 } from "./dry-run-lib.js";

export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** Process exit codes of scripts/registry-v2-snapshot.ts. */
export const EXIT = { PASS: 0, CHECK_FAILED: 1, USAGE_OR_RPC_ERROR: 2 } as const;

export const DEFAULTS = { LOG_CHUNK: 2000, CONFIRMATIONS: 32, CONCURRENCY: 8 } as const;

/**
 * Storage slots appended by v2 (docs/UPGRADE-v2.md section 2). v1 has no views for them, so the snapshot reads
 * them raw with eth_getStorageAt: after a rollback to v1 they keep what the first v2 period wrote.
 */
export const V2_SLOTS = {
  ATTESTATION_RECORDS: 22n, // mapping(bytes32 => AttestationRecord): per UID, not enumerable
  SUSPENDED_WATCHERS: 23n, // mapping(uint64 => bool)
  PENDING_WATCHER_OWNERS: 24n, // mapping(uint64 => address)
  PENDING_ENERGY_TYPE_ADMIN: 25n, // address
  PENDING_PROJECT_TRANSFERS: 26n, // mapping(uint64 => PendingProjectTransfer): two slots per entry
} as const;

/** Slot of `mapping(uint64 => ...)` entry `key` whose mapping is declared at `slot`. */
export const uint64MappingSlot = (key: bigint | number, slot: bigint): string =>
  keccak256(AbiCoder.defaultAbiCoder().encode(["uint64", "uint256"], [key, slot]));

/** A pending project transfer (slot 26 entry): word 0 = proposer (low 20 bytes) | toWatcherId (next 8); word 1 = fromWatcherId. */
export interface PendingTransfer {
  toWatcherId: string;
  fromWatcherId: string;
  proposer: string;
}

/** Raw v2 slots read at the snapshot block (decimal-string ids; only non-zero entries are listed). */
export interface RawV2Storage {
  /** The 32-byte words at slots 22-26 themselves (a mapping's own slot always reads 0x0; slot 25 is the pending admin). */
  slots: Record<string, string>;
  /** Slot 23 entries per watcher id (non-zero = suspended). */
  suspended: Record<string, boolean>;
  /** Slot 24 entries per watcher id (address in the low 20 bytes). */
  pendingWatcherOwner: Record<string, string>;
  /** Slot 25 (address in the low 20 bytes). */
  pendingEnergyTypeAdmin: string;
  /** Slot 26 entries per project id with a non-zero toWatcherId. */
  pendingProjectTransfer: Record<string, PendingTransfer>;
  /**
   * First block of the slot-22 scan (RECORDS_FROM_BLOCK): `records` covers every UID named by an EnergyAttested
   * (uid) or EnergyReplaced (oldUid, newUid) log of the proxy from this block to the snapshot block. Absent when no
   * scan was taken (and in older snapshot files).
   */
  recordsFromBlock?: number;
  /** Slot 22 per scanned UID (lower-case), read raw at the snapshot block; "0" / "0" = no record (a v1 unit). */
  records?: Record<string, AttestationRecordValue>;
}

/** A slot-22 entry: (toTimestamp, energyWh) as decimal strings; toTimestamp "0" = no record. */
export interface AttestationRecordValue {
  toTimestamp: string;
  energyWh: string;
}

/** Slot of `_attestationRecords[uid]` (slot 22, keyed by bytes32). */
export const recordSlot = (uid: string): string => keccak256(AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [uid, V2_SLOTS.ATTESTATION_RECORDS]));

/** Decodes a slot-22 word: energyWh (uint192) in the high bytes, toTimestamp (uint64) in the low 8 bytes. */
export function decodeRecord(word: string): AttestationRecordValue {
  const v = BigInt(word);
  return { toTimestamp: (v & 0xffffffffffffffffn).toString(), energyWh: (v >> 64n).toString() };
}

/** Reads slot 22 raw for each UID at `blockNumber` (works on a v1 proxy too, which has no record views). */
export async function readRecordsRaw(
  provider: Provider,
  proxy: string,
  uids: string[],
  blockNumber: number,
  concurrency: number = DEFAULTS.CONCURRENCY
): Promise<Record<string, AttestationRecordValue>> {
  const values = await mapLimit(
    uids.map((uid) => async () => decodeRecord(await provider.getStorage(proxy, recordSlot(uid), blockNumber))),
    concurrency
  );
  return Object.fromEntries(uids.map((uid, i) => [uid.toLowerCase(), values[i]]));
}

/** topics[0] filter for the events that name attestation UIDs. */
export function attestationTopics(iface: Interface): Array<string[]> {
  return [[iface.getEvent("EnergyAttested")!.topicHash, iface.getEvent("EnergyReplaced")!.topicHash]];
}

/** Every UID named by EnergyAttested (uid) or EnergyReplaced (oldUid, newUid) in these logs: lower-case, unique, first-seen order. */
export function attestationUids(iface: Interface, logs: Log[]): string[] {
  const found = new Set<string>();
  for (const log of [...logs].sort(byLogPosition)) {
    const parsed = iface.parseLog(log);
    if (parsed?.name === "EnergyAttested") found.add(parsed.args.uid.toLowerCase());
    if (parsed?.name === "EnergyReplaced") {
      found.add(parsed.args.oldUid.toLowerCase());
      found.add(parsed.args.newUid.toLowerCase());
    }
  }
  return [...found];
}

/**
 * Read block of MODE=snapshot / MODE=verify: BLOCK when set (pins it exactly, e.g. to take a second-RPC snapshot
 * of the same block), otherwise latest - CONFIRMATIONS. Throws on a BLOCK above `latest` or CONFIRMATIONS above it.
 */
export function readBlock(latest: number, confirmations: number, block: string | undefined): { block: number; pinned: boolean } {
  if (block !== undefined && block.trim() !== "") {
    const b = intFromEnv("BLOCK", block, 0, 0);
    if (b > latest) throw new Error(`BLOCK=${b} is above the chain height ${latest}`);
    return { block: b, pinned: true };
  }
  if (latest < confirmations) throw new Error(`CONFIRMATIONS=${confirmations} exceeds the chain height ${latest}.`);
  return { block: latest - confirmations, pinned: false };
}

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
    /**
     * "v2" if the proxy answered the v2-only view getPendingEnergyTypeAdmin() at blockNumber, else "v1". Decides
     * the semantics of the events before the next Upgraded. Absent in snapshots written before it existed: v1.
     */
    registryVersion?: "v1" | "v2";
  };
  /** Raw v2 slots 22-26 at blockNumber; absent in older snapshot files (then all treated as zero). */
  storage?: RawV2Storage;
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

/** Checksummed addresses without repeats (compared case-insensitively), in first-seen order. */
export function uniqueAddresses(addresses: string[]): string[] {
  return [...new Set(addresses.map((a) => getAddress(a)))];
}

/** Reads every value of the v1-compatible view surface at one block (the same calls work before and after v2). */
export async function readRegistryState(
  provider: Provider,
  abi: InterfaceAbi,
  proxy: string,
  resolvers: string[],
  blockNumber: number,
  probes: string[] = [],
  concurrency: number = DEFAULTS.CONCURRENCY,
  opts: { recordsFromBlock?: number; logChunk?: number } = {}
): Promise<Snapshot> {
  probes = uniqueAddresses(probes); // a repeated probe would get two entries, of which the replay updates one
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

  const storage = await readRawV2Storage(provider, proxy, blockNumber, nextWatcherId, nextProjectId, concurrency);
  if (opts.recordsFromBlock !== undefined) {
    if (opts.recordsFromBlock > blockNumber) throw new Error(`RECORDS_FROM_BLOCK ${opts.recordsFromBlock} is after the snapshot block ${blockNumber}`);
    const iface = new Interface(abi);
    const logs = await registryLogs(provider, proxy, opts.recordsFromBlock, blockNumber, opts.logChunk ?? DEFAULTS.LOG_CHUNK, attestationTopics(iface));
    storage.recordsFromBlock = opts.recordsFromBlock;
    storage.records = await readRecordsRaw(provider, proxy, attestationUids(iface, logs), blockNumber, concurrency);
  }
  let registryVersion: "v1" | "v2" = "v2";
  try {
    await call("getPendingEnergyTypeAdmin");
  } catch (error) {
    // Only a revert (missing function on v1) means v1; transport errors propagate.
    const reverted = (error as { code?: string }).code === "CALL_EXCEPTION" || /revert/i.test((error as Error).message);
    if (!reverted) throw error;
    registryVersion = "v1";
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
      probes,
      takenAt: new Date().toISOString(),
      registryVersion,
    },
    values: jsonSafe(values) as Record<string, unknown>,
    storage,
  };
}

/** Reads slots 22-26 and their per-watcher / per-project entries (slot 22 is keyed by UID: only its own word). */
export async function readRawV2Storage(
  provider: Provider,
  proxy: string,
  blockNumber: number,
  nextWatcherId: bigint,
  nextProjectId: bigint,
  concurrency: number = DEFAULTS.CONCURRENCY
): Promise<RawV2Storage> {
  const read = (slot: bigint | string) => provider.getStorage(proxy, slot, blockNumber);
  const storage: RawV2Storage = { slots: {}, suspended: {}, pendingWatcherOwner: {}, pendingEnergyTypeAdmin: ZeroAddress, pendingProjectTransfer: {} };
  for (const slot of Object.values(V2_SLOTS)) storage.slots[slot.toString()] = await read(slot);
  storage.pendingEnergyTypeAdmin = getAddress("0x" + storage.slots[V2_SLOTS.PENDING_ENERGY_TYPE_ADMIN.toString()].slice(-40));
  const tasks: Array<() => Promise<void>> = [];
  for (let w = 1n; w < nextWatcherId; w++) {
    const id = w.toString();
    tasks.push(async () => {
      if (BigInt(await read(uint64MappingSlot(w, V2_SLOTS.SUSPENDED_WATCHERS))) !== 0n) storage.suspended[id] = true;
      const pending = getAddress("0x" + (await read(uint64MappingSlot(w, V2_SLOTS.PENDING_WATCHER_OWNERS))).slice(-40));
      if (pending !== ZeroAddress) storage.pendingWatcherOwner[id] = pending;
    });
  }
  for (let p = 1n; p < nextProjectId; p++) {
    const id = p.toString();
    tasks.push(async () => {
      const base = BigInt(uint64MappingSlot(p, V2_SLOTS.PENDING_PROJECT_TRANSFERS));
      const word0 = BigInt(await read(base));
      const to = (word0 >> 160n) & 0xffffffffffffffffn;
      if (to === 0n) return;
      const from = BigInt(await read(base + 1n)) & 0xffffffffffffffffn;
      const proposer = getAddress("0x" + (word0 & ((1n << 160n) - 1n)).toString(16).padStart(40, "0"));
      storage.pendingProjectTransfer[id] = { toWatcherId: to.toString(), fromWatcherId: from.toString(), proposer };
    });
  }
  await mapLimit(tasks, concurrency);
  // Deterministic key order (tasks finish in any order)
  const sorted = <T>(r: Record<string, T>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => Number(BigInt(a) - BigInt(b))));
  return { ...storage, suspended: sorted(storage.suspended), pendingWatcherOwner: sorted(storage.pendingWatcherOwner), pendingProjectTransfer: sorted(storage.pendingProjectTransfer) };
}

/** v2 state that v1 views cannot read; replayEvents derives its expected value from v2 events. */
export interface V2Expectations {
  pendingEnergyTypeAdmin: string;
  pendingWatcherOwner: Record<string, string>;
  suspended: Record<string, boolean>;
  /** projectId -> pending project transfer; absent or toWatcherId "0" = none. */
  pendingProjectTransfer: Record<string, PendingTransfer>;
}

/** Attestation storage the v1 views cannot read, as the events of the window leave it (UIDs lower-case). */
export interface AttestationExpectations {
  /** Every EnergyReplaced of the window, in log order: getReplacementUID(oldUid) must be newUid. */
  replacements: Array<{ oldUid: string; newUid: string }>;
  /**
   * "projectId:fromTimestamp" -> the last UID the window put there and its end: getAttestedPeriodStartUID must
   * return uid, and getAttestedPeriodUID(projectId, fromTimestamp, toTimestamp) too (legacy map for v1 units).
   */
  periodStarts: Record<string, { uid: string; toTimestamp: string }>;
  /** UIDs introduced after the upgrade: getAttestationRecord(uid) must be (toTimestamp, energyWh). */
  records: Array<{ uid: string; toTimestamp: string; energyWh: string }>;
  /** UIDs that must have no v2 record: introduced before the upgrade, or replaced without being introduced after it. */
  withoutRecord: string[];
  /** UIDs introduced in the window and never replaced in it: getReplacementUID must be 0x0. */
  unreplaced: string[];
  /**
   * Every UID of the snapshot's slot-22 scan that the window did not record under v2: getAttestationRecord(uid) must
   * still be its snapshot value (records are never overwritten or deleted). Empty without a scan.
   */
  snapshotRecords: Array<{ uid: string } & AttestationRecordValue>;
  /**
   * UIDs older than the snapshot, replaced in the window, whose slot-22 record the snapshot cannot tell: outside its
   * scan (RECORDS_FROM_BLOCK after the event that introduced them), or no scan on a v2 snapshot. A v1 snapshot
   * without a scan checks them for absence instead (withoutRecord), as before the scan existed.
   */
  underivable: string[];
  /** RECORDS_FROM_BLOCK of the snapshot (undefined = no scan). */
  recordsFromBlock?: number;
}

export interface Replay {
  /** Snapshot values with every event applied: what the verification block must show. */
  expected: Record<string, unknown>;
  v2: V2Expectations;
  attestations: AttestationExpectations;
  /** Implementations announced by Upgraded, in log order, with their block numbers. */
  upgrades: Array<{ implementation: string; blockNumber: number }>;
  initialized: number;
  /** Events the replay cannot apply (unknown event, or one that refers to an id the expected state lacks). */
  problems: string[];
  applied: number;
}

const add = (a: string, b: bigint) => (BigInt(a) + b).toString();

const NO_TRANSFER: PendingTransfer = { toWatcherId: "0", fromWatcherId: "0", proposer: ZeroAddress };

/** Canonical chain order of logs. */
const byLogPosition = (x: Log, y: Log) => x.blockNumber - y.blockNumber || x.index - y.index;

/**
 * Replays the registry events logged after the snapshot (in log order) onto the snapshot values, so the result can
 * be compared field by field with the state read afterwards. Each event is also checked against the expected state
 * it applies to: its "previous" fields (previous owner, source watcher, current admin, old energy, …) and the
 * contract's preconditions (not already suspended, attester not already added, next id, chain tip, …) must hold,
 * otherwise a problem is recorded. A slot forged without an event is therefore caught when a later event states
 * its previous value or depends on it as a precondition. The v2-only state starts from the snapshot's raw slots
 * 23-26 (before.storage; zero when absent), so flags left by an earlier v2 period (re-upgrade after a rollback) and
 * the state of a v2 proxy (v2 -> v2.x) are expected. Events before the proxy's Upgraded to a new implementation
 * follow the snapshot's registryVersion: v1 (the default) = one-step watcher, admin and project transfers that leave
 * slots 24-26 untouched, no suspension or registered-project checks; v2 = the two-step rules. The registry owner is
 * Ownable2Step in both versions.
 *
 * Checked preconditions: previous owner / admin / watcher owner, the pending one on a v2 accept, suspension state
 * (suspend, unsuspend; no attestation, project registration or project transfer touching a suspended watcher;
 * replacement is allowed while suspended), attester add/remove flips the probe's right, energy type registered
 * (removal, v2 registration, project registration), next ids, registered project, chain tip, project energy type,
 * and for a replacement: oldUid not already replaced in the window, oldUid is the UID the window last put at its
 * period start, and, for UIDs introduced in the window, the same project and period and the recorded energy.
 *
 * Not detectable from events: who sent a transaction (events carry no msg.sender, so a forged owner, admin or
 * watcher owner that acts and is restored before the verification block goes unseen); a forged value that a later
 * event overwrites without stating the previous one (metadata URI, resolver authorization, a v1
 * EnergyTypeRegistered over a registered type, attester rights of non-probe addresses); the occupant, project,
 * period and energy of a UID older than the snapshot, beyond what the contract itself enforces on replacement. With
 * the snapshot's slot-22 scan (storage.records), a v2 replacement of such a UID must end at its recorded toTimestamp
 * and subtract its recorded energy, and its record must still be there (snapshotRecords); a v1 unit (no record) is
 * trusted as emitted, as the contract does. Without a scan its oldEnergyWh is trusted as emitted, and on a v1
 * snapshot a v2 record forged on it is caught by the hasAttestationRecord absence check only if it is still there at
 * the verification block.
 */
export function replayEvents(iface: Interface, before: Snapshot, logs: Log[]): Replay {
  const expected = JSON.parse(JSON.stringify(before.values)) as Record<string, unknown>;
  // Deduplicated as readRegistryState does; a snapshot with repeated probes keeps the first entry of each.
  const rawProbes = (before.meta.probes ?? []).map((a) => getAddress(a));
  const probes = uniqueAddresses(rawProbes);
  if (probes.length !== rawProbes.length) {
    for (const value of Object.values(expected)) {
      const v = value as { attesters?: boolean[] } | null;
      if (v && Array.isArray(v.attesters)) v.attesters = probes.map((a) => v.attesters![rawProbes.indexOf(a)]);
    }
  }
  const seed = before.storage;
  const v2: V2Expectations = {
    pendingEnergyTypeAdmin: seed ? getAddress(seed.pendingEnergyTypeAdmin) : ZeroAddress,
    pendingWatcherOwner: Object.fromEntries(Object.entries(seed?.pendingWatcherOwner ?? {}).map(([k, a]) => [k, getAddress(a)])),
    suspended: { ...(seed?.suspended ?? {}) },
    pendingProjectTransfer: Object.fromEntries(Object.entries(seed?.pendingProjectTransfer ?? {}).map(([k, t]) => [k, { ...t, proposer: getAddress(t.proposer) }])),
  };
  const snapshotIsV2 = before.meta.registryVersion === "v2";
  // On a v1 snapshot, a set slot 24-26 entry was left by an earlier v2 period (rollback): after the re-upgrade it
  // can be accepted again, which the contract allows but nobody re-approved. Accepting it is reported as a
  // problem until a new proposal (or a cancel) replaces it. Keys: "admin", "watcher:<id>", "project:<id>".
  const stale = new Set<string>();
  if (!snapshotIsV2 && seed) {
    if (getAddress(seed.pendingEnergyTypeAdmin) !== ZeroAddress) stale.add("admin");
    for (const id of Object.keys(seed.pendingWatcherOwner)) stale.add(`watcher:${id}`);
    for (const id of Object.keys(seed.pendingProjectTransfer)) stale.add(`project:${id}`);
  }
  const staleAccept = (key: string, at: string, what: string) =>
    expect(!stale.has(key), `${at}: ${what} accepts a proposal left in storage by an earlier v2 period (stale since the rollback; neutralize it before running this check, see docs/UPGRADE-v2.md section 5)`);
  const upgrades: Replay["upgrades"] = [];
  const problems: string[] = [];
  // UIDs introduced in the window (lower-case) -> where and with what energy; older UIDs are not in the snapshot.
  const introduced = new Map<string, { projectId: string; from: string; to: string; energyWh: bigint }>();
  const replacedBy = new Map<string, string>(); // every oldUid replaced in the window -> its newUid
  const v2Introduced = new Set<string>(); // UIDs introduced after the upgrade (they carry a v2 record)
  const attestations: AttestationExpectations = {
    replacements: [],
    periodStarts: {},
    records: [],
    withoutRecord: [],
    unreplaced: [],
    snapshotRecords: [],
    underivable: [],
    recordsFromBlock: seed?.recordsFromBlock,
  };
  // Slot 22 at the snapshot for the UIDs its event scan named (undefined: no scan).
  const snapshotRecords = seed?.records;
  let upgraded = false;
  /** v2 rules apply: the snapshot proxy already ran v2, or it was upgraded after the snapshot. */
  const v2Rules = () => snapshotIsV2 || upgraded;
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
  // v1 does not enforce suspension (a flag left by an earlier v2 period has no effect until v2 runs again).
  const notSuspended = (watcherId: unknown, at: string, what: string) =>
    expect(!v2Rules() || !v2.suspended[String(watcherId)], `${at}: ${what} but watcher ${watcherId} is suspended in the expected state`);
  const introduce = (uid: string, projectId: string, from: string, to: string, energyWh: bigint) => {
    introduced.set(uid, { projectId, from, to, energyWh });
    attestations.periodStarts[`${projectId}:${from}`] = { uid, toTimestamp: to };
    if (v2Rules()) {
      v2Introduced.add(uid);
      attestations.records.push({ uid, toTimestamp: to, energyWh: energyWh.toString() });
    }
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
        if (v2Rules()) expect((expected[key] as { registered: boolean }).registered === false, `${at}: EnergyTypeRegistered ${a.id} but it is already registered in the expected state`);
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
        stale.delete("admin");
        break;
      case "EnergyTypeAdminTransferred":
        expect(getAddress(a.previousAdmin) === expected.energyTypeAdmin, `${at}: EnergyTypeAdminTransferred from ${a.previousAdmin} but the expected admin is ${expected.energyTypeAdmin}`);
        // v1 transfers in one step and never touches slot 25; since v2 only the pending admin can accept.
        if (v2Rules()) {
          expect(getAddress(a.newAdmin) === v2.pendingEnergyTypeAdmin, `${at}: EnergyTypeAdminTransferred to ${a.newAdmin} but the expected pending admin is ${v2.pendingEnergyTypeAdmin}`);
          staleAccept("admin", at, `EnergyTypeAdminTransferred to ${a.newAdmin}`);
          v2.pendingEnergyTypeAdmin = ZeroAddress;
          stale.delete("admin");
        }
        expected.energyTypeAdmin = getAddress(a.newAdmin);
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
        stale.delete(`watcher:${a.watcherId}`);
        break;
      }
      case "WatcherOwnershipTransferred": {
        const w = watcher(a.watcherId, at);
        if (!w) break;
        const id = a.watcherId.toString();
        expect(getAddress(a.previousOwner) === w.owner, `${at}: WatcherOwnershipTransferred watcher ${id} from ${a.previousOwner} but the expected owner is ${w.owner}`);
        // v1 transfers in one step and never touches slot 24.
        if (v2Rules()) {
          const pending = v2.pendingWatcherOwner[id] ?? ZeroAddress;
          expect(getAddress(a.newOwner) === pending, `${at}: WatcherOwnershipTransferred watcher ${id} to ${a.newOwner} but the expected pending owner is ${pending}`);
          staleAccept(`watcher:${id}`, at, `WatcherOwnershipTransferred watcher ${id} to ${a.newOwner}`);
          v2.pendingWatcherOwner[id] = ZeroAddress;
          stale.delete(`watcher:${id}`);
        }
        w.owner = getAddress(a.newOwner);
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
        const type = expected[`energyType:${a.energyType}`] as { registered: boolean } | undefined;
        expect(a.energyType.toString() === "0" || type?.registered === true, `${at}: ProjectRegistered ${id} with energy type ${a.energyType}, which is not registered in the expected state`);
        notSuspended(a.watcherId, at, `ProjectRegistered ${id}`);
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
        notSuspended(a.fromWatcherId, at, `ProjectTransferred project ${id}`);
        if (a.toWatcherId.toString() !== a.fromWatcherId.toString()) notSuspended(a.toWatcherId, at, `ProjectTransferred project ${id}`);
        // v2: emitted by acceptProjectTransfer, which needs the matching proposal and clears it. v1 (one-step
        // transferProject) never touches slot 26.
        // The proposal must still be valid: same target, same source, source still owned by the proposer.
        if (v2Rules()) {
          const pending = v2.pendingProjectTransfer[id] ?? NO_TRANSFER;
          expect(
            pending.toWatcherId === a.toWatcherId.toString() && pending.fromWatcherId === a.fromWatcherId.toString() && pending.proposer === from.owner,
            `${at}: ProjectTransferred project ${id} from watcher ${a.fromWatcherId} (owner ${from.owner}) to watcher ${a.toWatcherId} but the expected pending transfer is ${JSON.stringify(pending)}`
          );
          staleAccept(`project:${id}`, at, `ProjectTransferred project ${id} to watcher ${a.toWatcherId}`);
          delete v2.pendingProjectTransfer[id];
          stale.delete(`project:${id}`);
        }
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
      case "ProjectTransferProposed":
      case "ProjectTransferCancelled": {
        const id = a.projectId.toString();
        // Cancelling is allowed on a deregistered project; proposing is not.
        const p = parsed.name === "ProjectTransferProposed" ? registeredProject(a.projectId, at, parsed.name) : project(a.projectId, at);
        if (!p || !watcher(a.fromWatcherId, at) || !watcher(a.toWatcherId, at)) break;
        expect(p.watcherId === a.fromWatcherId.toString(), `${at}: ${parsed.name} project ${id} from watcher ${a.fromWatcherId} but the expected watcher is ${p.watcherId}`);
        if (parsed.name === "ProjectTransferProposed") {
          const from = watcher(a.fromWatcherId, at)!;
          expect(getAddress(a.proposer) === from.owner, `${at}: ProjectTransferProposed project ${id} by ${a.proposer} but the expected owner of watcher ${a.fromWatcherId} is ${from.owner}`);
          notSuspended(a.fromWatcherId, at, `ProjectTransferProposed project ${id}`);
          notSuspended(a.toWatcherId, at, `ProjectTransferProposed project ${id}`);
          v2.pendingProjectTransfer[id] = { toWatcherId: a.toWatcherId.toString(), fromWatcherId: a.fromWatcherId.toString(), proposer: getAddress(a.proposer) };
          stale.delete(`project:${id}`);
        } else {
          // Cancel names the current source watcher and the pending target (the proposal may be stale).
          const pending = v2.pendingProjectTransfer[id] ?? NO_TRANSFER;
          expect(pending.toWatcherId === a.toWatcherId.toString(), `${at}: ProjectTransferCancelled project ${id} to watcher ${a.toWatcherId} but the expected pending transfer is ${JSON.stringify(pending)}`);
          delete v2.pendingProjectTransfer[id];
          stale.delete(`project:${id}`);
        }
        break;
      }
      case "EnergyAttested": {
        const p = v2Rules() ? registeredProject(a.projectId, at, "EnergyAttested") : project(a.projectId, at);
        if (!p) break;
        expect(p.lastTimestamp === "0" || p.lastTimestamp === a.fromTimestamp.toString(), `${at}: EnergyAttested project ${a.projectId} from ${a.fromTimestamp} but the expected chain tip is ${p.lastTimestamp}`);
        expect(a.energyType.toString() === p.energyType, `${at}: EnergyAttested project ${a.projectId} with energy type ${a.energyType} but the expected type is ${p.energyType}`);
        notSuspended(p.watcherId, at, `EnergyAttested project ${a.projectId}`);
        moveTotal(p, BigInt(a.energyType), BigInt(a.energyWh), at);
        p.lastTimestamp = a.toTimestamp.toString();
        introduce(a.uid.toLowerCase(), a.projectId.toString(), a.fromTimestamp.toString(), a.toTimestamp.toString(), BigInt(a.energyWh));
        break;
      }
      case "EnergyReplaced": {
        // Allowed while the watcher is suspended (the contract lets it correct its data).
        const p = v2Rules() ? registeredProject(a.projectId, at, "EnergyReplaced") : project(a.projectId, at);
        if (!p) break;
        const oldUid = a.oldUid.toLowerCase();
        const [projectId, from, to] = [a.projectId.toString(), a.fromTimestamp.toString(), a.toTimestamp.toString()];
        const earlier = replacedBy.get(oldUid);
        expect(earlier === undefined, `${at}: EnergyReplaced of ${a.oldUid} but it was already replaced by ${earlier} in the window`);
        const occupant = attestations.periodStarts[`${projectId}:${from}`]?.uid;
        expect(occupant === undefined || occupant === oldUid, `${at}: EnergyReplaced of ${a.oldUid} but the expected UID at project ${projectId} period start ${from} is ${occupant}`);
        const known = introduced.get(oldUid);
        if (known) {
          expect(
            known.projectId === projectId && known.from === from && known.to === to,
            `${at}: EnergyReplaced of ${a.oldUid} for project ${projectId} [${from}, ${to}) but it was attested for project ${known.projectId} [${known.from}, ${known.to})`
          );
          expect(known.energyWh === BigInt(a.oldEnergyWh), `${at}: EnergyReplaced of ${a.oldUid} subtracts ${a.oldEnergyWh} Wh but that attestation recorded ${known.energyWh} Wh`);
        } else if (snapshotRecords) {
          // Older than the snapshot: its slot-22 record at the snapshot (from the scan) decides what v2 enforces.
          const rec = snapshotRecords[oldUid];
          if (rec === undefined) {
            if (!attestations.underivable.includes(oldUid)) attestations.underivable.push(oldUid);
          } else if (rec.toTimestamp !== "0" && v2Rules()) {
            expect(rec.toTimestamp === to, `${at}: EnergyReplaced of ${a.oldUid} for period end ${to} but its slot-22 record at the snapshot ends at ${rec.toTimestamp}`);
            expect(rec.energyWh === BigInt(a.oldEnergyWh).toString(), `${at}: EnergyReplaced of ${a.oldUid} subtracts ${a.oldEnergyWh} Wh but its slot-22 record at the snapshot holds ${rec.energyWh} Wh`);
          }
        }
        moveTotal(p, BigInt(p.energyType), BigInt(a.newEnergyWh) - BigInt(a.oldEnergyWh), at);
        replacedBy.set(oldUid, a.newUid.toLowerCase());
        attestations.replacements.push({ oldUid, newUid: a.newUid.toLowerCase() });
        introduce(a.newUid.toLowerCase(), projectId, from, to, BigInt(a.newEnergyWh));
        break;
      }
      default:
        applied--;
        problems.push(`${at}: event ${parsed.name} is not handled by the replay`);
    }
  }
  // A UID replaced in the window but older than the snapshot has a record only if v2 recorded it. With a slot-22 scan
  // the snapshot says which (snapshotRecords below; outside the scan: underivable). Without one, only a v1 snapshot
  // checks it, for absence (right for a first upgrade; a re-upgrade needs the scan); a v2 snapshot cannot tell.
  const older = [...replacedBy.keys()].filter((uid) => !introduced.has(uid));
  const olderReplaced = snapshotRecords || snapshotIsV2 ? [] : older;
  if (!snapshotRecords && snapshotIsV2) attestations.underivable = older;
  attestations.withoutRecord = [...new Set([...introduced.keys(), ...olderReplaced])].filter((uid) => !v2Introduced.has(uid) && !snapshotRecords?.[uid]);
  for (const [uid, rec] of Object.entries(snapshotRecords ?? {})) if (!v2Introduced.has(uid)) attestations.snapshotRecords.push({ uid, ...rec });
  attestations.unreplaced = [...introduced.keys()].filter((uid) => !replacedBy.has(uid));
  return { expected, v2, attestations, upgrades, initialized, problems, applied };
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
  opts: { newImplementation?: string; knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string }; concurrency?: number }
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
  opts: { knownAttestation?: { projectId: string; fromTimestamp: string; toTimestamp: string; uid: string }; concurrency?: number },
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
    `getPendingEnergyTypeAdmin() = ${replay.v2.pendingEnergyTypeAdmin} (the snapshot's raw slot 25 plus the v2 events since the snapshot; found ${pendingAdmin})`,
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
    `isWatcherSuspended / getPendingWatcherOwner match the snapshot's raw slots 23-24 plus the v2 events since the snapshot for every watcher (false / 0x0 otherwise)${watcherIssues.length ? ": " + watcherIssues.join("; ") : ""}`,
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
  const transferIssues: string[] = [];
  for (let p = 1n; p < nextProjectId; p++) {
    const id = p.toString();
    const [to, from, proposer] = await call("getPendingProjectTransfer", p);
    const found = { toWatcherId: to.toString(), fromWatcherId: from.toString(), proposer: getAddress(proposer) };
    if (JSON.stringify(found) !== JSON.stringify(replay.v2.pendingProjectTransfer[id] ?? NO_TRANSFER)) transferIssues.push(`project ${id} pending transfer ${JSON.stringify(found)}`);
  }
  checks.push([
    `getPendingProjectTransfer matches the snapshot's raw slot 26 plus the v2 events since the snapshot for every project (none otherwise)${transferIssues.length ? ": " + transferIssues.join("; ") : ""}`,
    transferIssues.length === 0,
  ]);
  // Attestation storage written in the window (v2-only views; also covers UIDs older than the snapshot).
  const { replacements, periodStarts, records, withoutRecord, unreplaced, snapshotRecords, underivable, recordsFromBlock } = replay.attestations;
  const replacementIssues: string[] = [];
  for (const r of replacements) {
    const found = await call("getReplacementUID", r.oldUid);
    if (!sameBytes32(found, r.newUid)) replacementIssues.push(`${r.oldUid} -> ${found}, event said ${r.newUid}`);
  }
  checks.push([
    `getReplacementUID(oldUid) = newUid for the ${replacements.length} EnergyReplaced event(s) since the snapshot${replacementIssues.length ? ": " + replacementIssues.join("; ") : ""}`,
    replacementIssues.length === 0,
  ]);
  const startIssues: string[] = [];
  const periodIssues: string[] = [];
  for (const [key, { uid, toTimestamp }] of Object.entries(periodStarts)) {
    const [projectId, from] = key.split(":");
    const found = await call("getAttestedPeriodStartUID", projectId, from);
    if (!sameBytes32(found, uid)) startIssues.push(`project ${projectId} start ${from} = ${found}, events say ${uid}`);
    const period = await call("getAttestedPeriodUID", projectId, from, toTimestamp);
    if (!sameBytes32(period, uid)) periodIssues.push(`project ${projectId} [${from}, ${toTimestamp}) = ${period}, events say ${uid}`);
  }
  checks.push([
    `getAttestedPeriodStartUID = the last UID the events put at each of the ${Object.keys(periodStarts).length} period start(s) written since the snapshot${startIssues.length ? ": " + startIssues.join("; ") : ""}`,
    startIssues.length === 0,
  ]);
  checks.push([
    `getAttestedPeriodUID(p, from, to) = that UID for each of those period start(s) (v1 units: legacy period map)${periodIssues.length ? ": " + periodIssues.join("; ") : ""}`,
    periodIssues.length === 0,
  ]);
  const recordIssues: string[] = [];
  for (const r of records) {
    const [toTimestamp, energyWh] = await call("getAttestationRecord", r.uid);
    if (toTimestamp.toString() !== r.toTimestamp || energyWh.toString() !== r.energyWh) {
      recordIssues.push(`${r.uid} = (${toTimestamp}, ${energyWh}), event said (${r.toTimestamp}, ${r.energyWh})`);
    }
  }
  checks.push([
    `getAttestationRecord(uid) = (toTimestamp, energyWh) of the event for the ${records.length} attestation(s) since the upgrade${recordIssues.length ? ": " + recordIssues.join("; ") : ""}`,
    recordIssues.length === 0,
  ]);
  const presentRecords: string[] = [];
  for (const uid of withoutRecord) if ((await call("hasAttestationRecord", uid)) !== false) presentRecords.push(uid);
  checks.push([
    `hasAttestationRecord(uid) = false for the ${withoutRecord.length} UID(s) of the window that v2 never recorded (introduced before the upgrade, or replaced without being introduced after it)${presentRecords.length ? ": " + presentRecords.join(", ") : ""}`,
    presentRecords.length === 0,
  ]);
  if (recordsFromBlock !== undefined) {
    const changed: string[] = [];
    const found = await mapLimit(
      snapshotRecords.map((r) => async () => (await call("getAttestationRecord", r.uid)) as [bigint, bigint]),
      opts.concurrency ?? DEFAULTS.CONCURRENCY
    );
    snapshotRecords.forEach((r, i) => {
      const [toTimestamp, energyWh] = found[i];
      if (toTimestamp.toString() !== r.toTimestamp || energyWh.toString() !== r.energyWh) {
        changed.push(`${r.uid} = (${toTimestamp}, ${energyWh}), snapshot slot 22 (${r.toTimestamp}, ${r.energyWh})`);
      }
    });
    const withRecord = snapshotRecords.filter((r) => r.toTimestamp !== "0").length;
    checks.push([
      `getAttestationRecord(uid) = its slot-22 value at the snapshot for the ${snapshotRecords.length} UID(s) of the snapshot's event scan from block ${recordsFromBlock} not recorded again in the window (${withRecord} with a record, ${snapshotRecords.length - withRecord} without)${changed.length ? ": " + changed.join("; ") : ""}`,
      changed.length === 0,
    ]);
  }
  if (recordsFromBlock !== undefined || underivable.length) {
    const why = recordsFromBlock !== undefined
      ? `outside the snapshot's event scan from block ${recordsFromBlock}: introduced before it, check their record by hand (docs/UPGRADE-v2.md section 5)`
      : "v2 snapshot without a slot-22 scan (RECORDS_FROM_BLOCK unset, required on v2): check their record by hand (docs/UPGRADE-v2.md section 5)";
    checks.push([
      `slot-22 record known from the snapshot for every UID older than the snapshot that the window replaced (${underivable.length} not derivable${underivable.length ? ", " + why + ": " + underivable.join(", ") : ""})`,
      // A UID whose record the snapshot cannot tell was not checked: a gap of the scan, or no scan on a v2 snapshot.
      underivable.length === 0,
    ]);
  }
  const linked: string[] = [];
  for (const uid of unreplaced) {
    const found = await call("getReplacementUID", uid);
    if (!sameBytes32(found, ZeroHash)) linked.push(`${uid} -> ${found}`);
  }
  checks.push([
    `getReplacementUID(uid) = 0x0 for the ${unreplaced.length} UID(s) introduced in the window and not replaced in it${linked.length ? ": " + linked.join("; ") : ""}`,
    linked.length === 0,
  ]);
  if (opts.knownAttestation) {
    const k = opts.knownAttestation;
    checks.push([
      `KNOWN_ATTESTATION: getAttestedPeriodUID(${k.projectId}, ${k.fromTimestamp}, ${k.toTimestamp}) = ${k.uid}`,
      sameBytes32(await call("getAttestedPeriodUID", k.projectId, k.fromTimestamp, k.toTimestamp), k.uid),
    ]);
    const rec = before.storage?.records?.[k.uid.toLowerCase()];
    const fromWindow = replay.attestations.records.find((r) => r.uid === k.uid.toLowerCase());
    if (fromWindow) {
      // Recorded in the window under v2: its record is the event's.
      const [toTimestamp, energyWh] = await call("getAttestationRecord", k.uid);
      checks.push([
        `KNOWN_ATTESTATION: getAttestationRecord(uid) = (${fromWindow.toTimestamp}, ${fromWindow.energyWh}) of its event in the window`,
        toTimestamp.toString() === fromWindow.toTimestamp && energyWh.toString() === fromWindow.energyWh,
      ]);
    } else if (rec) {
      // In the snapshot's slot-22 scan: its exact record (none for a v1 unit), whatever version the proxy ran.
      const [toTimestamp, energyWh] = await call("getAttestationRecord", k.uid);
      checks.push([
        `KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value at the snapshot (${rec.toTimestamp}, ${rec.energyWh})`,
        toTimestamp.toString() === rec.toTimestamp && energyWh.toString() === rec.energyWh,
      ]);
    } else if (before.meta.registryVersion !== "v2") {
      checks.push(["KNOWN_ATTESTATION: hasAttestationRecord(uid) = false (v1 unit)", (await call("hasAttestationRecord", k.uid)) === false]);
    } else {
      // On a v2 snapshot the known attestation may be a v2 unit with a record: only the scan can tell which.
      const scan = before.storage?.recordsFromBlock;
      checks.push([
        `KNOWN_ATTESTATION: its record is NOT checked: the uid is outside the snapshot's slot-22 scan (${scan === undefined ? "RECORDS_FROM_BLOCK unset" : `from block ${scan}`}); check getAttestationRecord(uid) by hand`,
        false,
      ]);
    }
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
