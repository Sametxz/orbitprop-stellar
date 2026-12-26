// The engine's rules (crates/ordeal-core) written down once more, so that a
// script can say what has to happen on an account before it looks at the
// chain. It takes nothing but the account's terms, what its trader asked for
// and when, and the prices. No chain access here; rules.test.mjs plays it
// against accounts that the engine itself ran.

/** As the venue numbers them. */
export const SIDE = { Long: 0, Short: 1 };
export const STATUS = { Active: 0, Halted: 1, Expired: 2 };
export const REASON = { User: 0, NoPrice: 1, Margin: 2, Halt: 3, PositionGone: 4, Expired: 5 };
export const BREACH = { Trailing: 0, Daily: 1 };
/** `cancel_from` of an order nobody has cancelled. */
export const NEVER = (1n << 64n) - 1n;

const DAY = 86_400n;
/** After this long without a price a position closes at the last one. */
const STALE = 86_400n;
const MAX_ORDERS = 12;

const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
export const floorDiv = (a, b) => a / b - (a % b !== 0n && a < 0n !== b < 0n ? 1n : 0n);
export const ceilDiv = (a, b) => -floorDiv(-a, b);

/** An order that opens a position. */
const isEntry = (req) => req.tag === "Open" || req.tag === "Limit" || req.tag === "Stop";
/** The position an exit is for; undefined for an entry. */
const exitOf = (req) => (req.tag === "Close" ? req.values[0] : req.tag === "Brackets" ? req.values[0].position : undefined);

/**
 * Play an account up to and including tick `until`.
 *
 * @param {object} terms
 * @param {{ start: bigint, daily_bps: number, trail_bps: number, fee_ppm: number, max_positions: number, max_fill_delay_ticks: number, idle_secs: bigint }} terms.limits
 * @param {number[]} terms.leverage of each market
 * @param {bigint} terms.resolution seconds per tick
 * @param {bigint} terms.lag seconds after its tick that a price is final
 * @param {bigint} terms.openedAt
 * @param {{ at: bigint, req: object }[]} requests what the trader asked for, oldest first, with the close time of the
 *   ledger that took it: an order as the venue takes it, or `{ tag: "Cancel", values: [order] }`
 * @param {(market: number, tick: bigint) => bigint | undefined} priceAt
 * @param {bigint} until
 * @returns the venue's events and stored state, what came of each request, and the equity after every tick
 */
