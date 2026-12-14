# EnergyRegistry v2 upgrade

This document covers the upgrade of the `EnergyRegistry` implementation behind the existing UUPS proxies
from v1 (source: `main` at `e7f77d0`, copied as the test-only fixture `contracts/test/EnergyRegistryV1.sol`)
to v2 (`contracts/EnergyRegistry.sol`). Only the registry implementation changes: the proxy addresses, the
`EnergyAttestationResolver`, the EAS schema and schema UID stay the same.

| Network | Registry proxy | Resolver (unchanged) |
| --- | --- | --- |
| Polygon | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` |
| Celo | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` |
| Polygon Amoy | `0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39` | `0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3` |

Units throughout: energy in watt-hours (Wh); timestamps in Unix seconds (UTC); a period is
`[fromTimestamp, toTimestamp)` (end exclusive); with N readings, reading `i` covers
`[from + i·(to−from)/N, from + (i+1)·(to−from)/N)`.

## 1. What changes

### Per-attestation record

Every attestation recorded by v2 (new attestation or replacement) stores
`AttestationRecord { uint64 toTimestamp; uint192 energyWh; }` in one slot, keyed by its EAS UID.
Totals above `type(uint192).max` revert with `EnergyValueTooLarge(energyWh)`.

- `getAttestationRecord(uid) → (toTimestamp, energyWh)`; `(0, 0)` for unknown UIDs and for attestations
  recorded by v1. Replaced UIDs keep their record (history).
- `hasAttestationRecord(uid) → bool`.
- The v1 map `[projectId][fromTimestamp][toTimestamp] → uid` (`_attestedPeriods`) is **no longer written**.
  It stays declared and is only read to resolve v1 attestations. The start map
  `[projectId][fromTimestamp] → current uid` is the single index for both versions.
- Duplicate detection keeps v1's errors: `PeriodAlreadyAttested(projectId, from, to)` when the current
  attestation at `fromTimestamp` has the same `toTimestamp` (from its record, or from the v1 map for v1
  attestations), otherwise `PeriodStartAlreadyAttested(projectId, from)`.
- `getAttestedPeriodUID(projectId, from, to)` works for v1 and v2 attestations and never returns a replaced UID.

**Replacements.** The old UID must be the current attestation of exactly `(projectId, from, to)`, otherwise
`AttestationNotFound(oldUid)` (a zero `oldUid` is also rejected; v1 accepted it from a resolver on a free
period). The accumulators subtract the **stored** `energyWh` of the old UID. For attestations recorded by v1
(no record) the registry falls back to the `oldEnergyWh` argument supplied by the resolver — the sum of the
old attestation's readings as decoded from EAS. There is no backfill of v1 records. `EnergyReplaced.oldEnergyWh`
is always the value actually subtracted. The new UID gets its record. `AttestationAlreadyReplaced` is unchanged.

### Registered-project guard

`recordAttestation` and `recordReplacement` revert with `ProjectNotRegistered(projectId)` for unknown or
deregistered projects (the resolver already checked this; the registry now enforces it too). The check reads
the same storage slot as the `watcherId`/`energyType` reads, so it costs about 100 gas.

New view (also in `IEnergyRegistry`, for future resolvers): `getProjectContext(projectId) → (registered, watcherId, energyType)`.

### Two-step ownership transfers (replace the v1 one-step functions)

| Role | Step 1 (current holder) | Step 2 (proposed address) | Views |
| --- | --- | --- | --- |
| Watcher owner | `transferWatcherOwnership(watcherId, newOwner)` → `WatcherOwnershipTransferStarted(watcherId, currentOwner, pendingOwner)` | `acceptWatcherOwnership(watcherId)` → `WatcherOwnershipTransferred(watcherId, previousOwner, newOwner)` | `getPendingWatcherOwner(watcherId)` |
| Energy type admin | `transferEnergyTypeAdmin(newAdmin)` → `EnergyTypeAdminTransferStarted(currentAdmin, pendingAdmin)` | `acceptEnergyTypeAdmin()` → `EnergyTypeAdminTransferred(previousAdmin, newAdmin)` | `getPendingEnergyTypeAdmin()` |

