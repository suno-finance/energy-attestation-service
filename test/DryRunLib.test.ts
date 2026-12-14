// Unit tests of the pure helpers behind scripts/upgrade-registry-dry-run.ts.
import { describe, it } from "mocha";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import {
  DEFAULT_MAX_IDS,
  maxIdsFromEnv,
  parseKnownAttestation,
  resolveForkStack,
  sameBytes32,
} from "../scripts/dry-run-lib.js";

const deployments = JSON.parse(readFileSync("deployment-addresses.json", "utf8")) as Record<string, Record<string, string>>;
const PROXY = "0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1";

describe("Dry-run helpers", function () {
  it("resolveForkStack uses the REMOTE chain id for the deployment-addresses.json lookup", function () {
    for (const [chainId, name] of [[137n, "polygon"], [42220n, "celo"], [80002n, "amoy"]] as const) {
      const stack = resolveForkStack(chainId, { REGISTRY_ADDRESS: PROXY }, deployments);
      expect(stack).to.deep.equal({
        proxy: PROXY,
        resolver: deployments[name].resolver,
        eas: deployments[name].eas,
        schemaUID: deployments[name].schemaUID,
      });
    }
  });

  it("resolveForkStack rejects Hardhat's local chain id without overrides and honours overrides", function () {
    expect(() => resolveForkStack(31337n, { REGISTRY_ADDRESS: PROXY }, deployments)).to.throw(/Chain 31337 is not in deployment-addresses.json/);
    expect(() => resolveForkStack(137n, {}, deployments)).to.throw(/REGISTRY_ADDRESS/);
    const env = { REGISTRY_ADDRESS: PROXY, RESOLVER_ADDRESS: "0x01", EAS_ADDRESS: "0x02", SCHEMA_UID: "0x03" };
    expect(resolveForkStack(31337n, env, deployments)).to.deep.equal({ proxy: PROXY, resolver: "0x01", eas: "0x02", schemaUID: "0x03" });
    expect(resolveForkStack(137n, { REGISTRY_ADDRESS: PROXY, SCHEMA_UID: "0x03" }, deployments).schemaUID).to.equal("0x03");
  });

  it("KNOWN_ATTESTATION is parsed with whitespace and its uid compared case-insensitively", function () {
    const uid = "0xd2f442d38cda6483d98f1750fada0649198c7000285fa4d943daa0b4d883a329";
    const k = parseKnownAttestation(` 1, 1000 ,1060, ${uid.toUpperCase().replace("0X", "0x")} `);
    expect(k).to.deep.equal({ projectId: "1", fromTimestamp: "1000", toTimestamp: "1060", uid: uid.toUpperCase().replace("0X", "0x") });
    expect(sameBytes32(k.uid, uid)).to.equal(true);
    expect(sameBytes32(uid, uid.replace(/9$/, "8"))).to.equal(false);
    expect(() => parseKnownAttestation("1,1000,1060")).to.throw(/KNOWN_ATTESTATION/);
    expect(() => parseKnownAttestation("1,,1060,0x01")).to.throw(/KNOWN_ATTESTATION/);
  });

  it("MAX_IDS defaults to 200 and must be a positive integer", function () {
    expect(maxIdsFromEnv(undefined)).to.equal(DEFAULT_MAX_IDS);
    expect(maxIdsFromEnv("")).to.equal(200n);
    expect(maxIdsFromEnv("5000")).to.equal(5000n);
    for (const bad of ["0", "-1", "1e3", "abc"]) expect(() => maxIdsFromEnv(bad)).to.throw(/MAX_IDS/);
  });
});
