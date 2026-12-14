import { BigInt } from "@graphprotocol/graph-ts";
import { assert, beforeEach, clearStore, describe, test } from "matchstick-as/assembly/index";
import { DailyEnergySnapshot, EnergyAttestation, EnergyType, Project, Protocol, Watcher } from "../generated/schema";
import {
  DAY,
  HOUR,
  JAN1_0500Z,
  attest,
  attestReadings,
  big,
  bigFromStrings,
  consumedOn,
  dateOf,
  generatedOn,
  replace,
  setupProject,
  snapshotId,
  snapshotTotal,
  sum,
  uid,
} from "./utils";
import * as uruaco from "./fixtures/uruaco-2024-01";

const P = 1;
const W = 1;
const SOLAR = 1;

function dailyReadings(n: i32, base: i64): Array<BigInt> {
  let out = new Array<i64>();
  for (let i = 0; i < n; i++) out.push(base + i * 1000 + (i % 3) * 7);
  return big(out);
}

function hourlyReadings(n: i32, base: i64): Array<BigInt> {
  let out = new Array<i64>();
  for (let i = 0; i < n; i++) out.push(base + i);
  return big(out);
}

// Every accumulator the registry keeps (and the protocol/energy type ones the subgraph adds)
// must equal the sum of the active attestations, and so must the sum of the daily snapshots.
function assertGeneratedInvariants(projectId: i32, expected: BigInt, fromTimestamp: i64, toTimestamp: i64): void {
  let project = Project.load(projectId.toString())!;
  assert.bigIntEquals(expected, project.totalGeneratedWh);
  assert.bigIntEquals(expected, Watcher.load(project.watcher)!.totalGeneratedWh);
  assert.bigIntEquals(expected, EnergyType.load(project.energyType!)!.totalGeneratedWh);
  assert.bigIntEquals(expected, Protocol.load("protocol")!.totalGeneratedWh);
  assert.bigIntEquals(expected, snapshotTotal(projectId, fromTimestamp, toTimestamp, true));
}

describe("EnergyAttested daily snapshots", () => {
  beforeEach(() => {
    clearStore();
    setupProject(P, W, SOLAR);
  });

  test("daily readings starting 05:00Z land on their own UTC date", () => {
    let readings = dailyReadings(31, 5000000);
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, readings);

    for (let i = 0; i < 31; i++) {
      let t = JAN1_0500Z + i * DAY;
      assert.bigIntEquals(readings[i], generatedOn(P, t));
      assert.fieldEquals("DailyEnergySnapshot", snapshotId(P, t), "attestationCount", "1");
    }
    // toTimestamp (2024-02-01T05:00Z) is exclusive: no snapshot for Feb 1
    assert.notInStore("DailyEnergySnapshot", snapshotId(P, JAN1_0500Z + 31 * DAY));
    assertGeneratedInvariants(P, sum(readings), JAN1_0500Z, JAN1_0500Z + 31 * DAY);
  });

  test("hourly readings are attributed to the UTC day each hour starts in", () => {
    let readings = hourlyReadings(48, 100);
    attestReadings(P, uid(1), JAN1_0500Z, HOUR, SOLAR, readings);

    // Jan 1: 05:00Z..23:00Z (19 hours), Jan 2: 24 hours, Jan 3: 00:00Z..04:00Z (5 hours)
    assert.bigIntEquals(sum(readings.slice(0, 19)), generatedOn(P, JAN1_0500Z));
    assert.bigIntEquals(sum(readings.slice(19, 43)), generatedOn(P, JAN1_0500Z + DAY));
    assert.bigIntEquals(sum(readings.slice(43, 48)), generatedOn(P, JAN1_0500Z + 2 * DAY));
    assertGeneratedInvariants(P, sum(readings), JAN1_0500Z, JAN1_0500Z + 2 * DAY);
  });

  test("uniform fallback treats toTimestamp as exclusive (midnight-aligned period)", () => {
    // 2024-01-01T00:00Z .. 2024-01-03T00:00Z, no readings
    let from: i64 = 1704067200;
    attest(P, uid(1), from, from + 2 * DAY, BigInt.fromI32(101), SOLAR, []);

    assert.bigIntEquals(BigInt.fromI32(50), generatedOn(P, from));
    assert.bigIntEquals(BigInt.fromI32(51), generatedOn(P, from + DAY));
    assert.notInStore("DailyEnergySnapshot", snapshotId(P, from + 2 * DAY));
    assertGeneratedInvariants(P, BigInt.fromI32(101), from, from + 2 * DAY);
  });

  test("uniform fallback splits a 05:00Z month by seconds per UTC day, not by 32 equal dates", () => {
    let energy = BigInt.fromI32(212063733);
    attest(P, uid(1), JAN1_0500Z, JAN1_0500Z + 31 * DAY, energy, SOLAR, []);

    // 744 hours: Jan 1 has 19, Jan 2..31 have 24 each, Feb 1 has 5
    assert.bigIntEquals(energy.times(BigInt.fromI32(19)).div(BigInt.fromI32(744)), generatedOn(P, JAN1_0500Z));
    assert.bigIntEquals(
      energy.times(BigInt.fromI32(43)).div(BigInt.fromI32(744)).minus(energy.times(BigInt.fromI32(19)).div(BigInt.fromI32(744))),
      generatedOn(P, JAN1_0500Z + DAY)
    );
    assert.bigIntEquals(
      energy.minus(energy.times(BigInt.fromI32(739)).div(BigInt.fromI32(744))),
      generatedOn(P, JAN1_0500Z + 31 * DAY)
    );
    assert.notInStore("DailyEnergySnapshot", snapshotId(P, JAN1_0500Z + 32 * DAY));
    assertGeneratedInvariants(P, energy, JAN1_0500Z, JAN1_0500Z + 31 * DAY);
  });

  test("readings that do not sum to energyWh fall back to the uniform split and keep totals exact", () => {
    let from: i64 = 1704067200;
    attest(P, uid(1), from, from + 2 * DAY, BigInt.fromI32(1000), SOLAR, big([1, 2]));
    assert.bigIntEquals(BigInt.fromI32(500), generatedOn(P, from));
    assert.bigIntEquals(BigInt.fromI32(500), generatedOn(P, from + DAY));
    assertGeneratedInvariants(P, BigInt.fromI32(1000), from, from + 2 * DAY);
  });

  test("more readings than seconds in the period fall back to the uniform split", () => {
    let from: i64 = 1704067200;
    attest(P, uid(1), from, from + 2, BigInt.fromI32(6), SOLAR, big([1, 2, 3]));
    assert.bigIntEquals(BigInt.fromI32(6), generatedOn(P, from));
    assertGeneratedInvariants(P, BigInt.fromI32(6), from, from + 2);
  });
});

