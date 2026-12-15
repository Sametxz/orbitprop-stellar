// Check an account's outcome and the deployed contracts from public data
// only: contract WASM on chain, venue events and oracle prices. Anyone can
// run this; it trusts neither the app nor the keeper.

import { contract } from "@stellar/stellar-sdk";
import { Side, type OrderReq } from "@orbitprop/contracts/venue";
import { EventReader, type OrbitEvent } from "./events.js";
import { rpcServer, type Deployment, type Network } from "./net.js";
import { Oracle } from "./oracle.js";
import { positionPnl } from "./pnl.js";
import { Venue } from "./venue.js";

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

export interface FillContext {
  /** Oracle price of the fill's market at the fill's tick; undefined if the oracle has none. */
  tickPrice?: bigint;
  /** The order, when its `order_placed` event was read. */
  placed?: PlacedOrder;
  /** Entry price of the position a closing fill closes, from its opening fill. */
  entry?: bigint;
  feePpm: number;
}

/** `ceil(notional * fee_ppm / 10^6)`, as the core charges it. */
export function fillFee(notional: bigint, feePpm: number): bigint {
  const n = notional * BigInt(feePpm);
  return (n + 999_999n) / 1_000_000n;
}

/** The order's own price, if it fills at one (limit entry or take profit). */
function ownPrice(req: OrderReq | undefined, closing: boolean): bigint | undefined {
  if (!req) return undefined;
  if (!closing && req.tag === "Limit") return req.values[0].price;
  if (closing && req.tag === "Brackets") return req.values[0].take_profit ?? undefined;
  return undefined;
}

/**
 * Problems with one fill (empty: it follows the rules). A fill is at the
 * oracle's tick price, or at its order's own price (limit, take profit) when
 * that is no better for the trader than the tick price; never before its
 * order was active; with the fee the product charges; and a close realizes
 * exactly the PnL from entry to fill price.
 */
export function checkFill(f: Fill, c: FillContext): string[] {
  const problems: string[] = [];
  if (c.tickPrice === undefined) {
    problems.push(`no oracle price for tick ${f.tick}`);
  } else if (f.price !== c.tickPrice) {
    const own = ownPrice(c.placed?.req, f.closing);
    // Buying: opening a long or closing a short. A better price for a buyer is lower.
    const buying = (f.side === Side.Long) !== f.closing;
    if (own === undefined || f.price !== own) {
      problems.push(`price ${f.price} is neither the tick price ${c.tickPrice} nor the order's own price`);
    } else if (buying ? f.price < c.tickPrice : f.price > c.tickPrice) {
      problems.push(`price ${f.price} is better for the trader than the tick price ${c.tickPrice}`);
    }
  }
  if (c.placed && f.tick < c.placed.activeFrom) {
    problems.push(`filled at tick ${f.tick}, before the order was active (${c.placed.activeFrom})`);
  }
  const fee = fillFee(f.notional, c.feePpm);
  if (f.fee !== fee) problems.push(`fee ${f.fee}, expected ${fee}`);
  if (f.closing) {
    if (c.entry === undefined) problems.push("opening fill of this position not found");
    else {
      const pnl = positionPnl(f.side, f.notional, c.entry, f.price);
      if (f.realized !== pnl) problems.push(`realized ${f.realized}, expected ${pnl}`);
    }
  } else if (f.realized !== 0n) {
    problems.push(`an opening fill realized ${f.realized}`);
  }
  return problems;
}

export interface CheckedFill extends Fill {
  tickPrice?: bigint;
  problems: string[];
}

