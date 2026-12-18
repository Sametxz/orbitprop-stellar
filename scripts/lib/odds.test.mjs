import assert from "node:assert/strict";
import test from "node:test";
import { normal, odds, planOf, rng, stage } from "./odds.mjs";

const market = { step: 0.0015, perDay: 288 };
const tenK = { start: 10000, fee: 99, daily_bps: 500, trail_bps: 1000, fee_ppm: 450, p1_bps: 500, p2_bps: 800, split_bps: 8000, cap_bps: 1000, buffer_bps: 100 };

test("a plan's payout cap and the balance that reaches it", () => {
  const p = planOf(tenK);
  assert.equal(p.cap, 800);
  assert.ok(Math.abs(p.targets[2] - 1.11) < 1e-12);
});

test("without fees and a daily limit a fair price passes as often as the two distances say", () => {
  // A fair game between a gain of 5 and a loss of 10 is won 10 times in 15.
  const next = normal(rng(3));
  const fair = { trail: 0.1, daily: 1, fee: 0 };
  let won = 0;
  for (let i = 0; i < 4000; i++) won += stage(1.05, 1, fair, market, next).passed ? 1 : 0;
  assert.ok(Math.abs(won / 4000 - 2 / 3) < 0.03, `${won / 4000}`);
});

test("each stage is passed by fewer than the one before, and the same seed gives the same odds", () => {
  const plan = planOf(tenK);
  const a = odds(plan, 5, market, 2000, 9);
  assert.ok(a.phase1 > a.funded && a.funded > a.paid && a.paid > 0);
  assert.deepEqual(a, odds(plan, 5, market, 2000, 9));
});
