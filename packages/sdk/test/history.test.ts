import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, Stage, balanceCurve, challengeAccounts, challengeTotals, historyOf, topTraders, tradeStats, tradesOf, unfilledOf, withEarlier, type Challenge, type OrdealEvent, type TimedFill } from "../src/index.js";
import { Breach, CancelReason, type OrderReq } from "@ordealprop/contracts/venue";

const fill = (f: Partial<TimedFill>): TimedFill => ({
  order: 1,
  position: 1,
  market: 0,
  side: Side.Long,
  notional: 1_000n,
  price: 100n,
  tick: 600n,
  fee: 1n,
  realized: 0n,
  closing: false,
  closedAt: 720,
  txHash: "aa",
  ...f,
});
const brackets = (stop_loss: bigint | null, take_profit: bigint | null, position = 1): OrderReq => ({
  tag: "Brackets",
  values: [{ position, stop_loss, take_profit }],
});

test("a closing fill becomes a trade with its opening fill", () => {
  const orders = new Map<number, OrderReq>([[2, { tag: "Close", values: [1] }]]);
  const [t] = tradesOf([fill({}), fill({ order: 2, closing: true, price: 110n, tick: 900n, realized: 100n, txHash: "bb" })], orders);
  assert.deepEqual(t, {
    position: 1, market: 0, side: Side.Long, notional: 1_000n, entry: 100n, openedAt: 600n, exit: 110n,
    closedAt: 900n, realized: 100n, fees: 2n, reason: "close", txHash: "bb",
  });
});

test("a trade opened before the events read has no entry", () => {
  const [t] = tradesOf([fill({ order: 2, closing: true, realized: 5n })], new Map());
  assert.equal(t!.entry, undefined);
  assert.equal(t!.fees, 2n, "both fills of a position cost the same");
});

test("why a trade closed: the account's end, stop loss or take profit, for both sides", () => {
  const reason = (f: Partial<TimedFill>, req?: OrderReq, expired?: boolean, reached = new Map()) =>
    tradesOf([fill({ order: 9, closing: true, ...f })], new Map(req ? [[9, req]] : []), expired, reached)[0]!.reason;
  assert.equal(reason({ order: 0 }), "halt");
  assert.equal(reason({ order: 0 }, undefined, true), "expired");
  assert.equal(reason({ price: 94n }, brackets(95n, 110n), true), "stop-loss");
  assert.equal(reason({ price: 94n }, brackets(95n, 110n)), "stop-loss");
  assert.equal(reason({ price: 110n }, brackets(95n, 110n)), "take-profit");
  assert.equal(reason({ price: 106n, side: Side.Short }, brackets(105n, 90n)), "stop-loss");
  assert.equal(reason({ price: 90n, side: Side.Short }, brackets(105n, 90n)), "take-profit");
  assert.equal(reason({ price: 110n }, brackets(null, 110n)), "take-profit");
  // A stop loss closes at the price after the one that reached it, which can be any, even better than the entry.
  assert.equal(reason({ price: 97n }, brackets(95n, 110n)), "stop-loss");
  assert.equal(reason({ price: 110n }, brackets(95n, 110n), false, new Map([[9, {}]])), "stop-loss");
});

test("statistics count fees and group by the closing day", () => {
  const day = 86_400n;
  const trades = tradesOf(
    [
      fill({}),
      fill({ order: 2, closing: true, realized: 100n, tick: 900n }),
      fill({ order: 3, position: 3 }),
      fill({ order: 4, position: 3, closing: true, realized: -50n, tick: day + 600n }),
      // Realized 2 but paid 2 in fees: neither a win nor a loss.
      fill({ order: 5, position: 5 }),
      fill({ order: 6, position: 5, closing: true, realized: 2n, tick: day + 900n }),
    ],
    new Map(),
  );
  const s = tradeStats(trades);
  assert.deepEqual([s.trades, s.wins, s.losses, s.net, s.fees], [3, 1, 1, 46n, 6n]);
  assert.deepEqual([s.averageWin, s.averageLoss, s.best, s.worst], [98n, -52n, 98n, -52n]);
  assert.deepEqual([...s.days], [["1970-01-01", { net: 98n, trades: 1 }], ["1970-01-02", { net: -52n, trades: 2 }]]);
  assert.equal(tradeStats([]).trades, 0);
});

