import assert from "node:assert/strict";
import { test } from "node:test";
import { average, candles, frameName, frames, span, suggestExits, type Tick } from "../lib/candles.ts";

const ticks = (start: number, step: number, prices: number[]): Tick[] => prices.map((p, i) => ({ tick: BigInt(start + i * step), price: BigInt(p) }));

test("a candle runs from the price at its start to the price at its end", () => {
  const c = candles(ticks(600, 10, [100, 104, 97, 101, 102, 103, 105, 99]), 60);
  assert.deepEqual(c, [
    { time: 600, open: 100n, high: 105n, low: 97n, close: 105n },
    { time: 660, open: 105n, high: 105n, low: 99n, close: 99n },
  ]);
});

test("one tick per candle still gives a body: the move to the next tick", () => {
  const c = candles(ticks(0, 300, [10, 12, 9]), 300);
  assert.deepEqual(c.map((x) => [x.open, x.close]), [[10n, 12n], [12n, 9n], [9n, 9n]]);
});

test("a gap leaves candles out and joins nothing across it", () => {
  const before = ticks(0, 10, [5, 6, 7]);
  const after = ticks(120, 10, [20, 21]);
  const c = candles([...before, ...after], 60);
  assert.deepEqual(c.map((x) => x.time), [0, 120]);
  assert.equal(c[0]!.close, 7n, "the candle before the gap ends at its own last price");
  assert.equal(c[1]!.open, 20n);
  // The boundary price is missing: the next candle opens at its first price.
  const late = candles([...before, ...ticks(70, 10, [9])], 60);
  assert.deepEqual(late.map((x) => [x.time, x.open, x.close]), [[0, 5n, 7n], [60, 9n, 9n]]);
});

test("no candle goes beyond the prices it is made of", () => {
  const prices = Array.from({ length: 500 }, (_, i) => Math.round(1000 + 80 * Math.sin(i / 7) + ((i * 37) % 23)));
  const all = ticks(1_000_000, 10, prices);
  for (const size of frames(10n).all) {
    const list = candles(all, size);
    for (const c of list) {
      const inside = all.filter((t) => Number(t.tick) >= c.time && Number(t.tick) <= c.time + size).map((t) => t.price);
      assert.equal(c.high, inside.reduce((a, b) => (b > a ? b : a)));
      assert.equal(c.low, inside.reduce((a, b) => (b < a ? b : a)));
    }
    assert.equal(list.at(-1)!.close, all.at(-1)!.price);
  }
});

test("every candle length is a whole number of ticks", () => {
  for (const res of [10n, 300n]) {
    const f = frames(res);
    assert.ok(f.all.includes(f.first));
    for (const s of f.all) assert.equal(BigInt(s) % res, 0n);
  }
  assert.deepEqual(frames(10n).all.map(frameName), ["30s", "1m", "5m", "15m"]);
  assert.deepEqual(frames(300n).all.map(frameName), ["5m", "15m", "1h", "4h"]);
});

test("the average starts at the nth close", () => {
  assert.deepEqual(average([2, 4, 6, 10], 3), [undefined, undefined, 4, 7]);
  assert.deepEqual(average([1], 3), [undefined]);
});

test("the span covers the time asked for, or what there is", () => {
  const t = ticks(0, 10, [200, 100, 110, 130, 120]);
  assert.deepEqual(span(t, 30), { high: 130n, low: 100n, change: 20, secs: 30 });
  assert.deepEqual(span(t, 3600), { high: 200n, low: 100n, change: -40, secs: 40 });
  assert.equal(span([], 30), undefined);
});

test("suggested exits are on the right sides, also without a range", () => {
  assert.deepEqual(suggestExits(true, 1_000n, { high: 1_040n, low: 1_000n }), { stopLoss: 990n, takeProfit: 1_020n });
  assert.deepEqual(suggestExits(false, 1_000n, { high: 1_040n, low: 1_000n }), { stopLoss: 1_010n, takeProfit: 980n });
  assert.deepEqual(suggestExits(true, 100_000n, undefined), { stopLoss: 99_900n, takeProfit: 100_200n });
  const wild = suggestExits(false, 1_000n, { high: 9_000n, low: 1_000n });
  assert.ok(wild.takeProfit > 0n && wild.stopLoss > 1_000n);
});
