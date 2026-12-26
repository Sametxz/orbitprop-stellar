// Pure keeper bookkeeping: venue events and account states in, accounts to
// advance out. No IO here, so it is unit-tested offline.
//
// Only accounts our programs opened are known here. Anyone can open accounts
// on the venue, as many as they pay for; theirs cost the keeper nothing.
//
// Every update is idempotent (sets, not counters), so seeding from contract
// state and then replaying events that the state already reflects is safe.

import { Status, isOver, type AccountInfo, type AccountState, type OrdealEvent, type OrderData, type Stage } from "@ordealprop/sdk";

export interface Track {
  /** Market orders (opens, closes) and stops that a price has reached: order id -> active_from (unix seconds). */
  pending: Map<number, bigint>;
  /**
   * Conditional orders (limit, stop, brackets): they wait for a price, so
   * they are swept like open positions instead of being due at once.
   */
  resting: Set<number>;
  /** Ids of open positions. */
  positions: Set<number>;
  /** It has halted or expired, for good. */
  over: boolean;
  /** Intents are queued or the last advance did not catch up: advance again without waiting for a sweep. */
  behind: boolean;
  /** Seconds after a tick before it is final; unknown until its terms are read. */
  finalityLag?: bigint;
  /** Seconds after its trader's last order at which it expires, and the length of a tick, read with the lag. */
  idleSecs?: number;
  resolution?: number;
  /** The account's oracle, read with the lag. */
  oracle?: string;
  /** The program that opened it; one known only from our current program's events belongs to that one. */
  manager?: string;
  /** Its trader. */
  owner?: string;
  /** The program's challenge whose current account this is. */
  challenge?: bigint;
  /** When to look for this account's challenge again. Apart from `retryAt`: a lookup must never hold up an advance. */
  lookUpAt: number;
  /** When its trader last gave an order, or when we first saw it, if that was later (unix seconds). */
  touched: number;
  /** When its trader last did something, as far as we know (unix seconds). */
  activeAt?: number;
  /** Chain time of the last advance we sent (unix seconds). */
  lastAdvance: number;
  /** Consecutive failed calls for this account, and when to try again. */
  failures: number;
  retryAt: number;
}

export type Tracks = Map<bigint, Track>;

/** The programs whose accounts are ours. */
export type Ours = { has(id: string): boolean };

export function track(tracks: Tracks, account: bigint): Track {
  let t = tracks.get(account);
  if (!t) {
    t = {
      pending: new Map(),
      resting: new Set(),
      positions: new Set(),
      over: false,
      behind: false,
      lookUpAt: 0,
      touched: 0,
      lastAdvance: 0,
      failures: 0,
      retryAt: 0,
    };
    tracks.set(account, t);
  }
  return t;
}

/** Orders that wait for the market to reach them rather than fill at their first final tick. */
function conditional({ req, triggered }: Partial<Pick<OrderData, "req" | "triggered">>): boolean {
  return !triggered && (req?.tag === "Limit" || req?.tag === "Stop" || req?.tag === "Brackets");
}

/**
 * Apply one decoded event. Of the program's events, only those that tie a
 * challenge to an account or record its end matter. A challenge's id is
 * the id of the account it joined with. Events of an account that is not
 * known change nothing: it is a stranger's, or one of ours that the seed has
 * not reached yet and will read as it is then.
 */
