import { Address, BigInt } from "@graphprotocol/graph-ts";
import { assert, beforeEach, clearStore, describe, test } from "matchstick-as/assembly/index";
import { EnergyType, Project, Protocol, Watcher, WatcherEnergyTypeTotal, WatcherSuspension } from "../generated/schema";
import {
  JAN1_0500Z,
  OTHER,
  OWNER,
  THIRD,
  adminStarted,
  adminTransferred,
  attest,
  attestRaw,
  big,
  generatedOn,
  ownershipStarted,
  ownershipTransferred,
  registerEnergyType,
  registerProject,
  registerWatcher,
  replace,
  replaceRaw,
  setupProject,
  suspend,
  projectTransferCancelled,
  projectTransferProposed,
  projectTransferred,
  uid,
  unsuspend,
} from "./utils";
import { dayStartTimestamp, safeTimestampI64, timestampToDateString } from "../src/helpers";

const SOLAR = 1;
const DAY: i64 = 86400;

function n(v: i64): BigInt {
  return BigInt.fromI64(v);
}

// Watcher 1 / project 1 (solar, 1000 Wh), watcher 2 (no project), watcher 3 / project 3 (consumer, 250 Wh)
function seedSimple(): void {
  setupProject(1, 1, SOLAR);
  registerWatcher(2);
  registerWatcher(3);
  registerProject(3, 3, 0);
  attest(1, uid(1), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), SOLAR, big([1000]));
  attest(3, uid(3), JAN1_0500Z, JAN1_0500Z + DAY, n(250), 0, big([250]));
}

function protocol(): Protocol {
  return Protocol.load("protocol")!;
}

function solar(): EnergyType {
  return EnergyType.load("1")!;
}

// Watcher 1 / project 1 (solar), watcher 2 / project 2 (solar), watcher 3 / project 3 (consumer).
// Each project gets one attestation: 1000, 400 and 250 Wh.
function seed(): void {
  setupProject(1, 1, SOLAR);
  registerWatcher(2);
  registerProject(2, 2, SOLAR);
  registerWatcher(3);
  registerProject(3, 3, 0);
  attest(1, uid(1), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), SOLAR, big([1000]));
  attest(2, uid(2), JAN1_0500Z, JAN1_0500Z + DAY, n(400), SOLAR, big([400]));
  attest(3, uid(3), JAN1_0500Z, JAN1_0500Z + DAY, n(250), 0, big([250]));
}

