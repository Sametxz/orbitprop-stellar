// The lines and arrows on the chart: positions, waiting orders, their exits,
// where the challenge ends, what is being typed, and past fills.

import { Side, U64_MAX, positionPnl, type AccountHistory, type AccountState } from "@orbitprop/sdk";
import { exitsOf, type Edit } from "./exits.ts";
import { signed, tokens, typed } from "./format.ts";
import { feeOf, floorPrice, readNumber, type Draft } from "./order.ts";
import { inReach } from "./risk.ts";

/** What a line stands for; the chart has a colour for each. */
export type Ink = "entry" | "order" | "stop" | "profit" | "floor" | "draft";

/** A price with a name. */
export interface Level {
  id: string;
  price: bigint;
  title: string;
  /** What it comes to: a position's profit, an exit's result after the fees of both fills, an order's size. */
  note?: string;
  ink: Ink;
  dashed: boolean;
  /** Set when it can be dragged to another price. */
  onMove?: (price: bigint) => void;
  /** Being set right now: the price axis makes room for it. */
  fit?: boolean;
}

/** A fill, at the candle it happened in. */
export interface FillMark {
  tick: bigint;
  buy: boolean;
  text: string;
}

const EXITS = [
  { key: "stopLoss", title: "Stop loss", ink: "stop" },
  { key: "takeProfit", title: "Take profit", ink: "profit" },
] as const;

/** The lines of one market. */
export function levelsOf(o: {
  state: Pick<AccountState, "positions" | "orders">;
  equity: bigint;
  /** The last price of each market with a position. */
  marks: ReadonlyMap<number, bigint>;
  decimals: number;
  feePpm: number;
  market: number;
  /** The equity below which the challenge ends. */
  floor: bigint;
  /** The order form, when the reader may trade. */
  draft?: Draft;
  edit?: Edit;
  change: (p: Partial<Draft>) => void;
  /** Set when the exits of a position can be dragged. */
  setEdit?: (e: Edit) => void;
}): Level[] {
  const { state, equity, decimals, market, draft, edit, change, setEdit } = o;
  const out: Level[] = [];
  const read = (text: string) => readNumber(text, decimals).value;
  const write = (v: bigint) => typed(v, decimals);

  for (const p of state.positions) {
    if (p.market !== market) continue;
    const worth = (at: bigint) => positionPnl(p.side, p.notional, p.entry, at);
    out.push({ id: `in:${p.id}`, price: p.entry, title: `${p.side === Side.Long ? "Long" : "Short"} ${tokens(p.notional)}`, note: signed(worth(p.mark)), ink: "entry", dashed: false });
    const mine = edit?.position === p.id ? edit : undefined;
    const now = exitsOf(state.orders, p.id, decimals, mine);
    for (const { key, title, ink } of EXITS) {
      const at = read(now[key]);
      if (at === undefined) continue;
      const touched = mine?.[key] !== undefined;
      out.push({
        id: `${key}:${p.id}`,
        price: at,
        title: touched ? `${title}, not saved` : title,
        note: signed(worth(at) - 2n * feeOf(p.notional, o.feePpm)),
        ink,
        dashed: true,
        fit: touched,
        onMove: setEdit && ((v) => setEdit({ ...(mine ?? { position: p.id }), [key]: write(v) })),
      });
    }
  }
  for (const w of state.orders) {
    if (w.cancel_from !== U64_MAX || (w.req.tag !== "Limit" && w.req.tag !== "Stop")) continue;
    const r = w.req.values[0];
    if (r.market !== market) continue;
    const now = exitsOf(state.orders, w.id, decimals);
    for (const { key, title, ink } of EXITS) {
      const at = read(now[key]);
      if (at !== undefined) out.push({ id: `${key}:${w.id}`, price: at, title: `${title}, once filled`, ink, dashed: true });
    }
    out.push({
      id: `order:${w.id}`,
      price: r.price,
      title: `${r.side === Side.Long ? "Buy" : "Sell"} ${w.req.tag.toLowerCase()}${w.triggered ? ", reached" : ""}`,
      note: tokens(r.notional),
      ink: "order",
      dashed: true,
    });
  }
  const mark = o.marks.get(market);
  const end = inReach(floorPrice(market, state.positions, mark, equity, o.floor), mark);
  if (end !== undefined) out.push({ id: "end", price: end, title: "Challenge ends", ink: "floor", dashed: false });

  if (draft) {
    const buy = draft.side === Side.Long;
    const add = (key: "trigger" | "stopLoss" | "takeProfit", title: string, ink: Ink) => {
      const at = read(draft[key]);
      if (at !== undefined) out.push({ id: `new:${key}`, price: at, title, ink, dashed: true, fit: true, onMove: (v) => change({ [key]: write(v) }) });
    };
    if (draft.kind !== "market") add("trigger", `New ${buy ? "buy" : "sell"} ${draft.kind}`, "draft");
    add("stopLoss", "New stop loss", "stop");
    add("takeProfit", "New take profit", "profit");
  }
  return out;
}

/** The account's fills in one market, with the result after fees of those that closed a position. */
export function fillsOf(h: Pick<AccountHistory, "fills" | "trades"> | undefined, market: number): FillMark[] {
  if (!h) return [];
  const result = new Map(h.trades.map((t) => [t.position, t.realized - t.fees]));
  return h.fills
    .filter((f) => f.market === market)
    .map((f) => {
      const long = f.side === Side.Long;
      const net = result.get(f.position);
      return { tick: f.tick, buy: long !== f.closing, text: !f.closing || net === undefined ? "" : signed(net) };
    });
}
