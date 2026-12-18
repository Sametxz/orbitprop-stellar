import assert from "node:assert/strict";
import { test } from "node:test";
import { bands, ema, rsi } from "../lib/indicators.ts";

const near = (v: number | undefined, want: number, by = 1e-9) => assert.ok(v !== undefined && Math.abs(v - want) <= by, `${v}, not ${want}`);

test("the average starts at the nth close", () => {
  assert.deepEqual(ema([2, 4, 6, 10], 3), [undefined, undefined, 4, 7]);
  assert.deepEqual(ema([1], 3), [undefined]);
});

test("the bands are as wide as the closes are spread", () => {
  const b = bands([2, 4, 4, 4, 5, 5, 7, 9], 8, 2);
  assert.deepEqual(b.slice(0, 7), Array(7).fill(undefined));
  assert.deepEqual(b[7], { middle: 5, upper: 9, lower: 1 }, "their standard deviation is 2");
  const flat = bands([3, 3, 3], 3)[2]!;
  assert.deepEqual([flat.upper, flat.lower], [3, 3]);
});

test("the strength index agrees with Wilder's own example", () => {
  // The closes of the worked example in "New Concepts in Technical Trading Systems" as StockCharts prints them.
  const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64];
  const r = rsi(closes);
  assert.deepEqual(r.slice(0, 14), Array(14).fill(undefined));
  near(r[14], 70.46, 0.02);
  near(r[15], 66.25, 0.02);
  near(r[16], 66.48, 0.02);
  near(r[17], 69.35, 0.02);
  near(r[18], 66.29, 0.02);
  near(r[19], 57.92, 0.03);
});

test("only gains are 100, only losses 0, and no move is neither", () => {
  assert.equal(rsi([1, 2, 3, 4], 3)[3], 100);
  assert.equal(rsi([4, 3, 2, 1], 3)[3], 0);
  assert.equal(rsi([4, 4, 4, 4], 3)[3], 50);
});
