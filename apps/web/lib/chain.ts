import "server-only";
import {
  OrbitError,
  PropChallenge,
  allChallenges,
  paymentAsset,
  quoteWithXlm,
  traderChallenges,
  vaultHoldings,
  type Challenge,
  type Deployment,
  type Network,
  type Product,
  type TraderChallenge,
  type Vault,
} from "@orbitprop/sdk";
import { plansOf, type Plan } from "./catalog.ts";

/** How long a page may show a number read earlier, in this server instance. */
const TTL_MS = 60_000;

interface Slot {
  at: number;
  value?: unknown;
  pending?: Promise<unknown>;
}
const slots = new Map<string, Slot>();
/** Trader pages are read per address, so the oldest are dropped past this many. */
const MAX_SLOTS = 300;

/**
 * Share one read of the chain between requests for a minute. If a later
 * read fails, the last good value is served instead.
 */
async function shared<T>(key: string, load: () => Promise<T>): Promise<T> {
  const slot: Slot = slots.get(key) ?? { at: 0 };
  slots.set(key, slot);
  if (slots.size > MAX_SLOTS) slots.delete(slots.keys().next().value!);
  if (slot.value !== undefined && Date.now() - slot.at < TTL_MS) return slot.value as T;
  slot.pending ??= load()
    .then((value) => Object.assign(slot, { value, at: Date.now() }).value)
    .finally(() => (slot.pending = undefined));
  try {
    return (await slot.pending) as T;
  } catch (e) {
    if (slot.value !== undefined) return slot.value as T;
    throw e;
  }
}

const program = (network: Network, deployment: Deployment) => new PropChallenge(network, deployment.contracts.prop_challenge.id);
const keyOf = (what: string, d: Deployment) => `${what}:${d.contracts.prop_challenge.id}`;

export function readPlans(network: Network, deployment: Deployment): Promise<Plan[]> {
  return shared(keyOf("plans", deployment), async () => plansOf(await program(network, deployment).products(), deployment));
}

export interface Books {
  challenges: Challenge[];
  vault: Vault;
  /** What the contract holds of the payment asset, by the asset's own books. */
  held: bigint;
  /** Unix seconds of the read. */
  readAt: number;
}

/** Every challenge sold and the vault behind them. */
export function readBooks(network: Network, deployment: Deployment): Promise<Books> {
  return shared(keyOf("books", deployment), async () => {
    const [challenges, vault, held] = await Promise.all([
      allChallenges(network, deployment),
      program(network, deployment).vault(),
      vaultHoldings(network, deployment),
    ]);
    return { challenges, vault, held, readAt: Math.floor(Date.now() / 1000) };
  });
}

/** XLM each plan's fee costs now, by product id; empty when there is no market to ask. */
export async function readXlmPrices(network: Network, deployment: Deployment, plans: Plan[]): Promise<Map<number, bigint>> {
  const asset = paymentAsset(deployment);
  if (!asset.issuer || !network.horizonUrl) return new Map();
  try {
    return await shared(keyOf("xlm", deployment), async () => {
      const quotes = await Promise.all(plans.map((p) => quoteWithXlm(network, asset, p.product.fee)));
      return new Map(plans.map((p, i) => [p.id, quotes[i]!.cost]));
    });
  } catch {
    return new Map(); // the page says the price is quoted at checkout
  }
}

/** A trader's challenges, newest first. */
export function readTrader(network: Network, deployment: Deployment, trader: string): Promise<TraderChallenge[]> {
  return shared(`${keyOf("trader", deployment)}:${trader}`, () => traderChallenges(network, deployment, trader));
}

/** One challenge with its product; nothing if there is no such challenge. */
export async function readChallenge(network: Network, deployment: Deployment, id: bigint): Promise<{ challenge: Challenge; product: Product } | undefined> {
  const p = program(network, deployment);
  try {
    const challenge = await p.challenge(id);
    return { challenge, product: (await p.product(challenge.product)).product };
  } catch (e) {
    if (e instanceof OrbitError && e.code === "ChallengeNotFound") return undefined;
    throw e;
  }
}
