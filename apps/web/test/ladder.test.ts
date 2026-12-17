import assert from "node:assert/strict";
import test from "node:test";
import { Side } from "@orbitprop/sdk";
import { ladderOf } from "../lib/ladder.ts";
import type { Level } from "../lib/levels.ts";

const T = 10_000_000n;
const P = 10n ** 14n;
const level = (id: string, price: number, title: string): Level => ({ id, price: BigInt(price) * P, title, ink: "entry", dashed: false });

test("the prices that matter stand in order, with what the way there brings", () => {
  const rungs = ladderOf({
    levels: [level("in:1", 100, "Long +500"), level("stopLoss:1", 96, "Stop loss"), level("takeProfit:1", 120, "Take profit"), level("end", 95, "Challenge ends")],
    ends: { daily: 95n * P, maxLoss: 90n * P },
    last: 105n * P,
    market: 0,
    positions: [{ id: 1, market: 0, side: Side.Long, notional: 10_000n * T, entry: 100n * P } as never, { id: 2, market: 1, side: Side.Short, notional: T, entry: P } as never],
  });
  assert.deepEqual(
    rungs.map((r) => [r.title, Number(r.price / P), Math.round(r.away * 10) / 10, r.change === undefined ? undefined : Number(r.change / T)]),
    [
      ["Take profit", 120, 14.3, 1_500],
      ["Last price", 105, 0, undefined],
      ["Long +500", 100, -4.8, -500],
      ["Stop loss", 96, -8.6, -900],
      ["Daily limit", 95, -9.5, -1_000],
      ["Max loss", 90, -14.3, -1_500],
    ],
  );
});

test("without a position there is nothing to win or lose on the way", () => {
  const rungs = ladderOf({ levels: [level("order:3", 90, "Buy limit")], ends: {}, last: 105n * P, market: 0, positions: [] });
  assert.deepEqual(rungs.map((r) => [r.title, r.change]), [["Last price", undefined], ["Buy limit", undefined]]);
});
