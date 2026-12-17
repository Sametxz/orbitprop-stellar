import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Side, Status, auditAccount, type AccountRecord, type IntentReq, type OrbitEvent, type OrderReq, type RangeReader } from "../src/index.js";

// Accounts as the Rust engine ran them (crates/orbit-core/examples/accounts.rs):
// the check must find nothing wrong with them, and must find what is changed.

type Json = number | string | boolean | null | Json[];
interface Run {
  limits: Record<"start" | "daily_bps" | "trail_bps" | "fee_ppm" | "max_positions" | "max_fill_delay_ticks" | "idle_secs", number>;
  leverage: number[];
  resolution: number;
  opened_at: number;
  first: number;
  prices: Array<Array<number | null>>;
  events: Json[][];
  state: Record<"status" | "balance" | "hwm" | "floor" | "sod" | "cursor" | "touched_at" | "next_id", number> & Record<"positions" | "orders" | "intents", Json[][]>;
}

const FILE = process.env.ORBIT_ACCOUNTS ?? new URL("../../test/accounts.jsonl", import.meta.url);
const runs = readFileSync(FILE, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Run);

const big = (v: Json | undefined) => BigInt(v as number);
const entry = ([tag, market, side, notional, price]: Json[]) =>
  ({ tag, values: [{ market, side, notional: big(notional), ...(price === undefined ? {} : { price: big(price) }) }] }) as unknown as OrderReq;
const request = (r: Json[]): OrderReq => {
  if (r[0] === "Close") return { tag: "Close", values: [r[1] as number] };
  if (r[0] !== "Brackets") return entry(r);
  const [, position, sl, tp] = r;
  return { tag: "Brackets", values: [{ position: position as number, stop_loss: sl === null ? undefined : big(sl), take_profit: tp === null ? undefined : big(tp) }] } as OrderReq;
};
const intent = (r: Json[]): IntentReq => (r[0] === "Cancel" ? { tag: "Cancel", values: [r[1] as number] } : { tag: "Place", values: [request(r)] });

function event([name, ...d]: Json[]): OrbitEvent {
  // Only of requests is it checked when their event was written.
  const of = (event: string, data: object, closedAt: Json = 1) =>
    ({ source: "venue", event: { name: event, data: { account: 1n, ...data } }, meta: { id: "", ledger: 1, closedAt, txHash: "" } }) as unknown as OrbitEvent;
  switch (name) {
    case "placed":
      return of("OrderPlaced", { order: d[0], req: request(d[1] as Json[]), active_from: big(d[2]) }, d[3]);
    case "queued":
      return of("IntentQueued", { at: big(d[0]), active_from: big(d[1]), req: intent(d[2] as Json[]) }, d[0]);
    case "rejected":
      return of("IntentRejected", { at: big(d[0]), error: 1 });
    case "filled":
      return of("OrderFilled", {
        order: d[0], position: d[1], market: d[2], side: d[3], notional: big(d[4]), price: big(d[5]), tick: big(d[6]), fee: big(d[7]), realized: big(d[8]), closing: d[9],
      });
    case "triggered":
      return of("OrderTriggered", { order: d[0], price: big(d[1]), tick: big(d[2]) });
    case "cancelled":
      return of("OrderCancelled", { order: d[0], reason: d[1], tick: big(d[2]) });
    case "halted":
      return of("AccountHalted", { tick: big(d[0]), equity: big(d[1]), breach: d[2] });
    case "expired":
      return of("AccountExpired", { tick: big(d[0]), equity: big(d[1]) });
    default:
      return of("AccountOpened", {});
  }
}

function recordOf(r: Run): AccountRecord {
  const { idle_secs, start, ...limits } = r.limits;
  const { status, next_id, positions, orders, intents, ...state } = r.state;
  return {
    account: 1n,
    info: {
      owner: "G", manager: "C", oracle: "C",
      markets: r.prices.map((_, m) => ({ asset: { tag: "Other", values: [String(m)] }, leverage: r.leverage[m] })),
      limits: { ...limits, start: BigInt(start), idle_secs: BigInt(idle_secs) },
      finality_lag: 0n, resolution: BigInt(r.resolution), opened_at: BigInt(r.opened_at),
    } as AccountRecord["info"],
    stored: {
      status,
      next_id,
      positions: positions.map(([id, market, side, notional, entry]) => ({ id, market, side, notional: big(notional), entry: big(entry) })),
      orders: orders.map(([id, req, active_from, triggered]) => ({ id, req: request(req as Json[]), active_from: big(active_from), triggered })),
      intents: intents.map(([at, req]) => ({ at: big(at), req: intent(req as Json[]) })),
      ...Object.fromEntries(Object.entries(state).map(([k, v]) => [k, BigInt(v)])),
    } as unknown as AccountRecord["stored"],
    events: [event(["opened"]), ...r.events.map(event)],
    ours: true,
  };
}