export interface AccountAudit {
  account: bigint;
  /** Every event since the account opened was readable (the RPC keeps events for a limited time). */
  complete: boolean;
  fills: CheckedFill[];
  /** `start + Σ realized − Σ fees`; checked only when `complete`. */
  expectedBalance?: bigint;
  /** Balance stored on chain. */
  balance: bigint;
  /** All problems found; empty means every check passed. */
  problems: string[];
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

/** Read every venue event of `account` the RPC still holds, oldest first. */
export async function accountEvents(
  network: Network,
  deployment: Deployment,
  account: bigint,
): Promise<{ events: OrbitEvent[]; complete: boolean }> {
  const reader = new EventReader(network, deployment);
  const latest = await reader.server.getLatestLedger();
  let page = await reader.read({ startLedger: Math.max(deployment.startLedger ?? 1, 1) }, 200).catch(async () => {
    // The deployment is older than the RPC's event window: start at its oldest ledger.
    const probe = await reader.read({ startLedger: latest.sequence }, 1);
    return reader.read({ startLedger: probe.oldestLedger }, 200);
  });
  const all: OrbitEvent[] = [];
  const mine = (e: OrbitEvent) => e.source === "venue" && e.event.data.account === account;
  const oldest = page.oldestLedger;
  for (;;) {
    all.push(...page.events.filter(mine));
    if (page.events.length === 0) break;
    page = await reader.read({ cursor: page.cursor }, 200);
  }
  const opened = all.some((e) => e.source === "venue" && e.event.name === "AccountOpened");
  return { events: all, complete: opened && (deployment.startLedger ?? 0) >= oldest };
}

/** Check every fill of an account against the oracle and the product's rules. */
export async function verifyAccount(network: Network, deployment: Deployment, account: bigint): Promise<AccountAudit> {
  const venue = new Venue(network, deployment.contracts.venue.id);
  const [info, stored, { events, complete }] = await Promise.all([
    venue.info(account),
    venue.state(account),
    accountEvents(network, deployment, account),
  ]);
  const oracle = new Oracle(network, info.oracle);
  const placed = new Map<number, PlacedOrder>();
  const entries = new Map<number, bigint>();
  const prices = new Map<string, Promise<bigint | undefined>>();
  const priceAt = (market: number, tick: bigint) => {
    const key = `${market}:${tick}`;
    if (!prices.has(key)) prices.set(key, oracle.priceAt(info.markets[market]!.asset, tick));
    return prices.get(key)!;
  };
  const fills: CheckedFill[] = [];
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
    const tickPrice = await priceAt(f.market, f.tick);
    const problems = checkFill(f, {
      tickPrice,
      placed: placed.get(f.order),
      entry: entries.get(f.position),
      feePpm: info.limits.fee_ppm,
    });
    if (!f.closing) entries.set(f.position, f.price);
    fills.push({ ...f, tickPrice, problems });
  }
  const problems = fills.flatMap((f) => f.problems.map((p) => `fill of order ${f.order} at tick ${f.tick}: ${p}`));
  let expectedBalance: bigint | undefined;
  if (complete) {
    expectedBalance = fills.reduce((b, f) => b + f.realized - f.fee, info.limits.start);
    if (expectedBalance !== stored.balance) {
      problems.push(`balance ${stored.balance} on chain, but the fills add up to ${expectedBalance}`);
    }
  }
  return { account, complete, fills, expectedBalance, balance: stored.balance, problems };
}

export interface ContractCheck {
  name: string;
  id: string;
  /** Hash recorded in the deployment file when it was deployed. */
  expected?: string;
  /** SHA-256 of the WASM the contract runs, read from the chain. */
  onChain: string;
  matches: boolean;
  /** Functions the contract exports, from its embedded spec. */
  functions: string[];
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * For each contract in the deployment: the WASM it runs on chain, its hash
 * against the recorded one, and the functions it exports (so anyone can see,
 * for example, that the venue has no admin or upgrade function).
 */
export async function verifyContracts(network: Network, deployment: Deployment): Promise<ContractCheck[]> {
  const server = rpcServer(network);
  const entries = Object.entries(deployment.contracts) as Array<[string, { id: string; wasmSha256?: string }]>;
  return Promise.all(
    entries
      .filter(([, c]) => c?.wasmSha256)
      .map(async ([name, c]) => {
        const wasm = await server.getContractWasmByContractId(c.id);
        const bytes = new Uint8Array(wasm);
        const onChain = await sha256Hex(bytes);
        const spec = contract.Spec.fromWasm(wasm);
        const functions = spec.funcs().map((f) => f.name.toString()).sort();
        return { name, id: c.id, expected: c.wasmSha256, onChain, matches: onChain === c.wasmSha256, functions };
      }),
  );
}
