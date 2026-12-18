// Upgrade compatibility of the v2 release (test fixture contracts/test/EnergyRegistryV2Release.sol, a copy of
// contracts/EnergyRegistry.sol as released) -> the implementation in this tree (v2.x):
//  (a) solc storageLayout diff: every release variable keeps its slot, offset and type; new variables are
//      appended before a reduced __gap that ends at the same slot;
//  (b) @openzeppelin/hardhat-upgrades validateUpgrade(release -> current);
//  (c) a populated release proxy (v2 state of every kind: suspensions, pending proposals, per-UID records,
//      replacement links) upgraded in place keeps every view;
//  (d) the resolver in this tree still compiles to the released (deployed) resolver code.
// While the tree holds the release itself these pass trivially; they start to matter with the first v2.x change.
// Refresh the fixtures per release: docs/UPGRADE-v2.md, "v2.x storage baseline".
import { describe, it } from "mocha";
import { expect } from "chai";
import { ZeroHash, type Contract } from "ethers";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { upgrades } from "@openzeppelin/hardhat-upgrades";
import { attest, deployStack, type Stack } from "./helpers.js";
import { getStorageLayout, normalizeTypeLabel, type StorageLayout } from "./storageLayout.js";
import { normalizeRuntime } from "../scripts/dry-run-lib.js";

const UPGRADE_OPTS = { kind: "uups" as const, unsafeAllow: ["constructor" as const] };
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const BASE = "EnergyRegistryV2Release";

/** Slots a variable takes (rounded up to whole slots). */
const slotsOf = (layout: StorageLayout, type: string) => (BigInt(layout.types[type].numberOfBytes) + 31n) / 32n;

interface Populated {
  stack: Stack;
  release: Contract;
  uids: string[];
  periods: Array<[number, number, number]>;
}

/** A release proxy with v2 state of every kind, written through the release ABI. */
async function populateRelease(connection: NetworkConnection): Promise<Populated> {
  const stack = await deployStack(connection, BASE, "EnergyAttestationResolverV2Release");
  const release = (await connection.ethers.getContractAt(BASE, stack.proxyAddress)) as unknown as Contract;
  const { attester, watcherOwner, signers, owner } = stack;
  const as = (signer: (typeof signers)[number]) => release.connect(signer) as Contract;
  await as(watcherOwner).registerWatcher("W1");
  await as(signers[5]).registerWatcher("W2");
  await as(signers[6]).registerWatcher("W3");
  await as(watcherOwner).registerProject(1, "Solar", 1);
  await as(watcherOwner).registerProject(1, "Load", 0);
  await as(signers[5]).registerProject(2, "Wind", 2);
  await as(watcherOwner).addAttester(1, attester.address);
  await as(watcherOwner).addAttester(2, attester.address);
  await as(signers[5]).addWatcherAttester(2, attester.address);
  await as(watcherOwner).setProjectMetadataURI(1, "ipfs://one");
  const { uid: a } = await attest(stack, attester, 1, 1000, [500n]);
  const { uid: b } = await attest(stack, attester, 1, 1000, [600n], { refUID: a });
  const { uid: c } = await attest(stack, attester, 1, 1060, [100n, 200n]);
  const { uid: d } = await attest(stack, attester, 2, 5000, [50n]);
  const { uid: e } = await attest(stack, attester, 3, 9000, [70n]);
  // Pending and suspended state, in every v2 slot
  await as(owner).suspendWatcher(3, "review");
  await as(watcherOwner).transferWatcherOwnership(1, signers[7].address);
  await as(owner).transferEnergyTypeAdmin(signers[8].address);
  await as(signers[5]).proposeProjectTransfer(3, 1);
  await as(owner).registerEnergyType(14, "offshore_solar");
  return {
    stack,
    release,
    uids: [a, b, c, d, e, ZeroHash],
    periods: [[1, 1000, 1060], [1, 1060, 1180], [2, 5000, 5060], [3, 9000, 9060]],
  };
}

