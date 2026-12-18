import assert from "node:assert/strict";
import test from "node:test";
import { MOST_ALERTS, alertAt, readAlerts, ring } from "../lib/price-alerts.ts";

const at = (tick: number, price: number) => ({ tick: BigInt(tick), price: BigInt(price) });

test("it waits for the side it was set on, and rings at the first price there", () => {
  const up = alertAt("a", 0, 110n, at(10, 100))!;
  const down = alertAt("b", 0, 90n, at(10, 100))!;
  assert.deepEqual([up.above, down.above], [true, false]);
  const prints = [at(0, 120), at(10, 100), at(20, 109), at(30, 110), at(40, 80)];
  const r = ring([up, down], () => prints);
  assert.deepEqual(r.told.map((a) => [a.id, a.by.tick]), [["a", 30n], ["b", 40n]]);
  assert.deepEqual(r.left, []);
});

test("prices from before it was made do not ring it, also after the page was opened again", () => {
  const a = alertAt("a", 0, 110n, at(20, 100))!;
  const again = readAlerts(JSON.parse(JSON.stringify([a])));
  assert.equal(ring(again, () => [at(10, 200), at(20, 100)]).left.length, 1);
  assert.equal(ring(again, () => [at(10, 200), at(20, 100), at(30, 130)]).told[0]?.by.price, 130n);
});

test("a market without prices keeps its alerts; there is none at the last price or without one", () => {
  const a = alertAt("a", 2, 5n, at(1, 4))!;
  assert.equal(ring([a], () => []).left.length, 1);
  assert.equal(alertAt("a", 0, 100n, at(1, 100)), undefined);
  assert.equal(alertAt("a", 0, 100n, undefined), undefined);
});

test("what cannot be read is left out, and no more are kept than fit", () => {
  assert.deepEqual(readAlerts("x"), []);
  assert.deepEqual(readAlerts([null, { id: "a" }, { id: "a", market: 0, price: "-1", above: true, since: 1 }, { id: "a", market: 0.5, price: "1", above: true, since: 1 }]), []);
  assert.equal(readAlerts(Array.from({ length: 50 }, (_, i) => ({ id: `${i}`, market: 0, price: "1", above: true, since: 1 }))).length, MOST_ALERTS);
});