`address(0)` is rejected (`ZeroAddress()`); a new proposal overwrites the pending one; a wrong caller on
accept reverts (`UnauthorizedPendingWatcherOwner(caller, watcherId)` / `UnauthorizedPendingEnergyTypeAdmin(caller)`).
The pending address is cleared on accept. The function names and the `*Transferred` events are the v1 ones,
but `transferWatcherOwnership`/`transferEnergyTypeAdmin` **no longer move the role by themselves**: integrations
that relied on one-step transfers must add the accept call.

### Energy type hygiene

`registerEnergyType` rejects id 0 (`InvalidEnergyType(0)`) and an id that is currently registered
(`EnergyTypeAlreadyRegistered(id)`); to rename a type, remove it and register it again. `initialize()`
(types 1–13) is unaffected and is not called again by the upgrade.

### Watcher suspension (registry owner only)

`suspendWatcher(watcherId, reason)` / `unsuspendWatcher(watcherId)` emit `WatcherSuspended(watcherId, reason)` /
`WatcherUnsuspended(watcherId)`; view `isWatcherSuspended(watcherId)`. The watcher must be registered;
suspending a suspended watcher reverts with `WatcherIsSuspended`, unsuspending an active one with `WatcherNotSuspended`.

- Suspension never deletes or alters history and never touches accumulators.
- There is **no protocol-wide accumulator on-chain**; protocol-wide figures are computed by indexers. The
  subgraph is expected to exclude suspended watchers (follow-up work).
- While suspended: `recordAttestation` reverts (`WatcherIsSuspended(watcherId)`), `registerProject` reverts,
  `transferProject` from **or** to the watcher reverts (otherwise its totals could be moved into a fresh watcher).
- While suspended, `recordReplacement` is **allowed**, so the watcher can correct its numbers; the owner
  unsuspends after verifying. Attester management, project metadata, deregistration and ownership proposals
  also stay allowed. Suspension belongs to the watcher, not to its owner address.
- Cost: one cold `SLOAD` of a new slot on every new attestation (2,100 gas, measured from the opcode trace).

### Removed

The never-emitted `EnergyRevoked` event is removed from the contract and the subgraph ABI.

### Unchanged

Every v1 external function signature and return type, every v1 event signature (except the removed
`EnergyRevoked`) and every v1 custom error are kept; `recordAttestation` and `recordReplacement` (including
its `oldEnergyWh` parameter) keep their exact signatures, so the deployed resolver keeps working.
`test/EnergyRegistryV2.test.ts` checks the v1 ABI is a subset of v2.

## 2. Storage layout

Verified by `test/RegistryUpgrade.test.ts` (solc `storageLayout` diff and OpenZeppelin `validateUpgrade`):

| Slot | v1 | v2 |
| --- | --- | --- |
| 0–1 | `_owner`, `_pendingOwner` (Ownable2Step) | unchanged |
| 2–21 | `_authorizedResolvers` … `_energyTypeAdmin` | unchanged (same label, slot, offset, type; `Watcher`/`Project` struct members unchanged) |
| 22 | `__gap[0]` | `_attestationRecords` — `mapping(bytes32 => AttestationRecord)` (record = 32 bytes) |
| 23 | `__gap[1]` | `_suspendedWatchers` — `mapping(uint64 => bool)` |
| 24 | `__gap[2]` | `_pendingWatcherOwners` — `mapping(uint64 => address)` |
| 25 | `__gap[3]` | `_pendingEnergyTypeAdmin` — `address` |
| 22–71 / 26–71 | `uint256[50] __gap` | `uint256[46] __gap` (same end slot, 71) |

`Initializable` and `UUPSUpgradeable` (OpenZeppelin 5) use namespaced/immutable storage and take no
sequential slots. The gap slots were never written by v1, so the new variables start at zero: no pending
proposals, no suspended watchers, no records for v1 attestations.

## 3. How the owner upgrades

The upgrade is a single call on the **proxy** from the registry owner:
`upgradeToAndCall(newImplementation, 0x)` (selector `0x4f1ef286`). No initializer runs (`data` is empty).

1. **Deploy the v2 implementation** from any funded account (the implementation is inert: its constructor
   calls `_disableInitializers()` and anyone deploying it gains no rights). Build from this commit with the
   repo's compiler settings (solc 0.8.28, optimizer 200 runs, `viaIR`, `cancun`) and verify it on the block
   explorer. This repository does not ship a deploy script for the implementation alone (follow-up).