test("the balance curve adds each fill's result, one point per tick", () => {
  const fills = [fill({}), fill({ order: 2, position: 2 }), fill({ order: 3, closing: true, realized: -10n, tick: 900n })];
  assert.deepEqual(balanceCurve(1_000n, fills), [{ tick: 600n, balance: 998n }, { tick: 900n, balance: 987n }]);
});

test("totals over challenges", () => {
  const ch = (c: Partial<Challenge>): Challenge => ({
    id: 1n, trader: "GA", product: 0, account: 1n, phase2: 0n, stage: Stage.Phase1, fee: 10n, joined_at: 1n,
    funded_at: 0n, reserved: 8n, claimed: 0n, paid: 0n, last_claim_at: 0n, ...c,
  });
  const all = [
    ch({}),
    ch({ id: 2n, trader: "GB", stage: Stage.Funded, funded_at: 5n, reserved: 3n, paid: 5n }),
    // Funded once, then broke a limit.
    ch({ id: 4n, trader: "GB", stage: Stage.Failed, funded_at: 5n, reserved: 0n, paid: 1n }),
    ch({ id: 5n, trader: "GC", stage: Stage.Failed, reserved: 0n }),
    // Funded and paid, then not used any more.
    ch({ id: 6n, trader: "GD", stage: Stage.Expired, funded_at: 5n, reserved: 0n, paid: 2n }),
  ];
  const t = challengeTotals(all);
  assert.deepEqual([t.challenges, t.open, t.everFunded, t.traders], [5, 2, 3, 4]);
  assert.deepEqual([t.fees, t.paid, t.reserved], [50n, 8n, 11n]);
  assert.deepEqual(t.stages, { [Stage.Phase1]: 1, [Stage.Phase2]: 0, [Stage.Funded]: 1, [Stage.Failed]: 2, [Stage.Expired]: 1 });
  assert.deepEqual(topTraders(all), [{ trader: "GB", paid: 6n, challenges: 2 }, { trader: "GD", paid: 2n, challenges: 1 }]);
});

test("a challenge's accounts, in order", () => {
  const at = (c: Partial<Challenge>) => challengeAccounts({ id: 1n, phase2: 0n, account: 1n, funded_at: 0n, ...c });
  assert.deepEqual(at({}), [{ stage: Stage.Phase1, account: 1n }]);
  assert.deepEqual(at({ phase2: 4n, account: 4n }), [{ stage: Stage.Phase1, account: 1n }, { stage: Stage.Phase2, account: 4n }]);
  assert.deepEqual(at({ phase2: 4n, account: 9n, funded_at: 5n }).map((a) => a.account), [1n, 4n, 9n]);
});

const open: OrderReq = { tag: "Open", values: [{ market: 0, side: Side.Long, notional: 1_000n }] };
const event = (name: string, data: object, txHash = "cc") =>
  ({ source: "venue", event: { name, data: { account: 1n, ...data } }, meta: { id: "", ledger: 1, closedAt: 1, txHash } }) as OrdealEvent;

test("the history says how every order ended, and what ended the account", () => {
  const h = historyOf([
    event("AccountOpened", {}),
    event("OrderPlaced", { order: 1, req: open }),
    event("OrderPlaced", { order: 2, req: brackets(90n, null) }),
    event("OrderCancelled", { order: 2, reason: CancelReason.User, tick: 600n }),
    event("OrderPlaced", { order: 3, req: open }),
    event("OrderCancelled", { order: 3, reason: CancelReason.Margin, tick: 900n }),
    event("AccountHalted", { tick: 1_200n, equity: 940n, breach: Breach.Trailing }),
  ]);
  assert.ok(h.complete);
  assert.deepEqual([...h.orders.keys()], [1, 2, 3]);
  assert.deepEqual([...h.cancelled], [[2, CancelReason.User], [3, CancelReason.Margin]]);
  // The trader's own cancel is no news to the trader.
  assert.deepEqual(h.unfilled.map((u) => u.order), [3]);
  assert.deepEqual(h.halt, { tick: 1_200n, equity: 940n, breach: Breach.Trailing });
  assert.equal(h.expired, undefined);
});

