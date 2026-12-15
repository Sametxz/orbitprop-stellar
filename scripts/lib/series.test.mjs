import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSETS, pingPong, syntheticSeries, TICKS } from "./series.mjs";

test("the series is the same on every run and plays forward then backward", () => {
  const a = syntheticSeries(...ASSETS.BTC);
  assert.equal(a.length, TICKS);
  assert.deepEqual(syntheticSeries(...ASSETS.BTC), a);
  assert.notDeepEqual(syntheticSeries(...ASSETS.ETH).slice(0, 5), a.slice(0, 5));
  assert.equal(pingPong(0), 0);
  assert.equal(pingPong(TICKS - 1), TICKS - 1);
  assert.equal(pingPong(TICKS), TICKS - 2);
  assert.equal(pingPong(2 * TICKS - 2), 0);
  assert.equal(pingPong(2 * TICKS - 1), 1);
});
