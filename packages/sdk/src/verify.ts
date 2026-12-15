// Check an account's outcome and the deployed contracts from public data
// only: contract WASM on chain, venue events and oracle prices. Anyone can
// run this; it trusts neither the app nor the keeper. It does trust the RPC
// it reads and the deployment file that names the contracts (see the page).

import { contract, nativeToScVal, rpc } from "@stellar/stellar-sdk";
import * as demoGen from "@orbitprop/contracts/demo-oracle";
import * as adapterGen from "@orbitprop/contracts/reflector-adapter";
import * as programGen from "@orbitprop/contracts/prop-challenge";
import { Side, type AccountInfo, type OrderReq } from "@orbitprop/contracts/venue";
import { EventReader, type OrbitEvent } from "./events.js";
import { clientOptions, rpcServer, type Deployment, type Network } from "./net.js";
import { positionPnl } from "./pnl.js";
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
 * Oracle prices of the fill's market: `marks[i]` is the price at tick
 * `from + i * resolution` (undefined: none). It must reach the fill's tick.
 */
export interface Marks {
  from: bigint;
  resolution: bigint;
  marks: Array<bigint | undefined>;
}

export interface FillContext {
  marks?: Marks;
  /** The order, when its `order_placed` event was read; absent for halt closes (order 0). */
  placed?: PlacedOrder;
  /** The fill that opened the position a closing fill closes. */
  opening?: Fill;
  /** The order that opened that position (for brackets: whether they could act on its first tick). */
  openingReq?: OrderReq;
  feePpm: number;
}

/** Problems with a fill, and checks that could not be made for lack of data. */
export interface FillVerdict {
  problems: string[];
  unverified: string[];
  /**
   * An earlier tick at which the order's own market would have filled it.
   * For an entry that is a problem only if every other market with an open
   * position had a price then (the engine waits otherwise); the caller checks.
   */
  early?: { tick: bigint; problem: string };
}

/** `ceil(notional * fee_ppm / 10^6)`, as the core charges it. */
export function fillFee(notional: bigint, feePpm: number): bigint {
  const n = notional * BigInt(feePpm);
  return (n + 999_999n) / 1_000_000n;
}

/**
 * The price the engine fills an order at, at a tick with price `mark`, or
 * undefined if it does not fill there (`side` is the order's side; for
 * brackets, the position's).
 */
