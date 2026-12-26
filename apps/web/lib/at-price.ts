// What can be done at a price picked on the chart. Nothing here sends
// anything: a choice fills the order form, or an exit that still has to be
// saved, sets an alert or draws a line.

import { Side, positionPnl, type AccountState } from "@ordealprop/sdk";
import type { Edit } from "./exits.ts";
import { signed, tokens, typed } from "./format.ts";
import { feeOf, readNumber, type Draft } from "./order.ts";

export interface Choice {
  id: string;
  title: string;
  /** What it comes to after the fees of both fills. */
  note?: string;
  /** Goes into the order form. */
  draft?: Partial<Draft>;
  /** Goes into the exits of a position. */
  edit?: Edit;
}

/** The orders and exits that make sense at `at`, for an owner who may trade; none while there is no last price to check them against. */
export function choicesAt(o: {
  at: bigint;
  last: bigint | undefined;
  market: number;
  decimals: number;
  feePpm: number;
  positions: AccountState["positions"];
  draft: Draft;
  edit?: Edit;
}): Choice[] {
  const { at, last, decimals, draft } = o;
  if (last === undefined || at <= 0n) return [];
  const text = typed(at, decimals);
  const entry = (side: Side, kind: "limit" | "stop"): Choice => ({
    id: `${side === Side.Long ? "buy" : "sell"}-${kind}`,
    title: `${side === Side.Long ? "Buy" : "Sell"} ${kind}`,
    // Exits typed for another price would be on the wrong side of this one as often as not.
    draft: { side, kind, trigger: text, stopLoss: "", takeProfit: "" },
  });
  const out: Choice[] = [];
  // A limit waits for a better price than the last one, a stop for a worse one.
  if (at <= last) out.push(entry(Side.Long, "limit"));
  if (at >= last) out.push(entry(Side.Short, "limit"));
  if (at < last) out.push(entry(Side.Short, "stop"));
  if (at > last) out.push(entry(Side.Long, "stop"));

  const size = readNumber(draft.size, 7).value;
  const from = draft.kind === "market" ? last : readNumber(draft.trigger, decimals).value;
  if (from !== undefined && from !== at && (size !== undefined || draft.risk)) {
    const gains = (draft.side === Side.Long) === at > from;
    const result = size === undefined ? undefined : positionPnl(draft.side, size, from, at) - 2n * feeOf(size, o.feePpm);
    out.push({ id: "new-exit", title: `${gains ? "Take profit" : "Stop loss"} of the order being written`, note: result === undefined ? undefined : signed(result), draft: gains ? { takeProfit: text } : { stopLoss: text } });
  }
  for (const p of o.positions) {
    if (p.market !== o.market || at === p.mark) continue;
    const gains = (p.side === Side.Long) === at > p.mark;
    out.push({
      id: `exit:${p.id}`,
      title: `${gains ? "Take profit" : "Stop loss"} of my ${p.side === Side.Long ? "long" : "short"} ${tokens(p.notional)}`,
      note: signed(positionPnl(p.side, p.notional, p.entry, at) - 2n * feeOf(p.notional, o.feePpm)),
      edit: { ...(o.edit?.position === p.id ? o.edit : { position: p.id }), [gains ? "takeProfit" : "stopLoss"]: text },
    });
  }
  return out;
}
