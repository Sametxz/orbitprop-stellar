// The prices of all of an account's markets, kept together: they are read on,
// and into the past, for every market at once.

import type { ChartMarks, Marks } from "@ordealprop/sdk";
import type { Tick } from "./candles.ts";

/** One market's prices, oldest first; a tick without a price is left out. */
export interface Series {
  ticks: Tick[];
  /** Where the account's own oracle begins. */
  own?: bigint;
}

/** Every market's prices from tick `from` up to `upTo`, in the order the account numbers its markets. */
export interface Book {
  from: bigint;
  upTo: bigint;
  series: Series[];
  /** There is nothing older, or enough. */
  done: boolean;
}

const ticksOf = (m: Marks): Tick[] => m.marks.flatMap((p, i) => (p === undefined ? [] : [{ tick: m.from + BigInt(i) * m.resolution, price: p }]));

/** The last tick that every one of `marks` reaches. */
const reachOf = (marks: readonly Marks[]): bigint => marks.map((m) => m.from + (BigInt(m.marks.length) - 1n) * m.resolution).reduce((a, b) => (b < a ? b : a));

/** The first prices read. */
export function open(marks: readonly ChartMarks[]): Book {
  return { from: marks[0]!.from, upTo: reachOf(marks), series: marks.map((m) => ({ ticks: ticksOf(m), own: m.own })), done: false };
}

/** With the prices since; the same book when there are none yet. */
export function withNewer(b: Book, marks: readonly Marks[]): Book {
  const upTo = reachOf(marks);
  if (upTo <= b.upTo) return b;
  const series = b.series.map((s, i) => {
    const found = ticksOf(marks[i]!).filter((t) => t.tick > b.upTo && t.tick <= upTo);
    return found.length ? { ...s, ticks: [...s.ticks, ...found] } : s;
  });
  return { ...b, upTo, series };
}

/** With prices from before its first tick, up to which `marks` go; done once a market has `most` of them, or there are none. */
export function withOlder(b: Book, marks: readonly ChartMarks[], most: number): Book {
  const { from } = marks[0]!;
  const series = b.series.map((s, i): Series => {
    const { own } = marks[i]!;
    // The own archive begins among the older prices, unless it began after them.
    return { ticks: [...ticksOf(marks[i]!), ...s.ticks], own: own !== undefined && own < b.from ? own : (s.own ?? own) };
  });
  const none = marks.every((m) => m.marks.every((p) => p === undefined));
  return { ...b, from, series, done: none || from <= 0n || series.some((s) => s.ticks.length >= most) };
}

/** Where the account's own oracle begins among these prices; nothing if all of them are its own. */
export const ownFrom = (s: Series): bigint | undefined => (s.own !== undefined && s.ticks[0] && s.own > s.ticks[0].tick ? s.own : undefined);
