// What became of a transaction the RPC lost track of. Nothing is offered again
// before the answer is known, so nobody pays or trades twice.

import type { TxStatus } from "@ordealprop/sdk";

/**
 * Ask until the transaction landed, failed, or can no longer land. A question
 * without an answer is asked again: silence is never taken for an outcome.
 */
export async function settle(status: () => Promise<TxStatus>, everyMs = 3_000): Promise<Exclude<TxStatus, "NOT_FOUND">> {
  for (;;) {
    const s = await status().catch(() => "NOT_FOUND" as const);
    if (s !== "NOT_FOUND") return s;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
