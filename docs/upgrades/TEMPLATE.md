# EnergyRegistry upgrade record — <network>

Copy this file to `docs/upgrades/<network>.md` (`amoy`, `celo` or `polygon`), fill it in after step 6 of
[docs/UPGRADE-v2.md](../UPGRADE-v2.md) section 3, and commit it together with the `registryImpl` update of that
network in `deployment-addresses.json`. One section per upgrade, newest last. Paste command output verbatim;
write `n/a` where a step did not apply, never leave a field blank.

## v1 -> v2 (`registry-v2.0.0`)

| Field | Value |
| --- | --- |
| Network (chain id) | <network> (<chain id>) |
| Registry proxy | `0x…` |
| Source tag / commit | `registry-v2.0.0` / `<git rev-parse HEAD>` |
| Previous implementation (rollback target, snapshot `meta.implementation`) | `0x…` |
| Previous implementation code (snapshot `meta.implementationCode`) | e.g. `v1 baseline (…)` |
| Snapshot block (`meta.blockNumber`) | <block> |
| Snapshot file SHA-256 (`shasum -a 256 <file>`; file kept by the owner) | `<hash>` |
| Snapshot `meta.registryVersion` / raw slots 23–26 set | `v1` / none |
| Slot-22 scan (`storage.recordsFromBlock` / UIDs / with a record) | <block> / <n> / <m>, or `n/a` |
| New implementation address (step 2) | `0x…` |
| Implementation deploy tx (step 2) | `0x…` |
| Explorer verification of the implementation | <link or `npx hardhat verify` output> |
| Upgrade tx (step 5) | `0x…` |
| Upgrade block (step 5) | <block> |
| Sent by (owner EOA or Safe) | `0x…` |
| First regular attestation under v2 (UID, tx) | `0x…`, `0x…` |
| `deployment-addresses.json` `registryImpl` updated in commit | `<commit>` |

### Step 0 — authorized resolvers and inverted units

```
<ResolverAuthorized events found; inverted units found (or "none")>
```

### Step 1 — snapshot output

```
<MODE=snapshot output>
```

### Step 3 — dry run output

```
<upgrade-registry-dry-run.ts output, including the printed transaction>
```

### Step 6 — verify output (first RPC)

```
<MODE=verify output; every line [ok]>
```

### Second-RPC cross-check

```
<BLOCK-pinned snapshot diff, or MODE=verify output against the second RPC>
```

### Notes

<anything unusual: lines checked by hand (only a `… not derivable` slot-22 line, with the record read at the snapshot block), retries, RPC used, soak time before the next network>
