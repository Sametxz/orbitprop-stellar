import assert from "node:assert/strict";
import test from "node:test";
import { CancelReason, Side, U64_MAX } from "@ordealprop/sdk";
import { OWED_MAX_MS, asking, follow, isFor, isSending, lacksFills, letGo, owed, queueOf, refusalOf, secondsLeft, unasked, underWay, type Ask, type Flow, type Reading } from "../lib/flow.ts";

const buy = { kind: "open", type: "market", market: 0, side: Side.Long, notional: 1_000n } as const;
const flow = (x: Partial<Flow> = {}): Flow => ({ id: 1, ask: buy, title: "Buy BTC", phase: "waiting", nextId: 5, order: 5, from: 100n, since: 0, ...x });
const open = (id: number, entry = 50n) => ({ id, market: 0, side: Side.Long, notional: 1_000n, entry }) as never;
const entry = (tag = "Open") => ({ tag, values: [{ market: 0, side: Side.Long, notional: 1_000n, price: 40n }] }) as never;
const order = (id: number, req: never = entry(), cancel_from = U64_MAX) => ({ id, active_from: 100n, cancel_from, req, triggered: false }) as never;
const history = (h: Partial<NonNullable<Reading["history"]>> = {}) => ({ fills: [], trades: [], unfilled: [], orders: new Map(), cancelled: new Map(), ...h });
const read = (state: Partial<Reading["state"]> = {}, h: Partial<NonNullable<Reading["history"]>> = {}): Reading => ({
  state: { orders: [], positions: [], next_id: 6, intents: [], ...state },
  history: history(h),
  why: (r) => `why: ${r}`,
});
const end = (reason: CancelReason, id = 5) => ({ cancelled: new Map([[id, reason]]) });
const told = (f: Flow) => [f.phase, f.text];

test("a market order waits for its price, then shows the price it filled at", () => {
  const f = flow();
  assert.equal(follow(f, read({ orders: [order(5)] })), f);
  const done = follow(f, read({ positions: [open(5, 77n)] }));
  assert.deepEqual([done.phase, done.price], ["filled", 77n]);
});

test("what waits for its price as the page is opened is followed like something sent from it", () => {
  const close = { tag: "Close", values: [3] } as never;
  const reached = { ...(order(8, entry("Stop")) as object), triggered: true } as never;
  const found = underWay([order(5), order(6, close), order(7, entry("Limit")), reached, order(9, entry(), 200n)], (r) => r.tag, 10);
  assert.deepEqual(found.map((f) => [f.title, f.order, f.phase, f.from]), [["Open", 5, "waiting", 100n], ["Close", 6, "waiting", 100n], ["Stop", 8, "waiting", 100n]]);
  assert.deepEqual(found[0]!.ask, buy);
  const done = follow({ id: 1, ...found[0]! }, read({ positions: [open(5, 77n)], next_id: 10 }));
  assert.deepEqual([done.phase, done.price], ["filled", 77n]);
  assert.equal(follow({ id: 2, ...found[1]! }, read({ positions: [open(3)], orders: [order(6, close)] })).phase, "waiting");
});

test("an order that opened and closed between two readings still counts as filled", () => {
  const done = follow(flow(), read({}, { fills: [{ order: 5, position: 5, closing: false, price: 60n } as never] }));
  assert.deepEqual([done.phase, done.price], ["filled", 60n]);
});

test("an order that leaves the book without a fill ends, with the reason", () => {
  assert.deepEqual(told(follow(flow(), read({}, end(CancelReason.Margin)))), ["rejected", "why: margin"]);
  assert.deepEqual(told(follow(flow(), read({}, end(CancelReason.NoPrice)))), ["rejected", "why: no-price"]);
  assert.deepEqual(told(follow(flow(), read({}, end(CancelReason.User)))), ["done", "Cancelled."]);
  for (const over of [CancelReason.Halt, CancelReason.Expired]) assert.match(follow(flow(), read({}, end(over))).text!, /challenge ended/);
  // A limit that another key cancelled before this page saw it on the book.
  const limit = flow({ ask: { ...buy, type: "limit" } });
  assert.deepEqual(told(follow(limit, read({}, end(CancelReason.User)))), ["done", "Cancelled."]);
});

