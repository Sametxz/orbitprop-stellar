// Candles from the oracle's ticks. The venue knows one price per tick and
// nothing between two of them, so a candle's high and low are the highest and
// lowest prices an order could have met: there is no wick that the rules
// did not see.

export interface Tick {
  tick: bigint;
  price: bigint;
}

export interface Candle {
  /** Start, in unix seconds. */
  time: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

/** Candle lengths in seconds for a feed with a price every `resolution` seconds, and the one shown first. */
export function frames(resolution: bigint): { all: number[]; first: number } {
  const fast = resolution < 60n;
  return fast ? { all: [30, 60, 300, 900], first: 60 } : { all: [300, 900, 3_600, 14_400], first: 900 };
}

/** 30 → "30s", 900 → "15m", 14400 → "4h". */
export function frameName(secs: number): string {
  return secs < 60 ? `${secs}s` : secs < 3_600 ? `${secs / 60}m` : `${secs / 3_600}h`;
}

/**
 * Candles of `size` seconds. A candle runs from the price at its start to the
 * price at its end, so the tick on a boundary closes one candle and opens the
 * next. `ticks` are in order; a candle without a price is left out.
 */
export function candles(ticks: readonly Tick[], size: number): Candle[] {
  const out: Candle[] = [];
  for (const { tick, price } of ticks) {
    const t = Number(tick);
    const time = t - (t % size);
    const last = out.at(-1);
    if (last && (last.time === time || (t === time && last.time === time - size))) {
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;
      last.close = price;
    }
    if (last?.time !== time) out.push({ time, open: price, high: price, low: price, close: price });
  }
  return out;
}

/** Exponential moving average of the closes, from the `n`th candle on; it starts as their plain average. */
export function average(closes: readonly number[], n: number): Array<number | undefined> {
  let value = 0;
  return closes.map((c, i) => {
    if (i < n) value += c / n;
    else value += ((c - value) * 2) / (n + 1);
    return i < n - 1 ? undefined : value;
  });
}

export interface Span {
  high: bigint;
  low: bigint;
  /** Move from the first price to the last, in percent. */
  change: number;
  /** Seconds it covers: `secs`, or less when there are no older prices. */
  secs: number;
}

/** High, low and change over the last `secs` seconds of `ticks`. */
export function span(ticks: readonly Tick[], secs: number): Span | undefined {
  const last = ticks.at(-1);
  if (!last) return undefined;
  const from = last.tick - BigInt(secs);
  let first = last;
  let { price: high } = last;
  let low = high;
  for (let i = ticks.length - 1; i >= 0 && ticks[i]!.tick >= from; i--) {
    first = ticks[i]!;
    if (first.price > high) high = first.price;
    if (first.price < low) low = first.price;
  }
  return { high, low, change: Number(((last.price - first.price) * 1_000_000n) / first.price) / 10_000, secs: Number(last.tick - first.tick) };
}

/**
 * Where to put a stop loss and a take profit before the trader moves them: a
 * quarter of the recent range away from `at`, and twice that.
 */
export function suggestExits(long: boolean, at: bigint, range: Pick<Span, "high" | "low"> | undefined): { stopLoss: bigint; takeProfit: bigint } {
  const least = at / 1_000n;
  const quarter = range ? (range.high - range.low) / 4n : 0n;
  const step = quarter > least ? quarter : least;
  const down = at > 2n * step ? step : at / 4n;
  return long ? { stopLoss: at - down, takeProfit: at + 2n * down } : { stopLoss: at + down, takeProfit: at - 2n * down };
}
