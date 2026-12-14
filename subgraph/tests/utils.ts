import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import { newMockEvent } from "matchstick-as/assembly/index";
import {
  EnergyAttested,
  EnergyReplaced,
  EnergyTypeRegistered,
  ProjectRegistered,
  WatcherRegistered,
} from "../generated/EnergyRegistry/EnergyRegistry";
import {
  handleEnergyAttested,
  handleEnergyReplaced,
  handleEnergyTypeRegistered,
  handleProjectRegistered,
  handleWatcherRegistered,
} from "../src/mapping";
import { DailyEnergySnapshot } from "../generated/schema";
import { timestampToDateString } from "../src/helpers";

export const ATTESTER = "0x00000000000000000000000000000000000000a1";
export const OWNER = "0x00000000000000000000000000000000000000b2";
export const DAY = 86400;
export const HOUR = 3600;
// 2024-01-01T05:00:00Z = 2024-01-01 00:00 in America/Bogota (UTC-5)
export const JAN1_0500Z: i64 = 1704085200;

function u(value: i64): ethereum.Value {
  return ethereum.Value.fromUnsignedBigInt(BigInt.fromI64(value));
}

function param(name: string, value: ethereum.Value): ethereum.EventParam {
  return new ethereum.EventParam(name, value);
}

export function uid(n: i32): string {
  let hex = n.toString(16);
  while (hex.length < 64) hex = "0" + hex;
  return "0x" + hex;
}

export function big(values: Array<i64>): Array<BigInt> {
  let out = new Array<BigInt>();
  for (let i = 0; i < values.length; i++) out.push(BigInt.fromI64(values[i]));
  return out;
}

export function bigFromStrings(values: Array<string>): Array<BigInt> {
  let out = new Array<BigInt>();
  for (let i = 0; i < values.length; i++) out.push(BigInt.fromString(values[i]));
  return out;
}

export function sum(values: Array<BigInt>): BigInt {
  let total = BigInt.fromI32(0);
  for (let i = 0; i < values.length; i++) total = total.plus(values[i]);
  return total;
}

export function setupProject(projectId: i32, watcherId: i32, energyType: i32): void {
  if (energyType != 0) {
    let et = changetype<EnergyTypeRegistered>(newMockEvent());
    et.parameters = new Array();
    et.parameters.push(param("id", u(energyType)));
    et.parameters.push(param("name", ethereum.Value.fromString("solar_pv")));
    handleEnergyTypeRegistered(et);
  }

  let w = changetype<WatcherRegistered>(newMockEvent());
  w.parameters = new Array();
  w.parameters.push(param("watcherId", u(watcherId)));
  w.parameters.push(param("name", ethereum.Value.fromString("watcher")));
  w.parameters.push(param("owner", ethereum.Value.fromAddress(Address.fromString(OWNER))));
  handleWatcherRegistered(w);

  let p = changetype<ProjectRegistered>(newMockEvent());
  p.parameters = new Array();
  p.parameters.push(param("projectId", u(projectId)));
  p.parameters.push(param("watcherId", u(watcherId)));
  p.parameters.push(param("name", ethereum.Value.fromString("project")));
  p.parameters.push(param("energyType", u(energyType)));
  handleProjectRegistered(p);
}

export function attest(
  projectId: i32,
  attestationUid: string,
  fromTimestamp: i64,
  toTimestamp: i64,
  energyWh: BigInt,
  energyType: i32,
  readings: Array<BigInt>
): void {
  let ev = changetype<EnergyAttested>(newMockEvent());
  ev.parameters = new Array();
  ev.parameters.push(param("projectId", u(projectId)));
  ev.parameters.push(param("uid", ethereum.Value.fromFixedBytes(Bytes.fromHexString(attestationUid))));
  ev.parameters.push(param("fromTimestamp", u(fromTimestamp)));
  ev.parameters.push(param("toTimestamp", u(toTimestamp)));
  ev.parameters.push(param("energyWh", ethereum.Value.fromUnsignedBigInt(energyWh)));
  ev.parameters.push(param("attester", ethereum.Value.fromAddress(Address.fromString(ATTESTER))));
  ev.parameters.push(param("energyType", u(energyType)));
  ev.parameters.push(param("metadataURI", ethereum.Value.fromString("")));
  ev.parameters.push(param("readings", ethereum.Value.fromUnsignedBigIntArray(readings)));
  handleEnergyAttested(ev);
}

export function attestReadings(projectId: i32, attestationUid: string, fromTimestamp: i64, intervalSeconds: i64, energyType: i32, readings: Array<BigInt>): void {
  attest(projectId, attestationUid, fromTimestamp, fromTimestamp + intervalSeconds * readings.length, sum(readings), energyType, readings);
}

export function replace(
  projectId: i32,
  oldUid: string,
  newUid: string,
  fromTimestamp: i64,
  toTimestamp: i64,
  oldEnergyWh: BigInt,
  newEnergyWh: BigInt,
  newReadings: Array<BigInt>
): void {
  let ev = changetype<EnergyReplaced>(newMockEvent());
  ev.parameters = new Array();
  ev.parameters.push(param("projectId", u(projectId)));
  ev.parameters.push(param("oldUid", ethereum.Value.fromFixedBytes(Bytes.fromHexString(oldUid))));
  ev.parameters.push(param("newUid", ethereum.Value.fromFixedBytes(Bytes.fromHexString(newUid))));
  ev.parameters.push(param("fromTimestamp", u(fromTimestamp)));
  ev.parameters.push(param("toTimestamp", u(toTimestamp)));
  ev.parameters.push(param("oldEnergyWh", ethereum.Value.fromUnsignedBigInt(oldEnergyWh)));
  ev.parameters.push(param("newEnergyWh", ethereum.Value.fromUnsignedBigInt(newEnergyWh)));
  ev.parameters.push(param("attester", ethereum.Value.fromAddress(Address.fromString(ATTESTER))));
  ev.parameters.push(param("metadataURI", ethereum.Value.fromString("")));
  ev.parameters.push(param("newReadings", ethereum.Value.fromUnsignedBigIntArray(newReadings)));
  handleEnergyReplaced(ev);
}

export function dateOf(timestamp: i64): string {
  return timestampToDateString(BigInt.fromI64(timestamp));
}

export function snapshotId(projectId: i32, timestamp: i64): string {
  return projectId.toString() + "-" + dateOf(timestamp);
}

// Generated Wh of the UTC day containing `timestamp`, 0 if there is no snapshot
export function generatedOn(projectId: i32, timestamp: i64): BigInt {
  let s = DailyEnergySnapshot.load(snapshotId(projectId, timestamp));
  return s == null ? BigInt.fromI32(0) : s.generatedWh;
}

export function consumedOn(projectId: i32, timestamp: i64): BigInt {
  let s = DailyEnergySnapshot.load(snapshotId(projectId, timestamp));
  return s == null ? BigInt.fromI32(0) : s.consumedWh;
}

// Sum of generatedWh (or consumedWh) over every UTC day in [fromTimestamp - 1 day, toTimestamp + 1 day]
export function snapshotTotal(projectId: i32, fromTimestamp: i64, toTimestamp: i64, generated: boolean): BigInt {
  let total = BigInt.fromI32(0);
  for (let t = fromTimestamp - DAY; t <= toTimestamp + DAY; t += DAY) {
    total = total.plus(generated ? generatedOn(projectId, t) : consumedOn(projectId, t));
  }
  return total;
}
