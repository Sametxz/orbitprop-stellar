import assert from "node:assert/strict";
import test from "node:test";
import { Side, U64_MAX, type OrderData } from "@ordealprop/sdk";
import { checkOrder } from "../lib/order.ts";
import { draftOf, stillCounts } from "../lib/rewrite.ts";

const P = 10n ** 14n;
const T = 10_000_000n;
const order = (id: number, req: unknown) => ({ id, req, active_from: 0n, cancel_from: U64_MAX, triggered: false }) as unknown as OrderData;
const limit = order(7, { tag: "Limit", values: [{ market: 0, side: Side.Long, notional: 1_234_5000000n, price: 44_900n * P + 12n }] });
const exits = order(8, { tag: "Brackets", values: [{ position: 7, stop_loss: 44_000n * P, take_profit: undefined }] });

test("the form makes the same order again, to the last decimal, with its exits", () => {
  const d = draftOf(limit, [limit, exits], 14)!;
  const c = checkOrder(d, { decimals: 14, leverage: 5, feePpm: 450, last: 45_000n * P, free: 1_000n * T, aside: 0n } as never);
  assert.deepEqual([c.ok, c.notional, c.level, c.stopLoss, c.takeProfit], [true, 1_234_5000000n, 44_900n * P + 12n, 44_000n * P, undefined]);
  assert.equal(draftOf(exits, [limit, exits], 14), undefined);
});

// As it happened on testnet on 17 Dec: cancelled at 19:55:26, and filled all the same at the 19:55 price, which was known at 20:01.
const at = (h: number, m: number, s = 0) => BigInt(1_797_465_600 + h * 3_600 + m * 60 + s);
test("a cancelled order still counts for a price whose time had begun", () => {
  const o = { active_from: at(19, 55), cancel_from: at(20, 0) };
  const real = { resolution: 300n, lag: 360n };
  assert.deepEqual(stillCounts(o, { ...real, now: at(19, 55, 26) }), { tick: at(19, 55), known: at(20, 1) });
  assert.equal(stillCounts(o, { ...real, now: at(20, 1) }), undefined);
});

test("it is gone at once on Sprint, and when it had not begun to count", () => {
  assert.equal(stillCounts({ active_from: 10n, cancel_from: 100n }, { resolution: 10n, lag: 0n, now: 95n }), undefined);
  assert.equal(stillCounts({ active_from: at(20, 0), cancel_from: at(20, 0) }, { resolution: 300n, lag: 360n, now: at(19, 56) }), undefined);
  assert.equal(stillCounts({ active_from: 0n, cancel_from: U64_MAX }, { resolution: 300n, lag: 360n, now: 1n }), undefined);
});
