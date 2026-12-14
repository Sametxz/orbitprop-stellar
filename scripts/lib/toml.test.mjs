import assert from "node:assert/strict";
import { test } from "node:test";
import { parseToml } from "./toml.mjs";

test("reads sections, scalars, arrays and comments", () => {
  const t = parseToml(`# products
[a]
name = "sprint" # trailing
n = 1_000
x = 0.5
on = true
list = ["BTC", "ETH"]
nums = [5, 5, 2]
empty = []
`);
  assert.deepEqual(t, {
    a: { name: "sprint", n: 1000, x: 0.5, on: true, list: ["BTC", "ETH"], nums: [5, 5, 2], empty: [] },
  });
});

test("rejects what it does not understand", () => {
  for (const bad of [
    `[a]\nx = 0x10`,
    `[a]\nx = Infinity`,
    `[a]\nx = 1e3`,
    `[a]\nx = "a,b"`,
    `[a]\nx = "a\\"b"`,
    `[a]\nx = [1,\n2]`,
    `[a]\nx = [[1]]`,
    `[a]\nx = 1\nx = 2`,
    `[a]\n[a]`,
    `x = 1`,
    `[a]\nx = 99999999999999999999`,
    `[a]\nx =`,
  ]) {
    assert.throws(() => parseToml(bad), Error, bad);
  }
});

test("the shipped products file parses", async () => {
  const { readFileSync } = await import("node:fs");
  const t = parseToml(readFileSync(new URL("../../config/products.toml", import.meta.url), "utf8"));
  assert.ok(Object.keys(t).length > 0);
});
