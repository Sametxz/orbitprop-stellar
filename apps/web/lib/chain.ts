import "server-only";
import {
  OrdealError,
  PropChallenge,
  allChallenges,
  boughtBefore,
  paymentAsset,
  quoteWithXlm,
  traderChallenges,
  vaultHoldings,
  type Bought,
  type Challenge,
  type Deployment,
  type Network,
  type Product,
  type TraderChallenge,
  type Vault,
} from "@ordealprop/sdk";
import { plansOf, type Plan } from "./catalog.ts";
import { payoutsOf, type Payout } from "./payouts.ts";
import { Shared } from "./shared.ts";
import { readSetup, type Start } from "./watch.ts";

/** What every page shares: plans, the books, prices. Never pushed out by visitors. */
const site = new Shared(60_000);
/** Anyone can ask for any address or number, so these are few and the stalest go first. */
const traders = new Shared(60_000, 200);
const challenges = new Shared(5_000, 200);
/** A product never changes. */
const sold = new Shared(3_600_000);
/** Neither does what an account was opened with. */
const setups = new Shared(3_600_000, 200);

const program = (network: Network, deployment: Deployment) => new PropChallenge(network, deployment.contracts.prop_challenge.id);
const keyOf = (what: string, d: Deployment) => `${what}:${d.contracts.prop_challenge.id}`;

export function readPlans(network: Network, deployment: Deployment): Promise<Plan[]> {
  return site.get(keyOf("plans", deployment), async () => plansOf(await program(network, deployment).products(), deployment));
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
  return site.get(keyOf("books", deployment), async () => {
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
    return await site.get(keyOf("xlm", deployment), async () => {
      const quotes = await Promise.all(plans.map((p) => quoteWithXlm(network, asset, p.product.fee)));
      return new Map(plans.map((p, i) => [p.id, quotes[i]!.cost]));
    });
  } catch {
    return new Map(); // the page says the price is quoted at checkout
  }
}

/** A trader's challenges, newest first. */
export function readTrader(network: Network, deployment: Deployment, trader: string): Promise<TraderChallenge[]> {
  return traders.get(`${keyOf("trader", deployment)}:${trader}`, () => traderChallenges(network, deployment, trader));
}

/** Rewards never change, so a list is kept until the trader claims again. */
const rewards = new Shared(3_600_000, 500);

/**
 * The rewards a trader was paid up to `last`, the time of the newest claim, newest first and each with its
 * transaction. Nothing when they cannot be read: the contract's own totals do not depend on them.
 */
export async function readPayouts(network: Network, deployment: Deployment, trader: string, last: bigint): Promise<Payout[]> {
  if (!network.horizonUrl || last === 0n) return [];
  try {
    return await rewards.get(`${keyOf("payouts", deployment)}:${trader}:${last}`, async () => {
      const res = await fetch(`${network.horizonUrl}/accounts/${trader}/payments?order=desc&limit=200`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = payoutsOf(await res.json(), deployment.contracts.prop_challenge.id, trader);
      if (!list.some((p) => p.at >= Number(last))) throw new Error("Horizon has not seen the newest one yet");
      return list;
    });
  } catch {
    return [];
  }
}

/** What a trader bought from contracts that were replaced since; nothing when that cannot be read. */
export function readBefore(network: Network, deployment: Deployment, trader: string): Promise<Bought[] | undefined> {
  return traders.get(`${keyOf("before", deployment)}:${trader}`, () => boughtBefore(network, deployment, trader)).catch(() => undefined);
}

/** One challenge with its product; nothing if there is no such challenge. */
export function readChallenge(network: Network, deployment: Deployment, id: bigint): Promise<{ challenge: Challenge; product: Product } | undefined> {
  return challenges.get(`${keyOf("challenge", deployment)}:${id}`, async () => {
    const p = program(network, deployment);
    try {
      const challenge = await p.challenge(id);
      const product = await sold.get(`${keyOf("product", deployment)}:${challenge.product}`, async () => (await p.product(challenge.product)).product);
      return { challenge, product };
    } catch (e) {
      if (e instanceof OrdealError && e.code === "ChallengeNotFound") return undefined;
      throw e;
    }
  });
}

/** Where the trading page begins to read; nothing if that fails, as the page can find out by itself. */
export function readStart(network: Network, deployment: Deployment, { account }: Challenge): Promise<Start | undefined> {
  return setups.get(`${keyOf("setup", deployment)}:${account}`, async () => ({ account, setup: await readSetup(network, deployment, account) })).catch(() => undefined);
}
