import assert from "node:assert/strict";
import test from "node:test";
import { Breach, Stage, type Product } from "@orbitprop/sdk";
import { endedOf, hms, rewardOf, rulerOf, untilReset } from "../lib/topline.ts";
import { standing } from "../lib/standing.ts";

const UNIT = 10_000_000n;
const k = (n: number) => BigInt(n) * UNIT;
const product = {
  limits: { start: k(10_000), daily_bps: 500, trail_bps: 1_000 },
  rules: { p1_bps: 500, p2_bps: 800 },
} as unknown as Product;
const T = 1_766_000_000n; // 17 Dec 2025, 19:33:20 UTC

test("an amount is called ready to claim only when the claim can be sent now", () => {
  assert.equal(rewardOf(undefined), undefined);
  assert.equal(rewardOf({ kind: "passed", title: "", go: "" }), undefined);
  assert.deepEqual(rewardOf({ kind: "funded", owed: k(2), ready: false, text: "You can claim once it is 24 Dec 2025, 19:33 UTC." }), { label: "Earned so far", amount: k(2), ready: false });
  assert.deepEqual(rewardOf({ kind: "funded", owed: k(640), ready: true }), { label: "Ready to claim", amount: k(640), ready: true });
});

test("the ruler puts the floors, the equity and the target in their order", () => {
  const s = standing(product, Stage.Phase1, { balance: k(10_150), equity: k(10_200), floor: k(9_100), sod: k(10_150) });
  const r = rulerOf(product, s);
  for (const v of [r.maxLoss, r.daily, r.now, r.target!]) assert.ok(v >= 0 && v <= 100);
  assert.ok(r.maxLoss < r.daily && r.daily < r.now && r.now < r.target!);
  assert.equal(r.floor, r.daily);
  // A funded account with payouts open has no target.
  const f = standing(product, Stage.Funded, { balance: k(11_200), equity: k(11_200), floor: k(10_000), sod: k(11_200) });
  assert.equal(rulerOf(product, f).target, undefined);
  // An equity under every floor stays on the ruler.
  const low = standing(product, Stage.Phase1, { balance: k(8_000), equity: k(8_000), floor: k(9_000), sod: k(8_000) });
  assert.equal(rulerOf(product, low).now, 0);
});

test("the daily limit starts anew at 00:00 UTC", () => {
  assert.equal(untilReset(86_400 * 20_000), 86_400);
  assert.equal(untilReset(86_400 * 20_000 + 3_600.5), 82_800);
  assert.equal(hms(27_792), "7:43:12");
  assert.equal(hms(-5), "0:00:00");
});

test("an ended account says when and why in a few words", () => {
  assert.deepEqual(endedOf(Stage.Failed, { halt: { tick: T, equity: k(9_480), breach: Breach.Daily } }), { label: "Failed 17 Dec 2025, 19:33 UTC", text: "Below the daily limit" });
  assert.deepEqual(endedOf(Stage.Failed, { halt: { tick: T, equity: k(8_990), breach: Breach.Trailing } }).text, "Below the max-loss floor");
  assert.deepEqual(endedOf(Stage.Failed, undefined), { label: "Failed", text: "Below a loss limit" });
  assert.deepEqual(endedOf(Stage.Expired, { expired: { tick: T, equity: k(10_000) } }), { label: "Expired 17 Dec 2025, 19:33 UTC", text: "Unused for too long" });
});
