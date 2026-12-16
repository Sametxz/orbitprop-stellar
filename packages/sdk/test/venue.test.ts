import assert from "node:assert/strict";
import { test } from "node:test";
import { Status, unpinned } from "../src/index.js";

test("an account with final ticks left is reported as such, although the call was pinned", () => {
  const report = { cursor: 1_280n, fills: 1, status: Status.Active, more: false, ticks: 128 };
  assert.deepEqual(unpinned(report, { ...report, more: true }), { ...report, more: true });
  assert.equal(unpinned(report, report).more, false);
  assert.equal(unpinned({ ...report, more: true }, report).more, true);
  assert.equal(unpinned(report).more, false);
});
