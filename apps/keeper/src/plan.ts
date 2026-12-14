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
}

export type Reason = "order" | "sweep";

/**
 * Accounts worth an `advance` now: an order whose first tick is final, or open
 * positions not advanced for `sweepSecs`. Accounts with an unknown finality
 * lag are not returned; read their `info` first (see {@link needsInfo}).
 */
export function due(tracks: Tracks, o: DueOptions): Array<{ account: bigint; reason: Reason }> {
  const out: Array<{ account: bigint; reason: Reason }> = [];
  const now = BigInt(o.now);
  for (const [account, t] of tracks) {
    if (t.halted || t.finalityLag === undefined) continue;
    const lag = t.finalityLag;
    const orderDue = [...t.pending.values()].some((from) => from + lag <= now);
    if (orderDue) out.push({ account, reason: "order" });
    else if (o.sweepSecs > 0 && t.openPositions > 0 && o.now - t.lastAdvance >= o.sweepSecs) {
      out.push({ account, reason: "sweep" });
    }
  }
  return out.sort((a, b) => (a.account < b.account ? -1 : 1));
}

/** Live accounts whose finality lag has not been read yet. */
export function needsInfo(tracks: Tracks): bigint[] {
  return [...tracks].filter(([, t]) => !t.halted && t.finalityLag === undefined).map(([a]) => a);
}
