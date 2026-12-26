// What the order form checks before anything is signed. The engine fills a
// limit at exactly its price and accepts a stop loss on the wrong side of the
// market, so mistakes here would cost the account money.

import { Side, U64_MAX, toUnits, type AccountInfo, type AccountState } from "@ordealprop/sdk";
import { price, tokens } from "./format.ts";

export type Kind = "market" | "limit" | "stop";

/** 0.01 USD. A smaller order would be told as one of 0. */
const CENT = 100_000n;

export interface Read {
  value?: bigint;
  problem?: string;
}

/**
 * A number as a person types it: "1250.5", ".5" or "1,250.50". A comma counts
 * only between thousands, so that "0,23" is never read as 23. Empty text has
 * neither a value nor a problem.
 */
export function readNumber(text: string, decimals: number): Read {
  const t = text.trim();
  if (!t) return {};
  const plain = /^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(t) ? t.replaceAll(",", "") : t;
  if (!/^(\d+\.?\d*|\.\d+)$/.test(plain)) return { problem: "Use a point for decimals, and commas only between thousands: 1,250.50." };
  const [whole, part = ""] = plain.split(".");
  if (part.length > decimals) return { problem: `Use at most ${decimals} decimals.` };
  const value = toUnits(`${whole || "0"}${part && "."}${part}`, decimals);
  return value > 0n ? { value } : { problem: "Enter a number above zero." };
}

/** Exit prices that make sense for a position that is (or will be) worth `at`. */
export function checkExits(side: Side, sl: Read, tp: Read, at: bigint | undefined, atName: string, decimals: number) {
  const long = side === Side.Long;
  const name = long ? "long" : "short";
  const out: { stopLoss?: string; takeProfit?: string } = { stopLoss: sl.problem, takeProfit: tp.problem };
  if (at !== undefined) {
    const shown = price(at, decimals);
    if (sl.value !== undefined && (long ? sl.value >= at : sl.value <= at)) {
      out.stopLoss = `A ${name}’s stop loss goes ${long ? "below" : "above"} ${atName}, ${shown}.`;
    }
    if (tp.value !== undefined && (long ? tp.value <= at : tp.value >= at)) {
      out.takeProfit = `A ${name}’s take profit goes ${long ? "above" : "below"} ${atName}, ${shown}.`;
    }
  } else if (sl.value !== undefined && tp.value !== undefined && (long ? sl.value >= tp.value : sl.value <= tp.value)) {
    out.stopLoss = `A ${name}’s stop loss goes ${long ? "below" : "above"} its take profit.`;
  }
  return out;
}

export interface Draft {
  side: Side;
  kind: Kind;
  /** In USD; not looked at while there is a `risk`. */
  size: string;
  /** Lose no more than this at the stop loss, in percent of the starting balance: the size follows from it. Empty when a size is typed. */
  risk: string;
  trigger: string;
  stopLoss: string;
  takeProfit: string;
}

export const EMPTY: Draft = { side: Side.Long, kind: "market", size: "", risk: "", trigger: "", stopLoss: "", takeProfit: "" };

/**
 * The form after a change. Prices typed for one direction are on the wrong
 * side for the other, and so is a limit's price for a stop: those go.
 */
export function revised(d: Draft, p: Partial<Draft>): Draft {
  const turned = p.side !== undefined && p.side !== d.side;
  const other = p.kind !== undefined && p.kind !== d.kind;
  return { ...d, ...(turned && { stopLoss: "", takeProfit: "" }), ...((turned || other) && { trigger: "" }), ...p };
}

export interface Market {
  decimals: number;
  leverage: number;
  feePpm: number;
  /** Newest price on screen. Nothing can be sent without one: an order would be checked against nothing. */
  last?: bigint;
  /** Margin not used by open positions. */
  free: bigint;
  /** What of it waiting limits have set aside: a new limit does not get it. */
  aside?: bigint;
}

export interface Checked {
  notional?: bigint;
  level?: bigint;
  stopLoss?: bigint;
  takeProfit?: bigint;
  margin: bigint;
  fee: bigint;
  /** Loss if the stop loss fills at its price, before fees. */
  risk?: bigint;
  /** Profit if the take profit fills at its price, before fees. */
  gain?: bigint;
  /** Per field, why the order cannot be sent. */
  problems: { size?: string; trigger?: string; stopLoss?: string; takeProfit?: string };
  /** Everything needed is there and nothing is wrong. */
  ok: boolean;
}

