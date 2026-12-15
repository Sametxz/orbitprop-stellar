import assert from "node:assert/strict";
import { test } from "node:test";
import { lifetimeCap } from "../src/index.js";

test("the lifetime cap is start x cap x share", () => {
  const T = 10_000_000n;
  // sprint: 1000 start, 1 % cap, 80 % share -> 8 tokens, below its 10 fee.
  assert.equal(lifetimeCap({ limits: { start: 1_000n * T }, rules: { cap_bps: 100, split_bps: 8_000 } }), 8n * T);
  // standard: 25 % cap -> 200 tokens.
  assert.equal(lifetimeCap({ limits: { start: 1_000n * T }, rules: { cap_bps: 2_500, split_bps: 8_000 } }), 200n * T);
});
