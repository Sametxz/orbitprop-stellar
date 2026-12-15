// The demo oracle's synthetic series: a seeded random walk, the same on
// every deployment. It is public by design (anyone can recompute it, or read
// it from the oracle's storage); products on it keep their payout cap below
// their fee.

/** Seconds per tick of the demo oracle. */
export const RESOLUTION = 10;
/** Price decimals of the demo oracle. */
export const DECIMALS = 14;
/** Ticks in each series; the oracle plays it forward and backward. */
export const TICKS = 720;
/** Start price and seed per asset. */
export const ASSETS = { BTC: [100_000, 1], ETH: [3_000, 2], XLM: [0.2, 3], SOL: [60, 4] };

/** Seeded random walk, scaled to DECIMALS, as decimal strings. */
export function syntheticSeries(start, seed) {
  let s = BigInt(seed);
  const next = () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number(s >> 33n) / 2 ** 31; // [0, 1)
  };
  const scale = 10n ** BigInt(DECIMALS);
  let px = start;
  const out = [];
  for (let i = 0; i < TICKS; i++) {
    px *= 1 + (next() - 0.5) * 0.004; // up to +/-0.2 % per tick
    out.push(((BigInt(Math.round(px * 1e6)) * scale) / 1_000_000n).toString());
  }
  return out;
}

/** Series index of tick number `k` (ping-pong, as the oracle plays it). */
export function pingPong(k, n = TICKS) {
  const period = 2 * n - 2;
  const i = k % period;
  return i >= n ? period - i : i;
}
