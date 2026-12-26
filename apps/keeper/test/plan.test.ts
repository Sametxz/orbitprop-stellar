import assert from "node:assert/strict";
import { test } from "node:test";
import { Stage, Status, type AccountInfo, type AccountState, type OrdealEvent } from "@ordealprop/sdk";
import {
  acted,
  advanced,
  apply as applyTo,
  batches,
  due,
  failed,
  MAX_BACKOFF_SECS,
  MAX_SWEEP_SECS,
  needsChallenge,
  needsInfo,
  releasable,
  runOut,
  seed,
  seedChallenge,
  sweepEvery,
  terms,
  track,
  type Tracks,
} from "../src/plan.js";

const meta = { id: "x", ledger: 1, closedAt: 0, txHash: "h" };
const venue = (name: string, data: Record<string, unknown>) =>
  ({ source: "venue", event: { name, data }, meta }) as unknown as OrdealEvent;

/** Our programs; accounts of anybody else are not followed. */
const OURS = new Set(["PROGRAM", "REPLACED"]);
const apply = (tracks: Tracks, e: OrdealEvent) => applyTo(tracks, e, OURS);
const opened = (account: bigint, manager = "PROGRAM") => venue("AccountOpened", { account, manager, owner: "TRADER" });

function setup(lag = 0n): Tracks {
  const tracks: Tracks = new Map();
  apply(tracks, opened(1n));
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
    touched_at: 0n,
  } as unknown as AccountState);
  assert.deepEqual([...t.pending], [[3, 70n]]);
  assert.deepEqual([...t.resting], [4]);
});

test("a stop that a price has reached is due at the next price", () => {
  const tracks = setup(5n);
  const t = tracks.get(1n)!;
  t.resolution = 10;
  const stop = { tag: "Stop", values: [{ market: 0, side: 0, notional: 1n, price: 1n }] };
  apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, req: stop, active_from: 100n }));
  assert.deepEqual([[...t.resting], t.pending.size], [[1], 0]);
  // Twice, as an event that the seeded state already reflects is replayed.
  for (let i = 0; i < 2; i++) apply(tracks, venue("OrderTriggered", { account: 1n, order: 1, price: 2n, tick: 150n }));
  assert.deepEqual([t.resting.size, [...t.pending]], [0, [[1, 160n]]]);
  assert.deepEqual(due(tracks, { now: 164, sweepSecs: 0 }), []);
  assert.deepEqual(due(tracks, { now: 165, sweepSecs: 0 }), [{ account: 1n, reason: "order" }]);
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }));
  assert.equal(t.pending.size, 0);
  // The stored order says so too.
  const brackets = { tag: "Brackets", values: [{ position: 1, stop_loss: 1n, take_profit: null }] };
  const orders = [{ id: 2, active_from: 170n, req: brackets, triggered: true }, { id: 3, active_from: 170n, req: brackets, triggered: false }];
  seed(tracks, 1n, { status: Status.Active, orders, positions: [], intents: [], touched_at: 0n } as unknown as AccountState);
  assert.deepEqual([[...t.pending], [...t.resting]], [[[2, 170n]], [3]]);
});

test("accounts that have halted or expired are left alone", () => {
  for (const end of ["AccountHalted", "AccountExpired"]) {
    const tracks = setup();
    apply(tracks, venue("OrderPlaced", { account: 1n, order: 1, active_from: 0n }));
    apply(tracks, venue(end, { account: 1n }));
    assert.deepEqual(due(tracks, { now: 10, sweepSecs: 1 }), []);
    assert.deepEqual(needsInfo(tracks), []);
  }
});

test("accounts with unknown lag need info first and are never due", () => {
  const tracks: Tracks = new Map();
  // Also without an order: when it ends unused is in its terms.
  for (const a of [5n, 7n]) apply(tracks, opened(a));
  assert.deepEqual(needsInfo(tracks), [5n, 7n]);
  apply(tracks, venue("OrderPlaced", { account: 7n, order: 1, active_from: 0n }));
  assert.deepEqual(needsInfo(tracks), [7n, 5n], "those with work first");
  assert.deepEqual(due(tracks, { now: 1_000, sweepSecs: 0 }), []);
});

