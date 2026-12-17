// One state machine for everything a trader sends: submitting, then waiting
// for the price that decides it, then filled, done or refused. What became of
// a request is read from the account's computed state and from its events,
// never guessed from the transaction or from silence. Pure, so it can be tested.

import { CancelReason, Side, U64_MAX, type AccountHistory, type AccountState, type OrderReq } from "@orbitprop/sdk";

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
  /** The wallet is being asked to sign it right now. */
  asked?: boolean;
  /** It was refused, and then the same was asked for again. */
  answered?: boolean;
  hash?: string;
  /** When it got to this phase, in ms. */
  since: number;
  /** Since when its outcome is {@link owed}, in ms. */
  owedSince?: number;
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

/** The newest request about a position or a waiting order, if it was refused: its row says why until the next one. */
export function refusalOf(flows: readonly Flow[], row: { position: number } | { order: number }): Flow | undefined {
  const about = ({ ask }: Flow) =>
    "order" in row ? ask.kind === "cancel" && ask.order === row.order : (ask.kind === "close" || ask.kind === "exits") && ask.position === row.position;
  const f = flows.filter(about).at(-1);
  return f?.phase === "rejected" ? f : undefined;
}

/** The account computed up to the last final price. */
type State = Pick<AccountState, "orders" | "positions" | "next_id" | "intents">;

/** What its events say, with those that no transaction has written yet. */
type Told = Pick<AccountHistory, "fills" | "trades" | "unfilled" | "orders" | "cancelled">;

export interface Reading {
  state: State;
  /** May be older or newer than `state`: only what is in it counts, not what is missing. */
  history?: Told;
  /** Orders that other requests have become. */
  taken?: ReadonlySet<number>;
  /** Words for why an order did not fill. */
  why: (reason: string) => string;
}

/** Where a request that is on chain stands now. Returns the same object when nothing changed. */
export function follow(f: Flow, r: Reading): Flow {
  const { ask } = f;
  // A close shows its price as soon as the fill is read.
  if (f.phase === "filled" && f.price === undefined) return withResult(f, r);
  if ((f.phase !== "waiting" && f.phase !== "resting") || ask.kind === "call") return f;
  if (ask.kind === "cancel") return followCancel(f, ask.order, r);
  if (ask.kind === "close" && !r.state.positions.some((p) => p.id === ask.position)) return withResult({ ...f, phase: "filled" }, r);

  const order = f.order ?? findOrder(f.nextId, ask, r);
  if (order === undefined) {
    // Queued: it is checked when its turn comes, and may be refused then.
    const no = f.hash === undefined ? undefined : r.history?.unfilled.find((u) => u.askedBy === f.hash);
    return no ? { ...f, phase: "rejected", text: r.why(no.reason) } : f;
  }
  const g = f.order === order ? f : { ...f, order };
  if (ask.kind === "exits") return { ...g, phase: "done", text: "Set." };
  if (ask.kind === "open") {
    const at = r.state.positions.find((p) => p.id === order)?.entry ?? r.history?.fills.find((x) => x.position === order && !x.closing)?.price;
    if (at !== undefined) return { ...g, phase: "filled", price: at };
    const there = r.state.orders.find((o) => o.id === order);
    // A stop that a price has reached is a market order: the next price fills it.
    if (there?.triggered) return g.phase === "waiting" && g.from === there.active_from ? g : { ...g, phase: "waiting", from: there.active_from };
    if (there && ask.type !== "market" && g.phase !== "resting") return { ...g, phase: "resting" };
  }
  switch (r.history?.cancelled.get(order)) {
    case undefined:
      return g;
    case CancelReason.User:
      return { ...g, phase: "done", text: ask.kind === "close" ? "Cancelled. The position stays open." : "Cancelled." };
    case CancelReason.NoPrice:
      return { ...g, phase: "rejected", text: r.why("no-price") };
    case CancelReason.Margin:
      return { ...g, phase: "rejected", text: r.why("margin") };
    default:
      return { ...g, phase: "rejected", text: "The challenge ended before it could fill." };
  }
}

