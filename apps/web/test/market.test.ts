import assert from "node:assert/strict";
import { test } from "node:test";
import { fillOf, nextFinal, prints, spark, windowName, windowOf } from "../lib/market.ts";
import type { Tick } from "../lib/candles.ts";

const ticks = (start: number, step: number, prices: number[]): Tick[] => prices.map((p, i) => ({ tick: BigInt(start + i * step), price: BigInt(p) }));

test("the newest prices come first, each with its move and the gap before it", () => {
  const all = [...ticks(0, 10, [100, 110]), ...ticks(40, 10, [99])];
  assert.deepEqual(prints(all, 2, 10n), [
    { tick: 40n, price: 99n, move: -10, missed: 2 },
    { tick: 10n, price: 110n, move: 10, missed: 0 },
  ]);
  assert.deepEqual(prints(all, 9, 10n).at(-1), { tick: 0n, price: 100n, missed: 0 }, "nothing is known before the first");
  assert.deepEqual(prints([], 5, 10n), []);
});

test("a small line spans the time asked for and ends at the last price", () => {
  const line = spark(ticks(0, 10, Array.from({ length: 101 }, (_, i) => 100 + i)), 500, 11);
  assert.ok(line.length <= 11);
  assert.deepEqual([line[0], line.at(-1)], [{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  const short = spark(ticks(0, 10, [5, 7]), 100, 20);
  assert.deepEqual(short, [{ x: 0.9, y: 0 }, { x: 1, y: 1 }], "what there is, at its own place in time");
  assert.deepEqual(spark(ticks(0, 10, [5, 5]), 100, 20).map((p) => p.y), [0.5, 0.5]);
  assert.deepEqual([spark([], 100, 20), spark(ticks(0, 10, [5]), 100, 20).length], [[], 1]);
});

test("an order sent now fills at the first tick after its ledger", () => {
  // Reflector's prices: every five minutes, final six minutes after their time.
  assert.deepEqual(fillOf(1_000, 300n, 360n), { tick: 1_200, known: 1_560, late: false });
  assert.deepEqual(fillOf(1_187, 300n, 360n), { tick: 1_200, known: 1_560, late: false });
  assert.deepEqual(fillOf(1_188, 300n, 360n), { tick: 1_200, known: 1_560, late: true }, "signed slowly, it misses that tick");
  assert.deepEqual(fillOf(1_197, 300n, 360n), { tick: 1_500, known: 1_860, late: false }, "no ledger closes before that tick any more");
  assert.deepEqual(nextFinal(1_559, 300n, 360n), { tick: 1_200, known: 1_560 });
  assert.deepEqual(nextFinal(1_560, 300n, 360n), { tick: 1_500, known: 1_860 });
});

test("the range is named by the time it covers", () => {
  assert.deepEqual([windowOf(10n), windowOf(300n)], [3_600, 86_400]);
  assert.deepEqual([windowName({ secs: 86_400 }, 86_400), windowName({ secs: 40_000 }, 86_400), windowName({ secs: 1_800 }, 3_600)], ["24 h", "11 h", "30 min"]);
});
