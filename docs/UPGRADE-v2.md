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
An attestation or replacement whose own `energyWh` (the sum of its readings) is above `type(uint192).max`
reverts with `EnergyValueTooLarge(energyWh)`; the accumulators stay `uint256` and are not capped.

- `getAttestationRecord(uid) → (uint64 toTimestamp, uint256 energyWh)`: the ABI widens the stored `uint192` to
  `uint256` (both statements are true: `uint192` in storage, `uint256` in the return type). `(0, 0)` for unknown UIDs and for attestations
  recorded by v1. Replaced UIDs keep their record (history).
- `hasAttestationRecord(uid) → bool`.
- The v1 map `[projectId][fromTimestamp][toTimestamp] → uid` (`_attestedPeriods`) is **no longer written**.
  It stays declared and is only read to resolve v1 attestations. The start map
  `[projectId][fromTimestamp] → current uid` is the single index for both versions.
- Duplicate detection keeps v1's errors: `PeriodAlreadyAttested(projectId, from, to)` when the current
  attestation at `fromTimestamp` has the same `toTimestamp` (from its record, or from the v1 map for v1
  attestations), otherwise `PeriodStartAlreadyAttested(projectId, from)`.
- `getAttestedPeriodUID(projectId, from, to)` works for v1 and v2 attestations and never returns a replaced UID,
  as long as UIDs are unique (see [Legacy UIDs](#legacy-uids) for what a directly authorized resolver can break).

**Record write guards.** Before writing a record (new attestation or replacement) the registry rejects:
`toTimestamp <= fromTimestamp` (`InvalidPeriod(from, to)`: a record with `toTimestamp = 0` would be invisible,
because a non-zero `toTimestamp` marks presence), a zero new UID (`ZeroAttestationUid()`: the zero UID marks a free
period start) and a new UID that already has a record (`AttestationRecordExists(uid)`, UID reuse). A replacement
whose `newUid` equals `oldUid` reverts first with `ReplacementUidEqualsOld(uid)` (a pure comparison, no storage
read, so it also covers v1 UIDs). The current resolver never triggers them (it rejects empty periods itself with `InvalidTimestamps()`, and EAS UIDs are unique);
they protect the registry from a non-standard or directly authorized resolver. UIDs recorded by v1 have no record,
so reusing a v1 UID is not detected (see [Legacy UIDs](#legacy-uids)).

<a id="legacy-uids"></a>
**Legacy UIDs and a directly authorized resolver (documented limit).** The registry detects UID reuse only for
UIDs that have a v2 record (`AttestationRecordExists`), plus self-replacement for every UID
(`ReplacementUidEqualsOld`). UIDs recorded by v1 have no record, so a resolver the registry owner authorizes
directly can reuse a v1 UID, and that breaks the properties that rest on UID uniqueness: "`getAttestedPeriodUID`
never returns a replaced UID", "`getReplacementUID` of the current attestation is `bytes32(0)`", and "a period
resolves to its current attestation". This is inside the trust model (only the owner can authorize such a
resolver; every write emits an event). The deployed resolver cannot do it: it passes EAS UIDs, which are unique.

Known cases (examples, **not an exhaustive list**; each is pinned by a test in `test/RegistryUpgrade.test.ts`):

- **Cycle A→B→A** (A a v1 UID): replace A with B, then B with A. A is current again, so `getAttestedPeriodUID`
  returns A although `getReplacementUID(A)` = B, and `getReplacementUID(B)` = A (the chain loops). The period can
  no longer be corrected (`AttestationAlreadyReplaced(A)`).
- **Reuse of a current v1 UID for a different period**, as the UID of a new attestation or as `newUid` in a
  replacement of another period: the v1 period it belonged to no longer resolves (`getAttestedPeriodUID` returns
  `bytes32(0)`) while `getAttestedPeriodStartUID` keeps returning the reused UID (the start stays occupied); that
  period can then neither be replaced (`AttestationNotFound`) nor attested again (`PeriodStartAlreadyAttested`).
- **Reuse of an already-replaced v1 UID** (A replaced by B in v1) for a different period, as the UID of a new
  attestation or as `newUid` in a replacement of another period: the new period's current
  UID is A, a replaced UID (`getReplacementUID(A)` = B), and it can no longer be corrected
  (`AttestationAlreadyReplaced(A)`); A's original period still resolves to B.

**For indexers:** these properties hold only while no directly authorized resolver has written a UID that already appeared in an earlier `EnergyAttested` or `EnergyReplaced` event (v1 or v2). The guarantee depends on the registry's write history, not on the individual attestation: an attestation recorded through the deployed resolver can still be orphaned by a later write of another resolver, and a reused v1 UID does get a v2 record. Violations are detectable off-chain by tracking every UID seen in `EnergyAttested` (`uid`) and `EnergyReplaced` (`oldUid`, `newUid`) with this exact rule: `bytes32(0)` in any role (`uid`, `oldUid`, `newUid`) is a violation; every UID may be introduced exactly once, either as `uid` of an `EnergyAttested` or as `newUid` of an `EnergyReplaced`; a UID that appears again as `uid` or `newUid` after it was already seen in any role (`uid`, `oldUid`, `newUid`) is a violation; and `oldUid` must be a previously introduced UID that has not already been used as `oldUid`. "After" means canonical-chain order by `(blockNumber, logIndex)`; on a reorg, roll the tracked state back to the common ancestor and replay. The seen-set is scoped to one registry proxy on one chain: EAS UIDs do not include the chain id or the EAS address, so never share one seen-set across chains or deployments. This rule flags every known case above (`test/RegistryUpgrade.test.ts` replays the emitted events of each pinned case, plus v1-era zero-UID, double-`oldUid` and same-block histories, through `test/uidRule.ts`, and checks that a legitimate history across v1 and v2 is not flagged). A consumer that follows replacement chains must stop at a UID it has already seen.

**Why there is no guard.** No single storage read detects a v1 UID in general: the v1 map is keyed by period
`(projectId, from, to)`, not by UID, so catching every reuse would need a UID-keyed index of all v1 attestations,
which v1 never wrote and which cannot be built on-chain without a backfill. A cold read of `_replacedBy[uid]`
(2,100 gas) would catch the variants that involve an already-replaced UID (the cycle and the third case), but it
would have to run on every attestation and every replacement, for cases the deployed resolver cannot produce. It
was deliberately **not** added.

<a id="legacy-inverted-periods"></a>
**Legacy units with an empty or inverted period.** v1 did not check `toTimestamp > fromTimestamp` in the registry.
The deployed resolver always rejects such periods (`InvalidTimestamps()`: `toTimestamp` is derived as
`from + readingCount · interval · 60` with both factors non-zero), so none can exist unless a directly authorized
resolver wrote one. If one exists, it cannot be replaced after the upgrade: the replacement's record write reverts
with `InvalidPeriod(from, to)`. The pre-upgrade check in section 3 finds them.

**Replacements.** The old UID must be the current attestation of exactly `(projectId, from, to)`, otherwise
`AttestationNotFound(oldUid)` (a zero `oldUid` is also rejected). v1 accepted a zero `oldUid` from a directly authorized resolver for any
`(project, from, to)` whose current UID in its period map was `0x0` (never attested, or replaced by `0x0`). After one
with a non-zero `newUid`, `getReplacementUID(0x0)` is set and later zero-`oldUid` replacements revert; a `0x0 → 0x0`
replacement leaves it unset (v1 has no `ReplacementUidEqualsOld`), so it can repeat, each time adding
`newEnergyWh − oldEnergyWh` to the totals without any unit. Such writes have only an `EnergyReplaced` event and do not
move the chain tip. The accumulators subtract the **stored** `energyWh` of the old UID. For attestations recorded by v1
(no record) the registry falls back to the `oldEnergyWh` argument supplied by the resolver — the sum of the
old attestation's readings as decoded from EAS. There is no backfill of v1 records. `EnergyReplaced.oldEnergyWh`
is always the value actually subtracted. The new UID gets its record. `AttestationAlreadyReplaced` is unchanged.

### Registered-project guard

`recordAttestation` and `recordReplacement` revert with `ProjectNotRegistered(projectId)` for unknown or
deregistered projects (the resolver already checked this; the registry now enforces it too). The check reads
the same storage slot as the `watcherId`/`energyType` reads, so it costs about 100 gas (see [gas](#gas)).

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

### Two-step project transfer (replaces v1 `transferProject`)

v1's one-step `transferProject(projectId, toWatcherId)` (source watcher owner only, the target did not consent) is
**removed**; its selector no longer exists on the proxy after the upgrade. v2:

| Step | Caller | Function | Event |
| --- | --- | --- | --- |
| Propose | owner of the project's current (source) watcher | `proposeProjectTransfer(projectId, toWatcherId)` | `ProjectTransferProposed(projectId, fromWatcherId, toWatcherId, proposer)` |
| Accept | owner of the target watcher | `acceptProjectTransfer(projectId, expectedToWatcherId)` | `ProjectTransferred(projectId, fromWatcherId, toWatcherId)` (the v1 event) |
| Cancel | owner of the current source watcher | `cancelProjectTransfer(projectId)` | `ProjectTransferCancelled(projectId, fromWatcherId, toWatcherId)` |

View `getPendingProjectTransfer(projectId) → (toWatcherId, fromWatcherId, proposer)`, `(0, 0, 0x0)` if none. A new
proposal overwrites the pending one, so the accepter names the target it reviewed: `ProposalTargetMismatch(projectId,
expectedToWatcherId, pendingToWatcherId)` otherwise. The checks of v1's `transferProject` (registered project,
registered target) and the suspension check that the earlier v2 `transferProject` added (no suspended source or
target, `WatcherIsSuspended`; v1 had no suspension) apply on propose **and** on accept. The proposal does not fix the
per-project attester list: the source owner can add attesters until the accept, and they travel with the project, so
the target owner reviews them after accepting. Accept moves the totals and the project lists exactly as v1 did (swap-and-pop
from the source, push onto the target) and clears the proposal; per-UID records, attested periods, the chain tip and
per-project attesters belong to the project and are unaffected. New errors: `NoPendingProjectTransfer(projectId)`
(accept or cancel without a proposal), `ProposalTargetMismatch(projectId, expectedToWatcherId, pendingToWatcherId)`
(accept naming a target other than the pending one) and `StaleProjectTransfer(projectId)`: a proposal is bound to its source
watcher and proposer, so accept reverts if the project is no longer under that watcher or the watcher's owner is no
longer the proposer (for example after `acceptWatcherOwnership`, or after a v1 one-step transfer during a rollback,
which does not touch slot 26). Cancel is allowed while either watcher is suspended and on a deregistered project;
a deregistered project's proposal can never be accepted. Error order and details: README, "Project transfer".

### Energy type hygiene

`registerEnergyType` rejects id 0 (`InvalidEnergyType(0)`) and an id that is currently registered
(`EnergyTypeAlreadyRegistered(id)`); to rename a type, remove it and register it again. `initialize()`
(types 1–13) is unaffected and is not called again by the upgrade.

**Warning:** projects store only the numeric `energyType`. Removing an id and registering it again under a
different meaning silently changes what every existing project of that id means (and how indexers label its
energy). Re-register an id only to fix its spelling; never reuse an id for a different energy source — register
a new id instead.

### Watcher suspension (registry owner only)

`suspendWatcher(watcherId, reason)` / `unsuspendWatcher(watcherId)` emit `WatcherSuspended(watcherId, reason)` /
`WatcherUnsuspended(watcherId)`; view `isWatcherSuspended(watcherId)`. The watcher must be registered;
suspending a suspended watcher reverts with `WatcherIsSuspended`, unsuspending an active one with `WatcherNotSuspended`.

- Suspension never deletes or alters history and never touches accumulators.
- There is **no protocol-wide accumulator on-chain**; protocol-wide figures are computed by indexers. The
  subgraph excludes suspended watchers from `Protocol` / `EnergyType` totals (README, "Suspension and global totals").
- While suspended: `recordAttestation` reverts (`WatcherIsSuspended(watcherId)`), `registerProject` reverts,
  `proposeProjectTransfer` and `acceptProjectTransfer` from **or** to the watcher revert (otherwise its totals could
  be moved into a fresh watcher; a proposal made before the suspension cannot be accepted during it);
  `cancelProjectTransfer` stays allowed.
- While suspended, `recordReplacement` is **allowed**, so the watcher can correct its numbers; the owner
  unsuspends after verifying. Consequently the suspended watcher's per-project and per-watcher totals **can still
  change** during the suspension (through replacements); they stay excluded from any global figure an indexer
  computes for suspended watchers. Attester management, project metadata, deregistration and ownership proposals
  also stay allowed, and so does accepting a pending ownership proposal (`acceptWatcherOwnership` has no suspension
  check): suspension belongs to the watcher, not to its owner address, so a new owner inherits it.
- `reason` is a `string` (no length limit in the contract; it is only emitted). Suspending an unknown watcher reverts
  with `WatcherNotRegistered(watcherId)`.
- Cost: one cold `SLOAD` of a new slot on every new attestation (2,100 gas, measured from the opcode trace).

### Trust model (unchanged by v2)

The registry owner is fully trusted. Its powers (same list as the README trust model):

1. **Upgrade the implementation** — a new implementation can rewrite any storage (history included). The only
   event is the proxy's `Upgraded(implementation)`: storage changes made by the new code (or by a later upgrade)
   emit nothing unless that code chooses to.
2. **Authorize any address as a resolver** — it can then call `recordAttestation` / `recordReplacement` directly,
   without EAS and without the resolver's checks, append or replace attestations of any project and move its totals
   (and reuse v1 UIDs, see [Legacy UIDs](#legacy-uids)).
3. **Deauthorize any resolver** — removing the deployed resolver halts or censors every new attestation and
   replacement protocol-wide; it does not rewrite history.
4. **Suspend / unsuspend watchers** — censors one watcher's new attestations, `registerProject` under it and project
   moves from or to it; no history change.
5. **Transfer ownership** (two-step); renouncing is disabled.

Two more roles are trusted for narrower powers: the **energy type admin** (`registerEnergyType` / `removeEnergyType`;
removing an id and registering it again relabels every project of that id) and the **resolver owner** (`pause()` /
`unpause()` of the resolver: blocks every new attestation and replacement through it, not revocations).

Watchers are isolated from each other, not from the owner. Powers 2–5 and both other roles act through calls that
emit events; power 1 leaves only `Upgraded`, so what an upgrade changed is visible only by reading the new code and
comparing state (section 4 and `scripts/registry-v2-snapshot.ts`). Nothing in the contracts prevents any of it.

**Holders (as of the v1 deployment; always confirm on-chain).** On Polygon and Celo the registry owner and the
energy type admin are the EOA `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9`, which also deployed every contract
(`deployment-addresses.json`, `deployer`) and so was the resolver's first owner (`Ownable(msg.sender)`). Amoy has the
same deployer; its role holders are not verified here. No timelock is deployed on any network. Read the current
holders with `registry.owner()`, `registry.pendingOwner()`, `registry.getEnergyTypeAdmin()`,
`registry.getPendingEnergyTypeAdmin()` (v2 only), `resolver.owner()`, `resolver.pendingOwner()` and
`resolver.paused()`, e.g. on the explorer's "Read as Proxy" tab or with Foundry's `cast call <registry proxy> "owner()(address)" --rpc-url <rpc>`;
`npm run registry-v2:snapshot` records the registry ones. Recommendation: move the registry owner to a multisig
(e.g. a Gnosis Safe) behind a timelock (e.g. OpenZeppelin `TimelockController`), so upgrades and resolver
(de)authorizations are announced and reviewable before they execute; the energy type admin and resolver owner should
also be multisigs. With a timelock the upgrade calldata of section 3 is unchanged: the Safe schedules it on the
timelock (`schedule(target = proxy, value = 0, data, predecessor = 0x0, salt, delay)`) and executes it after the
delay (`execute(target, value, data, predecessor, salt)`: the same values, without `delay`).

### Removed

The never-emitted `EnergyRevoked` event is removed from the contract and the subgraph ABI. The one-step
`transferProject` function is removed (see "Two-step project transfer").

### Unchanged

Every v1 external function signature and return type (except the removed `transferProject`), every v1 event
signature (except the removed `EnergyRevoked`; `ProjectTransferred` is kept and now fires on accept) and every v1
custom error are kept; `recordAttestation` and `recordReplacement` (including its `oldEnergyWh` parameter) keep
their exact signatures, so the deployed resolver keeps working. `test/EnergyRegistryV2.test.ts` checks the v1 ABI
is a subset of v2 apart from those two.

<a id="gas"></a>
### Gas (measured, `test/Gas.test.ts`)

End to end through the real EAS contracts (`EAS.attest` → resolver → registry), v1 implementation vs v2:

| Scenario | Readings | v1 | v2 | Delta |
| --- | --- | --- | --- | --- |
| First attestation of a project | 1 | 564,984 | 567,905 | +2,921 |
| New attestation (subsequent) | 1 | 513,740 | 516,661 | +2,921 |
| Replacement | 1 | 564,917 | 585,413 | +20,496 |
| First attestation of a project | 31 | 1,252,873 | 1,255,794 | +2,921 |
| New attestation (subsequent) | 31 | 1,201,617 | 1,204,538 | +2,921 |
| Replacement | 31 | 1,325,435 | 1,345,932 | +20,497 |

The deltas are stable between runs, and `test/Gas.test.ts` bounds them: a new attestation's delta must be above 0
and below 3,000, a replacement's below 20,800. The 1 gas difference between the
1-reading and the 31-reading replacement deltas comes from execution, not calldata (within a row, v1 and v2 submit
byte-identical calldata), e.g. memory expansion rounding that depends on the readings length. Absolute numbers can shift with calldata or the environment (EAS version, hardfork, compiler
settings); compare deltas, not absolutes.

Where the net deltas come from:

- **New attestation, about +2.6k.** The record write (one cold `SSTORE`, 22,100) replaces v1's period-map read
  and write (2,100 + 20,000), so the storage swap itself is neutral. The rest is the suspension check (one cold
  `SLOAD`, 2,100, measured from the opcode trace), the registered-project guard (about 100: same slot as the
  project's other fields) and the uint192 bound plus the three record write guards (period, zero UID, UID reuse; about 150 for the four
  together:
  the UID-reuse check reads the slot that is written next, so the cold-access surcharge only moves from the
  `SSTORE` to the `SLOAD`). Those items add up to about 2,350; the remaining ~570 of the measured 2,921 is not
  attributed to a single item (the extra code's stack, jump and dispatch work; adding the project-transfer
  functions alone raised every delta by 286 gas, with no change to the attestation code path).
- **Replacement, about +20k.** The new UID's record goes to a fresh slot (22,100) and the old record is read
  (2,100), plus the `newUid == oldUid` check (22 gas, a pure comparison): about 24,200. v2 no longer does v1's
  rewrite of the existing `[project][from][to]` period-map slot (about 5,000: cold access plus a non-zero to
  non-zero write), which brings it to about 19,200; the remaining ~1,300 of the measured 20,496 is not attributed
  to a single item (it includes the guards a replacement shares with a new attestation: the registered-project guard,
  about 100, and the uint192 bound and record write guards, about 150). About +1.2% on a real Polygon replacement (1,719,855 gas).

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
| 26 | `__gap[4]` | `_pendingProjectTransfers` — `mapping(uint64 => PendingProjectTransfer)`; each entry takes 2 slots at `keccak256(abi.encode(uint64 projectId, uint256 26))` + 0/1: word 0 = `proposer` (low 20 bytes) and `toWatcherId` (next 8 bytes), word 1 = `fromWatcherId` |
| 22–71 / 27–71 | `uint256[50] __gap` | `uint256[45] __gap` (same end slot, 71) |

`Initializable` and `UUPSUpgradeable` (OpenZeppelin 5) use namespaced/immutable storage and take no
sequential slots. The gap slots were never written by v1, so the new variables start at zero: no pending
proposals (watcher owner, energy type admin, project transfer), no suspended watchers, no records for v1 attestations.

## 3. How the owner upgrades

The upgrade is a single call on the **proxy** from the registry owner:
`upgradeToAndCall(newImplementation, 0x)` (selector `0x4f1ef286`). No initializer runs (`data` is empty).

**Source.** "This commit" means the git commit that contains this version of the document: build, deploy, dry-run
and verify from that same checkout, and record its hash (`git rev-parse HEAD`, also printed by the deploy script)
in the upgrade record. Once this branch is merged, the owner tags the merge commit `registry-v2.0.0`
(`git tag -a registry-v2.0.0 <merge commit> -m "EnergyRegistry v2"`, then push the tag); deep links in the upgrade
records and integrator docs point to that tag, and the implementation deployed in step 2 must be built from it.

<a id="upgrade-record"></a>**Upgrade record.** One file per network, `docs/upgrades/<network>.md` (`amoy`, `celo`,
`polygon`), copied from [docs/upgrades/TEMPLATE.md](upgrades/TEMPLATE.md) and committed after step 6: the source
commit / tag, the step-0 result (the authorized resolvers found and any inverted units), the step-1 snapshot block and
the SHA-256 of the snapshot file (`shasum -a 256 <file>`; the file itself is kept by the owner, outside git), the v2
implementation address and its deploy transaction (step 2), the dry-run output (step 3), the upgrade transaction
hash and block (step 5), the step-6 output and the second-RPC cross-check output. In the same commit, set
`registryImpl` of that network in `deployment-addresses.json` to the new implementation address (the deploy script
does not do it; the previous value, the v1 implementation and rollback target, goes into the record). Integrators
still take the current implementation from the proxy itself (EIP-1967 slot, or the last `Upgraded` log); the file is
the human-readable trail. All signatures, selectors and topics are in
[docs/ABI.md](ABI.md) (generated from the compiled contracts; `abi/*.json` are the full ABIs).

**Order across networks.** Amoy first (rehearsal of every step below), then Celo, then Polygon. Before moving to the
next network, the previous one has passed step 6 and has recorded at least one regular attestation through EAS under
v2. Before step 5 on each network, the v2 subgraph version (`v0.0.6`) is deployed and synced (section 7). How long
to wait between networks (the soak) is the owner's decision. On a network with little traffic
(Amoy, possibly Celo) that attestation may not come by itself: any authorized attester of any project can make one,
or the owner can register a dedicated watcher and project for it, which stays in the registry permanently (there is
no deletion; deregistration keeps it; a 0 Wh attestation is valid and adds nothing to totals). Which to use is the owner's decision.

**No resolver pause is needed.** The upgrade is one transaction; every attestation is executed entirely by v1 or
entirely by v2, depending on its position relative to that transaction. The resolver calls the same functions with
the same signatures on both (section 1, "Unchanged"), v2 handles units recorded by v1 (legacy fallback) and the
storage layout is compatible (section 2). An attestation in the same block before the upgrade is a v1 unit; one after
it is a v2 unit.

**Owner account: Safe before or after.** The choice is the owner's; what the contracts allow:
- The **registry owner** is `Ownable2Step` in v1 and v2: `transferOwnership(<Safe>)` from the current owner, then
  `acceptOwnership()` sent by the Safe. Done before step 5, the Safe sends the upgrade; done after, the EOA does.
  Either way, a pending proposal survives the upgrade (step 1 prints it).
- The **energy type admin** is one-step in v1: `transferEnergyTypeAdmin(<new>)` moves the role at once, with no
  accept, so a wrong address loses it. In v2 it is two-step (`acceptEnergyTypeAdmin()` by the new admin). Moving
  it after the upgrade gets the accept step.
- The **resolver owner** is `Ownable2Step` and is not affected by the registry upgrade.

**Keys.** Only steps 2 and 5 sign (step 2 through `--network`, which needs both `PRIVATE_KEY_*` variables to resolve). Steps 0, 1, 3 and 6 read the chain through an RPC URL and use no key: run them
without `--network`, and leave `PRIVATE_KEY_DEPLOYER` / `PRIVATE_KEY_WATCHER` unset (Hardhat resolves those
configuration variables only for `--network amoy|celo|polygon`, and then both of them, on the connection's first
request, even if only one signs). With `--network`, the RPC endpoint is fixed in `hardhat.config.ts` (no variable
overrides it): Amoy `https://polygon-amoy-bor-rpc.publicnode.com`, Celo `https://forno.celo.org`,
Polygon `https://polygon-bor-rpc.publicnode.com`. To use another endpoint for step 2, change `url` in
`hardhat.config.ts` locally (step 2 then refuses a dirty tree unless on Amoy with `ALLOW_DIRTY=1`, so commit it or
deploy from a clean checkout that has it).

**One RPC is trusted.** Steps 0, 1, 3 and 6 read through a single `RPC_URL` / `FORK_URL`; a wrong or malicious
endpoint can show a consistent false state. For mainnet, cross-check with a second, independent RPC (or check the
implementation slot, owner and `Upgraded` log on the explorer). By default each run reads at its own latest −
`CONFIRMATIONS`, so two snapshots land on different blocks. `BLOCK=<n>` pins the read block exactly (both modes;
it must not be above the RPC's latest block, and `CONFIRMATIONS` is then ignored): take the second RPC's snapshot
with `BLOCK=<meta.blockNumber of the first>` and the two files must have equal `values` and `storage` (only
`meta.takenAt` differs), e.g. `diff <(jq 'del(.meta.takenAt)' a.json) <(jq 'del(.meta.takenAt)' b.json)`. That
needs the second RPC to still hold that block's state (archive, or within ~128 blocks). Alternatively, before step
5, run `MODE=verify` against the second RPC with the first RPC's snapshot file; its first two check lines (`every registry event … applied` and `every snapshot
value equals the snapshot plus those events`) must be `[ok]`, and so must `no Initialized event …`, while the
implementation and `Upgraded` lines fail by design because nothing was upgraded yet (if the second RPC is behind the
snapshot block, the run stops with exit 2: wait and rerun). [Verify on a proxy that still runs v1](#verify-on-v1)
lists exactly what fails then. After step 5, run step 6 once per RPC against that same snapshot file; both
must pass. The first RPC's snapshot file is the one kept in the upgrade record.

**`.env` is loaded by every `npx hardhat` command.** `hardhat.config.ts` imports `dotenv/config`, so a `.env` in the
working directory fills `process.env` (variables already set in the shell win). Two consequences for steps 0, 1, 3
and 6: `PRIVATE_KEY_*` from `.env` end up in the environment, but nothing reads them without `--network`; and a
leftover `REGISTRY_ADDRESS`, `RESOLVER_ADDRESS`, `EAS_ADDRESS` or `SCHEMA_UID` in `.env` (for example from Amoy)
silently overrides the `deployment-addresses.json` defaults on another chain, and so does any other variable these
scripts read (`NEW_IMPLEMENTATION`, `SNAPSHOT_FILE`, `KNOWN_ATTESTATION`, `PROBE_ADDRESSES`, `PROBE_FROM_BLOCK`, `RECORDS_FROM_BLOCK`,
`MODE`, `DEMO_BASE`, `BLOCK`, `CONFIRMATIONS`, `LOG_CHUNK`, `CONCURRENCY`, `MAX_IDS`, `FORK_URL`, `RPC_URL`). The scripts must run from the
repository root (they read `abi/` and `deployment-addresses.json` relative to it), which is where `.env` lives: move
`.env` aside for these steps, or set every variable explicitly in the shell, and check the proxy and chain id each
script prints.

0. **Pre-upgrade check (read-only): legacy units with `toTimestamp <= fromTimestamp`.** First list every resolver
   the registry has ever authorized: the `ResolverAuthorized(resolver)` events of the proxy (block explorer
   "Events" tab, or `eth_getLogs` with `address` = proxy and `topics[0]` = `keccak256("ResolverAuthorized(address)")`
   = `0x2c3901e3fb770eb03de86a9d260bd78efb1582f427318c892172df56e3198119`, from the proxy's deployment block: the
   block of the proxy's first `Upgraded` log, which the `ERC1967Proxy` constructor emits, or the creation transaction
   on the explorer; this repository does not record it). If the only addresses are deployed `EnergyAttestationResolver` contracts
   (the network's `resolver` in `deployment-addresses.json`, or an address whose explorer-verified source is this
   repository's `EnergyAttestationResolver`), no such unit can exist and the check is done. Otherwise scan the proxy's `EnergyAttested` and `EnergyReplaced` events (a v1 replacement could create a unit,
   see "Replacements" in section 1) (or the
   subgraph's `energyAttestations { id fromTimestamp toTimestamp }`, paginated; The Graph cannot compare two
   fields in a filter, so compare client-side; that list includes replacements, but it keeps one entity per UID, so a
   UID reused by a direct resolver shows only its last period: the event scan is authoritative) and list any with `toTimestamp <= fromTimestamp`. Such units cannot
   be replaced after the upgrade (see [Legacy units with an empty or inverted period](#legacy-inverted-periods)). What
   the contracts allow: leave them (they stay counted and stay current, but frozen), or, **before** the upgrade, have
   the same directly authorized resolver replace them under v1 (same period; v1 has no `InvalidPeriod` check) with
   the energy the owner decides, e.g. 0 Wh. Choosing is the owner's decision.
1. **Snapshot (read-only, no key).** Record the state the verification compares against, and the rollback target:

   ```bash
   MODE=snapshot RPC_URL=<rpc url of the target chain> \
   npx hardhat run scripts/registry-v2-snapshot.ts        # or: RPC_URL=... npm run registry-v2:snapshot
   ```

   It reads, at the pinned block (latest − `CONFIRMATIONS`, default 32, so a reorg of the newest blocks cannot move
   it; or exactly `BLOCK`): `owner()`, `pendingOwner()`, `getEnergyTypeAdmin()`, the next ids,
   `isAuthorizedResolver(<resolver>)`, every watcher and project (all IDs, no cap), energy types 0–255, the
   EIP-1967 implementation slot, the **raw v2 slots** with `eth_getStorageAt` (the words of slots 22–26, the slot-23
   and slot-24 entries of every watcher, the slot-26 entries of every project and slot 25; v1 has no views for them,
   so this is how a snapshot of a rolled-back proxy sees what an earlier v2 period left), and whether the proxy
   answers the v2 view `getPendingEnergyTypeAdmin()` (`meta.registryVersion` = `v2`, else `v1`), and writes `registry-snapshot-<chainId>-<block>.json` (or `SNAPSHOT_FILE`; the
   default name, and any `registry-snapshot-*.json`, is git-ignored, so step 2's clean-tree check still passes; a
   custom `SNAPSHOT_FILE` with another name inside the repository dirties the tree and step 2 refuses on Celo and
   Polygon). It prints the registry version, the raw slots 23–26 that are set (with a
   `WARNING` on a v1 proxy: they were left by an earlier v2 period and apply again after a re-upgrade, section 5), and
   the **current implementation = ROLLBACK TARGET** and whether its code is the v1 baseline of this repository (if it
   is not, stop: the storage-layout proof and the dry-run comparison assume that baseline; find out what the proxy
   runs before going on, on Amoy too). `meta.implementationCode` holds that result: the label of the first candidate
   (v1 baseline = the compiled `contracts/test/EnergyRegistryV1.sol`, then v2 = `contracts/EnergyRegistry.sol` of
   this commit, then the v2 release = `contracts/test/EnergyRegistryV2Release.sol`, see
   [v2.x storage baseline](#v2x-storage-baseline)) whose runtime code equals the implementation's `eth_getCode` once immutables and the trailing CBOR
   metadata are zeroed on both sides (different lengths never match), or `none of: …` / `no code`. The metadata hash
   (source path, contract names, NatSpec) therefore cannot cause a mismatch: `none of` means the executable code
   differs (other source or compiler settings). What git shows about the deployed source: the registry source last
   changed in `2912492` (2026-03-31 13:44 UTC) and is unchanged at `e7f77d0`; Polygon and Celo were deployed after it
   (`deployedAt` 2026-04-01). Amoy's proxy and `registryImpl` (`deployedAt` 2026-03-31 00:23 UTC) were first recorded
   in `2912492` itself, the commit that adds UUPS and the proxy deploy to `scripts/deploy.ts`, so Amoy was deployed
   from the uncommitted working tree that became `2912492`; it may differ from the baseline and is the most likely to
   print `none of`. The repository does not record the deploy commits.

   **If step 1 prints `none of`** (Amoy included), the repository has no tool that names the code; find it by hand:
   the only plausible commit is `2912492` (earlier commits declare `EnergyRegistry is IEnergyRegistry, Ownable2Step`,
   without UUPS, so they cannot run behind the proxy): build it in a separate checkout and compare its
   `deployedBytecode` with `eth_getCode` the same way (immutables and metadata zeroed). If it does not match, the
   uncommitted tree it was deployed from is gone, and the implementation's explorer-verified source and compiler
   settings are the realistic path. Continue only once the running source is known and its storage layout
   is checked against v2 (as `test/RegistryUpgrade.test.ts` does for the baseline). Whether Celo and Polygon may go
   ahead while Amoy is unresolved is the owner's call. Amoy is a rehearsal network; for Celo and Polygon, their own
   step 1 must report the v1 baseline before their step 5.

   It also prints the
   pending registry owner (a pending `transferOwnership` proposal survives the upgrade: if it is not intended, cancel it
   first with `transferOwnership(address(0))`, which OpenZeppelin `Ownable2Step` allows, or complete it). `REGISTRY_ADDRESS` / `RESOLVER_ADDRESS` default to `deployment-addresses.json` for the RPC's
   chain id. Only that one resolver is recorded (`meta.resolvers` holds it; the script takes no list), so step 6
   tracks `isAuthorizedResolver` for it alone. If step 0 found other resolvers that are still authorized, read
   `isAuthorizedResolver(<address>)` for each by hand before step 5 and after step 6. Attester sets cannot be enumerated by a view, so attester rights are recorded, and compared in step 6,
   **only for probe addresses**, and there are none by default: without probes attester storage is not checked
   at all (the script prints a `WARNING`). `MODE=snapshot` exits 0 once the file is written, whatever the
   implementation is (a non-baseline implementation is only printed: reading it and stopping is up to you); 2 on a
   usage, configuration or RPC error. Pass the known attesters as `PROBE_ADDRESSES=0xA,0xB`, or set
   `PROBE_FROM_BLOCK=<proxy deployment block>` to derive the probes from every `AttesterAdded` /
   `WatcherAttesterAdded` event from that block up to the snapshot block (merged with `PROBE_ADDRESSES`; it scans
   logs in `LOG_CHUNK` blocks). <a id="records-scan"></a>**Slot 22 (per-UID records).** Slot 22 is keyed by UID and
   cannot be enumerated, so the snapshot derives the UIDs from the events: with `RECORDS_FROM_BLOCK=<proxy deployment
   block>` (default: `PROBE_FROM_BLOCK` when that is set) it scans every `EnergyAttested` (`uid`) and `EnergyReplaced`
   (`oldUid`, `newUid`) log of the proxy from that block to the snapshot block and reads slot 22 raw for each UID at
   the snapshot block (`eth_getStorageAt`, so it also works on a v1 proxy, which has no record view), and prints
   `Slot 22 (RECORDS_FROM_BLOCK=…): N UID(s) named by EnergyAttested / EnergyReplaced, M with a v2 record`. Without
   it the script prints a `WARNING`. On a first upgrade (a v1 proxy that never ran v2) the scan is optional; on a v2
   proxy (v2 → v2.x) and on a rolled-back proxy before a re-upgrade (section 5) it is required, from the proxy's
   deployment block. Without it, step 6 fails in two different ways: on a v2 snapshot, the `… not derivable` line
   (for every older UID the window replaces) and the `KNOWN_ATTESTATION: its record is NOT checked …` line (for a
   known attestation the window did not record); on a rolled-back proxy (a v1 snapshot) there is no "missing scan"
   line, and a first-period UID with its leftover record fails as an absence-check failure instead:
   `hasAttestationRecord(uid) = false for the N UID(s) of the window that v2 never recorded …: <uid>` for a replaced
   UID, `KNOWN_ATTESTATION: hasAttestationRecord(uid) = false (v1 unit)` for a known one (see step 6). It reads one storage word per UID (`CONCURRENCY` in parallel) at the pinned block, so a large history
   needs an archive RPC. Keep the file with the [upgrade record](#upgrade-record). Its shape:
   `meta` = `{chainId, blockNumber, proxy, implementation, resolvers[], probes[], takenAt, registryVersion, implementationCode}`,
   `storage` = `{slots: {"22".."26": word}, suspended: {<watcherId>: true}, pendingWatcherOwner: {<watcherId>: address},
   pendingEnergyTypeAdmin, pendingProjectTransfer: {<projectId>: {toWatcherId, fromWatcherId, proposer}},
   recordsFromBlock, records: {<uid>: {toTimestamp, energyWh}}}` (only set entries, except `records`, which lists
   every scanned UID, `"0"` / `"0"` = no record; `recordsFromBlock` and `records` only with the scan; a mapping's own
   slot word is always zero) and
   `values` = `owner`, `pendingOwner`, `energyTypeAdmin`, `nextWatcherId`, `nextProjectId`, `resolver:<address>`
   (bool), `watcher:<id>` = `{owner, registered, name, projects[], generated, consumed, attesters[]}`,
   `project:<id>` = `{watcherId, registered, energyType, name, generated, consumed, lastTimestamp, metadataURI,
   attesters[]}` and `energyType:<0..255>` = `{registered, name}`; integers in `values` are decimal strings
   (`meta.blockNumber` is a JSON number, `meta.takenAt` an ISO-8601 UTC timestamp of the run) and each
   `attesters[i]` is the right of `meta.probes[i]`. Take it shortly
   before step 5 (behind a timelock: before `schedule`, so the window covers everything up to `execute`; recheck the
   owner and pending owner before `execute`); activity in between is expected and handled in step 6.

   Every read is pinned to that block and runs `CONCURRENCY` calls in parallel (default 8). A full node keeps the
   state of only the newest ~128 blocks (about 4 minutes on Polygon and Amoy, about 2 minutes on Celo); if the RPC answers
   "missing trie node" / "header not found", or the registry is large, use an archive RPC.
2. **Deploy the v2 implementation** from any funded account (the implementation is inert: its constructor
   calls `_disableInitializers()` and anyone deploying it gains no rights):

   ```bash
   npm run deploy:registry-v2-impl:amoy      # or :celo / :polygon
   # = npx hardhat run scripts/deploy-registry-v2-impl.ts --network amoy
   ```

   It signs with `PRIVATE_KEY_DEPLOYER` (the network's first account). `hardhat.config.ts` lists
   `PRIVATE_KEY_DEPLOYER` and `PRIVATE_KEY_WATCHER` as the network's accounts, so both configuration variables must
   resolve for `--network`, although only the first signs. It refuses unless the RPC reports the network's chain id
   (Amoy 80002, Celo 42220, Polygon 137) and the working tree is clean; untracked `registry-snapshot-*.json` files
   (step 1) do not count. `ALLOW_DIRTY=1` is accepted on Amoy only and prints a warning that the bytecode does not
   match the printed commit; Celo and Polygon refuse it. It deploys `EnergyRegistry` with the repo's compiler settings (solc 0.8.28, optimizer 200 runs, `viaIR`,
   `cancun`; no constructor arguments) and prints the source commit, the implementation address, the deploy
   transaction and the verify command, `npx hardhat verify --network <network> --contract contracts/EnergyRegistry.sol:EnergyRegistry <implementation>` (`--contract` is required: the test fixture `EnergyRegistryV2Release` compiles to the same bytecode; needs
   `ETHERSCAN_API_KEY`). Run that command. It never touches the proxy.
3. **Dry run** on an in-memory fork — no key is used and nothing is broadcast:

   ```bash
   FORK_URL=<rpc url of the target chain> \
   REGISTRY_ADDRESS=<registry proxy> \
   NEW_IMPLEMENTATION=<implementation from step 2> \
   npx hardhat run scripts/upgrade-registry-dry-run.ts
   ```

   Do not pass `--network`: the script forks inside the in-process Hardhat network. That fork itself reports
   Hardhat's chain id (31337), so the script reads the **remote** chain id
   from `FORK_URL` (one read-only `eth_chainId` call) and uses it both for the address lookup and for the
   `chainId` of the printed transaction.

   The script checks the implementation has code, returns the UUPS `proxiableUUID`, and runs the same
   runtime bytecode as `contracts/EnergyRegistry.sol` in this tree (immutables and metadata hash masked);
   prints the transaction (`chainId`, `to` = proxy, `value` = 0, `data`, `operation` = 0 / CALL). Then, on the
   fork only (`scripts/dry-run-sim.ts`): it prints whether the proxy answers the v2 views (`Registry version before
   the upgrade: v1 | v2`); a throwaway impersonated account registers a watcher and a project and submits one
   attestation through EAS **under the running implementation** (the pre-upgrade attestation: a v1 unit on a v1
   proxy, a recorded v2 unit on a v2 proxy); slots 22–26 are read raw (`eth_getStorageAt`; the set slots 23–26 are
   printed, with a `WARNING` on a v1 proxy, where an earlier v2 period left them); the owner is impersonated and the
   upgrade executes; every check of section 4 runs, the v2 views compared with those raw values (all zero on a first
   upgrade); finally a new attestation and a replacement of the pre-upgrade attestation go **through EAS under the
   new implementation** and their records, totals and chain tip are checked. The same run therefore covers a first
   upgrade, a re-upgrade after a rollback (section 5) and a v2 → v2.x upgrade (`test/DryRunSim.test.ts` runs all
   three). Exit code 0 = every check passed, 1 = a check failed or the script stopped with an error.
   The resolver, EAS and schema UID are read from `deployment-addresses.json` for Polygon (137), Celo (42220)
   and Amoy (80002); override them with `RESOLVER_ADDRESS`, `EAS_ADDRESS`, `SCHEMA_UID`. `REGISTRY_ADDRESS` has no
   default here: with `FORK_URL` it is required. The script stops if
   the proxy, resolver or EAS address has no code. Optional
   `KNOWN_ATTESTATION=projectId,fromTimestamp,toTimestamp,uid` adds two checks for a real attestation:
   `getAttestedPeriodUID` = uid, and `getAttestationRecord(uid)` = its slot-22 value read before the upgrade (none for
   a v1 unit, its record for one recorded by a v2 period; the uid is compared case-insensitively). The before/after comparison covers watcher and project IDs
   1–`MAX_IDS` (default 200); when more exist, the script prints a `WARNING` naming the skipped range and the
   `MAX_IDS` value that covers all, and the affected check labels say `SOME IDS SKIPPED`. That is not a failure
   (exit code 0 if the covered IDs pass); rerun with the printed `MAX_IDS` (step 6 has no cap; the `MAX_IDS` bounds
   in section 4 apply to the dry run only).
   Without `FORK_URL` it runs a self-contained local demo (the v1 baseline behind a proxy; `DEMO_BASE=v2` puts the
   [v2 release fixture](#v2x-storage-baseline) there instead, to rehearse v2 → v2.x); without `NEW_IMPLEMENTATION` it
   deploys an implementation on the fork only and the printed calldata is illustrative.
   The fork starts at the latest block of `FORK_URL` when the script starts (no pinned block) and reads the remote
   state of that block lazily while it runs, so a full node that prunes it (~128 blocks, step 1) can fail mid-run with
   "missing trie node": use an archive RPC for `FORK_URL` if that happens. If the real resolver
   is paused or not authorized, the pre-upgrade attestation on the fork reverts before the simulated upgrade, and the script
   stops with exit 1: only the stack resolution, the code-presence checks of proxy, resolver and EAS, the
   implementation checks (code, `proxiableUUID`, bytecode) and the printed transaction exist at that point; the
   simulated upgrade and every section-4 check never ran. That reflects the network's
   state, not the implementation, but the dry run is incomplete: get the resolver working (unpaused and authorized;
   the owners' call) and run it again before step 5. Run it shortly
   before step 5, and again if the owner, the resolver authorization or the implementation changes in between.
4. **Compare** the dry-run `data` with `upgradeToAndCall(<implementation from step 2>, 0x)` and the `to` with the
   proxy of the table above. Selector `0x4f1ef286`.
5. **Send the transaction** from the owner: with an EOA, call `upgradeToAndCall(newImplementation, "0x")`
   on the proxy, e.g. on the explorer's "Write as Proxy" tab (connect the owner wallet; `newImplementation` = the
   step-2 address, `data` = `0x`) or with Foundry,
   `cast send <proxy> "upgradeToAndCall(address,bytes)" <implementation> 0x --rpc-url <rpc>` plus the signer
   option of your wallet (e.g. `--ledger`); compare the calldata the wallet shows with the dry-run `data`. With a Safe, use the Transaction Builder with `to` = proxy, `value` = 0 and the printed `data`
   (or the contract method `upgradeToAndCall` with `newImplementation` and `data = 0x`). Compare the
   calldata the Safe shows with the dry-run output before signing. Behind a timelock, schedule and execute the same
   call (see the trust model above). If the transaction reverts, nothing changed: `OwnableUnauthorizedAccount`
   (not sent by the owner), `ERC1967InvalidImplementation` / `UUPSUnsupportedProxiableUUID` (the address is not a
   UUPS implementation), `UUPSUnauthorizedCallContext` (sent to the implementation instead of the proxy),
   `ERC1967NonPayable` (non-zero `value` with empty `data`). Fix the cause and send it again.
6. **Verify (read-only, no key)** against the step-1 snapshot. Start it only once the step-5 transaction has at
   least `CONFIRMATIONS` confirmations (default 32 blocks: about 1 minute on Polygon and Amoy, about 32 seconds on Celo):
   verify reads at latest − `CONFIRMATIONS`, so earlier it still sees v1 and fails the implementation and `Upgraded`
   checks. That failure is not a reason to roll back; wait and rerun.
   <a id="verify-on-v1"></a>**Verify on a proxy that still runs v1** (too early, or an RPC that has not seen the
   upgrade) fails exactly these lines: `implementation changed (was X, now X)` with the same address twice,
   `implementation = NEW_IMPLEMENTATION …` if that variable is set, and `exactly one Upgraded event … (found 0:
   none)`. No v2 view is called in that case (the v2 checks stop there), so no other line fails: the two replay lines
   and `no Initialized event …` must be `[ok]`. Any other failing line is a real disagreement. `CONFIRMATIONS` can be lowered, at the risk
   of verifying a block that a reorg later replaces.

   ```bash
   MODE=verify RPC_URL=<rpc url> SNAPSHOT_FILE=<file from step 1> NEW_IMPLEMENTATION=<implementation> \
   [KNOWN_ATTESTATION=projectId,fromTimestamp,toTimestamp,uid] \
   npx hardhat run scripts/registry-v2-snapshot.ts        # or: npm run registry-v2:verify
   ```

   It re-reads every snapshot value at the pinned block (latest − `CONFIRMATIONS`) and reads every proxy log after
   the snapshot block up to it (`LOG_CHUNK` blocks per `eth_getLogs`, default 2000, integer ≥ 1), sorted by
   `(blockNumber, logIndex)`. It **replays** those events onto the snapshot values into an expected state (e.g.
   `EnergyAttested` adds `energyWh` to the project's and its watcher's total and sets the chain tip;
   `ProjectTransferred` moves the totals, swap-and-pops the source list and pushes onto the target list, the
   contract's rule in README [order of `getWatcherProjects`](../README.md#watcher-projects-order); under v2 rules it
   also needs the matching `ProjectTransferProposed` with the same source and a proposer that still owns the source
   watcher) and checks
   **each event against the expected state it applies to**: the event's previous / from / current fields and the
   contract's precondition. Checked: the previous registry owner, energy type admin and watcher owner, and after
   the upgrade the expected pending one on accept; suspension state (suspend needs an active watcher, unsuspend a
   suspended one; after the upgrade no attestation, project registration or project transfer may touch a suspended
   watcher, while a replacement may); an attester add or remove flips the probe's right; energy types (removal of
   a registered type with the same name, v2 registration of an unregistered one, a project registered with a
   registered type or 0); next ids; registered projects; the chain tip and the project's energy type of an
   attestation; for a replacement, that `oldUid` was not already replaced in the window and is the UID the window
   last put at that period start, and, for a UID attested inside the window, the same project and period and the
   recorded `oldEnergyWh`. The v2-only state (suspensions, pending watcher owners, pending admin, pending project
   transfers) starts from the snapshot's raw slots, not from zero. Events before the `Upgraded` event follow the
   snapshot's `meta.registryVersion`: `v1` (the default, also for snapshot files written before the field existed)
   = one-step watcher-owner, energy-type-admin and project transfers that leave slots 24–26 as they are, no
   suspension or registered-project checks; `v2` = the two-step rules. It then compares the expected state with what it read: activity in between is
   expected, but a recorded value must be what the snapshot plus the events produce, so a storage change without
   its event fails. After the upgrade it also reads back the attestation storage the window's events wrote:
   `getReplacementUID(oldUid)` = `newUid` for every `EnergyReplaced` (also for UIDs older than the snapshot),
   `getAttestedPeriodStartUID` = the last UID the events put at each period start they touched and
   `getAttestedPeriodUID(p, from, to)` = that UID for its period (for v1 units this reads the legacy period map),
   `getAttestationRecord(uid)` = `(toTimestamp, energyWh)` of every attestation and replacement after the upgrade,
   `hasAttestationRecord(uid)` = false for every UID of the window that v2 never recorded (attested before the
   upgrade, or replaced without being attested after it), and `getReplacementUID(uid)` = `0x0` for every UID
   attested in the window and not replaced in it. With the step-1 [slot-22 scan](#records-scan) it also checks
   `getAttestationRecord(uid)` = its slot-22 value at the snapshot for every scanned UID the window did not record
   again (records are never overwritten or deleted, so any change is a forged slot), and a UID older than the
   snapshot that the window replaces is checked against that record instead of for absence: under v2 rules a
   replacement of a recorded UID must end at its recorded `toTimestamp` and subtract its recorded `energyWh`, as the
   contract does. Such a UID outside the scan (introduced before `RECORDS_FROM_BLOCK`) fails the line
   `slot-22 record known from the snapshot for every UID older than the snapshot that the window replaced (N not
   derivable, …: <uid>)`: check those UIDs by hand (their slot 22 at the snapshot block on an archive RPC, see
   section 5, "Verifying a re-upgrade").
   Without the scan a v1 snapshot checks such a UID for absence (right for a first upgrade); a v2 snapshot cannot
   tell, so the same line fails and lists them (`v2 snapshot without a slot-22 scan (RECORDS_FROM_BLOCK unset,
   required on v2)`): the scan is required on a v2 proxy. A `KNOWN_ATTESTATION` is checked against the event that
   recorded it when the window recorded it, else against the scan; on a v2 snapshot whose scan does not cover it
   (or with no scan) the line `KNOWN_ATTESTATION: its record is NOT checked: the uid is outside the snapshot's
   slot-22 scan (…)` fails. An event that disagrees with the expected state fails
   the run.

   What it does **not** detect: attester rights of addresses that are not probes (step 1; none by default);
   `isAuthorizedResolver` of resolvers other than those in the snapshot; attestation storage that no event of the
   window wrote and the slot-22 scan did not cover, apart from the optional `KNOWN_ATTESTATION` checks; the project
   and period of a UID attested before the snapshot (the snapshot has no per-UID values beyond slot 22; the contract
   still requires the replaced UID to be the current one), so the `oldEnergyWh` a replacement of a v1 unit (no
   record) subtracts is trusted as emitted, as the contract does; without the scan that holds for every such UID, and
   a v2 record forged on it is caught by the `hasAttestationRecord` check only on a v1 snapshot and only if it is
   still there at the verification block; storage at ids at or above `getNextWatcherId()` / `getNextProjectId()` (never read); who sent each transaction (events carry no `msg.sender`, so a forged owner, admin or
   watcher owner that acts and is restored before the verification block is not seen); a forged value that a later
   event overwrites without stating the previous one (metadata URI, resolver authorization, a v1
   `EnergyTypeRegistered` over a registered type). Then it runs the v2 checks of section 4, including that the code at the new implementation address equals
   `contracts/EnergyRegistry.sol` of this commit (immutables and metadata masked, as in step 1); if a v2 view reverts (for example
   the proxy points at an implementation without them), that is a failed check, not an aborted run. Exit codes:
   **0** = pass, **1** = a check failed (each line is printed `[ok]` / `[FAIL]`), **2** = usage, configuration or
   RPC error (nothing was verified; fix and rerun). Finally, the next regular
   attestation through EAS must succeed and `getAttestationRecord(newUid)` must return its values.

If step 6 fails, compare the failing values with the snapshot and decide between a fix-forward upgrade and the
rollback of section 5. The rollback target is `meta.implementation` of the step-1 snapshot file.

**After step 6 passes (record).** Copy [docs/upgrades/TEMPLATE.md](upgrades/TEMPLATE.md) to
`docs/upgrades/<network>.md`, fill it in (see [Upgrade record](#upgrade-record)), set that network's `registryImpl` in
`deployment-addresses.json` to the step-2 address, and commit both in one commit. Only then move to the next network.

## 4. Post-upgrade verification (read-only)

The dry-run script runs these checks on the fork (the last item as its end-to-end step). On the real chain
`scripts/registry-v2-snapshot.ts` (`MODE=verify`, section 3 step 6) runs all of them except the last one, which is
the next regular attestation; "unchanged" there means equal to the step-1 snapshot with the registry events logged
after it replayed onto it, each event checked against that expected state (step 6 lists what it does not
compare).

- `eth_getStorageAt(proxy, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)` = new implementation,
  and exactly one `Upgraded` event was logged by the proxy after the snapshot, announcing that implementation (an
  intermediate upgrade fails); no `Initialized` event after the snapshot (no initializer runs).
- `owner()`, `pendingOwner()`, `getEnergyTypeAdmin()` unchanged.
- `getNextWatcherId()`, `getNextProjectId()` unchanged; for watcher and project IDs 1–`MAX_IDS` (default 200; the
  dry run warns when IDs are skipped): `getWatcher`, `getProject`, `getWatcherProjects`, the four `getTotal*`
  accumulators, `getProjectLastTimestamp`, `getProjectMetadataURI` unchanged; for energy type ids 0–255:
  `isEnergyTypeRegistered`, `getEnergyTypeName` unchanged.
- `isAuthorizedResolver(<resolver>)` = true at the upgrade block.
- For a known attestation `(projectId, from, to, uid)`: `getAttestedPeriodUID(projectId, from, to)` = `uid`, and
  its record unchanged by the upgrade: `hasAttestationRecord(uid)` = false for a v1 unit (no record), its
  `getAttestationRecord(uid)` for one recorded by a v2 period. The dry run uses the attestation it created on the
  fork under the running implementation, plus `KNOWN_ATTESTATION` when given, and compares with slot 22 read before
  the upgrade. `MODE=verify` checks a `KNOWN_ATTESTATION` that the window recorded against its own event, whatever
  the snapshot version; otherwise against the step-1 [slot-22 scan](#records-scan); without the scan, the absence
  check on a v1 snapshot (on a rolled-back proxy a first-period record therefore fails it) and a failing
  `… its record is NOT checked …` line on a v2 snapshot.
- `MODE=verify` only, for the attestations of the window: `getReplacementUID(oldUid)` = `newUid` for every
  `EnergyReplaced`, `getAttestedPeriodStartUID(p, from)` and `getAttestedPeriodUID(p, from, to)` = the last UID
  the events put there, `getAttestationRecord(uid)` = `(toTimestamp, energyWh)` of every attestation and
  replacement after the upgrade, no record for the window's UIDs v2 never recorded, and no replacement link on the
  window's UIDs that were not replaced (the dry run checks its own new attestation and replacement in its end-to-end step);
  with the step-1 [slot-22 scan](#records-scan), `getAttestationRecord(uid)` unchanged for every scanned UID and each
  older UID the window replaced checked against its snapshot record.
- For project IDs 1–`MAX_IDS`: `getProjectContext(p)` = `(registered, watcherId, energyType)` of `getProject(p)`.
- New views answer with what slots 23–26 held before the upgrade (all zero on a first upgrade: `isWatcherSuspended(w)`
  = false, `getPendingWatcherOwner(w)` = `0x0`, `getPendingEnergyTypeAdmin()` = `0x0`, `getPendingProjectTransfer(p)`
  = `(0, 0, 0x0)`; on a re-upgrade the leftovers of the earlier v2 period; on v2 → v2.x the live v2 state), and
  `hasAttestationRecord(0x0)` = false. The dry run reads those slots raw just before its simulated upgrade and checks
  watcher and project IDs 1–`MAX_IDS`. On the real chain a v2 event after the upgrade (`WatcherSuspended`,
  `*TransferStarted`, `ProjectTransferProposed`, accept, cancel) legitimately changes them; `MODE=verify` checks every
  watcher and project and expects exactly the snapshot's raw slots 23–26 plus what those events say.
- `UPGRADE_INTERFACE_VERSION()` = `"5.0.0"`.
- The next attestation through EAS succeeds and `getAttestationRecord(newUid)` returns its `(toTimestamp, energyWh)`
  (the dry run also replaces its pre-upgrade attestation through EAS and checks `getAttestedPeriodUID`,
  `getReplacementUID`, the project total and the chain tip).

## 5. Rollback notes

- UUPS can be upgraded again by the owner (to a fixed v2.x, or back to the v1 implementation address). The v1
  implementation address of each network is the `meta.implementation` of the step-1 snapshot (it was
  `registryImpl` in `deployment-addresses.json` at the v1 deployment: Polygon and Celo
  `0xaC3781838d7c1304329768E95D4F9FA5BeC18E7B`, Amoy `0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB`; the snapshot is
  authoritative). The rollback is `upgradeToAndCall(<that address>, 0x)` from the owner.
- State written by v2 stays in storage after any later upgrade: per-UID records, suspension flags and pending
  proposals (watcher owner, energy type admin, project transfer) remain in slots 22–26. A v1 implementation ignores them, but **v1 does not know that v2 stopped writing
  the `[project][from][to]` map**: after attestations recorded by v2, a rollback to v1 would see those periods as
  free in that map (`getAttestedPeriodUID` would return `bytes32(0)` for them; duplicates are still caught by the start map, as `PeriodStartAlreadyAttested`), and v1 replacements of v2 attestations would fail with `AttestationNotFound`.
- **Stale UIDs after a rollback.** When v2 replaces a v1 attestation it re-points only the start map; the v1 map
  `[project][from][to]` keeps the old (replaced) UID, because v2 no longer writes it. After a rollback, v1's
  `getAttestedPeriodUID(project, from, to)` reads that map and returns the **stale, replaced v1 UID** for every v1
  attestation that was replaced under v2 (the start map and `getReplacementUID` still show the current one). Prefer
  rolling forward to a fixed implementation over rolling back to v1.
- <a id="v2x-storage-baseline"></a>**v2.x storage baseline (refresh per release).** `contracts/test/EnergyRegistryV2Release.sol`
  is a test-only copy of the registry as released (`contracts/EnergyRegistry.sol` with `IEnergyRegistry.sol`
  inlined, renamed `EnergyRegistryV2Release` / `IEnergyRegistryV2Release`; copied at `bb471d9`, where its runtime
  code equals `contracts/EnergyRegistry.sol`), and `contracts/test/EnergyAttestationResolverV2Release.sol` the same
  for the resolver. `test/RegistryUpgradeV2x.test.ts` checks the tree against them: solc layout diff (every release
  variable keeps slot, offset and type; new variables only take `__gap` slots and the gap still ends at slot 71),
  `validateUpgrade(release -> current)` (and, as a control, that `validateUpgrade(release -> v1)` is refused), a
  populated release proxy (suspension, pending proposals, per-UID records, replacement links) upgraded in place
  with every view unchanged, and that the resolver still compiles to the released code (immutables and metadata
  masked; a resolver change needs a new deployment and schema, never a registry upgrade). While the tree is the
  release these pass trivially; any v2.x change is checked against the release. Step 1 recognizes the running v2 by
  this fixture (`meta.implementationCode` = `v2 release (…)` once the tree holds v2.x). **Refresh** once every
  network runs the new release (until then the fixture must stay the oldest code still behind a proxy): regenerate
  both files from the released commit with the same renames (contract and interface names only; update the commit
  in the header), check at that commit that their runtime code equals the build of `contracts/EnergyRegistry.sol` /
  `contracts/EnergyAttestationResolver.sol` (immutables and metadata masked: `normalizeRuntime` of
  `scripts/dry-run-lib.ts`, as step 1 compares), run `npx hardhat test test/RegistryUpgradeV2x.test.ts`, and
  commit them with the last network's [upgrade record](#upgrade-record). If the contracts change before the `registry-v2.0.0` tag, refresh from the
  tagged commit. Never edit the fixtures by hand otherwise.
- **What the tools support for a fix-forward (v2 → v2.x).** The storage check is the
  [v2.x storage baseline](#v2x-storage-baseline) above (`test/RegistryUpgradeV2x.test.ts`); the v1 → v2 one stays in
  `test/RegistryUpgrade.test.ts`. **`MODE=verify` supports
  v2 → v2.x** (`test/RegistrySnapshot.test.ts`, "v2 -> v2.x"): take `MODE=snapshot` on the proxy while it runs v2
  (it records `meta.registryVersion = v2` and the raw slots 22–26), upgrade, then run `MODE=verify` from the v2.x
  checkout against that previous v2 snapshot. Events before the `Upgraded` are checked with the v2 rules, the
  suspensions and proposals start from the snapshot's raw slots, and the code check expects
  `contracts/EnergyRegistry.sol` of the checked-out commit (v2.x). Differences from a first upgrade: step 1's
  `meta.implementationCode` prints `v2 release (…)` for the running v2 once the tree holds v2.x (`none of` means the
  proxy runs neither: compare its address with the `registryImpl` of the previous upgrade record); take step 1 with
  the [slot-22 scan](#records-scan): a UID replaced in the window but attested before the snapshot is then checked
  against its snapshot record (a v2 unit: period end and subtracted energy; a v1 unit: still no record), and
  `KNOWN_ATTESTATION` against its exact record. The scan is required here: without it such a UID cannot be told
  apart and fails the `… not derivable` line, and a `KNOWN_ATTESTATION` the window did not record fails
  `KNOWN_ATTESTATION: its record is NOT checked …`; both need a by-hand check of slot 22 at the snapshot block.
  The dry run (step 3) supports v2 → v2.x too: on a proxy that answers the v2 views its pre-upgrade attestation is
  a recorded v2 unit, and the live suspensions, proposals and records are expected unchanged (`DEMO_BASE=v2` rehearses
  it locally).
- Never upgrade to an implementation whose storage layout was not checked against v2
  (`test/RegistryUpgradeV2x.test.ts`, the storage-layout diff and `validateUpgrade` with the v2 release as the base). **The one exception is the rollback to the v1 implementation of
  the snapshot:** `validateUpgrade(v2 -> v1)` fails by design, because v1 drops the five v2 variables. The rollback is
  still storage-safe for v1: `test/RegistryUpgrade.test.ts` proves that v1's layout is v2's with slots 22–26 back
  inside `__gap`, which v1 never reads. Rolling back is therefore a deliberate skip of that check, for that address
  only; any other implementation (a v2.x fix) must pass it.
- **Verifying a rollback.** `MODE=verify` does not support it (it requires the new implementation to answer the v2
  views, so it fails on v1 by design). Check by hand: take `MODE=snapshot` just before the rollback transaction and
  again after it (both read only v1-compatible views); the two `values` must be equal apart from what the events
  between them changed, and `meta.implementation` of the second must be the v1 address, which the script also reports
  as the v1 baseline. The proxy's last `Upgraded` log must name that address, and the next regular attestation
  through EAS must succeed.
- **Upgrading to v2 again after a rollback revives slots 22–26.** Stale pending proposals become acceptable again
  (a pending watcher owner or energy type admin can take the role even if v1 moved it one-step in the meantime; such
  a v1 transfer also made the subgraph clear `Watcher.pendingOwner`, while the chain keeps the slot-24 address until
  it is neutralized after the re-upgrade; a pending project transfer can be accepted if the project is still under
  the proposal's source watcher and that watcher is still owned by the proposer, otherwise it reverts
  `StaleProjectTransfer`), and a suspension flag applies again. The flag can only come from a v2 `suspendWatcher`,
  whose `WatcherSuspended` was indexed, and v1 cannot emit `WatcherUnsuspended`, so after the re-upgrade the subgraph
  and the chain agree that the watcher is suspended. They diverge during the rollback window: v1 does not enforce the
  suspension, so the watcher may attest, and the subgraph, which still shows it suspended, keeps those attestations
  out of its global totals. v1 has no views for these slots; the step-1 snapshot taken on the rolled-back proxy reads
  them raw and lists the set ones (`storage` in the file, and the printed `Raw v2 slots 23-26 set` line). The slots by
  hand, if needed: slot 25 is `_pendingEnergyTypeAdmin` (the address in the low 20 bytes); for each watcher id `w`,
  `keccak256(abi.encode(uint64 w, uint256 24))` is its pending owner and `keccak256(abi.encode(uint64 w, uint256 23))`
  its suspension flag (non-zero = suspended); for each project id `p`, `keccak256(abi.encode(uint64 p, uint256 26))`
  and the next slot hold its pending transfer (section 2). Right after the re-upgrade, in the same block if you can
  (e.g. one Safe batch), neutralize what you found: a pending proposal by proposing the current holder's own address
  (`transferWatcherOwnership(w, <current owner>)` from the watcher owner, `transferEnergyTypeAdmin(<current admin>)`
  from the admin), a pending project transfer with `cancelProjectTransfer(p)` from the owner of the project's current
  watcher, a suspension you no longer want with `unsuspendWatcher(w)` (owner; it emits `WatcherUnsuspended`). Then
  confirm with `getPendingWatcherOwner`, `getPendingEnergyTypeAdmin`, `getPendingProjectTransfer` and
  `isWatcherSuspended`. A same-block batch needs every holder in it; otherwise a stale pending address has the time
  between the two transactions to accept.
- **Verifying a re-upgrade.** Repeat section 3 from step 0, with a fresh step-1 snapshot taken on the rolled-back v1
  proxy with the [slot-22 scan](#records-scan) (`RECORDS_FROM_BLOCK` = the proxy's deployment block), then steps 2–6
  (`test/RegistrySnapshot.test.ts` and `test/DryRunSim.test.ts`, "re-upgrade"). Because the snapshot holds the raw slots
  23–26, step 6 expects them: every slot you leave alone verifies cleanly (the watcher stays suspended, the proposal
  stays pending), every neutralization above verifies cleanly, and activity of a stale-suspended watcher during the
  rollback window is not flagged (v1 rules apply before the `Upgraded`). Per step:
  - **Step 6: a stale proposal accepted.** An accept of a proposal that came from the snapshot's raw slots and was not
    renewed after the re-upgrade fails the replay line `every registry event in blocks … applied (…)` with the entry
    `… accepts a proposal left in storage by an earlier v2 period (stale since the rollback; …)`. That is a takeover
    by a stale proposal, not a tool limit; never accept it.
  - **Step 3 (dry run)** has no by-design failures: it reads slots 22–26 raw before the simulated upgrade and expects
    them back, so the stale suspensions and proposals and a first-period `KNOWN_ATTESTATION` pass, and it prints `WARNING: v1 proxy
    with v2 slots set …` with the `Raw v2 slots 23-26 set before the upgrade` line; that list must match the step-1
    snapshot's. Neutralizing still happens on the real chain right after step 5 (above).
  - **Step 6: records from the first v2 period (slot 22).** Such a UID keeps its record. Take the step-1 snapshot with the
    [slot-22 scan](#records-scan) (`RECORDS_FROM_BLOCK` = the proxy's deployment block): it records slot 22 of every
    UID the events ever named, so step 6 checks a first-period UID that the re-upgrade window replaces against its
    record (nothing to accept by hand), checks that every scanned record is unchanged, and checks a
    `KNOWN_ATTESTATION` from the scan against its exact record (v1-era or first-period alike). What can remain: a
    replaced UID introduced before `RECORDS_FROM_BLOCK` fails the `… (N not derivable, …: <uid>)` line; read its
    slot 22 at the snapshot block on an archive RPC: `eth_getStorageAt(proxy, keccak256(abi.encode(uid, uint256 22)),
    <snapshot block>)` (`energyWh` in the high 24 bytes, `toTimestamp` in the low 8; the rolled-back v1 proxy has no
    `getAttestationRecord`, a v2 proxy can answer it instead) and compare it with the replacement's `oldEnergyWh` and
    period end (a zero word is a v1 unit: `oldEnergyWh` is the caller's value, as the contract trusts it). Without the scan the old behavior applies: such a UID is listed by
    `hasAttestationRecord(uid) = false for the N UID(s) of the window that v2 never recorded …: <uid>`, and a
    first-period `KNOWN_ATTESTATION` fails `hasAttestationRecord(uid) = false (v1 unit)`; rerunning step 1 is
    impossible after step 5, so take the scan.

## 6. Development dependency

The storage checks use `@openzeppelin/hardhat-upgrades` 4.1.0 (pinned, `devDependencies` only). It adds 71 packages
(all dev-only) to `package-lock.json` (including the OpenZeppelin Defender SDK packages it depends on). It is a
build/test tool only: it is not imported by any contract and has no effect on the compiled bytecode (the plugin
only asks solc for the extra `storageLayout` output; `npm run copy-abi` strips the extra fields from the ABI file).

## 7. Off-chain consumers

- **Subgraph**: new events `WatcherSuspended`, `WatcherUnsuspended`, `WatcherOwnershipTransferStarted`,
  `EnergyTypeAdminTransferStarted`, `ProjectTransferProposed`, `ProjectTransferCancelled` are handled
  (`Project.pendingTransferTo` / `pendingTransferProposer`); `WatcherOwnershipTransferred` /
  `EnergyTypeAdminTransferred` / `ProjectTransferred` now fire on accept. For legacy v1 units `EnergyReplaced.oldEnergyWh` is the caller-supplied value, not checked by the contract; v2 units carry the stored value. The new subgraph version adds entities and fields, so it is deployed as a new version and reindexed from the start block (one request to the blockchain team: whoever deploys and operates the subgraph, i.e. holds `GRAPH_DEPLOY_KEY`); only the current pending owner/admin is indexed, not proposal history. Its handlers also index v1 history correctly (v1 events keep their signatures; `subgraph/tests/` replays real Polygon events recorded under v1), so deploy and sync it **before** the on-chain upgrade of each network: it then follows the upgrade without a gap. A v1 subgraph left running after the upgrade ignores the new events (suspensions, proposals). Deploying needs `GRAPH_DEPLOY_KEY` of the Studio account that owns the three subgraphs (README, "Subgraph development"). Suspended watchers are excluded from `Protocol` and `EnergyType` totals (see the README section
  "Suspension and global totals"). The version label stays `v0.0.6` (`subgraph/package.json` `0.0.6`; never deployed) and ships with the v2 handlers.
- **SDK**: the one-step watcher-owner and admin transfer calls now only propose; add the accept calls. Replace
  `transferProject` (removed; calling it on v2 reverts without data) with `proposeProjectTransfer` /
  `acceptProjectTransfer` / `cancelProjectTransfer`. Add the new views, events and errors, and drop `EnergyRevoked`. During the rollout one network can run v2 while another still runs v1; the registry
  has no version view (the resolver's `version()` is EAS `SchemaResolver`'s semver, `1.3.0`, unrelated to the
  registry version), so detect v2 per network by calling a v2-only view on the proxy (README,
  [Independent indexers](../README.md#independent-indexers), "Implementation in effect") and treat only a
  missing-function revert as v1.
- **Resolver**: unchanged. Compiled from this tree, its runtime bytecode equals the build of `e7f77d0` except the
  trailing CBOR metadata (checked by compiling both); immutables (the EAS and registry addresses) are set at deploy.
  `IEnergyRegistry.sol` gained `getProjectContext` and NatSpec, so the metadata hash differs — verify
  the deployed resolver from the commit it was deployed from. The repository does not record that commit. What git
  shows: the resolver source (and `IEnergyRegistry.sol`) last changed before the deployments (`deployedAt`
  2026-03-31 / 2026-04-01) in `6f4596a` (2026-03-30), and is identical at `e7f77d0`, the v1 registry baseline; the
  explorer-verified source of the deployed resolver is the authority.
