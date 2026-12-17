import assert from "node:assert/strict";
import { test } from "node:test";
import { money, signed, signedPercent, tokens } from "../lib/format.ts";

test("tokens never shows -0 and keeps exact digits", () => {
  // 7 decimals: -1 unit is -0.0000001.
  assert.equal(tokens(-1n), "0");
  assert.equal(tokens(-1_000n), "0");
  assert.equal(tokens(-1_500_000n), "-0.15");
  assert.equal(tokens(12_345_678_900_000n), "1,234,567.89");
  assert.equal(tokens(-12_345_678_900_000n), "-1,234,567.89");
  assert.equal(tokens(0n), "0");
});

test("signed adds a plus only to visible gains", () => {
  assert.equal(signed(1n), "0.00");
  assert.equal(signed(-1n), "0.00");
  assert.equal(signed(-29_000_000n), "-2.90");
  assert.equal(money(12_345_678_900_000n), "1,234,567.89");
  assert.equal(signedPercent(0.004), "0.00%");
  assert.equal(signedPercent(1.5, 1), "+1.5%");
  assert.equal(signed(1_500_000n), "+0.15");
  assert.equal(signed(-1_500_000n), "-0.15");
});
