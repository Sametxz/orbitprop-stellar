// What an account's final prices have already decided, but no transaction has
// written yet: read from the contract's own simulation of the next `advance`.

import type { rpc } from "@stellar/stellar-sdk";
import { EventReader, type OrdealEvent } from "./events.js";
import type { Deployment, Network } from "./net.js";
import { U64_MAX, Venue } from "./venue.js";

/**
 * The venue events the next `advance` of `account` would emit, oldest first:
 * fills, cancels, the account's end. They are final, because the prices behind them
 * are; only their transaction is still missing, so `meta.txHash` is empty.
 * Nothing is signed or sent.
 */
export async function unwrittenEvents(network: Network, deployment: Deployment, account: bigint): Promise<OrdealEvent[]> {
  const venue = deployment.contracts.venue.id;
  const reader = new EventReader(network, deployment);
  const tx = await new Venue(network, venue).client.advance({ account, until: U64_MAX });
  const sim = tx.simulation as rpc.Api.SimulateTransactionSuccessResponse | undefined;
  const out: OrdealEvent[] = [];
  for (const { event, inSuccessfulContractCall } of sim?.events ?? []) {
    // The simulation also lists every call it made, as diagnostic events.
    if (!inSuccessfulContractCall || event.type.name !== "contract") continue;
    const { topics, data } = event.body.v0;
    const decoded = reader.decode(venue, topics, data);
    if (decoded) out.push({ ...decoded, meta: { id: `unwritten-${out.length}`, ledger: 0, closedAt: 0, txHash: "" } } as OrdealEvent);
  }
  return out;
}

/** `events` followed by those of `ahead` that are not among them: a transaction may have written some since. */
export function withUnwritten(events: OrdealEvent[], ahead: OrdealEvent[]): OrdealEvent[] {
  const key = (e: OrdealEvent) => JSON.stringify([e.event.name, e.event.data], (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  const there = new Set(events.map(key));
  return [...events, ...ahead.filter((e) => !there.has(key(e)))];
}
