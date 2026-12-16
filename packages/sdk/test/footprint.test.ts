import assert from "node:assert/strict";
import { test } from "node:test";
import { SorobanDataBuilder, Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { SPARE_ACCOUNTS, withSpareAccounts, withSpareOrders, withSpareTicks } from "../src/footprint.js";

const VENUE = "CCJ7XEYCAWNNKTOE37BGQNYXUDESMRNJSNALGE36GHTZNO4WVYJSCIL7";
const PROGRAM = "CCUZRMRUND37V6LW3DEFS4S4HXKXGOITX6QQKQUXF742BTENEL5IE4ZT";
const key = (contract: string, name: string, id: bigint | string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: nativeToScVal([nativeToScVal(name, { type: "symbol" }), typeof id === "bigint" ? nativeToScVal(id, { type: "u64" }) : new Address(id).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
const names = (keys: xdr.LedgerKey[]) =>
  keys.map((k) => {
    assert.ok(k.type === "contractData");
    const [name, id] = scValToNative(k.contractData.key) as [string, bigint | string];
    return `${name} ${id}`;
  });
const data = (readOnly: xdr.LedgerKey[], readWrite: xdr.LedgerKey[]) =>
  new SorobanDataBuilder().setFootprint(readOnly, readWrite).setResources(1_000, 0, 500).setResourceFee(70_000).build();

test("a purchase names the storage of the next accounts too", () => {
  const rw = [key(VENUE, "Info", 7n), key(VENUE, "State", 7n), key(PROGRAM, "Challenge", 7n), key(PROGRAM, "Trader", PROGRAM)];
  const out = withSpareAccounts(data([], rw));
  const added = names(out.resources.footprint.readWrite).slice(rw.length);
  assert.equal(added.length, 3 * SPARE_ACCOUNTS);
  assert.deepEqual(added.slice(0, 3), ["Info 8", "State 8", "Challenge 8"]);
  assert.equal(added.at(-1), `Challenge ${7 + SPARE_ACCOUNTS}`);
  assert.ok(out.resources.writeBytes > 500 && BigInt(out.resourceFee) > 70_000n);
});

test("a stage change adds accounts, not challenges", () => {
  // The account left behind is only read; the challenge keeps its number.
  const out = withSpareAccounts(data([key(VENUE, "Info", 7n), key(VENUE, "State", 7n)], [key(PROGRAM, "Challenge", 7n), key(VENUE, "Info", 9n), key(VENUE, "State", 9n)]), 2);
  assert.deepEqual(names(out.resources.footprint.readWrite).slice(3), ["Info 10", "State 10", "Info 11", "State 11"]);
});

test("a call that opens no account is left as it is", () => {
  const d = data([key(VENUE, "Info", 7n)], [key(VENUE, "State", 7n)]);
  assert.equal(withSpareAccounts(d), d);
});

test("a trader's write has room for the next ticks and names their prices once", () => {
  const d = data([key(VENUE, "Info", 7n)], [key(VENUE, "State", 7n)]);
  const out = withSpareTicks(d, [key(PROGRAM, "Chunk", 3n), key(VENUE, "Info", 7n), key(PROGRAM, "Chunk", 3n)]);
  assert.deepEqual(names(out.resources.footprint.readOnly), ["Info 7", "Chunk 3"]);
  assert.deepEqual(names(out.resources.footprint.readWrite), ["State 7"]);
  assert.ok(out.resources.instructions > 1_000_000 && out.resources.writeBytes > 500 && BigInt(out.resourceFee) > 70_000n);
});

test("a call that advances others' accounts has room for an order each", () => {
  const d = data([key(VENUE, "Info", 7n)], [key(VENUE, "State", 7n), key(VENUE, "State", 8n)]);
  const out = withSpareOrders(d, 2);
  assert.deepEqual([out.resources.writeBytes, out.resources.instructions], [1_300, 1_000]);
  assert.equal(BigInt(out.resourceFee), 1_070_000n);
  assert.equal(out.resources.footprint.readWrite.length, 2);
});
