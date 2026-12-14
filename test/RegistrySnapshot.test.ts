// scripts/registry-snapshot-lib.ts (used by scripts/registry-v2-snapshot.ts) against an in-process v1 proxy:
// snapshot -> activity -> upgrade -> activity -> verify, plus tampering without events. The CLI itself is not run.
import { describe, it } from "mocha";
import { expect } from "chai";
import { AbiCoder, Interface, ZeroAddress, getAddress, keccak256, type InterfaceAbi, type Log, type Provider } from "ethers";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { attest, deployStack, upgradeToV2 } from "./helpers.js";
import {
  classifyImplementation,
  compareValues,
  intFromEnv,
  mapLimit,
  readRegistryState,
  registryLogs,
  replayEvents,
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
    await registry.connect(signers[6]).transferProject(1, 2);
    await registry.connect(signers[6]).transferProject(3, 1); // self-transfer: moves to the end of the list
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
      ["ProjectTransferred", [1, 1, 2], [
        'project:1.watcherId: expected "1", found "2"', 'watcher:1.generated: expected "100", found "0"', 'watcher:1.projects: expected ["1","2"], found ["2"]',
        'watcher:2.generated: expected "0", found "100"', 'watcher:2.projects: expected [], found ["1"]']],
      ["ProjectTransferred", [1, 1, 1], ['watcher:1.projects: expected ["1","2"], found ["2","1"]']],
      ["WatcherOwnershipTransferred", [2, B, A], [`watcher:2.owner: expected "${B}", found "${A}"`]],
      ["WatcherOwnershipTransferStarted", [2, B, A], []],
      ["WatcherSuspended", [1, "r"], []],
      ["WatcherUnsuspended", [1], []],
      ["EnergyTypeAdminTransferStarted", [A, B], []],
      ["EnergyTypeAdminTransferred", [A, B], [`energyTypeAdmin: expected "${A}", found "${B}"`]],
      ["OwnershipTransferStarted", [A, B], [`pendingOwner: expected "${ZeroAddress}", found "${B}"`]],
      ["OwnershipTransferred", [A, B], [`owner: expected "${A}", found "${B}"`]],
      ["ResolverDeauthorized", [A], [`resolver:${A}: expected true, found false`]],
      ["ResolverAuthorized", [B], []], // not a tracked resolver
      ["EnergyTypeRegistered", [14, "x"], ['energyType:14.name: expected "", found "x"', "energyType:14.registered: expected false, found true"]],
      ["EnergyTypeRemoved", [14, "x"], []],
      ["Upgraded", [B], []],
      ["Initialized", [2], []],
    ];
    for (const [name, args, changes] of cases) {
      it(`${name}(${args.length} args) -> ${changes.length} field(s)`, function () {
        expect(diff(name, args).changes).to.deep.equal(changes);
      });
    }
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
