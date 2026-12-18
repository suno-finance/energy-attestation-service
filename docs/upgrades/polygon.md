# EnergyRegistry upgrade record — polygon

## v1 -> v2 (`registry-v2.0.0`)

| Field | Value |
| --- | --- |
| Network (chain id) | polygon (137) |
| Registry proxy | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` |
| Source tag / commit | `registry-v2.0.0` contract source; deployed from `main` `37c2170fb3fff614d62ed7c30c806eeb047f3cd0` (differs from the tag only in tooling and docs: #9, #10, #11; the dry run and verify confirm the runtime code equals `contracts/EnergyRegistry.sol`) |
| Previous implementation (rollback target, snapshot `meta.implementation`) | `0xaC3781838d7c1304329768E95D4F9FA5BeC18E7B` |
| Previous implementation code (snapshot `meta.implementationCode`) | `v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)` |
| Snapshot block (`meta.blockNumber`) | 99280544 |
| Snapshot file SHA-256 (`shasum -a 256 <file>`; file kept by the owner) | `49620003d614178f0e89b60a557856c3eead6b86461dbfd4774d2045b8dd4878` |
| Snapshot `meta.registryVersion` / raw slots 23–26 set | `v1` / none |
| Slot-22 scan (`storage.recordsFromBlock` / UIDs / with a record) | `n/a` (first upgrade of a v1 proxy) |
| New implementation address (step 2) | `0x3DAA769911204a87A2746B9b6cDf811ADc151704` |
| Implementation deploy tx (step 2) | `0xcb42422340c4ecb5be0c363e0216015302d74ac4388ebaec396c84f5bad85957` (block 99280473, gas 4125854) |
| Explorer verification of the implementation | [PolygonScan](https://polygonscan.com/address/0x3DAA769911204a87A2746B9b6cDf811ADc151704#code), [Sourcify](https://sourcify.dev/server/repo-ui/137/0x3DAA769911204a87A2746B9b6cDf811ADc151704) |
| Upgrade tx (step 5) | `0x493d9c80e79707920470780851e5369bddc8f27dc346e6f586541abb51dfc6cf` |
| Upgrade block (step 5) | 99280876 |
| Sent by (owner EOA or Safe) | `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9` (EOA owner) |
| First regular attestation under v2 (UID, tx) | pending: the next production EnergyAS attestation (they arrive every few days). Fill in the UID and tx, with `getAttestationRecord(uid)`, when it lands. |
| `deployment-addresses.json` `registryImpl` updated in commit | this commit |

### Step 0 — authorized resolvers and inverted units

```
ResolverAuthorized events of the proxy since block 84975722 (Etherscan v2 logs API): 1
  block 84975726: 0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D (the network's deployed EnergyAttestationResolver)
Inverted units: none possible (only the deployed resolver was ever authorized)
```

### Step 1 — snapshot output

Run with `PROBE_ADDRESSES` = every address named by an `AttesterAdded` / `WatcherAttesterAdded` event since the proxy
deployment: 0xe9c3…18F1BE (watcher 1).

```
Chain 137, block 99280544 (latest - 32 confirmations), proxy 0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1
Implementation (EIP-1967 slot) = ROLLBACK TARGET: 0xaC3781838d7c1304329768E95D4F9FA5BeC18E7B — code: v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)
Registry version (answers the v2 views): v1
Raw v2 slots 23-26 set: none
WARNING: no slot-22 scan (set RECORDS_FROM_BLOCK or PROBE_FROM_BLOCK to the proxy deployment block): verify cannot tell the record of an older UID the window replaces; required on a v2 proxy and before a re-upgrade.
Watchers 1, projects 25
Pending registry owner: 0x0000000000000000000000000000000000000000 (0x0 = none; a pending proposal survives the upgrade)
Snapshot written (file kept by the owner)
```

### Step 3 — dry run output

```
Mode            : fork of chain 137 (in memory)
Registry proxy  : 0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1
Resolver / EAS  : 0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D / 0x5E634ef5355f45A855d02D66eCD687b1502AF790
Schema UID      : 0xb9c136082a935b39c6e276ea137ac489bdc090aac17a116347c7ea90442ef7e0
Owner           : 0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9
Implementation  : 0xaC3781838d7c1304329768E95D4F9FA5BeC18E7B (current)
New impl        : 0x3DAA769911204a87A2746B9b6cDf811ADc151704 (given)
Code check      : runtime code matches contracts/EnergyRegistry.sol (immutables and metadata hash masked)

=== Transaction for the proxy owner (EOA or Safe) ===
{
  "chainId": "137",
  "to": "0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1",
  "value": "0",
  "data": "0x4f1ef2860000000000000000000000003daa769911204a87a2746b9b6cdf811adc15170400000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000",
  "operation": 0
}
Function        : upgradeToAndCall(address newImplementation, bytes data) with data = 0x
Selector        : 0x4f1ef286

Registry version before the upgrade (answers the v2 views): v1
Pre-upgrade attestation (simulation, under v1): project 26 [1797616800, 1797620400) 1000 Wh, uid 0x5569acc72d458b828b293f132d2163f9ab22f1a8862345f435b7df86467defb6
Raw v2 slots 23-26 set before the upgrade: none
Simulated upgrade: status 1, gas 37920

