// scripts/dry-run-sim.ts (the simulation of scripts/upgrade-registry-dry-run.ts) on local proxies: a first upgrade
// from v1, a v2 -> v2.x upgrade of a proxy with live v2 state, and a re-upgrade of a rolled-back proxy whose v2
// slots 22-26 were left by the first v2 period. Every check must pass with no line to accept by hand.
import { describe, it } from "mocha";
import { expect } from "chai";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { attest, deployStack, type RegistryImpl, type Stack } from "./helpers.js";
import { simulateUpgrade } from "../scripts/dry-run-sim.js";
import type { DryRunStack } from "../scripts/dry-run-lib.js";

const failed = (checks: Array<[string, boolean]>) => checks.filter(([, ok]) => !ok).map(([label]) => label);

async function dryRunStack(stack: Stack): Promise<DryRunStack> {
  return { proxy: stack.proxyAddress, resolver: await stack.resolver.getAddress(), eas: await stack.eas.getAddress(), schemaUID: stack.schemaUID };
}

/** A proxy running `impl`, with v2 state of every kind when it is a v2 implementation. */
async function populated(connection: NetworkConnection, impl: RegistryImpl) {
  const stack = await deployStack(connection, impl);
  const { registry, attester, watcherOwner, signers, owner } = stack;
  await registry.connect(watcherOwner).registerWatcher("W1");
  await registry.connect(signers[5]).registerWatcher("W2");
  await registry.connect(watcherOwner).registerProject(1, "P1", 1);
  await registry.connect(watcherOwner).addAttester(1, attester.address);
  const { uid } = await attest(stack, attester, 1, 1000, [500n]);
  if (impl !== "EnergyRegistryV1") {
    await registry.connect(watcherOwner).proposeProjectTransfer(1, 2);
    await registry.connect(owner).suspendWatcher(2, "review");
    await registry.connect(watcherOwner).transferWatcherOwnership(1, signers[7].address);
    await registry.connect(owner).transferEnergyTypeAdmin(signers[8].address);
  }
  return { stack, uid };
}

async function upgradeData(connection: NetworkConnection, stack: Stack) {
  const impl = await (await (await connection.ethers.getContractFactory("EnergyRegistry")).deploy()).getAddress();
  return { impl, data: stack.registry.interface.encodeFunctionData("upgradeToAndCall", [impl, "0x"]) };
}

