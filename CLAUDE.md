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

## Networks and addresses

All three networks are deployed (2026-03-31 Amoy, 2026-04-01 Polygon and Celo). The source of truth for
this repo's contracts is `deployment-addresses.json`; the EAS addresses come from `scripts/eas-addresses.ts`.

| Network (chain id) | EAS | SchemaRegistry | Registry proxy | Resolver |
|---|---|---|---|---|
| Polygon (137) | `0x5E634ef5355f45A855d02D66eCD687b1502AF790` | `0x7876EEF51A891E737AF8ba5A5E0f0Fd29073D5a7` | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` |
| Celo (42220) | `0x72E1d8ccf5299fb36fEfD8CC4394B8ef7e98Af92` | `0x5ece93bE4BDCF293Ed61FA78698B594F2135AF34` | `0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1` | `0x5d2f202cAE2D321C5f595baaE359956c3a9Ff02D` |
| Polygon Amoy (80002, testnet) | `0xb101275a60d8bfb14529C421899aD7CA1Ae5B5Fc` | `0x23c5701A1BDa89C61d181BD79E5203c730708AE7` | `0x059D4655941204cf6aaC1cF578Aa9dc5D3ed6B39` | `0x7DF77a7EA812c731Df67559D0277CCdF7A9eEbc3` |

Polygon and Celo share the registry and resolver addresses because the same deployer account
(`0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9`) deployed them with plain `CREATE` at the same nonces;
the schema UID is then identical too (`0xb9c1…f7e0`). Sepolia is not a target of this repo.

## Architecture

### Core Components

1. **EAS Schema** -- Registered on EAS SchemaRegistry, defines the energy attestation data structure
2. **EnergyAttestationResolver** -- Custom resolver attached to the schema (immutable once deployed): attester whitelisting checks and data validation; it delegates all attestation state to the registry and holds only the immutable EAS and registry addresses, its owner, pending owner and paused flag
3. **EnergyRegistry** -- UUPS-upgradeable state contract (proxy address is permanent): watchers, projects, attesters, per-UID records, accumulators, all events. The source tree's implementation is v2; the deployed proxies run v1 until the upgrade (see `docs/UPGRADE-v2.md`)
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

- **Access control**: Check the attester against the registry's whitelists (`isProjectAttester` / `isWatcherAttester`); the resolver keeps no list itself
- **Project check**: Read the project from the registry (`isProjectRegistered`, `getProjectWatcherId`); projects, watchers and metadata live in the registry. The deployed resolver predates v2 and does not call `getProjectContext` (a v2 view for future resolvers)
- **Data validation**: Reject invalid attestations (empty method, zero reading count/interval, length mismatch, unregistered projects); zero energy is valid
- **Pause**: The resolver owner can `pause()` new attestations and replacements (`EnforcedPause()`); revocations are not paused
- **State**: No attestation state in the resolver (only the immutable EAS and registry addresses, its owner, pending owner and paused flag). The registry tracks totals per project and per watcher (no protocol-wide total on-chain)
- **Corrections**: Via replacement (new attestation with `refUID`); direct revocation is blocked unless the attestation was already replaced

### Key EAS Patterns to Follow

- Import from `@ethereum-attestation-service/eas-contracts` -- do NOT reimplement EAS functionality
- Resolver extends `SchemaResolver` base contract from EAS
- Use `IEAS`, `AttestationRequest`, `AttestationRequestData` for creating attestations
- Use `NO_EXPIRATION_TIME` and `EMPTY_UID` constants from `Common.sol`
- Use `refUID` for linked attestations (e.g., corrections referencing original)
- Attestation data is the ABI encoding of the 7 schema fields, in order: `abi.encode(projectId, readingCount, readingIntervalMinutes, readings, fromTimestamp, method, metadataURI)`. `toTimestamp` and `energyWh` are not encoded: the resolver derives them

### Resolver Base Contract Pattern

```solidity
import { SchemaResolver } from "@ethereum-attestation-service/eas-contracts/contracts/resolver/SchemaResolver.sol";
import { IEAS, Attestation } from "@ethereum-attestation-service/eas-contracts/contracts/IEAS.sol";

