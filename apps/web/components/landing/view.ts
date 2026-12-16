import { claimGap, leverageGroups, type Plan } from "../../lib/catalog.ts";
import { tokens } from "../../lib/format.ts";
import type { LandingPlan } from "./controls";

export const label = (p: Plan) => (p.demo ? "Sprint" : p.name);
/** An amount in whole units; plans have no smaller ones. */
export const whole = (v: bigint) => tokens(v, 0);
/** Diameter of a plan's moon in px: its area shows the maximum reward. */
export const moonOf = (cap: bigint, largest: bigint) => Math.max(5, Math.round(160 * Math.sqrt(Number(cap) / Number(largest))));

const units = (v: bigint) => Number(v) / 1e7;

/** What the page's script needs to show `p` when it is chosen. */
export function scriptPlan(p: Plan, largest: bigint, xlm: bigint | undefined): LandingPlan {
  const { limits, rules, fee } = p.product;
  return {
    account: units(limits.start),
    fee: units(fee),
    max: units(p.cap),
    moon: moonOf(p.cap, largest),
    rules: { p1: rules.p1_bps / 100, p2: rules.p2_bps / 100, daily: limits.daily_bps / 100, loss: limits.trail_bps / 100 },
    leverage: leverageGroups(p.product),
    gap: claimGap(p.product),
    href: `/checkout/${p.slug}`,
    ...(xlm === undefined ? {} : { xlm: units(xlm) < 10 ? units(xlm).toFixed(1) : String(Math.round(units(xlm))), rate: (Number(xlm) / Number(fee)).toFixed(2) }),
  };
}
