// Deploys the EnergyRegistry v2 IMPLEMENTATION only. It does NOT deploy a proxy and does NOT upgrade
// anything: the upgrade itself is the owner's upgradeToAndCall(newImplementation, 0x) on the proxy
// (docs/UPGRADE-v2.md §3). The implementation is inert: its constructor disables initializers, so the
// deploying account gains no rights over it or over any proxy.
//
//   npx hardhat run scripts/deploy-registry-v2-impl.ts --network amoy|celo|polygon
//
// Signer: the first account of the named network in hardhat.config.ts (configuration variable
// PRIVATE_KEY_DEPLOYER), like scripts/deploy.ts. Any funded account works; it does not need to be the
// registry owner. Refuses to run unless the RPC reports the network's chain id (amoy 80002, celo 42220,
// polygon 137) and the git working tree is clean (the printed commit hash is the source of the bytecode).
import hre from "hardhat";
import { execFileSync } from "node:child_process";
import { checkNetwork, checkSource, verifyCommand } from "./deploy-impl-lib.js";

async function main() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).split("\n").filter((l) => l.trim() !== "");
  checkSource(commit, dirty, process.env.ALLOW_DIRTY === "1");

  const connection = await hre.network.connect();
  const { ethers, networkName } = connection;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  checkNetwork(networkName, chainId);

  const [deployer] = await ethers.getSigners();
  console.log(`Network         : ${networkName} (chain ${chainId})`);
  console.log(`Source commit   : ${commit}`);
  console.log(`Deployer        : ${deployer.address} (needs gas only; gains no rights)`);

  const factory = await ethers.getContractFactory("EnergyRegistry");
  const implementation = await factory.deploy();
  await implementation.waitForDeployment();
  const address = await implementation.getAddress();
  const receipt = await implementation.deploymentTransaction()!.wait();
  console.log(`Implementation  : ${address}`);
  console.log(`Deploy tx       : ${receipt!.hash} (block ${receipt!.blockNumber}, gas ${receipt!.gasUsed})`);
  console.log(`\nVerify the source on the block explorer:\n  ${verifyCommand(networkName, address)}`);
  console.log(
    `\nNext (docs/UPGRADE-v2.md §3): dry run with NEW_IMPLEMENTATION=${address}, then the owner sends ` +
      `upgradeToAndCall(${address}, 0x) to the registry proxy. Record the commit hash above with the address.`
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
