// What the trader of an account asked for and when, as the venue's events tell
// it, held against the rules for taking orders. Everything else rests on the
// first of them: an order acts from the tick after it was asked for, so nobody
// trades at a price they know. Same rules as crates/orbit-core (engine.rs),
// written a second time on purpose.

import { CancelReason, Side, type AccountInfo, type AccountState, type IntentReq, type OrderReq } from "@orbitprop/contracts/venue";
import type { OrbitEvent } from "./events.js";
import { expiryTick, type Ending } from "./replay.js";
import { isEntry, type FillVerdict, type PlacedOrder } from "./verify.js";

/** A request that had to wait for the account to catch up, as its event says. */
interface Queued {
  at: bigint;
  activeFrom: bigint;
  req: IntentReq;
}

/** From which tick on an order is no more, and why. */
export interface Dropped {
  from: bigint;
  by: "later brackets" | "its trader";
}

export interface Requests extends FillVerdict {
  /** The orders that were taken, by number. */
  placed: Map<number, PlacedOrder>;
  /** Orders that later requests ended: brackets that others replaced, and cancels that had to queue. Of other cancels no event says when they were asked for. */
  dropped: Map<number, Dropped>;
  /** When events show the trader doing something, as the earliest and latest time it can have been: a cancel is known to the tick. */
  acted: Array<[bigint, bigint]>;
  /** When the last order that was taken was asked for, or the earliest time that can have been. */
  lastOrder: bigint;
  /** The number of the next order; unknown while none was read. */
  nextId?: number;
  /** Queued requests for orders of which no event says what became of them. */
  unanswered: Queued[];
}

/** What an order asks for, in words that are the same for equal ones. */
export function orderKey({ tag, values: [v] }: OrderReq): string {
  const terms = typeof v === "number" ? v : Object.entries(v).sort().map(([k, x]) => `${k} ${x ?? "none"}`);
  return `${tag} ${terms}`;
}

/** Read the requests of an account from its events, oldest first. `complete`: they go back to its opening. */
export function readRequests(events: readonly OrbitEvent[], info: AccountInfo, complete: boolean): Requests {
  const res = info.resolution;
  const nextTick = (t: bigint) => (t / res + 1n) * res;
  const problems: string[] = [];
  const unverified: string[] = [];
  const placed: Requests["placed"] = new Map();
  const dropped: Requests["dropped"] = new Map();
  const acted: Requests["acted"] = complete ? [[info.opened_at, info.opened_at]] : [];
  let nextId = complete ? 1 : undefined;
  let lastOrder = 0n;
  const queue: Queued[] = [];
  const refused = new Set<bigint>();
  // As of the event being read: entries that wait and positions that are open, with their sides, and the close and brackets of each.
  const waiting = new Map<number, Side>();
  const open = new Map<number, Side>();
  const closing = new Map<number, number>();
  const brackets = new Map<number, number>();
  /** Why an order would have to be refused. */
  const refusal = (req: OrderReq): string | undefined => {
    if (isEntry(req)) {
      const taken = open.size + waiting.size;
      return complete && taken >= info.limits.max_positions ? `the account had ${taken} positions and entries, the most it may have` : undefined;
    }
    const position = req.tag === "Close" ? req.values[0] : req.values[0].position;
    const side = open.get(position) ?? (req.tag === "Brackets" ? waiting.get(position) : undefined);
    if (side === undefined) return complete ? `there was no position ${position}` : undefined;
    if (req.tag === "Close") return closing.has(position) ? `position ${position} had a close already` : undefined;
    const { stop_loss: sl, take_profit: tp } = req.values[0];
    const crossed = sl != null && tp != null && (side === Side.Long ? sl >= tp : sl <= tp);
    return crossed ? "its stop loss and take profit are on the wrong sides of each other" : undefined;
  };

  for (const { source, event, meta } of events) {
    if (source !== "venue") continue;
    const written = BigInt(meta.closedAt);
    if (event.name === "IntentQueued") {
      const { at, req, active_from: activeFrom } = event.data;
      if (at === undefined || !req || activeFrom === undefined) continue;
      if (at !== written || activeFrom !== nextTick(at)) {
        problems.push(`a request written down at ${written} says that it was made at ${at} and acts from tick ${activeFrom}`);
      }
      queue.push({ at, activeFrom, req });
    } else if (event.name === "IntentRejected" && event.data.at !== undefined) {
      refused.add(event.data.at);
    } else if (event.name === "OrderPlaced") {
      const { order, req, active_from: activeFrom } = event.data;
      if (order === undefined || !req || activeFrom === undefined) continue;
      // An order that had to queue is written down when it is taken; its request was when it was made.
      const i = queue.findIndex((q) => q.req.tag === "Place" && q.activeFrom === activeFrom && orderKey(q.req.values[0]) === orderKey(req));
      const direct = i < 0 && activeFrom === nextTick(written);
      // Without every event it may also have queued and been taken within the same tick.
      let [from, to] = [activeFrom - res, activeFrom - 1n];
      if (i >= 0) from = to = queue.splice(i, 1)[0]!.at;
      else if (direct && complete) from = to = written;
      else if (!direct) {
        const what = `order ${order}: it acts from tick ${activeFrom} and was taken at ${written}`;
        if (complete || activeFrom > written) problems.push(`${what}, but no event shows that it was asked for in the tick before`);
        else unverified.push(`${what}; when it was asked for is not known`);
      }
      if (nextId !== undefined && order !== nextId) problems.push(`order ${order} was taken where the next number was ${nextId}`);
      nextId = order + 1;
      const why = refusal(req);
      if (why) problems.push(`order ${order}: it was taken although ${why}`);
      if (isEntry(req)) waiting.set(order, req.values[0].side);
      else if (req.tag === "Close") closing.set(req.values[0], order);
      else {
        const { position } = req.values[0];
        const before = brackets.get(position);
        if (before !== undefined) dropped.set(before, { from: activeFrom, by: "later brackets" });
        brackets.set(position, order);
      }
      placed.set(order, { req, activeFrom });
      acted.push([from, to]);
      if (from > lastOrder) lastOrder = from;
    } else if (event.name === "OrderFilled") {
      const { order, position, side, closing: closes } = event.data;
      if (closes) open.delete(position!);
      else {
        waiting.delete(order!);
        open.set(position!, side!);
      }
    } else if (event.name === "OrderCancelled") {
      const { order, reason, tick } = event.data;
      waiting.delete(order!);
      const req = placed.get(order!)?.req;
      if (req?.tag === "Close") closing.delete(req.values[0]);
      // Brackets that were replaced go the same way, but that was no request of its own.
      if (reason === CancelReason.User && tick !== undefined && dropped.get(order!)?.from !== tick) acted.push([tick - res, tick - 1n]);
    }
  }
  const unanswered = queue.filter((q) => !refused.has(q.at));
  for (const { at, activeFrom, req } of unanswered) {
    if (req.tag !== "Cancel") continue;
    acted.push([at, at]);
    const before = dropped.get(req.values[0]);
    if (!before || activeFrom < before.from) dropped.set(req.values[0], { from: activeFrom, by: "its trader" });
  }
  return { placed, dropped, acted, lastOrder, nextId, unanswered: unanswered.filter((q) => q.req.tag === "Place"), problems, unverified };
}

