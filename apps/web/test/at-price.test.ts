import assert from "node:assert/strict";
import test from "node:test";
import { Side } from "@ordealprop/sdk";
import { checkEdit } from "../lib/exits.ts";
import { typed } from "../lib/format.ts";
import { EMPTY, checkOrder, readNumber } from "../lib/order.ts";
import { choicesAt } from "../lib/at-price.ts";

const D = 14;
const P = 10n ** 14n;
const T = 10_000_000n;
const base = { last: 45_000n * P, market: 0, decimals: D, feePpm: 450, positions: [], draft: EMPTY };
const ids = (at: bigint, more = {}) => choicesAt({ ...base, at, ...more }).map((c) => c.id);

test("below the last price: buy limit and sell stop; above it: sell limit and buy stop", () => {
  assert.deepEqual(ids(44_000n * P), ["buy-limit", "sell-stop"]);
  assert.deepEqual(ids(46_000n * P), ["sell-limit", "buy-stop"]);
  assert.deepEqual(ids(45_000n * P), ["buy-limit", "sell-limit"]);
  assert.deepEqual(ids(44_000n * P, { last: undefined }), []);
});

test("every entry offered is one that the form takes", () => {
  for (let i = 0; i < 2_000; i++) {
    const last = BigInt(1 + Math.floor(Math.random() * 1e9)) * 10n ** 9n;
    // The chart picks prices with the decimals of its axis.
    const at = readNumber(typed((last * BigInt(9_000 + Math.floor(Math.random() * 2_000))) / 10_000n, D), D).value;
    if (at === undefined) continue;
    for (const c of choicesAt({ ...base, last, at }).filter((c) => c.draft)) {
      const r = checkOrder({ ...EMPTY, ...c.draft, size: "100" }, { decimals: D, leverage: 5, feePpm: 450, last, free: 1_000n * T, aside: 0n } as never);
      assert.equal(r.ok, true, `${c.id} at ${at} with the last at ${last}: ${JSON.stringify(r.problems)}`);
      assert.equal(r.level, at);
    }
  }
});

test("exits go to the side of the last price they belong to, for each position of this market", () => {
  const pos = (id: number, side: Side, market = 0) => ({ id, side, market, notional: 1_000n * T, entry: 44_500n * P, mark: 45_000n * P, margin: 200n * T }) as never;
  const positions = [pos(3, Side.Long), pos(4, Side.Short), pos(5, Side.Long, 1)];
  const c = choicesAt({ ...base, at: 46_000n * P, positions }).filter((x) => x.edit);
  assert.deepEqual(c.map((x) => [x.id, x.title, x.edit]), [
    ["exit:3", "Take profit of my long 1,000", { position: 3, takeProfit: "46000.00" }],
    ["exit:4", "Stop loss of my short 1,000", { position: 4, stopLoss: "46000.00" }],
  ]);
  for (const [i, x] of c.entries()) assert.equal(checkEdit(positions[i]!, [], D, x.edit).ok, true);
  // What was changed on the other exit is kept.
  const again = choicesAt({ ...base, at: 46_000n * P, positions, edit: { position: 3, stopLoss: "44000" } }).find((x) => x.id === "exit:3");
  assert.deepEqual(again?.edit, { position: 3, stopLoss: "44000", takeProfit: "46000.00" });
});

test("the exits of an order that is being written", () => {
  const draft = { ...EMPTY, side: Side.Short, size: "500" };
  const c = choicesAt({ ...base, at: 46_000n * P, draft }).find((x) => x.id === "new-exit");
  assert.deepEqual([c?.title, c?.draft], ["Stop loss of the order being written", { stopLoss: "46000.00" }]);
  assert.equal(choicesAt({ ...base, at: 46_000n * P }).some((x) => x.id === "new-exit"), false);
});
