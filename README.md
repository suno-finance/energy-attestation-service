# Energy Attestation Service

[![CI](https://img.shields.io/github/actions/workflow/status/Suno-Finance/energy-attestation-service/ci.yml?label=CI)](https://github.com/Suno-Finance/energy-attestation-service/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Solidity](https://img.shields.io/badge/solidity-0.8.28-blue)](https://docs.soliditylang.org)
[![Network: Celo](https://img.shields.io/badge/network-Celo-brightgreen)](https://celo.org)
[![Network: Polygon](https://img.shields.io/badge/network-Polygon-purple)](https://polygon.technology)
[![Built on EAS](https://img.shields.io/badge/built%20on-EAS-orange)](https://attest.org)
[![OpenZeppelin](https://img.shields.io/badge/security-OpenZeppelin-blue)](https://openzeppelin.com/contracts/)

An on-chain public good for transparent energy reporting, built on the [Ethereum Attestation Service (EAS)](https://attest.org). Any energy project can attest production or consumption data publicly and permanently on-chain, creating a verifiable record that anyone can audit.

Project site: [attest.energy](https://attest.energy/)

With the goal of becoming an open standard for on-chain energy reporting.

---

## Table of Contents

- **Core concepts**
  - [What is EAS?](#what-is-eas)
  - [Terminology Legend](#terminology-legend)
  - [Schema](#schema)
    - [Energy Type Registry](#energy-type-registry)
    - [Project Types](#project-types)
    - [Attestation Metadata URI](#attestation-metadata-uri)
  - [Sequential Attestation Model](#sequential-attestation-model)
  - [Corrections via Replacement](#corrections-via-replacement)
  - [No Direct Revocation](#no-direct-revocation)
- **Protocol architecture**
  - [Multi-Tenant Architecture](#multi-tenant-architecture)
  - [Project Metadata Standard](#project-metadata-standard)
  - [Contract Architecture](#contract-architecture)
  - [On-Chain Query Reference](#on-chain-query-reference)
  - [Events Reference](#events-reference)
  - [Custom Errors Reference](#custom-errors-reference)
  - [Common Error Scenarios](#common-error-scenarios)
  - [Upgrade & Migration Guide](#upgrade--migration-guide)
  - [Supported Networks](#supported-networks)
- **Subgraph**
  - [Subgraph](#subgraph)
- **Operations**
  - [Scripts Reference](#scripts-reference)
  - [Prerequisites](#prerequisites)
  - [Setup](#setup)
  - [Deployment Guide (operators)](#deployment-guide-operators)
  - [Using an existing deployment (watchers & testers)](#using-an-existing-deployment-watchers--testers)
  - [Linting](#linting)
  - [Running Tests](#running-tests)
- **Security**
  - [Security: Watcher Ownership](#security-watcher-ownership)
  - [Security Notes](#security-notes)

---

## Terminology Legend

**Critical terms used consistently throughout this document:**


| Term                  | Definition                                                                         | Code Format                        | JSON Format                      |
| --------------------- | ---------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------- |
| **Period**            | Half-open time range `[fromTimestamp, toTimestamp)` in Unix seconds (UTC); `toTimestamp` is exclusive | `(fromTimestamp, toTimestamp)`     | `from_timestamp`, `to_timestamp` |
| **Attestation**       | A signed energy report stored on-chain via EAS, containing readings for a period   | Noun (singular/plural)             | Entity in JSON reports           |
| **Reporting period**  | The time range covered by readings (equivalent to "period")                        | Used interchangeably with "period" | —                                |
| **Energy**            | Watt-hours (Wh) accumulated over a period                                          | `uint256 energyWh`                 | `readings[]` (array)             |
| **Power**             | Instantaneous rate (W, kW, kWp) — different from energy                            | Not on-chain                       | In project metadata only         |
| **Readings**          | Array of per-interval energy values in Wh                                          | `uint256[] readings`               | `readings` array in JSON         |
| **Reading interval**  | Time between consecutive readings (in minutes)                                     | `readingIntervalMinutes`           | `reading_interval`               |
| **Collection method** | How data was gathered: `"manual"`, `"iot"`, `"estimated"`                          | `method` field                     | `method` field                   |
| **Metadata URI**      | Off-chain JSON document with proof/audit context                                   | `metadataURI` (camelCase)          | `metadata_uri` (snake_case)      |
| **Replacement**       | Correcting an attestation by submitting new data with `refUID` pointing to old UID | Via `refUID`                       | `ref_uid` in JSON                |
| **Chain/Chain tip**   | Sequence of gapless attestations; chain tip = `toTimestamp` of the last one        | `getProjectLastTimestamp()`        | —                                |


> **Code vs JSON convention**: Solidity and TypeScript use camelCase (`fromTimestamp`, `metadataURI`). JSON reports from off-chain systems use snake_case (`from_timestamp`, `metadata_uri`). Scripts automatically convert between them.

---

## What is EAS?

[Ethereum Attestation Service (EAS)](https://attest.org/)

The Ethereum Attestation Service is a permissionless protocol for making and verifying on-chain statements ("attestations") about anything. An attestation is a signed, structured piece of data stored on-chain, linked to a **schema** that defines its fields.

Key components used in this project:

- **SchemaRegistry** — registers the data structure that all energy attestations follow
- **EAS** — accepts attestation submissions and routes them through a **resolver** contract for validation
- **SchemaResolver** — a custom contract (this repo) that EAS calls on every attest/revoke, where business logic lives

This means EAS handles storage, indexing, and revocation — and this contract handles *who* can attest and *what data* is valid.

---

## Schema

```
uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI
```


| Field                    | Type        | Description                                                               |
| ------------------------ | ----------- | ------------------------------------------------------------------------- |
| `projectId`              | `uint64`    | ID of the registered energy project                                       |
| `readingCount`           | `uint32`    | Number of interval readings in this report (must equal `readings.length`) |
| `readingIntervalMinutes` | `uint32`    | Interval length in **minutes** between readings                           |
| `readings`               | `uint256[]` | Per-interval energy in **Wh** (array length must equal `readingCount`)    |
| `fromTimestamp`          | `uint64`    | Start of the reporting period (Unix seconds, UTC, inclusive)              |
| `method`                 | `string`    | Collection method: `"manual"`, `"iot"`, `"estimated"`, etc.               |
| `metadataURI`            | `string`    | Optional URI pointing to supporting evidence (pass `""` for none)         |


> **Note**: `energyType` is no longer a per-attestation field. It is set **once at project registration** and stored on the project. The registry reads it from the project's storage on every attestation (`recordAttestation` takes no energy type) and emits it in `EnergyAttested` — attesters never need to re-declare it.

The resolver derives:

- `toTimestamp = fromTimestamp + readingCount * readingIntervalMinutes * 60` (exclusive end of the period)
- `energyWh = sum(readings)` (may be `0` for maintenance/offline periods). The sum is checked: if it overflows `uint256` the attestation reverts with `Panic(0x11)`. The registry stores it per attestation as a `uint192` and rejects a value above `type(uint192).max` with `EnergyValueTooLarge(energyWh)`; this bound applies to each attestation's own `energyWh`, not to the accumulators, which are `uint256` (checked arithmetic)
- Reading `i` covers `[fromTimestamp + i·interval, fromTimestamp + (i+1)·interval)` with `interval = readingIntervalMinutes · 60 = (toTimestamp − fromTimestamp) / readingCount`

Each reading is stored as **watt-hours (Wh)** as a `uint256` integer to avoid floating-point precision issues on-chain.


| Conversion               | Example      |
| ------------------------ | ------------ |
| 1 kWh = 1,000 Wh         | `1000`       |
| 1 MWh = 1,000,000 Wh     | `1000000`    |
| 1 GWh = 1,000,000,000 Wh | `1000000000` |


> **Wh vs W vs kW**: The schema reports **energy** (Wh — watt-hours, accumulated over a period). Do not confuse this with **power** (W or kW — the instantaneous rate of generation). A 100 kW solar installation running for one hour produces 100,000 Wh (100 kWh). Project metadata can separately describe installed power capacity (kW), but all on-chain attestation data is always in Wh.

### Energy Type Registry

The `energyType` is stored on the **project** (set once at registration, never changes). It serves a dual purpose: it identifies the generation source and determines whether the project is a generator or consumer.

**Reserved value: `0` = consumer.** Any project registered with `energyType = 0` is treated as a consumer — its attestations flow into the consumed accumulator. All other IDs must be registered in the on-chain energy type registry and indicate a generator project.


| ID  | Name                 | Notes                                                 |
| --- | -------------------- | ----------------------------------------------------- |
| 0   | `consumer`           | Reserved — consumption project (no generation source) |
| 1   | `solar_pv`           | Photovoltaic solar                                    |
| 2   | `wind_onshore`       | Land-based wind turbines                              |
| 3   | `wind_offshore`      | Offshore wind turbines                                |
| 4   | `hydro`              | Hydroelectric (run-of-river or reservoir)             |
| 5   | `biomass`            | Biomass combustion or biogas                          |
| 6   | `geothermal`         | Geothermal heat or steam                              |
| 7   | `ocean_tidal`        | Tidal or wave energy                                  |
| 8   | `nuclear`            | Nuclear fission                                       |
| 9   | `natural_gas`        | Natural gas combustion                                |
| 10  | `coal`               | Coal combustion                                       |
| 11  | `oil`                | Oil/diesel combustion                                 |
| 12  | `storage_discharge`  | Battery or other storage system discharge             |
| 13  | `hydrogen_fuel_cell` | Hydrogen fuel cell                                    |


IDs 1–13 are pre-registered by `initialize()`. A dedicated **energy type admin** role (set to the initial owner in `initialize()`, transferable in two steps) can add or remove types without redeployment.

- Add a type: `registry.registerEnergyType(id, name)` — energy type admin only. `id` must be 1–255 (`0` reverts with `InvalidEnergyType(0)`) and not currently registered (reverts with `EnergyTypeAlreadyRegistered(id)`; remove it first to rename). **Warning:** projects store only the numeric `energyType`, so removing an id and registering it again under a different meaning silently changes what every existing project of that id means. Only re-register an id to fix its spelling (e.g. `h2_fuel_cell` for `hydrogen_fuel_cell`); never reuse an id for a different energy source — register a new id instead. The name is not validated (any string, including empty); `getEnergyTypeName` returns `""` both for an empty name and for an unregistered id, so test registration with `isEnergyTypeRegistered`
- Remove a type: `registry.removeEnergyType(id)` — energy type admin only. New projects can no longer use it; existing projects of that type keep it and keep attesting
- Transfer the admin role: `registry.transferEnergyTypeAdmin(newAdmin)` (current admin; proposes, rejects `address(0)`), then `registry.acceptEnergyTypeAdmin()` from `newAdmin`. A new proposal overwrites the pending one; `getPendingEnergyTypeAdmin()` shows it

### Project Types

A project's category is determined by its `energyType`, set **once at registration** and permanent:

- `energyType = 0` → **consumer** — energy consumed by this project (operational load, carbon accounting, etc.)
- `energyType = 1–255` (registered at the time of project registration) → **generator** — energy produced by this project; the ID specifies the generation source (solar, wind, hydro, etc.)

`getProjectType(projectId)` returns the conventional 0/1 flag (`0` = generator, `1` = consumer) derived from `energyType` (an unknown project ID also returns `1`, since its stored `energyType` reads as `0`). `getProjectEnergyType(projectId)` returns the raw stored value; `getProjectContext(projectId)` returns `(registered, watcherId, energyType)` in one call.

This prevents misclassification: a solar farm is registered with `energyType = 1` and will only ever accumulate generated energy — its attesters cannot accidentally submit consumption readings.

The registry maintains **separate accumulators** for each direction:

- `getTotalGeneratedEnergy(projectId)` / `getTotalGeneratedEnergyByWatcher(watcherId)`
- `getTotalConsumedEnergy(projectId)` / `getTotalConsumedEnergyByWatcher(watcherId)`

Replacements update the correct accumulator automatically, derived from the project's `energyType`.

### Attestation Metadata URI

The `metadataURI` field is **optional** (pass `""` to omit). When populated, it points to a JSON document with any supporting evidence or context for that specific attestation — audit reports, raw IoT readings, certifications, or anything else the attester wants to anchor on-chain.

This makes the schema forward-compatible: future use cases can attach richer data without changing the schema or creating a new schema UID.

**Recommended format** (all fields optional):

```json
{
  "proof": "ipfs://QmAuditReportHash",
  "certifier": "0xAuditorWalletAddress",
  "device_id": "sensor-42",
  "notes": "Monthly aggregate for March 2026. Raw readings available at proof URI."
}
```


| Field       | Description                                                        |
| ----------- | ------------------------------------------------------------------ |
| `proof`     | URI to the primary evidence document (PDF, CSV, JSON)              |
| `certifier` | Address or identifier of the third-party that verified the reading |
| `device_id` | IoT device or meter identifier                                     |
| `notes`     | Free-text context for the attester                                 |


Add any custom fields your use case requires — indexers that don't recognise them will ignore them.

**URI conventions:**

- Use `ipfs://Qm...` for immutable evidence snapshots (audit PDFs, signed meter exports)
- Use `https://...` for live endpoints (dashboards, APIs)

**Example — attaching an audit PDF:**

```typescript
const metadataURI = "ipfs://QmXyZ..."; // IPFS CID of the uploaded PDF

const data = AbiCoder.defaultAbiCoder().encode(
  ["uint64", "uint32", "uint32", "uint256[]", "uint64", "string", "string"],
  [projectId, readingCount, readingIntervalMinutes, readings, fromTimestamp, "manual", metadataURI]
);
```

Batch reporting is supported via EAS's `multiAttest()` — useful for submitting several consecutive periods (each with its own readings) in a single transaction; they are processed in order, so each must start where the previous one ended.

---

## Sequential Attestation Model

Attestations for each project form a **gapless, sequential chain**: the `toTimestamp` of attestation N must equal the `fromTimestamp` of attestation N+1. This is enforced on-chain with O(1) cost via a single mapping -- no overlap scans required.

- The **first attestation** for a project can start at any timestamp and establishes the chain's starting point.
- Every subsequent attestation must start exactly where the previous one ended.
- Call `getProjectLastTimestamp(projectId)` to determine where the next attestation must begin. Returns `0` if the project has no attestations yet.
- Neither contract compares timestamps with the block time: the first `fromTimestamp` may be any `uint64`, including `0` or a time in the future. `0` never collides with the "no attestations" value of `getProjectLastTimestamp` for units written by registry v2 or through the deployed resolver: that view returns the last `toTimestamp`, and both reject `toTimestamp <= fromTimestamp`. Registry v1 itself did not check it, so only a v1 unit written by a directly authorized resolver could end at `0` (see [legacy units with an empty or inverted period](docs/UPGRADE-v2.md#legacy-inverted-periods)); then the chain tip would read as "no attestations".

**Disclaimer:** The first attestation should represent the oldest available data for the project. There is no mechanism to retroactively fill gaps before the first attestation's `fromTimestamp`.

### How the Chain Works

After the first attestation, the contract enforces strict continuity:

- **First attestation**: Can start at any timestamp (establishes the chain origin)
- **Subsequent attestations**: Must start exactly at the previous attestation's `toTimestamp`

**Example flow:**

1. Attest period **1000–2000** → chain tip is now `2000`
2. Next attestation **must** start at `2000` → can be `2000–3000`, `2000–4000`, etc.
3. If you submit starting at **1500** (gap backward) → reverts with `NonSequentialAttestation(projectId, 2000, 1500)`
4. If you submit starting at **2100** (gap forward) → reverts with `NonSequentialAttestation(projectId, 2000, 2100)`
5. If you submit starting at **2000** → succeeds, chain extends

This is **O(1) enforcement**: the contract checks one value (`getProjectLastTimestamp`) per attestation, not scanning all prior periods.

---

## Corrections via Replacement

To correct a previously submitted attestation, submit a new EAS attestation with `refUID` set to the UID of the attestation being replaced.

**Rules:**

- The replacement must cover the **exact same time period** -- same `fromTimestamp` and same derived `toTimestamp`. The resolver compares only those two values, so `readingCount` and `readingIntervalMinutes` may change too as long as the derived `toTimestamp` is equal (e.g. 24 readings × 60 min → 1,440 readings × 1 min); readings, method and metadataURI can change freely.
- The new attestation uses the **current** schema UID (the one whose resolver is the deployed resolver). The `refUID` attestation may come from any schema whose data has the same 7-field layout (e.g. an older resolver's schema, see [Type 2](#type-2--resolver-upgrade-new-validation-logic-or-schema-change)): the resolver only decodes its data, and the registry requires it to be the current attestation of exactly that period.
- Any currently-authorized attester for the project can perform the replacement (not restricted to the original attester).
- After the replacement is recorded, the old EAS attestation **can be revoked** by calling `EAS.revoke()` on it — the resolver allows this only for attestations that have already been replaced. The SDK's `overwriteAttestation()` handles this automatically (two transactions: replace, then revoke). On EAS explorer the old attestation will appear as revoked. EAS lets only the attestation's original attester revoke it (`AccessDenied()` otherwise): when a different authorized attester made the replacement, its revoke transaction reverts, the replacement stands, and the old attestation stays unrevoked on EAS (it is still superseded in the registry) until its original attester revokes it.
- Use `getReplacementUID(uid)` to follow the replacement chain: it returns the new UID if the attestation was replaced, or `bytes32(0)` if it is still current.
- The project must still be registered (a deregistered project cannot be corrected). Replacements stay allowed while the project's watcher is [suspended](#watcher-suspension), so a suspended watcher can correct its data.
- EAS request fields, for new attestations and replacements alike: the resolver ignores `recipient` and `expirationTime` (EAS itself rejects an `expirationTime` in the past with `InvalidExpirationTime()`); `value` must be `0` (the resolver is not payable: EAS reverts with `NotPayable()`). The deployed schemas are registered with `revocable = true`; a request with `revocable: false` is accepted, but that attestation can then never be revoked on EAS (`Irrevocable()`), not even after it is replaced. `attestByDelegation` works: the attester checked against the whitelist is the delegated signer that EAS records as `attester`.

**Example flow:**

```typescript
const correctedData = AbiCoder.defaultAbiCoder().encode(
  ["uint64", "uint32", "uint32", "uint256[]", "uint64", "string", "string"],
  [projectId, readingCount, readingIntervalMinutes, correctedReadings, fromTimestamp, "manual", metadataURI]
);

await eas.attest({
  schema: schemaUID,
  data: {
    recipient: ethers.ZeroAddress,
    expirationTime: NO_EXPIRATION_TIME,
    revocable: true,
    refUID: oldAttestationUid, // the UID being replaced
    data: correctedData,
    value: 0,
  },
});
```

### Replacement Chain Behavior

- **Chain tip unchanged** — Replacing any attestation in the chain does not change `getProjectLastTimestamp()`
  - Example: Project has 3 attestations: A (1000–2000), B (2000–3000), C (3000–4000). If you replace B with B', the chain tip stays at 4000. Future attestations must still start at 4000.
- **Follow the replacement trail** — Use `getReplacementUID(oldUid)` to track corrections:
  - Returns new UID if the attestation was replaced, `bytes32(0)` if current
  - Allows auditors to trace the full history: A → B → C (where C supersedes B in the data, but both exist on EAS)
- **Cannot replace an already-replaced attestation** — If you replaced attestation X with Y, you cannot later submit a replacement for X; submit a new replacement for Y instead
  - Reverts with `AttestationAlreadyReplaced(uid)` if you try to replace twice
- **Authorization is permissionless within the attester whitelist** — The IoT device that originally attested can be replaced by a manual backup attester
  - Any wallet authorized for that project (via `isProjectAttester` or `isWatcherAttester`) can submit a replacement
  - Useful for handling sensor failures or data corrections from different sources

### Accumulator Adjustment in Replacement

Replacements **atomically adjust the correct accumulator** (based on project type: generator vs. consumer):


| Scenario                   | Example                                                     | Result                                                                 |
| -------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| Increase energy            | Replace 5,000 Wh with 7,000 Wh                              | Accumulator += 2,000 Wh                                                |
| Decrease energy            | Replace 5,000 Wh with 3,000 Wh                              | Accumulator -= 2,000 Wh                                                |
| Zero reading (maintenance) | Replace 5,000 Wh with 0 Wh                                  | Accumulator -= 5,000 Wh (valid: represents offline/maintenance period) |
| Different project          | Replacement data names a different `projectId` than the attestation in `refUID` | Reverts: `ReplacementProjectMismatch()` (resolver)        |


All adjustments are **atomic** in a single transaction — old value subtracted, new value added, no intermediate state.

**Which old value is subtracted.** Since registry v2 every recorded attestation has a per-UID record (`getAttestationRecord(uid)` → `(toTimestamp, energyWh)`), and a replacement subtracts the **stored** `energyWh` of the replaced attestation. Attestations recorded before the v2 upgrade have no record; for those the registry subtracts the `oldEnergyWh` supplied by the resolver (the sum of the old attestation's readings, read from EAS). `EnergyReplaced.oldEnergyWh` is always the value actually subtracted.

---

## No Direct Revocation

`EAS.revoke()` is **blocked** at the resolver level for active attestations -- any attempt to directly revoke a current attestation will revert with `DirectRevocationBlocked`. The only way to correct data is the replacement mechanism described above.

**Exception:** once an attestation has been replaced (i.e. `getReplacementUID(uid) != bytes32(0)`), it **can** be revoked on EAS. The SDK's `overwriteAttestation()` does this automatically after recording the replacement, so the old attestation appears as revoked on EAS explorer while the full replacement chain remains traceable via the registry.

---

## Multi-Tenant Architecture

The contract is fully permissionless and multi-tenant. There is no central gatekeeper — any watcher can join and operate independently.

### How it works

**1. Watchers self-register**

Any wallet can call `registerWatcher(string name) returns (uint64 watcherId)` and become a watcher owner. No approval needed, and names are not unique (identify watchers by id and owner, not by name). Watcher and project names are not validated: any string, including empty. IDs are sequential from 1. The caller's wallet stays the watcher owner until a two-step ownership transfer completes.

Exact signatures, return types, selectors, event topics and error selectors of both contracts: [docs/ABI.md](docs/ABI.md); full ABIs: `abi/EnergyRegistry.json`, `abi/EnergyAttestationResolver.json` (generated by `npm run export-abi`; a test fails if they drift from the compiled contracts).

**2. Watchers manage their own projects**

The watcher owner registers projects under their watcher via `registerProject(uint64 watcherId, string name, uint8 energyType) returns (uint64 projectId)`. Each project gets a sequential `projectId` (from 1) and is declared as either a **consumer** (`energyType = 0`) or a **generator** (`energyType = 1–N`, where the ID specifies the generation source type) at creation time — this cannot be changed later. Only the watcher owner can register, deregister (`deregisterProject(uint64 projectId)`), transfer or manage attesters for their own projects.

Deregistration is irreversible: there is no re-registration function and IDs are never reused. It changes no accumulator: the project's totals, its chain tip and its attesters stay in storage and the project stays in `getWatcherProjects`, so the watcher's totals keep including it. Afterwards attestations and replacements revert (`ProjectNotRegistered`: the resolver checks it first, and since v2 the registry's `recordAttestation` / `recordReplacement` enforce it too), and so do `setProjectMetadataURI`, `addAttester(s)`, `removeAttester(s)`, `proposeProjectTransfer`, `acceptProjectTransfer` and a second `deregisterProject` (`ProjectNotRegistered(projectId)`). A transfer proposal pending at deregistration stays readable and can still be cancelled (`cancelProjectTransfer`), but never accepted. Deregistration is allowed while the watcher is suspended.

**3. Attesters are whitelisted per project (or watcher-wide)**

Watcher owners decide who can attest:

- `addAttester(projectId, wallet)` — authorizes a wallet for a specific project only
- `addAttesters(projectId, wallets[])` — batch version; adds multiple attesters in one transaction. No maximum size (only the block gas limit); an empty array reverts with `EmptyAttesterArray()`, and the whole batch reverts if any wallet is already authorized, including a wallet listed twice in the same batch (`AttesterAlreadyAuthorized`). `removeAttesters` likewise reverts as a whole on any wallet not authorized, including a repeat (`AttesterNotAuthorized`)
- `removeAttester(projectId, wallet)` / `removeAttesters(projectId, wallets[])` — revoke per-project access
- `addWatcherAttester(watcherId, wallet)` — authorizes a wallet across all projects under the watcher
- `removeWatcherAttester(watcherId, wallet)` — revokes watcher-wide access

This covers the IoT failover case: add both the device wallet and a manual backup wallet. If the device fails, attest manually.

**4. Tenant isolation**

- An attester authorized by watcher A (per project of A, or watcher-wide on A) **cannot** attest to a project while it belongs to watcher B, unless B's owner authorizes it
- Watcher A's owner **cannot** call any management function on watcher B or on B's projects
- **Project transfer needs both owners (v2):** A's owner proposes (`proposeProjectTransfer`) and B's owner accepts (`acceptProjectTransfer`); nothing moves until B accepts, so A cannot push a project or its totals into B without B's consent. Once accepted, the project brings its totals (B's watcher totals grow) and its per-project attesters, which can then attest to that project under B. **The proposal does not fix the attester list:** A's owner can still add per-project attesters between the proposal and the accept, so B's owner must check the project's attesters (`isProjectAttester`, `AttesterAdded` events) right after accepting and remove unwanted ones. (v1's one-step `transferProject` needed only the source owner; it was removed in v2.) Proposing and accepting revert if either watcher is suspended
- The contract enforces this between watchers at the EVM level. It does **not** protect watchers from the registry owner: see the [trust model](#trust-model) below

**5. Energy accumulators**

The registry keeps four running totals (in Wh); each attestation updates the two that match its project's direction (the project total and its watcher's total):

- Per-project generated: `getTotalGeneratedEnergy(projectId)`
- Per-project consumed: `getTotalConsumedEnergy(projectId)`
- Per-watcher generated: `getTotalGeneratedEnergyByWatcher(watcherId)`
- Per-watcher consumed: `getTotalConsumedEnergyByWatcher(watcherId)`

Consumer project attestations never inflate generation totals, and vice versa. Replacements adjust the correct accumulator automatically. There is **no protocol-wide accumulator on-chain**: protocol-wide figures are computed by indexers such as the subgraph.

Invariants (checked `uint256` arithmetic, no saturation): a project's total = the sum of `energyWh` of its current (not replaced) attestations, as long as every legacy replacement's caller-supplied `oldEnergyWh` was the replaced attestation's real energy (always true for the deployed resolver); a watcher's total = the sum of the totals of the projects currently in `getWatcherProjects` (deregistered ones included; an accepted project transfer moves the project's totals). A replacement computes `total − oldEnergyWh + newEnergyWh`, so an `oldEnergyWh` larger than the total reverts with `Panic(0x11)` instead of going negative. Overflowing a `uint256` total is not reachable in practice (each attestation is at most `type(uint192).max`).

**6. No duplicate periods**

The registry prevents the same `(projectId, fromTimestamp, toTimestamp)` combination from being attested twice (`PeriodAlreadyAttested`) and, more strictly, any second attestation starting at an already used `fromTimestamp` (`PeriodStartAlreadyAttested`). To correct a period, use the [replacement mechanism](#corrections-via-replacement) -- submit a new attestation with `refUID` pointing to the original.

**7. Watcher ownership transfer**

Watcher owners hand off control in two steps: `transferWatcherOwnership(watcherId, newOwner)` proposes a new owner (`address(0)` is rejected; a new proposal overwrites the pending one) and `acceptWatcherOwnership(watcherId)`, called by `newOwner`, completes it. There is no cancel function: to withdraw a proposal, propose the current owner's own address (then the pending entry points to the owner, who can accept it or leave it; either way nobody else can take over). The energy type admin works the same way (`transferEnergyTypeAdmin` to itself). Until then the current owner keeps full control; `getPendingWatcherOwner(watcherId)` shows the proposal. Useful for key rotation or team changes, and it prevents handing a watcher to a mistyped address.

**8. Project transfer (two-step, v2)**

A registered project moves to another registered watcher in two steps, so the target watcher consents:

1. `proposeProjectTransfer(uint64 projectId, uint64 toWatcherId)` — called by the owner of the project's current (source) watcher. Emits `ProjectTransferProposed(projectId, fromWatcherId, toWatcherId, proposer)`. Nothing moves yet. A new proposal overwrites the pending one. `getPendingProjectTransfer(projectId)` returns `(toWatcherId, fromWatcherId, proposer)`, `(0, 0, 0x0)` if none.
2. `acceptProjectTransfer(uint64 projectId, uint64 expectedToWatcherId)` — called by the owner of the target watcher, naming the target it reviewed. Reverts `ProposalTargetMismatch(projectId, expectedToWatcherId, pendingToWatcherId)` if the source re-proposed to another watcher in the meantime. Moves the project and emits `ProjectTransferred(projectId, fromWatcherId, toWatcherId)`; clears the proposal. Per-project attesters are whatever the project has at that moment (see point 4): review them after accepting.

`cancelProjectTransfer(uint64 projectId)` — called by the current source watcher owner — withdraws a pending proposal (`ProjectTransferCancelled(projectId, fromWatcherId, toWatcherId)`); it is allowed while either watcher is suspended and on a deregistered project.

A proposal is bound to the state it was made in: accepting reverts with `StaleProjectTransfer(projectId)` if the project is no longer under the proposal's source watcher or that watcher's owner is no longer the proposer (for example, the source watcher changed hands after proposing: its new owner never agreed). The current source owner then cancels or proposes again. If the watcher returns to the proposer, the proposal is valid again.

On accept, all accumulated energy totals are migrated to the new watcher. Per-project attesters stay with the project; watcher-wide attesters of the old watcher do not carry over (the new watcher's watcher-wide attesters apply). The chain tip (`getProjectLastTimestamp`), the attestation history, per-UID records and attested periods belong to the project and move with it. Neither watcher may be suspended, neither when proposing nor when accepting. Useful when an external monitoring service takes over or a project is sold to another organization.

Errors, in the order they are checked. `proposeProjectTransfer`: `ProjectNotRegistered(projectId)` (unknown or deregistered), `UnauthorizedWatcherOwner(caller, fromWatcherId)`, `WatcherNotRegistered(toWatcherId)`, `WatcherIsSuspended(fromWatcherId)`, `WatcherIsSuspended(toWatcherId)`. `acceptProjectTransfer`: `ProjectNotRegistered(projectId)`, `NoPendingProjectTransfer(projectId)`, `ProposalTargetMismatch(projectId, expectedToWatcherId, pendingToWatcherId)`, `UnauthorizedWatcherOwner(caller, toWatcherId)`, `StaleProjectTransfer(projectId)`, `WatcherIsSuspended(fromWatcherId)`, `WatcherIsSuspended(toWatcherId)`. `cancelProjectTransfer`: `NoPendingProjectTransfer(projectId)` (also for unknown projects), `UnauthorizedWatcherOwner(caller, fromWatcherId)`. A transfer to the same watcher is valid (its owner proposes and accepts): totals are unchanged and the project moves to the end of `getWatcherProjects`. The accept scans the source watcher's project list (`getWatcherProjects`, unbounded; deregistered projects stay in it), so its gas grows linearly with that list.

v1 had a one-step `transferProject(projectId, toWatcherId)` that needed only the source owner; v2 removes it (its selector no longer exists on the proxy), so integrations must switch to propose/accept.

<a id="watcher-projects-order"></a>**Order of `getWatcherProjects`.** Registration and an incoming transfer append the project at the end. An outgoing transfer removes it by swap-and-pop: the last element takes the removed project's position. Nothing else changes the list (deregistration keeps the project in it). Treat the list as a set: its order is deterministic but changes with transfers, so do not rely on it beyond this rule.

<a id="watcher-suspension"></a>**9. Watcher suspension**

The registry owner can `suspendWatcher(watcherId, reason)` and later `unsuspendWatcher(watcherId)` (events `WatcherSuspended(watcherId, reason)` / `WatcherUnsuspended(watcherId)`, view `isWatcherSuspended(watcherId)`). Suspension never deletes or alters history and never touches any accumulator. While a watcher is suspended:

- new attestations for any of its projects revert with `WatcherIsSuspended(watcherId)`;
- `registerProject` under it reverts;
- `proposeProjectTransfer` and `acceptProjectTransfer` from it or to it revert (so its totals cannot be moved into a fresh watcher; a proposal made before the suspension cannot be accepted during it), while `cancelProjectTransfer` stays allowed;
- **replacements are still allowed**, so the watcher can correct its numbers; the owner unsuspends after verifying. This means a suspended watcher's per-project and per-watcher totals **can still change** (through replacements) while it is suspended; they stay excluded from any global figure an indexer computes;
- attester management, project metadata, deregistration, ownership proposals **and their acceptance** stay available (suspension belongs to the watcher, not to its owner address: a new owner inherits it).

`reason` is a `string`, emitted only (the contract sets no length limit). Suspending an unknown watcher reverts with `WatcherNotRegistered(watcherId)`, a suspended one with `WatcherIsSuspended(watcherId)`.

Because there is no protocol-wide accumulator on-chain, "excluding" a suspended watcher from global figures is the indexers' job (the subgraph excludes suspended watchers, see [Suspension and global totals](#subgraph-suspension)).

<a id="trust-model"></a>**10. Trust model (what the registry owner can do)**

The registry owner is fully trusted. Its complete list of powers:

1. **Upgrade the implementation** (UUPS `upgradeToAndCall`): a new implementation can read and write every storage slot, including attestation records, accumulators, watcher owners and attesters. *Can rewrite history.*
2. **Authorize any address as a resolver** (`authorizeResolver`): an authorized resolver can call `recordAttestation` and `recordReplacement` directly, without EAS and without the resolver's checks (attester authorization, reading counts, intervals). It can append attestations to any project or replace any current attestation, which moves that project's and its watcher's totals. *Can change totals and the current attestation of any period; replaced attestations stay on EAS.*
3. **Deauthorize any resolver** (`deauthorizeResolver`): removing the deployed resolver halts every new attestation and replacement protocol-wide (EAS calls revert in the resolver's registry call). *Can halt or censor all attestations; does not rewrite history.*
4. **Suspend / unsuspend watchers** (`suspendWatcher`, `unsuspendWatcher`): blocks a watcher's new attestations, `registerProject` under it and project moves from or to it. *Can censor one watcher; does not rewrite history.*
5. **Hand the role over** (`transferOwnership` + `acceptOwnership`); renouncing is disabled.

Two other roles are also trusted, for narrower powers:

- **Energy type admin** (registry; `registerEnergyType`, `removeEnergyType`, two-step transfer): removing an id and registering it again under another name relabels every project of that id (projects store only the number). *Can change what existing projects' energy means; no totals change.*
- **Resolver owner** (resolver; `pause`, `unpause`, `Ownable2Step`): pausing blocks every new attestation and replacement through that resolver (`EnforcedPause()`); revocations of replaced attestations stay possible. *Can halt attestations; no history change.*

Watchers are isolated from **each other**, not from these roles. Powers 2–5 and both other roles act through calls that emit events (`ResolverAuthorized`, `EnergyAttested`/`EnergyReplaced`, `WatcherSuspended`, `EnergyTypeRemoved`, `Paused`, …), so a misuse is visible after the fact. Power 1 is different: the only event is the proxy's `Upgraded(implementation)`; what the new code changes in storage emits nothing unless that code chooses to, so it is visible only by reading the new implementation's verified source and comparing state (e.g. with `scripts/registry-v2-snapshot.ts`). Nothing in the contracts prevents any of it.

**Who holds the roles.** As of the v1 deployment, on Polygon and Celo the registry owner and the energy type admin are the EOA `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9`, which deployed every contract (`deployment-addresses.json`) and so was also the resolver's first owner. Amoy has the same deployer; its role holders are not verified in this repository. **No timelock is deployed** on any network; it is a recommendation. Always confirm on-chain: `registry.owner()`, `registry.pendingOwner()`, `registry.getEnergyTypeAdmin()`, `registry.getPendingEnergyTypeAdmin()` (v2), `resolver.owner()`, `resolver.pendingOwner()`, `resolver.paused()` (e.g. the explorer's "Read as Proxy" / "Read Contract" tab, or Foundry's `cast call <address> "owner()(address)" --rpc-url <rpc>`). This repository contains no external audit report; the OpenZeppelin libraries it uses are audited by OpenZeppelin, the EnergyRegistry and resolver code is not claimed to be.

Recommendation for production: make the registry owner a multisig (e.g. a Gnosis Safe) behind a timelock (e.g. OpenZeppelin `TimelockController`), so upgrades and resolver (de)authorizations are announced on-chain and can be reviewed before they execute. The resolver owner (pause only) and the energy type admin should also be multisigs.

**UIDs recorded by v1 and a directly authorized resolver.** The registry detects UID reuse only for UIDs that have a v2 record (`AttestationRecordExists`), plus self-replacement for every UID (`ReplacementUidEqualsOld`). UIDs recorded by v1 have no record, so a resolver the owner authorizes directly (power 2) can reuse a v1 UID and break the properties that rest on UID uniqueness ("`getAttestedPeriodUID` never returns a replaced UID", "`getReplacementUID` of the current attestation is `bytes32(0)`", "a period resolves to its current attestation"). The deployed resolver cannot: it passes EAS UIDs, which are unique. Known cases (examples, not an exhaustive list):

- a cycle A→B→A (A a v1 UID): A is current again although `getReplacementUID(A)` = B, and the chain loops;
- reuse of a current v1 UID for a different period (new attestation or `newUid` of another period's replacement): the old period no longer resolves while `getAttestedPeriodStartUID` keeps returning the reused UID, and it can be neither replaced nor attested again;
- reuse of an already-replaced v1 UID for a different period: the new period's current UID is a replaced UID.

**For indexers:** these properties hold only while no directly authorized resolver has written a UID that already appeared in an earlier `EnergyAttested` or `EnergyReplaced` event (v1 or v2). The guarantee depends on the registry's write history, not on the individual attestation: an attestation recorded through the deployed resolver can still be orphaned by a later write of another resolver, and a reused v1 UID does get a v2 record. Violations are detectable off-chain by tracking every UID seen in `EnergyAttested` (`uid`) and `EnergyReplaced` (`oldUid`, `newUid`) with this exact rule: `bytes32(0)` in any role (`uid`, `oldUid`, `newUid`) is a violation; every UID may be introduced exactly once, either as `uid` of an `EnergyAttested` or as `newUid` of an `EnergyReplaced`; a UID that appears again as `uid` or `newUid` after it was already seen in any role (`uid`, `oldUid`, `newUid`) is a violation; and `oldUid` must be a previously introduced UID that has not already been used as `oldUid`. "After" means canonical-chain order by `(blockNumber, logIndex)`; on a reorg, roll the tracked state back to the common ancestor and replay. The seen-set is scoped to one registry proxy on one chain: EAS UIDs do not include the chain id or the EAS address, so never share one seen-set across chains or deployments. This rule flags every known case above (`test/RegistryUpgrade.test.ts` replays the emitted events of each pinned case, plus v1-era zero-UID, double-`oldUid` and same-block histories, through `test/uidRule.ts`, and checks that a legitimate history across v1 and v2 is not flagged). A consumer that follows replacement chains must stop at a UID it has already seen.

All of this is inside the trust model and visible in events. Why there is no guard: no single read detects a v1 UID in general (the v1 map is keyed by period, not by UID); a cold read of `_replacedBy[uid]` (2,100 gas) would catch the replaced-UID variants but would have to run on every attestation and replacement, for cases the deployed resolver cannot produce, so it was deliberately not added. Details: [docs/UPGRADE-v2.md](docs/UPGRADE-v2.md#legacy-uids).

### Role summary


| Role                  | Who                                  | Can do                                                                              |
| --------------------- | ------------------------------------ | ----------------------------------------------------------------------------------- |
| **Registry owner**    | Initial owner set in `initialize()` (two-step transferable); Polygon/Celo: `0x8713…19f9` (EOA) | Upgrade the registry (UUPS), authorize resolvers (incl. direct writers), deauthorize resolvers (halts attestations), suspend/unsuspend watchers, transfer ownership. Fully trusted: see the [trust model](#trust-model) |
| **Resolver owner**    | Resolver deployer (two-step transferable); first owner `0x8713…19f9` on all networks | Emergency pause/unpause of that resolver (trusted: can halt attestations) |
| **Energy type admin** | Initial registry owner (two-step transferable); Polygon/Celo: `0x8713…19f9` (EOA) | Register and remove generation energy types (trusted: can relabel projects) |
| **Watcher owner**     | Wallet that called `registerWatcher` | Register/deregister projects, propose / cancel outgoing and accept incoming project transfers, manage attesters and metadata, propose a new watcher owner |
| **Attester**          | Wallet whitelisted by watcher owner  | Submit energy attestations for authorized projects                                  |
| **Anyone**            | Any wallet                           | Register a new watcher, read all public data                                        |


### Example: two watchers on the same contract

```
EnergyRegistry (deployed once per network)
├── Watcher 1: "XYZ Solar"         (owner: 0xAlice)
│   ├── Project 1: "Farm A"
│   │   ├── Attester: 0xIoTDevice1
│   │   └── Attester: 0xAlice (manual backup)
│   └── Project 2: "Farm B"
│       └── Watcher-wide attester: 0xAuditor (authorized for all projects)
└── Watcher 2: "Wind Co"            (owner: 0xBob)
    └── Project 3: "Turbine Park"
        └── Attester: 0xIoTDevice2
```

`0xIoTDevice1` can only attest to Project 1. `0xAuditor` can attest to both Project 1 and 2 (watcher-wide). Neither can touch Watcher 2's projects.

---

## Project Metadata Standard

Each project can store a URI pointing to a JSON document with off-chain metadata. Call `setProjectMetadataURI(projectId, uri)` as the watcher owner to set or update it at any time — no contract upgrade needed. A `ProjectMetadataURISet` event is emitted on every update so indexers and explorers know to refresh.

The URI can point to IPFS (`ipfs://Qm...`) for immutable snapshots or HTTPS for a live endpoint. Use IPFS when pinning a finalized certificate, and HTTPS when you want the document to evolve (adding awards, certifications, etc.) without emitting new transactions.

**Click to expand: JSON Schema, Fields, and Design Principles** (reference only, not required for basic use)

### JSON Schema

The format is intentionally based on the **ERC-721 metadata standard** so existing explorers and indexers already understand the base fields. Energy-specific data lives in the `properties` namespace.

> **Unit reminder**: on-chain attestations always report **energy in Wh** (watt-hours accumulated over a reporting period). The metadata JSON may additionally describe the installation's **rated power in kWp** (kilowatts-peak — the maximum rate of generation). These are different physical quantities: a 100 kWp solar installation running for one hour produces 100,000 Wh.

```json
{
  "name": "Solar Farm Alpha",
  "description": "Rooftop solar installation in Nairobi, Kenya. 100 kWp rated power. IoT-monitored.",
  "image": "ipfs://QmImageHash",
  "external_url": "https://myenergyproject.com",

  "attributes": [
    { "trait_type": "Energy Type", "value": "solar" },
    { "trait_type": "Project Type", "value": "generator" },
    { "trait_type": "Installed Power (kWp)", "value": 100 },
    { "trait_type": "Country", "value": "Kenya" },
    { "trait_type": "Country Code", "value": "KE" },
    { "trait_type": "Data Collection", "value": "IoT" },
    { "trait_type": "Commissioned", "value": "2023-06-01" }
  ],

  "properties": {
    "fuel_type": "solar",
    "project_type": "generator",
    "installed_power_kwp": 100,
    "location": {
      "country": "KE",
      "region": "Nairobi",
      "lat": -1.286,
      "lon": 36.817
    },
    "certifications": [
      {
        "name": "REC",
        "issuer": "Gold Standard",
        "valid_until": "2027-01-01",
        "uri": "ipfs://QmCertificateHash"
      }
    ],
    "files": [
      {
        "uri": "ipfs://QmInstallationReport",
        "type": "application/pdf",
        "role": "installation_certificate"
      },
      {
        "uri": "https://dashboard.myenergyproject.com",
        "type": "text/html",
        "role": "live_dashboard"
      }
    ]
  },

  "version": "1",
  "updated_at": "2026-03-13T00:00:00Z"
}
```

### Field Reference

**Top-level (ERC-721 compatible — indexed by most explorers)**


| Field          | Required | Description                                                        |
| -------------- | -------- | ------------------------------------------------------------------ |
| `name`         | **Yes**  | Human-readable project name                                        |
| `description`  | No       | Free-text description                                              |
| `image`        | No       | Cover image URI (IPFS or HTTPS)                                    |
| `external_url` | No       | Project website or dashboard                                       |
| `attributes`   | No       | Array of `{ trait_type, value }` — used for filtering in explorers |


`**attributes[]` — recommended trait types**


| `trait_type`            | Example values                                                      |
| ----------------------- | ------------------------------------------------------------------- |
| `Energy Type`           | `"solar"`, `"wind"`, `"hydro"`, `"biomass"`, `"grid"`               |
| `Project Type`          | `"generator"`, `"consumer"`                                         |
| `Installed Power (kWp)` | `500` (rated power in kilowatts-peak; not the same as energy in Wh) |
| `Country`               | `"Kenya"`                                                           |
| `Country Code`          | `"KE"` (ISO 3166-1 alpha-2)                                         |
| `Data Collection`       | `"IoT"`, `"Manual"`, `"Estimated"`                                  |
| `Commissioned`          | `"2023-06-01"` (ISO 8601)                                           |
| `Grid Zone`             | `"ERCOT"`, `"EU-DE"`                                                |


`**properties` — structured energy data (parsed by EAS-aware indexers)**


| Field                           | Description                                                                                     |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| `fuel_type`                     | `"solar"`, `"wind"`, `"hydro"`, `"biomass"`, `"nuclear"`, `"natural_gas"`                       |
| `project_type`                  | `"generator"`, `"consumer"`                                                                     |
| `installed_power_kwp`           | Rated/peak power of the installation in kilowatts (kWp). This is power (rate), not energy (Wh). |
| `location.country`              | ISO 3166-1 alpha-2 country code                                                                 |
| `location.region`               | State, province, or region name                                                                 |
| `location.lat` / `location.lon` | GPS coordinates (decimal degrees)                                                               |
| `certifications[]`              | Array of certification objects (see below)                                                      |
| `files[]`                       | Supporting documents: certificates, reports, dashboards                                         |


`**certifications[]` object**


| Field         | Description                                           |
| ------------- | ----------------------------------------------------- |
| `name`        | Certificate name (`"REC"`, `"I-REC"`, `"REGO"`, etc.) |
| `issuer`      | Issuing organization                                  |
| `valid_until` | Expiry date (ISO 8601)                                |
| `uri`         | Link to the certificate document                      |


### Design Principles

- **Fully extensible** — add any fields to `properties` without touching the contract. Indexers that don't understand custom fields simply ignore them.
- **Backwards compatible** — the base ERC-721 fields (`name`, `description`, `attributes`) are enough. All other fields are optional.
- **Update freely** — call `setProjectMetadataURI` again with a new URI whenever something changes (new certification, updated capacity, new contact). Each update emits `ProjectMetadataURISet`.
- **IPFS for permanence, HTTPS for liveness** — pin a snapshot to IPFS when you receive a certification; use an HTTPS endpoint for a live dashboard that always reflects the current state.

---

## Security: Watcher Ownership

The `watcher.owner` address is the single key that controls all projects and attesters for a watcher. By default this is the wallet that called `registerWatcher`, which is typically a single externally-owned account (EOA). **For any production deployment, strongly consider using a multisig wallet instead.**

**Click to expand: Why multisig matters and how to set it up**

### Why a multisig matters

A single EOA is a single point of failure:

- Lost private key = permanent loss of watcher admin access (projects become unmanageable)
- Compromised private key = attacker can add fraudulent attesters or deregister all projects

### Using Gnosis Safe as watcher owner

The contract treats `watcher.owner` as a plain address — it calls `msg.sender == watcher.owner` with no other constraints. A Gnosis Safe (or any smart contract wallet) works natively as the owner because Safe transactions appear as `msg.sender = safeAddress`.

**Steps:**

1. Deploy a [Gnosis Safe](https://safe.global) with your desired signers and threshold (e.g. 2-of-3)
2. Call `registerWatcher(name)` from the Safe — the Safe address becomes the watcher owner
3. All subsequent management calls (`registerProject`, `addAttester`, etc.) are executed as Safe transactions

**If you already registered with an EOA:**

- Call `transferWatcherOwnership(watcherId, safeAddress)` from the current EOA, then execute `acceptWatcherOwnership(watcherId)` as a Safe transaction. Control moves only when the Safe accepts

> The registry owner should also be a multisig, ideally behind a timelock — it holds the five powers of the [trust model](#trust-model): upgrades, resolver authorization (including direct writers), resolver deauthorization (which can halt all attestations), watcher suspension and ownership transfer; through an upgrade it can change any stored data, and through a directly authorized resolver any project's totals and current attestations. The resolver owner controls the emergency pause; the energy type admin controls energy type ids.

---

## Contract Architecture

The system is built around a permanent state layer and a replaceable logic layer, each with a distinct upgrade mechanism.

---

### System overview

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              USERS / SDK                                    │
│              (watchers, IoT devices, project operators)                     │
└───────────────────────────┬─────────────────────────────────────────────────┘
                            │  EAS.attest() / EAS.revoke()
                            ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                    EAS (Ethereum Attestation Service)                     │
│                    — immutable, deployed by EAS team —                    │
│                                                                           │
│  Stores attestations on-chain. On every attest/revoke calls the          │
│  resolver's onAttest() / onRevoke() hook before accepting the tx.        │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │  onAttest() / onRevoke()  (hook)
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│              EnergyAttestationResolver   (replaceable logic)              │
│              — deployed once per schema version —                         │
│                                                                           │
│  • Validates: attester authorized, project active, data format valid      │
│  • No attestation data: EAS and registry addresses (immutable), owner,    │
│    pending owner, paused flag                                             │
│  • Can be paused by owner to block new attestations                       │
└────────┬──────────────────────────────────────────────────────────────────┘
         │  read: isProjectRegistered(), getProjectWatcherId(), isProjectAttester(),
         │        isWatcherAttester(), getReplacementUID() (on revoke)
         │  write: recordAttestation(), recordReplacement()
         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│        EnergyRegistry PROXY   ◄── permanent address, never changes       │
│        ─────────────────────────────────────────────────────────────      │
│        EnergyRegistry IMPL    ◄── swappable via UUPS upgrade             │
│                                                                           │
│  • Owns all state: watchers, projects, attesters, energy accumulators     │
│  • Emits all events from one address → subgraph never needs repointing   │
│  • Multiple resolvers can be authorized simultaneously (migration window) │
│  • Upgradeable via UUPS: impl can change, proxy address is permanent      │
└───────────────────────────────────────────────────────────────────────────┘
         │
         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                          The Graph Subgraph                               │
│              indexes EnergyRegistry events at the proxy address           │
└───────────────────────────────────────────────────────────────────────────┘
```

---

### `EnergyRegistry.sol` — Permanent State (UUPS proxy)

Deployed **once per network**. Holds all watcher, project, attester, and energy data. Because all events are emitted here, the subgraph always indexes from the same address regardless of how many resolver or registry versions have been deployed.

Deployed as a **UUPS upgradeable proxy** (EIP-1967): the proxy address never changes; the implementation behind it can be upgraded to fix bugs or add features while preserving all on-chain state.

**Ownership:** registry owner (`Ownable2Step`, renounce disabled). Only the owner can upgrade the implementation, authorize resolvers (including direct writers), deauthorize resolvers (halts attestations), suspend/unsuspend watchers and transfer ownership — see the [trust model](#trust-model). Since v2 the registry itself enforces that the project is registered on every attestation and replacement, and that its watcher is not suspended on new attestations (and on `registerProject`, `proposeProjectTransfer` and `acceptProjectTransfer`); replacements are allowed while suspended.

### `EnergyAttestationResolver.sol` — Replaceable Logic

The EAS hook contract. EAS calls it on every `attest`/`revoke`. It validates the data (project registered, attester authorized, data well-formed) and delegates all state reads/writes to the registry.

The resolver holds **no attestation data**: only the immutable EAS and registry addresses, its owner and pending owner (`Ownable2Step`) and the paused flag. It can be replaced without migrating any data. Multiple versions can run simultaneously during a migration window.

**Ownership:** contract owner. Only the owner can pause/unpause.

---

## On-Chain Query Reference

All state is publicly readable from `EnergyRegistry`. For historical queries, time-series data, and dashboard use cases, see the [Subgraph](#subgraph) section. Parameter and return types of every function are in [docs/ABI.md](docs/ABI.md).

### Watcher & Project lookups


| Function                           | Returns          | Notes                                                                                    |
| ---------------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| `getWatcher(watcherId)`            | `Watcher` struct | Fields: `owner` (address), `registered` (bool), `name` (string)                          |
| `isWatcherRegistered(watcherId)`   | `bool`           |                                                                                          |
| `getPendingWatcherOwner(watcherId)` | `address`       | Owner proposed by `transferWatcherOwnership`; `0x0` if none                              |
| `isWatcherSuspended(watcherId)`    | `bool`           | `true` while the registry owner has the watcher suspended                                |
| `getPendingProjectTransfer(projectId)` | `(uint64, uint64, address)` | v2: `(toWatcherId, fromWatcherId, proposer)` of the pending `proposeProjectTransfer`; `(0, 0, 0x0)` if none. Accepting it requires the project to still be under `fromWatcherId`, owned by `proposer` |
| `getNextWatcherId()`               | `uint64`         | Iterate `1..nextWatcherId-1` to enumerate all watchers                                   |
| `getProject(projectId)`            | `Project` struct | Fields: `watcherId` (uint64), `registered` (bool), `energyType` (uint8), `name` (string) |
| `getProjectEnergyType(projectId)`  | `uint8`          | Raw stored value: `0` = consumer, `1–N` = generator energy source                        |
| `getProjectType(projectId)`        | `uint8`          | Derived: `0` = generator (energyType≠0), `1` = consumer (energyType=0)                   |
| `isProjectRegistered(projectId)`   | `bool`           | `false` for deregistered projects                                                        |
| `getProjectContext(projectId)`     | `(bool, uint64, uint8)` | `(registered, watcherId, energyType)` in one call                                 |
| `getProjectWatcherId(projectId)`   | `uint64`         | Which watcher owns this project                                                          |
| `getNextProjectId()`               | `uint64`         | Iterate `1..nextProjectId-1` to enumerate all projects                                   |
| `getWatcherProjects(watcherId)`    | `uint64[]`       | Project IDs currently assigned to the watcher (including deregistered; transferred-away projects removed; order per [this rule](#watcher-projects-order), treat as a set) |
| `getProjectMetadataURI(projectId)` | `string`         | Off-chain metadata URI; `""` if not set                                                  |

**Unknown ids.** No registry view reverts for an unknown or unregistered id or UID: each returns its default. (`recordRevocation` is declared `view` but always reverts: `UnauthorizedResolver(caller)` for a caller that is not an authorized resolver, `DirectRevocationBlocked` otherwise. `proxiableUUID()` reverts when called through the proxy, by UUPS design; call it on the implementation.) `getWatcher` / `getProject` return a zero struct (`registered = false`, zero owner or watcher, empty name), `isWatcherSuspended` `false`, `getPendingWatcherOwner` `0x0`, `getProjectContext` `(false, 0, 0)`, `getWatcherProjects` an empty array, totals and `getProjectLastTimestamp` `0`, `getAttestedPeriodUID` / `getAttestedPeriodStartUID` / `getReplacementUID` `0x0`, `getAttestationRecord` `(0, 0)`, and `getProjectType` `1` (consumer, because the stored energy type defaults to 0; not a zero default). Check `isWatcherRegistered` / `isProjectRegistered` to tell "unknown" from a real default. So a probe such as `isWatcherSuspended(id)` answers on any v2 registry, even one without that watcher.


### Attester checks


| Function                               | Returns | Notes                                           |
| -------------------------------------- | ------- | ----------------------------------------------- |
| `isProjectAttester(projectId, wallet)` | `bool`  | True if wallet is on the per-project whitelist  |
| `isWatcherAttester(watcherId, wallet)` | `bool`  | True if wallet has watcher-wide attester access |


### Energy accumulators


| Function                                      | Returns                                             |
| --------------------------------------------- | --------------------------------------------------- |
| `getTotalGeneratedEnergy(projectId)`          | `uint256` Wh — lifetime generation for the project  |
| `getTotalConsumedEnergy(projectId)`           | `uint256` Wh — lifetime consumption for the project |
| `getTotalGeneratedEnergyByWatcher(watcherId)` | `uint256` Wh — sum across the watcher's current projects |
| `getTotalConsumedEnergyByWatcher(watcherId)`  | `uint256` Wh — sum across the watcher's current projects |

There is no protocol-wide total on-chain; sum per watcher off-chain (or use the subgraph).


### Attestation period & chain lookups


| Function                                                      | Returns   | Notes                                                                                |
| ------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------ |
| `getAttestedPeriodUID(projectId, fromTimestamp, toTimestamp)` | `bytes32` | Current (not replaced) UID for exactly that period; `bytes32(0)` if none             |
| `getAttestedPeriodStartUID(projectId, fromTimestamp)`         | `bytes32` | Current UID that occupies the start timestamp; `bytes32(0)` if free (strict-start debugging) |
| `getAttestationRecord(uid)`                                   | `(uint64, uint256)` | `(toTimestamp, energyWh)`; `energyWh` is stored as `uint192` and returned widened to `uint256`. Stored by registry v2 for every attestation it recorded (replaced ones included); `(0, 0)` for unknown UIDs and attestations recorded before the v2 upgrade |
| `hasAttestationRecord(uid)`                                   | `bool`    | `true` if the UID has a v2 record                                                    |
| `getProjectLastTimestamp(projectId)`                          | `uint64`  | `toTimestamp` of the last attestation in the chain; `0` if no attestations yet       |
| `getReplacementUID(uid)`                                      | `bytes32` | New UID if the attestation was replaced; `bytes32(0)` if still current               |


`getProjectLastTimestamp` tells you where the next attestation must start (sequential chain). `getReplacementUID` lets you follow the replacement chain for corrected attestations.

### Energy type registry


| Function                     | Returns  |
| ---------------------------- | -------- |
| `isEnergyTypeRegistered(id)` | `bool`   |
| `getEnergyTypeName(id)`      | `string` (`""` if not registered) |
| `getEnergyTypeAdmin()`       | `address` |
| `getPendingEnergyTypeAdmin()` | `address` (`0x0` if no proposal) |


### Resolver authorization


| Function                         | Returns | Notes                               |
| -------------------------------- | ------- | ----------------------------------- |
| `isAuthorizedResolver(resolver)` | `bool`  | True if the resolver can write data |


---

## Events Reference

All events are emitted by `EnergyRegistry` so they persist across resolver upgrades and can always be indexed from one address. The table gives names; the canonical signatures with Solidity types (e.g. `EnergyAttested(uint64,bytes32,uint64,uint64,uint256,address,uint8,string,uint256[])`), the indexed fields and every `topics[0]` are in [docs/ABI.md](docs/ABI.md), generated from the compiled contract. The proxy also emits OpenZeppelin's `Upgraded(address indexed implementation)` (first at deployment, then on every upgrade), `Initialized(uint64)` once, and `OwnershipTransferStarted` / `OwnershipTransferred` for the registry owner. `newUid` of `EnergyReplaced` is not indexed: to find what replaced a UID, filter by `oldUid` (indexed) or call `getReplacementUID(uid)`.


| Event                                                                                                | Indexed fields                              | Other fields         | Notes                                                         |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------- | ------------------------------------------------------------- |
| `WatcherRegistered(watcherId, name, owner)`                                                          | `watcherId`, `owner`                        | `name`               |                                                               |
| `WatcherOwnershipTransferStarted(watcherId, currentOwner, pendingOwner)`                             | `watcherId`, `currentOwner`, `pendingOwner` |                      | v2: emitted by `transferWatcherOwnership` (proposal only)     |
| `WatcherOwnershipTransferred(watcherId, previousOwner, newOwner)`                                    | `watcherId`, `previousOwner`, `newOwner`    |                      | Since v2 emitted on `acceptWatcherOwnership`                  |
| `WatcherSuspended(watcherId, reason)`                                                                | `watcherId`                                 | `reason`             | v2                                                            |
| `WatcherUnsuspended(watcherId)`                                                                      | `watcherId`                                 |                      | v2                                                            |
| `ProjectRegistered(projectId, watcherId, name, energyType)`                                          | `projectId`, `watcherId`                    | `name`, `energyType` | `energyType`: 0=consumer, 1–N=generator                       |
| `ProjectDeregistered(projectId)`                                                                     | `projectId`                                 |                      |                                                               |
| `ProjectTransferProposed(projectId, fromWatcherId, toWatcherId, proposer)`                           | `projectId`, `fromWatcherId`, `toWatcherId` | `proposer`           | v2: emitted by `proposeProjectTransfer` (proposal only)       |
| `ProjectTransferCancelled(projectId, fromWatcherId, toWatcherId)`                                    | `projectId`, `fromWatcherId`, `toWatcherId` |                      | v2: emitted by `cancelProjectTransfer`                        |
| `ProjectTransferred(projectId, fromWatcherId, toWatcherId)`                                          | `projectId`, `fromWatcherId`, `toWatcherId` |                      | Since v2 emitted on `acceptProjectTransfer` (v1: `transferProject`) |
| `AttesterAdded(projectId, attester)`                                                                 | `projectId`, `attester`                     |                      | Per-project whitelist                                         |
| `AttesterRemoved(projectId, attester)`                                                               | `projectId`, `attester`                     |                      | Per-project whitelist                                         |
| `WatcherAttesterAdded(watcherId, attester)`                                                          | `watcherId`, `attester`                     |                      | Watcher-wide whitelist                                        |
| `WatcherAttesterRemoved(watcherId, attester)`                                                        | `watcherId`, `attester`                     |                      | Watcher-wide whitelist                                        |
| `EnergyAttested(projectId, uid, fromTimestamp, toTimestamp, energyWh, attester, energyType, metadataURI, readings)` | `projectId`, `uid`, `attester` | all others | `energyType` is read from the project (0=consumer, 1–255=generator); `readings` in Wh |
| `EnergyReplaced(projectId, oldUid, newUid, fromTimestamp, toTimestamp, oldEnergyWh, newEnergyWh, attester, metadataURI, newReadings)` | `projectId`, `oldUid`, `attester` | all others | Emitted when an attestation is replaced via `refUID`; `oldEnergyWh` is the value actually subtracted (see [Accumulator Adjustment](#accumulator-adjustment-in-replacement)); `newReadings` carries the replacement readings for indexers |
| `ProjectMetadataURISet(projectId, uri)`                                                              | `projectId`                                 | `uri`                |                                                               |
| `EnergyTypeRegistered(id, name)`                                                                     | `id`                                        | `name`               |                                                               |
| `EnergyTypeRemoved(id, name)`                                                                        | `id`                                        | `name`               |                                                               |
| `EnergyTypeAdminTransferStarted(currentAdmin, pendingAdmin)`                                         | `currentAdmin`, `pendingAdmin`              |                      | v2: emitted by `transferEnergyTypeAdmin` (proposal only)      |
| `EnergyTypeAdminTransferred(previousAdmin, newAdmin)`                                                | `previousAdmin`, `newAdmin`                 |                      | Since v2 emitted on `acceptEnergyTypeAdmin`                   |
| `ResolverAuthorized(resolver)`                                                                       | `resolver`                                  |                      |                                                               |
| `ResolverDeauthorized(resolver)`                                                                     | `resolver`                                  |                      |                                                               |


---

## Custom Errors Reference

Errors are reverted by the contracts. Integrations and off-chain tooling should handle these. Selectors: [docs/ABI.md](docs/ABI.md).

**How errors reach an EAS caller.** `EAS.attest` / `multiAttest` call the resolver, which calls the registry; a revert in either propagates unchanged to the caller, so decode the revert data against the ABIs of EAS, the resolver and the registry. `ProjectNotRegistered(uint64)` exists in both contracts with the same selector (`0x1c65a392`); the resolver checks it first. Errors you can see when attesting, besides the tables below: resolver `EnforcedPause()` (resolver paused by its owner) and `Panic(0x11)` (sum of readings overflows `uint256`); EAS `InvalidSchema()`, `InvalidExpirationTime()`, `NotPayable()` (non-zero `value`), `NotFound()` (`refUID` does not exist), `Irrevocable()` / `AccessDenied()` / `AlreadyRevoked()` on revocation (only the original attester may revoke). EAS accepts a revoked `refUID`, but only replaced attestations can be revoked, so such a replacement reverts in the registry with `AttestationAlreadyReplaced(uid)`. Registry errors (e.g. `NonSequentialAttestation`, `WatcherIsSuspended`) arrive unchanged; `UnauthorizedResolver` means the resolver was deauthorized.

**Which error wins.** Checks run in a fixed order and the first failing one is reported. An attestation through the deployed resolver: EAS's own checks (schema, `refUID` exists, `value`), then the resolver: `EnforcedPause()`, a revert without data if `attestation.data` does not decode as the schema (`abi.decode`), `ProjectNotRegistered`, `UnauthorizedAttester`, `InvalidReadingCount`, `InvalidReadingInterval`, `InvalidReadingsLength`, `InvalidMethod`, `Panic(0x11)` (readings sum), `TimestampOverflow`, `InvalidTimestamps`; for a replacement then `ReplacementProjectMismatch`, `ReplacementPeriodMismatch`. Then the registry (`UnauthorizedResolver` first): `recordAttestation` checks `ProjectNotRegistered`, `WatcherIsSuspended`, `PeriodAlreadyAttested` / `PeriodStartAlreadyAttested` (the start is occupied), `NonSequentialAttestation`, `InvalidPeriod`, `EnergyValueTooLarge`, `ZeroAttestationUid`, `AttestationRecordExists`; `recordReplacement` checks `ReplacementUidEqualsOld`, `AttestationAlreadyReplaced`, `ProjectNotRegistered`, `AttestationNotFound`, `InvalidPeriod`, `EnergyValueTooLarge`, `ZeroAttestationUid`, `AttestationRecordExists`. So resubmitting the exact period of the current tip gives `PeriodAlreadyAttested`, not `NonSequentialAttestation`. `registerProject` checks `WatcherNotRegistered`, `UnauthorizedWatcherOwner`, `WatcherIsSuspended`, `InvalidEnergyType`; `transferWatcherOwnership` checks `WatcherNotRegistered`, `UnauthorizedWatcherOwner`, `ZeroAddress`; `acceptWatcherOwnership` checks `WatcherNotRegistered`, `UnauthorizedPendingWatcherOwner`; `suspendWatcher` checks `OwnableUnauthorizedAccount`, `WatcherNotRegistered`, `WatcherIsSuspended`; `unsuspendWatcher` checks `OwnableUnauthorizedAccount`, `WatcherNotSuspended` (also for an unknown watcher id); `proposeProjectTransfer`, `acceptProjectTransfer` and `cancelProjectTransfer` are listed in [project transfer](#multi-tenant-architecture) (point 8).

`**EnergyRegistry**`


| Error                                                           | Thrown when                                                                        |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `WatcherNotRegistered(watcherId)`                               | Watcher ID does not exist                                                          |
| `UnauthorizedWatcherOwner(caller, watcherId)`                   | `msg.sender` is not the watcher owner                                              |
| `ProjectNotRegistered(projectId)`                               | Project ID does not exist or was deregistered (management calls; since v2 also `recordAttestation`/`recordReplacement`) |
| `AttesterAlreadyAuthorized(attester, projectId)`                | Adding an attester that is already whitelisted (`projectId = 0` for watcher-wide)  |
| `AttesterNotAuthorized(attester, projectId)`                    | Removing an attester that is not whitelisted (`projectId = 0` for watcher-wide)    |
| `EmptyAttesterArray()`                                          | Batch add/remove called with empty array                                           |
| `UnauthorizedResolver(caller)`                                  | Resolver not in authorized list tried to write state                               |
| `PeriodAlreadyAttested(projectId, fromTimestamp, toTimestamp)`  | Exact period already has a current attestation                                     |
| `PeriodStartAlreadyAttested(projectId, fromTimestamp)`          | A current attestation with a different `toTimestamp` already starts at this timestamp |
| `InvalidEnergyType(energyType)`                                 | `registerProject` with an `energyType` that is neither 0 nor registered; `registerEnergyType(0)` |
| `UnauthorizedEnergyTypeAdmin(caller)`                           | Caller is not the energy type admin                                                |
| `EnergyTypeNotRegistered(id)`                                   | Tried to remove a type that is not registered                                      |
| `EnergyTypeAlreadyRegistered(id)`                               | v2: `registerEnergyType` with an id that is already registered                     |
| `NonSequentialAttestation(projectId, expectedFrom, actualFrom)` | Attestation `fromTimestamp` does not match the chain tip                           |
| `DirectRevocationBlocked(projectId)`                            | `recordRevocation` (always reverts; the current resolver blocks revocations itself and never calls it) |
| `OwnableUnauthorizedAccount(account)`                           | Owner-only call (`upgradeToAndCall`, `authorizeResolver`, `suspendWatcher`, …) from another address |
| `ReplacementPeriodMismatch(projectId, expectedFrom, actualFrom, expectedTo, actualTo)` | Declared but never thrown by the registry (kept for ABI stability); the resolver's `ReplacementPeriodMismatch()` is the one you will see |
| `AttestationNotFound(uid)`                                      | Old UID is not the current attestation of exactly that period (or is `bytes32(0)`) |
| `AttestationAlreadyReplaced(uid)`                               | Attestation was already replaced                                                   |
| `EnergyValueTooLarge(energyWh)`                                 | v2: attestation or replacement total above `type(uint192).max` Wh                  |
| `InvalidPeriod(fromTimestamp, toTimestamp)`                     | v2: `recordAttestation`/`recordReplacement` with `toTimestamp <= fromTimestamp` (only reachable from a non-standard resolver; the current resolver rejects it first with `InvalidTimestamps()`) |
| `ZeroAttestationUid()`                                          | v2: `recordAttestation`/`recordReplacement` with a zero new UID (non-standard resolver only) |
| `AttestationRecordExists(uid)`                                  | v2: the new UID already has a record (UID reuse by a non-standard resolver; EAS UIDs are unique) |
| `ReplacementUidEqualsOld(uid)`                                  | v2: `recordReplacement` with `newUid == oldUid` (non-standard resolver only)       |
| `WatcherIsSuspended(watcherId)`                                 | v2: new attestation, `registerProject`, `proposeProjectTransfer` or `acceptProjectTransfer` involving a suspended watcher; `suspendWatcher` on a suspended watcher |
| `WatcherNotSuspended(watcherId)`                                | v2: `unsuspendWatcher` on a watcher that is not suspended                          |
| `ZeroAddress()`                                                 | v2: `transferWatcherOwnership` / `transferEnergyTypeAdmin` to `address(0)`         |
| `UnauthorizedPendingWatcherOwner(caller, watcherId)`            | v2: `acceptWatcherOwnership` by an address that is not the pending owner           |
| `UnauthorizedPendingEnergyTypeAdmin(caller)`                    | v2: `acceptEnergyTypeAdmin` by an address that is not the pending admin            |
| `NoPendingProjectTransfer(projectId)`                           | v2: `acceptProjectTransfer` / `cancelProjectTransfer` with no pending proposal (also unknown projects on cancel) |
| `ProposalTargetMismatch(projectId, expectedToWatcherId, pendingToWatcherId)` | v2: `acceptProjectTransfer` naming a target other than the pending proposal's (the source re-proposed) |
| `StaleProjectTransfer(projectId)`                               | v2: `acceptProjectTransfer` of a proposal whose source watcher no longer holds the project or is no longer owned by the proposer |


`**EnergyAttestationResolver**`


| Error                                                 | Thrown when                                                       |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| `UnauthorizedAttester(attester)`                      | Submitting wallet is not on the project or watcher-wide whitelist |
| `ProjectNotRegistered(projectId)`                     | Project ID not registered (checked before registry call)          |
| `InvalidTimestamps()`                                 | Derived `toTimestamp <= fromTimestamp`                            |
| `InvalidReadingCount()`                               | `readingCount == 0`                                               |
| `InvalidReadingInterval()`                            | `readingIntervalMinutes == 0`                                     |
| `InvalidReadingsLength(readingCount, readingsLength)` | `readings.length != readingCount`                                 |
| `TimestampOverflow()`                                 | Computed `toTimestamp` exceeds `uint64.max`                       |
| `InvalidMethod()`                                     | `method` field is an empty string                                 |
| `DirectRevocationBlocked()`                           | EAS revocation of an attestation that has not been replaced       |
| `ReplacementPeriodMismatch()`                         | Replacement period does not match the original                    |
| `ReplacementProjectMismatch()`                        | Replacement targets a different project                           |
| `EnforcedPause()`                                     | Attestation or replacement while the resolver is paused; also `pause()` when already paused (OpenZeppelin `Pausable`) |
| `OwnableUnauthorizedAccount(account)`                 | `pause` / `unpause` / `transferOwnership` from another address     |
| `ExpectedPause()`                                     | `unpause()` while not paused (OpenZeppelin `Pausable`)            |
| `AccessDenied()`                                      | `attest` / `multiAttest` / `revoke` / `multiRevoke` called by anyone but EAS (EAS `SchemaResolver`) |
| `NotPayable()`                                        | ETH sent to the resolver's `receive()`: declared `payable` in the ABI (EAS `SchemaResolver`), but it reverts with this error because `isPayable()` = false; EAS itself rejects an attestation with non-zero `value` with its own `NotPayable()` |
| `InvalidLength()` / `InsufficientValue()`             | EAS `SchemaResolver` batch guards (attestation and value arrays of different length, or the running sum of the values above `msg.value`); EAS always calls with matching arrays and zero value, so not expected |
| `InvalidEAS()` / `OwnableInvalidOwner(owner)`         | Constructor only (zero EAS address; zero initial owner, impossible since it is the deployer) |


---

## Common Error Scenarios

Quick reference for developers encountering failures:


| Scenario                                           | Error                                                           | Root Cause                                                           | Fix                                                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Submit second attestation with gap**             | `NonSequentialAttestation(projectId, expectedFrom, actualFrom)` | `fromTimestamp` doesn't match previous `toTimestamp`                 | Call `getProjectLastTimestamp(projectId)` to find the correct starting timestamp; to correct existing data instead, submit a replacement (`refUID = <current uid>`; with `scripts/attest.ts`, the `--replace <uid>` flag) |
| **Try to directly revoke an attestation**          | `DirectRevocationBlocked()` (resolver)                          | Direct EAS revocation is forbidden to preserve chain integrity       | Use the replacement mechanism instead: submit a new attestation with `refUID = oldUid`                                                    |
| **Replace attestation with different time period** | `ReplacementPeriodMismatch()` (resolver, no arguments)          | Replacement must use same `fromTimestamp` and derived `toTimestamp`  | Keep the period identical (`readingCount × readingIntervalMinutes` may change if the product is equal)                                      |
| **Replace attestation for wrong project**          | `ReplacementProjectMismatch()`                                  | The `refUID` attestation belongs to a different project              | Ensure the old UID and new data are for the same project                                                                                  |
| **Unauthorized wallet submits attestation**        | `UnauthorizedAttester(wallet)`                                  | Wallet is not on project or watcher-wide whitelist                   | Add the wallet via `addAttester(projectId, wallet)` or `addWatcherAttester(watcherId, wallet)`                                            |
| **Submit attestation with zero readings**          | Succeeds, energy = 0 Wh                                         | Zero energy is valid                                                 | This is intentional — represents maintenance/offline period with no production                                                            |
| **Try to replace an already-replaced attestation** | `AttestationAlreadyReplaced(uid)`                               | Attestation X was already replaced with Y; trying to replace X again | Replace Y instead (the current UID), not the superseded X                                                                                 |
| **Period already attested**                        | `PeriodAlreadyAttested(projectId, from, to)`                    | Same exact period exists as active attestation                       | Use replacement mechanism (with `refUID`) to correct it                                                                                   |
| **Attestation timestamps overflow**                | `TimestampOverflow()`                                           | Computed `toTimestamp` exceeds uint64.max                            | Use smaller `readingCount` or `readingIntervalMinutes`                                                                                    |
| **Empty readings array**                           | `InvalidReadingsLength(readingCount, 0)`                        | Provided 0 readings but `readingCount > 0`                           | Ensure `readings.length == readingCount`                                                                                                  |
| **Watcher suspended**                              | `WatcherIsSuspended(watcherId)`                                 | The registry owner suspended the project's watcher                   | Replacements still work; contact the registry owner to review and unsuspend                                                               |
| **Resolver paused**                                | `EnforcedPause()` (resolver)                                    | The resolver owner paused all attestations                           | Wait for `unpause()`; nothing is recorded while paused                                                                                    |


---

## Upgrade & Migration Guide

There are three types of protocol changes, each with a different scope, cost, and impact:

| Type | What changes | Subgraph update | Watchers re-register | State lost |
|---|---|---|---|---|
| **Energy type** | runtime call, no deploy | No | No | No |
| **Resolver upgrade** | new resolver contract + new schema | No | Schema UID only | No |
| **Registry upgrade** | new registry implementation (UUPS) | Only if events or entities change; the v2 upgrade does, so its subgraph is a new version reindexed from the start block | No | No |

---

### Type 1 — Add a new energy generation type (no upgrade needed)

Energy types (solar, wind, hydro, etc.) are stored in the registry at runtime. Adding a new type is a single on-chain call — no contract deployment, no subgraph change, no watcher action needed.

```
energy type admin wallet
    │
    └─► registry.registerEnergyType(14, "offshore_solar")
                    │
                    └─► writes to _energyTypeNames[14] and _energyTypeRegistered[14]
                        emits EnergyTypeRegistered(14, "offshore_solar")
```

**When to use:** new energy source needs to be tracked. The `uint8` key supports IDs 0–255 (0 is reserved as consumer sentinel and cannot be registered; 1–13 pre-registered at deploy time; 14–255 available; registering an id that is already registered reverts).

---

### Type 2 — Resolver upgrade (new validation logic or schema change)

Use this when attestation validation logic needs to change (new field, new rule, bug fix in the hook), or when the EAS schema definition itself changes. Each resolver version is tied to exactly one schema UID on EAS.

**No state is ever migrated.** All watchers, projects, attesters, and energy totals stay in the registry unchanged. Only the schema UID used when submitting attestations changes.

#### During the migration window (both resolvers active)

```
┌─────────────┐           ┌─────────────────────────────────────┐
│    Users    │           │                 EAS                  │
│ (watchers)  │           │                                      │
└──────┬──────┘           └──────────┬──────────────────────────┘
       │                             │
       │  attest with old schemaUID  │  onAttest()
       ├────────────────────────────►│ ─────────────────────────► ResolverV1 ──► Registry
       │                             │                            (authorized)
       │  attest with new schemaUID  │  onAttest()
       └────────────────────────────►│ ─────────────────────────► ResolverV2 ──► Registry
                                     │                            (authorized)
```

Both resolvers write to the same registry. All attestations go to the same state, emit the same events, and appear in the same subgraph — regardless of which resolver version processed them.

#### Step-by-step: deployer actions

```
1. Deploy new EnergyAttestationResolver(easAddress, registryProxyAddress)
        │
        └─► resolverV2Address

2. registry.authorizeResolver(resolverV2Address)
        │
        └─► both V1 and V2 are now active simultaneously

3. eas.schemaRegistry.register(newSchema, resolverV2Address, revocable)
        │
        └─► newSchemaUID  ← share this with all watchers

4. Notify watchers: update your SDK/scripts to use newSchemaUID
```

#### Step-by-step: watcher actions

```
SDK config before:  { schemaUID: "0xOLD..." }
SDK config after:   { schemaUID: "0xNEW..." }
```

That is the only change watchers make. Watcher IDs, project IDs, attester whitelists, and all accumulated energy totals carry over automatically.

#### Ending the migration window (once all watchers have migrated)

```
1. resolverV1.pause()
        │
        └─► blocks new attestations through V1 schema (reverts onAttest)

2. registry.deauthorizeResolver(resolverV1Address)
        │
        └─► removes V1 write access to the registry

3. old schemaUID is retired — existing attestations under it remain on EAS forever
```

**When to use:** changing attestation validation rules, adding new schema fields, fixing a bug in `onAttest`/`onRevoke`, or any change to the EAS schema string.

---

### Type 3 — Registry upgrade (UUPS)

Use this only when the registry's own storage or logic needs to change — new data structures, new on-chain aggregation, bug in registry state management. The **proxy address never changes**, so the subgraph's data source address, all resolver contracts and all SDK address configs stay the same. A subgraph still needs a new version when the upgrade adds events or entities, and integrations must adopt changed behaviour (for v2: the accept step of two-step transfers, and propose/accept instead of the removed `transferProject`); see [docs/UPGRADE-v2.md](docs/UPGRADE-v2.md) section 7.

```
                    BEFORE                              AFTER

EAS ──► ResolverV2 ──► [Proxy: 0xABCD]      EAS ──► ResolverV2 ──► [Proxy: 0xABCD]
                             │                                            │
                        [Impl V1]                                    [Impl V2]
                        (old code)                                   (new code)
                                                                  same storage ✓
                                                              same proxy address ✓
```

#### Step-by-step: deployer actions

```
1. Write and audit RegistryV2.sol
        │
        └─► must inherit from RegistryV1 layout:
            - never reorder or remove existing state variables
            - append new variables BEFORE __gap
            - reduce __gap by N for each N new uint256-equivalent variable added

2. Deploy bare RegistryV2 implementation (initialize() is blocked by _disableInitializers)
        │
        └─► implV2Address

3. registry.upgradeToAndCall(implV2Address, "0x")   ← called from owner wallet
        │
        ├─► proxy now delegates to implV2
        ├─► all storage (watchers, projects, energy totals) is untouched
        └─► subgraph keeps the same proxy address (a new subgraph version only if events/entities changed)

4. Verify against a snapshot taken before step 3 (for v2: scripts/registry-v2-snapshot.ts,
   MODE=snapshot before, MODE=verify after; see docs/UPGRADE-v2.md section 3)
```

The v2 upgrade (per-UID records, suspension, two-step transfers) is documented step by step in [docs/UPGRADE-v2.md](docs/UPGRADE-v2.md): read-only snapshot, implementation deploy script, dry run on a fork that prints the `upgradeToAndCall` calldata for a Safe, the owner's transaction, read-only verification and rollback target; Amoy first, then Celo, then Polygon.

#### Storage safety rules (mandatory)

```
// Slots 0–1 are Ownable/Ownable2Step (_owner, _pendingOwner).
// V1 state variables (DO NOT TOUCH):
mapping(address => bool) private _authorizedResolvers;   // slot 2
mapping(uint64 => Watcher) private _watchers;            // slot 3
uint64 private _nextWatcherId;                           // slot 4
// ... (slots 5–20) ...
address private _energyTypeAdmin;                        // slot 21
// v1: uint256[50] private __gap;                        // slots 22–71

// V2 (current): 5 new variables → gap reduced from 50 to 45
mapping(bytes32 => AttestationRecord) private _attestationRecords; // slot 22
mapping(uint64 => bool) private _suspendedWatchers;               // slot 23
mapping(uint64 => address) private _pendingWatcherOwners;         // slot 24
address private _pendingEnergyTypeAdmin;                          // slot 25
mapping(uint64 => PendingProjectTransfer) private _pendingProjectTransfers; // slot 26 (2 slots per entry)
uint256[45] private __gap;                                        // slots 27–71
```

Rule: **consumed slots + remaining gap must always equal 50.** `test/RegistryUpgrade.test.ts` diffs the solc storage layout against the v1 baseline (`contracts/test/EnergyRegistryV1.sol`, a test-only copy of the v1 source at `e7f77d0`; step 1 of the upgrade reports whether the deployed implementation runs that code) and runs OpenZeppelin's `validateUpgrade`. Every later v2.x change is checked the same way against the v2 release (`contracts/test/EnergyRegistryV2Release.sol`, refreshed per release) by `test/RegistryUpgradeV2x.test.ts` ([v2.x storage baseline](docs/UPGRADE-v2.md#v2x-storage-baseline)).

**When to use:** adding new on-chain aggregation fields, changing registry data structures, fixing a state-management bug in `recordAttestation`/`recordReplacement`. Do not use for attestation validation changes — that is a resolver upgrade.

---

### What each upgrade affects

```
                     Energy type    Resolver upgrade    Registry upgrade
                     (runtime call) (new deploy)        (UUPS)
─────────────────────────────────────────────────────────────────────────
Proxy address          unchanged      unchanged           unchanged
Registry state         unchanged      unchanged           unchanged
Subgraph reindex       no             no                  if events change (*)
Watchers re-register   no             no                  no
Watchers update SDK    no             schemaUID only       if behaviour changes (**)
EAS schema             unchanged      new schema + UID     unchanged
Resolver address       unchanged      new address          unchanged
```

(*) The registry upgrade itself needs no reindex. The v2 subgraph, however, adds entities and fields, so it must be deployed as a new subgraph version that syncs from scratch from the network's start block (the data source address is unchanged). One request to the blockchain team (whoever deploys and operates the subgraph, i.e. holds `GRAPH_DEPLOY_KEY` of the Studio account) deploys the adapted subgraph and reindexes it; there is nothing to migrate in place.

(**) v2: `transferWatcherOwnership` / `transferEnergyTypeAdmin` now only propose, so integrations that hand over a watcher or the admin role must add `acceptWatcherOwnership` / `acceptEnergyTypeAdmin`. The one-step `transferProject` is removed: use `proposeProjectTransfer` (source owner) and `acceptProjectTransfer` (target owner). Attesting and every other call are unchanged.

---

## Subgraph

The Energy Attestation Service subgraph indexes all `EnergyRegistry` events and exposes them via a GraphQL API, enabling dashboards and analytics without reading directly from the chain.

**Studio subgraphs** (one per network, all built from `subgraph/` with `subgraph/networks.json`):

| Network | Graph network name | Studio slug | Start block |
|---|---|---|---|
| Polygon Mainnet | `matic` | `energy-attestation-service-polygon` | 84975722 |
| Celo Mainnet | `celo` | `energy-attestation-service-celo` | 63171252 |
| Polygon Amoy (testnet) | `polygon-amoy` | `energy-attestation-service-amoy` | 35894534 |

The start blocks are the subgraph's configuration (`subgraph/networks.json`); this repository does not record whether they equal the proxy deployment blocks. An independent indexer should start at the proxy's deployment block: the block of its first `Upgraded` log (emitted by the `ERC1967Proxy` constructor) or of its creation transaction on the explorer.

> The subgraph handles every registry v2 event (`WatcherSuspended`, `WatcherUnsuspended`, `WatcherOwnershipTransferStarted`, `EnergyTypeAdminTransferStarted`, `ProjectTransferProposed`, `ProjectTransferCancelled`) and no longer references `EnergyRevoked`. Version label `v0.0.6` (`subgraph/package.json` version `0.0.6`) was never deployed; it ships together with this support, so the label is unchanged. See [Suspension and global totals](#subgraph-suspension).

### Entities

| Entity | Description |
|---|---|
| `Protocol` | Global counters — total watchers, projects, attestations, and energy (suspended watchers excluded from the attestation and energy totals); `energyTypeAdmin`; `pendingEnergyTypeAdmin` (null when no proposal is open) |
| `Watcher` | Registered watcher with owner, project count, attestation count, and energy totals; `pendingOwner` (null when no proposal is open); `suspended`, `suspendedReason`, `suspendedAt`, `activeSuspension`, `suspensions`; `energyTypeIds` and `generatedByType` (bookkeeping for the suspension rule) |
| `WatcherSuspension` | One suspension episode (`*At` fields are block timestamps in Unix seconds): `reason`, `suspendedAt`, `suspendedAtBlock`, `suspendedTxHash`, and `unsuspendedAt` / `unsuspendedAtBlock` / `unsuspendedTxHash` (null while active). `id` = `txHash-logIndex` of `WatcherSuspended` |
| `WatcherEnergyTypeTotal` | Generated Wh of one watcher in one energy type (`id` = `watcherId-energyTypeId`); always current, also while the watcher is suspended |
| `Project` | Energy project with type, accumulated Wh, and attestation count; `pendingTransferTo` / `pendingTransferProposer` of the open transfer proposal (null when none, v2) |
| `EnergyAttestation` | Individual attestation with readings array, timestamps, and attester |
| `DailyEnergySnapshot` | Per-project daily aggregates for time-series charts |
| `EnergyType` | Registered energy generation types (solar_pv, wind_onshore, etc.) |
| `ProjectAttester` | Per-project attester whitelist entries |
| `WatcherAttester` | Watcher-wide attester whitelist entries |
| `WatcherOwnershipTransfer` | Historical ownership transfer log |

<a id="independent-indexers"></a>
### Independent indexers (without the subgraph)

- **Decoding.** Event signatures, indexed fields and `topics[0]`: [docs/ABI.md](docs/ABI.md); ABI: `abi/EnergyRegistry.json`. Read logs of the **proxy** address only. Every implementation the proxy ever ran is listed by its `Upgraded` logs; `scripts/registry-v2-snapshot.ts` (`MODE=snapshot`) also reports whether the current implementation's code is the v1 baseline of this repository. The v1 baseline emits the same event signatures as v2 minus the v2-only events (v1's `EnergyRevoked` was never emitted).
- **Normative vs subgraph choices.** The registry's state is normative: per-project and per-watcher totals must equal `getTotal*` at the same block. Protocol-wide and per-energy-type totals, the exclusion of suspended watchers, daily buckets, the 9999-12-31 snapshot range and the 3660-day fallback cap are the subgraph's choices; reproduce them only if you want the subgraph's numbers.
- **Implementation in effect.** For any log of the proxy, the implementation in effect is the one named by the last `Upgraded` log of the proxy before it in `(blockNumber, logIndex)` order. Take implementation addresses from these logs (or the EIP-1967 slot), not from a document. To tell whether an implementation is v2-capable, `eth_call` a v2-only view on the **implementation address itself**, e.g. `getPendingEnergyTypeAdmin()`: v2 code answers (it reads the implementation's own, empty storage), v1 code reverts because the function does not exist. To tell which version a **proxy** runs now, make the same call on the proxy (the SDK's integrity check probes `isWatcherSuspended(<the project's watcherId>)` the same way; every registry view returns a default for an unknown id instead of reverting, so any id works). A missing function reverts without data, and clients report it differently (geth: "execution reverted"; Hardhat and anvil: revert data `0x`; Nethermind: "VM execution error." with data `revert`), so do not treat any RPC error (timeout, rate limit, pruned state) as "v1".
- **Legacy units.** A unit is a v1 (legacy) unit if its UID was introduced (`uid` of `EnergyAttested` or `newUid` of `EnergyReplaced`) while the implementation in effect was not v2-capable; with a single upgrade, that is before the proxy's `Upgraded(<v2 implementation>)` log in `(blockNumber, logIndex)` order. After a rollback to v1 and a later re-upgrade, UIDs introduced during the rollback are legacy too. For UIDs written only through the deployed resolver, being legacy is equivalent to `hasAttestationRecord(uid)` being `false` (records are never deleted), but not in general: a directly authorized resolver that reuses a v1 UID under v2 gives that UID a record (see [Legacy UIDs](docs/UPGRADE-v2.md#legacy-uids)), so classify by the implementation in effect and event order. For a replacement of a legacy unit, `oldEnergyWh` is the caller-supplied value; apply it as emitted, because the on-chain totals did. The subgraph does not classify units at all: it applies `oldEnergyWh` as emitted.
- **Deregistration** (`ProjectDeregistered`) changes no total on-chain: keep the project's energy and attestations in every total.
- **Project transfers.** `ProjectTransferred` (v2: emitted by `acceptProjectTransfer`; v1: by `transferProject`) moves the project's totals from `fromWatcherId` to `toWatcherId` (equal ids: no-op). `ProjectTransferProposed` / `ProjectTransferCancelled` move nothing. The registry rejects proposals and accepts involving a suspended watcher, so a canonical log never shows one; after a reorg, replay in order from the common ancestor and the suspension state at each log is the right one.
- **Energy type removal.** `EnergyTypeRemoved` only clears the name and blocks new projects of that id; projects keep the numeric id and keep attesting. On-chain there is no per-type total. The subgraph keeps accumulating under the id and only flips `EnergyType.registered`; a re-registration overwrites the name (the history of names is in the events).
- **UID-rule violations** (see the [For indexers](#trust-model) rule). The on-chain totals already include the offending write, so an indexer that must match the chain applies the events as emitted and flags the project; the rule detects, it does not correct. A consumer that follows replacement chains must stop at a UID it has already seen.
- **Finality.** The contracts define no confirmation depth; pick one per chain and roll back on reorgs as described in the UID rule.

<a id="subgraph-suspension"></a>
### Suspension and global totals

The registry has no protocol-wide accumulator, so the subgraph's `Protocol` and `EnergyType` totals are computed by the subgraph alone, and they **exclude suspended watchers** (registry v2 `suspendWatcher`). Exact rules:

- **What is excluded.** `Protocol.totalGeneratedWh`, `Protocol.totalConsumedWh`, `Protocol.totalAttestations` and `EnergyType.totalGeneratedWh` count only watchers with `suspended == false`. `Protocol.totalWatchers` and `Protocol.totalProjects` count registrations and are not affected.
- **Never deleted.** Every per-watcher, per-project, per-attestation and daily-snapshot figure of a suspended watcher stays visible and keeps its exact value. `Watcher.suspended`, `suspendedReason` and `suspendedAt` describe the current suspension; `Watcher.suspensions` lists all of them (`WatcherSuspension`).
- **`WatcherSuspended`.** Subtracts the watcher's current contribution from the globals: its `totalConsumedWh`, its `attestationCount`, and for each energy type in `Watcher.energyTypeIds` the matching `WatcherEnergyTypeTotal.totalGeneratedWh` (from both `Protocol.totalGeneratedWh` and that `EnergyType.totalGeneratedWh`).
- **While suspended.** `EnergyReplaced` (the registry allows it) changes the watcher, project, per-type and daily-snapshot figures as usual but does **not** touch `Protocol` or `EnergyType`. `EnergyAttested`, `ProjectTransferred` involving the watcher and `ProjectRegistered` are rejected by the registry; if the index ever sees one for a suspended watcher the globals still ignore that watcher.
- **`WatcherUnsuspended`.** Adds the watcher's contribution back, using its figures at that moment (so replacements made while suspended are included).
- **Ordering.** Events are applied in log order, so suspend / replace / unsuspend in one block or transaction give the same result as in separate blocks. A repeated `WatcherSuspended` (or `WatcherUnsuspended`) for an already suspended (or active) watcher is ignored with a warning.
- **No negative totals.** `Protocol` and `EnergyType` totals, and also `Watcher.totalGeneratedWh`, `Watcher.totalConsumedWh` and `WatcherEnergyTypeTotal.totalGeneratedWh`, are floored at zero (a warning is logged); this can only trigger if the index is inconsistent.
- **Self-transfer.** `proposeProjectTransfer(projectId, sameWatcher)` + `acceptProjectTransfer(projectId, sameWatcher)` is valid on-chain and changes no figure; the subgraph treats `ProjectTransferred` with equal from/to watchers as a no-op for all totals and counts (`projectCount` included).
- **`Watcher.attestationCount`** is the sum of `attestationCount` of the watcher's projects (replacements do not count); it moves with a project on an accepted transfer (`ProjectTransferred`).

### Ownership proposals (registry v2)

`transferWatcherOwnership` and `transferEnergyTypeAdmin` only propose. `WatcherOwnershipTransferStarted` sets `Watcher.pendingOwner`; `EnergyTypeAdminTransferStarted` sets `Protocol.pendingEnergyTypeAdmin`. A newer proposal overwrites the previous one, exactly as on-chain. `Watcher.owner` / `Protocol.energyTypeAdmin` change, and the pending field is cleared (null), only on the accept events (`WatcherOwnershipTransferred` / `EnergyTypeAdminTransferred`); the `WatcherOwnershipTransfer` history records accepted transfers only. Proposal history is not indexed: only the current `pendingOwner` / `pendingEnergyTypeAdmin` is kept.

Project transfers work the same way: `ProjectTransferProposed` sets `Project.pendingTransferTo` (target watcher) and `Project.pendingTransferProposer`; `ProjectTransferred` (the accept) and `ProjectTransferCancelled` clear both. A proposal that went stale on-chain (the source watcher changed hands; accept reverts `StaleProjectTransfer`) stays visible here exactly as it stays in `getPendingProjectTransfer`: compare `pendingTransferProposer` with the source `Watcher.owner` to tell.

<a id="subgraph-timestamps"></a>
### Timestamps and robustness

The registry accepts any `uint64` period. The daily snapshots only cover periods whose `fromTimestamp` and `toTimestamp` are both at most 253402300799 (9999-12-31T23:59:59Z); a period outside that range, or a uniform-fallback period longer than 3660 days, gets no daily snapshot (a warning is logged, on apply and on undo alike) but all totals still follow the events. Indexing never aborts on such values.

### Daily snapshots and replacements

`DailyEnergySnapshot` buckets are **UTC days** (`id = <projectId>-<YYYY-MM-DD>` in UTC, `timestamp` = 00:00 UTC of that day).

- **Readings.** Reading `i` of an attestation covers `[from + i·interval, from + (i+1)·interval)` with `interval = (toTimestamp − fromTimestamp) / readings.length`. Its whole value goes to the UTC day in which that interval **starts**; a reading is never split across days. A project in UTC−5 that reports daily readings from 05:00 UTC therefore gets one snapshot per local calendar day; with hourly readings, the local hours 19:00–23:59 (00:00–04:59 UTC) land on the next UTC date.
- **Fallback.** If an attestation has no readings, or its readings do not sum to `energyWh` or do not fit the period, `energyWh` is spread over `[fromTimestamp, toTimestamp)` in proportion to the seconds in each UTC day. `toTimestamp` is exclusive, so a period ending at 00:00 UTC does not touch the next day. The shares always add up to `energyWh` exactly. The resolver always sends one reading per interval, so this path only guards against inconsistent data.
- **Replacements.** `EnergyReplaced` carries the new readings. The subgraph subtracts the replaced attestation's own stored distribution (same period, `energyWh` and readings it was applied with), stores the new readings on the replacement attestation and applies them. Chains of replacements (A → B → C) stay exact. Project, watcher, energy type and protocol totals move by `newEnergyWh − oldEnergyWh`, as the registry accumulators do (since v2 the event's `oldEnergyWh` is the value the registry actually subtracted: for a v2 unit the stored energy; for a legacy v1 unit the caller-supplied argument, which the contract does not check against the real energy; the subgraph always uses the event's value for totals and the indexed attestation's own values for the daily undo; for a legacy unit these two can differ, and then the daily snapshots no longer sum to the project total, with a warning logged). Energy type and protocol totals skip a suspended watcher (see above). Replacements do not count as new attestations.
- **Invariants.** For every project whose periods are inside the snapshot range (see [Timestamps and robustness](#subgraph-timestamps)) and whose replacements involve no legacy-unit `oldEnergyWh` divergence: sum of daily snapshots = sum of the readings of its active (not replaced) attestations = sum of their `energyWh` = `Project.totalGeneratedWh` (or `totalConsumedWh`). The invariant does **not** hold for periods skipped as out of range or longer than 3660 days in the uniform fallback (no snapshot is written, totals still follow), nor after a replacement of a legacy unit whose caller-supplied `oldEnergyWh` differs from the indexed `energyWh` (the official resolver passes the energy computed from the old attestation's readings, so this needs a directly authorized resolver). `DailyEnergySnapshot.attestationCount` is the number of active attestations touching that day.

### Example queries

**Protocol overview:**
```graphql
{
  protocol(id: "protocol") {
    totalWatchers
    totalProjects
    totalAttestations
    totalGeneratedWh
  }
}
```

**Attestations for a project:**
```graphql
{
  energyAttestations(
    where: { project: "1" }
    orderBy: fromTimestamp
    orderDirection: asc
  ) {
    id
    fromTimestamp
    toTimestamp
    energyWh
    readings
    energyType { name }
    attester
    replaced
  }
}
```

**Daily time-series for a project:**
```graphql
{
  dailyEnergySnapshots(
    where: { project: "1" }
    orderBy: timestamp
    orderDirection: asc
  ) {
    date
    generatedWh
    attestationCount
  }
}
```

### Subgraph development

The subgraph source lives in `subgraph/`. After any contract change that modifies events:

```bash
npm run compile          # recompile contracts
npm run copy-abi         # copy fresh ABI to subgraph/abis/
cd subgraph
npm ci
npm run codegen          # regenerate AssemblyScript types
npm run build            # compile to WASM
npm test                 # Matchstick unit tests (graph test)
```

Deploy to The Graph Studio (needs `GRAPH_DEPLOY_KEY` of the Studio account that owns the three subgraphs; it is not stored in this repository; the `--network` flag picks the address and start block from `networks.json` and rewrites `subgraph.yaml` in place, so discard that change afterwards with `git checkout subgraph.yaml`):

```bash
npm run deploy:polygon -- --version-label v0.0.6
npm run deploy:celo    -- --version-label v0.0.6
npm run deploy:amoy    -- --version-label v0.0.6
```

The version label follows the `// vX.Y.Z` header of `src/mapping.ts` and the `version` in `subgraph/package.json`.

`tests/fixtures/uruaco-2024-01.ts` holds real Polygon events (one attestation and its replacement) and is generated read-only from public receipts with `node scripts/build-replay-fixture.mjs [rpcUrl]`.

---

## Supported Networks

**Reference** (contract deployment addresses)


| Network                | EAS                                          | SchemaRegistry                               |
| ---------------------- | -------------------------------------------- | -------------------------------------------- |
| Polygon Mainnet        | `0x5E634ef5355f45A855d02D66eCD687b1502AF790` | `0x7876EEF51A891E737AF8ba5A5E0f0Fd29073D5a7` |
| Polygon Amoy (testnet) | `0xb101275a60d8bfb14529C421899aD7CA1Ae5B5Fc` | `0x23c5701A1BDa89C61d181BD79E5203c730708AE7` |
| Celo Mainnet           | `0x72E1d8ccf5299fb36fEfD8CC4394B8ef7e98Af92` | `0x5ece93bE4BDCF293Ed61FA78698B594F2135AF34` |

**Deployed contracts**

| Network                | EnergyRegistry                               | EnergyAttestationResolver                    | Schema UID                                                           |
| ---------------------- | -------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| Celo Mainnet           | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` | `0xb9c136082a935b39c6e276ea137ac489bdc090aac17a116347c7ea90442ef7e0` |
| Polygon Mainnet        | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` | `0xb9c136082a935b39c6e276ea137ac489bdc090aac17a116347c7ea90442ef7e0` |
| Polygon Amoy (testnet) | `0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39` | `0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3` | `0x4673141c77c3d54962edf6ef7f25a0c62656f9bd08138b4c4f9561413c235435` |

Polygon and Celo share the registry and resolver addresses (not a copy-paste error): the same deployer account, `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9`, created them with plain `CREATE` at the same nonces on both chains, and the schema UID is identical because it depends only on the schema string, the resolver address and the `revocable` flag. The machine-readable source is `deployment-addresses.json`.


---

## Prerequisites

- Node.js 22.10+ (LTS recommended)
- A wallet private key with testnet/mainnet funds for gas
- For Polygon Amoy: get free MATIC from the [Polygon Amoy faucet](https://faucet.polygon.technology)

---

## Setup

```bash
npm install
```

Copy the environment template and fill in your values:

```bash
cp .env.example .env
```

`.env` fields:

```
PRIVATE_KEY_DEPLOYER=0x...  # deployer / contract owner wallet private key
PRIVATE_KEY_WATCHER=0x...   # watcher owner / attester wallet private key
REGISTRY_ADDRESS=0x...      # filled after step 2
RESOLVER_ADDRESS=0x...      # filled after step 2
SCHEMA_UID=0x...            # filled after step 3
```

---

## Deployment Guide (operators)

Use this flow if you are **deploying the contracts yourself** (e.g. as an operator or protocol owner). The example below uses Polygon Amoy testnet; replace `amoy` with `polygon` or `celo` for production.

### Step 1 — Compile

```bash
npx hardhat compile
```

### Step 2 — Deploy both contracts

```bash
npx hardhat run scripts/deploy.ts --network amoy
```

This deploys the `EnergyRegistry` implementation + `ERC1967Proxy` (calling `initialize` in the same transaction), then deploys `EnergyAttestationResolver` and authorizes it on the registry. Everything is saved to `deployments/amoy.json`.

The script prints two registry addresses:
- **implementation** — the bare logic contract (needed for Etherscan verification only)
- **proxy** — the permanent address that everything else uses

Copy the **proxy** address into `REGISTRY_ADDRESS` and the resolver address into `RESOLVER_ADDRESS` in your `.env`.

> **Wallet roles:** On real networks, Hardhat is configured to use:
>
> - `PRIVATE_KEY_DEPLOYER` as the **deployer/owner** wallet (used by `scripts/deploy.ts`)
> - `PRIVATE_KEY_WATCHER` as the **watcher owner / attester** wallet (used by `scripts/setup.ts`, `scripts/attest.ts`, `scripts/query-watcher.ts`)
>
> This separation lets you exercise realistic permission levels in tests and scripts (owner vs watcher vs attester).

### Step 3 — Register the schema

Set `RESOLVER_ADDRESS` and `REGISTRY_ADDRESS` in `.env` first, then:

```bash
npx hardhat run scripts/register-schema.ts --network amoy
```

This registers the following schema on EAS:

```
uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI
```

Copy the printed `Schema UID` into `SCHEMA_UID` in your `.env`. The schema UID is deterministic: `keccak256(abi.encodePacked(schema, resolver, revocable))` (the script registers with `revocable = true`). Registering the same schema, resolver and flag again on the same network reverts with `AlreadyExists()`; nothing is duplicated.

### Step 4 — Register your watcher and project

```bash
npx hardhat run scripts/setup.ts --network amoy
```

The script is interactive. It first asks what you want to do:

```
What would you like to do?
  1) Register a new watcher
  2) Register a new project
```

**Option 1 — Register a watcher**

```
Watcher name: My Energy Co

✓ Watcher registered!
  Watcher ID : 1
  Name       : My Energy Co
```

Note the watcher ID — you'll need it to register projects.

**Option 2 — Register a project**

```
Watcher ID: 1
Project name: Solar Farm Alpha

Project energy type:
   0  consumer  (grid import, operational load, etc.)
   1  solar_pv
   2  wind_onshore
   ...
  13  hydrogen_fuel_cell
Enter type ID: 1

Attester wallet address (leave blank to use your wallet 0xAbc...):

✓ Project registered!
  Project ID   : 1
  Name         : Solar Farm Alpha
  Energy type  : solar_pv (1)
  Watcher ID   : 1
  Attester     : 0xAbc...
```

The attester defaults to your watcher wallet if left blank. Note the project ID — you'll need it to submit attestations.

> **Security tip:** Consider using a Gnosis Safe as the watcher owner instead of a plain EOA — see the [Security: Watcher Ownership](#security-watcher-ownership) section.

---

## Using an existing deployment (watchers & testers)

Use this flow if the contracts are **already deployed** and you just want to:

- point your `.env` to an existing `EnergyRegistry` / `EnergyAttestationResolver`,
- use your own watcher wallet to register a watcher and projects,
- submit a few example attestations.

### Step A — Point `.env` at the deployment

Take these from [Supported Networks](#supported-networks) (or `deployment-addresses.json`) for the public deployments, or ask the operator of a private one:

- `REGISTRY_ADDRESS`
- `RESOLVER_ADDRESS`
- `SCHEMA_UID`

Then update your `.env`:

```bash
PRIVATE_KEY_WATCHER=0x...   # your watcher / attester wallet
REGISTRY_ADDRESS=0x...      # registry proxy (Supported Networks)
RESOLVER_ADDRESS=0x...      # resolver (Supported Networks)
SCHEMA_UID=0x...            # schema UID (Supported Networks)
```

> You do not use the deployer wallet as a watcher/tester against an existing deployment, but `PRIVATE_KEY_DEPLOYER` must still hold a valid private key: `hardhat.config.ts` lists both keys as the network's accounts, and Hardhat resolves both on the first request of a `--network` connection. A throwaway key with no funds is enough; these scripts sign with the watcher key. The RPC endpoints are fixed in `hardhat.config.ts` (Amoy `https://polygon-amoy-bor-rpc.publicnode.com`, Celo `https://forno.celo.org`, Polygon `https://polygon-bor-rpc.publicnode.com`).

### Step B — Register your watcher & project

Run the same setup script with your watcher key in `PRIVATE_KEY_WATCHER` (and any valid key in `PRIVATE_KEY_DEPLOYER`, see above):

```bash
npx hardhat run scripts/setup.ts --network amoy
```

The prompts and outputs are identical to the deployment flow: first register a watcher (Option 1), then a project (Option 2). Note the watcher ID and project ID for later.

> The attester defaults to your watcher wallet when you leave the attester address blank.

### Step C — Submit an attestation

Make sure `SCHEMA_UID` is set in `.env`, then:

```bash
npx hardhat run scripts/attest.ts --network amoy
```

The script is fully interactive and guides you through each field:

```
Network  : amoy
Attester : 0xAbc...

Energy report JSON path [default: examples/energy_report.json]:
  → Project: generator (solar_pv)
  → No prior attestations — first attestation can start at any timestamp

─────────────────────────────────────────────
  Attestation summary
  Project ID  : 11
  Type        : generator (solar_pv)
  Mode        : NEW
  Period      : 1773792001 → 1773878401 (derived)
  Readings    : 24 × 60 min
  Energy      : 9,443 Wh
  Method      : manual
─────────────────────────────────────────────

Submit? (y/N): y

Submitting...

✓ Attestation submitted!
  Tx hash: 0x...
```

**Notes:**

- `energyType` is no longer prompted — it is read from the project registration and shown as context only
- The script loads readings from a JSON report file (`examples/energy_report.json` by default — edit its `project_id` and `from_timestamp` for your project); a manual entry mode is also available
- Reporting period and energy are derived from `fromTimestamp`, `readingCount`, and `readingIntervalMinutes`
- Collection method defaults to `manual` if not set in the report file
- Metadata URI is optional — paste an IPFS CID or HTTPS URL to attach supporting evidence, or leave blank
- The script calls `getProjectLastTimestamp(projectId)` before submitting and displays the expected `fromTimestamp`
- Pass `--replace <uid>` to correct an existing attestation instead of creating a new one
- The summary shows `Mode: NEW` or `Mode: REPLACE` accordingly

### Step D — Query on-chain totals

To verify the attestation was recorded and check energy totals for your watcher:

```bash
npx hardhat run scripts/query-watcher.ts --network amoy
```

The script will prompt for a watcher ID and print a full summary:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  Watcher #1: My Energy Co
  Owner: 0xAbc...
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Watcher totals
    Generated : 5.000 kWh  (5,000 Wh)
    Consumed  : 0 Wh

  Projects (1)
  ────────────────────────────────────────────────

  Project #1: Solar Farm Alpha  [active]  [generator]
    Generated : 5.000 kWh  (5,000 Wh)
```

To skip the prompt, pass the watcher ID via env var:

```bash
WATCHER_ID=1 npx hardhat run scripts/query-watcher.ts --network amoy
```

### Step E — Verify on EAS Explorer

After attesting, search by your wallet address or schema UID to see all attestations.

**Polygon Amoy (testnet)**

- Attestations: [polygon-amoy.easscan.org](https://polygon-amoy.easscan.org)
- Transactions: [amoy.polygonscan.com](https://amoy.polygonscan.com)

**Polygon Mainnet**

- Attestations: [polygon.easscan.org](https://polygon.easscan.org)
- Transactions: [polygonscan.com](https://polygonscan.com)

**Celo Mainnet**

- Attestations: [celo.easscan.org](https://celo.easscan.org)
- Transactions: [celoscan.io](https://celoscan.io)

---

## Linting

The project has two linters configured — one for Solidity and one for TypeScript.

### Run both

```bash
npm run lint
```

### Solidity — Solhint

```bash
npm run lint:sol
```

Checks all contracts in `contracts/**/*.sol`. Rules enforced:

- Compiler version pinned to `0.8.28`
- Immutable variables must be `SNAKE_CASE`
- Struct fields ordered for storage slot packing
- `++i` increment style in loops (gas saving)

### TypeScript — ESLint

```bash
npm run lint:ts
```

Checks all files in `scripts/` and `test/`. Uses `typescript-eslint` with unused variable warnings. Generated artifacts (`artifacts/`, `cache/`, `typechain-types/`) are ignored.

---

## Running Tests

```bash
npx hardhat test
```

The suite prints its own count (`npm test` / `npx hardhat test`); it covers:

**Core Attestation & Chain Enforcement:**

- Watcher registration, ownership transfer, and project transfer
- Attester management (per-project and watcher-wide)
- Project registration and deregistration — including `energyType` validation at registration time
- Project type (generator vs consumer) — routing via `energyType`, `getProjectType`, `getProjectEnergyType`
- Attestation validation (energy, timestamps, method, access control)

**Sequential Attestation Enforcement:**

- Linear chain validation — `toTimestamp(N) == fromTimestamp(N+1)` gapless enforcement
- First attestation can start at any timestamp (chain origin)
- Subsequent attestations must start at chain tip (`getProjectLastTimestamp`)
- Rejections for gaps: `NonSequentialAttestation` when `fromTimestamp != expectedFrom`
- Chain independence: Project A's chain does not affect Project B

**Replacement Mechanism:**

- Corrections via replacement — same period, `refUID` linkage, accumulator adjustment
- Atomic accumulator updates (subtract old, add new in one transaction)
- Replacement chain tracking via `getReplacementUID` — follow the audit trail
- Period enforcement: replacement period must match original exactly
- Authorization: any project/watcher-wide attester can replace (not just original)
- Edge cases: cannot replace already-replaced attestations, replacements don't change chain tip
- Chained replacements: A→B→C via successive `refUID` links

**No Direct Revocation:**

- `EAS.revoke()` blocked at resolver level with `DirectRevocationBlocked` error
- All corrections must use replacement mechanism (preserves chain integrity)

**Additional Coverage:**

- Energy type registry — admin role, register, remove, transfer admin
- Tenant isolation (Watcher A cannot interfere with Watcher B)
- Watcher and project energy accumulators (accumulation + replacement adjustment)
- Duplicate period detection (same project/period rejected) + strict start-time uniqueness
- `getWatcherProjects` (returns all project IDs, including deregistered)
- Project metadata URI (set/update/access control, isolated per project)
- Attestation metadata URI (optional IPFS/HTTPS URI per attestation, emitted in event)
- Resolver authorization (only authorized resolvers can write to the registry)
- Emergency pause (gates attestations and replacements)
- Batch operations and boundary values
- Deregistered project behavior (blocking new attestations and replacements)

**Registry v2 and upgrade safety:**

- Per-UID records, uint192 bound, stored-value subtraction and the legacy fallback; record write guards (empty period, zero UID, UID reuse)
- Two-step watcher ownership, energy type admin and project transfers (one-step `transferProject` removed); energy type hygiene
- Watcher suspension matrix (including a project-transfer laundering attempt)
- v1 → v2 upgrade of a populated proxy: every view unchanged, legacy duplicate/replacement/lookup behavior, storage-layout diff, OpenZeppelin `validateUpgrade`
- v2 release → v2.x (this tree): storage-layout diff, `validateUpgrade`, a populated release proxy (suspensions, pending proposals, records) upgraded with every view unchanged, resolver code unchanged (`test/RegistryUpgradeV2x.test.ts`)
- Gas snapshot of v1 vs v2 through the real EAS contracts (`test/Gas.test.ts`)
- Upgrade dry-run helpers: remote chain id over a mock JSON-RPC server (redirects refused), address lookup and empty overrides, `KNOWN_ATTESTATION` parsing, `MAX_IDS` (`test/DryRunLib.test.ts`); the dry-run simulation on a v1 proxy, a v2 proxy with live v2 state (v2 → v2.x) and a rolled-back proxy (re-upgrade), each with no failing line (`test/DryRunSim.test.ts`)
- Read-only snapshot / verify of a v1 proxy around the upgrade: event replay per event type, each event checked against the expected state (previous values, suspension, energy types, replacement of the current UID only; forged slots that a later event depends on fail), attestation storage of the window read back (links, period starts and periods, records and their absence), duplicate probes, probe derivation from attester events, activity of every kind before and after the upgrade, writes without events, missing or repeated upgrades, `Initialized`, resolver authorization at the upgrade block, re-upgrade after a rollback and v2 → v2.x, slot-22 records derived from the snapshot's event scan (`RECORDS_FROM_BLOCK`; forged or not derivable records fail) (`test/RegistrySnapshot.test.ts`); implementation deploy path and guards (`test/DeployImplLib.test.ts`); generated ABI and `docs/ABI.md` drift (`test/AbiExport.test.ts`)

---

## Scripts Reference

Quick lookup of available deployment and interaction scripts.


| Script                       | Purpose                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `scripts/deploy.ts`          | Fresh stack: `EnergyRegistry` implementation + proxy, `EnergyAttestationResolver`, authorize resolver |
| `scripts/register-schema.ts` | Register the energy schema on EAS SchemaRegistry                           |
| `scripts/setup.ts`           | Interactive — register a watcher or a project with attester                |
| `scripts/attest.ts`          | Interactive — submit an energy attestation with guided prompts             |
| `scripts/query-watcher.ts`   | Print a full energy summary for a watcher (totals + per-project breakdown) |
| `scripts/seed.ts`            | Testnet demo data: one watcher, two projects, 10 days of hourly readings   |
| `scripts/upgrade-registry-dry-run.ts` | Print the registry `upgradeToAndCall` calldata and simulate it on a fork (v1 → v2, a re-upgrade after a rollback, or v2 → v2.x; simulation in `scripts/dry-run-sim.ts`): post-upgrade checks against the state read before the upgrade plus an end-to-end attestation and replacement through EAS (no keys, nothing broadcast) |
| `scripts/deploy-registry-v2-impl.ts` | Deploy the registry v2 implementation only (`npm run deploy:registry-v2-impl:<network>`); checks chain id and a clean tree (`ALLOW_DIRTY=1` on Amoy only), prints commit, address and verify command; both `PRIVATE_KEY_*` variables must resolve |
| `scripts/registry-v2-snapshot.ts` | Read-only, no key: `MODE=snapshot` records the pre-upgrade state and rollback target, `MODE=verify` replays the registry events since the snapshot, checks each against the expected state and compares the recorded fields after the upgrade (attester rights only for probe addresses; per-UID records for the UIDs of the `RECORDS_FROM_BLOCK` event scan; see docs/UPGRADE-v2.md step 6) (exit 0 pass / 1 fail / 2 error) |
| `scripts/export-abi.ts` | Regenerate `abi/*.json` and `docs/ABI.md` (`npm run export-abi`) |



---

## Security Notes

- **Per-project attester whitelisting** — a compromised IoT device can only affect its specific project, not the whole watcher
- **Duplicate period detection** — prevents double-counting; same period can only be attested once per project; use the replacement mechanism to correct. Additionally, the registry enforces **strict start-time uniqueness**: only one attestation per `(projectId, fromTimestamp)` even if durations differ.
- **No direct revocation** — `EAS.revoke()` is blocked at the resolver level; corrections are only possible via the replacement mechanism, preserving sequential chain integrity
- **Metadata URI** — only the watcher owner can update the metadata URI; use IPFS for immutable certificate snapshots
- **Emergency pause** — call `pause()` on the resolver from the resolver owner wallet if a bug is discovered; all attestations and replacements through that resolver are blocked while paused (`EnforcedPause()`); revoking already-replaced attestations stays possible
- **Watcher suspension** — the registry owner can suspend a misbehaving watcher: new attestations, project registration and project transfers are blocked; replacements, attester management, metadata, deregistration, ownership proposals and their acceptance stay allowed; suspension itself never alters history (replacements can still change the suspended watcher's totals)
- **Project transfer needs the target's consent (v2)** — the source owner proposes, the target owner accepts naming the target it reviewed; a proposal goes stale if the source watcher changes hands or loses the project. The proposal does not fix the per-project attesters: the accepter must review them after accepting (see [project transfer](#multi-tenant-architecture), point 8)
- **Registry owner is fully trusted** — its five powers: upgrade the implementation (can rewrite history; the only event is `Upgraded`), authorize any address as a resolver (which can then call `recordAttestation` / `recordReplacement` directly and change any project's totals and current attestations), deauthorize resolvers (halts all attestations), suspend/unsuspend watchers, transfer ownership. Watchers are isolated from each other, not from the owner. Use a multisig behind a timelock for this role (see the [trust model](#trust-model))
- **Registry address is permanent** — never redeploy the registry; all historical data, accumulators, and event history live behind its proxy. Its implementation can be upgraded (UUPS, owner only, storage-compatible) without moving any state
- **Resolver is replaceable** — deploy a new resolver, authorize it, register a new schema, notify watchers of the new schema UID
- **Contract ownership** — use `transferOwnership()` then `acceptOwnership()` (two-step via `Ownable2Step`) to hand off the registry owner role (the five powers in the [trust model](#trust-model)) or the resolver owner role (pause); `renounceOwnership` is permanently disabled on both contracts
- **Watcher ownership** — use `transferWatcherOwnership()` + `acceptWatcherOwnership()` for key rotation; there is no recovery if the watcher owner key is lost, so use a hardware wallet or multisig

---

## License

MIT