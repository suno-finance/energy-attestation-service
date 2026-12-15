// v0.0.6
import { BigInt, log } from "@graphprotocol/graph-ts";
import {
  ResolverAuthorized,
  ResolverDeauthorized,
  EnergyTypeRegistered,
  EnergyTypeRemoved,
  EnergyTypeAdminTransferred,
  EnergyTypeAdminTransferStarted,
  WatcherRegistered,
  WatcherOwnershipTransferred,
  WatcherOwnershipTransferStarted,
  WatcherSuspended,
  WatcherUnsuspended,
  ProjectRegistered,
  ProjectDeregistered,
  ProjectTransferred,
  ProjectTransferProposed,
  ProjectTransferCancelled,
  ProjectMetadataURISet,
  AttesterAdded,
  AttesterRemoved,
  WatcherAttesterAdded,
  WatcherAttesterRemoved,
  EnergyAttested,
  EnergyReplaced,
} from "../generated/EnergyRegistry/EnergyRegistry";
import {
  Resolver,
  EnergyType,
  Watcher,
  WatcherOwnershipTransfer,
  WatcherEnergyTypeTotal,
  WatcherSuspension,
  Project,
  EnergyAttestation,
  ProjectAttester,
  WatcherAttester,
  DailyEnergySnapshot,
} from "../generated/schema";
import {
  loadOrCreateProtocol,
  timestampToDateString,
  dayStartTimestamp,
  isSnapshotTimestamp,
  applyEnergy,
  addToGlobals,
} from "./helpers";

// Longest period the uniform fallback will spread day by day. The fallback loops once per UTC
// day, and the registry accepts any uint64 period, so an absurd period must not stall indexing.
const MAX_FALLBACK_DAYS: i64 = 3660;

// ─── Resolvers ────────────────────────────────────────

export function handleResolverAuthorized(event: ResolverAuthorized): void {
  let id = event.params.resolver.toHex();
  let resolver = Resolver.load(id);
  if (resolver == null) {
    resolver = new Resolver(id);
    resolver.authorizedAt = event.block.timestamp;
    resolver.authorizedAtBlock = event.block.number;
    resolver.deauthorizedAt = null;
    resolver.deauthorizedAtBlock = null;
  }
  resolver.authorized = true;
  resolver.save();
}

export function handleResolverDeauthorized(event: ResolverDeauthorized): void {
  let id = event.params.resolver.toHex();
  let resolver = Resolver.load(id);
  if (resolver == null) return;
  resolver.authorized = false;
  resolver.deauthorizedAt = event.block.timestamp;
  resolver.deauthorizedAtBlock = event.block.number;
  resolver.save();
}

// ─── Energy Types ─────────────────────────────────────

export function handleEnergyTypeRegistered(event: EnergyTypeRegistered): void {
  let id = event.params.id.toString();
  let energyType = EnergyType.load(id);
  if (energyType == null) {
    energyType = new EnergyType(id);
    energyType.totalGeneratedWh = BigInt.fromI32(0);
  }
  energyType.name = event.params.name;
  energyType.registered = true;
  energyType.save();
}

export function handleEnergyTypeRemoved(event: EnergyTypeRemoved): void {
  let energyType = EnergyType.load(event.params.id.toString());
  if (energyType == null) return;
  energyType.registered = false;
  energyType.save();
}

export function handleEnergyTypeAdminTransferred(event: EnergyTypeAdminTransferred): void {
  let protocol = loadOrCreateProtocol();
  protocol.energyTypeAdmin = event.params.newAdmin;
  protocol.pendingEnergyTypeAdmin = null;
  protocol.save();
}

// v2: transferEnergyTypeAdmin only proposes. energyTypeAdmin changes on acceptEnergyTypeAdmin
// (EnergyTypeAdminTransferred). A new proposal overwrites the previous one on-chain, so it does here.
export function handleEnergyTypeAdminTransferStarted(event: EnergyTypeAdminTransferStarted): void {
  let protocol = loadOrCreateProtocol();
  protocol.pendingEnergyTypeAdmin = event.params.pendingAdmin;
  protocol.save();
}

// ─── Watchers ─────────────────────────────────────────

