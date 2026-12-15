import assert from "node:assert/strict";
import { test } from "node:test";
import type { Deployment, ProductEntry } from "@orbitprop/sdk";
import { claimGap, leverageGroups, plansOf } from "../lib/catalog.ts";
import { dateTime, duration } from "../lib/format.ts";

const ONE = 10_000_000n;
const entry = (name: string, start: bigint, oracle: string): ProductEntry =>
  ({
    active: true,
    sold: 0,
    product: {
      name,
      oracle,
      fee: 10n * ONE,
      limits: { start: start * ONE, daily_bps: 500, trail_bps: 1000, max_positions: 5 },
      rules: { p1_bps: 800, p2_bps: 1300, buffer_bps: 100, split_bps: 8000, cap_bps: 1000, claim_gap_secs: 604_800n },
      markets: [
        { asset: { tag: "Other", values: ["SOL"] }, leverage: 2 },
        { asset: { tag: "Other", values: ["BTC"] }, leverage: 5 },
        { asset: { tag: "Other", values: ["ETH"] }, leverage: 5 },
      ],
    },
  }) as unknown as ProductEntry;
const deployment = { contracts: { demo_oracle: { id: "DEMO" } } } as unknown as Deployment;

test("plans are ordered by size with the demo last, and test products are left out", () => {
  const plans = plansOf([entry("sprint", 1_000n, "DEMO"), entry("50K", 50_000n, "REAL"), entry("10K", 10_000n, "REAL"), entry("e2e_halt", 1_000n, "DEMO")], deployment);
  assert.deepEqual(
    plans.map((p) => [p.id, p.slug, p.name, p.demo]),
    [
      [2, "10k", "10K", false],
      [1, "50k", "50K", false],
      [0, "sprint", "Sprint", true],
    ],
  );
  // 10,000 x 10% x 80%
  assert.equal(plans[0]!.cap, 800n * ONE);
});

test("terms are put in words", () => {
  const { product } = entry("10K", 10_000n, "REAL");
  assert.deepEqual(leverageGroups(product), ["BTC, ETH 1:5", "SOL 1:2"]);
  assert.equal(claimGap(product), "7 days");
  assert.equal(duration(300), "5 minutes");
  assert.equal(duration(86_400n), "1 day");
  assert.equal(duration(90), "90 seconds");
  assert.equal(dateTime(1_797_430_500), "16 Dec 2026, 14:15 UTC");
});
