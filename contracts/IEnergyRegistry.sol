// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IEnergyRegistry
/// @notice Interface used by EnergyAttestationResolver to read state from and write to EnergyRegistry.
///         Units: energy in watt-hours (Wh); timestamps in Unix seconds (UTC); a period is
///         [fromTimestamp, toTimestamp) with toTimestamp exclusive.
interface IEnergyRegistry {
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