export function handleWatcherRegistered(event: WatcherRegistered): void {
  let id = event.params.watcherId.toString();
  let watcher = new Watcher(id);
  watcher.name = event.params.name;
  watcher.owner = event.params.owner;
  watcher.registered = true;
  watcher.totalGeneratedWh = BigInt.fromI32(0);
  watcher.totalConsumedWh = BigInt.fromI32(0);
  watcher.projectCount = 0;
  watcher.attestationCount = 0;
  watcher.pendingOwner = null;
  watcher.suspended = false;
  watcher.suspendedReason = null;
  watcher.suspendedAt = null;
  watcher.activeSuspension = null;
  watcher.energyTypeIds = [];
  watcher.createdAt = event.block.timestamp;
  watcher.createdAtBlock = event.block.number;
  watcher.save();

  let protocol = loadOrCreateProtocol();
  protocol.totalWatchers = protocol.totalWatchers + 1;
  protocol.save();
}

export function handleWatcherOwnershipTransferred(event: WatcherOwnershipTransferred): void {
  let watcherId = event.params.watcherId.toString();
  let watcher = Watcher.load(watcherId);
  if (watcher == null) return;
  watcher.owner = event.params.newOwner;
  watcher.pendingOwner = null;
  watcher.save();

  let transferId = event.transaction.hash.toHex() + "-" + event.logIndex.toString();
  let transfer = new WatcherOwnershipTransfer(transferId);
  transfer.watcher = watcherId;
  transfer.previousOwner = event.params.previousOwner;
  transfer.newOwner = event.params.newOwner;
  transfer.timestamp = event.block.timestamp;
  transfer.blockNumber = event.block.number;
  transfer.txHash = event.transaction.hash;
  transfer.save();
}

// v2: transferWatcherOwnership only proposes; the owner changes on acceptWatcherOwnership
// (WatcherOwnershipTransferred). A new proposal overwrites the previous one on-chain.
export function handleWatcherOwnershipTransferStarted(event: WatcherOwnershipTransferStarted): void {
  let watcher = Watcher.load(event.params.watcherId.toString());
  if (watcher == null) return;
  watcher.pendingOwner = event.params.pendingOwner;
  watcher.save();
}

// ─── Watcher suspension (v2) ──────────────────────────
//
// A suspended watcher keeps all of its data: its own, its projects', attestations and daily
// snapshots stay visible and keep tracking replacements. It is only taken OUT of the global
// aggregates: Protocol.totalGeneratedWh / totalConsumedWh / totalAttestations and
// EnergyType.totalGeneratedWh. There is no on-chain global accumulator, so this is subgraph-only.
//   WatcherSuspended   -> subtract the watcher's current contribution from the globals.
//   WatcherUnsuspended -> add its (then current) contribution back.
//   while suspended    -> replacements move only watcher/project figures (see applyEnergy).
// Events are applied in log order, so suspend/replace/unsuspend in one block or tx stay exact.
// Protocol.totalWatchers / totalProjects count registrations and are not affected.

function moveWatcherGlobals(watcher: Watcher, sign: i32): void {
  let factor = BigInt.fromI32(sign);
  let ids = watcher.energyTypeIds;
  for (let i = 0; i < ids.length; i++) {
    let byType = WatcherEnergyTypeTotal.load(watcher.id + "-" + ids[i]);
    if (byType != null) addToGlobals(ids[i], byType.totalGeneratedWh.times(factor), 0);
  }
  addToGlobals(null, watcher.totalConsumedWh.times(factor), sign * watcher.attestationCount);
}

export function handleWatcherSuspended(event: WatcherSuspended): void {
  let watcher = Watcher.load(event.params.watcherId.toString());
  if (watcher == null) return;
  if (watcher.suspended) {
    log.warning("WatcherSuspended: watcher {} is already suspended; ignoring", [watcher.id]);
    return;
  }
  moveWatcherGlobals(watcher, -1);

  let suspensionId = event.transaction.hash.toHex() + "-" + event.logIndex.toString();
  let suspension = new WatcherSuspension(suspensionId);
  suspension.watcher = watcher.id;
  suspension.reason = event.params.reason;
  suspension.suspendedAt = event.block.timestamp;
  suspension.suspendedAtBlock = event.block.number;
  suspension.suspendedTxHash = event.transaction.hash;
  suspension.unsuspendedAt = null;
  suspension.unsuspendedAtBlock = null;
  suspension.unsuspendedTxHash = null;
  suspension.save();

  watcher.suspended = true;
  watcher.suspendedReason = event.params.reason;
  watcher.suspendedAt = event.block.timestamp;
  watcher.activeSuspension = suspensionId;
  watcher.save();
}

