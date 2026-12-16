// Check an account's outcome and the deployed contracts from public data
// only: contract WASM on chain, venue events and oracle prices. Anyone can
// run this; it trusts neither the app nor the keeper. It does trust the RPC
// it reads and the deployment file that names the contracts (see the page).

import { contract, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import * as demoGen from "@orbitprop/contracts/demo-oracle";
import * as adapterGen from "@orbitprop/contracts/reflector-adapter";
import * as programGen from "@orbitprop/contracts/prop-challenge";
import { CancelReason, Side, Status, type AccountInfo, type AccountState, type Breach, type OrderReq } from "@orbitprop/contracts/venue";
import { EventReader, isLastPage, type OrbitEvent } from "./events.js";
import { challengePrograms, clientOptions, reflectorAdapters, rpcServer, type Deployment, type Network } from "./net.js";
import { assetContract, paymentAsset } from "./payment.js";
import { positionPnl } from "./pnl.js";
import { checkEnding, expiryTick, replayLimits, type Ending } from "./replay.js";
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

export interface FillContext {
  /** Prices of the fill's market; must reach the fill's tick. */
  marks?: Marks;
  /** The order, when its `order_placed` event was read; absent for the closes of an account that ended (order 0). */
  placed?: PlacedOrder;
  /** The fill that opened the position a closing fill closes. */
  opening?: Fill;
  /** The order that opened that position (for brackets: whether they could act on its first tick). */
  openingReq?: OrderReq;
  feePpm: number;
  /** How many ticks a market order or close waits for a price before it is cancelled. */
  maxFillDelayTicks?: number;
  /** Tick of an `order_cancelled` event for this order, if one was read. */
  cancelledAt?: bigint;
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

/**
 * The price the engine fills an order at, at tick `t`, or undefined if it does
 * not fill there. `last` is the last price of its market up to `t`. `side` is
 * the order's side; for brackets and closes, the position's. "end" stands for
 * the closes of an account that halts or expires.
 */
export function engineFill(req: OrderReq | "end", side: Side, t: bigint, last: LastMark): bigint | undefined {
  const long = side === Side.Long;
  const mark = last.price;
  if (req === "end") return mark;
  if (last.at !== t) return req.tag === "Close" && t - last.at >= STALE_SECS ? mark : undefined;
  switch (req.tag) {
    case "Open":
    case "Close":
      return mark;
    case "Limit": {
      const px = req.values[0].price;
      return (long && mark <= px) || (!long && mark >= px) ? px : undefined;
    }
    case "Stop": {
      const px = req.values[0].price;
      return (long && mark >= px) || (!long && mark <= px) ? mark : undefined;
    }
    case "Brackets": {
      const { stop_loss: sl, take_profit: tp } = req.values[0];
      if (sl != null && ((long && mark <= sl) || (!long && mark >= sl))) return mark;
      if (tp != null && ((long && mark >= tp) || (!long && mark <= tp))) return tp;
      return undefined;
    }
  }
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

const isEntry = (req: OrderReq) => req.tag === "Open" || req.tag === "Limit" || req.tag === "Stop";

/**
 * The first tick in `from..=to` at which the engine would fill `req`, or
 * undefined. Ticks before the prices read are skipped (`fromRead` tells).
 */
export function firstTrigger(req: OrderReq, side: Side, marks: Marks, from: bigint, to: bigint): { tick?: bigint; fromRead: boolean } {
  const start = from > marks.from ? from : marks.from;
  const fromRead = from >= marks.from;
  for (let t = start; t <= to; t += marks.resolution) {
    const last = lastMark(marks, t);
    if (last && engineFill(req, side, t, last) !== undefined) return { tick: t, fromRead };
  }
  return { fromRead };
}

/** First tick brackets may act on: their position's first tick if a market order opened it (brackets run after market orders), otherwise the next. */
function bracketsFrom(activeFrom: bigint, opening: Fill, openingReq: OrderReq | undefined, res: bigint): bigint {
  const start = openingReq?.tag === "Open" ? opening.tick : opening.tick + res;
  return start > activeFrom ? start : activeFrom;
}

/**
 * Check one fill against the engine's rules:
 * - its price is the one the engine fills its order kind at, given the
 *   oracle price at its tick (market, close, stop and stop loss at the tick
 *   price; limit and take profit at their own price, only once the tick price
 *   reaches it; a stop loss before a take profit; the closes of an account
 *   that ended, and a close in a market without prices for a day, at the last
 *   price there was);
 * - no earlier tick since the order became active would have filled it;
 * - a market order or close fills within its wait for a price, and no
 *   order fills after it was cancelled or the account's time had run out;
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
      const pnl = positionPnl(f.side, f.notional, o.price, f.price);
      if (f.realized !== pnl) problems.push(`realized ${f.realized}, expected ${pnl}`);
    }
  } else {
    if (f.realized !== 0n) problems.push(`an opening fill realized ${f.realized}`);
    if (f.position !== f.order) problems.push(`opened position ${f.position}, expected ${f.order}`);
  }
  if (c.cancelledAt !== undefined) problems.push(`filled although the order was cancelled at tick ${c.cancelledAt}`);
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
    if (c.placed && f.tick < c.placed.activeFrom) {
      problems.push(`filled at tick ${f.tick}, before the order was active (${c.placed.activeFrom})`);
    }
    if ((tag === "Open" || tag === "Close") && c.placed && c.maxFillDelayTicks !== undefined && c.marks) {
      const deadline = c.placed.activeFrom + BigInt(c.maxFillDelayTicks) * c.marks.resolution;
      if (f.tick > deadline) problems.push(`filled at tick ${f.tick}, after its wait for a price ended (${deadline})`);
    }
  }

  // Price at the fill's tick, or the last one before it.
  const last = c.marks && lastMark(c.marks, f.tick);
  if (last === undefined) {
    unverified.push(`no oracle price read for tick ${f.tick}`);
    return { problems, unverified };
  }
  const source = last.at === f.tick ? `oracle price ${last.price}` : `no oracle price; the last was ${last.price} at tick ${last.at}`;
  const expected = engineFill(req, f.side, f.tick, last);
  if (expected === undefined) problems.push(`the order would not fill at tick ${f.tick} (${source})`);
  else if (f.price !== expected) problems.push(`price ${f.price}, expected ${expected} (${source})`);

  // No earlier tick would have filled it.
  if (req !== "end" && c.placed && c.marks) {
    let from = c.placed.activeFrom;
    if (req.tag === "Brackets") {
      if (!c.opening) from = f.tick;
      else from = bracketsFrom(from, c.opening, c.openingReq, c.marks.resolution);
    }
    const r = firstTrigger(req, f.side, c.marks, from, f.tick - c.marks.resolution);
    if (!r.fromRead) unverified.push("earlier ticks were not read");
    if (r.tick !== undefined) problems.push(`it would already have filled at tick ${r.tick} (oracle price ${lastMark(c.marks, r.tick)?.price})`);
  }
  return { problems, unverified };
}

export interface CheckedFill extends Fill {
  tickPrice?: bigint;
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

/**
 * Every venue event of `account` the RPC still holds, oldest first, using a
 * topic filter (the account is each venue event's second topic). Returns
 * the cursor to continue from.
 */
export async function accountEvents(
  network: Network,
  deployment: Deployment,
  account: bigint,
  after?: string,
): Promise<{ events: OrbitEvent[]; cursor?: string; oldestLedger: number }> {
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
  return { events, cursor, oldestLedger };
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

/** What is public about an account, for {@link auditAccount}. */
export interface AccountRecord {
  account: bigint;
  info: AccountInfo;
  /** As stored on chain. */
  stored: AccountState;
  /** Its venue events, oldest first. */
  events: readonly OrbitEvent[];
  /** The stored state and the events are of the same point. */
  settled: boolean;
  /** Opened by a challenge program of the deployment. */
  ours: boolean;
}

/** {@link auditAccount} for an account on chain. */
export async function verifyAccount(network: Network, deployment: Deployment, account: bigint): Promise<AccountAudit> {
  const venue = new Venue(network, deployment.contracts.venue.id);
  const info = await venue.info(account);
  // Events and the stored state must describe the same point: read the
  // events, the state, then any newer events; retry if an advance landed between.
  let { events, cursor } = await accountEvents(network, deployment, account);
  let stored = await venue.state(account);
  let settled = false;
  for (let i = 0; i < 3 && !settled; i++) {
    const more = await accountEvents(network, deployment, account, cursor);
    if (more.events.length === 0) settled = true;
    else {
      events = events.concat(more.events);
      cursor = more.cursor;
      stored = await venue.state(account);
    }
  }

  const ours = challengePrograms(deployment).includes(info.manager);
  return auditAccount({ account, info, stored, events, settled, ours }, rangeReader(network, deployment, info.oracle));
}

/**
 * Check every fill of an account against the oracle and the engine's
 * rules, check that no pending or cancelled order should have filled,
 * reconcile the balance stored on chain with the fills, and replay the loss
 * limits: the account must have ended when they were first broken or its time
 * ran out, and not before. `read` reads the prices of the account's oracle;
 * without it they are not checked.
 */
export async function auditAccount(record: AccountRecord, read: RangeReader | undefined): Promise<AccountAudit> {
  const { account, info, stored, events, settled, ours } = record;
  const unverified: string[] = [];
  const problems: string[] = [];
  if (!settled) unverified.push("the account kept changing while it was read; read it again for an exact balance check");
  if (!read) unverified.push(`oracle ${info.oracle} is not one this deployment names; prices were not checked`);
  if (!ours) unverified.push(`opened by ${info.manager}, which is not a challenge program of this deployment`);

  const res = info.resolution;
  const placed = new Map<number, PlacedOrder>();
  const cancelled = new Map<number, { tick: bigint; reason?: number }>();
  const all: Fill[] = [];
  let ending: Ending | undefined;
  for (const e of events) {
    if (e.source !== "venue") continue;
    const d = e.event.data as { order?: number; req?: OrderReq; active_from?: bigint; tick?: bigint; reason?: number; equity?: bigint; breach?: Breach };
    if (e.event.name === "OrderPlaced" && d.order !== undefined && d.req && d.active_from !== undefined) {
      placed.set(d.order, { req: d.req, activeFrom: d.active_from });
    } else if (e.event.name === "OrderCancelled" && d.order !== undefined && d.tick !== undefined) {
      cancelled.set(d.order, { tick: d.tick, reason: d.reason });
    } else if (e.event.name === "AccountHalted" || e.event.name === "AccountExpired") {
      ending = { tick: d.tick ?? 0n, equity: d.equity ?? 0n, breach: d.breach };
    } else {
      const f = fillOf(e);
      if (f) all.push(f);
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
  for (const f of all) (f.closing ? closeFill : openFill).set(f.position, f);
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
          feePpm: info.limits.fee_ppm,
          maxFillDelayTicks: info.limits.max_fill_delay_ticks,
          cancelledAt: f.order === 0 ? undefined : cancelled.get(f.order)?.tick,
          expiry,
        })
      : { problems: [`market ${f.market} does not exist`], unverified: [] };
    fills.push({ ...f, tickPrice: m ? markAt(m, f.tick) : undefined, ...verdict });
  }
  for (const f of fills) {
    problems.push(...f.problems.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
    unverified.push(...f.unverified.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
  }

  // Orders that never filled: none may have met its trigger while it stood.
  const filled = new Set(all.map((f) => f.order));
  for (const [id, p] of placed) {
    if (filled.has(id)) continue;
    const c = cancelled.get(id);
    // A halt cancels after the tick's orders ran; other cancels take effect at their tick.
    const end = acting(c ? (c.reason === CancelReason.Halt ? c.tick : c.tick - res) : stored.cursor);
    let market: number;
    let side: Side;
    let start = p.activeFrom;
    if (p.req.tag === "Open" || p.req.tag === "Limit" || p.req.tag === "Stop") {
      market = p.req.values[0].market;
      side = p.req.values[0].side;
    } else {
      const position = p.req.tag === "Close" ? p.req.values[0] : p.req.values[0].position;
      const o = openFill.get(position);
      if (!o) continue; // its position never opened (or opened before the events read)
      market = o.market;
      side = o.side;
      if (p.req.tag === "Brackets") start = bracketsFrom(start, o, placed.get(o.order)?.req, res);
      // The position closed by another order: market closes run before brackets, halts after.
      const closed = closeFill.get(position);
      if (closed) {
        const until = acting(closed.order === 0 ? closed.tick : closed.tick - res);
        if (until < end) {
          const r = firstTrigger(p.req, side, marks.get(market) ?? { from: 0n, resolution: res, marks: [] }, start, until);
          if (r.tick !== undefined) problems.push(`order ${id} should have filled at tick ${r.tick} but did not`);
          continue;
        }
      }
    }
    const m = marks.get(market);
    if (!m) continue;
    // A market order or close that met no price is cancelled at its deadline (NoPrice); that is expected.
    const r = firstTrigger(p.req, side, m, start, end);
    if (!r.fromRead) unverified.push(`order ${id}: ticks before the prices read were not checked`);
    if (r.tick !== undefined) problems.push(`order ${id} should have filled at tick ${r.tick} (oracle price ${lastMark(m, r.tick)?.price}) but did not`);
  }

  // Nothing can have happened after the last tick the account was processed to.
  const latest = [...all, ...(ending ? [ending] : [])].reduce((m, e) => (e.tick > m ? e.tick : m), 0n);
  if (settled && latest > stored.cursor) problems.push(`account: its events go on to tick ${latest}, but it was processed only to ${stored.cursor}`);

  const complete = events.some((e) => e.source === "venue" && e.event.name === "AccountOpened");
  let expectedBalance: bigint | undefined;
  let limitsReplayed = false;
  if (complete) {
    expectedBalance = fills.reduce((b, f) => b + f.realized - f.fee, info.limits.start);
    if (settled && expectedBalance !== stored.balance) {
      problems.push(`balance ${stored.balance} on chain, but the fills add up to ${expectedBalance}`);
    }
    // The loss limits, judged again at every tick.
    const until = ending ? ending.tick : stored.cursor;
    const replay = replayLimits(info.limits, all, marks, info.opened_at, until, res);
    if (settled) {
      const wrong = checkEnding(ending, replay, expiry, stored.cursor);
      if ((ending !== undefined) !== (stored.status !== Status.Active)) wrong.push("its status on chain does not match its events");
      // The venue keeps these three as it goes; at an end they are from before the last closes.
      if (!ending && (replay.floor !== stored.floor || replay.hwm !== stored.hwm || replay.sod !== stored.sod)) {
        wrong.push(`loss limits on chain (floor ${stored.floor}, day's start ${stored.sod}) differ from those that follow from its fills (${replay.floor}, ${replay.sod})`);
      }
      // Its time may not be counted from before an order it took.
      const lastOrder = [...placed.values()].reduce((m, p) => (p.activeFrom > m ? p.activeFrom : m), 0n);
      if (stored.touched_at < lastOrder - res) wrong.push(`its trader counts as last active at ${stored.touched_at}, before its last order`);
      problems.push(...wrong.map((p) => `account: ${p}`));
      limitsReplayed = wrong.length === 0 && replay.unread === 0;
    }
    if (replay.unread > 0) unverified.push(`the loss limits were not judged at ${replay.unread} ticks whose prices were not read`);
  } else {
    unverified.push("the account opened before the oldest event the RPC keeps; the balance and the loss limits were not checked");
  }
  return { account, info, ours, complete, fills, expectedBalance, balance: stored.balance, ending, limitsReplayed, problems, unverified };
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
