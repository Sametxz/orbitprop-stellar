// How far an account, a position or an order about to be sent is from the two
// rules that end a challenge: the daily loss limit and the max-loss floor.

import { Side, positionPnl, type AccountState, type Product } from "@ordealprop/sdk";
import { feeOf, floorPrice, priceAt } from "./order.ts";
import type { Standing } from "./standing.ts";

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

/** One of the two losses that end a challenge. */
export interface Allowance {
  /** Equity below this ends it. */
  floor: bigint;
  /** Where it counts from: the balance at 00:00 UTC, or the best balance while the floor trails it. */
  from: bigint;
  /** What can still be lost, and how much could be when none of it was used. */
  left: bigint;
  of: bigint;
  /** In percent. */
  used: number;
}

/** A limit is said to be close once this much of it is used, in percent, and very close after that. */
export const CLOSE = 70;
export const VERY_CLOSE = 90;

/** The day's loss and the loss from the best balance, against what the plan allows. */
export function allowances(product: Product, s: Standing, day: Pick<AccountState, "sod" | "hwm">): Record<"daily" | "maxLoss", Allowance> {
  const at = (from: bigint, floor: bigint, of: bigint): Allowance => ({ floor, from, left: s.equity > floor ? s.equity - floor : 0n, of, used: used(from, s.equity, floor) });
  return {
    daily: at(day.sod, s.daily, day.sod - s.daily),
    // This floor follows the best balance up, until it is at the starting balance.
    maxLoss: at(day.hwm > s.maxLoss ? day.hwm : s.maxLoss, s.maxLoss, (s.start * BigInt(product.limits.trail_bps)) / 10_000n),
  };
}

/** What the balance would be if every position closed at the last prices: each close costs its fee. */
export const ifClosed = (equity: bigint, held: ReadonlyArray<Pick<Held, "notional">>, feePpm: number): bigint =>
  held.reduce((sum, p) => sum - feeOf(p.notional, feePpm), equity);

/** The price at which closing a position has earned the fees of both its fills. */
export function breakEven(p: Held, feePpm: number): bigint {
  const move = (p.entry * 2n * feeOf(p.notional, feePpm) + p.notional - 1n) / p.notional;
  return p.side === Side.Long ? p.entry + move : p.entry - move;
}

/** A price that a floor is at, unless the market would have to double first: the floors move long before that. */
export const inReach = (price: bigint | undefined, mark: bigint | undefined): bigint | undefined =>
  price !== undefined && mark !== undefined && price > 2n * mark ? undefined : price;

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

/**
 * The price of one market at which closing every position reaches `target`,
 * the fees of the closes paid, if the other markets stay where they are: an
 * evaluation passes at that balance once nothing is open. The price now when
 * closing now would reach it.
 */
export function targetPrice(market: number, held: readonly Held[], mark: bigint | undefined, equity: bigint, target: bigint, feePpm: number): bigint | undefined {
  const need = target - ifClosed(0n, held, feePpm);
  if (mark === undefined || !held.some((p) => p.market === market)) return undefined;
  return equity >= need ? mark : priceAt(market, held, mark, equity, need);
}

/** The floor that a falling equity meets first. */
export const nearer = (floors: { daily: bigint; maxLoss: bigint }): "daily" | "maxLoss" => (floors.maxLoss >= floors.daily ? "maxLoss" : "daily");
