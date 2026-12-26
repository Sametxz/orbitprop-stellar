import assert from "node:assert/strict";
import test from "node:test";
import { Side, positionPnl } from "@ordealprop/sdk";
import { allowances, breakEven, breaches, breachesWith, endsBeforeStop, ifClosed, inReach, nearer, share, targetPrice, used } from "../lib/risk.ts";

const USD = 10_000_000n;
const floors = { daily: 970n * USD, maxLoss: 980n * USD };

test("the used part of the daily limit runs from the day's start to its floor", () => {
  assert.equal(used(1_000n, 1_000n, 970n), 0);
  assert.equal(used(1_000n, 1_020n, 970n), 0);
  assert.equal(used(1_000n, 985n, 970n), 50);
  assert.equal(used(1_000n, 960n, 970n), 100);
  assert.equal(used(970n, 960n, 970n), 100);
});

test("each limit tells what is left of it", () => {
  const product = { limits: { trail_bps: 1_000 } } as never;
  const s = { start: 1_000n, equity: 985n, daily: 970n, maxLoss: 930n } as never;
  const a = allowances(product, s, { sod: 1_000n, hwm: 1_030n });
  assert.deepEqual(a.daily, { floor: 970n, from: 1_000n, left: 15n, of: 30n, used: 50 });
  assert.deepEqual(a.maxLoss, { floor: 930n, from: 1_030n, left: 55n, of: 100n, used: 45 });
  // The floor has reached the starting balance, and the best balance is the start itself.
  const b = allowances(product, { start: 1_000n, equity: 990n, daily: 970n, maxLoss: 1_000n } as never, { sod: 1_000n, hwm: 1_000n });
  assert.deepEqual([b.maxLoss.left, b.maxLoss.used], [0n, 100]);
});

test("closing costs the fee of each position, and breaking even the fees of both its fills", () => {
  const p = { market: 0, side: Side.Long, notional: 10_000n * USD, entry: 50_000n * USD };
  assert.equal(ifClosed(1_000n * USD, [p, p], 450), 991n * USD);
  const at = breakEven(p, 450);
  assert.equal(at, 50_045n * USD);
  assert.equal(positionPnl(p.side, p.notional, p.entry, at), 9n * USD);
  assert.equal(breakEven({ ...p, side: Side.Short }, 450), 49_955n * USD);
});

test("a floor that the price would have to double for is not shown", () => {
  assert.equal(inReach(201n, 100n), undefined);
  assert.equal(inReach(200n, 100n), 200n);
  assert.equal(inReach(undefined, 100n), undefined);
});

test("a share keeps its sign", () => {
  assert.equal(share(-25n, 1_000n), -2.5);
  assert.equal(share(1n, 0n), 0);
});

test("at the price shown, the equity is at the floor", () => {
  const p = { market: 0, side: Side.Long, notional: 2_000n * USD, entry: 100_000n * USD };
  const mark = 101_000n * USD;
  const equity = 1_000n * USD + positionPnl(p.side, p.notional, p.entry, mark);
  const b = breaches(0, [p], mark, equity, floors);
  // 20 down on 2,000 is 1 %; 30 down is 1.5 %.
  assert.ok(Math.abs(Number(b.maxLoss! - 99_000n * USD)) < 1_000);
  assert.ok(Math.abs(Number(b.daily! - 98_500n * USD)) < 1_000);
  assert.deepEqual(breaches(1, [p], mark, equity, floors), { daily: undefined, maxLoss: undefined });
});

test("an order about to be sent counts with its fee", () => {
  const order = { market: 0, side: Side.Short, notional: 2_000n * USD, fee: 1n * USD };
  const mark = 100_000n * USD;
  const b = breachesWith(order, mark, [], mark, 1_000n * USD, floors);
  // 19 left after the fee, on 2,000: 0.95 % up.
  assert.ok(Math.abs(Number(b.maxLoss! - 100_950n * USD)) < 1_000);
  // A limit above the market: the loss counts from its own price.
  const at = 102_000n * USD;
  const l = breachesWith(order, at, [], mark, 1_000n * USD, floors);
  assert.ok(Math.abs(Number(l.maxLoss! - (at * 10_095n) / 10_000n)) < 1_000);
  assert.deepEqual(breachesWith(order, undefined, [], mark, 1_000n * USD, floors), {});
});