export function engineFill(req: OrderReq | "halt", side: Side, mark: bigint): bigint | undefined {
  const long = side === Side.Long;
  if (req === "halt") return mark;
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

const markAt = (m: Marks, t: bigint): bigint | undefined => {
  if (t < m.from || (t - m.from) % m.resolution !== 0n) return undefined;
  return m.marks[Number((t - m.from) / m.resolution)];
};

/**
 * Check one fill against the engine's rules:
 * - its price is the one the engine fills its order kind at, given the
 *   oracle price at its tick (market, close, stop, stop loss and halt closes
 *   at the tick price; limit and take profit at their own price, only once
 *   the tick price reaches it; a stop loss before a take profit);
 * - no earlier tick since the order became active would have filled it;
 * - it matches its order (market, side, size) or the position it closes;
 * - the fee is the product's, and a close realizes exactly the PnL from entry.
 */
export function checkFill(f: Fill, c: FillContext): FillVerdict {
  const problems: string[] = [];
  const unverified: string[] = [];
  const halt = f.closing && f.order === 0;
  const req: OrderReq | "halt" | undefined = halt ? "halt" : c.placed?.req;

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

  if (req === undefined) {
    unverified.push("its order was placed before the events read");
    return { problems, unverified };
  }
  // The order matches the fill.
  if (req !== "halt") {
    const tag = req.tag;
    if ((tag === "Open" || tag === "Limit" || tag === "Stop") !== !f.closing) {
      problems.push(`a ${tag} order cannot ${f.closing ? "close" : "open"} a position`);
    }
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
  }

  // Price at the fill's tick.
  const mark = c.marks && markAt(c.marks, f.tick);
  if (mark === undefined) {
    unverified.push(`no oracle price read for tick ${f.tick}`);
    return { problems, unverified };
  }
  const expected = engineFill(req, f.side, mark);
  if (expected === undefined) problems.push(`the order would not fill at tick ${f.tick} (oracle price ${mark})`);
  else if (f.price !== expected) problems.push(`price ${f.price}, expected ${expected} (oracle price ${mark})`);

  // No earlier tick would have filled it.
  if (req !== "halt" && c.placed && c.marks) {
    let from = c.placed.activeFrom;
    if (req.tag === "Brackets") {
      // Brackets act from their position's first tick if it opened by a market
      // order (brackets run after market orders), otherwise from the next.
      if (!c.opening) from = f.tick;
      else {
        const sameTick = c.openingReq?.tag === "Open";
        const start = sameTick ? c.opening.tick : c.opening.tick + c.marks.resolution;
        if (start > from) from = start;
      }
    }
    if (from < c.marks.from) unverified.push("earlier ticks were not read");
    for (let t = from > c.marks.from ? from : c.marks.from; t < f.tick; t += c.marks.resolution) {
      const m = markAt(c.marks, t);
      if (m !== undefined && engineFill(req, f.side, m) !== undefined) {
        const problem = `it would already have filled at tick ${t} (oracle price ${m})`;
        problems.push(problem);
        const entry = req.tag === "Open" || req.tag === "Limit" || req.tag === "Stop";
        return { problems, unverified, early: entry ? { tick: t, problem } : undefined };
      }
    }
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
  /** The account's opening event was read, so every later event was too. */
  complete: boolean;
  fills: CheckedFill[];
  /** `start + Σ realized − Σ fees`; checked only when `complete`. */
  expectedBalance?: bigint;
  /** Balance stored on chain, at the same point as the events read. */
  balance: bigint;
  /** Rules broken. Empty means no fill broke a rule that could be checked. */
  problems: string[];
  /** Checks that could not be made (missing events or prices). */
  unverified: string[];
}

function fillOf(e: OrbitEvent): Fill | undefined {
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
    cursor = page.cursor;
    if (page.raw === 0) break;
  }
  return { events, cursor, oldestLedger };
}

/** Prices of one market over a tick range, from the account's oracle. */
type RangeReader = (asset: Asset, from: bigint, n: number) => Promise<Array<bigint | undefined>>;

function rangeReader(network: Network, deployment: Deployment, oracle: string): RangeReader | undefined {
  const opts = { ...clientOptions(network), contractId: oracle };
  if (oracle === deployment.contracts.reflector_adapter?.id) {
    const c = new adapterGen.Client(opts);
    return async (asset, from, n) =>
      (await readPlain(c.prices_range({ asset: asset as adapterGen.Asset, from, n }))).map((p) => p?.price);
  }
  if (oracle === deployment.contracts.demo_oracle?.id) {
    const c = new demoGen.Client(opts);
    return async (asset, from, n) => {
      const r = (await c.prices_range({ asset, from, n })).result;
      return r.isErr() ? [] : r.unwrap().map((p) => p?.price);
    };
  }
  return undefined;
}

/** Most ticks read before a fill to check that it did not come late. */
const MAX_SCAN_TICKS = 2_048;

async function readMarks(read: RangeReader, asset: Asset, from: bigint, to: bigint, res: bigint): Promise<Marks> {
  const marks: Array<bigint | undefined> = [];
  let t = from;
  while (t <= to) {
    const want = Number((to - t) / res + 1n);
    const got = await read(asset, t, Math.min(want, 32));
    if (got.length === 0) break;
    marks.push(...got);
    t += BigInt(got.length) * res;
  }
  return { from, resolution: res, marks };
}

/**
 * An entry that its own market would have filled earlier is still fine if
 * another market with an open position had no price at that tick: the
 * engine needs every open position priced to test margin, so it waits.
 */
async function confirmEarly(
  verdict: FillVerdict,
  early: { tick: bigint; problem: string },
  f: Fill,
  earlier: Fill[],
  info: AccountInfo,
  read: RangeReader,
): Promise<FillVerdict> {
  // Positions possibly open at that tick: opened at or before it, not closed before it.
  const open = new Map<number, Fill>();
  for (const x of earlier) {
    if (x.tick > early.tick) break;
    if (x.closing) {
      if (x.tick < early.tick) open.delete(x.position);
    } else open.set(x.position, x);
  }
  const markets = new Set([...open.values()].map((x) => x.market).filter((m) => m !== f.market));
  for (const m of markets) {
    const asset = info.markets[m]?.asset;
    const price = asset ? (await read(asset, early.tick, 1))[0] : undefined;
    if (price === undefined) {
      return {
        problems: verdict.problems.filter((p) => p !== early.problem),
        unverified: [
          ...verdict.unverified,
          `its market traded through the order at tick ${early.tick}, but market ${m} had no price then, so the engine waited`,
        ],
      };
    }
  }
  return verdict;
}

/**
 * Check every fill of an account against the oracle and the engine's rules,
 * and reconcile the balance stored on chain with the fills.
 */
export async function verifyAccount(network: Network, deployment: Deployment, account: bigint): Promise<AccountAudit> {
  const venue = new Venue(network, deployment.contracts.venue.id);
  const info = await venue.info(account);
  // Events and the stored state must describe the same point: read the
  // events, the state, then any newer events; retry if an advance landed between.
  let { events, cursor } = await accountEvents(network, deployment, account);
  let stored = await venue.state(account);
  for (let i = 0; i < 3; i++) {
    const more = await accountEvents(network, deployment, account, cursor);
    if (more.events.length === 0) break;
    events = events.concat(more.events);
    cursor = more.cursor;
    stored = await venue.state(account);
  }

  const unverified: string[] = [];
  const problems: string[] = [];
  const read = rangeReader(network, deployment, info.oracle);
  if (!read) unverified.push(`oracle ${info.oracle} is not one this deployment names; prices were not checked`);
  if (info.manager !== deployment.contracts.prop_challenge.id) {
    unverified.push(`opened by ${info.manager}, not by this deployment's prop_challenge`);
  }

  const placed = new Map<number, PlacedOrder>();
  const opening = new Map<number, Fill>();
  const fills: CheckedFill[] = [];
  const res = info.resolution;
  for (const e of events) {
    if (e.source !== "venue") continue;
    if (e.event.name === "OrderPlaced") {
      const d = e.event.data;
      if (d.order !== undefined && d.req && d.active_from !== undefined) {
        placed.set(d.order, { req: d.req, activeFrom: d.active_from });
      }
      continue;
    }
    const f = fillOf(e);
    if (!f) continue;
    const p = placed.get(f.order);
    const asset = info.markets[f.market]?.asset;
    let marks: Marks | undefined;
    if (read && asset) {
      const first = p && p.activeFrom < f.tick ? p.activeFrom : f.tick;
      const from = f.tick - first > BigInt(MAX_SCAN_TICKS) * res ? f.tick - BigInt(MAX_SCAN_TICKS) * res : first;
      try {
        marks = await readMarks(read, asset, from, f.tick, res);
      } catch {
        marks = undefined;
      }
    }
    const open = opening.get(f.position);
    let verdict: FillVerdict = asset
      ? checkFill(f, {
          marks,
          placed: p,
          opening: open,
          openingReq: open ? placed.get(open.order)?.req : undefined,
          feePpm: info.limits.fee_ppm,
        })
      : { problems: [`market ${f.market} does not exist`], unverified: [] };
    if (verdict.early && read) verdict = await confirmEarly(verdict, verdict.early, f, fills, info, read);
    if (!f.closing) opening.set(f.position, f);
    const tickPrice = marks ? markAt(marks, f.tick) : undefined;
    fills.push({ ...f, tickPrice, ...verdict });
  }
  for (const f of fills) {
    problems.push(...f.problems.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
    unverified.push(...f.unverified.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
  }
  const complete = events.some((e) => e.source === "venue" && e.event.name === "AccountOpened");
  let expectedBalance: bigint | undefined;
  if (complete) {
    expectedBalance = fills.reduce((b, f) => b + f.realized - f.fee, info.limits.start);
    if (expectedBalance !== stored.balance) {
      problems.push(`balance ${stored.balance} on chain, but the fills add up to ${expectedBalance}`);
    }
  } else {
    unverified.push("the account opened before the oldest event the RPC keeps; the balance was not reconciled");
  }
  return { account, info, complete, fills, expectedBalance, balance: stored.balance, problems, unverified };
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

/**
 * How the contracts point at each other on chain, against the deployment:
 * the program's venue and token, each product's oracle, the adapter's feed,
 * and whether the demo oracle is sealed (no admin left).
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
  const known = new Set([c.demo_oracle?.id, c.reflector_adapter?.id].filter(Boolean));
  for (const p of await readPlain(program.products())) {
    out.push({
      what: `product ${p.product.name} is priced by a listed oracle`,
      ok: known.has(p.product.oracle),
      detail: p.product.oracle,
    });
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
