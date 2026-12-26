// The book of an account, replayed from the venue's events: what its trader
// asked for and when, the orders and positions that came of it, and what ended
// each of them. Everything else rests on this: an order acts from the tick
// after it was asked for, so nobody trades at a price they know. Same rules as
// crates/ordeal-core (engine.rs), written a second time on purpose. What prices
// have to do with it is judged in verify.ts and replay.ts.

import { CancelReason, Side, Status, Error as VenueError, type AccountInfo, type AccountState, type IntentReq, type OrderReq } from "@ordealprop/contracts/venue";
import type { OrdealEvent } from "./events.js";
import type { Ending } from "./replay.js";
import { fillOf, isEntry, type Fill, type FillVerdict, type PlacedOrder, type Reached } from "./verify.js";

/** Most orders an account has, and most requests that wait for it to catch up. */
const MAX_ORDERS = 12;
const MAX_WAITING = 4;
/** `cancel_from` of an order whose end nobody asked for. */
const NEVER = 2n ** 64n - 1n;

/** A request that waits for the account to catch up. */
interface Waiting {
  at: bigint;
  req: IntentReq;
}

/** From which tick on an order does nothing any more, and by whose request. */
export interface Dropped {
  from: bigint;
  by: "later brackets" | "its trader";
}

/** An order that still stands. */
interface Standing extends PlacedOrder {
  /** The first tick it acts at: a later one once a price has reached its stop. */
  acts: bigint;
  /** The tick it has to go at because there is no position for it any more. */
  gone?: bigint;
  /** A market order: the next tick that has to say what came of it, a fill or no price. Kept only if every event was read. */
  due?: bigint;
}

/** An event that comes right after another, as the venue writes them in one go: an order is cancelled, or a position closed by the account's end. */
type Along = { order: number; reason: CancelReason; tick: bigint } | { position: number; tick: bigint };

/** A time that is known, or the earliest and the latest it can have been. */
type Span = readonly [bigint, bigint];

export interface Book extends FillVerdict {
  /** The account's opening is the first event, so none is missing. */
  complete: boolean;
  /** Ledger time of the first event. */
  since?: bigint;
  /** The first order whose placing was read; the ones after it were read too. */
  firstId?: number;

  /** What happened, by the number of the order or position. */
  placed: Map<number, PlacedOrder>;
  dropped: Map<number, Dropped>;
  reached: Map<number, Reached>;
  cancelled: Map<number, { tick: bigint; reason?: CancelReason }>;
  opened: Map<number, Fill>;
  closed: Map<number, Fill>;
  /** Oldest first. */
  fills: Fill[];
  gaps: Array<{ market: number; tick: bigint }>;
  ending?: Ending;

  /** What that leaves: orders, positions by the fill that opened them, and requests that wait, oldest first. */
  orders: Map<number, Standing>;
  positions: Map<number, Fill>;
  waiting: Waiting[];
  nextId?: number;
  /** When its trader last had a request taken. */
  touched?: Span;
  /** The last tick the account must have been taken to. */
  tick: bigint;
}

/** What an order asks for, in words that are the same for equal ones. */
export function orderKey({ tag, values: [v] }: OrderReq): string {
  const terms = typeof v === "number" ? v : Object.entries(v).sort().map(([k, x]) => `${k} ${x ?? "none"}`);
  return `${tag} ${terms}`;
}

const requestKey = (r: IntentReq) => (r.tag === "Place" ? orderKey(r.values[0]) : `Cancel ${r.values[0]}`);

/** The position that a close or brackets belong to. */
const positionOf = (req: OrderReq) => (req.tag === "Close" ? req.values[0] : req.tag === "Brackets" ? req.values[0].position : undefined);

