// Rewards with the transactions that paid them, from Horizon's list of an address's payments.

import { toUnits } from "@ordealprop/sdk";

export interface Payout {
  /** Unix seconds of the ledger that paid it. */
  at: number;
  amount: bigint;
  tx: string;
}

interface Change {
  type?: unknown;
  from?: unknown;
  to?: unknown;
  amount?: unknown;
}

/** What `program` paid `trader`, in the order Horizon lists it. */
export function payoutsOf(body: unknown, program: string, trader: string): Payout[] {
  const records = (body as { _embedded?: { records?: unknown } } | undefined)?._embedded?.records;
  if (!Array.isArray(records)) return [];
  return records.flatMap((r) =>
    (Array.isArray(r?.asset_balance_changes) ? (r.asset_balance_changes as Change[]) : [])
      .filter((c) => c.type === "transfer" && c.from === program && c.to === trader)
      .map((c) => ({ at: Date.parse(r.created_at) / 1000, amount: toUnits(String(c.amount)), tx: String(r.transaction_hash) })),
  );
}

/** The transaction of a challenge's last claim: its ledger's time is the one the contract wrote down. */
export const lastClaim = (payouts: readonly Payout[], c: { last_claim_at: bigint }): string | undefined =>
  payouts.find((p) => p.at === Number(c.last_claim_at))?.tx;
