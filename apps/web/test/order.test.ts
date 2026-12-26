import assert from "node:assert/strict";
import test from "node:test";
import { Side, U64_MAX, type AccountInfo, type AccountState } from "@ordealprop/sdk";
import { checkExits, checkOrder, floorPrice, readNumber, readRisk, roomFor, revised, sizeFor, sizeOf, type Draft, type Market } from "../lib/order.ts";

const T = 10_000_000n; // one token
const P = 10n ** 14n; // price 1
const draft: Draft = { side: Side.Long, kind: "market", size: "1000", risk: "", trigger: "", stopLoss: "", takeProfit: "" };
const btc: Market = { decimals: 14, leverage: 5, feePpm: 450, last: 103_000n * P, free: 10_000n * T };
const check = (d: Partial<Draft>, m: Partial<Market> = {}) => checkOrder({ ...draft, ...d }, { ...btc, ...m });

test("a decimal comma is refused, never dropped", () => {
  for (const t of ["0,23", "0,5", "1000,50", "1,5", "12,34", "0,230", "1.000,50", "1,0000", ",5", ".", "1 000", "-5", "1e3", "abc"]) {
    const r = readNumber(t, 7);
    assert.equal(r.value, undefined, t);
    assert.ok(r.problem, t);
  }
  assert.equal(readNumber("1,250.50", 7).value, 12_505_000_000n);
  assert.equal(readNumber("103,500", 14).value, 103_500n * P);
  assert.equal(readNumber(" 0.23 ", 7).value, 2_300_000n);
  // On the way to 5.5, and as many people write a half.
  assert.deepEqual(["5.", ".5", "1,250."].map((t) => readNumber(t, 7).value), [50_000_000n, 5_000_000n, 12_500_000_000n]);
  assert.deepEqual(readNumber("  ", 7), {});
  assert.ok(readNumber("0", 7).problem);
  assert.ok(readNumber("0.12345678", 7).problem);
});

test("a limit worse than the last price is refused: it would fill at its own price", () => {
  assert.ok(check({ kind: "limit", trigger: "104000" }).problems.trigger);
  assert.ok(check({ kind: "limit", side: Side.Short, trigger: "102000" }).problems.trigger);
  assert.equal(check({ kind: "limit", trigger: "102000" }).ok, true);
  assert.equal(check({ kind: "limit", trigger: "103000" }).ok, true);
  assert.equal(check({ kind: "limit", side: Side.Short, trigger: "104000" }).ok, true);
});

test("a stop entry goes past the last price", () => {
  assert.ok(check({ kind: "stop", trigger: "102000" }).problems.trigger);
  assert.equal(check({ kind: "stop", trigger: "104000" }).ok, true);
  assert.ok(check({ kind: "stop", side: Side.Short, trigger: "104000" }).problems.trigger);
});

test("exits on the wrong side are refused before the entry is sent", () => {
  assert.ok(check({ stopLoss: "103500" }).problems.stopLoss);
  assert.ok(check({ takeProfit: "102000" }).problems.takeProfit);
  assert.ok(check({ stopLoss: "0" }).problems.stopLoss);
  assert.ok(check({ side: Side.Short, stopLoss: "102000" }).problems.stopLoss);
  // Against the entry's own price for a waiting order.
  assert.ok(check({ kind: "limit", trigger: "100000", stopLoss: "101000" }).problems.stopLoss);
  const good = check({ stopLoss: "102,000", takeProfit: "105000" });
  assert.equal(good.ok, true);
  assert.equal(good.stopLoss, 102_000n * P);
  // 1,000 x 1,000 / 103,000.
  assert.equal(good.risk, (1_000n * T * 1_000n) / 103_000n);
  assert.equal(good.gain, (1_000n * T * 2_000n) / 103_000n);
  // A short earns below its entry.
  assert.equal(check({ side: Side.Short, takeProfit: "102000" }).gain, (1_000n * T * 1_000n) / 103_000n);
  assert.equal(check({ size: "", stopLoss: "102000" }).risk, undefined);
  // With no price on screen, they are at least checked against each other.
  assert.ok(checkExits(Side.Long, { value: 5n }, { value: 4n }, undefined, "", 14).stopLoss);
});

test("an order is complete only with a size, a price if it needs one, and margin", () => {
  assert.equal(check({ size: "" }).ok, false);
  assert.equal(check({ kind: "limit" }).ok, false);
  assert.ok(check({ size: "60000" }).problems.size);
  assert.equal(check({ size: "49000" }).ok, true);
});

