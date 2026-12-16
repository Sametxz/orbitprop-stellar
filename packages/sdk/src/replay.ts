// The loss limits replayed from public data: what an account was worth at
// every tick, and so whether the venue ended it when its rules say, not
// earlier and not later. Same rules as crates/orbit-core (risk.rs, engine.rs),
// written a second time on purpose.

import { Breach } from "@orbitprop/contracts/venue";
import { dailyFloor, divFloor, positionPnl } from "./pnl.js";
import { lastMark, type Fill, type Marks } from "./verify.js";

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

export interface Replay {
  broken?: BrokenLimit;
  /** Equity at the last tick replayed, if its prices were read. */
  equity?: bigint;
  /** The account's own figures at the last tick replayed, or where a limit was broken. */
  balance: bigint;
  hwm: bigint;
  floor: bigint;
  sod: bigint;
  /** Ticks with open positions whose prices were not read, so they were not judged. */
  unread: number;
}

/**
 * Replay an account from its opening at ledger time `openedAt` through tick
 * `to`. `fills` are all of its fills, oldest first; those of its end (order 0)
 * are left out, since the limits are judged before them. Stops at the first
 * broken limit.
 */
export function replayLimits(limits: LossLimits, fills: readonly Fill[], marks: ReadonlyMap<number, Marks>, openedAt: bigint, to: bigint, res: bigint): Replay {
  const trail = divFloor(limits.start * BigInt(limits.trail_bps), 10_000n);
  const r: Replay = { balance: limits.start, hwm: limits.start, floor: limits.start - trail, sod: limits.start, unread: 0 };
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
      r.balance += f.realized - f.fee;
      if (!f.closing) {
        open.set(f.position, f);
        continue;
      }
      open.delete(f.position);
      if (r.balance > r.hwm) r.hwm = r.balance;
      const locked = r.hwm - trail < limits.start ? r.hwm - trail : limits.start;
      if (locked > r.floor) r.floor = locked;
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