export function handleWatcherUnsuspended(event: WatcherUnsuspended): void {
  let watcher = Watcher.load(event.params.watcherId.toString());
  if (watcher == null) return;
  if (!watcher.suspended) {
    log.warning("WatcherUnsuspended: watcher {} is not suspended; ignoring", [watcher.id]);
    return;
  }
  moveWatcherGlobals(watcher, 1);

  let suspensionId = watcher.activeSuspension;
  if (suspensionId != null) {
    let suspension = WatcherSuspension.load(suspensionId!);
    if (suspension != null) {
      suspension.unsuspendedAt = event.block.timestamp;
      suspension.unsuspendedAtBlock = event.block.number;
      suspension.unsuspendedTxHash = event.transaction.hash;
      suspension.save();
    }
  }

  watcher.suspended = false;
  watcher.suspendedReason = null;
  watcher.suspendedAt = null;
  watcher.activeSuspension = null;
  watcher.save();
}

// ─── Projects ─────────────────────────────────────────

export function handleProjectRegistered(event: ProjectRegistered): void {
  let projectId = event.params.projectId.toString();
  let watcherId = event.params.watcherId.toString();

  let project = new Project(projectId);
  project.watcher = watcherId;
  project.name = event.params.name;
  project.registered = true;
  project.totalGeneratedWh = BigInt.fromI32(0);
  project.totalConsumedWh = BigInt.fromI32(0);
  project.lastToTimestamp = BigInt.fromI32(0);
  project.metadataURI = null;
  project.attestationCount = 0;
  project.createdAt = event.block.timestamp;
  project.createdAtBlock = event.block.number;
  project.pendingTransferTo = null;
  project.pendingTransferProposer = null;
  // energyType=0 means consumer (no generation source) — leave null
  project.energyType = event.params.energyType != 0
    ? event.params.energyType.toString()
    : null;
  project.save();

  let watcher = Watcher.load(watcherId);
  if (watcher != null) {
    watcher.projectCount = watcher.projectCount + 1;
    watcher.save();
  }

  let protocol = loadOrCreateProtocol();
  protocol.totalProjects = protocol.totalProjects + 1;
  protocol.save();
}

export function handleProjectDeregistered(event: ProjectDeregistered): void {
  let project = Project.load(event.params.projectId.toString());
  if (project == null) return;
  project.registered = false;
  project.save();
}

export function handleProjectTransferred(event: ProjectTransferred): void {
  let project = Project.load(event.params.projectId.toString());
  if (project == null) return;

  let fromWatcherId = event.params.fromWatcherId.toString();
  let toWatcherId = event.params.toWatcherId.toString();
  let fromWatcher = Watcher.load(fromWatcherId);
  let toWatcher = Watcher.load(toWatcherId);

  // A self-transfer is valid on-chain (the registry has no from != to check) and leaves every
  // figure and count unchanged, so it must not touch them here either.
  if (fromWatcherId != toWatcherId && fromWatcher != null && toWatcher != null) {
    // Moves the project's figures between the two watchers. The registry forbids transfers from
    // or to a suspended watcher; if the index ever sees one, applyEnergy still keeps the globals
    // consistent (only non-suspended watchers count toward them).
    let wh = project.energyType != null ? project.totalGeneratedWh : project.totalConsumedWh;
    let zero = BigInt.fromI32(0);
    applyEnergy(fromWatcher, project.energyType, zero.minus(wh), -project.attestationCount);
    applyEnergy(toWatcher, project.energyType, wh, project.attestationCount);
    // applyEnergy saved both entities; reload before the project count changes
    fromWatcher = Watcher.load(fromWatcherId)!;
    toWatcher = Watcher.load(toWatcherId)!;
    fromWatcher.projectCount = fromWatcher.projectCount - 1;
    toWatcher.projectCount = toWatcher.projectCount + 1;
    fromWatcher.save();
    toWatcher.save();
  }

  project.watcher = toWatcherId;
  // v2: emitted by acceptProjectTransfer, which clears the proposal (v1's one-step transfer had none)
  project.pendingTransferTo = null;
  project.pendingTransferProposer = null;
  project.save();
}

