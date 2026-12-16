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
 * The same with an order filled at `at`, its fee paid. The loss floors are
 * those of now: they move with the balance and with the day.
 */
export function breachesWith(
  order: { market: number; side: Side; notional: bigint; fee: bigint },
  at: bigint | undefined,
  held: readonly Held[],
  mark: bigint | undefined,
  equity: bigint,
  floors: { daily: bigint; maxLoss: bigint },
): Breaches {
  if (at === undefined || at <= 0n || mark === undefined) return {};
  const after = equity - order.fee + positionPnl(order.side, order.notional, at, mark);
  return breaches(order.market, [...held, { ...order, entry: at }], mark, after, floors);
}

/** The floor that a falling equity meets first. */
export const nearer = (floors: { daily: bigint; maxLoss: bigint }): "daily" | "maxLoss" => (floors.maxLoss >= floors.daily ? "maxLoss" : "daily");
