// Pure keeper bookkeeping: venue events and account states in, accounts to
// advance out. No IO here, so it is unit-tested offline.
//
// Every update is idempotent (sets, not counters), so seeding from contract
// state and then replaying events that the state already reflects is safe.

import { Stage, Status, type AccountState, type OrbitEvent, type OrderReq } from "@orbitprop/sdk";

export interface Track {
  /** Market orders (opens, closes): order id -> active_from (unix seconds). */
  pending: Map<number, bigint>;
  /**
   * Conditional orders (limit, stop, brackets): they wait for a price, so
   * they are swept like open positions instead of being due at once.
   */
  resting: Set<number>;
  /** Ids of open positions. */
  positions: Set<number>;
  halted: boolean;
  /** Intents are queued or the last advance did not catch up: advance again without waiting for a sweep. */
  behind: boolean;
  /** Seconds after a tick before it is final; unknown until read from `info`. */
  finalityLag?: bigint;
  /** The account's oracle, read from `info` with the lag. */
  oracle?: string;
  /** The program that opened it, read from `info` with the lag. */
  manager?: string;
  /**
   * Opened by another manager than our programs. Anyone can open venue
   * accounts; the keeper spends its fees only on the programs' own.
   */
  foreign: boolean;
  /**
   * Its challenge has moved on to a new account. Nothing done here counts any
   * more, so the keeper no longer pays to advance it. This is final.
   */
  left: boolean;
  /** The program's challenge whose current account this is. */
  challenge?: bigint;
  /** The challenge is recorded as failed (its reserve is back in the vault). */
  released: boolean;
  /** Looked for this account's challenge in program state already. */
  lookedUp: boolean;
  /** When to look again after a failed lookup. Apart from `retryAt`: a lookup must never hold up an advance. */
  lookUpAt: number;
  /** Chain time of the last advance we sent (unix seconds). */
  lastAdvance: number;
  /** Consecutive failed calls for this account, and when to try again. */
  failures: number;
  retryAt: number;
}

export type Tracks = Map<bigint, Track>;

export function track(tracks: Tracks, account: bigint): Track {
  let t = tracks.get(account);
  if (!t) {
    t = {
      pending: new Map(),
      resting: new Set(),
      positions: new Set(),
      halted: false,
      behind: false,
      foreign: false,
      left: false,
      released: false,
      lookedUp: false,
      lookUpAt: 0,
      lastAdvance: 0,
      failures: 0,
      retryAt: 0,
    };
    tracks.set(account, t);
  }
  return t;
}

/** Orders that wait for a price rather than fill at their first final tick. */
function conditional(req: OrderReq | undefined): boolean {
  return req?.tag === "Limit" || req?.tag === "Stop" || req?.tag === "Brackets";
}

/**
 * Apply one decoded event. Of the program's events, only those that tie a
 * challenge to an account or record a failure matter. A challenge's id is
 * the id of the account it joined with. `programs` are ours: an account any
 * other manager opens is known to be foreign at once, without reading it.
 */
export function apply(tracks: Tracks, e: OrbitEvent, programs?: { has(id: string): boolean }): void {
  if (e.source === "prop_challenge") {
    const pe = e.event;
    if (pe.name === "Joined" && pe.data.account !== undefined) {
      seedChallenge(tracks, pe.data.account, { account: pe.data.account, stage: Stage.Phase1 });
    } else if (pe.name === "PhaseAdvanced" && pe.data.account !== undefined) {
      moveTo(tracks, pe.data.challenge, pe.data.account);
    } else if (pe.name === "ChallengeFailed") {
      for (const t of tracks.values()) if (t.challenge === pe.data.challenge) t.released = true;
    }
    return;
  }
  if (e.source !== "venue") return;
  const ev = e.event;
  const t = track(tracks, ev.data.account);
  switch (ev.name) {
    case "AccountOpened":
      if (ev.data.manager === undefined) break;
      t.manager = ev.data.manager;
      if (programs) t.foreign = !programs.has(ev.data.manager);
      break;
    case "OrderPlaced":
      if (ev.data.order === undefined || ev.data.active_from === undefined) break;
      if (conditional(ev.data.req)) t.resting.add(ev.data.order);
      else t.pending.set(ev.data.order, ev.data.active_from);
      break;
    case "IntentQueued":
      t.behind = true;
      break;
    case "OrderFilled":
      if (ev.data.order) {
        t.pending.delete(ev.data.order);
        t.resting.delete(ev.data.order);
      }
      if (ev.data.position === undefined) break;
      if (ev.data.closing) t.positions.delete(ev.data.position);
      else t.positions.add(ev.data.position);
      break;
    case "OrderCancelled":
      if (ev.data.order !== undefined) {
        t.pending.delete(ev.data.order);
        t.resting.delete(ev.data.order);
      }
      break;
    case "AccountHalted":
      t.halted = true;
      t.behind = false;
      t.pending.clear();
      t.resting.clear();
      t.positions.clear();
      break;
    default:
      break;
  }
}

