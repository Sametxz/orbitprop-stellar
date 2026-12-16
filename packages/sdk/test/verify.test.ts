import assert from "node:assert/strict";
import { test } from "node:test";
import { STALE_SECS, Side, checkFill, engineFill, fillFee, firstTrigger, lastMark, type Fill, type FillContext, type OrderReq } from "../src/index.js";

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

test("engineFill follows the engine's rules per order kind", () => {
  const at = (req: OrderReq | "end", side: Side, price: bigint) => engineFill(req, side, 50n, { price, at: 50n });
  assert.equal(at(open(), Side.Long, 100n), 100n);
  assert.equal(at(limit(101n), Side.Long, 100n), 101n);
  assert.equal(at(limit(99n), Side.Long, 100n), undefined);
  assert.equal(at(limit(99n, Side.Short), Side.Short, 100n), 99n);
  assert.equal(at(stop(99n), Side.Long, 100n), 100n);
  assert.equal(at(stop(101n), Side.Long, 100n), undefined);
  // Crossed brackets: the stop loss goes first, at the tick price.
  assert.equal(at(brackets(105n, 95n), Side.Long, 100n), 100n);
  assert.equal(at(brackets(90n, 95n), Side.Long, 100n), 95n);
  assert.equal(at(brackets(110n, 95n), Side.Short, 94n), 95n);
  assert.equal(at(brackets(110n, 95n), Side.Short, 100n), undefined);
  assert.equal(at("end", Side.Long, 77n), 77n);
});

test("without a price nothing fills but the end, and after a day a close", () => {
  const last = { price: 100n, at: 50n };
  const day = 50n + STALE_SECS;
  for (const req of [open(), limit(101n), stop(99n), brackets(105n, 95n)]) assert.equal(engineFill(req, Side.Long, day, last), undefined);
  assert.equal(engineFill(close, Side.Long, day - 1n, last), undefined);
  assert.equal(engineFill(close, Side.Long, day, last), 100n);
  assert.equal(engineFill("end", Side.Long, 60n, last), 100n);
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
  const closing = fill({ order: 3, closing: true, price: 110n, realized: 100_0000000n, tick: 50n });
  ok(checkFill(closing, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })));
  bad(checkFill({ ...closing, realized: 101_0000000n }, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })), /realized/);
  bad(checkFill({ ...closing, side: Side.Short }, ctx(close, marks(undefined, undefined, 110n), 50n, { opening })), /position it closes/);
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
});

test("firstTrigger finds a missed trigger and says when earlier ticks were not read", () => {
  const m = marks(100n, 99n, 94n);
  assert.deepEqual(firstTrigger(brackets(95n, 120n), Side.Long, m, 30n, 50n), { tick: 50n, fromRead: true });
  assert.equal(firstTrigger(brackets(95n, 120n), Side.Long, m, 30n, 40n).tick, undefined);
  assert.equal(firstTrigger(stop(99n, Side.Short), Side.Short, m, 10n, 50n).fromRead, false);
});
