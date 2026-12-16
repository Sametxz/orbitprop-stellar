// How far an account, a position or an order about to be sent is from the two
// rules that end a challenge: the daily loss limit and the max-loss floor.

import { positionPnl, type Side } from "@orbitprop/sdk";
import { floorPrice } from "./order.ts";

export interface Held {
  market: number;
  side: Side;
  notional: bigint;
  entry: bigint;
}

/** Part of a loss allowance that is used, in percent: 0 at or above `from`, 100 at `floor`. */
export function used(from: bigint, equity: bigint, floor: bigint): number {
  if (from <= floor) return equity > floor ? 0 : 100;
  return Math.min(100, Math.max(0, Number(((from - equity) * 10_000n) / (from - floor)) / 100));
}

/** `part` of `whole` in percent, with its sign. */
export const share = (part: bigint, whole: bigint): number => (whole === 0n ? 0 : Number((part * 1_000_000n) / whole) / 10_000);

/** Prices of one market at which the account reaches each floor, if the other markets stay where they are. */
export interface Breaches {
  daily?: bigint;
  maxLoss?: bigint;
}

export function breaches(market: number, held: readonly Held[], mark: bigint | undefined, equity: bigint, floors: { daily: bigint; maxLoss: bigint }): Breaches {
  return {
    daily: floorPrice(market, held, mark, equity, floors.daily),
    maxLoss: floorPrice(market, held, mark, equity, floors.maxLoss),
  };
}

/**
 * The same with an order that fills at `at`, its fee paid. The loss floors are
 * those of now: they move with the balance and with the day. `fatal` is the
 * floor that the fee alone takes the equity below: the contract charges it
 * first and tests the equity at the same price, so the challenge would end as
 * the order fills.
 */
export function breachesWith(
  order: { market: number; side: Side; notional: bigint; fee: bigint },
  at: bigint | undefined,
  held: readonly Held[],
  mark: bigint | undefined,
  equity: bigint,
  floors: { daily: bigint; maxLoss: bigint },
): Breaches & { fatal?: keyof Breaches } {
  if (at === undefined || at <= 0n || mark === undefined) return {};
  // Until it fills, what is open in this market moves along with the price.
  const here = held.filter((p) => p.market === order.market);
  const worth = (price: bigint) => here.reduce((sum, p) => sum + positionPnl(p.side, p.notional, p.entry, price), 0n);
  const filled = equity - worth(mark) + worth(at) - order.fee;
  /** The floor is reached between the price now and `at`, so the order never fills. */
  const first = (floor: bigint) => {
    const p = floorPrice(order.market, here, mark, equity, floor);
    return p !== undefined && (at < mark ? at < p && p <= mark : mark <= p && p < at) ? p : undefined;
  };
  const ends = (floor: bigint) => first(floor) ?? (filled <= floor ? at : floorPrice(order.market, [...here, { ...order, entry: at }], at, filled, floor));
  const out: ReturnType<typeof breachesWith> = { daily: ends(floors.daily), maxLoss: ends(floors.maxLoss) };
  if (first(floors.daily) === undefined && first(floors.maxLoss) === undefined) {
    // The contract tests the max-loss floor first.
    if (filled < floors.maxLoss) out.fatal = "maxLoss";
    else if (filled < floors.daily) out.fatal = "daily";
  }
  return out;
}

/** Whether the challenge ends before an order's stop loss can take it out, or as it does: the exit costs the fee again. */
export function endsBeforeStop(stopLoss: bigint, ...[order, at, ...rest]: Parameters<typeof breachesWith>): boolean {
  if (at === undefined) return false;
  const { daily, maxLoss } = breachesWith({ ...order, fee: 2n * order.fee }, at, ...rest);
  return [daily, maxLoss].some((v) => v !== undefined && (stopLoss < at ? stopLoss <= v && v <= at : at <= v && v <= stopLoss));
}

/** The floor that a falling equity meets first. */
export const nearer = (floors: { daily: bigint; maxLoss: bigint }): "daily" | "maxLoss" => (floors.maxLoss >= floors.daily ? "maxLoss" : "daily");
