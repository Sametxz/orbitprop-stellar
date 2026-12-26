import { lifetimeCap, paymentAsset, reflectorAdapters, type Deployment, type Product, type ProductEntry, type Vault } from "@ordealprop/sdk";
import { assetLabel, duration } from "./format.ts";

/** A challenge on sale, as the program's contract stores it. */
export interface Plan {
  /** Product id in the contract; `join` takes it. */
  id: number;
  /** In URLs: /checkout/25k. */
  slug: string;
  name: string;
  /** Priced by the sealed demo oracle's made-up series, not by market prices. */
  demo: boolean;
  active: boolean;
  sold: number;
  product: Product;
  /** The most the challenge can ever pay out, set aside when it is sold. */
  cap: bigint;
}

/** Products only the test suite uses. */
const INTERNAL = /^e2e/;

/**
 * The catalogue in display order: plans by account size, then the demo. Only
 * products this deployment names, and only while their prices come from one
 * of its sources: whoever holds the contract's admin key can add others
 * there, but not to this site.
 */
export function plansOf(entries: ProductEntry[], deployment: Deployment): Plan[] {
  const { prop_challenge, demo_oracle } = deployment.contracts;
  const named = new Set(Object.values(prop_challenge.products));
  const sources = [demo_oracle?.id, ...reflectorAdapters(deployment)];
  return entries
    .map((e, id) => ({
      id,
      slug: e.product.name.toLowerCase(),
      name: displayName(e.product.name),
      demo: e.product.oracle === demo_oracle?.id,
      active: e.active,
      sold: e.sold,
      product: e.product,
      cap: lifetimeCap(e.product),
    }))
    .filter((p) => named.has(p.id) && sources.includes(p.product.oracle) && !INTERNAL.test(p.slug))
    .sort((a, b) => Number(a.demo) - Number(b.demo) || (a.product.limits.start < b.product.limits.start ? -1 : 1));
}

/** "25K" stays, "sprint" becomes "Sprint". */
export function displayName(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Markets grouped by leverage: ["BTC, ETH 1:5", "SOL, XLM 1:2"]. */
export function leverageGroups(product: Product): string[] {
  const by = new Map<number, string[]>();
  for (const m of product.markets) by.set(m.leverage, [...(by.get(m.leverage) ?? []), assetLabel(m.asset)]);
  return [...by].sort((a, b) => b[0] - a[0]).map(([leverage, names]) => `${names.join(", ")} 1:${leverage}`);
}

export const percent = (bps: number) => `${bps / 100}%`;
export const claimGap = (product: Product) => duration(product.rules.claim_gap_secs);

/** How long it takes to know the fill of a market order on market prices: "6 to 11 minutes". Prices come every five minutes. */
export const fillRange = ({ finality_lag: lag }: Pick<Product, "finality_lag">) => `${Number(lag) / 60} to ${Number(lag) / 60 + 5} minutes`;

/** "test USDC" on networks whose coins are free. */
export const assetName = (deployment: Deployment) => `test ${paymentAsset(deployment).code}`;

/** The vault can set the plan's maximum reward aside (the fee goes in first), so `join` would sell it. */
export function onSale(p: Plan, vault: Vault): boolean {
  return p.active && vault.free + p.product.fee >= p.cap;
}
