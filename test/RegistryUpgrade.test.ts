// Upgrade compatibility of EnergyRegistry v1 (live implementation, test fixture
// contracts/test/EnergyRegistryV1.sol) -> v2 (contracts/EnergyRegistry.sol):
//  (a) populated v1 proxy upgraded in place with upgradeToAndCall: every view is unchanged and
//      legacy (record-less) attestations keep their duplicate / replacement / lookup behavior;
//  (b) solc storageLayout diff of v1 vs v2;
//  (c) @openzeppelin/hardhat-upgrades validateUpgrade.
import { describe, it } from "mocha";
import { expect } from "chai";
import { ZeroAddress, ZeroHash, id as keccakId } from "ethers";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { upgrades } from "@openzeppelin/hardhat-upgrades";
import { attest, attestRequest, deployStack, upgradeToV2, v1TransferProject, type Stack } from "./helpers.js";
import { getStorageLayout, mappingSlot, normalizeTypeLabel, slotOf } from "./storageLayout.js";
import { uidRuleViolations } from "./uidRule.js";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
// The v2 constructor is the v1 one (Ownable(address(1)) + _disableInitializers()); the proxy's
// owner is set by initialize(). The plugin flags any constructor, hence the explicit allowance.
const UPGRADE_OPTS = { kind: "uups" as const, unsafeAllow: ["constructor" as const] };

const ADDRS_TO_PROBE = 10;

const ENERGY_TYPES_TO_PROBE = 20;

interface Legacy {
  stack: Stack;
  directResolver: Awaited<ReturnType<NetworkConnection["ethers"]["getSigners"]>>[number];
  // Attestations recorded by v1 through EAS
  uidA: string; // project 1 [1000,1060) 500 Wh -> replaced in v1 by uidB (600 Wh)
  uidB: string;
  uidC: string; // project 1 [1060,1180) 2 readings (100+200) — current
  uidD: string; // project 2 (consumer) [5000,5060) 50 Wh — current
  uidE: string; // project 3 [9000,9060) 70 Wh — project later transferred to watcher 2
  // Attestation recorded by v1 directly (authorized EOA "resolver"), project 1 [1180,1240) 999 Wh
  uidX: string;
  periods: Array<[number, number, number]>; // (projectId, from, to) to probe
  uids: string[];
}

async function populateV1(connection: NetworkConnection): Promise<Legacy> {
  const stack = await deployStack(connection, "EnergyRegistryV1");
  const { registry, attester, other, watcherOwner, signers } = stack;
  const directResolver = signers[9];
  const secondOwner = signers[6];

  // Watchers: 1 (watcherOwner), 2 (secondOwner), 3 (other) — watcher 3 ownership moved in v1 (one-step)
  await registry.connect(watcherOwner).registerWatcher("Green Energy Co");
  await registry.connect(secondOwner).registerWatcher("Wind Co");
  await registry.connect(other).registerWatcher("Third");
  await registry.connect(other).transferWatcherOwnership(3, signers[7].address);

  // Projects: 1 solar (w1), 2 consumer (w1), 3 hydro (w1 -> transferred to w2), 4 wind (w2, deregistered)
  await registry.connect(watcherOwner).registerProject(1, "Solar Farm Alpha", 1);
  await registry.connect(watcherOwner).registerProject(1, "Factory Load", 0);
  await registry.connect(watcherOwner).registerProject(1, "Hydro Plant", 4);
  await registry.connect(secondOwner).registerProject(2, "Turbine Park", 2);

  await registry.connect(watcherOwner).addAttester(1, attester.address);
  await registry.connect(watcherOwner).addAttesters(2, [attester.address, signers[8].address]);
  await registry.connect(watcherOwner).addWatcherAttester(1, signers[5].address);
  await registry.connect(watcherOwner).removeAttester(2, signers[8].address);
  await registry.connect(secondOwner).addAttester(4, attester.address);
  await registry.connect(watcherOwner).setProjectMetadataURI(1, "ipfs://QmProjectOne");

  // Energy types: register 14, remove 2 (one-step admin transfer to signers[4] in v1)
  await registry.registerEnergyType(14, "offshore_solar");
  await registry.removeEnergyType(2);
  await registry.transferEnergyTypeAdmin(signers[4].address);

  // Attestations through EAS (v1 code path), including a v1 replacement
  const { uid: uidA } = await attest(stack, attester, 1, 1000, [500n]);
  const { uid: uidB } = await attest(stack, attester, 1, 1000, [600n], { refUID: uidA });
  const { uid: uidC } = await attest(stack, attester, 1, 1060, [100n, 200n]);
  const { uid: uidD } = await attest(stack, attester, 2, 5000, [50n]);
  await registry.connect(watcherOwner).addAttester(3, attester.address);
  const { uid: uidE } = await attest(stack, attester, 3, 9000, [70n]);
  await v1TransferProject(stack, watcherOwner, 3, 2); // v1 one-step transfer
  await registry.connect(secondOwner).deregisterProject(4);

  // Direct registry write from an authorized EOA (lets later tests control oldEnergyWh exactly)
  await registry.authorizeResolver(directResolver.address);
  const uidX = keccakId("legacy-direct-X");
  await registry.connect(directResolver).recordAttestation(uidX, 1, 1180, 1240, 999n, attester.address, "", [999n]);

  // Second resolver authorized then deauthorized; pending contract owner (Ownable2Step slot 1)
  await registry.authorizeResolver(signers[10].address);
  await registry.deauthorizeResolver(signers[10].address);
  await registry.transferOwnership(signers[11].address);

  const periods: Array<[number, number, number]> = [
    [1, 1000, 1060], [1, 1060, 1180], [1, 1180, 1240], [2, 5000, 5060], [3, 9000, 9060],
    [1, 1000, 1120], [1, 1060, 1120], [2, 5000, 5120], [4, 0, 60],
  ];
  return { stack, directResolver, uidA, uidB, uidC, uidD, uidE, uidX, periods, uids: [uidA, uidB, uidC, uidD, uidE, uidX, ZeroHash] };
}

