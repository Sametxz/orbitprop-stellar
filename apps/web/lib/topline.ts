// The words and marks of the terminal's top bar: how the reward is named, where
// the ruler puts each rule, when the daily limit starts anew, what ended it.

import { Breach, Stage, Status, isOver, type AccountHistory, type Product } from "@ordealprop/sdk";
import { clock, day } from "./format.ts";
import type { Next } from "./next.ts";
import type { Allowance } from "./risk.ts";
import { along, span, type Standing } from "./standing.ts";

/** What the reward cell says. "Ready to claim" only when a claim can be sent now; what was paid when nothing is owed. */
export function rewardOf(next: Next | undefined): { label: string; amount: bigint; ready: boolean } | undefined {
  if (next?.kind !== "funded") return undefined;
  if (next.owed === 0n && next.paid > 0n) return { label: "Paid so far", amount: next.paid, ready: false };
  return next.ready ? { label: "Ready to claim", amount: next.owed, ready: true } : { label: "Earned so far", amount: next.owed, ready: false };
}

/** Where each rule stands on one ruler, in % of its width: from the lowest floor there can be to past the target. */
export interface Ruler {
  maxLoss: number;
  daily: number;
  /** The nearer floor: below it, the challenge ends. */
  floor: number;
  target?: number;
  start: number;
  now: number;
}

export function rulerOf(p: Product, s: Standing): Ruler {
  const { lo, hi } = span(p, s);
  const at = (v: bigint) => along(v, lo, hi);
  return { maxLoss: at(s.maxLoss), daily: at(s.daily), floor: at(s.floor), target: s.target === undefined ? undefined : at(s.target), start: at(s.start), now: at(s.equity) };
}

/**
 * Seconds until the daily limit starts anew. It counts from the 00:00 UTC price, and the account reaches that price
 * only when it is final, `lag` seconds after 00:00: until then the day before still holds.
 */
export function untilReset(now: number, lag = 0): number {
  const since = (((Math.floor(now) - Math.floor(lag)) % 86_400) + 86_400) % 86_400;
  return 86_400 - since;
}

/** "7:43:12" */
export function hms(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return `${Math.floor(s / 3_600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * How an account has ended, or undefined while it runs. The program calls an account that expired with a reward
 * still owed "Funded", so the account's own status counts too: it ends trading, not the claim.
 */
export function endedStage(stage: Stage, status: Status): Stage | undefined {
  if (isOver(stage)) return stage;
  if (status === Status.Halted) return Stage.Failed;
  if (status === Status.Expired) return Stage.Expired;
  return undefined;
}

/** An account that has ended, in the space of one rule: when, and what ended it. */
export function endedOf(stage: Stage, h: Pick<AccountHistory, "halt" | "expired"> | undefined): { label: string; text: string } {
  const at = (t: bigint) => `${day(t)}, ${clock(t).slice(0, 5)} UTC`;
  if (stage === Stage.Expired) return { label: h?.expired ? `Expired ${at(h.expired.tick)}` : "Expired", text: "Unused for too long" };
  if (!h?.halt) return { label: "Failed", text: "Below a loss limit" };
  return { label: `Failed ${at(h.halt.tick)}`, text: h.halt.breach === Breach.Daily ? "Below the daily limit" : "Below the max-loss floor" };
}

/**
 * A loss limit as the bar shows it: how much is gone since where it counts
 * from, of all there was between that and its floor. Once the max-loss floor
 * stops at the start, that is more than the plan's trail.
 */
export function lossMeter(a: Pick<Allowance, "floor" | "from" | "left">): { used: bigint; of: bigint; fill: number } {
  const of = a.from > a.floor ? a.from - a.floor : 0n;
  const used = of > a.left ? of - a.left : 0n;
  return { used, of, fill: fillOf(used, of) };
}

/** How far the balance has come towards the target: what it has gained since the start, of what the stage asks. */
export function targetMeter(s: Pick<Standing, "start" | "balance" | "target">): { gained: bigint; goal: bigint; fill: number } | undefined {
  if (s.target === undefined) return undefined;
  const gained = s.balance - s.start;
  const goal = s.target - s.start;
  return { gained, goal, fill: goal > 0n ? fillOf(gained, goal) : 100 };
}

/** `part` of `whole` in %, kept between 0 and 100. */
const fillOf = (part: bigint, whole: bigint): number => (whole <= 0n ? 0 : Math.max(0, Math.min(100, Number((part * 10_000n) / whole) / 100)));
