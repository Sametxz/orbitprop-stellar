import assert from "node:assert/strict";
import { test } from "node:test";
import { STALE_SECS, Side, checkFill, engineStep, fillFee, followOrder, lastMark, type Fill, type FillContext, type OrderReq } from "../src/index.js";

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
const close = { tag: "Close", values: [1] } as unknown as OrderReq;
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

test("engineStep follows the engine's rules per order kind", () => {
  const at = (req: OrderReq | "end", side: Side, price: bigint, reached = false) => {
    const s = engineStep(req, side, 50n, { price, at: 50n }, reached);
    return s && [s.does, s.price];
  };
  assert.deepEqual(at(open(), Side.Long, 100n), ["fill", 100n]);
  assert.deepEqual(at(limit(101n), Side.Long, 100n), ["fill", 101n]);
  assert.equal(at(limit(99n), Side.Long, 100n), undefined);
  assert.deepEqual(at(limit(99n, Side.Short), Side.Short, 100n), ["fill", 99n]);
  // The price that reaches a stop does not fill it; the next one does, whatever it is.
  assert.deepEqual(at(stop(99n), Side.Long, 100n), ["reach", 100n]);
  assert.deepEqual(at(stop(99n), Side.Long, 90n, true), ["fill", 90n]);
  assert.equal(at(stop(101n), Side.Long, 100n), undefined);
  assert.deepEqual(at(stop(101n, Side.Short), Side.Short, 100n), ["reach", 100n]);
  // Crossed brackets: the stop loss goes first.
  assert.deepEqual(at(brackets(105n, 95n), Side.Long, 100n), ["reach", 100n]);
  assert.deepEqual(at(brackets(105n, 95n), Side.Long, 120n, true), ["fill", 120n]);
  assert.deepEqual(at(brackets(90n, 95n), Side.Long, 100n), ["fill", 95n]);
  assert.deepEqual(at(brackets(110n, 95n), Side.Short, 94n), ["fill", 95n]);
  assert.equal(at(brackets(110n, 95n), Side.Short, 100n), undefined);
  assert.deepEqual(at(brackets(110n, 95n), Side.Short, 110n), ["reach", 110n]);
  assert.deepEqual(at("end", Side.Long, 77n), ["fill", 77n]);
});

test("without a price nothing fills but the end, and after a day a close or a reached stop loss", () => {
  const last = { price: 100n, at: 50n };
  const day = 50n + STALE_SECS;
  const filled = { does: "fill", price: 100n };
  for (const req of [open(), limit(101n), stop(99n), brackets(105n, 95n)]) assert.equal(engineStep(req, Side.Long, day, last), undefined);
  assert.equal(engineStep(stop(99n), Side.Long, day, last, true), undefined);
  for (const [req, reached] of [[close, false], [brackets(105n), true]] as const) {
    assert.equal(engineStep(req, Side.Long, day - 1n, last, reached), undefined);
    assert.deepEqual(engineStep(req, Side.Long, day, last, reached), filled);
  }
  assert.deepEqual(engineStep("end", Side.Long, 60n, last), filled);
});

test("the last price is found across gaps, and only among the ticks read", () => {
  const m = marks(undefined, 98n, undefined, undefined);
  assert.equal(lastMark(m, 30n), undefined);
  assert.deepEqual(lastMark(m, 60n), { price: 98n, at: 40n });
  assert.equal(lastMark(m, 70n), undefined, "not read");
  assert.equal(lastMark(m, 45n), undefined, "not a tick");
});

test("a close in a market without prices for a day fills at the last one, at the first tick it may", () => {
  // Half a day between ticks: the last price is from tick 0, so a close fills at 86,400.
  const half = STALE_SECS / 2n;
  const m = { from: 0n, resolution: half, marks: [100n, undefined, undefined, undefined] };
  const opening = fill({ tick: 0n });
  const c: FillContext = { feePpm: 450, marks: m, placed: { req: close, activeFrom: half }, opening, maxFillDelayTicks: 3 };
  const at = (tick: bigint, price = 100n) => checkFill(fill({ order: 2, closing: true, tick, price }), c);
  ok(at(2n * half));
  bad(at(half), /would not fill at tick 43200 \(no oracle price; the last was 100 at tick 0\)/);
  bad(at(3n * half), /already have filled at tick 86400/);
  bad(at(2n * half, 101n), /expected 100/);
});

test("nothing but the end fills once the account's time has run out", () => {
  ok(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { expiry: 60n })));
  bad(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { expiry: 50n })), /time had run out at tick 50/);
  const end = fill({ order: 0, closing: true, price: 98n, realized: -20_0000000n });
  ok(checkFill(end, { feePpm: 450, marks: marks(100n, 98n, undefined), opening: fill({ tick: 30n }), expiry: 50n }));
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
  // It skipped an earlier tick.
  bad(checkFill(fill({ price: 101n }), ctx(limit(101n), marks(105n, 101n, 100n))), /already have filled at tick 40/);
});

