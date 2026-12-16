import assert from "node:assert/strict";
import test from "node:test";
import { Side, positionPnl } from "@orbitprop/sdk";
import { breaches, breachesWith, nearer, share, used } from "../lib/risk.ts";

const USD = 10_000_000n;
const floors = { daily: 970n * USD, maxLoss: 980n * USD };

test("the used part of the daily limit runs from the day's start to its floor", () => {
  assert.equal(used(1_000n, 1_000n, 970n), 0);
  assert.equal(used(1_000n, 1_020n, 970n), 0);
  assert.equal(used(1_000n, 985n, 970n), 50);
  assert.equal(used(1_000n, 960n, 970n), 100);
  assert.equal(used(970n, 960n, 970n), 100);
});

test("a share keeps its sign", () => {
  assert.equal(share(-25n, 1_000n), -2.5);
  assert.equal(share(1n, 0n), 0);
});

test("at the price shown, the equity is at the floor", () => {
  const p = { market: 0, side: Side.Long, notional: 2_000n * USD, entry: 100_000n * USD };
  const mark = 101_000n * USD;
  const equity = 1_000n * USD + positionPnl(p.side, p.notional, p.entry, mark);
  const b = breaches(0, [p], mark, equity, floors);
  // 20 down on 2,000 is 1 %; 30 down is 1.5 %.
  assert.ok(Math.abs(Number(b.maxLoss! - 99_000n * USD)) < 1_000);
  assert.ok(Math.abs(Number(b.daily! - 98_500n * USD)) < 1_000);
  assert.deepEqual(breaches(1, [p], mark, equity, floors), { daily: undefined, maxLoss: undefined });
});

test("an order about to be sent counts with its fee", () => {
  const order = { market: 0, side: Side.Short, notional: 2_000n * USD, fee: 1n * USD };
  const mark = 100_000n * USD;
  const b = breachesWith(order, mark, [], mark, 1_000n * USD, floors);
  // 19 left after the fee, on 2,000: 0.95 % up.
  assert.ok(Math.abs(Number(b.maxLoss! - 100_950n * USD)) < 1_000);
  // A limit above the market: the loss counts from its own price.
  const at = 102_000n * USD;
  const l = breachesWith(order, at, [], mark, 1_000n * USD, floors);
  assert.ok(Math.abs(Number(l.maxLoss! - (at * 10_095n) / 10_000n)) < 1_000);
  assert.deepEqual(breachesWith(order, undefined, [], mark, 1_000n * USD, floors), {});
});

test("the nearer floor is the higher one", () => {
  assert.equal(nearer(floors), "maxLoss");
  assert.equal(nearer({ daily: 5n, maxLoss: 4n }), "daily");
});
