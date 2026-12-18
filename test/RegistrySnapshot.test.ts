// scripts/registry-snapshot-lib.ts (used by scripts/registry-v2-snapshot.ts) against an in-process v1 proxy:
// snapshot -> activity -> upgrade -> activity -> verify, plus tampering without events. The CLI itself is not run.
import { describe, it } from "mocha";
import { expect } from "chai";
import { AbiCoder, Interface, ZeroAddress, ZeroHash, getAddress, keccak256, type InterfaceAbi, type Log, type Provider } from "ethers";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { attest, deployStack, transferProjectV2, upgradeToV2, v1TransferProject } from "./helpers.js";
import { getStorageLayout, mappingSlot } from "./storageLayout.js";
import {
  attestationTopics,
  attestationUids,
  attesterAddedTopics,
  attesterAddresses,
  classifyImplementation,
  decodeRecord,
  compareValues,
  intFromEnv,
  mapLimit,
  readBlock,
  readRegistryState,
  registryLogs,
  replayEvents,
  uniqueAddresses,
  v2Checks,
  verifyAgainstSnapshot,
  type Replay,
  type Snapshot,
} from "../scripts/registry-snapshot-lib.js";

const abi = JSON.parse(readFileSync("abi/EnergyRegistry.json", "utf8")) as InterfaceAbi;
const iface = new Interface(abi);
const WATCHERS_SLOT = 3n; // _watchers (storage layout: test/RegistryUpgrade.test.ts)
const SUSPENDED_WATCHERS_SLOT = 23n;
const PENDING_ENERGY_TYPE_ADMIN_SLOT = 25n;

async function v1WithActivity() {
  const connection = await hre.network.connect();
  const stack = await deployStack(connection, "EnergyRegistryV1");
  const { registry, attester, watcherOwner, signers } = stack;
  await registry.connect(watcherOwner).registerWatcher("W1");
  await registry.connect(signers[5]).registerWatcher("W2");
  await registry.connect(watcherOwner).registerProject(1, "P1", 1);
  await registry.connect(signers[5]).registerProject(2, "P2", 0);
  await registry.connect(watcherOwner).addAttester(1, attester.address);
  await registry.connect(signers[5]).addAttester(2, attester.address);
  await attest(stack, attester, 1, 1000, [500n]);
  await registry.transferOwnership(signers[11].address);
  const provider = connection.ethers.provider as unknown as Provider;
  const resolver = await stack.resolver.getAddress();
  const probes = [attester.address, signers[8].address];
  const before = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], await provider.getBlockNumber(), probes);
  return { connection, stack, provider, resolver, probes, before };
}

const verifyNow = async (provider: Provider, before: Snapshot) =>
  verifyAgainstSnapshot(provider, abi, before, await provider.getBlockNumber(), { logChunk: 3, concurrency: 3 });

const failed = (checks: Array<[string, boolean]>) => checks.filter(([, ok]) => !ok).map(([label]) => label);

async function setStorage(connection: NetworkConnection, address: string, slot: bigint, value: string) {
  await connection.provider.request({ method: "hardhat_setStorageAt", params: [address, "0x" + slot.toString(16), value] });
}

const watcherSlot = (id: number) => BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["uint64", "uint256"], [id, WATCHERS_SLOT])));