test("an order whose fee alone breaks a floor is fatal, at its own fill", () => {
  const order = { market: 0, side: Side.Long, notional: 2_000n * USD, fee: 1n * USD };
  const mark = 100_000n * USD;
  const at = (equity: bigint, f = floors) => breachesWith(order, mark, [], mark, equity, f);
  const b = at(980n * USD + USD / 2n);
  assert.deepEqual([b.fatal, b.maxLoss], ["maxLoss", mark]);
  assert.ok(b.daily! < mark, "the daily floor is still some way off");
  assert.equal(at(981n * USD).fatal, undefined);
  assert.equal(at(980n * USD, { daily: 980n * USD, maxLoss: 970n * USD }).fatal, "daily");
});

test("what is open moves with the price until a waiting order fills", () => {
  const held = { market: 0, side: Side.Long, notional: 2_000n * USD, entry: 100_000n * USD };
  const mark = 100_000n * USD;
  const order = (notional: bigint) => ({ market: 0, side: Side.Long, notional: notional * USD, fee: 0n });
  // 15 are lost on the way to a limit 0.75 % lower, so 5 of 20 are left for both, on 4,000: 0.125 %.
  const b = breachesWith(order(2_000n), 99_250n * USD, [held], mark, 1_000n * USD, floors);
  assert.ok(Math.abs(Number(b.maxLoss! - (99_250n * USD * 99_875n) / 100_000n)) < 20 * 10_000_000, `${b.maxLoss}`);
  // At a limit 2 % lower the challenge has ended before it fills, whatever its size.
  const never = breachesWith(order(50_000n), 98_000n * USD, [held], mark, 1_000n * USD, floors);
  assert.ok(Math.abs(Number(never.maxLoss! - 99_000n * USD)) < 1_000);
  assert.equal(never.fatal, undefined);
});

test("an order in a market where something is open counts together with it", () => {
  const plan = { daily: 9_500n * USD, maxLoss: 9_000n * USD };
  const mark = 63_000n * USD;
  const held = { market: 0, side: Side.Long, notional: 10_000n * USD, entry: mark };
  const order = (side: Side, notional: bigint, fee: bigint) => ({ market: 0, side, notional: notional * USD, fee });
  const b = breachesWith(order(Side.Long, 30_000n, (27n * USD) / 2n), mark, [held], mark, 10_000n * USD, plan);
  // 486.50 and 986.50 are left after the fee, on 40,000 now.
  const down = (left: number) => Number(mark) * (1 - left / 40_000);
  assert.ok(Math.abs(Number(b.daily!) - down(486.5)) < 1_000, `${b.daily}`);
  assert.ok(Math.abs(Number(b.maxLoss!) - down(986.5)) < 1_000, `${b.maxLoss}`);
  // Hedged in full: the price no longer moves the equity.
  assert.deepEqual(breachesWith(order(Side.Short, 10_000n, 0n), mark, [held], mark, 10_000n * USD, plan), { daily: undefined, maxLoss: undefined });
  // A fee that ends the challenge does so with a position open too.
  const little = { ...held, notional: 100n * USD };
  assert.equal(breachesWith(order(Side.Long, 3_000n, (27n * USD) / 20n), mark, [little], mark, 981n * USD, floors).fatal, "maxLoss");
});