test("a close that is cancelled, or finds no price, gives the position its buttons back", () => {
  const f = flow({ ask: { kind: "close", position: 3 } });
  const held = { positions: [open(3)] };
  const cancelled = follow(f, read(held, end(CancelReason.User)));
  assert.deepEqual(told(cancelled), ["done", "Cancelled. The position stays open."]);
  assert.ok(!isFor(cancelled, { kind: "close", position: 3 }));
  assert.deepEqual(told(follow(f, read(held, end(CancelReason.NoPrice)))), ["rejected", "why: no-price"]);
});

test("a resting order is followed until it fills, is cancelled or the challenge ends", () => {
  const f = flow({ ask: { ...buy, type: "limit" } });
  const resting = follow(f, read({ orders: [order(5, entry("Limit"))] }));
  assert.equal(resting.phase, "resting");
  assert.equal(follow(resting, read({ orders: [order(5, entry("Limit"))] })), resting);
  const filled = follow(resting, read({ positions: [open(5, 40n)] }));
  assert.deepEqual([filled.phase, filled.price], ["filled", 40n]);
  assert.deepEqual(told(follow(resting, read({}, end(CancelReason.User)))), ["done", "Cancelled."]);
  assert.match(follow(resting, read({}, end(CancelReason.Halt))).text!, /challenge ended/);
});

test("a stop that a price has reached waits for the next one", () => {
  const f = flow({ ask: { ...buy, type: "stop" } });
  const resting = follow(f, read({ orders: [order(5, entry("Stop"))] }));
  assert.equal(resting.phase, "resting");
  const reached = read({ orders: [{ ...(order(5, entry("Stop")) as object), triggered: true, active_from: 400n } as never] });
  const waiting = follow(resting, reached);
  assert.deepEqual([waiting.phase, waiting.from], ["waiting", 400n]);
  assert.equal(follow(waiting, reached), waiting);
  const filled = follow(waiting, read({ positions: [open(5, 43n)] }));
  assert.deepEqual([filled.phase, filled.price], ["filled", 43n]);
  assert.deepEqual(told(follow(waiting, read({}, end(CancelReason.NoPrice)))), ["rejected", "why: no-price"]);
});

test("what is missing from the events is not taken for an answer", () => {
  for (const ask of [buy, { kind: "close", position: 3 }, { kind: "cancel", order: 5 }] as Ask[]) {
    const f = flow({ ask });
    assert.equal(follow(f, read({ positions: [open(3)] })), f);
    assert.equal(follow(f, { ...read({ positions: [open(3)] }), history: undefined }), f);
  }
});

test("a queued request is found by what it asks for, not among older ones or those of another request", () => {
  const f = flow({ order: undefined });
  assert.equal(follow(f, read({ positions: [open(4)] })).phase, "waiting");
  const done = follow(f, read({ positions: [open(4), open(6, 88n)] }));
  assert.deepEqual([done.phase, done.order, done.price], ["filled", 6, 88n]);
  assert.equal(follow(f, { ...read({ positions: [open(6)] }), taken: new Set([6]) }), f);
  // Filled and closed again, or cancelled, before it was seen: only the events know its number.
  const orders = new Map([[7, { tag: "Close", values: [3] } as never]]);
  const close = follow(flow({ order: undefined, ask: { kind: "close", position: 3 } }), read({ positions: [open(3)] }, { orders, ...end(CancelReason.NoPrice, 7) }));
  assert.deepEqual([close.order, close.text], [7, "why: no-price"]);
});

test("a queued request that is refused when its turn comes says why", () => {
  const unfilled = [{ reason: "ClosePending", at: 90n, txHash: "", askedBy: "aa" }];
  const f = flow({ order: undefined, hash: "aa" });
  assert.deepEqual(told(follow(f, read({}, { unfilled }))), ["rejected", "why: ClosePending"]);
  const other = { ...f, hash: "bb" };
  assert.equal(follow(other, read({}, { unfilled })), other);
});

test("queued exits are waited for until they are on the book", () => {
  const f = flow({ order: undefined, hash: "aa", ask: { kind: "exits", position: 3 } });
  const set = { tag: "Brackets", values: [{ position: 3, stop_loss: 1n, take_profit: null }] } as never;
  assert.equal(follow(f, read({ positions: [open(3)] })), f);
  assert.deepEqual(told(follow(f, read({ orders: [order(8, set)] }))), ["done", "Set."]);
  assert.equal(follow(f, read({}, { unfilled: [{ reason: "PositionNotFound", at: 90n, txHash: "", askedBy: "aa" }] })).phase, "rejected");
});

