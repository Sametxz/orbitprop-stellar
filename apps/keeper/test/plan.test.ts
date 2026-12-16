import assert from "node:assert/strict";
import { test } from "node:test";
import { Stage, Status, type AccountState, type OrbitEvent } from "@orbitprop/sdk";
import {
  advanced,
  apply,
  batches,
  due,
  failed,
  MAX_BACKOFF_SECS,
  needsChallenge,
  needsInfo,
  releasable,
  seed,
  seedChallenge,
  track,
  type Tracks,
} from "../src/plan.js";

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

test("fills and cancels clear pending orders and track positions, idempotently", () => {
  const tracks = setup();
  const events = [
    venue("OrderPlaced", { account: 1n, order: 1, active_from: 100n }),
    venue("OrderPlaced", { account: 1n, order: 2, active_from: 100n }),
    venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }),
    venue("OrderCancelled", { account: 1n, order: 2 }),
  ];
  // Replaying events twice (state seed plus overlapping events) changes nothing.
  for (const e of [...events, ...events]) apply(tracks, e);
  const t = tracks.get(1n)!;
  assert.equal(t.pending.size, 0);
  assert.deepEqual([...t.positions], [1]);
  apply(tracks, venue("OrderFilled", { account: 1n, order: 3, position: 1, closing: true }));
  assert.equal(t.positions.size, 0);
});

test("open positions are swept periodically, not continuously", () => {
  const tracks = setup();
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }));
  tracks.get(1n)!.lastAdvance = 1_000;
  assert.deepEqual(due(tracks, { now: 1_059, sweepSecs: 60 }), []);
  assert.deepEqual(due(tracks, { now: 1_060, sweepSecs: 60 }), [{ account: 1n, reason: "sweep" }]);
  assert.deepEqual(due(tracks, { now: 9_999, sweepSecs: 0 }), []);
});

test("conditional orders are swept like positions, not due at once", () => {
  const tracks = setup();
  const limit = { tag: "Limit", values: [{ market: 0, side: 0, notional: 1n, price: 1n }] };
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, req: limit, active_from: 100n }));
  const brackets = { tag: "Brackets", values: [{ position: 1, stop_loss: 1n, take_profit: null }] };
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 2, req: brackets, active_from: 100n }));
  const t = tracks.get(1n)!;
  assert.deepEqual([...t.resting], [1, 2]);
  t.lastAdvance = 100;
  assert.deepEqual(due(tracks, { now: 159, sweepSecs: 60 }), []);
  assert.deepEqual(due(tracks, { now: 160, sweepSecs: 60 }), [{ account: 1n, reason: "sweep" }]);
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }));
  apply(tracks, venue("OrderCancelled", { account: 1n, order: 2 }));
  assert.equal(t.resting.size, 0);
  // Seeding sorts stored orders the same way.
  seed(tracks, 1n, {
    status: Status.Active,
    orders: [
      { id: 3, active_from: 70n, req: { tag: "Open", values: [{}] } },
      { id: 4, active_from: 70n, req: brackets },
    ],
    positions: [],
    intents: [],
  } as unknown as AccountState);
  assert.deepEqual([...t.pending], [[3, 70n]]);
  assert.deepEqual([...t.resting], [4]);
});

test("halted accounts are left alone", () => {
  const tracks = setup();
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 0n }));
  apply(tracks, venue("AccountHalted", { account: 1n }));
  assert.deepEqual(due(tracks, { now: 10, sweepSecs: 1 }), []);
  assert.deepEqual(needsInfo(tracks, 10), []);
});

