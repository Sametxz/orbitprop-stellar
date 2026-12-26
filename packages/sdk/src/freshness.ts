// How current an account's on-chain state is, from one `view` and the stored
// state. Pure, so the web app and agents judge it the same way.

import type { AccountState, AccountView } from "@ordealprop/contracts/venue";

export type FreshnessLevel = "ok" | "lagging" | "stale" | "feed";

export interface Freshness {
  /** Latest tick that is final at the view's ledger time. */
  lastFinalTick: bigint;
  /** Seconds the stored (on-chain) cursor is behind `lastFinalTick`. */
  chainBehind: bigint;
  /**
   * Seconds the oracle's published prices are behind the finality lag: the
   * venue processes no tick the oracle has not published, so new orders
   * queue meanwhile. Known only when `finalityLag` is given.
   */
  feedBehind: bigint;
  /**
   * "ok": nothing to worry about. "lagging": the account has work (positions,
   * orders or queued intents) and nobody has written its ticks on chain for a
   * while; what is shown is still exact. "stale": the account is too far
   * behind for one call, so the view stops short of the latest final tick
   * and trader calls queue; an `advance` fixes it. "feed": the oracle has
   * not published (for the Reflector adapter: nobody has archived) the
   * latest ticks, so the account waits; recording the archive fixes it.
   */
  level: FreshnessLevel;
}

/**
 * Judge an account's freshness. `resolution` is the account's tick length
 * (from `info`). An account with work counts as lagging once its stored
 * cursor is more than two ticks and a minute behind: a running keeper never
 * leaves it that far behind.
 */
export function freshness(view: AccountView, stored: AccountState, resolution: bigint, finalityLag?: bigint): Freshness {
  const res = resolution > 0n ? resolution : 1n;
  const lastFinalTick = view.final_until >= 0n ? (view.final_until / res) * res : 0n;
  const byLag = finalityLag === undefined ? lastFinalTick : ((view.as_of - finalityLag) / res) * res;
  const feedBehind = byLag > lastFinalTick ? byLag - lastFinalTick : 0n;
  const chainBehind = lastFinalTick > stored.cursor ? lastFinalTick - stored.cursor : 0n;
  const work = stored.positions.length + stored.orders.length + stored.intents.length > 0;
  let level: FreshnessLevel = "ok";
  if (!view.settled) level = "stale";
  else if (feedBehind > res + 60n) level = "feed";
  else if (work && chainBehind > 2n * res + 60n) level = "lagging";
  return { lastFinalTick, chainBehind, feedBehind, level };
}
