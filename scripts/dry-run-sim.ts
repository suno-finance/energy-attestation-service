// The simulation of scripts/upgrade-registry-dry-run.ts, kept separate so the tests can run it on local v1, v2 and
// rolled-back proxies (test/DryRunSim.test.ts). It runs only on an in-process Hardhat network (a fork or a local
// chain): accounts are impersonated there, nothing is signed with a key and nothing reaches a real network.
//
// The proxy may run v1 (first upgrade, or a re-upgrade after a rollback) or v2 (v2 -> v2.x). The v2-only state
// (slots 22-26) is read raw before the upgrade, so after it every v2 view must return exactly what the proxy held:
// all zero on a first upgrade, the leftovers of an earlier v2 period on a re-upgrade, the live v2 state on v2 -> v2.x.
import { AbiCoder, Wallet, ZeroAddress, getAddress, id, toBeHex, zeroPadValue, type Contract, type Provider } from "ethers";
import type { NetworkConnection } from "hardhat/types/network";
import { sameBytes32, type DryRunStack, type KnownAttestation } from "./dry-run-lib.js";
import { readRawV2Storage, readRecordsRaw, type AttestationRecordValue, type RawV2Storage } from "./registry-snapshot-lib.js";

export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export interface SimulationResult {
  /** "v1" if the proxy did not answer the v2 view getPendingEnergyTypeAdmin() before the upgrade, else "v2". */
  versionBefore: "v1" | "v2";
  /** v2 slots 23-26 read raw just before the upgrade (the set entries). */
  rawBefore: RawV2Storage;
  checks: Array<[string, boolean]>;
}

function encodeReport(projectId: bigint, fromTimestamp: bigint, readings: bigint[], intervalMinutes: number): string {
  return AbiCoder.defaultAbiCoder().encode(
    ["uint64", "uint32", "uint32", "uint256[]", "uint64", "string", "string"],
    [projectId, readings.length, intervalMinutes, readings, fromTimestamp, "dry-run", ""]
  );
}

const slotToAddress = (word: string): string => getAddress("0x" + word.slice(-40));

