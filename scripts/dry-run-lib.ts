// Pure helpers of scripts/upgrade-registry-dry-run.ts, kept separate so they can be unit tested
// (test/DryRunLib.test.ts). Nothing here signs or sends a transaction.
import { JsonRpcProvider } from "ethers";

export interface DryRunStack {
  proxy: string;
  resolver: string;
  eas: string;
  schemaUID: string;
}

export interface KnownAttestation {
  projectId: string;
  fromTimestamp: string;
  toTimestamp: string;
  uid: string;
}

/** deployment-addresses.json network names by chain id. */
export const NETWORK_BY_CHAIN_ID: Record<string, string> = { "137": "polygon", "42220": "celo", "80002": "amoy" };

export const DEFAULT_MAX_IDS = 200n;

/**
 * Chain id of the forked (remote) chain. The in-process fork reports Hardhat's own chain id (31337),
 * so the real one is read from FORK_URL with a read-only eth_chainId call.
 */
export async function remoteChainId(forkUrl: string): Promise<bigint> {
  const provider = new JsonRpcProvider(forkUrl);
  try {
    return (await provider.getNetwork()).chainId;
  } finally {
    provider.destroy();
  }
}

/**
 * Registry proxy, resolver, EAS and schema UID for a fork: REGISTRY_ADDRESS is required; the rest come
 * from deployment-addresses.json for the remote chain id, each overridable by RESOLVER_ADDRESS,
 * EAS_ADDRESS and SCHEMA_UID.
 */
export function resolveForkStack(
  chainId: bigint,
  env: Record<string, string | undefined>,
  deployments: Record<string, Record<string, string>>
): DryRunStack {
  const proxy = env.REGISTRY_ADDRESS;
  if (!proxy) throw new Error("Set REGISTRY_ADDRESS (the registry proxy) when FORK_URL is set.");
  const name = NETWORK_BY_CHAIN_ID[chainId.toString()];
  const known = name ? deployments[name] ?? {} : {};
  const resolver = env.RESOLVER_ADDRESS ?? known.resolver;
  const eas = env.EAS_ADDRESS ?? known.eas;
  const schemaUID = env.SCHEMA_UID ?? known.schemaUID;
  if (!resolver || !eas || !schemaUID) {
    throw new Error(`Chain ${chainId} is not in deployment-addresses.json: set RESOLVER_ADDRESS, EAS_ADDRESS and SCHEMA_UID.`);
  }
  return { proxy, resolver, eas, schemaUID };
}

/** Parses KNOWN_ATTESTATION=projectId,fromTimestamp,toTimestamp,uid (whitespace tolerated). */
export function parseKnownAttestation(value: string): KnownAttestation {
  const parts = value.split(",").map((x) => x.trim());
  if (parts.length !== 4 || parts.some((x) => x === "")) {
    throw new Error("KNOWN_ATTESTATION must be projectId,fromTimestamp,toTimestamp,uid");
  }
  const [projectId, fromTimestamp, toTimestamp, uid] = parts;
  return { projectId, fromTimestamp, toTimestamp, uid };
}

/** Compares two bytes32 hex strings ignoring case (checksummed or pasted values). */
export function sameBytes32(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** MAX_IDS env value (positive integer) or the default cap of watcher / project IDs compared. */
export function maxIdsFromEnv(value: string | undefined): bigint {
  if (value === undefined || value === "") return DEFAULT_MAX_IDS;
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`MAX_IDS must be a positive integer, got "${value}"`);
  return BigInt(value);
}