const reader = (r: Run): RangeReader => async (asset, from, n) => {
  const series = r.prices[Number(asset.values[0])]!;
  return Array.from({ length: n }, (_, i) => {
    const timestamp = from + BigInt(i * r.resolution);
    const price = series[(Number(timestamp) - r.first) / r.resolution];
    return price === null || price === undefined ? undefined : { price: BigInt(price), timestamp };
  });
};

const audit = (r: Run, shown: Run = r) => auditAccount(recordOf(shown), reader(r));
const copy = (r: Run): Run => structuredClone(r);
const filled = (r: Run) => r.events.filter((e) => e[0] === "filled");

test("the runs cover what can happen to an account", () => {
  const all = runs.flatMap((r) => r.events);
  const some = (f: (e: Json[]) => boolean) => all.some(f);
  for (const name of ["placed", "filled", "triggered", "cancelled", "halted", "expired"]) assert.ok(some((e) => e[0] === name), name);
  for (const tag of ["Open", "Limit", "Stop", "Close", "Brackets"]) {
    const orders = new Set(runs.flatMap((r, i) => r.events.filter((e) => e[0] === "placed" && (e[2] as Json[])[0] === tag).map((e) => `${i}:${e[1]}`)));
    assert.ok(runs.some((r, i) => filled(r).some((e) => orders.has(`${i}:${e[1]}`))), `no ${tag} filled`);
  }
  for (const reason of [0, 1, 2, 3, 4, 5]) assert.ok(some((e) => e[0] === "cancelled" && e[2] === reason), `no cancel for reason ${reason}`);
  for (const breach of [0, 1]) assert.ok(some((e) => e[0] === "halted" && e[3] === breach), `no breach ${breach}`);
});

test("nothing is wrong with what the engine did", async () => {
  for (const [i, r] of runs.entries()) {
    const a = await audit(r);
    assert.deepEqual([a.problems, a.unverified, a.limitsReplayed], [[], [], true], `account ${i + 1}`);
  }
});

/** Change every run `change` applies to; each change must be noticed, with a message like `re`. */
async function noticed(change: (r: Run) => boolean, re: RegExp) {
  let n = 0;
  for (const [i, r] of runs.entries()) {
    const shown = copy(r);
    if (!change(shown)) continue;
    n++;
    const { problems } = await audit(r, shown);
    assert.ok(problems.some((p) => re.test(p)), `account ${i + 1}: ${JSON.stringify(problems)}`);
  }
  assert.ok(n > 2, `changed only ${n}`);
}

test("a price that is off by the least amount is noticed, on every fill", async () => {
  for (const by of [-1, 1]) {
    for (const nth of [0, 1, 2, -1]) {
      await noticed((r) => {
        const f = filled(r).at(nth);
        if (f) f[6] = (f[6] as number) + by;
        return f !== undefined;
      }, /price \d+, expected \d+|would not fill/);
    }
  }
});

test("a fill that is one tick late is noticed", async () => {
  await noticed((r) => {
    const f = filled(r).find((e) => e[1] !== 0);
    if (f) f[7] = (f[7] as number) + r.resolution;
    return f !== undefined;
  }, /already have filled at tick|would not fill|wait for a price ended|time had run out|price \d+, expected|processed only to/);
});

test("a fill that is kept quiet is noticed", async () => {
  await noticed((r) => {
    const f = filled(r).filter((e) => e[10] === false).at(-1);
    if (!f) return false;
    r.events = r.events.filter((e) => e[0] !== "filled" || e[2] !== f[2]);
    return true;
  }, /should have filled at tick/);
});

/** The orders whose stop was reached and that then filled, as [event that says so, fill]. */
const stops = (r: Run) =>
  r.events.filter((e) => e[0] === "triggered").flatMap((e) => filled(r).filter((f) => f[1] === e[1]).map((f) => [e, f] as const));

test("a stop that fills at the price that reached it is noticed", async () => {
  await noticed((r) => {
    const s = stops(r)[0];
    if (!s) return false;
    const [was, f] = s;
    [f[6], f[7]] = [was[2]!, was[3]!];
    return true;
  }, /would not fill at tick/);
});

