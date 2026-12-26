import assert from "node:assert/strict";
import test from "node:test";
import { Stage, Status, type Product } from "@ordealprop/sdk";
import { along, endsSoon, endsUnused, span, standing } from "../lib/standing.ts";

const UNIT = 10_000_000n;
const k = (n: number) => BigInt(n) * UNIT;
const product = {
  limits: { start: k(25_000), daily_bps: 500, trail_bps: 1_000 },
  rules: { p1_bps: 500, p2_bps: 800 },
} as unknown as Product;
const fresh = { balance: k(25_000), equity: k(25_000), floor: k(22_500), sod: k(25_000) };

test("the nearer floor ends the challenge", () => {
  const s = standing(product, Stage.Phase1, fresh);
  assert.equal(s.daily, k(23_750));
  assert.equal(s.floor, k(23_750));
  // After a bad day the max-loss floor is the nearer one.
  assert.equal(standing(product, Stage.Phase1, { ...fresh, balance: k(23_000), sod: k(23_000) }).floor, k(22_500));
});

test("each stage names what it asks for next", () => {
  assert.equal(standing(product, Stage.Phase1, fresh).target, k(26_250));
  assert.equal(standing(product, Stage.Phase2, fresh).target, k(27_000));
  const funded = standing(product, Stage.Funded, fresh);
  assert.deepEqual([funded.target, funded.targetName], [k(27_500), "Payouts open"]);
  // Once the floor is locked at the start, payouts are open and stay open.
  assert.equal(standing(product, Stage.Funded, { ...fresh, floor: k(25_000) }).target, undefined);
  assert.equal(standing(product, Stage.Failed, fresh).target, undefined);
  assert.equal(standing(product, Stage.Expired, fresh).target, undefined);
});

test("an account that nobody uses ends, and that is said in its last quarter", () => {
  const idle = 30n * 86_400n;
  const at = endsUnused(idle, { status: Status.Active, touched_at: 1_000n });
  assert.equal(at, 1_000n + idle);
  assert.equal(endsSoon(at, idle, 1_000), false);
  assert.equal(endsSoon(at, idle, 1_000 + 22.4 * 86_400), false);
  assert.equal(endsSoon(at, idle, 1_000 + 22.6 * 86_400), true);
  // One that has ended, or has no such rule, ends no more.
  assert.equal(endsUnused(idle, { status: Status.Expired, touched_at: 1_000n }), undefined);
  assert.equal(endsUnused(0n, { status: Status.Active, touched_at: 1_000n }), undefined);
  assert.equal(endsSoon(undefined, idle, 1e12), false);
});

test("the track holds the floor, the equity and the target", () => {
  const s = standing(product, Stage.Phase1, { ...fresh, equity: k(26_000) });
  const { lo, hi } = span(product, s);
  assert.equal(lo, k(22_500));
  assert.ok(hi > s.target!);
  const at = [s.floor, s.start, s.equity, s.target!].map((v) => along(v, lo, hi));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.equal(along(k(1), lo, hi), 0);
  assert.equal(along(k(99_999), lo, hi), 100);
});
