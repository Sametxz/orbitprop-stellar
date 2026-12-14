import assert from "node:assert/strict";
import { test } from "node:test";
import { formatUnits, toUnits } from "../src/index.js";

test("toUnits parses exact decimals", () => {
  assert.equal(toUnits("10"), 100_000_000n);
  assert.equal(toUnits("12.5"), 125_000_000n);
  assert.equal(toUnits("0.0000001"), 1n);
  assert.equal(toUnits("-3.25"), -32_500_000n);
  assert.equal(toUnits("1.5", 14), 150_000_000_000_000n);
});

test("toUnits rejects junk and excess precision", () => {
  for (const bad of ["", "1e3", "1.", ".5", "abc", "1.00000001"]) {
    assert.throws(() => toUnits(bad), RangeError, bad);
  }
});

test("formatUnits is exact and round-trips", () => {
  assert.equal(formatUnits(100_000_000n), "10");
  assert.equal(formatUnits(1n), "0.0000001");
  assert.equal(formatUnits(-32_500_000n), "-3.25");
  assert.equal(formatUnits(0n), "0");
  for (const s of ["0.1", "123456789.1234567", "-0.0000001", "99"]) {
    assert.equal(formatUnits(toUnits(s)), s);
  }
});
