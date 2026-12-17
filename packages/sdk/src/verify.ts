// Check an account's outcome and the deployed contracts from public data
// only: contract WASM on chain, venue events and oracle prices. Anyone can
// run this; it trusts neither the app nor the keeper. It does trust the RPC
// it reads and the deployment file that names the contracts (see the page).

import { contract, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import * as demoGen from "@orbitprop/contracts/demo-oracle";
import * as adapterGen from "@orbitprop/contracts/reflector-adapter";
import * as programGen from "@orbitprop/contracts/prop-challenge";
import { CancelReason, Side, Status, type AccountInfo, type AccountState, type Breach, type OrderReq } from "@orbitprop/contracts/venue";
import { EventReader, isLastPage, ledgerOf, type OrbitEvent } from "./events.js";
import { challengePrograms, clientOptions, reflectorAdapters, rpcServer, type Deployment, type Network } from "./net.js";
import { assetContract, paymentAsset } from "./payment.js";
import { positionPnl } from "./pnl.js";
import { LedgerReader } from "./ledger.js";
import { checkEnding, checkMargin, expiryTick, replayLimits, type Ending } from "./replay.js";
import { checkRequests, orderKey, readRequests, type Dropped } from "./requests.js";
import { readPlain } from "./tx.js";
import { Venue } from "./venue.js";

type Asset = demoGen.Asset;

/** One fill as the venue reported it in an `order_filled` event. */
export interface Fill {
  order: number;
  position: number;
  market: number;
  side: Side;
  notional: bigint;
  price: bigint;
  tick: bigint;
  fee: bigint;
  realized: bigint;
  closing: boolean;
}

/** What is known about the order behind a fill, from its `order_placed` event. */
export interface PlacedOrder {
  req: OrderReq;
  activeFrom: bigint;
}

/**
 * Oracle prices of one market: `marks[i]` is the price at tick
 * `from + i * resolution` (undefined: none, or not usable by the engine).
 */
export interface Marks {
  from: bigint;
  resolution: bigint;
  marks: Array<bigint | undefined>;
}

/** The price that reached a stop entry or stop loss, and its tick: the order fills at the next price. */
export interface Reached {
  tick: bigint;
  price: bigint;
}

export interface FillContext {
  /** Prices of the fill's market; must reach the fill's tick. */
  marks?: Marks;
  /** The order, when its `order_placed` event was read; absent for the closes of an account that ended (order 0). */
  placed?: PlacedOrder;
  /** The fill that opened the position a closing fill closes. */
  opening?: Fill;
  /** The order that opened that position (for brackets: whether they could act on its first tick). */
  openingReq?: OrderReq;
  /** What the order's `order_triggered` event says, if one was read. */
  reached?: Reached;
  feePpm: number;
  /** How many ticks a market order or close waits for a price before it is cancelled. */
  maxFillDelayTicks?: number;
  /** Tick of an `order_cancelled` event for this order, if one was read. */
  cancelledAt?: bigint;
  /** From when on it is no more, if a later request ended it. */
  dropped?: Dropped;
  /** The tick the account's time ran out at, if it has: from there on no order acts. */
  expiry?: bigint;
}

/** Problems with a fill, and checks that could not be made for lack of data. */
export interface FillVerdict {
  problems: string[];
  unverified: string[];
}

/** `ceil(notional * fee_ppm / 10^6)`, as the core charges it. */
export function fillFee(notional: bigint, feePpm: number): bigint {
  const n = notional * BigInt(feePpm);
  return (n + 999_999n) / 1_000_000n;
}

/** Largest oracle price the engine uses; larger ones count as missing. */
export const MAX_PRICE = 10n ** 21n;

/** After this many seconds without a price a position can be closed at the last one. */
export const STALE_SECS = 86_400n;

/** What a position is valued at: the last price its market had, and the tick it is from. */
export interface LastMark {
  price: bigint;
  at: bigint;
}

/** An order that opens a position. */
export const isEntry = (req: OrderReq) => req.tag === "Open" || req.tag === "Limit" || req.tag === "Stop";

/** What the engine does with an order at one tick: fill it at `price`, or note that `price` reached its stop. */
export interface OrderStep {
  does: "fill" | "reach";
  price: bigint;
}

/**
 * What the engine does with an order at tick `t`; undefined: nothing. `last`
 * is the last price of its market up to `t`. `side` is the order's side; for
 * brackets and closes, the position's. `reached`: an earlier price reached its
 * stop, so it is a market order now. "end" stands for the closes of an account
 * that halts or expires.
 */
export function engineStep(req: OrderReq | "end", side: Side, t: bigint, last: LastMark, reached = false): OrderStep | undefined {
  const { price } = last;
  const market: OrderStep = { does: "fill", price };
  if (req === "end") return market;
  const closes = req.tag === "Close" || (req.tag === "Brackets" && reached);
  if (last.at !== t) return closes && t - last.at >= STALE_SECS ? market : undefined;
  if (req.tag === "Open" || closes || reached) return market;
  let stop: bigint | null | undefined;
  let limit: bigint | null | undefined;
  if (req.tag === "Brackets") ({ stop_loss: stop, take_profit: limit } = req.values[0]);
  else if (req.tag === "Stop") stop = req.values[0].price;
  else if (req.tag === "Limit") limit = req.values[0].price;
  // Who buys waits for a stop above the price and a limit below it.
  const buys = (side === Side.Long) === isEntry(req);
  if (stop != null && (buys ? price >= stop : price <= stop)) return { does: "reach", price };
  if (limit != null && (buys ? price <= limit : price >= limit)) return { does: "fill", price: limit };
  return undefined;
}

export const markAt = (m: Marks, t: bigint): bigint | undefined => {
  if (t < m.from || (t - m.from) % m.resolution !== 0n) return undefined;
  return m.marks[Number((t - m.from) / m.resolution)];
};

/** The last price at or before tick `t`; undefined if `t` was not read, or no price up to it was. */
export function lastMark(m: Marks, t: bigint): LastMark | undefined {
  if (t < m.from || (t - m.from) % m.resolution !== 0n) return undefined;
  const at = Number((t - m.from) / m.resolution);
  if (at >= m.marks.length) return undefined;
  for (let i = at; i >= 0; i--) {
    const price = m.marks[i];
    if (price !== undefined) return { price, at: m.from + BigInt(i) * m.resolution };
  }
  return undefined;
}

/** What becomes of an order, by the engine's rules and the prices of its market. */
export interface Course {
  /** The price that reached its stop. */
  reached?: Reached;
  /** Where it fills, if there is margin for it. */
  fill?: { tick: bigint; price: bigint };
  /** The tick at which it gives up waiting for a price. */
  gaveUp?: bigint;
}

/**
 * Follow an order from `from`, the first tick it may act at, through `to`.
 * `wait` is how many ticks a market order or a reached stop entry waits for a
 * price. What happened before the prices begin is not known: what an event
 * says of its stop, `told`, is taken as given there, and only there.
 */
export function followOrder(req: OrderReq, side: Side, marks: Marks, from: bigint, to: bigint, wait?: number, told?: Reached): Course {
  const res = marks.resolution;
  const start = from > marks.from ? from : marks.from;
  const read = marks.from + BigInt(marks.marks.length) * res;
  let reached = told && told.tick >= from && told.tick < marks.from ? told : undefined;
  let last = lastMark(marks, start);
  for (let t = start; t <= to && t < read; t += res) {
    const price = markAt(marks, t);
    if (price !== undefined) last = { price, at: t };
    const step = last && engineStep(req, side, t, last, reached !== undefined);
    if (step?.does === "fill") return { reached, fill: { tick: t, price: step.price } };
    if (step) {
      reached = { tick: t, price: step.price };
      continue;
    }
    const waits = req.tag === "Open" || req.tag === "Close" || (req.tag === "Stop" && reached !== undefined);
    // A close whose last price is older than those read may have filled at that.
    if (wait === undefined || !waits || (req.tag === "Close" && last === undefined)) continue;
    const deadline = (reached ? reached.tick + res : from) + BigInt(wait) * res;
    if (t >= deadline) return t === deadline ? { reached, gaveUp: t } : { reached };
  }
  return { reached };
}

/**
 * First tick an order may act at. Brackets wait for their position. They act
 * after the market orders of a tick and before its limits, so from that tick
 * on unless a limit opened it. If the order that did is not known, `seen`
 * decides: the first tick at which they are known to have acted.
 */
function actsFrom({ req, activeFrom }: PlacedOrder, res: bigint, opening?: Fill, openingReq?: OrderReq, seen?: bigint): bigint {
  // A position that was opened before the events read was there before the order.
  if (req.tag !== "Brackets" || !opening) return activeFrom;
  const atOnce = openingReq ? openingReq.tag !== "Limit" : seen === opening.tick;
  const first = atOnce ? opening.tick : opening.tick + res;
  return first > activeFrom ? first : activeFrom;
}

/** What is wrong with what an event says, or does not say, of the price that reached a stop. */
function checkReached(course: Course, told: Reached | undefined): string[] {
  const { reached } = course;
  if (reached?.tick === told?.tick && reached?.price === told?.price) return [];
  const at = (r: Reached) => `at tick ${r.tick} (price ${r.price})`;
  if (!told) return [`its stop was reached ${at(reached!)}, but no event says so`];
  return [`an event says that its stop was reached ${at(told)}, but ${reached ? `that was ${at(reached)}` : "no price reached it"}`];
}

/**
 * Check one fill against the engine's rules:
 * - it is where its order fills, and at that price, given the oracle prices
 *   since the order became active: a market order or close at the first price;
 *   a stop entry or stop loss at the first price after the one that reached
 *   it; a limit or take profit at its own price, at the first tick whose price
 *   is there; a stop loss before a take profit; the closes of an account that
 *   ended, and a close in a market without prices for a day, at the last price
 *   there was;
 * - a market order, close or reached stop entry fills within its wait for a
 *   price, and no order fills after it was cancelled or replaced or the
 *   account's time had run out;
 * - it matches its order (market, side, size) or the position it closes;
 * - the fee is the product's, and a close realizes exactly the PnL from entry.
 */
export function checkFill(f: Fill, c: FillContext): FillVerdict {
  const problems: string[] = [];
  const unverified: string[] = [];
  const end = f.closing && f.order === 0;
  const req: OrderReq | "end" | undefined = end ? "end" : c.placed?.req;

  // Fee and realized PnL.
  const fee = fillFee(f.notional, c.feePpm);
  if (f.fee !== fee) problems.push(`fee ${f.fee}, expected ${fee}`);
  if (f.closing) {
    if (!c.opening) unverified.push("the fill that opened this position is outside the events read");
    else {
      const o = c.opening;
      if (o.market !== f.market || o.side !== f.side || o.notional !== f.notional) {
        problems.push("does not match the position it closes (market, side or size)");
      }
      if (o.tick > f.tick) problems.push(`closes a position that opened later (tick ${o.tick})`);
      const pnl = positionPnl(f.side, f.notional, o.price, f.price);
      if (f.realized !== pnl) problems.push(`realized ${f.realized}, expected ${pnl}`);
    }
  } else {
    if (f.realized !== 0n) problems.push(`an opening fill realized ${f.realized}`);
    if (f.position !== f.order) problems.push(`opened position ${f.position}, expected ${f.order}`);
  }
  if (c.cancelledAt !== undefined) problems.push(`filled although the order was cancelled at tick ${c.cancelledAt}`);
  if (c.dropped && f.tick >= c.dropped.from) problems.push(`filled although ${c.dropped.by} had ended it from tick ${c.dropped.from} on`);
  if (!end && c.expiry !== undefined && f.tick >= c.expiry) problems.push(`filled although the account's time had run out at tick ${c.expiry}`);

  if (req === undefined) {
    unverified.push("its order was placed before the events read");
    return { problems, unverified };
  }
  // The order matches the fill.
  if (req !== "end") {
    const tag = req.tag;
    if (isEntry(req) !== !f.closing) problems.push(`a ${tag} order cannot ${f.closing ? "close" : "open"} a position`);
    if (tag === "Open" || tag === "Limit" || tag === "Stop") {
      const v = req.values[0];
      if (v.market !== f.market || v.side !== f.side || v.notional !== f.notional) {
        problems.push("does not match its order (market, side or size)");
      }
    }
    if (tag === "Close" && req.values[0] !== f.position) problems.push("closed another position than its order names");
    if (tag === "Brackets" && req.values[0].position !== f.position) {
      problems.push("closed another position than its brackets name");
    }
  }

  // The last price up to the fill's tick.
  const last = c.marks && lastMark(c.marks, f.tick);
  if (!c.marks || last === undefined) {
    unverified.push(`no oracle price read for tick ${f.tick}`);
    return { problems, unverified };
  }
  const source = last.at === f.tick ? `oracle price ${last.price}` : `no oracle price; the last was ${last.price} at tick ${last.at}`;
  const priced = (expected: bigint) => {
    if (f.price !== expected) problems.push(`price ${f.price}, expected ${expected} (${source})`);
  };
  if (req === "end" || !c.placed) {
    priced(last.price);
    return { problems, unverified };
  }

  // Where its order fills.
  const from = actsFrom(c.placed, c.marks.resolution, c.opening, c.openingReq, c.reached?.tick ?? f.tick);
  if (f.tick < from) {
    problems.push(`filled at tick ${f.tick}, before the order was active (${from})`);
    return { problems, unverified };
  }
  if (from < c.marks.from) unverified.push("earlier ticks were not read");
  const course = followOrder(req, f.side, c.marks, from, f.tick, c.maxFillDelayTicks, c.reached);
  const { fill, gaveUp } = course;
  if (fill && fill.tick < f.tick) problems.push(`it would already have filled at tick ${fill.tick} (oracle price ${lastMark(c.marks, fill.tick)?.price})`);
  else if (fill) priced(fill.price);
  else if (gaveUp !== undefined) problems.push(`filled at tick ${f.tick}, after its wait for a price ended (${gaveUp})`);
  else problems.push(`the order would not fill at tick ${f.tick} (${source})`);
  problems.push(...checkReached(course, c.reached));
  return { problems, unverified };
}

export interface CheckedFill extends Fill {
  tickPrice?: bigint;
  /** The price that reached its stop, before this one filled it. */
  reached?: Reached;
  problems: string[];
  unverified: string[];
}

export interface AccountAudit {
  account: bigint;
  info: AccountInfo;
  /** Opened by one of this deployment's challenge programs. Anyone may open accounts on the venue, on terms of their own. */
  ours: boolean;
  /** The account's opening event was read, so every later event was too. */
  complete: boolean;
  fills: CheckedFill[];
  /** `start + Σ realized − Σ fees`; checked only when `complete`. */
  expectedBalance?: bigint;
  /** Balance stored on chain, at the same point as the events read. */
  balance: bigint;
  /** How the account ended, if it has. */
  ending?: Ending;
  /** Every tick since the opening was judged by the loss limits, with the same result as on chain. */
  limitsReplayed: boolean;
  /** Rules broken. Empty means no fill broke a rule that could be checked. */
  problems: string[];
  /** Checks that could not be made (missing events or prices). */
  unverified: string[];
}

export function fillOf(e: OrbitEvent): Fill | undefined {
  if (e.source !== "venue" || e.event.name !== "OrderFilled") return undefined;
  const d = e.event.data;
  return {
    order: d.order ?? 0,
    position: d.position ?? 0,
    market: d.market ?? 0,
    side: d.side ?? Side.Long,
    notional: d.notional ?? 0n,
    price: d.price ?? 0n,
    tick: d.tick ?? 0n,
    fee: d.fee ?? 0n,
    realized: d.realized ?? 0n,
    closing: d.closing ?? false,
  };
}

/** What an `order_triggered` event says: the price that reached a stop. */
export function reachedOf(e: OrbitEvent): (Reached & { order: number }) | undefined {
  if (e.source !== "venue" || e.event.name !== "OrderTriggered") return undefined;
  const { order, tick, price } = e.event.data;
  return order === undefined || tick === undefined || price === undefined ? undefined : { order, tick, price };
}

/**
 * Every venue event of `account` the RPC still holds, oldest first, using a
 * topic filter (the account is each venue event's second topic). Returns
 * the cursor to continue from, and the ledger up to which none is missing.
 */
export async function accountEvents(
  network: Network,
  deployment: Deployment,
  account: bigint,
  after?: string,
): Promise<{ events: OrbitEvent[]; cursor?: string; ledger: number; oldestLedger: number }> {
  const reader = new EventReader(network, deployment);
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [deployment.contracts.venue.id],
      topics: [["*", nativeToScVal(account, { type: "u64" }).toXDR("base64")]],
    },
  ];
  let start = Math.max(deployment.startLedger ?? 1, 1);
  const events: OrbitEvent[] = [];
  let cursor = after;
  let oldestLedger = 0;
  for (let guard = 0; guard < 1_000; guard++) {
    let page;
    try {
      page = await reader.read(cursor ? { cursor } : { startLedger: start }, 200, filters);
    } catch (e) {
      // A start before the RPC's event window: begin at its oldest ledger instead.
      const m = /ledger range: (\d+) - (\d+)/.exec(String((e as Error).message));
      if (cursor || !m || Number(m[1]) <= start) throw e;
      start = Number(m[1]);
      continue;
    }
    oldestLedger = page.oldestLedger;
    events.push(...page.events.filter((e) => e.source === "venue" && e.event.data.account === account));
    const stuck = page.raw === 0 && page.cursor === cursor;
    cursor = page.cursor;
    if (stuck || isLastPage(page)) break;
  }
  return { events, cursor, ledger: cursor ? ledgerOf(cursor) : 0, oldestLedger };
}

