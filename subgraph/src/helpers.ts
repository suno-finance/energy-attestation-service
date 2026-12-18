import { BigInt, Bytes, log } from "@graphprotocol/graph-ts";
import { EnergyType, Protocol, Watcher, WatcherEnergyTypeTotal } from "../generated/schema";

export function loadOrCreateProtocol(): Protocol {
  let protocol = Protocol.load("protocol");
  if (protocol == null) {
    protocol = new Protocol("protocol");
    protocol.totalWatchers = 0;
    protocol.totalProjects = 0;
    protocol.totalAttestations = 0;
    protocol.totalGeneratedWh = BigInt.fromI32(0);
    protocol.totalConsumedWh = BigInt.fromI32(0);
    protocol.energyTypeAdmin = Bytes.empty();
    protocol.pendingEnergyTypeAdmin = null;
  }
  return protocol;
}

// Largest timestamp the daily snapshots handle: 9999-12-31T23:59:59Z. The registry accepts any
// uint64 timestamp, and BigInt.toI64() aborts (stopping indexing for good) above 2^63 - 1, so
// everything that converts a timestamp goes through safeTimestampI64.
export const MAX_SNAPSHOT_TIMESTAMP: i64 = 253402300799;

export function isSnapshotTimestamp(timestamp: BigInt): bool {
  return timestamp.ge(BigInt.fromI32(0)) && timestamp.le(BigInt.fromI64(MAX_SNAPSHOT_TIMESTAMP));
}

// Never aborts: values outside [0, MAX_SNAPSHOT_TIMESTAMP] are clamped to the range.
export function safeTimestampI64(timestamp: BigInt): i64 {
  if (timestamp.lt(BigInt.fromI32(0))) return 0;
  if (timestamp.gt(BigInt.fromI64(MAX_SNAPSHOT_TIMESTAMP))) return MAX_SNAPSHOT_TIMESTAMP;
  return timestamp.toI64();
}

// Converts a Unix timestamp (BigInt, seconds) to a YYYY-MM-DD string.
// Uses the proleptic Gregorian calendar algorithm. Out-of-range input is clamped, never aborts.
export function timestampToDateString(timestamp: BigInt): string {
  let totalDays = safeTimestampI64(timestamp) / 86400;

  let z = totalDays + 719468;
  let era = (z >= 0 ? z : z - 146096) / 146097;
  let doe = z - era * 146097;
  let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  let y = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = mp < 10 ? mp + 3 : mp - 9;
  if (m <= 2) y = y + 1;

  let monthStr = m < 10 ? "0" + m.toString() : m.toString();
  let dayStr = d < 10 ? "0" + d.toString() : d.toString();

  return y.toString() + "-" + monthStr + "-" + dayStr;
}

// Returns the Unix timestamp for the start of the day (midnight UTC).
export function dayStartTimestamp(timestamp: BigInt): BigInt {
  let seconds = safeTimestampI64(timestamp);
  return BigInt.fromI64((seconds / 86400) * 86400);
}

// ─── Totals with suspension semantics ─────────────────

// total + delta, floored at zero (a global total must never be exposed as negative).
export function addClamped(total: BigInt, delta: BigInt, label: string): BigInt {
  let next = total.plus(delta);
  if (next.lt(BigInt.fromI32(0))) {
    log.warning("{} would go negative ({} + {}); clamping to 0", [label, total.toString(), delta.toString()]);
    return BigInt.fromI32(0);
  }
  return next;
}

// Moves the GLOBAL aggregates (Protocol, EnergyType) by a delta. energyTypeId == null means
// consumption. Callers must only call this for watchers that are not suspended.
export function addToGlobals(energyTypeId: string | null, wh: BigInt, attestations: i32): void {
  let protocol = loadOrCreateProtocol();
  if (energyTypeId != null) {
    protocol.totalGeneratedWh = addClamped(protocol.totalGeneratedWh, wh, "Protocol.totalGeneratedWh");
    let energyType = EnergyType.load(energyTypeId!);
    if (energyType != null) {
      energyType.totalGeneratedWh = addClamped(energyType.totalGeneratedWh, wh, "EnergyType.totalGeneratedWh");
      energyType.save();
    }
  } else {
    protocol.totalConsumedWh = addClamped(protocol.totalConsumedWh, wh, "Protocol.totalConsumedWh");
  }
  let count = protocol.totalAttestations + attestations;
  protocol.totalAttestations = count < 0 ? 0 : count;
  protocol.save();
}

// Applies an energy delta (and an attestation-count delta) to a watcher and, only if the watcher
// is NOT suspended, to the global aggregates. A suspended watcher keeps every per-watcher figure
// current; it is just left out of Protocol and EnergyType totals (see WatcherSuspended).
// `watcher` may be null (not indexed): then only the globals move, as before v2.
export function applyEnergy(watcher: Watcher | null, energyTypeId: string | null, wh: BigInt, attestations: i32): void {
  let suspended = false;
  if (watcher != null) {
    suspended = watcher.suspended;
    if (energyTypeId != null) {
      watcher.totalGeneratedWh = addClamped(watcher.totalGeneratedWh, wh, "Watcher.totalGeneratedWh");
      let totalId = watcher.id + "-" + energyTypeId!;
      let byType = WatcherEnergyTypeTotal.load(totalId);
      if (byType == null) {
        byType = new WatcherEnergyTypeTotal(totalId);
        byType.watcher = watcher.id;
        byType.energyType = energyTypeId!;
        byType.totalGeneratedWh = BigInt.fromI32(0);
        let ids = watcher.energyTypeIds;
        ids.push(energyTypeId!);
        watcher.energyTypeIds = ids;
      }
      byType.totalGeneratedWh = addClamped(byType.totalGeneratedWh, wh, "WatcherEnergyTypeTotal");
      byType.save();
    } else {
      watcher.totalConsumedWh = addClamped(watcher.totalConsumedWh, wh, "Watcher.totalConsumedWh");
    }
    let count = watcher.attestationCount + attestations;
    watcher.attestationCount = count < 0 ? 0 : count;
    watcher.save();
  }
  if (!suspended) addToGlobals(energyTypeId, wh, attestations);
}
