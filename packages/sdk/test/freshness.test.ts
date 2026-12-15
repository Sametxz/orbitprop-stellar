import assert from "node:assert/strict";
import { test } from "node:test";
import { freshness, type AccountState, type AccountView } from "../src/index.js";

const state = (cursor: bigint, work = false) =>
  ({ cursor, positions: work ? [{}] : [], orders: [], intents: [] }) as unknown as AccountState;
const view = (final_until: bigint, settled = true, as_of = final_until) =>
  ({ final_until, settled, as_of }) as unknown as AccountView;

test("an idle account is never lagging, however far behind", () => {
  const f = freshness(view(10_000n), state(1_000n), 10n);
  assert.deepEqual(f, { lastFinalTick: 10_000n, chainBehind: 9_000n, feedBehind: 0n, level: "ok" });
});

test("an account with work lags after two ticks and a minute", () => {
  // 10 s ticks: the limit is 80 s behind the last final tick (1_005 -> 1_000).
  assert.equal(freshness(view(1_005n), state(920n, true), 10n).level, "ok");
  assert.equal(freshness(view(1_005n), state(910n, true), 10n).level, "lagging");
  assert.equal(freshness(view(1_005n), state(910n, true), 10n).chainBehind, 90n);
  // 5-minute ticks: 660 s.
  assert.equal(freshness(view(10_000n), state(9_300n, true), 300n).level, "ok");
  assert.equal(freshness(view(10_000n), state(9_000n, true), 300n).level, "lagging");
});

test("a view that could not catch up is stale, with or without work", () => {
  assert.equal(freshness(view(10_000n, false), state(1_000n), 10n).level, "stale");
  assert.equal(freshness(view(10_000n, false), state(1_000n, true), 10n).level, "stale");
});

test("a cursor ahead of the final tick counts as zero behind", () => {
  assert.equal(freshness(view(1_000n), state(1_000n, true), 10n).chainBehind, 0n);
});

test("a price feed behind the finality lag shows as feed", () => {
  // Lag 120 at a 300 s tick: at 10,200 the tick 9,900 is final by lag.
  assert.equal(freshness(view(9_900n, true, 10_200n), state(9_900n, true), 300n, 120n).level, "ok");
  // The oracle stopped at 9,000: three ticks behind.
  const f = freshness(view(9_000n, true, 10_200n), state(9_000n, true), 300n, 120n);
  assert.equal(f.level, "feed");
  assert.equal(f.feedBehind, 900n);
  // One tick behind is normal publication delay.
  assert.equal(freshness(view(9_600n, true, 10_200n), state(9_600n, true), 300n, 120n).level, "ok");
});
