// What /api/status answers, and what is worth a word on the site.

import { ACCOUNT_LATE_SECS, formatUnits, type Health, type Warning } from "@ordealprop/sdk";
import type { Plan } from "./catalog.ts";

export type Level = "ok" | "soon" | "bad";

export interface SiteStatus {
  /** When the ledger closed that it was read at, unix seconds. */
  at: number;
  level: Level;
  /** What is wrong, the worst first. */
  warnings: Array<{ code: Warning["code"] | "network"; level: "soon" | "bad"; text: string }>;
  /** The newest price that plans at real prices can use, and the seconds the one after it is overdue. */
  price?: { last: number; late: number };
  /** Accounts that trade, and those that are more than `lateAfter` seconds behind; at most {@link LATE_MAX} of them are named. */
  accounts: { active: number; lateAfter: number; late: Array<{ account: string; oracle: string; behind: number }> };
  /** In the payment asset. */
  vault: { free: string; reserved: string };
  /** How many more of each plan the vault can stand for; none where the fee covers the largest reward. */
  plans: Array<{ slug: string; name: string; left: number | null }>;
  keeper?: { address: string; xlm: string; lastSent?: number };
  /** Bytes stored on the network, its target, and the price of storage in terms of the one at the target. */
  storage?: { bytes: number; target: number; price: number };
}

/** Enough for a browser to help with; whoever wants all of them reads the chain. */
const LATE_MAX = 40;
/** Seconds after which an answer of the network is too old to call anything fine. */
const OLD_SECS = 180;

/** What one sale takes out of the vault's free money: the fee goes in first. */
export const setAside = (p: Pick<Plan, "cap" | "product">): bigint => (p.cap > p.product.fee ? p.cap - p.product.fee : 0n);

/** The most that one sale takes. */
export const largestOf = (plans: readonly Plan[]): bigint => plans.reduce((m, p) => (p.active && setAside(p) > m ? setAside(p) : m), 0n);

export function statusOf(h: Health, plans: readonly Plan[]): SiteStatus {
  const price = h.prices[0];
  return {
    at: h.at,
    level: levelOf(h.warnings),
    warnings: h.warnings,
    ...(price && { price: { last: price.last, late: price.late } }),
    accounts: { active: h.active, lateAfter: ACCOUNT_LATE_SECS, late: h.late.slice(0, LATE_MAX).map((a) => ({ ...a, account: String(a.account) })) },
    vault: { free: formatUnits(h.vault.free), reserved: formatUnits(h.vault.reserved) },
    plans: plans.filter((p) => p.active).map((p) => ({ slug: p.slug, name: p.name, left: setAside(p) > 0n ? Number(h.vault.free / setAside(p)) : null })),
    ...(h.keeper && { keeper: { address: h.keeper.address, xlm: formatUnits(h.keeper.xlm), ...(h.keeper.lastSent !== undefined && { lastSent: h.keeper.lastSent }) } }),
    ...(h.storage && { storage: h.storage }),
  };
}

const levelOf = (w: ReadonlyArray<{ level: "soon" | "bad" }>): Level => (w.some((x) => x.level === "bad") ? "bad" : w.length > 0 ? "soon" : "ok");

/** The same as of now: an old answer says that nobody has had a newer one since. */
export function asOf(s: SiteStatus, now: number): SiteStatus {
  if (now - s.at <= OLD_SECS) return s;
  return { ...s, level: "bad", warnings: [silent(s.at), ...s.warnings] };
}

const silent = (since?: number) => ({
  code: "network" as const,
  level: "bad" as const,
  text: since
    ? `The Stellar test network has not told us anything new for ${Math.round((Date.now() / 1000 - since) / 60)} minutes. Nothing is lost: what is on chain stays there.`
    : "The Stellar test network does not answer us at the moment. Nothing is lost: what is on chain stays there.",
});

/** When not even an old answer is there. */
export const unread = (): SiteStatus => ({
  at: 0,
  level: "bad",
  warnings: [silent()],
  accounts: { active: 0, lateAfter: ACCOUNT_LATE_SECS, late: [] },
  vault: { free: "0", reserved: "0" },
  plans: [],
});

/** Seconds a price may be overdue before visitors' browsers write it. The keeper has had its chance by then. */
export const HELP_AFTER_SECS = 600;

/** Something is late that anybody may write, so this browser can. */
export function canHelp(s: SiteStatus): boolean {
  const codes = new Set(s.warnings.map((w) => w.code));
  return (codes.has("prices") && (s.price?.late ?? 0) > HELP_AFTER_SECS) || s.accounts.late.length > 0;
}
