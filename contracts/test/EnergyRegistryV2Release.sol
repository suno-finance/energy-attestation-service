// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// =====================================================================================
//  TEST-ONLY FIXTURE — NEVER DEPLOY.
//  Source copy of contracts/EnergyRegistry.sol and contracts/IEnergyRegistry.sol at commit
//  bb471d9 (branch feat/registry-v2), the v2 release the v1 proxies are upgraded to. Only the contract/interface names differ
//  (EnergyRegistryV2Release / IEnergyRegistryV2Release, interface inlined) so it compiles next
//  to the current version. It is the storage-layout baseline of every v2.x implementation:
//  test/RegistryUpgradeV2x.test.ts checks contracts/EnergyRegistry.sol against it, and
//  scripts/registry-v2-snapshot.ts recognizes the running v2 by its code. It is not
//  referenced by any deploy script.
//  Refresh it once per release that reaches a proxy (docs/UPGRADE-v2.md, "v2.x storage baseline").
// =====================================================================================

import { Ownable2Step, Ownable } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Initializable } from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import { UUPSUpgradeable } from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";

/// @title IEnergyRegistryV2Release
/// @notice Interface used by EnergyAttestationResolver to read state from and write to EnergyRegistry.
///         Units: energy in watt-hours (Wh); timestamps in Unix seconds (UTC); a period is
///         [fromTimestamp, toTimestamp) with toTimestamp exclusive.
interface IEnergyRegistryV2Release {
    // ──────────────────────────────────────────────
    //  Write functions (called by authorized resolver only)
    // ──────────────────────────────────────────────

    /// @notice Record a validated energy attestation. Requires a registered project whose watcher is
    ///         not suspended; enforces strict start-time uniqueness and linear chain continuity
    ///         (fromTimestamp must equal the chain tip unless it is the project's first attestation);
    ///         stores the per-attestation record and updates the energy accumulators.
    ///         Accumulator direction is derived from the project's energyType:
    ///         energyType=0 (consumer) → consumed accumulator; any other → generated accumulator.
    function recordAttestation(
        bytes32 uid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 energyWh,
        address attester,
        string calldata metadataURI,
        uint256[] calldata readings
    ) external;

    /// @notice Always reverts with DirectRevocationBlocked. Direct EAS revocations are blocked
    ///         to preserve the sequential attestation chain. Use recordReplacement instead.
    function recordRevocation(
        bytes32 uid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 energyWh,
        address attester
    ) external;

    /// @notice Replace an existing attestation's energy data. The period (fromTimestamp, toTimestamp)
    ///         must be identical to the original and oldUid must be the current attestation for it.
    ///         Requires a registered project (a suspended watcher may still replace). Atomically adjusts
    ///         accumulators (subtract old, add new) and re-points the period to newUid. The subtracted
    ///         value is the stored record of oldUid when it exists; oldEnergyWh is only used for
    ///         attestations recorded before registry version 2. The old EAS attestation is not revoked —
    ///         the registry considers it superseded. Any currently-authorized attester can perform the replacement.
    function recordReplacement(
        bytes32 oldUid,
        bytes32 newUid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 oldEnergyWh,
        uint256 newEnergyWh,
        address attester,
        string calldata metadataURI,
        uint256[] calldata newReadings
    ) external;

    // ──────────────────────────────────────────────
    //  Read functions (used by resolvers during onAttest/onRevoke validation)
    // ──────────────────────────────────────────────

    /// @notice Returns true if the project exists and has not been deregistered.
    function isProjectRegistered(uint64 projectId) external view returns (bool);

    /// @notice Returns the ID of the watcher that currently owns the project (0 for unknown projects).
    function getProjectWatcherId(uint64 projectId) external view returns (uint64);

    /// @notice Returns, in a single call, whether the project is registered, its watcher and its stored energyType.
    function getProjectContext(uint64 projectId) external view returns (bool registered, uint64 watcherId, uint8 energyType);

    /// @notice Returns 0 (generator) or 1 (consumer). Derived from energyType: non-zero = 0 (generator), zero = 1 (consumer).
    function getProjectType(uint64 projectId) external view returns (uint8);

    /// @notice Returns the project's stored energyType: 0 = consumer, 1–255 = generator energy source.
    function getProjectEnergyType(uint64 projectId) external view returns (uint8);

    /// @notice Returns true if the wallet is on the per-project attester whitelist.
    function isProjectAttester(uint64 projectId, address attester) external view returns (bool);

    /// @notice Returns true if the wallet is on the watcher-wide attester whitelist.
    function isWatcherAttester(uint64 watcherId, address attester) external view returns (bool);

    /// @notice Returns the toTimestamp of the most recent attestation for a project, or 0 if none.
    function getProjectLastTimestamp(uint64 projectId) external view returns (uint64);

    /// @notice Returns the UID of the current attestation that starts at fromTimestamp, or bytes32(0) if free.
    function getAttestedPeriodStartUID(uint64 projectId, uint64 fromTimestamp) external view returns (bytes32);

    /// @notice Returns the UID that replaced a given attestation, or bytes32(0) if not replaced.
    function getReplacementUID(bytes32 uid) external view returns (bytes32);
}


