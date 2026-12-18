// Unit tests of the pure helpers behind scripts/upgrade-registry-dry-run.ts.
import { describe, it } from "mocha";
import { expect } from "chai";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DEFAULT_MAX_IDS,
  maxIdsFromEnv,
  parseKnownAttestation,
  remoteChainId,
  resolveForkStack,
  sameBytes32,
} from "../scripts/dry-run-lib.js";

const deployments = JSON.parse(readFileSync("deployment-addresses.json", "utf8")) as Record<string, Record<string, string>>;
const PROXY = "0xA5B5f895091d79d1f099531cDB8cb896F17ec4C1";

/** Message of the error a promise rejects with ("" if it resolves). */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "";
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Tiny local JSON-RPC mock: answers every request with the given status and body. Every request is recorded
 * (method, path and raw body) BEFORE any parsing, so even a body-less request (e.g. a followed redirect
 * turned into a GET) shows up in `requests`.
 */
async function mockRpc(status: number, body: unknown, headers: Record<string, string> = {}): Promise<{ url: string; requests: unknown[]; server: Server }> {
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, raw });
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, server };
}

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

  it("resolveForkStack treats empty-string overrides as unset", function () {
    const stack = resolveForkStack(137n, { REGISTRY_ADDRESS: PROXY, RESOLVER_ADDRESS: "", EAS_ADDRESS: " ", SCHEMA_UID: "" }, deployments);
    expect(stack).to.deep.equal({ proxy: PROXY, resolver: deployments.polygon.resolver, eas: deployments.polygon.eas, schemaUID: deployments.polygon.schemaUID });
    expect(() => resolveForkStack(137n, { REGISTRY_ADDRESS: "" }, deployments)).to.throw(/REGISTRY_ADDRESS/);
    expect(() => resolveForkStack(31337n, { REGISTRY_ADDRESS: PROXY, RESOLVER_ADDRESS: "", EAS_ADDRESS: "0x02", SCHEMA_UID: "0x03" }, deployments)).to.throw(/Chain 31337/);
  });

  it("remoteChainId sends one eth_chainId call and parses the hex result (local mock JSON-RPC server)", async function () {
    const ok = await mockRpc(200, { jsonrpc: "2.0", id: 1, result: "0x89" });
    try {
      expect(await remoteChainId(ok.url)).to.equal(137n);
      expect(ok.requests).to.have.length(1);
      expect(ok.requests[0]).to.include({ method: "POST" });
      expect(JSON.parse((ok.requests[0] as { raw: string }).raw)).to.deep.equal({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
    } finally {
      ok.server.close();
    }
    const rpcError = await mockRpc(200, { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } });
    try {
      expect(await rejection(remoteChainId(rpcError.url))).to.match(/method not found/);
    } finally {
      rpcError.server.close();
    }
    // A redirect is refused, not followed (the target would answer a valid chain id). 307 keeps the method
    // and body, so a followed redirect would be a complete POST the target records.
    for (const status of [302, 307]) {
      const target = await mockRpc(200, { jsonrpc: "2.0", id: 1, result: "0x1" });
      const redirect = await mockRpc(status, {}, { location: target.url });
      try {
        expect(await rejection(remoteChainId(redirect.url))).to.match(/eth_chainId on FORK_URL failed: .*redirect/i);
        expect(redirect.requests).to.have.length(1);
        expect(target.requests).to.deep.equal([]);
      } finally {
        redirect.server.close();
        target.server.close();
      }
    }
    const httpError = await mockRpc(503, {});
    try {
      expect(await rejection(remoteChainId(httpError.url))).to.match(/eth_chainId on FORK_URL failed: HTTP 503/);
      // scripts/registry-v2-snapshot.ts names its own variable
      expect(await rejection(remoteChainId(httpError.url, 15_000, "RPC_URL"))).to.match(/eth_chainId on RPC_URL failed: HTTP 503/);
    } finally {
      httpError.server.close();
    }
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