/** v1-compatible views of watcher / project IDs 1..maxIds and energy types 0-255, as one comparable string. */
async function viewSnapshot(registry: Contract, maxIds: bigint): Promise<string> {
  const nextWatcher: bigint = await registry.getNextWatcherId();
  const nextProject: bigint = await registry.getNextProjectId();
  const out: unknown[] = [await registry.owner(), await registry.pendingOwner(), await registry.getEnergyTypeAdmin(), nextWatcher, nextProject];
  for (let w = 1n; w < nextWatcher && w <= maxIds; w++) {
    out.push(
      (await registry.getWatcher(w)).toArray(),
      await registry.getWatcherProjects(w),
      await registry.getTotalGeneratedEnergyByWatcher(w),
      await registry.getTotalConsumedEnergyByWatcher(w)
    );
  }
  for (let p = 1n; p < nextProject && p <= maxIds; p++) {
    out.push(
      (await registry.getProject(p)).toArray(),
      await registry.getTotalGeneratedEnergy(p),
      await registry.getTotalConsumedEnergy(p),
      await registry.getProjectLastTimestamp(p),
      await registry.getProjectMetadataURI(p)
    );
  }
  for (let t = 0; t <= 255; t++) {
    const registered: boolean = await registry.isEnergyTypeRegistered(t);
    out.push(registered, registered ? await registry.getEnergyTypeName(t) : "");
  }
  return JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

/** Submits one attestation through EAS from an impersonated account and returns its UID. */
async function attestThroughEas(
  connection: NetworkConnection,
  stack: DryRunStack,
  from: string,
  projectId: bigint,
  fromTimestamp: bigint,
  readings: bigint[],
  refUID: string
): Promise<string> {
  const { ethers } = connection;
  const eas = await ethers.getContractAt("EAS", stack.eas);
  const signer = await ethers.getSigner(from);
  const request = {
    schema: stack.schemaUID,
    data: { recipient: ZeroAddress, expirationTime: 0n, revocable: true, refUID, data: encodeReport(projectId, fromTimestamp, readings, 60), value: 0n },
  };
  const receipt = await (await eas.connect(signer).attest(request)).wait();
  for (const log of receipt!.logs) {
    if (log.address.toLowerCase() !== stack.eas.toLowerCase()) continue;
    const parsed = eas.interface.parseLog(log);
    if (parsed?.name === "Attested") return parsed.args.uid as string;
  }
  throw new Error("Attested event not found");
}

/** "v2" if the proxy answers the v2-only view getPendingEnergyTypeAdmin(); a revert (missing function) means v1. */
async function registryVersion(registry: Contract): Promise<"v1" | "v2"> {
  try {
    await registry.getPendingEnergyTypeAdmin();
    return "v2";
  } catch (error) {
    const reverted = (error as { code?: string }).code === "CALL_EXCEPTION" || /revert/i.test((error as Error).message);
    if (!reverted) throw error;
    return "v1";
  }
}

const recordText = (r: AttestationRecordValue) => `(${r.toTimestamp}, ${r.energyWh})`;

/**
 * On the in-process network: creates a throwaway watcher, project and one attestation through EAS under the
 * running implementation (the "pre-upgrade attestation"), reads slots 22-26 raw, impersonates the owner and sends
 * `data` (upgradeToAndCall) to the proxy, runs the post-upgrade checks of docs/UPGRADE-v2.md section 4, then a new
 * attestation and a replacement of the pre-upgrade one through EAS under the new implementation.
 */
export async function simulateUpgrade(
  connection: NetworkConnection,
  stack: DryRunStack,
  opts: { newImplementation: string; data: string; maxIds: bigint; known?: KnownAttestation; log?: (line: string) => void }
): Promise<SimulationResult> {
  const { ethers, networkHelpers } = connection;
  const provider = ethers.provider;
  const log = opts.log ?? (() => undefined);
  const maxIds = opts.maxIds;
  const newImpl = getAddress(opts.newImplementation);
  const proxyAddress = stack.proxy;
  const registry = (await ethers.getContractAt("EnergyRegistry", proxyAddress)) as unknown as Contract;
  const owner: string = await registry.owner();
  const versionBefore = await registryVersion(registry);
  log(`Registry version before the upgrade (answers the v2 views): ${versionBefore}`);

  // Pre-upgrade attestation: a throwaway account (impersonated, no key) registers a watcher and a project and
  // attests once through EAS under the running implementation.
  const tester = Wallet.createRandom().address;
  await networkHelpers.impersonateAccount(tester);
  await networkHelpers.setBalance(tester, 10n ** 20n);
  const testerSigner = await ethers.getSigner(tester);
  const testWatcher: bigint = await registry.getNextWatcherId();
  const testProject: bigint = await registry.getNextProjectId();
  const asTester = registry.connect(testerSigner) as Contract;
  await (await asTester.registerWatcher("Dry-run watcher")).wait();
  await (await asTester.registerProject(testWatcher, "Dry-run project", 1)).wait();
  await (await asTester.addAttester(testProject, tester)).wait();
  const latest = BigInt((await provider.getBlock("latest"))!.timestamp);
  const preFrom = latest - (latest % 3600n) - 2n * 3600n;
  const preTo = preFrom + 3600n;
  const preUid = await attestThroughEas(connection, stack, tester, testProject, preFrom, [1_000n], ethers.ZeroHash);
  log(`Pre-upgrade attestation (simulation, under ${versionBefore}): project ${testProject} [${preFrom}, ${preTo}) 1000 Wh, uid ${preUid}`);

  const watcherCount: bigint = (await registry.getNextWatcherId()) - 1n;
  const projectCount: bigint = (await registry.getNextProjectId()) - 1n;
  const capHit = watcherCount > maxIds || projectCount > maxIds;
  if (capHit) {
    log(
      `WARNING: ${watcherCount} watchers / ${projectCount} projects exist but only IDs 1-${maxIds} are compared. ` +
        `IDs above ${maxIds} are SKIPPED; rerun with MAX_IDS=${watcherCount > projectCount ? watcherCount : projectCount} to cover all.`
    );
  }
  const skipped = capHit ? ", SOME IDS SKIPPED" : "";
  const cap = (n: bigint) => (n < maxIds ? n : maxIds);

  // v2-only state just before the upgrade, raw (v1 has no views for it).
  const block = await provider.getBlockNumber();
  const raw = await readRawV2Storage(provider as unknown as Provider, proxyAddress, block, cap(watcherCount) + 1n, cap(projectCount) + 1n);
  const recordUids = [preUid, ...(opts.known ? [opts.known.uid] : [])];
  const recordsBefore = await readRecordsRaw(provider as unknown as Provider, proxyAddress, recordUids, block);
  const rawSet = [
    ...Object.keys(raw.suspended).map((w) => `watcher ${w} suspended (slot 23)`),
    ...Object.entries(raw.pendingWatcherOwner).map(([w, a]) => `watcher ${w} pending owner ${a} (slot 24)`),
    ...(raw.pendingEnergyTypeAdmin !== ZeroAddress ? [`pending energy type admin ${raw.pendingEnergyTypeAdmin} (slot 25)`] : []),
    ...Object.entries(raw.pendingProjectTransfer).map(([p, t]) => `project ${p} pending transfer ${t.fromWatcherId} -> ${t.toWatcherId} by ${t.proposer} (slot 26)`),
  ];
  log(`Raw v2 slots 23-26 set before the upgrade: ${rawSet.length ? rawSet.join("; ") : "none"}`);
  if (rawSet.length && versionBefore === "v1") {
    log("WARNING: v1 proxy with v2 slots set (left by an earlier v2 period): they apply again after the re-upgrade; neutralize them right after step 5 (docs/UPGRADE-v2.md section 5).");
  }

  // Simulate the upgrade: impersonate the owner (no key involved) and execute.
  const before = await viewSnapshot(registry, maxIds);
  await networkHelpers.impersonateAccount(owner);
  await networkHelpers.setBalance(owner, 10n ** 20n);
  const ownerSigner = await ethers.getSigner(owner);
  const receipt = await (await ownerSigner.sendTransaction({ to: proxyAddress, data: opts.data })).wait();
  log(`Simulated upgrade: status ${receipt!.status}, gas ${receipt!.gasUsed}`);
  const upgradedTopic = id("Upgraded(address)");
  const upgradedEvents = receipt!.logs.filter((l) => sameBytes32(l.address, proxyAddress) && l.topics[0] === upgradedTopic);

  // Post-upgrade checklist: read-only calls (docs/UPGRADE-v2.md section 4); the same calls apply on the real chain.
  const after = await viewSnapshot(registry, maxIds);
  const implAfter = slotToAddress(await provider.getStorage(proxyAddress, IMPLEMENTATION_SLOT));
  const contextIssues: string[] = [];
  const transferIssues: string[] = [];
  for (let p = 1n; p <= cap(projectCount); p++) {
    const project = await registry.getProject(p);
    const [registered, watcherId, energyType] = await registry.getProjectContext(p);
    if (!(registered === project.registered && watcherId === project.watcherId && energyType === project.energyType)) contextIssues.push(`project ${p}`);
    const [to, from, proposer] = await registry.getPendingProjectTransfer(p);
    const found = { toWatcherId: to.toString(), fromWatcherId: from.toString(), proposer: getAddress(proposer) };
    const expected = raw.pendingProjectTransfer[p.toString()] ?? { toWatcherId: "0", fromWatcherId: "0", proposer: ZeroAddress };
    if (JSON.stringify(found) !== JSON.stringify(expected)) transferIssues.push(`project ${p} ${JSON.stringify(found)}`);
  }
  const watcherIssues: string[] = [];
  for (let w = 1n; w <= cap(watcherCount); w++) {
    const suspended: boolean = await registry.isWatcherSuspended(w);
    const pending: string = await registry.getPendingWatcherOwner(w);
    if (suspended !== (raw.suspended[w.toString()] ?? false)) watcherIssues.push(`watcher ${w} suspended=${suspended}`);
    if (pending !== (raw.pendingWatcherOwner[w.toString()] ?? ZeroAddress)) watcherIssues.push(`watcher ${w} pending owner ${pending}`);
  }
  const pendingAdmin: string = await registry.getPendingEnergyTypeAdmin();
  const recordAfter = async (uid: string): Promise<AttestationRecordValue> => {
    const [toTimestamp, energyWh] = await registry.getAttestationRecord(uid);
    return { toTimestamp: toTimestamp.toString(), energyWh: energyWh.toString() };
  };
  const preRecordBefore = recordsBefore[preUid.toLowerCase()];
  const preRecordExpected: AttestationRecordValue = versionBefore === "v1" ? { toTimestamp: "0", energyWh: "0" } : { toTimestamp: preTo.toString(), energyWh: "1000" };
  const preRecordAfter = await recordAfter(preUid);
  const ids = (what: string, count: bigint) => `${what} IDs 1-${cap(count)}${skipped}`;
  const issues = (list: string[]) => (list.length ? ": " + list.join("; ") : "");
  const checks: Array<[string, boolean]> = [
    ["implementation slot = new implementation", implAfter === newImpl],
    ["proxy emitted Upgraded(newImplementation) once", upgradedEvents.length === 1 && sameBytes32(upgradedEvents[0].topics[1], zeroPadValue(newImpl, 32))],
    ["owner unchanged", (await registry.owner()) === owner],
    [`all watcher/project/energy-type views unchanged (incl. pendingOwner, energy type admin; watcher/project IDs 1-${maxIds}${skipped})`, before === after],
    ["isAuthorizedResolver(resolver) = true", (await registry.isAuthorizedResolver(stack.resolver)) === true],
    ["pre-upgrade attestation: getAttestedPeriodUID(project, from, to) = uid", sameBytes32(await registry.getAttestedPeriodUID(testProject, preFrom, preTo), preUid)],
    [
      `pre-upgrade attestation: getAttestationRecord(uid) = ${recordText(preRecordExpected)} (${versionBefore === "v1" ? "a v1 unit has no record" : "recorded by the running v2"}), as slot 22 held before the upgrade (${recordText(preRecordBefore)}; now ${recordText(preRecordAfter)})`,
      JSON.stringify(preRecordBefore) === JSON.stringify(preRecordExpected) && JSON.stringify(preRecordAfter) === JSON.stringify(preRecordExpected),
    ],
    [`getProjectContext(p) matches getProject(p) for ${ids("project", projectCount)}${issues(contextIssues)}`, contextIssues.length === 0],
    [
      `isWatcherSuspended(w) / getPendingWatcherOwner(w) = slots 23-24 before the upgrade (false / 0x0 unless set) for ${ids("watcher", watcherCount)}${issues(watcherIssues)}`,
      watcherIssues.length === 0,
    ],
    [`getPendingEnergyTypeAdmin() = slot 25 before the upgrade (${raw.pendingEnergyTypeAdmin}; found ${pendingAdmin})`, pendingAdmin === raw.pendingEnergyTypeAdmin],
    [`getPendingProjectTransfer(p) = slot 26 before the upgrade (none unless set) for ${ids("project", projectCount)}${issues(transferIssues)}`, transferIssues.length === 0],
    ["hasAttestationRecord(0x0) = false", (await registry.hasAttestationRecord(toBeHex(0, 32))) === false],
    ["UPGRADE_INTERFACE_VERSION() = 5.0.0", (await registry.UPGRADE_INTERFACE_VERSION()) === "5.0.0"],
  ];
  if (opts.known) {
    const k = opts.known;
    const knownBefore = recordsBefore[k.uid.toLowerCase()];
    const knownAfter = await recordAfter(k.uid);
    checks.push(
      [
        `KNOWN_ATTESTATION: getAttestedPeriodUID(${k.projectId}, ${k.fromTimestamp}, ${k.toTimestamp}) = ${k.uid}`,
        sameBytes32(await registry.getAttestedPeriodUID(k.projectId, k.fromTimestamp, k.toTimestamp), k.uid),
      ],
      [
        `KNOWN_ATTESTATION: getAttestationRecord(uid) = its slot-22 value before the upgrade ${recordText(knownBefore)} (none for a v1 unit; found ${recordText(knownAfter)})`,
        JSON.stringify(knownAfter) === JSON.stringify(knownBefore),
      ]
    );
  }

  // End to end through EAS under the new implementation (simulation only): a new attestation, then a replacement
  // of the pre-upgrade attestation. Not part of the read-only checklist on the real chain.
  const newUid = await attestThroughEas(connection, stack, tester, testProject, preTo, [2_000n], ethers.ZeroHash);
  const [newRecordTo, newRecordWh] = await registry.getAttestationRecord(newUid);
  const replUid = await attestThroughEas(connection, stack, tester, testProject, preFrom, [1_500n], preUid);
  const [replTo, replWh] = await registry.getAttestationRecord(replUid);
  checks.push(
    ["e2e: new attestation through EAS stores its record (to, 2000 Wh)", newRecordTo === preTo + 3600n && newRecordWh === 2_000n],
    [
      "e2e: replacing the pre-upgrade attestation through EAS re-points the period and stores (to, 1500 Wh)",
      (await registry.getAttestedPeriodUID(testProject, preFrom, preTo)) === replUid && replTo === preTo && replWh === 1_500n,
    ],
    ["e2e: getReplacementUID(pre-upgrade uid) = replacement uid", (await registry.getReplacementUID(preUid)) === replUid],
    ["e2e: project total = 1500 + 2000 Wh", (await registry.getTotalGeneratedEnergy(testProject)) === 3_500n],
    ["e2e: project chain tip = end of the new attestation", (await registry.getProjectLastTimestamp(testProject)) === preTo + 3600n]
  );
  return { versionBefore, rawBefore: raw, checks };
}