const info = { markets: [{ leverage: 5 }, { leverage: 2 }], limits: { fee_ppm: 450 } } as unknown as AccountInfo;
const state = (positions: unknown[], orders: unknown[]) => ({ positions, orders }) as unknown as AccountState;
const waiting = (tag: string, market: number, notional: bigint, cancel_from = U64_MAX) => ({ cancel_from, req: { tag, values: [{ market, notional }] } });

test("the largest size of an empty account uses all its margin, fee included", () => {
  const equity = 10_000n * T;
  const { free, most } = roomFor(0, info, state([], []), equity, 0n);
  assert.equal(free, equity);
  const c = checkOrder({ ...draft, size: String(most / T) }, { ...btc, free });
  assert.equal(c.ok, true);
  assert.ok(c.margin + c.fee > equity - T); // within one token of everything
});

test("the largest size leaves room for waiting entries and open positions", () => {
  const equity = 10_000n * T;
  // A market order for half the account waits: 5,000 margin + 11.25 fee.
  const half = roomFor(0, info, state([], [waiting("Open", 0, 25_000n * T)]), equity, 0n);
  assert.equal(half.free, equity);
  assert.ok(half.most < 25_000n * T && half.most > 24_800n * T);
  // One being cancelled keeps nothing back.
  assert.equal(roomFor(0, info, state([], [waiting("Limit", 0, 25_000n * T, 5n)]), equity, 0n).most, roomFor(0, info, state([], []), equity, 0n).most);
  // A 25,000 position may move 0.5 % against the account: 125.
  const held = roomFor(1, info, state([{ notional: 25_000n * T }], []), equity, 5_000n * T);
  assert.equal(held.free, 5_000n * T);
  assert.ok(held.most < 2n * 4_875n * T && held.most > 2n * 4_860n * T);
  assert.equal(roomFor(0, info, state([{ notional: 50_000n * T }], []), equity, 10_000n * T).most, 0n);
});

test("the price where the loss floor is reached", () => {
  const at = (side: Side, notional: bigint, entry = 100_000n * P, market = 0) => ({ market, side, notional: notional * T, entry });
  const near = (v: bigint | undefined, want: bigint) => assert.ok(v !== undefined && v - want < P && want - v < P, `${v}`);
  // 2,000 long from 100,000, now worth 10 more: 30 to lose is 1.5 % of 2,000.
  near(floorPrice(0, [at(Side.Long, 2_000n)], 100_500n * P, 1_010n * T, 980n * T), 99_000n * P);
  near(floorPrice(0, [at(Side.Short, 2_000n)], 100_000n * P, 1_000n * T, 980n * T), 101_000n * P);
  // Another market's positions stay where they are, and a full hedge never gets there.
  near(floorPrice(0, [at(Side.Long, 2_000n), at(Side.Long, 9_000n, P, 1)], 100_000n * P, 1_000n * T, 980n * T), 99_000n * P);
  assert.equal(floorPrice(0, [at(Side.Long, 2_000n), at(Side.Short, 2_000n)], 100_000n * P, 1_000n * T, 980n * T), undefined);
  assert.equal(floorPrice(1, [at(Side.Long, 2_000n)], P, 1_000n * T, 980n * T), undefined);
  // So small a position cannot lose that much; a floor that is reached is reached now.
  assert.equal(floorPrice(0, [at(Side.Long, 10n)], 100_000n * P, 1_000n * T, 980n * T), undefined);
  assert.equal(floorPrice(0, [at(Side.Long, 2_000n)], 100_000n * P, 980n * T, 980n * T), 100_000n * P);
});

test("a later limit does not get the margin that a waiting one has set aside", () => {
  const equity = 1_000n * T;
  const order = (id: number, tag: string, market: number, notional: bigint, cancel_from = U64_MAX) => ({ id, ...waiting(tag, market, notional, cancel_from) });
  // 4,000 at 5x: 800 of margin and 1.80 of fee.
  const { free, aside } = roomFor(1, info, state([], [order(1, "Limit", 0, 4_000n * T)]), equity, 0n);
  assert.deepEqual([free, aside], [equity, 8_018_000_000n]);
  const eth: Partial<Draft> = { kind: "limit", size: "1500", trigger: "3000" };
  const m = { last: 3_100n * P, leverage: 2, free, aside };
  assert.match(check(eth, m).problems.size!, /Of the 1,000 that is free, limits that already wait have set 801\.8 aside/);
  assert.equal(check({ ...eth, size: "300" }, m).ok, true);
  // A market order has its turn before any limit, and gets that margin.
  assert.equal(check({ ...eth, kind: "market" }, m).ok, true);
  // One that does not fit, waits as a stop, or is being cancelled has set nothing aside; the earlier of two goes first.
  for (const o of [order(1, "Limit", 0, 6_000n * T), order(1, "Stop", 0, 4_000n * T), order(1, "Limit", 0, 4_000n * T, 5n)]) {
    assert.equal(roomFor(1, info, state([], [o]), equity, 0n).aside, 0n);
  }
  assert.equal(roomFor(1, info, state([], [order(2, "Limit", 0, 4_000n * T), order(1, "Limit", 0, 2_000n * T)]), equity, 0n).aside, 4_009_000_000n);
  // So the largest market order is that of an account where nothing waits, unless another market order does.
  const most = (orders: unknown[], kind?: "market") => roomFor(0, info, state([], orders), equity, 0n, kind).most;
  assert.equal(most([order(1, "Limit", 0, 4_000n * T), order(2, "Stop", 0, 500n * T)], "market"), most([]));
  assert.ok(most([order(1, "Open", 0, 4_000n * T)], "market") < most([]) / 4n);
});