test("an account nobody used ended for that, and so did its positions", () => {
  const f = { position: 1, market: 0, side: Side.Long, notional: 1_000n, price: 100n, fee: 1n, realized: 0n, tick: 600n };
  const h = historyOf([
    event("AccountOpened", {}),
    event("OrderPlaced", { order: 1, req: open }),
    event("OrderFilled", { ...f, order: 1, closing: false }),
    event("AccountExpired", { tick: 9_000n, equity: 998n }),
    event("OrderFilled", { ...f, order: 0, closing: true, tick: 9_000n }),
  ]);
  assert.deepEqual(h.expired, { tick: 9_000n, equity: 998n });
  assert.equal(h.halt, undefined);
  assert.deepEqual(h.trades.map((t) => [t.reason, t.closedAt]), [["expired", 9_000n]]);
});

test("a refused request names what was asked for, and the transaction that asked", () => {
  const h = historyOf([
    event("IntentQueued", { at: 700n, req: { tag: "Place", values: [open] } }, "q1"),
    event("IntentQueued", { at: 705n, req: { tag: "Cancel", values: [4] } }, "q2"),
    event("IntentRejected", { at: 705n, error: 16 }),
    event("IntentRejected", { at: 700n, error: 16 }),
    // Queued before the events read.
    event("IntentRejected", { at: 100n, error: 16 }),
  ]);
  assert.deepEqual(h.unfilled.map((u) => [u.askedBy, u.req]), [["q2", undefined], ["q1", open], [undefined, undefined]]);
});

test("entries that never filled say why; the trader's own cancels are left out", () => {
  const orders = new Map([[4, open]]);
  const cancelled = (reason: CancelReason) => unfilledOf(event("OrderCancelled", { order: 4, reason, tick: 900n }), orders);
  assert.deepEqual(cancelled(CancelReason.Margin), { order: 4, req: open, reason: "margin", at: 900n, txHash: "cc" });
  assert.equal(cancelled(CancelReason.NoPrice)!.reason, "no-price");
  assert.equal(cancelled(CancelReason.User), undefined);
  assert.equal(cancelled(CancelReason.PositionGone), undefined);
  assert.equal(unfilledOf(event("IntentRejected", { at: 700n, error: 16 }), orders)!.reason, "InvalidPrice");
  assert.equal(unfilledOf(event("OrderPlaced", { order: 5 }), orders), undefined);
});

test("a chart takes the prices from before an archive began from the one it replaced, and keeps its gaps", () => {
  const at = (marks: Array<bigint | undefined>) => ({ from: 3_000n, resolution: 300n, marks });
  const u = undefined;
  // The own archive begins at the third tick and has a gap at the fifth.
  const joined = withEarlier(at([u, u, 30n, 40n, u, 60n]), [at([u, 2n, 3n, 4n, 5n]), at([1n, 1n])]);
  assert.deepEqual(joined.marks, [1n, 2n, 30n, 40n, u, 60n]);
  assert.equal(joined.own, 3_600n);
  // Nothing of its own yet: all of it is from before.
  const before = withEarlier(at([u, u]), [at([1n, 2n, 3n])]);
  assert.deepEqual(before.marks, [1n, 2n, 3n]);
  assert.equal(before.own, 3_900n);
  assert.equal(withEarlier(at([u, u]), [at([u])]).own, undefined);
  assert.deepEqual(withEarlier(at([7n, u]), []), { ...at([7n, u]), own: 3_000n });
});
