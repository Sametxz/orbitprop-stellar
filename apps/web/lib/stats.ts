// What an account's closed trades say about the way it trades, and what each
// UTC day did to its balance.

import { Side, type TimedFill, type Trade } from "@ordealprop/sdk";

/** Trades that have something in common. */
export interface Group {
  key: string;
  trades: number;
  wins: number;
  /** After fees, as everywhere here. */
  net: bigint;
}

export interface Report {
  trades: number;
  wins: number;
  losses: number;
  net: bigint;
  fees: bigint;
  /** What the winning trades made and what the losing ones lost, both above zero. */
  won: bigint;
  lost: bigint;
  /** Won for each 1 lost, in hundredths, rounded down. None without a loss: it has no number then. */
  factor?: number;
  /** The average winning trade for each 1 of the average losing one, in hundredths. */
  payoff?: number;
  /** Result of an average trade. */
  expectancy: bigint;
  averageWin: bigint;
  averageLoss: bigint;
  best?: Trade;
  worst?: Trade;
  /** Most trades in a row that lost, in the order they closed. */
  losingRun: number;
  /** Seconds between the prices of entry and exit, over the trades whose entry is known. */
  held?: { average: number; longest: number; of: number };
  /** Most traded first. */
  markets: Group[];
  /** "long" and "short", those there are. */
  sides: Group[];
  /** By the UTC time of the entry, in steps of four hours: "00" to "20". Those there are, in order. */
  hours: Group[];
  /** "close", "stop-loss", "take-profit", "halt", "expired": those there are. */
  ends: Group[];
}

export const netOf = (t: Pick<Trade, "realized" | "fees">) => t.realized - t.fees;

const ratio = (a: bigint, b: bigint) => (b > 0n ? Number((a * 100n) / b) : undefined);

function groups(trades: readonly Trade[], keyOf: (t: Trade) => string | undefined): Group[] {
  const by = new Map<string, Group>();
  for (const t of trades) {
    const key = keyOf(t);
    if (key === undefined) continue;
    const g = by.get(key) ?? { key, trades: 0, wins: 0, net: 0n };
    const net = netOf(t);
    by.set(key, { key, trades: g.trades + 1, wins: g.wins + (net > 0n ? 1 : 0), net: g.net + net });
  }
  return [...by.values()];
}

const most = (a: Group, b: Group) => b.trades - a.trades || (a.key < b.key ? -1 : 1);
const inOrder = (a: Group, b: Group) => (a.key < b.key ? -1 : 1);

/** `trades` in the order they closed. A trade that made exactly nothing is neither won nor lost. */
export function report(trades: readonly Trade[], markets: readonly string[]): Report {
  let won = 0n;
  let lost = 0n;
  let fees = 0n;
  let wins = 0;
  let losses = 0;
  let run = 0;
  let losingRun = 0;
  let best: Trade | undefined;
  let worst: Trade | undefined;
  const held: number[] = [];
  for (const t of trades) {
    const net = netOf(t);
    fees += t.fees;
    if (net > 0n) {
      wins++;
      won += net;
      run = 0;
    } else if (net < 0n) {
      losses++;
      lost -= net;
      losingRun = Math.max(losingRun, ++run);
    } else {
      // Not a loss: the run of losses ends here too.
      run = 0;
    }
    if (!best || net > netOf(best)) best = t;
    if (!worst || net < netOf(worst)) worst = t;
    if (t.openedAt !== undefined) held.push(Number(t.closedAt - t.openedAt));
  }
  const net = won - lost;
  const averageWin = wins ? won / BigInt(wins) : 0n;
  const averageLoss = losses ? lost / BigInt(losses) : 0n;
  return {
    trades: trades.length,
    wins,
    losses,
    net,
    fees,
    won,
    lost,
    factor: ratio(won, lost),
    payoff: wins ? ratio(averageWin, averageLoss) : undefined,
    expectancy: trades.length ? net / BigInt(trades.length) : 0n,
    averageWin,
    averageLoss,
    best,
    worst,
    losingRun,
    held: held.length ? { average: Math.round(held.reduce((a, b) => a + b, 0) / held.length), longest: Math.max(...held), of: held.length } : undefined,
    markets: groups(trades, (t) => markets[t.market] ?? `#${t.market}`).sort(most),
    sides: groups(trades, (t) => (t.side === Side.Long ? "long" : "short")).sort(inOrder),
    hours: groups(trades, (t) => (t.openedAt === undefined ? undefined : String(Math.floor((Number(t.openedAt) % 86_400) / 14_400) * 4).padStart(2, "0"))).sort(inOrder),
    ends: groups(trades, (t) => t.reason).sort(most),
  };
}

/** One UTC day of an account. */
export interface Day {
  /** Midnight, in unix seconds. */
  at: number;
  /** What it did to the balance: results of what closed, less the fees of every fill. */
  net: bigint;
  /** Balance as it ended. */
  balance: bigint;
  /** Positions closed. */
  closed: number;
  /** Nothing is known of it: its events are older than those that were read. */
  unknown?: boolean;
}

const DAY = 86_400;
const midnight = (unix: number) => Math.floor(unix / DAY) * DAY;

/**
 * Every UTC day from the one the account opened on to today, oldest first. A
 * fill counts for the day of its price, as it does for the contract's daily
 * loss limit. The days add up to the change of the balance: an entry's fee
 * belongs to the day it was paid on, unlike in the result of its trade.
 * `balance` is what the account has now. Days before the first fill that was
 * read are unknown unless the history is `complete`.
 */
export function daysOf(o: { fills: readonly Pick<TimedFill, "tick" | "realized" | "fee" | "closing">[]; balance: bigint; opened: number; now: number; complete: boolean }): Day[] {
  const by = new Map<number, { net: bigint; closed: number }>();
  for (const f of o.fills) {
    const d = midnight(Number(f.tick));
    const x = by.get(d) ?? { net: 0n, closed: 0 };
    by.set(d, { net: x.net + f.realized - f.fee, closed: x.closed + (f.closing ? 1 : 0) });
  }
  const known = o.complete ? -Infinity : o.fills.length ? midnight(Number(o.fills[0]!.tick)) : Infinity;
  const days: Day[] = [];
  let balance = o.balance;
  for (let at = midnight(o.now); at >= midnight(o.opened); at -= DAY) {
    const x = by.get(at) ?? { net: 0n, closed: 0 };
    days.push({ at, ...x, balance, ...(at < known ? { unknown: true } : {}) });
    balance -= x.net;
  }
  return days.reverse();
}

/** What the balance changed by in fills that are not among these: zero when the history is complete. */
export const unseen = (start: bigint, balance: bigint, fills: readonly Pick<TimedFill, "realized" | "fee">[]): bigint => balance - start - fills.reduce((s, f) => s + f.realized - f.fee, 0n);