describe("Dry-run simulation (scripts/dry-run-sim.ts)", function () {
  it("v1 -> v2: every check passes and the pre-upgrade attestation has no record", async function () {
    const connection = await hre.network.connect();
    const { stack, uid } = await populated(connection, "EnergyRegistryV1");
    const { impl, data } = await upgradeData(connection, stack);
    const known = { projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid };
    const result = await simulateUpgrade(connection, await dryRunStack(stack), { newImplementation: impl, data, maxIds: 200n, known });
    expect(result.versionBefore).to.equal("v1");
    expect(failed(result.checks)).to.deep.equal([]);
    expect(result.checks.map(([l]) => l)).to.include("KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value before the upgrade (0, 0) (none for a v1 unit; found (0, 0))");
  });

  it("v2 -> v2.x: a proxy with live v2 state (suspension, proposals, records) passes every check", async function () {
    const connection = await hre.network.connect();
    const { stack, uid } = await populated(connection, "EnergyRegistryV2Release");
    const { impl, data } = await upgradeData(connection, stack);
    const known = { projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid };
    const lines: string[] = [];
    const result = await simulateUpgrade(connection, await dryRunStack(stack), { newImplementation: impl, data, maxIds: 200n, known, log: (l) => lines.push(l) });
    expect(result.versionBefore).to.equal("v2");
    expect(result.rawBefore).to.deep.include({ suspended: { "2": true }, pendingEnergyTypeAdmin: stack.signers[8].address });
    expect(failed(result.checks)).to.deep.equal([]);
    const labels = result.checks.map(([l]) => l);
    expect(labels).to.include("KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value before the upgrade (1060, 500) (none for a v1 unit; found (1060, 500))");
    expect(labels.some((l) => /^pre-upgrade attestation: getAttestationRecord\(uid\) = \(\d+, 1000\) \(recorded by the running v2\)/.test(l))).to.equal(true);
    expect(lines.join("\n")).to.not.match(/WARNING/);
  });

  it("re-upgrade after a rollback: stale slots 23-26 and first-period records are expected, no by-hand accept", async function () {
    const connection = await hre.network.connect();
    const { stack, uid } = await populated(connection, "EnergyRegistryV2Release");
    const v1 = await (await connection.ethers.getContractFactory("EnergyRegistryV1")).deploy();
    await stack.registry.connect(stack.owner).upgradeToAndCall(await v1.getAddress(), "0x"); // rollback
    const { impl, data } = await upgradeData(connection, stack);
    const known = { projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid };
    const lines: string[] = [];
    const result = await simulateUpgrade(connection, await dryRunStack(stack), { newImplementation: impl, data, maxIds: 200n, known, log: (l) => lines.push(l) });
    expect(result.versionBefore).to.equal("v1");
    expect(failed(result.checks)).to.deep.equal([]);
    expect(result.checks.map(([l]) => l)).to.include("KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value before the upgrade (1060, 500) (none for a v1 unit; found (1060, 500))");
    expect(lines.join("\n")).to.match(/WARNING: v1 proxy with v2 slots set \(left by an earlier v2 period\)/);
    expect(lines.join("\n")).to.match(/watcher 2 suspended \(slot 23\); watcher 1 pending owner .* \(slot 24\); pending energy type admin .* \(slot 25\); project 1 pending transfer 1 -> 2 by .* \(slot 26\)/);
  });

  describe("a v2 slot changed by the upgrade transaction itself fails exactly its line", function () {
    // upgradeToAndCall(impl, call) delegatecalls `call` as the owner right after the switch: a stand-in for an
    // implementation that moves or clears slots 23-26. The raw values read before the upgrade must not be matched.
    const cases: Array<[string, (s: Stack) => [string, unknown[]], RegExp]> = [
      ["slot 23 (suspension cleared)", () => ["unsuspendWatcher", [2]], /^isWatcherSuspended\(w\) \/ getPendingWatcherOwner\(w\) = slots 23-24 .*: watcher 2 suspended=false$/],
      ["slot 24 (pending owner set)", (s) => ["transferWatcherOwnership", [3, s.signers[9].address]], /^isWatcherSuspended\(w\) \/ getPendingWatcherOwner\(w\) = slots 23-24 .*: watcher 3 pending owner 0x/],
      ["slot 25 (pending admin replaced)", (s) => ["transferEnergyTypeAdmin", [s.signers[9].address]], /^getPendingEnergyTypeAdmin\(\) = slot 25 before the upgrade \(0x[0-9a-fA-F]{40}; found 0x[0-9a-fA-F]{40}\)$/],
      ["slot 26 (project transfer proposed)", () => ["proposeProjectTransfer", [2, 1]], /^getPendingProjectTransfer\(p\) = slot 26 before the upgrade .*: project 2 \{"toWatcherId":"1"/],
    ];
    for (const [name, call, line] of cases) {
      it(name, async function () {
        const connection = await hre.network.connect();
        const { stack } = await populated(connection, "EnergyRegistryV2Release");
        // Watcher 3 and project 2 owned by the registry owner, so the owner-sent call can propose for them.
        await stack.registry.connect(stack.owner).registerWatcher("W3");
        await stack.registry.connect(stack.owner).registerProject(3, "P2", 1);
        const impl = await (await (await connection.ethers.getContractFactory("EnergyRegistry")).deploy()).getAddress();
        const [fn, args] = call(stack);
        const data = stack.registry.interface.encodeFunctionData("upgradeToAndCall", [impl, stack.registry.interface.encodeFunctionData(fn, args)]);
        const result = await simulateUpgrade(connection, await dryRunStack(stack), { newImplementation: impl, data, maxIds: 200n });
        const failing = failed(result.checks);
        expect(failing, failing.join("\n")).to.have.length(1);
        expect(failing[0]).to.match(line);
      });
    }
  });

  it("an upgrade that does not install the given implementation fails the implementation checks", async function () {
    const connection = await hre.network.connect();
    const { stack } = await populated(connection, "EnergyRegistryV1");
    const { data } = await upgradeData(connection, stack);
    const { impl: other } = await upgradeData(connection, stack);
    const result = await simulateUpgrade(connection, await dryRunStack(stack), { newImplementation: other, data, maxIds: 200n });
    expect(failed(result.checks)).to.deep.equal(["implementation slot = new implementation", "proxy emitted Upgraded(newImplementation) once"]);
  });
});
