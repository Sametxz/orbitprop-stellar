// Pure keeper bookkeeping: venue events in, accounts to advance out.
// No IO here, so it is unit-tested offline.

import type { OrbitEvent } from "@orbitprop/sdk";

export interface Track {
  /** order id -> active_from (unix seconds). */
  pending: Map<number, bigint>;
  openPositions: number;
  halted: boolean;
  /** Seconds after a tick before it is final; unknown until read from `info`. */
  finalityLag?: bigint;
  /** Chain time of the last advance we sent (unix seconds). */
  lastAdvance: number;
}

export type Tracks = Map<bigint, Track>;

function track(tracks: Tracks, account: bigint): Track {
  let t = tracks.get(account);
  if (!t) {
    t = { pending: new Map(), openPositions: 0, halted: false, lastAdvance: 0 };
    tracks.set(account, t);
  }
  return t;
}

/** Apply one decoded event. Program events are ignored. */
export function apply(tracks: Tracks, e: OrbitEvent): void {
  if (e.source !== "venue") return;
  const ev = e.event;
  const t = track(tracks, ev.data.account);
  switch (ev.name) {
    case "AccountOpened":
      break;
    case "OrderPlaced":
      if (ev.data.order !== undefined && ev.data.active_from !== undefined) {
        t.pending.set(ev.data.order, ev.data.active_from);
      }
      break;
    case "OrderFilled":
      if (ev.data.order) t.pending.delete(ev.data.order);
      t.openPositions = Math.max(0, t.openPositions + (ev.data.closing ? -1 : 1));
      break;
    case "OrderCancelled":
      if (ev.data.order !== undefined) t.pending.delete(ev.data.order);
      break;
    case "AccountHalted":
      t.halted = true;
      t.pending.clear();
      t.openPositions = 0;
      break;
    case "TickGap":
      break;
  }
}

export interface DueOptions {
  /** Chain time, unix seconds. */
  now: number;
  /** Advance accounts with open positions at least this often (seconds); 0 = never. */
  sweepSecs: number;
  /** Most sweeps returned per pass, so sweeps never hold up due orders. */
  maxSweeps?: number;
}

export type Reason = "order" | "sweep";

/**
 * Accounts worth an `advance` now: first every account with an order whose
 * first tick is final (by account id), then at most `maxSweeps` accounts with
 * open positions not advanced for `sweepSecs` (least recently advanced first).
 * Accounts with an unknown finality lag are not returned; read their `info`
 * first (see {@link needsInfo}).
 */
export function due(tracks: Tracks, o: DueOptions): Array<{ account: bigint; reason: Reason }> {
  const orders: Array<{ account: bigint; reason: Reason }> = [];
  const sweeps: Array<{ account: bigint; reason: Reason; last: number }> = [];
  const now = BigInt(o.now);
  for (const [account, t] of tracks) {
    if (t.halted || t.finalityLag === undefined) continue;
    const lag = t.finalityLag;
    const orderDue = [...t.pending.values()].some((from) => from + lag <= now);
    if (orderDue) orders.push({ account, reason: "order" });
    else if (o.sweepSecs > 0 && t.openPositions > 0 && o.now - t.lastAdvance >= o.sweepSecs) {
      sweeps.push({ account, reason: "sweep", last: t.lastAdvance });
    }
  }
  orders.sort((a, b) => (a.account < b.account ? -1 : 1));
  sweeps.sort((a, b) => a.last - b.last || (a.account < b.account ? -1 : 1));
  const picked = sweeps.slice(0, o.maxSweeps ?? Infinity).map(({ account, reason }) => ({ account, reason }));
  return [...orders, ...picked];
}

/** Live accounts whose finality lag has not been read yet. */
export function needsInfo(tracks: Tracks): bigint[] {
  return [...tracks].filter(([, t]) => !t.halted && t.finalityLag === undefined).map(([a]) => a);
}