test("program events are ignored", () => {
  const tracks: Tracks = new Map();
  apply(tracks, { source: "prop_challenge", event: { name: "Joined", data: {} }, meta } as unknown as OrdealEvent);
  assert.equal(tracks.size, 0);
});

test("due orders come before sweeps, and sweeps are capped, oldest first", () => {
  const tracks: Tracks = new Map();
  for (const a of [1n, 2n, 3n, 9n]) {
    apply(tracks, opened(a));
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
  advanced(t, 51, { more: true, status: Status.Active });
  assert.deepEqual(due(tracks, { now: 52, sweepSecs: 0 }), [{ account: 1n, reason: "behind" }]);
  advanced(t, 53, { more: false, status: Status.Active });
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
  advanced(tracks.get(1n)!, 100, { more: true, status: Status.Active });
  assert.deepEqual(due(tracks, { now: 101, sweepSecs: 60, maxSweeps: 2 }).map((d) => d.account), [9n, 2n, 3n]);
});

test("strangers' accounts are not followed, whatever they do", () => {
  const tracks: Tracks = new Map();
  for (const [a, manager] of [[1n, "SOMEBODY"], [2n, "PROGRAM"], [3n, "REPLACED"]] as const) apply(tracks, opened(a, manager));
  assert.deepEqual([...tracks.keys()], [2n, 3n]);
  for (const e of [
    venue("OrderPlaced", { account: 1n, order: 1, active_from: 0n }),
    venue("IntentQueued", { account: 1n, at: 0n, active_from: 0n }),
    venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }),
    venue("AccountHalted", { account: 1n }),
    venue("AccountOpened", { account: 4n }),
  ]) apply(tracks, e);
  assert.deepEqual([...tracks.keys()], [2n, 3n]);
  assert.deepEqual([tracks.get(3n)!.manager, tracks.get(3n)!.owner], ["REPLACED", "TRADER"]);
});

test("the longer a trader is away, the less often their account is swept", () => {
  const tracks = setup();
  const limit = { tag: "Limit", values: [{ market: 0, side: 0, notional: 1n, price: 1n }] };
  const placed = venue("OrderPlaced", { account: 1n, order: 1, req: limit, active_from: 10n });
  apply(tracks, { ...placed, meta: { ...meta, closedAt: 1_000 } } as OrdealEvent);
  const t = tracks.get(1n)!;
  const every = (away: number) => sweepEvery(t, 1_000 + away, 60);
  assert.deepEqual([0, 3_600, 7_200, 36_000, 9_999_999].map(every), [60, 60, 120, 600, MAX_SWEEP_SECS]);
  t.lastAdvance = 1_000 + 7_200 - 119;
  assert.deepEqual(due(tracks, { now: 1_000 + 7_200, sweepSecs: 60 }), []);
  t.lastAdvance--;
  assert.deepEqual(due(tracks, { now: 1_000 + 7_200, sweepSecs: 60 }), [{ account: 1n, reason: "sweep" }]);
  // Their next order brings the pace back.
  apply(tracks, { ...venue("IntentQueued", { account: 1n, at: 0n, active_from: 0n }), meta: { ...meta, closedAt: 8_000 } } as OrdealEvent);
  assert.equal(sweepEvery(t, 8_010, 60), 60);
  // After a restart nobody knows how long they have been away: it counts from then.
  const fresh: Tracks = new Map();
  seed(fresh, 1n, { status: Status.Active, orders: [], positions: [{ id: 1 }], intents: [], touched_at: 0n } as unknown as AccountState, undefined, 50_000);
  assert.equal(sweepEvery(fresh.get(1n)!, 50_100, 60), 60);
});

