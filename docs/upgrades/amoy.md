# EnergyRegistry upgrade record — amoy

## v1 -> v2 (`registry-v2.0.0`)

| Field | Value |
| --- | --- |
| Network (chain id) | amoy (80002) |
| Registry proxy | `0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39` |
| Source tag / commit | `registry-v2.0.0` contract source; deployed from `main` `b29fe4a052b371e43f3b84b28560be3badf65587` (only `hardhat.config.ts` Amoy RPC/fee settings differ from the tag, #9 and #10; the dry run and verify confirm the runtime code equals `contracts/EnergyRegistry.sol`) |
| Previous implementation (rollback target, snapshot `meta.implementation`) | `0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB` |
| Previous implementation code (snapshot `meta.implementationCode`) | `v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)` |
| Snapshot block (`meta.blockNumber`) | 55801792 |
| Snapshot file SHA-256 (`shasum -a 256 <file>`; file kept by the owner) | `f8ff053436ab0d2972d0adf0bbdd8832d994e6a8351abcd183c6c4547fcd7725` |
| Snapshot `meta.registryVersion` / raw slots 23–26 set | `v1` / none |
| Slot-22 scan (`storage.recordsFromBlock` / UIDs / with a record) | `n/a` (first upgrade of a v1 proxy; the public RPC keeps no state for older blocks) |
| New implementation address (step 2) | `0xFF4D2d15f82330B2f9c41C7CDBa622036d101240` |
| Implementation deploy tx (step 2) | `0x9ef90e08a508bb10d5003c7e7d67c1deef9ba84e338f43d94f8a44c0c0d558b9` (block 55801792, gas 4125854) |
| Explorer verification of the implementation | [PolygonScan](https://amoy.polygonscan.com/address/0xFF4D2d15f82330B2f9c41C7CDBa622036d101240#code), [Sourcify](https://sourcify.dev/server/repo-ui/80002/0xFF4D2d15f82330B2f9c41C7CDBa622036d101240) (`--contract contracts/EnergyRegistry.sol:EnergyRegistry`) |
| Upgrade tx (step 5) | `0xfd9963313f280e403d0a52b424b98a4c2217080ebdeace92b661d26f48584a4a` |
| Upgrade block (step 5) | 55802134 |
| Sent by (owner EOA or Safe) | `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9` (EOA owner) |
| First regular attestation under v2 (UID, tx) | `0x5c8877e6a677b84885376a108907bad75e44389b106acb5cd3bb4037735fd939`, `0xd59292dc85ecf91e6b2c035cf99380f116a6d61c0ed50edf9071b2d84ca13916` |
| `deployment-addresses.json` `registryImpl` updated in commit | this commit |

### Step 0 — authorized resolvers and inverted units

```
ResolverAuthorized events of the proxy, blocks 35894534-55796687: 1
  block 35894537: 0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3 (the network's deployed EnergyAttestationResolver)
Inverted units: none possible (only the deployed resolver was ever authorized)
```

### Step 1 — snapshot output

Run with `PROBE_ADDRESSES` = the 4 addresses named by every `AttesterAdded` / `WatcherAttesterAdded` event since the
proxy deployment (0x627D…A90D, 0x67bc…67A4, 0x7eB6…0828, 0x9528…a2BD).

```
Chain 80002, block 55801792 (latest - 32 confirmations), proxy 0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39
Implementation (EIP-1967 slot) = ROLLBACK TARGET: 0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB — code: v1 baseline (contracts/test/EnergyRegistryV1.sol, main e7f77d0)
Registry version (answers the v2 views): v1
Raw v2 slots 23-26 set: none
WARNING: no slot-22 scan (set RECORDS_FROM_BLOCK or PROBE_FROM_BLOCK to the proxy deployment block): verify cannot tell the record of an older UID the window replaces; required on a v2 proxy and before a re-upgrade.
Watchers 5, projects 15
Pending registry owner: 0x0000000000000000000000000000000000000000 (0x0 = none; a pending proposal survives the upgrade)
Snapshot written to registry-snapshot (kept by the owner)
```

### Step 3 — dry run output

```
Mode            : fork of chain 80002 (in memory)
Registry proxy  : 0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39
Resolver / EAS  : 0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3 / 0xb101275a60d8bfb14529C421899aD7CA1Ae5B5Fc
Schema UID      : 0x4673141c77c3d54962edf6ef7f25a0c62656f9bd08138b4c4f9561413c235435
Owner           : 0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9
Implementation  : 0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB (current)
New impl        : 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240 (given)
Code check      : runtime code matches contracts/EnergyRegistry.sol (immutables and metadata hash masked)

=== Transaction for the proxy owner (EOA or Safe) ===
{
  "chainId": "80002",
  "to": "0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39",
  "value": "0",
  "data": "0x4f1ef286000000000000000000000000ff4d2d15f82330b2f9c41c7cdba622036d10124000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000",
  "operation": 0
}
Function        : upgradeToAndCall(address newImplementation, bytes data) with data = 0x
Selector        : 0x4f1ef286

Registry version before the upgrade (answers the v2 views): v1
Pre-upgrade attestation (simulation, under v1): project 16 [1797616800, 1797620400) 1000 Wh, uid 0xe39b0f2f8100e617dc3b7fe5a23e98d1fb088fff642affcc92b6ab52d2056430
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
  [ok] getProjectContext(p) matches getProject(p) for project IDs 1-16
  [ok] isWatcherSuspended(w) / getPendingWatcherOwner(w) = slots 23-24 before the upgrade (false / 0x0 unless set) for watcher IDs 1-6
  [ok] getPendingEnergyTypeAdmin() = slot 25 before the upgrade (0x0000000000000000000000000000000000000000; found 0x0000000000000000000000000000000000000000)
  [ok] getPendingProjectTransfer(p) = slot 26 before the upgrade (none unless set) for project IDs 1-16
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
Chain 80002: snapshot block 55801792 (v1) -> verify block 55802144 (latest - 32 confirmations), 1 registry logs replayed (1 applied)
  [ok] every registry event in blocks 55801793-55802144 applied (1 events)
  [ok] every snapshot value equals the snapshot plus those events, field by field (0 mismatches)
  [ok] implementation changed (was 0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB, now 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240)
  [ok] implementation = NEW_IMPLEMENTATION 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240
  [ok] exactly one Upgraded event after the snapshot block, announcing 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240 (found 1: 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240)
  [ok] no Initialized event after the snapshot block (no initializer runs; found 0)
  [ok] isAuthorizedResolver(0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3) = true at the upgrade block 55802134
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

`MODE=verify` against `https://80002.rpc.thirdweb.com` with the same snapshot file:

```
Chain 80002: snapshot block 55801792 (v1) -> verify block 55802422 (latest - 32 confirmations), 1 registry logs replayed (1 applied)
  [ok] every registry event in blocks 55801793-55802422 applied (1 events)
  [ok] every snapshot value equals the snapshot plus those events, field by field (0 mismatches)
  [ok] implementation changed (was 0x1e951f46F74cce1fA0b14ca0FbDB039d944469fB, now 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240)
  [ok] implementation = NEW_IMPLEMENTATION 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240
  [ok] exactly one Upgraded event after the snapshot block, announcing 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240 (found 1: 0xFF4D2d15f82330B2f9c41C7CDBa622036d101240)
  [ok] no Initialized event after the snapshot block (no initializer runs; found 0)
  [ok] isAuthorizedResolver(0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3) = true at the upgrade block 55802134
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

### Notes

- RPCs: snapshot and step 6 on `https://polygon-amoy-bor-rpc.publicnode.com`; dry run on
  `https://polygon-amoy.gateway.tenderly.co` (publicnode answers 403 to the fork's requests); cross-check on thirdweb
  (Tenderly rate-limited the full verify).
- The first deploy attempt stalled at nonce 26 under the old fixed 30 gwei Amoy gas price (#10); it was cancelled with
  a 0-value self-transfer before the deploy above.
- First v2 attestation: project 11 (test project), 1 h, 0 Wh, signed by watcher-1 attester
  `0x67bc7C71C62f74c9E396C372b6cd90E196B567A4`; `getAttestationRecord` = (1797616800, 0),
  `hasAttestationRecord` = true, `getAttestedPeriodUID(11, 1797613200, 1797616800)` = its UID.
- Soak before the next network: none (owner's decision, 2026-12-18).