test("accounts with unknown lag need info first and are never due", () => {
  const tracks: Tracks = new Map();
  apply(tracks, venue("OrderPlaced", { account: 7n, order: 1, active_from: 0n }));
  assert.deepEqual(needsInfo(tracks, 0), [7n]);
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
    apply(tracks, venue("OrderFilled", { account: a, order: 1, position: 1, closing: false }));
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

test("a queued intent makes the account due until an advance catches up", () => {
  const tracks = setup();
  apply(tracks, venue("IntentQueued", { account: 1n, at: 50n, active_from: 60n }));
  assert.deepEqual(due(tracks, { now: 50, sweepSecs: 0 }), [{ account: 1n, reason: "behind" }]);
  const t = tracks.get(1n)!;
  advanced(t, 51, { more: true, halted: false });
  assert.deepEqual(due(tracks, { now: 52, sweepSecs: 0 }), [{ account: 1n, reason: "behind" }]);
  advanced(t, 53, { more: false, halted: false });
  assert.deepEqual(due(tracks, { now: 54, sweepSecs: 0 }), []);
});

test("accounts that are behind take turns with sweeps and never share a call with a due order", () => {
  const tracks: Tracks = new Map();
  for (const a of [1n, 2n, 3n, 9n]) {
    const t = track(tracks, a);
    t.finalityLag = 0n;
    t.oracle = "O";
    t.positions.add(1);
    t.lastAdvance = Number(a);
  }
  for (const a of [1n, 2n, 3n]) tracks.get(a)!.behind = true;
  tracks.get(9n)!.pending.set(2, 90n);
  const list = due(tracks, { now: 100, sweepSecs: 60, maxSweeps: 2 });
  assert.deepEqual(list, [
    { account: 9n, reason: "order" },
    { account: 1n, reason: "behind" },
    { account: 2n, reason: "behind" },
  ]);
  assert.deepEqual(batches(list, tracks, 8).map((b) => b.map((x) => x.account)), [[9n], [1n], [2n]]);
  // Once advanced, they go to the back of the line.
  advanced(tracks.get(1n)!, 100, { more: true, halted: false });
  assert.deepEqual(due(tracks, { now: 101, sweepSecs: 60, maxSweeps: 2 }).map((d) => d.account), [9n, 2n, 3n]);
});

test("strangers' accounts cost no reads", () => {
  const tracks: Tracks = new Map();
  const ours = new Set(["PROGRAM"]);
  apply(tracks, venue("AccountOpened", { account: 1n, manager: "SOMEBODY" }), ours);
  apply(tracks, venue("AccountOpened", { account: 2n, manager: "PROGRAM" }), ours);
  assert.deepEqual([tracks.get(1n)!.foreign, tracks.get(2n)!.foreign], [true, false]);
  // Nothing to do yet, so nothing to read.
  assert.deepEqual(needsInfo(tracks, 0), []);
  for (const a of [1n, 2n]) apply(tracks, venue("OrderPlaced", { account: a, order: 1, active_from: 0n }));
  assert.deepEqual(needsInfo(tracks, 0), [2n]);
  // After a restart the manager is unknown: known challenges are read first.
  for (const a of [3n, 4n]) track(tracks, a).pending.set(1, 0n);
  seedChallenge(tracks, 4n, { account: 4n, stage: Stage.Phase1 });
  assert.deepEqual(needsInfo(tracks, 0), [4n, 2n, 3n]);
});

test("failing accounts back off exponentially, capped", () => {
  const tracks = setup();
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 0n }));
  const t = tracks.get(1n)!;
  failed(t, 100, 2);
  assert.equal(t.retryAt, 102);
  assert.deepEqual(due(tracks, { now: 101, sweepSecs: 0 }), []);
  failed(t, 102, 2);
  assert.equal(t.retryAt, 106);
  for (let i = 0; i < 20; i++) failed(t, 200, 2);
  assert.equal(t.retryAt, 200 + MAX_BACKOFF_SECS);
  advanced(t, 600);
  assert.equal(t.failures, 0);
  assert.deepEqual(due(tracks, { now: 600, sweepSecs: 0 }), [{ account: 1n, reason: "order" }]);
});