test("a close is over when the position is gone, and gets its price and result when they are read", () => {
  const f = flow({ ask: { kind: "close", position: 3 } });
  assert.equal(follow(f, read({ positions: [open(3)], orders: [order(5)] })), f);
  const gone = follow(f, read());
  assert.deepEqual([gone.phase, gone.price], ["filled", undefined]);
  const trade = { position: 3, exit: 70n, realized: 10n, fees: 4n, reason: "close" } as never;
  const done = follow(gone, read({}, { trades: [trade] }));
  assert.deepEqual([done.price, done.net, done.text], [70n, 6n, undefined]);
  const stopped = follow(f, read({}, { trades: [{ ...(trade as object), reason: "stop-loss" } as never] }));
  assert.match(stopped.text!, /stop loss came first/);
  const unused = follow(f, read({}, { trades: [{ ...(trade as object), reason: "expired" } as never] }));
  assert.match(unused.text!, /account ended unused/);
});

test("a cancel counts from its price on, and says when the order filled first", () => {
  const f = flow({ ask: { kind: "cancel", order: 5 } });
  const ending = read({ orders: [order(5, entry("Limit"), 110n)] });
  assert.equal(follow(f, ending), f);
  assert.equal(follow({ ...f, from: undefined }, ending).from, 110n);
  assert.deepEqual(told(follow(f, read({}, end(CancelReason.User)))), ["done", "Cancelled."]);
  assert.equal(follow(f, read({ positions: [open(5)] })).phase, "rejected");
});

test("an outcome is owed once the account holds nothing of the request any more", () => {
  const s = (x: Partial<Reading["state"]> = {}) => read(x).state;
  assert.ok(owed(flow(), s()));
  assert.ok(!owed(flow(), s({ orders: [order(5)] })));
  // A state from before it landed says nothing.
  assert.ok(!owed(flow(), s({ next_id: 5 })));
  assert.ok(!owed(flow({ order: undefined }), s({ intents: [{} as never] })));
  assert.ok(owed(flow({ ask: { kind: "close", position: 3 }, phase: "filled" }), s()));
  assert.ok(!owed(flow({ phase: "rejected" }), s()));
});

test("a request whose outcome nobody can tell is let go after a while, and not before", () => {
  const s = read().state;
  const f = letGo(flow(), s, 1_000);
  assert.equal(f.owedSince, 1_000);
  assert.equal(letGo(f, s, 999 + OWED_MAX_MS), f);
  assert.deepEqual([letGo(f, s, 1_000 + OWED_MAX_MS).phase, isFor(letGo(f, s, 1_000 + OWED_MAX_MS), buy)], ["rejected", false]);
  // It is there again: the node was behind.
  assert.equal(letGo(f, { ...s, orders: [order(5)] }, 9e9).owedSince, undefined);
  const gone = letGo(flow({ ask: { kind: "close", position: 3 }, phase: "filled", owedSince: 0 }), s, OWED_MAX_MS);
  assert.equal(gone.phase, "filled");
  assert.ok(!owed(gone, s));
});

test("only the row that was clicked is busy", () => {
  const f = flow({ ask: { kind: "close", position: 3 }, phase: "submitting" });
  assert.ok(isFor(f, { kind: "close", position: 3 }));
  assert.ok(!isFor(f, { kind: "close", position: 4 }));
  assert.ok(!isFor(f, { kind: "exits", position: 3 }));
  assert.ok(!isFor({ ...f, phase: "filled" }, { kind: "close", position: 3 }));
  assert.ok(isSending(f) && !isSending({ ...f, phase: "waiting" }));
});

test("a row says why its last request was refused, until the next one", () => {
  const close = { kind: "close", position: 3 } as const;
  const refused = flow({ id: 1, ask: close, phase: "rejected", text: "no" });
  assert.equal(refusalOf([refused], { position: 3 }), refused);
  assert.equal(refusalOf([refused], { position: 4 }), undefined);
  // Its id is also that of the order that opened it, which is another row.
  assert.equal(refusalOf([refused], { order: 3 }), undefined);
  for (const phase of ["submitting", "waiting", "done"] as const) {
    assert.equal(refusalOf([refused, flow({ id: 2, ask: { kind: "exits", position: 3 }, phase })], { position: 3 }), undefined, phase);
  }
  // A request about something else changes nothing here.
  assert.equal(refusalOf([refused, flow({ id: 2, phase: "filled" })], { position: 3 }), refused);
  const cancel = flow({ id: 3, ask: { kind: "cancel", order: 5 }, phase: "rejected" });
  assert.equal(refusalOf([cancel], { order: 5 }), cancel);
  assert.equal(refusalOf([cancel], { position: 5 }), undefined);
});