describe("EnergyReplaced", () => {
  beforeEach(() => {
    clearStore();
    setupProject(P, W, SOLAR);
  });

  test("stores the emitted readings and rebuilds the daily snapshots from them", () => {
    let first = dailyReadings(31, 6000000);
    let fixed = dailyReadings(31, 7000000);
    let to = JAN1_0500Z + 31 * DAY;
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, first);
    replace(P, uid(1), uid(2), JAN1_0500Z, to, sum(first), sum(fixed), fixed);

    let replacement = EnergyAttestation.load(uid(2))!;
    assert.i32Equals(31, replacement.readings.length);
    assert.bigIntEquals(fixed[30], replacement.readings[30]);
    assert.fieldEquals("EnergyAttestation", uid(2), "replaces", uid(1));
    assert.fieldEquals("EnergyAttestation", uid(2), "energyType", SOLAR.toString());
    assert.fieldEquals("EnergyAttestation", uid(1), "replaced", "true");
    assert.fieldEquals("EnergyAttestation", uid(1), "replacedBy", uid(2));

    for (let i = 0; i < 31; i++) {
      let t = JAN1_0500Z + i * DAY;
      assert.bigIntEquals(fixed[i], generatedOn(P, t));
      assert.fieldEquals("DailyEnergySnapshot", snapshotId(P, t), "attestationCount", "1");
    }
    assert.notInStore("DailyEnergySnapshot", snapshotId(P, to));
    assertGeneratedInvariants(P, sum(fixed), JAN1_0500Z, to);
    // Replacements do not add attestations
    assert.fieldEquals("Project", P.toString(), "attestationCount", "1");
    assert.fieldEquals("Protocol", "protocol", "totalAttestations", "1");
  });

  test("replacing a replacement undoes the intermediate readings exactly", () => {
    let to = JAN1_0500Z + 31 * DAY;
    let a = dailyReadings(31, 6000000);
    let b = dailyReadings(31, 9000000);
    let c = dailyReadings(31, 4000000);
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, a);
    replace(P, uid(1), uid(2), JAN1_0500Z, to, sum(a), sum(b), b);
    replace(P, uid(2), uid(3), JAN1_0500Z, to, sum(b), sum(c), c);

    for (let i = 0; i < 31; i++) {
      assert.bigIntEquals(c[i], generatedOn(P, JAN1_0500Z + i * DAY));
      assert.fieldEquals("DailyEnergySnapshot", snapshotId(P, JAN1_0500Z + i * DAY), "attestationCount", "1");
    }
    assert.fieldEquals("EnergyAttestation", uid(2), "replacedBy", uid(3));
    assert.fieldEquals("EnergyAttestation", uid(3), "replaces", uid(2));
    assertGeneratedInvariants(P, sum(c), JAN1_0500Z, to);
  });

  test("replacement with different energy and granularity (daily -> hourly) on neighbouring attestations", () => {
    // Two consecutive 2-day attestations; replace the second one with hourly readings
    let d1 = big([1000, 2000]);
    let d2 = big([3000, 4000]);
    let start2 = JAN1_0500Z + 2 * DAY;
    let end2 = JAN1_0500Z + 4 * DAY;
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, d1);
    attestReadings(P, uid(2), start2, DAY, SOLAR, d2);
    let hourly = hourlyReadings(48, 10);
    replace(P, uid(2), uid(3), start2, end2, sum(d2), sum(hourly), hourly);

    // First attestation untouched
    assert.bigIntEquals(BigInt.fromI32(1000), generatedOn(P, JAN1_0500Z));
    assert.bigIntEquals(BigInt.fromI32(2000), generatedOn(P, JAN1_0500Z + DAY));
    // Second one now hourly: Jan 3 gets 19 hours, Jan 4 24, Jan 5 the last 5 hours
    assert.bigIntEquals(sum(hourly.slice(0, 19)), generatedOn(P, start2));
    assert.bigIntEquals(sum(hourly.slice(19, 43)), generatedOn(P, start2 + DAY));
    assert.bigIntEquals(sum(hourly.slice(43, 48)), generatedOn(P, end2));
    assert.fieldEquals("DailyEnergySnapshot", snapshotId(P, end2), "attestationCount", "1");
    assertGeneratedInvariants(P, sum(d1).plus(sum(hourly)), JAN1_0500Z, end2);
  });

  test("lowering the energy reduces every accumulator by the delta", () => {
    let to = JAN1_0500Z + 2 * DAY;
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, big([5000, 5000]));
    replace(P, uid(1), uid(2), JAN1_0500Z, to, BigInt.fromI32(10000), BigInt.fromI32(300), big([100, 200]));
    assert.bigIntEquals(BigInt.fromI32(100), generatedOn(P, JAN1_0500Z));
    assert.bigIntEquals(BigInt.fromI32(200), generatedOn(P, JAN1_0500Z + DAY));
    assertGeneratedInvariants(P, BigInt.fromI32(300), JAN1_0500Z, to);
  });

  test("replacing a uniform-fallback attestation undoes the same uniform split", () => {
    let to = JAN1_0500Z + 31 * DAY;
    let energy = BigInt.fromI32(212063730);
    attest(P, uid(1), JAN1_0500Z, to, energy, SOLAR, []);
    let fixed = dailyReadings(31, 6800000);
    replace(P, uid(1), uid(2), JAN1_0500Z, to, energy, sum(fixed), fixed);

    for (let i = 0; i < 31; i++) {
      assert.bigIntEquals(fixed[i], generatedOn(P, JAN1_0500Z + i * DAY));
    }
    // Feb 1 held the fallback's last 5 hours; after the undo it is back to zero
    assert.bigIntEquals(BigInt.fromI32(0), generatedOn(P, to));
    assertGeneratedInvariants(P, sum(fixed), JAN1_0500Z, to);
  });

  test("consumer project replacement updates consumedWh only", () => {
    clearStore();
    setupProject(2, 2, 0);
    let to = JAN1_0500Z + 2 * DAY;
    attestReadings(2, uid(1), JAN1_0500Z, DAY, 0, big([10, 20]));
    replace(2, uid(1), uid(2), JAN1_0500Z, to, BigInt.fromI32(30), BigInt.fromI32(70), big([30, 40]));

    assert.bigIntEquals(BigInt.fromI32(30), consumedOn(2, JAN1_0500Z));
    assert.bigIntEquals(BigInt.fromI32(40), consumedOn(2, JAN1_0500Z + DAY));
    assert.bigIntEquals(BigInt.fromI32(0), generatedOn(2, JAN1_0500Z));
    assert.fieldEquals("Project", "2", "totalConsumedWh", "70");
    assert.fieldEquals("Project", "2", "totalGeneratedWh", "0");
    assert.fieldEquals("Watcher", "2", "totalConsumedWh", "70");
    assert.fieldEquals("Protocol", "protocol", "totalConsumedWh", "70");
    assert.fieldEquals("Protocol", "protocol", "totalGeneratedWh", "0");
    assert.fieldEquals("EnergyAttestation", uid(2), "energyType", "null");
  });

  test("missing old attestation: replacement is still indexed and accumulators follow the event", () => {
    let to = JAN1_0500Z + 2 * DAY;
    replace(P, uid(9), uid(2), JAN1_0500Z, to, BigInt.fromI32(0), BigInt.fromI32(30), big([10, 20]));

    assert.fieldEquals("EnergyAttestation", uid(2), "readings", "[10, 20]");
    assert.fieldEquals("EnergyAttestation", uid(2), "energyType", SOLAR.toString());
    assert.notInStore("EnergyAttestation", uid(9));
    assertGeneratedInvariants(P, BigInt.fromI32(30), JAN1_0500Z, to);
  });

  test("undo never leaves a negative daily value", () => {
    let to = JAN1_0500Z + 2 * DAY;
    attestReadings(P, uid(1), JAN1_0500Z, DAY, SOLAR, big([500, 500]));
    // Corrupt one snapshot to simulate an inconsistent index
    let s = DailyEnergySnapshot.load(snapshotId(P, JAN1_0500Z))!;
    s.generatedWh = BigInt.fromI32(100);
    s.save();

    replace(P, uid(1), uid(2), JAN1_0500Z, to, BigInt.fromI32(1000), BigInt.fromI32(30), big([10, 20]));
    assert.bigIntEquals(BigInt.fromI32(10), generatedOn(P, JAN1_0500Z));
    assert.bigIntEquals(BigInt.fromI32(20), generatedOn(P, JAN1_0500Z + DAY));
  });
});