// v2: proposeProjectTransfer only proposes; the project moves on acceptProjectTransfer
// (ProjectTransferred). A new proposal overwrites the previous one on-chain, so it does here.
export function handleProjectTransferProposed(event: ProjectTransferProposed): void {
  let project = Project.load(event.params.projectId.toString());
  if (project == null) return;
  project.pendingTransferTo = event.params.toWatcherId.toString();
  project.pendingTransferProposer = event.params.proposer;
  project.save();
}

export function handleProjectTransferCancelled(event: ProjectTransferCancelled): void {
  let project = Project.load(event.params.projectId.toString());
  if (project == null) return;
  project.pendingTransferTo = null;
  project.pendingTransferProposer = null;
  project.save();
}

export function handleProjectMetadataURISet(event: ProjectMetadataURISet): void {
  let project = Project.load(event.params.projectId.toString());
  if (project == null) return;
  project.metadataURI = event.params.uri;
  project.save();
}

// ─── Attesters ────────────────────────────────────────

export function handleAttesterAdded(event: AttesterAdded): void {
  // projectId=0 was the old sentinel for watcher-wide scope — now handled by WatcherAttesterAdded
  if (event.params.projectId.equals(BigInt.fromI32(0))) return;

  let id = event.params.projectId.toString() + "-" + event.params.attester.toHex();
  let attester = ProjectAttester.load(id);
  if (attester == null) {
    attester = new ProjectAttester(id);
    attester.project = event.params.projectId.toString();
    attester.attester = event.params.attester;
    attester.addedAt = event.block.timestamp;
    attester.addedAtBlock = event.block.number;
  }
  attester.active = true;
  attester.save();
}

export function handleAttesterRemoved(event: AttesterRemoved): void {
  if (event.params.projectId.equals(BigInt.fromI32(0))) return;

  let id = event.params.projectId.toString() + "-" + event.params.attester.toHex();
  let attester = ProjectAttester.load(id);
  if (attester == null) return;
  attester.active = false;
  attester.save();
}

export function handleWatcherAttesterAdded(event: WatcherAttesterAdded): void {
  let id = event.params.watcherId.toString() + "-" + event.params.attester.toHex();
  let attester = WatcherAttester.load(id);
  if (attester == null) {
    attester = new WatcherAttester(id);
    attester.watcher = event.params.watcherId.toString();
    attester.attester = event.params.attester;
    attester.addedAt = event.block.timestamp;
    attester.addedAtBlock = event.block.number;
  }
  attester.active = true;
  attester.save();
}

export function handleWatcherAttesterRemoved(event: WatcherAttesterRemoved): void {
  let id = event.params.watcherId.toString() + "-" + event.params.attester.toHex();
  let attester = WatcherAttester.load(id);
  if (attester == null) return;
  attester.active = false;
  attester.save();
}

// ─── Attestations ─────────────────────────────────────

