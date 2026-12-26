import assert from "node:assert/strict";
import test from "node:test";
import { Side, U64_MAX, type OrderData } from "@ordealprop/sdk";
import { endingOf } from "../lib/ending.ts";

const entry = { market: 0, side: Side.Long, notional: 1_000n, price: 5n };
const order = (req: unknown, more: Partial<OrderData> = {}) => ({ id: 1, req, active_from: 900n, cancel_from: U64_MAX, triggered: false, ...more }) as unknown as OrderData;
const open = order({ tag: "Open", values: [entry] });
const close = order({ tag: "Close", values: [3] });
const limit = order({ tag: "Limit", values: [entry] });
const exits = order({ tag: "Brackets", values: [{ position: 3, stop_loss: 4n, take_profit: null }] });
// Prices every 300 s, final 360 s after their time, as on testnet.
const at = { resolution: 300n, lag: 360n };

test("no pending cancel: nothing to say", () => {
  assert.equal(endingOf(limit, { ...at, now: 1_000n, cursor: 600n }), undefined);
});

test("a market order, a close or a reached order fills at its price all the same", () => {
  for (const o of [open, close, { ...limit, triggered: true }]) {
    assert.deepEqual(endingOf({ ...o, cancel_from: 1_200n }, { ...at, now: 1_000n, cursor: 600n }), { is: "fills", at: 900n });
  }
});

test("a reached order whose cancel counts from its first price on does not fill", () => {
  const o = { ...limit, triggered: true, active_from: 1_200n, cancel_from: 1_200n };
  assert.deepEqual(endingOf(o, { ...at, now: 1_000n, cursor: 600n }), { is: "gone", from: 1_200n });
});

test("a limit or exits can fill at any price before the cancel counts, until that price is known and worked out", () => {
  for (const o of [limit, exits]) {
    const c = { ...o, cancel_from: 1_500n };
    // The 1,200 price is not known before 1,560.
    assert.deepEqual(endingOf(c, { ...at, now: 1_400n, cursor: 900n }), { is: "counts", until: 1_200n, from: 1_500n });
    // Known, but the account has not been worked out to it yet.
    assert.deepEqual(endingOf(c, { ...at, now: 1_600n, cursor: 900n }), { is: "counts", until: 1_200n, from: 1_500n });
    // Known and worked out: it did not fill, so it is gone.
    assert.deepEqual(endingOf(c, { ...at, now: 1_600n, cursor: 1_200n }), { is: "gone", from: 1_500n });
  }
});