export function play({ limits, leverage, resolution: res, lag, openedAt }, requests, priceAt, until) {
  const tickOf = (t) => t - (t % res);
  const trail = (limits.start * BigInt(limits.trail_bps)) / 10_000n;
  const events = [];
  const answers = [];
  const curve = [];
  const positions = new Map();
  const orders = new Map();
  let status = STATUS.Active;
  let balance = limits.start;
  let hwm = balance;
  let floor = balance - trail;
  let sod = balance;
  let day = openedAt / DAY;
  let touched = openedAt;
  let nextId = 1;
  /** What entries may still use as margin at this tick. */
  let free = 0n;

  const emit = (name, data) => events.push({ name, data });
  const feeOf = ({ notional }) => ceilDiv(notional * BigInt(limits.fee_ppm), 1_000_000n);
  const marginOf = ({ market, notional }) => ceilDiv(notional, BigInt(leverage[market]));
  const profit = (p, price) => floorDiv((p.side === SIDE.Long ? 1n : -1n) * p.notional * (price - p.entry), p.entry);
  const total = (of) => [...positions.values()].reduce((sum, p) => sum + of(p), 0n);
  const equity = () => balance + total((p) => profit(p, p.mark));
  const timeIsUp = (t) => limits.idle_secs > 0n && t >= touched + limits.idle_secs;
  const opening = () => [...orders.values()].filter((o) => isEntry(o.req)).length;
  /** Orders are numbered as they come, but an earlier one may open its position later. */
  const held = () => [...positions.values()].sort((a, b) => a.id - b.id);

  // ---- what the trader asks for ----

  /** The order that is made of a request, or the name of the venue's error. */
  function ask({ at, req }) {
    if (status !== STATUS.Active) return "NotActive";
    if (timeIsUp(at)) return "Expired";
    const from = tickOf(at) + res;
    if (req.tag === "Cancel") {
      const o = orders.get(req.values[0]);
      if (!o) return "OrderNotFound";
      if (o.cancel_from !== NEVER) return "CancelPending";
      touched = at;
      emit("CancelAccepted", { order: o.id, cancel_from: from });
      o.cancel_from = from;
      // It never became active, so it is gone at once. Its exits see that at their next turn.
      if (from <= o.active_from) {
        orders.delete(o.id);
        emit("OrderCancelled", { order: o.id, reason: REASON.User, tick: from });
      }
      return o;
    }
    const of = exitOf(req);
    if (isEntry(req) && positions.size + opening() >= limits.max_positions) return "SlotsFull";
    if (req.tag === "Brackets") {
      const waiting = orders.get(of);
      const side = positions.get(of)?.side ?? (waiting && isEntry(waiting.req) ? waiting.req.values[0].side : undefined);
      if (side === undefined) return "PositionNotFound";
      const { stop_loss: sl, take_profit: tp } = req.values[0];
      if (sl != null && tp != null && (side === SIDE.Long ? sl >= tp : sl <= tp)) return "BracketsCrossed";
    }
    if (req.tag === "Close") {
      if (!positions.has(of)) return "PositionNotFound";
      if ([...orders.values()].some((o) => o.req.tag === "Close" && exitOf(o.req) === of)) return "ClosePending";
    }
    if (orders.size >= MAX_ORDERS) return "TooManyOrders";
    // New exits take the place of the ones before from their first tick on.
    if (req.tag === "Brackets") for (const o of orders.values()) if (o.req.tag === "Brackets" && exitOf(o.req) === of && o.cancel_from === NEVER) o.cancel_from = from;
    const order = { id: nextId++, req, active_from: from, cancel_from: NEVER, triggered: false };
    orders.set(order.id, order);
    touched = at;
    emit("OrderPlaced", { order: order.id, req, active_from: from });
    return order;
  }

  // ---- what prices make of it ----

  const gone = (id, reason, tick) => (orders.delete(id), emit("OrderCancelled", { order: id, reason, tick }));
  const dropExits = (position, tick, but) => {
    for (const o of [...orders.values()]) if (o.id !== but && exitOf(o.req) === position) gone(o.id, REASON.PositionGone, tick);
  };
  /** An order that ends without a fill; an entry takes its exits with it. */
  function drop(o, reason, tick) {
    gone(o.id, reason, tick);
    if (isEntry(o.req)) dropExits(o.id, tick);
  }

  function fill(order, p, price, tick, realized, closing) {
    const fee = feeOf(p);
    balance += realized - fee;
    emit("OrderFilled", { order, position: p.id, market: p.market, side: p.side, notional: p.notional, price, tick, fee, realized, closing });
  }
  function open(o, price, mark, tick) {
    const { market, side, notional } = o.req.values[0];
    const p = { id: o.id, market, side, notional, entry: price, mark, marked_at: tick };
    const needs = marginOf(p) + feeOf(p);
    if (needs > free || positions.size >= limits.max_positions) return drop(o, REASON.Margin, tick);
    free -= needs;
    orders.delete(o.id);
    positions.set(p.id, p);
    fill(o.id, p, price, tick, 0n, false);
  }
  /** `order` is 0 where the account's end closes it. */
  function close(order, p, price, tick) {
    positions.delete(p.id);
    fill(order, p, price, tick, profit(p, price), true);
    hwm = max(hwm, balance);
    floor = max(floor, min(limits.start, hwm - trail));
  }

  /** Market orders and what has been triggered first, then exits, then limits and stops. */
  const stageOf = ({ req, triggered }) => (triggered || req.tag === "Open" || req.tag === "Close" ? 0 : req.tag === "Brackets" ? 1 : 2);

  /** One order's turn at tick `t`. */
  function turn(o, t) {
    if (t >= o.cancel_from) return drop(o, REASON.User, t);
    if (t < o.active_from) return;
    const { req } = o;
    const { market, side, price: at } = isEntry(req) ? req.values[0] : {};
    const price = market === undefined ? undefined : priceAt(market, t);
    /** A price that is missing is waited for, but not for long. */
    const wait = (m) => {
      emit("TickGap", { market: m, tick: t });
      if (t >= o.active_from + BigInt(limits.max_fill_delay_ticks) * res) drop(o, REASON.NoPrice, t);
    };
    /** Its stop is reached: it fills at the next price, whatever that is. */
    const trigger = (by) => {
      o.triggered = true;
      o.active_from = t + res;
      emit("OrderTriggered", { order: o.id, price: by, tick: t });
    };
    if (req.tag === "Open" || (req.tag === "Stop" && o.triggered)) return price === undefined ? wait(market) : open(o, price, price, t);
    if (req.tag === "Stop") {
      if (price !== undefined && (side === SIDE.Long ? price >= at : price <= at)) trigger(price);
      return;
    }
    if (req.tag === "Limit") {
      if (price !== undefined && (side === SIDE.Long ? price <= at : price >= at)) return open(o, at, price, t);
      // Not reached: it sets its margin aside all the same, if that fits.
      const needs = marginOf(req.values[0]) + feeOf(req.values[0]);
      if (needs <= free) free -= needs;
      return;
    }
    const p = positions.get(exitOf(req));
    if (!p) return orders.has(exitOf(req)) ? undefined : drop(o, REASON.PositionGone, t);
    if (req.tag === "Close" || o.triggered) {
      const age = t - p.marked_at;
      if (age > 0n && age < STALE) return req.tag === "Close" ? wait(p.market) : undefined;
      free += marginOf(p) - feeOf(p);
      orders.delete(o.id);
      close(o.id, p, p.mark, t);
      return dropExits(p.id, t);
    }
    if (p.marked_at !== t) return;
    const { stop_loss: sl, take_profit: tp } = req.values[0];
    const long = p.side === SIDE.Long;
    if (sl != null && (long ? p.mark <= sl : p.mark >= sl)) return trigger(p.mark);
    if (tp == null || (long ? p.mark < tp : p.mark > tp)) return;
    orders.delete(o.id);
    close(o.id, p, tp, t);
    dropExits(p.id, t);
  }

  /** Everything at one tick. */
  function step(t) {
    if (t / DAY > day) [day, sod] = [t / DAY, balance];
    // Margin counts at the prices before this one, so that no order fits because of the price it gets.
    free = equity() - total(marginOf);
    for (const p of positions.values()) {
      const price = priceAt(p.market, t);
      if (price !== undefined) [p.mark, p.marked_at] = [price, t];
    }
    const up = timeIsUp(t);
    if (!up) for (const stage of [0, 1, 2]) for (const { id } of [...orders.values()]) if (orders.has(id) && stageOf(orders.get(id)) === stage) turn(orders.get(id), t);
    const now = equity();
    const breach = now < floor ? BREACH.Trailing : now < sod - (sod * BigInt(limits.daily_bps)) / 10_000n ? BREACH.Daily : undefined;
    if (breach === undefined && !up) return;
    status = breach === undefined ? STATUS.Expired : STATUS.Halted;
    emit(...(breach === undefined ? ["AccountExpired", { tick: t, equity: now }] : ["AccountHalted", { tick: t, equity: now, breach }]));
    for (const p of held()) close(0, p, p.mark, t);
    for (const id of [...orders.keys()]) gone(id, breach === undefined ? REASON.Expired : REASON.Halt, t);
  }

  let cursor = tickOf(openedAt);
  const waiting = [...requests];
  const askDue = () => {
    while (waiting[0] && tickOf(waiting[0].at - lag) <= cursor) answers.push(ask(waiting.shift()));
  };
  askDue();
  while (cursor + res <= until) {
    cursor += res;
    if (status === STATUS.Active) step(cursor);
    curve.push({ tick: cursor, equity: equity(), balance });
    askDue();
  }
  return {
    events,
    answers,
    curve,
    equity: equity(),
    state: {
      status,
      balance,
      hwm,
      floor,
      sod,
      day_index: day,
      cursor,
      touched_at: touched,
      next_id: nextId,
      positions: held(),
      orders: [...orders.values()],
      intents: [],
    },
  };
}
