// One state machine for everything a trader sends: submitting, then waiting
// for the price that decides it, then filled, done or refused. What became of
// a request is read from the account's computed state and its fills, never
// guessed from the transaction alone. Pure, so it can be tested.

import { Side, Status, U64_MAX, type AccountHistory, type AccountState, type OrderData } from "@orbitprop/sdk";

/** An order that opens a position. */
export interface Entry {
  kind: "open";
  type: "market" | "limit" | "stop";
  market: number;
  side: Side;
  notional: bigint;
}

/** What was asked for. */
export type Ask =
  | Entry
  | { kind: "close"; position: number }
  | { kind: "cancel"; order: number }
  | { kind: "exits"; position: number }
  /** A call that is done once its transaction is. */
  | { kind: "call"; key: string };

/**
 * - `submitting`: being signed or on its way to the network.
 * - `unknown`: sent, and nobody knows yet whether it landed.
 * - `waiting`: on chain; the price at `from` decides it.
 * - `resting`: on chain, until the market reaches its price.
 * - `filled`, `done`, `rejected`: over.
 */
export type Phase = "submitting" | "unknown" | "waiting" | "resting" | "filled" | "done" | "rejected";

export interface Flow {
  id: number;
  ask: Ask;
  /** What it is, for the reader: "Buy BTC, 1,000 USD". */
  title: string;
  phase: Phase;
  /** The account's next order id before this was sent: what it became has this id or a later one. */
  nextId: number;
  /** Its order id, once known. */
  order?: number;
  /** First price that counts for it. */
  from?: bigint;
  /** Where it filled, and the result after fees of a position it closed. */
  price?: bigint;
  net?: bigint;
  /** Why it was refused, or what came of it, in words. */
  text?: string;
  hash?: string;
  /** When it got to this phase, in ms. */
  since: number;
}

export const isOver = (f: Flow) => f.phase === "filled" || f.phase === "done" || f.phase === "rejected" || f.phase === "resting";

/** Nothing else may be signed meanwhile: two transactions of one key would collide. */
export const isSending = (f: Flow) => f.phase === "submitting" || f.phase === "unknown";

/** A row's button is busy with this request. */
export const isFor = (f: Flow, ask: Ask): boolean =>
  !isOver(f) &&
  f.ask.kind === ask.kind &&
  ((ask.kind === "close" && f.ask.kind === "close" && f.ask.position === ask.position) ||
    (ask.kind === "exits" && f.ask.kind === "exits" && f.ask.position === ask.position) ||
    (ask.kind === "cancel" && f.ask.kind === "cancel" && f.ask.order === ask.order) ||
    (ask.kind === "call" && f.ask.kind === "call" && f.ask.key === ask.key));

export interface Reading {
  /** The account computed up to the last final price. */
  state: Pick<AccountState, "cursor" | "orders" | "positions" | "status">;
  /** Its fills, with those no transaction has written yet; left out while they are older than `state`. */
  history?: Pick<AccountHistory, "fills" | "trades" | "unfilled">;
  /** Words for why an entry did not fill. */
  why: (reason: string) => string;
}

/** Where a request that is on chain stands now. Returns the same object when nothing changed. */
export function follow(f: Flow, r: Reading): Flow {
  // A close shows its price as soon as the fill is read.
  if (f.phase === "filled" && f.price === undefined) return withResult(f, r);
  if (f.phase !== "waiting" && f.phase !== "resting") return f;
  switch (f.ask.kind) {
    case "open":
      return followOpen(f, f.ask, r);
    case "close": {
      const { position } = f.ask;
      if (r.state.positions.some((p) => p.id === position)) return f;
      return withResult({ ...f, phase: "filled" }, r);
    }
    case "cancel": {
      const { order } = f.ask;
      const there = r.state.orders.find((o) => o.id === order);
      if (there) return f.from === undefined && there.cancel_from !== U64_MAX ? { ...f, from: there.cancel_from } : f;
      // Gone: whether it filled first is known once the fills are read.
      if (!r.history) return f;
      const filled = r.state.positions.some((p) => p.id === order) || r.history.fills.some((x) => x.order === order);
      return filled
        ? { ...f, phase: "rejected", text: "It filled before the cancel counted." }
        : { ...f, phase: "done", text: "Cancelled." };
    }
    default:
      return f;
  }
}