function followCancel(f: Flow, order: number, r: Reading): Flow {
  const there = r.state.orders.find((o) => o.id === order);
  if (there) return f.from === undefined && there.cancel_from !== U64_MAX ? { ...f, from: there.cancel_from } : f;
  const filled = r.state.positions.some((p) => p.id === order) || r.history?.fills.some((x) => x.order === order);
  if (filled) return { ...f, phase: "rejected", text: "It filled before the cancel counted." };
  return r.history?.cancelled.has(order) ? { ...f, phase: "done", text: "Cancelled." } : f;
}

const TAGS = { market: "Open", limit: "Limit", stop: "Stop" } as const;

/**
 * What the account already waits for as its page is opened: a market order, a
 * close, or a stop that was reached. They are followed as if they had been
 * sent from here.
 */
export function underWay(orders: State["orders"], title: (req: OrderReq) => string, since: number): Array<Omit<Flow, "id">> {
  return orders.flatMap((o) => {
    const entry = entryOf(o.req);
    if (o.cancel_from !== U64_MAX || !(o.req.tag === "Close" || o.req.tag === "Open" || (entry && o.triggered))) return [];
    const ask: Ask = entry
      ? { kind: "open", type: o.req.tag === "Open" ? "market" : o.req.tag === "Limit" ? "limit" : "stop", market: entry.market, side: entry.side, notional: entry.notional }
      : { kind: "close", position: (o.req as Extract<OrderReq, { tag: "Close" }>).values[0] };
    return [{ ask, title: title(o.req), phase: "waiting" as const, nextId: o.id, order: o.id, from: o.active_from, since }];
  });
}

/** The size, side and market of an order that opens a position. */
export const entryOf = (req: OrderReq | undefined) => (req?.tag === "Open" || req?.tag === "Limit" || req?.tag === "Stop" ? req.values[0] : undefined);

function isSame(req: OrderReq, ask: Ask): boolean {
  if (ask.kind === "close") return req.tag === "Close" && req.values[0] === ask.position;
  if (ask.kind === "exits") return req.tag === "Brackets" && req.values[0].position === ask.position;
  return ask.kind === "open" && req.tag === TAGS[ask.type] && sameEntry(entryOf(req)!, ask);
}
const sameEntry = (x: { market: number; side: Side; notional: bigint }, ask: Entry) => x.market === ask.market && x.side === ask.side && x.notional === ask.notional;

/** The order a request became when its transaction did not say: the first one since that asks for the same. */
export function findOrder(nextId: number, ask: Ask, r: { state: Pick<State, "orders" | "positions">; history?: Pick<Told, "orders">; taken?: ReadonlySet<number> }): number | undefined {
  const ids = [
    ...r.state.orders.filter((o) => isSame(o.req, ask)).map((o) => o.id),
    ...(ask.kind === "open" ? r.state.positions.filter((p) => sameEntry(p, ask)).map((p) => p.id) : []),
    ...[...(r.history?.orders ?? [])].filter(([, req]) => isSame(req, ask)).map(([id]) => id),
  ].filter((id) => id >= nextId && !r.taken?.has(id));
  return ids.length ? Math.min(...ids) : undefined;
}

const FIRST = { "stop-loss": "Its stop loss came first.", "take-profit": "Its take profit came first.", halt: "The challenge ended and closed it.", expired: "The account ended unused, which closed it." };

function withResult(f: Flow, r: Reading): Flow {
  if (f.ask.kind !== "close") return f;
  const { position } = f.ask;
  const trade = r.history?.trades.find((t) => t.position === position);
  if (!trade) return f;
  return { ...f, price: trade.exit, net: trade.realized - trade.fees, text: trade.reason === "close" ? undefined : FIRST[trade.reason] };
}

/** The account holds nothing of a request any more, so its events must say what became of it. */
export function owed(f: Flow, s: State): boolean {
  if (f.phase === "filled") return f.ask.kind === "close" && f.price === undefined && f.text === undefined;
  if (f.phase !== "waiting" && f.phase !== "resting") return false;
  const order = f.ask.kind === "cancel" ? f.ask.order : f.order;
  if (order === undefined) return s.intents.length === 0;
  return s.next_id > order && !s.orders.some((o) => o.id === order);
}

/** How long an outcome may be {@link owed} before a request is let go. */
export const OWED_MAX_MS = 60_000;