describe("suspension and global totals", () => {
  beforeEach(() => {
    clearStore();
    seed();
  });

  test("baseline totals before any suspension", () => {
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(250), protocol().totalConsumedWh);
    assert.i32Equals(3, protocol().totalAttestations);
    assert.bigIntEquals(n(1400), solar().totalGeneratedWh);
    assert.assertTrue(!Watcher.load("1")!.suspended);
    assert.i32Equals(1, Watcher.load("1")!.attestationCount);
  });

  test("suspend removes only that watcher from the global aggregates and keeps its own data", () => {
    suspend(1, "audit");
    assert.bigIntEquals(n(400), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(250), protocol().totalConsumedWh);
    assert.i32Equals(2, protocol().totalAttestations);
    assert.bigIntEquals(n(400), solar().totalGeneratedWh);
    // counters of registrations are untouched
    assert.i32Equals(3, protocol().totalWatchers);
    assert.i32Equals(3, protocol().totalProjects);

    let w = Watcher.load("1")!;
    assert.assertTrue(w.suspended);
    assert.stringEquals("audit", w.suspendedReason!);
    assert.assertTrue(w.suspendedAt !== null);
    assert.bigIntEquals(n(1000), w.totalGeneratedWh);
    assert.i32Equals(1, w.attestationCount);
    assert.bigIntEquals(n(1000), Project.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1000), generatedOn(1, JAN1_0500Z));

    let s = WatcherSuspension.load(w.activeSuspension!)!;
    assert.stringEquals("audit", s.reason);
    assert.assertTrue(s.unsuspendedAt === null);
  });

  test("suspending a consumer watcher removes consumption", () => {
    suspend(3, "x");
    assert.bigIntEquals(n(0), protocol().totalConsumedWh);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
    assert.i32Equals(2, protocol().totalAttestations);
  });

  test("replacement while suspended changes watcher/project figures but not the globals", () => {
    suspend(1, "audit");
    replace(1, uid(1), uid(11), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), n(1500), big([1500]));
    assert.bigIntEquals(n(1500), Watcher.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1500), Project.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1500), WatcherEnergyTypeTotal.load("1-1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1500), generatedOn(1, JAN1_0500Z));
    assert.i32Equals(1, Watcher.load("1")!.attestationCount);
    assert.bigIntEquals(n(400), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(400), solar().totalGeneratedWh);
    assert.i32Equals(2, protocol().totalAttestations);
  });

  test("unsuspend adds back the CURRENT contribution", () => {
    suspend(1, "audit");
    replace(1, uid(1), uid(11), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), n(1500), big([1500]));
    let suspensionId = Watcher.load("1")!.activeSuspension!;
    unsuspend(1);
    assert.bigIntEquals(n(1900), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(250), protocol().totalConsumedWh);
    assert.i32Equals(3, protocol().totalAttestations);
    assert.bigIntEquals(n(1900), solar().totalGeneratedWh);
    let w = Watcher.load("1")!;
    assert.assertTrue(!w.suspended);
    assert.assertTrue(w.suspendedReason === null);
    assert.assertTrue(w.activeSuspension === null);
    let history = WatcherSuspension.load(suspensionId)!;
    assert.assertTrue(history.unsuspendedAt !== null);
  });

  test("suspend then unsuspend with no change is a no-op on the totals", () => {
    suspend(2, "a");
    unsuspend(2);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
    assert.i32Equals(3, protocol().totalAttestations);
    assert.bigIntEquals(n(1400), solar().totalGeneratedWh);
  });

  test("suspend, replace and unsuspend in a row (same block order) stay exact; a lowering replacement too", () => {
    suspend(1, "a");
    replace(1, uid(1), uid(11), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), n(100), big([100]));
    replace(1, uid(11), uid(12), JAN1_0500Z, JAN1_0500Z + DAY, n(100), n(300), big([300]));
    unsuspend(1);
    assert.bigIntEquals(n(700), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(700), solar().totalGeneratedWh);
    assert.bigIntEquals(n(300), Watcher.load("1")!.totalGeneratedWh);
  });

  test("new attestation after unsuspend counts again", () => {
    suspend(1, "a");
    unsuspend(1);
    attest(1, uid(20), JAN1_0500Z + DAY, JAN1_0500Z + 2 * DAY, n(10), SOLAR, big([10]));
    assert.bigIntEquals(n(1410), protocol().totalGeneratedWh);
    assert.i32Equals(4, protocol().totalAttestations);
  });

  test("two suspended watchers are both excluded and both restored", () => {
    suspend(1, "a");
    suspend(2, "b");
    assert.bigIntEquals(n(0), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(0), solar().totalGeneratedWh);
    unsuspend(2);
    assert.bigIntEquals(n(400), protocol().totalGeneratedWh);
    unsuspend(1);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
  });

  test("duplicate suspend or unsuspend events are ignored", () => {
    suspend(1, "a");
    suspend(1, "again");
    assert.bigIntEquals(n(400), protocol().totalGeneratedWh);
    assert.stringEquals("a", Watcher.load("1")!.suspendedReason!);
    unsuspend(1);
    unsuspend(1);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
  });

  test("a second suspension episode creates its own history entry", () => {
    suspend(1, "first");
    let firstId = Watcher.load("1")!.activeSuspension!;
    unsuspend(1);
    suspend(1, "second");
    assert.stringEquals("second", Watcher.load("1")!.suspendedReason!);
    assert.bigIntEquals(n(400), protocol().totalGeneratedWh);
    let secondId = Watcher.load("1")!.activeSuspension!;
    assert.assertTrue(firstId != secondId);
    let first = WatcherSuspension.load(firstId)!;
    assert.stringEquals("first", first.reason);
    assert.assertTrue(first.unsuspendedAt !== null);
    let second = WatcherSuspension.load(secondId)!;
    assert.stringEquals("second", second.reason);
    assert.assertTrue(second.unsuspendedAt === null);
  });

  test("global totals never go negative even if the index is inconsistent", () => {
    let p = protocol();
    p.totalGeneratedWh = n(100);
    p.totalAttestations = 0;
    p.save();
    let t = solar();
    t.totalGeneratedWh = n(100);
    t.save();
    suspend(1, "a");
    assert.bigIntEquals(n(0), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(0), solar().totalGeneratedWh);
    assert.i32Equals(0, protocol().totalAttestations);
  });

  test("suspend/unsuspend of an unknown watcher is ignored", () => {
    suspend(99, "x");
    unsuspend(99);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
  });

  test("project transfer between active watchers keeps the globals and moves per-type figures", () => {
    projectTransferred(1, 1, 2);
    assert.bigIntEquals(n(0), Watcher.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1400), Watcher.load("2")!.totalGeneratedWh);
    assert.i32Equals(0, Watcher.load("1")!.attestationCount);
    assert.i32Equals(2, Watcher.load("2")!.attestationCount);
    assert.i32Equals(0, Watcher.load("1")!.projectCount);
    assert.i32Equals(2, Watcher.load("2")!.projectCount);
    assert.bigIntEquals(n(1400), WatcherEnergyTypeTotal.load("2-1")!.totalGeneratedWh);
    assert.bigIntEquals(n(0), WatcherEnergyTypeTotal.load("1-1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1400), protocol().totalGeneratedWh);
    assert.i32Equals(3, protocol().totalAttestations);
    // suspending the new owner now removes the moved project too
    suspend(2, "a");
    assert.bigIntEquals(n(0), protocol().totalGeneratedWh);
    assert.i32Equals(1, protocol().totalAttestations);
  });
});

