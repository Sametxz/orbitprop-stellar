// An account's trades, from its events (the RPC keeps about 7 days).

import { CancelReason, Error as VenueError, Side, type Breach, type IntentReq, type OrderReq } from "@ordealprop/contracts/venue";
import type { EventMeta, OrdealEvent } from "./events.js";
import type { Deployment, Network } from "./net.js";
import { accountEvents, fillOf, reachedOf, type Fill, type Reached } from "./verify.js";
import { unwrittenEvents, withUnwritten } from "./unwritten.js";

export interface TimedFill extends Fill {
  /** Ledger close time and transaction of the advance that wrote it. */
  closedAt: number;
  txHash: string;
}

/** Why a position closed. */
export type CloseReason = "close" | "stop-loss" | "take-profit" | "halt" | "expired";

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

/** An order that never filled, or a queued request the venue refused. */
export interface Unfilled {
  /** Missing for a refused request, which never became an order. */
  order?: number;
  /** What was asked for, as far as it was read; missing too for a refused cancel. */
  req?: OrderReq;
  /**
   * "no-price": a market order found no price in time. "margin": there was
   * not enough free margin, or no free slot, when it would have filled.
   * Anything else is the venue's error for a refused request.
   */
  reason: "no-price" | "margin" | (string & {});
  /** Tick it was cancelled at, or the ledger time the request was made. */
  at: bigint;
  txHash: string;
  /** The transaction that queued a refused request. */
  askedBy?: string;
}

export interface AccountHistory {
  /** Every fill read, oldest first. */
  fills: TimedFill[];
  /** Closed positions, oldest first. */
  trades: Trade[];
  /** Orders the account lost without a fill, oldest first; the trader's own cancels are not listed. */
  unfilled: Unfilled[];
  /** What each order asked for, by its id. */
  orders: ReadonlyMap<number, OrderReq>;
  /** Why each order that left the book without a fill did, by its id. */
  cancelled: ReadonlyMap<number, CancelReason>;
  /** The price that reached each stop entry or stop loss, by the order's id. */
  reached: ReadonlyMap<number, Reached>;
  /** The loss that ended the account. */
  halt?: { tick: bigint; equity: bigint; breach: Breach };
  /** Its trader did nothing for too long, and that ended it. */
  expired?: { tick: bigint; equity: bigint };
  /** The account's opening was read too, so nothing is missing. */
  complete: boolean;
}

/** An {@link AccountHistory} with the events it was made from, so that the next read can go on from them. */
export interface HistoryRead extends AccountHistory {
  written: OrdealEvent[];
  cursor?: string;
}

/**
 * An account's fills and trades, up to its last final price. Those that no
 * transaction has written yet are read from a simulation; their `txHash` is
 * empty. After an earlier read of the same account, `before`, only the events
 * since are asked for: a week of them takes a dozen requests.
 */
export async function accountHistory(network: Network, deployment: Deployment, account: bigint, before?: HistoryRead): Promise<HistoryRead> {
  // Read ahead first: what is written in between is then in both, and counted once.
  const ahead = await unwrittenEvents(network, deployment, account).catch(() => []);
  const more = await accountEvents(network, deployment, account, before?.cursor);
  const written = before ? [...before.written, ...more.events] : more.events;
  return { ...historyOf(withUnwritten(written, ahead)), written, cursor: more.cursor };
}

/** What an account's events, oldest first, say of its orders and trades. */
export function historyOf(events: readonly OrdealEvent[]): AccountHistory {
  const orders = new Map<number, OrderReq>();
  const cancelled = new Map<number, CancelReason>();
  const reached = new Map<number, Reached>();
  const queued: Queued = new Map();
  const fills: TimedFill[] = [];
  const unfilled: Unfilled[] = [];
  let halt: AccountHistory["halt"];
  let expired: AccountHistory["expired"];
  let complete = false;
  for (const e of events) {
    if (e.source !== "venue") continue;
    const { event } = e;
    if (event.name === "AccountOpened") complete = true;
    if (event.name === "OrderPlaced" && event.data.order !== undefined && event.data.req) orders.set(event.data.order, event.data.req);
    if (event.name === "OrderCancelled" && event.data.order !== undefined && event.data.reason !== undefined) cancelled.set(event.data.order, event.data.reason);
    const r = reachedOf(e);
    if (r) reached.set(r.order, { tick: r.tick, price: r.price });
    if (event.name === "IntentQueued" && event.data.at !== undefined) {
      const { at, req } = event.data;
      queued.set(at, [...(queued.get(at) ?? []), { req, txHash: e.meta.txHash }]);
    }
    if (event.name === "AccountHalted" && event.data.breach !== undefined) {
      halt = { tick: event.data.tick ?? 0n, equity: event.data.equity ?? 0n, breach: event.data.breach };
    }
    if (event.name === "AccountExpired") expired = { tick: event.data.tick ?? 0n, equity: event.data.equity ?? 0n };
    const u = unfilledOf(e, orders, queued);
    if (u) unfilled.push(u);
    const f = fillOf(e);
    if (f) fills.push({ ...f, ...timing(e.meta) });
  }
  return { fills, trades: tradesOf(fills, orders, expired !== undefined, reached), unfilled, orders, cancelled, reached, halt, expired, complete };
}

/** Requests the venue queued, by the ledger time they were made at; hardly ever more than one at a time. */
type Queued = Map<bigint, Array<{ req?: IntentReq; txHash: string }>>;

/** What an event says about an order that will not fill. */
export function unfilledOf(e: OrdealEvent, orders: ReadonlyMap<number, OrderReq>, queued: Queued = new Map()): Unfilled | undefined {
  if (e.source !== "venue") return undefined;
  const { txHash } = e.meta;
  if (e.event.name === "IntentRejected") {
    const { error, at = 0n } = e.event.data;
    const known = VenueError[error as keyof typeof VenueError] as { message: string } | undefined;
    const asked = queued.get(at)?.shift();
    return { req: asked?.req?.tag === "Place" ? asked.req.values[0] : undefined, reason: known?.message ?? `Error ${error}`, at, txHash, askedBy: asked?.txHash };
  }
  if (e.event.name !== "OrderCancelled") return undefined;
  const { order, reason, tick } = e.event.data;
  if (reason !== CancelReason.NoPrice && reason !== CancelReason.Margin) return undefined;
  return { order, req: order === undefined ? undefined : orders.get(order), reason: reason === CancelReason.Margin ? "margin" : "no-price", at: tick ?? 0n, txHash };
}

const timing = (m: EventMeta) => ({ closedAt: m.closedAt, txHash: m.txHash });

/**
 * Pair each closing fill with the fill that opened its position. `expired`:
 * that, and no loss, ended the account. `reached`: the orders whose stop was.
 */
export function tradesOf(fills: TimedFill[], orders: ReadonlyMap<number, OrderReq>, expired = false, reached: ReadonlyMap<number, unknown> = new Map()): Trade[] {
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
      // The fee follows from the size, so a fill that is older than the events cost the same.
      fees: f.fee + (o?.fee ?? f.fee),
      reason: f.order === 0 ? (expired ? "expired" : "halt") : reasonOf(f, orders.get(f.order), reached.has(f.order)),
      txHash: f.txHash,
    });
  }
  return trades;
}

function reasonOf(f: Fill, req: OrderReq | undefined, reached: boolean): CloseReason {
  if (req?.tag !== "Brackets") return "close";
  // A take profit fills at exactly its price, a stop loss at whatever price comes next.
  return !reached && f.price === req.values[0].take_profit ? "take-profit" : "stop-loss";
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