export function handleEnergyAttested(event: EnergyAttested): void {
  let uid = event.params.uid.toHex();
  let projectId = event.params.projectId.toString();
  let isGenerator = event.params.energyType != 0;

  // Create attestation entity
  let attestation = new EnergyAttestation(uid);
  attestation.project = projectId;
  attestation.fromTimestamp = event.params.fromTimestamp;
  attestation.toTimestamp = event.params.toTimestamp;
  attestation.energyWh = event.params.energyWh;
  attestation.attester = event.params.attester;
  attestation.metadataURI = event.params.metadataURI.length > 0 ? event.params.metadataURI : null;
  attestation.readings = event.params.readings;
  attestation.replaced = false;
  attestation.replacedBy = null;
  attestation.replaces = null;
  attestation.energyType = isGenerator ? event.params.energyType.toString() : null;
  attestation.blockTimestamp = event.block.timestamp;
  attestation.blockNumber = event.block.number;
  attestation.txHash = event.transaction.hash;
  attestation.save();

  // Update project
  let project = Project.load(projectId);
  if (project == null) return;
  project.attestationCount = project.attestationCount + 1;
  project.lastToTimestamp = event.params.toTimestamp;
  if (isGenerator) {
    project.totalGeneratedWh = project.totalGeneratedWh.plus(event.params.energyWh);
  } else {
    project.totalConsumedWh = project.totalConsumedWh.plus(event.params.energyWh);
  }
  project.save();

  // Update watcher, energy type and protocol totals. A suspended watcher (the registry rejects
  // its new attestations, so this is defensive) stays out of the global aggregates.
  applyEnergy(
    Watcher.load(project.watcher),
    isGenerator ? event.params.energyType.toString() : null,
    event.params.energyWh,
    1
  );

  // Distribute energy across daily snapshots using actual readings when available
  distributeDailyEnergy(projectId, event.params.fromTimestamp, event.params.toTimestamp, event.params.energyWh, event.params.readings, isGenerator, true);
}

export function handleEnergyReplaced(event: EnergyReplaced): void {
  let oldUid = event.params.oldUid.toHex();
  let newUid = event.params.newUid.toHex();
  let projectId = event.params.projectId.toString();

  let project = Project.load(projectId);
  let oldAttestation = EnergyAttestation.load(oldUid);

  // The project's energy type is fixed at registration and is what the contract uses to pick
  // the accumulator, so it is the source of truth; the old attestation is only a fallback.
  let energyTypeId: string | null = null;
  if (project != null) {
    energyTypeId = project.energyType;
  } else if (oldAttestation != null) {
    energyTypeId = oldAttestation.energyType;
  }
  let isGenerator = energyTypeId != null;

  // Undo the daily distribution of the replaced attestation with exactly the inputs that were
  // used to apply it (its stored period, energyWh and readings). The undo mirrors the apply
  // step, so chains of replacements (A -> B -> C) leave the snapshots exact.
  if (oldAttestation == null) {
    log.warning("EnergyReplaced: replaced attestation {} not indexed; daily snapshots not undone", [oldUid]);
  } else if (oldAttestation.replaced) {
    log.warning("EnergyReplaced: attestation {} was already replaced; skipping second undo", [oldUid]);
  } else {
    if (!oldAttestation.energyWh.equals(event.params.oldEnergyWh)) {
      log.warning("EnergyReplaced: stored energyWh {} of {} differs from event oldEnergyWh {}", [
        oldAttestation.energyWh.toString(),
        oldUid,
        event.params.oldEnergyWh.toString(),
      ]);
    }
    distributeDailyEnergy(
      projectId,
      oldAttestation.fromTimestamp,
      oldAttestation.toTimestamp,
      oldAttestation.energyWh,
      oldAttestation.readings,
      isGenerator,
      false
    );
  }

  if (oldAttestation != null) {
    oldAttestation.replaced = true;
    oldAttestation.replacedBy = newUid;
    oldAttestation.save();
  }

  // Create the replacement attestation with the readings emitted by the registry
  let newAttestation = new EnergyAttestation(newUid);
  newAttestation.project = projectId;
  newAttestation.fromTimestamp = event.params.fromTimestamp;
  newAttestation.toTimestamp = event.params.toTimestamp;
  newAttestation.energyWh = event.params.newEnergyWh;
  newAttestation.attester = event.params.attester;
  newAttestation.metadataURI = event.params.metadataURI.length > 0 ? event.params.metadataURI : null;
  newAttestation.replaced = false;
  newAttestation.replacedBy = null;
  newAttestation.replaces = oldUid;
  newAttestation.readings = event.params.newReadings;
  newAttestation.energyType = energyTypeId;
  newAttestation.blockTimestamp = event.block.timestamp;
  newAttestation.blockNumber = event.block.number;
  newAttestation.txHash = event.transaction.hash;
  newAttestation.save();

  distributeDailyEnergy(
    projectId,
    event.params.fromTimestamp,
    event.params.toTimestamp,
    event.params.newEnergyWh,
    event.params.newReadings,
    isGenerator,
    true
  );

  // Accumulators mirror the registry exactly: total - oldEnergyWh + newEnergyWh (event values).
  // Since v2 the event's oldEnergyWh is the value the registry actually subtracted: the stored
  // energyWh of the replaced unit, or the caller's argument for a legacy (pre-v2) unit that has
  // no stored record. It is therefore always the right figure for the totals, even when it
  // differs from the indexed attestation's energyWh (that only affects the warning below).
  let delta = event.params.newEnergyWh.minus(event.params.oldEnergyWh);

  if (project == null) {
    log.warning("EnergyReplaced: project {} not indexed; accumulators not adjusted", [projectId]);
    return;
  }
  if (isGenerator) {
    project.totalGeneratedWh = project.totalGeneratedWh.plus(delta);
  } else {
    project.totalConsumedWh = project.totalConsumedWh.plus(delta);
  }
  project.save();

  // Watcher and project move always; Protocol and EnergyType only when the watcher is not
  // suspended (replacements are allowed while suspended, but a suspended watcher is excluded
  // from the global aggregates).
  applyEnergy(Watcher.load(project.watcher), energyTypeId, delta, 0);
}