test("what an event says of the price that reached a stop is checked", async () => {
  const change = (how: (r: Run, e: Json[]) => void, re: RegExp) =>
    noticed((r) => {
      const e = r.events.find((x) => x[0] === "triggered");
      if (e) how(r, e);
      return e !== undefined;
    }, re);
  for (const by of [-1, 1]) {
    await change((_, e) => (e[2] = (e[2] as number) + by), /says that its stop was reached at tick \d+ \(price \d+\), but that was at tick/);
    await change((r, e) => (e[3] = (e[3] as number) + by * r.resolution), /says that its stop was reached at tick|would not fill|already have filled/);
  }
  await change((r, e) => (r.events = r.events.filter((x) => x !== e)), /was reached at tick \d+ \(price \d+\), but no event says so/);
  await change((r, e) => r.events.push([...e]), /its stop was reached twice/);
  await change((_, e) => (e[1] = 9_999), /its stop was reached but it was never placed/);
});

test("an order that is said to have been reached by a price, but was not, is noticed", async () => {
  for (const tag of ["Open", "Limit", "Close", "Brackets", "Stop"]) {
    await noticed((r) => {
      const told = new Set(r.events.filter((e) => e[0] === "triggered").map((e) => e[1]));
      const p = r.events.find((e) => e[0] === "placed" && (e[2] as Json[])[0] === tag && !told.has(e[1]!) && (tag !== "Brackets" || filled(r).some((f) => f[2] === (e[2] as Json[])[1])));
      if (!p) return false;
      r.events.push(["triggered", p[1]!, 1, p[3]!]);
      return true;
    }, /says that its stop was reached at tick \d+ \(price 1\), but (no price reached it|that was)/);
  }
});

test("a cancel that comes twice, or for a reason that was not there, is noticed", async () => {
  await noticed((r) => {
    const e = r.events.find((x) => x[0] === "cancelled");
    if (e) r.events.push([...e]);
    return e !== undefined;
  }, /was cancelled twice/);
  // Any reason but that its trader asked for it, which no event says, is checked: every one is tried on every cancel.
  for (const claimed of [1, 2, 3, 4, 5]) {
    await noticed((r) => {
      const end = r.events.find(over)?.[1];
      // Two reasons can meet at one tick: the account's last one, the last of an order's wait, one where an entry would have filled or where the position closed.
      const both = ([, id, reason, tick]: Json[]) => {
        const tag = (r.events.find((e) => e[0] === "placed" && e[1] === id)![2] as Json[])[0] as string;
        if (tick === end) return true;
        if (claimed === 4) return r.events.some((e) => (e[0] === "filled" && e[7] === tick) || (e[0] === "cancelled" && e[3] === tick && e[1] !== id));
        return reason === 0 && ((claimed === 1 && !["Limit", "Brackets"].includes(tag)) || (claimed === 2 && ["Open", "Limit", "Stop"].includes(tag)));
      };
      const e = r.events.find((x) => x[0] === "cancelled" && x[2] !== claimed && !both(x));
      if (e) e[2] = claimed;
      return e !== undefined;
    }, /was cancelled at tick \d+ (for its margin|because)|for its margin at tick|its wait for a price was not over|should have (filled|been cancelled) at tick/);
  }
});

const over = (e: Json[]) => e[0] === "halted" || e[0] === "expired";

test("an account that goes on after its end is noticed", async () => {
  await noticed((r) => {
    const end = r.events.findIndex(over);
    if (end < 0) return false;
    r.events = r.events.slice(0, end);
    r.state.status = Status.Active;
    return true;
  }, /but was not ended|should have expired/);
});

test("an end that comes later or earlier than it must is noticed", async () => {
  for (const by of [-1, 1]) {
    await noticed((r) => {
      const end = r.events.find(over);
      if (!end) return false;
      end[1] = (end[1] as number) + by * r.resolution;
      return true;
    }, /ended at tick|without breaking a loss limit|expired at tick/);
  }
});

test("an end without a reason is noticed", async () => {
  await noticed((r) => {
    if (r.events.some(over)) return false;
    r.events.push(["halted", r.state.cursor, 1, 1]);
    r.state.status = Status.Halted;
    return true;
  }, /without breaking a loss limit/);
});

test("loss limits or a balance that do not follow from the fills are noticed", async () => {
  for (const k of ["hwm", "floor", "sod"] as const) {
    await noticed((r) => {
      r.state[k]++;
      return r.state.status === Status.Active;
    }, /differ from those that follow from its fills/);
  }
  await noticed((r) => {
    r.state.balance++;
    return true;
  }, /but the fills add up to/);
});
