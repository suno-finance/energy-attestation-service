// Executable form of the off-chain UID rule documented in docs/UPGRADE-v2.md ("For indexers") and in the
// README trust model. Used by test/RegistryUpgrade.test.ts to check that the documented rule flags every
// pinned UID-reuse case and nothing in a legitimate history.
import { ZeroHash } from "ethers";
import type { Stack } from "./helpers.js";

/**
 * Replays every EnergyAttested / EnergyReplaced log of one registry proxy (one chain) in canonical order,
 * (blockNumber, logIndex), and returns the violations of the rule:
 * - bytes32(0) in any role (uid, oldUid, newUid) is a violation;
 * - every UID may be introduced exactly once, as `uid` of an EnergyAttested or `newUid` of an EnergyReplaced;
 *   a UID that appears again as `uid` or `newUid` after it was already seen in any role is a violation;
 * - `oldUid` must be a previously introduced UID that has not already been used as `oldUid`.
 * bytes32(0) is never counted as introduced, but it is counted as seen.
 */
export async function uidRuleViolations(registry: Stack["registry"]): Promise<string[]> {
  const attested = await registry.queryFilter(registry.filters.EnergyAttested(), 0);
  const replaced = await registry.queryFilter(registry.filters.EnergyReplaced(), 0);
  const logs = [...attested, ...replaced].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  const seen = new Set<string>();
  const introduced = new Set<string>();
  const usedAsOld = new Set<string>();
  const violations: string[] = [];
  const checkZero = (uid: string, role: string) => {
    if (uid === ZeroHash) violations.push(`${role} is bytes32(0)`);
  };
  const introduce = (uid: string, role: string) => {
    checkZero(uid, role);
    if (seen.has(uid)) violations.push(`${role} ${uid} was already seen`);
    seen.add(uid);
    if (uid !== ZeroHash) introduced.add(uid);
  };
  for (const log of logs) {
    const parsed = registry.interface.parseLog(log)!;
    if (parsed.name === "EnergyAttested") {
      introduce(parsed.args.uid as string, "uid");
    } else {
      const oldUid = parsed.args.oldUid as string;
      checkZero(oldUid, "oldUid");
      if (!introduced.has(oldUid)) violations.push(`oldUid ${oldUid} was never introduced`);
      if (usedAsOld.has(oldUid)) violations.push(`oldUid ${oldUid} was already used as oldUid`);
      usedAsOld.add(oldUid);
      seen.add(oldUid);
      introduce(parsed.args.newUid as string, "newUid");
    }
  }
  return violations;
}
