import assert from "node:assert/strict";
import test from "node:test";
import { MOST_ALERTS, addAlert, alertAt, moveAlert, readAlerts, ring } from "../lib/price-alerts.ts";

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

test("a second alert at the same price of a market is not added, and the newest are kept", () => {
  const a = alertAt("a", 0, 110n, at(10, 100))!;
  assert.deepEqual(addAlert([a], alertAt("b", 0, 110n, at(20, 105))!).map((x) => x.id), ["a"]);
  assert.deepEqual(addAlert([a], alertAt("c", 1, 110n, at(20, 105))!).map((x) => x.id), ["a", "c"], "another market's");
  const full = Array.from({ length: MOST_ALERTS }, (_, i) => alertAt(`${i}`, 0, BigInt(200 + i), at(10, 100))!);
  const more = addAlert(full, alertAt("new", 0, 90n, at(10, 100))!);
  assert.deepEqual([more.length, more[0]!.id, more.at(-1)!.id], [MOST_ALERTS, "1", "new"]);
});

test("a moved alert waits for its new price from the last one, on the side it is on now", () => {
  const list = [alertAt("a", 0, 110n, at(10, 100))!, alertAt("b", 0, 120n, at(10, 100))!];
  const moved = moveAlert(list, "a", 95n, at(30, 102));
  assert.deepEqual(moved[0], { id: "a", market: 0, price: "95", above: false, since: 30 });
  assert.equal(moved[1], list[1], "the others stay as they were");
  // Prices before the move do not ring it.
  assert.equal(ring(moved, () => [at(20, 90), at(30, 102)]).told.length, 0);
  assert.equal(ring(moved, () => [at(20, 90), at(30, 102), at(40, 95)]).told[0]?.id, "a");
  assert.deepEqual(moveAlert(list, "a", 102n, at(30, 102)), list, "at the last price itself it stays");
  assert.deepEqual(moveAlert(list, "a", 90n, undefined), list, "and without one");
});
