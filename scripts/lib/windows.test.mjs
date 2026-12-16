import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSETS, pingPong, syntheticSeries } from "./series.mjs";
import { bestWindow } from "./windows.mjs";

const markets = [{ symbol: "BTC" }, { symbol: "ETH" }];
const base = { from: 0, balance: 1_000, floor: 980, want: 5, notional: 4_500, fee: 0.00045, markets: [markets[0]] };
/** 100 until tick 10, then a steady rise of 0.1 % a tick. */
const rise = (_, t) => (t <= 10 ? 100 : 100 * 1.001 ** (t - 10));

test("the plan covers its gain at the worst of the ticks its orders can fill at", () => {
  const w = bestWindow({ ...base, priceAt: rise });
  assert.equal(w.side, "long");
  assert.ok(w.gain >= 5);
  // 5 + two fees of 2.025 on 4,500 need three ticks of the rise.
  assert.equal(w.exit, 13);
  assert.equal(bestWindow({ ...base, from: 40, priceAt: () => 100 }), undefined);
});

test("a fall on the way that comes near the floor rules a window out", () => {
  // Up 1 % in the end, but down 0.5 % (22.5 on 4,500) at tick 5 first.
  const dip = (_, t) => (t === 5 ? 99.5 : t < 8 ? 100 : 101);
  const w = bestWindow({ ...base, want: 30, horizon: 12, priceAt: dip });
  // The entry may come a tick late, so the dip itself is the first safe one.
  assert.equal(w.entry, 5);
});

test("on the demo series a plan exists from any start, and holds for every fill tick", () => {
  const series = Object.fromEntries(markets.map((m) => [m.symbol, syntheticSeries(...ASSETS[m.symbol]).map(Number)]));
  const priceAt = (symbol, t) => series[symbol][pingPong(t)];
  for (let from = 0; from < 1_438; from += 97) {
    const w = bestWindow({ ...base, markets, want: 20, from, priceAt });
    assert.ok(w, `a window from tick ${from}`);
    const dir = w.side === "long" ? 1 : -1;
    for (const e of [w.entry, w.entry + 1]) {
      for (const x of [w.exit, w.exit + 1, w.exit + 2]) {
        const [a, b] = [priceAt(w.market.symbol, e), priceAt(w.market.symbol, x)];
        assert.ok((dir * 4_500 * (b - a)) / a - 2 * 4_500 * 0.00045 >= 20 - 1e-9);
      }
    }
  }
});