2. **Dry run** on an in-memory fork — no key is used and nothing is broadcast:

   ```bash
   FORK_URL=<rpc url of the target chain> \
   REGISTRY_ADDRESS=<registry proxy> \
   NEW_IMPLEMENTATION=<deployed v2 implementation> \
   npx hardhat run scripts/upgrade-registry-dry-run.ts
   ```

   The script checks the implementation has code, returns the UUPS `proxiableUUID`, and runs the same
   runtime bytecode as `contracts/EnergyRegistry.sol` in this tree (immutables and metadata hash masked);
   prints the transaction (`chainId`, `to` = proxy, `value` = 0, `data`, `operation` = 0 / CALL); then
   impersonates the owner on the fork, executes the upgrade and runs the post-upgrade checks below.
   Without `FORK_URL` it runs a self-contained local demo; without `NEW_IMPLEMENTATION` it deploys an
   implementation on the fork only and the printed calldata is illustrative.
3. **Send the transaction** from the owner: with an EOA, call `upgradeToAndCall(newImplementation, "0x")`
   on the proxy; with a Safe, use the Transaction Builder with `to` = proxy, `value` = 0 and the printed `data`
   (or the contract method `upgradeToAndCall` with `newImplementation` and `data = 0x`). Compare the
   calldata the Safe shows with the dry-run output before signing.
4. Run the post-upgrade checklist on the real chain.

## 4. Post-upgrade verification (read-only)

- `eth_getStorageAt(proxy, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)` = new implementation
  (an `Upgraded(address)` event was emitted by the proxy).
- `owner()`, `pendingOwner()`, `getEnergyTypeAdmin()` unchanged.
- `getNextWatcherId()`, `getNextProjectId()` unchanged; for each watcher and project: `getWatcher`, `getProject`,
  `getWatcherProjects`, the four `getTotal*` accumulators, `getProjectLastTimestamp`, `getProjectMetadataURI` unchanged.
- `isAuthorizedResolver(<resolver>)` = true.
- For a known attestation `(projectId, from, to, uid)`: `getAttestedPeriodUID(projectId, from, to)` = `uid`,
  `hasAttestationRecord(uid)` = false (v1 attestations have no record).
- New views answer: `isWatcherSuspended(1)` = false, `getPendingWatcherOwner(1)` = `0x0`,
  `getPendingEnergyTypeAdmin()` = `0x0`, `getProjectContext(<project>)` matches `getProject`.
- `UPGRADE_INTERFACE_VERSION()` = `"5.0.0"`.
- The next attestation through EAS succeeds and `getAttestationRecord(newUid)` returns its `(toTimestamp, energyWh)`.

## 5. Rollback notes

- UUPS can be upgraded again by the owner (to a fixed v2.x, or back to the v1 implementation address).
- State written by v2 stays in storage after any later upgrade: per-UID records, suspension flags and pending
  proposals remain in slots 22–25. A v1 implementation ignores them, but **v1 does not know that v2 stopped writing
  the `[project][from][to]` map**: after attestations recorded by v2, a rollback to v1 would see those periods as
  free in that map (`getAttestedPeriodUID` would return `bytes32(0)` for them; duplicates are still caught by the start map, as `PeriodStartAlreadyAttested`), and v1 replacements of v2 attestations would fail with `AttestationNotFound`. Prefer
  rolling forward to a fixed implementation over rolling back to v1.
- Never upgrade to an implementation whose storage layout was not checked against v2 (run the storage-layout
  test and `validateUpgrade` with v2 as the base).

## 6. Off-chain consumers

- **Subgraph**: new events `WatcherSuspended`, `WatcherUnsuspended`, `WatcherOwnershipTransferStarted`,
  `EnergyTypeAdminTransferStarted`; `WatcherOwnershipTransferred` / `EnergyTypeAdminTransferred` now fire on accept.
  The ABI in `subgraph/abis/` is refreshed; handlers are a follow-up.
- **SDK**: the one-step transfer calls now only propose; add the accept calls, the new views, events and errors, and
  drop `EnergyRevoked`.
- **Resolver**: unchanged. Its runtime bytecode is identical to the deployed one; `IEnergyRegistry.sol` gained
  `getProjectContext` and NatSpec, so compiling the resolver from this tree yields a different metadata hash — verify
  the deployed resolver from the commit it was deployed from.
