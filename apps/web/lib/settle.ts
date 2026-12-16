// What became of a transaction the RPC lost track of. A purchase is never
// offered again before the answer is known, so nobody pays twice.

export type Outcome = "SUCCESS" | "FAILED" | "EXPIRED";

/** Seconds after which a swap, or a contract call, can no longer land (its time bound, and some slack). */
export const SWAP_VALID_SECS = 200;
export const CALL_VALID_SECS = 320;

/** Ask until the transaction landed or failed, or can no longer land. Failed requests are asked again. */
export async function settle(
  status: () => Promise<"SUCCESS" | "FAILED" | "NOT_FOUND">,
  validSecs: number,
  { everyMs = 3_000, now = Date.now }: { everyMs?: number; now?: () => number } = {},
): Promise<Outcome> {
  for (const end = now() + validSecs * 1000; ; ) {
    const last = now() >= end;
    const s = await status().catch(() => (last ? undefined : ("NOT_FOUND" as const)));
    if (s === "SUCCESS" || s === "FAILED") return s;
    // "Expired" needs an answer from the RPC, not just silence.
    if (last && s === "NOT_FOUND") return "EXPIRED";
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
