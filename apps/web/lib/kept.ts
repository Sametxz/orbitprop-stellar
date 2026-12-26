import type { Kept, ReadKept } from "@ordealprop/sdk";

/** Events that public RPCs have forgotten, from our server. Whoever uses them holds them against the ledger (see the SDK's kept.ts). */
export const readKept: ReadKept = async (account) => {
  const res = await fetch(`/events/${account}`, { signal: AbortSignal.timeout(10_000) });
  return res.ok ? ((await res.json()) as Kept) : undefined;
};
