import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseToml } from "../../../scripts/lib/toml.mjs";
import { EXAMPLE, dailyLimits, equityLine, lossFloors, trailingFloor } from "../components/landing/chart.ts";

const products = parseToml(readFileSync(new URL("../../../config/products.toml", import.meta.url), "utf8"));

test("the example account follows the rules the plans are deployed with", () => {
  const plans = Object.entries(products as Record<string, Record<string, number>>).filter(([, p]) => /^\d+K$/i.test(String(p.name)));
  assert.equal(plans.length, 4);
  for (const [name, p] of plans) {
    assert.deepEqual(
      { p1: p.p1_bps! / 100, p2: p.p2_bps! / 100, daily: p.daily_bps! / 100, trail: p.trail_bps! / 100 },
      EXAMPLE,
      name,
    );
  }
});

test("the max-loss floor follows the highest balance and stops at the start", () => {
  assert.deepEqual(lossFloors([100, 104, 102, 112, 120], 10), [90, 94, 94, 100, 100]);
});

test("the example stays above both floors and ends past the second target", () => {
  const equity = equityLine.split(" ").map((p) => 115 - Number(p.split(",")[1]));
  // Each path is a step line: read its level at a point's x.
  const steps = (path: string) => [...path.matchAll(/M([\d.]+) ([\d.]+)|H([\d.]+)(?:V([\d.]+))?/g)];
  let level = 0;
  const floor: number[] = [];
  let x = 0;
  for (const s of steps(trailingFloor)) {
    if (s[1] !== undefined) level = 115 - Number(s[2]);
    else {
      for (; x < Number(s[3]); x++) floor[x] = level;
      if (s[4] !== undefined) level = 115 - Number(s[4]);
    }
  }
  const daily = [...dailyLimits.matchAll(/M[\d.]+ ([\d.]+)/g)].map((m) => 115 - Number(m[1]));
  equity.slice(0, -1).forEach((e, i) => {
    assert.ok(e > floor[i]!, `point ${i} is above the max-loss floor`);
    assert.ok(e > daily[Math.floor(i / 8)]!, `point ${i} is above the daily limit`);
  });
  assert.ok(equity.at(-1)! >= 100 + EXAMPLE.p2);
});