/** Replace what is known about an account with its stored state. */
export function seed(tracks: Tracks, account: bigint, s: AccountState): void {
  const t = track(tracks, account);
  t.pending = new Map(s.orders.filter((o) => !conditional(o.req)).map((o) => [o.id, o.active_from]));
  t.resting = new Set(s.orders.filter((o) => conditional(o.req)).map((o) => o.id));
  t.positions = new Set(s.positions.map((p) => p.id));
  t.halted = s.status === Status.Halted;
  t.behind = !t.halted && s.intents.length > 0;
}

/** The challenge has moved on from this account. */
function leave(t: Track): void {
  t.challenge = undefined;
  t.left = true;
}

/**
 * The challenge runs on `account`; the ones before it are done with it. The
 * venue numbers accounts upwards, so old news (an event the stored state
 * already reflects) names a lower account than the one known, and only that
 * lower one is left.
 */
function moveTo(tracks: Tracks, challenge: bigint, account: bigint): Track | undefined {
  const t = track(tracks, account);
  for (const [id, o] of tracks) {
    if (o.challenge !== challenge || id === account) continue;
    if (id > account) {
      leave(t);
      return undefined;
    }
    leave(o);
  }
  if (t.left) return undefined;
  t.challenge = challenge;
  t.released = false;
  return t;
}

/**
 * Tie a challenge to its current account, from stored program state, and mark
 * the accounts it has passed. (Programs from before every phase had its own
 * account store no `phase2`.)
 */
export function seedChallenge(tracks: Tracks, challenge: bigint, ch: { account: bigint; phase2?: bigint; stage: Stage }): void {
  for (const past of [challenge, ch.phase2]) {
    const o = past === undefined || past === ch.account ? undefined : tracks.get(past);
    if (o) leave(o);
  }
  const t = moveTo(tracks, challenge, ch.account);
  if (!t) return;
  t.released = ch.stage === Stage.Failed;
  t.lookedUp = true;
}

/** Whether advancing the account could do anything, now or at a later tick. */
const working = (t: Track) => t.behind || t.pending.size + t.resting.size + t.positions.size > 0;

/**
 * Accounts whose challenge matters now but is unknown (seeded from state
 * rather than followed from its events): halted ones, to record the failure,
 * and ones with work, to skip those their challenge has left. Look it up once
 * in program state.
 */
export function needsChallenge(tracks: Tracks, now: number): bigint[] {
  return [...tracks]
    .filter(([, t]) => (t.halted || working(t)) && !t.foreign && !t.left && t.challenge === undefined && !t.lookedUp && t.lookUpAt <= now)
    .map(([a]) => a);
}

/**
 * Challenges to record as failed: their current account has halted and the
 * program has not freed their reserve yet (not while backing off).
 */
export function releasable(tracks: Tracks, now: number): Array<{ account: bigint; challenge: bigint }> {
  const out: Array<{ account: bigint; challenge: bigint }> = [];
  for (const [account, t] of tracks) {
    if (t.halted && t.challenge !== undefined && !t.released && t.retryAt <= now) out.push({ account, challenge: t.challenge });
  }
  return out;
}

/** Record the outcome of an advance call (`undefined`: nothing to do). */
export function advanced(t: Track, now: number, report?: { more: boolean; halted: boolean }): void {
  t.lastAdvance = now;
  t.failures = 0;
  t.retryAt = 0;
  t.behind = report?.more ?? false;
  if (report?.halted) t.halted = true;
}

