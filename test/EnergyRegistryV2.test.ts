// Registry v2 features: per-UID record, registered-project guard, two-step ownership,
// energy type hygiene, watcher suspension, removed EnergyRevoked event.
import { describe, it } from "mocha";
import { expect } from "chai";
import { ZeroAddress, ZeroHash, id as keccakId } from "ethers";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { attest, attestRequest, deployStack, v1TransferProject } from "./helpers.js";

const MAX_UINT192 = (1n << 192n) - 1n;

async function v2Fixture(connection: NetworkConnection) {
  const stack = await deployStack(connection, "EnergyRegistry");
  const { registry, attester, watcherOwner, signers } = stack;
  const directResolver = signers[9];
  const secondOwner = signers[6];
  await registry.connect(watcherOwner).registerWatcher("Green Energy Co"); // watcher 1
  await registry.connect(watcherOwner).registerProject(1, "Solar Farm Alpha", 1); // project 1 (generator)
  await registry.connect(watcherOwner).registerProject(1, "Factory Load", 0); // project 2 (consumer)
  await registry.connect(watcherOwner).addAttester(1, attester.address);
  await registry.connect(watcherOwner).addAttester(2, attester.address);
  await registry.connect(secondOwner).registerWatcher("Wind Co"); // watcher 2
  await registry.connect(secondOwner).registerProject(2, "Turbine Park", 2); // project 3
  await registry.connect(secondOwner).addAttester(3, attester.address);
  await registry.authorizeResolver(directResolver.address);
  return { ...stack, directResolver, secondOwner };
}

