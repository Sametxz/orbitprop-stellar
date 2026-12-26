// An account's equity over time, from its fills and the oracle prices.

import { Side, type PositionData } from "@ordealprop/contracts/venue";
import type { AccountHistory } from "./history.js";
import { lastMark, type Marks } from "./marks.js";
import type { Fill } from "./verify.js";
import { positionPnl } from "./pnl.js";

export interface EquityPoint {
  tick: bigint;
  equity: bigint;
  balance: bigint;
}

/** An open position; `price` is its entry. */
export type Held = Pick<Fill, "position" | "market" | "side" | "notional" | "price">;

/**
 * The positions that were open before the first event of a history that does
 * not go back to the account's opening: `now` still holds them, or a fill
 * closed them. The entry of a closed one follows from what it realized.
 */
export function openBefore(h: Pick<AccountHistory, "fills" | "orders" | "complete">, now: readonly PositionData[]): Held[] {
  if (h.complete) return [];
  const opened = new Set(h.fills.filter((f) => !f.closing).map((f) => f.position));
  const out: Held[] = now
    .filter((p) => !opened.has(p.id) && !h.orders.has(p.id))
    .map((p) => ({ position: p.id, market: p.market, side: p.side, notional: p.notional, price: p.entry }));
  for (const f of h.fills) {
    if (!f.closing || opened.has(f.position)) continue;
    const worth = f.side === Side.Long ? f.notional + f.realized : f.notional - f.realized;
    if (worth > 0n) out.push({ ...f, price: (f.price * f.notional) / worth });
  }
  return out;
}

/**
 * Equity at each of `ticks` (oldest first), starting from a balance of
 * `start` with the positions `held`. Where a market has no price, a position
 * counts at the last one it had, as on the venue. A tick is left out if none
 * was read for an open position.
 */
export function equityCurve(start: bigint, fills: readonly Fill[], marks: ReadonlyMap<number, Marks>, ticks: readonly bigint[], held: readonly Held[] = []): EquityPoint[] {
  const open = new Map<number, Held>(held.map((p) => [p.position, p]));
  const out: EquityPoint[] = [];
  let balance = start;
  let i = 0;
  for (const tick of ticks) {
    for (; i < fills.length && fills[i]!.tick <= tick; i++) {
      const f = fills[i]!;
      balance += f.realized - f.fee;
      if (f.closing) open.delete(f.position);
      else open.set(f.position, f);
    }
    let equity: bigint | undefined = balance;
    for (const p of open.values()) {
      const m = marks.get(p.market);
      const at = m && lastMark(m, tick);
      equity = at === undefined || equity === undefined ? undefined : equity + positionPnl(p.side, p.notional, p.price, at.price);
    }
    if (equity !== undefined) out.push({ tick, equity, balance });
  }
  return out;
}
