import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NEVER, play } from "./rules.mjs";

// Accounts as the engine ran them (crates/ordeal-core/examples/accounts.rs): the
// rules as they are written here have to come to the same events and state.
const runs = readFileSync(new URL("../../packages/sdk/test/accounts.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const MAX_PRICE = 1e21;
const entry = ([tag, market, side, notional, price]) => ({ tag, values: [{ market, side, notional: BigInt(notional), ...(price === undefined ? {} : { price: BigInt(price) }) }] });
const big = (v) => (v === null ? undefined : BigInt(v));
const request = (r) =>
  r[0] === "Close" || r[0] === "Cancel"
    ? { tag: r[0], values: [r[1]] }
    : r[0] === "Brackets"
      ? { tag: "Brackets", values: [{ position: r[1], stop_loss: big(r[2]), take_profit: big(r[3]) }] }
      : entry(r);

/** What the trader asked for, from the events: what was queued when it was, and the rest as it was taken. */
function asked(events) {
  const requests = [];
  let queued = 0;
  for (const [name, ...d] of events) {
    if (name === "queued") {
      requests.push({ at: BigInt(d[0]), req: request(d[2]) });
      queued++;
    } else if (name === "placed" || name === "cancel" || name === "rejected") {
      if (queued > 0) queued--;
      else requests.push({ at: BigInt(d.at(-1)), req: name === "placed" ? request(d[1]) : { tag: "Cancel", values: [d[0]] } });
    }
  }
  return requests;
}

/** One of the engine's events, as `play` writes them; those of the queue itself are not its business. */
function told([name, ...d]) {
  switch (name) {
    case "placed":
      return { name: "OrderPlaced", data: { order: d[0], req: request(d[1]), active_from: BigInt(d[2]) } };
    case "cancel":
      return { name: "CancelAccepted", data: { order: d[0], cancel_from: BigInt(d[1]) } };
    case "gap":
      return { name: "TickGap", data: { market: d[0], tick: BigInt(d[1]) } };
    case "triggered":
      return { name: "OrderTriggered", data: { order: d[0], price: BigInt(d[1]), tick: BigInt(d[2]) } };
    case "cancelled":
      return { name: "OrderCancelled", data: { order: d[0], reason: d[1], tick: BigInt(d[2]) } };
    case "halted":
      return { name: "AccountHalted", data: { tick: BigInt(d[0]), equity: BigInt(d[1]), breach: d[2] } };
    case "expired":
      return { name: "AccountExpired", data: { tick: BigInt(d[0]), equity: BigInt(d[1]) } };
    case "filled": {
      const [order, position, market, side, notional, price, tick, fee, realized, closing] = d;
      return {
        name: "OrderFilled",
        data: { order, position, market, side, notional: BigInt(notional), price: BigInt(price), tick: BigInt(tick), fee: BigInt(fee), realized: BigInt(realized), closing },
      };
    }
    default:
      return undefined;
  }
}

test("the rules written here come to what the engine came to", () => {
  const seen = new Set();
  for (const [i, r] of runs.entries()) {
    const { start, idle_secs, ...limits } = r.limits;
    const terms = {
      limits: { ...limits, start: BigInt(start), idle_secs: BigInt(idle_secs) },
      leverage: r.leverage,
      resolution: BigInt(r.resolution),
      lag: BigInt(r.lag),
      openedAt: BigInt(r.opened_at),
    };
    const priceAt = (market, tick) => {
      const p = r.prices[market][(Number(tick) - r.first) / r.resolution];
      return p >= 1 && p <= MAX_PRICE ? BigInt(p) : undefined;
    };
    const { events, answers, state } = play(terms, asked(r.events), priceAt, BigInt(r.state.cursor));
    assert.deepEqual(events, r.events.map(told).filter(Boolean), `events of account ${i + 1}`);
    assert.deepEqual(
      answers.filter((a) => typeof a === "string"),
      r.events.filter(([name]) => name === "rejected").map(([, , error]) => error),
      `refusals of account ${i + 1}`,
    );
    const { positions, orders, intents, ...s } = r.state;
    for (const [k, v] of Object.entries(s)) assert.equal(Number(state[k]), v, `${k} of account ${i + 1}`);
    assert.deepEqual(
      state.positions,
      positions.map(([id, market, side, notional, entry, mark, marked_at]) => ({ id, market, side, notional: BigInt(notional), entry: BigInt(entry), mark: BigInt(mark), marked_at: BigInt(marked_at) })),
    );
    assert.deepEqual(
      state.orders,
      orders.map(([id, req, active_from, triggered, until]) => ({ id, req: request(req), active_from: BigInt(active_from), cancel_from: until === null ? NEVER : BigInt(until), triggered })),
    );
    for (const { name } of events) seen.add(name);
  }
  assert.equal(seen.size, 8, "every kind of event was among them");
});