contract EnergyAttestationResolver is SchemaResolver, Ownable2Step, Pausable {
    IEnergyRegistry private immutable _REGISTRY;

    constructor(IEAS eas, IEnergyRegistry registry_) SchemaResolver(eas) Ownable(msg.sender) { ... }

    function onAttest(Attestation calldata attestation, uint256 value) internal override returns (bool) {
        // Not paused; project registered; attester authorized; decode + validate; record in the registry
        // (recordAttestation, or recordReplacement when refUID != 0)
    }

    function onRevoke(Attestation calldata attestation, uint256 value) internal override returns (bool) {
        // Only an attestation already replaced may be revoked (DirectRevocationBlocked otherwise)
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
  test/EnergyRegistryV2Release.sol, test/EnergyAttestationResolverV2Release.sol
                                  # TEST-ONLY copies of the v2 release (v2.x storage baseline; refresh per release)
abi/                              # Generated ABIs (npm run export-abi); docs/ABI.md lists every function, event and error (constructors and the resolver's payable receive() are only in abi/*.json)
scripts/
  deploy.ts                       # Fresh stack: registry implementation + proxy + resolver, then authorizeResolver
  deploy-registry-v2-impl.ts      # v2 implementation only (no proxy change), for the upgrade
  registry-v2-snapshot.ts         # Read-only pre-upgrade snapshot / post-upgrade verify (RPC_URL, no signer)
  upgrade-registry-dry-run.ts     # Upgrade rehearsal on an in-process chain or a fork (v1 -> v2, re-upgrade, v2 -> v2.x)
  dry-run-sim.ts                  # Its simulation and post-upgrade checks (tested in test/DryRunSim.test.ts)
  register-schema.ts              # Register schema on EAS SchemaRegistry
  attest.ts                       # Submit energy attestations
test/                             # One file per area (resolver, registry v2, upgrade, gas, scripts); see npm test
subgraph/                         # The Graph subgraph (own package and tests)
hardhat.config.ts
```

## Commands

- `npx hardhat compile` -- Compile contracts
- `npx hardhat test` -- Run tests
- `npx hardhat test --grep "pattern"` -- Run specific tests
- `npx hardhat run scripts/deploy.ts --network <network>` -- Deploy a fresh stack (implementation + proxy + resolver + authorize)
- `npm run export-abi` -- Regenerate `abi/*.json` and `docs/ABI.md` (a test fails if they drift)

## Development Guidelines

- Inherit and reuse EAS functionality -- don't reinvent what EAS provides
- Use Wh (watt-hours) as uint256 instead of kWh floats for on-chain precision
- Attestations are immutable -- corrections are done by replacement (`refUID`). A current attestation cannot be revoked directly (`DirectRevocationBlocked`); only one that was already replaced can be revoked
- Keep the resolver focused: attester access control and data validation. All attestation state (watchers, projects, attesters, records, totals) lives in the registry; the resolver itself holds only the immutable EAS and registry addresses, its owner, pending owner and paused flag. Everything else stays in EAS
- The registry owner is fully trusted: through an upgrade it can change any storage (watchers, owners, attesters, totals; the only event is `Upgraded`), and through a directly authorized resolver (`authorizeResolver` + direct `recordAttestation`/`recordReplacement` calls) it can change any project's totals and current attestations; `deauthorizeResolver` halts all attestations. Watchers are isolated from each other, not from the owner. Never document otherwise
- Two more privileged roles, also trusted: the energy type admin (registers/removes energy type ids, which relabels every project of that id) and the resolver owner (pauses all attestations and replacements). On Polygon and Celo the registry owner and the energy type admin are the EOA `0x8713fDa9330B0326ee209e680Bd1feF8DA8519f9` (the deployer); the resolver owner was that same deployer at deployment (`Ownable(msg.sender)`); Amoy is not verified. No timelock is deployed. Always confirm with `registry.owner()`, `registry.getEnergyTypeAdmin()`, `resolver.owner()` (README "Trust model")
- Project transfer is two-step since v2: `proposeProjectTransfer` (source watcher owner), `acceptProjectTransfer(projectId, expectedToWatcherId)` (target watcher owner; `ProposalTargetMismatch` if re-proposed elsewhere), `cancelProjectTransfer` (source owner); the proposal is bound to its source watcher and proposer (`StaleProjectTransfer` otherwise). The proposal does not fix the per-project attesters (the source can add some before the accept): never claim the target is protected from them; it must review them after accepting. v1's one-step `transferProject` is removed; never document it as current
- Schema is registered once per network; the schema UID is `keccak256(abi.encodePacked(schema, resolver, revocable))` (registered with `revocable = true`); registering it again reverts `AlreadyExists()`
- Use `multiAttest()` for batch submissions (several consecutive periods in one transaction)
