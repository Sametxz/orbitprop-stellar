import assert from "node:assert/strict";
import test from "node:test";
import { Breach, Stage, Status, type Product } from "@ordealprop/sdk";
import { endedOf, endedStage, hms, lossMeter, rewardOf, rulerOf, targetMeter, untilReset } from "../lib/topline.ts";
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
  assert.deepEqual(rewardOf({ kind: "funded", owed: k(2), paid: k(8), ready: false, text: "You can claim once it is 24 Dec 2025, 19:33 UTC." }), { label: "Earned so far", amount: k(2), ready: false });
  assert.deepEqual(rewardOf({ kind: "funded", owed: k(640), paid: 0n, ready: true }), { label: "Ready to claim", amount: k(640), ready: true });
});

test("a challenge that has paid all it owes shows what it paid, not a zero", () => {
  assert.deepEqual(rewardOf({ kind: "funded", owed: 0n, paid: k(8), ready: false }), { label: "Paid so far", amount: k(8), ready: false });
  assert.deepEqual(rewardOf({ kind: "funded", owed: 0n, paid: 0n, ready: false }), { label: "Earned so far", amount: 0n, ready: false });
});

test("the ruler puts the floors, the equity and the target in their order", () => {
  const s = standing(product, Stage.Phase1, { balance: k(10_150), equity: k(10_200), floor: k(9_100), sod: k(10_150) });
  const r = rulerOf(product, s);
  for (const v of [r.maxLoss, r.daily, r.now, r.target!]) assert.ok(v >= 0 && v <= 100);
  assert.ok(r.maxLoss < r.daily && r.daily < r.start && r.start < r.now && r.now < r.target!);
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

test("the new day's limit waits for the 00:00 price to be final", () => {
  const midnight = 86_400 * 20_000;
  const lag = 360; // a Reflector plan's 6 minutes
  // Before 00:00 it counts to 00:06, not to 00:00.
  assert.equal(untilReset(midnight - 60, lag), 420);
  // Between 00:00 and 00:06 the day before still holds: a few minutes, not a whole day.
  assert.equal(untilReset(midnight + 180, lag), 180);
  assert.equal(hms(untilReset(midnight + 180, lag)), "0:03:00");
  // From 00:06 on, the next one is a day away.
  assert.equal(untilReset(midnight + lag, lag), 86_400);
  assert.equal(untilReset(midnight + 420, lag), 86_340);
});

test("an account whose status has ended is over, even while the program still calls it funded", () => {
  assert.equal(endedStage(Stage.Phase1, Status.Active), undefined);
  assert.equal(endedStage(Stage.Funded, Status.Active), undefined);
  // Expired with a reward still owed: the program says "Funded", the account has ended.
  assert.equal(endedStage(Stage.Funded, Status.Expired), Stage.Expired);
  assert.equal(endedStage(Stage.Phase2, Status.Halted), Stage.Failed);
  assert.equal(endedStage(Stage.Expired, Status.Expired), Stage.Expired);
  assert.equal(endedStage(Stage.Failed, Status.Halted), Stage.Failed);
});

test("an ended account says when and why in a few words", () => {
  assert.deepEqual(endedOf(Stage.Failed, { halt: { tick: T, equity: k(9_480), breach: Breach.Daily } }), { label: "Failed 17 Dec 2025, 19:33 UTC", text: "Below the daily limit" });
  assert.deepEqual(endedOf(Stage.Failed, { halt: { tick: T, equity: k(8_990), breach: Breach.Trailing } }).text, "Below the max-loss floor");
  assert.deepEqual(endedOf(Stage.Failed, undefined), { label: "Failed", text: "Below a loss limit" });
  assert.deepEqual(endedOf(Stage.Expired, { expired: { tick: T, equity: k(10_000) } }), { label: "Expired 17 Dec 2025, 19:33 UTC", text: "Unused for too long" });
});

test("a loss limit's bar counts what is gone of it, never below none or past all", () => {
  assert.deepEqual(lossMeter({ floor: 970n, from: 1_000n, left: 15n }), { used: 15n, of: 30n, fill: 50 });
  assert.deepEqual(lossMeter({ floor: 970n, from: 1_000n, left: 0n }), { used: 30n, of: 30n, fill: 100 });
  // The max-loss floor stopped at the start of 10,000 after a best balance of 12,000: 2,000 between them.
  assert.deepEqual(lossMeter({ floor: k(10_000), from: k(12_000), left: k(500) }), { used: k(1_500), of: k(2_000), fill: 75 });
  // Above where it counts from, nothing is used.
  assert.deepEqual(lossMeter({ floor: 970n, from: 1_000n, left: 45n }), { used: 0n, of: 30n, fill: 0 });
});

test("the target's bar counts what the balance has gained since the start", () => {
  const s = (balance: number) => standing(product, Stage.Phase1, { balance: k(balance), equity: k(balance), floor: k(9_000), sod: k(balance) });
  assert.deepEqual(targetMeter(s(10_250)), { gained: k(250), goal: k(500), fill: 50 });
  // Below the start, the gain is negative and the bar empty.
  assert.deepEqual(targetMeter(s(9_900)), { gained: k(-100), goal: k(500), fill: 0 });
  assert.equal(targetMeter(s(10_600))!.fill, 100);
  // A target at the start or under it is reached already.
  assert.equal(targetMeter({ start: k(10_000), balance: k(9_000), target: k(10_000) })!.fill, 100);
  // Payouts open: no target, no bar.
  assert.equal(targetMeter(standing(product, Stage.Funded, { balance: k(11_200), equity: k(11_200), floor: k(10_000), sod: k(11_200) })), undefined);
});
