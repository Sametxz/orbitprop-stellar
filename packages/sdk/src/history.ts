// An account's trades, from its events (the RPC keeps about 7 days), and the
// oracle prices behind them.

import { Side, type OrderReq } from "@orbitprop/contracts/venue";
import type { EventMeta } from "./events.js";
import type { Deployment, Network } from "./net.js";
import { accountEvents, fillOf, rangeReader, readMarks, type Fill, type Marks } from "./verify.js";
import type { Asset } from "./oracle.js";

export interface TimedFill extends Fill {
  /** Ledger close time and transaction of the advance that wrote it. */
  closedAt: number;
  txHash: string;
}

/** Why a position closed. */
export type CloseReason = "close" | "stop-loss" | "take-profit" | "halt";

/** A closed position. Amounts are in token units; `entry` and `exit` in oracle units. */
export interface Trade {
  position: number;
  market: number;
  side: Side;
  notional: bigint;
  /** Missing when the opening fill is older than the events read. */
  entry?: bigint;
  openedAt?: bigint;
  exit: bigint;
  /** Oracle tick it closed at. */
  closedAt: bigint;
  /** Profit before fees. */
  realized: bigint;
  /** Both fills' fees, as far as they were read. */
  fees: bigint;
  reason: CloseReason;
  txHash: string;
}

export interface AccountHistory {
  /** Every fill read, oldest first. */
  fills: TimedFill[];
  /** Closed positions, oldest first. */
  trades: Trade[];
  /** The account's opening was read too, so nothing is missing. */
  complete: boolean;
}

export async function accountHistory(network: Network, deployment: Deployment, account: bigint): Promise<AccountHistory> {
  const { events } = await accountEvents(network, deployment, account);
  const orders = new Map<number, OrderReq>();
  const fills: TimedFill[] = [];
  let complete = false;
  for (const e of events) {
    if (e.source !== "venue") continue;
    if (e.event.name === "AccountOpened") complete = true;
    if (e.event.name === "OrderPlaced" && e.event.data.order !== undefined && e.event.data.req) {
      orders.set(e.event.data.order, e.event.data.req);
    }
    const f = fillOf(e);
    if (f) fills.push({ ...f, ...timing(e.meta) });
  }
  return { fills, trades: tradesOf(fills, orders), complete };
}

const timing = (m: EventMeta) => ({ closedAt: m.closedAt, txHash: m.txHash });

/** Pair each closing fill with the fill that opened its position. */
export function tradesOf(fills: TimedFill[], orders: Map<number, OrderReq>): Trade[] {
  const open = new Map<number, TimedFill>();
  const trades: Trade[] = [];
  for (const f of fills) {
    if (!f.closing) {
      open.set(f.position, f);
      continue;
    }
    const o = open.get(f.position);
    trades.push({
      position: f.position,
      market: f.market,
      side: f.side,
      notional: f.notional,
      entry: o?.price,
      openedAt: o?.tick,
      exit: f.price,
      closedAt: f.tick,
      realized: f.realized,
      fees: f.fee + (o?.fee ?? 0n),
      reason: reasonOf(f, orders.get(f.order)),
      txHash: f.txHash,
    });
  }
  return trades;
}

function reasonOf(f: Fill, req: OrderReq | undefined): CloseReason {
  if (f.order === 0) return "halt";
  if (req?.tag !== "Brackets") return "close";
  const { stop_loss: sl } = req.values[0];
  // The engine tests the stop loss first, so a price at or past it is one.
  const stopped = sl != null && (f.side === Side.Long ? f.price <= sl : f.price >= sl);
  return stopped ? "stop-loss" : "take-profit";
}

/** Balance after each tick with a fill, starting from `start`. */
export function balanceCurve(start: bigint, fills: Fill[]): { tick: bigint; balance: bigint }[] {
  const out: { tick: bigint; balance: bigint }[] = [];
  let balance = start;
  for (const f of fills) {
    balance += f.realized - f.fee;
    const last = out.at(-1);
    if (last?.tick === f.tick) last.balance = balance;
    else out.push({ tick: f.tick, balance });
  }
  return out;
}

export interface TradeStats {
  trades: number;
  wins: number;
  losses: number;
  /** Profit after fees. */
  net: bigint;
  fees: bigint;
  /** Average of the winning and of the losing trades, after fees. */
  averageWin: bigint;
  averageLoss: bigint;
  best: bigint;
  worst: bigint;
  /** Net per UTC day (`YYYY-MM-DD`), by closing tick. */
  days: Map<string, { net: bigint; trades: number }>;
}

/** Statistics over closed trades; a trade wins if it made money after its fees. */
export function tradeStats(trades: Trade[]): TradeStats {
  const s: TradeStats = { trades: trades.length, wins: 0, losses: 0, net: 0n, fees: 0n, averageWin: 0n, averageLoss: 0n, best: 0n, worst: 0n, days: new Map() };
  let won = 0n;
  let lost = 0n;
  trades.forEach((t, i) => {
    const net = t.realized - t.fees;
    s.net += net;
    s.fees += t.fees;
    if (net > 0n) {
      s.wins++;
      won += net;
    } else if (net < 0n) {
      s.losses++;
      lost += net;
    }
    if (i === 0 || net > s.best) s.best = net;
    if (i === 0 || net < s.worst) s.worst = net;
    const day = new Date(Number(t.closedAt) * 1000).toISOString().slice(0, 10);
    const d = s.days.get(day) ?? { net: 0n, trades: 0 };
    s.days.set(day, { net: d.net + net, trades: d.trades + 1 });
  });
  if (s.wins) s.averageWin = won / BigInt(s.wins);
  if (s.losses) s.averageLoss = lost / BigInt(s.losses);
  return s;
}

/**
 * Oracle prices of an asset at ticks `from..=to` (`undefined` where the
 * oracle has none), read from the contract accounts are priced by.
 */
export async function priceHistory(
  network: Network,
  deployment: Deployment,
  oracle: string,
  asset: Asset,
  from: bigint,
  to: bigint,
  resolution: bigint,
): Promise<Marks> {
  const read = rangeReader(network, deployment, oracle);
  const start = (from / resolution) * resolution;
  if (!read || to < start) return { from: start, resolution, marks: [] };
  const span = BigInt(TICKS_PER_READ) * resolution;
  const starts: bigint[] = [];
  for (let t = start; t <= to; t += span) starts.push(t);
  const parts = await Promise.all(
    starts.map((t) => {
      const end = t + span - resolution;
      return readMarks(read, asset, t, end < to ? end : to, resolution);
    }),
  );
  // A part past the oracle's newest tick comes back short: pad it, so that
  // every price keeps its place.
  const marks = parts.flatMap((p, i) =>
    i < parts.length - 1 ? Array.from({ length: TICKS_PER_READ }, (_, k) => p.marks[k]) : p.marks,
  );
  return { from: start, resolution, marks };
}

/** Ticks one `prices_range` call returns at most. */
const TICKS_PER_READ = 32;
