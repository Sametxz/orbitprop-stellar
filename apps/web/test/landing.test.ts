import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseToml } from "../../../scripts/lib/toml.mjs";
import { DAYS, EXAMPLE, PHASE1, PHASE2, POINTS_PER_DAY, TOP, dailyLimits, dayFloors, equityLine, lossFloors, trailingFloor } from "../components/landing/chart.ts";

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

for (const [name, run, target] of [
  ["phase 1", PHASE1, EXAMPLE.p1],
  ["phase 2", PHASE2, EXAMPLE.p2],
] as const) {
  test(`the ${name} example stays above both floors and ends at its target`, () => {
    const points = equityLine(run).split(" ").map((p) => p.split(",").map(Number) as [number, number]);
    const equity = points.map(([, y]) => TOP - y);
    assert.equal(equity[0], 100, "each account opens at the start balance");
    assert.equal(points[0]![0], run.day * POINTS_PER_DAY);
    // The floor is a step line: read its level at each point's x.
    const floor: number[] = [];
    let level = 0;
    let x = 0;
    for (const s of trailingFloor(run).matchAll(/M([\d.]+) ([\d.]+)|H([\d.]+)(?:V([\d.]+))?/g)) {
      if (s[1] !== undefined) [x, level] = [Number(s[1]), TOP - Number(s[2])];
      else {
        for (; x < Number(s[3]); x++) floor.push(level);
        if (s[4] !== undefined) level = TOP - Number(s[4]);
      }
    }
    assert.equal(floor[0], 100 - EXAMPLE.trail, "the floor starts over with the account");
    const daily = [...dailyLimits(run).matchAll(/M[\d.]+ ([\d.]+)/g)].map((m) => TOP - Number(m[1]));
    equity.slice(0, -1).forEach((e, i) => {
      assert.ok(e > floor[i]!, `point ${i} is above the max-loss floor`);
      assert.ok(e > daily[Math.floor(i / POINTS_PER_DAY)]!, `point ${i} is above the daily limit`);
    });
    // Passed on its last point, and on no day before that.
    assert.ok(equity.at(-1)! >= 100 + target);
    assert.ok(equity.slice(0, -1).every((e, i) => i % POINTS_PER_DAY !== 0 || e < 100 + target));
  });
}

test("phase 2 opens where phase 1 ends, and the two fill the chart", () => {
  const end = (r: typeof PHASE1) => r.day * POINTS_PER_DAY + r.equity.length - 1;
  assert.equal(end(PHASE1), PHASE2.day * POINTS_PER_DAY);
  assert.equal(end(PHASE2), DAYS * POINTS_PER_DAY);
  assert.equal(dayFloors.length, DAYS);
});