/// @title EnergyRegistryV2Release
/// @notice Permanent state contract for the Energy Attestation Service, deployed behind an
///         ERC-1967 UUPS proxy whose address never changes. Holds all watcher, project, attester,
///         period and energy data, and emits every protocol event. EnergyAttestationResolver
///         contracts authorized by the owner are the only writers of attestation data; when a
///         resolver is replaced, this contract and all its data stay where they are.
/// @dev Units and conventions used throughout:
///      - Energy is in watt-hours (Wh), as unsigned integers.
///      - Timestamps are Unix seconds (UTC). A period is the half-open interval
///        [fromTimestamp, toTimestamp): toTimestamp is exclusive.
///      - An attestation with N readings splits its period into N equal intervals:
///        reading i covers [from + i*(to-from)/N, from + (i+1)*(to-from)/N).
///      - Accumulators exist per project and per watcher only. There is NO protocol-wide
///        accumulator on-chain; protocol-wide figures are computed by indexers.
///      Version 2 (registry upgrade) adds: a packed per-attestation record (toTimestamp, energyWh),
///      a registered-project guard on the write path, two-step watcher ownership, energy type admin
///      and project transfers, energy type hygiene and owner-controlled watcher suspension.
///      Storage layout of version 1 is preserved; all new variables are appended before __gap.
contract EnergyRegistryV2Release is Initializable, UUPSUpgradeable, IEnergyRegistryV2Release, Ownable2Step {
    // ──────────────────────────────────────────────
    //  Types
    // ──────────────────────────────────────────────

    /// @notice A watcher: the organization (or monitoring service) that owns projects.
    struct Watcher {
        address owner;      // Address allowed to manage the watcher (EOA or smart account)
        bool registered;    // True once registered; watchers are never deleted
        string name;        // Human-readable label
    }

    /// @notice Represents an individual energy project (a generation site or consumption point).
    ///         The energyType is set once at registration and cannot be changed.
    ///         energyType = 0 is the reserved consumer sentinel (no generation source).
    ///         energyType = 1–255 means the project is a generator of that specific energy type.
    struct Project {
        uint64 watcherId;   // ID of the watcher that owns this project
        bool registered;    // False after deregisterProject() (irreversible). Then recordAttestation and
                            // recordReplacement revert ProjectNotRegistered (the resolver checks it first),
                            // and so do the project's management calls except cancelProjectTransfer
                            // (a pending transfer can still be withdrawn); history and totals are kept
        uint8 energyType;   // 0 = consumer; 1–255 = generator (matches energy type registry ID)
        string name;        // Human-readable label (e.g. "Solar Farm Alpha")
    }

    /// @notice Per-attestation record written by version 2 for every attestation it records
    ///         (new attestations and replacements). Packed into one storage slot.
    ///         toTimestamp != 0 marks the record as present (a valid period always ends after 0).
    struct AttestationRecord {
        uint64 toTimestamp;  // Exclusive end of the attested period (Unix seconds, UTC)
        uint192 energyWh;    // Total energy of the attestation in Wh (sum of its readings)
    }

    /// @notice A project transfer proposed by proposeProjectTransfer and not yet accepted or cancelled.
    ///         It is bound to the state it was proposed in: acceptProjectTransfer requires the project to
    ///         still be under fromWatcherId and that watcher to still be owned by proposer.
    ///         toWatcherId == 0 marks "none" (watcher IDs start at 1). Two storage slots per entry.
    struct PendingProjectTransfer {
        address proposer;     // Owner of fromWatcherId when the transfer was proposed
        uint64 toWatcherId;   // Target watcher (packed with proposer in the first slot)
        uint64 fromWatcherId; // Watcher the project was under when the transfer was proposed (second slot)
    }

    // ──────────────────────────────────────────────
    //  State (version 1 layout — never reorder, retype or remove)
    // ──────────────────────────────────────────────

    // Authorized resolvers — multiple can be active simultaneously for migration periods
    mapping(address => bool) private _authorizedResolvers;

    // Watcher registry
    mapping(uint64 => Watcher) private _watchers;
    uint64 private _nextWatcherId;

    // Project registry
    mapping(uint64 => Project) private _projects;
    uint64 private _nextProjectId;

    // On-chain project list per watcher (callers filter deregistered via isProjectRegistered).
    // Appended on registerProject and on a completed project transfer (acceptProjectTransfer; v1:
    // transferProject), which also removes the project from the source watcher's list
    // (swap-and-pop, order not preserved).
    mapping(uint64 => uint64[]) private _watcherProjects;

    // Per-project attester whitelist
    mapping(uint64 => mapping(address => bool)) private _projectAttesters;

    // Watcher-wide attester whitelist (authorized on all projects under the watcher)
    mapping(uint64 => mapping(address => bool)) private _watcherAttesters;

    // Energy accumulators in Wh — split by direction (generator projects vs consumer projects)
    mapping(uint64 => uint256) private _totalGeneratedWh;
    mapping(uint64 => uint256) private _totalConsumedWh;
    mapping(uint64 => uint256) private _totalGeneratedWhByWatcher;
    mapping(uint64 => uint256) private _totalConsumedWhByWatcher;

    /// @dev DEPRECATED since version 2 — read-only. [projectId][fromTimestamp][toTimestamp] => UID.
    ///      Version 1 wrote it for every attestation and replacement; version 2 never writes it and
    ///      only reads it to resolve attestations recorded by version 1 (which have no
    ///      AttestationRecord). An entry is authoritative only while it equals the UID stored in
    ///      _attestedPeriodStarts for the same (projectId, fromTimestamp); after a version 2
    ///      replacement of a version 1 attestation, the entry here is stale.
    mapping(uint64 => mapping(uint64 => mapping(uint64 => bytes32))) private _attestedPeriods;

    // Strict start-time uniqueness and current-UID index: [projectId][fromTimestamp] => UID of
    // the current (not replaced) attestation that starts there. bytes32(0) = start is free.
    // Replacements re-point it to the new UID.
    mapping(uint64 => mapping(uint64 => bytes32)) private _attestedPeriodStarts;

    // Sequential chain tip: toTimestamp of the most recent attestation per project.
    // 0 means no attestations yet (first attestation can start at any timestamp).
    mapping(uint64 => uint64) private _lastToTimestamp;

    // Replacement tracking: maps old (replaced) UIDs to new UIDs for audit trail.
    // bytes32(0) means the attestation has NOT been replaced.
    mapping(bytes32 => bytes32) private _replacedBy;

    // Project metadata URIs — point to JSON following the Energy Attestation Service metadata standard
    mapping(uint64 => string) private _projectMetadataURIs;

    // Energy type registry — the energy type admin registers and removes types; 1–13 pre-registered in initialize()
    mapping(uint8 => string) private _energyTypeNames;
    mapping(uint8 => bool)   private _energyTypeRegistered;

    // Energy type admin — separate from contract owner; can register and remove generation types
    address private _energyTypeAdmin;

    // ──────────────────────────────────────────────
    //  State (appended in version 2 — each takes one slot, taken from __gap)
    // ──────────────────────────────────────────────

    // Per-attestation record: UID => (toTimestamp, energyWh). Absent (all zero) for attestations
    // recorded by version 1.
    mapping(bytes32 => AttestationRecord) private _attestationRecords;

    // Watchers suspended by the contract owner (see suspendWatcher).
    mapping(uint64 => bool) private _suspendedWatchers;

    // Pending watcher owner proposed via transferWatcherOwnership (two-step). address(0) = none.
    mapping(uint64 => address) private _pendingWatcherOwners;

    // Pending energy type admin proposed via transferEnergyTypeAdmin (two-step). address(0) = none.
    address private _pendingEnergyTypeAdmin;

    // Pending project transfer proposed via proposeProjectTransfer (two-step): projectId => proposal.
    // toWatcherId == 0 = none. The mapping itself takes one declared slot (26); each entry takes two.
    mapping(uint64 => PendingProjectTransfer) private _pendingProjectTransfers;

    /// @dev Storage gap for future upgrades. Version 1 had 50 slots; version 2 appended 5 slot-sized
    ///      variables above, so 45 remain. Consumed slots + remaining gap must always equal 50.
    uint256[45] private __gap;

    // ──────────────────────────────────────────────
    //  Events
    // ──────────────────────────────────────────────

    // All events are emitted here so they persist across resolver upgrades and
    // can be indexed from a single contract address regardless of which resolver version was used.

    event ResolverAuthorized(address indexed resolver);
    event ResolverDeauthorized(address indexed resolver);
    event WatcherRegistered(uint64 indexed watcherId, string name, address indexed owner);
    /// @notice Emitted when a watcher ownership transfer completes (acceptWatcherOwnership).
    event WatcherOwnershipTransferred(uint64 indexed watcherId, address indexed previousOwner, address indexed newOwner);
    /// @notice Emitted when the watcher owner proposes a new owner (transferWatcherOwnership).
    ///         Ownership does not change until the pending owner calls acceptWatcherOwnership.
    event WatcherOwnershipTransferStarted(uint64 indexed watcherId, address indexed currentOwner, address indexed pendingOwner);
    /// @notice Emitted when the contract owner suspends a watcher.
    event WatcherSuspended(uint64 indexed watcherId, string reason);
    /// @notice Emitted when the contract owner lifts a watcher's suspension.
    event WatcherUnsuspended(uint64 indexed watcherId);
    event AttesterAdded(uint64 indexed projectId, address indexed attester);
    event AttesterRemoved(uint64 indexed projectId, address indexed attester);
    event ProjectRegistered(uint64 indexed projectId, uint64 indexed watcherId, string name, uint8 energyType);
    event ProjectDeregistered(uint64 indexed projectId);
    /// @notice Emitted when a project transfer completes (acceptProjectTransfer; v1: transferProject).
    event ProjectTransferred(uint64 indexed projectId, uint64 indexed fromWatcherId, uint64 indexed toWatcherId);
    /// @notice Emitted when the source watcher owner proposes a project transfer (proposeProjectTransfer).
    ///         The project does not move until the target watcher owner calls acceptProjectTransfer.
    event ProjectTransferProposed(uint64 indexed projectId, uint64 indexed fromWatcherId, uint64 indexed toWatcherId, address proposer);
    /// @notice Emitted when the source watcher owner withdraws a pending project transfer (cancelProjectTransfer).
    event ProjectTransferCancelled(uint64 indexed projectId, uint64 indexed fromWatcherId, uint64 indexed toWatcherId);
    /// @notice Emitted for every new (non-replacement) attestation recorded.
    ///         energyWh = sum(readings) in Wh; [fromTimestamp, toTimestamp) in Unix seconds (UTC);
    ///         energyType is the project's stored type (0 = consumer).
    event EnergyAttested(
        uint64 indexed projectId,
        bytes32 indexed uid,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 energyWh,
        address indexed attester,
        uint8 energyType,
        string metadataURI,
        uint256[] readings
    );
    /// @notice Emitted when an attestation is replaced. oldEnergyWh is the value actually subtracted
    ///         from the accumulators (the stored record when present, else the resolver-supplied
    ///         value for attestations recorded by version 1); newEnergyWh is the value added.
    event EnergyReplaced(
        uint64 indexed projectId,
        bytes32 indexed oldUid,
        bytes32 newUid,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 oldEnergyWh,
        uint256 newEnergyWh,
        address indexed attester,
        string metadataURI,
        uint256[] newReadings
    );
    /// @notice Emitted whenever a project's metadata URI is set or updated.
    ///         Follows the EIP-4906 pattern so indexers can refresh cached metadata.
    event ProjectMetadataURISet(uint64 indexed projectId, string uri);
    /// @notice Emitted when an energy type is registered (by initialize() or the energy type admin).
    event EnergyTypeRegistered(uint8 indexed id, string name);
    /// @notice Emitted when an energy type admin transfer completes (acceptEnergyTypeAdmin).
    event EnergyTypeAdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    /// @notice Emitted when the energy type admin proposes a new admin (transferEnergyTypeAdmin).
    event EnergyTypeAdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    event EnergyTypeRemoved(uint8 indexed id, string name);
    event WatcherAttesterAdded(uint64 indexed watcherId, address indexed attester);
    event WatcherAttesterRemoved(uint64 indexed watcherId, address indexed attester);

    // ──────────────────────────────────────────────
    //  Errors
    // ──────────────────────────────────────────────

    error WatcherNotRegistered(uint64 watcherId);
    error UnauthorizedWatcherOwner(address caller, uint64 watcherId);
    error ProjectNotRegistered(uint64 projectId);
    error AttesterAlreadyAuthorized(address attester, uint64 projectId);
    error AttesterNotAuthorized(address attester, uint64 projectId);
    error EmptyAttesterArray();
    error UnauthorizedResolver(address caller);
    error PeriodAlreadyAttested(uint64 projectId, uint64 fromTimestamp, uint64 toTimestamp);
    error PeriodStartAlreadyAttested(uint64 projectId, uint64 fromTimestamp);
    error InvalidEnergyType(uint8 energyType);
    error UnauthorizedEnergyTypeAdmin(address caller);
    error EnergyTypeNotRegistered(uint8 id);
    error NonSequentialAttestation(uint64 projectId, uint64 expectedFrom, uint64 actualFrom);
    error DirectRevocationBlocked(uint64 projectId);
    /// @dev Declared since version 1 but never thrown by the registry: period mismatches are
    ///      rejected by the resolver (EnergyAttestationResolver.ReplacementPeriodMismatch()) or
    ///      surface here as AttestationNotFound. Kept for ABI stability.
    error ReplacementPeriodMismatch(uint64 projectId, uint64 expectedFrom, uint64 actualFrom, uint64 expectedTo, uint64 actualTo);
    error AttestationNotFound(bytes32 uid);
    error AttestationAlreadyReplaced(bytes32 uid);
    // Version 2
    error EnergyTypeAlreadyRegistered(uint8 id);
    error ZeroAddress();
    error UnauthorizedPendingEnergyTypeAdmin(address caller);
    error UnauthorizedPendingWatcherOwner(address caller, uint64 watcherId);
    error WatcherIsSuspended(uint64 watcherId);
    error WatcherNotSuspended(uint64 watcherId);
    error EnergyValueTooLarge(uint256 energyWh);
    error InvalidPeriod(uint64 fromTimestamp, uint64 toTimestamp);
    error ZeroAttestationUid();
    error AttestationRecordExists(bytes32 uid);
    error ReplacementUidEqualsOld(bytes32 uid);
    error NoPendingProjectTransfer(uint64 projectId);
    error StaleProjectTransfer(uint64 projectId);
    error ProposalTargetMismatch(uint64 projectId, uint64 expectedToWatcherId, uint64 pendingToWatcherId);

    // ──────────────────────────────────────────────
    //  Modifiers
    // ──────────────────────────────────────────────

    modifier onlyAuthorizedResolver() {
        if (!_authorizedResolvers[msg.sender]) revert UnauthorizedResolver(msg.sender);
        _;
    }

    modifier onlyEnergyTypeAdmin() {
        if (msg.sender != _energyTypeAdmin) revert UnauthorizedEnergyTypeAdmin(msg.sender);
        _;
    }

    // ──────────────────────────────────────────────
    //  Constructor
    // ──────────────────────────────────────────────

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() Ownable(address(1)) {
        _disableInitializers();
    }

    /// @notice Initialize the proxy. Called once by the ERC1967Proxy deployment transaction.
    ///         Not called again on upgrades (upgrade with empty calldata).
    /// @param initialOwner The address that will own the registry (and hold upgrade rights).
    ///                     It also becomes the initial energy type admin.
    function initialize(address initialOwner) external initializer {
        _transferOwnership(initialOwner);
        _nextWatcherId = 1;
        _nextProjectId = 1;
        _energyTypeAdmin = initialOwner;

        // Pre-register standard energy generation types.
        // The energy type admin can add new types via registerEnergyType() without redeployment.
        _registerEnergyType(1,  "solar_pv");
        _registerEnergyType(2,  "wind_onshore");
        _registerEnergyType(3,  "wind_offshore");
        _registerEnergyType(4,  "hydro");
        _registerEnergyType(5,  "biomass");
        _registerEnergyType(6,  "geothermal");
        _registerEnergyType(7,  "ocean_tidal");
        _registerEnergyType(8,  "nuclear");
        _registerEnergyType(9,  "natural_gas");
        _registerEnergyType(10, "coal");
        _registerEnergyType(11, "oil");
        _registerEnergyType(12, "storage_discharge");
        _registerEnergyType(13, "hydrogen_fuel_cell");
    }

    // ──────────────────────────────────────────────
    //  Internal helpers
    // ──────────────────────────────────────────────

    function _registerEnergyType(uint8 id, string memory name) private {
        _energyTypeNames[id] = name;
        _energyTypeRegistered[id] = true;
        emit EnergyTypeRegistered(id, name);
    }

    function _requireWatcherOwner(uint64 watcherId) private view {
        if (!_watchers[watcherId].registered) revert WatcherNotRegistered(watcherId);
        if (_watchers[watcherId].owner != msg.sender) revert UnauthorizedWatcherOwner(msg.sender, watcherId);
    }

    function _requireNotSuspended(uint64 watcherId) private view {
        if (_suspendedWatchers[watcherId]) revert WatcherIsSuspended(watcherId);
    }

    /// @dev Writes the record of a newly recorded attestation. Reverts, in this order:
    ///      InvalidPeriod if toTimestamp <= fromTimestamp (a record with toTimestamp == 0 would be
    ///      invisible: presence is marked by a non-zero toTimestamp);
    ///      EnergyValueTooLarge if energyWh > type(uint192).max;
    ///      ZeroAttestationUid if uid == bytes32(0) (the zero UID marks a free period start);
    ///      AttestationRecordExists if uid already has a record (UID reuse by a non-standard resolver).
    ///      Only version 2 records are checked: a version 1 UID has no record, so its reuse is not
    ///      detected here. EAS UIDs are unique, so the standard resolver never reuses one.
    ///      The existence check reads the slot that is written next, so it costs almost nothing:
    ///      the cold-access surcharge moves from the SSTORE to the SLOAD.
    function _storeRecord(bytes32 uid, uint64 fromTimestamp, uint64 toTimestamp, uint256 energyWh) private {
        if (toTimestamp <= fromTimestamp) revert InvalidPeriod(fromTimestamp, toTimestamp);
        if (energyWh > type(uint192).max) revert EnergyValueTooLarge(energyWh);
        if (uid == bytes32(0)) revert ZeroAttestationUid();
        AttestationRecord storage record = _attestationRecords[uid];
        if (record.toTimestamp != 0) revert AttestationRecordExists(uid);
        _attestationRecords[uid] = AttestationRecord({ toTimestamp: toTimestamp, energyWh: uint192(energyWh) });
    }

    /// @dev Locates the current unit for a replacement and returns the energy to subtract.
    ///      oldUid must be the UID stored at _attestedPeriodStarts[projectId][fromTimestamp] and end at
    ///      toTimestamp: per its AttestationRecord (version 2 units, whose stored energyWh is returned)
    ///      or, when it has no record (version 1 units), per the legacy _attestedPeriods map, in which
    ///      case the resolver-supplied legacyEnergyWh is returned (documented fallback, no backfill).
    ///      Reverts with AttestationNotFound otherwise (including oldUid == bytes32(0)).
    function _currentUnitEnergy(
        bytes32 oldUid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 legacyEnergyWh
    ) private view returns (uint256) {
        if (oldUid == bytes32(0) || _attestedPeriodStarts[projectId][fromTimestamp] != oldUid) {
            revert AttestationNotFound(oldUid);
        }
        AttestationRecord memory record = _attestationRecords[oldUid];
        if (record.toTimestamp != 0) {
            if (record.toTimestamp != toTimestamp) revert AttestationNotFound(oldUid);
            return record.energyWh;
        }
        if (_attestedPeriods[projectId][fromTimestamp][toTimestamp] != oldUid) revert AttestationNotFound(oldUid);
        return legacyEnergyWh;
    }

    /// @inheritdoc UUPSUpgradeable
    // solhint-disable-next-line no-empty-blocks
    function _authorizeUpgrade(address /*newImplementation*/) internal override onlyOwner {}

    // ──────────────────────────────────────────────
    //  Resolver Authorization (contract owner only)
    // ──────────────────────────────────────────────

    /// @notice Authorize a resolver to write attestation data.
    ///         During a migration, both old and new resolvers can be authorized simultaneously.
    ///         The resolver's own owner can pause it (resolver.pause()) to end the migration window.
    function authorizeResolver(address resolver) external onlyOwner {
        _authorizedResolvers[resolver] = true;
        emit ResolverAuthorized(resolver);
    }

    /// @notice Remove a resolver's write access. Call after migration is complete and the
    ///         old resolver has been paused and all watchers have migrated.
    function deauthorizeResolver(address resolver) external onlyOwner {
        _authorizedResolvers[resolver] = false;
        emit ResolverDeauthorized(resolver);
    }

    /// @notice Returns true if the resolver is allowed to call recordAttestation/recordReplacement.
    function isAuthorizedResolver(address resolver) external view returns (bool) {
        return _authorizedResolvers[resolver];
    }

    // ──────────────────────────────────────────────
    //  Energy Type Registry (dedicated energy type admin, separate from contract owner)
    // ──────────────────────────────────────────────

    /// @notice Register a new energy type. Only the energy type admin can call this.
    ///         This allows adding novel energy generation methods on-chain
    ///         without redeploying contracts or creating a new schema.
    /// @param id   Type ID in 1–255. 0 is the reserved consumer sentinel and cannot be registered.
    /// @param name Human-readable type name (e.g. "solar_pv").
    /// @dev Reverts with InvalidEnergyType(0) for id 0 and EnergyTypeAlreadyRegistered(id) if the id
    ///      is currently registered (remove it first to rename it). Existing projects keep their
    ///      stored energyType regardless of later registry changes.
    function registerEnergyType(uint8 id, string calldata name) external onlyEnergyTypeAdmin {
        if (id == 0) revert InvalidEnergyType(0);
        if (_energyTypeRegistered[id]) revert EnergyTypeAlreadyRegistered(id);
        _registerEnergyType(id, name);
    }

    /// @notice Remove an existing energy type. Only the energy type admin can call this.
    ///         New projects can no longer be registered with it; existing projects of that type
    ///         keep their energyType and keep attesting normally.
    function removeEnergyType(uint8 id) external onlyEnergyTypeAdmin {
        if (!_energyTypeRegistered[id]) revert EnergyTypeNotRegistered(id);
        string memory name = _energyTypeNames[id];
        _energyTypeRegistered[id] = false;
        delete _energyTypeNames[id];
        emit EnergyTypeRemoved(id, name);
    }

    /// @notice Step 1 of 2: propose a new energy type admin. Only the current energy type admin can call this.
    ///         The role does not move until the proposed address calls acceptEnergyTypeAdmin().
    ///         Calling again overwrites the pending proposal.
    /// @dev Reverts with ZeroAddress if newAdmin is address(0). Emits EnergyTypeAdminTransferStarted.
    function transferEnergyTypeAdmin(address newAdmin) external onlyEnergyTypeAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        _pendingEnergyTypeAdmin = newAdmin;
        emit EnergyTypeAdminTransferStarted(msg.sender, newAdmin);
    }

    /// @notice Step 2 of 2: the pending energy type admin accepts the role.
    /// @dev Reverts with UnauthorizedPendingEnergyTypeAdmin if the caller is not the pending admin.
    ///      Clears the pending admin and emits EnergyTypeAdminTransferred.
    function acceptEnergyTypeAdmin() external {
        if (msg.sender != _pendingEnergyTypeAdmin) revert UnauthorizedPendingEnergyTypeAdmin(msg.sender);
        address previous = _energyTypeAdmin;
        _energyTypeAdmin = msg.sender;
        delete _pendingEnergyTypeAdmin;
        emit EnergyTypeAdminTransferred(previous, msg.sender);
    }

    function getEnergyTypeAdmin() external view returns (address) {
        return _energyTypeAdmin;
    }

    /// @notice Returns the energy type admin proposed by transferEnergyTypeAdmin, or address(0) if none.
    function getPendingEnergyTypeAdmin() external view returns (address) {
        return _pendingEnergyTypeAdmin;
    }

    /// @notice Returns the name of a registered energy type, or "" if not registered.
    function getEnergyTypeName(uint8 id) external view returns (string memory) {
        return _energyTypeNames[id];
    }

    function isEnergyTypeRegistered(uint8 id) external view returns (bool) {
        return _energyTypeRegistered[id];
    }

    // ──────────────────────────────────────────────
    //  Watcher Management (permissionless registration)
    // ──────────────────────────────────────────────

    /// @notice Register a new watcher owned by msg.sender. Permissionless.
    /// @return watcherId The sequential ID assigned to the watcher (starts at 1).
    function registerWatcher(string calldata name) external returns (uint64 watcherId) {
        watcherId = _nextWatcherId;
        unchecked {
            ++_nextWatcherId;
        }
        _watchers[watcherId] = Watcher({ owner: msg.sender, registered: true, name: name });
        emit WatcherRegistered(watcherId, name, msg.sender);
    }

    /// @notice Step 1 of 2: propose a new owner for a watcher. Only the current watcher owner can call this.
    ///         Ownership does not change until the proposed address calls acceptWatcherOwnership().
    ///         Calling again overwrites the pending proposal. Allowed while the watcher is suspended.
    /// @dev Reverts with ZeroAddress if newOwner is address(0). Emits WatcherOwnershipTransferStarted.
    function transferWatcherOwnership(uint64 watcherId, address newOwner) external {
        _requireWatcherOwner(watcherId);
        if (newOwner == address(0)) revert ZeroAddress();
        _pendingWatcherOwners[watcherId] = newOwner;
        emit WatcherOwnershipTransferStarted(watcherId, msg.sender, newOwner);
    }

    /// @notice Step 2 of 2: the pending owner accepts ownership of the watcher.
    /// @dev Reverts with WatcherNotRegistered for an unknown watcher and UnauthorizedPendingWatcherOwner
    ///      if the caller is not the pending owner. Clears the pending owner and emits WatcherOwnershipTransferred.
    function acceptWatcherOwnership(uint64 watcherId) external {
        if (!_watchers[watcherId].registered) revert WatcherNotRegistered(watcherId);
        if (msg.sender != _pendingWatcherOwners[watcherId]) revert UnauthorizedPendingWatcherOwner(msg.sender, watcherId);
        address previousOwner = _watchers[watcherId].owner;
        _watchers[watcherId].owner = msg.sender;
        delete _pendingWatcherOwners[watcherId];
        emit WatcherOwnershipTransferred(watcherId, previousOwner, msg.sender);
    }

    // ──────────────────────────────────────────────
    //  Watcher Suspension (contract owner only)
    // ──────────────────────────────────────────────

    /// @notice Suspend a watcher. Only the contract owner can call this.
    ///         Suspension never deletes or alters history and never touches any accumulator: past
    ///         attestations, project and watcher totals stay exactly as they are. There is no
    ///         protocol-wide accumulator on-chain; indexers (e.g. the subgraph) are expected to
    ///         exclude suspended watchers from protocol-wide figures.
    ///         While suspended:
    ///         - recordAttestation for any of the watcher's projects reverts (WatcherIsSuspended);
    ///         - registerProject under the watcher reverts;
    ///         - proposeProjectTransfer and acceptProjectTransfer from or to the watcher revert (prevents
    ///           moving its totals elsewhere); cancelProjectTransfer stays allowed;
    ///         - recordReplacement is still ALLOWED, so the watcher can correct its data;
    ///         - attester management, metadata, deregistration and ownership proposals stay allowed.
    /// @param watcherId The watcher to suspend (must be registered and not already suspended).
    /// @param reason    Free-text reason, emitted in WatcherSuspended for transparency.
    function suspendWatcher(uint64 watcherId, string calldata reason) external onlyOwner {
        if (!_watchers[watcherId].registered) revert WatcherNotRegistered(watcherId);
        if (_suspendedWatchers[watcherId]) revert WatcherIsSuspended(watcherId);
        _suspendedWatchers[watcherId] = true;
        emit WatcherSuspended(watcherId, reason);
    }

    /// @notice Lift a watcher's suspension. Only the contract owner can call this.
    /// @dev Reverts with WatcherNotSuspended if the watcher is not suspended.
    function unsuspendWatcher(uint64 watcherId) external onlyOwner {
        if (!_suspendedWatchers[watcherId]) revert WatcherNotSuspended(watcherId);
        _suspendedWatchers[watcherId] = false;
        emit WatcherUnsuspended(watcherId);
    }

    // ──────────────────────────────────────────────
    //  Project Management (watcher owner only)
    // ──────────────────────────────────────────────

    /// @notice Register a new project under a watcher. Only the watcher owner can call this.
    /// @param watcherId  The watcher that will own this project (must not be suspended).
    /// @param name       Human-readable project label.
    /// @param energyType The energy type for this project. Permanent — cannot be changed after registration.
    ///                   Use 0 for a consumer project (grid import, operational load, etc.).
    ///                   Use a registered generation type ID (1–13 pre-registered, more via registerEnergyType) for a generator.
    ///                   This determines which accumulator attestations flow into:
    ///                   energyType=0 → consumed accumulator; any other → generated accumulator.
    /// @return projectId The sequential ID assigned to the project (starts at 1).
    function registerProject(uint64 watcherId, string calldata name, uint8 energyType) external returns (uint64 projectId) {
        _requireWatcherOwner(watcherId);
        _requireNotSuspended(watcherId);
        if (energyType != 0 && !_energyTypeRegistered[energyType]) revert InvalidEnergyType(energyType);
        projectId = _nextProjectId;
        unchecked {
            ++_nextProjectId;
        }
        _projects[projectId] = Project({ watcherId: watcherId, registered: true, energyType: energyType, name: name });
        _watcherProjects[watcherId].push(projectId);
        emit ProjectRegistered(projectId, watcherId, name, energyType);
    }

    /// @notice Deregister a project. Only the owner of the project's watcher can call this.
    ///         Irreversible: the project can no longer receive attestations or replacements, and
    ///         cannot be transferred or re-registered. Its history and totals are kept. A pending
    ///         transfer proposal stays readable (getPendingProjectTransfer) but can no longer be
    ///         accepted; the source watcher owner can cancel it.
    function deregisterProject(uint64 projectId) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        _projects[projectId].registered = false;
        emit ProjectDeregistered(projectId);
    }

    /// @notice Step 1 of 2: propose moving a project to another watcher. Only the owner of the project's
    ///         current (source) watcher can call this. The project does not move until the owner of the
    ///         target watcher calls acceptProjectTransfer(). Calling again overwrites the pending proposal.
    ///         The target may be the source watcher itself (as in v1, the accept then only moves the
    ///         project to the end of getWatcherProjects).
    /// @dev Reverts, in this order: ProjectNotRegistered (unknown or deregistered project);
    ///      UnauthorizedWatcherOwner(caller, fromWatcherId); WatcherNotRegistered(toWatcherId);
    ///      WatcherIsSuspended(fromWatcherId); WatcherIsSuspended(toWatcherId). Emits ProjectTransferProposed.
    function proposeProjectTransfer(uint64 projectId, uint64 toWatcherId) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        uint64 fromWatcherId = _projects[projectId].watcherId;
        _requireWatcherOwner(fromWatcherId);
        if (!_watchers[toWatcherId].registered) revert WatcherNotRegistered(toWatcherId);
        _requireNotSuspended(fromWatcherId);
        _requireNotSuspended(toWatcherId);
        _pendingProjectTransfers[projectId] = PendingProjectTransfer({
            proposer: msg.sender,
            toWatcherId: toWatcherId,
            fromWatcherId: fromWatcherId
        });
        emit ProjectTransferProposed(projectId, fromWatcherId, toWatcherId, msg.sender);
    }

    /// @notice Withdraw a pending project transfer. Only the owner of the project's current (source)
    ///         watcher can call this (the proposer role, held by whoever owns the source watcher now).
    ///         Allowed while either watcher is suspended and on a deregistered project.
    /// @dev Reverts with NoPendingProjectTransfer if nothing is pending (also for unknown projects), then
    ///      UnauthorizedWatcherOwner(caller, fromWatcherId). Emits ProjectTransferCancelled.
    function cancelProjectTransfer(uint64 projectId) external {
        uint64 toWatcherId = _pendingProjectTransfers[projectId].toWatcherId;
        if (toWatcherId == 0) revert NoPendingProjectTransfer(projectId);
        uint64 fromWatcherId = _projects[projectId].watcherId;
        _requireWatcherOwner(fromWatcherId);
        delete _pendingProjectTransfers[projectId];
        emit ProjectTransferCancelled(projectId, fromWatcherId, toWatcherId);
    }

    /// @notice Step 2 of 2: the owner of the proposed target watcher accepts the project.
    ///         Neither the source nor the target watcher may be suspended at this point.
    ///         Migrates the project's accumulated energy totals from the source watcher to the target.
    ///         Removes the project from the source watcher's project list and appends it to the target's.
    ///         Per-project attesters stay with the project; watcher-wide attesters do not carry over.
    ///         The proposal does not fix the attester list: the source owner can add per-project attesters
    ///         until the accept, so the target owner must review isProjectAttester / AttesterAdded after
    ///         accepting and remove unwanted ones.
    ///         Per-UID records and attested periods are keyed by project, so they are unaffected.
    ///         The caller names the target it reviewed (expectedToWatcherId): if the proposal was replaced
    ///         by one to another watcher in between, it reverts ProposalTargetMismatch.
    ///         The proposal is only valid in the state it was made in: if the project is no longer under
    ///         the proposal's source watcher, or that watcher's owner is no longer the proposer (e.g. the
    ///         watcher changed hands after proposing), it reverts StaleProjectTransfer; the current
    ///         source owner can cancel it or propose again.
    /// @dev Reverts, in this order: ProjectNotRegistered; NoPendingProjectTransfer;
    ///      ProposalTargetMismatch(projectId, expectedToWatcherId, pendingToWatcherId);
    ///      UnauthorizedWatcherOwner(caller, toWatcherId); StaleProjectTransfer(projectId);
    ///      WatcherIsSuspended(fromWatcherId); WatcherIsSuspended(toWatcherId). Clears the proposal and
    ///      emits ProjectTransferred.
    ///      Scans the source watcher's project list (unbounded), so gas grows linearly with it.
    function acceptProjectTransfer(uint64 projectId, uint64 expectedToWatcherId) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        PendingProjectTransfer memory pending = _pendingProjectTransfers[projectId];
        uint64 toWatcherId = pending.toWatcherId;
        if (toWatcherId == 0) revert NoPendingProjectTransfer(projectId);
        if (toWatcherId != expectedToWatcherId) revert ProposalTargetMismatch(projectId, expectedToWatcherId, toWatcherId);
        _requireWatcherOwner(toWatcherId);
        uint64 fromWatcherId = _projects[projectId].watcherId;
        if (fromWatcherId != pending.fromWatcherId || _watchers[fromWatcherId].owner != pending.proposer) {
            revert StaleProjectTransfer(projectId);
        }
        _requireNotSuspended(fromWatcherId);
        _requireNotSuspended(toWatcherId);
        delete _pendingProjectTransfers[projectId];

        // Migrate accumulated energy to the new watcher
        uint256 generated = _totalGeneratedWh[projectId];
        uint256 consumed  = _totalConsumedWh[projectId];
        if (generated > 0) {
            _totalGeneratedWhByWatcher[fromWatcherId] -= generated;
            _totalGeneratedWhByWatcher[toWatcherId]   += generated;
        }
        if (consumed > 0) {
            _totalConsumedWhByWatcher[fromWatcherId] -= consumed;
            _totalConsumedWhByWatcher[toWatcherId]   += consumed;
        }

        // Remove from old watcher's project list (swap-and-pop)
        uint64[] storage fromProjects = _watcherProjects[fromWatcherId];
        uint256 len = fromProjects.length;
        for (uint256 i = 0; i < len; ) {
            if (fromProjects[i] == projectId) {
                fromProjects[i] = fromProjects[len - 1];
                fromProjects.pop();
                break;
            }
            unchecked {
                ++i;
            }
        }

        _projects[projectId].watcherId = toWatcherId;
        _watcherProjects[toWatcherId].push(projectId);
        emit ProjectTransferred(projectId, fromWatcherId, toWatcherId);
    }

    /// @notice Set or update the metadata URI for a project.
    ///         The URI should point to a JSON document following the Energy Attestation Service
    ///         project metadata standard (see README); the contract does not validate it.
    ///         Can be called at any time by the watcher owner — use this to add certifications,
    ///         update descriptions, or link new documents without changing the contract.
    ///         Emits ProjectMetadataURISet so indexers know to refresh cached metadata.
    function setProjectMetadataURI(uint64 projectId, string calldata uri) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        _projectMetadataURIs[projectId] = uri;
        emit ProjectMetadataURISet(projectId, uri);
    }

    // ──────────────────────────────────────────────
    //  Per-Project Attester Management (watcher owner only)
    // ──────────────────────────────────────────────

    function addAttester(uint64 projectId, address attester) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        if (_projectAttesters[projectId][attester]) revert AttesterAlreadyAuthorized(attester, projectId);
        _projectAttesters[projectId][attester] = true;
        emit AttesterAdded(projectId, attester);
    }

    function removeAttester(uint64 projectId, address attester) external {
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        if (!_projectAttesters[projectId][attester]) revert AttesterNotAuthorized(attester, projectId);
        _projectAttesters[projectId][attester] = false;
        emit AttesterRemoved(projectId, attester);
    }

    function addAttesters(uint64 projectId, address[] calldata attesters) external {
        if (attesters.length == 0) revert EmptyAttesterArray();
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        for (uint256 i = 0; i < attesters.length; ) {
            if (_projectAttesters[projectId][attesters[i]]) revert AttesterAlreadyAuthorized(attesters[i], projectId);
            _projectAttesters[projectId][attesters[i]] = true;
            emit AttesterAdded(projectId, attesters[i]);
            unchecked {
                ++i;
            }
        }
    }

    function removeAttesters(uint64 projectId, address[] calldata attesters) external {
        if (attesters.length == 0) revert EmptyAttesterArray();
        if (!_projects[projectId].registered) revert ProjectNotRegistered(projectId);
        _requireWatcherOwner(_projects[projectId].watcherId);
        for (uint256 i = 0; i < attesters.length; ) {
            if (!_projectAttesters[projectId][attesters[i]]) revert AttesterNotAuthorized(attesters[i], projectId);
            _projectAttesters[projectId][attesters[i]] = false;
            emit AttesterRemoved(projectId, attesters[i]);
            unchecked {
                ++i;
            }
        }
    }

    // ──────────────────────────────────────────────
    //  Watcher-Wide Attester Management (watcher owner only)
    //  Errors use projectId = 0 as the sentinel for watcher-wide scope.
    // ──────────────────────────────────────────────

    function addWatcherAttester(uint64 watcherId, address attester) external {
        _requireWatcherOwner(watcherId);
        if (_watcherAttesters[watcherId][attester]) revert AttesterAlreadyAuthorized(attester, 0);
        _watcherAttesters[watcherId][attester] = true;
        emit WatcherAttesterAdded(watcherId, attester);
    }

    function removeWatcherAttester(uint64 watcherId, address attester) external {
        _requireWatcherOwner(watcherId);
        if (!_watcherAttesters[watcherId][attester]) revert AttesterNotAuthorized(attester, 0);
        _watcherAttesters[watcherId][attester] = false;
        emit WatcherAttesterRemoved(watcherId, attester);
    }

    // ──────────────────────────────────────────────
    //  Write Functions (authorized resolver only)
    // ──────────────────────────────────────────────

    /// @notice Record a validated energy attestation. Called by an authorized resolver after validation.
    ///         Enforces the registered-project and watcher-suspension guards, strict start-time
    ///         uniqueness and linear chain continuity (each attestation must start at the previous
    ///         attestation's toTimestamp), stores the per-attestation record and updates accumulators.
    ///         Accumulator direction is derived from the project's energyType:
    ///         energyType=0 (consumer) → consumed accumulators; any other → generated accumulators.
    /// @param uid The EAS attestation UID for this attestation (unique on-chain identifier).
    /// @param projectId The project this attestation is for.
    /// @param fromTimestamp Start of the reporting period (Unix seconds, UTC, inclusive). Must equal
    ///                      the project's chain tip (getProjectLastTimestamp) unless this is the
    ///                      project's first attestation.
    /// @param toTimestamp End of the reporting period (Unix seconds, UTC, exclusive). Becomes the new chain tip.
    /// @param energyWh Total energy for this period in watt-hours (sum of readings). May be 0
    ///                 for maintenance/offline periods. Must fit in uint192.
    /// @param attester The wallet that submitted this attestation.
    /// @param metadataURI Optional URI to off-chain JSON with proof/audit context; empty string if omitted.
    /// @param readings Per-interval energy values in Wh, forwarded to the EnergyAttested event only.
    /// @dev Reverts, in this order:
    ///      ProjectNotRegistered if the project is not registered (or deregistered);
    ///      WatcherIsSuspended if the project's watcher is suspended;
    ///      PeriodAlreadyAttested if the attestation occupying fromTimestamp has the same toTimestamp;
    ///      PeriodStartAlreadyAttested if another attestation (different toTimestamp) occupies fromTimestamp;
    ///      NonSequentialAttestation if the chain is broken (gap or overlap);
    ///      InvalidPeriod if toTimestamp <= fromTimestamp;
    ///      EnergyValueTooLarge if energyWh > type(uint192).max;
    ///      ZeroAttestationUid if uid is zero;
    ///      AttestationRecordExists if uid already has a record (UID reuse).
    function recordAttestation(
        bytes32 uid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 energyWh,
        address attester,
        string calldata metadataURI,
        uint256[] calldata readings
    ) external onlyAuthorizedResolver {
        // One slot holds watcherId, registered and energyType: read it once.
        Project storage project = _projects[projectId];
        uint64 watcherId = project.watcherId;
        uint8 energyType = project.energyType;
        if (!project.registered) revert ProjectNotRegistered(projectId);
        _requireNotSuspended(watcherId);

        bytes32 occupant = _attestedPeriodStarts[projectId][fromTimestamp];
        if (occupant != bytes32(0)) {
            // Same period if the occupant ends at toTimestamp: per its record (version 2) or,
            // for a version 1 attestation without a record, per the legacy period map.
            uint64 occupantTo = _attestationRecords[occupant].toTimestamp;
            bool samePeriod = occupantTo != 0
                ? occupantTo == toTimestamp
                : _attestedPeriods[projectId][fromTimestamp][toTimestamp] == occupant;
            if (samePeriod) revert PeriodAlreadyAttested(projectId, fromTimestamp, toTimestamp);
            revert PeriodStartAlreadyAttested(projectId, fromTimestamp);
        }

        // Linearity enforcement: if this project already has attestations,
        // the new one must start exactly where the last one ended.
        uint64 lastTo = _lastToTimestamp[projectId];
        if (lastTo != 0 && fromTimestamp != lastTo) {
            revert NonSequentialAttestation(projectId, lastTo, fromTimestamp);
        }

        _attestedPeriodStarts[projectId][fromTimestamp] = uid;
        _storeRecord(uid, fromTimestamp, toTimestamp, energyWh);
        _lastToTimestamp[projectId] = toTimestamp;

        if (energyType != 0) {
            _totalGeneratedWh[projectId] += energyWh;
            _totalGeneratedWhByWatcher[watcherId] += energyWh;
        } else {
            _totalConsumedWh[projectId] += energyWh;
            _totalConsumedWhByWatcher[watcherId] += energyWh;
        }

        emit EnergyAttested(projectId, uid, fromTimestamp, toTimestamp, energyWh, attester, energyType, metadataURI, readings);
    }

    /// @notice Always reverts with DirectRevocationBlocked. Direct revocation of a current attestation
    ///         would break the sequential attestation chain; use the replacement mechanism
    ///         (attest with refUID) instead. The current resolver never calls this function: it
    ///         blocks revocation itself and only lets already-replaced attestations be revoked on EAS.
    function recordRevocation(
        bytes32 /*uid*/,
        uint64 projectId,
        uint64 /*fromTimestamp*/,
        uint64 /*toTimestamp*/,
        uint256 /*energyWh*/,
        address /*attester*/
    ) external view onlyAuthorizedResolver {
        revert DirectRevocationBlocked(projectId);
    }

    /// @notice Replace an existing attestation's energy data. The period (fromTimestamp, toTimestamp)
    ///         must be identical to the original — only readings, method, and metadataURI can change.
    ///         Atomically adjusts accumulators (subtract old, add new), re-points the period start to
    ///         the new UID and stores the new UID's record.
    ///         The old EAS attestation is not revoked by this call — the registry considers it superseded;
    ///         the resolver then allows revoking it on EAS. Both remain visible on EAS for a full audit trail.
    ///         Any currently-authorized attester can perform the replacement (not restricted to the original attester).
    ///         Allowed while the project's watcher is suspended (so it can correct its data).
    /// @param oldUid The UID of the attestation being replaced (must be the current one for the period).
    /// @param newUid The UID of the corrected attestation (the new one with updated readings/method).
    /// @param projectId The project this attestation belongs to (must match the old attestation's project).
    /// @param fromTimestamp Start of the reporting period (must match the old attestation's fromTimestamp).
    /// @param toTimestamp End of the reporting period (must match the old attestation's derived toTimestamp).
    /// @param oldEnergyWh Resolver-supplied total of the original attestation. Used ONLY for attestations
    ///                    recorded by version 1 (no stored record); otherwise the stored energyWh is
    ///                    subtracted and this argument is ignored.
    /// @param newEnergyWh Total energy from the corrected attestation in Wh (added to accumulators; must fit in uint192).
    /// @param attester The wallet submitting the replacement.
    /// @param metadataURI Optional URI to off-chain JSON with proof/audit context; empty string if omitted.
    /// @param newReadings Per-interval energy values in Wh of the replacement, forwarded to the EnergyReplaced event.
    /// @dev Reverts, in this order:
    ///      ReplacementUidEqualsOld if newUid == oldUid;
    ///      AttestationAlreadyReplaced if oldUid was already replaced (cannot replace twice);
    ///      ProjectNotRegistered if the project is not registered (or deregistered);
    ///      AttestationNotFound if oldUid is not the current attestation for (projectId, fromTimestamp, toTimestamp);
    ///      InvalidPeriod if toTimestamp <= fromTimestamp;
    ///      EnergyValueTooLarge if newEnergyWh > type(uint192).max;
    ///      ZeroAttestationUid if newUid is zero;
    ///      AttestationRecordExists if newUid already has a record (UID reuse).
    ///      Not detected: a version 1 UID (no record) reused as newUid by a directly authorized resolver;
    ///      see docs/UPGRADE-v2.md "Legacy UIDs".
    ///      Chain tip (_lastToTimestamp) is NOT changed by replacement — it stays at the last attestation's toTimestamp.
    function recordReplacement(
        bytes32 oldUid,
        bytes32 newUid,
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp,
        uint256 oldEnergyWh,
        uint256 newEnergyWh,
        address attester,
        string calldata metadataURI,
        uint256[] calldata newReadings
    ) external onlyAuthorizedResolver {
        // A unit cannot replace itself (pure comparison; also covers version 1 UIDs, which have no record)
        if (newUid == oldUid) revert ReplacementUidEqualsOld(oldUid);
        // Prevent replacing an already-replaced attestation (check early for a clearer error)
        if (_replacedBy[oldUid] != bytes32(0)) revert AttestationAlreadyReplaced(oldUid);

        // One slot holds watcherId, registered and energyType: read it once.
        Project storage project = _projects[projectId];
        uint64 watcherId = project.watcherId;
        uint8 energyType = project.energyType;
        if (!project.registered) revert ProjectNotRegistered(projectId);

        uint256 subtractedWh = _currentUnitEnergy(oldUid, projectId, fromTimestamp, toTimestamp, oldEnergyWh);

        _attestedPeriodStarts[projectId][fromTimestamp] = newUid;
        _storeRecord(newUid, fromTimestamp, toTimestamp, newEnergyWh);

        // Track replacement for audit trail
        _replacedBy[oldUid] = newUid;

        // Atomically adjust accumulators
        if (energyType != 0) {
            _totalGeneratedWh[projectId] = _totalGeneratedWh[projectId] - subtractedWh + newEnergyWh;
            _totalGeneratedWhByWatcher[watcherId] = _totalGeneratedWhByWatcher[watcherId] - subtractedWh + newEnergyWh;
        } else {
            _totalConsumedWh[projectId] = _totalConsumedWh[projectId] - subtractedWh + newEnergyWh;
            _totalConsumedWhByWatcher[watcherId] = _totalConsumedWhByWatcher[watcherId] - subtractedWh + newEnergyWh;
        }

        emit EnergyReplaced(projectId, oldUid, newUid, fromTimestamp, toTimestamp, subtractedWh, newEnergyWh, attester, metadataURI, newReadings);
    }

    // ──────────────────────────────────────────────
    //  Ownership
    // ──────────────────────────────────────────────

    /// @notice Disabled: the registry must always have an owner (upgrades, resolver authorization, suspension).
    function renounceOwnership() public pure override {
        revert("Renounce disabled");
    }

    // ──────────────────────────────────────────────
    //  View Functions
    // ──────────────────────────────────────────────

    /// @notice Returns the watcher struct (owner, registered, name). All fields are zero for unknown IDs.
    function getWatcher(uint64 watcherId) external view returns (Watcher memory) {
        return _watchers[watcherId];
    }

    function isWatcherRegistered(uint64 watcherId) external view returns (bool) {
        return _watchers[watcherId].registered;
    }

    /// @notice Returns the owner proposed by transferWatcherOwnership, or address(0) if none.
    function getPendingWatcherOwner(uint64 watcherId) external view returns (address) {
        return _pendingWatcherOwners[watcherId];
    }

    /// @notice Returns the pending transfer proposed by proposeProjectTransfer: target watcher, source
    ///         watcher and proposer at proposal time; (0, 0, address(0)) if none.
    function getPendingProjectTransfer(uint64 projectId)
        external
        view
        returns (uint64 toWatcherId, uint64 fromWatcherId, address proposer)
    {
        PendingProjectTransfer memory pending = _pendingProjectTransfers[projectId];
        return (pending.toWatcherId, pending.fromWatcherId, pending.proposer);
    }

    /// @notice Returns true if the contract owner has suspended the watcher (see suspendWatcher).
    function isWatcherSuspended(uint64 watcherId) external view returns (bool) {
        return _suspendedWatchers[watcherId];
    }

    /// @notice Returns the ID the next registered watcher will get. Registered IDs are 1..next-1.
    function getNextWatcherId() external view returns (uint64) {
        return _nextWatcherId;
    }

    /// @notice Returns the project struct (watcherId, registered, energyType, name). All fields are zero for unknown IDs.
    function getProject(uint64 projectId) external view returns (Project memory) {
        return _projects[projectId];
    }

    function isProjectRegistered(uint64 projectId) external view returns (bool) {
        return _projects[projectId].registered;
    }

    function getProjectWatcherId(uint64 projectId) external view returns (uint64) {
        return _projects[projectId].watcherId;
    }

    /// @inheritdoc IEnergyRegistryV2Release
    function getProjectContext(uint64 projectId) external view returns (bool registered, uint64 watcherId, uint8 energyType) {
        Project storage project = _projects[projectId];
        return (project.registered, project.watcherId, project.energyType);
    }

    /// @notice Returns the derived project direction: 0 = generator (energyType != 0), 1 = consumer (energyType == 0).
    ///         Note: an unknown project ID also returns 1 (its energyType reads as 0).
    function getProjectType(uint64 projectId) external view returns (uint8) {
        return _projects[projectId].energyType == 0 ? 1 : 0;
    }

    /// @notice Returns the project's energy type as stored at registration.
    ///         0 = consumer; 1–255 = generator with that energy source type ID.
    function getProjectEnergyType(uint64 projectId) external view returns (uint8) {
        return _projects[projectId].energyType;
    }

    /// @notice Returns the ID the next registered project will get. Registered IDs are 1..next-1.
    function getNextProjectId() external view returns (uint64) {
        return _nextProjectId;
    }

    /// @notice Returns the project IDs currently assigned to a watcher (including deregistered ones;
    ///         projects transferred away are removed, projects transferred in are appended on accept).
    ///         Filter results with isProjectRegistered() to get only active projects.
    ///         Works correctly across resolver upgrades since project registration is a direct
    ///         registry call unaffected by which resolver version is active.
    function getWatcherProjects(uint64 watcherId) external view returns (uint64[] memory) {
        return _watcherProjects[watcherId];
    }

    function isProjectAttester(uint64 projectId, address attester) external view returns (bool) {
        return _projectAttesters[projectId][attester];
    }

    function isWatcherAttester(uint64 watcherId, address attester) external view returns (bool) {
        return _watcherAttesters[watcherId][attester];
    }

    /// @notice Total watt-hours generated by a generator project (energyType != 0).
    function getTotalGeneratedEnergy(uint64 projectId) external view returns (uint256) {
        return _totalGeneratedWh[projectId];
    }

    /// @notice Total watt-hours consumed by a consumer project (energyType == 0).
    function getTotalConsumedEnergy(uint64 projectId) external view returns (uint256) {
        return _totalConsumedWh[projectId];
    }

    /// @notice Total watt-hours generated across the generator projects currently under a watcher.
    function getTotalGeneratedEnergyByWatcher(uint64 watcherId) external view returns (uint256) {
        return _totalGeneratedWhByWatcher[watcherId];
    }

    /// @notice Total watt-hours consumed across the consumer projects currently under a watcher.
    function getTotalConsumedEnergyByWatcher(uint64 watcherId) external view returns (uint256) {
        return _totalConsumedWhByWatcher[watcherId];
    }

    /// @notice Returns the metadata URI for a project, or empty string if none has been set.
    function getProjectMetadataURI(uint64 projectId) external view returns (string memory) {
        return _projectMetadataURIs[projectId];
    }

    /// @notice Returns the UID of the current (not replaced) attestation for exactly
    ///         [fromTimestamp, toTimestamp), or bytes32(0) if there is none.
    ///         Works for attestations recorded by version 1 and version 2, and never returns a replaced UID
    ///         as long as UIDs are unique. The registry rejects self-replacement (newUid == oldUid) for every
    ///         UID and detects other UID reuse only for UIDs with a version 2 record; an owner-authorized
    ///         direct resolver that reuses a version 1 UID can break this (the deployed resolver cannot:
    ///         EAS UIDs are unique). See docs/UPGRADE-v2.md "Legacy UIDs".
    function getAttestedPeriodUID(
        uint64 projectId,
        uint64 fromTimestamp,
        uint64 toTimestamp
    ) external view returns (bytes32) {
        bytes32 uid = _attestedPeriodStarts[projectId][fromTimestamp];
        if (uid == bytes32(0)) return bytes32(0);
        uint64 recordTo = _attestationRecords[uid].toTimestamp;
        if (recordTo != 0) return recordTo == toTimestamp ? uid : bytes32(0);
        return _attestedPeriods[projectId][fromTimestamp][toTimestamp] == uid ? uid : bytes32(0);
    }

    /// @notice Returns the UID of the current attestation that starts at fromTimestamp, or bytes32(0)
    ///         if the start is free. Useful for debugging why an attestation starting at
    ///         fromTimestamp failed: if this returns non-zero, the start timestamp is already taken.
    function getAttestedPeriodStartUID(
        uint64 projectId,
        uint64 fromTimestamp
    ) external view returns (bytes32) {
        return _attestedPeriodStarts[projectId][fromTimestamp];
    }

    /// @notice Returns the toTimestamp of the most recent attestation for a project, or 0 if no attestations yet.
    ///         This is the "chain tip" — the next attestation must start exactly at this timestamp
    ///         (linear chain enforcement). Replacements do not change it.
    /// @param projectId The project to query.
    /// @return The toTimestamp of the last attestation in the chain, or 0 if the project has no attestations.
    function getProjectLastTimestamp(uint64 projectId) external view returns (uint64) {
        return _lastToTimestamp[projectId];
    }

    /// @notice Returns the UID that replaced a given attestation, allowing callers to follow the replacement chain.
    ///         This enables auditors to trace corrections: if attestation A was replaced with B, and B was replaced with C,
    ///         then getReplacementUID(A) = B and getReplacementUID(B) = C.
    /// @param uid The attestation UID to check.
    /// @return The UID of the replacement attestation, or bytes32(0) if this attestation has not been replaced
    ///         (i.e., the current attestation for that period, or an unknown UID), as long as UIDs are
    ///         unique. The registry rejects self-replacement (newUid == oldUid) for every UID and detects
    ///         other UID reuse only for UIDs with a version 2 record; an owner-authorized direct resolver
    ///         that reuses a version 1 UID can break this (e.g. a replacement chain that loops). The deployed
    ///         resolver cannot cause this: EAS UIDs are unique. See docs/UPGRADE-v2.md "Legacy UIDs".
    function getReplacementUID(bytes32 uid) external view returns (bytes32) {
        return _replacedBy[uid];
    }

    /// @notice Returns the stored record of an attestation recorded by version 2 (new or replacement,
    ///         including replaced ones), or (0, 0) for unknown UIDs and attestations recorded by version 1.
    /// @return toTimestamp Exclusive end of the attested period (Unix seconds, UTC).
    /// @return energyWh    Total energy of the attestation in Wh.
    function getAttestationRecord(bytes32 uid) external view returns (uint64 toTimestamp, uint256 energyWh) {
        AttestationRecord memory record = _attestationRecords[uid];
        return (record.toTimestamp, record.energyWh);
    }

    /// @notice Returns true if the attestation has a version 2 record (see getAttestationRecord).
    function hasAttestationRecord(bytes32 uid) external view returns (bool) {
        return _attestationRecords[uid].toTimestamp != 0;
    }
}
