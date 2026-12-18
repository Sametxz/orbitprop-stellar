// How often does somebody who knows nothing get paid? A trader with no skill,
// on a price that moves at random, under a plan's rules. One position at a
// time: take profit at the stage's target, stop loss just inside the nearer
// loss limit, again until the stage is passed or the limits leave no room.
//
// The rules are the venue's: the max-loss floor follows the highest closed
// balance and stops at the start, the daily limit counts from the balance at
// 00:00 UTC, every fill costs the fee, a take profit fills at its own price
// and a stop loss at the price after the one that reached it.

/** Repeatable random numbers (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Normal steps out of `random`, mean 0, deviation 1. */
export function normal(random) {
  return () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

/** Least room above the max-loss floor that is still worth a position, as a share of the start. */
const NO_ROOM = 0.0025;
/** With less than this above the daily limit, the next day is worth waiting for: it brings new room. */
const WAIT = 0.006;
/** How many price steps a stop loss stays above the limit: it fills one price late, and a broken limit ends it all. */
const SPARE = 3;

/**
 * One stage from the start to `target` (both as shares of the start: 1.05 is
 * +5 %). `plan`: { trail, daily, fee }, as shares; `market`: { step, perDay },
 * the deviation of one price and the prices in a day.
 */
export function stage(target, leverage, plan, market, next) {
  let balance = 1;
  let high = 1;
  let dayStart = 1;
  let tick = 0;
  const floorNow = () => Math.max(Math.min(1, high - plan.trail), dayStart * (1 - plan.daily));
  const days = () => tick / market.perDay;
  while (balance < target - 1e-9) {
    const room = balance - floorNow();
    const toMaxLoss = balance - Math.min(1, high - plan.trail);
    if (toMaxLoss < NO_ROOM) return { passed: false, days: days() };
    if (room < WAIT && toMaxLoss > room + WAIT) {
      tick = (Math.floor(tick / market.perDay) + 1) * market.perDay;
      dayStart = balance;
      continue;
    }
    const size = leverage * balance;
    balance -= size * plan.fee;
    const profitAt = (target - balance + size * plan.fee) / size;
    const stopAt = (room - Math.min(room / 3, SPARE * market.step * leverage)) / size;
    let move = 0;
    let stopped = false;
    for (;;) {
      move += market.step * next();
      tick += 1;
      if (tick % market.perDay === 0) dayStart = balance;
      if (!stopped && move >= profitAt) {
        balance += size * (profitAt - plan.fee);
        break;
      }
      if (stopped) {
        balance += size * (move - plan.fee);
        break;
      }
      if (balance + size * move < floorNow()) return { passed: false, days: days() };
      if (move <= -stopAt) stopped = true;
    }
    if (balance < floorNow()) return { passed: false, days: days() };
    high = Math.max(high, balance);
  }
  return { passed: true, days: days() };
}

/** The shares of `games` challenges that get through each stage; the last one is the whole payout cap. */
export function odds(plan, leverage, market, games, seed = 1) {
  const next = normal(rng(seed));
  const got = [0, 0, 0];
  let days = 0;
  for (let g = 0; g < games; g++) {
    let spent = 0;
    for (const [i, target] of plan.targets.entries()) {
      const r = stage(target, leverage, plan, market, next);
      if (!r.passed) break;
      got[i] += 1;
      spent += r.days;
      if (i === plan.targets.length - 1) days += spent;
    }
  }
  return { phase1: got[0] / games, funded: got[1] / games, paid: got[2] / games, days: got[2] ? days / got[2] : undefined };
}

/** A product of config/products.toml in the terms above. */
export function planOf(p) {
  const bps = (n) => n / 10_000;
  return {
    trail: bps(p.trail_bps),
    daily: bps(p.daily_bps),
    fee: p.fee_ppm / 1_000_000,
    // Profit above the buffer is shared, so the cap is reached at buffer + cap.
    targets: [1 + bps(p.p1_bps), 1 + bps(p.p2_bps), 1 + bps(p.buffer_bps + p.cap_bps)],
    price: p.fee,
    cap: (p.start * bps(p.cap_bps)) * bps(p.split_bps),
  };
}