test("a stop fills at the price after the one that reached it, and an event says which that was", () => {
  const m = marks(100n, 106n, 103n, 107n);
  const reached = { tick: 40n, price: 106n };
  const c = (extra: Partial<FillContext> = {}) => ctx(stop(105n), m, 30n, { reached, maxFillDelayTicks: 2, ...extra });
  ok(checkFill(fill({ price: 103n }), c()));
  // At the price that reached it, at its own price, or a tick late.
  bad(checkFill(fill({ price: 106n, tick: 40n }), c()), /would not fill at tick 40/);
  bad(checkFill(fill({ price: 105n }), c()), /expected 103/);
  bad(checkFill(fill({ price: 107n, tick: 60n }), c()), /already have filled at tick 50/);
  // The event is missing, or says something else.
  bad(checkFill(fill({ price: 103n }), c({ reached: undefined })), /reached at tick 40 \(price 106\), but no event says so/);
  bad(checkFill(fill({ price: 103n }), c({ reached: { tick: 40n, price: 105n } })), /says that its stop was reached at tick 40 \(price 105\), but that was/);
  bad(checkFill(fill({ price: 100n, tick: 30n }), ctx(open(), m, 30n, { reached })), /but no price reached it/);
  // It waits for the next price as long as a market order would.
  const gap = (n: number) => marks(106n, ...Array.from({ length: n }, () => undefined), 103n);
  const waited = (n: number) => checkFill(fill({ price: 103n, tick: 40n + BigInt(n) * RES }), ctx(stop(105n), gap(n), 30n, { reached: { tick: 30n, price: 106n }, maxFillDelayTicks: 2 }));
  ok(waited(2));
  bad(waited(3), /wait for a price ended \(60\)/);
});

test("what is not read of a stop's prices is taken from its event, and said", () => {
  // It was reached at tick 20; the prices read begin at 30.
  const v = checkFill(fill({ price: 103n, tick: 30n }), ctx(stop(105n), marks(103n, 99n), 10n, { reached: { tick: 20n, price: 106n } }));
  assert.deepEqual(v, { problems: [], unverified: ["earlier ticks were not read"] });
  // An event from before the order counted is no excuse for a fill.
  bad(checkFill(fill({ price: 103n, tick: 30n }), ctx(stop(105n), marks(103n, 99n), 30n, { reached: { tick: 20n, price: 106n } })), /would not fill/);
});

test("a fill must match its order or the position it closes", () => {
  bad(checkFill(fill({ notional: N * 2n, fee: fillFee(N * 2n, 450) }), ctx(open(), marks(undefined, undefined, 100n))), /does not match its order/);
  bad(checkFill(fill({ side: Side.Short }), ctx(open(), marks(undefined, undefined, 100n))), /does not match its order/);
  bad(checkFill(fill({ position: 2 }), ctx(open(), marks(undefined, undefined, 100n))), /opened position 2/);
  const opening = fill({ tick: 30n });
  const closing = fill({ order: 3, closing: true, price: 110n, realized: 100_0000000n, tick: 50n });
  ok(checkFill(closing, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })));
  bad(checkFill({ ...closing, realized: 101_0000000n }, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })), /realized/);
  bad(checkFill({ ...closing, side: Side.Short }, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })), /position it closes/);
  bad(checkFill(fill({ fee: 1n }), ctx(open(), marks(undefined, undefined, 100n))), /fee/);
});

test("brackets: stop loss first and one price later, take profit at its price, never late", () => {
  const opening = fill({ tick: 30n });
  const sl = fill({ order: 2, closing: true, price: 94n, realized: -60_0000000n, tick: 50n });
  // Opened by a market order at 30: brackets act from tick 30 on, these from 40.
  const c = (req: OrderReq, m: ReturnType<typeof marks>, price?: bigint) =>
    ctx(req, m, 40n, { opening, openingReq: open(), reached: price === undefined ? undefined : { tick: 40n, price } });
  ok(checkFill(sl, c(brackets(95n, 120n), marks(100n, 93n, 94n), 93n)));
  // Also if the next price would have been a take profit.
  const up = { ...sl, price: 125n, realized: 250_0000000n };
  ok(checkFill(up, c(brackets(95n, 120n), marks(100n, 93n, 125n), 93n)));
  bad(checkFill({ ...up, price: 120n, realized: 200_0000000n }, c(brackets(95n, 120n), marks(100n, 93n, 125n), 93n)), /expected 125/);
  bad(checkFill(sl, c(brackets(95n, 120n), marks(100n, 99n, 94n))), /would not fill at tick 50/);
  // Take profit fills at its own price even when the tick is beyond it.
  const tp = fill({ order: 2, closing: true, price: 120n, realized: 200_0000000n, tick: 50n });
  ok(checkFill(tp, c(brackets(95n, 120n), marks(100n, 99n, 125n))));
  bad(checkFill({ ...tp, price: 125n, realized: 250_0000000n }, c(brackets(95n, 120n), marks(100n, 99n, 125n))), /expected 120/);
  bad(checkFill(tp, c(brackets(95n, 120n), marks(100n, 121n, 125n))), /already have filled at tick 40/);
});