describe("Replay of real Polygon events (project 25, Jan 2024)", () => {
  beforeEach(() => {
    clearStore();
    setupProject(uruaco.PROJECT_ID, 1, uruaco.ENERGY_TYPE);
  });

  test("daily snapshots equal the replacement's daily readings, not a flat split", () => {
    let attested = bigFromStrings(uruaco.ATTEST_READINGS);
    let replaced = bigFromStrings(uruaco.REPLACE_READINGS);
    let from = uruaco.FROM_TIMESTAMP as i64;
    let to = uruaco.TO_TIMESTAMP as i64;
    assert.i32Equals(31, replaced.length);
    assert.bigIntEquals(BigInt.fromString(uruaco.ATTEST_ENERGY_WH), sum(attested));
    assert.bigIntEquals(BigInt.fromString(uruaco.REPLACE_NEW_ENERGY_WH), sum(replaced));

    attest(uruaco.PROJECT_ID, uruaco.ATTEST_UID, from, to, BigInt.fromString(uruaco.ATTEST_ENERGY_WH), uruaco.ENERGY_TYPE, attested);
    replace(
      uruaco.PROJECT_ID,
      uruaco.ATTEST_UID,
      uruaco.REPLACE_NEW_UID,
      from,
      to,
      BigInt.fromString(uruaco.REPLACE_OLD_ENERGY_WH),
      BigInt.fromString(uruaco.REPLACE_NEW_ENERGY_WH),
      replaced
    );

    assert.stringEquals("2024-01-01", dateOf(from));
    for (let i = 0; i < 31; i++) {
      assert.bigIntEquals(replaced[i], generatedOn(uruaco.PROJECT_ID, from + i * DAY));
    }
    // Not flat: the prod index shows 6,626,991 Wh on every January day
    assert.bigIntEquals(BigInt.fromString("7164703"), generatedOn(uruaco.PROJECT_ID, from));
    assert.bigIntEquals(BigInt.fromString("590317"), generatedOn(uruaco.PROJECT_ID, from + 18 * DAY));
    assert.notInStore("DailyEnergySnapshot", snapshotId(uruaco.PROJECT_ID, to));
    assert.fieldEquals("EnergyAttestation", uruaco.REPLACE_NEW_UID, "energyWh", "212063733");
    assert.i32Equals(31, EnergyAttestation.load(uruaco.REPLACE_NEW_UID)!.readings.length);
    assertGeneratedInvariants(uruaco.PROJECT_ID, BigInt.fromString("212063733"), from, to);
  });
});
