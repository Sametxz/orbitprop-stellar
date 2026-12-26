// Same formulas and rounding as crates/ordeal-core (pnl.rs): rounding always
// goes against the trader. For display; the contract is the source of truth.

import { Side } from "@ordealprop/contracts/venue";

/** Floor division for bigints (BigInt `/` truncates toward zero). */
export function divFloor(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new RangeError("division by zero");
  const q = a / b;
  return (a % b !== 0n && (a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** `floor(sign * notional * (mark - entry) / entry)`. */
export function positionPnl(side: Side, notional: bigint, entry: bigint, mark: bigint): bigint {
  if (notional < 0n || entry <= 0n || mark <= 0n) throw new RangeError("invalid position");
  const sign = side === Side.Long ? 1n : -1n;
  return divFloor(notional * sign * (mark - entry), entry);
}

/** Daily loss floor: `sod - floor(sod * daily_bps / 10_000)` (risk.rs). */
export function dailyFloor(sod: bigint, dailyBps: number): bigint {
  return sod - divFloor(sod * BigInt(dailyBps), 10_000n);
}