/** Seconds between two tries to look up an account's challenge. */
export const LOOKUP_RETRY_SECS = 60;

/** Most seconds between retries of a failing account. */
export const MAX_BACKOFF_SECS = 300;

/** Record a failed call: back off exponentially from `baseSecs`. */
export function failed(t: Track, now: number, baseSecs: number): void {
  t.failures++;
  t.retryAt = now + Math.min(MAX_BACKOFF_SECS, baseSecs * 2 ** (t.failures - 1));
}

export interface DueOptions {
  /** Chain time, unix seconds. */
  now: number;
  /** Advance accounts with open positions or conditional orders at least this often (seconds); 0 = never. */
  sweepSecs: number;
  /** Most accounts per pass besides those with due orders, so that these are never held up. */
  maxSweeps?: number;
}

export type Reason = "order" | "behind" | "sweep";

/**
 * Accounts worth an `advance` now: first every account with a market order
 * whose first tick is final (by account id), then at most `maxSweeps` others,
 * least recently advanced first: accounts that are behind, and accounts with
 * open positions or conditional orders not advanced for `sweepSecs`. Accounts their challenge has left, accounts backing off after errors, and
 * accounts with an unknown finality lag, are not returned; read their `info`
 * first (see {@link needsInfo}).
 */
export function due(tracks: Tracks, o: DueOptions): Array<{ account: bigint; reason: Reason }> {
  const urgent: Array<{ account: bigint; reason: Reason }> = [];
  const sweeps: Array<{ account: bigint; reason: Reason; last: number }> = [];
  const now = BigInt(o.now);
  for (const [account, t] of tracks) {
    if (t.halted || t.foreign || t.left || t.finalityLag === undefined || t.retryAt > o.now) continue;
    const lag = t.finalityLag;
    if ([...t.pending.values()].some((from) => from + lag <= now)) urgent.push({ account, reason: "order" });
    else if (t.behind) sweeps.push({ account, reason: "behind", last: t.lastAdvance });
    else if (o.sweepSecs > 0 && t.positions.size + t.resting.size > 0 && o.now - t.lastAdvance >= o.sweepSecs) {
      sweeps.push({ account, reason: "sweep", last: t.lastAdvance });
    }
  }
  urgent.sort((a, b) => (a.account < b.account ? -1 : 1));
  sweeps.sort((a, b) => a.last - b.last || (a.account < b.account ? -1 : 1));
  const picked = sweeps.slice(0, o.maxSweeps ?? Infinity).map(({ account, reason }) => ({ account, reason }));
  return [...urgent, ...picked];
}

/**
 * Split due accounts into batches for one `advance_many` each: accounts with
 * the same oracle and finality lag (so the same final tick), in the order
 * given, at most `max` per batch. An account that is behind uses up a call's
 * ticks, so it goes alone.
 */
export function batches<T extends { account: bigint }>(list: T[], tracks: Tracks, max: number): T[][] {
  const groups = new Map<string, T[][]>();
  const out: T[][] = [];
  for (const item of list) {
    const t = tracks.get(item.account);
    const key = `${t?.oracle ?? "?"}|${t?.finalityLag ?? "?"}${t?.behind ? `|${item.account}` : ""}`;
    let g = groups.get(key);
    if (!g) {
      g = [];
      groups.set(key, g);
    }
    let last = g.at(-1);
    if (!last || last.length >= max) {
      last = [];
      g.push(last);
      out.push(last);
    }
    last.push(item);
  }
  return out;
}

/**
 * Live accounts with work whose finality lag has not been read yet (and are
 * not backing off), those of a known challenge first.
 */
export function needsInfo(tracks: Tracks, now: number): bigint[] {
  return [...tracks]
    .filter(([, t]) => working(t) && !t.halted && !t.left && !t.foreign && t.finalityLag === undefined && t.retryAt <= now)
    .sort(([, a], [, b]) => Number(b.challenge !== undefined) - Number(a.challenge !== undefined))
    .map(([a]) => a);
}
