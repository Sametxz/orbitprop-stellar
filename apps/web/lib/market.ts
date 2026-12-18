// What the terminal tells of a market, from the oracle's prices alone: there
// is no order book and no volume behind them.

import type { Span, Tick } from "./candles.ts";

/** High, low and change are over a day, or over an hour of the fast demo prices. */
export const windowOf = (resolution: bigint): number => (resolution < 60n ? 3_600 : 86_400);

/** "24 h", or less when the prices do not go back that far. */
export const windowName = (s: Pick<Span, "secs">, want: number): string =>
  s.secs >= want * 0.95 ? `${want / 3_600} h` : s.secs >= 3_600 ? `${Math.floor(s.secs / 3_600)} h` : `${Math.floor(s.secs / 60)} min`;

/** One published price. */
export interface Print extends Tick {
  /** Its move from the price before it, in percent; none for the first one known. */
  move?: number;
  /** Ticks without a price between that one and this one. */
  missed: number;
}

/** The last `n` prices, newest first. */
export function prints(ticks: readonly Tick[], n: number, resolution: bigint): Print[] {
  return ticks
    .slice(-n)
    .reverse()
    .map((t, i): Print => {
      const before = ticks[ticks.length - 2 - i];
      if (!before) return { ...t, missed: 0 };
      return {
        ...t,
        move: Number(((t.price - before.price) * 1_000_000n) / before.price) / 10_000,
        missed: Number((t.tick - before.tick) / resolution) - 1,
      };
    });
}

/**
 * The last `secs` seconds as at most `n` points of a small line: `x` and `y`
 * from 0 to 1, with the lowest price at 0. The last price is always in it.
 */
export function spark(ticks: readonly Tick[], secs: number, n: number): Array<{ x: number; y: number }> {
  const last = ticks.at(-1);
  if (!last) return [];
  const from = last.tick - BigInt(secs);
  let first = ticks.length - 1;
  while (first > 0 && ticks[first - 1]!.tick >= from) first--;
  const count = ticks.length - first;
  const step = Math.max(1, Math.ceil((count - 1) / Math.max(1, n - 1)));
  const points: Tick[] = [];
  for (let i = ticks.length - 1; i >= first; i -= step) points.unshift(ticks[i]!);
  const prices = points.map((p) => p.price);
  const low = prices.reduce((a, b) => (b < a ? b : a));
  const high = prices.reduce((a, b) => (b > a ? b : a));
  return points.map((p) => ({
    x: Number(p.tick - from) / secs,
    y: high === low ? 0.5 : Number(((p.price - low) * 10_000n) / (high - low)) / 10_000,
  }));
}

/** Seconds until an order sent now is in a ledger, at the least and when somebody signs it without haste: they close about every five. */
export const LANDS = { soon: 3, late: 12 };

/**
 * Where a market order sent at `now` fills: at the first tick after its
 * ledger, a price that nobody knows yet; `known` is when it is final. `late`:
 * that tick is so near that the order may miss it, and then the next one counts.
 */
export function fillOf(now: number, resolution: bigint, lag: bigint): { tick: number; known: number; late: boolean } {
  const res = Number(resolution);
  const after = (secs: number) => (Math.floor((now + secs) / res) + 1) * res;
  const tick = after(LANDS.soon);
  return { tick, known: tick + Number(lag), late: after(LANDS.late) !== tick };
}

/** The next tick to become final after `now`, and when. */
export function nextFinal(now: number, resolution: bigint, lag: bigint): { tick: number; known: number } {
  const res = Number(resolution);
  const tick = (Math.floor((now - Number(lag)) / res) + 1) * res;
  return { tick, known: tick + Number(lag) };
}