export function apply(tracks: Tracks, e: OrdealEvent, ours: Ours): void {
  if (e.source === "prop_challenge") {
    const pe = e.event;
    if (pe.name === "Joined" && pe.data.account !== undefined) {
      moveTo(tracks, pe.data.account, pe.data.account);
    } else if (pe.name === "PhaseAdvanced" && pe.data.account !== undefined) {
      moveTo(tracks, pe.data.challenge, pe.data.account);
    } else if (pe.name === "ChallengeFailed" || pe.name === "ChallengeExpired") {
      ended(tracks, pe.data.challenge);
    }
    return;
  }
  if (e.source !== "venue") return;
  const ev = e.event;
  if (ev.name === "AccountOpened") {
    if (ev.data.manager === undefined || !ours.has(ev.data.manager)) return;
    const t = track(tracks, ev.data.account);
    t.manager = ev.data.manager;
    t.owner = ev.data.owner;
    acted(t, e.meta.closedAt);
    return;
  }
  const t = tracks.get(ev.data.account);
  if (!t) return;
  switch (ev.name) {
    case "OrderPlaced":
      t.touched = Math.max(t.touched, e.meta.closedAt);
      // One that was queued counts from then, which IntentQueued told us.
      if (ev.data.active_from !== undefined && e.meta.closedAt < Number(ev.data.active_from)) acted(t, e.meta.closedAt);
      if (ev.data.order === undefined || ev.data.active_from === undefined) break;
      if (conditional(ev.data)) t.resting.add(ev.data.order);
      else t.pending.set(ev.data.order, ev.data.active_from);
      break;
    case "IntentQueued":
      t.touched = Math.max(t.touched, e.meta.closedAt);
      acted(t, e.meta.closedAt);
      t.behind = true;
      break;
    case "CancelAccepted":
      // As with an order: one that was queued counts from then.
      if (ev.data.cancel_from !== undefined && e.meta.closedAt < Number(ev.data.cancel_from)) acted(t, e.meta.closedAt);
      break;
    case "OrderTriggered":
      // It fills at the price after the one that reached it.
      if (ev.data.order === undefined || ev.data.tick === undefined) break;
      t.resting.delete(ev.data.order);
      t.pending.set(ev.data.order, ev.data.tick + BigInt(t.resolution ?? 0));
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
    case "AccountExpired":
      t.over = true;
      t.behind = false;
      t.pending.clear();
      t.resting.clear();
      t.positions.clear();
      break;
    default:
      break;
  }
}

/** Its trader did something at `at`. */
export function acted(t: Track, at: number): void {
  t.activeAt = Math.max(t.activeAt ?? 0, at);
}

/** The terms an account was opened with; they never change. */
export function terms(t: Track, info: AccountInfo): void {
  t.finalityLag = info.finality_lag;
  t.idleSecs = Number(info.limits.idle_secs);
  t.resolution = Number(info.resolution);
  t.oracle = info.oracle;
  t.manager = info.manager;
  t.owner = info.owner;
}

/** Replace what is known about an account of ours with what is stored, as read at `now`. */
export function seed(tracks: Tracks, account: bigint, s: AccountState, info?: AccountInfo, now = 0): void {
  const t = track(tracks, account);
  t.pending = new Map(s.orders.filter((o) => !conditional(o)).map((o) => [o.id, o.active_from]));
  t.resting = new Set(s.orders.filter((o) => conditional(o)).map((o) => o.id));
  t.positions = new Set(s.positions.map((p) => p.id));
  t.over = s.status !== Status.Active;
  t.behind = !t.over && s.intents.length > 0;
  t.touched = Math.max(t.touched, now);
  acted(t, Number(s.touched_at));
  if (info) terms(t, info);
}

/**
 * The challenge runs on `account`; the ones before it are done with it, so
 * they are forgotten. The venue numbers accounts upwards, so old news (an
 * event the stored state already reflects) names a lower account than the
 * one known, and only that lower one goes.
 */
function moveTo(tracks: Tracks, challenge: bigint, account: bigint): void {
  for (const [id, o] of tracks) {
    if (o.challenge !== challenge || id === account) continue;
    if (id > account) {
      tracks.delete(account);
      return;
    }
    tracks.delete(id);
  }
  track(tracks, account).challenge = challenge;
}

/**
 * The challenge is over. Its reserve is back in the vault, but for a payout
 * its trader can claim, and it is forgotten once the venue has the end of its
 * account too. Recording the one does not write the other: when somebody was
 * quicker than our sweep, the account stays stored as active, with positions
 * it no longer has, until it is advanced once more.
 */
function ended(tracks: Tracks, challenge: bigint): void {
  for (const [id, t] of tracks) {
    if (t.challenge !== challenge) continue;
    if (t.over || !working(t)) tracks.delete(id);
    else t.behind = true;
  }
}

/**
 * Tie a challenge to its current account, from stored program state, and
 * forget the accounts it has passed, and that one too once nothing is left to
 * do for it. What is stored of the account comes first (see {@link seed}).
 * (Programs from before every phase had its own account store no `phase2`.)
 */
export function seedChallenge(tracks: Tracks, challenge: bigint, ch: { account: bigint; phase2?: bigint; stage: Stage }): void {
  for (const past of [challenge, ch.phase2]) if (past !== undefined && past !== ch.account) tracks.delete(past);
  moveTo(tracks, challenge, ch.account);
  if (isOver(ch.stage)) ended(tracks, challenge);
}

/** Whether advancing the account could do anything, now or at a later tick. */
const working = (t: Track) => t.behind || t.pending.size + t.resting.size + t.positions.size > 0;

/**
 * Whether the account's time should have run out by `now`, at a tick that is
 * final. One with positions or orders gets there only tick by tick, so the
 * advance that takes it there says so.
 */