test("brackets act on the tick their position opens at, unless a limit opened it", () => {
  const opening = fill({ tick: 30n });
  // The price at the opening reaches the stop loss.
  const m = marks(94n, 96n, 93n);
  const at = (openingReq: OrderReq | undefined, tick: bigint, price: bigint, seen: bigint, seenPrice: bigint) =>
    checkFill(fill({ order: 2, closing: true, tick, price, realized: ((price - 100n) * N) / 100n }), ctx(brackets(95n), m, 30n, { opening, openingReq, reached: { tick: seen, price: seenPrice } }));
  for (const req of [open(), stop(90n), undefined]) ok(at(req, 40n, 96n, 30n, 94n));
  bad(at(limit(100n), 40n, 96n, 30n, 94n), /would not fill at tick 40/);
  // One whose position a limit opened looks at the next price first.
  const later = marks(94n, 95n, 93n);
  ok(checkFill(fill({ order: 2, closing: true, tick: 50n, price: 93n, realized: -70_0000000n }), ctx(brackets(95n), later, 30n, { opening, openingReq: limit(100n), reached: { tick: 40n, price: 95n } })));
});

test("missing data is reported as unverified, not as a broken rule", () => {
  const v = checkFill(fill(), { feePpm: 450, placed: { req: open(), activeFrom: 30n } });
  assert.deepEqual(v.problems, []);
  assert.match(v.unverified[0]!, /no oracle price/);
  const ended = checkFill(fill({ closing: true, order: 0, realized: 0n }), { feePpm: 450, marks: marks(undefined, undefined, 100n) });
  assert.deepEqual(ended.problems, []);
  assert.match(ended.unverified[0]!, /opened this position/);
  const orphan = checkFill(fill(), { feePpm: 450, marks: marks(undefined, undefined, 100n) });
  assert.deepEqual(orphan.problems, []);
  assert.match(orphan.unverified[0]!, /placed before the events read/);
});

test("a market order fills within its wait, and never after a cancel", () => {
  const late = ctx(open(), marks(undefined, undefined, 100n), 30n, { maxFillDelayTicks: 1 });
  bad(checkFill(fill(), late), /wait for a price ended \(40\)/);
  ok(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { maxFillDelayTicks: 2 })));
  bad(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { cancelledAt: 50n })), /cancelled at tick 50/);
  for (const by of ["its trader", "later brackets"] as const) {
    bad(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { dropped: { from: fill().tick, by } })), new RegExp(`filled although ${by} had ended it from tick`));
    assert.deepEqual(checkFill(fill(), ctx(open(), marks(undefined, undefined, 100n), 30n, { dropped: { from: fill().tick + 1n, by } })).problems, []);
  }
});

test("followOrder says where an order's stop was reached, where it fills and when it gives up", () => {
  const m = marks(100n, 94n, undefined, undefined, 97n);
  const sl = brackets(95n, 120n);
  const reached = { tick: 40n, price: 94n };
  assert.deepEqual(followOrder(sl, Side.Long, m, 30n, 30n), { reached: undefined });
  assert.deepEqual(followOrder(sl, Side.Long, m, 30n, 60n, 0), { reached });
  assert.deepEqual(followOrder(sl, Side.Long, m, 30n, 70n, 0), { reached, fill: { tick: 70n, price: 97n } }, "a stop loss never gives up");
  const short = stop(95n, Side.Short);
  assert.deepEqual(followOrder(short, Side.Short, m, 30n, 70n, 2), { reached, fill: { tick: 70n, price: 97n } });
  assert.deepEqual(followOrder(short, Side.Short, m, 30n, 70n, 1), { reached, gaveUp: 60n });
  assert.deepEqual(followOrder(open(), Side.Long, m, 50n, 70n, 0), { reached: undefined, gaveUp: 50n });
  // Nothing is concluded from ticks that were not read.
  assert.deepEqual(followOrder(open(), Side.Long, marks(undefined), 30n, 70n, 2), { reached: undefined });
});