describe("Registry snapshot / verify (scripts/registry-v2-snapshot.ts)", function () {
  it("snapshot records the rollback target, pending owner and per-id values of a v1 proxy", async function () {
    const { stack, provider, before } = await v1WithActivity();
    const slot = await provider.getStorage(stack.proxyAddress, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
    expect(before.meta.implementation.toLowerCase()).to.equal("0x" + slot.slice(-40));
    expect(before.values.pendingOwner).to.equal(stack.signers[11].address);
    expect(before.values.nextWatcherId).to.equal("3");
    expect(before.values["project:1"]).to.deep.include({ watcherId: "1", generated: "500", lastTimestamp: "1060", attesters: [true, false] });
    expect(before.values["watcher:1"]).to.deep.include({ projects: ["1"], generated: "500" });
    expect(before.values["energyType:1"]).to.deep.equal({ registered: true, name: "solar_pv" });
    expect(before.values[`resolver:${before.meta.resolvers[0]}`]).to.equal(true);
  });

  it("verify passes with every event type before and after the upgrade: the replay predicts every field", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    const { registry, attester, watcherOwner, signers, owner } = stack;
    // v1 activity between snapshot and upgrade
    await attest(stack, attester, 1, 1060, [70n]);
    const { uid } = await attest(stack, attester, 2, 5000, [40n]);
    await attest(stack, attester, 2, 5000, [45n], { refUID: uid });
    await registry.connect(watcherOwner).addWatcherAttester(1, signers[8].address);
    await registry.connect(watcherOwner).registerProject(1, "P3", 4);
    await registry.connect(watcherOwner).transferWatcherOwnership(1, signers[6].address); // v1: one step
    const impl = await upgradeToV2(connection, stack);
    // v2 activity after the upgrade
    await transferProjectV2(stack, signers[6], signers[5], 1, 2);
    await transferProjectV2(stack, signers[6], signers[6], 3, 1); // self-transfer: moves to the end of the list
    await registry.connect(signers[5]).proposeProjectTransfer(2, 1); // proposal only
    await registry.connect(signers[5]).proposeProjectTransfer(1, 1); // proposed, then cancelled
    await registry.connect(signers[5]).cancelProjectTransfer(1);
    await registry.connect(signers[5]).setProjectMetadataURI(1, "ipfs://x");
    await registry.connect(signers[5]).addAttester(1, signers[8].address);
    await registry.connect(signers[5]).removeAttester(2, attester.address);
    await registry.connect(signers[6]).removeWatcherAttester(1, signers[8].address);
    await registry.connect(signers[6]).deregisterProject(3);
    await registry.connect(signers[9]).registerWatcher("W3");
    await registry.connect(signers[9]).registerProject(3, "P4", 0);
    await registry.connect(signers[6]).transferWatcherOwnership(1, signers[7].address); // proposal only
    await registry.connect(signers[5]).transferWatcherOwnership(2, signers[4].address);
    await registry.connect(signers[4]).acceptWatcherOwnership(2);
    await registry.connect(owner).suspendWatcher(3, "review");
    await registry.connect(owner).registerEnergyType(14, "offshore_solar");
    await registry.connect(owner).removeEnergyType(2);
    await registry.connect(owner).transferEnergyTypeAdmin(signers[4].address);
    await registry.connect(signers[11]).acceptOwnership();
    await attest(stack, attester, 1, 1120, [5n]);

    const result = await verifyNow(provider, before);
    expect(result.replay.problems).to.deep.equal([]);
    expect(result.mismatches).to.deep.equal([]);
    expect(failed(result.checks)).to.deep.equal([]);
    expect(result.after.meta.implementation).to.equal(impl);
    expect(result.replay.v2).to.deep.equal({
      pendingEnergyTypeAdmin: signers[4].address,
      pendingWatcherOwner: { "1": signers[7].address, "2": ZeroAddress },
      suspended: { "3": true },
      pendingProjectTransfer: { "2": { toWatcherId: "1", fromWatcherId: "2", proposer: signers[5].address } },
    });
    expect(result.after.values["watcher:2"]).to.deep.include({ owner: signers[4].address, projects: ["2", "1"], generated: "575", consumed: "45" });
    expect(result.after.values["watcher:1"]).to.deep.include({ projects: ["3"], attesters: [false, false] });
  });

  it("regression: a watcher write without an event is caught although another event touched that watcher", async function () {
    // Before the field-level replay, any event on watcher 1 hid its whole entry from the comparison.
    const { connection, stack, provider, before } = await v1WithActivity();
    await stack.registry.connect(stack.watcherOwner).addWatcherAttester(1, stack.attester.address);
    await upgradeToV2(connection, stack);
    const slot = watcherSlot(1);
    const word = await provider.getStorage(stack.proxyAddress, slot);
    await setStorage(connection, stack.proxyAddress, slot, word.slice(0, 26) + stack.signers[12].address.slice(2).toLowerCase());
    const result = await verifyNow(provider, before);
    expect(result.mismatches).to.deep.equal([
      `watcher:1.owner: expected "${stack.watcherOwner.address}", found "${stack.signers[12].address}"`,
    ]);
  });

  it("catches totals that differ from the event deltas, and a pending admin or suspension with no event", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    await attest(stack, stack.attester, 1, 1060, [70n]);
    await upgradeToV2(connection, stack);
    // project 1 generated total (mapping slot of _totalGeneratedWh) is not touched; forge the pending admin instead
    await setStorage(connection, stack.proxyAddress, PENDING_ENERGY_TYPE_ADMIN_SLOT, "0x" + stack.signers[3].address.slice(2).padStart(64, "0"));
    // and suspend watcher 2 without a WatcherSuspended event
    const suspendedSlot = BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["uint64", "uint256"], [2, SUSPENDED_WATCHERS_SLOT])));
    await setStorage(connection, stack.proxyAddress, suspendedSlot, "0x" + "1".padStart(64, "0"));
    const result = await verifyNow(provider, before);
    expect(result.mismatches).to.deep.equal([]);
    expect(failed(result.checks)).to.have.length(2);
    expect(failed(result.checks)[0]).to.match(/^getPendingEnergyTypeAdmin\(\) = 0x0+ /);
    expect(failed(result.checks)[1]).to.match(/^isWatcherSuspended .*: watcher 2 suspended=true$/);

    // The replay predicts 570 for project 1; a different stored value is a mismatch on that field only.
    const tampered = { ...result.replay.expected, "project:1": { ...(result.replay.expected["project:1"] as object), generated: "569" } };
    expect(compareValues(tampered, result.after.values)).to.deep.equal(['project:1.generated: expected "569", found "570"']);
  });

  it("v2 checks fail without an upgrade, on a second upgrade and on an Initialized event", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    let result = await verifyNow(provider, before);
    expect(failed(result.checks).map((l) => l.slice(0, 30))).to.deep.equal([
      "implementation changed (was 0x",
      "exactly one Upgraded event aft",
    ]);
    await upgradeToV2(connection, stack);
    await upgradeToV2(connection, stack);
    result = await verifyNow(provider, before);
    expect(failed(result.checks)).to.have.length(1);
    expect(failed(result.checks)[0]).to.match(/^exactly one Upgraded event .* \(found 2:/);
    const replay: Replay = { ...result.replay, upgrades: result.replay.upgrades.slice(1), initialized: 1 };
    const checks = await v2Checks(provider, abi, before, result.after, replay, {});
    expect(failed(checks)).to.have.length(1);
    expect(failed(checks)[0]).to.match(/^no Initialized event .*found 1/);
  });

  it("an implementation without the v2 views fails the checks instead of aborting the run", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    const other = await (await connection.ethers.getContractFactory("EnergyRegistryV1")).deploy();
    await stack.registry.upgradeToAndCall(await other.getAddress(), "0x");
    const result = await verifyNow(provider, before);
    expect(failed(result.checks)).to.have.length(1);
    expect(failed(result.checks)[0]).to.match(/^v2 views answer on the new implementation \(a call failed: /);
  });

  it("the resolver must be authorized at the upgrade block", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    await stack.registry.deauthorizeResolver(before.meta.resolvers[0]);
    await upgradeToV2(connection, stack);
    await stack.registry.authorizeResolver(before.meta.resolvers[0]);
    const result = await verifyNow(provider, before);
    expect(result.mismatches).to.deep.equal([]);
    expect(failed(result.checks)).to.have.length(1);
    expect(failed(result.checks)[0]).to.match(/^isAuthorizedResolver\(.*\) = true at the upgrade block/);
  });

  describe("regression: a forged slot followed by a legitimate event that hides it (each must FAIL verify)", function () {
    // Each case forges one slot after the upgrade with hardhat_setStorageAt (no event), then sends the legitimate
    // follow-up transaction whose event, applied blindly, would make the expected state equal the forged one.
    async function forged(run: (ctx: Awaited<ReturnType<typeof v1WithActivity>> & { entry: (label: string) => { slot: bigint; offset: number } }) => Promise<void>) {
      const ctx = await v1WithActivity();
      await upgradeToV2(ctx.connection, ctx.stack);
      const layout = await getStorageLayout(hre, "EnergyRegistry");
      const entry = (label: string) => {
        const e = layout.storage.find((x) => x.label === label)!;
        return { slot: BigInt(e.slot), offset: e.offset };
      };
      await run({ ...ctx, entry });
      return verifyNow(ctx.provider, ctx.before);
    }
    const addressWord = (word: string, address: string, offset = 0) => {
      const hex = word.slice(2).padStart(64, "0");
      const end = 64 - offset * 2;
      return "0x" + hex.slice(0, end - 40) + address.slice(2).toLowerCase() + hex.slice(end);
    };
    const forgeAddress = async (c: { connection: NetworkConnection; provider: Provider; stack: { proxyAddress: string } }, slot: bigint, address: string, offset = 0) => {
      const word = await c.provider.getStorage(c.stack.proxyAddress, slot);
      await setStorage(c.connection, c.stack.proxyAddress, slot, addressWord(word, address, offset));
    };
    const expectFail = (result: Awaited<ReturnType<typeof verifyNow>>, pattern: RegExp) => {
      const labels = failed(result.checks);
      expect(labels.length, "verify must fail").to.be.greaterThan(0);
      expect(labels.join("\n") + "\n" + result.replay.problems.join("\n")).to.match(pattern);
    };

    it("1: project watcherId forged, then the project is transferred", async function () {
      const result = await forged(async (c) => {
        const slot = mappingSlot("uint64", 2, c.entry("_projects").slot); // project 2 (watcher 2, consumer, no energy)
        const word = (await c.provider.getStorage(c.stack.proxyAddress, slot)).slice(2);
        await setStorage(c.connection, c.stack.proxyAddress, slot, "0x" + word.slice(0, 48) + "0000000000000001"); // watcherId 2 -> 1
        await transferProjectV2(c.stack, c.stack.watcherOwner, c.stack.watcherOwner, 2, 1);
      });
      expectFail(result, /ProjectTransferred project 2 from watcher 1 but the expected watcher is 2/);
    });

    it("2: watcher owner forged, then the watcher is handed over", async function () {
      const result = await forged(async (c) => {
        const [x, y] = [c.stack.signers[12], c.stack.signers[13]];
        await forgeAddress(c, mappingSlot("uint64", 1, c.entry("_watchers").slot), x.address);
        await c.stack.registry.connect(x).transferWatcherOwnership(1, y.address);
        await c.stack.registry.connect(y).acceptWatcherOwnership(1);
      });
      expectFail(result, /WatcherOwnershipTransferStarted watcher 1 by .* but the expected owner is/);
    });

    it("3: registry owner forged, then ownership is handed over", async function () {
      const result = await forged(async (c) => {
        const [x, y] = [c.stack.signers[12], c.stack.signers[13]];
        await forgeAddress(c, 0n, x.address);
        await c.stack.registry.connect(x).transferOwnership(y.address);
        await c.stack.registry.connect(y).acceptOwnership();
      });
      expectFail(result, /OwnershipTransferStarted by .* but the expected owner is/);
    });

    it("4: energy type admin forged, then the role is handed over", async function () {
      const result = await forged(async (c) => {
        const [x, y] = [c.stack.signers[12], c.stack.signers[13]];
        const e = c.entry("_energyTypeAdmin");
        await forgeAddress(c, e.slot, x.address, e.offset);
        await c.stack.registry.connect(x).transferEnergyTypeAdmin(y.address);
        await c.stack.registry.connect(y).acceptEnergyTypeAdmin();
      });
      expectFail(result, /EnergyTypeAdminTransferStarted by .* but the expected admin is/);
    });

    it("5: pending watcher owner forged, then accepted", async function () {
      const result = await forged(async (c) => {
        const y = c.stack.signers[13];
        await forgeAddress(c, mappingSlot("uint64", 1, c.entry("_pendingWatcherOwners").slot), y.address);
        await c.stack.registry.connect(y).acceptWatcherOwnership(1);
      });
      expectFail(result, /WatcherOwnershipTransferred watcher 1 to .* but the expected pending owner is 0x0{40}/);
    });

    it("6: pending registry owner forged, then acceptOwnership", async function () {
      const result = await forged(async (c) => {
        const y = c.stack.signers[13];
        await forgeAddress(c, 1n, y.address);
        await c.stack.registry.connect(y).acceptOwnership();
      });
      expectFail(result, /OwnershipTransferred to .* but the expected pending owner is/);
    });

    it("7: pending energy type admin forged, then accepted", async function () {
      const result = await forged(async (c) => {
        const y = c.stack.signers[13];
        const e = c.entry("_pendingEnergyTypeAdmin");
        await forgeAddress(c, e.slot, y.address, e.offset);
        await c.stack.registry.connect(y).acceptEnergyTypeAdmin();
      });
      expectFail(result, /EnergyTypeAdminTransferred to .* but the expected pending admin is 0x0{40}/);
    });

    it("8: suspension forged, then unsuspended", async function () {
      const result = await forged(async (c) => {
        await setStorage(c.connection, c.stack.proxyAddress, mappingSlot("uint64", 1, c.entry("_suspendedWatchers").slot), "0x" + "1".padStart(64, "0"));
        await c.stack.registry.connect(c.stack.owner).unsuspendWatcher(1);
      });
      expectFail(result, /WatcherUnsuspended watcher 1 but it is not suspended in the expected state/);
    });

    it("9: v2 record energyWh forged (70 -> 1), then the attestation is replaced", async function () {
      const result = await forged(async (c) => {
        const { uid } = await attest(c.stack, c.stack.attester, 1, 1060, [70n]);
        const slot = mappingSlot("bytes32", uid, c.entry("_attestationRecords").slot);
        const word = (await c.provider.getStorage(c.stack.proxyAddress, slot)).slice(2);
        await setStorage(c.connection, c.stack.proxyAddress, slot, "0x" + (1n).toString(16).padStart(48, "0") + word.slice(48)); // energyWh 70 -> 1
        await attest(c.stack, c.stack.attester, 1, 1060, [80n], { refUID: uid });
      });
      expectFail(result, /EnergyReplaced of .* subtracts 1 Wh but that attestation recorded 70 Wh/);
    });

    it("10: replacement link and period start forged back, then the replaced UID is replaced again", async function () {
      let total = 0n;
      const result = await forged(async (c) => {
        const { uid: u1 } = await attest(c.stack, c.stack.attester, 1, 1060, [100n]);
        await attest(c.stack, c.stack.attester, 1, 1060, [300n], { refUID: u1 });
        await setStorage(c.connection, c.stack.proxyAddress, mappingSlot("bytes32", u1, c.entry("_replacedBy").slot), ZeroHash);
        await setStorage(c.connection, c.stack.proxyAddress, mappingSlot("uint64", 1060, mappingSlot("uint64", 1, c.entry("_attestedPeriodStarts").slot)), u1);
        await attest(c.stack, c.stack.attester, 1, 1060, [100n], { refUID: u1 }); // subtracts 100 again: 800 instead of 600
        total = await c.stack.registry.getTotalGeneratedEnergy(1);
      });
      expect(total).to.equal(800n);
      expectFail(result, /EnergyReplaced of .* but it was already replaced by .* in the window/);
      expectFail(result, /EnergyReplaced of .* but the expected UID at project 1 period start 1060 is /);
      expectFail(result, /^getReplacementUID\(oldUid\) = newUid for the 2 EnergyReplaced event\(s\) since the snapshot: /m);
    });

    it("11: suspension forged off around an attestation of the suspended watcher", async function () {
      const result = await forged(async (c) => {
        const slot = mappingSlot("uint64", 1, c.entry("_suspendedWatchers").slot);
        await c.stack.registry.connect(c.stack.owner).suspendWatcher(1, "x");
        await setStorage(c.connection, c.stack.proxyAddress, slot, ZeroHash);
        await attest(c.stack, c.stack.attester, 1, 1060, [999n]);
        await setStorage(c.connection, c.stack.proxyAddress, slot, "0x" + "1".padStart(64, "0"));
      });
      expectFail(result, /EnergyAttested project 1 but watcher 1 is suspended in the expected state/);
    });

    it("12 (v1 window): energy type flag forged, a project registered with it, then the type registered", async function () {
      const c = await v1WithActivity();
      const layout = await getStorageLayout(hre, "EnergyRegistryV1");
      const slot = BigInt(layout.storage.find((x) => x.label === "_energyTypeRegistered")!.slot);
      await setStorage(c.connection, c.stack.proxyAddress, mappingSlot("uint8", 20, slot), "0x" + "1".padStart(64, "0"));
      await c.stack.registry.connect(c.stack.watcherOwner).registerProject(1, "P3", 20);
      await c.stack.registry.connect(c.stack.owner).registerEnergyType(20, "late");
      await upgradeToV2(c.connection, c.stack);
      expectFail(await verifyNow(c.provider, c.before), /ProjectRegistered 3 with energy type 20, which is not registered in the expected state/);
    });
  });

  describe("v2 attestation storage written in the window is read back (a forged slot with no later event fails)", function () {
    const word = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
    const record = (to: bigint, energyWh: bigint) => "0x" + energyWh.toString(16).padStart(48, "0") + to.toString(16).padStart(16, "0");
    const slotBase = async (label: string) => BigInt((await getStorageLayout(hre, "EnergyRegistry")).storage.find((x) => x.label === label)!.slot);
    /** Runs `activity`, checks verify passes, applies `forge` (no event), then returns the failed checks. */
    async function forgedAfter(
      activity: (c: Awaited<ReturnType<typeof v1WithActivity>>) => Promise<Record<string, string>>,
      forge: (c: Awaited<ReturnType<typeof v1WithActivity>>, uids: Record<string, string>) => Promise<void>
    ) {
      const c = await v1WithActivity();
      const uids = await activity(c);
      expect(failed((await verifyNow(c.provider, c.before)).checks)).to.deep.equal([]);
      await forge(c, uids);
      const result = await verifyNow(c.provider, c.before);
      expect(result.replay.problems).to.deep.equal([]);
      expect(result.mismatches).to.deep.equal([]);
      return failed(result.checks);
    }
    const v2Replacement = async (c: Awaited<ReturnType<typeof v1WithActivity>>) => {
      await upgradeToV2(c.connection, c.stack);
      const { uid: u1 } = await attest(c.stack, c.stack.attester, 1, 1060, [70n]);
      const { uid: u2 } = await attest(c.stack, c.stack.attester, 1, 1060, [80n], { refUID: u1 });
      return { u1, u2 };
    };
    const v1WindowAttestation = async (c: Awaited<ReturnType<typeof v1WithActivity>>) => {
      const { uid } = await attest(c.stack, c.stack.attester, 1, 1060, [70n]);
      await upgradeToV2(c.connection, c.stack);
      return { uid };
    };
    const set = async (c: Awaited<ReturnType<typeof v1WithActivity>>, label: string, slot: (base: bigint) => bigint, value: string) =>
      setStorage(c.connection, c.stack.proxyAddress, slot(await slotBase(label)), value);

    it("_replacedBy of a replaced UID", async function () {
      const labels = await forgedAfter(v2Replacement, (c, u) => set(c, "_replacedBy", (b) => mappingSlot("bytes32", u.u1, b), u.u1.replace(/.$/, "f")));
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^getReplacementUID\(oldUid\) = newUid for the 1 EnergyReplaced event\(s\)/);
    });

    it("_attestedPeriodStarts of a replaced period", async function () {
      const labels = await forgedAfter(v2Replacement, (c, u) => set(c, "_attestedPeriodStarts", (b) => mappingSlot("uint64", 1060, mappingSlot("uint64", 1, b)), u.u1.replace(/.$/, "f")));
      expect(labels).to.have.length(2);
      expect(labels[0]).to.match(/^getAttestedPeriodStartUID = the last UID the events put at each of the 1 period start\(s\)/);
      expect(labels[1]).to.match(/^getAttestedPeriodUID\(p, from, to\) = that UID for each of those period start\(s\)/);
    });

    it("_attestationRecords of a v2 replacement", async function () {
      const labels = await forgedAfter(v2Replacement, (c, u) => set(c, "_attestationRecords", (b) => mappingSlot("bytes32", u.u2, b), record(1120n, 1n)));
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^getAttestationRecord\(uid\) = \(toTimestamp, energyWh\) of the event for the 2 attestation\(s\) since the upgrade/);
    });

    it("legacy _attestedPeriods of a v1-window attestation", async function () {
      const labels = await forgedAfter(v1WindowAttestation, (c) =>
        set(c, "_attestedPeriods", (b) => mappingSlot("uint64", 1120, mappingSlot("uint64", 1060, mappingSlot("uint64", 1, b))), ZeroHash));
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^getAttestedPeriodUID\(p, from, to\) = that UID .*: project 1 \[1060, 1120\) = 0x0{64}, events say /);
    });

    it("a v2 record added to a v1-window attestation", async function () {
      const labels = await forgedAfter(v1WindowAttestation, (c, u) => set(c, "_attestationRecords", (b) => mappingSlot("bytes32", u.uid, b), record(1120n, 5n)));
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^hasAttestationRecord\(uid\) = false for the 1 UID\(s\) of the window that v2 never recorded/);
    });

    it("a v2 record forged on a pre-snapshot UID, then a legitimate replacement subtracts the forged energy", async function () {
      const labels = await forgedAfter(async (c) => {
        await upgradeToV2(c.connection, c.stack);
        return { pre: await c.stack.registry.getAttestedPeriodStartUID(1, 1000) };
      }, async (c, u) => {
        await set(c, "_attestationRecords", (b) => mappingSlot("bytes32", u.pre, b), record(1060n, 1n));
        await attest(c.stack, c.stack.attester, 1, 1000, [600n], { refUID: u.pre }); // subtracts 1 instead of 500
        expect(await c.stack.registry.getTotalGeneratedEnergy(1)).to.equal(1099n);
      });
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^hasAttestationRecord\(uid\) = false for the 1 UID\(s\) .*: 0x/);
    });

    it("_replacedBy set on a current UID of the window", async function () {
      const labels = await forgedAfter(async (c) => {
        await upgradeToV2(c.connection, c.stack);
        return { uid: (await attest(c.stack, c.stack.attester, 1, 1060, [70n])).uid };
      }, (c, u) => set(c, "_replacedBy", (b) => mappingSlot("bytes32", u.uid, b), word(0xabn)));
      expect(labels).to.have.length(1);
      expect(labels[0]).to.match(/^getReplacementUID\(uid\) = 0x0 for the 1 UID\(s\) introduced in the window and not replaced in it: /);
    });
  });

  describe("replayEvents: each event changes exactly its fields", function () {
    const A = getAddress("0x" + "a1".repeat(20));
    const B = getAddress("0x" + "b2".repeat(20));
    const base = (): Snapshot => ({
      meta: { chainId: "1", blockNumber: 1, proxy: A, implementation: A, resolvers: [A], probes: [B], takenAt: "" },
      values: {
        owner: A, pendingOwner: ZeroAddress, energyTypeAdmin: A, nextWatcherId: "3", nextProjectId: "3", [`resolver:${A}`]: true,
        "watcher:1": { owner: A, registered: true, name: "W1", projects: ["1", "2"], generated: "100", consumed: "7", attesters: [false] },
        "watcher:2": { owner: B, registered: true, name: "W2", projects: [], generated: "0", consumed: "0", attesters: [false] },
        "project:1": { watcherId: "1", registered: true, energyType: "1", name: "P1", generated: "100", consumed: "0", lastTimestamp: "60", metadataURI: "", attesters: [false] },
        "project:2": { watcherId: "1", registered: true, energyType: "0", name: "P2", generated: "0", consumed: "7", lastTimestamp: "9", metadataURI: "", attesters: [false] },
        "energyType:13": { registered: true, name: "h" },
        "energyType:14": { registered: false, name: "" },
      },
    });
    const log = (name: string, args: unknown[]): Log => ({ ...iface.encodeEventLog(name, args), blockNumber: 5, index: 0 }) as unknown as Log;
    const diff = (name: string, args: unknown[]) => {
      const before = base();
      const r = replayEvents(iface, before, [log(name, args)]);
      expect(r.problems).to.deep.equal([]);
      return { changes: compareValues(before.values, r.expected), r };
    };
    const cases: Array<[string, unknown[], string[]]> = [
      ["EnergyAttested", [1, "0x" + "11".repeat(32), 60, 120, 30, B, 1, "", [30]],
        ['project:1.generated: expected "100", found "130"', 'project:1.lastTimestamp: expected "60", found "120"', 'watcher:1.generated: expected "100", found "130"']],
      ["EnergyReplaced", [2, "0x" + "11".repeat(32), "0x" + "22".repeat(32), 0, 9, 7, 3, B, "", [3]],
        ['project:2.consumed: expected "7", found "3"', 'watcher:1.consumed: expected "7", found "3"']],
      ["AttesterAdded", [1, B], ["project:1.attesters: expected [false], found [true]"]],
      ["AttesterAdded", [1, A], []], // not a probe address: nothing recorded
      ["WatcherAttesterAdded", [2, B], ["watcher:2.attesters: expected [false], found [true]"]],
      ["ProjectMetadataURISet", [2, "ipfs://m"], ['project:2.metadataURI: expected "", found "ipfs://m"']],
      ["ProjectDeregistered", [1], ["project:1.registered: expected true, found false"]],
      ["ProjectTransferProposed", [1, 1, 2, A], []],
      ["ProjectTransferred", [1, 1, 2], [
        'project:1.watcherId: expected "1", found "2"', 'watcher:1.generated: expected "100", found "0"', 'watcher:1.projects: expected ["1","2"], found ["2"]',
        'watcher:2.generated: expected "0", found "100"', 'watcher:2.projects: expected [], found ["1"]']],
      ["ProjectTransferred", [1, 1, 1], ['watcher:1.projects: expected ["1","2"], found ["2","1"]']],
      ["WatcherOwnershipTransferred", [2, B, A], [`watcher:2.owner: expected "${B}", found "${A}"`]],
      ["WatcherOwnershipTransferStarted", [2, B, A], []],
      ["WatcherSuspended", [1, "r"], []],
      ["EnergyTypeAdminTransferStarted", [A, B], []],
      ["EnergyTypeAdminTransferred", [A, B], [`energyTypeAdmin: expected "${A}", found "${B}"`]],
      ["OwnershipTransferStarted", [A, B], [`pendingOwner: expected "${ZeroAddress}", found "${B}"`]],
      ["OwnershipTransferred", [A, ZeroAddress], [`owner: expected "${A}", found "${ZeroAddress}"`]], // accepted by the (empty) pending owner
      ["ResolverDeauthorized", [A], [`resolver:${A}: expected true, found false`]],
      ["ResolverAuthorized", [B], []], // not a tracked resolver
      ["EnergyTypeRegistered", [14, "x"], ['energyType:14.name: expected "", found "x"', "energyType:14.registered: expected false, found true"]],
      ["EnergyTypeRemoved", [13, "h"], ['energyType:13.name: expected "h", found ""', "energyType:13.registered: expected true, found false"]],
      ["Upgraded", [B], []],
      ["Initialized", [2], []],
    ];
    for (const [name, args, changes] of cases) {
      it(`${name}(${args.length} args) -> ${changes.length} field(s)`, function () {
        expect(diff(name, args).changes).to.deep.equal(changes);
      });
    }
    it("swap-and-pop: removing a non-last project moves the last one into its place", function () {
      const before = base();
      (before.values["watcher:1"] as { projects: string[] }).projects = ["1", "2", "5"];
      const r = replayEvents(iface, before, [log("ProjectTransferred", [1, 1, 2])]);
      expect(r.problems).to.deep.equal([]);
      expect((r.expected["watcher:1"] as { projects: string[] }).projects).to.deep.equal(["5", "2"]);
    });

    it("each event is checked against the expected state it applies to", function () {
      const problems = (events: Log[], mutate: (s: Snapshot) => void = () => {}) => {
        const before = base();
        mutate(before);
        return replayEvents(iface, before, events).problems.map((p) => p.replace(/^block \d+ log \d+: /, ""));
      };
      const up = log("Upgraded", [B]); // B differs from the snapshot implementation A: v2 semantics afterwards
      expect(problems([log("WatcherUnsuspended", [1])])).to.deep.equal(["WatcherUnsuspended watcher 1 but it is not suspended in the expected state"]);
      expect(problems([log("WatcherSuspended", [1, "r"]), log("WatcherSuspended", [1, "r"])])).to.deep.equal(["WatcherSuspended watcher 1 but it is already suspended in the expected state"]);
      expect(problems([log("AttesterRemoved", [1, B])])).to.deep.equal([`AttesterRemoved project 1 ${B} but it is already unauthorized in the expected state`]);
      expect(problems([log("WatcherAttesterAdded", [1, B]), log("WatcherAttesterAdded", [1, B])])).to.deep.equal([`WatcherAttesterAdded watcher 1 ${B} but it is already authorized in the expected state`]);
      expect(problems([log("OwnershipTransferStarted", [B, A])])).to.deep.equal([`OwnershipTransferStarted by ${B} but the expected owner is ${A}`]);
      expect(problems([log("OwnershipTransferred", [A, B])])).to.deep.equal([`OwnershipTransferred to ${B} but the expected pending owner is ${ZeroAddress}`]);
      expect(problems([log("OwnershipTransferStarted", [A, B]), log("OwnershipTransferred", [A, B])])).to.deep.equal([]);
      // Energy type admin: v1 one-step before the upgrade, two-step after it
      expect(problems([log("EnergyTypeAdminTransferred", [A, B])])).to.deep.equal([]);
      expect(problems([up, log("EnergyTypeAdminTransferred", [A, B])])).to.deep.equal([`EnergyTypeAdminTransferred to ${B} but the expected pending admin is ${ZeroAddress}`]);
      expect(problems([log("EnergyTypeAdminTransferStarted", [B, B])])).to.deep.equal([`EnergyTypeAdminTransferStarted by ${B} but the expected admin is ${A}`]);
      // Watcher owner: same rule
      expect(problems([log("WatcherOwnershipTransferred", [2, B, A])])).to.deep.equal([]);
      expect(problems([up, log("WatcherOwnershipTransferred", [2, B, A])])).to.deep.equal([`WatcherOwnershipTransferred watcher 2 to ${A} but the expected pending owner is ${ZeroAddress}`]);
      expect(problems([up, log("WatcherOwnershipTransferStarted", [2, B, A]), log("WatcherOwnershipTransferred", [2, B, A])])).to.deep.equal([]);
      expect(problems([log("WatcherOwnershipTransferred", [2, A, A])])).to.deep.equal([`WatcherOwnershipTransferred watcher 2 from ${A} but the expected owner is ${B}`]);
      // Energy types
      expect(problems([up, log("EnergyTypeRegistered", [13, "h2"])])).to.deep.equal(["EnergyTypeRegistered 13 but it is already registered in the expected state"]);
      expect(problems([log("EnergyTypeRegistered", [13, "h2"])])).to.deep.equal([]); // v1 accepted it
      expect(problems([log("EnergyTypeRemoved", [13, "other"])])).to.deep.equal(['EnergyTypeRemoved 13 "other" but the expected type is {"registered":true,"name":"h"}']);
      // Ids, transfers, chain tip, deregistered projects
      expect(problems([log("WatcherRegistered", [5, "W5", B])])).to.deep.equal(["WatcherRegistered 5 but the expected next watcher id is 3"]);
      expect(problems([log("ProjectRegistered", [2, 2, "dup", 0])])).to.deep.equal(["ProjectRegistered 2 but the expected next project id is 3", "ProjectRegistered 2 overwrites an existing project of the expected state"]);
      expect(problems([log("ProjectTransferred", [1, 2, 1])])).to.deep.equal([
        "ProjectTransferred project 1 from watcher 2 but the expected watcher is 1",
        "ProjectTransferred project 1 is not in the expected project list of watcher 2",
      ]);
      expect(problems([log("EnergyAttested", [1, "0x" + "11".repeat(32), 61, 120, 30, B, 1, "", [30]])])).to.deep.equal(["EnergyAttested project 1 from 61 but the expected chain tip is 60"]);
      expect(problems([log("ProjectDeregistered", [1]), log("ProjectMetadataURISet", [1, "u"])])).to.deep.equal(["ProjectMetadataURISet on project 1, which is deregistered in the expected state"]);
      // Old energy of a replaced attestation introduced in the window
      const u1 = "0x" + "11".repeat(32);
      const u2 = "0x" + "22".repeat(32);
      const attested = log("EnergyAttested", [1, u1, 60, 120, 70, B, 1, "", [70]]);
      expect(problems([attested, log("EnergyReplaced", [1, u1, u2, 60, 120, 70, 80, B, "", [80]])])).to.deep.equal([]);
      expect(problems([attested, log("EnergyReplaced", [1, u1, u2, 60, 120, 1, 80, B, "", [80]])])).to.deep.equal([`EnergyReplaced of ${u1} subtracts 1 Wh but that attestation recorded 70 Wh`]);
      expect(problems([log("EnergyReplaced", [1, u1, u2, 60, 120, 1, 80, B, "", [80]])])).to.deep.equal([]); // UID older than the snapshot: not checkable
      // A UID is replaced once, only while it occupies its period start, and only for its own project and period
      const u3 = "0x" + "33".repeat(32);
      const replace = (old: string, nu: string, projectId = 1, from = 60, to = 120) => log("EnergyReplaced", [projectId, old, nu, from, to, 70, 80, B, "", [80]]);
      expect(problems([replace(u1, u2), replace(u1, u3)])).to.deep.equal([
        `EnergyReplaced of ${u1} but it was already replaced by ${u2} in the window`,
        `EnergyReplaced of ${u1} but the expected UID at project 1 period start 60 is ${u2}`,
      ]);
      expect(problems([attested, replace(u3, u2)])).to.deep.equal([`EnergyReplaced of ${u3} but the expected UID at project 1 period start 60 is ${u1}`]);
      expect(problems([attested, replace(u1, u2, 2)])).to.deep.equal([`EnergyReplaced of ${u1} for project 2 [60, 120) but it was attested for project 1 [60, 120)`]);
      expect(problems([attested, replace(u1, u2, 1, 60, 180)])).to.deep.equal([`EnergyReplaced of ${u1} for project 1 [60, 180) but it was attested for project 1 [60, 120)`]);
      // A project needs a registered energy type (0 = consumer is always valid)
      expect(problems([log("ProjectRegistered", [3, 2, "P3", 14])])).to.deep.equal(["ProjectRegistered 3 with energy type 14, which is not registered in the expected state"]);
      expect(problems([log("ProjectRegistered", [3, 2, "P3", 13])])).to.deep.equal([]);
      // A suspended watcher cannot attest, register or move projects; it can still correct (replace) its data
      const suspend1 = log("WatcherSuspended", [1, "r"]);
      const propose12 = log("ProjectTransferProposed", [1, 1, 2, A]);
      expect(problems([up, suspend1, log("EnergyAttested", [1, u1, 60, 120, 30, B, 1, "", [30]])])).to.deep.equal(["EnergyAttested project 1 but watcher 1 is suspended in the expected state"]);
      expect(problems([up, suspend1, log("ProjectRegistered", [3, 1, "P3", 0])])).to.deep.equal(["ProjectRegistered 3 but watcher 1 is suspended in the expected state"]);
      expect(problems([up, propose12, suspend1, log("ProjectTransferred", [1, 1, 2])])).to.deep.equal(["ProjectTransferred project 1 but watcher 1 is suspended in the expected state"]);
      expect(problems([up, propose12, log("WatcherSuspended", [2, "r"]), log("ProjectTransferred", [1, 1, 2])])).to.deep.equal(["ProjectTransferred project 1 but watcher 2 is suspended in the expected state"]);
      expect(problems([up, suspend1, propose12])).to.deep.equal(["ProjectTransferProposed project 1 but watcher 1 is suspended in the expected state"]);
      expect(problems([up, suspend1, replace(u1, u2)])).to.deep.equal([]);
      // v1 rules (before the Upgraded of a v1 snapshot): v1 does not enforce suspension
      expect(problems([suspend1, log("EnergyAttested", [1, u1, 60, 120, 30, B, 1, "", [30]])])).to.deep.equal([]);
      // Two-step project transfer (v2): accept needs the matching proposal, by the current source owner
      expect(problems([up, log("ProjectTransferred", [1, 1, 2])])).to.deep.equal([
        `ProjectTransferred project 1 from watcher 1 (owner ${A}) to watcher 2 but the expected pending transfer is {"toWatcherId":"0","fromWatcherId":"0","proposer":"${ZeroAddress}"}`,
      ]);
      expect(problems([up, propose12, log("ProjectTransferred", [1, 1, 2])])).to.deep.equal([]);
      expect(problems([up, log("ProjectTransferProposed", [1, 1, 2, B])])).to.deep.equal([`ProjectTransferProposed project 1 by ${B} but the expected owner of watcher 1 is ${A}`]);
      expect(problems([up, propose12, log("ProjectTransferCancelled", [1, 1, 2]), log("ProjectTransferred", [1, 1, 2])])).to.have.length(1);
      expect(problems([up, log("ProjectTransferCancelled", [1, 1, 2])])).to.deep.equal([
        `ProjectTransferCancelled project 1 to watcher 2 but the expected pending transfer is {"toWatcherId":"0","fromWatcherId":"0","proposer":"${ZeroAddress}"}`,
      ]);
      // A proposal made by the previous owner of the source watcher is stale (the contract reverts StaleProjectTransfer)
      expect(problems([up, propose12, log("WatcherOwnershipTransferStarted", [1, A, B]), log("WatcherOwnershipTransferred", [1, A, B]), log("ProjectTransferred", [1, 1, 2])])).to.have.length(1);
      // v1 rules: the one-step transfer needs no proposal
      expect(problems([log("ProjectTransferred", [1, 1, 2])])).to.deep.equal([]);
    });

    it("logs are replayed in (blockNumber, index) order whatever order they arrive in", function () {
      const at = (l: Log, blockNumber: number, index: number) => ({ ...l, blockNumber, index }) as unknown as Log;
      const r = replayEvents(iface, base(), [at(log("WatcherSuspended", [1, "r"]), 9, 0), at(log("WatcherUnsuspended", [1]), 9, 1)].reverse());
      expect(r.problems).to.deep.equal([]);
    });

    it("v2-only expectations, new ids, unknown events and missing ids", function () {
      expect(diff("WatcherSuspended", [1, "r"]).r.v2.suspended).to.deep.equal({ "1": true });
      expect(diff("WatcherOwnershipTransferStarted", [2, B, A]).r.v2.pendingWatcherOwner).to.deep.equal({ "2": A });
      expect(diff("EnergyTypeAdminTransferStarted", [A, B]).r.v2.pendingEnergyTypeAdmin).to.equal(B);
      const reg = diff("WatcherRegistered", [3, "W3", B]);
      expect(reg.changes).to.deep.equal(['nextWatcherId: expected "3", found "4"', "watcher:3: expected (absent), found " + JSON.stringify({ owner: B, registered: true, name: "W3", projects: [], generated: "0", consumed: "0", attesters: [false] })]);
      const proj = diff("ProjectRegistered", [3, 2, "P3", 0]);
      expect(proj.changes.slice(0, 2)).to.deep.equal(['nextProjectId: expected "3", found "4"', 'project:3: expected (absent), found {"watcherId":"2","registered":true,"energyType":"0","name":"P3","generated":"0","consumed":"0","lastTimestamp":"0","metadataURI":"","attesters":[false]}']);
      const foreign = { topics: ["0x" + "ab".repeat(32)], data: "0x", blockNumber: 7, index: 2 } as unknown as Log;
      expect(replayEvents(iface, base(), [foreign]).problems).to.deep.equal([`block 7 log 2: unrecognised event topic 0x${"ab".repeat(32)}`]);
      expect(replayEvents(iface, base(), [log("ProjectDeregistered", [9])]).problems).to.deep.equal(["block 5 log 0: project 9 is not in the expected state"]);
    });
  });

  it("probe addresses can be derived from every attester ever added", async function () {
    const { stack, provider, before } = await v1WithActivity();
    await stack.registry.connect(stack.watcherOwner).addWatcherAttester(1, stack.signers[8].address);
    await stack.registry.connect(stack.watcherOwner).removeWatcherAttester(1, stack.signers[8].address);
    const logs = await registryLogs(provider, before.meta.proxy, 0, await provider.getBlockNumber(), 5, attesterAddedTopics(iface));
    expect(logs.map((l) => iface.parseLog(l)!.name)).to.deep.equal(["AttesterAdded", "AttesterAdded", "WatcherAttesterAdded"]);
    expect(attesterAddresses(iface, logs)).to.deep.equal([stack.attester.address, stack.signers[8].address].sort());
  });

  it("a probe address given twice (any case) is recorded once, so a legitimate removal still verifies", async function () {
    const connection = await hre.network.connect();
    const stack = await deployStack(connection, "EnergyRegistryV1");
    await stack.registry.connect(stack.watcherOwner).registerWatcher("W1");
    await stack.registry.connect(stack.watcherOwner).registerProject(1, "P1", 1);
    await stack.registry.connect(stack.watcherOwner).addAttester(1, stack.attester.address);
    const provider = connection.ethers.provider as unknown as Provider;
    const a = stack.attester.address;
    const before = await readRegistryState(provider, abi, stack.proxyAddress, [await stack.resolver.getAddress()], await provider.getBlockNumber(), [a, a.toLowerCase()]);
    expect(before.meta.probes).to.deep.equal([a]);
    expect(uniqueAddresses([a.toLowerCase(), stack.signers[8].address, a])).to.deep.equal([a, stack.signers[8].address]);
    await upgradeToV2(connection, stack);
    await stack.registry.connect(stack.watcherOwner).removeAttester(1, a);
    const result = await verifyNow(provider, before);
    expect(result.mismatches).to.deep.equal([]);
    expect(failed(result.checks)).to.deep.equal([]);
  });

  it("a snapshot written with repeated probes (before deduplication) still verifies", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    const a = stack.attester.address;
    // As readRegistryState wrote it before probes were deduplicated: one attester entry per listed probe.
    const old: Snapshot = JSON.parse(JSON.stringify(before));
    old.meta.probes = [a, stack.signers[8].address, a.toLowerCase()];
    for (const value of Object.values(old.values)) {
      const v = value as { attesters?: boolean[] } | null;
      if (v && Array.isArray(v.attesters)) v.attesters = [v.attesters[0], v.attesters[1], v.attesters[0]];
    }
    expect((old.values["project:1"] as { attesters: boolean[] }).attesters).to.deep.equal([true, false, true]);
    await upgradeToV2(connection, stack);
    await stack.registry.connect(stack.watcherOwner).removeAttester(1, a);
    const result = await verifyNow(provider, old);
    expect(result.mismatches).to.deep.equal([]);
    expect(failed(result.checks)).to.deep.equal([]);
  });

  describe("BLOCK pin, raw v2 slots, re-upgrade and v2 -> v2.x", function () {
    it("readBlock: BLOCK pins the read block exactly; otherwise latest - CONFIRMATIONS", function () {
      expect(readBlock(100, 32, undefined)).to.deep.equal({ block: 68, pinned: false });
      expect(readBlock(100, 32, " ")).to.deep.equal({ block: 68, pinned: false });
      expect(readBlock(100, 32, "90")).to.deep.equal({ block: 90, pinned: true });
      expect(readBlock(100, 32, "100")).to.deep.equal({ block: 100, pinned: true });
      expect(() => readBlock(100, 32, "101")).to.throw(/BLOCK=101 is above the chain height 100/);
      expect(() => readBlock(100, 32, "-1")).to.throw(/BLOCK must be an integer >= 0/);
      expect(() => readBlock(10, 32, undefined)).to.throw(/CONFIRMATIONS=32 exceeds the chain height 10/);
    });

    it("a pinned block gives the same snapshot values whatever the chain did afterwards", async function () {
      const { stack, provider, before } = await v1WithActivity();
      await attest(stack, stack.attester, 1, 1060, [70n]);
      const again = await readRegistryState(provider, abi, stack.proxyAddress, before.meta.resolvers, before.meta.blockNumber, before.meta.probes);
      expect(again.values).to.deep.equal(before.values);
      expect(again.storage).to.deep.equal(before.storage);
    });

    async function v2Proxy() {
      const connection = await hre.network.connect();
      const stack = await deployStack(connection, "EnergyRegistry");
      const { registry, attester, watcherOwner, signers, owner } = stack;
      await registry.connect(watcherOwner).registerWatcher("W1");
      await registry.connect(signers[5]).registerWatcher("W2");
      await registry.connect(watcherOwner).registerProject(1, "P1", 1);
      await registry.connect(signers[5]).registerProject(2, "P2", 0);
      await registry.connect(watcherOwner).addAttester(1, attester.address);
      await registry.connect(signers[5]).addAttester(2, attester.address);
      await attest(stack, attester, 1, 1000, [500n]);
      await registry.connect(owner).suspendWatcher(2, "review");
      await registry.connect(watcherOwner).transferWatcherOwnership(1, signers[7].address);
      await registry.connect(owner).transferEnergyTypeAdmin(signers[8].address);
      await registry.connect(watcherOwner).proposeProjectTransfer(1, 1);
      const provider = connection.ethers.provider as unknown as Provider;
      return { connection, stack, provider, resolver: await stack.resolver.getAddress() };
    }
    const raw = (s: { signers: Array<{ address: string }>; watcherOwner: { address: string } }) => ({
      suspended: { "2": true },
      pendingWatcherOwner: { "1": s.signers[7].address },
      pendingEnergyTypeAdmin: s.signers[8].address,
      pendingProjectTransfer: { "1": { toWatcherId: "1", fromWatcherId: "1", proposer: s.watcherOwner.address } },
    });

    it("snapshot reads slots 22-26 raw: a v1 proxy has none set, a v2 proxy shows its suspensions and proposals", async function () {
      const { before } = await v1WithActivity();
      expect(before.meta.registryVersion).to.equal("v1");
      expect(before.storage).to.deep.include({ suspended: {}, pendingWatcherOwner: {}, pendingEnergyTypeAdmin: ZeroAddress, pendingProjectTransfer: {} });
      expect(Object.keys(before.storage!.slots)).to.deep.equal(["22", "23", "24", "25", "26"]);
      const { stack, provider, resolver } = await v2Proxy();
      const snap = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], await provider.getBlockNumber());
      expect(snap.meta.registryVersion).to.equal("v2");
      expect(snap.storage).to.deep.include(raw(stack));
      expect(BigInt(snap.storage!.slots["25"])).to.equal(BigInt(stack.signers[8].address));
      expect(BigInt(snap.storage!.slots["23"])).to.equal(0n); // a mapping's own slot is always empty
      // The raw reads agree with the v2 views
      expect(await stack.registry.getPendingProjectTransfer(1)).to.deep.equal([1n, 1n, stack.watcherOwner.address]);
    });

    it("re-upgrade after a rollback: stale slot 23-26 values are expected, v1-window activity of a suspended watcher passes", async function () {
      const { connection, stack, provider, resolver } = await v2Proxy();
      const { registry, attester, owner, signers } = stack;
      const v1 = await (await connection.ethers.getContractFactory("EnergyRegistryV1")).deploy();
      await registry.connect(owner).upgradeToAndCall(await v1.getAddress(), "0x"); // rollback
      const before = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], await provider.getBlockNumber(), [attester.address]);
      expect(before.meta.registryVersion).to.equal("v1");
      expect(before.storage).to.deep.include(raw(stack));
      // v1 does not enforce the stale suspension of watcher 2
      await attest(stack, attester, 2, 5000, [40n]);
      await upgradeToV2(connection, stack);
      let result = await verifyNow(provider, before);
      expect(result.replay.problems).to.deep.equal([]);
      expect(result.mismatches).to.deep.equal([]);
      expect(failed(result.checks)).to.deep.equal([]);
      // Neutralizing after the re-upgrade (doc section 5) verifies too
      await registry.connect(owner).unsuspendWatcher(2);
      await registry.connect(stack.watcherOwner).transferWatcherOwnership(1, stack.watcherOwner.address);
      await registry.connect(stack.watcherOwner).cancelProjectTransfer(1);
      result = await verifyNow(provider, before);
      expect(result.replay.problems).to.deep.equal([]);
      expect(failed(result.checks)).to.deep.equal([]);
      // Accepting a stale proposal that nobody renewed is reported
      await registry.connect(signers[8]).acceptEnergyTypeAdmin();
      result = await verifyNow(provider, before);
      expect(result.replay.problems.join("\n")).to.match(/EnergyTypeAdminTransferred to .* accepts a proposal left in storage by an earlier v2 period/);
    });

    it("re-upgrade: a v1 one-step transfer leaves slot 26, and the stale proposal cannot be accepted", async function () {
      const { connection, stack, provider, resolver } = await v2Proxy();
      const { registry, owner, watcherOwner } = stack;
      await registry.connect(watcherOwner).registerWatcher("W3"); // watcher 3, same owner
      const v1 = await (await connection.ethers.getContractFactory("EnergyRegistryV1")).deploy();
      await registry.connect(owner).upgradeToAndCall(await v1.getAddress(), "0x");
      const before = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], await provider.getBlockNumber());
      await v1TransferProject(stack, watcherOwner, 1, 3);
      await upgradeToV2(connection, stack);
      await expect(registry.connect(watcherOwner).acceptProjectTransfer(1, 1)).to.be.revertedWithCustomError(registry, "StaleProjectTransfer");
      const result = await verifyNow(provider, before);
      expect(result.replay.problems).to.deep.equal([]);
      expect(failed(result.checks)).to.deep.equal([]);
      expect(result.replay.v2.pendingProjectTransfer["1"]).to.deep.equal({ toWatcherId: "1", fromWatcherId: "1", proposer: watcherOwner.address });
    });

    it("v2 -> v2.x: the snapshot of a v2 proxy verifies with v2 rules before the Upgraded", async function () {
      const { connection, stack, provider, resolver } = await v2Proxy();
      const { registry, attester, owner, signers } = stack;
      const block = await provider.getBlockNumber();
      const before = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block, [attester.address], 3, { recordsFromBlock: 0 });
      const noScan = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block, [attester.address]);
      // v2 activity before the upgrade: accept the pending proposals, a replacement of a v2 unit
      const pre = await registry.getAttestedPeriodStartUID(1, 1000);
      await registry.connect(signers[7]).acceptWatcherOwnership(1);
      await registry.connect(signers[8]).acceptEnergyTypeAdmin();
      await attest(stack, attester, 1, 1000, [600n], { refUID: pre }); // its record exists (v2): no absence check
      await registry.connect(owner).unsuspendWatcher(2);
      await registry.connect(signers[7]).proposeProjectTransfer(1, 2);
      await upgradeToV2(connection, stack); // the "v2.x" implementation
      await registry.connect(signers[5]).acceptProjectTransfer(1, 2);
      await attest(stack, attester, 1, 1060, [5n]);
      const knownAttestation = { projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid: (await registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase() };
      const result = await verifyAgainstSnapshot(provider, abi, before, await provider.getBlockNumber(), { knownAttestation });
      expect(result.replay.problems).to.deep.equal([]);
      expect(result.mismatches).to.deep.equal([]);
      expect(failed(result.checks)).to.deep.equal([]);
      expect(result.checks.map(([l]) => l)).to.include("KNOWN_ATTESTATION: getAttestationRecord(uid) = (1060, 600) of its event in the window");
      expect(result.after.values["watcher:2"]).to.deep.include({ owner: signers[5].address, projects: ["2", "1"], generated: "605" });
      // Without the scan (required on v2) the replaced pre-snapshot v2 unit cannot be checked: that line fails.
      const unscanned = await verifyAgainstSnapshot(provider, abi, noScan, await provider.getBlockNumber());
      expect(failed(unscanned.checks)).to.deep.equal([
        `slot-22 record known from the snapshot for every UID older than the snapshot that the window replaced (1 not derivable, v2 snapshot without a slot-22 scan (RECORDS_FROM_BLOCK unset, required on v2): check their record by hand (docs/UPGRADE-v2.md section 5): ${pre.toLowerCase()})`,
      ]);
    });

    it("v2 snapshot: a KNOWN_ATTESTATION older than the snapshot and outside the scan fails as not checked", async function () {
      const { connection, stack, provider, resolver } = await v2Proxy();
      const uid = (await stack.registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase();
      const known = { projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid };
      const from = (await provider.getBlockNumber()) + 1;
      await stack.registry.connect(stack.watcherOwner).setProjectMetadataURI(1, "ipfs://x");
      const block = await provider.getBlockNumber();
      const scanned = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block, [], 3, { recordsFromBlock: from });
      const covered = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block, [], 3, { recordsFromBlock: 0 });
      const noScan = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block);
      await upgradeToV2(connection, stack);
      const at = await provider.getBlockNumber();
      const verify = (snap: Snapshot) => verifyAgainstSnapshot(provider, abi, snap, at, { knownAttestation: known }).then((r) => failed(r.checks));
      expect(await verify(scanned)).to.deep.equal([
        `KNOWN_ATTESTATION: its record is NOT checked: the uid is outside the snapshot's slot-22 scan (from block ${from}); check getAttestationRecord(uid) by hand`,
      ]);
      expect(await verify(noScan)).to.deep.equal([
        "KNOWN_ATTESTATION: its record is NOT checked: the uid is outside the snapshot's slot-22 scan (RECORDS_FROM_BLOCK unset); check getAttestationRecord(uid) by hand",
      ]);
      expect(await verify(covered)).to.deep.equal([]);
    });

    describe("slot 22: records derived from the snapshot's event scan (RECORDS_FROM_BLOCK)", function () {
      const scanned = (provider: Provider, proxy: string, resolver: string, probes: string[] = [], recordsFromBlock = 0) =>
        provider.getBlockNumber().then((block) => readRegistryState(provider, abi, proxy, [resolver], block, probes, 3, { recordsFromBlock, logChunk: 4 }));
      const recordWord = (to: bigint, energyWh: bigint) => "0x" + energyWh.toString(16).padStart(48, "0") + to.toString(16).padStart(16, "0");
      const forgeRecord = async (connection: NetworkConnection, proxy: string, uid: string, word: string) => {
        const base = BigInt((await getStorageLayout(hre, "EnergyRegistry")).storage.find((x) => x.label === "_attestationRecords")!.slot);
        await setStorage(connection, proxy, mappingSlot("bytes32", uid, base), word);
      };

      it("helpers: attestationUids names uid, oldUid and newUid once; decodeRecord splits the packed word", async function () {
        const { stack, provider, resolver } = await v2Proxy();
        const pre = (await stack.registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase();
        const { uid: next } = await attest(stack, stack.attester, 1, 1000, [600n], { refUID: pre });
        const logs = await registryLogs(provider, stack.proxyAddress, 0, await provider.getBlockNumber(), 5, attestationTopics(iface));
        expect(attestationUids(iface, logs)).to.deep.equal([pre, next.toLowerCase()]);
        expect(decodeRecord(recordWord(1060n, 500n))).to.deep.equal({ toTimestamp: "1060", energyWh: "500" });
        expect(decodeRecord(ZeroHash)).to.deep.equal({ toTimestamp: "0", energyWh: "0" });
        const snap = await scanned(provider, stack.proxyAddress, resolver);
        expect(snap.storage!.recordsFromBlock).to.equal(0);
        expect(snap.storage!.records).to.deep.equal({ [pre]: { toTimestamp: "1060", energyWh: "500" }, [next.toLowerCase()]: { toTimestamp: "1060", energyWh: "600" } });
      });

      it("re-upgrade: a first-period v2 record replaced in the window verifies with no manual accept (and fails without the scan)", async function () {
        const { connection, stack, provider, resolver } = await v2Proxy();
        const { registry, attester, owner } = stack;
        const pre = (await registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase(); // recorded in the first v2 period
        const { uid: kept } = await attest(stack, attester, 1, 1060, [70n]); // first v2 period too; stays current
        const v1 = await (await connection.ethers.getContractFactory("EnergyRegistryV1")).deploy();
        await registry.connect(owner).upgradeToAndCall(await v1.getAddress(), "0x"); // rollback
        const withScan = await scanned(provider, stack.proxyAddress, resolver, [attester.address]);
        const noScan = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], withScan.meta.blockNumber, [attester.address]);
        expect(withScan.meta.registryVersion).to.equal("v1");
        expect(withScan.storage!.records![pre]).to.deep.equal({ toTimestamp: "1060", energyWh: "500" });
        await upgradeToV2(connection, stack);
        await attest(stack, attester, 1, 1000, [600n], { refUID: pre }); // v2 subtracts the stored 500
        const known = { projectId: "1", fromTimestamp: "1060", toTimestamp: "1120", uid: kept };
        const result = await verifyAgainstSnapshot(provider, abi, withScan, await provider.getBlockNumber(), { knownAttestation: known });
        expect(result.replay.problems).to.deep.equal([]);
        expect(failed(result.checks)).to.deep.equal([]);
        const labels = result.checks.map(([label]) => label);
        expect(labels).to.include.members([
          "getAttestationRecord(uid) = its slot-22 value at the snapshot for the 2 UID(s) of the snapshot's event scan from block 0 not recorded again in the window (2 with a record, 0 without)",
          "slot-22 record known from the snapshot for every UID older than the snapshot that the window replaced (0 not derivable)",
          "KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value at the snapshot (1120, 70)",
        ]);
        // The same window against the snapshot without the scan: the old by-hand case
        const old = await verifyAgainstSnapshot(provider, abi, noScan, await provider.getBlockNumber());
        expect(failed(old.checks)).to.deep.equal([
          `hasAttestationRecord(uid) = false for the 1 UID(s) of the window that v2 never recorded (introduced before the upgrade, or replaced without being introduced after it): ${pre}`,
        ]);
      });

      it("v2 -> v2.x: older v2 units replaced before and after the Upgraded are checked against their record", async function () {
        const { connection, stack, provider, resolver } = await v2Proxy();
        const { registry, attester } = stack;
        const { uid: second } = await attest(stack, attester, 1, 1060, [70n]);
        const before = await scanned(provider, stack.proxyAddress, resolver, [attester.address]);
        expect(before.meta.registryVersion).to.equal("v2");
        const pre = (await registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase();
        await attest(stack, attester, 1, 1000, [600n], { refUID: pre }); // before the Upgraded (v2 rules)
        await upgradeToV2(connection, stack);
        await attest(stack, attester, 1, 1060, [80n], { refUID: second }); // after it
        const result = await verifyNow(provider, before);
        expect(result.replay.problems).to.deep.equal([]);
        expect(result.mismatches).to.deep.equal([]);
        expect(failed(result.checks)).to.deep.equal([]);
      });

      it("a forged record on a scanned older UID: the replacement's energy and the record check both fail", async function () {
        const { connection, stack, provider, resolver } = await v2Proxy();
        const before = await scanned(provider, stack.proxyAddress, resolver);
        const pre = (await stack.registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase();
        await forgeRecord(connection, stack.proxyAddress, pre, recordWord(1060n, 1n)); // 500 -> 1, no event
        await upgradeToV2(connection, stack);
        await attest(stack, stack.attester, 1, 1000, [600n], { refUID: pre }); // subtracts the forged 1
        const result = await verifyNow(provider, before);
        expect(result.replay.problems.join("\n")).to.match(/EnergyReplaced of 0x[0-9a-f]{64} subtracts 1 Wh but its slot-22 record at the snapshot holds 500 Wh/);
        expect(failed(result.checks).join("\n")).to.match(/getAttestationRecord\(uid\) = its slot-22 value at the snapshot .*: 0x[0-9a-f]{64} = \(1060, 1\), snapshot slot 22 \(1060, 500\)/);
      });

      it("a forged record on a scanned v1 unit that no event touches fails", async function () {
        const { connection, stack, provider } = await v1WithActivity();
        const before = await scanned(provider, stack.proxyAddress, await stack.resolver.getAddress());
        const uid = Object.keys(before.storage!.records!)[0];
        expect(before.storage!.records![uid]).to.deep.equal({ toTimestamp: "0", energyWh: "0" });
        await upgradeToV2(connection, stack);
        await forgeRecord(connection, stack.proxyAddress, uid, recordWord(1060n, 7n));
        const result = await verifyNow(provider, before);
        expect(failed(result.checks)).to.have.length(1);
        expect(failed(result.checks)[0]).to.match(/^getAttestationRecord\(uid\) = its slot-22 value at the snapshot for the 1 UID\(s\) .*\(0 with a record, 1 without\): 0x[0-9a-f]{64} = \(1060, 7\)/);
      });

      it("a replaced UID outside the scan is reported as not derivable", async function () {
        const { connection, stack, provider, resolver } = await v2Proxy();
        const from = (await provider.getBlockNumber()) + 1; // after the attestation that introduced the UID
        await stack.registry.connect(stack.watcherOwner).setProjectMetadataURI(1, "ipfs://x");
        const before = await scanned(provider, stack.proxyAddress, resolver, [], from);
        expect(before.storage!.records).to.deep.equal({});
        const pre = (await stack.registry.getAttestedPeriodStartUID(1, 1000)).toLowerCase();
        await attest(stack, stack.attester, 1, 1000, [600n], { refUID: pre });
        await upgradeToV2(connection, stack);
        const result = await verifyNow(provider, before);
        expect(failed(result.checks)).to.include(
          `slot-22 record known from the snapshot for every UID older than the snapshot that the window replaced (1 not derivable, outside the snapshot's event scan from block ${from}: introduced before it, check their record by hand (docs/UPGRADE-v2.md section 5): ${pre})`
        );
      });

      it("RECORDS_FROM_BLOCK after the snapshot block is refused", async function () {
        const { stack, provider, resolver } = await v2Proxy();
        const block = await provider.getBlockNumber();
        let error = "";
        await readRegistryState(provider, abi, stack.proxyAddress, [resolver], block - 1, [], 3, { recordsFromBlock: block }).catch((e: Error) => (error = e.message));
        expect(error).to.match(/RECORDS_FROM_BLOCK \d+ is after the snapshot block \d+/);
      });
    });

    it("v2 -> v2.x: an event that breaks a v2 rule before the Upgraded is caught (suspended watcher in the snapshot)", async function () {
      const { connection, stack, provider, resolver } = await v2Proxy();
      const before = await readRegistryState(provider, abi, stack.proxyAddress, [resolver], await provider.getBlockNumber());
      // Forge the suspension of watcher 2 off, attest, forge it back on (no events): the replay knows it is suspended
      const slot = BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["uint64", "uint256"], [2, SUSPENDED_WATCHERS_SLOT])));
      await setStorage(connection, stack.proxyAddress, slot, ZeroHash);
      await attest(stack, stack.attester, 2, 5000, [40n]);
      await setStorage(connection, stack.proxyAddress, slot, "0x" + "1".padStart(64, "0"));
      await upgradeToV2(connection, stack);
      const result = await verifyNow(provider, before);
      expect(result.replay.problems.join("\n")).to.match(/EnergyAttested project 2 but watcher 2 is suspended in the expected state/);
    });
  });

  it("helpers: integer env values, bounded concurrency, log chunk guard, code classification", async function () {
    expect(intFromEnv("LOG_CHUNK", undefined, 2000, 1)).to.equal(2000);
    expect(intFromEnv("LOG_CHUNK", " 50 ", 2000, 1)).to.equal(50);
    expect(intFromEnv("CONFIRMATIONS", "0", 32, 0)).to.equal(0);
    for (const bad of ["0", "-1", "abc", "1.5", "1e3"]) expect(() => intFromEnv("LOG_CHUNK", bad, 2000, 1)).to.throw(/LOG_CHUNK must be an integer >= 1/);
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit(
      Array.from({ length: 10 }, (_, i) => async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return i;
      }),
      3
    );
    expect(out).to.deep.equal([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(peak).to.equal(3);

    const { provider, before } = await v1WithActivity();
    for (const chunk of [0, -1, Number.NaN]) {
      let error: unknown;
      try {
        await registryLogs(provider, before.meta.proxy, 1, 2, chunk);
      } catch (e) {
        error = e;
      }
      expect(String(error)).to.match(/log chunk must be a positive integer/);
    }
    const [v1, v2] = await Promise.all([hre.artifacts.readArtifact("EnergyRegistryV1"), hre.artifacts.readArtifact("EnergyRegistry")]);
    const candidates = [
      { label: "v1", deployedBytecode: v1.deployedBytecode, immutableReferences: v1.immutableReferences as never },
      { label: "v2", deployedBytecode: v2.deployedBytecode, immutableReferences: v2.immutableReferences as never },
    ];
    expect(classifyImplementation(await provider.getCode(before.meta.implementation), candidates)).to.equal("v1");
    expect(classifyImplementation("0x", candidates)).to.equal("no code");
    expect(classifyImplementation("0x6001", candidates)).to.equal("none of: v1; v2");
  });
});
