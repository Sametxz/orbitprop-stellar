// The loss limits and the margin replayed from public data: what an account
// was worth at every tick, and so whether the venue ended it when its rules
// say, not earlier and not later, and let it open no more than it could carry.
// Same rules as crates/ordeal-core (risk.rs, engine.rs), written a second time
// on purpose.

import { Breach, CancelReason, type AccountInfo } from "@ordealprop/contracts/venue";
import { dailyFloor, divFloor, positionPnl } from "./pnl.js";
import { lastMark, type Marks } from "./marks.js";
import { fillFee, isEntry, type Fill, type PlacedOrder, type Reached } from "./verify.js";

const DAY_SECS = 86_400n;

/** The limits a replay needs, as the account was opened with them. */
export interface LossLimits {
  start: bigint;
  daily_bps: number;
  trail_bps: number;
}

/** The first tick at which equity was below a limit. */
export interface BrokenLimit {
  tick: bigint;
  equity: bigint;
  breach: Breach;
}

/** What an account keeps of itself: its balance, the highest it had, the floor that follows that, and the balance its day began with. */
export interface Figures {
  balance: bigint;
  hwm: bigint;
  floor: bigint;
  sod: bigint;
}

/** Its figures are those at the last tick replayed, or where a limit was broken. */
export interface Replay extends Figures {
  broken?: BrokenLimit;
  /** Equity at the last tick replayed, if its prices were read. */
  equity?: bigint;
  /** Ticks with open positions whose prices were not read, so they were not judged. */
  unread: number;
}

/** The figures after a fill. A close that brings the balance to a new high moves the floor, up to the start at most. */
export function afterFill({ start, trail_bps }: LossLimits, { balance, hwm, floor, sod }: Figures, f: Fill): Figures {
  const now = balance + f.realized - f.fee;
  if (!f.closing) return { balance: now, hwm, floor, sod };
  const best = now > hwm ? now : hwm;
  const behind = best - divFloor(start * BigInt(trail_bps), 10_000n);
  const locked = behind < start ? behind : start;
  return { balance: now, hwm: best, floor: locked > floor ? locked : floor, sod };
}

/**
 * Replay an account from its opening at ledger time `openedAt` through tick
 * `to`. `fills` are all of its fills, oldest first; those of its end (order 0)
 * are left out, since the limits are judged before them. Stops at the first
 * broken limit.
 */
export function replayLimits(limits: LossLimits, fills: readonly Fill[], marks: ReadonlyMap<number, Marks>, openedAt: bigint, to: bigint, res: bigint): Replay {
  const { start } = limits;
  const r: Replay = { balance: start, hwm: start, floor: start - divFloor(start * BigInt(limits.trail_bps), 10_000n), sod: start, unread: 0 };
  const open = new Map<number, Fill>();
  const due = fills.filter((f) => f.order !== 0);
  let day = openedAt / DAY_SECS;
  let i = 0;
  const first = (openedAt / res) * res + res;
  for (let t = first; t <= to; t += res) {
    // Without positions only a fill or a new day changes anything.
    if (open.size === 0) {
      const next = due[i]?.tick ?? to;
      const until = next < to ? next : to;
      if (until > t) t = until - ((until - t) % res);
    }
    if (t / DAY_SECS > day) {
      day = t / DAY_SECS;
      r.sod = r.balance;
    }
    for (; i < due.length && due[i]!.tick <= t; i++) {
      const f = due[i]!;
      Object.assign(r, afterFill(limits, r, f));
      if (f.closing) open.delete(f.position);
      else open.set(f.position, f);
    }
    r.equity = r.balance;
    for (const p of open.values()) {
      const m = marks.get(p.market);
      const at = m && lastMark(m, t);
      r.equity = at === undefined || r.equity === undefined ? undefined : r.equity + positionPnl(p.side, p.notional, p.price, at.price);
    }
    if (r.equity === undefined) {
      r.unread++;
      continue;
    }
    const breach = r.equity < r.floor ? Breach.Trailing : r.equity < dailyFloor(r.sod, limits.daily_bps) ? Breach.Daily : undefined;
    if (breach !== undefined) {
      r.broken = { tick: t, equity: r.equity, breach };
      return r;
    }
  }
  return r;
}

/** When an account whose trader was last active at `touchedAt` expires: the first tick at or after its time is up. Undefined if it never does. */
export function expiryTick(touchedAt: bigint, idleSecs: bigint, res: bigint): bigint | undefined {
  if (idleSecs === 0n) return undefined;
  const t = touchedAt + idleSecs;
  return t % res === 0n ? t : (t / res) * res + res;
}

/** How an account says it ended: the event the venue wrote. */
export interface Ending {
  tick: bigint;
  equity: bigint;
  /** Missing when it expired. */
  breach?: Breach;
}

const when = (b: BrokenLimit) => `${b.breach === Breach.Trailing ? "the trailing" : "the daily"} loss limit at tick ${b.tick} (equity ${b.equity})`;

/**
 * What is wrong with how an account ended, or with it not having ended, by
 * the limits replayed and the time its trader was last active.
 */
