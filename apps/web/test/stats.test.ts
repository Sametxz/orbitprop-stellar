import assert from "node:assert/strict";
import test from "node:test";
import { Side, type Trade } from "@ordealprop/sdk";
import { daysOf, report, unseen } from "../lib/stats.ts";

const T = 10_000_000n;
const D = 1_797_465_600; // 17 Dec 2026, 00:00 UTC
const trade = (net: bigint, more: Partial<Trade> = {}): Trade => ({ position: 1, market: 0, side: Side.Long, notional: 1_000n * T, entry: 1n, openedAt: BigInt(D + 3_600), exit: 1n, closedAt: BigInt(D + 7_200), realized: net + T, fees: T, reason: "close", txHash: "", ...more });

test("no trades: no ratio, no best, nothing divided by zero", () => {
  const r = report([], ["BTC"]);
  assert.deepEqual([r.trades, r.net, r.expectancy, r.factor, r.payoff, r.best, r.held, r.losingRun], [0, 0n, 0n, undefined, undefined, undefined, undefined, 0]);
});

test("profit factor, expectancy and averages are after fees", () => {
  const r = report([trade(30n * T), trade(-10n * T), trade(-10n * T), trade(20n * T)], ["BTC"]);
  assert.deepEqual([r.wins, r.losses, r.net, r.fees, r.factor, r.payoff, r.expectancy], [2, 2, 30n * T, 4n * T, 250, 250, (30n * T) / 4n]);
  assert.equal(r.losingRun, 2);
  assert.equal(r.averageLoss, 10n * T);
});

test("only winners: no profit factor, rather than an endless one", () => {
  const r = report([trade(5n * T)], ["BTC"]);
  assert.equal(r.factor, undefined);
  assert.equal(r.payoff, undefined);
});

test("a trade that made nothing is neither won nor lost, and ends a losing run", () => {
  const r = report([trade(-T), trade(0n), trade(-T)], ["BTC"]);
  assert.deepEqual([r.trades, r.wins, r.losses, r.losingRun], [3, 0, 2, 1]);
  assert.equal(report([trade(-T), trade(-T), trade(0n), trade(-T)], ["BTC"]).losingRun, 2);
});

test("time held and the hour of the entry need the entry; the rest counts without it", () => {
  const r = report([trade(T), trade(T, { openedAt: undefined, entry: undefined }), trade(T, { openedAt: BigInt(D + 86_399), closedAt: BigInt(D + 86_400 + 600) })], ["BTC"]);
  assert.deepEqual(r.held, { average: Math.round((3_600 + 601) / 2), longest: 3_600, of: 2 });
  assert.deepEqual(r.hours.map((g) => [g.key, g.trades]), [["00", 1], ["20", 1]]);
  assert.equal(r.trades, 3);
});

test("groups add up to the whole", () => {
  const r = report([trade(T), trade(-2n * T, { market: 1, side: Side.Short, reason: "stop-loss" }), trade(T, { market: 1 }), trade(T, { market: 9 })], ["BTC", "ETH"]);
  assert.deepEqual(r.markets.map((g) => [g.key, g.trades, g.net]), [["ETH", 2, -T], ["#9", 1, T], ["BTC", 1, T]]);
  for (const g of [r.markets, r.sides, r.ends]) assert.equal(g.reduce((s, x) => s + x.net, 0n), r.net);
  assert.deepEqual(r.sides.map((g) => g.key), ["long", "short"]);
});

const fill = (tick: number, realized: bigint, fee: bigint, closing = true) => ({ tick: BigInt(tick), realized, fee, closing });

test("days: an entry's fee belongs to its own day, and the days add up to the balance", () => {
  const fills = [fill(D + 86_390, 0n, T, false), fill(D + 86_400, 11n * T, T)];
  const days = daysOf({ fills, balance: 1_009n * T, opened: D + 50_000, now: D + 2 * 86_400 + 60, complete: true });
  assert.deepEqual(days.map((d) => [(d.at - D) / 86_400, d.net, d.balance, d.closed, d.unknown]), [
    [0, -T, 999n * T, 0, undefined],
    [1, 10n * T, 1_009n * T, 1, undefined], // a price of 00:00 is the new day's, as in the contract
    [2, 0n, 1_009n * T, 0, undefined],
  ]);
  assert.equal(unseen(1_000n * T, 1_009n * T, fills), 0n);
});

test("days whose events are gone are unknown, not zero", () => {
  const days = daysOf({ fills: [fill(D + 86_400 * 2, 5n * T, T)], balance: 1_000n * T, opened: D, now: D + 86_400 * 2 + 5, complete: false });
  assert.deepEqual(days.map((d) => d.unknown ?? false), [true, true, false]);
  assert.equal(unseen(1_000n * T, 1_000n * T, [fill(D + 86_400 * 2, 5n * T, T)]), -4n * T);
  assert.deepEqual(daysOf({ fills: [], balance: 1n, opened: D, now: D + 5, complete: false }).map((d) => d.unknown), [true]);
});
