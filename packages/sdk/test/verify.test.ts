import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, checkFill, fillFee, type Fill, type OrderReq } from "../src/index.js";

const fill = (over: Partial<Fill> = {}): Fill => ({
  order: 1,
  position: 1,
  market: 0,
  side: Side.Long,
  notional: 1_000_0000000n,
  price: 100n,
  tick: 50n,
  fee: fillFee(1_000_0000000n, 450),
  realized: 0n,
  closing: false,
  ...over,
});
const open: OrderReq = { tag: "Open", values: [{ market: 0, side: Side.Long, notional: 1n }] } as unknown as OrderReq;
const limit = (price: bigint, side = Side.Long): OrderReq =>
  ({ tag: "Limit", values: [{ market: 0, side, notional: 1n, price }] }) as unknown as OrderReq;
const tp = (take_profit: bigint): OrderReq =>
  ({ tag: "Brackets", values: [{ position: 1, stop_loss: undefined, take_profit }] }) as unknown as OrderReq;
const ctx = { feePpm: 450 };

test("fee is rounded up, as the core charges it", () => {
  assert.equal(fillFee(1_000n, 450), 1n); // 0.45 -> 1
  assert.equal(fillFee(1_000_000n, 450), 450n);
  assert.equal(fillFee(0n, 450), 0n);
});

test("a market fill at the tick price after the order is active passes", () => {
  assert.deepEqual(checkFill(fill(), { ...ctx, tickPrice: 100n, placed: { req: open, activeFrom: 50n } }), []);
});

test("a fill at another price, before its order is active, or with a wrong fee is caught", () => {
  const p = checkFill(fill({ price: 99n, fee: 1n }), { ...ctx, tickPrice: 100n, placed: { req: open, activeFrom: 60n } });
  assert.equal(p.length, 3);
  assert.match(p[0]!, /neither the tick price/);
  assert.match(p[1]!, /before the order was active/);
  assert.match(p[2]!, /fee/);
  assert.match(checkFill(fill(), { ...ctx })[0]!, /no oracle price/);
});

test("limit and take-profit fills use their own price, never better than the tick", () => {
  // Long limit at 101 filled when the tick traded at 100: the buyer pays 101 (worse), allowed.
  assert.deepEqual(checkFill(fill({ price: 101n }), { ...ctx, tickPrice: 100n, placed: { req: limit(101n), activeFrom: 0n } }), []);
  // At 99 it would be better than the tick for a buyer: caught.
  assert.match(
    checkFill(fill({ price: 99n }), { ...ctx, tickPrice: 100n, placed: { req: limit(99n), activeFrom: 0n } })[0]!,
    /better for the trader/,
  );
  // Short limit: selling higher than the tick is better, so caught; lower is allowed.
  assert.match(
    checkFill(fill({ side: Side.Short, price: 101n }), { ...ctx, tickPrice: 100n, placed: { req: limit(101n, Side.Short), activeFrom: 0n } })[0]!,
    /better for the trader/,
  );
  // Take profit closing a long sells at its price, at or below the tick.
  const close = fill({ closing: true, price: 110n, realized: 100_0000000n });
  assert.deepEqual(checkFill(close, { ...ctx, tickPrice: 112n, entry: 100n, placed: { req: tp(110n), activeFrom: 0n } }), []);
  assert.match(
    checkFill(close, { ...ctx, tickPrice: 108n, entry: 100n, placed: { req: tp(110n), activeFrom: 0n } })[0]!,
    /better for the trader/,
  );
});

test("a close must realize exactly the PnL from its entry", () => {
  const close = fill({ closing: true, price: 110n, realized: 100_0000000n });
  assert.deepEqual(checkFill(close, { ...ctx, tickPrice: 110n, entry: 100n }), []);
  assert.match(checkFill({ ...close, realized: 101_0000000n }, { ...ctx, tickPrice: 110n, entry: 100n })[0]!, /realized/);
  assert.match(checkFill(close, { ...ctx, tickPrice: 110n })[0]!, /opening fill/);
  assert.match(checkFill(fill({ realized: 5n }), { ...ctx, tickPrice: 100n })[0]!, /opening fill realized/);
});
