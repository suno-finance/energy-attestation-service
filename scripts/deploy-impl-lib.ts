// Pure helpers of scripts/deploy-registry-v2-impl.ts (unit-tested in test/DeployImplLib.test.ts).

/** Chain id each named Hardhat network must report before anything is deployed. */
export const EXPECTED_CHAIN_IDS: Record<string, bigint> = { amoy: 80002n, celo: 42220n, polygon: 137n };

/** Throws unless networkName is a known public network and the connected chain reports its chain id. */
export function checkNetwork(networkName: string, chainId: bigint): void {
  const expected = EXPECTED_CHAIN_IDS[networkName];
  if (expected === undefined) {
    throw new Error(
      `Refusing to deploy on network "${networkName}": use --network ${Object.keys(EXPECTED_CHAIN_IDS).join(" | ")}.`
    );
  }
  if (chainId !== expected) {
    throw new Error(`Refusing to deploy: network "${networkName}" must have chain id ${expected}, the RPC reports ${chainId}.`);
  }
}

/** Throws when the source tree is not a clean commit (the deployed bytecode must map to a commit hash). */
export function checkSource(commit: string, dirtyFiles: string[], allowDirty: boolean): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Not a git commit: "${commit}"`);
  if (dirtyFiles.length > 0 && !allowDirty) {
    throw new Error(
      `Refusing to deploy from a working tree with uncommitted changes (${dirtyFiles.length} files, e.g. ${dirtyFiles[0]}). ` +
        "Commit or stash them so the implementation maps to a commit hash (ALLOW_DIRTY=1 overrides, not recommended)."
    );
  }
}

/** The block-explorer verification command for the implementation (its constructor takes no arguments). */
export function verifyCommand(networkName: string, implementation: string): string {
  return `npx hardhat verify --network ${networkName} ${implementation}`;
}