test("whatever is open and whichever order is sent, the price shown is where the equity meets the floor", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const some = (from: number, to: number) => BigInt(from + random(to - from)) * USD;
  const seen = { onTheWay: 0, atItsFill: 0, after: 0, never: 0, fatal: 0 };
  for (let i = 0; i < 20_000; i++) {
    const mark = some(50, 100_000);
    const part = (percent: number) => (mark * BigInt(Math.round(percent * 100))) / 10_000n;
    const side = () => (random(2) ? Side.Long : Side.Short);
    const held = Array.from({ length: random(4) }, () => ({ market: 0, side: side(), notional: some(50, 20_000), entry: part(90 + random(20)) }));
    const at = random(3) ? part(93 + random(14)) : mark;
    const order = { market: 0, side: side(), notional: some(50, 30_000), fee: some(0, 15) };
    const equity = some(9_006, random(5) ? 11_000 : 9_020);
    // What one unit of the price moves the equity by, and a little for rounding.
    const least = 50n + (2n * held.reduce((s, p) => s + p.notional, order.notional)) / mark;
    const near = (x: bigint, y: bigint) => (x > y ? x - y : y - x) <= least;
    const before = (x: bigint) => held.reduce((s, p) => s + positionPnl(p.side, p.notional, p.entry, x) - positionPnl(p.side, p.notional, p.entry, mark), equity);
    const after = (x: bigint) => before(x) - order.fee + positionPnl(order.side, order.notional, at, x);
    const b = breachesWith(order, at, held, mark, equity, { daily: 9_005n * USD, maxLoss: 9_000n * USD });
    for (const [v, floor] of [[b.daily, 9_005n * USD], [b.maxLoss, 9_000n * USD]] as const) {
      const said = `case ${i}: ${v}`;
      if (before(at) < floor - least) {
        assert.ok(v !== undefined && (at < mark ? v >= at && v <= mark : v >= mark && v <= at) && near(before(v), floor), said);
        seen.onTheWay++;
      } else if (after(at) < floor - least) {
        assert.equal(v, at, said);
        seen.atItsFill++;
      } else if (v !== undefined) {
        assert.ok(near(after(v), floor), said);
        seen.after++;
      } else {
        assert.ok(after(1n) > floor - least && after(mark * 1_000n) > floor - least, said);
        seen.never++;
      }
    }
    if (before(at) > 9_005n * USD + least && after(at) < 9_005n * USD - least) {
      assert.ok(b.fatal, `case ${i}`);
      seen.fatal++;
    }
  }
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 100, `${what}: ${n}`);
});

test("a stop loss that comes too late to save the challenge is found out, with whatever else is open", () => {
  const mark = 100_000n * USD;
  const order = { market: 0, side: Side.Long, notional: 1_000n * USD, fee: (9n * USD) / 20n };
  const late = (stop: bigint, held: Parameters<typeof breachesWith>[2] = [], o = order, at: bigint | undefined = mark) => endsBeforeStop(stop * USD, o, at, held, mark, 1_000n * USD, floors);
  // 20 may be lost: 19.1 after both fees.
  assert.equal(late(98_100n), false);
  assert.equal(late(98_080n), true, "it would fill, and its fee would end the challenge");
  assert.equal(late(101_900n, [], { ...order, side: Side.Short }), false);
  assert.equal(late(101_920n, [], { ...order, side: Side.Short }), true);
  // A long in the same market loses along with it, a short makes up for it, another market does not matter.
  const held = { market: 0, side: Side.Long, notional: 1_000n * USD, entry: mark };
  assert.equal(late(99_000n, [held]), true);
  assert.equal(late(99_000n, [{ ...held, market: 1 }]), false);
  assert.equal(late(50_000n, [{ ...held, side: Side.Short, notional: 3_000n * USD }]), false);
  // By the time a limit 1.5 % lower fills, what is open has used up most of the room.
  assert.equal(late(97_000n, [held], order, 98_500n * USD), true);
  assert.equal(endsBeforeStop(1n, order, undefined, [], mark, 1_000n * USD, floors), false);
});

test("the nearer floor is the higher one", () => {
  assert.equal(nearer(floors), "maxLoss");
  assert.equal(nearer({ daily: 5n, maxLoss: 4n }), "daily");
});

test("the target is reached where closing everything there leaves the target, its fees paid", () => {
  const mark = 100_000n * USD;
  const long = { market: 0, side: Side.Long, notional: 20_000n * USD, entry: mark };
  // 500 to gain and 9 to pay for the close: 509 on 20,000 is 2.545 % up.
  assert.equal(targetPrice(0, [long], mark, 10_000n * USD, 10_500n * USD, 450), 102_545n * USD);
  // A short gets there lower.
  assert.equal(targetPrice(0, [{ ...long, side: Side.Short }], mark, 10_000n * USD, 10_500n * USD, 450), 97_455n * USD);
  // Closing now would already pass: the price now.
  assert.equal(targetPrice(0, [long], mark, 10_600n * USD, 10_500n * USD, 450), mark);
  // Reached with a position too small for any price to matter: the price now, not out of reach.
  assert.equal(targetPrice(0, [{ ...long, notional: 50n }], mark, 10_600n * USD, 10_500n * USD, 450), mark);
  // Nothing open in that market: its price does not move the equity.
  assert.equal(targetPrice(1, [long], mark, 10_000n * USD, 10_500n * USD, 450), undefined);
});