describe("suspension edge cases", () => {
  beforeEach(() => {
    clearStore();
  });

  test("self-transfer of a generator project leaves every figure unchanged", () => {
    seedSimple();
    projectTransferred(1, 1, 1);
    let w = Watcher.load("1")!;
    assert.bigIntEquals(n(1000), w.totalGeneratedWh);
    assert.i32Equals(1, w.attestationCount);
    assert.i32Equals(1, w.projectCount);
    assert.bigIntEquals(n(1000), WatcherEnergyTypeTotal.load("1-1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1000), protocol().totalGeneratedWh);
    assert.stringEquals("1", Project.load("1")!.watcher);
  });

  test("self-transfer of a consumer project, then suspend and unsuspend, keeps the consumed total", () => {
    seedSimple();
    projectTransferred(3, 3, 3);
    assert.bigIntEquals(n(250), Watcher.load("3")!.totalConsumedWh);
    assert.i32Equals(1, Watcher.load("3")!.projectCount);
    suspend(3, "a");
    assert.bigIntEquals(n(0), protocol().totalConsumedWh);
    unsuspend(3);
    assert.bigIntEquals(n(250), protocol().totalConsumedWh);
    assert.i32Equals(2, protocol().totalAttestations);
  });

  test("a watcher with two energy types: suspend and unsuspend move each type separately", () => {
    registerEnergyType(2, "wind");
    setupProject(1, 1, SOLAR);
    registerProject(2, 1, 2);
    registerWatcher(2);
    registerProject(3, 2, SOLAR);
    attest(1, uid(1), JAN1_0500Z, JAN1_0500Z + DAY, n(1000), SOLAR, big([1000]));
    attest(2, uid(2), JAN1_0500Z, JAN1_0500Z + DAY, n(300), 2, big([300]));
    attest(3, uid(3), JAN1_0500Z, JAN1_0500Z + DAY, n(40), SOLAR, big([40]));
    assert.bigIntEquals(n(1040), solar().totalGeneratedWh);
    assert.bigIntEquals(n(300), EnergyType.load("2")!.totalGeneratedWh);
    assert.bigIntEquals(n(1340), protocol().totalGeneratedWh);

    suspend(1, "a");
    assert.bigIntEquals(n(40), solar().totalGeneratedWh);
    assert.bigIntEquals(n(0), EnergyType.load("2")!.totalGeneratedWh);
    assert.bigIntEquals(n(40), protocol().totalGeneratedWh);
    replace(2, uid(2), uid(12), JAN1_0500Z, JAN1_0500Z + DAY, n(300), n(500), big([500]));
    assert.bigIntEquals(n(0), EnergyType.load("2")!.totalGeneratedWh);

    unsuspend(1);
    assert.bigIntEquals(n(1040), solar().totalGeneratedWh);
    assert.bigIntEquals(n(500), EnergyType.load("2")!.totalGeneratedWh);
    assert.bigIntEquals(n(1540), protocol().totalGeneratedWh);
  });

  test("defensive path: a transfer event from an active watcher to a suspended one", () => {
    seedSimple();
    suspend(2, "a");
    assert.bigIntEquals(n(1000), protocol().totalGeneratedWh);
    projectTransferred(1, 1, 2);
    // the project left an active watcher for a suspended one: its Wh leave the globals
    assert.bigIntEquals(n(0), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(0), solar().totalGeneratedWh);
    assert.i32Equals(1, protocol().totalAttestations);
    assert.bigIntEquals(n(1000), Watcher.load("2")!.totalGeneratedWh);
    unsuspend(2);
    assert.bigIntEquals(n(1000), protocol().totalGeneratedWh);
    assert.i32Equals(2, protocol().totalAttestations);
  });

  test("defensive path: a transfer event from a suspended watcher to an active one", () => {
    seedSimple();
    suspend(1, "a");
    projectTransferred(1, 1, 2);
    // the project joined an active watcher: its Wh enter the globals again
    assert.bigIntEquals(n(1000), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(0), Watcher.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(1000), Watcher.load("2")!.totalGeneratedWh);
    unsuspend(1);
    assert.bigIntEquals(n(1000), protocol().totalGeneratedWh);
    assert.i32Equals(2, protocol().totalAttestations);
  });
});

describe("two-step project transfer (v2)", () => {
  beforeEach(() => {
    clearStore();
    seedSimple();
  });

  test("a proposal sets pendingTransferTo without moving the project; a new one overwrites it", () => {
    projectTransferProposed(1, 1, 2);
    let p = Project.load("1")!;
    assert.stringEquals("2", p.pendingTransferTo!);
    assert.bytesEquals(Address.fromString(OWNER), p.pendingTransferProposer!);
    assert.stringEquals("1", p.watcher);
    assert.bigIntEquals(n(1000), Watcher.load("1")!.totalGeneratedWh);
    projectTransferProposed(1, 1, 3);
    assert.stringEquals("3", Project.load("1")!.pendingTransferTo!);
  });

  test("acceptance (ProjectTransferred) moves the project and clears the proposal", () => {
    projectTransferProposed(1, 1, 2);
    projectTransferred(1, 1, 2);
    let p = Project.load("1")!;
    assert.assertTrue(p.pendingTransferTo === null);
    assert.stringEquals("2", p.watcher);
    assert.bigIntEquals(n(1000), Watcher.load("2")!.totalGeneratedWh);
  });

  test("cancellation clears the proposal and moves nothing", () => {
    projectTransferProposed(1, 1, 2);
    projectTransferCancelled(1, 1, 2);
    let p = Project.load("1")!;
    assert.assertTrue(p.pendingTransferTo === null);
    assert.assertTrue(p.pendingTransferProposer === null);
    assert.stringEquals("1", p.watcher);
    assert.bigIntEquals(n(0), Watcher.load("2")!.totalGeneratedWh);
  });

  test("proposals for an unknown project are ignored", () => {
    projectTransferProposed(99, 1, 2);
    projectTransferCancelled(99, 1, 2);
    assert.assertTrue(Project.load("99") == null);
  });
});

describe("ownership and admin proposals", () => {
  beforeEach(() => {
    clearStore();
    setupProject(1, 1, SOLAR);
  });

  test("WatcherOwnershipTransferStarted sets pendingOwner without changing the owner", () => {
    ownershipStarted(1, OWNER, OTHER);
    let w = Watcher.load("1")!;
    assert.bytesEquals(Address.fromString(OTHER), w.pendingOwner!);
    assert.bytesEquals(Address.fromString(OWNER), w.owner);
  });

  test("a new proposal overwrites the previous one, acceptance clears it and sets the owner", () => {
    ownershipStarted(1, OWNER, OTHER);
    ownershipStarted(1, OWNER, THIRD);
    assert.bytesEquals(Address.fromString(THIRD), Watcher.load("1")!.pendingOwner!);
    ownershipTransferred(1, OWNER, THIRD);
    let w = Watcher.load("1")!;
    assert.assertTrue(w.pendingOwner === null);
    assert.bytesEquals(Address.fromString(THIRD), w.owner);
  });

  test("ownership proposal for an unknown watcher is ignored", () => {
    ownershipStarted(77, OWNER, OTHER);
    assert.assertTrue(Watcher.load("77") === null);
  });

  test("EnergyTypeAdminTransferStarted sets pendingEnergyTypeAdmin; acceptance clears it", () => {
    adminStarted(OWNER, OTHER);
    assert.bytesEquals(Address.fromString(OTHER), protocol().pendingEnergyTypeAdmin!);
    adminStarted(OWNER, THIRD);
    assert.bytesEquals(Address.fromString(THIRD), protocol().pendingEnergyTypeAdmin!);
    adminTransferred(OWNER, THIRD);
    assert.assertTrue(protocol().pendingEnergyTypeAdmin === null);
    assert.bytesEquals(Address.fromString(THIRD), protocol().energyTypeAdmin);
  });
});

describe("timestamps beyond 2^63", () => {
  beforeEach(() => {
    clearStore();
    setupProject(1, 1, SOLAR);
  });

  test("helpers clamp instead of aborting", () => {
    let huge = BigInt.fromString("18446744073709551615"); // uint64 max
    assert.assertTrue(safeTimestampI64(huge) == 253402300799);
    assert.stringEquals("9999-12-31", timestampToDateString(huge));
    assert.bigIntEquals(n(253402300799 / 86400 * 86400), dayStartTimestamp(huge));
  });

  test("attestation and replacement with an out-of-range period index totals and skip snapshots", () => {
    let from = BigInt.fromString("9223372036854775808"); // 2^63
    let to = BigInt.fromString("9223372036854775900");
    attest(1, uid(1), JAN1_0500Z, JAN1_0500Z + DAY, n(100), SOLAR, big([100]));
    assert.assertTrue(from.lt(to));
    // timestamps beyond i64 need the BigInt event builders
    attestRaw(1, uid(2), from, to, n(50), SOLAR);
    assert.bigIntEquals(n(150), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(150), Project.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(150), solar().totalGeneratedWh);

    replaceRaw(1, uid(2), uid(3), from, to, n(50), n(80));
    assert.bigIntEquals(n(180), protocol().totalGeneratedWh);
    assert.bigIntEquals(n(180), Watcher.load("1")!.totalGeneratedWh);
    // the in-range attestation's snapshot is untouched
    assert.bigIntEquals(n(100), generatedOn(1, JAN1_0500Z));
  });

  test("a fallback period just over the 3660-day cap is skipped: totals follow, no snapshot entity", () => {
    attestRaw(1, uid(5), n(JAN1_0500Z), n(JAN1_0500Z + 3661 * 86400), n(70), SOLAR);
    assert.bigIntEquals(n(70), protocol().totalGeneratedWh);
    assert.entityCount("DailyEnergySnapshot", 0);
  });
});

describe("EnergyReplaced.oldEnergyWh (v2 units)", () => {
  beforeEach(() => {
    clearStore();
    setupProject(1, 1, SOLAR);
  });

  test("totals follow the event's oldEnergyWh (the value the registry subtracted); new readings are stored", () => {
    attest(1, uid(1), JAN1_0500Z, JAN1_0500Z + DAY, n(100), SOLAR, big([100]));
    // legacy unit: the registry subtracted the caller's 90, not the indexed 100
    replace(1, uid(1), uid(2), JAN1_0500Z, JAN1_0500Z + DAY, n(90), n(120), big([120]));
    assert.bigIntEquals(n(130), Project.load("1")!.totalGeneratedWh);
    assert.bigIntEquals(n(130), protocol().totalGeneratedWh);
    // the daily snapshot undo uses the indexed attestation's own values, then applies the new readings
    assert.bigIntEquals(n(120), generatedOn(1, JAN1_0500Z));
  });
});
