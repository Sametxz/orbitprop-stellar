import assert from "node:assert/strict";
import { test } from "node:test";
import { Side, equityCurve, openBefore, withUnwritten, type Fill, type Marks, type OrdealEvent, type TimedFill } from "../src/index.js";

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

test("without a price a position counts at the last one; a tick is left out if none was read", () => {
  const curve = equityCurve(5_000n, [fill({})], marks(100n, 100n, 90n, undefined, 110n), [20n, 30n, 40n, 50n]);
  assert.deepEqual(curve.map((p) => [p.tick, p.equity]), [[20n, 4_998n], [30n, 4_898n], [40n, 4_898n], [50n, 5_098n]]);
  assert.deepEqual(equityCurve(5_000n, [fill({})], marks(undefined, undefined, undefined, 110n), [20n, 30n, 40n]).map((p) => p.tick), [40n]);
  // Ticks may be a sample: fills in between still count.
  assert.deepEqual(equityCurve(5_000n, [fill({ tick: 30n })], marks(100n, 100n, 100n, 110n), [10n, 40n]).map((p) => p.equity), [5_000n, 5_098n]);
});

test("positions from before the events read are in the curve from its first point", () => {
  const closed = fill({ order: 7, position: 3, closing: true, tick: 30n, price: 120n, realized: 200n }) as TimedFill;
  const now = [
    { id: 4, market: 0, side: Side.Short, notional: 500n, entry: 110n, mark: 120n, marked_at: 30n },
    { id: 9, market: 0, side: Side.Long, notional: 1n, entry: 1n, mark: 120n, marked_at: 30n },
  ];
  // Order 9 is one of those read, so its position is newer than the fills, not older.
  const h = { fills: [closed], orders: new Map([[9, {} as never]]), complete: false };
  const held = openBefore(h, now);
  assert.deepEqual(held.map((p) => [p.position, p.price]), [[4, 110n], [3, 100n]]);
  const [first, last] = equityCurve(1_000n, h.fills, marks(110n, 110n, 120n), [10n, 30n], held);
  assert.deepEqual([first!.equity, first!.balance], [1_100n, 1_000n]);
  // The long was closed at its profit of 200 less the fee; the short still loses 10 in 110.
  assert.deepEqual([last!.equity, last!.balance], [1_198n - 46n, 1_198n]);
  const short = { ...closed, side: Side.Short, price: 80n } as TimedFill;
  assert.equal(openBefore({ ...h, fills: [short] }, [])[0]!.price, 100n);
  assert.deepEqual(openBefore({ ...h, complete: true }, now), []);
});

test("events a transaction has written meanwhile are not counted twice", () => {
  const e = (order: number, txHash: string) =>
    ({ source: "venue", event: { name: "OrderFilled", data: { account: 1n, order, tick: 20n } }, meta: { id: "", ledger: 1, closedAt: 1, txHash } }) as unknown as OrdealEvent;
  const all = withUnwritten([e(1, "aa"), e(2, "bb")], [e(2, ""), e(3, "")]);
  assert.deepEqual(all.map((x) => x.meta.txHash), ["aa", "bb", ""]);
});