/** Prices of one market over a tick range, from the account's oracle; each with the timestamp it answers for. */
export type RangeReader = (asset: Asset, from: bigint, n: number) => Promise<Array<{ price: bigint; timestamp: bigint } | undefined>>;

export function rangeReader(network: Network, deployment: Deployment, oracle: string): RangeReader | undefined {
  const opts = { ...clientOptions(network), contractId: oracle };
  const archives = [...reflectorAdapters(deployment), ...(deployment.contracts.reflector_adapter?.earlier ?? []).map((e) => e.id)];
  if (archives.includes(oracle)) {
    const c = new adapterGen.Client(opts);
    return async (asset, from, n) =>
      (await readPlain(c.prices_range({ asset: asset as adapterGen.Asset, from, n }))).map((p) => p ?? undefined);
  }
  if (oracle === deployment.contracts.demo_oracle?.id) {
    const c = new demoGen.Client(opts);
    return async (asset, from, n) => {
      const r = (await c.prices_range({ asset, from, n })).result;
      return r.isErr() ? [] : r.unwrap().map((p) => p ?? undefined);
    };
  }
  return undefined;
}

/** Most ticks of each market read before the account's cursor. */
export const MAX_SCAN_TICKS = 2_048;

/** Prices `from..=to` of one asset, keeping only those the engine would use. */
export async function readMarks(read: RangeReader, asset: Asset, from: bigint, to: bigint, res: bigint): Promise<Marks> {
  const marks: Array<bigint | undefined> = [];
  let t = from;
  while (t <= to) {
    const want = Number((to - t) / res + 1n);
    const got = await read(asset, t, Math.min(want, 32));
    if (got.length === 0) break;
    for (const p of got) {
      marks.push(p && p.timestamp === t && p.price >= 1n && p.price <= MAX_PRICE ? p.price : undefined);
      t += res;
    }
  }
  return { from, resolution: res, marks };
}