async function snapshotViews(l: Legacy): Promise<Record<string, unknown>> {
  const { registry, signers, resolver } = l.stack;
  const snap: Record<string, unknown> = {};
  const probe = signers.slice(0, ADDRS_TO_PROBE).map((s) => s.address);
  snap.owner = await registry.owner();
  snap.pendingOwner = await registry.pendingOwner();
  snap.nextWatcherId = await registry.getNextWatcherId();
  snap.nextProjectId = await registry.getNextProjectId();
  snap.energyTypeAdmin = await registry.getEnergyTypeAdmin();
  snap.authorized = await Promise.all(
    [await resolver.getAddress(), l.directResolver.address, signers[10].address, ZeroAddress].map((a) => registry.isAuthorizedResolver(a))
  );
  for (let w = 0n; w <= 4n; w++) {
    snap[`watcher${w}`] = [
      (await registry.getWatcher(w)).toArray(),
      await registry.isWatcherRegistered(w),
      await registry.getWatcherProjects(w),
      await registry.getTotalGeneratedEnergyByWatcher(w),
      await registry.getTotalConsumedEnergyByWatcher(w),
      await Promise.all(probe.map((a) => registry.isWatcherAttester(w, a))),
    ];
  }
  for (let p = 0n; p <= 5n; p++) {
    snap[`project${p}`] = [
      (await registry.getProject(p)).toArray(),
      await registry.isProjectRegistered(p),
      await registry.getProjectWatcherId(p),
      await registry.getProjectType(p),
      await registry.getProjectEnergyType(p),
      await registry.getTotalGeneratedEnergy(p),
      await registry.getTotalConsumedEnergy(p),
      await registry.getProjectMetadataURI(p),
      await registry.getProjectLastTimestamp(p),
      await Promise.all(probe.map((a) => registry.isProjectAttester(p, a))),
    ];
  }
  for (const [p, f, t] of l.periods) {
    snap[`period${p}-${f}-${t}`] = [await registry.getAttestedPeriodUID(p, f, t), await registry.getAttestedPeriodStartUID(p, f)];
  }
  for (const uid of l.uids) snap[`replacedBy${uid}`] = await registry.getReplacementUID(uid);
  for (let t = 0; t <= ENERGY_TYPES_TO_PROBE; t++) {
    snap[`type${t}`] = [await registry.isEnergyTypeRegistered(t), await registry.getEnergyTypeName(t)];
  }
  return snap;
}

async function legacyFixture(connection: NetworkConnection) {
  const legacy = await populateV1(connection);
  const before = await snapshotViews(legacy);
  const v1Impl = await connection.ethers.provider.getStorage(legacy.stack.proxyAddress, IMPLEMENTATION_SLOT);
  const v2ImplAddress = await upgradeToV2(connection, legacy.stack);
  return { ...legacy, before, v1Impl, v2ImplAddress };
}

