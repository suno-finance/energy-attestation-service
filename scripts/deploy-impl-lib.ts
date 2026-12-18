// Helpers and the deploy path of scripts/deploy-registry-v2-impl.ts (tested in test/DeployImplLib.test.ts against
// the in-process Hardhat network; the script itself only adds git and the real network connection).

/** Chain id each named Hardhat network must report before anything is deployed. */
export const EXPECTED_CHAIN_IDS: Record<string, bigint> = { amoy: 80002n, celo: 42220n, polygon: 137n };

/** Throws unless networkName is a known public network and the connected chain reports its chain id. */
export function checkNetwork(networkName: string, chainId: bigint, networks: Record<string, bigint> = EXPECTED_CHAIN_IDS): void {
  const expected = networks[networkName];
  if (expected === undefined) {
    throw new Error(
      `Refusing to deploy on network "${networkName}": use --network ${Object.keys(networks).join(" | ")}.`
    );
  }
  if (chainId !== expected) {
    throw new Error(`Refusing to deploy: network "${networkName}" must have chain id ${expected}, the RPC reports ${chainId}.`);
  }
}

/** Untracked snapshot files of scripts/registry-v2-snapshot.ts (git-ignored too); they never affect the bytecode. */
const SNAPSHOT_FILE = /^\?\? (.*\/)?registry-snapshot-[^/]*\.json$/;

/** `git status --porcelain` lines that make the tree dirty for a deploy (untracked snapshot files excluded). */
export function relevantChanges(porcelainLines: string[]): string[] {
  return porcelainLines.filter((line) => line.trim() !== "" && !SNAPSHOT_FILE.test(line));
}

/** Networks where ALLOW_DIRTY=1 is accepted (the testnet rehearsal only). */
export const ALLOW_DIRTY_NETWORKS = ["amoy"];

/**
 * Throws when the source tree is not a clean commit (the deployed bytecode must map to a commit hash), and when
 * ALLOW_DIRTY is used on a network other than the testnet rehearsal. Returns the dirty files that were allowed.
 */
export function checkSource(commit: string, porcelainLines: string[], allowDirty: boolean, networkName: string): string[] {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Not a git commit: "${commit}"`);
  const dirtyFiles = relevantChanges(porcelainLines);
  if (dirtyFiles.length === 0) return [];
  if (!allowDirty) {
    throw new Error(
      `Refusing to deploy from a working tree with uncommitted changes (${dirtyFiles.length} files, e.g. ${dirtyFiles[0]}). ` +
        `Commit or stash them so the implementation maps to a commit hash (ALLOW_DIRTY=1 overrides on ${ALLOW_DIRTY_NETWORKS.join(", ")} only).`
    );
  }
  if (!ALLOW_DIRTY_NETWORKS.includes(networkName)) {
    throw new Error(`Refusing ALLOW_DIRTY=1 on network "${networkName}": only ${ALLOW_DIRTY_NETWORKS.join(", ")} accepts an uncommitted tree.`);
  }
  return dirtyFiles;
}

/** Banner printed when a deploy runs from an uncommitted tree: the commit hash does not describe the bytecode. */
export function dirtyWarning(commit: string, dirtyFiles: string[]): string {
  const line = "!".repeat(78);
  return [
    line,
    `WARNING: ALLOW_DIRTY=1 - ${dirtyFiles.length} uncommitted change(s), e.g. ${dirtyFiles[0]}.`,
    `The bytecode does NOT correspond to commit ${commit}. Rehearsal only: never use this`,
    "implementation for an upgrade on a production network.",
    line,
  ].join("\n");
}

/** The block-explorer verification command for the implementation (its constructor takes no arguments). */
export function verifyCommand(networkName: string, implementation: string): string {
  return `npx hardhat verify --network ${networkName} --contract contracts/EnergyRegistry.sol:EnergyRegistry ${implementation}`;
}

/** Minimal surface of a Hardhat ethers connection used by deployImplementation (lets tests inject one). */
export interface DeployConnection {
  networkName: string;
  ethers: {
    provider: { getNetwork(): Promise<{ chainId: bigint }> };
    getSigners(): Promise<Array<{ address: string }>>;
    getContractFactory(name: string): Promise<{
      deploy(): Promise<{
        waitForDeployment(): Promise<unknown>;
        getAddress(): Promise<string>;
        deploymentTransaction(): { wait(): Promise<{ hash: string; blockNumber: number; gasUsed: bigint } | null> } | null;
      }>;
    }>;
  };
}

/**
 * The deploy path of scripts/deploy-registry-v2-impl.ts: network check, source check, deploy EnergyRegistry, print
 * the result. `expected` defaults to the public networks; tests pass the in-process network.
 */
export async function deployImplementation(
  connection: DeployConnection,
  source: { commit: string; porcelainLines: string[]; allowDirty: boolean },
  log: (line: string) => void = console.log,
  expected: Record<string, bigint> = EXPECTED_CHAIN_IDS
): Promise<{ address: string; txHash: string }> {
  const { ethers, networkName } = connection;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  checkNetwork(networkName, chainId, expected);
  const dirtyFiles = checkSource(source.commit, source.porcelainLines, source.allowDirty, networkName);
  if (dirtyFiles.length > 0) log(dirtyWarning(source.commit, dirtyFiles));

  const [deployer] = await ethers.getSigners();
  log(`Network         : ${networkName} (chain ${chainId})`);
  log(`Source commit   : ${source.commit}${dirtyFiles.length > 0 ? " PLUS UNCOMMITTED CHANGES (see warning)" : ""}`);
  log(`Deployer        : ${deployer.address} (needs gas only; gains no rights)`);

  const implementation = await (await ethers.getContractFactory("EnergyRegistry")).deploy();
  await implementation.waitForDeployment();
  const address = await implementation.getAddress();
  const receipt = await implementation.deploymentTransaction()!.wait();
  log(`Implementation  : ${address}`);
  log(`Deploy tx       : ${receipt!.hash} (block ${receipt!.blockNumber}, gas ${receipt!.gasUsed})`);
  log(`\nVerify the source on the block explorer:\n  ${verifyCommand(networkName, address)}`);
  log(
    `\nNext (docs/UPGRADE-v2.md §3): dry run with NEW_IMPLEMENTATION=${address}, then the owner sends ` +
      `upgradeToAndCall(${address}, 0x) to the registry proxy. Record the commit hash above with the address.`
  );
  return { address, txHash: receipt!.hash };
}
