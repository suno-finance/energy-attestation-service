// Gas snapshots of registry v1 (live implementation) vs v2, measured end-to-end through the real
// EAS contracts (EAS.attest -> resolver.onAttest -> registry). Prints a table and guards the deltas.
import { describe, it } from "mocha";
import { expect } from "chai";
import hre from "hardhat";
import type { NetworkConnection } from "hardhat/types/network.js";
import { attest, deployStack, type RegistryImpl, type Stack } from "./helpers.js";
import { getStorageLayout, mappingSlot, slotOf } from "./storageLayout.js";

interface Measurement {
  scenario: string;
  readings: number;
  gas: Record<"EnergyRegistryV1" | "EnergyRegistry", bigint>;
}

const DAY_MINUTES = 1440;

function readingsOf(n: number, base: bigint): bigint[] {
  return Array.from({ length: n }, (_, i) => base + BigInt(i) * 1_000n);
}

async function setup(connection: NetworkConnection, impl: RegistryImpl): Promise<Stack> {
  const stack = await deployStack(connection, impl);
  await stack.registry.connect(stack.watcherOwner).registerWatcher("Gas Co");
  await stack.registry.connect(stack.watcherOwner).registerProject(1, "Solar", 1);
  await stack.registry.connect(stack.watcherOwner).addAttester(1, stack.attester.address);
  return stack;
}

/**
 * Per implementation and reading count: the project's first attestation (chain origin), a
 * subsequent attestation (the steady-state case) and a replacement of that subsequent one.
 */
async function measure(impl: RegistryImpl, n: number) {
  const connection = await hre.network.connect();
  const stack = await setup(connection, impl);
  const interval = n === 1 ? 60 : DAY_MINUTES;
  const start = 1_704_067_200; // 2024-01-01T00:00:00Z
  const span = n * interval * 60;
  const first = await attest(stack, stack.attester, 1, start, readingsOf(n, 5_000n), { intervalMinutes: interval });
  const next = await attest(stack, stack.attester, 1, start + span, readingsOf(n, 6_000n), { intervalMinutes: interval });
  const replacement = await attest(stack, stack.attester, 1, start + span, readingsOf(n, 7_000n), {
    intervalMinutes: interval,
    refUID: next.uid,
  });
  return { connection, stack, first, next, replacement };
}

describe("Gas: registry v1 vs v2 (real EAS)", function () {
  const rows: Measurement[] = [];

  it("measures new attestations and replacements with 1 and 31 readings", async function () {
    for (const n of [1, 31]) {
      const v1 = await measure("EnergyRegistryV1", n);
      const v2 = await measure("EnergyRegistry", n);
      rows.push(
        { scenario: "first attestation (chain origin)", readings: n, gas: { EnergyRegistryV1: v1.first.receipt.gasUsed, EnergyRegistry: v2.first.receipt.gasUsed } },
        { scenario: "new attestation (subsequent)", readings: n, gas: { EnergyRegistryV1: v1.next.receipt.gasUsed, EnergyRegistry: v2.next.receipt.gasUsed } },
        { scenario: "replacement", readings: n, gas: { EnergyRegistryV1: v1.replacement.receipt.gasUsed, EnergyRegistry: v2.replacement.receipt.gasUsed } }
      );
    }
    const fmt = (x: bigint) => x.toLocaleString("en-US");
    const lines = rows.map((r) => {
      const d = r.gas.EnergyRegistry - r.gas.EnergyRegistryV1;
      return `      | ${r.scenario.padEnd(33)} | ${String(r.readings).padStart(2)} | ${fmt(r.gas.EnergyRegistryV1).padStart(10)} | ${fmt(r.gas.EnergyRegistry).padStart(10)} | ${(d >= 0n ? "+" : "") + fmt(d)} |`;
    });
    console.log(
      "      | scenario                          |  n |    v1 gas  |    v2 gas  | delta |\n" + lines.join("\n")
    );

    for (const r of rows) {
      const delta = r.gas.EnergyRegistry - r.gas.EnergyRegistryV1;
      if (r.scenario.startsWith("replacement")) {
        // v2 writes the new UID's record into a fresh slot (22,100 cold SSTORE) and reads the old
        // record (2,100 cold SLOAD); v1 rewrote the legacy period map instead (~5,000).
        expect(delta, r.scenario).to.be.lessThan(20_800n);
      } else {
        // The record SSTORE (22,100) replaces v1's period-map SLOAD + SSTORE (2,100 + 20,000), so the
        // swap is neutral; what remains is the suspension check (one cold SLOAD, 2,100) plus a few
        // hundred gas of extra code (registered guard, uint192 bound, period / zero-UID / UID-reuse
        // guards; the reuse check reads the slot written next, so its cold surcharge is not paid twice)
        // and the longer function dispatch of the larger v2 ABI.
        expect(delta, r.scenario).to.be.lessThan(2_100n + 900n);
        expect(delta, r.scenario).to.be.greaterThan(0n);
      }
    }
  });

  it("measures the suspension check overhead (one cold SLOAD of the gap slot)", async function () {
    const { connection, next } = await measure("EnergyRegistry", 31);
    const layout = await getStorageLayout(hre, "EnergyRegistry");
    const key = mappingSlot("uint64", 1n, slotOf(layout, "_suspendedWatchers"));
    const trace = (await connection.provider.request({
      method: "debug_traceTransaction",
      params: [next.receipt.hash, { disableStorage: true, disableMemory: true }],
    })) as { structLogs: Array<{ op: string; gasCost: number; stack?: string[] }> };
    const sloads = trace.structLogs.filter(
      (s) => s.op === "SLOAD" && s.stack !== undefined && BigInt(s.stack[s.stack.length - 1]) === key
    );
    expect(sloads.length).to.equal(1);
    console.log(`      suspension check: ${sloads.length} SLOAD of _suspendedWatchers[1], gasCost ${sloads[0].gasCost} (EIP-2929 cold read)`);
    expect(sloads[0].gasCost).to.equal(2100);
  });
});
