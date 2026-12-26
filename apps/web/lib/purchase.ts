// A purchase that was signed is kept in this browser until its outcome is
// known. So a page that is reloaded, closed or left in the middle neither
// forgets it nor sells the same thing a second time.

import type { Network } from "@ordealprop/sdk";

/** A transaction of a purchase that was signed, and may have landed or still land. */
export interface Underway {
  /** The plan it is for. */
  plan: number;
  step: "swap" | "join";
  hash: string;
  /** The second after which it can no longer land. */
  expiresAt: number;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Net = Pick<Network, "name">;

/** The network is asked what became of it for this long. Later an RPC may have forgotten it, and the dashboard tells. */
const ASK_SECS = 12 * 3_600;

const keyOf = (network: Net, address: string) => `ordeal:purchase:${network.name}:${address}`;

export function keepPurchase(store: Store, network: Net, address: string, { plan, step, hash, expiresAt }: Underway): void {
  store.setItem(keyOf(network, address), JSON.stringify({ plan, step, hash, expiresAt }));
}

export function dropPurchase(store: Store, network: Net, address: string): void {
  store.removeItem(keyOf(network, address));
}

/** What `address` had signed when the page was left, if its outcome was not known yet. */
export function keptPurchase(store: Store, network: Net, address: string, now = Date.now() / 1000): Underway | undefined {
  let p: Partial<Underway> | null;
  try {
    p = JSON.parse(store.getItem(keyOf(network, address)) ?? "null") as Partial<Underway> | null;
  } catch {
    return undefined;
  }
  if (!p || (p.step !== "swap" && p.step !== "join") || typeof p.plan !== "number") return undefined;
  if (typeof p.hash !== "string" || !/^[0-9a-f]{64}$/.test(p.hash) || typeof p.expiresAt !== "number") return undefined;
  return now - p.expiresAt < ASK_SECS ? { plan: p.plan, step: p.step, hash: p.hash, expiresAt: p.expiresAt } : undefined;
}
