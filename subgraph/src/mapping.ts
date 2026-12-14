// v0.0.6
import { BigInt, log } from "@graphprotocol/graph-ts";
import {
  ResolverAuthorized,
  ResolverDeauthorized,
  EnergyTypeRegistered,
  EnergyTypeRemoved,
  EnergyTypeAdminTransferred,
  WatcherRegistered,
  WatcherOwnershipTransferred,
  ProjectRegistered,
  ProjectDeregistered,
  ProjectTransferred,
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
  Project,
  EnergyAttestation,
  ProjectAttester,
  WatcherAttester,
  DailyEnergySnapshot,
} from "../generated/schema";
import { loadOrCreateProtocol, timestampToDateString, dayStartTimestamp } from "./helpers";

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

  if (fromWatcher != null && toWatcher != null) {
    if (project.energyType != null) {
      fromWatcher.totalGeneratedWh = fromWatcher.totalGeneratedWh.minus(project.totalGeneratedWh);
      toWatcher.totalGeneratedWh = toWatcher.totalGeneratedWh.plus(project.totalGeneratedWh);
    } else {
      fromWatcher.totalConsumedWh = fromWatcher.totalConsumedWh.minus(project.totalConsumedWh);
      toWatcher.totalConsumedWh = toWatcher.totalConsumedWh.plus(project.totalConsumedWh);
    }
    fromWatcher.projectCount = fromWatcher.projectCount - 1;
    toWatcher.projectCount = toWatcher.projectCount + 1;
    fromWatcher.save();
    toWatcher.save();
  }

  project.watcher = toWatcherId;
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

  // Update watcher
  let watcher = Watcher.load(project.watcher);
  if (watcher != null) {
    if (isGenerator) {
      watcher.totalGeneratedWh = watcher.totalGeneratedWh.plus(event.params.energyWh);
    } else {
      watcher.totalConsumedWh = watcher.totalConsumedWh.plus(event.params.energyWh);
    }
    watcher.save();
  }

  // Update energy type accumulator
  if (isGenerator) {
    let energyType = EnergyType.load(event.params.energyType.toString());
    if (energyType != null) {
      energyType.totalGeneratedWh = energyType.totalGeneratedWh.plus(event.params.energyWh);
      energyType.save();
    }
  }

  // Update protocol
  let protocol = loadOrCreateProtocol();
  protocol.totalAttestations = protocol.totalAttestations + 1;
  if (isGenerator) {
    protocol.totalGeneratedWh = protocol.totalGeneratedWh.plus(event.params.energyWh);
  } else {
    protocol.totalConsumedWh = protocol.totalConsumedWh.plus(event.params.energyWh);
  }
  protocol.save();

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

  // Accumulators mirror the registry exactly: total - oldEnergyWh + newEnergyWh (event values)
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

  let watcher = Watcher.load(project.watcher);
  if (watcher != null) {
    if (isGenerator) {
      watcher.totalGeneratedWh = watcher.totalGeneratedWh.plus(delta);
    } else {
      watcher.totalConsumedWh = watcher.totalConsumedWh.plus(delta);
    }
    watcher.save();
  }

  if (energyTypeId != null) {
    let energyType = EnergyType.load(energyTypeId!);
    if (energyType != null) {
      energyType.totalGeneratedWh = energyType.totalGeneratedWh.plus(delta);
      energyType.save();
    }
  }

  let protocol = loadOrCreateProtocol();
  if (isGenerator) {
    protocol.totalGeneratedWh = protocol.totalGeneratedWh.plus(delta);
  } else {
    protocol.totalConsumedWh = protocol.totalConsumedWh.plus(delta);
  }
  protocol.save();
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
