import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Error as VenueError } from "@ordealprop/contracts/venue";
import { CancelReason, Side, Status, auditAccount, usable, type AccountRecord, type IntentReq, type MarksReader, type OrdealEvent, type OrderReq } from "../src/index.js";

// Accounts as the Rust engine ran them (crates/ordeal-core/examples/accounts.rs):
// the check must find nothing wrong with them, and must find what is changed.

type Json = number | string | boolean | null | Json[];
interface Run {
  limits: Record<"start" | "daily_bps" | "trail_bps" | "fee_ppm" | "max_positions" | "max_fill_delay_ticks" | "idle_secs", number>;
  leverage: number[];
  resolution: number;
  lag: number;
  opened_at: number;
  first: number;
  prices: Array<Array<number | null>>;
  events: Json[][];
  state: Record<"status" | "balance" | "hwm" | "floor" | "sod" | "cursor" | "touched_at" | "next_id", number> & Record<"positions" | "orders" | "intents", Json[][]>;
}

const FILE = process.env.ORDEAL_ACCOUNTS ?? new URL("../../test/accounts.jsonl", import.meta.url);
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

const errorCode = (name: Json | undefined) => Number(Object.entries(VenueError).find(([, e]) => e.message === name)![0]);

/** One event; the last thing each says is the ledger time it was written at, but for a request that waits: that is its own. */
function event([name, ...d]: Json[]): OrdealEvent {
  const of = (event: string, data: object, closedAt = d.at(-1)) =>
    ({ source: "venue", event: { name: event, data: { account: 1n, ...data } }, meta: { id: "", ledger: 1, closedAt, txHash: "" } }) as unknown as OrdealEvent;
  switch (name) {
    case "placed":
      return of("OrderPlaced", { order: d[0], req: request(d[1] as Json[]), active_from: big(d[2]) });
    case "cancel":
      return of("CancelAccepted", { order: d[0], cancel_from: big(d[1]) });
    case "queued":
      return of("IntentQueued", { at: big(d[0]), active_from: big(d[1]), req: intent(d[2] as Json[]) }, d[0]);
    case "rejected":
      return of("IntentRejected", { at: big(d[0]), error: errorCode(d[1]) });
    case "gap":
      return of("TickGap", { market: d[0], tick: big(d[1]) });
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
      finality_lag: BigInt(r.lag), resolution: BigInt(r.resolution), opened_at: BigInt(r.opened_at),
    } as AccountRecord["info"],
    stored: {
      status,
      next_id,
      positions: positions.map(([id, market, side, notional, entry, mark, at]) => ({ id, market, side, notional: big(notional), entry: big(entry), mark: big(mark), marked_at: big(at) })),
      orders: orders.map(([id, req, active_from, triggered, until]) => ({
        id, req: request(req as Json[]), active_from: big(active_from), triggered, cancel_from: until === null ? 2n ** 64n - 1n : big(until),
      })),
      intents: intents.map(([at, req, valid_at]) => ({ at: big(at), req: intent(req as Json[]), valid_at: big(valid_at) })),
      ...Object.fromEntries(Object.entries(state).map(([k, v]) => [k, BigInt(v)])),
    } as unknown as AccountRecord["stored"],
    events: [event(["opened", r.opened_at]), ...r.events.map(event)],
    ours: true,
  };
}

const reader = (r: Run): MarksReader => async (asset, from, to, resolution) => {
  const series = r.prices[Number(asset.values[0])]!;
  const marks = Array.from({ length: Number((to - from) / resolution) + 1 }, (_, i) => {
    const price = series[(Number(from) - r.first) / r.resolution + i];
    return price === null || price === undefined ? undefined : usable(BigInt(price));
  });
  return { from, resolution, marks };
};

const audit = (r: Run, shown: Run = r) => auditAccount(recordOf(shown), reader(r));
const copy = (r: Run): Run => structuredClone(r);
const filled = (r: Run) => r.events.filter((e) => e[0] === "filled");

