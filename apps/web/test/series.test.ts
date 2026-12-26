import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChartMarks } from "@ordealprop/sdk";
import { open, ownFrom, withNewer, withOlder } from "../lib/series.ts";

const marks = (from: number, prices: Array<number | undefined>, own?: number): ChartMarks => ({
  from: BigInt(from),
  resolution: 10n,
  marks: prices.map((p) => (p === undefined ? undefined : BigInt(p))),
  own: own === undefined ? undefined : BigInt(own),
});
const flat = (ticks: Array<{ tick: bigint; price: bigint }>) => ticks.map((t) => [Number(t.tick), Number(t.price)]);

test("newer prices go on where the last ones ended, for every market at once", () => {
  const first = open([marks(100, [1, undefined, 3], 100), marks(100, [7, 8, 9], 100)]);
  assert.deepEqual([first.from, first.upTo], [100n, 120n]);
  assert.deepEqual(flat(first.series[0]!.ticks), [[100, 1], [120, 3]], "a gap is left out");
  const next = withNewer(first, [marks(130, [4, 5]), marks(130, [undefined])]);
  assert.equal(next.upTo, 130n, "as far as all of them go");
  assert.deepEqual(flat(next.series[0]!.ticks).at(-1), [130, 4]);
  assert.equal(next.series[1], first.series[1], "a market without a new price stays the same object");
  assert.equal(withNewer(next, [marks(140, []), marks(140, [])]), next, "nothing there yet");
  // An answer that repeats what is known adds only the rest.
  const late = withNewer(next, [marks(120, [3, 4, 5]), marks(120, [9, undefined, 11])]);
  assert.deepEqual(flat(late.series[0]!.ticks), [[100, 1], [120, 3], [130, 4], [140, 5]]);
});

test("older prices go in front, until there are none or enough", () => {
  const first = open([marks(100, [1, 2], 110)]);
  assert.equal(ownFrom(first.series[0]!), 110n);
  const more = withOlder(first, [marks(80, [8, 9], 100)], 10);
  assert.deepEqual(flat(more.series[0]!.ticks), [[80, 8], [90, 9], [100, 1], [110, 2]]);
  assert.deepEqual([more.from, more.done], [80n, false]);
  assert.equal(ownFrom(more.series[0]!), 110n, "the own archive begins where it did");
  assert.equal(withOlder(first, [marks(80, [8, 9], 100)], 4).done, true, "enough");
  assert.equal(withOlder(first, [marks(80, [undefined, undefined])], 10).done, true, "nothing older");
  assert.equal(withOlder(first, [marks(0, Array(10).fill(5), 0)], 100).done, true, "the beginning of time");
});

test("where the own archive begins is found in the read that reaches it", () => {
  const all = open([marks(100, [1, 2], 100)]);
  assert.equal(ownFrom(all.series[0]!), undefined, "all of them are its own");
  const deeper = withOlder(all, [marks(80, [8, 9], 90)], 10);
  assert.equal(ownFrom(deeper.series[0]!), 90n);
  const beyond = withOlder(deeper, [marks(60, [6, 7], 80)], 10);
  assert.equal(ownFrom(beyond.series[0]!), 90n);
});
