// A waiting order cannot be changed on chain. It is cancelled, and what it
// asked for goes back into the form, where it can be changed and sent anew.

import { U64_MAX, formatUnits, type OrderData } from "@ordealprop/sdk";
import { exitsOf } from "./exits.ts";
import type { Draft } from "./order.ts";

/** The form as it would have made `o` and its exits; nothing for an order that does not wait for a price. */
export function draftOf(o: OrderData, orders: readonly OrderData[], decimals: number): Draft | undefined {
  if (o.req.tag !== "Limit" && o.req.tag !== "Stop") return undefined;
  const r = o.req.values[0];
  return { side: r.side, kind: o.req.tag === "Limit" ? "limit" : "stop", size: formatUnits(r.notional), risk: "", trigger: formatUnits(r.price, decimals), ...exitsOf(orders, o.id, decimals) };
}

/**
 * The newest price that a cancelled order still counts for, and when that
 * price will be known. A cancel counts from the next price on: one whose time
 * has begun may still fill it, also when nobody knows it yet. Nothing once it
 * is sure that the order is gone.
 */
export function stillCounts(o: Pick<OrderData, "active_from" | "cancel_from">, t: { resolution: bigint; lag: bigint; now: bigint }): { tick: bigint; known: bigint } | undefined {
  if (o.cancel_from === U64_MAX) return undefined;
  const tick = o.cancel_from - t.resolution;
  const known = tick + t.lag;
  return tick < o.active_from || known <= t.now ? undefined : { tick, known };
}
