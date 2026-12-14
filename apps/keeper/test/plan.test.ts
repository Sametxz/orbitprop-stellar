import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrbitEvent } from "@orbitprop/sdk";
import { apply, due, needsInfo, type Tracks } from "../src/plan.js";

const meta = { id: "x", ledger: 1, closedAt: 0, txHash: "h" };
const venue = (name: string, data: Record<string, unknown>) =>
  ({ source: "venue", event: { name, data }, meta }) as unknown as OrbitEvent;

function setup(lag = 0n): Tracks {
  const tracks: Tracks = new Map();
  apply(tracks, venue("AccountOpened", { account: 1n }));
  tracks.get(1n)!.finalityLag = lag;
  return tracks;
}

test("an order is due once its first tick is final", () => {
  const tracks = setup(5n);
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 100n }));
  assert.deepEqual(due(tracks, { now: 104, sweepSecs: 0 }), []);
  assert.deepEqual(due(tracks, { now: 105, sweepSecs: 0 }), [{ account: 1n, reason: "order" }]);
});

test("fills and cancels clear pending orders and count positions", () => {
  const tracks = setup();
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 100n }));
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 2, active_from: 100n }));
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, closing: false }));
  apply(tracks, venue("OrderCancelled", { account: 1n, order: 2 }));
  const t = tracks.get(1n)!;
  assert.equal(t.pending.size, 0);
  assert.equal(t.openPositions, 1);
  apply(tracks, venue("OrderFilled", { account: 1n, order: 3, closing: true }));
  assert.equal(t.openPositions, 0);
});

test("open positions are swept periodically, not continuously", () => {
  const tracks = setup();
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, closing: false }));
  tracks.get(1n)!.lastAdvance = 1_000;
  assert.deepEqual(due(tracks, { now: 1_059, sweepSecs: 60 }), []);
  assert.deepEqual(due(tracks, { now: 1_060, sweepSecs: 60 }), [{ account: 1n, reason: "sweep" }]);
  assert.deepEqual(due(tracks, { now: 9_999, sweepSecs: 0 }), []);
});

test("halted accounts are left alone", () => {
  const tracks = setup();
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 0n }));
  apply(tracks, venue("AccountHalted", { account: 1n }));
  assert.deepEqual(due(tracks, { now: 10, sweepSecs: 1 }), []);
  assert.deepEqual(needsInfo(tracks), []);
});

test("accounts with unknown lag need info first and are never due", () => {
  const tracks: Tracks = new Map();
  apply(tracks, venue("OrderPlaced", { account: 7n, order: 1, active_from: 0n }));
  assert.deepEqual(needsInfo(tracks), [7n]);
  assert.deepEqual(due(tracks, { now: 1_000, sweepSecs: 0 }), []);
});

test("program events are ignored", () => {
  const tracks: Tracks = new Map();
  apply(tracks, { source: "prop_challenge", event: { name: "Joined", data: {} }, meta } as unknown as OrbitEvent);
  assert.equal(tracks.size, 0);
});

test("due orders come before sweeps, and sweeps are capped, oldest first", () => {
  const tracks: Tracks = new Map();
  for (const a of [1n, 2n, 3n, 9n]) {
    apply(tracks, venue("OrderFilled", { account: a, order: 1, closing: false }));
    tracks.get(a)!.finalityLag = 0n;
  }
  tracks.get(1n)!.lastAdvance = 50;
  tracks.get(2n)!.lastAdvance = 10;
  tracks.get(3n)!.lastAdvance = 30;
  apply(tracks, venue("OrderPlaced", { account: 9n, order: 2, active_from: 90n }));
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 10, maxSweeps: 2 }), [
    { account: 9n, reason: "order" },
    { account: 2n, reason: "sweep" },
    { account: 3n, reason: "sweep" },
  ]);
});
