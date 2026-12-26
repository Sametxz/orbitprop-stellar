// What orders are called in messages and lists.

import { Side, type AccountHistory, type AccountInfo, type AccountState, type OrderReq } from "@ordealprop/sdk";
import { entryOf } from "./flow.ts";
import { assetLabel, price, tokens } from "./format.ts";

/** What is known of an account's positions, by which an order that names one can be told. */
export interface Known {
  markets: AccountInfo["markets"];
  /** Decimals of the oracle's prices. */
  decimals: number;
  positions: AccountState["positions"];
  history?: Pick<AccountHistory, "fills" | "orders">;
}

const name = (k: Known, x: { market: number; side: Side }) => `${assetLabel(k.markets[x.market]!.asset)} ${x.side === Side.Long ? "long" : "short"}`;

/** "BTC long": the position `id`, or the one that the entry `id` is to open. */
export function positionTitle(id: number, k: Known): string {
  const p = k.positions.find((x) => x.id === id) ?? k.history?.fills.find((x) => x.position === id) ?? entryOf(k.history?.orders.get(id));
  return p ? name(k, p) : `position #${id}`;
}

/** "Buy BTC, 1,000 USD, limit at 63,000.00", "Close BTC long", "Exits of BTC long". */
export function orderTitle(req: OrderReq, k: Known): string {
  if (req.tag === "Close") return `Close ${positionTitle(req.values[0], k)}`;
  if (req.tag === "Brackets") return `Exits of ${positionTitle(req.values[0].position, k)}`;
  const e = req.values[0];
  const at = req.tag === "Open" ? "" : `, ${req.tag.toLowerCase()} at ${price(req.values[0].price, k.decimals)}`;
  return `${e.side === Side.Long ? "Buy" : "Sell"} ${assetLabel(k.markets[e.market]!.asset)}, ${tokens(e.notional)} USD${at}`;
}
