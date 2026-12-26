// Exits chosen together with an entry. They need a transaction of their own
// once the entry is on chain, so they are kept in the browser until then: a
// closed page or a refused signature must not leave a position without them.

import type { AccountState, Brackets, Side } from "@ordealprop/sdk";
import { findOrder, type Entry } from "./flow.ts";

export interface Pending {
  /** When it was asked for, in ms: what it is known by. */
  at: number;
  /** The entry's order id; missing while nobody knows whether it landed. */
  order?: number;
  /** The entry: it has this id or a later one. */
  nextId: number;
  type: Entry["type"];
  market: number;
  side: Side;
  /** Amounts and prices as text: they are kept as JSON. */
  notional: string;
  stopLoss?: string;
  takeProfit?: string;
}

/** Kept at once; the oldest goes first. */
const MOST = 8;
/** An entry that is nowhere to be found after this long never landed, in ms: its transaction has expired. */
const FORGET_MS = 10 * 60_000;

export const pendingOf = (at: number, nextId: number, ask: Entry, exits: Brackets): Pending => ({
  at,
  nextId,
  type: ask.type,
  market: ask.market,
  side: ask.side,
  notional: `${ask.notional}`,
  ...(exits.stopLoss === undefined ? {} : { stopLoss: `${exits.stopLoss}` }),
  ...(exits.takeProfit === undefined ? {} : { takeProfit: `${exits.takeProfit}` }),
});

export const withPending = (list: readonly Pending[], p: Pending): Pending[] => [...list.filter((x) => x.at !== p.at), p].slice(-MOST);
export const withoutPending = (list: readonly Pending[], at: number): Pending[] => list.filter((x) => x.at !== at);

const entryFrom = (p: Pending): Entry => ({ kind: "open", type: p.type, market: p.market, side: p.side, notional: BigInt(p.notional) });
export const exitsFrom = (p: Pending): Brackets => ({
  stopLoss: p.stopLoss === undefined ? undefined : BigInt(p.stopLoss),
  takeProfit: p.takeProfit === undefined ? undefined : BigInt(p.takeProfit),
});

/** "Stop loss and take profit" */
export const exitNames = (p: Pick<Pending, "stopLoss" | "takeProfit">): string =>
  p.stopLoss !== undefined ? (p.takeProfit !== undefined ? "Stop loss and take profit" : "Stop loss") : "Take profit";

/**
 * Which of them still have something to do, the oldest first: their entry is
 * there, waiting or open, and has no exits yet. `over` are those whose entry
 * has exits, is gone again, or never came.
 */
export function sortPending(list: readonly Pending[], state: Pick<AccountState, "orders" | "positions" | "next_id" | "intents">, now: number): { open: Array<Pending & { order: number }>; over: Pending[] } {
  const open = [];
  const over = [];
  for (const p of list) {
    const order = p.order ?? findOrder(p.nextId, entryFrom(p), { state });
    if (order === undefined) {
      // In an account that is behind, it may still wait for its turn.
      if (now - p.at > FORGET_MS && !state.intents.length) over.push(p);
      continue;
    }
    // Read before the entry was in it.
    if (order >= state.next_id) continue;
    const there = [...state.orders, ...state.positions].some((o) => o.id === order);
    const has = state.orders.some((o) => o.req.tag === "Brackets" && o.req.values[0].position === order);
    if (there && !has) open.push({ ...p, order });
    else over.push(p);
  }
  return { open, over };
}

/** What was kept, as far as it makes sense. */
export function readPending(saved: unknown): Pending[] {
  if (!Array.isArray(saved)) return [];
  const amount = (v: unknown) => typeof v === "string" && /^\d{1,39}$/.test(v);
  const whole = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  return saved
    .filter((p): p is Pending => {
      const x = p as Partial<Pending> | null;
      return (
        !!x && whole(x.at) && whole(x.nextId) && whole(x.market) && (x.side === 0 || x.side === 1) && (x.order === undefined || whole(x.order)) &&
        (x.type === "market" || x.type === "limit" || x.type === "stop") && amount(x.notional) &&
        (x.stopLoss === undefined || amount(x.stopLoss)) && (x.takeProfit === undefined || amount(x.takeProfit)) &&
        (x.stopLoss ?? x.takeProfit) !== undefined
      );
    })
    .slice(-MOST);
}
