// A position's stop loss and take profit: what the account has, and what is
// being typed or dragged.

import { U64_MAX, formatUnits, type AccountState, type OrderData, type Side } from "@ordealprop/sdk";
import { checkExits, readNumber } from "./order.ts";

type PositionData = AccountState["positions"][number];

/** Exits to start from, for a position that is (or will be) worth `at`. */
export type Suggest = (side: Side, at: bigint) => { stopLoss: bigint; takeProfit: bigint };

/**
 * New exits for a position, typed or dragged on the chart, that nobody has
 * signed yet. Only what was changed is here: the other one stays what the
 * account has when the edit is saved, also if it changed meanwhile.
 */
export interface Edit {
  position: number;
  stopLoss?: string;
  takeProfit?: string;
}

/** The position's stop loss and take profit that are not being replaced or cancelled. */
export function bracketsOf(orders: readonly OrderData[], position: number) {
  for (const o of orders) {
    if (o.req.tag === "Brackets" && o.req.values[0].position === position && o.cancel_from === U64_MAX) return { id: o.id, reached: o.triggered, ...o.req.values[0] };
  }
  return undefined;
}

/** A position's exits with an edit's changes, to the last decimal: saving one must not round the other. */
export function exitsOf(orders: readonly OrderData[], position: number, decimals: number, edit?: Edit): { stopLoss: string; takeProfit: string } {
  const b = bracketsOf(orders, position);
  const now = (v: bigint | null | undefined) => (v == null ? "" : formatUnits(v, decimals));
  return { stopLoss: edit?.stopLoss ?? now(b?.stop_loss), takeProfit: edit?.takeProfit ?? now(b?.take_profit) };
}

/** The edit holds something that the account does not have yet. */
export const isUnsaved = (e: Edit | undefined): boolean => e !== undefined && (e.stopLoss !== undefined || e.takeProfit !== undefined);

/** An edit of a position's exits, read and checked: what saving it would set. */
export interface CheckedExits {
  /** The fields as they stand. */
  now: { stopLoss: string; takeProfit: string };
  stopLoss?: bigint;
  takeProfit?: bigint;
  problems: { stopLoss?: string; takeProfit?: string };
  /** There is something to set, and nothing is wrong. */
  ok: boolean;
}

export function checkEdit(p: Pick<PositionData, "id" | "side" | "mark">, orders: readonly OrderData[], decimals: number, edit?: Edit): CheckedExits {
  const now = exitsOf(orders, p.id, decimals, edit?.position === p.id ? edit : undefined);
  const sl = readNumber(now.stopLoss, decimals);
  const tp = readNumber(now.takeProfit, decimals);
  const problems = checkExits(p.side, sl, tp, p.mark, "the last price", decimals);
  return { now, stopLoss: sl.value, takeProfit: tp.value, problems, ok: !problems.stopLoss && !problems.takeProfit && (sl.value ?? tp.value) !== undefined };
}
