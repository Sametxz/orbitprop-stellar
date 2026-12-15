import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, checkFill, engineFill, fillFee, firstTrigger, type Fill, type FillContext, type OrderReq } from "../src/index.js";

const RES = 10n;
const N = 1_000_0000000n; // 1,000 tokens
const fill = (over: Partial<Fill> = {}): Fill => ({
  order: 1,
  position: 1,
  market: 0,
  side: Side.Long,
  notional: N,
  price: 100n,
  tick: 50n,
  fee: fillFee(N, 450),
  realized: 0n,
  closing: false,
  ...over,
});
const open = (side = Side.Long): OrderReq => ({ tag: "Open", values: [{ market: 0, side, notional: N }] }) as unknown as OrderReq;
const limit = (price: bigint, side = Side.Long): OrderReq =>
  ({ tag: "Limit", values: [{ market: 0, side, notional: N, price }] }) as unknown as OrderReq;
const stop = (price: bigint, side = Side.Long): OrderReq =>
  ({ tag: "Stop", values: [{ market: 0, side, notional: N, price }] }) as unknown as OrderReq;
const brackets = (sl?: bigint, tp?: bigint): OrderReq =>
  ({ tag: "Brackets", values: [{ position: 1, stop_loss: sl, take_profit: tp }] }) as unknown as OrderReq;
/** Prices for ticks 30, 40, 50, ... */
const marks = (...m: Array<bigint | undefined>) => ({ from: 30n, resolution: RES, marks: m });
const ctx = (req: OrderReq, m: ReturnType<typeof marks>, activeFrom = 30n, extra: Partial<FillContext> = {}): FillContext => ({
  feePpm: 450,
  marks: m,
  placed: { req, activeFrom },
  ...extra,
});
const ok = (v: { problems: string[] }) => assert.deepEqual(v.problems, []);
const bad = (v: { problems: string[] }, re: RegExp) => assert.ok(v.problems.some((p) => re.test(p)), JSON.stringify(v.problems));

test("fee is rounded up, as the core charges it", () => {
  assert.equal(fillFee(1_000n, 450), 1n);
  assert.equal(fillFee(1_000_000n, 450), 450n);
  assert.equal(fillFee(0n, 450), 0n);
});

test("engineFill follows the engine's rules per order kind", () => {
  assert.equal(engineFill(open(), Side.Long, 100n), 100n);
  assert.equal(engineFill(limit(101n), Side.Long, 100n), 101n);
  assert.equal(engineFill(limit(99n), Side.Long, 100n), undefined);
  assert.equal(engineFill(limit(99n, Side.Short), Side.Short, 100n), 99n);
  assert.equal(engineFill(stop(99n), Side.Long, 100n), 100n);
  assert.equal(engineFill(stop(101n), Side.Long, 100n), undefined);
  // Crossed brackets: the stop loss goes first, at the tick price.
  assert.equal(engineFill(brackets(105n, 95n), Side.Long, 100n), 100n);
  assert.equal(engineFill(brackets(90n, 95n), Side.Long, 100n), 95n);
  assert.equal(engineFill(brackets(110n, 95n), Side.Short, 94n), 95n);
  assert.equal(engineFill(brackets(110n, 95n), Side.Short, 100n), undefined);
  assert.equal(engineFill("halt", Side.Long, 77n), 77n);
});

test("a market fill at its first priced tick passes; a later one does not", () => {
  ok(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n))));
  bad(checkFill(fill(), ctx(open(), marks(undefined, 98n, 100n))), /already have filled at tick 40/);
  bad(checkFill(fill({ price: 99n }), ctx(open(), marks(undefined, undefined, 100n))), /expected 100/);
  bad(checkFill(fill({ tick: 50n }), ctx(open(), marks(undefined, undefined, 100n), 60n)), /before the order was active/);
});

test("a limit fills at its own price, and not at the tick price", () => {
  // Long limit 101, tick at 100: fills at 101.
  ok(checkFill(fill({ price: 101n }), ctx(limit(101n), marks(105n, 103n, 100n))));
  // The same fill at the tick price is wrong (the false pass of the first version).
  bad(checkFill(fill({ price: 100n }), ctx(limit(101n), marks(105n, 103n, 100n))), /expected 101/);
  // Not triggered at this tick.
  bad(checkFill(fill({ price: 99n }), ctx(limit(99n), marks(105n, 103n, 100n))), /would not fill/);
  // It skipped an earlier trigger.
  bad(checkFill(fill({ price: 101n }), ctx(limit(101n), marks(105n, 101n, 100n))), /already have filled at tick 40/);
  // A stop fills at the tick once triggered.
  ok(checkFill(fill({ price: 106n }), ctx(stop(105n), marks(100n, 104n, 106n))));
  bad(checkFill(fill({ price: 105n }), ctx(stop(105n), marks(100n, 104n, 106n))), /expected 106/);
});

