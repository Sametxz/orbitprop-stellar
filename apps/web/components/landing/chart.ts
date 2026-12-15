// The example account in the rules section: equity in % of the start, eight
// points a day for twelve days, and the two floors the rules draw under it.
// Its positions are closed at the end of each day, so each day's first point
// is also the balance, which is what both floors are measured from.
// The viewBox is 96 wide and runs from 115 % at the top to 88 % at the bottom.

/** The rules the example follows, in %; test/landing.test.ts compares them with config/products.toml. */
export const EXAMPLE = { p1: 8, p2: 13, daily: 5, trail: 10 };

const EQUITY = [
  100, 99.6, 100.2, 101.1, 101, 101.3, 101.6, 101.7, 101.4, 100.6, 99.6, 98.4, 98.4, 98, 98.2, 99.3, 100.2, 100.2, 101.2, 101.3, 101.4, 102.3,
  102.6, 102.3, 103.1, 103, 103.3, 103.7, 104.6, 104.8, 105.3, 105.6, 105.6, 104.2, 104.2, 103.1, 102.7, 103.3, 103.7, 103.3, 104.2, 104.7,
  105.7, 105.2, 106.4, 107.3, 106.9, 107.6, 108.3, 106.8, 105.6, 104.4, 104.1, 104, 103.9, 104.6, 106.1, 106.7, 106.3, 106.7, 107, 106.7,
  107.3, 107.6, 107.4, 108.2, 108.4, 108.2, 108.8, 108.7, 109.7, 109.5, 110.2, 108.7, 108.1, 107.2, 107.6, 107.4, 107.9, 107.6, 108.9, 109.3,
  109.8, 109.8, 110.2, 110.8, 110.4, 111.4, 111.6, 111.3, 111.7, 112.3, 112.8, 112.2, 112.8, 112.7, 113.2,
];
export const DAYS = 12;
const TOP = 115;
const POINTS_PER_DAY = 8;
const at = (equity: number) => Number((TOP - equity).toFixed(3));

/** Points of the equity line. */
export const equityLine = EQUITY.map((v, i) => `${i},${at(v)}`).join(" ");

/**
 * The max-loss floor after each day's close, in %: it starts `trail` below
 * the start, follows the highest balance up and stops at the start (the
 * engine's `trailing_lock`).
 */
export function lossFloors(balances: number[], trail: number): number[] {
  let high = 100;
  return balances.map((b) => {
    high = Math.max(high, b);
    return Math.min(100, high - trail);
  });
}

/** Balance when each day starts. */
const BALANCES = Array.from({ length: DAYS }, (_, d) => EQUITY[d * POINTS_PER_DAY]!);
const FLOORS = lossFloors(BALANCES, EXAMPLE.trail);

export const trailingFloor =
  FLOORS.map((f, d) => (d === 0 ? `M0 ${at(f)}` : f !== FLOORS[d - 1] ? `H${d * POINTS_PER_DAY}V${at(f)}` : "")).join("") +
  `H${DAYS * POINTS_PER_DAY}`;

/** The daily limit: one line per day, under the balance that day starts with. */
export const dailyLimits = Array.from({ length: DAYS }, (_, d) => {
  const x = d * POINTS_PER_DAY;
  return `M${x + 0.25} ${at(EQUITY[x]! * (1 - EXAMPLE.daily / 100))}H${x + POINTS_PER_DAY - 0.25}`;
}).join("");

/** Lit part of the access moon at `days` of 30, for before the drawn one is ready. */
export function moonPhase(days: number): string {
  const cos = (2 * days) / 30 - 1;
  return `M0-299A299 299 0 0 1 0 299A${(Math.abs(cos) * 299).toFixed(2)} 299 0 0 ${cos < 0 ? 0 : 1} 0-299Z`;
}
