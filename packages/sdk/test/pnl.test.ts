import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, dailyFloor, divFloor, positionPnl } from "../src/index.js";

test("divFloor rounds toward negative infinity", () => {
  assert.equal(divFloor(7n, 2n), 3n);
  assert.equal(divFloor(-7n, 2n), -4n);
  assert.equal(divFloor(7n, -2n), -4n);
  assert.equal(divFloor(-6n, 2n), -3n);
  assert.throws(() => divFloor(1n, 0n), RangeError);
});

test("positionPnl matches the core formula and rounds against the trader", () => {
  // long 1000 at 100 -> 101: +10
  assert.equal(positionPnl(Side.Long, 1_000n, 100n, 101n), 10n);
  // short gains when the price falls
  assert.equal(positionPnl(Side.Short, 1_000n, 100n, 99n), 10n);
  // a loss of 1000*1/3 = 333.33 is floored to -334, a gain to 333
  assert.equal(positionPnl(Side.Long, 1_000n, 300n, 299n), -4n);
  assert.equal(positionPnl(Side.Long, 1_000n, 3n, 2n), -334n);
  assert.equal(positionPnl(Side.Short, 1_000n, 3n, 2n), 333n);
  assert.throws(() => positionPnl(Side.Long, 1n, 0n, 1n), RangeError);
});

test("dailyFloor subtracts a floor-rounded allowance", () => {
  assert.equal(dailyFloor(10_000_000_000n, 300), 9_700_000_000n);
  assert.equal(dailyFloor(333n, 300), 324n); // 333*0.03 = 9.99 -> 9
});