/** Replay the events of an account, oldest first. */
export function readBook(events: readonly OrdealEvent[], info: AccountInfo): Book {
  const { resolution: res, finality_lag: lag, limits } = info;
  const tickOf = (t: bigint) => t - (t % res);
  const nextTick = (t: bigint) => tickOf(t) + res;
  const own = events.filter((e): e is Extract<OrdealEvent, { source: "venue" }> => e.source === "venue");
  const complete = own[0]?.event.name === "AccountOpened";
  const problems: string[] = [];
  const unverified: string[] = [];
  const b: Book = {
    complete,
    since: own[0] && BigInt(own[0].meta.closedAt),
    firstId: complete ? 1 : undefined,
    placed: new Map(),
    dropped: new Map(),
    reached: new Map(),
    cancelled: new Map(),
    opened: new Map(),
    closed: new Map(),
    fills: [],
    gaps: [],
    orders: new Map(),
    positions: new Map(),
    waiting: [],
    nextId: complete ? 1 : undefined,
    touched: complete ? [info.opened_at, info.opened_at] : undefined,
    tick: 0n,
    problems,
    unverified,
  };
  const { placed, dropped, orders, positions, waiting } = b;
  /** The last tick that requests taken so far were judged with. */
  let judged = 0n;
  /** When the event before was written, and which it was. */
  let before = { at: 0n, event: undefined as undefined | (typeof own)[number]["event"] };
  /** What has to come next, in the same ledger. */
  let along: Along[] = [];
  /** The order that had its turn last, by its place in the tick, and when that tick was processed. */
  let last = { tick: 0n, place: -1, at: 0n };

  /** An event of tick `t`: ticks come in their order, each once its price is final, in one go, and before the requests that were judged with it. */
  const process = (t: bigint, written: bigint) => {
    if (t !== tickOf(t)) problems.push(`an event is of time ${t}, which is not a tick`);
    if (t + lag > written) problems.push(`tick ${t} was processed at ${written}, before its price was final`);
    if (t < b.tick) problems.push(`tick ${t} was processed after tick ${b.tick}`);
    else if (t <= judged) problems.push(`tick ${t} was processed after a request that was judged with it`);
    if (t <= b.tick) {
      if (t === last.tick && written !== last.at) problems.push(`tick ${t} was processed at ${last.at} and again at ${written}`);
      return;
    }
    b.tick = t;
    last = { tick: t, place: -1, at: written };
  };
  /** An order's place in a tick: market orders and stops that were reached before come first, then brackets, then limits and stops; each by number. */
  const place = (id: number, { req }: Standing) => {
    const round = req.tag === "Open" || req.tag === "Close" || b.reached.has(id) ? 0 : req.tag === "Brackets" ? 1 : 2;
    return round * 2 ** 32 + id;
  };
  /** If every event was read: what had to happen to an order before that place in tick `t` must have happened. */
  const over = (t: bigint, at: number) => {
    if (!complete) return;
    for (const [id, o] of orders) {
      const passed = (by: bigint | undefined) => by !== undefined && (by < t || (by === t && place(id, o) < at));
      const d = dropped.get(id);
      if (d && passed(d.from)) problems.push(`order ${id}: ${stoodOn(d)}`);
      else if (passed(o.gone)) problems.push(`order ${id}: ${stoodOn(o.gone!)}`);
      else if (passed(o.due)) {
        problems.push(`order ${id}: had its turn at tick ${o.due}, but no event says what came of it`);
        o.due = undefined;
      }
    }
  };
  /** Order `id` has its turn at tick `t`. */
  const turn = (id: number, t: bigint) => {
    const o = orders.get(id);
    if (!o || !complete) return;
    const at = place(id, o);
    if (t === last.tick && at <= last.place) problems.push(`order ${id}: had its turn at tick ${t} after orders that come later`);
    over(t, at);
    last.place = at;
  };
  /** The orders of a position that is gone go right after it. */
  const dropOrders = (position: number, tick: bigint) => {
    for (const [order, o] of orders) {
      if (positionOf(o.req) !== position) continue;
      o.gone = tick;
      along.push({ order, reason: CancelReason.PositionGone, tick });
    }
  };
  /** Whether an event is the one that has to come next. One that had to and does not is noted. */
  const isNext = ({ event, meta }: (typeof own)[number]): boolean => {
    const [n] = along;
    if (!n) return false;
    const inOneGo = BigInt(meta.closedAt) === before.at;
    const cancel = event.name === "OrderCancelled" ? event.data : undefined;
    const close = event.name === "OrderFilled" && event.data.order === 0 ? event.data : undefined;
    if (inOneGo && ("order" in n ? cancel?.order === n.order && cancel.reason === n.reason && cancel.tick === n.tick : close?.position === n.position && close.tick === n.tick)) {
      along.shift();
      return true;
    }
    // What there was before the events read has lower numbers, so it goes first.
    const other = cancel ? cancel.order : close?.position;
    if (inOneGo && other !== undefined && !knows(b, other)) return false;
    stayed();
    return false;
  };
  const stayed = () => {
    for (const n of along) problems.push("order" in n ? `order ${n.order}: ${mustGo[n.reason]} at tick ${n.tick}, but did not` : `position ${n.position}: stayed open when the account ended at tick ${n.tick}`);
    along = [];
  };

  /** What the venue refuses a request for, in the order it looks, each with whether it was so; undefined: that cannot be told from what was read. */
  function* grounds(req: IntentReq, [from, to]: Span): Generator<[string, boolean | undefined]> {
    const { idle_secs: idle, max_positions: room } = limits;
    const none = complete ? false : undefined;
    // Once it had a request taken, its end would have been read.
    yield ["NotActive", b.ending !== undefined || (b.touched ? false : undefined)];
    if (idle > 0n) yield ["Expired", b.touched && (from >= b.touched[1] + idle || (to >= b.touched[0] + idle ? undefined : false))];
    if (req.tag === "Cancel") {
      const id = req.values[0];
      yield ["OrderNotFound", orders.has(id) ? false : knows(b, id) || undefined];
      yield ["CancelPending", dropped.has(id)];
      return;
    }
    const order = req.values[0];
    const position = positionOf(order);
    if (position === undefined) {
      const entries = [...orders.values()].filter((o) => isEntry(o.req)).length;
      yield ["SlotsFull", positions.size + entries >= room || none];
    } else {
      const entry = order.tag === "Brackets" ? orders.get(position)?.req : undefined;
      const side = positions.get(position)?.side ?? (entry && isEntry(entry) ? entry.values[0].side : undefined);
      const found = side !== undefined;
      yield ["PositionNotFound", found ? false : knows(b, position) || undefined];
      if (order.tag === "Brackets") {
        const { stop_loss: sl, take_profit: tp } = order.values[0];
        const crossed = sl != null && tp != null && (side === Side.Long ? sl >= tp : sl <= tp);
        yield ["BracketsCrossed", found ? crossed : undefined];
      } else {
        const pending = [...orders.values()].some((o) => o.req.tag === "Close" && o.req.values[0] === position);
        yield ["ClosePending", pending || (found ? false : undefined)];
      }
    }
    yield ["TooManyOrders", orders.size >= MAX_ORDERS || none];
  }
  /** Why a request must be refused, if it must; `sure`: nothing that was not read can change that. */
  const refusal = (req: IntentReq, at: Span): { why?: string; sure: boolean } => {
    let sure = true;
    for (const [why, so] of grounds(req, at)) {
      if (so) return { why, sure };
      if (so === undefined) sure = false;
    }
    return { sure };
  };

  /** Take request number `i` off those that wait. When was it made? */
  const answer = (i: number, what: string): bigint => {
    if (i > 0) problems.push(`${what} before a request that had waited longer`);
    return waiting.splice(i, 1)[0]!.at;
  };
  /** A request made at `at` was judged by the ticks whose prices were final then: by all of them, and by no other. */
  const judge = ([from, to]: Span, what: string) => {
    if (b.tick > tickOf(to - lag)) problems.push(`${what} with tick ${b.tick} known, which it was asked for before`);
    const until = tickOf(from - lag);
    over(until + res, -1);
    if (until > judged) judged = until;
  };
  /** A request was taken, to act from tick `from`. */
  const take = (id: number, whose: string, req: IntentReq, from: bigint, written: bigint) => {
    const what = `order ${id}: ${whose} was taken`;
    const key = requestKey(req);
    // If events of the tick it was made in are missing, it may be an earlier one than the one found here.
    const shown = wasRead(b, from - res);
    let i = waiting.findIndex((w) => nextTick(w.at) === from && requestKey(w.req) === key);
    if (i > 0 && !shown) i = -1;
    let at: Span;
    if (i >= 0 || from === nextTick(written)) {
      // It had waited, or was made in the ledger that took it.
      if (i < 0 && shown && waiting.length > 0) problems.push(`${what} before a request that had waited longer`);
      const made = i < 0 ? written : answer(i, what);
      at = [shown ? made : from - res, made];
    } else {
      at = [from - res, from - 1n < written ? from - 1n : written];
      const when = `${what} at ${written} and acts from tick ${from}`;
      if (shown || from > written) problems.push(`${when}, but no event shows that it was asked for in the tick before`);
      else unverified.push(`${when}; when it was asked for is not known`);
    }
    judge(at, what);
    const { why } = refusal(req, at);
    if (why) problems.push(`${what} although it had to be refused (${why})`);
    b.touched = at;
  };
  /** An event about an order that was placed before it must be about one that stands. */
  const stands = (id: number, what: string) => {
    const o = orders.get(id);
    if (!o && knows(b, id)) problems.push(`order ${id}: ${what}, but it ${placed.has(id) ? "had ended before" : "was never placed"}`);
    return o;
  };

  for (const e of own) {
    const { event } = e;
    const written = BigInt(e.meta.closedAt);
    const next = isNext(e);
    const { event: prior, at: then } = before;
    before = { at: written, event };
    switch (event.name) {
      case "AccountOpened":
        if (e !== own[0]) problems.push("account: it was opened after other events of it");
        if (written !== info.opened_at) problems.push(`account: it says it was opened at ${info.opened_at}, but that was at ${written}`);
        break;
      case "IntentQueued": {
        const { at, req, active_from: from } = event.data;
        if (at === undefined || !req || from === undefined) break;
        if (at !== written || from !== nextTick(at)) problems.push(`a request written down at ${written} says that it was made at ${at} and acts from tick ${from}`);
        waiting.push({ at, req });
        if (waiting.length > MAX_WAITING) problems.push(`account: ${waiting.length} requests wait, more than may`);
        break;
      }
      case "IntentRejected": {
        const { at, error } = event.data;
        if (at === undefined) break;
        const what = `a request made at ${at} was refused`;
        const i = waiting.findIndex((w) => w.at === at);
        if (i < 0) {
          if (wasRead(b, at)) problems.push(`${what}, but no event shows it`);
          break;
        }
        const { req } = waiting[i]!;
        answer(i, what);
        judge([at, at], what);
        const said = (VenueError[error as keyof typeof VenueError] as { message: string } | undefined)?.message;
        const { why, sure } = refusal(req, [at, at]);
        if (!sure) unverified.push(`${what} (${said}); whether it had to be is not known`);
        else if (why !== said) problems.push(`${what} (${said}), but ${why ? `that had to be for another reason (${why})` : "it had to be taken"}`);
        break;
      }
      case "OrderPlaced": {
        const { order: id, req, active_from: from } = event.data;
        if (id === undefined || !req || from === undefined) break;
        take(id, "it", { tag: "Place", values: [req] }, from, written);
        if (b.nextId !== undefined && id !== b.nextId) problems.push(`order ${id}: it was taken where the next number was ${b.nextId}`);
        b.firstId ??= id;
        b.nextId = id + 1;
        // Brackets take the place of the position's earlier ones.
        if (req.tag === "Brackets") {
          for (const [other, o] of orders) if (o.req.tag === "Brackets" && positionOf(o.req) === positionOf(req) && !dropped.has(other)) dropped.set(other, { from, by: "later brackets" });
        }
        placed.set(id, { req, activeFrom: from });
        orders.set(id, { req, activeFrom: from, acts: from, due: complete && (req.tag === "Open" || req.tag === "Close") ? from : undefined });
        break;
      }
      case "CancelAccepted": {
        const { order: id, cancel_from: from } = event.data;
        if (id === undefined || from === undefined) break;
        take(id, "its cancel", { tag: "Cancel", values: [id] }, from, written);
        if (!dropped.has(id)) dropped.set(id, { from, by: "its trader" });
        // One that has not begun to act goes at once.
        const o = orders.get(id);
        if (o && from <= o.acts) along = [{ order: id, reason: CancelReason.User, tick: from }];
        break;
      }
      case "OrderTriggered": {
        const { order: id, price, tick } = event.data;
        if (id === undefined || price === undefined || tick === undefined) break;
        process(tick, written);
        turn(id, tick);
        if (b.reached.has(id)) problems.push(`order ${id}: its stop was reached twice`);
        b.reached.set(id, { tick, price });
        const o = stands(id, "its stop was reached");
        if (o) {
          o.acts = tick + res;
          // Brackets wait for a price without a word.
          if (complete && isEntry(o.req)) o.due = o.acts;
        }
        const position = o && positionOf(o.req);
        if (position !== undefined && !positions.has(position) && knows(b, position)) problems.push(`order ${id}: its stop was reached, but its position was not open`);
        break;
      }
      case "OrderFilled": {
        const f = fillOf(e)!;
        process(f.tick, written);
        b.fills.push(f);
        if (f.order !== 0) {
          turn(f.order, f.tick);
          stands(f.order, `it filled at tick ${f.tick}`);
        } else if (b.ending?.tick !== f.tick && (b.ending || b.touched)) problems.push(`position ${f.position}: was closed at tick ${f.tick} by the account's end, which was not then`);
        orders.delete(f.order);
        const of = f.closing ? b.closed : b.opened;
        if (of.has(f.position)) problems.push(`position ${f.position} was ${f.closing ? "closed" : "opened"} twice`);
        of.set(f.position, f);
        if (!f.closing) {
          positions.set(f.position, f);
          break;
        }
        if (!positions.delete(f.position) && knows(b, f.position) && !b.opened.has(f.position)) problems.push(`position ${f.position} closed but was never opened`);
        if (f.order !== 0) dropOrders(f.position, f.tick);
        break;
      }
      case "OrderCancelled": {
        const { order: id, reason, tick } = event.data;
        if (id === undefined || reason === undefined || tick === undefined) break;
        const o = orders.get(id);
        // At once, if its cancel was just taken. Of one that was placed before the events read it is not known whether it had begun to act.
        const asked = prior?.name === "CancelAccepted" && prior.data.order === id && reason === CancelReason.User;
        const atOnce = asked && (next || !knows(b, id));
        if (!atOnce) {
          process(tick, written);
          if (!next) turn(id, tick);
        }
        if (reason === CancelReason.NoPrice && !(prior?.name === "TickGap" && prior.data.tick === tick && then === written)) {
          problems.push(`order ${id}: was cancelled at tick ${tick} for want of a price, but no event says that there was none`);
        }
        if (b.cancelled.has(id)) problems.push(`order ${id} was cancelled twice`);
        else {
          stands(id, "it was cancelled");
          const wrong = o && endedWrong(b, id, o, reason, tick, res, next);
          if (wrong) problems.push(`order ${id}: ${wrong}`);
          else if (o && reason === CancelReason.User && !dropped.has(id)) unverified.push(`order ${id}: was cancelled at tick ${tick}; whether its trader asked for that is not known`);
        }
        b.cancelled.set(id, { tick, reason });
        orders.delete(id);
        // At the account's end every order goes for that reason.
        if (reason === CancelReason.Halt || reason === CancelReason.Expired) break;
        // Brackets of an entry go with it; if that was at once, each when it would next have its turn.
        if (!atOnce) dropOrders(id, tick);
        else for (const its of orders.values()) if (positionOf(its.req) === id) its.gone = its.acts > tick ? its.acts : tick;
        break;
      }
      case "AccountHalted":
      case "AccountExpired": {
        const { tick = 0n, equity = 0n } = event.data;
        process(tick, written);
        // The orders had their turn before, but for those of the tick at which its time is up.
        over(tick, limits.idle_secs > 0n && b.touched && tick >= b.touched[0] + limits.idle_secs ? -1 : Infinity);
        if (b.ending) problems.push("account: it ended twice");
        b.ending ??= { tick, equity, breach: event.name === "AccountHalted" ? event.data.breach : undefined };
        const reason = event.name === "AccountHalted" ? CancelReason.Halt : CancelReason.Expired;
        along = [...[...positions.keys()].sort((x, y) => x - y).map((position) => ({ position, tick })), ...[...orders.keys()].map((order) => ({ order, reason, tick }))];
        break;
      }
      case "TickGap": {
        const { market, tick } = event.data;
        if (market === undefined || tick === undefined) break;
        process(tick, written);
        b.gaps.push({ market, tick });
        if (!complete) break;
        // Each order that waits for a price says so at every tick, until it has waited long enough.
        const waits = [...orders].find(([id, o]) => o.due === tick && (isEntry(o.req) ? o.req.values[0] : positions.get(positionOf(o.req)!))?.market === market && !((dropped.get(id)?.from ?? NEVER) <= tick));
        if (!waits) {
          problems.push(`an event says that market ${market} had no price at tick ${tick}, but no order waited for one`);
          break;
        }
        const [id, o] = waits;
        turn(id, tick);
        o.due = tick + res;
        if (tick >= o.acts + BigInt(limits.max_fill_delay_ticks) * res) along = [{ order: id, reason: CancelReason.NoPrice, tick }];
        break;
      }
      default:
        break;
    }
  }
  stayed();
  if (judged > b.tick) b.tick = judged;
  b.problems = [...new Set(problems)];
  return b;
}