/** What is public about an account as of one ledger, for {@link auditAccount}. */
export interface AccountRecord {
  account: bigint;
  info: AccountInfo;
  /** As stored on chain. */
  stored: AccountState;
  /** Its venue events, oldest first. */
  events: readonly OrbitEvent[];
  /** Opened by a challenge program of the deployment. */
  ours: boolean;
}

/** {@link auditAccount} for an account on chain. */
export async function verifyAccount(network: Network, deployment: Deployment, account: bigint): Promise<AccountAudit> {
  const { ledger, info, state } = await accountAt(network, deployment.contracts.venue.id, account);
  // The events up to that very ledger, so that both tell of the same point. The
  // node that answers may be a little behind the one that gave the state.
  let { events, cursor, ledger: upTo } = await accountEvents(network, deployment, account);
  for (let i = 0; upTo < ledger; i++) {
    if (i === 15) throw new Error("The RPC does not have the account's latest events yet. Try again in a minute.");
    await new Promise((r) => setTimeout(r, 1_000));
    const more = await accountEvents(network, deployment, account, cursor);
    events = events.concat(more.events);
    ({ cursor, ledger: upTo } = more);
  }
  events = events.filter((e) => e.meta.ledger <= ledger);

  const ours = challengePrograms(deployment).includes(info.manager);
  return auditAccount({ account, info, stored: state, events, ours }, rangeReader(network, deployment, info.oracle));
}