describe("Registry upgrade v1 -> v2", function () {
  describe("(b) storage layout diff (solc storageLayout)", function () {
    it("keeps every v1 slot, offset and type; appends v2 variables before a reduced __gap", async function () {
      const v1 = await getStorageLayout(hre, "EnergyRegistryV1");
      const v2 = await getStorageLayout(hre, "EnergyRegistry");

      const v1Vars = v1.storage.filter((e) => e.label !== "__gap");
      const rows: string[] = [];
      for (const [i, e1] of v1Vars.entries()) {
        const e2 = v2.storage[i];
        const t1 = v1.types[e1.type];
        const t2 = v2.types[e2.type];
        expect(e2.label, `slot ${e1.slot}`).to.equal(e1.label);
        expect(e2.slot, e1.label).to.equal(e1.slot);
        expect(e2.offset, e1.label).to.equal(e1.offset);
        expect(normalizeTypeLabel(t2.label), e1.label).to.equal(normalizeTypeLabel(t1.label));
        rows.push(`  slot ${e1.slot.padStart(2)}  ${e1.label.padEnd(28)} unchanged`);
      }
      // Struct members (Watcher, Project) keep their relative layout too.
      for (const name of ["Watcher", "Project"]) {
        const s1 = Object.values(v1.types).find((t) => t.label === `struct EnergyRegistryV1.${name}`)!;
        const s2 = Object.values(v2.types).find((t) => t.label === `struct EnergyRegistry.${name}`)!;
        expect(s2.numberOfBytes).to.equal(s1.numberOfBytes);
        expect(s2.members!.map((m) => [m.label, m.slot, m.offset, normalizeTypeLabel(v2.types[m.type].label)])).to.deep.equal(
          s1.members!.map((m) => [m.label, m.slot, m.offset, normalizeTypeLabel(v1.types[m.type].label)])
        );
      }

      const v1Gap = v1.storage.find((e) => e.label === "__gap")!;
      const v2Gap = v2.storage.find((e) => e.label === "__gap")!;
      const appended = v2.storage.slice(v1Vars.length, v2.storage.length - 1);
      expect(appended.map((e) => e.label)).to.deep.equal([
        "_attestationRecords",
        "_suspendedWatchers",
        "_pendingWatcherOwners",
        "_pendingEnergyTypeAdmin",
        "_pendingProjectTransfers",
      ]);
      // Appended variables occupy exactly the first slots of the old gap, one slot each.
      appended.forEach((e, i) => {
        expect(BigInt(e.slot)).to.equal(BigInt(v1Gap.slot) + BigInt(i));
        expect(e.offset).to.equal(0);
        rows.push(`  slot ${e.slot.padStart(2)}  ${e.label.padEnd(28)} NEW (was __gap[${i}])`);
      });
      // __gap ends at the same slot: v1 [22, 71] -> v2 [27, 71].
      const end = (e: { slot: string; type: string }, l: typeof v1) => BigInt(e.slot) + BigInt(l.types[e.type].numberOfBytes) / 32n - 1n;
      expect(end(v2Gap, v2)).to.equal(end(v1Gap, v1));
      expect(v1.types[v1Gap.type].label).to.equal("uint256[50]");
      expect(v2.types[v2Gap.type].label).to.equal("uint256[45]");
      // The AttestationRecord value packs into a single slot.
      const rec = Object.values(v2.types).find((t) => t.label === "struct EnergyRegistry.AttestationRecord")!;
      expect(rec.numberOfBytes).to.equal("32");
      rows.push(`  __gap  v1 slots ${v1Gap.slot}-${end(v1Gap, v1)} (50) -> v2 slots ${v2Gap.slot}-${end(v2Gap, v2)} (45)`);
      console.log("      storage layout diff v1 -> v2\n" + rows.join("\n"));
    });
  });

  describe("(c) OpenZeppelin upgrades plugin", function () {
    it("validateImplementation(v2) and validateUpgrade(v1 -> v2) pass", async function () {
      const connection = await hre.network.connect();
      const api = await upgrades(hre, connection);
      const V1 = await connection.ethers.getContractFactory("EnergyRegistryV1");
      const V2 = await connection.ethers.getContractFactory("EnergyRegistry");
      await api.validateImplementation(V2, UPGRADE_OPTS);
      await api.validateUpgrade(V1, V2, UPGRADE_OPTS);
    });
  });

  describe("(a) populated v1 proxy upgraded in place", function () {
    it("switches the implementation and leaves every view identical", async function () {
      const { networkHelpers, ethers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const implAfter = await ethers.provider.getStorage(l.stack.proxyAddress, IMPLEMENTATION_SLOT);
      expect(implAfter).to.not.equal(l.v1Impl);
      expect(BigInt(implAfter)).to.equal(BigInt(l.v2ImplAddress));
      const after = await snapshotViews(l);
      expect(after).to.deep.equal(l.before);
      // Sanity: the snapshot covers real state, not just zeros.
      expect(await l.stack.registry.getTotalGeneratedEnergy(1)).to.equal(600n + 300n + 999n);
      expect(await l.stack.registry.getTotalConsumedEnergy(2)).to.equal(50n);
      expect(await l.stack.registry.getTotalGeneratedEnergyByWatcher(2)).to.equal(70n);
      expect(await l.stack.registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(l.uidB);
      expect(await l.stack.registry.getReplacementUID(l.uidA)).to.equal(l.uidB);
    });

    it("cannot be re-initialized after the upgrade", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      await expect(l.stack.registry.initialize(l.stack.owner.address)).to.be.revertedWithCustomError(l.stack.registry, "InvalidInitialization");
    });

    it("legacy attestations have no record, and v2 starts with clean new state", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry } = l.stack;
      for (const uid of [l.uidA, l.uidB, l.uidC, l.uidD, l.uidE, l.uidX]) {
        expect(await registry.hasAttestationRecord(uid)).to.equal(false);
        expect(await registry.getAttestationRecord(uid)).to.deep.equal([0n, 0n]);
      }
      for (let w = 0n; w <= 3n; w++) {
        expect(await registry.isWatcherSuspended(w)).to.equal(false);
        expect(await registry.getPendingWatcherOwner(w)).to.equal(ZeroAddress);
      }
      expect(await registry.getPendingEnergyTypeAdmin()).to.equal(ZeroAddress);
      expect(await registry.getProjectContext(3)).to.deep.equal([true, 2n, 4n]);
      expect(await registry.getProjectContext(4)).to.deep.equal([false, 2n, 2n]);
    });

    it("legacy duplicate semantics: same period -> PeriodAlreadyAttested, same start -> PeriodStartAlreadyAttested", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, eas, attester } = l.stack;
      // uidB (v1 replacement) occupies [1000,1060)
      await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1000, [1n])))
        .to.be.revertedWithCustomError(registry, "PeriodAlreadyAttested")
        .withArgs(1, 1000, 1060);
      await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1000, [1n, 1n])))
        .to.be.revertedWithCustomError(registry, "PeriodStartAlreadyAttested")
        .withArgs(1, 1000);
      // Direct-written legacy uidX occupies [1180,1240)
      await expect(registry.connect(l.directResolver).recordAttestation(keccakId("dup"), 1, 1180, 1240, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "PeriodAlreadyAttested")
        .withArgs(1, 1180, 1240);
      // The chain continues from the legacy tip
      await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1300, [1n])))
        .to.be.revertedWithCustomError(registry, "NonSequentialAttestation")
        .withArgs(1, 1240, 1300);
      const { uid } = await attest(l.stack, attester, 1, 1240, [5n]);
      expect(await registry.getAttestationRecord(uid)).to.deep.equal([1300n, 5n]);
      expect(await registry.getProjectLastTimestamp(1)).to.equal(1300n);
    });

    it("v2 no longer writes the deprecated _attestedPeriods map", async function () {
      const { networkHelpers, ethers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const layout = await getStorageLayout(hre, "EnergyRegistry");
      const base = slotOf(layout, "_attestedPeriods");
      const at = (p: number, f: number, t: number) => mappingSlot("uint64", t, mappingSlot("uint64", f, mappingSlot("uint64", p, base)));
      // v1 wrote it (legacy entry is readable)...
      expect(await ethers.provider.getStorage(l.stack.proxyAddress, at(1, 1000, 1060))).to.equal(l.uidB);
      // ...v2 does not, for new attestations nor for replacements.
      const { uid } = await attest(l.stack, l.stack.attester, 1, 1240, [5n]);
      expect(await ethers.provider.getStorage(l.stack.proxyAddress, at(1, 1240, 1300))).to.equal(ZeroHash);
      await attest(l.stack, l.stack.attester, 1, 1240, [6n], { refUID: uid });
      expect(await ethers.provider.getStorage(l.stack.proxyAddress, at(1, 1240, 1300))).to.equal(ZeroHash);
      // A v2 replacement of a legacy unit leaves the legacy entry stale (and unused).
      const { uid: uidC2 } = await attest(l.stack, l.stack.attester, 1, 1060, [1n, 1n], { refUID: l.uidC });
      expect(await ethers.provider.getStorage(l.stack.proxyAddress, at(1, 1060, 1180))).to.equal(l.uidC);
      expect(await l.stack.registry.getAttestedPeriodUID(1, 1060, 1180)).to.equal(uidC2);
    });

    it("replacing a legacy UID subtracts the resolver-supplied oldEnergyWh (documented fallback) and creates a record", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const newUid = keccakId("X2");
      // Through the direct resolver the fallback value is observable: pass 400 instead of the true 999.
      await expect(registry.connect(l.directResolver).recordReplacement(l.uidX, newUid, 1, 1180, 1240, 400n, 700n, attester.address, "", [700n]))
        .to.emit(registry, "EnergyReplaced")
        .withArgs(1, l.uidX, newUid, 1180, 1240, 400n, 700n, attester.address, "", [700n]);
      expect(await registry.getTotalGeneratedEnergy(1)).to.equal(600n + 300n + 999n - 400n + 700n);
      expect(await registry.getAttestationRecord(newUid)).to.deep.equal([1240n, 700n]);
      expect(await registry.hasAttestationRecord(l.uidX)).to.equal(false);
      expect(await registry.getReplacementUID(l.uidX)).to.equal(newUid);
      expect(await registry.getAttestedPeriodUID(1, 1180, 1240)).to.equal(newUid);
      // The new (v2) unit then uses its stored value: the argument is ignored.
      const newUid2 = keccakId("X3");
      await expect(registry.connect(l.directResolver).recordReplacement(newUid, newUid2, 1, 1180, 1240, 1n, 10n, attester.address, "", [10n]))
        .to.emit(registry, "EnergyReplaced")
        .withArgs(1, newUid, newUid2, 1180, 1240, 700n, 10n, attester.address, "", [10n]);
      // The 999 - 400 = 599 Wh drift introduced by the (wrong) legacy argument above stays: only v1 units trust it.
      expect(await registry.getTotalGeneratedEnergy(1)).to.equal(600n + 300n + 999n - 400n + 10n);
    });

    it("chain A(v1) -> B(v1) -> C(v2) -> D(v2) across the boundary through EAS keeps totals exact", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester, eas } = l.stack;
      // uidA was replaced in v1 -> cannot be replaced again
      await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1000, [1n], l.uidA)))
        .to.be.revertedWithCustomError(registry, "AttestationAlreadyReplaced")
        .withArgs(l.uidA);
      const { uid: uidC } = await attest(l.stack, attester, 1, 1000, [650n], { refUID: l.uidB });
      expect(await registry.getTotalGeneratedEnergy(1)).to.equal(650n + 300n + 999n);
      expect(await registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(650n + 300n + 999n);
      expect(await registry.getAttestationRecord(uidC)).to.deep.equal([1060n, 650n]);
      const { uid: uidD } = await attest(l.stack, attester, 1, 1000, [10n], { refUID: uidC });
      expect(await registry.getTotalGeneratedEnergy(1)).to.equal(10n + 300n + 999n);
      expect(await registry.getReplacementUID(l.uidA)).to.equal(l.uidB);
      expect(await registry.getReplacementUID(l.uidB)).to.equal(uidC);
      expect(await registry.getReplacementUID(uidC)).to.equal(uidD);
      expect(await registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(uidD);
      expect(await registry.getAttestedPeriodStartUID(1, 1000)).to.equal(uidD);
      // Stale units can no longer be replaced
      for (const stale of [l.uidB, uidC]) {
        await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1000, [1n], stale)))
          .to.be.revertedWithCustomError(registry, "AttestationAlreadyReplaced");
      }
      // Duplicate on the period still reports the exact period
      await expect(eas.connect(attester).attest(attestRequest(l.stack, 1, 1000, [1n])))
        .to.be.revertedWithCustomError(registry, "PeriodAlreadyAttested")
        .withArgs(1, 1000, 1060);
      // Legitimate history across v1 and v2: the documented off-chain UID rule flags nothing
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
    });

    it("getAttestedPeriodUID never returns a stale or mismatched legacy UID", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      expect(await registry.getAttestedPeriodUID(1, 1060, 1180)).to.equal(l.uidC);
      expect(await registry.getAttestedPeriodUID(1, 1060, 1120)).to.equal(ZeroHash); // wrong `to`
      expect(await registry.getAttestedPeriodUID(1, 1061, 1180)).to.equal(ZeroHash); // free start
      const { uid: c2 } = await attest(l.stack, attester, 1, 1060, [7n, 8n], { refUID: l.uidC });
      expect(await registry.getAttestedPeriodUID(1, 1060, 1180)).to.equal(c2);
      expect(await registry.getAttestedPeriodUID(1, 1060, 1120)).to.equal(ZeroHash);
    });

    it("legacy replacement must match the legacy period exactly (AttestationNotFound otherwise)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      await expect(r.recordReplacement(l.uidX, keccakId("n"), 1, 1180, 1300, 999n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationNotFound")
        .withArgs(l.uidX);
      await expect(r.recordReplacement(l.uidX, keccakId("n"), 1, 1181, 1240, 999n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationNotFound");
      await expect(r.recordReplacement(l.uidX, keccakId("n"), 2, 1180, 1240, 999n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationNotFound");
    });

    it("self-replacement of a v1 unit is rejected (ReplacementUidEqualsOld) and leaves state untouched", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      await expect(r.recordReplacement(l.uidX, l.uidX, 1, 1180, 1240, 999n, 5n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "ReplacementUidEqualsOld")
        .withArgs(l.uidX);
      expect(await registry.getReplacementUID(l.uidX)).to.equal(ZeroHash);
      expect(await registry.hasAttestationRecord(l.uidX)).to.equal(false);
      expect(await registry.getAttestedPeriodUID(1, 1180, 1240)).to.equal(l.uidX);
      // The v1 unit can still be replaced normally
      await r.recordReplacement(l.uidX, keccakId("fix"), 1, 1180, 1240, 999n, 5n, attester.address, "", []);
      expect(await registry.getAttestedPeriodUID(1, 1180, 1240)).to.equal(keccakId("fix"));
    });

    it("ReplacementUidEqualsOld wins over AttestationAlreadyReplaced and over the zero-UID checks", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      // uidA was replaced by uidB in v1: self-replacement still reports ReplacementUidEqualsOld first
      await expect(r.recordReplacement(l.uidA, l.uidA, 1, 1000, 1060, 500n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "ReplacementUidEqualsOld")
        .withArgs(l.uidA);
      await expect(r.recordReplacement(ZeroHash, ZeroHash, 1, 1000, 1060, 0n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "ReplacementUidEqualsOld")
        .withArgs(ZeroHash);
    });

    it("documented limit: reuse of an already-replaced v1 UID for another period makes that period's current UID a replaced UID", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      // uidA (project 1 [1000,1060)) was replaced by uidB in v1; record uidA again as project 1's next period
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
      await r.recordAttestation(l.uidA, 1, 1240, 1300, 3n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`uid ${l.uidA} was already seen`]);
      expect(await registry.getAttestedPeriodUID(1, 1240, 1300)).to.equal(l.uidA); // current UID ...
      expect(await registry.getReplacementUID(l.uidA)).to.equal(l.uidB); // ... is a replaced UID
      expect(await registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(l.uidB); // old period still resolves to B
      await expect(r.recordReplacement(l.uidA, keccakId("fix"), 1, 1240, 1300, 3n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationAlreadyReplaced")
        .withArgs(l.uidA);
    });

    it("documented limit: an already-replaced v1 UID used as newUid in another period's replacement", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      // Replace uidX (project 1 [1180,1240)) with uidA, which was already replaced by uidB in v1
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
      await r.recordReplacement(l.uidX, l.uidA, 1, 1180, 1240, 999n, 4n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`newUid ${l.uidA} was already seen`]);
      expect(await registry.getAttestedPeriodUID(1, 1180, 1240)).to.equal(l.uidA); // current UID ...
      expect(await registry.getReplacementUID(l.uidA)).to.equal(l.uidB); // ... is a replaced UID
      expect(await registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(l.uidB); // old period still resolves to B
      await expect(r.recordReplacement(l.uidA, keccakId("fix"), 1, 1180, 1240, 4n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationAlreadyReplaced")
        .withArgs(l.uidA);
    });

    it("documented limit: cycle A(v1) -> B -> A by a direct resolver (not detected)", async function () {
      // Inside the trust model (owner-authorized resolver only); the deployed resolver uses unique EAS UIDs.
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      // Cycle on uidC (v1, project 1 [1060,1180)): C -> B2 -> C
      const b2 = keccakId("B2");
      await r.recordReplacement(l.uidC, b2, 1, 1060, 1180, 300n, 7n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
      await r.recordReplacement(b2, l.uidC, 1, 1060, 1180, 0n, 9n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`newUid ${l.uidC} was already seen`]);
      // C is current again although getReplacementUID(C) = B2: the chain loops
      expect(await registry.getAttestedPeriodUID(1, 1060, 1180)).to.equal(l.uidC);
      expect(await registry.getReplacementUID(l.uidC)).to.equal(b2);
      expect(await registry.getReplacementUID(b2)).to.equal(l.uidC);
      await expect(r.recordReplacement(l.uidC, keccakId("fix"), 1, 1060, 1180, 9n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationAlreadyReplaced");
    });

    it("documented limit: a v1 UID reused for another period (new attestation or replacement) orphans its v1 period", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      const orphaned = async (uid: string, p: number, from: number, to: number) => {
        expect(await registry.getAttestedPeriodUID(p, from, to)).to.equal(ZeroHash); // period no longer resolves
        expect(await registry.getAttestedPeriodStartUID(p, from)).to.equal(uid); // start stays occupied
        await expect(r.recordReplacement(uid, keccakId(`fix${p}`), p, from, to, 1n, 1n, attester.address, "", []))
          .to.be.revertedWithCustomError(registry, "AttestationNotFound");
        await expect(r.recordAttestation(keccakId(`dup${p}`), p, from, to, 1n, attester.address, "", []))
          .to.be.revertedWithCustomError(registry, "PeriodStartAlreadyAttested");
      };
      // (a) v1 uidD (project 2 [5000,5060)) recorded again as the next attestation of project 2
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
      await r.recordAttestation(l.uidD, 2, 5060, 5120, 1n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`uid ${l.uidD} was already seen`]);
      await orphaned(l.uidD, 2, 5000, 5060);
      // (b) v1 uidC (project 1 [1060,1180)) used as newUid in a replacement of a DIFFERENT period (uidX's)
      await r.recordReplacement(l.uidX, l.uidC, 1, 1180, 1240, 999n, 4n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`uid ${l.uidD} was already seen`, `newUid ${l.uidC} was already seen`]);
      expect(await registry.getAttestedPeriodUID(1, 1180, 1240)).to.equal(l.uidC);
      await orphaned(l.uidC, 1, 1060, 1180);
    });

    it("documented limit: a current v1 replacement UID (only ever a newUid) reused as a new attestation orphans its v1 period", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, attester } = l.stack;
      const r = registry.connect(l.directResolver);
      // uidB replaced uidA in v1 (project 1 [1000,1060)); it appeared only as newUid of an EnergyReplaced.
      // Its first appearance as `uid` below is a reuse of an already seen UID, which the rule flags.
      expect(await uidRuleViolations(registry)).to.deep.equal([]);
      await r.recordAttestation(l.uidB, 1, 1240, 1300, 3n, attester.address, "", []);
      expect(await uidRuleViolations(registry)).to.deep.equal([`uid ${l.uidB} was already seen`]);
      expect(await registry.getAttestedPeriodUID(1, 1240, 1300)).to.equal(l.uidB);
      expect(await registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(ZeroHash); // v1 period orphaned
      expect(await registry.getAttestedPeriodStartUID(1, 1000)).to.equal(l.uidB); // start stays occupied
      await expect(r.recordReplacement(l.uidB, keccakId("fix"), 1, 1000, 1060, 600n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "AttestationNotFound")
        .withArgs(l.uidB);
    });

    it("a legacy unit with toTimestamp <= fromTimestamp (accepted by v1 from a direct resolver) cannot be replaced (InvalidPeriod)", async function () {
      const connection = await hre.network.connect();
      const stack = await deployStack(connection, "EnergyRegistryV1");
      const { registry, attester, watcherOwner, signers } = stack;
      await registry.connect(watcherOwner).registerWatcher("W");
      await registry.connect(watcherOwner).registerProject(1, "P", 1);
      await registry.authorizeResolver(signers[9].address);
      const bad = keccakId("inverted");
      await registry.connect(signers[9]).recordAttestation(bad, 1, 100, 50, 5n, attester.address, "", []);
      await upgradeToV2(connection, stack);
      await expect(registry.connect(signers[9]).recordReplacement(bad, keccakId("fix"), 1, 100, 50, 5n, 1n, attester.address, "", []))
        .to.be.revertedWithCustomError(registry, "InvalidPeriod")
        .withArgs(100, 50);
    });

    it("v1 state written with one-step transfers is honored; v2 functions work on upgraded state", async function () {
      const { networkHelpers } = await hre.network.connect();
      const l = await networkHelpers.loadFixture(legacyFixture);
      const { registry, signers, owner } = l.stack;
      expect((await registry.getWatcher(3)).owner).to.equal(signers[7].address);
      expect(await registry.getEnergyTypeAdmin()).to.equal(signers[4].address);
      await registry.connect(signers[4]).transferEnergyTypeAdmin(signers[3].address);
      await registry.connect(signers[3]).acceptEnergyTypeAdmin();
      expect(await registry.getEnergyTypeAdmin()).to.equal(signers[3].address);
      await expect(registry.connect(signers[3]).registerEnergyType(14, "dup"))
        .to.be.revertedWithCustomError(registry, "EnergyTypeAlreadyRegistered")
        .withArgs(14);
      await registry.connect(owner).suspendWatcher(2, "audit");
      expect(await registry.isWatcherSuspended(2)).to.equal(true);
      // Pending contract owner from v1 can still accept
      await registry.connect(signers[11]).acceptOwnership();
      expect(await registry.owner()).to.equal(signers[11].address);
    });
  });

  describe("off-chain UID rule (test/uidRule.ts) on v1-era histories", function () {
    // Histories a directly authorized resolver could write under v1 (no UID or zero-UID checks there).
    // Each case asserts the exact violation list. The cases were chosen so that dropping a clause or a sort
    // key of the rule (including the zero check for each role) changes at least one list; that was checked
    // by mutation runs outside the suite, not by the suite itself.
    async function v1Fixture(connection: NetworkConnection) {
      const stack = await deployStack(connection, "EnergyRegistryV1");
      const { registry, watcherOwner, signers } = stack;
      await registry.connect(watcherOwner).registerWatcher("W");
      await registry.connect(watcherOwner).registerProject(1, "P", 1);
      await registry.authorizeResolver(signers[9].address);
      return { stack, r: registry.connect(signers[9]), attester: stack.attester.address };
    }

    it("flags a zero uid in EnergyAttested, and a replacement of it (zero, never introduced oldUid)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const { stack, r, attester } = await networkHelpers.loadFixture(v1Fixture);
      // v1 accepts a zero UID in recordAttestation (no zero check)
      await r.recordAttestation(ZeroHash, 1, 1000, 1060, 5n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal(["uid is bytes32(0)"]);
      // Its period map now reads 0, so v1 also accepts oldUid = 0 for that period
      await r.recordReplacement(ZeroHash, keccakId("N"), 1, 1000, 1060, 5n, 7n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([
        "uid is bytes32(0)",
        "oldUid is bytes32(0)",
        `oldUid ${ZeroHash} was never introduced`,
      ]);
    });

    it("flags a never-introduced (zero) oldUid and a later reuse of a UID first seen only as oldUid", async function () {
      const { networkHelpers } = await hre.network.connect();
      const { stack, r, attester } = await networkHelpers.loadFixture(v1Fixture);
      const n = keccakId("N");
      // v1 accepts oldUid = 0 on a never-attested period (its period map reads 0)
      await r.recordReplacement(ZeroHash, n, 1, 2000, 2060, 0n, 7n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([
        "oldUid is bytes32(0)",
        `oldUid ${ZeroHash} was never introduced`,
      ]);
      // Replacing N with 0 reuses 0, which was seen as oldUid
      await r.recordReplacement(n, ZeroHash, 1, 2000, 2060, 7n, 0n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([
        "oldUid is bytes32(0)",
        `oldUid ${ZeroHash} was never introduced`,
        "newUid is bytes32(0)",
        `newUid ${ZeroHash} was already seen`,
      ]);
    });

    it("flags both steps of replacing A with 0x0 and then fabricating a unit from 0x0", async function () {
      const { networkHelpers } = await hre.network.connect();
      const { stack, r, attester } = await networkHelpers.loadFixture(v1Fixture);
      const a = keccakId("A");
      const n = keccakId("N");
      await r.recordAttestation(a, 1, 1000, 1060, 5n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([]);
      await r.recordReplacement(a, ZeroHash, 1, 1000, 1060, 5n, 0n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal(["newUid is bytes32(0)"]);
      await r.recordReplacement(ZeroHash, n, 1, 1000, 1060, 0n, 7n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([
        "newUid is bytes32(0)",
        "oldUid is bytes32(0)",
        `oldUid ${ZeroHash} was never introduced`,
      ]);
    });

    it("flags a non-zero oldUid used twice (v1: A recorded at two periods, first replaced with 0x0)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const { stack, r, attester } = await networkHelpers.loadFixture(v1Fixture);
      const a = keccakId("A");
      const c = keccakId("C");
      await r.recordAttestation(a, 1, 1000, 1060, 5n, attester, "", []);
      await r.recordAttestation(a, 1, 1060, 1120, 6n, attester, "", []);
      // Replacing with 0x0 leaves _replacedBy[A] = 0, so v1 lets A be an oldUid again on its second period
      await r.recordReplacement(a, ZeroHash, 1, 1000, 1060, 5n, 0n, attester, "", []);
      await r.recordReplacement(a, c, 1, 1060, 1120, 6n, 1n, attester, "", []);
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([
        `uid ${a} was already seen`,
        "newUid is bytes32(0)",
        `oldUid ${a} was already used as oldUid`,
      ]);
    });

    it("orders events by (blockNumber, logIndex): two writes in the same block", async function () {
      const { networkHelpers } = await hre.network.connect();
      const { stack, r, attester } = await networkHelpers.loadFixture(v1Fixture);
      const provider = stack.registry.runner!.provider!;
      const a = keccakId("A");
      const n = keccakId("N");
      await r.recordAttestation(a, 1, 1000, 1060, 5n, attester, "", []);
      // Same block: first replace A with N, then record N as the next period (v1 accepts both)
      await (provider as unknown as { send: (m: string, p: unknown[]) => Promise<unknown> }).send("evm_setAutomine", [false]);
      try {
        const tx1 = await r.recordReplacement(a, n, 1, 1000, 1060, 5n, 6n, attester, "", [], { gasLimit: 1_000_000n });
        const tx2 = await r.recordAttestation(n, 1, 1060, 1120, 7n, attester, "", [], { gasLimit: 1_000_000n });
        await (provider as unknown as { send: (m: string, p: unknown[]) => Promise<unknown> }).send("evm_mine", []);
        const [rc1, rc2] = [await tx1.wait(), await tx2.wait()];
        expect(rc1!.blockNumber).to.equal(rc2!.blockNumber);
      } finally {
        await (provider as unknown as { send: (m: string, p: unknown[]) => Promise<unknown> }).send("evm_setAutomine", [true]);
      }
      // In chain order N is introduced as newUid, then reused as uid (not the other way round)
      expect(await uidRuleViolations(stack.registry)).to.deep.equal([`uid ${n} was already seen`]);
    });
  });
});