export function runOut(t: Track, now: number): boolean {
  if (t.over || working(t) || !t.idleSecs || t.activeAt === undefined) return false;
  return now >= t.activeAt + t.idleSecs + (t.resolution ?? 0) + Number(t.finalityLag ?? 0n);
}

/**
 * Accounts whose challenge matters now but is unknown, because a program we
 * read no events of opened them: ended ones, to record that, and ones with
 * work, to skip those their challenge has left. It is in the program's state.
 */
export function needsChallenge(tracks: Tracks, now: number): bigint[] {
  return [...tracks].filter(([, t]) => (t.over || runOut(t, now) || working(t)) && t.challenge === undefined && t.lookUpAt <= now).map(([a]) => a);
}

/**
 * Challenges whose end to record, which frees their reserve: their current
 * account has halted or expired (not while backing off).
 */
export function releasable(tracks: Tracks, now: number): Array<{ account: bigint; challenge: bigint }> {
  return [...tracks].flatMap(([account, t]) =>
    (t.over || runOut(t, now)) && t.challenge !== undefined && t.retryAt <= now ? [{ account, challenge: t.challenge }] : [],
  );
}

/** Record the outcome of an advance call (`undefined`: nothing to do). */
export function advanced(t: Track, now: number, report?: { more: boolean; status: Status }): void {
  t.lastAdvance = now;
  t.failures = 0;
  t.retryAt = 0;
  t.behind = report?.more ?? false;
  if (report && report.status !== Status.Active) t.over = true;
}

/** Longest time between two sweeps of an account whose trader is away. */
export const MAX_SWEEP_SECS = 600;

/**
 * Seconds between two sweeps of an account: `base` while its trader is
 * around, and more the longer they have been away (a sixtieth of that time).
 * Nothing changes for them, since their next order settles what is left; but
 * one order left lying costs little, however long it lies there.
 */
export const sweepEvery = (t: Pick<Track, "touched">, now: number, base: number): number =>
  Math.max(base, Math.min(MAX_SWEEP_SECS, Math.floor((now - t.touched) / 60)));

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
  /** Advance accounts with open positions or conditional orders this often while their traders are around (seconds); 0 = never. */
  sweepSecs: number;
  /** Most accounts per pass besides those with due orders, so that these are never held up. */
  maxSweeps?: number;
}

export type Reason = "order" | "behind" | "sweep";

/**
 * Accounts worth an `advance` now: first every account with a market order
 * whose first tick is final, the one that has waited longest since it was
 * due or last tried first, so that neither somebody's many accounts nor a
 * price feed that stands still keeps another waiting for ever; then at most
 * `maxSweeps` others, least recently advanced first: accounts that are
 * behind, and accounts with open positions or conditional orders whose sweep
 * is due (see {@link sweepEvery}). Accounts backing off after errors, and
 * accounts whose terms are unknown, are not returned; read those first (see
 * {@link needsInfo}).
 */
export function due(tracks: Tracks, o: DueOptions): Array<{ account: bigint; reason: Reason }> {
  const urgent: Array<{ account: bigint; reason: Reason; last: number }> = [];
  const sweeps: Array<{ account: bigint; reason: Reason; last: number }> = [];
  for (const [account, t] of tracks) {
    if (t.over || t.finalityLag === undefined || t.retryAt > o.now) continue;
    const since = Math.min(...[...t.pending.values()].map((from) => Number(from + t.finalityLag!)));
    if (since <= o.now) urgent.push({ account, reason: "order", last: Math.max(since, t.lastAdvance) });
    else if (t.behind) sweeps.push({ account, reason: "behind", last: t.lastAdvance });
    else if (o.sweepSecs > 0 && t.positions.size + t.resting.size > 0 && o.now - t.lastAdvance >= sweepEvery(t, o.now, o.sweepSecs)) {
      sweeps.push({ account, reason: "sweep", last: t.lastAdvance });
    }
  }
  for (const list of [urgent, sweeps]) list.sort((a, b) => a.last - b.last || (a.account < b.account ? -1 : 1));
  return [...urgent, ...sweeps.slice(0, o.maxSweeps ?? Infinity)].map(({ account, reason }) => ({ account, reason }));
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

/** Live accounts whose terms have not been read yet, those with work first. */
export function needsInfo(tracks: Tracks): bigint[] {
  const unread = [...tracks].filter(([, t]) => !t.over && t.finalityLag === undefined);
  return [...unread.filter(([, t]) => working(t)), ...unread.filter(([, t]) => !working(t))].map(([a]) => a);
}