/** Every view of the release ABI that reads state, for the ids and UIDs above. */
async function views(p: Populated): Promise<Record<string, unknown>> {
  const r = p.release;
  const out: Record<string, unknown> = {};
  out.owner = await r.owner();
  out.pendingOwner = await r.pendingOwner();
  out.admin = [await r.getEnergyTypeAdmin(), await r.getPendingEnergyTypeAdmin()];
  out.next = [await r.getNextWatcherId(), await r.getNextProjectId()];
  out.resolver = await r.isAuthorizedResolver(await p.stack.resolver.getAddress());
  for (let w = 0n; w <= 4n; w++) {
    out[`watcher${w}`] = [
      (await r.getWatcher(w)).toArray(),
      await r.getWatcherProjects(w),
      await r.getTotalGeneratedEnergyByWatcher(w),
      await r.getTotalConsumedEnergyByWatcher(w),
      await r.isWatcherSuspended(w),
      await r.getPendingWatcherOwner(w),
      await r.isWatcherAttester(w, p.stack.attester.address),
    ];
  }
  for (let id = 0n; id <= 4n; id++) {
    out[`project${id}`] = [
      (await r.getProject(id)).toArray(),
      (await r.getProjectContext(id)).toArray(),
      (await r.getPendingProjectTransfer(id)).toArray(),
      await r.getTotalGeneratedEnergy(id),
      await r.getTotalConsumedEnergy(id),
      await r.getProjectLastTimestamp(id),
      await r.getProjectMetadataURI(id),
      await r.isProjectAttester(id, p.stack.attester.address),
    ];
  }
  for (const [id, from, to] of p.periods) out[`period${id}-${from}-${to}`] = [await r.getAttestedPeriodUID(id, from, to), await r.getAttestedPeriodStartUID(id, from)];
  for (const uid of p.uids) {
    out[`uid${uid}`] = [(await r.getAttestationRecord(uid)).toArray(), await r.hasAttestationRecord(uid), await r.getReplacementUID(uid)];
  }
  for (let t = 0; t <= 16; t++) out[`type${t}`] = [await r.isEnergyTypeRegistered(t), await r.getEnergyTypeName(t)];
  return JSON.parse(JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

describe("Registry upgrade v2 release -> v2.x (this tree)", function () {
  it("(a) storage layout: every release variable keeps slot, offset and type; additions only take __gap slots", async function () {
    const base = await getStorageLayout(hre, BASE);
    const next = await getStorageLayout(hre, "EnergyRegistry");
    const baseVars = base.storage.filter((e) => e.label !== "__gap");
    for (const [i, e1] of baseVars.entries()) {
      const e2 = next.storage[i];
      expect(e2.label, `slot ${e1.slot}`).to.equal(e1.label);
      expect(e2.slot, e1.label).to.equal(e1.slot);
      expect(e2.offset, e1.label).to.equal(e1.offset);
      expect(normalizeTypeLabel(next.types[e2.type].label), e1.label).to.equal(normalizeTypeLabel(base.types[e1.type].label));
    }
    // Every struct of the release keeps its members in place (validateUpgrade below decides whether one may grow).
    for (const t1 of Object.values(base.types).filter((t) => t.members)) {
      const t2 = Object.values(next.types).find((t) => normalizeTypeLabel(t.label) === normalizeTypeLabel(t1.label));
      expect(t2, t1.label).to.not.equal(undefined);
      expect(t2!.members!.slice(0, t1.members!.length).map((m) => [m.label, m.slot, m.offset, normalizeTypeLabel(next.types[m.type].label)])).to.deep.equal(
        t1.members!.map((m) => [m.label, m.slot, m.offset, normalizeTypeLabel(base.types[m.type].label)])
      );
    }
    const baseGap = base.storage.find((e) => e.label === "__gap")!;
    const nextGap = next.storage.find((e) => e.label === "__gap")!;
    const appended = next.storage.slice(baseVars.length, next.storage.length - 1);
    // Appended variables start at the release's gap and are contiguous up to the new gap.
    let slot = BigInt(baseGap.slot);
    for (const e of appended) {
      expect(BigInt(e.slot), e.label).to.be.gte(slot);
      slot = BigInt(e.slot) + slotsOf(next, e.type);
    }
    expect(BigInt(nextGap.slot)).to.be.gte(slot);
    // __gap ends at the same slot: the total stays 50 slots past the v1 variables.
    const end = (e: { slot: string; type: string }, l: StorageLayout) => BigInt(e.slot) + slotsOf(l, e.type) - 1n;
    expect(end(nextGap, next)).to.equal(end(baseGap, base));
  });

  it("(b) validateImplementation(current) and validateUpgrade(release -> current) pass", async function () {
    const connection = await hre.network.connect();
    const api = await upgrades(hre, connection);
    const Base = await connection.ethers.getContractFactory(BASE);
    const Next = await connection.ethers.getContractFactory("EnergyRegistry");
    await api.validateImplementation(Next, UPGRADE_OPTS);
    await api.validateUpgrade(Base, Next, UPGRADE_OPTS);
    // The baseline is really compared: v1 (the release without the five v2 variables) is refused.
    const V1 = await connection.ethers.getContractFactory("EnergyRegistryV1");
    let refused = "";
    await api.validateUpgrade(Base, V1, UPGRADE_OPTS).catch((error: Error) => (refused = error.message));
    expect(refused).to.match(/New storage layout is incompatible/);
    expect(refused).to.match(/Deleted `_attestationRecords`/);
  });

  it("(c) a populated release proxy upgraded in place keeps every view, records and pending state included", async function () {
    const connection = await hre.network.connect();
    const p = await populateRelease(connection);
    const before = await views(p);
    // Sanity: the state is not trivial
    expect(before[`uid${p.uids[1]}`]).to.deep.equal([["1060", "600"], true, ZeroHash]);
    expect(before[`uid${p.uids[0]}`]).to.deep.equal([["1060", "500"], true, p.uids[1]]);
    expect((before.watcher3 as unknown[])[4]).to.equal(true);
    const impl = await (await connection.ethers.getContractFactory("EnergyRegistry")).deploy();
    await (await p.release.connect(p.stack.owner).getFunction("upgradeToAndCall")(await impl.getAddress(), "0x")).wait();
    expect(BigInt(await connection.ethers.provider.getStorage(p.stack.proxyAddress, IMPLEMENTATION_SLOT))).to.equal(BigInt(await impl.getAddress()));
    expect(await views(p)).to.deep.equal(before);
    // The upgraded proxy keeps working: the pending proposals can be completed, the chain continues.
    const { registry, signers, attester } = p.stack;
    await registry.connect(signers[7]).acceptWatcherOwnership(1);
    await registry.connect(signers[7]).acceptProjectTransfer(3, 1);
    const { uid } = await attest(p.stack, attester, 1, 1180, [5n]);
    expect(await registry.getAttestationRecord(uid)).to.deep.equal([1240n, 5n]);
  });

  it("(d) the resolver of this tree is the released resolver code (immutables and metadata masked)", async function () {
    const [current, released] = await Promise.all([
      hre.artifacts.readArtifact("EnergyAttestationResolver"),
      hre.artifacts.readArtifact("EnergyAttestationResolverV2Release"),
    ]);
    type Refs = Record<string, Array<{ start: number; length: number }>>;
    expect(current.deployedBytecode.length).to.equal(released.deployedBytecode.length);
    expect(normalizeRuntime(current.deployedBytecode, (current.immutableReferences ?? {}) as Refs)).to.equal(
      normalizeRuntime(released.deployedBytecode, (released.immutableReferences ?? {}) as Refs)
    );
  });
});