export function checkEnding(end: Ending | undefined, replay: Replay, expiry: bigint | undefined, cursor: bigint): string[] {
  const { broken } = replay;
  if (!end) {
    if (broken) return [`it broke ${when(broken)} but was not ended`];
    if (expiry !== undefined && cursor >= expiry) return [`it should have expired at tick ${expiry}`];
    return [];
  }
  const out: string[] = [];
  if (broken && broken.tick < end.tick) out.push(`it ended at tick ${end.tick}, but broke ${when(broken)} before`);
  else if (end.breach !== undefined && replay.unread === 0) {
    if (!broken) out.push(`it was halted at tick ${end.tick} (equity ${end.equity}) without breaking a loss limit`);
    else if (broken.breach !== end.breach) out.push(`it was halted for another limit than it broke: ${when(broken)}`);
  }
  if (end.breach === undefined) {
    if (broken?.tick === end.tick) out.push(`it expired at tick ${end.tick} although it broke ${when(broken)}`);
    if (expiry !== end.tick) out.push(`it expired at tick ${end.tick}, expected ${expiry === undefined ? "never" : expiry}`);
  } else if (expiry !== undefined && end.tick > expiry) out.push(`it was halted at tick ${end.tick}, after it should have expired (${expiry})`);
  const equity = broken?.tick === end.tick ? broken.equity : replay.equity;
  if (out.length === 0 && equity !== undefined && equity !== end.equity) out.push(`it ended with equity ${end.equity}, expected ${equity}`);
  return out;
}

/** What became of an account's orders, all of them since its opening. */
export interface Orders {
  placed: ReadonlyMap<number, PlacedOrder>;
  reached: ReadonlyMap<number, Reached>;
  cancelled: ReadonlyMap<number, { tick: bigint; reason?: number }>;
  /** Oldest first. */
  fills: readonly Fill[];
}

/**
 * Whether every entry that filled had the margin for it, and every one
 * cancelled for want of margin had not. What an entry may use is what the
 * account was worth before the tick, less the margin of its positions. At the
 * tick, market orders and reached stops come first, then limits, each by
 * number: a close gives the margin of its position back, and an entry takes
 * its own and the fee, a limit also while it waits. `unread`: ticks that could
 * not be judged, as earlier prices were not read.
 */
export function checkMargin({ placed, reached, cancelled, fills }: Orders, info: AccountInfo, marks: ReadonlyMap<number, Marks>): { problems: string[]; unread: number } {
  const { limits, markets, resolution: res } = info;
  const locks = (market: number, notional: bigint) => {
    const leverage = BigInt(markets[market]?.leverage ?? 1);
    return (notional + leverage - 1n) / leverage;
  };
  const filled = new Map(fills.filter((f) => f.order !== 0).map((f) => [f.order, f]));
  const short = (id: number) => (cancelled.get(id)?.reason === CancelReason.Margin ? cancelled.get(id)!.tick : undefined);
  const byId = [...placed].sort(([a], [b]) => a - b);
  const decided = new Set(byId.flatMap(([id, { req }]) => (isEntry(req) ? (filled.get(id)?.tick ?? short(id) ?? []) : [])));

  const problems: string[] = [];
  let unread = 0;
  for (const t of decided) {
    let free: bigint | undefined = limits.start;
    const open = new Map<number, Fill>();
    for (const f of fills) {
      if (f.tick >= t) break;
      free += f.realized - f.fee;
      if (f.closing) open.delete(f.position);
      else open.set(f.position, f);
    }
    for (const p of open.values()) {
      const m = marks.get(p.market);
      const last = m && lastMark(m, t - res);
      free = free === undefined || !last ? undefined : free + positionPnl(p.side, p.notional, p.price, last.price) - locks(p.market, p.notional);
    }
    if (free === undefined) {
      unread++;
      continue;
    }
    const first = byId.filter(([id, { req }]) => req.tag === "Open" || req.tag === "Close" || (reached.get(id)?.tick ?? t) < t);
    const limit = byId.filter(([, { req }]) => req.tag === "Limit");
    for (const [id, { req, activeFrom }] of [...first, ...limit]) {
      const fill = filled.get(id);
      const now = fill?.tick === t;
      if (!isEntry(req)) {
        if (now) free += locks(fill.market, fill.notional) - fillFee(fill.notional, limits.fee_ppm);
        continue;
      }
      const { market, notional } = req.values[0];
      const needs = locks(market, notional) + fillFee(notional, limits.fee_ppm);
      const fits = needs <= free;
      if (now && !fits) problems.push(`order ${id}: filled at tick ${t}, but it needed ${needs} of margin and ${free} was free`);
      if (short(id) === t) {
        if (fits) problems.push(`order ${id}: was cancelled at tick ${t} for want of margin, but it needed ${needs} and ${free} was free`);
        continue;
      }
      const end = cancelled.get(id);
      const waits = req.tag === "Limit" && activeFrom <= t && !(fill && fill.tick < t) && !(end && (end.tick < t || (end.tick === t && end.reason !== CancelReason.Halt)));
      if (now || (waits && fits)) free -= needs;
    }
  }
  return { problems, unread };
}
