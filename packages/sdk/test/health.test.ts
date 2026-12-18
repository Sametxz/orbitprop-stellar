import assert from "node:assert/strict";
import { test } from "node:test";
import { KEEPER_MIN_XLM, PRICE_LATE_SECS, Status, behindOf, judge, storagePrice, toUnits, type HealthFacts } from "../src/index.js";

const XLM = 10_000_000n;
const fine = (more: Partial<HealthFacts> = {}): HealthFacts => ({
  ledger: 1,
  at: 1_797_537_974,
  prices: [{ archive: "A", last: 1_797_537_600, late: 0 }],
  active: 3,
  late: [],
  vault: { free: toUnits("1000000"), reserved: 0n },
  keeper: { address: "G", xlm: 9_890n * XLM, lastSent: 1_797_537_970 },
  storage: { bytes: 5.9e9, target: 7e9, price: 0.58 },
  ...more,
});
const LARGEST = toUnits("7451");
const codes = (f: HealthFacts) => judge(f, LARGEST).map((w) => `${w.level} ${w.code}`);

test("nothing is said while everything runs", () => {
  assert.deepEqual(codes(fine()), []);
  // The slowest price of 17 December was 219 s late: no reason for a word.
  assert.deepEqual(codes(fine({ prices: [{ archive: "A", last: 0, late: PRICE_LATE_SECS }] })), []);
});

test("a late price is told apart: nobody wrote it, or the feed has none", () => {
  const at = (waiting?: boolean) => judge(fine({ prices: [{ archive: "A", last: 1_797_537_600, late: 1_200, ...(waiting !== undefined && { waiting }) }] }), LARGEST)[0]!;
  assert.equal(at(true).code, "prices");
  assert.match(at(true).text, /since the one of 2026-12-17 20:00 UTC, though there are newer ones/);
  assert.equal(at(false).code, "feed");
  assert.match(at(false).text, /Reflector has published none/);
  // What cannot be found out is not blamed on the feed.
  assert.equal(at().code, "prices");
});

test("accounts, money and storage, the worst first", () => {
  assert.deepEqual(codes(fine({ late: [{ account: 7n, oracle: "A", behind: 2_000 }] })), ["bad accounts"]);
  assert.deepEqual(codes(fine({ vault: { free: LARGEST - 1n, reserved: 0n } })), ["bad vault"]);
  const soon = judge(fine({ vault: { free: LARGEST * 3n, reserved: 0n } }), LARGEST)[0]!;
  assert.equal(soon.level, "soon");
  assert.match(soon.text, /22,353 left: enough for 3 more/);
  assert.deepEqual(codes(fine({ keeper: { address: "G", xlm: KEEPER_MIN_XLM - 1n }, late: [{ account: 7n, oracle: "A", behind: 2_000 }] })), ["bad accounts", "soon keeper-money"]);
  assert.deepEqual(codes(fine({ storage: { bytes: 6.7e9, target: 7e9, price: 0.88 } })), ["soon storage"]);
  assert.deepEqual(codes(fine({ storage: { bytes: 7.01e9, target: 7e9, price: 20.3 } })), ["bad storage"]);
});

test("storage costs what the network worked out on 17 December, and far more above its target", () => {
  const testnet = { target: 7_000_000_000, low: -17_000, high: 10_000, growth: 5_000 };
  assert.equal(storagePrice(7_000_000_000, testnet), 1);
  assert.equal(storagePrice(5_914_000_000, testnet).toFixed(2), "0.58");
  assert.equal(storagePrice(7_010_000_000, testnet).toFixed(1), "20.3");
  // Never below the network's least.
  assert.equal(storagePrice(1_000_000_000, testnet), 0.1);
});

test("an account is behind the last price it could have been given", () => {
  const info = { finality_lag: 360n, resolution: 300n } as never;
  const state = (cursor: bigint, more = {}) => ({ status: Status.Active, cursor, positions: [{}], orders: [], intents: [], ...more }) as never;
  // At 10,000 the tick 9,600 is final (9,600 + 360 = 9,960).
  assert.equal(behindOf({ info, state: state(9_000n) }, 10_000), 600);
  // Its archive ends earlier: that is where it can get to.
  assert.equal(behindOf({ info, state: state(9_000n) }, 10_000, 9_300), 300);
  assert.equal(behindOf({ info, state: state(9_600n) }, 10_000), 0);
  // Nothing waits, or it is over.
  assert.equal(behindOf({ info, state: state(0n, { positions: [] }) }, 10_000), undefined);
  assert.equal(behindOf({ info, state: state(0n, { status: Status.Halted }) }, 10_000), undefined);
});