/** Why an order has to go right after the event before. */
const mustGo: Record<CancelReason, string> = {
  [CancelReason.User]: "had to go at once for its trader",
  [CancelReason.NoPrice]: "had to go, having waited long enough for a price,",
  [CancelReason.Margin]: "had to go for its margin",
  [CancelReason.Halt]: "had to go when the account halted",
  [CancelReason.PositionGone]: "had to go with its position",
  [CancelReason.Expired]: "had to go when the account expired",
};

/** An order that had to go from a tick on, or at the tick its position was gone, did not. */
const stoodOn = (by: Dropped | bigint) => (typeof by === "bigint" ? `stood on although its position was gone at tick ${by}` : `stood on although ${by.by} had ended it from tick ${by.from} on`);

/** Whether what was written down at `t` is among the events, if there was anything. The RPC drops whole ledgers, the oldest first. */
const wasRead = (b: Book, t: bigint) => b.complete || (b.since !== undefined && t > b.since);

/** Whether the placing of order `id` is among the events, if there was one. */
const knows = (b: Book, id: number) => b.firstId !== undefined && id >= b.firstId;

/** What is wrong with how a standing order was cancelled: for a reason that was not there, or later than it had to go. `along`: together with the event before. */
function endedWrong(b: Book, id: number, { req, gone }: Standing, reason: CancelReason, tick: bigint, res: bigint, along: boolean): string | undefined {
  const d = b.dropped.get(id);
  const { ending } = b;
  const halted = ending?.tick === tick && ending.breach !== undefined;
  const expired = ending?.tick === tick && ending.breach === undefined;
  const was = `was cancelled at tick ${tick}`;
  if (reason === CancelReason.Margin && !isEntry(req)) return `${was} for its margin, but it needs none`;
  if (reason === CancelReason.Halt && !halted) return `${was} because the account halted, but it did not then`;
  if (reason === CancelReason.Expired && !expired) return `${was} because the account expired, but it did not then`;
  if (reason === CancelReason.PositionGone && gone !== tick) return `${was} because its position was gone, but that was not then`;
  if (reason === CancelReason.User && d?.from !== tick && (d || wasRead(b, tick - res))) return `${was} for its trader, but no event shows that they asked for that then`;
  // What ends an order from a tick on comes first in its turn at that tick. The end of the account's time, or of its position, may come before its turn.
  const first = reason === CancelReason.User || reason === CancelReason.Expired;
  const early = reason === CancelReason.PositionGone && (along || !b.complete);
  if (d && (tick > d.from || (tick === d.from && !first && !early))) return stoodOn(d);
  if (gone !== undefined && (tick > gone || (tick === gone && !first && reason !== CancelReason.PositionGone))) return stoodOn(gone);
  return undefined;
}

