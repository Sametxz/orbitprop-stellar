import assert from "node:assert/strict";
import { test } from "node:test";
import { Breach, Side, checkEnding, expiryTick, replayLimits, type Fill, type LossLimits, type Marks, type Replay } from "../src/index.js";

// An account of 10,000 with a 5 % daily and a 10 % trailing limit, opened at
// the start of a day, with a tick an hour.
const RES = 3_600n;
const DAY = 86_400n;
const limits: LossLimits = { start: 10_000n, daily_bps: 500, trail_bps: 1_000 };
const at = (hour: number) => BigInt(hour) * RES;
const fill = (f: Partial<Fill>): Fill => ({ order: 1, position: 1, market: 0, side: Side.Long, notional: 10_000n, price: 1_000n, tick: at(1), fee: 5n, realized: 0n, closing: false, ...f });
/** Market 0 at 1,000, but for the prices named by hour; -1 for none. */
const prices = (over: Record<number, number>, hours = 100): Map<number, Marks> => {
  let last: bigint | undefined = 1_000n;
  const marks = Array.from({ length: hours }, (_, h) => {
    if (over[h] !== undefined) last = over[h] < 0 ? undefined : BigInt(over[h]);
    return last;
  });
  return new Map([[0, { from: 0n, resolution: RES, marks }]]);
};
const run = (fills: Fill[], marks: Map<number, Marks>, hour: number) => replayLimits(limits, fills, marks, 0n, at(hour), RES);

test("an account that broke nothing is worth its balance and what its positions would bring", () => {
  const r = run([fill({})], prices({ 3: 1_020 }), 5);
  assert.deepEqual(r, { balance: 9_995n, hwm: 10_000n, floor: 9_000n, sod: 10_000n, equity: 10_195n, unread: 0 });
});

test("the trailing limit follows the best balance up to the start, the daily one the day's first balance", () => {
  const won = [fill({}), fill({ order: 2, closing: true, tick: at(4), price: 1_050n, realized: 500n })];
  const r = run(won, prices({ 3: 1_050 }), 30);
  assert.deepEqual([r.balance, r.hwm, r.floor], [10_490n, 10_490n, 9_490n]);
  assert.equal(r.sod, 10_490n, "the next day starts from the profit");
  const more = run([...won, fill({ order: 3, position: 3, tick: at(5), price: 1_050n }), fill({ order: 4, position: 3, closing: true, tick: at(6), price: 1_200n, realized: 1_428n })], prices({ 3: 1_050, 6: 1_200 }), 7);
  assert.equal(more.floor, 10_000n, "locked at the start balance");
});

test("the first broken limit is found at its tick, the trailing one before the daily one", () => {
  // 5 % down on the day: 9,995 - 500 = 9,495 < 9,500.
  assert.deepEqual(run([fill({})], prices({ 3: 951, 4: 950, 5: 800 }), 9).broken, { tick: at(4), equity: 9_495n, breach: Breach.Daily });
  assert.deepEqual(run([fill({})], prices({ 3: 899 }), 9).broken, { tick: at(3), equity: 8_985n, breach: Breach.Trailing });
  // Exactly at a limit is not below it.
  assert.equal(run([fill({ fee: 0n })], prices({ 3: 950 }), 9).broken, undefined);
});

test("a market without prices counts at its last one; one never read is said to be unread", () => {
  assert.equal(run([fill({})], prices({ 3: 960, 4: -1 }), 9).equity, 9_595n);
  const r = run([fill({})], new Map(), 9);
  assert.deepEqual([r.unread, r.equity, r.broken], [9, undefined, undefined]);
});

test("the closes of an account that ended are not part of what is judged", () => {
  const end = fill({ order: 0, closing: true, tick: at(4), price: 950n, realized: -500n });
  const r = run([fill({}), end], prices({ 4: 950 }), 4);
  assert.deepEqual(r.broken, { tick: at(4), equity: 9_495n, breach: Breach.Daily });
  assert.equal(r.balance, 9_995n);
});

test("long stretches without positions change only the day", () => {
  const late = [fill({ tick: at(60) }), fill({ order: 2, closing: true, tick: at(61), price: 1_010n, realized: 100n })];
  const r = run(late, prices({ 61: 1_010 }), 99);
  assert.deepEqual([r.balance, r.sod, r.equity, r.unread], [10_090n, 10_090n, 10_090n, 0]);
});

test("an account expires at the first tick at or after its time", () => {
  assert.equal(expiryTick(0n, DAY, RES), DAY);
  assert.equal(expiryTick(1n, DAY, RES), DAY + RES);
  assert.equal(expiryTick(123n, 0n, RES), undefined);
});

const fine: Replay = { balance: 10_000n, hwm: 10_000n, floor: 9_000n, sod: 10_000n, equity: 9_700n, unread: 0 };
const daily = { tick: at(4), equity: 9_495n, breach: Breach.Daily };

test("an account may not go on after a broken limit or past its time", () => {
  assert.deepEqual(checkEnding(undefined, fine, undefined, at(9)), []);
  assert.deepEqual(checkEnding(undefined, fine, at(10), at(9)), []);
  assert.match(checkEnding(undefined, fine, at(9), at(9))[0]!, /should have expired at tick 32400/);
  assert.match(checkEnding(undefined, { ...fine, broken: daily }, undefined, at(9))[0]!, /broke the daily loss limit at tick 14400 \(equity 9495\) but was not ended/);
});

test("a halt must be for the first limit broken, at its tick and equity", () => {
  const broke: Replay = { ...fine, broken: daily, equity: daily.equity };
  assert.deepEqual(checkEnding(daily, broke, at(20), at(9)), []);
  assert.match(checkEnding({ ...daily, tick: at(5) }, broke, undefined, at(9))[0]!, /ended at tick 18000, but broke the daily loss limit at tick 14400/);
  assert.match(checkEnding({ ...daily, breach: Breach.Trailing }, broke, undefined, at(9))[0]!, /another limit/);
  assert.match(checkEnding({ ...daily, equity: 9_400n }, broke, undefined, at(9))[0]!, /equity 9400, expected 9495/);
  assert.match(checkEnding(daily, { ...fine, equity: 9_600n }, undefined, at(9))[0]!, /without breaking a loss limit/);
  assert.match(checkEnding(daily, broke, at(3), at(9))[0]!, /after it should have expired/);
  // With prices missing from the replay it cannot be said that nothing was broken.
  assert.deepEqual(checkEnding(daily, { ...fine, equity: undefined, unread: 3 }, undefined, at(9)), []);
});

test("an account expires at its time, not before, and not if it broke a limit there", () => {
  const end = { tick: at(6), equity: 9_700n };
  assert.deepEqual(checkEnding(end, fine, at(6), at(9)), []);
  assert.match(checkEnding(end, fine, at(7), at(9))[0]!, /expired at tick 21600, expected 25200/);
  assert.match(checkEnding(end, fine, undefined, at(9))[0]!, /expected never/);
  assert.match(checkEnding({ ...end, equity: 1n }, fine, at(6), at(9))[0]!, /equity 1, expected 9700/);
  const broke: Replay = { ...fine, broken: { ...daily, tick: at(6) } };
  assert.match(checkEnding(end, broke, at(6), at(9))[0]!, /although it broke the daily loss limit/);
});