test("seeding from stored state replaces what was known", () => {
  const tracks: Tracks = new Map();
  track(tracks, 4n).pending.set(99, 1n);
  const state = {
    status: Status.Active,
    orders: [{ id: 3, active_from: 70n }],
    positions: [{ id: 2 }],
    intents: [{}],
  } as unknown as AccountState;
  seed(tracks, 4n, state);
  const t = tracks.get(4n)!;
  assert.deepEqual([...t.pending], [[3, 70n]]);
  assert.deepEqual([...t.positions], [2]);
  assert.equal(t.behind, true);
  seed(tracks, 4n, { ...state, status: Status.Halted } as AccountState);
  assert.equal(t.halted, true);
  assert.equal(t.behind, false);
});

test("accounts opened by another manager are never due", () => {
  const tracks = setup();
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 100n }));
  tracks.get(1n)!.foreign = true;
  assert.deepEqual(due(tracks, { now: 200, sweepSecs: 1 }), []);
});

test("batches group accounts by oracle and lag, in order, capped", () => {
  const tracks: Tracks = new Map();
  const set = (a: bigint, oracle: string, lag: bigint) => {
    const t = track(tracks, a);
    t.oracle = oracle;
    t.finalityLag = lag;
  };
  set(1n, "demo", 0n);
  set(2n, "reflector", 120n);
  set(3n, "demo", 0n);
  set(4n, "demo", 0n);
  set(5n, "demo", 5n);
  const list = [1n, 2n, 3n, 4n, 5n].map((account) => ({ account }));
  const ids = (b: { account: bigint }[][]) => b.map((g) => g.map((x) => x.account));
  assert.deepEqual(ids(batches(list, tracks, 8)), [[1n, 3n, 4n], [2n], [5n]]);
  assert.deepEqual(ids(batches(list, tracks, 2)), [[1n, 3n], [2n], [4n], [5n]]);
});

const program = (name: string, data: Record<string, unknown>) =>
  ({ source: "prop_challenge", event: { name, data }, meta }) as unknown as OrbitEvent;

test("a halted challenge account is releasable once, until the failure is recorded", () => {
  const tracks = setup();
  seedChallenge(tracks, 7n, { account: 1n, stage: Stage.Phase1 });
  assert.deepEqual(releasable(tracks, 0), []);
  apply(tracks, venue("AccountHalted", { account: 1n }));
  assert.deepEqual(releasable(tracks, 0), [{ account: 1n, challenge: 7n }]);
  // Backing off after a failed call.
  failed(tracks.get(1n)!, 0, 4);
  assert.deepEqual(releasable(tracks, 3), []);
  assert.deepEqual(releasable(tracks, 4), [{ account: 1n, challenge: 7n }]);
  apply(tracks, program("ChallengeFailed", { challenge: 7n }));
  assert.deepEqual(releasable(tracks, 4), []);
});

test("challenges seeded as failed, or accounts without a challenge, are never released", () => {
  const tracks = setup();
  apply(tracks, venue("AccountHalted", { account: 1n }));
  assert.deepEqual(releasable(tracks, 0), []); // not a challenge account
  seedChallenge(tracks, 3n, { account: 1n, stage: Stage.Failed });
  assert.deepEqual(releasable(tracks, 0), []);
});

test("a funded stage moves the challenge to its new account", () => {
  const tracks = setup();
  seedChallenge(tracks, 2n, { account: 1n, stage: Stage.Phase2 });
  apply(tracks, program("PhaseAdvanced", { challenge: 2n, stage: Stage.Funded, account: 5n }));
  apply(tracks, venue("AccountHalted", { account: 5n }));
  assert.deepEqual(
    releasable(tracks, 0).filter((r) => r.account === 5n),
    [{ account: 5n, challenge: 2n }],
  );
  // The passed phase-2 account no longer stands for the challenge.
  assert.equal(tracks.get(1n)?.challenge, undefined);
  apply(tracks, venue("AccountHalted", { account: 1n }));
  assert.deepEqual(releasable(tracks, 0).filter((r) => r.account === 1n), []);
});

