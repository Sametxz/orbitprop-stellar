import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, equityCurve, withUnwritten, type Fill, type Marks, type OrbitEvent } from "../src/index.js";

const fill = (f: Partial<Fill>): Fill => ({ order: 1, position: 1, market: 0, side: Side.Long, notional: 1_000n, price: 100n, tick: 20n, fee: 2n, realized: 0n, closing: false, ...f });
const marks = (...m: (bigint | undefined)[]): Map<number, Marks> => new Map([[0, { from: 10n, resolution: 10n, marks: m }]]);

test("equity follows the price while a position is open, and the balance after it", () => {
  const fills = [fill({}), fill({ order: 2, closing: true, tick: 40n, price: 120n, realized: 200n })];
  assert.deepEqual(equityCurve(5_000n, fills, marks(100n, 100n, 110n, 120n, 90n), [10n, 20n, 30n, 40n, 50n]), [
    { tick: 10n, equity: 5_000n, balance: 5_000n },
    { tick: 20n, equity: 4_998n, balance: 4_998n },
    { tick: 30n, equity: 5_098n, balance: 4_998n },
    { tick: 40n, equity: 5_196n, balance: 5_196n },
    { tick: 50n, equity: 5_196n, balance: 5_196n },
  ]);
});

test("a tick without a price for an open position is left out, not guessed", () => {
  const curve = equityCurve(5_000n, [fill({})], marks(100n, 100n, undefined, 110n), [20n, 30n, 40n]);
  assert.deepEqual(curve.map((p) => p.tick), [20n, 40n]);
  // Ticks may be a sample: fills in between still count.
  assert.deepEqual(equityCurve(5_000n, [fill({ tick: 30n })], marks(100n, 100n, 100n, 110n), [10n, 40n]).map((p) => p.equity), [5_000n, 5_098n]);
});

test("events a transaction has written meanwhile are not counted twice", () => {
  const e = (order: number, txHash: string) =>
    ({ source: "venue", event: { name: "OrderFilled", data: { account: 1n, order, tick: 20n } }, meta: { id: "", ledger: 1, closedAt: 1, txHash } }) as unknown as OrbitEvent;
  const all = withUnwritten([e(1, "aa"), e(2, "bb")], [e(2, ""), e(3, "")]);
  assert.deepEqual(all.map((x) => x.meta.txHash), ["aa", "bb", ""]);
});
