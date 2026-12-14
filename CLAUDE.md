# Energy Attestation Service

## Project Overview

An on-chain public good that allows any energy-related project to attest energy data publicly using the Ethereum Attestation Service (EAS). Built as part of Ethereum For The World's Solution Development Grants for Suno. The goal is to become an on-chain energy reporting standard.

**Repo scope**: Solidity contracts + deployment/interaction scripts. Off-chain signer module and SDK live in separate repos.

## Tech Stack

- **Framework**: Hardhat
- **Solidity**: 0.8.28
- **EAS Contracts**: `@ethereum-attestation-service/eas-contracts`
- **Target Networks**: Polygon and Celo mainnets, Polygon Amoy testnet (addresses in `deployment-addresses.json`)
- **Attestation Mode**: On-chain only

## EAS Contract Addresses

### Celo Mainnet
- **EAS**: `0x72E1d8ccf5299fb36fEfD8CC4394B8ef7e98Af92`
- **SchemaRegistry**: `0x5ece93bE4BDCF293Ed61FA78698B594F2135AF34`


### Other Networks (future)
- **Polygon EAS**: `0x5E634ef5355f45A855d02D66eCD687b1502AF790`
- **Polygon SchemaRegistry**: `0x7876EEF51A891E737AF8ba5A5E0f0Fd29073D5a7`
- **Sepolia EAS**: `0xC2679fBD37d54388Ce493F1DB75320D236e1815e`
- **Sepolia SchemaRegistry**: `0x0a7E2Ff54e76B8E6659aedc9103FB21c038050D0`

## Architecture

### Core Components

1. **EAS Schema** -- Registered on EAS SchemaRegistry, defines the energy attestation data structure
2. **EnergyAttestationResolver** -- Custom resolver attached to the schema (immutable once deployed): attester whitelisting checks and data validation; it delegates all attestation state to the registry and holds only its owner, pending owner and paused flag
3. **EnergyRegistry** -- UUPS-upgradeable state contract (proxy address is permanent): watchers, projects, attesters, per-UID records, accumulators, all events. Current implementation is v2 (see `docs/UPGRADE-v2.md`)
4. **Deployment & interaction scripts** -- Hardhat scripts for deploying, registering schemas, and submitting attestations

### Schema Design

```
uint64 projectId, uint32 readingCount, uint32 readingIntervalMinutes, uint256[] readings, uint64 fromTimestamp, string method, string metadataURI
```

- `projectId`: Identifier for the energy project
- `readings`: per-interval energy in Wh; `readingCount` must equal `readings.length`
- `fromTimestamp`: start (Unix seconds, UTC); the resolver derives the exclusive end `toTimestamp = fromTimestamp + readingCount * readingIntervalMinutes * 60` and `energyWh = sum(readings)`
- `method`: Data collection method (`"manual"`, `"iot"`, `"estimated"`, etc.)
- `metadataURI`: optional evidence URI (`""` for none)

Batch reporting is supported via EAS's `multiAttest()` for submitting multiple periods at once.

### Resolver Contract Responsibilities

- **Access control**: Maintain a whitelist of authorized attesters (IoT devices, auditors, project operators)
- **Project registry**: Track registered projects with metadata
- **Data validation**: Reject invalid attestations (empty method, zero reading count/interval, length mismatch, unregistered projects); zero energy is valid
- **State aggregation**: The registry tracks totals per project and per watcher (no protocol-wide total on-chain)
- **Corrections**: Via replacement (new attestation with `refUID`); direct revocation is blocked unless the attestation was already replaced

### Key EAS Patterns to Follow

- Import from `@ethereum-attestation-service/eas-contracts` -- do NOT reimplement EAS functionality
- Resolver extends `SchemaResolver` base contract from EAS
- Use `IEAS`, `AttestationRequest`, `AttestationRequestData` for creating attestations
- Use `NO_EXPIRATION_TIME` and `EMPTY_UID` constants from `Common.sol`
- Use `refUID` for linked attestations (e.g., corrections referencing original)
- Attestation data is ABI-encoded: `abi.encode(projectId, fromTimestamp, toTimestamp, energyWh, method)`

### Resolver Base Contract Pattern

```solidity
import { SchemaResolver } from "@ethereum-attestation-service/eas-contracts/contracts/resolver/SchemaResolver.sol";
import { IEAS, Attestation } from "@ethereum-attestation-service/eas-contracts/contracts/IEAS.sol";

contract EnergyAttestationResolver is SchemaResolver {
    constructor(IEAS eas) SchemaResolver(eas) {}

    function onAttest(Attestation calldata attestation, uint256 value) internal override returns (bool) {
        // Validate attester, decode & validate data, update state
    }

    function onRevoke(Attestation calldata attestation, uint256 value) internal override returns (bool) {
        // Handle revocation logic
    }
}
```

## Project Structure

```
contracts/
  EnergyAttestationResolver.sol   # Resolver: whitelist checks + validation (immutable)
  EnergyRegistry.sol              # UUPS state contract (v2)
  IEnergyRegistry.sol             # Interface used by the resolver
  test/EnergyRegistryV1.sol       # TEST-ONLY copy of the v1 implementation (upgrade baseline)
scripts/
  deploy.ts                       # Deploy resolver contract
  register-schema.ts              # Register schema on EAS SchemaRegistry
  attest.ts                       # Submit energy attestations
test/
  EnergyAttestationResolver.test.ts
hardhat.config.ts
```

## Commands

- `npx hardhat compile` -- Compile contracts
- `npx hardhat test` -- Run tests
- `npx hardhat test --grep "pattern"` -- Run specific tests
- `npx hardhat run scripts/deploy.ts --network <network>` -- Deploy

## Development Guidelines

- Inherit and reuse EAS functionality -- don't reinvent what EAS provides
- Use Wh (watt-hours) as uint256 instead of kWh floats for on-chain precision
- Attestations are immutable -- corrections are done by replacement (`refUID`), never by direct revocation
- Keep the resolver focused: attester access control and data validation. All attestation state (watchers, projects, attesters, records, totals) lives in the registry; the resolver itself holds only its owner, pending owner and paused flag. Everything else stays in EAS
- The registry owner is fully trusted: through an upgrade or a directly authorized resolver (`authorizeResolver` + direct `recordAttestation`/`recordReplacement` calls) it can change any watcher's data, and `deauthorizeResolver` halts all attestations. Watchers are isolated from each other, not from the owner. Never document otherwise
- Schema is registered once per network; the schema UID is deterministic
- Use `multiAttest()` for batch submissions (several consecutive periods in one transaction)