test("the runs cover what can happen to an account", () => {
  const all = runs.flatMap((r) => r.events);
  const some = (f: (e: Json[]) => boolean) => all.some(f);
  for (const name of ["placed", "cancel", "queued", "rejected", "filled", "gap", "triggered", "cancelled", "halted", "expired"]) assert.ok(some((e) => e[0] === name), name);
  for (const why of ["NotActive", "Expired", "SlotsFull", "PositionNotFound", "BracketsCrossed", "ClosePending", "OrderNotFound", "CancelPending"]) {
    assert.ok(some((e) => e[0] === "rejected" && e[2] === why), `nothing refused with ${why}`);
  }
  for (const held of ["positions", "orders", "intents"] as const) assert.ok(runs.filter((r) => r.state[held].length > 0).length > 2, `no ${held} at the end`);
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

/** When each event was written, and where a new ledger begins. */
const borders = ({ events }: AccountRecord) => events.flatMap((e, i) => (i > 0 && e.meta.closedAt !== events[i - 1]!.meta.closedAt ? [i] : []));

test("nor with what is left of it once the RPC has dropped its oldest ledgers", async () => {
  for (const [i, r] of runs.entries()) {
    const whole = recordOf(r);
    for (const from of borders(whole)) {
      const a = await auditAccount({ ...whole, events: whole.events.slice(from) }, reader(r));
      assert.deepEqual([a.problems, a.complete], [[], false], `account ${i + 1} from event ${from}`);
      assert.ok(a.unverified.length > 0);
    }
  }
});

/** Every event of every run, with a way to look at the record once that event is changed. */
async function eachEvent(change: (e: OrdealEvent, events: OrdealEvent[], i: number) => Array<() => void>) {
  let n = 0;
  for (const [k, r] of runs.entries()) {
    const was = recordOf(r);
    for (const i of was.events.keys()) {
      const ways = (record: AccountRecord) => change(record.events[i]!, record.events as OrdealEvent[], i);
      for (const w of ways(was).keys()) {
        const shown = structuredClone(was);
        ways(shown)[w]!();
        const { problems } = await auditAccount(shown, reader(r));
        assert.ok(problems.length > 0, `account ${k + 1}, event ${i} (${was.events[i]!.event.name}), change ${w}: not noticed`);
        n++;
      }
    }
  }
  assert.ok(n > 1_000, `only ${n}`);
}

/** An order ended as it would have without its cancel: before that counted, or by later brackets that acted as early. */
function idleCancel(events: readonly OrdealEvent[], order: number, from: bigint): boolean {
  if (!events.some(({ event: e }) => e.name === "OrderCancelled" && e.data.order === order && e.data.reason === CancelReason.User)) return true;
  const req = (id: number | undefined) => events.find(({ event: e }) => e.name === "OrderPlaced" && e.data.order === id)?.event as Named<"OrderPlaced"> | undefined;
  const mine = req(order)?.data.req;
  if (mine?.tag !== "Brackets") return false;
  return events.some(({ event: e }) => {
    if (e.name !== "OrderPlaced" || e.data.order! <= order || e.data.active_from! > from) return false;
    return e.data.req?.tag === "Brackets" && e.data.req.values[0].position === mine.values[0].position;
  });
}

test("an event that is left out is noticed, whichever it is", () =>
  eachEvent(({ event }, events, i) => {
    if (i === 0) return [];
    if (event.name === "CancelAccepted" && idleCancel(events, event.data.order!, event.data.cancel_from!)) return [];
    // Without it, a request that waited but was taken before the next tick looks like one made just then, which is as good.
    if (event.name === "IntentQueued") {
      const { active_from: from = 0n } = event.data;
      const answer = events.slice(i).find(({ event: x }) => (x.name === "OrderPlaced" && x.data.active_from === from) || (x.name === "CancelAccepted" && x.data.cancel_from === from));
      if (answer && BigInt(answer.meta.closedAt) < from) return [];
    }
    return [() => events.splice(i, 1)];
  }));

test("whatever the venue writes, it is noticed if it is off by one", () =>
  eachEvent((e, events) => {
    const data = e.event.data as Record<string, unknown>;
    // A cancel without consequence may as well have been for another order without one.
    const same = (order: number) => e.event.name === "CancelAccepted" && idleCancel(events, order, e.event.data.cancel_from!);
    const either = e.event.name === "CancelAccepted" && same(e.event.data.order!) && same(e.event.data.order! + 1);
    // What was asked for is the trader's own; only whoever signed it knows better.
    return Object.entries(data)
      .filter(([k, v]) => k !== "account" && k !== "req" && v !== undefined && !(k === "order" && either))
      .map(([k, v]) => () => (data[k] = typeof v === "bigint" ? v + 1n : typeof v === "boolean" ? !v : (v as number) + 1));
  }));

test("whatever the venue stores, it is noticed if it is off by one", async () => {
  let n = 0;
  for (const [i, r] of runs.entries()) {
    const was = recordOf(r);
    /** Every number in there, as a way to change it. */
    const numbers = (of: unknown, path: string): Array<[string, () => void]> =>
      of === null || typeof of !== "object" ? [] : Object.entries(of).flatMap(([k, v]): Array<[string, () => void]> => {
        const o = of as Record<string, unknown>;
        if (typeof v === "bigint") return [[`${path}.${k}`, () => (o[k] = v === 2n ** 64n - 1n ? v - 1n : v + 1n)]];
        if (typeof v === "number") return [[`${path}.${k}`, () => (o[k] = v + 1)]];
        if (typeof v === "boolean") return [[`${path}.${k}`, () => (o[k] = !v)]];
        return numbers(v, `${path}.${k}`);
      });
    const all = (s: AccountRecord["stored"]) => [
      ...numbers(s, ""),
      ...(["positions", "orders", "intents"] as const).flatMap((k): Array<[string, () => void]> => [
        ...s[k].map((_, j): [string, () => void] => [`one of ${k} gone`, () => s[k].splice(j, 1)]),
        ...s[k].map((x, j): [string, () => void] => [`one of ${k} more`, () => (s[k] as unknown[]).splice(j, 0, { ...x, id: 9_999 })]),
      ]),
    ];
    // How far an account was processed is up to whoever advances it.
    for (const [j, [what]] of all(was.stored).entries()) {
      if (what === ".cursor") continue;
      const shown = structuredClone(was);
      all(shown.stored)[j]![1]();
      const { problems } = await auditAccount(shown, reader(r));
      assert.ok(problems.length > 0, `account ${i + 1}: ${what} not noticed`);
      n++;
    }
  }
  assert.ok(n > 500, `only ${n}`);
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

type Shown = AccountRecord & { events: OrdealEvent[] };
/** The same for a change of the record itself. */
async function noticedIn(change: (shown: Shown, r: Run) => boolean, re: RegExp) {
  let n = 0;
  for (const [i, r] of runs.entries()) {
    const shown = recordOf(r) as Shown;
    if (!change(shown, r)) continue;
    n++;
    const { problems } = await auditAccount(shown, reader(r));
    assert.ok(problems.some((p) => re.test(p)), `account ${i + 1}: ${JSON.stringify(problems)}`);
  }
  assert.ok(n > 2, `changed only ${n}`);
}
type Named<N extends OrdealEvent["event"]["name"]> = Extract<OrdealEvent["event"], { name: N }>;
/** Events of one name, with their place. */
const all = <N extends OrdealEvent["event"]["name"]>({ events }: AccountRecord, name: N) =>
  events.flatMap((e, i) => (e.event.name === name ? [{ i, data: e.event.data as unknown as Required<Named<N>["data"]>, at: BigInt(e.meta.closedAt) }] : []));
const swap = (events: OrdealEvent[], i: number, j: number) => ([events[i], events[j]] = [events[j]!, events[i]!]);

test("an order that acts from a tick whose price was known is noticed", () =>
  noticedIn((s) => {
    const o = all(s, "OrderPlaced").find(({ data, at }) => data.active_from > at && data.active_from - s.info.resolution > s.info.opened_at);
    if (o) o.data.active_from -= s.info.resolution;
    return o !== undefined;
  }, /it was taken at \d+ and acts from tick \d+, but no event shows that it was asked for in the tick before/));

test("an order or a cancel that waited, though no event shows that anyone asked for it, is noticed", () =>
  noticedIn((s) => {
    const late = [...all(s, "OrderPlaced").map(({ at, data }) => [at, data.active_from]), ...all(s, "CancelAccepted").map(({ at, data }) => [at, data.cancel_from])].flatMap(([at, from]) => (at! >= from! ? [from!] : []));
    const asked = all(s, "IntentQueued").find(({ data }, _, them) => late.includes(data.active_from) && them.filter((o) => o.data.active_from === data.active_from).length === 1);
    if (asked) s.events.splice(asked.i, 1);
    return asked !== undefined;
  }, /but no event shows that it was asked for in the tick before/));

test("requests that are not answered first in, first out are noticed", () =>
  noticedIn((s) => {
    const refused = all(s, "IntentRejected").map(({ i, data, at }) => ({ i, at, of: data.at }));
    const taken = all(s, "OrderPlaced").map(({ i, data, at }) => ({ i, at, of: data.active_from }));
    const pair = [refused, taken].flatMap((l) => l.filter((x, k) => l[k + 1]?.i === x.i + 1 && l[k + 1]!.of !== x.of && l[k + 1]!.at === x.at && l[k + 1]!.of <= x.at))[0];
    if (pair) swap(s.events, pair.i, pair.i + 1);
    return pair !== undefined;
  }, /before a request that had waited longer/));

test("a request taken against the account's terms, or refused within them, is noticed", async () => {
  const room = (by: number, re: RegExp, applies: (s: Shown) => boolean) =>
    noticedIn((s) => {
      const { limits } = s.info;
      s.info = { ...s.info, limits: { ...limits, max_positions: limits.max_positions + by } };
      return applies(s);
    }, re);
  await room(1, /was refused \(SlotsFull\), but (it had to be taken|that had to be for another reason)/, (s) => all(s, "IntentRejected").some(({ data }) => VenueError[data.error as keyof typeof VenueError].message === "SlotsFull"));
  // As many at once as there is room for, all asked for before the first tick they act at.
  await room(-1, /it was taken although it had to be refused \(SlotsFull\)/, (s) => {
    let held = 0;
    return s.events.some(({ event: e }) => {
      if (e.name === "OrderFilled") held += e.data.closing ? -1 : 1;
      return held > s.info.limits.max_positions;
    });
  });
  await noticedIn((s) => {
    const b = all(s, "OrderPlaced").find(({ data: { req } }) => req.tag === "Brackets" && req.values[0].stop_loss != null && req.values[0].take_profit != null);
    if (b?.data.req.tag !== "Brackets") return false;
    const [v] = b.data.req.values;
    [v.stop_loss, v.take_profit] = [v.take_profit, v.stop_loss];
    return true;
  }, /it was taken although it had to be refused \(BracketsCrossed\)/);
});

test("an entry without the margin for it, or cancelled though it had that, is noticed", async () => {
  const lend = (by: (leverage: number) => number) => (s: Shown) => (s.info = { ...s.info, markets: s.info.markets.map((m) => ({ ...m, leverage: by(m.leverage) })) });
  await noticedIn((s) => {
    lend(() => 1)(s);
    return all(s, "OrderFilled").some(({ data }) => !data.closing && data.notional > 2n * s.info.limits.start);
  }, /filled at tick \d+, but it needed \d+ of margin and -?\d+ was free/);
  await noticedIn((s) => {
    lend((l) => 1_000 * l)(s);
    return all(s, "OrderCancelled").some(({ data }) => data.reason === CancelReason.Margin);
  }, /for want of margin, but it needed \d+ and \d+ was free/);
});

test("an order that outlives its cancel, newer brackets or its position is noticed", async () => {
  for (const [reason, re] of [[CancelReason.User, /stood on although (its trader|later brackets) had ended it/], [CancelReason.PositionGone, /had to go with its position at tick \d+, but did not|stood on although its position was gone at tick/]] as const) {
    await noticedIn((s) => {
      const gone = all(s, "OrderCancelled").find(({ i, data, at }) => data.reason === reason && data.tick <= at && s.events[i + 1]);
      if (!gone) return false;
      gone.data.tick += s.info.resolution;
      swap(s.events, gone.i, gone.i + 1);
      return true;
    }, re);
  }
});

test("ticks processed too early, out of order or in two goes are noticed", async () => {
  const ticks = (s: Shown) => s.events.flatMap((e, i) => ("tick" in e.event.data && !(e.event.name === "OrderCancelled" && e.event.data.tick! > BigInt(e.meta.closedAt)) ? [{ i, e, tick: e.event.data.tick! }] : []));
  await noticedIn((s) => {
    const first = ticks(s)[0];
    if (first) first.e.meta.closedAt = Number(first.tick + s.info.finality_lag) - 1;
    return first !== undefined;
  }, /was processed at \d+, before its price was final/);
  await noticedIn((s) => {
    const all = ticks(s);
    const k = all.findIndex((t, j) => all[j + 1] && all[j + 1]!.i === t.i + 1 && all[j + 1]!.tick > t.tick);
    if (k >= 0) swap(s.events, all[k]!.i, all[k]!.i + 1);
    return k >= 0;
  }, /was processed after tick \d+/);
  await noticedIn((s) => {
    const all = ticks(s);
    const k = all.findIndex((t, j) => all[j + 1]?.tick === t.tick);
    if (k >= 0) all[k + 1]!.e.meta.closedAt++;
    return k >= 0;
  }, /was processed at \d+ and again at \d+/);
});

test("orders that have their turn in another order than by number are noticed", () =>
  noticedIn((s) => {
    const fills = all(s, "OrderFilled").filter(({ data }) => !data.closing);
    const k = fills.findIndex((f, j) => fills[j + 1]?.i === f.i + 1 && fills[j + 1]!.data.tick === f.data.tick && [f, fills[j + 1]!].every(({ data }) => all(s, "OrderPlaced").find((p) => p.data.order === data.order)!.data.req.tag === "Open"));
    if (k >= 0) swap(s.events, fills[k]!.i, fills[k]!.i + 1);
    return k >= 0;
  }, /had its turn at tick \d+ after orders that come later/));

test("a missing price that is kept quiet, or made up, is noticed", async () => {
  await noticedIn((s) => {
    const gap = all(s, "TickGap")[0];
    if (gap) s.events.splice(gap.i, 1);
    return gap !== undefined;
  }, /had its turn at tick \d+, but no event says what came of it|no event says that there was none/);
  await noticedIn((s) => {
    const fill = all(s, "OrderFilled").find(({ data }) => !data.closing);
    if (!fill) return false;
    const { closedAt } = s.events[fill.i]!.meta;
    s.events.splice(fill.i, 0, event(["gap", fill.data.market, Number(fill.data.tick), closedAt]));
    return true;
  }, /an event says that market \d+ had no price at tick \d+, but it had/);
});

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
  await change((_, e) => (e[1] = 9_999), /its stop was reached, but it was never placed/);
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
    }, /was cancelled at tick \d+ (for|because)|for its margin at tick|its wait for a price was not over|should have (filled|been cancelled) at tick|had to go|stood on although/);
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
