// The keeper's work, done by a visitor's browser while ours does not do it:
// writing prices and accounts is open to anybody, and comes out the same
// whoever does it. It takes a key of its own that holds free test XLM, never
// one of the visitor's.

import { Keypair, MAX_BATCH, PriceArchive, Venue, ensureFunded, isTestNetwork, keypairSigner, reflectorAdapters, type Deployment, type Network, type Signer } from "@ordealprop/sdk";

type Store = Pick<Storage, "getItem" | "setItem">;

const keyOf = (network: Network) => `ordealprop:stand-in:${network.name}`;

async function helper(network: Network, store: Store): Promise<Signer> {
  const kept = store.getItem(keyOf(network));
  const pair = kept ? Keypair.fromSecret(kept) : Keypair.random();
  if (!kept) store.setItem(keyOf(network), pair.secret());
  await ensureFunded(network, pair.publicKey());
  return keypairSigner(pair, network.networkPassphrase);
}

export interface Helped {
  prices: number;
  accounts: number;
}

/** Most calls for one archive: enough for the day of prices that Reflector keeps. */
const ARCHIVE_CALLS = 10;

/**
 * Write the prices that are missing, then the accounts that are behind, those
 * of one price source together. What somebody else wrote meanwhile is not
 * sent again: every call is tried first without sending it.
 */
export async function standIn(network: Network, deployment: Deployment, late: ReadonlyArray<{ account: string; oracle: string }>, store: Store): Promise<Helped> {
  if (!isTestNetwork(network)) throw new Error("only where XLM is free");
  const by = await helper(network, store);
  const out: Helped = { prices: 0, accounts: 0 };
  for (const archive of reflectorAdapters(deployment)) out.prices += await new PriceArchive(network, archive, by).catchUp(ARCHIVE_CALLS);
  const venue = new Venue(network, deployment.contracts.venue.id, by);
  for (const ids of batchesOf(late)) {
    try {
      out.accounts += (await venue.advanceMany(ids))?.length ?? 0;
    } catch {
      // One that cannot be written must not keep the others waiting.
      for (const id of ids) if (await venue.advance(id).catch(() => undefined)) out.accounts++;
    }
  }
  return out;
}

/** Accounts with one price source have the same last final price, and go into one call, as many as it takes. */
export function batchesOf(late: ReadonlyArray<{ account: string; oracle: string }>, max = MAX_BATCH): bigint[][] {
  const by = new Map<string, bigint[]>();
  for (const { account, oracle } of late) by.set(oracle, [...(by.get(oracle) ?? []), BigInt(account)]);
  return [...by.values()].flatMap((ids) => Array.from({ length: Math.ceil(ids.length / max) }, (_, i) => ids.slice(i * max, (i + 1) * max)));
}
