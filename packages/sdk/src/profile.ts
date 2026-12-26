// Challenges as a trader's record and as the program's books, read from the
// chain's current state. No indexer and no event history are involved, so
// the numbers are complete however old the challenges are.

import { scValToNative } from "@stellar/stellar-sdk";
import { Stage, type Challenge, type Evaluation, type ProductEntry } from "@ordealprop/contracts/prop-challenge";
import { LedgerReader, entryKey, type Bought } from "./ledger.js";
import { replacedPrograms, rpcServer, type Deployment, type Network } from "./net.js";
import { PropChallenge, isOver } from "./programs.js";
import { Venue, type AccountSummary } from "./venue.js";

/**
 * Every challenge the program has sold, oldest first, as stored (one whose
 * account has ended shows its old stage until somebody records that, which the
 * keeper does within a pass). One request per 200 accounts the program opened.
 */
export async function allChallenges(network: Network, deployment: Deployment): Promise<Challenge[]> {
  const program = deployment.contracts.prop_challenge.id;
  const ledger = new LedgerReader(network, deployment.contracts.venue.id);
  const row = (await ledger.opened([program])).found[0];
  if (!row) return [];
  const { found } = await ledger.challenges([program], Array.from({ length: Number(row.count) }, (_, i) => row.first + BigInt(i)));
  return found.map((f) => f.challenge).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Tokens the program's contract holds, read from the token's own ledger entry rather than from the program's books. */
export async function vaultHoldings(network: Network, deployment: Deployment): Promise<bigint> {
  const { id, token } = deployment.contracts.prop_challenge;
  const { entries } = await rpcServer(network).getLedgerEntries(entryKey(token, "Balance", id));
  const data = entries[0]?.val;
  if (data?.type !== "contractData") return 0n;
  return (scValToNative(data.contractData.val) as { amount: bigint }).amount;
}

/** Counts and sums over a set of challenges. Amounts are in token units. */
export interface ChallengeTotals {
  challenges: number;
  /** Still in phase 1, phase 2 or funded. */
  open: number;
  stages: Record<Stage, number>;
  /** Passed both phases, including those that ended later. */
  everFunded: number;
  traders: number;
  fees: bigint;
  /** Paid out to traders. */
  paid: bigint;
  /** Set aside for payouts now. */
  reserved: bigint;
}

export function challengeTotals(challenges: Challenge[]): ChallengeTotals {
  const t: ChallengeTotals = {
    challenges: challenges.length,
    open: 0,
    stages: { [Stage.Phase1]: 0, [Stage.Phase2]: 0, [Stage.Funded]: 0, [Stage.Failed]: 0, [Stage.Expired]: 0 },
    everFunded: 0,
    traders: new Set(challenges.map((c) => c.trader)).size,
    fees: 0n,
    paid: 0n,
    reserved: 0n,
  };
  for (const c of challenges) {
    t.stages[c.stage]++;
    if (!isOver(c.stage)) t.open++;
    if (c.funded_at > 0n) t.everFunded++;
    t.fees += c.fee;
    t.paid += c.paid;
    t.reserved += c.reserved;
  }
  return t;
}

/** A trader's challenge with its product and where it stands now. */
export interface TraderChallenge {
  challenge: Challenge;
  product: ProductEntry;
  evaluation: Evaluation;
  /** Its current account, up to the last final tick. */
  summary: AccountSummary;
}

/** A trader's challenges, newest first. */
export async function traderChallenges(network: Network, deployment: Deployment, trader: string): Promise<TraderChallenge[]> {
  const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
  const venue = new Venue(network, deployment.contracts.venue.id);
  const [ids, products] = await Promise.all([program.challengesOf(trader), program.products()]);
  const rows = await Promise.all(
    ids.map(async (id) => {
      const [challenge, evaluation] = await Promise.all([program.challenge(id), program.evaluate(id)]);
      const summary = await venue.summary(challenge.account);
      return { challenge, evaluation, summary, product: products[challenge.product]! };
    }),
  );
  return rows.reverse();
}

/**
 * What a trader bought from programs that were replaced since, newest first.
 * {@link traderChallenges} does not have these: they run on contracts that
 * this version of the SDK may no longer know how to read. One request.
 */
export async function boughtBefore(network: Network, deployment: Deployment, trader: string): Promise<Bought[]> {
  const programs = replacedPrograms(deployment);
  if (programs.length === 0) return [];
  const { found } = await new LedgerReader(network, deployment.contracts.venue.id).bought(programs, trader);
  return programs.flatMap((p) => found.filter((f) => f.program === p));
}

/**
 * The venue accounts a challenge has run on, oldest first, with the stage each
 * was for. Only the last one counts for the challenge now.
 */
export function challengeAccounts(c: Pick<Challenge, "id" | "phase2" | "account" | "funded_at">): { stage: Stage; account: bigint }[] {
  const out = [{ stage: Stage.Phase1, account: c.id }];
  if (c.phase2 > 0n) out.push({ stage: Stage.Phase2, account: c.phase2 });
  if (c.funded_at > 0n) out.push({ stage: Stage.Funded, account: c.account });
  return out;
}

/** Traders with a payout, most paid first. */
export function topTraders(challenges: Challenge[]): { trader: string; paid: bigint; challenges: number }[] {
  const by = new Map<string, { trader: string; paid: bigint; challenges: number }>();
  for (const c of challenges) {
    const row = by.get(c.trader) ?? { trader: c.trader, paid: 0n, challenges: 0 };
    row.paid += c.paid;
    row.challenges++;
    by.set(c.trader, row);
  }
  return [...by.values()].filter((r) => r.paid > 0n).sort((a, b) => (a.paid > b.paid ? -1 : a.paid < b.paid ? 1 : 0));
}
