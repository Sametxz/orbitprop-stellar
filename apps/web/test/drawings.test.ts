import assert from "node:assert/strict";
import { test } from "node:test";
import { apart, lasting, measured, MOST_DRAWINGS, placeOf, readDrawings, timeAt } from "../lib/drawings.ts";

test("what the browser saved is read, and what is no drawing is left out", () => {
  const level = { id: "a", kind: "level", price: 45_000 };
  const trend = { id: "b", kind: "trend", a: { time: 100, price: 1 }, b: { time: 200, price: 2 } };
  assert.deepEqual(readDrawings({ BTC: [level, trend, null, 7, { id: "c", kind: "level", price: -1 }, { id: 4, kind: "level", price: 1 }, { ...trend, b: { time: "x", price: 1 } }, { id: "d", kind: "circle" }] }), { BTC: [level, trend] });
  for (const nothing of [undefined, null, "x", 3, [], { BTC: "x" }]) assert.deepEqual(Object.values(readDrawings(nothing)).flat(), []);
});

test("only so many drawings of one market are kept, the newest", () => {
  const many = Array.from({ length: MOST_DRAWINGS + 5 }, (_, i) => ({ id: `${i}`, kind: "level", price: i + 1 }));
  const kept = readDrawings({ ETH: many }).ETH!;
  assert.equal(kept.length, MOST_DRAWINGS);
  assert.equal(kept.at(-1)!.id, `${MOST_DRAWINGS + 4}`);
});

test("a time has its place among the candles, between two and beyond both ends", () => {
  // The candle of 300 is missing.
  const list = [0, 100, 200, 400].map((time) => ({ time }));
  for (const [time, place] of [[0, 0], [100, 1], [150, 1.5], [200, 2], [300, 2.5], [400, 3], [500, 4], [650, 5.5], [-100, -1]] as const) {
    assert.equal(placeOf(list, 100, time), place, `place of ${time}`);
    assert.equal(timeAt(list, 100, place), time, `time at ${place}`);
  }
  assert.equal(placeOf([], 100, 5), undefined);
  assert.equal(timeAt([], 100, 5), undefined);
  assert.equal(placeOf([{ time: 100 }], 100, 100), 0);
  assert.equal(placeOf([{ time: 100 }], 100, 300), 2);
});

test("how far the pointer is from a line counts from its nearest point", () => {
  const [a, b] = [{ x: 0, y: 0 }, { x: 10, y: 0 }];
  assert.equal(apart(5, 3, a, b), 3);
  assert.equal(apart(13, 4, a, b), 5);
  assert.equal(apart(3, 4, a, a), 5);
});

test("a measure tells the move, its percent, the time and the candles", () => {
  assert.deepEqual(measured({ time: 0, price: 200 }, { time: 900, price: 190 }, 300), { move: -10, percent: -5, secs: 900, candles: 3 });
  for (const [secs, text] of [[0, "0 s"], [45, "45 s"], [60, "1 min"], [9_300, "2 h 35 min"], [3_600, "1 h"], [273_600, "3 d 4 h"], [86_460, "1 d"], [-90, "1 min 30 s"]] as const) {
    assert.equal(lasting(secs), text);
  }
});