test("a fill must match its order or the position it closes", () => {
  bad(checkFill(fill({ notional: N * 2n, fee: fillFee(N * 2n, 450) }), ctx(open(), marks(undefined, undefined, 100n))), /does not match its order/);
  bad(checkFill(fill({ side: Side.Short }), ctx(open(), marks(undefined, undefined, 100n))), /does not match its order/);
  bad(checkFill(fill({ position: 2 }), ctx(open(), marks(undefined, undefined, 100n))), /opened position 2/);
  const opening = fill({ tick: 30n });
  const close = fill({ order: 3, closing: true, price: 110n, realized: 100_0000000n, tick: 50n });
  const closeReq = { tag: "Close", values: [1] } as unknown as OrderReq;
  ok(checkFill(close, ctx(closeReq, marks(undefined, undefined, 110n), 50n, { opening })));
  bad(checkFill({ ...close, realized: 101_0000000n }, ctx(closeReq, marks(undefined, undefined, 110n), 50n, { opening })), /realized/);
  bad(checkFill({ ...close, side: Side.Short }, ctx(closeReq, marks(undefined, undefined, 110n), 50n, { opening })), /position it closes/);
  bad(checkFill(fill({ fee: 1n }), ctx(open(), marks(undefined, undefined, 100n))), /fee/);
});

test("brackets: stop loss first, take profit at its price, never late", () => {
  const opening = fill({ tick: 30n });
  const sl = fill({ order: 2, closing: true, price: 94n, realized: -60_0000000n, tick: 50n });
  // Opened by a market order at 30: brackets act from tick 30 on.
  const c = (req: OrderReq, m: ReturnType<typeof marks>) => ctx(req, m, 40n, { opening, openingReq: open() });
  ok(checkFill(sl, c(brackets(95n, 120n), marks(100n, 99n, 94n))));
  // Take profit fills at its own price even when the tick is beyond it.
  const tp = fill({ order: 2, closing: true, price: 120n, realized: 200_0000000n, tick: 50n });
  ok(checkFill(tp, c(brackets(95n, 120n), marks(100n, 99n, 125n))));
  bad(checkFill({ ...tp, price: 125n, realized: 250_0000000n }, c(brackets(95n, 120n), marks(100n, 99n, 125n))), /expected 120/);
  // A stop loss that already triggered at tick 40 must not fill at 50.
  bad(checkFill(sl, c(brackets(99n, 120n), marks(100n, 99n, 94n))), /already have filled at tick 40/);
});

test("missing data is reported as unverified, not as a broken rule", () => {
  const v = checkFill(fill(), { feePpm: 450, placed: { req: open(), activeFrom: 30n } });
  assert.deepEqual(v.problems, []);
  assert.match(v.unverified[0]!, /no oracle price/);
  const close = checkFill(fill({ closing: true, order: 0, realized: 0n }), { feePpm: 450, marks: marks(undefined, undefined, 100n) });
  assert.deepEqual(close.problems, []);
  assert.match(close.unverified[0]!, /opened this position/);
  const orphan = checkFill(fill(), { feePpm: 450, marks: marks(undefined, undefined, 100n) });
  assert.deepEqual(orphan.problems, []);
  assert.match(orphan.unverified[0]!, /placed before the events read/);
});

test("an entry may wait while another open position has no price", () => {
  // Its own market traded through at tick 40, but another market was unpriced then.
  const waited = ctx(open(), marks(undefined, 98n, 100n), 30n, { othersPriced: (t) => t !== 40n });
  ok(checkFill(fill(), waited));
  // Priced at 40: a late fill.
  bad(checkFill(fill(), ctx(open(), marks(undefined, 98n, 100n), 30n, { othersPriced: () => true })), /already have filled at tick 40/);
  // Later early ticks are still found after a waited one.
  const limitWait = ctx(limit(101n), marks(100n, 100n, 100n), 30n, { othersPriced: (t) => t !== 30n });
  bad(checkFill(fill({ price: 101n }), limitWait), /already have filled at tick 40/);
});

test("a market order fills within its wait, and never after a cancel", () => {
  const late = ctx(open(), marks(undefined, undefined, 100n), 30n, { maxFillDelayTicks: 1 });
  bad(checkFill(fill(), late), /wait for a price ended \(40\)/);
  ok(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { maxFillDelayTicks: 2 })));
  bad(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { cancelledAt: 50n })), /cancelled at tick 50/);
});

test("firstTrigger finds a missed trigger and says when earlier ticks were not read", () => {
  const m = marks(100n, 99n, 94n);
  assert.deepEqual(firstTrigger(brackets(95n, 120n), Side.Long, m, 30n, 50n), { tick: 50n, fromRead: true });
  assert.equal(firstTrigger(brackets(95n, 120n), Side.Long, m, 30n, 40n).tick, undefined);
  assert.equal(firstTrigger(stop(99n, Side.Short), Side.Short, m, 10n, 50n).fromRead, false);
});
