import assert from "node:assert/strict";
import { test } from "node:test";
import { LEADER, placeName, type Rect } from "../lib/extremes.ts";

// A phone's pane: 312 px wide, 500 high; the logo 35 by 19 px, 10 px from the bottom left, with 4 px of room.
const logo: Rect = { left: 6, right: 49, top: 467, bottom: 494 };
const WIDTH = 86; // "Low 44,448.13" in 12 px

test("a name beside a candle in the left half goes right when nothing is there", () => {
  assert.deepEqual(placeName(136, 300, WIDTH, true, { logo }), { right: true, to: 136 + LEADER });
});

test("a name that would run under a tag goes to the left of its candle", () => {
  // Tags from x 195 in its rows; on the right the name would reach 136 + 18 + 5 + 86 = 245.
  assert.deepEqual(placeName(136, 300, WIDTH, true, { tag: 195, logo }), { right: false, to: 136 - LEADER });
});

test("a tag further right than the name reaches leaves it on the right", () => {
  assert.deepEqual(placeName(136, 300, WIDTH, true, { tag: 260, logo }), { right: true, to: 136 + LEADER });
});

test("a name with no room on the left stays on the right, under the tag", () => {
  // On the left it would begin at 60 - 18 - 5 - 86 < 0.
  assert.deepEqual(placeName(60, 300, WIDTH, true, { tag: 150, logo }), { right: true, to: 60 + LEADER });
});

test("a name on the left goes there whatever the tags", () => {
  assert.deepEqual(placeName(250, 300, WIDTH, false, { tag: 195, logo }), { right: false, to: 250 - LEADER });
});

test("a name that would cover the logo is written right of it", () => {
  // At the bottom, left of a candle at x 120: it would begin at 120 - 18 - 5 - 86 = 11, over the logo.
  assert.deepEqual(placeName(120, 480, WIDTH, false, { logo }), { right: true, to: 120 + LEADER });
  // A candle over the logo itself: the leader runs past the logo.
  assert.deepEqual(placeName(20, 480, WIDTH, true, { logo }), { right: true, to: 49 - 5 });
});

test("the logo goes before the tags", () => {
  // Moved left for a tag, the name would cover the logo: it goes right of it again.
  assert.deepEqual(placeName(120, 480, WIDTH, true, { tag: 150, logo }), { right: true, to: 120 + LEADER });
});
