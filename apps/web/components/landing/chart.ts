// The example in the rules section: equity in % of the start, eight points a
// day for twelve days, and the two floors the rules draw under it. Phase 2
// starts on a new account, so its line and its floors start over. Positions
// are closed at the end of each day, so each day's first point is also the
// balance, which is what both floors are measured from.
// The viewBox is WIDTH wide and runs from TOP % down to BOTTOM %.

/** The rules the example follows, in %; test/landing.test.ts compares them with config/products.toml. */
export const EXAMPLE = { p1: 5, p2: 8, daily: 5, trail: 10 };

/** One account: the day it opens on (from 0) and its equity until its target is reached. */
export interface Run {
  day: number;
  equity: number[];
}
// prettier-ignore
export const PHASE1: Run = { day: 0, equity: [
    100, 99.6, 100.2, 101.1, 101, 101.3, 101.6, 101.7, 101.4, 100.6, 99.6, 98.4, 98.4, 98, 98.2, 99.3, 100.2, 100.2, 101.2, 101.3, 101.4, 102.3,
    102.6, 102.3, 103.1, 103, 103.3, 103.7, 104.6, 104.8, 105.3, 105.6, 105.6,
] };
// prettier-ignore
export const PHASE2: Run = { day: 4, equity: [
    100, 98.5, 98.5, 97.3, 96.8, 97.5, 97.9, 97.5, 98.5, 99, 100.1, 99.6, 100.9, 101.9, 101.4, 102.2, 102.9, 101.3, 100, 98.7, 98.4, 98.3, 98.1,
    98.9, 100.5, 101.2, 100.8, 101.2, 101.5, 101.2, 101.9, 102.2, 102, 102.8, 103.1, 102.8, 103.5, 103.4, 104.5, 104.3, 105, 103.4, 102.7, 101.7,
    102.2, 102, 102.5, 102.2, 103.6, 104, 104.6, 104.6, 105, 105.7, 105.2, 106.3, 106.5, 106.2, 106.6, 107.3, 107.8, 107.2, 107.8, 107.7, 108.3,
] };
export const DAYS = 12;
export const TOP = 112;
export const BOTTOM = 88;
export const POINTS_PER_DAY = 8;
export const WIDTH = DAYS * POINTS_PER_DAY;
export const HEIGHT = TOP - BOTTOM;
const at = (equity: number) => Number((TOP - equity).toFixed(3));
/** Distance of an equity from the top of the plot, in % of its height. */
export const fromTop = (equity: number) => Number(((100 * (TOP - equity)) / HEIGHT).toFixed(3));

/** Points of an account's equity line. */
export const equityLine = ({ day, equity }: Run) => equity.map((v, i) => `${day * POINTS_PER_DAY + i},${at(v)}`).join(" ");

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

/** The balance each of the account's days starts with. */
const balances = ({ equity }: Run) => equity.slice(0, -1).filter((_, i) => i % POINTS_PER_DAY === 0);
const floors = (run: Run) => lossFloors(balances(run), EXAMPLE.trail);

/** The max-loss floor on each day of the example, as distances from the top of the plot in %. */
export const dayFloors = [PHASE1, PHASE2].flatMap((run) => floors(run).map(fromTop));

/** An account's max-loss floor as a step line. */
export function trailingFloor(run: Run): string {
  const x = (d: number) => (run.day + d) * POINTS_PER_DAY;
  const f = floors(run);
  return f.map((v, d) => (d === 0 ? `M${x(0)} ${at(v)}` : v !== f[d - 1] ? `H${x(d)}V${at(v)}` : "")).join("") + `H${x(f.length)}`;
}

/** An account's daily limit: one line per day, under the balance that day starts with. */
export const dailyLimits = (run: Run) =>
  balances(run)
    .map((b, d) => {
      const x = (run.day + d) * POINTS_PER_DAY;
      return `M${x + 0.25} ${at(b * (1 - EXAMPLE.daily / 100))}H${x + POINTS_PER_DAY - 0.25}`;
    })
    .join("");

/** Lit part of the access moon at `days` of 30, for before the drawn one is ready. */
export function moonPhase(days: number): string {
  const cos = (2 * days) / 30 - 1;
  return `M0-299A299 299 0 0 1 0 299A${(Math.abs(cos) * 299).toFixed(2)} 299 0 0 ${cos < 0 ? 0 : 1} 0-299Z`;
}