function followOpen(f: Flow, ask: Entry, r: Reading): Flow {
  const order = f.order ?? findOrder(f.nextId, ask, r);
  if (order === undefined) return f;
  const g = f.order === order ? f : { ...f, order };
  const opened = r.state.positions.find((p) => p.id === order);
  if (opened) return { ...g, phase: "filled", price: opened.entry };
  const entry = r.history?.fills.find((x) => x.position === order && !x.closing);
  if (entry) return { ...g, phase: "filled", price: entry.price };
  const missed = r.history?.unfilled.find((u) => u.order === order);
  if (missed) return { ...g, phase: "rejected", text: r.why(missed.reason) };
  if (r.state.orders.some((o) => o.id === order)) return ask.type === "market" || g.phase === "resting" ? g : { ...g, phase: "resting" };
  if (g.phase === "resting" && r.history) return { ...g, phase: "done", text: "Cancelled." };
  if (r.state.status === Status.Halted) return { ...g, phase: "rejected", text: "The challenge ended before it could fill." };
  return g;
}

/** The order a request became when its id is not known: the first that asks for the same, with a new id. */
export function findOrder(nextId: number, ask: Entry, r: { state: Pick<AccountState, "orders" | "positions">; history?: Reading["history"] }): number | undefined {
  const same = (x: { market: number; side: Side; notional: bigint }) => x.market === ask.market && x.side === ask.side && x.notional === ask.notional;
  const ids = [
    ...r.state.orders.filter((o) => isEntry(o) && same(o.req.values[0] as never)).map((o) => o.id),
    ...r.state.positions.filter(same).map((p) => p.id),
    ...(r.history?.fills ?? []).filter((x) => !x.closing && same(x)).map((x) => x.position),
    ...(r.history?.unfilled ?? []).filter((u) => u.order !== undefined && u.req && u.req.tag !== "Close" && u.req.tag !== "Brackets" && same(u.req.values[0])).map((u) => u.order!),
  ].filter((id) => id >= nextId);
  return ids.length ? Math.min(...ids) : undefined;
}

export const isEntry = (o: OrderData) => o.req.tag === "Open" || o.req.tag === "Limit" || o.req.tag === "Stop";

function withResult(f: Flow, r: Reading): Flow {
  if (f.ask.kind !== "close") return f;
  const { position } = f.ask;
  const trade = r.history?.trades.find((t) => t.position === position);
  if (!trade) return f;
  const text = trade.reason === "close" ? undefined : REASON[trade.reason];
  return { ...f, price: trade.exit, net: trade.realized - trade.fees, text };
}

export const REASON = { "stop-loss": "Its stop loss came first.", "take-profit": "Its take profit came first.", halt: "The challenge ended and closed it." };

/**
 * Fills and refusals in `history` that none of `flows` accounts for: a stop
 * loss that was hit, an order from before this page was opened or from the
 * account's other key. `seen` holds the keys already told.
 */
export function unasked(
  flows: readonly Flow[],
  history: Pick<AccountHistory, "fills" | "unfilled" | "trades">,
  seen: Set<string>,
): Array<{ key: string; fill?: AccountHistory["fills"][number]; trade?: AccountHistory["trades"][number]; missed?: AccountHistory["unfilled"][number] }> {
  const out = [];
  for (const fill of history.fills) {
    const key = `${fill.position}:${fill.closing}`;
    if (seen.has(key)) continue;
    const told = flows.some((f) => (fill.closing ? f.ask.kind === "close" && f.ask.position === fill.position : f.ask.kind === "open" && f.order === fill.position));
    if (!told) out.push({ key, fill, trade: fill.closing ? history.trades.find((t) => t.position === fill.position) : undefined });
    seen.add(key);
  }
  for (const missed of history.unfilled) {
    const key = `no:${missed.order ?? missed.at}`;
    if (seen.has(key)) continue;
    if (!flows.some((f) => f.ask.kind === "open" && f.order !== undefined && f.order === missed.order)) out.push({ key, missed });
    seen.add(key);
  }
  return out;
}

/** Seconds until the price at `from` is final, at chain time `now`. */
export const secondsLeft = (from: bigint, lag: bigint, now: number) => Math.max(0, Math.ceil(Number(from + lag) - now));

/** How long a finished request stays on screen. */
export const LINGER_MS = { filled: 6_000, done: 6_000, resting: 6_000, rejected: 15_000 } as const;