// ─── Daily snapshot helper ────────────────────────────

// Daily snapshots are UTC-day buckets (id = projectId-YYYY-MM-DD, UTC).
//
// Readings path (the normal case; the resolver always sends readingCount readings):
//   reading i covers [from + i*interval, from + (i+1)*interval) with
//   interval = (to - from) / readings.length, and its whole value is attributed to the
//   UTC day in which that interval STARTS (a reading is never split across days).
//
// Uniform fallback (no readings, or readings inconsistent with the period / energyWh):
//   energyWh is spread over the half-open period [from, to) in proportion to the seconds
//   that fall in each UTC day. `to` is exclusive, so a period ending exactly at 00:00 UTC
//   does not touch the next day. Integer shares are cumulative, so they sum to energyWh exactly.
//
// add=true accumulates and bumps attestationCount once per touched day; add=false subtracts and
// decrements it (undo of a replaced attestation, called with the same inputs used to apply it).
// So attestationCount is the number of active (not replaced) attestations touching that day.
function distributeDailyEnergy(
  projectId: string,
  fromTimestamp: BigInt,
  toTimestamp: BigInt,
  energyWh: BigInt,
  readings: Array<BigInt>,
  isGenerator: boolean,
  add: boolean
): void {
  // The registry accepts any uint64 timestamp; BigInt.toI64() aborts above 2^63 - 1. Periods
  // outside the snapshot range are skipped (symmetrically on apply and undo) instead of
  // stopping indexing; every total except the daily snapshots is unaffected.
  if (!isSnapshotTimestamp(fromTimestamp) || !isSnapshotTimestamp(toTimestamp)) {
    log.warning("Daily snapshots: period {}-{} is outside the supported range; no snapshot written", [
      fromTimestamp.toString(),
      toTimestamp.toString(),
    ]);
    return;
  }
  let buckets = computeDailyBuckets(fromTimestamp, toTimestamp, energyWh, readings);
  for (let i = 0; i < buckets.dates.length; i++) {
    applyToSnapshot(projectId, buckets.dates[i], buckets.dayStarts[i], buckets.amounts[i], isGenerator, add);
  }
}

class DailyBuckets {
  dates: Array<string> = [];
  dayStarts: Array<BigInt> = [];
  amounts: Array<BigInt> = [];

  add(timestamp: BigInt, amount: BigInt): void {
    let date = timestampToDateString(timestamp);
    let last = this.dates.length - 1;
    if (last >= 0 && this.dates[last] == date) {
      this.amounts[last] = this.amounts[last].plus(amount);
      return;
    }
    this.dates.push(date);
    this.dayStarts.push(dayStartTimestamp(timestamp));
    this.amounts.push(amount);
  }
}

function readingsUsable(fromTimestamp: BigInt, toTimestamp: BigInt, energyWh: BigInt, readings: Array<BigInt>): boolean {
  if (readings.length == 0) return false;
  if (!toTimestamp.gt(fromTimestamp)) return false;
  // Each reading needs an interval of at least one second
  if (toTimestamp.minus(fromTimestamp).lt(BigInt.fromI32(readings.length))) return false;
  let sum = BigInt.fromI32(0);
  for (let i = 0; i < readings.length; i++) {
    sum = sum.plus(readings[i]);
  }
  return sum.equals(energyWh);
}

