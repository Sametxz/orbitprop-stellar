// The prices that matter to an account in one market, from high to low with
// the last price among them: where other terminals show an order book.

import { positionPnl, type AccountState } from "@orbitprop/sdk";
import type { Ink, Level } from "./levels.ts";
import { share, type Breaches } from "./risk.ts";

export interface Rung {
  id: string;
  price: bigint;
  title: string;
  note?: string;
  ink: Ink | "last";
  /** How far it is from the last price, in percent. */
  away: number;
  /** What the market's open positions make or lose on the way there, before fees; none without one. */
  change?: bigint;
}

/** `levels` as the chart has them; `ends` are the two prices that end the challenge, in place of the chart's one. */
export function ladderOf(o: { levels: readonly Level[]; ends: Breaches; last: bigint; market: number; positions: AccountState["positions"] }): Rung[] {
  const { last, ends } = o;
  const here = o.positions.filter((p) => p.market === o.market);
  const worth = (at: bigint) => here.reduce((sum, p) => sum + positionPnl(p.side, p.notional, p.entry, at), 0n);
  const now = worth(last);
  const rung = (id: string, price: bigint, title: string, ink: Rung["ink"], note?: string): Rung => ({
    id,
    price,
    title,
    note,
    ink,
    away: share(price - last, last),
    change: here.length && id !== "last" ? worth(price) - now : undefined,
  });
  const out = o.levels.filter((l) => l.id !== "end").map((l) => rung(l.id, l.price, l.title, l.ink, l.note));
  out.push(rung("last", last, "Last price", "last"));
  if (ends.daily !== undefined) out.push(rung("daily", ends.daily, "Daily limit", "floor"));
  if (ends.maxLoss !== undefined) out.push(rung("maxLoss", ends.maxLoss, "Max loss", "floor"));
  return out.sort((a, b) => (a.price === b.price ? 0 : a.price > b.price ? -1 : 1));
}