test("messages come one at a time: the newest request, then refusals and results, newest first, then what waits", () => {
  const flows = [
    flow({ id: 1, phase: "waiting" }),
    flow({ id: 2, phase: "filled" }),
    flow({ id: 3, phase: "rejected" }),
    flow({ id: 4, phase: "filled" }),
    flow({ id: 5, phase: "waiting" }),
    flow({ id: 6, phase: "submitting" }),
  ];
  assert.deepEqual(queueOf(flows).map((f) => f.id), [6, 3, 4, 2, 5, 1]);
  // A refusal is answered by asking for the same again, and by nothing else.
  const other = { ...buy, market: 1 };
  assert.deepEqual(queueOf(asking(flows, other)).map((f) => f.id), [6, 3, 4, 2, 5, 1]);
  assert.deepEqual(queueOf(asking(flows, { ...buy, notional: 7n })).map((f) => f.id), [6, 4, 2, 5, 1]);
  const close = (position: number) => ({ kind: "close", position }) as const;
  const refused = [flow({ id: 1, ask: close(3), phase: "rejected" }), flow({ id: 2, ask: { kind: "exits", position: 3 }, phase: "rejected" })];
  assert.deepEqual(queueOf(asking(refused, close(4))).map((f) => f.id), [2, 1]);
  assert.deepEqual(queueOf(asking(refused, close(3))).map((f) => f.id), [2]);
  // One message for a cancel, not a second one for the order it ended.
  const pair = [flow({ id: 1, order: 5, phase: "done" }), flow({ id: 2, order: undefined, ask: { kind: "cancel", order: 5 }, phase: "done" })];
  assert.deepEqual(queueOf(pair).map((f) => f.id), [2]);
});

test("a history that does not explain the balance is read again", () => {
  const f = { tick: 30n, realized: 10n, fee: 1n } as never;
  const s = { cursor: 40n, balance: 1_009n };
  assert.equal(lacksFills({ complete: true, fills: [f] }, s, 1_000n), false);
  assert.equal(lacksFills({ complete: true, fills: [] }, s, 1_000n), true);
  // One that the state does not have yet is no gap, and an incomplete history cannot tell.
  assert.equal(lacksFills({ complete: true, fills: [f] }, { cursor: 20n, balance: 1_000n }, 1_000n), false);
  assert.equal(lacksFills({ complete: false, fills: [] }, s, 1_000n), false);
});

test("the countdown runs to the moment the price is final", () => {
  assert.equal(secondsLeft(100n, 5n, 98.2), 7);
  assert.equal(secondsLeft(100n, 5n, 200), 0);
});

const fill = (position: number, closing: boolean) => ({ order: position, position, closing, price: 1n }) as never;

test("a fill nobody on this page asked for is told once", () => {
  const h = { fills: [fill(5, false), fill(6, false), fill(5, true)], trades: [{ position: 5, net: 1n } as never], unfilled: [{ order: 7, reason: "margin", at: 1n, txHash: "" }] };
  const seen = new Set(["6:false"]);
  const news = unasked([flow()], h, seen);
  assert.deepEqual(news.map((n) => n.key), ["5:true", "no:7"]);
  assert.ok(news[0]!.trade);
  assert.deepEqual(unasked([flow()], h, seen), []);
});

test("a close that was refused does not hide the stop loss that closes the position later", () => {
  const h = { fills: [fill(3, true)], trades: [], unfilled: [] };
  const close = (phase: Flow["phase"]) => flow({ ask: { kind: "close", position: 3 }, phase });
  for (const phase of ["rejected", "done"] as const) assert.equal(unasked([close(phase)], h, new Set()).length, 1);
  for (const phase of ["waiting", "filled"] as const) assert.equal(unasked([close(phase)], h, new Set()).length, 0);
});

test("a refused request is told once, where it was made", () => {
  const h = { fills: [], trades: [], unfilled: [{ reason: "PositionNotFound", at: 9n, txHash: "", askedBy: "aa" }] };
  assert.equal(unasked([flow({ hash: "aa", phase: "rejected" })], h, new Set()).length, 0);
  assert.equal(unasked([flow({ hash: "bb", phase: "rejected" })], h, new Set()).length, 1);
  // Removing exits was over for this page once it was sent.
  assert.equal(unasked([flow({ hash: "aa", phase: "done", ask: { kind: "exits", position: 3 } })], h, new Set()).length, 1);
});
