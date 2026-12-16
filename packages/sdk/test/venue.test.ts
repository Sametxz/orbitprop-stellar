import assert from "node:assert/strict";
import { test } from "node:test";
import { quietWait, unpinned } from "../src/index.js";

test("a write waits only when a tick becomes final within the landing time", () => {
  // 10 s ticks, no lag: tick 100 is final at 100, the next at 110.
  assert.equal(quietWait(100n, 10n, 0n, 7n), 0n); // next at 110: 10 s away
  assert.equal(quietWait(102n, 10n, 0n, 7n), 0n); // 8 s away
  assert.equal(quietWait(103n, 10n, 0n, 7n), 7n); // 7 s away: wait for it
  assert.equal(quietWait(109n, 10n, 0n, 7n), 1n);
  // 300 s ticks, 120 s lag: tick 600 is final at 720.
  assert.equal(quietWait(700n, 300n, 120n, 7n), 0n); // 20 s away
  assert.equal(quietWait(715n, 300n, 120n, 7n), 5n);
  assert.equal(quietWait(720n, 300n, 120n, 7n), 0n); // just became final
  // The default covers a write landing two ledgers after its simulation:
  // on 10 s ticks it always simulates just after a tick becomes final.
  assert.equal(quietWait(101n, 10n, 0n), 9n);
  assert.equal(quietWait(109n, 10n, 0n), 1n);
  assert.equal(quietWait(709n, 300n, 120n), 0n); // 11 s away on 300 s ticks: no wait
  assert.equal(quietWait(710n, 300n, 120n), 10n);
  // Degenerate inputs never wait.
  assert.equal(quietWait(5n, 10n, 60n), 0n);
  assert.equal(quietWait(5n, 0n, 0n), 0n);
});

test("an account with final ticks left is reported as such, although the call was pinned", () => {
  const report = { cursor: 1_280n, fills: 1, halted: false, more: false, ticks: 128 };
  assert.deepEqual(unpinned(report, { ...report, more: true }), { ...report, more: true });
  assert.equal(unpinned(report, report).more, false);
  assert.equal(unpinned({ ...report, more: true }, report).more, true);
  assert.equal(unpinned(report).more, false);
});