export function checkOrder(d: Draft, m: Market): Checked {
  const size = readNumber(d.size, 7);
  const trigger: Read = d.kind === "market" ? {} : readNumber(d.trigger, m.decimals);
  const sl = readNumber(d.stopLoss, m.decimals);
  const tp = readNumber(d.takeProfit, m.decimals);
  const long = d.side === Side.Long;
  const level = trigger.value;
  const problems: Checked["problems"] = { size: size.problem, trigger: trigger.problem };

  if (level !== undefined && m.last !== undefined) {
    const last = price(m.last, m.decimals);
    if (d.kind === "limit" && (long ? level > m.last : level < m.last)) {
      problems.trigger = `A limit fills at exactly its price, and yours is worse than the last one, ${last}. Use a market order.`;
    }
    if (d.kind === "stop" && (long ? level <= m.last : level >= m.last)) {
      problems.trigger = `A stop to ${long ? "buy" : "sell"} goes ${long ? "above" : "below"} the last price, ${last}.`;
    }
  }
  const at = d.kind === "market" ? m.last : level;
  Object.assign(problems, checkExits(d.side, sl, tp, at, d.kind === "market" ? "the last price" : `your ${d.kind} price`, m.decimals));

  const lev = BigInt(m.leverage);
  const notional = size.value;
  const margin = notional === undefined ? 0n : (notional + lev - 1n) / lev;
  const fee = notional === undefined ? 0n : feeOf(notional, m.feePpm);
  const aside = d.kind === "limit" ? (m.aside ?? 0n) : 0n;
  if (notional !== undefined && margin + fee > m.free - aside) {
    problems.size =
      margin + fee > m.free
        ? `This needs ${tokens(margin + fee)} of margin, and ${tokens(m.free)} is free.`
        : `This needs ${tokens(margin + fee)} of margin. Of the ${tokens(m.free)} that is free, limits that already wait have set ${tokens(aside)} aside, and this one would be cancelled.`;
  }

  if (notional !== undefined && notional < CENT) problems.size = "Use at least 0.01 USD.";

  const result = (exit: bigint | undefined, problem: string | undefined) => {
    if (at === undefined || at === 0n || exit === undefined || problem || notional === undefined) return undefined;
    const move = exit > at ? exit - at : at - exit;
    return (notional * move) / at;
  };
  const clean = !problems.size && !problems.trigger && !problems.stopLoss && !problems.takeProfit;
  return {
    notional,
    level,
    stopLoss: sl.value,
    takeProfit: tp.value,
    margin,
    fee,
    risk: result(sl.value, problems.stopLoss),
    gain: result(tp.value, problems.takeProfit),
    problems,
    ok: clean && notional !== undefined && m.last !== undefined && (d.kind === "market" || level !== undefined),
  };
}

/**
 * The price of `market` at which the account's equity is down to `floor`,
 * if every other price stays where it is: `mark` when it already is, none when
 * nothing is open there or no price above zero gets it there. The exit fee is
 * left out, as the floor is checked against the equity before it.
 */
export function floorPrice(
  market: number,
  positions: ReadonlyArray<{ market: number; side: Side; notional: bigint; entry: bigint }>,
  mark: bigint | undefined,
  equity: bigint,
  floor: bigint,
): bigint | undefined {
  if (mark === undefined || slopeOf(market, positions) === 0n) return undefined;
  return equity <= floor ? mark : priceAt(market, positions, mark, equity, floor);
}

/**
 * The price of one market at which the equity is `level`, if the other
 * markets stay where they are: the equity moves in a straight line with it.
 * None without a position in that market, or below a price of zero.
 */
export function priceAt(
  market: number,
  positions: ReadonlyArray<{ market: number; side: Side; notional: bigint; entry: bigint }>,
  mark: bigint | undefined,
  equity: bigint,
  level: bigint,
): bigint | undefined {
  const slope = slopeOf(market, positions);
  if (mark === undefined || slope === 0n) return undefined;
  const at = mark - ((equity - level) * SCALE) / slope;
  return at > 0n ? at : undefined;
}

/** Equity per unit of a market's price, times {@link SCALE}: notional / entry is tiny. */
const SCALE = 10n ** 18n;
function slopeOf(market: number, positions: ReadonlyArray<{ market: number; side: Side; notional: bigint; entry: bigint }>): bigint {
  let slope = 0n;
  for (const p of positions) {
    if (p.market === market) slope += ((p.side === Side.Long ? 1n : -1n) * p.notional * SCALE) / p.entry;
  }
  return slope;
}