function computeDailyBuckets(fromTimestamp: BigInt, toTimestamp: BigInt, energyWh: BigInt, readings: Array<BigInt>): DailyBuckets {
  let buckets = new DailyBuckets();

  if (readingsUsable(fromTimestamp, toTimestamp, energyWh, readings)) {
    let interval = toTimestamp.minus(fromTimestamp).div(BigInt.fromI32(readings.length));
    for (let i = 0; i < readings.length; i++) {
      buckets.add(fromTimestamp.plus(BigInt.fromI32(i).times(interval)), readings[i]);
    }
    return buckets;
  }

  if (readings.length > 0) {
    log.warning("Daily snapshots: {} readings inconsistent with period {}-{} / energyWh {}; using uniform fallback", [
      readings.length.toString(),
      fromTimestamp.toString(),
      toTimestamp.toString(),
      energyWh.toString(),
    ]);
  }

  // A period spanning an absurd number of days would loop once per day: skip it
  if (toTimestamp.minus(fromTimestamp).gt(BigInt.fromI64(MAX_FALLBACK_DAYS * 86400))) {
    log.warning("Daily snapshots: fallback period {}-{} spans more than {} days; no snapshot written", [
      fromTimestamp.toString(),
      toTimestamp.toString(),
      MAX_FALLBACK_DAYS.toString(),
    ]);
    return buckets;
  }

  // Degenerate period: everything goes to the start day
  if (!toTimestamp.gt(fromTimestamp)) {
    buckets.add(fromTimestamp, energyWh);
    return buckets;
  }

  let DAY_SECONDS = BigInt.fromI32(86400);
  let totalSeconds = toTimestamp.minus(fromTimestamp);
  let cursor = fromTimestamp;
  let assigned = BigInt.fromI32(0);
  while (cursor.lt(toTimestamp)) {
    let dayEnd = dayStartTimestamp(cursor).plus(DAY_SECONDS);
    let segmentEnd = dayEnd.lt(toTimestamp) ? dayEnd : toTimestamp;
    // Cumulative share up to segmentEnd; the last segment always lands on energyWh exactly
    let cumulative = energyWh.times(segmentEnd.minus(fromTimestamp)).div(totalSeconds);
    buckets.add(cursor, cumulative.minus(assigned));
    assigned = cumulative;
    cursor = segmentEnd;
  }
  return buckets;
}

function applyToSnapshot(
  projectId: string,
  date: string,
  dayStart: BigInt,
  amount: BigInt,
  isGenerator: boolean,
  add: boolean
): void {
  let snapshotId = projectId + "-" + date;
  let snapshot = DailyEnergySnapshot.load(snapshotId);

  if (snapshot == null) {
    if (!add) {
      log.warning("Daily snapshots: cannot undo {} Wh from missing snapshot {}", [amount.toString(), snapshotId]);
      return;
    }
    snapshot = new DailyEnergySnapshot(snapshotId);
    snapshot.project = projectId;
    snapshot.date = date;
    snapshot.timestamp = dayStart;
    snapshot.generatedWh = BigInt.fromI32(0);
    snapshot.consumedWh = BigInt.fromI32(0);
    snapshot.attestationCount = 0;
  }

  let current = isGenerator ? snapshot.generatedWh : snapshot.consumedWh;
  let next: BigInt;
  if (add) {
    next = current.plus(amount);
    snapshot.attestationCount = snapshot.attestationCount + 1;
  } else if (current.lt(amount)) {
    // Never expose a negative daily value; this only happens if the index is inconsistent
    log.warning("Daily snapshots: undo of {} Wh on {} would go negative (current {}); clamping to 0", [
      amount.toString(),
      snapshotId,
      current.toString(),
    ]);
    next = BigInt.fromI32(0);
  } else {
    next = current.minus(amount);
  }

  if (!add && snapshot.attestationCount > 0) {
    snapshot.attestationCount = snapshot.attestationCount - 1;
  }

  if (isGenerator) {
    snapshot.generatedWh = next;
  } else {
    snapshot.consumedWh = next;
  }
  snapshot.save();
}