/** Lets go of a request whose outcome nobody can tell, so that nothing waits for it for ever. */
export function letGo(f: Flow, s: State, now: number): Flow {
  if (!owed(f, s)) return f.owedSince === undefined ? f : { ...f, owedSince: undefined };
  if (f.owedSince === undefined) return { ...f, owedSince: now };
  if (now - f.owedSince < OWED_MAX_MS) return f;
  if (f.phase === "filled") return { ...f, text: "The price it filled at could not be read." };
  return { ...f, phase: "rejected", text: "What became of it could not be read. Check your positions and orders before you try again." };
}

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
  // A request that was refused or cancelled brought nothing about.
  const live = flows.filter((f) => f.phase !== "rejected" && f.phase !== "done");
  for (const fill of history.fills) {
    const key = `${fill.position}:${fill.closing}`;
    if (seen.has(key)) continue;
    const told = live.some((f) => (fill.closing ? f.ask.kind === "close" && f.ask.position === fill.position : f.ask.kind === "open" && f.order === fill.position));
    if (!told) out.push({ key, fill, trade: fill.closing ? history.trades.find((t) => t.position === fill.position) : undefined });
    seen.add(key);
  }
  for (const missed of history.unfilled) {
    const key = `no:${missed.order ?? missed.at}`;
    if (seen.has(key)) continue;
    const told = flows.some((f) =>
      missed.order !== undefined
        ? f.order === missed.order
        : f.hash !== undefined && f.hash === missed.askedBy && !(f.ask.kind === "exits" && f.phase === "done"),
    );
    if (!told) out.push({ key, missed });
    seen.add(key);
  }
  return out;
}

/** Why a position closed that nobody on this page asked to close. */
export const REASON = { close: undefined, "stop-loss": "Its stop loss was reached.", "take-profit": "Its take profit was reached.", halt: "The challenge ended.", expired: "The account ended unused." };

/** Seconds until the price at `from` is final, at chain time `now`. */
export const secondsLeft = (from: bigint, lag: bigint, now: number) => Math.max(0, Math.ceil(Number(from + lag) - now));

/** How long a finished request stays on screen. */
export const LINGER_MS = { filled: 6_000, done: 6_000, resting: 6_000, rejected: 15_000 } as const;

const RANK: Record<Phase, number> = { submitting: 0, rejected: 1, filled: 2, done: 2, resting: 2, unknown: 3, waiting: 3 };

/** The same thing, asked for a second time. An order of another size or at another price counts as that. */
const isAgain = (x: Ask, y: Ask): boolean =>
  (x.kind === "open" && y.kind === "open" && x.market === y.market && x.side === y.side) ||
  ((x.kind === "close" || x.kind === "exits") && x.kind === y.kind && x.position === y.position) ||
  (x.kind === "cancel" && y.kind === "cancel" && x.order === y.order) ||
  (x.kind === "call" && y.kind === "call" && x.key === y.key);

/** The requests so far, as `ask` is made: what was refused and is asked for again has been answered. */
export const asking = (flows: readonly Flow[], ask: Ask): Flow[] =>
  flows.map((f) => (f.phase === "rejected" && !f.answered && isAgain(f.ask, ask) ? { ...f, answered: true } : f));

/**
 * Requests in the order they are told: what was just asked for, then how
 * others ended, oldest first, then what still waits. An order cancelled here
 * is left out, as the request that cancelled it says so, and so is a refusal
 * after which the same was asked for again: it would cover how that one stands.
 */
export function queueOf(flows: readonly Flow[]): Flow[] {
  const cancelled = new Set(flows.map((f) => f.ask.kind === "cancel" && f.ask.order));
  return flows
    .filter((f) => !(f.phase === "done" && f.order !== undefined && cancelled.has(f.order)))
    .filter((f) => !f.answered)
    .sort((x, y) => RANK[x.phase] - RANK[y.phase] || (isOver(x) ? x.id - y.id : y.id - x.id));
}

/** Whether the state has fills that `h`, read for it, does not: the node asked for the events is behind. */
export const lacksFills = (h: Pick<AccountHistory, "fills" | "complete">, s: Pick<AccountState, "cursor" | "balance">, start: bigint): boolean =>
  h.complete && h.fills.reduce((sum, f) => (f.tick <= s.cursor ? sum + f.realized - f.fee : sum), start) !== s.balance;
