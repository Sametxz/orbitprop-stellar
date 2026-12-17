import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDeployment, reflectorAdapters, replacedPrograms, rpcServer, type Network } from "../src/index.js";

const local: Network = {
  name: "local",
  rpcUrl: "http://localhost:8000/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
};
const ID = "CA3IUYMC7NB6BWFA3E4EI7LRPGCCITT6OUM4N56VYBODFZJOJ4C5S6KE";

const good = {
  network: "local",
  networkPassphrase: local.networkPassphrase,
  contracts: { venue: { id: ID }, prop_challenge: { id: ID, token: ID, products: { demo_sprint: 0 } } },
};

test("parseDeployment accepts a matching deployment", () => {
  assert.equal(parseDeployment(good, local).contracts.venue.id, ID);
});

test("parseDeployment rejects another network or missing ids", () => {
  assert.throws(() => parseDeployment({ ...good, networkPassphrase: "Test SDF Network ; September 2015" }, local));
  assert.throws(() => parseDeployment({ ...good, contracts: { ...good.contracts, venue: { id: "nope" } } }, local));
  assert.throws(() => parseDeployment(null, local));
});

test("reflectorAdapters lists the current adapter, then those it replaced", () => {
  const d = parseDeployment(good, local);
  assert.deepEqual(reflectorAdapters(d), []);
  const at = (a: object) => ({ ...d, contracts: { ...d.contracts, reflector_adapter: { id: "C1", source: "C0", ...a } } });
  assert.deepEqual(reflectorAdapters(at({})), ["C1"]);
  assert.deepEqual(reflectorAdapters(at({ replaces: ["C2", "C3"] })), ["C1", "C2", "C3"]);
});

test("replacedPrograms lists those on this venue, then those on the venues before it", () => {
  const d = parseDeployment(good, local);
  assert.deepEqual(replacedPrograms(d), []);
  const all = {
    ...d,
    contracts: { ...d.contracts, prop_challenge: { ...d.contracts.prop_challenge, replaces: ["P2"] } },
    earlier: [
      { venue: "V2", programs: ["P3", "P4"] },
      { venue: "V1", programs: ["P5"] },
    ],
  };
  assert.deepEqual(replacedPrograms(all), ["P2", "P3", "P4", "P5"]);
  assert.throws(() => parseDeployment(all, local), /replaced program/);
  assert.equal(parseDeployment({ ...good, earlier: [{ venue: ID, programs: [ID] }] }, local).earlier!.length, 1);
});

test("rpcServer allows http only for http URLs", () => {
  assert.doesNotThrow(() => rpcServer(local));
});