describe("EnergyRegistry v2", function () {
  // ─── Per-UID record ──────────────────────────────────────

  describe("Per-attestation record", function () {
    it("stores (toTimestamp, energyWh) for a new attestation; unknown UIDs read as zero", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [100n, 200n, 300n], { intervalMinutes: 15 });
      expect(await f.registry.getAttestationRecord(uid)).to.deep.equal([1000n + 3n * 15n * 60n, 600n]);
      expect(await f.registry.hasAttestationRecord(uid)).to.equal(true);
      expect(await f.registry.getAttestationRecord(keccakId("unknown"))).to.deep.equal([0n, 0n]);
      expect(await f.registry.hasAttestationRecord(keccakId("unknown"))).to.equal(false);
    });

    it("records a zero-energy attestation as present (toTimestamp marks presence)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [0n]);
      expect(await f.registry.hasAttestationRecord(uid)).to.equal(true);
      expect(await f.registry.getAttestationRecord(uid)).to.deep.equal([1060n, 0n]);
    });

    it("accepts energyWh == type(uint192).max and rejects anything larger (EnergyValueTooLarge)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      await expect(r.recordAttestation(keccakId("big"), 1, 1000, 1060, MAX_UINT192 + 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "EnergyValueTooLarge")
        .withArgs(MAX_UINT192 + 1n);
      await r.recordAttestation(keccakId("max"), 1, 1000, 1060, MAX_UINT192, f.attester.address, "", []);
      expect(await f.registry.getAttestationRecord(keccakId("max"))).to.deep.equal([1060n, MAX_UINT192]);
    });

    it("rejects an oversized attestation submitted through EAS", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.eas.connect(f.attester).attest(attestRequest(f, 1, 1000, [MAX_UINT192, 1n])))
        .to.be.revertedWithCustomError(f.registry, "EnergyValueTooLarge")
        .withArgs(MAX_UINT192 + 1n);
    });

    it("rejects an oversized replacement value and leaves state untouched", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [5n]);
      await expect(
        f.registry.connect(f.directResolver).recordReplacement(uid, keccakId("n"), 1, 1000, 1060, 5n, MAX_UINT192 + 1n, f.attester.address, "", [])
      ).to.be.revertedWithCustomError(f.registry, "EnergyValueTooLarge");
      expect(await f.registry.getReplacementUID(uid)).to.equal(ZeroHash);
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(5n);
    });

    it("replacement subtracts the STORED energy, ignores oldEnergyWh, and emits the subtracted value", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      const a = keccakId("A");
      const b = keccakId("B");
      await r.recordAttestation(a, 1, 1000, 1060, 500n, f.attester.address, "", [500n]);
      await expect(r.recordReplacement(a, b, 1, 1000, 1060, 1n, 700n, f.attester.address, "ipfs://x", [700n]))
        .to.emit(f.registry, "EnergyReplaced")
        .withArgs(1, a, b, 1000, 1060, 500n, 700n, f.attester.address, "ipfs://x", [700n]);
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(700n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(700n);
      expect(await f.registry.getAttestationRecord(b)).to.deep.equal([1060n, 700n]);
      // The replaced UID keeps its record (history) and points to its replacement
      expect(await f.registry.getAttestationRecord(a)).to.deep.equal([1060n, 500n]);
      expect(await f.registry.getReplacementUID(a)).to.equal(b);
    });

    it("replacement through EAS on a consumer project adjusts consumed accumulators only", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 2, 1000, [40n, 60n]);
      const { uid: newUid } = await attest(f, f.attester, 2, 1000, [10n, 15n], { refUID: uid });
      expect(await f.registry.getTotalConsumedEnergy(2)).to.equal(25n);
      expect(await f.registry.getTotalConsumedEnergyByWatcher(1)).to.equal(25n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(0n);
      expect(await f.registry.getAttestationRecord(newUid)).to.deep.equal([1120n, 25n]);
    });

    it("chain A -> B -> C (all v2) keeps totals exact and getAttestedPeriodUID points at the tip", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid: a } = await attest(f, f.attester, 1, 1000, [500n]);
      await attest(f, f.attester, 1, 1060, [11n]);
      const { uid: b } = await attest(f, f.attester, 1, 1000, [600n], { refUID: a });
      const { uid: c } = await attest(f, f.attester, 1, 1000, [700n], { refUID: b });
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(711n);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(c);
      expect(await f.registry.getAttestedPeriodStartUID(1, 1000)).to.equal(c);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(1120n);
      for (const stale of [a, b]) {
        await expect(f.eas.connect(f.attester).attest(attestRequest(f, 1, 1000, [1n], stale)))
          .to.be.revertedWithCustomError(f.registry, "AttestationAlreadyReplaced")
          .withArgs(stale);
      }
    });

    it("duplicate detection: same period -> PeriodAlreadyAttested, same start/other end -> PeriodStartAlreadyAttested (also after a replacement)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [1n]);
      await attest(f, f.attester, 1, 1060, [1n]);
      const check = async () => {
        await expect(f.eas.connect(f.attester).attest(attestRequest(f, 1, 1000, [9n])))
          .to.be.revertedWithCustomError(f.registry, "PeriodAlreadyAttested")
          .withArgs(1, 1000, 1060);
        await expect(f.eas.connect(f.attester).attest(attestRequest(f, 1, 1000, [9n, 9n])))
          .to.be.revertedWithCustomError(f.registry, "PeriodStartAlreadyAttested")
          .withArgs(1, 1000);
      };
      await check();
      await attest(f, f.attester, 1, 1000, [2n], { refUID: uid });
      await check();
    });

    it("getAttestedPeriodUID returns zero for a wrong end, a free start or an unknown project", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [1n]);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(uid);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 1120)).to.equal(ZeroHash);
      expect(await f.registry.getAttestedPeriodUID(1, 1001, 1060)).to.equal(ZeroHash);
      expect(await f.registry.getAttestedPeriodUID(99, 1000, 1060)).to.equal(ZeroHash);
    });

    it("recordReplacement rejects a mismatched period, a non-current UID and the zero UID (AttestationNotFound)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      const a = keccakId("A");
      await r.recordAttestation(a, 1, 1000, 1060, 5n, f.attester.address, "", []);
      const call = (old: string, p: number, from: number, to: number) =>
        r.recordReplacement(old, keccakId("N"), p, from, to, 0n, 1n, f.attester.address, "", []);
      await expect(call(a, 1, 1000, 1120)).to.be.revertedWithCustomError(f.registry, "AttestationNotFound").withArgs(a);
      await expect(call(a, 1, 1060, 1120)).to.be.revertedWithCustomError(f.registry, "AttestationNotFound").withArgs(a);
      await expect(call(a, 3, 1000, 1060)).to.be.revertedWithCustomError(f.registry, "AttestationNotFound").withArgs(a);
      await expect(call(keccakId("nope"), 1, 1000, 1060)).to.be.revertedWithCustomError(f.registry, "AttestationNotFound");
      // A zero oldUid on a free period must not "find" the empty slot (v1 accepted this from a resolver)
      await expect(call(ZeroHash, 1, 5000, 5060)).to.be.revertedWithCustomError(f.registry, "AttestationNotFound").withArgs(ZeroHash);
    });

    it("getProjectContext returns (registered, watcherId, energyType) for active, deregistered and unknown projects", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      expect(await f.registry.getProjectContext(1)).to.deep.equal([true, 1n, 1n]);
      expect(await f.registry.getProjectContext(2)).to.deep.equal([true, 1n, 0n]);
      expect(await f.registry.getProjectContext(3)).to.deep.equal([true, 2n, 2n]);
      await f.registry.connect(f.watcherOwner).deregisterProject(1);
      expect(await f.registry.getProjectContext(1)).to.deep.equal([false, 1n, 1n]);
      expect(await f.registry.getProjectContext(42)).to.deep.equal([false, 0n, 0n]);
    });
  });

  // ─── Record write guards (period, zero UID, UID reuse) ───

  describe("Record write guards", function () {
    it("recordAttestation rejects toTimestamp <= fromTimestamp (InvalidPeriod) and leaves state untouched", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      for (const to of [1000, 999, 0]) {
        await expect(r.recordAttestation(keccakId(`p${to}`), 1, 1000, to, 5n, f.attester.address, "", []))
          .to.be.revertedWithCustomError(f.registry, "InvalidPeriod")
          .withArgs(1000, to);
      }
      expect(await f.registry.getAttestedPeriodStartUID(1, 1000)).to.equal(ZeroHash);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(0n);
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(0n);
      // From 0 is accepted as long as the end is later
      await r.recordAttestation(keccakId("z"), 1, 0, 60, 5n, f.attester.address, "", []);
      expect(await f.registry.getAttestationRecord(keccakId("z"))).to.deep.equal([60n, 5n]);
    });

    it("recordReplacement with toTimestamp <= fromTimestamp cannot locate a version 2 unit (AttestationNotFound)", async function () {
      // A version 2 unit always has to > from; the legacy-unit case (InvalidPeriod) is in RegistryUpgrade.test.ts.
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      await r.recordAttestation(keccakId("A"), 1, 1000, 1060, 5n, f.attester.address, "", []);
      await expect(r.recordReplacement(keccakId("A"), keccakId("B"), 1, 1000, 1000, 5n, 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "AttestationNotFound");
    });

    it("rejects the zero UID as a new record (ZeroAttestationUid)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      await expect(r.recordAttestation(ZeroHash, 1, 1000, 1060, 5n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ZeroAttestationUid");
      await r.recordAttestation(keccakId("A"), 1, 1000, 1060, 5n, f.attester.address, "", []);
      await expect(r.recordReplacement(keccakId("A"), ZeroHash, 1, 1000, 1060, 5n, 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ZeroAttestationUid");
    });

    it("rejects UID reuse in recordAttestation and recordReplacement (AttestationRecordExists)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      const a = keccakId("A");
      const b = keccakId("B");
      await r.recordAttestation(a, 1, 1000, 1060, 5n, f.attester.address, "", []);
      // Same UID on the next period of the same project, and on another project
      await expect(r.recordAttestation(a, 1, 1060, 1120, 7n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "AttestationRecordExists")
        .withArgs(a);
      await expect(r.recordAttestation(a, 3, 1000, 1060, 7n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "AttestationRecordExists")
        .withArgs(a);
      // Replacement onto itself (pure check, before any storage read), and onto another existing UID
      await expect(r.recordReplacement(a, a, 1, 1000, 1060, 5n, 9n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ReplacementUidEqualsOld")
        .withArgs(a);
      await r.recordAttestation(b, 1, 1060, 1120, 7n, f.attester.address, "", []);
      await expect(r.recordReplacement(a, b, 1, 1000, 1060, 5n, 9n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "AttestationRecordExists")
        .withArgs(b);
      // Nothing moved
      expect(await f.registry.getAttestationRecord(a)).to.deep.equal([1060n, 5n]);
      expect(await f.registry.getAttestationRecord(b)).to.deep.equal([1120n, 7n]);
      expect(await f.registry.getReplacementUID(a)).to.equal(ZeroHash);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(1120n);
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(12n);
    });

    it("the resolver's legitimate flows are unaffected: multi-period chain plus a replacement chain through EAS", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid: a } = await attest(f, f.attester, 1, 1000, [10n, 20n], { intervalMinutes: 15 });
      const { uid: n } = await attest(f, f.attester, 1, 2800, [5n], { intervalMinutes: 15 });
      const { uid: b } = await attest(f, f.attester, 1, 1000, [11n, 21n], { intervalMinutes: 15, refUID: a });
      const { uid: c } = await attest(f, f.attester, 1, 1000, [12n, 22n], { intervalMinutes: 15, refUID: b });
      const { uid: n2 } = await attest(f, f.attester, 1, 2800, [6n], { intervalMinutes: 15, refUID: n });
      await attest(f, f.attester, 1, 3700, [1n], { intervalMinutes: 15 });
      expect(new Set([a, b, c, n, n2]).size).to.equal(5);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 2800)).to.equal(c);
      expect(await f.registry.getAttestedPeriodUID(1, 2800, 3700)).to.equal(n2);
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(34n + 6n + 1n);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(4600n);
    });
  });

  // ─── Registered-project guard ────────────────────────────

  describe("Registered-project guard", function () {
    it("recordAttestation reverts with ProjectNotRegistered for unknown and deregistered projects", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      await expect(r.recordAttestation(keccakId("u"), 42, 1000, 1060, 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(42);
      await f.registry.connect(f.watcherOwner).deregisterProject(1);
      await expect(r.recordAttestation(keccakId("u"), 1, 1000, 1060, 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(1);
    });

    it("recordReplacement reverts with ProjectNotRegistered for a deregistered project", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      const a = keccakId("A");
      await r.recordAttestation(a, 1, 1000, 1060, 1n, f.attester.address, "", []);
      await f.registry.connect(f.watcherOwner).deregisterProject(1);
      await expect(r.recordReplacement(a, keccakId("B"), 1, 1000, 1060, 1n, 2n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(1);
    });

    it("AttestationAlreadyReplaced still takes precedence over the project guard", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const r = f.registry.connect(f.directResolver);
      const a = keccakId("A");
      await r.recordAttestation(a, 1, 1000, 1060, 1n, f.attester.address, "", []);
      await r.recordReplacement(a, keccakId("B"), 1, 1000, 1060, 1n, 2n, f.attester.address, "", []);
      await f.registry.connect(f.watcherOwner).deregisterProject(1);
      await expect(r.recordReplacement(a, keccakId("C"), 1, 1000, 1060, 1n, 2n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "AttestationAlreadyReplaced");
    });
  });

  // ─── Two-step ownership ──────────────────────────────────

  describe("Two-step energy type admin transfer", function () {
    it("propose emits EnergyTypeAdminTransferStarted and sets the pending admin without moving the role", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.transferEnergyTypeAdmin(f.other.address))
        .to.emit(f.registry, "EnergyTypeAdminTransferStarted")
        .withArgs(f.owner.address, f.other.address);
      expect(await f.registry.getPendingEnergyTypeAdmin()).to.equal(f.other.address);
      expect(await f.registry.getEnergyTypeAdmin()).to.equal(f.owner.address);
      await expect(f.registry.connect(f.other).registerEnergyType(20, "x")).to.be.revertedWithCustomError(f.registry, "UnauthorizedEnergyTypeAdmin");
    });

    it("accept by the pending admin moves the role, clears pending and removes the old admin's rights", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.transferEnergyTypeAdmin(f.other.address);
      await expect(f.registry.connect(f.other).acceptEnergyTypeAdmin())
        .to.emit(f.registry, "EnergyTypeAdminTransferred")
        .withArgs(f.owner.address, f.other.address);
      expect(await f.registry.getEnergyTypeAdmin()).to.equal(f.other.address);
      expect(await f.registry.getPendingEnergyTypeAdmin()).to.equal(ZeroAddress);
      await f.registry.connect(f.other).registerEnergyType(20, "x");
      await expect(f.registry.registerEnergyType(21, "y")).to.be.revertedWithCustomError(f.registry, "UnauthorizedEnergyTypeAdmin");
      // Pending was cleared: accepting again fails
      await expect(f.registry.connect(f.other).acceptEnergyTypeAdmin())
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingEnergyTypeAdmin")
        .withArgs(f.other.address);
    });

    it("rejects a wrong caller on accept, a zero address proposal and a non-admin proposal", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.other).acceptEnergyTypeAdmin())
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingEnergyTypeAdmin")
        .withArgs(f.other.address);
      await expect(f.registry.transferEnergyTypeAdmin(ZeroAddress)).to.be.revertedWithCustomError(f.registry, "ZeroAddress");
      await expect(f.registry.connect(f.other).transferEnergyTypeAdmin(f.other.address))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedEnergyTypeAdmin")
        .withArgs(f.other.address);
      await f.registry.transferEnergyTypeAdmin(f.other.address);
      await expect(f.registry.connect(f.attester).acceptEnergyTypeAdmin())
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingEnergyTypeAdmin")
        .withArgs(f.attester.address);
    });

    it("a new proposal overwrites the pending one", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.transferEnergyTypeAdmin(f.other.address);
      await f.registry.transferEnergyTypeAdmin(f.attester.address);
      expect(await f.registry.getPendingEnergyTypeAdmin()).to.equal(f.attester.address);
      await expect(f.registry.connect(f.other).acceptEnergyTypeAdmin()).to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingEnergyTypeAdmin");
      await f.registry.connect(f.attester).acceptEnergyTypeAdmin();
      expect(await f.registry.getEnergyTypeAdmin()).to.equal(f.attester.address);
    });
  });

  describe("Two-step watcher ownership transfer", function () {
    it("propose emits WatcherOwnershipTransferStarted; owner unchanged until accept", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address))
        .to.emit(f.registry, "WatcherOwnershipTransferStarted")
        .withArgs(1, f.watcherOwner.address, f.other.address);
      expect(await f.registry.getPendingWatcherOwner(1)).to.equal(f.other.address);
      expect((await f.registry.getWatcher(1)).owner).to.equal(f.watcherOwner.address);
      await expect(f.registry.connect(f.other).registerProject(1, "x", 1)).to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner");
    });

    it("accept moves ownership, clears pending and removes the previous owner's rights", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address);
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(1))
        .to.emit(f.registry, "WatcherOwnershipTransferred")
        .withArgs(1, f.watcherOwner.address, f.other.address);
      expect((await f.registry.getWatcher(1)).owner).to.equal(f.other.address);
      expect(await f.registry.getPendingWatcherOwner(1)).to.equal(ZeroAddress);
      await expect(f.registry.connect(f.watcherOwner).addAttester(1, f.other.address))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.watcherOwner.address, 1);
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(1))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingWatcherOwner")
        .withArgs(f.other.address, 1);
    });

    it("rejects zero address, non-owner proposals, wrong callers and unknown watchers", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, ZeroAddress)).to.be.revertedWithCustomError(f.registry, "ZeroAddress");
      await expect(f.registry.connect(f.other).transferWatcherOwnership(1, f.other.address))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.other.address, 1);
      await expect(f.registry.connect(f.other).transferWatcherOwnership(99, f.other.address))
        .to.be.revertedWithCustomError(f.registry, "WatcherNotRegistered")
        .withArgs(99);
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address);
      await expect(f.registry.connect(f.attester).acceptWatcherOwnership(1))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingWatcherOwner")
        .withArgs(f.attester.address, 1);
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(99))
        .to.be.revertedWithCustomError(f.registry, "WatcherNotRegistered")
        .withArgs(99);
      // Pending of watcher 1 cannot be used on watcher 2
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(2)).to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingWatcherOwner");
      // With no proposal, nobody can accept (including address(0) semantics)
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(2))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingWatcherOwner")
        .withArgs(f.other.address, 2);
    });

    it("a new proposal overwrites the pending one", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address);
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.attester.address);
      expect(await f.registry.getPendingWatcherOwner(1)).to.equal(f.attester.address);
      await expect(f.registry.connect(f.other).acceptWatcherOwnership(1)).to.be.revertedWithCustomError(f.registry, "UnauthorizedPendingWatcherOwner");
      await f.registry.connect(f.attester).acceptWatcherOwnership(1);
      expect((await f.registry.getWatcher(1)).owner).to.equal(f.attester.address);
    });
  });

  // ─── Energy type hygiene ─────────────────────────────────

  describe("Energy type hygiene", function () {
    it("registerEnergyType rejects id 0 with InvalidEnergyType(0)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.registerEnergyType(0, "consumer")).to.be.revertedWithCustomError(f.registry, "InvalidEnergyType").withArgs(0);
      expect(await f.registry.isEnergyTypeRegistered(0)).to.equal(false);
    });

    it("registerEnergyType rejects an already registered id (pre-registered or added)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.registerEnergyType(1, "overwrite")).to.be.revertedWithCustomError(f.registry, "EnergyTypeAlreadyRegistered").withArgs(1);
      expect(await f.registry.getEnergyTypeName(1)).to.equal("solar_pv");
      await f.registry.registerEnergyType(200, "fusion");
      await expect(f.registry.registerEnergyType(200, "fusion2")).to.be.revertedWithCustomError(f.registry, "EnergyTypeAlreadyRegistered").withArgs(200);
    });

    it("a removed id can be registered again (rename path)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.removeEnergyType(13);
      await expect(f.registry.registerEnergyType(13, "h2_fuel_cell")).to.emit(f.registry, "EnergyTypeRegistered").withArgs(13, "h2_fuel_cell");
      expect(await f.registry.getEnergyTypeName(13)).to.equal("h2_fuel_cell");
    });

    it("initialize still pre-registers types 1-13 only", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      for (let t = 0; t <= 15; t++) {
        expect(await f.registry.isEnergyTypeRegistered(t)).to.equal(t >= 1 && t <= 13);
      }
    });
  });

  // ─── Watcher suspension ──────────────────────────────────

  describe("Watcher suspension", function () {
    it("only the contract owner can suspend/unsuspend; events and view", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.watcherOwner).suspendWatcher(1, "x"))
        .to.be.revertedWithCustomError(f.registry, "OwnableUnauthorizedAccount")
        .withArgs(f.watcherOwner.address);
      await expect(f.registry.suspendWatcher(1, "meter data under review"))
        .to.emit(f.registry, "WatcherSuspended")
        .withArgs(1, "meter data under review");
      expect(await f.registry.isWatcherSuspended(1)).to.equal(true);
      expect(await f.registry.isWatcherSuspended(2)).to.equal(false);
      await expect(f.registry.connect(f.watcherOwner).unsuspendWatcher(1))
        .to.be.revertedWithCustomError(f.registry, "OwnableUnauthorizedAccount");
      await expect(f.registry.unsuspendWatcher(1)).to.emit(f.registry, "WatcherUnsuspended").withArgs(1);
      expect(await f.registry.isWatcherSuspended(1)).to.equal(false);
    });

    it("rejects unknown watchers, double suspension and unsuspending an active watcher", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.suspendWatcher(99, "x")).to.be.revertedWithCustomError(f.registry, "WatcherNotRegistered").withArgs(99);
      await expect(f.registry.unsuspendWatcher(1)).to.be.revertedWithCustomError(f.registry, "WatcherNotSuspended").withArgs(1);
      await f.registry.suspendWatcher(1, "x");
      await expect(f.registry.suspendWatcher(1, "again")).to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended").withArgs(1);
    });

    it("blocks new attestations (through EAS) for every project of the watcher only", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.suspendWatcher(1, "x");
      for (const p of [1, 2]) {
        await expect(f.eas.connect(f.attester).attest(attestRequest(f, p, 1000, [1n])))
          .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
          .withArgs(1);
      }
      await attest(f, f.attester, 3, 1000, [1n]); // watcher 2 unaffected
    });

    it("never alters history or accumulators; replacements stay allowed and adjust totals", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [500n]);
      await attest(f, f.attester, 2, 1000, [40n]);
      const before = [
        await f.registry.getTotalGeneratedEnergy(1),
        await f.registry.getTotalConsumedEnergy(2),
        await f.registry.getTotalGeneratedEnergyByWatcher(1),
        await f.registry.getTotalConsumedEnergyByWatcher(1),
        await f.registry.getAttestedPeriodUID(1, 1000, 1060),
        await f.registry.getAttestationRecord(uid),
        await f.registry.getProjectLastTimestamp(1),
      ];
      await f.registry.suspendWatcher(1, "x");
      expect([
        await f.registry.getTotalGeneratedEnergy(1),
        await f.registry.getTotalConsumedEnergy(2),
        await f.registry.getTotalGeneratedEnergyByWatcher(1),
        await f.registry.getTotalConsumedEnergyByWatcher(1),
        await f.registry.getAttestedPeriodUID(1, 1000, 1060),
        await f.registry.getAttestationRecord(uid),
        await f.registry.getProjectLastTimestamp(1),
      ]).to.deep.equal(before);
      const { uid: fixed } = await attest(f, f.attester, 1, 1000, [450n], { refUID: uid });
      expect(await f.registry.getTotalGeneratedEnergy(1)).to.equal(450n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(450n);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(fixed);
      // The replaced attestation can be revoked on EAS (resolver rule unchanged)
      await f.eas.connect(f.attester).revoke({ schema: f.schemaUID, data: { uid, value: 0n } });
      // After unsuspension the chain continues from the unchanged tip
      await f.registry.unsuspendWatcher(1);
      await attest(f, f.attester, 1, 1060, [1n]);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(1120n);
    });

    it("blocks registerProject under the suspended watcher", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.suspendWatcher(1, "x");
      await expect(f.registry.connect(f.watcherOwner).registerProject(1, "New", 1))
        .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
        .withArgs(1);
      // Ownership is still checked first for strangers
      await expect(f.registry.connect(f.other).registerProject(1, "New", 1)).to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner");
    });

    it("blocks proposing and accepting a project transfer out of a suspended watcher (laundering totals into a fresh watcher)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await attest(f, f.attester, 1, 1000, [500n]);
      // The suspended watcher's owner prepares a fresh watcher to move the project (and its totals) into.
      await f.registry.connect(f.watcherOwner).registerWatcher("Fresh Co"); // watcher 3
      // A proposal made before the suspension cannot be accepted during it
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(2, 3);
      await f.registry.suspendWatcher(1, "x");
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 3))
        .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
        .withArgs(1);
      await expect(f.registry.connect(f.watcherOwner).acceptProjectTransfer(2, 3))
        .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
        .withArgs(1);
      // Cancel stays allowed
      await f.registry.connect(f.watcherOwner).cancelProjectTransfer(2);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(500n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(3)).to.equal(0n);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(1n);
    });

    it("blocks proposing and accepting a project transfer into a suspended watcher", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.suspendWatcher(2, "x");
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
        .withArgs(2);
      await f.registry.unsuspendWatcher(2);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      await f.registry.suspendWatcher(2, "y");
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "WatcherIsSuspended")
        .withArgs(2);
      await f.registry.unsuspendWatcher(2);
      await f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(2n);
    });

    it("keeps attester management, metadata, deregistration and ownership transfer available", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.suspendWatcher(1, "x");
      const w = f.registry.connect(f.watcherOwner);
      await w.addAttester(1, f.other.address);
      await w.removeAttester(1, f.other.address);
      await w.addAttesters(1, [f.other.address]);
      await w.removeAttesters(1, [f.other.address]);
      await w.addWatcherAttester(1, f.other.address);
      await w.removeWatcherAttester(1, f.other.address);
      await w.setProjectMetadataURI(1, "ipfs://new");
      await w.deregisterProject(2);
      await w.transferWatcherOwnership(1, f.other.address);
      await f.registry.connect(f.other).acceptWatcherOwnership(1);
      expect((await f.registry.getWatcher(1)).owner).to.equal(f.other.address);
      // Suspension follows the watcher, not its owner
      expect(await f.registry.isWatcherSuspended(1)).to.equal(true);
    });

    it("recordAttestation guard order: ProjectNotRegistered before WatcherIsSuspended", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).deregisterProject(1);
      await f.registry.suspendWatcher(1, "x");
      await expect(f.registry.connect(f.directResolver).recordAttestation(keccakId("u"), 1, 1000, 1060, 1n, f.attester.address, "", []))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered");
    });
  });

  // ─── Two-step project transfer ───────────────────────────

  describe("Two-step project transfer", function () {
    it("propose does not move the project; the target owner accepts; totals, lists and records follow", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const { uid } = await attest(f, f.attester, 1, 1000, [500n]);
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2))
        .to.emit(f.registry, "ProjectTransferProposed")
        .withArgs(1, 1, 2, f.watcherOwner.address);
      expect(await f.registry.getPendingProjectTransfer(1)).to.deep.equal([2n, 1n, f.watcherOwner.address]);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(1n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(500n);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.emit(f.registry, "ProjectTransferred")
        .withArgs(1, 1, 2);
      expect(await f.registry.getPendingProjectTransfer(1)).to.deep.equal([0n, 0n, ZeroAddress]);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(2n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(0n);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(2)).to.equal(500n); // watcher 2 had 0
      expect(await f.registry.getWatcherProjects(1)).to.deep.equal([2n]);
      expect(await f.registry.getWatcherProjects(2)).to.deep.equal([3n, 1n]);
      // Per-UID record and period indexes are keyed by project: unaffected
      expect(await f.registry.getAttestationRecord(uid)).to.deep.equal([1060n, 500n]);
      expect(await f.registry.getAttestedPeriodUID(1, 1000, 1060)).to.equal(uid);
      expect(await f.registry.getProjectLastTimestamp(1)).to.equal(1060n);
      // Attestations continue under the new watcher (per-project attester carried over)
      await attest(f, f.attester, 1, 1060, [5n]);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(2)).to.equal(505n);
      // A second accept has nothing to accept
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "NoPendingProjectTransfer")
        .withArgs(1);
    });

    it("a new proposal overwrites the pending one; only the latest target can accept", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const third = f.signers[7];
      await f.registry.connect(third).registerWatcher("Third"); // watcher 3
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 3);
      expect((await f.registry.getPendingProjectTransfer(1))[0]).to.equal(3n);
      // The owner of watcher 2 accepts what it reviewed (target 2): the overwritten proposal no longer matches
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "ProposalTargetMismatch")
        .withArgs(1, 2, 3);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 3))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.secondOwner.address, 3);
      await f.registry.connect(third).acceptProjectTransfer(1, 3);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(3n);
    });

    it("accept names the reviewed target: a re-proposal to another watcher of the same owner cannot be accepted by mistake", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.secondOwner).registerWatcher("Wind Co 2"); // watcher 3, same owner as watcher 2
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      // Between the target's review and its accept, the source re-proposes to watcher 3 (also the accepter's)
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 3);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "ProposalTargetMismatch")
        .withArgs(1, 2, 3);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(1n);
      await f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 3);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(3n);
    });

    it("per-project attesters added by the source before the accept travel with the project (the accepter must review them)", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      await f.registry.connect(f.watcherOwner).addAttester(1, f.other.address);
      await f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2);
      expect(await f.registry.isProjectAttester(1, f.other.address)).to.equal(true);
      await f.registry.connect(f.secondOwner).removeAttester(1, f.other.address);
      expect(await f.registry.isProjectAttester(1, f.other.address)).to.equal(false);
    });

    it("cancel by the source watcher owner clears the proposal", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.watcherOwner).cancelProjectTransfer(1))
        .to.be.revertedWithCustomError(f.registry, "NoPendingProjectTransfer")
        .withArgs(1);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      // Neither the target owner nor a stranger can cancel
      for (const s of [f.secondOwner, f.other]) {
        await expect(f.registry.connect(s).cancelProjectTransfer(1))
          .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
          .withArgs(s.address, 1);
      }
      await expect(f.registry.connect(f.watcherOwner).cancelProjectTransfer(1))
        .to.emit(f.registry, "ProjectTransferCancelled")
        .withArgs(1, 1, 2);
      expect((await f.registry.getPendingProjectTransfer(1))[0]).to.equal(0n);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "NoPendingProjectTransfer")
        .withArgs(1);
    });

    it("propose guards, in order: ProjectNotRegistered, owner, target registered, suspensions", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(99, 2))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(99);
      await expect(f.registry.connect(f.secondOwner).proposeProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.secondOwner.address, 1);
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 0))
        .to.be.revertedWithCustomError(f.registry, "WatcherNotRegistered")
        .withArgs(0);
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 99))
        .to.be.revertedWithCustomError(f.registry, "WatcherNotRegistered")
        .withArgs(99);
      await f.registry.connect(f.watcherOwner).deregisterProject(2);
      await expect(f.registry.connect(f.watcherOwner).proposeProjectTransfer(2, 2))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(2);
    });

    it("accept guards: deregistered project, wrong caller; the proposal survives a source ownership change", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      // The source watcher owner cannot accept on the target's behalf
      await expect(f.registry.connect(f.watcherOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.watcherOwner.address, 2);
      // Source watcher changes hands: the proposal stays readable but is stale (the new source owner never
      // consented), so the target cannot accept it; the new source owner can cancel it
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address);
      await f.registry.connect(f.other).acceptWatcherOwnership(1);
      expect(await f.registry.getPendingProjectTransfer(1)).to.deep.equal([2n, 1n, f.watcherOwner.address]);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "StaleProjectTransfer")
        .withArgs(1);
      await f.registry.connect(f.other).cancelProjectTransfer(1);
      // A deregistered project cannot be accepted; its stale proposal can still be cancelled
      await f.registry.connect(f.other).proposeProjectTransfer(2, 2);
      await f.registry.connect(f.other).deregisterProject(2);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(2, 2))
        .to.be.revertedWithCustomError(f.registry, "ProjectNotRegistered")
        .withArgs(2);
      expect((await f.registry.getPendingProjectTransfer(2))[0]).to.equal(2n);
      await f.registry.connect(f.other).cancelProjectTransfer(2);
    });

    it("a proposal is stale while the source watcher is owned by anyone but the proposer", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      await f.registry.connect(f.watcherOwner).transferWatcherOwnership(1, f.other.address);
      await f.registry.connect(f.other).acceptWatcherOwnership(1);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "StaleProjectTransfer")
        .withArgs(1);
      // Ownership returns to the proposer: the original proposal is valid again (same source and proposer)
      await f.registry.connect(f.other).transferWatcherOwnership(1, f.watcherOwner.address);
      await f.registry.connect(f.watcherOwner).acceptWatcherOwnership(1);
      await f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2);
      expect(await f.registry.getProjectWatcherId(1)).to.equal(2n);
    });

    it("a proposal is stale once the project moved under another watcher (v1 one-step transfer during a rollback)", async function () {
      const { ethers, networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      // Watcher 3 has the same owner as watcher 1, so only the source-watcher binding catches this
      await f.registry.connect(f.watcherOwner).registerWatcher("Same owner"); // watcher 3
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 2);
      // Rollback to v1, one-step transfer to watcher 3 (v1 never touches slot 26), then v2 again
      const v1 = await (await ethers.getContractFactory("EnergyRegistryV1")).deploy();
      await f.registry.upgradeToAndCall(await v1.getAddress(), "0x");
      await v1TransferProject(f, f.watcherOwner, 1, 3);
      const v2 = await (await ethers.getContractFactory("EnergyRegistry")).deploy();
      await f.registry.upgradeToAndCall(await v2.getAddress(), "0x");
      expect(await f.registry.getProjectWatcherId(1)).to.equal(3n);
      expect(await f.registry.getPendingProjectTransfer(1)).to.deep.equal([2n, 1n, f.watcherOwner.address]);
      await expect(f.registry.connect(f.secondOwner).acceptProjectTransfer(1, 2))
        .to.be.revertedWithCustomError(f.registry, "StaleProjectTransfer")
        .withArgs(1);
      // Only the current source owner (owner of watcher 3) can clear it
      await expect(f.registry.connect(f.secondOwner).cancelProjectTransfer(1))
        .to.be.revertedWithCustomError(f.registry, "UnauthorizedWatcherOwner")
        .withArgs(f.secondOwner.address, 3);
      await f.registry.connect(f.watcherOwner).cancelProjectTransfer(1);
    });

    it("a self-transfer (target = source) needs the same owner to accept and only reorders the list", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      await attest(f, f.attester, 1, 1000, [500n]);
      await f.registry.connect(f.watcherOwner).proposeProjectTransfer(1, 1);
      await f.registry.connect(f.watcherOwner).acceptProjectTransfer(1, 1);
      expect(await f.registry.getWatcherProjects(1)).to.deep.equal([2n, 1n]);
      expect(await f.registry.getTotalGeneratedEnergyByWatcher(1)).to.equal(500n);
    });

    it("the one-step v1 transferProject no longer exists", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      expect(f.registry.interface.getFunction("transferProject")).to.equal(null);
      expect(f.registry.interface.getError("NoPendingProjectTransfer")).to.not.equal(null);
      expect(f.registry.interface.getError("StaleProjectTransfer")).to.not.equal(null);
      expect(f.registry.interface.getFunction("acceptProjectTransfer")!.format()).to.equal("acceptProjectTransfer(uint64,uint64)");
    });
  });

  // ─── ABI hygiene ─────────────────────────────────────────

  describe("ABI", function () {
    it("no longer declares the never-emitted EnergyRevoked event", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      expect(f.registry.interface.getEvent("EnergyRevoked")).to.equal(null);
      for (const name of [
        "WatcherSuspended",
        "WatcherUnsuspended",
        "WatcherOwnershipTransferStarted",
        "EnergyTypeAdminTransferStarted",
        "ProjectTransferProposed",
        "ProjectTransferCancelled",
      ]) {
        expect(f.registry.interface.getEvent(name), name).to.not.equal(null);
      }
    });

    it("keeps the exact v1 resolver-facing selectors", async function () {
      const { networkHelpers } = await hre.network.connect();
      const f = await networkHelpers.loadFixture(v2Fixture);
      const i = f.registry.interface;
      expect(i.getFunction("recordAttestation")!.format()).to.equal(
        "recordAttestation(bytes32,uint64,uint64,uint64,uint256,address,string,uint256[])"
      );
      expect(i.getFunction("recordReplacement")!.format()).to.equal(
        "recordReplacement(bytes32,bytes32,uint64,uint64,uint64,uint256,uint256,address,string,uint256[])"
      );
      expect(i.getEvent("EnergyAttested")!.format()).to.equal(
        "EnergyAttested(uint64,bytes32,uint64,uint64,uint256,address,uint8,string,uint256[])"
      );
      expect(i.getEvent("EnergyReplaced")!.format()).to.equal(
        "EnergyReplaced(uint64,bytes32,bytes32,uint64,uint64,uint256,uint256,address,string,uint256[])"
      );
    });

    it("keeps every v1 function and event signature (v1 ABI is a subset of v2 minus EnergyRevoked and transferProject)", async function () {
      const { ethers } = await hre.network.connect();
      const v1 = (await ethers.getContractFactory("EnergyRegistryV1")).interface;
      const v2 = (await ethers.getContractFactory("EnergyRegistry")).interface;
      const sigs = (i: typeof v1, kind: "function" | "event" | "error") => {
        const out: string[] = [];
        i.forEachFunction((fn) => kind === "function" && out.push(`${fn.format("sighash")}->${fn.outputs.map((o) => o.type).join(",")}`));
        i.forEachEvent((ev) => kind === "event" && out.push(ev.format("full")));
        i.forEachError((er) => kind === "error" && out.push(er.format("sighash")));
        return out;
      };
      const v2Functions = sigs(v2, "function");
      const v2Events = sigs(v2, "event");
      const v2Errors = sigs(v2, "error");
      // Functions are compared by selector and output types; transferProject was replaced by the
      // two-step proposeProjectTransfer / acceptProjectTransfer / cancelProjectTransfer.
      for (const fn of sigs(v1, "function")) {
        if (fn.startsWith("transferProject(")) {
          expect(v2Functions.some((x) => x.startsWith("transferProject(")), fn).to.equal(false);
          continue;
        }
        expect(v2Functions, fn).to.include(fn);
      }
      for (const ev of sigs(v1, "event")) {
        if (ev.startsWith("event EnergyRevoked(")) continue;
        expect(v2Events, ev).to.include(ev);
      }
      for (const er of sigs(v1, "error")) expect(v2Errors, er).to.include(er);
    });
  });
});