test("nothing fits without free margin", () => {
  assert.ok(check({}, { free: 0n }).problems.size);
});

test("a size chosen by its risk loses that much at the stop loss, fees in", () => {
  for (const [side, last, stop, risk] of [
    [Side.Long, 103_000n * P, 101_000n * P, 100n * T],
    [Side.Short, 103_000n * P, 103_500n * P, 50n * T],
    [Side.Long, (12n * P) / 100n, (11n * P) / 100n, 7n * T],
  ] as const) {
    const size = sizeFor(risk, last, stop, btc.feePpm)!;
    const c = check({ side, size: `${size / T}.${String(size % T).padStart(7, "0")}`, stopLoss: `${stop / P}.${String(stop % P).padStart(14, "0")}` }, { last, free: 10n ** 15n });
    const lost = c.risk! + 2n * c.fee;
    assert.ok(lost <= risk + 2n && lost > risk - T / 1_000n, `${lost} of ${risk}`);
  }
  assert.equal(sizeFor(T, P, P, 450), undefined, "no distance, no size");
  assert.equal(sizeFor(0n, P, 2n * P, 450), undefined);
});

test("a risk chooses the size, and the margin limits it", () => {
  const start = 10_000n * T;
  const size = (d: Partial<Draft>, most = 50_000n * T) => sizeOf({ ...draft, risk: "0.5", stopLoss: "101970", ...d }, { at: btc.last, decimals: 14, feePpm: 450, start, most });
  assert.deepEqual(size({ risk: "" }), { size: "1000", less: false }, "a typed size stays");
  // 1 % to the stop loss and 0.09 % of fees: 50 are lost by 4,587.
  assert.deepEqual(size({}), { size: "4587", less: false });
  const c = check({ size: size({}).size, stopLoss: "101970" });
  const lost = c.risk! + 2n * c.fee;
  assert.ok(lost <= 50n * T && lost > 49n * T, `loses ${lost}`);
  assert.deepEqual(size({}, 2_000n * T), { size: "2000", less: true });
  assert.deepEqual(size({ stopLoss: "" }), { size: "", less: false }, "until there is a stop loss");
  assert.deepEqual(size({ stopLoss: "104000" }), { size: "", less: false }, "or on its wrong side");
  assert.match(size({ risk: "0.555" }).problem!, /two decimals/);
  assert.deepEqual(size({}, 0n), { size: "", less: true, problem: "No margin is free for another position." });
  assert.deepEqual(size({}, 12n * T + T / 4n), { size: "12.25", less: true }, "a small size keeps its cents");
  assert.equal(readRisk("1.25", start).value, 125n * T);
  assert.ok(readRisk("101", start).problem);
  assert.deepEqual(readRisk("", start), { problem: undefined });
});

test("a change of direction or type takes the prices with it that no longer fit", () => {
  const d: Draft = { side: Side.Long, kind: "limit", size: "100", risk: "", trigger: "99", stopLoss: "95", takeProfit: "110" };
  assert.deepEqual(revised(d, { side: Side.Short }), { ...d, side: Side.Short, trigger: "", stopLoss: "", takeProfit: "" });
  assert.deepEqual(revised(d, { kind: "stop" }), { ...d, kind: "stop", trigger: "" }, "its exits may still do");
  assert.deepEqual(revised(d, { side: Side.Long, kind: "limit", size: "5" }), { ...d, size: "5" }, "nothing changed but the size");
  assert.equal(revised(d, { side: Side.Short, trigger: "103" }).trigger, "103", "what comes with the change stays");
});

test("a size too small to be told is refused", () => {
  assert.equal(checkOrder({ ...draft, size: "0.009" }, btc).problems.size, "Use at least 0.01 USD.");
  assert.equal(checkOrder({ ...draft, size: "0.01" }, btc).problems.size, undefined);
});
