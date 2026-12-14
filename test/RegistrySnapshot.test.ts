// scripts/registry-snapshot-lib.ts (used by scripts/registry-v2-snapshot.ts) against an in-process v1 proxy:
// snapshot -> activity -> upgrade -> verify. The CLI itself is never run by the test suite.
import { describe, it } from "mocha";
import { expect } from "chai";
import { Interface, type InterfaceAbi, type Log, type Provider } from "ethers";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { attest, deployStack, upgradeToV2 } from "./helpers.js";
import {
  classifyImplementation,
  compareSnapshots,
  dirtyKeys,
  readRegistryState,
  registryLogs,
  v2Checks,
  type Snapshot,
} from "../scripts/registry-snapshot-lib.js";

const abi = JSON.parse(readFileSync("abi/EnergyRegistry.json", "utf8")) as InterfaceAbi;
const iface = new Interface(abi);

async function v1WithActivity() {
  const connection = await hre.network.connect();
  const stack = await deployStack(connection, "EnergyRegistryV1");
  const { registry, attester, watcherOwner, signers } = stack;
  await registry.connect(watcherOwner).registerWatcher("W1");
  await registry.connect(signers[5]).registerWatcher("W2");
  await registry.connect(watcherOwner).registerProject(1, "P1", 1);
  await registry.connect(signers[5]).registerProject(2, "P2", 1);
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

async function verify(provider: Provider, before: Snapshot) {
  const block = await provider.getBlockNumber();
  const after = await readRegistryState(provider, abi, before.meta.proxy, before.meta.resolvers, block, before.meta.probes);
  const logs = await registryLogs(provider, before.meta.proxy, before.meta.blockNumber + 1, block, 2);
  const dirty = dirtyKeys(iface, logs, (p) => (before.values[`project:${p}`] as { watcherId?: string } | undefined)?.watcherId);
  const comparison = compareSnapshots(before, after, dirty.keys);
  const upgradedTo = logs.map((l) => iface.parseLog(l)).filter((x) => x?.name === "Upgraded").map((x) => x!.args.implementation as string);
  const checks = await v2Checks(provider, abi, before, after, upgradedTo, {});
  return { after, dirty, comparison, checks };
}

describe("Registry snapshot / verify (scripts/registry-v2-snapshot.ts)", function () {
  it("snapshot records the rollback target, pending owner and per-id values of a v1 proxy", async function () {
    const { stack, before } = await v1WithActivity();
    const slot = await stack.registry.runner!.provider!.getStorage(stack.proxyAddress, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
    expect(before.meta.implementation.toLowerCase()).to.equal("0x" + slot.slice(-40));
    expect(before.values.pendingOwner).to.equal(stack.signers[11].address);
    expect(before.values.nextWatcherId).to.equal("3");
    expect(before.values["project:1"]).to.deep.include({ watcherId: "1", generated: "500", lastTimestamp: "1060", attesters: [true, false] });
    expect(before.values["watcher:1"]).to.deep.include({ projects: ["1"], generated: "500" });
    expect(before.values["energyType:1"]).to.deep.equal({ registered: true, name: "solar_pv" });
    expect(before.values[`resolver:${before.meta.resolvers[0]}`]).to.equal(true);
  });

  it("verify passes after the upgrade; keys changed by activity in between are skipped, the rest compared", async function () {
    const { connection, stack, provider, before } = await v1WithActivity();
    await attest(stack, stack.attester, 1, 1060, [70n]); // activity between snapshot and upgrade
    const impl = await upgradeToV2(connection, stack);
    const { after, dirty, comparison, checks } = await verify(provider, before);
    expect(dirty.unknown).to.deep.equal([]);
    expect(comparison.mismatches).to.deep.equal([]);
    expect(comparison.skipped).to.deep.equal(["project:1", "watcher:1"]);
    expect(after.meta.implementation).to.equal(impl);
    for (const [label, ok] of checks) expect(ok, label).to.equal(true);
    expect(after.values["project:2"]).to.deep.equal(before.values["project:2"]);
  });

  it("verify fails when a value changed without a registry event, or when the proxy was not upgraded", async function () {
    const { provider, before } = await v1WithActivity();
    const tampered: Snapshot = { ...before, values: { ...before.values, nextProjectId: "99" } };
    const block = await provider.getBlockNumber();
    const after = await readRegistryState(provider, abi, before.meta.proxy, before.meta.resolvers, block, before.meta.probes);
    expect(compareSnapshots(tampered, after, new Set()).mismatches).to.deep.equal(['nextProjectId: before "99", after "3"']);
    // Not upgraded: the implementation-changed and Upgraded checks fail; no v2-only view is called.
    const checks = await v2Checks(provider, abi, before, after, [], {});
    expect(checks.map(([, ok]) => ok)).to.deep.equal([false, false]);
  });

  it("dirtyKeys reports events it cannot attribute, and classifyImplementation names v1 / v2 code", async function () {
    const foreign = { topics: ["0x" + "ab".repeat(32)], data: "0x" } as unknown as Log;
    expect(dirtyKeys(iface, [foreign], () => undefined).unknown).to.deep.equal([`unparsed(0x${"ab".repeat(32)})`]);
    const { provider, before } = await v1WithActivity();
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
