// An order whose cancel has landed but does not count yet: what it can still do.
// The venue removes an order at once only when the cancel comes before the
// order's first price; otherwise the cancel counts from the next price on, and
// the order stays listed, and can fill, until then.

import { U64_MAX, type OrderData } from "@ordealprop/sdk";
import { stillCounts } from "./rewrite.ts";

export type Ending =
  /** It fills at the price of `at` all the same: that price had begun when the cancel came. */
  | { is: "fills"; at: bigint }
  /** It can still fill at a price up to the one of `until`; from the one of `from` on it is gone. */
  | { is: "counts"; until: bigint; from: bigint }
  /** No price is left at which it could fill: it goes at the price of `from`. */
  | { is: "gone"; from: bigint };

/**
 * How a pending cancel of `o` stands, or nothing if none is pending. `cursor`
 * is the last price the account was worked out to: a price after it may still
 * fill the order, also when that price is already known to others.
 */
export function endingOf(
  o: Pick<OrderData, "req" | "triggered" | "active_from" | "cancel_from">,
  t: { resolution: bigint; lag: bigint; now: bigint; cursor: bigint },
): Ending | undefined {
  if (o.cancel_from === U64_MAX) return undefined;
  // A market order, a close and a reached order fill at their first price, which the cancel came too late for.
  const atOnce = o.req.tag === "Open" || o.req.tag === "Close" || o.triggered;
  if (atOnce && o.cancel_from > o.active_from) return { is: "fills", at: o.active_from };
  const until = o.cancel_from - t.resolution;
  const open = until >= o.active_from && (stillCounts(o, t) !== undefined || until > t.cursor);
  return open ? { is: "counts", until, from: o.cancel_from } : { is: "gone", from: o.cancel_from };
}