/**
 * The size at which an order that fills at `at` loses `risk` when its stop
 * loss fills at its price, with the fees of both fills. Nothing without a move
 * between the two.
 */
export function sizeFor(risk: bigint, at: bigint, stopLoss: bigint, feePpm: number): bigint | undefined {
  const move = at > stopLoss ? at - stopLoss : stopLoss - at;
  if (risk <= 0n || at <= 0n || move === 0n) return undefined;
  const size = (risk * at * 1_000_000n) / (move * 1_000_000n + 2n * BigInt(feePpm) * at);
  return size > 0n ? size : undefined;
}

/** A risk as it is typed, in percent with at most two decimals, of `start`. */
export function readRisk(text: string, start: bigint): Read {
  const { value, problem } = readNumber(text, 2);
  if (value === undefined) return { problem: problem && "Enter a percentage, with at most two decimals." };
  return value > 100_00n ? { problem: "That is more than the whole account." } : { value: (start * value) / 100_00n };
}

/**
 * The size of a draft as its field shows it. With a risk it is the size that
 * loses it at the stop loss, in whole USD from 100 up, and no more than
 * `most` fits: `less` says that it was cut to that. It is empty until there
 * is a stop loss.
 */
export function sizeOf(d: Draft, m: { at?: bigint; decimals: number; feePpm: number; start: bigint; most: bigint }): { size: string; less: boolean; problem?: string } {
  if (!d.risk) return { size: d.size, less: false };
  const risk = readRisk(d.risk, m.start);
  if (risk.value === undefined) return { size: "", less: false, problem: risk.problem };
  const stop = readNumber(d.stopLoss, m.decimals).value;
  if (stop === undefined || m.at === undefined) return { size: "", less: false };
  // On the wrong side of the price there is no loss to count with.
  if (d.side === Side.Long ? stop >= m.at : stop <= m.at) return { size: "", less: false };
  const size = sizeFor(risk.value, m.at, stop, m.feePpm) ?? 0n;
  const less = size > m.most;
  const fits = less ? m.most : size;
  if (less && fits < CENT) return { size: "", less, problem: "No margin is free for another position." };
  return { size: tokens(fits, fits < 10_000n * CENT ? 2 : 0).replaceAll(",", ""), less };
}

/** What one fill of `notional` costs: opening and closing a position each are one. */
export const feeOf = (notional: bigint, ppm: number) => (notional * BigInt(ppm) + 999_999n) / 1_000_000n;

/** A price move against the open positions that the largest size leaves room for: 0.5 %. */
const CUSHION_BPS = 50n;

/**
 * Margin free now; what of it waiting limits have set aside; and the largest
 * size that should still fit at the next price: it leaves room for the entries
 * already waiting and for a small move against the open positions. The engine
 * cancels an entry it has no margin for. A limit that waits keeps its margin
 * from the limits placed after it, whether or not its price is reached. Market
 * orders have their turn before any limit, so none of that counts for them:
 * they may leave the limit without.
 */
export function roomFor(
  market: number,
  info: Pick<AccountInfo, "markets" | "limits">,
  state: Pick<AccountState, "orders" | "positions">,
  equity: bigint,
  usedMargin: bigint,
  kind: Kind = "limit",
): { free: bigint; aside: bigint; most: bigint } {
  const ppm = info.limits.fee_ppm;
  const free = equity > usedMargin ? equity - usedMargin : 0n;
  let kept = 0n;
  let aside = 0n;
  for (const p of state.positions) kept += (p.notional * CUSHION_BPS) / 10_000n;
  for (const o of [...state.orders].sort((x, y) => x.id - y.id)) {
    if (o.cancel_from !== U64_MAX) continue;
    if (o.req.tag !== "Open" && o.req.tag !== "Limit" && o.req.tag !== "Stop") continue;
    const { market: m, notional } = o.req.values[0];
    const lev = BigInt(info.markets[m]!.leverage);
    const needs = (notional + lev - 1n) / lev + feeOf(notional, ppm);
    if (kind !== "market" || o.req.tag === "Open" || o.triggered) kept += needs;
    if (o.req.tag === "Limit" && aside + needs <= free) aside += needs;
  }
  const spare = free > kept ? free - kept : 0n;
  const lev = BigInt(info.markets[market]!.leverage);
  let most = (spare * lev * 1_000_000n) / (1_000_000n + BigInt(ppm) * lev);
  // The margin and the fee are rounded up each.
  while (most > 0n && (most + lev - 1n) / lev + feeOf(most, ppm) > spare) most -= 1n;
  return { free, aside, most };
}
