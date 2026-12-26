import assert from "node:assert/strict";
import test from "node:test";
import { judge, toUnits, type Health, type HealthFacts } from "@ordealprop/sdk";
import type { Plan } from "../lib/catalog.ts";
import { batchesOf } from "../lib/standin.ts";
import { HELP_AFTER_SECS, asOf, canHelp, largestOf, statusOf, unread } from "../lib/status.ts";

const plan = (slug: string, fee: string, cap: string, active = true) => ({ slug, name: slug, active, cap: toUnits(cap), product: { fee: toUnits(fee) } }) as unknown as Plan;
const PLANS = [plan("10k", "99", "800"), plan("100k", "549", "8000"), plan("sprint", "10", "8"), plan("old", "1", "90000", false)];
const health = (more: Partial<HealthFacts> = {}): Health => {
  const facts: HealthFacts = { ledger: 5, at: 1_000_000, prices: [{ archive: "A", last: 999_500, late: 0 }], active: 2, late: [], vault: { free: toUnits("1020398"), reserved: toUnits("3296") }, ...more };
  return { ...facts, warnings: judge(facts, largestOf(PLANS)) };
};

test("what the vault can still stand for: a fee goes in before the reward is set aside", () => {
  const s = statusOf(health(), PLANS);
  assert.equal(largestOf(PLANS), toUnits("7451"));
  assert.deepEqual(s.plans.map((p) => p.left), [1_455, 136, null]);
  assert.equal(s.level, "ok");
  assert.equal(statusOf(health({ vault: { free: toUnits("7450"), reserved: 0n } }), PLANS).level, "bad");
});

test("an old answer is not a good one", () => {
  const s = statusOf(health(), PLANS);
  assert.equal(asOf(s, 1_000_100), s);
  const old = asOf(s, 1_000_600);
  assert.equal(old.level, "bad");
  assert.equal(old.warnings[0]!.code, "network");
  assert.equal(unread().level, "bad");
});

test("a browser helps with what anybody may write, once the keeper has had its chance", () => {
  const late = (secs: number, waiting: boolean) => statusOf(health({ prices: [{ archive: "A", last: 0, late: secs, waiting }] }), PLANS);
  assert.equal(canHelp(statusOf(health(), PLANS)), false);
  assert.equal(canHelp(late(HELP_AFTER_SECS, true)), false);
  assert.equal(canHelp(late(HELP_AFTER_SECS + 1, true)), true);
  // The feed has nothing new: nobody can write it.
  assert.equal(canHelp(late(5_000, false)), false);
  assert.equal(canHelp(statusOf(health({ late: [{ account: 7n, oracle: "A", behind: 2_000 }] }), PLANS)), true);
});

test("accounts of one price source go together, eight at most", () => {
  const late = Array.from({ length: 10 }, (_, i) => ({ account: String(i + 1), oracle: i === 3 ? "B" : "A" }));
  assert.deepEqual(batchesOf(late), [[1n, 2n, 3n, 5n, 6n, 7n, 8n, 9n], [10n], [4n]]);
});

test("the answer holds no bigint: it goes out as JSON", () => {
  const s = statusOf(health({ late: [{ account: 7n, oracle: "A", behind: 2_000 }], keeper: { address: "G", xlm: 98_904_150_340n } }), PLANS);
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  assert.equal(s.keeper!.xlm, "9890.415034");
});