=== Post-upgrade checks (simulation) ===
  [ok] implementation slot = new implementation
  [ok] proxy emitted Upgraded(newImplementation) once
  [ok] owner unchanged
  [ok] all watcher/project/energy-type views unchanged (incl. pendingOwner, energy type admin; watcher/project IDs 1-200)
  [ok] isAuthorizedResolver(resolver) = true
  [ok] pre-upgrade attestation: getAttestedPeriodUID(project, from, to) = uid
  [ok] pre-upgrade attestation: getAttestationRecord(uid) = (0, 0) (a v1 unit has no record), as slot 22 held before the upgrade ((0, 0); now (0, 0))
  [ok] getProjectContext(p) matches getProject(p) for project IDs 1-26
  [ok] isWatcherSuspended(w) / getPendingWatcherOwner(w) = slots 23-24 before the upgrade (false / 0x0 unless set) for watcher IDs 1-2
  [ok] getPendingEnergyTypeAdmin() = slot 25 before the upgrade (0x0000000000000000000000000000000000000000; found 0x0000000000000000000000000000000000000000)
  [ok] getPendingProjectTransfer(p) = slot 26 before the upgrade (none unless set) for project IDs 1-26
  [ok] hasAttestationRecord(0x0) = false
  [ok] UPGRADE_INTERFACE_VERSION() = 5.0.0
  [ok] e2e: new attestation through EAS stores its record (to, 2000 Wh)
  [ok] e2e: replacing the pre-upgrade attestation through EAS re-points the period and stores (to, 1500 Wh)
  [ok] e2e: getReplacementUID(pre-upgrade uid) = replacement uid
  [ok] e2e: project total = 1500 + 2000 Wh
  [ok] e2e: project chain tip = end of the new attestation

Nothing was signed or broadcast. Send the transaction above from the owner (e.g. Safe Transaction Builder).
```

### Step 6 — verify output (first RPC)

```
Chain 137: snapshot block 99280544 (v1) -> verify block 99280898 (latest - 32 confirmations), 1 registry logs replayed (1 applied)
  [ok] every registry event in blocks 99280545-99280898 applied (1 events)
  [ok] every snapshot value equals the snapshot plus those events, field by field (0 mismatches)
  [ok] implementation changed (was 0xaC3781838d7c1304329768E95D4F9FA5BeC18E7B, now 0x3DAA769911204a87A2746B9b6cDf811ADc151704)
  [ok] implementation = NEW_IMPLEMENTATION 0x3DAA769911204a87A2746B9b6cDf811ADc151704
  [ok] exactly one Upgraded event after the snapshot block, announcing 0x3DAA769911204a87A2746B9b6cDf811ADc151704 (found 1: 0x3DAA769911204a87A2746B9b6cDf811ADc151704)
  [ok] no Initialized event after the snapshot block (no initializer runs; found 0)
  [ok] isAuthorizedResolver(0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D) = true at the upgrade block 99280876
  [ok] UPGRADE_INTERFACE_VERSION() = 5.0.0
  [ok] getPendingEnergyTypeAdmin() = 0x0000000000000000000000000000000000000000 (the snapshot's raw slot 25 plus the v2 events since the snapshot; found 0x0000000000000000000000000000000000000000)
  [ok] hasAttestationRecord(0x0) = false
  [ok] isWatcherSuspended / getPendingWatcherOwner match the snapshot's raw slots 23-24 plus the v2 events since the snapshot for every watcher (false / 0x0 otherwise)
  [ok] getProjectContext(p) matches getProject(p) for every project
  [ok] getPendingProjectTransfer matches the snapshot's raw slot 26 plus the v2 events since the snapshot for every project (none otherwise)
  [ok] getReplacementUID(oldUid) = newUid for the 0 EnergyReplaced event(s) since the snapshot
  [ok] getAttestedPeriodStartUID = the last UID the events put at each of the 0 period start(s) written since the snapshot
  [ok] getAttestedPeriodUID(p, from, to) = that UID for each of those period start(s) (v1 units: legacy period map)
  [ok] getAttestationRecord(uid) = (toTimestamp, energyWh) of the event for the 0 attestation(s) since the upgrade
  [ok] hasAttestationRecord(uid) = false for the 0 UID(s) of the window that v2 never recorded (introduced before the upgrade, or replaced without being introduced after it)
  [ok] getReplacementUID(uid) = 0x0 for the 0 UID(s) introduced in the window and not replaced in it
  [ok] implementation code is v2 (contracts/EnergyRegistry.sol of this commit) (found: v2 (contracts/EnergyRegistry.sol of this commit))
```

### Second-RPC cross-check

The free second endpoints (drpc, publicnode) cannot run the full verify (block-range and archive limits). Cross-checked instead on `https://polygon.drpc.org` and `https://polygon-bor-rpc.publicnode.com`, as section 3 allows:

```
EIP-1967 implementation slot = 0x3daa769911204a87a2746b9b6cdf811adc151704 (both)
owner() = 0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9 (both)
getPendingEnergyTypeAdmin() (v2-only view) answers = 0x0000000000000000000000000000000000000000 (both)
Upgraded(0x3DAA769911204a87A2746B9b6cDf811ADc151704) in tx 0x493d9c80…c6cf, block 99280876 (cast send receipt)
```

### Notes

- RPCs: snapshot, dry run and step 6 on `https://polygon.gateway.tenderly.co` (publicnode refuses older-block reads without a token; the deploy's receipt poll also hit that 403 after the transaction was sent).
- Celo and Polygon were upgraded right after Amoy, the same day, without a soak (owner's decision, 2026-12-18), and
  before subgraph v0.0.6 was deployed: the running v1 subgraph ignores the v2-only events until v0.0.6, which
  reindexes from the start block, replaces it (section 7).