/** An account's terms and its state as stored on chain, and the ledger they are of. */
async function accountAt(network: Network, venueId: string, account: bigint): Promise<{ ledger: number; info: AccountInfo; state: AccountState }> {
  const { ledger, found } = await new LedgerReader(network, venueId).accounts([account]);
  if (found[0]) return { ledger, ...found[0] };
  // There is none, which the contract says in so many words, or nobody wrote to it for so long that the network archived it.
  const venue = new Venue(network, venueId);
  return { ledger, info: await venue.info(account), state: await venue.state(account) };
}

/**
 * Check an account against the engine's rules, from its events and the
 * prices of its oracle:
 * - every order was asked for before the first tick it acts at, and taken
 *   only where there was room for one more;
 * - every fill is where and at what price its order fills, and no pending or
 *   cancelled order should have filled; every entry had the margin for it, and
 *   those cancelled for want of margin had not;
 * - the account ended when a loss limit was first broken or its time ran out,
 *   and not before;
 * - the balance, positions, orders and limits stored on chain are what all
 *   this comes to.
 *
 * `read` reads the prices; without it they are not checked. Two things no
 * event says, so they are not judged: whether its trader asked for a cancel,
 * and why a request that had to queue was refused.
 */
export async function auditAccount(record: AccountRecord, read: RangeReader | undefined): Promise<AccountAudit> {
  const { account, info, stored, events, ours } = record;
  const unverified: string[] = [];
  const problems: string[] = [];
  if (!read) unverified.push(`oracle ${info.oracle} is not one this deployment names; prices were not checked`);
  if (!ours) unverified.push(`opened by ${info.manager}, which is not a challenge program of this deployment`);

  const res = info.resolution;
  // From its opening on every event of the account was read.
  const complete = events.some((e) => e.source === "venue" && e.event.name === "AccountOpened");
  const requests = readRequests(events, info, complete);
  problems.push(...requests.problems);
  unverified.push(...requests.unverified);
  const { placed, dropped } = requests;
  const cancelled = new Map<number, { tick: bigint; reason?: number }>();
  const reached = new Map<number, Reached>();
  const all: Fill[] = [];
  let ending: Ending | undefined;
  for (const e of events) {
    if (e.source !== "venue") continue;
    const d = e.event.data as { order?: number; tick?: bigint; reason?: number; equity?: bigint; breach?: Breach };
    if (e.event.name === "OrderCancelled" && d.order !== undefined && d.tick !== undefined) {
      if (cancelled.has(d.order)) problems.push(`order ${d.order} was cancelled twice`);
      cancelled.set(d.order, { tick: d.tick, reason: d.reason });
    } else if (e.event.name === "AccountHalted" || e.event.name === "AccountExpired") {
      ending = { tick: d.tick ?? 0n, equity: d.equity ?? 0n, breach: d.breach };
    } else {
      const f = fillOf(e);
      if (f) all.push(f);
      const r = reachedOf(e);
      if (r && reached.has(r.order)) problems.push(`order ${r.order}: its stop was reached twice`);
      if (r) reached.set(r.order, { tick: r.tick, price: r.price });
    }
  }

  // Each market's prices, read once: from the earliest tick an order needs
  // (at most MAX_SCAN_TICKS back) to the account's cursor.
  const ticks = [...[...placed.values()].map((p) => p.activeFrom), ...all.map((f) => f.tick)];
  const earliest = ticks.reduce((m, t) => (t < m ? t : m), stored.cursor);
  const floor = stored.cursor - BigInt(MAX_SCAN_TICKS) * res;
  const from = ((earliest > floor ? earliest : floor) / res) * res;
  const used = new Set<number>(all.map((f) => f.market));
  for (const p of placed.values()) if (p.req.tag === "Open" || p.req.tag === "Limit" || p.req.tag === "Stop") used.add(p.req.values[0].market);
  const marks = new Map<number, Marks>();
  if (read) {
    for (const m of used) {
      const asset = info.markets[m]?.asset;
      if (!asset) continue;
      try {
        marks.set(m, await readMarks(read, asset, from, stored.cursor, res));
      } catch {
        unverified.push(`prices of market ${m} could not be read`);
      }
    }
  }

  // Positions as fills describe them: opened (tick) and closed (tick, by which order).
  const openFill = new Map<number, Fill>();
  const closeFill = new Map<number, Fill>();
  for (const f of all) {
    const of = f.closing ? closeFill : openFill;
    if (of.has(f.position)) problems.push(`position ${f.position} was ${f.closing ? "closed" : "opened"} twice`);
    of.set(f.position, f);
  }
  if (complete) {
    for (const f of all) {
      if (f.order !== 0 && !placed.has(f.order)) problems.push(`order ${f.order} filled but was never placed`);
      if (f.closing && !openFill.has(f.position)) problems.push(`position ${f.position} closed but was never opened`);
    }
    for (const id of reached.keys()) if (!placed.has(id)) problems.push(`order ${id}: its stop was reached but it was never placed`);
  }
  // The tick the account's time runs out at, and the last at which its orders act.
  const expiry = expiryTick(stored.touched_at, info.limits.idle_secs, res);
  const acting = (t: bigint) => (expiry !== undefined && t >= expiry ? expiry - res : t);

  const fills: CheckedFill[] = [];
  for (const f of all) {
    const p = placed.get(f.order);
    const open = openFill.get(f.position);
    const m = marks.get(f.market);
    const verdict: FillVerdict = info.markets[f.market]
      ? checkFill(f, {
          marks: m,
          placed: p,
          opening: f.closing ? open : undefined,
          openingReq: open ? placed.get(open.order)?.req : undefined,
          reached: reached.get(f.order),
          feePpm: info.limits.fee_ppm,
          maxFillDelayTicks: info.limits.max_fill_delay_ticks,
          cancelledAt: f.order === 0 ? undefined : cancelled.get(f.order)?.tick,
          dropped: dropped.get(f.order),
          expiry,
        })
      : { problems: [`market ${f.market} does not exist`], unverified: [] };
    fills.push({ ...f, tickPrice: m ? markAt(m, f.tick) : undefined, reached: reached.get(f.order), ...verdict });
  }
  for (const f of fills) {
    problems.push(...f.problems.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
    unverified.push(...f.unverified.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
  }

  // Whether order `a` has its turn before `b` at tick `t`: market orders and
  // stops that were reached before go first, then the other brackets, each by number.
  const before = (a: number, b: number, t: bigint) => {
    const later = (id: number) => placed.get(id)?.req.tag === "Brackets" && (reached.get(id)?.tick ?? t) >= t;
    return later(a) === later(b) ? a < b : later(b);
  };
  // Whether the reason a cancel gives was there, as far as other events tell.
  const groundless = (req: OrderReq, { reason, tick }: { tick: bigint; reason?: number }): string | undefined => {
    const ended = ending?.tick === tick;
    if (reason === CancelReason.Margin && !isEntry(req)) return "for its margin, but it needs none";
    if (reason === CancelReason.Halt && !(ended && ending!.breach !== undefined)) return "because the account halted, but it did not then";
    if (reason === CancelReason.Expired && !(ended && ending!.breach === undefined)) return "because the account expired, but it did not then";
    if (reason !== CancelReason.PositionGone) return undefined;
    const position = req.tag === "Close" ? req.values[0] : req.tag === "Brackets" ? req.values[0].position : undefined;
    const gone = position === undefined ? undefined : (closeFill.get(position) ?? cancelled.get(position));
    return gone?.tick === tick || (position !== undefined && !gone && !complete) ? undefined : "because its position was gone, but that was not then";
  };
  // Orders that never filled: what they came to must be what the prices make of them.
  const filled = new Set(all.map((f) => f.order));
  for (const [id, p] of placed) {
    if (filled.has(id)) continue;
    const { req } = p;
    const c = cancelled.get(id);
    const why = c && groundless(req, c);
    if (why) {
      problems.push(`order ${id}: was cancelled at tick ${c.tick} ${why}`);
      continue;
    }
    let of: { market: number; side: Side };
    let opening: Fill | undefined;
    let last = c ? c.tick : stored.cursor;
    // A cancel, and the end of the account's time, come before the tick's orders; a halt comes after them.
    if (c?.reason === CancelReason.User || c?.reason === CancelReason.Expired) last -= res;
    const end = dropped.get(id);
    if (end && (c ? c.tick > end.from || (c.tick === end.from && c.reason === CancelReason.Halt) : stored.cursor >= end.from)) {
      problems.push(`order ${id}: stood on although ${end.by} had ended it from tick ${end.from} on`);
      continue;
    }
    if (req.tag === "Close" || req.tag === "Brackets") {
      const position = req.tag === "Close" ? req.values[0] : req.values[0].position;
      const closed = closeFill.get(position);
      opening = openFill.get(position);
      if (!opening && !closed) {
        // Its position never opened, or nothing says in which market it is.
        if (complete && reached.has(id)) problems.push(`order ${id}: its stop was reached although its position never opened`);
        continue;
      }
      if (closed && !c) {
        problems.push(`order ${id}: stands although its position closed at tick ${closed.tick}`);
        continue;
      }
      of = (opening ?? closed)!;
      if (c?.reason === CancelReason.PositionGone && !(closed && before(id, closed.order, c.tick))) last -= res;
      if (end && last >= end.from) last = end.from - res;
    } else {
      of = req.values[0];
    }
    last = acting(last);
    const m = marks.get(of.market);
    if (!m) continue;
    const told = reached.get(id);
    const start = actsFrom(p, res, opening, opening && placed.get(opening.order)?.req, told?.tick);
    const never = last < start;
    const read = never || last < m.from + BigInt(m.marks.length) * res;
    // Whether a close has to wait depends on how old the last price is, which may be from before those read.
    const sure = never || (read && start >= m.from && !(req.tag === "Close" && !lastMark(m, last)));
    if (!sure) unverified.push(`order ${id}: not every price it depended on was read`);
    const course = followOrder(req, of.side, m, start, last, info.limits.max_fill_delay_ticks, told);
    const { fill, gaveUp } = course;
    const wrong: string[] = [];
    if (fill && !(c?.reason === CancelReason.Margin && c.tick === fill.tick)) {
      wrong.push(`should have filled at tick ${fill.tick} (oracle price ${lastMark(m, fill.tick)?.price}) but did not`);
    } else if (sure && !fill && c?.reason === CancelReason.Margin) {
      wrong.push(`was cancelled for its margin at tick ${c.tick}, where it would not have filled`);
    }
    if (gaveUp !== undefined && c?.reason !== CancelReason.NoPrice) wrong.push(`should have been cancelled at tick ${gaveUp}: its wait for a price was over`);
    else if (sure && c?.reason === CancelReason.NoPrice && gaveUp !== c.tick) wrong.push(`was cancelled at tick ${c.tick}, but its wait for a price was not over`);
    if (read) wrong.push(...checkReached(course, told));
    problems.push(...wrong.map((w) => `order ${id}: ${w}`));
  }

  // Nothing can have happened after the last tick the account was processed to.
  const latest = [...all, ...(ending ? [ending] : [])].reduce((m, e) => (e.tick > m ? e.tick : m), 0n);
  if (latest > stored.cursor) problems.push(`account: its events go on to tick ${latest}, but it was processed only to ${stored.cursor}`);

  const kept = checkRequests(requests, info, stored, ending, complete);
  problems.push(...kept.problems, ...checkHeld(stored, { placed, reached, cancelled, openFill, closeFill, filled }, res, complete));
  unverified.push(...kept.unverified);

  let expectedBalance: bigint | undefined;
  let limitsReplayed = false;
  if (complete) {
    const margin = checkMargin({ placed, reached, cancelled, fills: all }, info, marks);
    problems.push(...margin.problems);
    if (margin.unread > 0) unverified.push(`the margin of entries was not judged at ${margin.unread} ticks, as earlier prices were not read`);
    expectedBalance = fills.reduce((b, f) => b + f.realized - f.fee, info.limits.start);
    if (expectedBalance !== stored.balance) {
      problems.push(`balance ${stored.balance} on chain, but the fills add up to ${expectedBalance}`);
    }
    // The loss limits, judged again at every tick.
    const until = ending ? ending.tick : stored.cursor;
    const replay = replayLimits(info.limits, all, marks, info.opened_at, until, res);
    const wrong = checkEnding(ending, replay, expiry, stored.cursor);
    if ((ending !== undefined) !== (stored.status !== Status.Active)) wrong.push("its status on chain does not match its events");
    // The venue keeps these three as it goes; at an end they are from before the last closes.
    if (!ending && (replay.floor !== stored.floor || replay.hwm !== stored.hwm || replay.sod !== stored.sod)) {
      wrong.push(`loss limits on chain (floor ${stored.floor}, day's start ${stored.sod}) differ from those that follow from its fills (${replay.floor}, ${replay.sod})`);
    }
    problems.push(...wrong.map((p) => `account: ${p}`));
    limitsReplayed = wrong.length === 0 && replay.unread === 0;
    if (replay.unread > 0) unverified.push(`the loss limits were not judged at ${replay.unread} ticks whose prices were not read`);
  } else {
    unverified.push("the account opened before the oldest event the RPC keeps; the balance and the loss limits were not checked");
  }
  return { account, info, ours, complete, fills, expectedBalance, balance: stored.balance, ending, limitsReplayed, problems, unverified };
}

/** What the positions and orders an account holds on chain have against its events: each must be there by one, and gone by one. */
function checkHeld(
  stored: AccountState,
  by: {
    placed: ReadonlyMap<number, PlacedOrder>;
    reached: ReadonlyMap<number, Reached>;
    cancelled: ReadonlyMap<number, unknown>;
    openFill: ReadonlyMap<number, Fill>;
    closeFill: ReadonlyMap<number, Fill>;
    filled: ReadonlySet<number>;
  },
  res: bigint,
  complete: boolean,
): string[] {
  const wrong: string[] = [];
  const gone = (order: number) => by.filled.has(order) || by.cancelled.has(order);
  for (const p of stored.positions) {
    const f = by.openFill.get(p.id);
    if (by.closeFill.has(p.id)) wrong.push(`position ${p.id}: is still held although it closed`);
    else if (!f && complete) wrong.push(`position ${p.id}: is held but was never opened`);
    else if (f && (f.market !== p.market || f.side !== p.side || f.notional !== p.notional || f.price !== p.entry)) wrong.push(`position ${p.id}: is not held as it was opened`);
  }
  for (const o of stored.orders) {
    const p = by.placed.get(o.id);
    const r = by.reached.get(o.id);
    if (gone(o.id)) wrong.push(`order ${o.id}: still stands although it was filled or cancelled`);
    else if (!p && complete) wrong.push(`order ${o.id}: stands but was never placed`);
    else if (p && (orderKey(p.req) !== orderKey(o.req) || o.triggered !== !!r || o.active_from !== (r ? r.tick + res : p.activeFrom))) wrong.push(`order ${o.id}: does not stand as it was placed`);
  }
  const held = new Set(stored.positions.map((p) => p.id));
  const stands = new Set(stored.orders.map((o) => o.id));
  for (const id of by.openFill.keys()) if (!by.closeFill.has(id) && !held.has(id)) wrong.push(`position ${id}: is gone, but no event says that it closed`);
  for (const id of by.placed.keys()) if (!gone(id) && !stands.has(id)) wrong.push(`order ${id}: is gone, but no event says that it was filled or cancelled`);
  return wrong;
}

export interface ContractCheck {
  name: string;
  id: string;
  /** Hash recorded in the deployment file when it was deployed. */
  expected?: string;
  /** SHA-256 of the WASM the contract runs, read from the chain. */
  onChain?: string;
  matches: boolean;
  /** Functions the contract exports, from its embedded spec. */
  functions: string[];
  error?: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * For each contract in the deployment: the WASM it runs on chain, its hash
 * against the recorded one (a contract without a recorded hash does not
 * match), and the functions it exports.
 */
export async function verifyContracts(network: Network, deployment: Deployment): Promise<ContractCheck[]> {
  const server = rpcServer(network);
  const entries = Object.entries(deployment.contracts).filter(([, c]) => c && typeof c === "object" && "id" in c) as Array<
    [string, { id: string; wasmSha256?: string }]
  >;
  return Promise.all(
    entries.map(async ([name, c]) => {
      try {
        const wasm = await server.getContractWasmByContractId(c.id);
        const onChain = await sha256Hex(new Uint8Array(wasm));
        const functions = contract.Spec.fromWasm(wasm)
          .funcs()
          .map((f) => f.name.toString())
          .sort();
        return { name, id: c.id, expected: c.wasmSha256, onChain, matches: onChain === c.wasmSha256, functions };
      } catch (e) {
        return { name, id: c.id, expected: c.wasmSha256, matches: false, functions: [], error: String((e as Error).message ?? e) };
      }
    }),
  );
}

export interface LinkCheck {
  what: string;
  ok: boolean;
  detail: string;
}

/** A challenge's lifetime payout cap, in token units: start * cap_bps * split_bps / 10^8. */
export function lifetimeCap(p: { limits: { start: bigint }; rules: { cap_bps: number; split_bps: number } }): bigint {
  return (p.limits.start * BigInt(p.rules.cap_bps) * BigInt(p.rules.split_bps)) / 100_000_000n;
}

/**
 * How the contracts point at each other on chain, against the deployment:
 * the program's venue and token, the asset behind the token, each product's
 * oracle, the adapter's feed, and whether the demo oracle is sealed (no
 * admin left).
 */
export async function verifyLinks(network: Network, deployment: Deployment): Promise<LinkCheck[]> {
  const opts = clientOptions(network);
  const c = deployment.contracts;
  const program = new programGen.Client({ ...opts, contractId: c.prop_challenge.id });
  const out: LinkCheck[] = [];
  const venue = await readPlain(program.venue());
  out.push({ what: "prop_challenge runs on the venue", ok: venue === c.venue.id, detail: venue });
  const token = await readPlain(program.token());
  out.push({ what: "prop_challenge pays in the token", ok: token === c.prop_challenge.token, detail: token });
  // A token contract's id follows from the asset's code and issuer, so this
  // needs no trust in the deployment file beyond the name it shows.
  const pay = paymentAsset(deployment);
  out.push({
    what: `the token is ${pay.code}${pay.issuer ? ` issued by ${pay.issuer}` : ""}`,
    ok: token === assetContract(network, pay),
    detail: assetContract(network, pay),
  });
  const known = new Set([c.demo_oracle?.id, c.reflector_adapter?.id].filter(Boolean));
  for (const p of await readPlain(program.products())) {
    out.push({
      what: `product ${p.product.name} is priced by a listed oracle`,
      ok: known.has(p.product.oracle),
      detail: p.product.oracle,
    });
    // The demo series is public: knowing the future must not pay.
    if (p.product.oracle === c.demo_oracle?.id) {
      const cap = lifetimeCap(p.product);
      out.push({
        what: `product ${p.product.name} (public demo prices) pays out less than its fee`,
        ok: cap < p.product.fee,
        detail: `cap ${cap}, fee ${p.product.fee} (token units)`,
      });
    }
  }
  if (c.reflector_adapter) {
    const a = new adapterGen.Client({ ...opts, contractId: c.reflector_adapter.id });
    const source = await readPlain(a.source());
    out.push({ what: "reflector_adapter archives the listed Reflector feed", ok: source === c.reflector_adapter.source, detail: source });
    const head = await readPlain(a.last_timestamp());
    out.push({ what: "reflector_adapter archive head", ok: true, detail: new Date(Number(head) * 1000).toISOString() });
  }
  if (c.demo_oracle) {
    const d = new demoGen.Client({ ...opts, contractId: c.demo_oracle.id });
    const admin = await readPlain(d.admin());
    out.push({ what: "demo_oracle is sealed (no admin left)", ok: admin == null, detail: admin ?? "sealed" });
    const hash = await readPlain(d.series_hash());
    out.push({
      what: "demo_oracle series hash",
      ok: true,
      detail: [...hash].map((b) => b.toString(16).padStart(2, "0")).join(""),
    });
  }
  return out;
}
