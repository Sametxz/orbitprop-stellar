import assert from "node:assert/strict";
import test from "node:test";
import { Side, U64_MAX } from "@orbitprop/sdk";
import { bracketsOf, checkEdit, exitsOf, isUnsaved, type Edit } from "../lib/exits.ts";
import { fillsOf, levelsOf } from "../lib/levels.ts";
import { EMPTY, type Draft } from "../lib/order.ts";

const T = 10_000_000n; // one token
const P = 10n ** 14n; // price 1
const long = { id: 1, market: 0, side: Side.Long, notional: 10_000n * T, entry: 100n * P, mark: 105n * P } as never;
const entry = (id: number, tag: "Limit" | "Stop" | "Open", side: Side, price: bigint, more = {}) =>
  ({ id, active_from: 0n, cancel_from: U64_MAX, triggered: false, req: { tag, values: [{ market: 0, side, notional: 1_000n * T, price }] }, ...more }) as never;
const exits = (id: number, position: number, stop: bigint | null, take: bigint | null, more = {}) =>
  ({ id, active_from: 0n, cancel_from: U64_MAX, triggered: false, req: { tag: "Brackets", values: [{ position, stop_loss: stop, take_profit: take }] }, ...more }) as never;

const lines = (o: { positions?: never[]; orders?: never[]; market?: number; draft?: Partial<Draft>; edit?: Edit; setEdit?: (e: Edit) => void; change?: (p: Partial<Draft>) => void; floor?: bigint }) =>
  levelsOf({
    state: { positions: o.positions ?? [], orders: o.orders ?? [] },
    equity: 10_500n * T,
    marks: new Map([[0, 105n * P]]),
    decimals: 14,
    feePpm: 450,
    market: o.market ?? 0,
    floor: o.floor ?? 9_500n * T,
    draft: o.draft && { ...EMPTY, ...o.draft },
    edit: o.edit,
    change: o.change ?? (() => undefined),
    setEdit: o.setEdit,
  });
const told = (l: ReturnType<typeof lines>) => l.map((x) => `${x.id} ${x.title} ${Number(x.price / (P / 100n)) / 100}${x.note ? ` (${x.note})` : ""}`);

test("a position shows its entry with its profit, its exits, and where it ends the challenge", () => {
  // 100 units: 10 below the price now, they have lost the 1,000 above the floor.
  assert.deepEqual(told(lines({ positions: [long], orders: [exits(2, 1, 96n * P, 120n * P)] })), [
    "in:1 Long 10,000 100 (+500.00)",
    // 100 units, and 4.50 for each of the two fills.
    "stopLoss:1 Stop loss 96 (-409.00)",
    "takeProfit:1 Take profit 120 (+1,991.00)",
    "end Challenge ends 95",
  ]);
  assert.deepEqual(lines({ positions: [long], market: 1 }), [], "another market's chart has none of it");
});

test("exits that are being replaced are no lines, and those of a waiting order say when they count", () => {
  const replaced = exits(2, 1, 96n * P, null, { cancel_from: 300n });
  assert.deepEqual(told(lines({ positions: [long], orders: [replaced, exits(3, 1, 97n * P, null)] })).slice(1, 2), ["stopLoss:1 Stop loss 97 (-309.00)"]);
  const waits = [entry(4, "Limit", Side.Long, 90n * P), exits(5, 4, 80n * P, null), entry(6, "Stop", Side.Short, 85n * P, { triggered: true }), entry(7, "Open", Side.Long, 0n), entry(8, "Limit", Side.Long, 91n * P, { cancel_from: 300n })];
  assert.deepEqual(told(lines({ orders: waits })), ["stopLoss:4 Stop loss, once filled 80", "order:4 Buy limit 90 (1,000)", "order:6 Sell stop, reached 85 (1,000)"]);
});

test("a line that is dragged writes the price into the edit, or into the order form", () => {
  let edit: Edit | undefined;
  const held = { positions: [long], orders: [exits(2, 1, 96n * P, 120n * P)] as never[], setEdit: (e: Edit) => (edit = e) };
  lines(held)[1]!.onMove!(97n * P + P / 2n);
  assert.deepEqual(edit, { position: 1, stopLoss: "97.500" });
  const now = lines({ ...held, edit });
  assert.deepEqual([now[1]!.title, now[1]!.price, now[1]!.fit], ["Stop loss, not saved", (975n * P) / 10n, true]);
  now[2]!.onMove!(130n * P);
  assert.deepEqual(edit, { position: 1, stopLoss: "97.500", takeProfit: "130.00" }, "the other change stays");
  assert.equal(lines({ ...held, setEdit: undefined })[1]!.onMove, undefined, "not for a visitor");

  let change: Partial<Draft> | undefined;
  const typed = lines({ draft: { side: Side.Short, kind: "limit", trigger: "110", stopLoss: "115", takeProfit: "x" }, change: (p) => (change = p) });
  assert.deepEqual(told(typed), ["new:trigger New sell limit 110", "new:stopLoss New stop loss 115"]);
  typed[0]!.onMove!(111n * P);
  assert.deepEqual(change, { trigger: "111.00" });
  assert.deepEqual(lines({ draft: { trigger: "110" } }), [], "a market order has no price of its own");
});

test("an edit is read with what the account has, to the last decimal", () => {
  const fine = exits(2, 1, 96n * P + 1n, 120n * P);
  assert.equal(bracketsOf([fine], 1)?.id, 2);
  assert.deepEqual(exitsOf([fine], 1, 14, { position: 1, takeProfit: "121" }), { stopLoss: "96.00000000000001", takeProfit: "121" });
  const saved = checkEdit(long, [fine], 14, { position: 1, takeProfit: "121" });
  assert.deepEqual([saved.stopLoss, saved.takeProfit, saved.ok], [96n * P + 1n, 121n * P, true]);
  assert.match(checkEdit(long, [fine], 14, { position: 1, stopLoss: "106" }).problems.stopLoss!, /below the last price/);
  assert.equal(checkEdit(long, [], 14).ok, false, "nothing to set");
  assert.equal(checkEdit(long, [fine], 14, { position: 9, stopLoss: "1" }).now.stopLoss, "96.00000000000001", "an edit of another position");
  assert.deepEqual([isUnsaved(undefined), isUnsaved({ position: 1 }), isUnsaved({ position: 1, stopLoss: "" })], [false, false, true]);
});

test("an arrow points the way a fill traded, and a close says what came of it", () => {
  const fill = (position: number, closing: boolean, side: Side, market = 0) => ({ position, closing, side, market, tick: 300n });
  const h = {
    fills: [fill(1, false, Side.Long), fill(1, true, Side.Long), fill(2, false, Side.Short), fill(3, false, Side.Long, 1)],
    trades: [{ position: 1, realized: 50n * T, fees: 9n * T }],
  } as never;
  assert.deepEqual(
    fillsOf(h, 0).map((f) => [f.buy, f.text]),
    [
      [true, ""],
      [false, "+41.00"],
      [false, ""],
    ],
  );
  assert.deepEqual(fillsOf(undefined, 0), []);
});
