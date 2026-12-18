// What a chart can draw over candles, from their closes alone: the oracle
// tells prices, and no volume.

/** Exponential moving average, from the `n`th close on; it starts as their plain average. */
export function ema(closes: readonly number[], n: number): Array<number | undefined> {
  let value = 0;
  return closes.map((c, i) => {
    if (i < n) value += c / n;
    else value += ((c - value) * 2) / (n + 1);
    return i < n - 1 ? undefined : value;
  });
}

export interface Band {
  middle: number;
  upper: number;
  lower: number;
}

/** Bollinger bands: the average of the last `n` closes, and `k` standard deviations to each side of it. */
export function bands(closes: readonly number[], n = 20, k = 2): Array<Band | undefined> {
  return closes.map((_, i) => {
    if (i < n - 1) return undefined;
    const last = closes.slice(i + 1 - n, i + 1);
    const middle = last.reduce((a, b) => a + b, 0) / n;
    const deviation = Math.sqrt(last.reduce((a, b) => a + (b - middle) ** 2, 0) / n);
    return { middle, upper: middle + k * deviation, lower: middle - k * deviation };
  });
}

/** Wilder's relative strength index, from 0 to 100, from the close after the first `n` moves on. */
export function rsi(closes: readonly number[], n = 14): Array<number | undefined> {
  let up = 0;
  let down = 0;
  return closes.map((c, i) => {
    if (i === 0) return undefined;
    const move = c - closes[i - 1]!;
    const [gain, loss] = [Math.max(0, move), Math.max(0, -move)];
    if (i <= n) {
      up += gain / n;
      down += loss / n;
      if (i < n) return undefined;
    } else {
      up += (gain - up) / n;
      down += (loss - down) / n;
    }
    return up + down === 0 ? 50 : (100 * up) / (up + down);
  });
}