test("an account its challenge has left is no longer advanced", () => {
  const tracks = setup();
  for (const [a, o] of [[1n, 1], [5n, 2]] as const) {
    const t = track(tracks, a);
    t.finalityLag = 0n;
    t.pending.set(o, 100n);
  }
  seedChallenge(tracks, 1n, { account: 1n, stage: Stage.Phase1 });
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [1n, 5n]);
  apply(tracks, program("PhaseAdvanced", { challenge: 1n, stage: Stage.Phase2, account: 5n }));
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [5n]);
  // Late news of its purchase does not bring it back.
  apply(tracks, program("Joined", { trader: "G", product: 0, account: 1n }));
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [5n]);
});

test("after a restart, accounts with work are looked up and passed ones are skipped", () => {
  const tracks: Tracks = new Map();
  for (const a of [1n, 2n, 3n, 4n]) {
    const t = track(tracks, a);
    t.finalityLag = 0n;
    if (a < 4n) t.positions.add(1);
  }
  // Account 4 has nothing open, so nobody needs its challenge.
  assert.deepEqual(needsChallenge(tracks, 0), [1n, 2n, 3n]);
  seedChallenge(tracks, 1n, { account: 3n, phase2: 2n, stage: Stage.Funded });
  assert.deepEqual(needsChallenge(tracks, 0), []);
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 1 }).map((d) => d.account), [3n]);
  // In phase 2 the second account is the current one.
  const other: Tracks = new Map();
  for (const a of [1n, 2n]) track(other, a).halted = true;
  seedChallenge(other, 1n, { account: 2n, phase2: 2n, stage: Stage.Phase2 });
  assert.deepEqual(releasable(other, 0), [{ account: 2n, challenge: 1n }]);
});

test("old news of a stage change does not stop service to the current account", () => {
  const tracks = setup();
  const live = track(tracks, 9n);
  live.finalityLag = 0n;
  live.pending.set(1, 100n);
  // Read from state: already funded on account 9. The events that led there
  // arrive afterwards.
  seedChallenge(tracks, 1n, { account: 9n, phase2: 5n, stage: Stage.Funded });
  apply(tracks, program("Joined", { trader: "G", product: 0, account: 1n }));
  apply(tracks, program("PhaseAdvanced", { challenge: 1n, stage: Stage.Phase2, account: 5n }));
  assert.deepEqual([live.left, live.challenge], [false, 1n]);
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [9n]);
  apply(tracks, program("PhaseAdvanced", { challenge: 1n, stage: Stage.Funded, account: 9n }));
  assert.equal(live.left, false);
  // Passed accounts that halt are nobody's failure.
  for (const a of [1n, 5n]) apply(tracks, venue("AccountHalted", { account: a }));
  assert.deepEqual(releasable(tracks, 0), []);
  assert.deepEqual(needsChallenge(tracks, 0), []);
  // And a late read of older state changes nothing either.
  seedChallenge(tracks, 1n, { account: 5n, phase2: 5n, stage: Stage.Phase2 });
  assert.equal(live.challenge, 1n);
});

test("a lookup that fails does not hold up an advance", () => {
  const tracks = setup();
  const t = track(tracks, 1n);
  t.finalityLag = 0n;
  t.pending.set(1, 100n);
  assert.deepEqual(needsChallenge(tracks, 100), [1n]);
  t.lookUpAt = 160;
  assert.deepEqual(needsChallenge(tracks, 100), []);
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [1n]);
  assert.deepEqual(needsChallenge(tracks, 160), [1n]);
});

test("joining ties the challenge to its account; unknown halted accounts are looked up once", () => {
  const tracks: Tracks = new Map();
  apply(tracks, program("Joined", { trader: "G", product: 0, account: 4n }));
  apply(tracks, venue("AccountHalted", { account: 4n }));
  assert.deepEqual(releasable(tracks, 0), [{ account: 4n, challenge: 4n }]);
  assert.deepEqual(needsChallenge(tracks, 0), []);
  // Seeded from state (no events): halted, challenge unknown.
  apply(tracks, venue("AccountHalted", { account: 9n }));
  assert.deepEqual(needsChallenge(tracks, 0), [9n]);
  tracks.get(9n)!.lookedUp = true;
  assert.deepEqual(needsChallenge(tracks, 0), []);
});