/** What the state of an account on chain says against its requests: that some are missing, or that it stayed without any. */
export function checkRequests(r: Requests, info: AccountInfo, stored: AccountState, ending: Ending | undefined, complete: boolean): FillVerdict {
  const problems: string[] = [];
  const unverified: string[] = [];
  if (r.nextId !== undefined && stored.next_id !== r.nextId) {
    problems.push(`account: its next order has number ${stored.next_id}, but by its events that is ${r.nextId}`);
  }
  if (stored.touched_at < r.lastOrder) {
    problems.push(`account: its trader counts as last active at ${stored.touched_at}, before its last order (${r.lastOrder})`);
  }
  const keyOf = ({ at, req }: { at: bigint; req: IntentReq }) => `${at} ${req.tag === "Place" ? orderKey(req.values[0]) : ""}`;
  const waits = new Set(stored.intents.map(keyOf));
  for (const q of r.unanswered) {
    if (!waits.has(keyOf(q))) problems.push(`a request for an order made at ${q.at} was neither taken nor refused, and it does not wait`);
  }
  const due = complete ? outlived(r.acted, info, ending, stored.cursor) : undefined;
  if (due !== undefined) {
    unverified.push(`no event shows what kept the account from expiring at tick ${due} (a cancel that came too late to stop a fill leaves none)`);
  }
  return { problems, unverified };
}

/** The tick at which the account would have expired by what its events show of its trader, if it went on after that. */
function outlived(acted: Requests["acted"], info: AccountInfo, ending: Ending | undefined, cursor: bigint): bigint | undefined {
  const idle = info.limits.idle_secs;
  if (idle === 0n) return undefined;
  let last = info.opened_at;
  for (const [from, to] of [...acted].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (from >= last + idle) break;
    if (to > last) last = to;
  }
  const due = expiryTick(last, idle, info.resolution)!;
  return (ending ? ending.tick > due : cursor >= due) ? due : undefined;
}
