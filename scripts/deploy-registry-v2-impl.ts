// Deploys the EnergyRegistry v2 IMPLEMENTATION only. It does NOT deploy a proxy and does NOT upgrade
// anything: the upgrade itself is the owner's upgradeToAndCall(newImplementation, 0x) on the proxy
// (docs/UPGRADE-v2.md §3). The implementation is inert: its constructor disables initializers, so the
// deploying account gains no rights over it or over any proxy.
//
//   npx hardhat run scripts/deploy-registry-v2-impl.ts --network amoy|celo|polygon
//
// Signer: the first account of the named network in hardhat.config.ts (configuration variable
// PRIVATE_KEY_DEPLOYER), like scripts/deploy.ts. Any funded account works; it does not need to be the
// registry owner. hardhat.config.ts lists PRIVATE_KEY_DEPLOYER and PRIVATE_KEY_WATCHER as the network's accounts,
// so both configuration variables must resolve for --network (PRIVATE_KEY_WATCHER signs nothing here). Refuses to run unless the RPC reports the network's chain id (amoy 80002, celo 42220,
// polygon 137) and the git working tree is clean (the printed commit hash is the source of the bytecode);
// untracked registry-snapshot-*.json files are ignored. ALLOW_DIRTY=1 is accepted on amoy only, with a warning.
import hre from "hardhat";
import { execFileSync } from "node:child_process";
import { deployImplementation } from "./deploy-impl-lib.js";

async function main() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const porcelainLines = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).split("\n");
  const connection = await hre.network.connect();
  await deployImplementation(connection as never, { commit, porcelainLines, allowDirty: process.env.ALLOW_DIRTY === "1" });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