/** What the account as stored on chain has against its book. */
export function checkStored(b: Book, stored: AccountState, { resolution: res, finality_lag: lag }: AccountInfo): string[] {
  const wrong: string[] = [];
  const { cursor, touched_at: active } = stored;
  if (b.tick > cursor) wrong.push(`account: its events go on to tick ${b.tick}, but it was processed only to ${cursor}`);
  if (b.nextId !== undefined && stored.next_id !== b.nextId) wrong.push(`account: its next order has number ${stored.next_id}, but by its events that is ${b.nextId}`);
  if (b.touched ? active < b.touched[0] || active > b.touched[1] : wasRead(b, active)) {
    wrong.push(`account: its trader counts as last active at ${active}, but ${b.touched ? `by its events that was at ${b.touched[1]}` : "no event shows that"}`);
  }
  const status = !b.ending ? Status.Active : b.ending.breach === undefined ? Status.Expired : Status.Halted;
  if (stored.status !== status && (b.ending || b.touched)) wrong.push("account: its status on chain does not match its events");

  // Requests that were made before the events read may wait too, ahead of the others.
  const older = stored.intents.length - b.waiting.length;
  const same = b.waiting.every((w, i) => {
    const s = stored.intents[older + i];
    return s?.at === w.at && requestKey(s.req) === requestKey(w.req);
  });
  if (!same || stored.intents.slice(0, Math.max(older, 0)).some((s) => wasRead(b, s.at - (s.at % res)))) wrong.push("account: the requests that wait on chain are not those its events leave");
  // Each waits for the last tick whose price was final when it was made.
  for (const { at, valid_at: until } of stored.intents) {
    if (until !== at - lag) wrong.push(`account: a request made at ${at} waits for ${until} on chain, not for ${at - lag}`);
    else if (until - (until % res) <= cursor) wrong.push(`account: a request made at ${at} still waits, but the account was processed to ${cursor}`);
  }

  for (const p of stored.positions) {
    const f = b.positions.get(p.id);
    if (!f && (b.closed.has(p.id) || knows(b, p.id))) wrong.push(`position ${p.id}: is held although ${b.closed.has(p.id) ? "it closed" : "no event says that it opened"}`);
    else if (f && (f.market !== p.market || f.side !== p.side || f.notional !== p.notional || f.price !== p.entry)) wrong.push(`position ${p.id}: is not held as it was opened`);
  }
  for (const s of stored.orders) {
    const o = b.orders.get(s.id);
    const until = b.dropped.get(s.id)?.from ?? NEVER;
    if (!o && knows(b, s.id)) wrong.push(`order ${s.id}: stands although ${b.placed.has(s.id) ? "it was filled or cancelled" : "it was never placed"}`);
    else if (o && (orderKey(o.req) !== orderKey(s.req) || s.triggered !== b.reached.has(s.id) || s.active_from !== o.acts || s.cancel_from !== until)) wrong.push(`order ${s.id}: does not stand as it was placed`);
  }
  const held = new Set(stored.positions.map((p) => p.id));
  const there = new Set(stored.orders.map((o) => o.id));
  for (const id of b.positions.keys()) if (!held.has(id)) wrong.push(`position ${id}: is gone, but no event says that it closed`);
  for (const [id, o] of b.orders) {
    const d = b.dropped.get(id);
    if (!there.has(id)) wrong.push(`order ${id}: is gone, but no event says that it was filled or cancelled`);
    else if (d && d.from <= cursor) wrong.push(`order ${id}: stands although ${d.by} had ended it from tick ${d.from} on`);
    else if (o.gone !== undefined && o.gone <= cursor) wrong.push(`order ${id}: stands although its position was gone at tick ${o.gone}`);
    else if (o.due !== undefined && o.due <= cursor) wrong.push(`order ${id}: had its turn at tick ${o.due}, but no event says what came of it`);
  }
  return wrong;
}