test("among due orders the one that has waited longest goes first, and one that could not be filled goes to the back", () => {
  const tracks: Tracks = new Map();
  for (const [a, from] of [[1n, 300n], [2n, 100n], [3n, 200n]] as const) {
    apply(tracks, opened(a));
    tracks.get(a)!.finalityLag = 0n;
    apply(tracks, venue("OrderPlaced", { account: a, order: 1, active_from: from }));
  }
  const order = () => due(tracks, { now: 400, sweepSecs: 0 }).map((d) => d.account);
  assert.deepEqual(order(), [2n, 3n, 1n]);
  // Its feed stands still: the call found nothing to do, and the order is still there.
  advanced(tracks.get(2n)!, 400);
  assert.deepEqual(order(), [3n, 1n, 2n]);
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
    touched_at: 40n,
  } as unknown as AccountState;
  seed(tracks, 4n, state);
  const t = tracks.get(4n)!;
  assert.deepEqual([...t.pending], [[3, 70n]]);
  assert.deepEqual([...t.positions], [2]);
  assert.equal(t.behind, true);
  assert.equal(t.activeAt, 40);
  seed(tracks, 4n, { ...state, status: Status.Halted } as AccountState);
  assert.equal(t.over, true);
  assert.equal(t.behind, false);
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
  ({ source: "prop_challenge", event: { name, data }, meta }) as unknown as OrdealEvent;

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

test("an end that its trader recorded before our next sweep leaves one advance to send", () => {
  const tracks = setup();
  seedChallenge(tracks, 7n, { account: 1n, stage: Stage.Phase1 });
  apply(tracks, venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }));
  tracks.get(1n)!.lastAdvance = 100;
  // Recording it works the account out and writes nothing to the venue.
  apply(tracks, program("ChallengeFailed", { challenge: 7n }));
  assert.deepEqual(due(tracks, { now: 101, sweepSecs: 60 }), [{ account: 1n, reason: "behind" }]);
  advanced(tracks.get(1n)!, 101, { more: false, status: Status.Halted });
  assert.deepEqual(due(tracks, { now: 999, sweepSecs: 60 }), []);
  // Looked at once more: there is nothing to release, and then it is forgotten.
  assert.deepEqual(releasable(tracks, 999), [{ account: 1n, challenge: 7n }]);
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
  // The passed phase-2 account is forgotten.
  assert.equal(tracks.has(1n), false);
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
  for (const a of [1n, 2n]) track(other, a).over = true;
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
  assert.deepEqual([[...tracks.keys()], live.challenge], [[9n], 1n]);
  assert.deepEqual(due(tracks, { now: 100, sweepSecs: 0 }).map((d) => d.account), [9n]);
  apply(tracks, program("PhaseAdvanced", { challenge: 1n, stage: Stage.Funded, account: 9n }));
  assert.equal(tracks.get(9n), live);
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

test("joining ties the challenge to its account; the one of a replaced program is looked up", () => {
  const tracks: Tracks = new Map();
  apply(tracks, opened(4n));
  apply(tracks, program("Joined", { trader: "G", product: 0, account: 4n }));
  apply(tracks, venue("AccountHalted", { account: 4n }));
  assert.deepEqual(releasable(tracks, 0), [{ account: 4n, challenge: 4n }]);
  assert.deepEqual(needsChallenge(tracks, 0), []);
  // We read no events of the replaced program, so only the venue's tell of this one.
  apply(tracks, opened(9n, "REPLACED"));
  assert.deepEqual(needsChallenge(tracks, 0), []);
  apply(tracks, venue("AccountHalted", { account: 9n }));
  assert.deepEqual(needsChallenge(tracks, 0), [9n]);
  seedChallenge(tracks, 6n, { account: 9n, phase2: 9n, stage: Stage.Phase2 });
  assert.deepEqual(needsChallenge(tracks, 0), []);
  assert.deepEqual(releasable(tracks, 0), [{ account: 4n, challenge: 4n }, { account: 9n, challenge: 6n }]);
});

/** An account of ours opened at 1,000 that ends after 600 s unused; ticks of 10 s, final 5 s later. */
function unused(): Tracks {
  const tracks: Tracks = new Map();
  apply(tracks, { ...opened(1n), meta: { ...meta, closedAt: 1_000 } } as OrdealEvent);
  terms(tracks.get(1n)!, { finality_lag: 5n, resolution: 10n, limits: { idle_secs: 600n }, oracle: "O", manager: "PROGRAM", owner: "TRADER" } as unknown as AccountInfo);
  seedChallenge(tracks, 1n, { account: 1n, stage: Stage.Phase1 });
  return tracks;
}
const timed = (e: OrdealEvent, closedAt: number) => ({ ...e, meta: { ...meta, closedAt } }) as OrdealEvent;

test("an account nobody uses is released once its last tick is final, and not before", () => {
  const tracks = unused();
  assert.deepEqual(releasable(tracks, 1_614), []);
  assert.deepEqual(releasable(tracks, 1_615), [{ account: 1n, challenge: 1n }]);
  assert.deepEqual(due(tracks, { now: 9_999, sweepSecs: 1 }), [], "nothing to advance: its end is recorded with the release");
  // Recorded, by whoever: the rest is its trader's to claim.
  apply(tracks, program("ChallengeExpired", { challenge: 1n, stage: Stage.Phase1, released: 8n, owed: 0n }));
  assert.equal(tracks.size, 0);
});

test("the time starts again with each thing its trader does", () => {
  const tracks = unused();
  const t = tracks.get(1n)!;
  // An order that was cancelled at once: no work left.
  apply(tracks, timed(venue("OrderPlaced", { account: 1n, order: 1, active_from: 1_510n }), 1_503));
  apply(tracks, timed(venue("OrderCancelled", { account: 1n, order: 1 }), 1_503));
  assert.deepEqual([runOut(t, 2_117), runOut(t, 2_118)], [false, true]);
  // A request that waited counts from when it was made, not from when it was placed.
  apply(tracks, timed(venue("IntentQueued", { account: 1n, at: 1_700n, active_from: 1_710n }), 1_700));
  advanced(t, 1_900, { more: false, status: Status.Active });
  apply(tracks, timed(venue("OrderPlaced", { account: 1n, order: 2, active_from: 1_710n }), 1_900));
  apply(tracks, timed(venue("OrderCancelled", { account: 1n, order: 2 }), 1_900));
  assert.deepEqual([runOut(t, 2_314), runOut(t, 2_315)], [false, true]);
  // So does a cancel, whether its order goes at once or at the next tick.
  apply(tracks, timed(venue("CancelAccepted", { account: 1n, order: 3, cancel_from: 1_910n }), 1_905));
  assert.deepEqual([runOut(t, 2_519), runOut(t, 2_520)], [false, true]);
  apply(tracks, timed(venue("CancelAccepted", { account: 1n, order: 3, cancel_from: 1_910n }), 1_990));
  assert.equal(t.activeAt, 1_905, "one that had waited, taken late");
  // What no event told is in the stored state.
  acted(t, 2_000);
  assert.equal(runOut(t, 2_520), false);
  acted(t, 10);
  assert.equal(t.activeAt, 2_000, "never earlier than known");
});

test("with positions or orders an account is taken to its end by its sweeps", () => {
  const tracks = unused();
  apply(tracks, timed(venue("OrderFilled", { account: 1n, order: 1, position: 1, closing: false }), 1_010));
  assert.equal(runOut(tracks.get(1n)!, 99_999), false);
  assert.deepEqual(due(tracks, { now: 99_999, sweepSecs: 60 }), [{ account: 1n, reason: "sweep" }]);
  // The advance that got there says so, and the event may come later.
  advanced(tracks.get(1n)!, 99_999, { more: false, status: Status.Expired });
  assert.deepEqual(releasable(tracks, 99_999), [{ account: 1n, challenge: 1n }]);
});

test("an account without a time limit, or one whose terms are unknown, never runs out", () => {
  const tracks = unused();
  const t = tracks.get(1n)!;
  t.idleSecs = 0;
  assert.equal(runOut(t, 1e12), false);
  t.idleSecs = undefined;
  assert.equal(runOut(t, 1e12), false);
});
