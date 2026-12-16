// An account's equity over time, from its fills and the oracle prices.

import type { Fill, Marks } from "./verify.js";
import { markAt } from "./verify.js";
import { positionPnl } from "./pnl.js";

export interface EquityPoint {
  tick: bigint;
  equity: bigint;
  balance: bigint;
}

/**
 * Equity at each of `ticks` (oldest first), starting from `start`. A tick
 * whose price is missing for an open position is left out, as the venue does
 * not judge an account at a price it does not have.
 */
export function equityCurve(start: bigint, fills: readonly Fill[], marks: ReadonlyMap<number, Marks>, ticks: readonly bigint[]): EquityPoint[] {
  const open = new Map<number, Fill>();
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
      const at = m && markAt(m, tick);
      equity = at === undefined || equity === undefined ? undefined : equity + positionPnl(p.side, p.notional, p.price, at);
    }
    if (equity !== undefined) out.push({ tick, equity, balance });
  }
  return out;
}
