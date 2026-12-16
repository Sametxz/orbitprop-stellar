import assert from "node:assert/strict";
import test from "node:test";
import { Side, Status, U64_MAX } from "@orbitprop/sdk";
import { follow, isFor, isSending, secondsLeft, type Flow, type Reading } from "../lib/flow.ts";

const buy = { kind: "open", type: "market", market: 0, side: Side.Long, notional: 1_000n } as const;
const flow = (x: Partial<Flow> = {}): Flow => ({ id: 1, ask: buy, title: "Buy BTC", phase: "waiting", nextId: 5, order: 5, from: 100n, ...x });
const open = (id: number, entry = 50n) => ({ id, market: 0, side: Side.Long, notional: 1_000n, entry }) as never;
const order = (id: number, tag = "Open", cancel_from = U64_MAX) =>
  ({ id, active_from: 100n, cancel_from, req: { tag, values: [{ market: 0, side: Side.Long, notional: 1_000n, price: 40n }] } }) as never;
const read = (state: Partial<Reading["state"]> = {}, history: Partial<NonNullable<Reading["history"]>> = {}): Reading => ({
  state: { cursor: 100n, orders: [], positions: [], status: Status.Active, ...state },
  history: { fills: [], trades: [], unfilled: [], ...history },
  why: (r) => `why: ${r}`,
});

test("a market order waits for its price, then shows the price it filled at", () => {
  const f = flow();
  assert.equal(follow(f, read({ orders: [order(5)] })), f);
  const done = follow(f, read({ positions: [open(5, 77n)] }));
  assert.deepEqual([done.phase, done.price], ["filled", 77n]);
});

test("an order that opened and closed between two readings still counts as filled", () => {
  const done = follow(flow(), read({}, { fills: [{ order: 5, position: 5, closing: false, price: 60n } as never] }));
  assert.deepEqual([done.phase, done.price], ["filled", 60n]);
});

test("a refused order says why", () => {
  const no = follow(flow(), read({}, { unfilled: [{ order: 5, reason: "margin", at: 100n, txHash: "" }] }));
  assert.deepEqual([no.phase, no.text], ["rejected", "why: margin"]);
  assert.equal(follow(flow(), read({ status: Status.Halted })).phase, "rejected");
  // Gone without a word yet: nothing is claimed.
  assert.equal(follow(flow(), read()).phase, "waiting");
});

test("a limit order rests once it is on the book", () => {
  const f = flow({ ask: { ...buy, type: "limit" } });
  assert.equal(follow(f, read({ orders: [order(5, "Limit")] })).phase, "resting");
});

test("a queued order is found by what it asks for, not among older ones", () => {
  const f = flow({ order: undefined });
  assert.equal(follow(f, read({ positions: [open(4)] })).phase, "waiting");
  const done = follow(f, read({ positions: [open(4), open(6, 88n)] }));
  assert.deepEqual([done.phase, done.order, done.price], ["filled", 6, 88n]);
});

test("a close is over when the position is gone, and gets its price and result when they are read", () => {
  const f = flow({ ask: { kind: "close", position: 3 } });
  assert.equal(follow(f, read({ positions: [open(3)] })), f);
  const gone = follow(f, read());
  assert.deepEqual([gone.phase, gone.price], ["filled", undefined]);
  const trade = { position: 3, exit: 70n, realized: 10n, fees: 4n, reason: "close" } as never;
  const told = follow(gone, read({}, { trades: [trade] }));
  assert.deepEqual([told.price, told.net, told.text], [70n, 6n, undefined]);
  const stopped = follow(f, read({}, { trades: [{ ...(trade as object), reason: "stop-loss" } as never] }));
  assert.match(stopped.text!, /stop loss/);
});

test("a cancel counts from its price on, and says when the order filled first", () => {
  const f = flow({ ask: { kind: "cancel", order: 5 } });
  assert.equal(follow(f, read({ orders: [order(5, "Limit", 110n)] })), f);
  assert.equal(follow(f, read()).phase, "done");
  assert.equal(follow(f, read({ positions: [open(5)] })).phase, "rejected");
});

test("only the row that was clicked is busy", () => {
  const f = flow({ ask: { kind: "close", position: 3 }, phase: "submitting" });
  assert.ok(isFor(f, { kind: "close", position: 3 }));
  assert.ok(!isFor(f, { kind: "close", position: 4 }));
  assert.ok(!isFor(f, { kind: "exits", position: 3 }));
  assert.ok(!isFor({ ...f, phase: "filled" }, { kind: "close", position: 3 }));
  assert.ok(isSending(f) && !isSending({ ...f, phase: "waiting" }));
});

test("the countdown runs to the moment the price is final", () => {
  assert.equal(secondsLeft(100n, 5n, 98.2), 7);
  assert.equal(secondsLeft(100n, 5n, 200), 0);
});
