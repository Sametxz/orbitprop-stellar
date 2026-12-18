// The words and marks of the terminal's top bar: how the reward is named, where
// the ruler puts each rule, when the daily limit starts anew, what ended it.

import { Breach, Stage, type AccountHistory, type Product } from "@orbitprop/sdk";
import { clock, day } from "./format.ts";
import type { Next } from "./next.ts";
import { along, span, type Standing } from "./standing.ts";

/** What the reward cell says. "Ready to claim" only when a claim can be sent now. */
export function rewardOf(next: Next | undefined): { label: string; amount: bigint; ready: boolean } | undefined {
  if (next?.kind !== "funded") return undefined;
  return next.ready ? { label: "Ready to claim", amount: next.owed, ready: true } : { label: "Earned so far", amount: next.owed, ready: false };
}

/** Where each rule stands on one ruler, in % of its width: from the lowest floor there can be to past the target. */
export interface Ruler {
  maxLoss: number;
  daily: number;
  /** The nearer floor: below it, the challenge ends. */
  floor: number;
  target?: number;
  now: number;
}

export function rulerOf(p: Product, s: Standing): Ruler {
  const { lo, hi } = span(p, s);
  const at = (v: bigint) => along(v, lo, hi);
  return { maxLoss: at(s.maxLoss), daily: at(s.daily), floor: at(s.floor), target: s.target === undefined ? undefined : at(s.target), now: at(s.equity) };
}

/** Seconds until the next 00:00 UTC, when the daily limit starts anew. */
export const untilReset = (now: number): number => Math.max(0, 86_400 - (Math.floor(now) % 86_400));

/** "7:43:12" */
export function hms(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  return `${Math.floor(s / 3_600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** An account that has ended, in the space of one rule: when, and what ended it. */
export function endedOf(stage: Stage, h: Pick<AccountHistory, "halt" | "expired"> | undefined): { label: string; text: string } {
  const at = (t: bigint) => `${day(t)}, ${clock(t).slice(0, 5)} UTC`;
  if (stage === Stage.Expired) return { label: h?.expired ? `Expired ${at(h.expired.tick)}` : "Expired", text: "Unused for too long" };
  if (!h?.halt) return { label: "Failed", text: "Below a loss limit" };
  return { label: `Failed ${at(h.halt.tick)}`, text: h.halt.breach === Breach.Daily ? "Below the daily limit" : "Below the max-loss floor" };
}
